"use strict";

/*
 * Persistence layer on libSQL (Turso).
 *
 * Production (Render): TURSO_DATABASE_URL=libsql://<db>-<org>.turso.io + TURSO_AUTH_TOKEN.
 *   The data lives in Turso, so Render's ephemeral disk being wiped on spin-down
 *   no longer loses users, tokens or lists.
 * Development / tests: without TURSO_DATABASE_URL a local SQLite file is used
 *   (DB_PATH, default server/data/shopping.db). Same SQL dialect, same schema.
 *
 * Every export is async. Multi-statement writes go through client.batch(..., "write"),
 * which runs them as one atomic transaction in a single round trip.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { createClient } = require("@libsql/client");
const { roleForEmail, normalizeEmail } = require("./roles");

const REMOTE_URL = (process.env.TURSO_DATABASE_URL || "").trim();
const LOCAL_PATH = process.env.DB_PATH || path.join(__dirname, "data", "shopping.db");

let url = REMOTE_URL;
if (!url) {
  fs.mkdirSync(path.dirname(LOCAL_PATH), { recursive: true });
  url = "file:" + LOCAL_PATH;
  if (process.env.RENDER) {
    console.warn(
      "[db] WARNING: TURSO_DATABASE_URL is not set. Using a local file on Render's ephemeral disk — " +
        "ALL DATA WILL BE LOST when the instance spins down."
    );
  }
}

const client = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN || undefined });
const mode = REMOTE_URL ? "turso" : "local-file";

/* ---------- Tiny query helpers ---------- */
const q = (sql, args = []) => ({ sql, args });
const all = async (sql, args) => (await client.execute(q(sql, args))).rows;
const get = async (sql, args) => (await client.execute(q(sql, args))).rows[0];
const run = async (sql, args) => (await client.execute(q(sql, args))).rowsAffected;
const writeBatch = (stmts) => client.batch(stmts, "write");
const readBatch = (stmts) => client.batch(stmts, "read");

