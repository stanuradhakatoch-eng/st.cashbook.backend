// Validation for cashbook entries (single add, edit and bulk import).
const MAX_AMOUNT = 9999999999999.99; // fits NUMERIC(15,2)
const LIMITS = { party: 200, remarks: 1000, category: 100, payment_mode: 100 };

// Accepts a number or a plain numeric string ("1500", "1500.50").
// Up to 2 decimals; floats like 0.1+0.2 that are within a hair of 2 decimals
// are rounded, anything with real extra precision is rejected.
function parseAmount(raw) {
  let n;
  if (typeof raw === 'number') n = raw;
  else if (typeof raw === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(raw)) n = Number(raw);
  else return { error: 'Amount must be a number' };
  if (!Number.isFinite(n)) return { error: 'Amount must be a number' };
  if (n <= 0) return { error: 'Amount must be greater than 0' };
  if (n > MAX_AMOUNT) return { error: 'Amount is too large' };
  const cents = n * 100;
  const tolerance = Math.max(1e-6, cents * Number.EPSILON * 8); // float noise only
  if (Math.abs(cents - Math.round(cents)) > tolerance)
    return { error: 'Amount can have at most 2 decimal places' };
  return { value: Math.round(cents) / 100 };
}

function parseDate(raw) {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return { error: 'Date must be YYYY-MM-DD' };
  const [y, m, d] = raw.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return { error: 'Date is not a real calendar date' };
  const maxYear = new Date().getUTCFullYear() + 1;
  if (y < 1900 || y > maxYear) return { error: `Date must be between 1900 and ${maxYear}` };
  return { value: raw };
}

function parseCreatedAt(raw) {
  if (raw === undefined || raw === null || raw === '') return { value: null };
  if (typeof raw !== 'string' || raw.length > 40 || isNaN(Date.parse(raw))) return { error: 'Invalid entry time' };
  return { value: raw };
}

function optionalText(raw, field) {
  if (raw === undefined || raw === null || raw === '') return { value: null };
  if (typeof raw !== 'string' && typeof raw !== 'number') return { error: `${field} must be text` };
  const s = String(raw);
  if (s.length > LIMITS[field]) return { error: `${field} is too long (max ${LIMITS[field]} characters)` };
  return { value: s };
}

function parseCustomFields(raw) {
  if (raw === undefined || raw === null) return { value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'customFields must be an object' };
  const entries = Object.entries(raw);
  if (entries.length > 50) return { error: 'Too many custom fields' };
  const out = {};
  for (const [k, v] of entries) {
    if (k.length > 100) return { error: 'Custom field name is too long' };
    if (v !== null && typeof v === 'object') return { error: 'Custom field values must be text' };
    const s = v === null || v === undefined ? '' : String(v);
    if (s.length > 1000) return { error: 'Custom field value is too long' };
    out[k] = s;
  }
  return { value: out };
}

// Returns { value } with cleaned fields, or { error }.
function validateEntry(body) {
  const e = body || {};
  if (!['IN', 'OUT'].includes(e.type)) return { error: 'type must be IN or OUT' };
  const amount = parseAmount(e.amount);
  if (amount.error) return amount;
  const date = parseDate(e.date);
  if (date.error) return date;
  const createdAt = parseCreatedAt(e.created_at);
  if (createdAt.error) return createdAt;
  const value = { type: e.type, amount: amount.value, date: date.value, created_at: createdAt.value };
  for (const f of ['party', 'remarks', 'category', 'payment_mode']) {
    const r = optionalText(e[f], f);
    if (r.error) return r;
    value[f] = r.value;
  }
  const cf = parseCustomFields(e.customFields);
  if (cf.error) return cf;
  value.customFields = cf.value;
  return { value };
}

module.exports = { validateEntry, parseAmount, parseDate };
