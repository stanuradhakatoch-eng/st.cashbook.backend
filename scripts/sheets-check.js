// Check the Google Sheets connection.
//
//   npm run sheets:check                  read-only checks
//   npm run sheets:check -- --write-test  also write + read a dummy row in a
//                                         TEMPORARY worksheet, then delete it
//
// Never prints credentials or cell contents, and never touches the
// transactions worksheet's data.
process.env.TRANSACTION_STORE = 'sheets';
const client = require('../services/sheets/client');
const { classify } = require('../services/sheets/errors');
const { COLUMNS, LAST_COL, LEGACY_V1_COLUMNS, parseRow, trimRow } = require('../services/sheets/schema');
const enc = require('../services/crypto/encryption');

const ok = (m) => console.log('  ✅', m);
const bad = (m) => console.log('  ❌', m);
const hint = (m) => console.log('     →', m);

const HINTS = {
  auth: 'The key was rejected. Check GOOGLE_SERVICE_ACCOUNT_EMAIL / GOOGLE_PRIVATE_KEY belong to the same, still active, service account.',
  permission: 'Share the spreadsheet with the service account email as Editor (Share button in Google Sheets), and make sure the Google Sheets API is enabled in the Google Cloud project.',
  not_found: 'GOOGLE_SPREADSHEET_ID is wrong, or the spreadsheet is not shared with the service account.',
  network: 'This computer cannot reach Google. Check the internet connection / firewall.',
  timeout: 'Google did not answer in time. Try again, or raise GOOGLE_SHEETS_TIMEOUT_MS.',
  rate_limit: 'Google rate limit reached. Wait a minute and try again.',
};

const OAUTH_HINTS = {
  auth: 'Google rejected the OAuth login (refresh token expired or revoked, or client ID/secret wrong). Run: npm run sheets:auth  to sign in again. If the consent screen is "External / Testing", tokens expire after 7 days: publish the app or use an Internal user type.',
  permission: 'The signed-in Google account cannot edit this spreadsheet, or the Google Sheets API is not enabled in the Cloud project. Sign in (npm run sheets:auth) with an account that has Editor access.',
  not_found: 'GOOGLE_SPREADSHEET_ID is wrong, or the signed-in Google account cannot open it.',
};

async function main() {
  const cfg = client.config();
  if (cfg.authMode === 'oauth') Object.assign(HINTS, OAUTH_HINTS);
  console.log('\nGoogle Sheets connection check\n');
  console.log(`  Spreadsheet: ${cfg.masked.spreadsheetId}   Worksheet: ${cfg.sheetName || '(not set)'}   Account: ${cfg.masked.email}`);
  console.log(`  Scope: ${cfg.scopes.join(' ')}\n`);

  if (!cfg.ok) {
    bad('Configuration incomplete:');
    cfg.problems.forEach((p) => hint(p));
    process.exitCode = 1;
    return;
  }
  ok(`Configuration present (${cfg.authMode === 'oauth' ? 'OAuth refresh token' : 'service account key'})`);
  ok(`Encryption key present (AES-256-GCM, key ID "${cfg.encryptionKeyId}")`);

  let meta;
  try {
    meta = await client.getMeta();
    ok('Authenticated with Google and opened the spreadsheet');
  } catch (e) {
    const err = classify(e);
    bad(`Could not open the spreadsheet (${err.kind})`);
    if (HINTS[err.kind]) hint(HINTS[err.kind]);
    process.exitCode = 1;
    return;
  }

  const sheet = (meta.sheets || []).find((s) => s.properties?.title === cfg.sheetName);
  if (!sheet) {
    bad(`Worksheet "${cfg.sheetName}" does not exist`);
    hint('Run: npm run sheets:setup   (creates it with the header row)');
    process.exitCode = 1;
  } else {
    ok(`Worksheet "${cfg.sheetName}" exists`);
    const header = trimRow((await client.getValues('A1:ZZ1'))[0] || []);
    const same = header.length === COLUMNS.length && COLUMNS.every((c, i) => String(header[i]).trim() === c);
    if (same) ok(`Header row matches the ${COLUMNS.length} expected columns`);
    else if (!header.length) { bad('Header row is empty'); hint('Run: npm run sheets:setup'); process.exitCode = 1; }
    else if (LEGACY_V1_COLUMNS.every((c, i) => String(header[i] ?? '').trim() === c)) {
      bad('Header row is the old plain-text (v1) layout');
      hint('If the tab has no data rows: npm run sheets:setup  (upgrades the header). Otherwise use a new tab name.');
      process.exitCode = 1;
    }
    else { bad('Header row does not match the expected columns'); hint('Expected: ' + COLUMNS.join(', ')); process.exitCode = 1; }
    if (same) {
      // Decrypt every row (values are never printed): counts only.
      const rows = await client.getValues(`A2:${LAST_COL}`);
      let good = 0; const badRows = {}; const keyIds = {};
      for (const r of rows) {
        const p = parseRow(r);
        if (p.empty) continue;
        if (p.txn) { good++; const k = enc.keyIdOf(r[COLUMNS.indexOf('payload')]); keyIds[k] = (keyIds[k] || 0) + 1; }
        else badRows[p.reason || 'invalid'] = (badRows[p.reason || 'invalid'] || 0) + 1;
      }
      ok(`Data rows readable: ${good}${good ? `  (by key ID: ${JSON.stringify(keyIds)})` : ''}`);
      const nBad = Object.values(badRows).reduce((a, b) => a + b, 0);
      if (nBad) {
        bad(`Rows that could not be decrypted or verified: ${nBad} ${JSON.stringify(badRows)}`);
        hint('auth_failed = wrong key or a cell was edited by hand; unknown_key = add the old key to CASHBOOK_ENCRYPTION_PREVIOUS_KEYS.');
        process.exitCode = 1;
      }
    }
  }

  if (process.argv.includes('--write-test')) {
    const title = `_cashbook_check_${Date.now()}`;
    let added = null;
    try {
      added = await client.addSheet(title, COLUMNS.length);
      const probe = ['probe', '=1+1', 42.5];
      await client.batchUpdate([{ range: 'A1:C1', values: [probe] }], title);
      const [back = []] = await client.getValues('A1:C1', title);
      if (back[1] === '=1+1' && Number(back[2]) === 42.5) ok('Write test: backend can write; text is stored as text (no formula evaluation)');
      else { bad('Write test: values came back different'); process.exitCode = 1; }
    } catch (e) {
      const err = classify(e);
      bad(`Write test failed (${err.kind})`);
      if (HINTS[err.kind]) hint(HINTS[err.kind]);
      process.exitCode = 1;
    } finally {
      if (added?.sheetId !== undefined) {
        try { await client.deleteSheet(added.sheetId); ok('Temporary worksheet removed'); }
        catch { bad(`Could not remove temporary worksheet "${title}" — delete it by hand`); }
      }
    }
  }
  console.log(process.exitCode ? '\nResult: NOT READY\n' : '\nResult: READY\n');
}

main().catch((e) => { console.error('Unexpected failure:', classify(e).kind); process.exitCode = 1; });