/* ---------- Schema + additive migrations (safe on every start) ---------- */
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    user_id     TEXT PRIMARY KEY,
    username    TEXT NOT NULL,
    token_hash  TEXT NOT NULL UNIQUE,
    created_at  INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS lists (
    list_id     TEXT PRIMARY KEY,
    owner_id    TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    created_at  INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS list_members (
    list_id     TEXT NOT NULL REFERENCES lists(list_id) ON DELETE CASCADE,
    user_id     TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    joined_at   INTEGER NOT NULL,
    PRIMARY KEY (list_id, user_id)
  )`,
  "CREATE INDEX IF NOT EXISTS idx_members_user ON list_members(user_id)",
  `CREATE TABLE IF NOT EXISTS items (
    item_id      TEXT PRIMARY KEY,
    list_id      TEXT NOT NULL REFERENCES lists(list_id) ON DELETE CASCADE,
    text         TEXT NOT NULL,
    category     TEXT NOT NULL DEFAULT 'misc',
    qty          INTEGER NOT NULL DEFAULT 1,
    is_completed INTEGER NOT NULL DEFAULT 0,
    added_by     TEXT,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS idx_items_list ON items(list_id)",
  /*
   * Extra device tokens of an account, besides users.token_hash. Filled when one
   * account is merged into another (owner recovery): the merged account's tokens
   * keep working and now sign in as the surviving account.
   */
  `CREATE TABLE IF NOT EXISTS user_tokens (
    token_hash  TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    created_at  INTEGER NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS idx_user_tokens_user ON user_tokens(user_id)",
  /* Web Push subscriptions: one row per browser/device that turned notifications on. */
  `CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint    TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    p256dh      TEXT NOT NULL,
    auth        TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id)",
  /* "Forgot password": one live 6-digit code per email (only a hash of it is stored). */
  `CREATE TABLE IF NOT EXISTS password_resets (
    email       TEXT PRIMARY KEY,
    code_hash   TEXT NOT NULL,
    expires_at  INTEGER NOT NULL,
    attempts    INTEGER NOT NULL DEFAULT 0
  )`,
  /*
   * "Report this answer" in AI Chef (Google Play's AI-generated content policy): the
   * question and answer as the person saw them, for the owner to review in admin.html.
   * Deleted with the account, when the owner marks one handled, and after 180 days.
   */
  `CREATE TABLE IF NOT EXISTS ai_reports (
    report_id   TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL,
    reason      TEXT NOT NULL,
    note        TEXT NOT NULL DEFAULT '',
    question    TEXT NOT NULL DEFAULT '',
    answer      TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS idx_ai_reports_created ON ai_reports(created_at)",
  "CREATE INDEX IF NOT EXISTS idx_ai_reports_user ON ai_reports(user_id)",
  /*
   * People who offered to test the app on Google Play (see testers.js): the address of
   * their Google account, when the owner added it to the testers' group, and when they first
   * and last opened the version installed from Google Play. Deleted with the account, by the
   * owner, and after 180 days.
   */
  `CREATE TABLE IF NOT EXISTS tester_requests (
    user_id     TEXT PRIMARY KEY,
    email       TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    added_at    INTEGER,
    installed_at INTEGER,
    opened_at   INTEGER
  )`,
  /* Switches the owner sets from admin.html. */
  `CREATE TABLE IF NOT EXISTS app_settings (
    key         TEXT PRIMARY KEY,
    value       TEXT NOT NULL
  )`,
];

async function columnsOf(table) {
  return new Set((await all(`PRAGMA table_info(${table})`)).map((c) => c.name));
}

async function migrate() {
  await writeBatch(SCHEMA);

  const listCols = await columnsOf("lists");
  const itemCols = await columnsOf("items");
  const userCols = await columnsOf("users");
  const testerCols = await columnsOf("tester_requests");
  const steps = [];
  if (!listCols.has("name")) steps.push("ALTER TABLE lists ADD COLUMN name TEXT");
  if (!listCols.has("share_code")) steps.push("ALTER TABLE lists ADD COLUMN share_code TEXT");
  if (!itemCols.has("quantity")) {
    // v1 stored an integer counter; 1 meant "no quantity given".
    steps.push("ALTER TABLE items ADD COLUMN quantity TEXT NOT NULL DEFAULT ''");
    steps.push("UPDATE items SET quantity = CAST(qty AS TEXT) WHERE qty > 1");
  }
  if (!itemCols.has("notes")) steps.push("ALTER TABLE items ADD COLUMN notes TEXT NOT NULL DEFAULT ''");
  if (!userCols.has("last_seen_at")) steps.push("ALTER TABLE users ADD COLUMN last_seen_at INTEGER");
  // Verified email: set only through the owner claim (see roles.js). NULL for everyone else.
  if (!userCols.has("email")) steps.push("ALTER TABLE users ADD COLUMN email TEXT");
  // Google account linked by POST /api/auth/google: its stable id ("sub") and profile picture.
  if (!userCols.has("google_sub")) steps.push("ALTER TABLE users ADD COLUMN google_sub TEXT");
  if (!userCols.has("avatar_url")) steps.push("ALTER TABLE users ADD COLUMN avatar_url TEXT");
  // Email + password sign-in. login_email is what the person typed (not verified, so it
  // never grants a role — that's `email`); password_hash is scrypt (see auth.js).
  if (!userCols.has("login_email")) steps.push("ALTER TABLE users ADD COLUMN login_email TEXT");
  if (!userCols.has("password_hash")) steps.push("ALTER TABLE users ADD COLUMN password_hash TEXT");
  if (!testerCols.has("installed_at")) steps.push("ALTER TABLE tester_requests ADD COLUMN installed_at INTEGER");
  if (!testerCols.has("opened_at")) steps.push("ALTER TABLE tester_requests ADD COLUMN opened_at INTEGER");
  steps.push("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub)");
  steps.push("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_login_email ON users(login_email)");
  steps.push("CREATE UNIQUE INDEX IF NOT EXISTS idx_lists_share_code ON lists(share_code)");
  steps.push("CREATE INDEX IF NOT EXISTS idx_items_completed ON items(is_completed, updated_at)");
  steps.push("CREATE INDEX IF NOT EXISTS idx_lists_owner ON lists(owner_id)");
  await writeBatch(steps);
}

/*
 * Connection state. The server starts listening immediately (so Render's health
 * check passes during a cold start) and keeps retrying the database in the
 * background. Until `ready` is true, sockets are told "server_unavailable" —
 * never "invalid token" — so clients keep their accounts and just wait.
 */
const state = { ready: false, lastError: null, connectedAt: null };
let initPromise = null;

function init() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        await migrate();
        state.ready = true;
        state.lastError = null;
        state.connectedAt = Date.now();
        console.log(`[db] ready (${mode})`);
        return;
      } catch (err) {
        state.lastError = err.message;
        const delay = Math.min(30000, 1000 * 2 ** Math.min(attempt, 5));
        console.error(`[db] init attempt ${attempt} failed: ${err.message}; retrying in ${delay / 1000}s`);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  })();
  return initPromise;
}

const isReady = () => state.ready;

async function ping() {
  const started = Date.now();
  await client.execute("SELECT 1");
  return Date.now() - started;
}

/* ---------- Helpers ---------- */
const hashToken = (token) => crypto.createHash("sha256").update(String(token)).digest("hex");

/* 8 chars from an alphabet without look-alikes (0/O, 1/I/L). ~40 bits. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function newShareCode() {
  let code = "";
  for (let i = 0; i < 8; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return code;
}
const normalizeCode = (code) => String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const normalizeText = (t) => String(t).trim().toLowerCase().replace(/\s+/g, " ");

/* ---------- Row -> API shape ---------- */
/* The email itself never leaves the server: clients only see the role derived from it. */
const toUser = (r) => r && {
  userId: r.user_id,
  username: r.username,
  createdAt: r.created_at,
  avatarUrl: r.avatar_url || null,
  googleLinked: !!r.google_sub,
  ...roleForEmail(r.email),
};
/* Columns toUser needs, for SELECTs on users (aliased "u" where joined). */
const USER_COLS = "user_id, username, created_at, email, google_sub, avatar_url";
const U_USER_COLS = "u.user_id, u.username, u.created_at, u.email, u.google_sub, u.avatar_url";
const toItem = (r) => r && {
  itemId: r.item_id,
  listId: r.list_id,
  text: r.text,
  category: r.category,
  quantity: r.quantity,
  notes: r.notes,
  qty: parseInt(r.quantity, 10) || 1, // for clients from before free-text quantities
  isCompleted: !!r.is_completed,
  addedBy: r.added_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
};

const SQL = {
  insertUser: "INSERT INTO users (user_id, username, token_hash, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)",
  insertList: "INSERT INTO lists (list_id, owner_id, name, created_at) VALUES (?, ?, ?, ?)",
  insertMember: "INSERT OR IGNORE INTO list_members (list_id, user_id, joined_at) VALUES (?, ?, ?)",
  listById: "SELECT list_id, owner_id, name, share_code, created_at FROM lists WHERE list_id = ?",
  membersOf: `
    SELECT u.user_id, u.username, COALESCE(u.last_seen_at, u.created_at) AS seen_at FROM list_members m
    JOIN users u ON u.user_id = m.user_id
    WHERE m.list_id = ? ORDER BY m.joined_at`,
  itemById: "SELECT * FROM items WHERE item_id = ? AND list_id = ?",
};

/* Deleting a list without relying on ON DELETE CASCADE (foreign_keys is a per-connection pragma). */
const deleteListStmts = (listId) => [
  q("DELETE FROM items WHERE list_id = ?", [listId]),
  q("DELETE FROM list_members WHERE list_id = ?", [listId]),
  q("DELETE FROM lists WHERE list_id = ?", [listId]),
];

/* ---------- Users ---------- */
async function createUser(username) {
  const now = Date.now();
  const userId = crypto.randomUUID();
  const listId = crypto.randomUUID();
  const token = crypto.randomBytes(32).toString("base64url");
  await writeBatch([
    q(SQL.insertUser, [userId, username, hashToken(token), now, now]),
    q(SQL.insertList, [listId, userId, null, now]),
    q(SQL.insertMember, [listId, userId, now]),
  ]);
  return { user: { userId, username, createdAt: now, ...roleForEmail(null) }, token, listId };
}

/*
 * Returns the user, or null when the token is definitively unknown.
 * Throws when the database can't be reached — callers must NOT treat that as "unknown".
 */
async function findUserByToken(token) {
  if (!token) return null;
  const hash = hashToken(token);
  return toUser(await get(`
    SELECT ${USER_COLS} FROM users WHERE token_hash = ?
    UNION ALL
    SELECT ${U_USER_COLS}
      FROM user_tokens t JOIN users u ON u.user_id = t.user_id
     WHERE t.token_hash = ?
    LIMIT 1`, [hash, hash]));
}
const findUserById = async (userId) =>
  toUser(await get(`SELECT ${USER_COLS} FROM users WHERE user_id = ?`, [userId]));

/* Emails are compared trimmed and case-insensitively everywhere (rows from older versions may not be normalized). */
const EMAIL_MATCH = "email IS NOT NULL AND lower(trim(email)) = ?";

/* The account currently holding this verified email (most recently active one if, from older data, several do). */
const findUserByEmail = async (email) =>
  toUser(await get(
    `SELECT ${USER_COLS} FROM users WHERE ${EMAIL_MATCH}
     ORDER BY COALESCE(last_seen_at, created_at) DESC LIMIT 1`,
    [normalizeEmail(email)]
  ));

/*
 * Attach a verified email to an account, taking it off any other account first, so
 * at most one account can ever hold the owner email. Callers must have verified it.
 */
async function setVerifiedEmail(userId, email) {
  const clean = normalizeEmail(email);
  const [, updated] = await writeBatch([
    q(`UPDATE users SET email = NULL WHERE ${EMAIL_MATCH} AND user_id <> ?`, [clean, userId]),
    q("UPDATE users SET email = ? WHERE user_id = ?", [clean, userId]),
  ]);
  return updated.rowsAffected > 0 ? findUserById(userId) : null;
}

const findUserByGoogleSub = async (sub) =>
  sub ? toUser(await get(`SELECT ${USER_COLS} FROM users WHERE google_sub = ?`, [String(sub)])) : null;

/*
 * Links a Google account to an account. The caller verified the Google ID token, so
 * its email (when Google marked it verified) becomes the account's verified email —
 * which is what makes ADMIN_EMAIL's Google account the owner (roles.js). The email and
 * the Google id are taken off any other account first: each belongs to one account.
 */
async function linkGoogle(userId, { sub, email, avatarUrl }) {
  const clean = email ? normalizeEmail(email) : null;
  const stmts = [q("UPDATE users SET google_sub = NULL WHERE google_sub = ? AND user_id <> ?", [String(sub), userId])];
  if (clean) stmts.push(q(`UPDATE users SET email = NULL WHERE ${EMAIL_MATCH} AND user_id <> ?`, [clean, userId]));
  stmts.push(q("UPDATE users SET google_sub = ?, email = COALESCE(?, email), avatar_url = ?, last_seen_at = ? WHERE user_id = ?",
    [String(sub), clean, avatarUrl || null, Date.now(), userId]));
  await writeBatch(stmts);
  return findUserById(userId);
}

/* A new sign-in token for one more device of an existing account (e.g. after Google sign-in). */
async function issueDeviceToken(userId) {
  const token = crypto.randomBytes(32).toString("base64url");
  await run("INSERT INTO user_tokens (token_hash, user_id, created_at) VALUES (?, ?, ?)", [hashToken(token), userId, Date.now()]);
  return token;
}

/*
 * Signs out every other device of the account: `keepToken` (one of its tokens) becomes
 * its only token. After a password change or reset, and "sign out other devices".
 */
async function keepOnlyToken(userId, keepToken) {
  await writeBatch([
    q("UPDATE users SET token_hash = ? WHERE user_id = ?", [hashToken(keepToken), userId]),
    q("DELETE FROM user_tokens WHERE user_id = ?", [userId]),
  ]);
}

/* ---------- Email + password sign-in ---------- */
const normalizeLoginEmail = (email) => String(email || "").trim().toLowerCase();

/* { user, passwordHash } of the account that signs in with this email, or null. */
async function findPasswordAccount(email) {
  const row = await get(`SELECT ${USER_COLS}, password_hash FROM users WHERE login_email = ?`, [normalizeLoginEmail(email)]);
  return row ? { user: toUser(row), passwordHash: row.password_hash || null } : null;
}

/*
 * Taken: another account signs in with this email, or carries it as its verified (Google)
 * email. `exceptUserId`: the account asking, which may add its own Google email as a sign-in.
 */
async function emailInUse(email, exceptUserId = "") {
  const clean = normalizeLoginEmail(email);
  return !!(await get(`SELECT 1 AS x FROM users WHERE (login_email = ? OR (${EMAIL_MATCH})) AND user_id <> ? LIMIT 1`,
    [clean, clean, exceptUserId || ""]));
}

/* Gives an account an email + password sign-in. False when another account already signs in with that email. */
async function setPasswordLogin(userId, email, passwordHash) {
  try {
    return (await run("UPDATE users SET login_email = ?, password_hash = ? WHERE user_id = ?",
      [normalizeLoginEmail(email), passwordHash, userId])) > 0;
  } catch (e) {
    if (String(e.message).includes("UNIQUE")) return false;
    throw e;
  }
}
const setPasswordHash = (userId, passwordHash) => run("UPDATE users SET password_hash = ? WHERE user_id = ?", [passwordHash, userId]);
const getPasswordHash = async (userId) => (await get("SELECT password_hash FROM users WHERE user_id = ?", [userId]))?.password_hash || null;

/* How this account can sign in. Only for the account's own devices — never sent to other list members. */
async function getAccountInfo(userId) {
  const r = await get("SELECT login_email, password_hash, google_sub, email FROM users WHERE user_id = ?", [userId]);
  if (!r) return null;
  return {
    loginEmail: r.login_email || null,
    hasPassword: !!r.password_hash,
    googleLinked: !!r.google_sub,
    googleEmail: r.google_sub ? r.email || null : null,
  };
}

/* "Forgot password" codes: only a hash is stored, one live code per email. */
const saveResetCode = (email, codeHash, expiresAt) => run(
  `INSERT INTO password_resets (email, code_hash, expires_at, attempts) VALUES (?, ?, ?, 0)
   ON CONFLICT(email) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0`,
  [normalizeLoginEmail(email), codeHash, expiresAt]);
/*
 * Uses up one of the live code's tries and returns the code's hash; null when there is no
 * code, it expired, or its tries are gone. One statement, so guesses that arrive together
 * can't share a try.
 */
async function takeResetTry(email, maxTries) {
  const r = await get(
    `UPDATE password_resets SET attempts = attempts + 1
      WHERE email = ? AND attempts < ? AND expires_at > ? RETURNING code_hash`,
    [normalizeLoginEmail(email), maxTries, Date.now()]);
  return r ? r.code_hash : null;
}
const deleteResetCode = (email) => run("DELETE FROM password_resets WHERE email = ?", [normalizeLoginEmail(email)]);

/*
 * Folds account `fromId` into `intoId`, atomically:
 *   - every device token of `from` becomes a token of `into` (no device is signed out;
 *     it simply is `into` from its next request on),
 *   - lists `from` owns change owner, its memberships move over, its items' "added by" too,
 *   - its auto-created empty list (no items, no other members) is dropped instead of kept,
 *   - the `from` account is deleted.
 * `into` keeps its own role/email. Returns what changed (for socket notifications), or null.
 */
async function mergeAccounts(fromId, intoId) {
  if (!fromId || !intoId || fromId === intoId) return null;
  const fromRow = await get("SELECT google_sub, avatar_url, login_email, password_hash FROM users WHERE user_id = ?", [fromId]);
  const [from, into] = await Promise.all([findUserById(fromId), findUserById(intoId)]);
  if (!from || !into || !fromRow) return null;

  const [ownedRes, memberRes] = await readBatch([
    q(`SELECT l.list_id,
              (SELECT COUNT(*) FROM items i WHERE i.list_id = l.list_id) AS item_count,
              (SELECT COUNT(*) FROM list_members m WHERE m.list_id = l.list_id) AS member_count
         FROM lists l WHERE l.owner_id = ?`, [fromId]),
    q("SELECT list_id FROM list_members WHERE user_id = ?", [fromId]),
  ]);
  const emptySolo = ownedRes.rows
    .filter((r) => Number(r.item_count) === 0 && Number(r.member_count) <= 1)
    .map((r) => r.list_id);
  const movedLists = ownedRes.rows.map((r) => r.list_id).filter((id) => !emptySolo.includes(id));
  const touched = [...new Set([...memberRes.rows.map((r) => r.list_id), ...movedLists])].filter((id) => !emptySolo.includes(id));
  const now = Date.now();

  await writeBatch([
    ...emptySolo.flatMap(deleteListStmts),
    q("INSERT OR IGNORE INTO user_tokens (token_hash, user_id, created_at) SELECT token_hash, ?, ? FROM users WHERE user_id = ?",
      [intoId, now, fromId]),
    q("UPDATE user_tokens SET user_id = ? WHERE user_id = ?", [intoId, fromId]),
    q("UPDATE lists SET owner_id = ? WHERE owner_id = ?", [intoId, fromId]),
    q("INSERT OR IGNORE INTO list_members (list_id, user_id, joined_at) SELECT list_id, ?, joined_at FROM list_members WHERE user_id = ?",
      [intoId, fromId]),
    q("DELETE FROM list_members WHERE user_id = ?", [fromId]),
    q("UPDATE items SET added_by = ? WHERE added_by = ?", [intoId, fromId]),
    q("UPDATE push_subscriptions SET user_id = ? WHERE user_id = ?", [intoId, fromId]),
    q("UPDATE ai_reports SET user_id = ? WHERE user_id = ?", [intoId, fromId]),
    q("UPDATE OR IGNORE tester_requests SET user_id = ? WHERE user_id = ?", [intoId, fromId]), // ignored when `into` volunteered too
    q("DELETE FROM tester_requests WHERE user_id = ?", [fromId]),
    q("UPDATE users SET last_seen_at = ? WHERE user_id = ?", [now, intoId]),
    q("DELETE FROM users WHERE user_id = ?", [fromId]),
    // A Google account linked only to `from` now signs in as `into` (deleted row first: google_sub is unique).
    q("UPDATE users SET google_sub = ?, avatar_url = COALESCE(avatar_url, ?) WHERE user_id = ? AND google_sub IS NULL",
      [fromRow.google_sub, fromRow.avatar_url, intoId]),
    // Same for an email + password sign-in that only `from` had.
    ...(fromRow.login_email
      ? [q("UPDATE users SET login_email = ?, password_hash = ? WHERE user_id = ? AND login_email IS NULL",
        [fromRow.login_email, fromRow.password_hash, intoId])]
      : []),
  ]);
  return { from, into: await findUserById(intoId), touchedLists: touched, droppedLists: emptySolo };
}
const renameUser = (userId, username) => run("UPDATE users SET username = ? WHERE user_id = ?", [username, userId]);
const touchUser = (userId) => run("UPDATE users SET last_seen_at = ? WHERE user_id = ?", [Date.now(), userId]);

/* ---------- Lists ---------- */
/*
 * A list whose owner hasn't opened the app for this long can be taken over by another
 * member (list:claim_owner). Typically the owner lost their phone's storage and is now
 * on a new account, so nobody could manage the shared list anymore.
 */
const OWNER_INACTIVE_MS = 7 * 24 * 60 * 60 * 1000;

async function getList(listId) {
  const [listRes, membersRes] = await readBatch([q(SQL.listById, [listId]), q(SQL.membersOf, [listId])]);
  const row = listRes.rows[0];
  if (!row) return null;
  const owner = membersRes.rows.find((m) => m.user_id === row.owner_id);
  return {
    listId: row.list_id,
    ownerId: row.owner_id,
    name: row.name,
    // Only a yes/no leaves the server, not when anyone was last seen.
    ownerInactive: !owner || Date.now() - Number(owner.seen_at || 0) > OWNER_INACTIVE_MS,
    members: membersRes.rows.map((m) => ({ userId: m.user_id, username: m.username })),
  };
}

/* Makes `userId` (already a member) the list's owner. */
const setListOwner = async (listId, userId) =>
  (await run("UPDATE lists SET owner_id = ? WHERE list_id = ? AND EXISTS (SELECT 1 FROM list_members WHERE list_id = ? AND user_id = ?)",
    [userId, listId, listId, userId])) > 0;

/* The member who has been on the list longest, other than `exceptUserId` (the next owner when the owner leaves). */
async function nextOwnerCandidate(listId, exceptUserId) {
  const row = await get("SELECT user_id FROM list_members WHERE list_id = ? AND user_id <> ? ORDER BY joined_at LIMIT 1",
    [listId, exceptUserId]);
  return row ? row.user_id : null;
}

async function getListsForUser(userId) {
  const rows = await all(`
    SELECT l.list_id, l.owner_id, l.name, o.username AS owner_name,
           (SELECT COUNT(*) FROM list_members x WHERE x.list_id = l.list_id) AS member_count,
           (SELECT COUNT(*) FROM items i WHERE i.list_id = l.list_id AND i.is_completed = 0) AS remaining
    FROM list_members m
    JOIN lists l ON l.list_id = m.list_id
    JOIN users o ON o.user_id = l.owner_id
    WHERE m.user_id = ?
    ORDER BY (l.owner_id = m.user_id) DESC, l.created_at, m.joined_at`, [userId]);
  return rows.map((r) => ({
    listId: r.list_id,
    ownerId: r.owner_id,
    ownerName: r.owner_name,
    name: r.name,
    memberCount: r.member_count,
    remaining: r.remaining,
  }));
}

async function createList(listId, ownerId, name) {
  const now = Date.now();
  await writeBatch([q(SQL.insertList, [listId, ownerId, name, now]), q(SQL.insertMember, [listId, ownerId, now])]);
  return getList(listId);
}

const renameList = async (listId, name) => (await run("UPDATE lists SET name = ? WHERE list_id = ?", [name, listId])) > 0;
const deleteList = async (listId) => (await writeBatch(deleteListStmts(listId)))[2].rowsAffected > 0;
const ownedListCount = async (userId) =>
  Number((await get("SELECT COUNT(*) AS n FROM lists WHERE owner_id = ?", [userId])).n);
const itemCount = async (listId) =>
  Number((await get("SELECT COUNT(*) AS n FROM items WHERE list_id = ?", [listId])).n);
const membershipCount = async (userId) =>
  (await get("SELECT COUNT(*) AS n FROM list_members WHERE user_id = ?", [userId])).n;

/* Returns the list's invite code, creating (or replacing) it when needed. */
async function getShareCode(listId, regenerate) {
  const row = await get(SQL.listById, [listId]);
  if (!row) return null;
  if (row.share_code && !regenerate) return row.share_code;
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = newShareCode();
    try {
      await run("UPDATE lists SET share_code = ? WHERE list_id = ?", [code, listId]);
      return code;
    } catch (e) {
      if (!String(e.message).includes("UNIQUE")) throw e;
    }
  }
  throw new Error("could not allocate share code");
}

async function findListIdByCode(code) {
  const normalized = normalizeCode(code);
  if (normalized.length !== 8) return null;
  const row = await get("SELECT list_id FROM lists WHERE share_code = ?", [normalized]);
  return row ? row.list_id : null;
}

const isMember = async (listId, userId) =>
  !!(await get("SELECT 1 AS x FROM list_members WHERE list_id = ? AND user_id = ?", [listId, userId]));
const addMember = async (listId, userId) => (await run(SQL.insertMember, [listId, userId, Date.now()])) > 0;
const removeMember = async (listId, userId) =>
  (await run("DELETE FROM list_members WHERE list_id = ? AND user_id = ?", [listId, userId])) > 0;

/* ---------- Items ---------- */
const getItems = async (listId) =>
  (await all("SELECT * FROM items WHERE list_id = ? ORDER BY created_at", [listId])).map(toItem);
const getItem = async (listId, itemId) => toItem(await get(SQL.itemById, [itemId, listId]));

/* An unchecked item with the same name already on the list (e.g. two people added "milk" while offline). */
async function findOpenDuplicate(listId, text) {
  const wanted = normalizeText(text);
  const rows = await all("SELECT * FROM items WHERE list_id = ? AND is_completed = 0", [listId]);
  return toItem(rows.find((r) => normalizeText(r.text) === wanted));
}

async function addItem(listId, { itemId, text, category, quantity, notes }, addedBy) {
  const now = Date.now();
  // INSERT OR IGNORE makes replayed offline adds idempotent; return whatever is stored.
  const [, stored] = await writeBatch([
    q(`INSERT OR IGNORE INTO items (item_id, list_id, text, category, quantity, notes, is_completed, added_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      [itemId, listId, text, category, quantity, notes, addedBy, now, now]),
    q(SQL.itemById, [itemId, listId]),
  ]);
  return toItem(stored.rows[0]);
}

