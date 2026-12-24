// Google Sheets settings, read from the environment. Nothing here is ever sent
// to the browser or written to logs except in masked form.
//
//   TRANSACTION_STORE                 postgres (default) | sheets
//   GOOGLE_SERVICE_ACCOUNT_EMAIL      name@project.iam.gserviceaccount.com
//   GOOGLE_PRIVATE_KEY                the service account's PEM key ("\n" escapes allowed)
//     or GOOGLE_SERVICE_ACCOUNT_KEY_FILE  path to the downloaded JSON key (keep it outside the repo)
//   — or, where service account keys are blocked by an organisation policy —
//   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET   OAuth client (Web application)
//   GOOGLE_REFRESH_TOKEN              saved by `npm run sheets:auth` after the sheet owner signs in once
//   GOOGLE_REDIRECT_URI               optional, default http://localhost:3002/oauth2callback
//   GOOGLE_SHEETS_AUTH                optional: service_account | oauth (default: picked from what is set)
//   GOOGLE_SPREADSHEET_ID             the client spreadsheet (shared with the service account as Editor)
//   GOOGLE_SHEET_NAME                 worksheet (tab) that holds transactions
//   GOOGLE_SHEETS_TIMEOUT_MS          per-request timeout, default 10000
//   GOOGLE_SHEETS_MAX_RETRIES         retries for safe operations, default 3
//   CASHBOOK_ENCRYPTION_KEY           32 random bytes (base64); see services/crypto/encryption.js
//   SHEETS_READ_TTL_MS                how long one worksheet read is shared by requests, default 5000 (0 = off)
require('dotenv').config({ quiet: true });
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const enc = require('../crypto/encryption');

// Only the spreadsheets scope: read/write cells of spreadsheets that were
// explicitly shared with the service account. No Drive-wide access.
const SCOPES = ['https://www.googleapis.com/auth/spreadsheets'];
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

const intEnv = (name, def, min, max) => {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};

const maskId = (id) => (id && id.length > 8 ? `${id.slice(0, 4)}…${id.slice(-4)}` : '***');
const maskEmail = (e) => {
  const [n, d] = String(e || '').split('@');
  return d ? `${n.slice(0, 3)}***@${d}` : '***';
};

function readCredentials() {
  const problems = [];
  let email = (process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || '').trim();
  let key = process.env.GOOGLE_PRIVATE_KEY || '';
  const file = (process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE || '').trim();

  if (!key && file) {
    const abs = path.resolve(file);
    if (abs.startsWith(PROJECT_ROOT + path.sep)) {
      problems.push('GOOGLE_SERVICE_ACCOUNT_KEY_FILE is inside the project folder; move it outside so it can never be committed');
    }
    try {
      const json = JSON.parse(fs.readFileSync(abs, 'utf8'));
      if (json.type !== 'service_account') problems.push('the key file is not a service account key');
      key = json.private_key || '';
      if (!email) email = json.client_email || '';
      else if (json.client_email && json.client_email !== email) problems.push('GOOGLE_SERVICE_ACCOUNT_EMAIL does not match the key file');
    } catch {
      problems.push('GOOGLE_SERVICE_ACCOUNT_KEY_FILE could not be read as JSON');
    }
  }
  key = key.replace(/\\n/g, '\n').trim();
  // Some hosts keep surrounding quotes from copy/paste
  if (/^".*"$/s.test(key)) key = key.slice(1, -1).replace(/\\n/g, '\n');

  if (!email) problems.push('GOOGLE_SERVICE_ACCOUNT_EMAIL is not set');
  else if (!/^[^@\s]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/.test(email)) problems.push('GOOGLE_SERVICE_ACCOUNT_EMAIL is not a service account address');

  if (!key) problems.push('GOOGLE_PRIVATE_KEY (or GOOGLE_SERVICE_ACCOUNT_KEY_FILE) is not set');
  else {
    try { crypto.createPrivateKey(key); }
    catch { problems.push('the service account private key is not a valid PEM key'); }
  }
  return { email, key, problems };
}

const DEFAULT_REDIRECT = 'http://localhost:3002/oauth2callback';

function oauthSettings() {
  const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
  const refreshToken = (process.env.GOOGLE_REFRESH_TOKEN || '').trim();
  const redirectUri = (process.env.GOOGLE_REDIRECT_URI || '').trim() || DEFAULT_REDIRECT;
  const problems = [];
  if (!clientId) problems.push('GOOGLE_CLIENT_ID is not set');
  else if (!/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(clientId)) problems.push('GOOGLE_CLIENT_ID does not look like an OAuth client ID');
  if (!clientSecret) problems.push('GOOGLE_CLIENT_SECRET is not set');
  if (!/^http:\/\/localhost:\d{2,5}\/[A-Za-z0-9_\/-]*$/.test(redirectUri)) problems.push('GOOGLE_REDIRECT_URI must look like http://localhost:3002/oauth2callback');
  return { clientId, clientSecret, refreshToken, redirectUri, problems };
}

