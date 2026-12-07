"use strict";

/*
 * Self keep-alive for Render's free plan.
 *
 * Render spins a free web service down after 15 minutes without inbound traffic, and
 * while it is asleep or waking up Render itself answers with 503 (our /api/ping never
 * does). An external pinger (cron-job.org) can keep it awake, but cron-job.org turns a
 * job off after ~25 failures, and from then on nothing keeps the server up.
 *
 * So the server also pings its own public URL (RENDER_EXTERNAL_URL, set by Render). The
 * request leaves through the internet and comes back in through Render's proxy, so it
 * counts as inbound traffic. It runs for as long as the process runs and starts again
 * after every restart and deploy. It cannot wake an instance that is already asleep:
 * the external pinger is still there for that.
 *
 * Off when RENDER_EXTERNAL_URL is missing (local development, CI) or KEEP_ALIVE=off.
 */

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000; // even two missed pings in a row stay under Render's 15 minutes
const DEFAULT_TIMEOUT_MS = 30 * 1000;

function startKeepAlive({
  baseUrl = process.env.RENDER_EXTERNAL_URL ||
    (process.env.RENDER_EXTERNAL_HOSTNAME ? `https://${process.env.RENDER_EXTERNAL_HOSTNAME}` : ""),
  intervalMs = DEFAULT_INTERVAL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  log = console,
} = {}) {
  if (/^(0|off|false|no)$/i.test((process.env.KEEP_ALIVE || "").trim())) {
    log.log("[keep-alive] off (KEEP_ALIVE=off)");
    return { enabled: false, stop() {} };
  }
  if (!baseUrl) return { enabled: false, stop() {} };

  const url = String(baseUrl).trim().replace(/\/+$/, "") + "/api/ping";
  let failures = 0;

  async function ping() {
    try {
      const res = await fetch(url, {
        headers: { "user-agent": "shopping-list-server keep-alive" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      await res.arrayBuffer().catch(() => {}); // read the body so the connection is released
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (failures) log.log(`[keep-alive] answering again after ${failures} failed ping(s)`);
      failures = 0;
      return true;
    } catch (err) {
      failures++;
      log.warn(`[keep-alive] ping failed (${failures} in a row): ${err.message}`);
      return false;
    }
  }

  const timer = setInterval(ping, intervalMs);
  timer.unref(); // never keeps the process alive on shutdown
  log.log(`[keep-alive] pinging ${url} every ${Math.round(intervalMs / 1000)} s`);
  return { enabled: true, url, ping, stop: () => clearInterval(timer) };
}

module.exports = { startKeepAlive };
