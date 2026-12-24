// AES-256-GCM encryption for transaction data stored outside PostgreSQL
// (Google Sheets). Node's built-in crypto only.
//
// Payload format (one text cell):
//
//   v1.<keyId>.<iv>.<tag>.<ciphertext>
//
//   v1          payload format version
//   keyId       which key encrypted it (rotation: old keys stay readable)
//   iv          12 random bytes, new for every encryption    (base64url)
//   tag         16-byte GCM authentication tag                (base64url)
//   ciphertext  the encrypted UTF-8 text                      (base64url)
//
// Optional associated data (AAD) is authenticated but not stored: the caller
// passes the same AAD to decrypt. Used to tie a payload to its row's metadata,
// so a payload copied to another row, business or book fails to decrypt.
//
// Keys come only from the environment (never code, git, the sheet or the DB):
//   CASHBOOK_ENCRYPTION_KEY            current key: 32 random bytes, base64
//   CASHBOOK_ENCRYPTION_KEY_ID         its ID, default "k1" (letters/digits, max 16)
//   CASHBOOK_ENCRYPTION_PREVIOUS_KEYS  old keys, decrypt only: "k0:<base64>,k-1:<base64>"
//
// Generate a key:  node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
const crypto = require('node:crypto');

const ALGO = 'aes-256-gcm';
const FORMAT = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const MAX_PAYLOAD = 256 * 1024;
const KEY_ID_RE = /^[A-Za-z0-9]{1,16}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

class EncryptionError extends Error {
  // code: key_missing | key_invalid | malformed | unsupported_version | unknown_key | auth_failed
  constructor(code, message) {
    super(message);
    this.name = 'EncryptionError';
    this.code = code;
  }
}

// Accepts standard or URL-safe base64, with or without padding. Must decode to exactly 32 bytes.
function decodeKey(text, label) {
  const s = String(text || '').trim();
  if (!s) return { problem: `${label} is not set` };
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) return { problem: `${label} is not base64` };
  const buf = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (buf.length !== KEY_BYTES) return { problem: `${label} must decode to exactly 32 bytes (got ${buf.length})` };
  if (buf.every((b) => b === buf[0])) return { problem: `${label} is not random (all bytes equal)` };
  return { key: buf };
}

