// created_at columns are TEXT: PostgreSQL stores now()::text
// ("2026-12-18 10:00:00.123+05:30"), SQLite stores CURRENT_TIMESTAMP in UTC
// without a zone ("2026-12-18 10:00:00"). Returns a Date or null.
function parseDbTime(value) {
  if (!value) return null;
  if (value instanceof Date) return value;
  let s = String(value).trim().replace(' ', 'T');
  if (!/[zZ]|[+-]\d{2}(:?\d{2})?$/.test(s)) s += 'Z';
  s = s.replace(/([+-]\d{2})$/, '$1:00'); // "+05" -> "+05:00"
  const d = new Date(s);
  return isNaN(d) ? null : d;
}

module.exports = { parseDbTime };