function authMode() {
  const forced = (process.env.GOOGLE_SHEETS_AUTH || '').trim().toLowerCase();
  if (forced === 'oauth' || forced === 'service_account') return forced;
  const hasKey = !!((process.env.GOOGLE_PRIVATE_KEY || '').trim() || (process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE || '').trim());
  const hasOAuth = !!((process.env.GOOGLE_CLIENT_ID || '').trim() || (process.env.GOOGLE_REFRESH_TOKEN || '').trim());
  return !hasKey && hasOAuth ? 'oauth' : 'service_account';
}

function load() {
  const store = (process.env.TRANSACTION_STORE || 'postgres').trim().toLowerCase();
  const spreadsheetId = (process.env.GOOGLE_SPREADSHEET_ID || '').trim();
  const sheetName = (process.env.GOOGLE_SHEET_NAME || '').trim();
  const problems = [];

  if (!['postgres', 'sheets'].includes(store)) problems.push('TRANSACTION_STORE must be "postgres" or "sheets"');
  if (!spreadsheetId) problems.push('GOOGLE_SPREADSHEET_ID is not set');
  else if (!/^[A-Za-z0-9_-]{20,100}$/.test(spreadsheetId)) problems.push('GOOGLE_SPREADSHEET_ID does not look like a spreadsheet ID');
  if (!sheetName) problems.push('GOOGLE_SHEET_NAME is not set');
  else if (sheetName.length > 100 || /[\u0000-\u001f]/.test(sheetName)) problems.push('GOOGLE_SHEET_NAME is not a valid worksheet name');

  // Test-only transport: a local fake Sheets server with a static token. Only
  // honoured when NODE_ENV=test and the URL is on this machine.
  const testRoot = process.env.NODE_ENV === 'test' ? (process.env.GOOGLE_SHEETS_TEST_ROOT_URL || '') : '';
  const useTestTransport = /^http:\/\/127\.0\.0\.1:\d+\/$/.test(testRoot);

  const forced = (process.env.GOOGLE_SHEETS_AUTH || '').trim().toLowerCase();
  if (forced && !['oauth', 'service_account'].includes(forced)) problems.push('GOOGLE_SHEETS_AUTH must be "oauth" or "service_account"');
  const mode = useTestTransport ? 'test' : authMode();
  let creds = { email: '', key: '', problems: [] };
  let oauth = null;
  if (mode === 'service_account') creds = readCredentials();
  if (mode === 'oauth') {
    oauth = oauthSettings();
    creds.problems = [...oauth.problems];
    if (!oauth.refreshToken) creds.problems.push('GOOGLE_REFRESH_TOKEN is not set: run  npm run sheets:auth  and sign in with the spreadsheet owner\'s Google account');
  }
  problems.push(...creds.problems);
  // Phase 3: entries are encrypted before they reach the sheet, so the key is
  // part of the Sheets configuration. Re-read here so reset() picks up changes.
  const encStatus = enc.reload(process.env);
  problems.push(...encStatus.problems);

  return {
    store: ['postgres', 'sheets'].includes(store) ? store : 'postgres',
    useSheets: store === 'sheets',
    spreadsheetId,
    sheetName,
    email: creds.email,
    privateKey: creds.key,
    authMode: mode,
    oauth,
    scopes: SCOPES,
    timeoutMs: intEnv('GOOGLE_SHEETS_TIMEOUT_MS', 10000, 1000, 60000),
    maxRetries: intEnv('GOOGLE_SHEETS_MAX_RETRIES', 3, 0, 6),
    readTtlMs: intEnv('SHEETS_READ_TTL_MS', 5000, 0, 60000),
    testRootUrl: useTestTransport ? testRoot : null,
    encryptionKeyId: encStatus.ok ? encStatus.keyId : null,
    problems,
    ok: problems.length === 0,
    masked: {
      spreadsheetId: maskId(spreadsheetId),
      email: mode === 'oauth' ? `OAuth client ${maskId(oauth.clientId.split('-')[0])} (signed-in Google user)` : maskEmail(creds.email),
      sheetName,
    },
  };
}

module.exports = { load, oauthSettings, SCOPES, maskId, maskEmail, DEFAULT_REDIRECT };
