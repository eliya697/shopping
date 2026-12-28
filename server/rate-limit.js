"use strict";

const net = require("net");
const { securityLog } = require("./security-log");

/*
 * The visitor's own address, for limits that count per person.
 *
 * On Render every request comes through Cloudflare and then Render's own proxy, so
 * Express's req.ip is a proxy address that many visitors share: strangers used up each
 * other's limits. Cloudflare puts the real address in CF-Connecting-IP, and refuses
 * requests that arrive with a forged one (403, error 1000). Anywhere else the header
 * could be made up, so it's only read on Render.
 */
let warnedNoHeader = false;
function clientIp(req) {
  let ip = req.ip || "";
  if (process.env.RENDER) {
    const visitor = (req.get("cf-connecting-ip") || "").trim();
    if (net.isIP(visitor)) ip = visitor;
    else if (!warnedNoHeader) {
      warnedNoHeader = true;
      console.warn("[security] a request came without CF-Connecting-IP: its limits count the proxy's address");
    }
  }
  ip = ip.replace(/^::ffff:(?=\d+\.)/i, "");
  return net.isIPv6(ip) ? ipv6Network(ip) : ip;
}

/* One home or phone gets a whole /64 of IPv6 addresses and can switch between them freely. */
function ipv6Network(ip) {
  const [head, tail] = ip.split("%")[0].split("::").map((part) => (part ? part.split(":") : []));
  const groups = tail ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail] : head;
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":") + "::/64";
}

/*
 * In-memory sliding-window rate limit (one server instance; resets on restart).
 *
 *   const limiter = slidingWindow({ limit: 20, windowMs: 60 * 60 * 1000, name: "sign-ups" });
 *   if (limiter.hit(clientIp(req))) return res.status(429)…
 *
 * hit() records an attempt and says whether the key is over the limit. Attempts over the
 * limit aren't recorded, so a flood can't make the lists grow. Old timestamps are pruned
 * per key, never all at once: clearing the whole map on a timer would hand everyone a
 * fresh quota the moment after they used one up.
 *
 * When only failures should count (wrong passwords), still call hit() BEFORE the first
 * await and undo() after a success. Counting after the check lets a burst of guesses sent
 * together through, because none of them has failed yet when the others are let in.
 *
 * `name`: the first refusal of each key is written to the security log.
 */
function slidingWindow({ limit, windowMs, name = "" }) {
  const hits = new Map(); // key -> [timestamps]
  const reported = new Set(); // keys whose current block is already in the log

  const recentFor = (key, now) => (hits.get(key) || []).filter((t) => now - t < windowMs);

  function answer(key, over) {
    if (!over) reported.delete(key);
    else if (name && !reported.has(key)) {
      reported.add(key);
      securityLog(`limit reached: ${name}`, key);
    }
    return over;
  }

  function hit(key) {
    const now = Date.now();
    const recent = recentFor(key, now);
    const over = recent.length >= limit;
    if (!over) recent.push(now);
    hits.set(key, recent);
    return answer(key, over);
  }

  /* Over the limit already, without recording an attempt. */
  function blocked(key) {
    return answer(key, recentFor(key, Date.now()).length >= limit);
  }

  /* Takes the latest attempt back (it turned out not to be a failure). */
  function undo(key) {
    const recent = hits.get(key);
    if (recent) recent.pop();
  }

  function reset(key) {
    hits.delete(key);
    reported.delete(key);
  }

  setInterval(() => {
    const now = Date.now();
    for (const [key] of hits) {
      const recent = recentFor(key, now);
      if (recent.length) hits.set(key, recent);
      else reset(key);
    }
  }, Math.min(windowMs, 10 * 60 * 1000)).unref();

  return { hit, blocked, undo, reset };
}

module.exports = { slidingWindow, clientIp };
