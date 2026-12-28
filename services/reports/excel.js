// Daily report → Excel .xlsx (exceljs), built in memory: nothing on disk.
//
// Sheet "Daily Summary": business, date, totals, per-book, payment-mode and
// category tables. Sheet "Transactions" (when details are included): one row per
// entry. Every figure is a plain number written by the backend: no formulas, so
// the file can't disagree with the PDF, the email or the app. Text cells are
// stored as text, so a remark starting with "=" is never run as a formula.
const ExcelJS = require('exceljs');
const { rupees } = require('./calc');
const { formatInstant, formatClock } = require('./time');

const MONEY = '#,##0.00;[Red]-#,##0.00';
const DATE = 'dd-mmm-yyyy';
const HEAD_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } };

const asDate = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const text = (v) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').slice(0, 32000);

function header(row) {
  row.font = { bold: true };
  row.eachCell((c) => { c.fill = HEAD_FILL; c.border = { bottom: { style: 'thin', color: { argb: 'FFD1D5DB' } } }; });
}

async function renderExcel(report) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Cashbook';
  wb.created = new Date(report.generatedAt);

  // ── Daily Summary ──
  const s = wb.addWorksheet('Daily Summary', { views: [{ state: 'frozen', ySplit: 1 }] });
  s.columns = [{ width: 34 }, { width: 12 }, { width: 18 }, { width: 18 }, { width: 18 }, { width: 18 }];
  const title = s.addRow([`${text(report.business.name)} - Daily Report`]);
  title.font = { bold: true, size: 14 };
  const kv = (label, value, fmt) => {
    const r = s.addRow([label, value]);
    r.getCell(1).font = { bold: true };
    if (fmt) r.getCell(2).numFmt = fmt;
    return r;
  };
  kv('Business', text(report.business.name));
  kv('Report date', asDate(report.date), DATE);
  kv('Generated on', `${formatInstant(report.generatedAt, report.timezone)} (${report.timezone})`);
  kv('Opening balance', rupees(report.totals.opening), MONEY);
  kv('Total cash in', rupees(report.totals.cashIn), MONEY);
  kv('Total cash out', rupees(report.totals.cashOut), MONEY);
  kv('Net for the day', rupees(report.totals.net), MONEY);
  kv('Closing balance', rupees(report.totals.closing), MONEY);
  kv('Entries', report.totals.count);
  if (report.totals.unreadable) kv('NOT included (could not be read securely)', report.totals.unreadable).getCell(1).font = { bold: true, color: { argb: 'FFDC2626' } };
  if (report.totals.invalid) kv('NOT included (invalid data)', report.totals.invalid).getCell(1).font = { bold: true, color: { argb: 'FFDC2626' } };

  const block = (heading, cols, rows) => {
    s.addRow([]);
    s.addRow([heading]).font = { bold: true, size: 12 };
    header(s.addRow(cols));
    for (const r of rows) {
      const row = s.addRow(r.values);
      r.money.forEach((i) => { row.getCell(i).numFmt = MONEY; });
      if (r.bold) row.font = { bold: true };
    }
  };
  block('Books', ['Book', 'Entries', 'Opening', 'Cash In', 'Cash Out', 'Closing'], [
    ...report.books.map((b) => ({ values: [text(b.name), b.count, rupees(b.opening), rupees(b.cashIn), rupees(b.cashOut), rupees(b.closing)], money: [3, 4, 5, 6] })),
    { values: ['Total', report.totals.count, rupees(report.totals.opening), rupees(report.totals.cashIn), rupees(report.totals.cashOut), rupees(report.totals.closing)], money: [3, 4, 5, 6], bold: true },
  ]);
  const groups = (list) => list.map((g) => ({ values: [text(g.name), g.count, rupees(g.cashIn), rupees(g.cashOut), rupees(g.net)], money: [3, 4, 5] }));
  block('Payment Modes', ['Payment Mode', 'Entries', 'Cash In', 'Cash Out', 'Net'], groups(report.byMode));
  block('Categories', ['Category', 'Entries', 'Cash In', 'Cash Out', 'Net'], groups(report.byCategory));

  // ── Transactions ──
  if (report.includeDetails) {
    const t = wb.addWorksheet('Transactions', { views: [{ state: 'frozen', ySplit: 1 }] });
    t.columns = [
      { header: 'Date', key: 'date', width: 13, style: { numFmt: DATE } },
      { header: 'Time', key: 'time', width: 10 },
      { header: 'Book', key: 'book', width: 22 },
      { header: 'Remark', key: 'remark', width: 36 },
      { header: 'Party', key: 'party', width: 20 },
      { header: 'Category', key: 'category', width: 18 },
      { header: 'Payment Mode', key: 'mode', width: 15 },
      { header: 'Cash In', key: 'cashIn', width: 14, style: { numFmt: MONEY } },
      { header: 'Cash Out', key: 'cashOut', width: 14, style: { numFmt: MONEY } },
      { header: 'Balance', key: 'balance', width: 15, style: { numFmt: MONEY } },
      { header: 'Entry By', key: 'by', width: 18 },
    ];
    header(t.getRow(1));
    for (const e of report.entries) {
      t.addRow({
        date: asDate(e.date), time: formatClock(e.createdAt, report.timezone), book: text(e.book), remark: text(e.remark),
        party: text(e.party), category: text(e.category), mode: text(e.mode),
        cashIn: e.cashIn ? rupees(e.cashIn) : null, cashOut: e.cashOut ? rupees(e.cashOut) : null, balance: rupees(e.balance), by: text(e.by),
      });
    }
    t.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, report.entries.length + 1), column: 11 } };
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = { renderExcel };
