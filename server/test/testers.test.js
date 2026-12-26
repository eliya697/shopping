// Volunteers for Google Play's closed test: the switch, saying yes, the owner's list, and
// clean-up with the account. Needs a server started with ADMIN_SECRET_KEY=$ADMIN_KEY.
const assert = require("assert");
const URL = process.env.URL || "http://localhost:3000";
const ADMIN_KEY = process.env.ADMIN_KEY || "test-admin-secret-key-123";
const ADMIN_EMAIL = "eliyamistriel1234@gmail.com";

const json = async (path, opts = {}) => {
  const r = await fetch(URL + path, { ...opts, headers: { "content-type": "application/json", ...(opts.headers || {}) } });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const bearer = (token) => ({ authorization: "Bearer " + token });
// Email accounts, not guests: the suite shares one server, and /api/register allows 20 an hour per address.
const register = async (name) => {
  const email = `${name.replace(/\W/g, "").toLowerCase()}.${Date.now()}@example.com`;
  const r = await json("/api/auth/register", { method: "POST", body: JSON.stringify({ name, email, password: "test-pass-123" }) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
};
const status = (p) => json("/api/testers", { headers: p ? bearer(p.token) : {} });
const join = (p, email) => json("/api/testers", { method: "POST", headers: p ? bearer(p.token) : {}, body: JSON.stringify({ email }) });

(async () => {
  const login = await json("/api/admin/login", { method: "POST", body: JSON.stringify({ email: ADMIN_EMAIL, secretKey: ADMIN_KEY }) });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const admin = bearer(login.body.token);
  const adminPost = (path, body) => json("/api/admin/testers" + path, { method: "POST", headers: admin, body: JSON.stringify(body) });
  const list = async () => (await json("/api/admin/testers", { headers: admin })).body;
  const rowOf = async (p) => (await list()).requests.find((r) => r.userId === p.user.userId);

  const [dana, noa, avi] = [await register("Dana T"), await register("Noa T"), await register("Avi T")];

  // Accounts only, and nobody but the owner sees or changes the list.
  assert.equal((await status()).body.code, "INVALID_TOKEN");
  assert.equal((await join(null, "x@gmail.com")).status, 401);
  assert.equal((await json("/api/admin/testers", { headers: bearer(dana.token) })).status, 403);
  assert.equal((await json("/api/admin/testers/open", { method: "POST", headers: bearer(dana.token), body: '{"open":true}' })).status, 403);

  // Off until the owner turns it on.
  await adminPost("/open", { open: false });
  assert.deepEqual((await status(dana)).body, { open: false, state: "none" });
  assert.equal((await join(dana, "dana@gmail.com")).body.code, "TESTERS_CLOSED");
  assert.equal((await adminPost("/open", { open: "yes" })).status, 400);
  assert.equal((await adminPost("/open", { open: true })).body.open, true);
  assert.deepEqual((await status(dana)).body, { open: true, state: "none" });

  // Saying yes. Addresses are normalised, and never contain what separates a pasted list.
  for (const bad of ["", "dana", "a@b", "a@gmail.com,b@gmail.com", "a@gmail.com;x", '"a"@gmail.com', 5, null]) {
    assert.equal((await join(noa, bad)).body.code, "INVALID_EMAIL", String(bad));
  }
  const yes = await join(dana, "  Dana@Gmail.com ");
  assert.equal(yes.status, 201);
  assert.deepEqual(yes.body, { state: "waiting" });
  assert.deepEqual((await status(dana)).body, { open: true, state: "waiting", email: "dana@gmail.com" });
  assert.equal((await join(noa, "noa@gmail.com")).status, 201);
  assert.equal((await rowOf(dana)).username, "Dana T");

  // The owner marks who was added; only them, and only once.
  assert.equal((await adminPost("/added", { userIds: "all" })).status, 400);
  assert.equal((await adminPost("/added", { userIds: ["bad id"] })).status, 400);
  assert.equal((await adminPost("/added", { userIds: [] })).body.marked, 0);
  assert.equal((await adminPost("/added", { userIds: [dana.user.userId] })).body.marked, 1);
  assert.equal((await adminPost("/added", { userIds: [dana.user.userId] })).body.marked, 0);
  assert.equal((await status(dana)).body.state, "added");
  assert.equal((await status(noa)).body.state, "waiting");

  // Opening the Google Play version shows up for volunteers, and records nothing about others.
  const opened = (p) => json("/api/testers/opened", { method: "POST", headers: p ? bearer(p.token) : {} });
  assert.equal((await opened()).status, 401);
  assert.equal((await rowOf(dana)).installedAt, null);
  assert.equal((await opened(dana)).status, 200);
  const first = await rowOf(dana);
  assert(first.installedAt > 0 && first.openedAt === first.installedAt);
  await new Promise((r) => setTimeout(r, 15));
  await opened(dana);
  const second = await rowOf(dana);
  assert.equal(second.installedAt, first.installedAt, "the first time stays");
  assert(second.openedAt > first.openedAt, "the last time moves");
  assert.equal((await opened(avi)).status, 200);
  assert.equal(await rowOf(avi), undefined);

  // The same address keeps its state; a corrected one waits again. Still one row per account.
  assert.equal((await join(dana, "dana@gmail.com")).body.state, "added");
  assert.equal((await join(dana, "dana2@gmail.com")).body.state, "waiting");
  assert.equal((await list()).requests.filter((r) => r.userId === dana.user.userId).length, 1);

  // Turned off: no new people, but whoever said yes still sees their state.
  await adminPost("/open", { open: false });
  assert.equal((await join(avi, "avi@gmail.com")).status, 409);
  assert.equal((await status(dana)).body.state, "waiting");
  assert.equal((await join(noa, "noa.fixed@gmail.com")).status, 201, "a volunteer can still correct the address");

  // Part of the backup.
  const dump = (await json("/api/admin/export", { headers: admin })).body;
  assert(dump.tables.tester_requests.some((r) => r.user_id === noa.user.userId));

  // The owner removes one (they can volunteer again); deleting an account removes the other.
  assert.equal((await json("/api/admin/testers/" + dana.user.userId, { method: "DELETE", headers: admin })).status, 200);
  assert.equal((await json("/api/admin/testers/" + dana.user.userId, { method: "DELETE", headers: admin })).status, 404);
  assert.equal((await status(dana)).body.state, "none");
  const gone = await json("/api/admin/users/" + noa.user.userId, { method: "DELETE", headers: admin });
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  assert.equal(await rowOf(noa), undefined);

  console.log("tester volunteers tests passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
