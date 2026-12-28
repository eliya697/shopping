"use strict";

/*
 * Accounts you can always get back into: Sign in with Google, and email + password.
 *
 *   GET    /api/auth/config                                   -> { googleClientId, passwordReset }
 *   POST   /api/auth/google    { credential }        [Bearer] -> session answer (below)
 *   POST   /api/auth/register  { name, email, password } [Bearer] -> session answer
 *   POST   /api/auth/login     { email, password }   [Bearer] -> session answer
 *   POST   /api/auth/password/forgot { email }                -> { ok }  (emails a 6-digit code)
 *   POST   /api/auth/password/reset  { email, code, password } [Bearer] -> session answer
 *   POST   /api/auth/password/change { currentPassword, newPassword } Bearer -> { ok }
 *   POST   /api/auth/sign-out-others                     Bearer -> { ok }
 *   GET    /api/auth/account                             Bearer -> { user, account }
 *   DELETE /api/auth/account   { confirm: true }         Bearer -> { ok }
 *
 * Session answer: { token, user, account, lists, created, merged }. `account` says how the
 * account signs in ({ loginEmail, hasPassword, googleLinked, googleEmail }); only the
 * account's own devices ever get it.
 *
 * Device accounts used to be only a random token in the phone's storage, so losing that
 * storage lost the account for good. A Google account or an email + password linked to it
 * fixes that: signing in again on any device returns the same account and its lists.
 * Tokens don't expire, so nobody is ever signed out by the server on a timer. A password
 * change or reset, and "sign out other devices", leave the account with only the token of
 * the device that did it: whoever had the old password, or a lost phone, is out.
 *
 * The [Bearer] token, when sent, is the device's current account:
 *   - a nameless guest account (no Google, no email) is merged into the account signed in
 *     to, so the lists it joined come along and its token keeps working;
 *   - any other account is left alone and the device gets a new token (switching accounts).
 *
 * Google: the ID token is verified with Google's public keys (signature, issuer, expiry,
 * audience GOOGLE_CLIENT_ID; the Android app asks for its token with that same web client
 * id). Only an email Google marks as verified is stored as `email`, and only that can make
 * an account the owner (roles.js). A typed sign-in email is stored apart (`login_email`)
 * and never grants anything.
 *
 * Passwords: scrypt (N=16384, r=8, p=1, 16-byte salt). Failed sign-ins are rate-limited
 * per IP and per email; reset codes are single use, 15 minutes, 5 tries. Every try is
 * counted before it is checked and taken back if it wasn't a failure, so guesses sent all
 * at once are limited like guesses sent one by one (rate-limit.js).
 */

const crypto = require("crypto");
const { promisify } = require("util");
const express = require("express");
const { OAuth2Client } = require("google-auth-library");
const store = require("./db");
const roles = require("./roles");
const { slidingWindow, clientIp } = require("./rate-limit");
const { securityLog } = require("./security-log");
const { createMailer, resetCodeEmail } = require("./mail");

const clientId = () => (process.env.GOOGLE_CLIENT_ID || "").trim();

let oauthClient = null;
async function verifyWithGoogle(credential) {
  if (!oauthClient) oauthClient = new OAuth2Client();
  const ticket = await oauthClient.verifyIdToken({ idToken: credential, audience: clientId() });
  return ticket.getPayload();
}

/* ---------- Passwords ---------- */
const scrypt = promisify(crypto.scrypt);
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 128;
const prep = (password) => String(password).normalize("NFKC");

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(prep(password), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT.maxmem });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

async function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, N, r, p, salt, hash] = parts;
  const expected = Buffer.from(hash, "base64url");
  const key = await scrypt(prep(password), Buffer.from(salt, "base64url"), expected.length,
    { N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem });
  return crypto.timingSafeEqual(key, expected);
}

/* Checked against when the email has no account, so a wrong email takes as long as a wrong password. */
let dummyHash = null;
const getDummyHash = async () => (dummyHash = dummyHash || (await hashPassword(crypto.randomBytes(16).toString("hex"))));

function passwordProblem(password) {
  if (typeof password !== "string" || password.length < MIN_PASSWORD) return "PASSWORD_TOO_SHORT";
  if (password.length > MAX_PASSWORD) return "PASSWORD_TOO_LONG";
  return null;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
function cleanEmail(value) {
  const email = String(value || "").trim().toLowerCase();
  return email.length <= 254 && EMAIL_RE.test(email) ? email : null;
}

const RESET_TTL_MS = 15 * 60 * 1000;
const RESET_MAX_TRIES = 5;
const hashCode = (email, code) => crypto.createHash("sha256").update(`${email}:${code}`).digest("hex");
const sameHex = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));

