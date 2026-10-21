"use strict";

/*
 * In-memory sliding-window rate limit (one server instance; resets on restart).
 *
 *   const limiter = slidingWindow({ limit: 20, windowMs: 60 * 60 * 1000 });
 *   if (limiter.hit(req.ip)) return res.status(429)…
 *
 * hit() records an attempt and says whether the key is now over the limit. Old
 * timestamps are pruned per key, never all at once: clearing the whole map on a
 * timer would hand everyone a fresh quota the moment after they used one up.
 */
function slidingWindow({ limit, windowMs }) {
  const hits = new Map(); // key -> [timestamps]

  const recentFor = (key, now) => (hits.get(key) || []).filter((t) => now - t < windowMs);

  function hit(key) {
    const now = Date.now();
    const recent = recentFor(key, now);
    recent.push(now);
    hits.set(key, recent);
    return recent.length > limit;
  }

  /* Over the limit already, without recording an attempt. */
  function blocked(key) {
    return recentFor(key, Date.now()).length >= limit;
  }

  function reset(key) {
    hits.delete(key);
  }

  setInterval(() => {
    const now = Date.now();
    for (const [key] of hits) {
      const recent = recentFor(key, now);
      if (recent.length) hits.set(key, recent);
      else hits.delete(key);
    }
  }, Math.min(windowMs, 10 * 60 * 1000)).unref();

  return { hit, blocked, reset };
}

module.exports = { slidingWindow };
