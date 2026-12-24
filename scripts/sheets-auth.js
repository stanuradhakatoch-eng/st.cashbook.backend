// One-time sign-in for OAuth mode (used when the Google organisation blocks
// service account keys).
//
//   npm run sheets:auth
//
// Opens a local page on GOOGLE_REDIRECT_URI (default http://localhost:3002/oauth2callback),
// asks the spreadsheet owner to sign in and allow "See, edit, create and delete
// your Google Sheets spreadsheets" (the spreadsheets scope only), then saves the
// refresh token as GOOGLE_REFRESH_TOKEN in this backend's .env.
//
// The token is never printed. Only this one line of .env is changed; a copy of
// the previous .env is kept as .env.bak.
require('dotenv').config({ quiet: true });
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { google } = require('googleapis');
const { oauthSettings, SCOPES } = require('../services/sheets/config');

const ENV_FILE = path.resolve(__dirname, '..', '.env');

function saveToken(token) {
  const old = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8') : '';
  const eol = old.includes('\r\n') ? '\r\n' : '\n';
  const line = `GOOGLE_REFRESH_TOKEN=${token}`;
  let next;
  if (/^GOOGLE_REFRESH_TOKEN=.*$/m.test(old)) next = old.replace(/^GOOGLE_REFRESH_TOKEN=.*$/m, line);
  else next = old + (old && !old.endsWith('\n') ? eol : '') + line + eol;
  if (old) fs.writeFileSync(ENV_FILE + '.bak', old, { mode: 0o600 });
  fs.writeFileSync(ENV_FILE, next, { mode: 0o600 });
}

async function main() {
  const o = oauthSettings();
  if (o.problems.length) {
    console.log('\n  ❌ OAuth settings incomplete:');
    o.problems.forEach((p) => console.log('     →', p));
    process.exit(1);
  }
  const url = new URL(o.redirectUri);
  const auth = new google.auth.OAuth2(o.clientId, o.clientSecret, o.redirectUri);
  const state = crypto.randomBytes(16).toString('hex');
  const link = auth.generateAuthUrl({
    access_type: 'offline', prompt: 'consent', scope: SCOPES, state, include_granted_scopes: false,
  });

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, o.redirectUri);
    if (u.pathname !== url.pathname) { res.writeHead(404).end(); return; }
    const done = (code, msg) => { res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<p style="font:16px sans-serif">${msg}</p>`); };
    if (u.searchParams.get('state') !== state) return done(400, 'Invalid sign-in request. Run npm run sheets:auth again.');
    if (u.searchParams.get('error')) { done(400, 'Sign-in was cancelled. You can close this tab.'); console.log('\n  ❌ Sign-in cancelled:', u.searchParams.get('error')); server.close(); process.exitCode = 1; return; }
    try {
      const { tokens } = await auth.getToken(u.searchParams.get('code'));
      const granted = String(tokens.scope || '').split(' ');
      if (!granted.includes(SCOPES[0])) throw new Error('the Google Sheets permission was not granted (tick the box on the consent screen)');
      if (!tokens.refresh_token) throw new Error('Google returned no refresh token; remove the app at https://myaccount.google.com/permissions and try again');
      saveToken(tokens.refresh_token);
      done(200, '✅ Google Sheets access saved. You can close this tab and go back to the terminal.');
      console.log('\n  ✅ Saved GOOGLE_REFRESH_TOKEN to .env (old copy: .env.bak).');
      console.log('     Next: npm run sheets:check\n');
    } catch (e) {
      done(500, 'Could not finish sign-in. See the terminal.');
      console.log('\n  ❌ Could not finish sign-in:', e.response?.data?.error_description || e.message);
      process.exitCode = 1;
    }
    server.close();
  });
  server.on('error', (e) => { console.log(`\n  ❌ Cannot listen on ${url.host}: ${e.code}. Free that port or change GOOGLE_REDIRECT_URI.`); process.exit(1); });
  server.listen(Number(url.port), '127.0.0.1', () => {
    console.log('\nGoogle Sheets sign-in (one time)\n');
    console.log('  1. Open this link and sign in with the Google account that owns the spreadsheet:\n');
    console.log('     ' + link + '\n');
    console.log('  2. Allow access to Google Sheets. This window waits for you (5 minutes).\n');
  });
  setTimeout(() => { console.log('\n  ❌ Timed out waiting for sign-in.'); process.exit(1); }, 5 * 60 * 1000).unref();
}

main();