/* ---------- Rate limits (per server instance) ---------- */
const googleLimit = slidingWindow({ limit: 30, windowMs: 15 * 60 * 1000, name: "Google sign-ins" }); // per IP: each one costs a key fetch
const registerLimit = slidingWindow({ limit: 10, windowMs: 60 * 60 * 1000, name: "email sign-ups" }); // per IP: accounts made
// Per IP, whatever the outcome: EMAIL_TAKEN tells whether an email has an account, so nobody may ask about thousands.
const registerTries = slidingWindow({ limit: 30, windowMs: 60 * 60 * 1000, name: "email sign-up tries" });
const loginIpFails = slidingWindow({ limit: 20, windowMs: 15 * 60 * 1000, name: "wrong passwords from one address" });
const loginEmailFails = slidingWindow({ limit: 8, windowMs: 15 * 60 * 1000, name: "wrong passwords for one email" });
const forgotIpLimit = slidingWindow({ limit: 10, windowMs: 60 * 60 * 1000, name: "password reset emails from one address" });
const forgotEmailLimit = slidingWindow({ limit: 3, windowMs: 60 * 60 * 1000, name: "password reset emails to one email" });
const resetIpFails = slidingWindow({ limit: 20, windowMs: 15 * 60 * 1000, name: "wrong password reset codes" });
const changeFails = slidingWindow({ limit: 8, windowMs: 15 * 60 * 1000, name: "wrong current password" }); // per account

