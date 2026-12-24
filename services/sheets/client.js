// Single, lazily created Google Sheets client for the whole backend.
//
// - Authenticates as the service account (JWT), or with the sheet owner's
//   OAuth refresh token; spreadsheets scope only in both cases.
// - Every call has a timeout and goes through `run`, which classifies errors
//   and retries only operations marked safe to repeat (reads and fixed-range
//   overwrites), with exponential backoff and jitter. Appends are never
//   retried here: the repository verifies an uncertain append first.
// - Logs are structured JSON with the operation, outcome and timing only:
//   never cell values, credentials or the full spreadsheet ID.
const { google } = require('googleapis');
const { load } = require('./config');
const { SheetsError, classify } = require('./errors');

let cfg = load();
let api = null;

function log(level, event, fields = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, svc: 'sheets', event, ...fields });
  (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(line);
}

function config() { return cfg; }

// Used by tests and scripts after changing process.env.
function reset() { cfg = load(); api = null; }

function getApi() {
  if (api) return api;
  if (!cfg.ok) throw new SheetsError('config', cfg.problems.join('; '));
  let auth;
  if (cfg.testRootUrl) {
    // Test transport (NODE_ENV=test only): fake server, static token.
    auth = new google.auth.OAuth2();
    auth.setCredentials({ access_token: 'test-token', expiry_date: Date.now() + 365 * 864e5 });
  } else if (cfg.authMode === 'oauth') {
    // Sheet owner's OAuth refresh token (for orgs that block service account keys).
    auth = new google.auth.OAuth2(cfg.oauth.clientId, cfg.oauth.clientSecret, cfg.oauth.redirectUri);
    auth.setCredentials({ refresh_token: cfg.oauth.refreshToken });
  } else {
    auth = new google.auth.JWT({ email: cfg.email, key: cfg.privateKey, scopes: cfg.scopes });
  }
  api = google.sheets({ version: 'v4', auth, ...(cfg.testRootUrl ? { rootUrl: cfg.testRootUrl } : {}) });
  return api;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const backoff = (attempt, hintMs) => {
  if (hintMs) return hintMs;
  const base = Math.min(8000, 400 * 2 ** attempt);
  return base / 2 + Math.random() * (base / 2);
};

// Run one Google API call. `safe` = may be repeated without side effects.
async function run(op, fn, { safe = true } = {}) {
  const client = getApi();
  const reqOpts = { timeout: cfg.timeoutMs, retry: false, retryConfig: { retry: 0 } };
  const maxAttempts = safe ? cfg.maxRetries + 1 : 1;
  for (let attempt = 0; ; attempt++) {
    const started = Date.now();
    try {
      const res = await fn(client, reqOpts);
      const ms = Date.now() - started;
      if (ms > 2000 || attempt > 0) log(ms > 2000 ? 'warn' : 'info', 'call', { op, ok: true, ms, attempt, slow: ms > 2000 });
      return res;
    } catch (raw) {
      const err = classify(raw);
      const last = attempt + 1 >= maxAttempts || !err.transient;
      log(last ? 'error' : 'warn', 'call', { op, ok: false, kind: err.kind, status: err.status, ms: Date.now() - started, attempt, retrying: !last });
      if (last) throw err;
      await sleep(backoff(attempt, err.retryAfterMs));
    }
  }
}

const quote = (title) => `'${String(title).replace(/'/g, "''")}'`;
const range = (a1, sheet = cfg.sheetName) => `${quote(sheet)}!${a1}`;

// ── Operations (all scoped to the configured spreadsheet) ──────────
const ops = {
  getMeta: () => run('meta', (s, o) => s.spreadsheets.get({
    spreadsheetId: cfg.spreadsheetId,
    fields: 'spreadsheetId,properties.title,sheets.properties(sheetId,title,gridProperties(rowCount,columnCount))',
  }, o)).then((r) => r.data),

  getValues: (a1, sheet) => run('get', (s, o) => s.spreadsheets.values.get({
    spreadsheetId: cfg.spreadsheetId, range: range(a1, sheet),
    valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'FORMATTED_STRING', majorDimension: 'ROWS',
  }, o)).then((r) => r.data.values || []),

  batchGet: (a1s, sheet) => run('batchGet', (s, o) => s.spreadsheets.values.batchGet({
    spreadsheetId: cfg.spreadsheetId, ranges: a1s.map((a) => range(a, sheet)),
    valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'FORMATTED_STRING', majorDimension: 'ROWS',
  }, o)).then((r) => (r.data.valueRanges || []).map((v) => v.values || [])),

  // NOT safe to repeat: a retry could add the rows twice.
  // RAW: values are stored exactly as given, never parsed as formulas.
  append: (a1, values, sheet) => run('append', (s, o) => s.spreadsheets.values.append({
    spreadsheetId: cfg.spreadsheetId, range: range(a1, sheet),
    valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS', includeValuesInResponse: false,
    requestBody: { majorDimension: 'ROWS', values },
  }, o), { safe: false }).then((r) => r.data),

  // Safe to repeat: writes the same values to the same fixed cells.
  batchUpdate: (data, sheet) => run('batchUpdate', (s, o) => s.spreadsheets.values.batchUpdate({
    spreadsheetId: cfg.spreadsheetId,
    requestBody: { valueInputOption: 'RAW', data: data.map((d) => ({ range: range(d.range, sheet), majorDimension: 'ROWS', values: d.values })) },
  }, o)).then((r) => r.data),

  // Setup and self-test only.
  addSheet: (title, columnCount) => run('addSheet', (s, o) => s.spreadsheets.batchUpdate({
    spreadsheetId: cfg.spreadsheetId,
    requestBody: { requests: [{ addSheet: { properties: { title, gridProperties: { frozenRowCount: 1, columnCount } } } }] },
  }, o), { safe: false }).then((r) => r.data.replies?.[0]?.addSheet?.properties),

  deleteSheet: (sheetId) => run('deleteSheet', (s, o) => s.spreadsheets.batchUpdate({
    spreadsheetId: cfg.spreadsheetId,
    requestBody: { requests: [{ deleteSheet: { sheetId } }] },
  }, o), { safe: false }).then((r) => r.data),
};

module.exports = { config, reset, log, run, range, quote, ...ops };
