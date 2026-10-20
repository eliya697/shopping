// Sign in with Google: account resolution, recovery and owner role. Runs on a temporary
// local database (no server, no network): the Google token check itself is google-auth-library's.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shop-auth-"));
process.env.DB_PATH = path.join(dir, "test.db");
delete process.env.TURSO_DATABASE_URL;
process.env.ADMIN_EMAIL = "Owner@Example.com";

const store = require("../db");
const { signInWithGoogle } = require("../auth");

const google = (sub, email, extra = {}) => ({ sub, email, email_verified: true, given_name: "Dana", picture: "https://x/p.png", ...extra });

(async () => {
  await store.init();

  // 1. New Google user, no device account: a new account is created and linked.
  const first = await signInWithGoogle(google("g-1", "dana@example.com"), null);
  assert(first.created);
  assert.equal(first.user.username, "Dana");
  assert(first.user.googleLinked);
  assert.equal(first.user.avatarUrl, "https://x/p.png");
  assert.equal(first.user.isAdmin, false);
  assert.equal(first.keepToken, false);

  // 2. Storage wiped -> same Google account again: the same account comes back, with its list.
  const again = await signInWithGoogle(google("g-1", "dana@example.com"), null);
  assert(!again.created);
  assert.equal(again.user.userId, first.user.userId);
  const token = await store.issueDeviceToken(again.user.userId);
  assert.equal((await store.findUserByToken(token)).userId, first.user.userId, "issued device token signs in");
  assert((await store.getListsForUser(first.user.userId)).some((l) => l.listId === first.listId));

  // 3. Existing name-only account on the device + new Google account: linked, token kept.
  const local = await store.createUser("Yossi");
  const linked = await signInWithGoogle(google("g-2", "yossi@example.com"), local.user);
  assert.equal(linked.user.userId, local.user.userId);
  assert(linked.keepToken);
  assert(!linked.created && !linked.merged);

  // 4. Device on a fresh account signs in with an already-linked Google account:
  //    the fresh account is merged in, its device token now signs in as the Google account.
  const fresh = await store.createUser("Temp");
  await store.addItem(fresh.listId, { itemId: "item-fresh-1", text: "חלב", category: "dairy", quantity: "", notes: "" }, fresh.user.userId);
  const recovered = await signInWithGoogle(google("g-1", "dana@example.com"), fresh.user);
  assert.equal(recovered.user.userId, first.user.userId);
  assert(recovered.merged);
  assert.equal((await store.findUserByToken(fresh.token)).userId, first.user.userId, "old device token follows the merge");
  assert.equal(await store.findUserById(fresh.user.userId), null);
  const lists = await store.getListsForUser(first.user.userId);
  assert(lists.some((l) => l.listId === fresh.listId), "the device's non-empty list moved over");

  // 5. Owner: the Google account whose verified email is ADMIN_EMAIL gets the owner role.
  const owner = await signInWithGoogle(google("g-owner", "owner@example.com"), null);
  assert.equal(owner.user.role, "owner");
  assert.equal(owner.user.isAdmin, true);

  // 6. An unverified email never grants the owner role or touches the owner account.
  const fake = await signInWithGoogle(google("g-fake", "owner@example.com", { email_verified: false }), null);
  assert.equal(fake.user.isAdmin, false);
  assert.notEqual(fake.user.userId, owner.user.userId);
  assert.equal((await store.findUserById(owner.user.userId)).isAdmin, true);

  // 7. An owner claimed with the secret key before Google sign-in existed is found by its email.
  process.env.ADMIN_EMAIL = "boss@example.com";
  const claimed = await store.createUser("Boss");
  await store.setVerifiedEmail(claimed.user.userId, "boss@example.com");
  const bossFresh = await store.createUser("BossPhone");
  const boss = await signInWithGoogle(google("g-boss", "boss@example.com"), bossFresh.user);
  assert.equal(boss.user.userId, claimed.user.userId, "recovers the claimed owner account");
  assert.equal(boss.user.isAdmin, true);
  assert(boss.merged);

  // 8. A device on an account linked to another Google account switches accounts (no merge).
  const yossiNow = await store.findUserById(local.user.userId);
  const other = await signInWithGoogle(google("g-3", "rina@example.com", { given_name: "Rina" }), yossiNow);
  assert(other.created && !other.merged && !other.keepToken);
  assert(await store.findUserById(local.user.userId), "the other account is untouched");

  store.close();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} // Windows may still hold the file
  console.log("GOOGLE AUTH TESTS PASSED");
})().catch((e) => { console.error("FAIL", e); process.exit(1); });
