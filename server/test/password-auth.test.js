// Email + password accounts, password reset, Google/password conflicts, self-deletion and
// list hand-over. Runs the auth router in-process on a temporary local database (no server,
// no network): Google's token check and the email provider are replaced by fakes.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shop-pw-"));
process.env.DB_PATH = path.join(dir, "test.db");
delete process.env.TURSO_DATABASE_URL;
process.env.ADMIN_EMAIL = "owner@example.com";
process.env.GOOGLE_CLIENT_ID = "test-client-id";

const express = require("express");
const { createClient } = require("@libsql/client");
const store = require("../db");
const authRouter = require("../auth");

const mails = [];
const mailer = { enabled: true, send: async (m) => { mails.push(m); return true; } };
const events = [];
const sockets = {
  accountMerged: async (m) => { events.push(["merged", m]); },
  accountDeleted: async (r) => { events.push(["deleted", r]); },
  signedOutOtherDevices: async (userId, keepToken) => { events.push(["signedOutOthers", userId, keepToken]); },
};
// The fake Google check: the "credential" is the profile itself, as JSON.
const verify = async (credential) => JSON.parse(credential);

(async () => {
  await store.init();
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRouter(sockets, { verify, mailer }));
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/auth`;

  async function call(method, route, body, token) {
    const headers = { "content-type": "application/json" };
    if (token) headers.authorization = "Bearer " + token;
    const res = await fetch(base + route, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }
  const google = (sub, email, extra = {}) => JSON.stringify({ sub, email, email_verified: true, given_name: "G", ...extra });

  // Config tells the app whether "forgot password" emails exist.
  assert.equal((await call("GET", "/config")).body.passwordReset, true);

  // 1. Register: a new account with its own list; its token signs in.
  const reg = await call("POST", "/register", { name: "Dana", email: " Dana@Example.com ", password: "correct horse" });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  assert(reg.body.created);
  assert.equal(reg.body.account.loginEmail, "dana@example.com");
  assert.equal(reg.body.account.hasPassword, true);
  assert.equal(reg.body.account.googleLinked, false);
  assert.equal(reg.body.lists.length, 1);
  const dana = reg.body.user;
  assert.equal((await store.findUserByToken(reg.body.token)).userId, dana.userId);

  // 2. Validation and duplicates.
  assert.equal((await call("POST", "/register", { name: "X", email: "DANA@example.com", password: "12345678" })).body.code, "EMAIL_TAKEN");
  assert.equal((await call("POST", "/register", { name: "X", email: "x@example.com", password: "short" })).body.code, "PASSWORD_TOO_SHORT");
  assert.equal((await call("POST", "/register", { name: "X", email: "not-an-email", password: "12345678" })).body.code, "INVALID_EMAIL");
  assert.equal((await call("POST", "/register", { email: "noname@example.com", password: "12345678" })).body.code, "NAME_REQUIRED");

  // 3. Typing the owner's email never makes an account the owner (only a verified Google email does).
  const fakeOwner = await call("POST", "/register", { name: "Fake", email: "owner@example.com", password: "12345678" });
  assert.equal(fakeOwner.status, 201);
  assert.equal(fakeOwner.body.user.isAdmin, false);

  // 4. Login: wrong password / unknown email look the same; the right one returns the account.
  assert.equal((await call("POST", "/login", { email: "dana@example.com", password: "wrong password" })).body.code, "INVALID_CREDENTIALS");
  assert.equal((await call("POST", "/login", { email: "nobody@example.com", password: "whatever1" })).body.code, "INVALID_CREDENTIALS");
  const login = await call("POST", "/login", { email: "DANA@example.com", password: "correct horse" });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  assert.equal(login.body.user.userId, dana.userId);
  assert.notEqual(login.body.token, reg.body.token, "a new device gets its own token");
  assert.equal((await store.findUserByToken(login.body.token)).userId, dana.userId);
  assert.equal((await store.findUserByToken(reg.body.token)).userId, dana.userId, "other devices stay signed in");

  // 5. A device on a guest account (e.g. joined a shared list from an invite link) signs in:
  //    the guest is merged in, keeps its token, and the shared list comes along.
  const host = await store.createUser("Host");
  const guest = await store.createUser("אורח/ת");
  await store.addMember(host.listId, guest.user.userId);
  const merged = await call("POST", "/login", { email: "dana@example.com", password: "correct horse" }, guest.token);
  assert(merged.body.merged);
  assert.equal(merged.body.token, guest.token);
  assert.equal((await store.findUserByToken(guest.token)).userId, dana.userId);
  assert(merged.body.lists.some((l) => l.listId === host.listId), "the shared list moved over");
  assert.equal(await store.findUserById(guest.user.userId), null);

  // 6. A guest adds an email + password to its own account: same account, same token.
  const guest2 = await store.createUser("אורח/ת");
  const upgraded = await call("POST", "/register", { name: "Yossi", email: "yossi@example.com", password: "12345678" }, guest2.token);
  assert.equal(upgraded.status, 200, JSON.stringify(upgraded.body));
  assert(upgraded.body.upgraded);
  assert.equal(upgraded.body.user.userId, guest2.user.userId);
  assert.equal(upgraded.body.token, guest2.token);
  assert.equal(upgraded.body.account.loginEmail, "yossi@example.com");

  // 7. A device on another real account signing in switches accounts (no merge).
  const switched = await call("POST", "/login", { email: "dana@example.com", password: "correct horse" }, guest2.token);
  assert(!switched.body.merged);
  assert.notEqual(switched.body.token, guest2.token);
  assert.equal((await store.findUserByToken(guest2.token)).userId, guest2.user.userId, "Yossi's account is untouched");

  // 8. Forgot password: a code is emailed; a wrong code fails; the right one sets the password and signs in.
  assert.equal((await call("POST", "/password/forgot", { email: "nobody@example.com" })).body.ok, true, "same answer without an account");
  assert.equal(mails.length, 0);
  assert.equal((await call("POST", "/password/forgot", { email: "dana@example.com" })).body.ok, true);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, "dana@example.com");
  const code = mails[0].subject.match(/\d{6}/)[0];
  const wrongCode = code === "000000" ? "111111" : "000000";
  assert.equal((await call("POST", "/password/reset", { email: "dana@example.com", code: wrongCode, password: "new password 1" })).body.code, "INVALID_CODE");
  const reset = await call("POST", "/password/reset", { email: "dana@example.com", code, password: "new password 1" });
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
  assert.equal(reset.body.user.userId, dana.userId);
  assert.equal((await call("POST", "/password/reset", { email: "dana@example.com", code, password: "new password 2" })).body.code, "INVALID_CODE", "single use");
  assert.equal((await call("POST", "/login", { email: "dana@example.com", password: "correct horse" })).status, 401);
  // The reset signed out every other device of the account: only the resetting one is in.
  assert.equal((await store.findUserByToken(reset.body.token)).userId, dana.userId);
  assert.equal(await store.findUserByToken(reg.body.token), null, "the first device is signed out");
  assert.equal(await store.findUserByToken(switched.body.token), null, "so is the one that signed in later");
  assert(events.some(([kind, userId, keep]) => kind === "signedOutOthers" && userId === dana.userId && keep === reset.body.token));
  const relogin = await call("POST", "/login", { email: "dana@example.com", password: "new password 1" });
  assert.equal(relogin.status, 200);

  // 9. Change password needs the current one, and signs out the account's other devices.
  assert.equal((await call("POST", "/password/change", { currentPassword: "nope nope", newPassword: "another one" }, reset.body.token)).status, 401);
  assert.equal((await call("POST", "/password/change", { currentPassword: "new password 1", newPassword: "another one" }, reset.body.token)).status, 200);
  assert.equal((await store.findUserByToken(reset.body.token)).userId, dana.userId, "the device that changed it stays in");
  assert.equal(await store.findUserByToken(relogin.body.token), null, "the other device is out");
  assert.equal((await call("POST", "/login", { email: "dana@example.com", password: "another one" })).status, 200);

  // 9b. "Sign out other devices": same thing, without a password. It needs a valid token.
  const phone = await call("POST", "/login", { email: "dana@example.com", password: "another one" });
  assert.equal((await store.findUserByToken(phone.body.token)).userId, dana.userId);
  assert.equal((await call("POST", "/sign-out-others", {}, "nope")).status, 401);
  assert.equal((await call("POST", "/sign-out-others", {}, phone.body.token)).status, 200);
  assert.equal((await store.findUserByToken(phone.body.token)).userId, dana.userId, "the phone stays in");
  assert.equal(await store.findUserByToken(reset.body.token), null, "everything else is out");
  const danaToken = phone.body.token;

  // 10. Google with the email of a password account: never taken over from another device...
  const conflict = await call("POST", "/google", { credential: google("g-dana", "dana@example.com") });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, "EMAIL_HAS_PASSWORD");
  // ...but linked when the device is signed in to that very account.
  const link = await call("POST", "/google", { credential: google("g-dana", "dana@example.com") }, danaToken);
  assert.equal(link.status, 200, JSON.stringify(link.body));
  assert.equal(link.body.user.userId, dana.userId);
  assert.equal(link.body.account.googleLinked, true);
  assert.equal(link.body.account.hasPassword, true);
  // From now on Google alone gets back in, from any device.
  const viaGoogle = await call("POST", "/google", { credential: google("g-dana", "dana@example.com") });
  assert.equal(viaGoogle.body.user.userId, dana.userId);

  // 11. A Google account adds a password with its own Google email.
  const rina = await call("POST", "/google", { credential: google("g-rina", "rina@example.com", { given_name: "Rina" }) });
  assert(rina.body.created);
  const rinaPw = await call("POST", "/register", { name: "Rina", email: "rina@example.com", password: "12345678" }, rina.body.token);
  assert.equal(rinaPw.status, 200, JSON.stringify(rinaPw.body));
  assert.equal(rinaPw.body.account.loginEmail, "rina@example.com");
  // ...but nobody else can register that Google email.
  assert.equal((await call("POST", "/register", { name: "X", email: "rina@example.com", password: "12345678" })).body.code, "EMAIL_TAKEN");

  // 12. Deleting your own account: a shared list passes to the next member, a solo list is deleted.
  const a = await call("POST", "/register", { name: "A", email: "a@example.com", password: "12345678" });
  const b = await store.createUser("B");
  const aShared = a.body.lists[0].listId;
  await store.addMember(aShared, b.user.userId);
  const aSolo = "solo-list-of-a-0001";
  await store.createList(aSolo, a.body.user.userId, "Solo");
  assert.equal((await call("DELETE", "/account", {}, a.body.token)).body.code, "CONFIRM_REQUIRED");
  assert.equal((await call("DELETE", "/account", { confirm: true }, a.body.token)).status, 200);
  assert.equal(await store.findUserByToken(a.body.token), null);
  assert.equal((await store.getList(aShared)).ownerId, b.user.userId, "the shared list was handed over");
  assert.equal(await store.getList(aSolo), null, "the solo list was deleted");
  assert(events.some(([kind, r]) => kind === "deleted" && r.leftLists.includes(aShared)));
  // The email is free again.
  assert.equal((await call("POST", "/register", { name: "A2", email: "a@example.com", password: "12345678" })).status, 201);

  // 13. List ownership: next owner candidate and "owner inactive for a week".
  const owner = await store.createUser("Owner");
  const m1 = await store.createUser("M1");
  const m2 = await store.createUser("M2");
  await store.addMember(owner.listId, m1.user.userId);
  await store.addMember(owner.listId, m2.user.userId);
  assert.equal(await store.nextOwnerCandidate(owner.listId, owner.user.userId), m1.user.userId, "the member who joined first");
  assert.equal((await store.getList(owner.listId)).ownerInactive, false);
  const db = createClient({ url: "file:" + process.env.DB_PATH });
  await db.execute({ sql: "UPDATE users SET last_seen_at = ? WHERE user_id = ?", args: [Date.now() - store.OWNER_INACTIVE_MS - 60000, owner.user.userId] });
  db.close();
  assert.equal((await store.getList(owner.listId)).ownerInactive, true);
  assert(await store.setListOwner(owner.listId, m2.user.userId));
  assert.equal((await store.getList(owner.listId)).ownerId, m2.user.userId);
  assert.equal(await store.setListOwner(owner.listId, b.user.userId), false, "only a member can become the owner");

  // 14. Merging keeps an email sign-in that only the merged account had.
  const lost = await call("POST", "/register", { name: "Lost", email: "lost@example.com", password: "12345678" });
  const fresh = await store.createUser("Fresh");
  await store.saveTesterRequest(lost.body.user.userId, "lost@gmail.com"); // a Google Play volunteer moves along
  await store.mergeAccounts(lost.body.user.userId, fresh.user.userId);
  assert.equal((await store.getTesterRequest(fresh.user.userId)).email, "lost@gmail.com");
  assert.equal(await store.getTesterRequest(lost.body.user.userId), null);
  const back = await call("POST", "/login", { email: "lost@example.com", password: "12345678" });
  assert.equal(back.body.user.userId, fresh.user.userId);

  server.close();
  store.close();
  console.log("password auth tests passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
