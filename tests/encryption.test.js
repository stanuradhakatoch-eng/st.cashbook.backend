// Phase 3 – AES-256-GCM encryption service (services/crypto/encryption.js).
// Pure unit tests: no database, network or Google account.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const enc = require('../services/crypto/encryption');

const newKey = () => crypto.randomBytes(32).toString('base64');
const K1 = newKey();
const use = (env) => enc.reload({ CASHBOOK_ENCRYPTION_KEY: K1, ...env });
test.beforeEach(() => use({}));

const flip = (b64u, i = 0) => { const b = Buffer.from(b64u, 'base64url'); b[i] ^= 1; return b.toString('base64url'); };
const parts = (p) => p.split('.');
const code = (fn) => { try { fn(); return 'no error'; } catch (e) { assert.equal(e.name, 'EncryptionError'); return e.code; } };

test('encrypts and decrypts transaction data; result matches the original', () => {
  const txn = { type: 'IN', amount: 1500.5, date: '2026-12-20', party: 'Party ₹ नमस्ते', remarks: null, custom_fields: '{"a":1}' };
  const p = enc.encryptJson(txn, 'aad-1');
  assert.deepEqual(enc.decryptJson(p, 'aad-1'), txn);
  assert.ok(!p.includes('Party') && !p.includes('1500'));
});

test('payload format: v1.<keyId>.<iv 12B>.<tag 16B>.<ciphertext>, base64url', () => {
  const [v, kid, iv, tag, ct] = parts(enc.encrypt('hello'));
  assert.equal(v, 'v1');
  assert.equal(kid, 'k1');
  assert.equal(Buffer.from(iv, 'base64url').length, 12);
  assert.equal(Buffer.from(tag, 'base64url').length, 16);
  assert.ok(ct.length > 0);
});

test('every encryption uses a new random IV (1,000 encryptions, no repeats)', () => {
  const ivs = new Set();
  for (let i = 0; i < 1000; i++) ivs.add(parts(enc.encrypt('same text'))[2]);
  assert.equal(ivs.size, 1000);
});

test('wrong key is rejected', () => {
  const p = enc.encrypt('secret');
  use({ CASHBOOK_ENCRYPTION_KEY: newKey() });
  assert.equal(code(() => enc.decrypt(p)), 'auth_failed');
});

test('modified ciphertext is rejected', () => {
  const p = parts(enc.encrypt('secret amount 100'));
  p[4] = flip(p[4], 3);
  assert.equal(code(() => enc.decrypt(p.join('.'))), 'auth_failed');
});

test('modified authentication tag is rejected', () => {
  const p = parts(enc.encrypt('secret'));
  p[3] = flip(p[3], 15);
  assert.equal(code(() => enc.decrypt(p.join('.'))), 'auth_failed');
});

test('modified IV is rejected', () => {
  const p = parts(enc.encrypt('secret'));
  p[2] = flip(p[2], 0);
  assert.equal(code(() => enc.decrypt(p.join('.'))), 'auth_failed');
});

test('associated data must match (payload copied to another row fails)', () => {
  const p = enc.encrypt('secret', 'row|gs_1|biz_a|book_a1');
  assert.equal(enc.decrypt(p, 'row|gs_1|biz_a|book_a1'), 'secret');
  assert.equal(code(() => enc.decrypt(p, 'row|gs_1|biz_b|book_b1')), 'auth_failed');
  assert.equal(code(() => enc.decrypt(p)), 'auth_failed');
});

test('malformed payloads are rejected', () => {
  const good = parts(enc.encrypt('x'));
  const bad = [
    '', 'hello', 'v1', 'v1.k1.a.b', good.slice(0, 4).join('.'), [...good, 'extra'].join('.'),
    ['v1', 'k$1', ...good.slice(2)].join('.'),                                   // bad key id
    ['v1', 'k1', 'AAAA', ...good.slice(3)].join('.'),                             // IV wrong length
    ['v1', 'k1', good[2], 'AAAA', good[4]].join('.'),                             // tag wrong length
    ['v1', 'k1', good[2] + '=', good[3], good[4]].join('.'),                      // padding / not canonical
    ['v1', 'k1', good[2], good[3], good[4] + '+/'].join('.'),                     // not base64url
    'v1.' + 'A'.repeat(300000),                                                   // too large
    null, 42,
  ];
  for (const p of bad) assert.equal(code(() => enc.decrypt(p)), 'malformed', `should reject ${String(p).slice(0, 40)}`);
});

