"use strict";

/*
 * Admin API — developer-only.
 *
 * Login: POST /api/admin/login { email, secretKey } with the admin email and the
 * ADMIN_SECRET_KEY environment variable. Returns a signed session token (12h).
 *
 * Owner account: POST /api/admin/claim-owner { email, secretKey } with an app
 * account's token marks that account as the owner (role "owner", see roles.js) —
 * or, if a different owner account already exists, merges the caller into it
 * (account recovery after a device lost its storage).
 *
 * Every other route is behind server.js's requireAdmin middleware: an admin
 * session token or the owner account's token passes, a regular account gets 403.
 *
 * Tokens are HMAC-signed with ADMIN_SECRET_KEY, so they survive restarts and
 * rotating the key logs every admin session out.
 * If ADMIN_SECRET_KEY is missing (or shorter than 16 chars) the admin API is disabled:
 * the rest of the server keeps working, and GET /api/admin/check says why.
 * There is deliberately no built-in default key.
 */

const crypto = require("crypto");
const express = require("express");
const store = require("./db");
const roles = require("./roles");
const testers = require("./testers");
const { slidingWindow, clientIp } = require("./rate-limit");
const { securityLog } = require("./security-log");

const MIN_KEY_LENGTH = 16;
// ADMIN_SECRET_KEY is the documented name; the others are accepted (with a warning) to survive typos.
const KEY_NAMES = ["ADMIN_SECRET_KEY", "ADMIN_SECRET", "ADMIN_KEY"];

/*
 * Reads the admin key, tolerating the usual dashboard copy-paste accidents:
 * surrounding whitespace/newlines and wrapping quotes. Never returns why in terms
 * of the value itself — only its length — so it's safe to log.
 */
function loadAdminKey(env = process.env) {
  for (const name of KEY_NAMES) {
    const raw = env[name];
    if (raw === undefined) continue;
    const value = raw.trim().replace(/^(['"])(.*)\1$/s, "$2").trim();
    const notes = [];
    if (value !== raw) notes.push("removed surrounding whitespace/quotes");
    if (name !== KEY_NAMES[0]) notes.push(`read from ${name} — rename it to ${KEY_NAMES[0]}`);
    const base = { source: name, length: value.length, notes, minLength: MIN_KEY_LENGTH };
    if (!value) return { ...base, value: "", reason: "empty" };
    if (value.length < MIN_KEY_LENGTH) return { ...base, value: "", reason: "too_short" };
    return { ...base, value, reason: null };
  }
  return { source: null, length: 0, notes: [], minLength: MIN_KEY_LENGTH, value: "", reason: "missing" };
}

const REASON_TEXT = {
  missing: `ADMIN_SECRET_KEY is not set on this server`,
  empty: `ADMIN_SECRET_KEY is set but empty`,
  too_short: `ADMIN_SECRET_KEY is shorter than ${MIN_KEY_LENGTH} characters`,
};

const keyConfig = loadAdminKey();
const SECRET = keyConfig.value;
const ENABLED = !keyConfig.reason;
const ADMIN_EMAIL = roles.adminEmail();
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const CLEANUP_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const ABANDONED_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

/* Login brute-force guard: max failed attempts per IP per window (sliding). */
const loginFails = slidingWindow({ limit: 5, windowMs: 15 * 60 * 1000, name: "failed admin sign-ins" });

/* Constant-time comparison of two arbitrary strings. */
function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const sign = (payload) => crypto.createHmac("sha256", SECRET).update(payload).digest("base64url");

function issueToken() {
  const exp = Date.now() + SESSION_TTL_MS;
  const nonce = crypto.randomBytes(12).toString("base64url");
  const payload = `admin.${exp}.${nonce}`;
  return { token: `${payload}.${sign(payload)}`, expiresAt: exp };
}

function verifyToken(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 4 || parts[0] !== "admin") return false;
  const payload = parts.slice(0, 3).join(".");
  if (!safeEqual(sign(payload), parts[3])) return false;
  return Number(parts[1]) > Date.now();
}

/* Wrap async route handlers: database trouble becomes a 503, never a crash. */
const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    console.error(`[admin] ${req.method} ${req.path}`, err);
    res.status(503).json({ error: "database error", detail: err.message });
  }
};

