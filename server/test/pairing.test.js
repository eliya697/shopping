// Device pairing with a 6-digit code, and signing out the other devices. Run against a live server (npm test).
const assert = require("assert");
const { io } = require("../node_modules/socket.io/client-dist/socket.io.js");
const URL = process.env.URL || "http://localhost:3000";

const json = async (path, opts = {}) => {
  const r = await fetch(URL + path, { ...opts, headers: { "content-type": "application/json", ...(opts.headers || {}) } });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const post = (path, body, token) => json(path, {
  method: "POST",
  body: JSON.stringify(body || {}),
  headers: token ? { authorization: "Bearer " + token } : {},
});

(async () => {
  const a = (await post("/api/register", { username: "Pairer" })).body;

  // Only a signed-in device can create a code.
  assert.equal((await post("/api/pair/start", {})).status, 401);
  assert.equal((await post("/api/pair/start", {}, "nope")).status, 401);

  const first = await post("/api/pair/start", {}, a.token);
  assert.equal(first.status, 200);
  assert.match(first.body.code, /^\d{6}$/);
  assert(first.body.ttlMs > 0);

  // A new code replaces the previous one.
  const second = (await post("/api/pair/start", {}, a.token)).body;
  if (second.code !== first.body.code) {
    assert.equal((await post("/api/pair/redeem", { code: first.body.code })).status, 404, "old code is dead");
  }

  // Redeem: formatting is tolerated, the account and lists come back, and the code is single use.
  // The new device gets a token of its own (so it can be signed out alone); both work.
  const spaced = second.code.slice(0, 3) + " " + second.code.slice(3);
  const ok = await post("/api/pair/redeem", { code: spaced });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert(ok.body.token && ok.body.token !== a.token, "a token of its own");
  assert.equal(ok.body.user.userId, a.user.userId);
  const me = async (token) => (await json("/api/me", { headers: { authorization: "Bearer " + token } })).body.user;
  assert.equal((await me(ok.body.token)).userId, a.user.userId);
  assert.equal((await me(a.token)).userId, a.user.userId);
  assert(ok.body.lists.some((l) => l.listId === a.listId));
  assert.equal((await post("/api/pair/redeem", { code: second.code })).status, 404, "single use");

  // "Sign out other devices" from A: the paired device's live socket is dropped and its
  // token no longer works; A stays signed in.
  const socketB = io(URL, { auth: { token: ok.body.token }, transports: ["websocket"], forceNew: true, reconnection: false });
  await new Promise((res, rej) => { socketB.once("session", res); socketB.once("connect_error", rej); });
  const dropped = new Promise((res) => socketB.once("disconnect", res));
  assert.equal((await post("/api/auth/sign-out-others", {}, a.token)).status, 200);
  assert.equal(await Promise.race([dropped, new Promise((r) => setTimeout(() => r("still connected"), 3000))]), "io server disconnect");
  assert.equal((await json("/api/me", { headers: { authorization: "Bearer " + ok.body.token } })).status, 401, "B is signed out");
  assert.equal((await me(a.token)).userId, a.user.userId, "A is still in");

  // Guessing is rate-limited per IP.
  let limited = false;
  for (let i = 0; i < 12 && !limited; i++) {
    limited = (await post("/api/pair/redeem", { code: "000000" })).status === 429;
  }
  assert(limited, "wrong guesses get rate-limited");

  console.log("PAIRING TESTS PASSED");
})().catch((e) => { console.error("FAIL", e); process.exit(1); });
