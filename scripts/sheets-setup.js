// Prepare the transactions worksheet.
//
//   npm run sheets:setup
//
// - Worksheet missing        → creates it and writes the header row.
// - Worksheet empty          → writes the header row.
// - Header already correct   → does nothing.
// - Anything else (other data or a different header) → stops without
//   changing anything. Existing spreadsheet data is never overwritten.
// - Old plain-text (Phase 2, v1) header with NO data rows → replaced by the
//   encrypted v2 header. With data rows it stops: plain-text rows must be
//   migrated, never reinterpreted.
process.env.TRANSACTION_STORE = 'sheets';
const client = require('../services/sheets/client');
const { classify } = require('../services/sheets/errors');
const { COLUMNS, LAST_COL, LEGACY_V1_COLUMNS, trimRow } = require('../services/sheets/schema');

async function main() {
  const cfg = client.config();
  if (!cfg.ok) {
    console.log('Configuration incomplete:\n - ' + cfg.problems.join('\n - '));
    process.exitCode = 1;
    return;
  }
  const meta = await client.getMeta();
  let sheet = (meta.sheets || []).find((s) => s.properties?.title === cfg.sheetName);
  if (!sheet) {
    await client.addSheet(cfg.sheetName, COLUMNS.length);
    console.log(`Created worksheet "${cfg.sheetName}".`);
    sheet = { created: true };
  }
  const header = trimRow((await client.getValues('A1:ZZ1'))[0] || []);
  const same = header.length === COLUMNS.length && COLUMNS.every((c, i) => String(header[i]).trim() === c);
  if (same) {
    console.log(`Worksheet "${cfg.sheetName}" is ready (header already correct). Nothing changed.`);
    return;
  }
  const isLegacy = LEGACY_V1_COLUMNS.every((c, i) => String(header[i] ?? '').trim() === c);
  if (isLegacy) {
    const data = (await client.getValues('A2:Z')).filter((r) => r.some((v) => v !== '' && v !== null));
    if (data.length) {
      console.log(`Worksheet "${cfg.sheetName}" has the old plain-text layout and ${data.length} data row(s).`);
      console.log('Nothing was changed. These rows must be migrated (encrypted) first; use a new tab name meanwhile.');
      process.exitCode = 1;
      return;
    }
    // Header only: clear the old header cells and write the v2 header.
    const blanks = LEGACY_V1_COLUMNS.map((_, i) => COLUMNS[i] ?? '');
    await client.batchUpdate([{ range: 'A1:V1', values: [blanks] }]);
    console.log(`Upgraded the empty worksheet "${cfg.sheetName}" to the encrypted layout (${COLUMNS.length} columns). Ready.`);
    return;
  }
  const anything = await client.getValues(`A1:Z5`);
  if (header.length || anything.some((r) => r.some((v) => v !== '' && v !== null))) {
    console.log(`Worksheet "${cfg.sheetName}" already contains other data or a different header.`);
    console.log('Nothing was changed. Use an empty worksheet, or set GOOGLE_SHEET_NAME to a new tab name.');
    process.exitCode = 1;
    return;
  }
  await client.batchUpdate([{ range: `A1:${LAST_COL}1`, values: [COLUMNS] }]);
  console.log(`Wrote the header row (${COLUMNS.length} columns) to "${cfg.sheetName}". Ready.`);
}

main().catch((e) => {
  const err = classify(e);
  console.error(`Setup failed (${err.kind}). Run "npm run sheets:check" for details.`);
  process.exitCode = 1;
});
