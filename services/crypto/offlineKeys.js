// Keys for the browser's offline queue (Phase 4).
//
// Entries saved while the device is offline are encrypted in the browser
// (Web Crypto, AES-256-GCM) before they go into IndexedDB. The browser never
// stores that key: after every page load it asks this server for it, which
// needs a valid login. So the encrypted queue on a stolen disk or a shared
// browser profile cannot be read without signing in as the same user.
//
// The key for one user on one device is derived, not stored:
//
//   key = HKDF-SHA256(secret, salt = "cashbook.offline.v1",
//                     info = "<keyId>|<userId>|<deviceId>", 32 bytes)
//
// Environment (never code, git, the database, the sheet or the browser):
//   CASHBOOK_OFFLINE_KEY_SECRET           32 random bytes, base64
//   CASHBOOK_OFFLINE_KEY_ID               its ID, default "o1" (letters/digits, max 16)
//   CASHBOOK_OFFLINE_PREVIOUS_SECRETS     old secrets, "o0:<base64>,..." (still served
//                                         so queued entries made before a rotation sync)
//
// This secret is separate from the Phase 3 CASHBOOK_ENCRYPTION_KEY: the Phase 3
// key never leaves the server. Only per-user derived keys are sent, and only to
// that user.
const crypto = require('node:crypto');

const KEY_BYTES = 32;
const KEY_ID_RE = /^[A-Za-z0-9]{1,16}$/;
const DEVICE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const SALT = Buffer.from('cashbook.offline.v1');

function decodeSecret(text, label) {
  const s = String(text || '').trim();
  if (!s) return { problem: `${label} is not set` };
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) return { problem: `${label} is not base64` };
  const buf = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (buf.length !== KEY_BYTES) return { problem: `${label} must decode to exactly 32 bytes (got ${buf.length})` };
  if (buf.every((b) => b === buf[0])) return { problem: `${label} is not random (all bytes equal)` };
  return { key: buf };
}

function load(env = process.env) {
  const problems = [];
  const secrets = new Map();
  const currentId = (env.CASHBOOK_OFFLINE_KEY_ID || 'o1').trim();
  if (!KEY_ID_RE.test(currentId)) problems.push('CASHBOOK_OFFLINE_KEY_ID must be 1-16 letters or digits');

  const raw = String(env.CASHBOOK_OFFLINE_KEY_SECRET || '').trim();
  const cur = decodeSecret(raw, 'CASHBOOK_OFFLINE_KEY_SECRET');
  if (cur.problem) problems.push(cur.problem); else secrets.set(currentId, cur.key);

  // Must never reuse another secret, above all the Phase 3 key.
  for (const other of ['CASHBOOK_ENCRYPTION_KEY', 'JWT_SECRET', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN']) {
    if (raw && env[other] && String(env[other]).trim() === raw) problems.push(`CASHBOOK_OFFLINE_KEY_SECRET must not be the same as ${other}`);
  }

  const prev = String(env.CASHBOOK_OFFLINE_PREVIOUS_SECRETS || '').trim();
  for (const part of prev ? prev.split(',').map((p) => p.trim()).filter(Boolean) : []) {
    const i = part.indexOf(':');
    const id = i > 0 ? part.slice(0, i).trim() : '';
    if (!KEY_ID_RE.test(id)) { problems.push('CASHBOOK_OFFLINE_PREVIOUS_SECRETS entries must look like id:base64'); continue; }
    if (secrets.has(id) || id === currentId) { problems.push(`offline key ID "${id}" is used twice`); continue; }
    const k = decodeSecret(part.slice(i + 1), `previous offline secret "${id}"`);
    if (k.problem) problems.push(k.problem); else secrets.set(id, k.key);
  }
  return { ok: problems.length === 0, problems, currentId, secrets };
}

let state = null;
const current = () => (state ||= load());
function reload(env = process.env) { state = load(env); return state; }

function derive(secret, keyId, userId, deviceId) {
  const info = Buffer.from(`${keyId}|${userId}|${deviceId}`);
  return Buffer.from(crypto.hkdfSync('sha256', secret, SALT, info, KEY_BYTES));
}

// Keys for one user's device: the current one, plus older ones the browser
// asks for by ID (entries queued before a rotation). Unknown IDs are ignored.
function keysFor(userId, deviceId, wantedIds = []) {
  const s = current();
  if (!s.ok) return null;
  const out = [{ id: s.currentId, key: derive(s.secrets.get(s.currentId), s.currentId, userId, deviceId).toString('base64') }];
  for (const id of new Set(wantedIds)) {
    if (id === s.currentId || !s.secrets.has(id)) continue;
    out.push({ id, key: derive(s.secrets.get(id), id, userId, deviceId).toString('base64') });
  }
  return { current: s.currentId, keys: out };
}

module.exports = { load, reload, keysFor, derive, status: () => { const s = current(); return { ok: s.ok, problems: s.problems, currentId: s.currentId }; }, DEVICE_RE, KEY_ID_RE };
