// Daily report figures. Pure functions: no database, Google or email here.
//
// The rules are the app's existing ones (book page, PDF and Excel export):
//   IN adds to the balance, OUT takes away; balance = Cash In − Cash Out.
//   Running balance goes oldest → newest; entries of one date in the order
//   they were created.
// Opening balance of a day = balance of all the book's entries dated BEFORE
// that day; closing = opening + that day's Cash In − Cash Out.
//
// Money is added up in whole paise (integers), never in floating point, so
// totals don't drift (0.1 + 0.2 stays 0.30). Every amount the app stores has at
// most 2 decimals (validateEntry), so rounding to paise loses nothing.
const toPaise = (amount) => {
  const n = Number(amount);
  return Number.isFinite(n) ? Math.round(n * 100) : NaN;
};
const rupees = (paise) => paise / 100;

const timeOf = (v) => { const n = new Date(v).getTime(); return Number.isNaN(n) ? 0 : n; };
const oldestFirst = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : timeOf(a.created_at) - timeOf(b.created_at));

// A stored entry the report can use, or null (wrong type, bad amount or date).
function usable(t) {
  if (!t || (t.type !== 'IN' && t.type !== 'OUT')) return null;
  const paise = toPaise(t.amount);
  if (!Number.isInteger(paise) || paise <= 0) return null;
  if (typeof t.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(t.date)) return null;
  return paise;
}

function addTo(groups, name, type, paise) {
  const g = groups.get(name) || { name, count: 0, cashIn: 0, cashOut: 0 };
  g.count++;
  if (type === 'IN') g.cashIn += paise; else g.cashOut += paise;
  groups.set(name, g);
}

const byName = (map) => [...map.values()]
  .map((g) => ({ ...g, net: g.cashIn - g.cashOut }))
  .sort((a, b) => a.name.localeCompare(b.name));

/**
 * books: [{ id, name, entries: [...all active entries of the book, any date], unreadable }]
 * Returns every figure in paise (integers). The same object feeds the JSON
 * preview, the PDF, the Excel file and the email, so they always agree.
 */
function buildDaily({ date, books }) {
  const totals = { opening: 0, cashIn: 0, cashOut: 0, net: 0, closing: 0, count: 0, unreadable: 0, invalid: 0 };
  const modes = new Map();
  const categories = new Map();
  const entries = [];
  const bookRows = [];
  const seen = new Set(); // an entry is counted once, even if a list repeats it

  for (const book of books) {
    const b = { id: book.id, name: book.name, opening: 0, cashIn: 0, cashOut: 0, net: 0, closing: 0, count: 0, unreadable: book.unreadable || 0, invalid: 0 };
    const today = [];
    for (const t of book.entries) {
      if (t.id && seen.has(t.id)) continue;
      if (t.id) seen.add(t.id);
      const paise = usable(t);
      if (paise === null) { b.invalid++; continue; }
      if (t.date < date) b.opening += t.type === 'IN' ? paise : -paise;
      else if (t.date === date) today.push({ t, paise });
    }
    today.sort((x, y) => oldestFirst(x.t, y.t));
    let running = b.opening;
    for (const { t, paise } of today) {
      const isIn = t.type === 'IN';
      if (isIn) b.cashIn += paise; else b.cashOut += paise;
      running += isIn ? paise : -paise;
      b.count++;
      addTo(modes, t.payment_mode || 'No Payment Mode', t.type, paise);
      addTo(categories, t.category || 'No Category', t.type, paise);
      entries.push({
        id: t.id, bookId: book.id, book: book.name, date: t.date, createdAt: t.created_at || null,
        type: t.type, cashIn: isIn ? paise : 0, cashOut: isIn ? 0 : paise, balance: running,
        remark: t.remarks || '', party: t.party || '', category: t.category || '', mode: t.payment_mode || '',
        by: t.created_by_name || '',
      });
    }
    b.net = b.cashIn - b.cashOut;
    b.closing = b.opening + b.net;
    for (const k of ['opening', 'cashIn', 'cashOut', 'net', 'closing', 'count', 'unreadable', 'invalid']) totals[k] += b[k];
    bookRows.push(b);
  }

  return { date, totals, books: bookRows, byMode: byName(modes), byCategory: byName(categories), entries };
}

// Paise → rupees for JSON answers (numbers with at most 2 decimals).
function toRupees(report) {
  const money = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, ['opening', 'cashIn', 'cashOut', 'net', 'closing', 'balance'].includes(k) ? rupees(v) : v]));
  return {
    date: report.date,
    totals: money(report.totals),
    books: report.books.map(money),
    byMode: report.byMode.map(money),
    byCategory: report.byCategory.map(money),
    entryCount: report.entries.length,
  };
}

// 123456.5 → "1,23,456.50" (Indian grouping, always 2 decimals, minus sign kept).
function formatMoney(paise) {
  const neg = paise < 0;
  const abs = Math.abs(paise);
  const whole = Math.floor(abs / 100).toString();
  const frac = String(abs % 100).padStart(2, '0');
  const last3 = whole.slice(-3);
  const rest = whole.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${rest ? `${rest},` : ''}${last3}.${frac}`;
}

module.exports = { buildDaily, toRupees, toPaise, rupees, formatMoney, usable };
