// Self keep-alive: pings <base>/api/ping on an interval, survives failures, stops cleanly,
// and stays off without a public URL or with KEEP_ALIVE=off. Uses a throwaway local server.
const assert = require("assert");
const http = require("http");
const { startKeepAlive } = require("../keep-alive");

const quiet = () => {
  const lines = [];
  return { lines, log: (m) => lines.push(m), warn: (m) => lines.push(m) };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // Off: no public URL (local development / CI).
  delete process.env.KEEP_ALIVE;
  assert.equal(startKeepAlive({ baseUrl: "", log: quiet() }).enabled, false);

  // Off: explicitly switched off, even with a URL.
  process.env.KEEP_ALIVE = "off";
  assert.equal(startKeepAlive({ baseUrl: "https://example.onrender.com", log: quiet() }).enabled, false);
  delete process.env.KEEP_ALIVE;

  // On: hits /api/ping, logs a failure (503, like Render while waking) and the recovery.
  let hits = 0;
  const paths = [];
  const server = http.createServer((req, res) => {
    hits++;
    paths.push(req.url);
    res.writeHead(hits === 1 ? 503 : 200, { "content-type": "application/json" });
    res.end('{"status":"ok"}');
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}/`; // trailing slash is trimmed

  const out = quiet();
  const ka = startKeepAlive({ baseUrl: base, intervalMs: 40, timeoutMs: 2000, log: out });
  assert.equal(ka.enabled, true);
  assert.equal(ka.url, base.replace(/\/$/, "") + "/api/ping");

  await wait(300);
  ka.stop();
  await wait(100); // a ping already in flight when stop() ran may still land
  const afterStop = hits;
  assert(afterStop >= 3, `expected at least 3 pings, got ${afterStop}`);
  assert(paths.every((p) => p === "/api/ping"), `unexpected paths: ${paths}`);
  assert(out.lines.some((l) => /ping failed \(1 in a row\): HTTP 503/.test(l)), out.lines.join("\n"));
  assert(out.lines.some((l) => /answering again after 1 failed ping/.test(l)), out.lines.join("\n"));

  await wait(150);
  assert.equal(hits, afterStop, "pings continued after stop()");

  // A server that is down counts as a failure, not a crash.
  await new Promise((r) => server.close(r));
  assert.equal(await ka.ping(), false);

  console.log("keep-alive tests passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