function loadKeys(env = process.env) {
  const problems = [];
  const keys = new Map();
  const currentId = (env.CASHBOOK_ENCRYPTION_KEY_ID || 'k1').trim();
  if (!KEY_ID_RE.test(currentId)) problems.push('CASHBOOK_ENCRYPTION_KEY_ID must be 1-16 letters or digits');

  const cur = decodeKey(env.CASHBOOK_ENCRYPTION_KEY, 'CASHBOOK_ENCRYPTION_KEY');
  if (cur.problem) problems.push(cur.problem);
  else keys.set(currentId, cur.key);

  // Never share a value with other secrets.
  const raw = String(env.CASHBOOK_ENCRYPTION_KEY || '').trim();
  for (const other of ['JWT_SECRET', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN']) {
    if (raw && env[other] && String(env[other]).trim() === raw) problems.push(`CASHBOOK_ENCRYPTION_KEY must not be the same as ${other}`);
  }

  const prev = String(env.CASHBOOK_ENCRYPTION_PREVIOUS_KEYS || '').trim();
  if (prev) {
    for (const part of prev.split(',').map((p) => p.trim()).filter(Boolean)) {
      const i = part.indexOf(':');
      const id = i > 0 ? part.slice(0, i).trim() : '';
      if (!KEY_ID_RE.test(id)) { problems.push('CASHBOOK_ENCRYPTION_PREVIOUS_KEYS entries must look like id:base64key'); continue; }
      if (id === currentId || keys.has(id)) { problems.push(`encryption key ID "${id}" is used twice`); continue; }
      const k = decodeKey(part.slice(i + 1), `previous key "${id}"`);
      if (k.problem) problems.push(k.problem); else keys.set(id, k.key);
    }
  }
  return { currentId, keys, problems, ok: problems.length === 0 };
}

let state = loadKeys();

function reload(env) { state = loadKeys(env); return status(); }
function status() { return { ok: state.ok, problems: [...state.problems], keyId: state.currentId, keyIds: [...state.keys.keys()] }; }

const b64u = (buf) => buf.toString('base64url');
function unb64u(s, label) {
  if (!B64URL_RE.test(s)) throw new EncryptionError('malformed', `${label} is not base64url`);
  const buf = Buffer.from(s, 'base64url');
  if (b64u(buf) !== s) throw new EncryptionError('malformed', `${label} is not canonical base64url`);
  return buf;
}

function requireKeys() {
  if (!state.ok) {
    const missing = state.problems.some((p) => / is not set$/.test(p));
    throw new EncryptionError(missing ? 'key_missing' : 'key_invalid', 'encryption key not configured');
  }
}

// text → payload string
function encrypt(plaintext, aad) {
  requireKeys();
  if (typeof plaintext !== 'string') throw new TypeError('plaintext must be a string');
  const key = state.keys.get(state.currentId);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGO, key, iv, { authTagLength: TAG_BYTES });
  if (aad !== undefined) cipher.setAAD(Buffer.from(String(aad), 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [FORMAT, state.currentId, b64u(iv), b64u(cipher.getAuthTag()), b64u(ct)].join('.');
}

// Strict structural check; returns the parts. Throws EncryptionError.
function parse(payload) {
  if (typeof payload !== 'string' || !payload) throw new EncryptionError('malformed', 'payload is empty');
  if (payload.length > MAX_PAYLOAD) throw new EncryptionError('malformed', 'payload too large');
  const parts = payload.split('.');
  if (parts[0] !== FORMAT) {
    if (/^v\d+$/.test(parts[0])) throw new EncryptionError('unsupported_version', `payload version ${parts[0]} is not supported`);
    throw new EncryptionError('malformed', 'payload has no version');
  }
  if (parts.length !== 5) throw new EncryptionError('malformed', 'payload must have 5 parts');
  const [, keyId, ivS, tagS, ctS] = parts;
  if (!KEY_ID_RE.test(keyId)) throw new EncryptionError('malformed', 'bad key ID');
  const iv = unb64u(ivS, 'iv');
  const tag = unb64u(tagS, 'tag');
  const ct = ctS === '' ? Buffer.alloc(0) : unb64u(ctS, 'ciphertext');
  if (iv.length !== IV_BYTES) throw new EncryptionError('malformed', 'iv must be 12 bytes');
  if (tag.length !== TAG_BYTES) throw new EncryptionError('malformed', 'tag must be 16 bytes');
  return { version: FORMAT, keyId, iv, tag, ct };
}

// payload string → text. Throws EncryptionError; never returns unauthenticated data.
function decrypt(payload, aad) {
  requireKeys();
  const p = parse(payload);
  const key = state.keys.get(p.keyId);
  if (!key) throw new EncryptionError('unknown_key', `no key with ID "${p.keyId}"`);
  try {
    const d = crypto.createDecipheriv(ALGO, key, p.iv, { authTagLength: TAG_BYTES });
    if (aad !== undefined) d.setAAD(Buffer.from(String(aad), 'utf8'));
    d.setAuthTag(p.tag);
    return Buffer.concat([d.update(p.ct), d.final()]).toString('utf8');
  } catch {
    throw new EncryptionError('auth_failed', 'payload could not be authenticated (wrong key or modified data)');
  }
}

const encryptJson = (obj, aad) => encrypt(JSON.stringify(obj), aad);
function decryptJson(payload, aad) {
  const text = decrypt(payload, aad);
  try { return JSON.parse(text); } catch { throw new EncryptionError('malformed', 'decrypted data is not JSON'); }
}

// Key ID of a payload without decrypting (for rotation reports).
function keyIdOf(payload) { try { return parse(payload).keyId; } catch { return null; } }

module.exports = { encrypt, decrypt, encryptJson, decryptJson, parse, keyIdOf, status, reload, loadKeys, EncryptionError, FORMAT };
