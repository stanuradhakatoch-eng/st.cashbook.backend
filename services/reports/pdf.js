// Daily report → PDF (pdfkit), built in memory: nothing is written to disk.
//
// Layout (A4 landscape): header with logo, business, date and generation time;
// summary boxes; per-book summary; payment-mode and category summaries; the
// entries table (header repeated on every page, long text wrapped, a row never
// split across pages); footer on every page with page number and a
// confidentiality notice.
//
// Fonts: the built-in PDF fonts cover English and Western European letters
// only. Set REPORT_FONT_PATH (and REPORT_FONT_BOLD_PATH) to a .ttf file, for
// example Noto Sans, to print Hindi or other scripts and the ₹ sign. Without
// one, characters the font can't show are printed as "?" instead of garbage.
const fs = require('node:fs');
const path = require('node:path');
const PDFDocument = require('pdfkit');
const { formatMoney } = require('./calc');
const { formatDate, formatInstant, formatClock } = require('./time');

const INK = '#111827'; const GREY = '#6B7280'; const LINE = '#D1D5DB'; const HEAD_BG = '#F3F4F6';
const GREEN = '#16A34A'; const RED = '#DC2626'; const BLUE = '#2563EB';
const MARGIN = 36;
const FOOTER_H = 24;
const UPLOADS = path.resolve(__dirname, '..', '..', 'uploads');

const BUILT_IN = { regular: 'Helvetica', bold: 'Helvetica-Bold', custom: false };
let fontWarned = false;
function fonts() {
  const regular = process.env.REPORT_FONT_PATH;
  const bold = process.env.REPORT_FONT_BOLD_PATH || regular;
  if (!regular) return BUILT_IN;
  if (/\.(ttf|otf)$/i.test(regular) && /\.(ttf|otf)$/i.test(bold) && fs.existsSync(regular) && fs.existsSync(bold)) return { regular, bold, custom: true };
  warnFont();
  return BUILT_IN;
}
function warnFont() {
  if (!fontWarned) console.warn('[reports] REPORT_FONT_PATH is not a usable .ttf/.otf file: using the built-in PDF font');
  fontWarned = true;
}

// Built-in fonts use WinAnsi: keep printable Latin-1 and common punctuation.
const SAFE = /[^\x20-\x7E\xA0-\xFF\u2013\u2014\u2018\u2019\u201C\u201D\u2022\u2026\u20AC]/g;
const cleanText = (custom) => (s) => {
  const v = String(s ?? '').replace(/[\r\n\t]+/g, ' ');
  return custom ? v : v.replace(SAFE, '?');
};

// The business's own uploaded logo (set by upload-logo), if it is a PNG/JPEG.
function logoFile(business) {
  const logo = String(business.logo || '');
  if (!logo.startsWith(`/uploads/business-${business.id}-`)) return null;
  const file = path.join(UPLOADS, path.basename(logo));
  if (!/\.(png|jpe?g)$/i.test(file) || !file.startsWith(UPLOADS + path.sep)) return null;
  try { return fs.statSync(file).size < 2 * 1024 * 1024 ? file : null; } catch { return null; }
}

/**
 * report: output of buildDaily plus { business, timezone, generatedAt, includeDetails }.
 * Resolves to a Buffer.
 */
