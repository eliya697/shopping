// List ownership over sockets: transfer, the owner leaving a shared list, taking over from an
// inactive owner (refused while the owner is active), and what a join reveals about a member.
// Needs a running server (like v2.test.js):  URL=http://localhost:3000 node test/ownership.test.js
const { io } = require("../node_modules/socket.io/client-dist/socket.io.js");
const URL = process.env.URL || "http://localhost:3000";
const assert = require("assert");

async function register(name) {
  const r = await fetch(URL + "/api/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: name }) });
  return r.json();
}
const connect = (token) => new Promise((res, rej) => {
  const s = io(URL, { auth: { token }, transports: ["websocket"], forceNew: true });
  s.once("session", (sess) => res({ s, sess }));
  s.once("connect_error", rej);
});
const emit = (s, ev, p) => new Promise((r) => s.emit(ev, p, r));
const next = (s, ev, ms = 3000) => new Promise((r, j) => {
  const t = setTimeout(() => j(new Error("timeout waiting " + ev)), ms);
  s.once(ev, (d) => { clearTimeout(t); r(d); });
});

(async () => {
  const o = await register("Owner");
  const m1 = await register("Member1");
  const m2 = await register("Member2");
  const O = await connect(o.token);
  const M1 = await connect(m1.token);
  const M2 = await connect(m2.token);

  // The session tells a device how its own account signs in.
  assert.deepEqual(O.sess.account, { loginEmail: null, hasPassword: false, googleLinked: false, googleEmail: null });

  const listId = o.listId;
  const { code } = await emit(O.s, "list:share_code", { listId });
  await emit(O.s, "join:list", { listId });
  const joined = next(O.s, "list:member_joined");
  assert((await emit(M1.s, "list:join_by_code", { code })).ok);
  // Other members learn the joiner's id and name only, not their role or sign-in details.
  assert.deepEqual(Object.keys((await joined).user).sort(), ["userId", "username"]);
  assert((await emit(M2.s, "list:join_by_code", { code })).ok);
  await emit(M2.s, "join:list", { listId });

  // A list's state says whether its owner is inactive (a fresh owner isn't).
  const state = next(M1.s, "list:state");
  await emit(M1.s, "join:list", { listId });
  assert.equal((await state).list.ownerInactive, false);

  // Only the owner transfers; nobody takes over from an active owner.
  assert.equal((await emit(M1.s, "list:transfer_owner", { listId, userId: m1.user.userId })).error, "only the list owner can do this");
  assert.equal((await emit(M1.s, "list:claim_owner", { listId })).error, "the owner is still active");
  assert.equal((await emit(O.s, "list:transfer_owner", { listId, userId: "not-a-member-0000" })).error, "user is not a member");

  // Owner hands the list to Member1.
  const changed = next(M1.s, "list:owner_changed");
  const members = next(M2.s, "list:members");
  const t = await emit(O.s, "list:transfer_owner", { listId, userId: m1.user.userId });
  assert(t.ok, JSON.stringify(t));
  assert.equal((await changed).ownerId, m1.user.userId);
  assert.equal((await members).ownerId, m1.user.userId);
  // The former owner is now a regular member.
  assert.equal((await emit(O.s, "list:rename", { listId, name: "x" })).error, "only the list owner can do this");
  assert((await emit(M1.s, "list:rename", { listId, name: "משפחה" })).ok);

  // The new owner leaves: the list passes to the member who joined first (the original owner).
  const back = next(O.s, "list:owner_changed");
  const left = await emit(M1.s, "list:remove_member", { listId, userId: m1.user.userId });
  assert(left.ok, JSON.stringify(left));
  assert.equal(left.newOwnerId, o.user.userId);
  assert.equal((await back).reason, "left");
  assert((await emit(O.s, "list:rename", { listId, name: "משפחה 2" })).ok);

  // An owner alone on a list still can't leave it (delete it instead).
  const solo = await register("Solo");
  const S = await connect(solo.token);
  const second = "ownership-second-list";
  assert((await emit(S.s, "list:create", { listId: second, name: "שנייה" })).ok);
  assert.equal((await emit(S.s, "list:remove_member", { listId: second, userId: solo.user.userId })).error, "the owner cannot leave their own list");

  [O, M1, M2, S].forEach((c) => c.s.close());
  console.log("ownership tests passed");
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
