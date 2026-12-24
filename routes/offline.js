// Offline queue support (Phase 4).
//
// POST /api/offline/key   { deviceId, keyIds?: ["o0", ...] }
//   → { current: "o1", keys: [{ id, key }] }   (key: 32 bytes, base64)
//
// Gives the logged-in user the key that encrypts THEIR offline queue on THIS
// device (see services/crypto/offlineKeys.js). Never cached, never logged.
// Without CASHBOOK_OFFLINE_KEY_SECRET it answers 503 OFFLINE_UNAVAILABLE and the
// app simply doesn't offer offline saving; nothing else is affected.
const express = require('express');
const auth = require('../middleware/authMiddleware');
const offlineKeys = require('../services/crypto/offlineKeys');
const { createLimiter, limit } = require('../utils/rateLimit');

const router = express.Router();
const perUser = createLimiter({ windowMs: 10 * 60 * 1000, max: 60 });
let warned = false;

router.post('/key', auth, limit(perUser, (req) => `offline:${req.user.userId}`), (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { deviceId, keyIds } = req.body || {};
  if (typeof deviceId !== 'string' || !offlineKeys.DEVICE_RE.test(deviceId)) {
    return res.status(400).json({ error: 'deviceId must be 16-64 letters, digits, - or _' });
  }
  if (keyIds !== undefined && (!Array.isArray(keyIds) || keyIds.length > 10 || !keyIds.every((k) => typeof k === 'string' && offlineKeys.KEY_ID_RE.test(k)))) {
    return res.status(400).json({ error: 'keyIds must be a list of up to 10 key IDs' });
  }
  const result = offlineKeys.keysFor(req.user.userId, deviceId, keyIds || []);
  if (!result) {
    if (!warned) { warned = true; console.warn('[offline] offline saving disabled:', offlineKeys.status().problems.join('; ')); }
    return res.status(503).json({ error: 'Offline saving is not available on this server.', code: 'OFFLINE_UNAVAILABLE' });
  }
  res.json(result);
});

module.exports = router;
