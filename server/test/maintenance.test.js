// Limits and housekeeping: sliding-window rate limit, abandoned-account detection,
// item/list counters behind the per-list and per-user caps. Temporary local database.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shop-maint-"));
process.env.DB_PATH = path.join(dir, "test.db");
delete process.env.TURSO_DATABASE_URL;

const store = require("../db");
const { slidingWindow } = require("../rate-limit");

const DAY = 24 * 60 * 60 * 1000;

(async () => {
  // Sliding window: over the limit stays over the limit; reset() clears one key only.
  const limiter = slidingWindow({ limit: 3, windowMs: 60000 });
  assert.deepEqual([1, 2, 3, 4].map(() => limiter.hit("a")), [false, false, false, true]);
  assert.equal(limiter.blocked("a"), true);
  assert.equal(limiter.hit("b"), false);
  limiter.reset("a");
  assert.equal(limiter.blocked("a"), false);
  assert.equal(limiter.blocked("b"), false);

  await store.init();

  // Counters used by the caps.
  const owner = await store.createUser("בעלים");
  assert.equal(await store.ownedListCount(owner.user.userId), 1);
  await store.createList("list-second-0001", owner.user.userId, "שנייה");
  assert.equal(await store.ownedListCount(owner.user.userId), 2);
  assert.equal(await store.itemCount(owner.listId), 0);
  await store.addItem(owner.listId, { itemId: "item-count-0001", text: "חלב", category: "dairy", quantity: "", notes: "" }, owner.user.userId);
  assert.equal(await store.itemCount(owner.listId), 1);

  // Abandoned accounts: old, empty, unshared, unrecoverable — and nothing else.
  const old = Date.now() - 200 * DAY;
  const ghost = await store.createUser("רוח");                    // old + empty -> abandoned
  const withItems = await store.createUser("עם פריטים");          // old but has items
  await store.addItem(withItems.listId, { itemId: "item-keep-00001", text: "לחם", category: "bakery", quantity: "", notes: "" }, withItems.user.userId);
  const sharer = await store.createUser("משתף");                  // old, empty, but shares a list
  await store.addMember(owner.listId, sharer.user.userId);
  const google = await store.createUser("גוגל");                  // old, empty, but linked to Google
  await store.linkGoogle(google.user.userId, { sub: "g-maint", email: "g@example.com", avatarUrl: null });
  const recent = await store.createUser("חדש");                   // empty but used recently

  const db = require("@libsql/client").createClient({ url: "file:" + process.env.DB_PATH });
  for (const u of [ghost, withItems, sharer, google]) {
    await db.execute({ sql: "UPDATE users SET last_seen_at = ?, created_at = ? WHERE user_id = ?", args: [old, old, u.user.userId] });
  }
  db.close();

  const abandoned = await store.findAbandonedAccounts(90 * DAY);
  assert.deepEqual(abandoned, [ghost.user.userId]);
  assert(!abandoned.includes(recent.user.userId));

  store.close();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} // Windows may still hold the file
  console.log("MAINTENANCE TESTS PASSED");
})().catch((e) => { console.error("FAIL", e); process.exit(1); });