/* changes: any of { text, category, quantity, notes }; missing fields are left alone. */
async function updateItem(listId, itemId, changes) {
  const [updated, stored] = await writeBatch([
    q(`UPDATE items SET
         text = COALESCE(?, text),
         category = COALESCE(?, category),
         quantity = COALESCE(?, quantity),
         notes = COALESCE(?, notes),
         updated_at = ?
       WHERE item_id = ? AND list_id = ?`,
      [changes.text ?? null, changes.category ?? null, changes.quantity ?? null, changes.notes ?? null, Date.now(), itemId, listId]),
    q(SQL.itemById, [itemId, listId]),
  ]);
  return updated.rowsAffected > 0 ? toItem(stored.rows[0]) : null;
}

async function setCompleted(listId, itemId, isCompleted) {
  const now = Date.now();
  const n = await run("UPDATE items SET is_completed = ?, updated_at = ? WHERE item_id = ? AND list_id = ?",
    [isCompleted ? 1 : 0, now, itemId, listId]);
  return n > 0 ? now : null;
}

const deleteItem = async (listId, itemId) =>
  (await run("DELETE FROM items WHERE item_id = ? AND list_id = ?", [itemId, listId])) > 0;

async function clearCompleted(listId) {
  const [ids] = await writeBatch([
    q("SELECT item_id FROM items WHERE list_id = ? AND is_completed = 1", [listId]),
    q("DELETE FROM items WHERE list_id = ? AND is_completed = 1", [listId]),
  ]);
  return ids.rows.map((r) => r.item_id);
}

