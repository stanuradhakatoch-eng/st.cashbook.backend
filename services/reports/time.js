// Dates and times for daily reports, in the business's own timezone.
//
// Entry dates are plain calendar dates (YYYY-MM-DD) chosen by the user, so a
// report for 24 Dec contains exactly the entries dated 24 Dec. The timezone
// decides only what "today" is for the scheduler, and how times are shown.
// Intl does the timezone work, so daylight-saving changes are handled.
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function isValidTimezone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

// A real calendar date in YYYY-MM-DD form (rejects 2026-02-30).
function isValidDate(s) {
  const m = typeof s === 'string' && DATE_RE.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

const isValidTime = (s) => typeof s === 'string' && TIME_RE.test(s);

// { date: 'YYYY-MM-DD', time: 'HH:MM' } of an instant in a timezone.
function localParts(instant, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(instant).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

// Whole days between two YYYY-MM-DD dates (b - a).
function daysBetween(a, b) {
  const toUtc = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((toUtc(b) - toUtc(a)) / 86400000);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// 2026-12-24 → "24 Dec 2026"
function formatDate(s) {
  const m = DATE_RE.exec(String(s || ''));
  return m ? `${m[3]} ${MONTHS[+m[2] - 1]} ${m[1]}` : String(s || '');
}

// An instant shown in the business timezone: "24 Dec 2026, 9:05 PM".
function formatInstant(value, tz) {
  const d = new Date(value);
  if (!value || Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-GB', { timeZone: tz, day: '2-digit', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true });
}

// Only the time of day: "9:05 PM".
function formatClock(value, tz) {
  const d = new Date(value);
  if (!value || Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
}

module.exports = { isValidTimezone, isValidDate, isValidTime, localParts, daysBetween, formatDate, formatInstant, formatClock };
