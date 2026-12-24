// One error type for everything that can go wrong talking to Google Sheets.
// `kind` is for code and logs; `userMessage` is the only text users ever see.
// Google's own error text, credentials and stack traces never leave the server.

const USER_MESSAGES = {
  config: 'Transaction storage is not configured. Please contact support.',
  auth: 'Transaction storage is temporarily unavailable. Please try again later.',
  permission: 'Transaction storage is temporarily unavailable. Please try again later.',
  not_found: 'Transaction storage is temporarily unavailable. Please try again later.',
  sheet_missing: 'Transaction storage is temporarily unavailable. Please try again later.',
  header_mismatch: 'Transaction storage is temporarily unavailable. Please try again later.',
  rate_limit: 'Too many requests to transaction storage. Please wait a moment and try again.',
  unavailable: 'Transaction storage is temporarily unavailable. Please try again.',
  timeout: 'Transaction storage did not respond in time. Please try again.',
  network: 'Could not reach transaction storage. Please check the connection and try again.',
  bad_request: 'Transaction storage rejected the request. Please contact support.',
  uncertain: 'We could not confirm that the entry was saved. Please try again; it will not be saved twice.',
};

// Kinds that a later attempt may fix by itself.
const TRANSIENT = new Set(['rate_limit', 'unavailable', 'timeout', 'network']);
// Kinds where a write may or may not have reached Google.
const UNCERTAIN_WRITE = new Set(['unavailable', 'timeout', 'network']);

class SheetsError extends Error {
  constructor(kind, detail, extra = {}) {
    super(`sheets ${kind}${detail ? ': ' + detail : ''}`);
    this.name = 'SheetsError';
    this.kind = kind;
    this.status = extra.status || null;
    this.retryAfterMs = extra.retryAfterMs || null;
  }
  get transient() { return TRANSIENT.has(this.kind); }
  get userMessage() { return USER_MESSAGES[this.kind] || USER_MESSAGES.unavailable; }
  get httpStatus() { return this.kind === 'rate_limit' ? 429 : 503; }
}

const NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'ENETUNREACH',
  'EHOSTUNREACH', 'ECONNABORTED', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

function retryAfterFrom(err) {
  const h = err?.response?.headers;
  const raw = h && (typeof h.get === 'function' ? h.get('retry-after') : h['retry-after']);
  const s = parseInt(raw, 10);
  return Number.isFinite(s) ? Math.min(s, 60) * 1000 : null;
}

// Turn whatever googleapis / gaxios / the network threw into a SheetsError.
function classify(err) {
  if (err instanceof SheetsError) return err;
  // Missing / invalid encryption key: a setup problem, never "uncertain".
  if (err?.name === 'EncryptionError') return new SheetsError('config', `encryption ${err.code}`);
  const status = err?.response?.status || (Number.isInteger(err?.status) ? err.status : null);
  const code = String(err?.code || err?.cause?.code || '');
  const data = err?.response?.data;
  const oauthError = typeof data?.error === 'string' ? data.error : '';
  const message = String(data?.error?.message || err?.message || '');

  if (oauthError === 'invalid_grant' || oauthError === 'invalid_client' || oauthError === 'unauthorized_client'
    || /invalid_grant|invalid jwt|private key|DECODER routines|PEM/i.test(message)) {
    return new SheetsError('auth', oauthError || 'credential rejected', { status });
  }
  if (status === 401) return new SheetsError('auth', 'unauthenticated', { status });
  if (status === 403) {
    if (/rate|quota/i.test(message)) return new SheetsError('rate_limit', 'quota', { status, retryAfterMs: retryAfterFrom(err) });
    return new SheetsError('permission', 'permission denied', { status });
  }
  if (status === 404) return new SheetsError('not_found', 'spreadsheet not found', { status });
  if (status === 429) return new SheetsError('rate_limit', 'rate limited', { status, retryAfterMs: retryAfterFrom(err) });
  if (status === 400) {
    if (/unable to parse range/i.test(message)) return new SheetsError('sheet_missing', 'range not found', { status });
    return new SheetsError('bad_request', 'request rejected', { status });
  }
  if (status === 408) return new SheetsError('timeout', 'request timeout', { status });
  if (status && status >= 500) return new SheetsError('unavailable', `upstream ${status}`, { status });

  if (TIMEOUT_CODES.has(code) || err?.name === 'TimeoutError' || err?.name === 'AbortError' || /timeout|timed out|aborted/i.test(message)) {
    return new SheetsError('timeout', 'no response in time');
  }
  if (NETWORK_CODES.has(code) || /fetch failed|socket hang up|network/i.test(message)) {
    return new SheetsError('network', code || 'network error');
  }
  return new SheetsError('unavailable', 'unexpected error');
}

module.exports = { SheetsError, classify, UNCERTAIN_WRITE, USER_MESSAGES };