async function clearAll(listId) {
  const [ids] = await writeBatch([
    q("SELECT item_id FROM items WHERE list_id = ?", [listId]),
    q("DELETE FROM items WHERE list_id = ?", [listId]),
  ]);
  return ids.rows.map((r) => r.item_id);
}

/* ---------- Web Push subscriptions ---------- */
const MAX_PUSH_PER_USER = 10;

/* Saves (or moves to this user) a browser's subscription; keeps each user's newest few. */
async function savePushSubscription(userId, { endpoint, p256dh, auth }) {
  await writeBatch([
    q(`INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh,
         auth = excluded.auth, created_at = excluded.created_at`,
      [endpoint, userId, p256dh, auth, Date.now()]),
    q(`DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint NOT IN
         (SELECT endpoint FROM push_subscriptions WHERE user_id = ? ORDER BY created_at DESC LIMIT ?)`,
      [userId, userId, MAX_PUSH_PER_USER]),
  ]);
}

/* userId given: only that user's subscription is removed (one account can't unsubscribe another's browser). */
const deletePushSubscription = async (endpoint, userId) => (userId
  ? run("DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?", [endpoint, userId])
  : run("DELETE FROM push_subscriptions WHERE endpoint = ?", [endpoint]));

async function pushSubscriptionsFor(userIds) {
  const ids = [...new Set(userIds)];
  if (!ids.length) return [];
  const rows = await all(
    `SELECT endpoint, user_id, p256dh, auth FROM push_subscriptions WHERE user_id IN (${ids.map(() => "?").join(",")})`, ids);
  return rows.map((r) => ({ userId: r.user_id, endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } }));
}