function renderPdf(report) {
  let f = fonts();
  if (f.custom) {
    try { const probe = new PDFDocument({ autoFirstPage: false }); probe.registerFont('R', f.regular); probe.registerFont('B', f.bold); probe.font('R'); probe.font('B'); }
    catch { warnFont(); f = BUILT_IN; } // a broken font file must not stop the report
  }
  const T = cleanText(f.custom);
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: MARGIN, bufferPages: true, info: {
    Title: `Daily Report - ${T(report.business.name)} - ${formatDate(report.date)}`, Author: 'Cashbook', Creator: 'Cashbook',
  } });
  // Built-in fonts by name: an alias for them makes pdfkit reload the font on
  // every switch (~2 ms each, minutes for a big report). A TTF needs the alias.
  if (f.custom) { doc.registerFont('R', f.regular); doc.registerFont('B', f.bold); }
  const FR = f.custom ? 'R' : 'Helvetica';
  const FB = f.custom ? 'B' : 'Helvetica-Bold';
  // pdfkit reopens a font on every switch (~2 ms): switch only when it changes.
  let current = null;
  const useFont = (name) => { if (name !== current) { doc.font(name); current = name; } return doc; };

  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve, reject) => { doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });

  const width = doc.page.width - MARGIN * 2;
  const bottom = () => doc.page.height - MARGIN - FOOTER_H;
  const generated = formatInstant(report.generatedAt, report.timezone);

  // ── header ──
  let x = MARGIN;
  const logo = logoFile(report.business);
  if (logo) {
    try { doc.image(logo, MARGIN, MARGIN, { fit: [40, 40] }); x = MARGIN + 50; } catch { /* unreadable image: skip */ }
  }
  useFont(FB).fontSize(18).fillColor(INK).text(T(report.business.name), x, MARGIN, { width: width - (x - MARGIN) });
  useFont(FR).fontSize(11).fillColor(GREY)
    .text(`Daily Report - ${formatDate(report.date)}`, x, doc.y + 2)
    .text(`Generated on ${generated} (${report.timezone})`, x, doc.y + 1);
  doc.y = Math.max(doc.y, MARGIN + 44) + 10;

  const warn = [];
  if (report.totals.unreadable) warn.push(`${report.totals.unreadable} entr${report.totals.unreadable === 1 ? 'y' : 'ies'} could not be read securely and are NOT included in this report.`);
  if (report.totals.invalid) warn.push(`${report.totals.invalid} entr${report.totals.invalid === 1 ? 'y has' : 'ies have'} invalid data and are NOT included.`);
  for (const w of warn) useFont(FB).fontSize(10).fillColor(RED).text(w, MARGIN, doc.y, { width });
  if (warn.length) doc.moveDown(0.5);

  // ── summary boxes ──
  const boxes = [
    ['Opening Balance', report.totals.opening, INK], ['Total Cash In', report.totals.cashIn, GREEN],
    ['Total Cash Out', report.totals.cashOut, RED], ['Net for the Day', report.totals.net, BLUE],
    ['Closing Balance', report.totals.closing, INK], ['Entries', null, INK],
  ];
  const gap = 8; const bw = (width - gap * (boxes.length - 1)) / boxes.length; const by = doc.y;
  boxes.forEach(([label, value, color], i) => {
    const bx = MARGIN + i * (bw + gap);
    doc.roundedRect(bx, by, bw, 46, 4).strokeColor(LINE).lineWidth(1).stroke();
    useFont(FR).fontSize(8.5).fillColor(GREY).text(label, bx + 8, by + 8, { width: bw - 16 });
    useFont(FB).fontSize(13).fillColor(color).text(value === null ? String(report.totals.count) : formatMoney(value), bx + 8, by + 23, { width: bw - 16 });
  });
  doc.y = by + 46 + 14;

  // ── tables ──
  function table(title, columns, rows, { emptyText = 'No entries' } = {}) {
    const total = columns.reduce((s, c) => s + c.w, 0);
    const cols = columns.map((c) => ({ ...c, w: (c.w / total) * width }));
    const pad = 4;
    const cellH = (row, font) => Math.max(...cols.map((c) => useFont(font).fontSize(8.5).heightOfString(T(row[c.key]), { width: c.w - pad * 2 }))) + pad * 2;
    const head = () => {
      const hr = Object.fromEntries(cols.map((c) => [c.key, c.label]));
      const h = cellH(hr, FB);
      let cx = MARGIN;
      doc.rect(MARGIN, doc.y, width, h).fill(HEAD_BG);
      const y = doc.y;
      for (const c of cols) {
        useFont(FB).fontSize(8.5).fillColor(INK).text(c.label, cx + pad, y + pad, { width: c.w - pad * 2, align: c.num ? 'right' : 'left' });
        cx += c.w;
      }
      doc.y = y + h;
    };
    if (doc.y + 60 > bottom()) doc.addPage();
    useFont(FB).fontSize(11).fillColor(INK).text(title, MARGIN, doc.y);
    doc.moveDown(0.3);
    head();
    if (!rows.length) {
      useFont(FR).fontSize(9).fillColor(GREY).text(emptyText, MARGIN + pad, doc.y + pad, { width });
      doc.y += 6;
    }
    for (const row of rows) {
      const h = cellH(row, row.bold ? FB : FR);
      if (doc.y + h > bottom()) { doc.addPage(); head(); } // never split a row
      const y = doc.y;
      let cx = MARGIN;
      for (const c of cols) {
        useFont(row.bold ? FB : FR).fontSize(8.5).fillColor(c.color ? c.color(row) : INK)
          .text(T(row[c.key]), cx + pad, y + pad, { width: c.w - pad * 2, align: c.num ? 'right' : 'left' });
        cx += c.w;
      }
      doc.moveTo(MARGIN, y + h).lineTo(MARGIN + width, y + h).strokeColor(LINE).lineWidth(0.5).stroke();
      doc.y = y + h;
    }
    doc.x = MARGIN;
    doc.moveDown(1);
  }

  const m = formatMoney;
  const signColor = (key) => (row) => (row[key]?.startsWith?.('-') ? RED : INK);
  table('Books', [
    { key: 'name', label: 'Book', w: 3 }, { key: 'count', label: 'Entries', w: 1, num: true },
    { key: 'opening', label: 'Opening', w: 1.6, num: true }, { key: 'cashIn', label: 'Cash In', w: 1.6, num: true, color: () => GREEN },
    { key: 'cashOut', label: 'Cash Out', w: 1.6, num: true, color: () => RED }, { key: 'closing', label: 'Closing', w: 1.6, num: true, color: signColor('closing') },
  ], [
    ...report.books.map((b) => ({ name: b.name + (b.unreadable ? ` (${b.unreadable} unreadable)` : ''), count: String(b.count), opening: m(b.opening), cashIn: m(b.cashIn), cashOut: m(b.cashOut), closing: m(b.closing) })),
    { name: 'Total', count: String(report.totals.count), opening: m(report.totals.opening), cashIn: m(report.totals.cashIn), cashOut: m(report.totals.cashOut), closing: m(report.totals.closing), bold: true },
  ], { emptyText: 'No books' });

  const groupCols = (label) => [
    { key: 'name', label, w: 3 }, { key: 'count', label: 'Entries', w: 1, num: true },
    { key: 'cashIn', label: 'Cash In', w: 1.6, num: true, color: () => GREEN }, { key: 'cashOut', label: 'Cash Out', w: 1.6, num: true, color: () => RED },
    { key: 'net', label: 'Net', w: 1.6, num: true, color: signColor('net') },
  ];
  const groupRows = (list) => list.map((g) => ({ name: g.name, count: String(g.count), cashIn: m(g.cashIn), cashOut: m(g.cashOut), net: m(g.net) }));
  table('Payment Modes', groupCols('Payment Mode'), groupRows(report.byMode));
  table('Categories', groupCols('Category'), groupRows(report.byCategory));

  if (report.includeDetails) {
    table('Entries', [
      { key: 'book', label: 'Book', w: 1.6 }, { key: 'time', label: 'Time', w: 0.9 }, { key: 'remark', label: 'Remark', w: 2.6 },
      { key: 'party', label: 'Party', w: 1.5 }, { key: 'category', label: 'Category', w: 1.3 }, { key: 'mode', label: 'Mode', w: 1.1 },
      { key: 'cashIn', label: 'Cash In', w: 1.2, num: true, color: () => GREEN }, { key: 'cashOut', label: 'Cash Out', w: 1.2, num: true, color: () => RED },
      { key: 'balance', label: 'Balance', w: 1.3, num: true, color: signColor('balance') }, { key: 'by', label: 'Entry By', w: 1.3 },
    ], report.entries.map((e) => ({
      book: e.book, time: formatClock(e.createdAt, report.timezone), remark: e.remark, party: e.party, category: e.category, mode: e.mode,
      cashIn: e.cashIn ? m(e.cashIn) : '', cashOut: e.cashOut ? m(e.cashOut) : '', balance: m(e.balance), by: e.by,
    })), { emptyText: 'No entries on this date' });
  }

  // ── footer on every page ──
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const y = doc.page.height - MARGIN - 12;
    const saved = doc.page.margins.bottom;
    doc.page.margins.bottom = 0; // writing in the footer must not add a page
    useFont(FR).fontSize(7.5).fillColor(GREY)
      .text(`${T(report.business.name)} | Generated ${generated} | Confidential: for authorised members of this business only.`, MARGIN, y, { width: width - 80, lineBreak: false, ellipsis: true })
      .text(`Page ${i - range.start + 1} of ${range.count}`, MARGIN + width - 80, y, { width: 80, align: 'right', lineBreak: false });
    doc.page.margins.bottom = saved;
  }
  doc.end();
  return done;
}

module.exports = { renderPdf, cleanText };
