// The regular Brevo key check: read-only, sends the key, repeats, logs success and failure,
// never throws, and stays off without a key. Uses a throwaway local server (no network).
const assert = require("assert");
const http = require("http");
const { startMailKeyCheck } = require("../mail");

const quiet = () => {
  const lines = [];
  return { lines, log: (m) => lines.push(m), warn: (m) => lines.push(m) };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const config = { apiKey: "test-key", from: "a@example.com", fromName: "x" };

(async () => {
  // Off without a key (local development, CI).
  assert.equal(startMailKeyCheck({ config: null, log: quiet() }).enabled, false);

  const seen = [];
  let status = 200;
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, key: req.headers["api-key"] });
    res.writeHead(status, { "content-type": "application/json" });
    res.end(status === 200 ? "{}" : '{"message":"Key not found"}');
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/report`;

  // Checks right away and then on the interval, only ever reading.
  const out = quiet();
  const job = startMailKeyCheck({ config, url, intervalMs: 40, log: out });
  assert.equal(await job.first, true);
  assert.deepEqual(seen[0], { method: "GET", url: "/report", key: "test-key" });
  await wait(300);
  job.stop();
  await wait(100); // a check already in flight when stop() ran may still land
  const afterStop = seen.length;
  assert(afterStop >= 3, `expected at least 3 checks, got ${afterStop}`);
  assert(seen.every((r) => r.method === "GET"));
  assert(out.lines.includes("[mail] Brevo key OK"), out.lines.join("\n"));
  await wait(150);
  assert.equal(seen.length, afterStop, "checks continued after stop()");

  // A refused key is logged with the reason, without printing the key.
  status = 401;
  out.lines.length = 0;
  assert.equal(await job.check(), false);
  assert(/key check failed.*HTTP 401.*Key not found/.test(out.lines[0]), out.lines.join("\n"));
  assert(!out.lines.join().includes("test-key"));

  // Brevo being unreachable is a logged failure, not a crash.
  await new Promise((r) => server.close(r));
  assert.equal(await job.check(), false);

  console.log("mail key check tests passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