/* ---------- Admin ---------- */
async function adminStats() {
  const c = await get(`
    SELECT (SELECT COUNT(*) FROM users) AS users,
           (SELECT COUNT(*) FROM lists) AS lists,
           (SELECT COUNT(*) FROM items) AS items,
           (SELECT COUNT(*) FROM items WHERE is_completed = 1) AS completed_items`);
  let sizeBytes = null;
  try {
    const [pages, pageSize] = await readBatch(["PRAGMA page_count", "PRAGMA page_size"]);
    sizeBytes = Number(pages.rows[0].page_count) * Number(pageSize.rows[0].page_size);
  } catch (e) {
    // Some hosted setups don't expose these pragmas; the size is informational only.
  }
  return {
    users: c.users,
    lists: c.lists,
    items: c.items,
    completedItems: c.completed_items,
    sizeBytes,
  };
}

async function adminListUsers() {
  const [users, memberships] = await readBatch([
    "SELECT user_id, username, created_at, last_seen_at, email, google_sub, login_email FROM users ORDER BY COALESCE(last_seen_at, created_at) DESC",
    "SELECT user_id, list_id FROM list_members ORDER BY joined_at",
  ]);
  const byUser = new Map();
  for (const m of memberships.rows) {
    if (!byUser.has(m.user_id)) byUser.set(m.user_id, []);
    byUser.get(m.user_id).push(m.list_id);
  }
  return users.rows.map((u) => ({
    userId: u.user_id,
    username: u.username,
    createdAt: u.created_at,
    lastSeenAt: u.last_seen_at,
    role: roleForEmail(u.email).role,
    // How the account signs in, so the dashboard can tell a recoverable account from a lost one.
    signIn: [u.google_sub ? "google" : null, u.login_email ? "email" : null].filter(Boolean),
    listIds: byUser.get(u.user_id) || [],
  }));
}

