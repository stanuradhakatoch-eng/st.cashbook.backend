// Worksheet layout for transactions (schema v2, encrypted). Row 1 is this exact
// header; every other row is one transaction, identified by `id` (never by its
// row number).
//
// Only the metadata the app needs to find, authorise and order rows is plain
// text. Everything else, including the amount, type, date, party, remarks,
// category, payment mode, custom fields, user IDs and the duplicate-detection
// hash, is inside `payload`, encrypted with AES-256-GCM (services/crypto).
//
// The payload is bound to the row's plain cells (AAD): editing any of them by
// hand, or copying a payload to another row, business or book, makes the row
// unreadable instead of silently changing an entry.
const enc = require('../crypto/encryption');

const COLUMNS = [
  'id',             // A  gs_<32 hex>, stable, never reused
  'business_id',    // B  business that owned the book when written
  'book_id',        // C  authorisation is always by book_id
  'status',         // D  active | deleted
  'version',        // E  1, 2, 3… increases on every change
  'created_at',     // F  ISO timestamp
  'updated_at',     // G  ISO timestamp
  'deleted_at',     // H  ISO timestamp (empty while active)
  'payload',        // I  v1.<keyId>.<iv>.<tag>.<ciphertext>
  'schema_version', // J  2
];
const SCHEMA_VERSION = 2;
const LAST_COL = String.fromCharCode(64 + COLUMNS.length); // 'J'
const COL = Object.fromEntries(COLUMNS.map((c, i) => [c, i]));
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

// The Phase 2 (plain text) header, recognised only so setup can upgrade an
// empty worksheet and so a v1 sheet with data is refused, never misread.
const LEGACY_V1_COLUMNS = ['id', 'business_id', 'book_id', 'type', 'amount', 'date', 'party', 'remarks', 'category',
  'payment_mode', 'attachments', 'custom_fields', 'created_by', 'created_at', 'updated_at', 'updated_by', 'version',
  'status', 'deleted_at', 'deleted_by', 'request_hash', 'schema_version'];

// Fields kept inside the encrypted payload.
const SECRET_FIELDS = ['type', 'amount', 'date', 'party', 'remarks', 'category', 'payment_mode', 'attachments',
  'custom_fields', 'created_by', 'updated_by', 'deleted_by', 'request_hash'];

// Row without trailing empty cells (header comparisons).
const trimRow = (r) => { const a = [...r]; while (a.length && (a[a.length - 1] === '' || a[a.length - 1] == null)) a.pop(); return a; };

const text = (v) => {
  if (v === undefined || v === null) return null;
  const s = String(v);
  return s === '' ? null : s;
};

// Associated data: every plain cell except the payload itself.
const aadOf = (m) => ['cashbook.txn', SCHEMA_VERSION, m.id, m.business_id ?? '', m.book_id, m.status, m.version,
  m.created_at ?? '', m.updated_at ?? '', m.deleted_at ?? ''].join('|');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const optText = (v) => v === null || typeof v === 'string';

// Decrypted payload must look exactly like what toRow writes.
function validSecret(s) {
  return s && typeof s === 'object' && !Array.isArray(s)
    && ['IN', 'OUT'].includes(s.type)
    && typeof s.amount === 'number' && Number.isFinite(s.amount) && s.amount >= 0
    && typeof s.date === 'string' && DATE_RE.test(s.date)
    && ['party', 'remarks', 'category', 'payment_mode', 'attachments', 'custom_fields', 'created_by', 'updated_by', 'deleted_by', 'request_hash']
      .every((k) => optText(s[k] ?? null));
}

// Sheet row (array) →
//   { empty: true }                         blank row
//   { invalid: true, id, reason }           not a transaction row (bad id/book/schema)
//   { unreadable: true, id, bookId, reason} looks like ours but cannot be decrypted / validated
//   { txn }                                 decrypted, authenticated transaction
function parseRow(values) {
  if (!Array.isArray(values) || values.every((v) => v === '' || v === null || v === undefined)) return { empty: true };
  const get = (name) => values[COL[name]];
  const id = text(get('id'));
  const bookId = text(get('book_id'));
  if (!id || !ID_RE.test(id) || !bookId) return { invalid: true, id, reason: 'metadata' };
  if (Number(get('schema_version')) !== SCHEMA_VERSION) return { unreadable: true, id, bookId, reason: 'schema_version' };

  const statusCell = text(get('status'));
  const version = Number(get('version'));
  if (!['active', 'deleted'].includes(statusCell) || !Number.isInteger(version) || version < 1) {
    return { unreadable: true, id, bookId, reason: 'metadata' };
  }
  const meta = {
    id, business_id: text(get('business_id')), book_id: bookId, status: statusCell, version,
    created_at: text(get('created_at')), updated_at: text(get('updated_at')), deleted_at: text(get('deleted_at')),
  };
  let secret;
  try {
    secret = enc.decryptJson(text(get('payload')) || '', aadOf(meta));
  } catch (err) {
    return { unreadable: true, id, bookId, reason: err.code || 'decrypt' };
  }
  if (!validSecret(secret)) return { unreadable: true, id, bookId, reason: 'content' };
  const txn = { ...meta };
  for (const k of SECRET_FIELDS) txn[k] = secret[k] ?? null;
  txn.amount = Math.round(secret.amount * 100) / 100;
  return { txn };
}

// Transaction object → sheet row (array). Encrypts every secret field.
// Throws EncryptionError if no key is configured: nothing is written then.
function toRow(t) {
  const meta = {
    id: t.id, business_id: t.business_id ?? null, book_id: t.book_id,
    status: t.status === 'deleted' ? 'deleted' : 'active',
    version: Number(t.version) || 1,
    created_at: t.created_at ?? null, updated_at: t.updated_at ?? null, deleted_at: t.deleted_at ?? null,
  };
  const secret = {};
  for (const k of SECRET_FIELDS) secret[k] = t[k] === undefined || t[k] === '' ? null : t[k];
  secret.amount = Number(t.amount);
  secret.type = t.type;
  secret.date = t.date;
  for (const k of ['party', 'remarks', 'category', 'payment_mode', 'attachments', 'custom_fields', 'created_by', 'updated_by', 'deleted_by', 'request_hash']) {
    if (secret[k] !== null) secret[k] = String(secret[k]);
  }
  const payload = enc.encryptJson(secret, aadOf(meta));
  return COLUMNS.map((c) => {
    if (c === 'schema_version') return SCHEMA_VERSION;
    if (c === 'payload') return payload;
    if (c === 'version') return meta.version;
    const v = meta[c];
    return v === undefined || v === null ? '' : String(v);
  });
}

module.exports = { trimRow, COLUMNS, SCHEMA_VERSION, LAST_COL, COL, ID_RE, LEGACY_V1_COLUMNS, SECRET_FIELDS, parseRow, toRow, aadOf };