test('unsupported versions are rejected', () => {
  const p = parts(enc.encrypt('x'));
  assert.equal(code(() => enc.decrypt(['v2', ...p.slice(1)].join('.'))), 'unsupported_version');
  assert.equal(code(() => enc.decrypt(['v0', ...p.slice(1)].join('.'))), 'unsupported_version');
});

test('decrypted text that is not JSON is rejected by decryptJson', () => {
  assert.equal(code(() => enc.decryptJson(enc.encrypt('not json'))), 'malformed');
});

test('key rotation: new key encrypts, old key IDs still decrypt, unknown IDs are reported', () => {
  const old = enc.encrypt('written with k1');
  const K2 = newKey();
  use({ CASHBOOK_ENCRYPTION_KEY: K2, CASHBOOK_ENCRYPTION_KEY_ID: 'k2', CASHBOOK_ENCRYPTION_PREVIOUS_KEYS: `k1:${K1}` });
  assert.equal(enc.decrypt(old), 'written with k1');
  const fresh = enc.encrypt('written with k2');
  assert.equal(enc.keyIdOf(fresh), 'k2');
  use({ CASHBOOK_ENCRYPTION_KEY: K2, CASHBOOK_ENCRYPTION_KEY_ID: 'k2' }); // old key removed too early
  assert.equal(code(() => enc.decrypt(old)), 'unknown_key');
  assert.equal(enc.decrypt(fresh), 'written with k2');
});

test('key validation: missing, wrong length, not base64, not random, reused, bad IDs', () => {
  const p = (env) => enc.loadKeys(env).problems.join(' | ');
  assert.match(p({}), /CASHBOOK_ENCRYPTION_KEY is not set/);
  assert.match(p({ CASHBOOK_ENCRYPTION_KEY: crypto.randomBytes(16).toString('base64') }), /exactly 32 bytes \(got 16\)/);
  assert.match(p({ CASHBOOK_ENCRYPTION_KEY: crypto.randomBytes(48).toString('base64') }), /exactly 32 bytes/);
  assert.match(p({ CASHBOOK_ENCRYPTION_KEY: 'not base64 !!' }), /not base64/);
  assert.match(p({ CASHBOOK_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64') }), /not random/);
  assert.match(p({ CASHBOOK_ENCRYPTION_KEY: K1, JWT_SECRET: K1 }), /same as JWT_SECRET/);
  assert.match(p({ CASHBOOK_ENCRYPTION_KEY: K1, CASHBOOK_ENCRYPTION_KEY_ID: 'bad id!' }), /KEY_ID/);
  assert.match(p({ CASHBOOK_ENCRYPTION_KEY: K1, CASHBOOK_ENCRYPTION_PREVIOUS_KEYS: 'k1:' + newKey() }), /used twice/);
  assert.match(p({ CASHBOOK_ENCRYPTION_KEY: K1, CASHBOOK_ENCRYPTION_PREVIOUS_KEYS: 'nocolon' }), /id:base64key/);
  assert.equal(p({ CASHBOOK_ENCRYPTION_KEY: K1 }), '');
  assert.equal(p({ CASHBOOK_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64url') }), '', 'URL-safe base64 accepted');
});

test('without a valid key nothing is encrypted or decrypted, and errors carry no key material', () => {
  const p = enc.encrypt('x');
  enc.reload({});
  assert.equal(code(() => enc.encrypt('x')), 'key_missing');
  assert.equal(code(() => enc.decrypt(p)), 'key_missing');
  enc.reload({ CASHBOOK_ENCRYPTION_KEY: 'c2hvcnQ=' });
  try { enc.encrypt('x'); } catch (e) { assert.equal(e.code, 'key_invalid'); assert.ok(!e.message.includes('c2hvcnQ')); }
  assert.ok(!JSON.stringify(enc.status()).includes(K1), 'status never includes key material');
});

test('performance: 5,000 encrypt + decrypt round trips', () => {
  const row = JSON.stringify({ type: 'OUT', amount: 123.45, date: '2026-12-01', party: 'Some party name', remarks: 'A typical remark of moderate length' });
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 5000; i++) enc.decrypt(enc.encrypt(row, `aad${i}`), `aad${i}`);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`# perf: 5000 encrypt+decrypt round trips in ${ms.toFixed(0)} ms`);
  assert.ok(ms < 5000);
});