async function adminListLists() {
  const rows = await all(`
    SELECT l.list_id, l.name, l.owner_id, l.created_at, o.username AS owner_name,
           (SELECT COUNT(*) FROM items i WHERE i.list_id = l.list_id) AS item_count,
           (SELECT COUNT(*) FROM items i WHERE i.list_id = l.list_id AND i.is_completed = 0) AS open_count,
           (SELECT COUNT(*) FROM list_members m WHERE m.list_id = l.list_id) AS user_count,
           (SELECT MAX(i.updated_at) FROM items i WHERE i.list_id = l.list_id) AS last_activity
    FROM lists l LEFT JOIN users o ON o.user_id = l.owner_id
    ORDER BY l.created_at DESC`);
  return rows.map((r) => ({
    listId: r.list_id,
    name: r.name,
    ownerId: r.owner_id,
    ownerName: r.owner_name,
    createdAt: r.created_at,
    itemCount: r.item_count,
    openCount: r.open_count,
    userCount: r.user_count,
    lastActivity: r.last_activity,
  }));
}

/*
 * Deletes a user, every list they own (with its items and members), and their
 * memberships in other people's lists. Returns what changed so the socket
 * layer can notify the other users involved; null if the user didn't exist.
 */
async function adminDeleteUser(userId) {
  const user = await findUserById(userId);
  if (!user) return null;
  const owned = (await all("SELECT list_id FROM lists WHERE owner_id = ?", [userId])).map((r) => r.list_id);
  const affected = [];
  for (const listId of owned) {
    const list = await getList(listId);
    if (list) affected.push(list);
  }
  const memberOf = (await all("SELECT list_id FROM list_members WHERE user_id = ?", [userId]))
    .map((r) => r.list_id)
    .filter((id) => !owned.includes(id));

  await writeBatch([
    ...owned.flatMap(deleteListStmts),
    q("DELETE FROM list_members WHERE user_id = ?", [userId]),
    q("DELETE FROM user_tokens WHERE user_id = ?", [userId]),
    q("DELETE FROM push_subscriptions WHERE user_id = ?", [userId]),
    q("DELETE FROM ai_reports WHERE user_id = ?", [userId]),
    q("DELETE FROM tester_requests WHERE user_id = ?", [userId]),
    q("DELETE FROM users WHERE user_id = ?", [userId]),
  ]);
  return { user, deletedLists: affected, leftLists: memberOf };
}

