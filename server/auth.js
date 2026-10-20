"use strict";

/*
 * Sign in with Google (Google Identity Services).
 *
 *   GET  /api/auth/config                                   -> { googleClientId }
 *   POST /api/auth/google  { credential }  [Bearer <token>] -> { token, user, lists, email, created, merged }
 *
 * App accounts are otherwise just a random token in the device's storage, so losing
 * that storage used to lose the account. A Google account linked to it fixes that:
 * signing in with the same Google account on any device (or after the browser wiped
 * everything) returns the same account, its lists, and — when the Google email is
 * ADMIN_EMAIL — the owner role.
 *
 * The ID token is verified with Google's public keys (signature, issuer, expiry and
 * that it was issued for GOOGLE_CLIENT_ID). Only an email Google marks as verified is
 * stored, and only a stored email can make an account the owner (roles.js).
 */

const express = require("express");
const { OAuth2Client } = require("google-auth-library");
const store = require("./db");
const roles = require("./roles");

const clientId = () => (process.env.GOOGLE_CLIENT_ID || "").trim();

let oauthClient = null;
async function verifyWithGoogle(credential) {
  if (!oauthClient) oauthClient = new OAuth2Client();
  const ticket = await oauthClient.verifyIdToken({ idToken: credential, audience: clientId() });
  return ticket.getPayload();
}

/* Per-IP limit on sign-in attempts (each one costs a key fetch + a database round trip). */
const hits = new Map();
const LIMIT = 30;
const WINDOW_MS = 15 * 60 * 1000;
function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > LIMIT;
}
setInterval(() => hits.clear(), WINDOW_MS).unref();

const bearer = (req) => (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
const nameFrom = (p) => String(p.given_name || p.name || (p.email || "").split("@")[0] || "משתמש").trim().slice(0, 30);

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
  // A device on an account linked to *another* Google account is switching accounts, not merging them.
  const current = currentUser && !(currentUser.googleLinked && currentUser.userId !== target?.userId) ? currentUser : null;

  let merged = null;
  let created = false;
  let listId = null;
  if (target && current && current.userId !== target.userId) {
    merged = await store.mergeAccounts(current.userId, target.userId);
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

function authRouter(sockets, { verify = verifyWithGoogle } = {}) {
  const router = express.Router();

  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  /* The web client id is public; serving it lets GOOGLE_CLIENT_ID be set in one place. */
  router.get("/config", (_req, res) => res.json({ googleClientId: clientId() || null }));

  router.use((_req, res, next) => {
    if (store.isReady()) return next();
    res.set("Retry-After", "3").status(503).json({ error: "server is starting, try again", code: "SERVER_UNAVAILABLE" });
  });

  router.post("/google", async (req, res) => {
    if (!clientId()) return res.status(501).json({ error: "Google sign-in is not configured", code: "GOOGLE_DISABLED" });
    if (rateLimited(req.ip)) return res.status(429).json({ error: "too many attempts, try later", code: "RATE_LIMITED" });
    const credential = typeof req.body?.credential === "string" ? req.body.credential : "";
    if (!credential || credential.length > 4096) return res.status(400).json({ error: "credential is required" });

    let profile;
    try {
      profile = await verify(credential);
    } catch (err) {
      console.warn("[auth] Google token rejected:", err.message);
      return res.status(401).json({ error: "Google sign-in could not be verified", code: "GOOGLE_INVALID" });
    }

    const token = bearer(req);
    const currentUser = token ? await store.findUserByToken(token) : null;
    const result = await signInWithGoogle(profile, currentUser);
    if (result.merged) await sockets.accountMerged(result.merged);
    // The device keeps its token when its account was kept or merged (that token now signs in as `user`).
    const deviceToken = result.keepToken ? token : await store.issueDeviceToken(result.user.userId);
    console.log(`[auth] Google sign-in: account ${result.user.userId}${result.created ? " (new)" : ""}${result.merged ? " (merged a device account)" : ""}`);
    res.json({
      token: deviceToken,
      user: result.user,
      email: result.email,
      lists: await store.getListsForUser(result.user.userId),
      created: result.created,
      merged: !!result.merged,
    });
  });

  return router;
}

module.exports = authRouter;
module.exports.signInWithGoogle = signInWithGoogle;