const bearer = (req) => (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
const nameFrom = (p) => String(p.given_name || p.name || (p.email || "").split("@")[0] || "משתמש").trim().slice(0, 30);
const fail = (res, status, code, error) => res.status(status).json({ error: error || code.toLowerCase().replace(/_/g, " "), code });

/* A guest account: nothing to sign back in with, so it can be folded into a real one. */
async function isAnonymous(user) {
  if (!user || user.isAdmin || user.googleLinked) return false;
  const info = await store.getAccountInfo(user.userId);
  return !!info && !info.loginEmail && !info.googleLinked;
}

/*
 * The account a verified Google identity signs in to, given the device's current
 * account (or null). Exported for tests. Order of preference:
 *   1. the account already linked to this Google id;
 *   2. an account that already holds this verified email (the owner, claimed before
 *      Google sign-in existed);
 *   3. the device's own account, if it isn't linked to a different Google account;
 *   4. a new account.
 * When the device was on a different account than the one found in 1/2, that
 * account is merged in, so nothing the device had is lost.
 * An account that signs in with this email and a password is never taken over by
 * Google alone (whoever registered it knows its password): EMAIL_HAS_PASSWORD, unless
 * the device is signed in to that account and is linking Google to it.
 */
async function signInWithGoogle(profile, currentUser) {
  const sub = String(profile.sub || "");
  if (!sub) throw Object.assign(new Error("token has no subject"), { status: 401 });
  const email = profile.email && profile.email_verified === true ? roles.normalizeEmail(profile.email) : null;
  const google = { sub, email, avatarUrl: typeof profile.picture === "string" ? profile.picture.slice(0, 500) : null };

  let target = await store.findUserByGoogleSub(sub);
  if (!target && email) {
    const holder = await store.findUserByEmail(email);
    if (holder && !holder.googleLinked) target = holder;
  }
  if (!target && email) {
    const withPassword = await store.findPasswordAccount(email);
    if (withPassword && !withPassword.user.googleLinked && (!currentUser || currentUser.userId !== withPassword.user.userId)) {
      throw Object.assign(new Error("this email signs in with a password"), { status: 409, code: "EMAIL_HAS_PASSWORD" });
    }
  }
  // A device on an account linked to *another* Google account is switching accounts, not merging them.
  const current = currentUser && !(currentUser.googleLinked && currentUser.userId !== target?.userId) ? currentUser : null;

  let merged = null;
  let created = false;
  let listId = null;
  if (target && current && current.userId !== target.userId) {
    // Only a guest account is folded in; an account with its own email sign-in stays separate.
    if (await isAnonymous(current)) merged = await store.mergeAccounts(current.userId, target.userId);
    else return { user: await store.linkGoogle(target.userId, google), email, merged: null, created: false, listId: null, keepToken: false };
  } else if (!target && current) {
    target = current;
  } else if (!target) {
    const made = await store.createUser(nameFrom(profile));
    target = made.user;
    listId = made.listId;
    created = true;
  }
  const user = await store.linkGoogle(target.userId, google);
  return { user, email, merged, created, listId, keepToken: !!current };
}

/*
 * The device enters account `userId` (after a password sign-in or reset): it keeps its
 * token when it is already that account, or when its guest account is merged in;
 * otherwise it gets a new token for that account.
 */
async function enterAccount(sockets, token, userId) {
  const current = token ? await store.findUserByToken(token) : null;
  if (current && current.userId === userId) return { deviceToken: token, merged: null };
  if (current && (await isAnonymous(current))) {
    const merged = await store.mergeAccounts(current.userId, userId);
    if (merged) {
      await sockets.accountMerged(merged);
      return { deviceToken: token, merged };
    }
  }
  return { deviceToken: await store.issueDeviceToken(userId), merged: null };
}

async function sessionAnswer(user, token, extra = {}) {
  return {
    token,
    user,
    account: await store.getAccountInfo(user.userId),
    lists: await store.getListsForUser(user.userId),
    created: false,
    merged: false,
    ...extra,
  };
}

function authRouter(sockets, { verify = verifyWithGoogle, mailer = createMailer() } = {}) {
  const router = express.Router();

  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  /* The web client id is public; serving it lets GOOGLE_CLIENT_ID be set in one place. */
  router.get("/config", (_req, res) => res.json({ googleClientId: clientId() || null, passwordReset: mailer.enabled }));

  router.use((_req, res, next) => {
    if (store.isReady()) return next();
    res.set("Retry-After", "3").status(503).json({ error: "server is starting, try again", code: "SERVER_UNAVAILABLE" });
  });

  async function signOutOthers(userId, keepToken) {
    await store.keepOnlyToken(userId, keepToken);
    await sockets.signedOutOtherDevices(userId, keepToken);
  }

  async function signedIn(req, res) {
    const user = await store.findUserByToken(bearer(req));
    if (!user) fail(res, 401, "INVALID_TOKEN", "invalid token");
    return user;
  }

  /* ---------- Google ---------- */
  router.post("/google", async (req, res) => {
    if (!clientId()) return fail(res, 501, "GOOGLE_DISABLED", "Google sign-in is not configured");
    if (googleLimit.hit(clientIp(req))) return fail(res, 429, "RATE_LIMITED", "too many attempts, try later");
    const credential = typeof req.body?.credential === "string" ? req.body.credential : "";
    if (!credential || credential.length > 4096) return res.status(400).json({ error: "credential is required" });

    let profile;
    try {
      profile = await verify(credential);
    } catch (err) {
      console.warn("[auth] Google token rejected:", err.message);
      return fail(res, 401, "GOOGLE_INVALID", "Google sign-in could not be verified");
    }

    const token = bearer(req);
    const currentUser = token ? await store.findUserByToken(token) : null;
    let result;
    try {
      result = await signInWithGoogle(profile, currentUser);
    } catch (err) {
      if (err.code === "EMAIL_HAS_PASSWORD") return fail(res, 409, "EMAIL_HAS_PASSWORD", err.message);
      throw err;
    }
    if (result.merged) await sockets.accountMerged(result.merged);
    // The device keeps its token when its account was kept or merged (that token now signs in as `user`).
    const deviceToken = result.keepToken ? token : await store.issueDeviceToken(result.user.userId);
    console.log(`[auth] Google sign-in: account ${result.user.userId}${result.created ? " (new)" : ""}${result.merged ? " (merged a device account)" : ""}`);
    res.json(await sessionAnswer(result.user, deviceToken, {
      email: result.email,
      created: result.created,
      merged: !!result.merged,
    }));
  });

  /* ---------- Email + password ---------- */
  router.post("/register", async (req, res) => {
    const ip = clientIp(req);
    if (registerLimit.blocked(ip)) return fail(res, 429, "RATE_LIMITED", "too many accounts, try later");
    const email = cleanEmail(req.body?.email);
    if (!email) return fail(res, 400, "INVALID_EMAIL", "a valid email is required");
    const password = req.body?.password;
    const problem = passwordProblem(password);
    if (problem) return fail(res, 400, problem);
    const name = typeof req.body?.name === "string" ? req.body.name.trim().slice(0, 30) : "";

    if (registerTries.hit(ip)) return fail(res, 429, "RATE_LIMITED", "too many attempts, try later");
    registerLimit.hit(ip);
    let signedUp = false;
    try {
      const token = bearer(req);
      const current = token ? await store.findUserByToken(token) : null;
      const currentInfo = current ? await store.getAccountInfo(current.userId) : null;
      if (await store.emailInUse(email, current ? current.userId : "")) return fail(res, 409, "EMAIL_TAKEN", "this email already has an account");
      const passwordHash = await hashPassword(password);

      // The device's account has no email sign-in yet (a guest, or a Google account adding a
      // password): it gets this one, keeping its lists and its token.
      if (current && currentInfo && !currentInfo.loginEmail) {
        if (!(await store.setPasswordLogin(current.userId, email, passwordHash))) return fail(res, 409, "EMAIL_TAKEN");
        signedUp = true;
        console.log(`[auth] account ${current.userId} added an email sign-in`);
        return res.json(await sessionAnswer(await store.findUserById(current.userId), token, { upgraded: true }));
      }

      if (!name) return fail(res, 400, "NAME_REQUIRED", "name is required");
      const made = await store.createUser(name);
      if (!(await store.setPasswordLogin(made.user.userId, email, passwordHash))) {
        await store.deleteAccount(made.user.userId); // someone registered the same email a moment earlier
        return fail(res, 409, "EMAIL_TAKEN");
      }
      signedUp = true;
      console.log(`[auth] new account ${made.user.userId} (email)`);
      res.status(201).json(await sessionAnswer(made.user, made.token, { created: true, listId: made.listId }));
    } finally {
      if (!signedUp) registerLimit.undo(ip); // no account was made: only registerTries counts it
    }
  });

  router.post("/login", async (req, res) => {
    const ip = clientIp(req);
    if (loginIpFails.blocked(ip)) return fail(res, 429, "RATE_LIMITED", "too many attempts, try later");
    const email = cleanEmail(req.body?.email);
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (email && loginEmailFails.blocked(email)) return fail(res, 429, "RATE_LIMITED", "too many attempts, try later");

    loginIpFails.hit(ip);
    if (email) loginEmailFails.hit(email);
    let found = null;
    let ok = false;
    try {
      found = email && password && password.length <= MAX_PASSWORD ? await store.findPasswordAccount(email) : null;
      ok = await verifyPassword(password || "-", found && found.passwordHash ? found.passwordHash : await getDummyHash());
    } catch (err) { // the database didn't answer: not a wrong password
      loginIpFails.undo(ip);
      if (email) loginEmailFails.undo(email);
      throw err;
    }
    if (!found || !ok) {
      securityLog("wrong password", ip, found ? `for account ${found.user.userId}` : "for an email without an account");
      return fail(res, 401, "INVALID_CREDENTIALS", "wrong email or password");
    }
    loginIpFails.undo(ip);
    loginEmailFails.reset(email);

    const { deviceToken, merged } = await enterAccount(sockets, bearer(req), found.user.userId);
    store.touchUser(found.user.userId).catch(() => {});
    console.log(`[auth] email sign-in: account ${found.user.userId}${merged ? " (merged a device account)" : ""}`);
    res.json(await sessionAnswer(await store.findUserById(found.user.userId), deviceToken, { merged: !!merged }));
  });

  /* Always the same answer for an email with or without an account (no way to probe who has one). */
  router.post("/password/forgot", async (req, res) => {
    if (!mailer.enabled) return fail(res, 501, "RESET_DISABLED", "password reset by email is not configured");
    if (forgotIpLimit.hit(clientIp(req))) return fail(res, 429, "RATE_LIMITED", "too many attempts, try later");
    const email = cleanEmail(req.body?.email);
    if (!email) return fail(res, 400, "INVALID_EMAIL", "a valid email is required");
    if (forgotEmailLimit.hit(email)) return fail(res, 429, "RATE_LIMITED", "too many codes, try later");

    const found = await store.findPasswordAccount(email);
    if (found) {
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
      await store.saveResetCode(email, hashCode(email, code), Date.now() + RESET_TTL_MS);
      const sent = await mailer.send({ to: email, ...resetCodeEmail(code, RESET_TTL_MS / 60000) });
      if (!sent) return fail(res, 502, "MAIL_FAILED", "the email could not be sent, try again");
    }
    res.json({ ok: true });
  });

  router.post("/password/reset", async (req, res) => {
    const ip = clientIp(req);
    if (resetIpFails.blocked(ip)) return fail(res, 429, "RATE_LIMITED", "too many attempts, try later");
    const email = cleanEmail(req.body?.email);
    const code = String(req.body?.code || "").replace(/\D/g, "");
    const password = req.body?.password;
    const problem = passwordProblem(password);
    if (problem) return fail(res, 400, problem);

    resetIpFails.hit(ip);
    let codeHash = null;
    try {
      codeHash = email && code.length === 6 ? await store.takeResetTry(email, RESET_MAX_TRIES) : null;
    } catch (err) { // the database didn't answer: not a wrong code
      resetIpFails.undo(ip);
      throw err;
    }
    if (!codeHash || !sameHex(codeHash, hashCode(email, code))) {
      securityLog("wrong or expired password reset code", ip);
      return fail(res, 400, "INVALID_CODE", "the code is wrong or expired");
    }
    resetIpFails.undo(ip);
    await store.deleteResetCode(email);
    const found = await store.findPasswordAccount(email);
    if (!found) return fail(res, 400, "INVALID_CODE", "the code is wrong or expired");
    await store.setPasswordHash(found.user.userId, await hashPassword(password));
    loginEmailFails.reset(email);

    const { deviceToken, merged } = await enterAccount(sockets, bearer(req), found.user.userId);
    await signOutOthers(found.user.userId, deviceToken);
    console.log(`[auth] password reset: account ${found.user.userId}`);
    res.json(await sessionAnswer(await store.findUserById(found.user.userId), deviceToken, { merged: !!merged }));
  });

  router.post("/password/change", async (req, res) => {
    const user = await signedIn(req, res);
    if (!user) return;
    if (changeFails.blocked(user.userId)) return fail(res, 429, "RATE_LIMITED", "too many attempts, try later");
    const problem = passwordProblem(req.body?.newPassword);
    if (problem) return fail(res, 400, problem);
    changeFails.hit(user.userId);
    let wrong = false;
    try {
      const stored = await store.getPasswordHash(user.userId);
      if (!stored) return fail(res, 400, "NO_PASSWORD", "this account has no password yet");
      wrong = !(await verifyPassword(String(req.body?.currentPassword || "-"), stored));
    } finally {
      if (!wrong) changeFails.undo(user.userId);
    }
    if (wrong) {
      securityLog("wrong current password", clientIp(req), `for account ${user.userId}`);
      return fail(res, 401, "INVALID_CREDENTIALS", "the current password is wrong");
    }
    await store.setPasswordHash(user.userId, await hashPassword(req.body.newPassword));
    await signOutOthers(user.userId, bearer(req));
    res.json({ ok: true });
  });

  /* A lost phone, or a device that isn't yours anymore: this one stays signed in, all others are out. */
  router.post("/sign-out-others", async (req, res) => {
    const user = await signedIn(req, res);
    if (!user) return;
    await signOutOthers(user.userId, bearer(req));
    console.log(`[auth] account ${user.userId} signed out its other devices`);
    res.json({ ok: true });
  });

  /* ---------- The account itself ---------- */
  router.get("/account", async (req, res) => {
    const user = await signedIn(req, res);
    if (!user) return;
    res.json({ user, account: await store.getAccountInfo(user.userId) });
  });

  /* Deletes the caller's account. Shared lists pass to another member instead of disappearing. */
  router.delete("/account", async (req, res) => {
    const user = await signedIn(req, res);
    if (!user) return;
    if (req.body?.confirm !== true) return fail(res, 400, "CONFIRM_REQUIRED", "send { confirm: true }");
    const result = await store.deleteAccount(user.userId);
    if (result) await sockets.accountDeleted(result);
    console.log(`[auth] account ${user.userId} deleted itself (${result ? result.deletedLists.length : 0} lists deleted)`);
    res.json({ ok: true });
  });

  return router;
}

module.exports = authRouter;
module.exports.signInWithGoogle = signInWithGoogle;
module.exports.hashPassword = hashPassword;
module.exports.verifyPassword = verifyPassword;