/*
 * The person deletes their own account. Unlike the admin deletion above, a list they
 * share with others is not deleted: it passes to the member who joined it first. Lists
 * only they use are deleted. Returns { user, deletedLists: [ids], leftLists: [ids] }.
 */
async function deleteAccount(userId) {
  const user = await findUserById(userId);
  if (!user) return null;
  const owned = await all(`
    SELECT l.list_id,
           (SELECT m.user_id FROM list_members m WHERE m.list_id = l.list_id AND m.user_id <> ? ORDER BY m.joined_at LIMIT 1) AS heir
      FROM lists l WHERE l.owner_id = ?`, [userId, userId]);
  const deletedLists = owned.filter((r) => !r.heir).map((r) => r.list_id);
  const handedOver = owned.filter((r) => r.heir);
  const leftLists = (await all("SELECT list_id FROM list_members WHERE user_id = ?", [userId]))
    .map((r) => r.list_id)
    .filter((id) => !deletedLists.includes(id));
  const login = await get("SELECT login_email FROM users WHERE user_id = ?", [userId]);

  await writeBatch([
    ...deletedLists.flatMap(deleteListStmts),
    ...handedOver.map((r) => q("UPDATE lists SET owner_id = ? WHERE list_id = ?", [r.heir, r.list_id])),
    q("DELETE FROM list_members WHERE user_id = ?", [userId]),
    q("DELETE FROM user_tokens WHERE user_id = ?", [userId]),
    q("DELETE FROM push_subscriptions WHERE user_id = ?", [userId]),
    q("DELETE FROM ai_reports WHERE user_id = ?", [userId]),
    q("DELETE FROM tester_requests WHERE user_id = ?", [userId]),
    ...(login && login.login_email ? [q("DELETE FROM password_resets WHERE email = ?", [login.login_email])] : []),
    q("DELETE FROM users WHERE user_id = ?", [userId]),
  ]);
  return { user, deletedLists, leftLists };
}

/* Returns the deleted list (with its former members) or null. */
async function adminDeleteList(listId) {
  const list = await getList(listId);
  if (!list) return null;
  await writeBatch(deleteListStmts(listId));
  return list;
}

/* Permanently deletes checked items older than `olderThanMs`. Returns { listId: [itemIds] }. */
async function purgeCompleted(olderThanMs) {
  const cutoff = Date.now() - olderThanMs;
  const [found] = await writeBatch([
    q("SELECT item_id, list_id FROM items WHERE is_completed = 1 AND updated_at < ?", [cutoff]),
    q("DELETE FROM items WHERE is_completed = 1 AND updated_at < ?", [cutoff]),
  ]);
  const byList = {};
  for (const r of found.rows) (byList[r.list_id] = byList[r.list_id] || []).push(r.item_id);
  return { cutoff, deleted: found.rows.length, byList };
}

/*
 * Accounts nobody will come back to: not used for `olderThanMs`, no Google account or
 * verified email (so they can't be recovered anyway), no items in any list they own, and
 * not sharing a list with anyone. Typically a guest account from an invite link, or a
 * name typed once and abandoned. Deleting one loses nothing a person could still reach.
 */
async function findAbandonedAccounts(olderThanMs, limit = 500) {
  const rows = await all(`
    SELECT u.user_id FROM users u
     WHERE COALESCE(u.last_seen_at, u.created_at) < ?
       AND u.google_sub IS NULL AND u.email IS NULL AND u.login_email IS NULL
       AND NOT EXISTS (SELECT 1 FROM lists l JOIN items i ON i.list_id = l.list_id WHERE l.owner_id = u.user_id)
       AND NOT EXISTS (SELECT 1 FROM list_members m JOIN list_members o ON o.list_id = m.list_id AND o.user_id <> m.user_id
                        WHERE m.user_id = u.user_id)
     LIMIT ?`, [Date.now() - olderThanMs, limit]);
  return rows.map((r) => r.user_id);
}

/* ---------- AI Chef answer reports ---------- */
async function saveAiReport({ userId, reason, note, question, answer }) {
  const reportId = crypto.randomUUID();
  await run(
    "INSERT INTO ai_reports (report_id, user_id, reason, note, question, answer, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [reportId, userId, reason, note || "", question || "", answer, Date.now()],
  );
  return reportId;
}

/* Newest first, with the reporter's current name (null once the account is gone). */
async function listAiReports(limit = 200) {
  const rows = await all(`
    SELECT r.report_id, r.user_id, r.reason, r.note, r.question, r.answer, r.created_at, u.username
      FROM ai_reports r LEFT JOIN users u ON u.user_id = r.user_id
     ORDER BY r.created_at DESC, r.rowid DESC LIMIT ?`, [limit]);
  return rows.map((r) => ({
    reportId: r.report_id,
    userId: r.user_id,
    username: r.username || null,
    reason: r.reason,
    note: r.note,
    question: r.question,
    answer: r.answer,
    createdAt: r.created_at,
  }));
}