/* Shared brute-force guard for every endpoint that checks ADMIN_SECRET_KEY. */
const loginBlocked = (ip) => loginFails.blocked(ip);
function recordLoginFailure(ip) {
  loginFails.hit(ip);
  securityLog("failed admin sign-in", ip);
}
/* Both compared every time, so timing doesn't reveal which one was wrong. */
function credentialsOk(body) {
  const emailOk = safeEqual(roles.normalizeEmail(body?.email), ADMIN_EMAIL);
  const keyOk = safeEqual(String(body?.secretKey || "").trim(), SECRET);
  return emailOk && keyOk;
}

/* requireAdmin: the middleware from server.js that guards every non-public route. */
function adminRouter(sockets, requireAdmin) {
  if (typeof requireAdmin !== "function") throw new Error("adminRouter needs the requireAdmin middleware");
  const router = express.Router();

  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  /* Public: is the admin API usable here? Reveals only enabled/why, never the key or its length. */
  router.get("/check", (_req, res) => {
    res.json({ enabled: ENABLED, reason: keyConfig.reason, minLength: MIN_KEY_LENGTH });
  });

  router.use((_req, res, next) => {
    if (ENABLED) return next();
    res.status(503).json({
      error: `admin API is disabled: ${REASON_TEXT[keyConfig.reason]}`,
      code: "ADMIN_DISABLED",
      reason: keyConfig.reason,
      minLength: MIN_KEY_LENGTH,
    });
  });

  router.post("/login", (req, res) => {
    const ip = clientIp(req);
    if (loginBlocked(ip)) return res.status(429).json({ error: "too many attempts, try again later" });
    if (!credentialsOk(req.body)) {
      recordLoginFailure(ip);
      return res.status(401).json({ error: "invalid credentials" });
    }
    loginFails.reset(ip);
    securityLog("admin signed in with the secret key", ip);
    res.json(issueToken());
  });

  /*
   * Owner sign-in from the app (Bearer <account token>). The secret key is the proof
   * of identity: accounts have no passwords, so typing the email alone is never enough.
   *
   * Recovery: app accounts live only in the device's storage. When that storage is
   * lost (browser eviction, iOS's 7-day limit, "clear data", a different browser),
   * the device ends up on a fresh, empty account. If the owner account still exists,
   * proving the owner credentials from that device folds the fresh account into it,
   * so the owner gets their original lists and list ownership back — rather than the
   * owner role moving onto an empty account and the real lists being orphaned.
   * The device keeps its token, which from now on signs in as the owner account.
   */
  router.post("/claim-owner", handle(async (req, res) => {
    const ip = clientIp(req);
    const token = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const user = token ? await store.findUserByToken(token) : null;
    if (!user) return res.status(401).json({ error: "sign in to the app first", code: "INVALID_TOKEN" });
    // Checked after the last await, right before the key: guesses sent together are all counted.
    if (loginBlocked(ip)) return res.status(429).json({ error: "too many attempts, try again later" });
    if (!credentialsOk(req.body)) {
      recordLoginFailure(ip);
      return res.status(401).json({ error: "invalid credentials" });
    }
    loginFails.reset(ip);
    securityLog("owner proved with the secret key", ip, `for account ${user.userId}`);

    const existing = await store.findUserByEmail(ADMIN_EMAIL);
    if (existing && existing.userId !== user.userId) {
      const merged = await store.mergeAccounts(user.userId, existing.userId);
      if (merged) {
        console.log(`[admin] owner recovered: account ${user.userId} merged into owner ${existing.userId}`);
        await sockets.accountMerged(merged);
        return res.json({
          user: merged.into,
          recovered: true,
          lists: await store.getListsForUser(merged.into.userId),
          session: issueToken(),
        });
      }
    }
    const owner = await store.setVerifiedEmail(user.userId, ADMIN_EMAIL);
    console.log(`[admin] account ${user.userId} is now the owner`);
    res.json({ user: owner, recovered: false, session: issueToken() });
  }));

  /* Everything below: owner or admin session only (401 without credentials, 403 for regular users). */
  router.use(requireAdmin);

  /* The owner account opens the web dashboard without typing the secret key again. */
  router.post("/session", (req, res) => {
    if (!req.admin || req.admin.via !== "owner") {
      return res.status(403).json({ error: "only the owner account can open a session", code: "FORBIDDEN" });
    }
    res.json(issueToken());
  });

  router.get("/health", handle(async (_req, res) => {
    const mem = process.memoryUsage();
    const db = { mode: store.mode, ready: store.isReady(), connectedAt: store.state.connectedAt, error: store.state.lastError };
    if (db.ready) {
      try {
        db.latencyMs = await store.ping();
        Object.assign(db, await store.adminStats());
        db.status = "ok";
      } catch (err) {
        db.status = "error";
        db.error = err.message;
      }
    } else {
      db.status = "connecting";
    }
    res.json({
      uptimeSec: Math.round(process.uptime()),
      startedAt: Date.now() - Math.round(process.uptime() * 1000),
      memory: { rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal, external: mem.external },
      sockets: sockets.connectionCount(),
      node: process.version,
      db,
    });
  }));

  router.get("/users", handle(async (_req, res) => {
    res.json({ users: await store.adminListUsers() });
  }));

  router.delete("/users/:id", handle(async (req, res) => {
    if (!ID_RE.test(req.params.id)) return res.status(400).json({ error: "invalid user id" });
    const result = await store.adminDeleteUser(req.params.id);
    if (!result) return res.status(404).json({ error: "user not found" });
    await sockets.userDeleted(result);
    res.json({ ok: true, deletedLists: result.deletedLists.length, leftLists: result.leftLists.length });
  }));

  /*
   * Repair tool: fold an account into the owner account (or `intoUserId`). For an owner
   * who already lost their device's account before automatic recovery existed: their
   * old account still owns the lists; merging it into the current owner account
   * returns the lists and their ownership. Tokens of the merged account keep working.
   */
  router.post("/users/:id/merge", handle(async (req, res) => {
    if (!ID_RE.test(req.params.id)) return res.status(400).json({ error: "invalid user id" });
    const target = req.body && req.body.intoUserId
      ? await store.findUserById(String(req.body.intoUserId))
      : await store.findUserByEmail(ADMIN_EMAIL);
    if (!target) return res.status(404).json({ error: "target account not found (no owner account yet?)", code: "NO_TARGET" });
    if (target.userId === req.params.id) return res.status(400).json({ error: "cannot merge an account into itself" });
    const merged = await store.mergeAccounts(req.params.id, target.userId);
    if (!merged) return res.status(404).json({ error: "user not found" });
    await sockets.accountMerged(merged);
    console.log(`[admin] merged account ${req.params.id} into ${target.userId}`);
    res.json({ ok: true, into: merged.into, lists: merged.touchedLists.length, droppedEmptyLists: merged.droppedLists.length });
  }));

  router.get("/lists", handle(async (_req, res) => {
    res.json({ lists: await store.adminListLists() });
  }));

  router.delete("/lists/:id", handle(async (req, res) => {
    if (!ID_RE.test(req.params.id)) return res.status(400).json({ error: "invalid list id" });
    const list = await store.adminDeleteList(req.params.id);
    if (!list) return res.status(404).json({ error: "list not found" });
    await sockets.listDeleted(list);
    res.json({ ok: true, members: list.members.length });
  }));

  router.post("/cleanup", handle(async (_req, res) => {
    const { cutoff, deleted, byList } = await store.purgeCompleted(CLEANUP_AGE_MS);
    sockets.itemsPurged(byList);
    console.log(`[admin] cleanup removed ${deleted} checked items older than ${new Date(cutoff).toISOString()}`);
    res.json({ ok: true, deleted, lists: Object.keys(byList).length, cutoff });
  }));

  /* Deletes accounts unused for 90 days that hold nothing (also runs daily: startDailyCleanup). */
  router.post("/cleanup-accounts", handle(async (_req, res) => {
    const { deleted, more } = await removeAbandonedAccounts(sockets);
    console.log(`[admin] removed ${deleted} abandoned accounts`);
    res.json({ ok: true, deleted, more });
  }));

  /* AI Chef answers people reported from the app (newest first). */
  router.get("/ai-reports", handle(async (_req, res) => {
    res.json({ reports: await store.listAiReports() });
  }));

  /* "Handled": the report is deleted. */
  router.delete("/ai-reports/:id", handle(async (req, res) => {
    if (!ID_RE.test(req.params.id)) return res.status(400).json({ error: "invalid report id" });
    if (!(await store.deleteAiReport(req.params.id))) return res.status(404).json({ error: "report not found" });
    res.json({ ok: true });
  }));

  /* People who offered to test on Google Play, and the switch for the invitation in the app (testers.js). */
  router.get("/testers", handle(async (_req, res) => {
    const [open, requests] = await Promise.all([testers.isOpen(), store.listTesterRequests()]);
    res.json({ open, requests });
  }));

  router.post("/testers/open", handle(async (req, res) => {
    if (typeof req.body?.open !== "boolean") return res.status(400).json({ error: "open must be true or false" });
    await testers.setOpen(req.body.open);
    console.log(`[admin] the invitation to test on Google Play is ${req.body.open ? "on" : "off"}`);
    res.json({ ok: true, open: req.body.open });
  }));

  /* { userIds }: the owner added these people to the testers' group; their app now shows the install link. */
  router.post("/testers/added", handle(async (req, res) => {
    const userIds = req.body?.userIds;
    if (!Array.isArray(userIds) || userIds.length > 200 || !userIds.every((id) => typeof id === "string" && ID_RE.test(id))) {
      return res.status(400).json({ error: "invalid user ids" });
    }
    res.json({ ok: true, marked: await store.markTestersAdded(userIds) });
  }));

  router.delete("/testers/:id", handle(async (req, res) => {
    if (!ID_RE.test(req.params.id)) return res.status(400).json({ error: "invalid user id" });
    if (!(await store.deleteTesterRequest(req.params.id))) return res.status(404).json({ error: "request not found" });
    res.json({ ok: true });
  }));

  router.get("/export", handle(async (_req, res) => {
    const dump = await store.exportAll();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    res.set("Content-Disposition", `attachment; filename="shopping-backup-${stamp}.json"`);
    res.json(dump);
  }));

  return router;
}

