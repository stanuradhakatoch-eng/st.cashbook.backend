// Small in-memory fixed-window rate limiter (no package needed).
// Counters reset when the server restarts and are not shared between
// instances; that is acceptable for a single Render instance.
function createLimiter({ windowMs, max }) {
  const hits = new Map(); // key -> { count, resetAt }

  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
  }, Math.min(windowMs, 60_000));
  timer.unref();

  return {
    // Counts one hit. Returns { allowed, retryAfter } (seconds).
    hit(key) {
      const now = Date.now();
      let entry = hits.get(key);
      if (!entry || entry.resetAt <= now) {
        entry = { count: 0, resetAt: now + windowMs };
        hits.set(key, entry);
      }
      entry.count++;
      return { allowed: entry.count <= max, retryAfter: Math.ceil((entry.resetAt - now) / 1000) };
    },
    reset(key) { hits.delete(key); },
  };
}

// Express middleware that limits by a key derived from the request.
function limit(limiter, keyFn, message) {
  return (req, res, next) => {
    const { allowed, retryAfter } = limiter.hit(keyFn(req));
    if (allowed) return next();
    res.set('Retry-After', String(retryAfter));
    return res.status(429).json({ error: message || 'Too many requests. Please try again later.' });
  };
}

module.exports = { createLimiter, limit };
