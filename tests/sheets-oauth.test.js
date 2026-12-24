// OAuth (refresh token) mode of the Sheets config: picked only when no service
// account key is set, and reports every missing setting without leaking values.
const test = require('node:test');
const assert = require('node:assert');

const KEYS = ['GOOGLE_SERVICE_ACCOUNT_EMAIL', 'GOOGLE_PRIVATE_KEY', 'GOOGLE_SERVICE_ACCOUNT_KEY_FILE', 'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN', 'GOOGLE_REDIRECT_URI', 'GOOGLE_SHEETS_AUTH', 'GOOGLE_SHEETS_TEST_ROOT_URL',
  'GOOGLE_SPREADSHEET_ID', 'GOOGLE_SHEET_NAME', 'CASHBOOK_ENCRYPTION_KEY', 'CASHBOOK_ENCRYPTION_KEY_ID', 'CASHBOOK_ENCRYPTION_PREVIOUS_KEYS'];
const { load } = require('../services/sheets/config');
function withEnv(env, fn) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  KEYS.forEach((k) => { process.env[k] = ''; });
  Object.assign(process.env, { GOOGLE_SPREADSHEET_ID: 'TEST_SPREADSHEET_0123456789abcdef', GOOGLE_SHEET_NAME: 'Transactions',
    CASHBOOK_ENCRYPTION_KEY: require('node:crypto').randomBytes(32).toString('base64') }, env);
  try { return fn(load()); } finally { KEYS.forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }); }
}
const CLIENT = { GOOGLE_CLIENT_ID: '123456789012-abcdefghij.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'GOCSPX-secret-value' };

test('OAuth mode without refresh token asks for sheets:auth', () => withEnv(CLIENT, (c) => {
  assert.equal(c.authMode, 'oauth');
  assert.equal(c.ok, false);
  assert.match(c.problems.join(), /GOOGLE_REFRESH_TOKEN is not set.*sheets:auth/);
}));

test('OAuth mode complete', () => withEnv({ ...CLIENT, GOOGLE_REFRESH_TOKEN: '1//refresh-token-value' }, (c) => {
  assert.equal(c.ok, true, c.problems.join());
  assert.equal(c.oauth.redirectUri, 'http://localhost:3002/oauth2callback');
  const shown = JSON.stringify(c.masked);
  assert.ok(!shown.includes('secret-value') && !shown.includes('refresh-token-value') && !shown.includes('abcdefghij'));
}));

test('OAuth mode rejects bad client ID and non-localhost redirect', () => withEnv(
  { GOOGLE_CLIENT_ID: 'nope', GOOGLE_CLIENT_SECRET: 'x', GOOGLE_REFRESH_TOKEN: 'y', GOOGLE_REDIRECT_URI: 'http://0.0.0.0:3001' },
  (c) => {
    assert.equal(c.ok, false);
    assert.match(c.problems.join(), /GOOGLE_CLIENT_ID does not look/);
    assert.match(c.problems.join(), /GOOGLE_REDIRECT_URI must look like/);
  },
));

test('a service account key wins over OAuth settings unless forced', () => {
  withEnv({ ...CLIENT, GOOGLE_PRIVATE_KEY: 'x' }, (c) => assert.equal(c.authMode, 'service_account'));
  withEnv({ ...CLIENT, GOOGLE_PRIVATE_KEY: 'x', GOOGLE_SHEETS_AUTH: 'oauth' }, (c) => assert.equal(c.authMode, 'oauth'));
  withEnv({ GOOGLE_SHEETS_AUTH: 'magic' }, (c) => assert.match(c.problems.join(), /GOOGLE_SHEETS_AUTH must be/));
});
