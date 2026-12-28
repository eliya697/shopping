"use strict";

const http = require("http");
const express = require("express");
const cors = require("cors");
const { Server } = require("socket.io");

const store = require("./db");
const attachSockets = require("./sockets");
const adminRouter = require("./admin");
const aiRouter = require("./ai");
const pairingRouter = require("./pairing");
const authRouter = require("./auth");
const { createNotifier, pushRouter } = require("./notify");
const { slidingWindow, clientIp } = require("./rate-limit");
const { securityLog } = require("./security-log");
const { startKeepAlive } = require("./keep-alive");
const { startMailKeyCheck } = require("./mail");
const { testersRouter } = require("./testers");

const PORT = Number(process.env.PORT) || 3000;

/*
 * Startup report of the environment this process actually received. Values of
 * secrets are never printed — only set/missing and length. Variable names are
 * JSON-quoted so a stray space or typo in a name is visible in the Render logs.
 */
function logEnvDiagnostics() {
  const env = process.env;
  const secret = (name) => (env[name] ? `set (${env[name].length} chars)` : "MISSING");
  const lines = [
    `platform: ${env.RENDER ? "Render" : "local"}${env.RENDER_SERVICE_NAME ? ` (service ${env.RENDER_SERVICE_NAME})` : ""}, node ${process.version}`,
    `PORT: ${PORT}`,
    `ALLOWED_ORIGINS: ${env.ALLOWED_ORIGINS || "MISSING (localhost only)"}`,
    `TURSO_DATABASE_URL: ${env.TURSO_DATABASE_URL
      ? `set (${env.TURSO_DATABASE_URL.replace(/^(\w+:\/\/[^/?]+).*$/, "$1")})`
      : "MISSING — using a local SQLite file" + (env.RENDER ? " (DATA WILL BE LOST on Render)" : "")}`,
    `TURSO_AUTH_TOKEN: ${secret("TURSO_AUTH_TOKEN")}`,
    `GOOGLE_CLIENT_ID: ${env.GOOGLE_CLIENT_ID ? "set" : "MISSING — Sign in with Google disabled"}`,
    `VAPID keys: ${env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY ? "set" : "MISSING — web push notifications disabled"}`,
    `FCM_SERVICE_ACCOUNT: ${env.FCM_SERVICE_ACCOUNT ? "set" : "MISSING — no push notifications in the Android app"}`,
    `BREVO_API_KEY / MAIL_FROM: ${env.BREVO_API_KEY && env.MAIL_FROM ? `set (sender ${env.MAIL_FROM.trim()})` : "MISSING — \"forgot password\" emails disabled (Google and device codes still work)"}`,
    `GEMINI_API_KEY: ${env.GEMINI_API_KEY ? `set (${env.GEMINI_API_KEY.length} chars${/^\s|\s$|^["']/.test(env.GEMINI_API_KEY) ? ", has spaces/quotes around it — they are stripped" : ""})` : "MISSING — AI assistant disabled"}${env.GEMINI_MODEL ? `, model ${env.GEMINI_MODEL}` : ""}`,
    ...adminRouter.describeAdminConfig().lines,
  ];
  // Near-misses like "ADMIN_SECRET_KEY " or "admin_secret_key" are the usual reason a key "isn't set".
  const expected = new Set(["ADMIN_SECRET_KEY", "ADMIN_EMAIL", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN", "GEMINI_API_KEY", "GEMINI_MODEL", "GOOGLE_CLIENT_ID", "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT", "FCM_SERVICE_ACCOUNT", "BREVO_API_KEY", "MAIL_FROM", "MAIL_FROM_NAME"]);
  const lookalikes = Object.keys(env).filter((k) => /admin|secret|turso|gemini|google|vapid|fcm|firebase|brevo|mail_/i.test(k) && !expected.has(k));
  if (lookalikes.length) lines.push(`similar variable names present: ${lookalikes.map((k) => JSON.stringify(k)).join(", ")}`);
  lines.forEach((l) => console.log(`[env] ${l}`));
}
logEnvDiagnostics();

/* ---------- CORS ----------
 * ALLOWED_ORIGINS is a comma-separated list, e.g.
 *   https://eliya697.github.io,http://localhost:5173
 * Note: a GitHub Pages origin never includes the repo path.
 * localhost / 127.0.0.1 on any port is always allowed for development.
 */
const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((o) => o.trim().replace(/\/+$/, ""))
  .filter(Boolean);
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

function checkOrigin(origin, callback) {
  // Requests without an Origin header (curl, health checks) are fine.
  if (!origin || LOCAL_ORIGIN.test(origin) || allowedOrigins.includes(origin)) return callback(null, true);
  callback(new Error(`Origin ${origin} not allowed by CORS`));
}
const corsOptions = { origin: checkOrigin, methods: ["GET", "POST", "DELETE"] };

/* ---------- Express + Socket.io ---------- */
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: corsOptions,
  pingInterval: 25000,
  pingTimeout: 20000,
});
const notifier = createNotifier({ io });
const sockets = attachSockets(io, notifier);

app.set("trust proxy", 1); // behind a proxy; per-person limits use clientIp() (rate-limit.js), not req.ip
app.disable("x-powered-by");
/* This server only answers data: nothing it sends should be run, framed or guessed to be another type. */
app.use((_req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "Strict-Transport-Security": "max-age=31536000",
  });
  next();
});
app.use(cors(corsOptions));
app.use("/api/ai", aiRouter()); // before the global parser: chat history needs a larger body limit
app.use(express.json({ limit: "10kb" }));

app.get("/", (_req, res) => res.type("text").send("Shopping list server is running."));
/*
 * Health / keep-alive pings (Render's health check, cron-job.org, the app's wake-up ping,
 * the server's own keep-alive in keep-alive.js).
 * Always 200, even during a cold start, and never touches the database; `db` tells its state.
 * A 503 on this path therefore comes from Render (service asleep, waking or suspended), not from here.
 * GET and HEAD both work (Express answers HEAD for GET routes).
 */
app.get(["/api/ping", "/health"], (_req, res) => {
  res.set("Cache-Control", "no-store").status(200).json({
    status: "ok",
    timestamp: new Date().toISOString(),
    ok: true, // older app versions read these two
    time: Date.now(),
    db: store.isReady() ? "ready" : "connecting",
  });
});

/* Until the database answers, say "try again" — never "not found". */
function requireDb(_req, res, next) {
  if (store.isReady()) return next();
  res.set("Retry-After", "3").status(503).json({ error: "server is starting, try again", code: "SERVER_UNAVAILABLE" });
}

/* Account creation: 20 per IP per hour. */
const registerLimit = slidingWindow({ limit: 20, windowMs: 60 * 60 * 1000, name: "guest sign-ups" });

app.post("/api/register", requireDb, async (req, res) => {
  if (registerLimit.hit(clientIp(req))) return res.status(429).json({ error: "too many accounts, try later" });
  const username = typeof req.body?.username === "string" ? req.body.username.trim().slice(0, 30) : "";
  if (!username) return res.status(400).json({ error: "username is required" });
  const { user, token, listId } = await store.createUser(username);
  res.status(201).json({ user, token, listId });
});

/*
 * Invite preview: the list's name and who it belongs to, so the welcome screen can say
 * "Dana invited you to Home". Anyone holding the link can join the list anyway, so this
 * tells them nothing more. 8-character codes and 30 lookups per IP per 10 minutes keep
 * guessing codes pointless.
 */
const invitePreviewLimit = slidingWindow({ limit: 30, windowMs: 10 * 60 * 1000, name: "invite code lookups" });

app.get("/api/invite/:code", requireDb, async (req, res) => {
  if (invitePreviewLimit.hit(clientIp(req))) return res.status(429).json({ error: "too many requests, try later" });
  const listId = await store.findListIdByCode(req.params.code);
  const list = listId && (await store.getList(listId));
  if (!list) return res.status(404).json({ error: "invalid code", code: "INVALID_CODE" });
  const owner = list.members.find((m) => m.userId === list.ownerId);
  res.set("Cache-Control", "no-store").json({
    listName: list.name,
    ownerName: owner ? owner.username : "",
    memberCount: list.members.length,
  });
});

/* Used by the "connect another device" flow to validate a pasted code. */
app.get("/api/me", requireDb, async (req, res) => {
  const token = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const user = await store.findUserByToken(token);
  if (!user) return res.status(401).json({ error: "invalid code", code: "INVALID_TOKEN" });
  store.touchUser(user.userId).catch(() => {});
  res.json({ user, account: await store.getAccountInfo(user.userId), lists: await store.getListsForUser(user.userId) });
});

const adminRefusals = slidingWindow({ limit: 5, windowMs: 15 * 60 * 1000 }); // only keeps the log short
function refusedAdmin(req, why) {
  const ip = clientIp(req);
  if (!adminRefusals.hit(ip)) securityLog("refused admin request", ip, why);
}

/*
 * RBAC guard for /api/admin/*. Passes:
 *   - a dashboard session token (from /api/admin/login), or
 *   - the token of the app account whose role is "owner" (see roles.js).
 * No/unknown credentials -> 401; a valid account that isn't the owner -> 403.
 */
async function requireAdmin(req, res, next) {
  const token = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return res.status(401).json({ error: "authentication required", code: "ADMIN_UNAUTHORIZED" });
  if (adminRouter.verifyAdminSession(token)) {
    req.admin = { via: "session" };
    return next();
  }
  if (!store.isReady()) {
    return res.set("Retry-After", "3").status(503).json({ error: "server is starting, try again", code: "SERVER_UNAVAILABLE" });
  }
  const user = await store.findUserByToken(token);
  if (!user) {
    refusedAdmin(req, "with an unknown or expired session");
    return res.status(401).json({ error: "admin session invalid or expired", code: "ADMIN_UNAUTHORIZED" });
  }
  if (!user.isAdmin) {
    refusedAdmin(req, `from account ${user.userId}, which isn't the owner`);
    return res.status(403).json({ error: "forbidden: owner only", code: "FORBIDDEN" });
  }
  req.admin = { via: "owner", user };
  next();
}

app.use("/api/pair", pairingRouter());
app.use("/api/auth", authRouter(sockets));
app.use("/api/push", pushRouter(notifier));
app.use("/api/testers", testersRouter());
app.use("/api/admin", adminRouter(sockets, requireAdmin));

app.use((err, _req, res, _next) => {
  if (err.message?.includes("CORS")) return res.status(403).json({ error: err.message });
  // Client mistakes (malformed JSON, body too large…) keep their 4xx status.
  const status = err.status || err.statusCode;
  if (status >= 400 && status < 500) return res.status(status).json({ error: err.expose ? err.message : "bad request" });
  console.error(err);
  // Most unexpected failures here are the database being unreachable: tell clients to retry.
  res.status(503).json({ error: "server error", code: "SERVER_UNAVAILABLE" });
});

/* ---------- Start ---------- */
server.listen(PORT, () => {
  console.log(`Server listening on :${PORT} (database: ${store.mode})`);
  console.log(`Allowed origins: ${allowedOrigins.join(", ") || "(localhost only)"}`);
});
store.init(); // connects + migrates in the background, retrying until the database answers
aiRouter.checkGemini(); // logs whether the Gemini key works and which model will be used
const keepAlive = startKeepAlive(); // on Render only: pings our own public URL so the free instance never idles
const mailKeyCheck = startMailKeyCheck(); // uses the Brevo key every few days, or it expires after 90 idle days
const dailyCleanup = adminRouter.startDailyCleanup(sockets); // abandoned empty guest accounts, once a day

/*
 * Render stops (or spins down) the instance with SIGTERM. Notifications still in their
 * batching window (notify.js, ~8 s) are sent now, before the database closes; only a
 * hard crash loses them.
 */
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  setTimeout(() => process.exit(0), 10000).unref();
  keepAlive.stop();
  mailKeyCheck.stop();
  dailyCleanup.stop();
  io.close();
  const closed = new Promise((resolve) => server.close(resolve));
  await notifier.flushAll().catch(() => {});
  await closed;
  store.close();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
