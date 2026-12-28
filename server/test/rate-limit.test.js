// Limits count each visitor apart, hold against guesses sent all at once, and leave a log
// line without addresses or emails. Runs the auth router in-process on a temporary local
// database, as if on Render behind Cloudflare; the last part needs the running server.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

const URL = process.env.URL || "http://localhost:3000";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shop-limits-"));
process.env.DB_PATH = path.join(dir, "test.db");
delete process.env.TURSO_DATABASE_URL;
delete process.env.RENDER;

const express = require("express");
const store = require("../db");
const authRouter = require("../auth");
const { clientIp } = require("../rate-limit");

const mails = [];
const mailer = { enabled: true, send: async (m) => { mails.push(m); return true; } };
const sockets = { accountMerged: async () => {}, accountDeleted: async () => {}, signedOutOtherDevices: async () => {} };

const log = [];
const realWarn = console.warn;
console.warn = (...args) => { log.push(args.join(" ")); };

const tally = (answers) => answers.reduce((o, a) => ({ ...o, [a.status]: (o[a.status] || 0) + 1 }), {});
const atOnce = (n, fn) => Promise.all(Array.from({ length: n }, (_, i) => fn(i)));

(async () => {
  // 1. Whose address it is.
  const req = (ip, cf) => ({ ip, get: (name) => (name === "cf-connecting-ip" ? cf : undefined) });
  assert.equal(clientIp(req("::ffff:10.1.2.3", "198.51.100.7")), "10.1.2.3", "the header proves nothing outside Render");
  process.env.RENDER = "true";
  assert.equal(clientIp(req("172.71.0.1", "198.51.100.7")), "198.51.100.7");
  assert.equal(clientIp(req("172.71.0.1", "not an address")), "172.71.0.1");
  assert.equal(clientIp(req("172.71.0.1", undefined)), "172.71.0.1");
  assert.equal(clientIp(req("172.71.0.1", "2001:db8:0:12::5")), clientIp(req("172.71.0.2", "2001:0db8::12:ffff:1:2:3")), "one home network");
  assert.notEqual(clientIp(req("172.71.0.1", "2001:db8:0:12::5")), clientIp(req("172.71.0.1", "2001:db8:0:13::5")));

  await store.init();
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRouter(sockets, { mailer }));
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/auth`;
  async function call(visitor, route, body, token) {
    const headers = { "content-type": "application/json", "cf-connecting-ip": visitor };
    if (token) headers.authorization = "Bearer " + token;
    const res = await fetch(base + route, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }

  const dana = await call("198.51.100.1", "/register", { name: "Dana", email: "dana@example.com", password: "right password" });
  assert.equal(dana.status, 201);
  const guess = (visitor, i, email = "dana@example.com") => call(visitor, "/login", { email, password: `wrong ${i}` });

  // 2. Signing in with the right password never uses up the limit (20 failures per address).
  for (let i = 0; i < 22; i++) assert.equal((await call("198.51.100.2", "/login", { email: "dana@example.com", password: "right password" })).status, 200);

  // 3. Guesses sent all at once: 8 per email, even from many addresses; 20 per address, even for many emails.
  assert.deepEqual(tally(await atOnce(100, (i) => guess(`203.0.113.${i}`, i))), { 401: 8, 429: 92 });
  assert.deepEqual(tally(await atOnce(100, (i) => guess("198.51.100.66", i, `nobody${i}@example.com`))), { 401: 20, 429: 80 });

  // 4. The guesser is blocked; someone else isn't.
  assert.equal((await guess("198.51.100.66", 1, "other@example.com")).status, 429);
  assert.equal((await guess("198.51.100.3", 1, "other@example.com")).status, 401);

  // 5. A reset code dies after 5 wrong tries, also when they arrive together from many addresses.
  await call("198.51.100.4", "/password/forgot", { email: "dana@example.com" });
  const codeOf = (mail) => mail.text.match(/\d{6}/)[0];
  const first = codeOf(mails.at(-1));
  const wrong = first === "000000" ? "111111" : "000000";
  const reset = (visitor, code) => call(visitor, "/password/reset", { email: "dana@example.com", code, password: "new password 1" });
  assert.deepEqual(tally(await atOnce(60, (i) => reset(`203.0.113.${i}`, wrong))), { 400: 60 });
  assert.equal((await reset("198.51.100.4", first)).body.code, "INVALID_CODE", "its 5 tries are gone");
  // The fifth try still works when it's the right code.
  await call("198.51.100.4", "/password/forgot", { email: "dana@example.com" });
  const second = codeOf(mails.at(-1));
  const wrong2 = second === "000000" ? "111111" : "000000";
  for (let i = 0; i < 4; i++) assert.equal((await reset("198.51.100.5", wrong2)).status, 400);
  const done = await reset("198.51.100.5", second);
  assert.equal(done.status, 200, JSON.stringify(done.body));

  // 6. "Does this email have an account?" can't be asked about thousands of emails.
  // At once: a try that made no account frees its place, so up to 30 an hour get an answer.
  const probes = tally(await atOnce(60, () => call("198.51.100.70", "/register", { name: "X", email: "dana@example.com", password: "12345678" })));
  assert(probes[409] <= 30 && probes[409] + probes[429] === 60, JSON.stringify(probes));
  let asked = 0;
  while ((await call("198.51.100.71", "/register", { name: "X", email: "dana@example.com", password: "12345678" })).status === 409) asked++;
  assert.equal(asked, 30);

  // 7. Sign-ups at once: 10 accounts per address, and another visitor can still sign up.
  assert.deepEqual(tally(await atOnce(25, (i) => call("198.51.100.72", "/register", { name: "N", email: `new${i}@example.com`, password: "12345678" }))), { 201: 10, 429: 15 });
  assert.equal((await call("198.51.100.73", "/register", { name: "N", email: "later@example.com", password: "12345678" })).status, 201);

  // 8. Guessing the current password from a signed-in device.
  assert.deepEqual(tally(await atOnce(30, (i) => call("198.51.100.5", "/password/change", { currentPassword: `wrong ${i}`, newPassword: "another one 1" }, done.body.token))), { 401: 8, 429: 22 });

  // 9. All of it is in the log, without addresses or emails.
  console.warn = realWarn;
  const security = log.filter((l) => l.startsWith("[security]"));
  for (const event of ["wrong password (", "limit reached: wrong passwords for one email", "limit reached: wrong passwords from one address",
    "wrong or expired password reset code", "limit reached: email sign-up tries", "limit reached: email sign-ups", "wrong current password"]) {
    assert(security.some((l) => l.includes(event)), `missing in the log: ${event}`);
  }
  assert.equal(security.filter((l) => l.includes("limit reached: wrong passwords from one address")).length, 1, "one line per block, not per request");
  assert(!log.some((l) => /@|198\.51\.100|203\.0\.113/.test(l)), "no email or address in the log");

  server.close();
  store.close();

  // 10. The real server: security headers on every answer, errors included, and apps on our site still allowed.
  for (const route of ["/health", "/api/me", "/no-such-page"]) {
    const res = await fetch(URL + route, { headers: { origin: "http://localhost:5173" } });
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", route);
    assert.equal(res.headers.get("x-frame-options"), "DENY", route);
    assert(res.headers.get("strict-transport-security"), route);
    assert(res.headers.get("content-security-policy").startsWith("default-src 'none'"), route); // Express's own 404 page sends just this part
    assert.equal(res.headers.get("x-powered-by"), null, route);
    assert.equal(res.headers.get("access-control-allow-origin"), "http://localhost:5173", route);
  }
  console.log("rate limit tests passed");
})().catch((err) => {
  console.warn = realWarn;
  console.error(err);
  process.exit(1);
});