/* Deletes accounts unused for 90 days that hold nothing (see store.findAbandonedAccounts), up to 500 at a time. */
async function removeAbandonedAccounts(sockets) {
  const ids = await store.findAbandonedAccounts(ABANDONED_AGE_MS);
  let deleted = 0;
  for (const userId of ids) {
    const result = await store.adminDeleteUser(userId);
    if (!result) continue;
    await sockets.userDeleted(result);
    deleted++;
  }
  return { deleted, more: ids.length >= 500 };
}

/*
 * The same account cleanup once a day on its own (first a few minutes after start), so
 * the database doesn't depend on someone pressing the button. Only accounts that hold
 * nothing are removed; checked items are never purged automatically. AI answer reports
 * and test volunteers older than 180 days are deleted too (the privacy policy promises it).
 */
const DAILY_MS = 24 * 60 * 60 * 1000;
const AI_REPORT_MAX_AGE_MS = 180 * DAILY_MS;
const TESTER_MAX_AGE_MS = 180 * DAILY_MS;
function startDailyCleanup(sockets, { firstDelayMs = 5 * 60 * 1000 } = {}) {
  const run = async () => {
    if (!store.isReady()) return;
    try {
      const { deleted } = await removeAbandonedAccounts(sockets);
      if (deleted) console.log(`[cleanup] removed ${deleted} abandoned accounts`);
    } catch (err) {
      console.error("[cleanup] abandoned accounts failed:", err.message);
    }
    try {
      const removed = await store.purgeOldAiReports(AI_REPORT_MAX_AGE_MS);
      if (removed) console.log(`[cleanup] removed ${removed} AI reports older than 180 days`);
    } catch (err) {
      console.error("[cleanup] old AI reports failed:", err.message);
    }
    try {
      const removed = await store.purgeOldTesterRequests(TESTER_MAX_AGE_MS);
      if (removed) console.log(`[cleanup] removed ${removed} test volunteers older than 180 days`);
    } catch (err) {
      console.error("[cleanup] old test volunteers failed:", err.message);
    }
  };
  const first = setTimeout(run, firstDelayMs);
  const timer = setInterval(run, DAILY_MS);
  first.unref();
  timer.unref();
  return { stop() { clearTimeout(first); clearInterval(timer); } };
}

/* Startup diagnostics for server.js. Safe to log: no key material, only name/length/reason. */
function describeAdminConfig() {
  const lines = [];
  if (ENABLED) {
    lines.push(`ADMIN_SECRET_KEY: OK (${keyConfig.length} chars, from ${keyConfig.source}) — admin API enabled for ${ADMIN_EMAIL}`);
  } else {
    const detail = keyConfig.reason === "too_short"
      ? ` (got ${keyConfig.length}, need at least ${MIN_KEY_LENGTH})`
      : "";
    lines.push(`ADMIN_SECRET_KEY: ${keyConfig.reason.toUpperCase()}${detail} — admin API DISABLED. ` +
      "Set it in Render → Environment and redeploy.");
  }
  keyConfig.notes.forEach((n) => lines.push(`ADMIN_SECRET_KEY: note: ${n}`));
  return { ok: ENABLED, lines };
}

module.exports = adminRouter;
module.exports.describeAdminConfig = describeAdminConfig;
module.exports.startDailyCleanup = startDailyCleanup;
module.exports.loadAdminKey = loadAdminKey;
module.exports.verifyAdminSession = (token) => ENABLED && verifyToken(token);