const deleteAiReport = async (reportId) => (await run("DELETE FROM ai_reports WHERE report_id = ?", [reportId])) > 0;
const purgeOldAiReports = (olderThanMs) => run("DELETE FROM ai_reports WHERE created_at < ?", [Date.now() - olderThanMs]);

/* ---------- Google Play test volunteers ---------- */
const testerRow = (r) => ({
  userId: r.user_id,
  email: r.email,
  createdAt: r.created_at,
  addedAt: r.added_at || null,
  installedAt: r.installed_at || null, // first and last time they opened the Google Play version
  openedAt: r.opened_at || null,
});

async function getTesterRequest(userId) {
  const row = await get("SELECT * FROM tester_requests WHERE user_id = ?", [userId]);
  return row ? testerRow(row) : null;
}

/* One per account. Another address starts over as "waiting"; the same one keeps its state. */
async function saveTesterRequest(userId, email) {
  await run(`
    INSERT INTO tester_requests (user_id, email, created_at) VALUES (?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      added_at = CASE WHEN email = excluded.email THEN added_at ELSE NULL END,
      created_at = CASE WHEN email = excluded.email THEN created_at ELSE excluded.created_at END,
      email = excluded.email`, [userId, email, Date.now()]);
  return getTesterRequest(userId);
}

/* Oldest first, with the account's current name. */
async function listTesterRequests() {
  const rows = await all(`
    SELECT t.*, u.username FROM tester_requests t LEFT JOIN users u ON u.user_id = t.user_id
     ORDER BY t.created_at, t.rowid`);
  return rows.map((r) => ({ ...testerRow(r), username: r.username || null }));
}

/* Returns how many were marked (already marked ones keep their date). */
async function markTestersAdded(userIds) {
  if (!userIds.length) return 0;
  const now = Date.now();
  const results = await writeBatch(userIds.map((id) =>
    q("UPDATE tester_requests SET added_at = ? WHERE user_id = ? AND added_at IS NULL", [now, id])));
  return results.reduce((sum, r) => sum + r.rowsAffected, 0);
}

/* A volunteer opened the version installed from Google Play. Nothing is kept about anyone else. */
const noteTesterOpened = (userId) => {
  const now = Date.now();
  return run("UPDATE tester_requests SET installed_at = COALESCE(installed_at, ?), opened_at = ? WHERE user_id = ?", [now, now, userId]);
};

const deleteTesterRequest = async (userId) => (await run("DELETE FROM tester_requests WHERE user_id = ?", [userId])) > 0;
const purgeOldTesterRequests = (olderThanMs) => run("DELETE FROM tester_requests WHERE created_at < ?", [Date.now() - olderThanMs]);

/* ---------- Owner's switches ---------- */
async function getSetting(key) {
  const row = await get("SELECT value FROM app_settings WHERE key = ?", [key]);
  return row ? row.value : null;
}
const setSetting = (key, value) =>
  run("INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [key, String(value)]);

/* Full JSON dump (includes token hashes so it can be restored; treat as sensitive). */
async function exportAll() {
  const [users, tokens, lists, members, items, aiReports, testers] = await readBatch([
    "SELECT * FROM users",
    "SELECT * FROM user_tokens",
    "SELECT * FROM lists",
    "SELECT * FROM list_members",
    "SELECT * FROM items",
    "SELECT * FROM ai_reports",
    "SELECT * FROM tester_requests",
  ]);
  const plain = (res) => res.rows.map((r) => Object.fromEntries(res.columns.map((c) => [c, r[c]])));
  return {
    format: "shopping-list-backup",
    version: 2,
    exportedAt: new Date().toISOString(),
    tables: {
      users: plain(users),
      user_tokens: plain(tokens),
      lists: plain(lists),
      list_members: plain(members),
      items: plain(items),
      ai_reports: plain(aiReports),
      tester_requests: plain(testers),
    },
  };
}

function close() {
  try { client.close(); } catch (e) {}
}

module.exports = {
  mode,
  state,
  init,
  isReady,
  ping,
  close,
  createUser,
  findUserByToken,
  findUserById,
  findUserByEmail,
  findUserByGoogleSub,
  setVerifiedEmail,
  linkGoogle,
  issueDeviceToken,
  keepOnlyToken,
  hashToken,
  findPasswordAccount,
  emailInUse,
  setPasswordLogin,
  setPasswordHash,
  getPasswordHash,
  getAccountInfo,
  saveResetCode,
  takeResetTry,
  deleteResetCode,
  deleteAccount,
  setListOwner,
  nextOwnerCandidate,
  OWNER_INACTIVE_MS,
  savePushSubscription,
  deletePushSubscription,
  pushSubscriptionsFor,
  mergeAccounts,
  renameUser,
  touchUser,
  getList,
  getListsForUser,
  createList,
  renameList,
  deleteList,
  membershipCount,
  ownedListCount,
  itemCount,
  getShareCode,
  findListIdByCode,
  isMember,
  addMember,
  removeMember,
  getItems,
  getItem,
  findOpenDuplicate,
  addItem,
  updateItem,
  setCompleted,
  deleteItem,
  clearCompleted,
  clearAll,
  adminStats,
  adminListUsers,
  adminListLists,
  adminDeleteUser,
  adminDeleteList,
  purgeCompleted,
  findAbandonedAccounts,
  saveAiReport,
  listAiReports,
  deleteAiReport,
  purgeOldAiReports,
  getTesterRequest,
  saveTesterRequest,
  listTesterRequests,
  markTestersAdded,
  noteTesterOpened,
  deleteTesterRequest,
  purgeOldTesterRequests,
  getSetting,
  setSetting,
  exportAll,
};
