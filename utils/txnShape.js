// How a transaction looks in API answers and reports, whichever store holds it.
// Shared by routes/transactions.js and the daily reports (services/reports), so
// a report always shows an entry exactly as the book page does.
const db = require('../db');

const parseCustom = (t) => {
  if (!t.custom_fields) return {};
  try { return JSON.parse(t.custom_fields); } catch { return {}; }
};

async function userNames(ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const params = unique.map((_, i) => `$${i + 1}`).join(',');
  const { rows } = await db.query(`SELECT id, name FROM users WHERE id IN (${params})`, unique);
  return new Map(rows.map((r) => [r.id, r.name]));
}

// Sheet transaction → the same shape the API has always returned.
function present(t, names) {
  const { request_hash: _h, status: _s, deleted_at: _da, deleted_by: _db, ...rest } = t;
  return { ...rest, customFields: parseCustom(t), created_by_name: names?.get(t.created_by) ?? null, storage: 'sheets' };
}

const timeOf = (v) => { const n = new Date(v).getTime(); return Number.isNaN(n) ? 0 : n; };
const newestFirst = (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : timeOf(b.created_at) - timeOf(a.created_at));
// node-pg returns a DATE as local midnight; toISOString() would shift it to the
// previous day on servers east of UTC (e.g. India). Use the local date parts.
const dateText = (d) => (d instanceof Date ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : d);

module.exports = { parseCustom, userNames, present, timeOf, newestFirst, dateText };
