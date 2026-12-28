// Audit trail for transaction changes and reports: one JSON line per event on stdout.
//
// Holds WHO did WHAT to WHICH record and whether it worked. Never amounts,
// text, party names, tokens or keys. Hosting platforms (Render) keep stdout
// logs; ship them to a log store if longer retention is needed.
function audit(event, fields = {}) {
  const line = { ts: new Date().toISOString(), level: fields.ok === false ? 'warn' : 'info', svc: 'audit', event };
  for (const k of ['ok', 'user', 'business', 'book', 'txn', 'store', 'count', 'replayed', 'code']) {
    if (fields[k] !== undefined && fields[k] !== null) line[k] = fields[k];
  }
  console.log(JSON.stringify(line));
}

// Short failure code from any error: never its message.
function failureCode(err) {
  if (!err) return 'error';
  if (err.code === 'CONFLICT') return err.conflict || 'CONFLICT';
  if (err.name === 'SheetsError') return `storage_${err.kind}`;
  return 'error';
}

module.exports = { audit, failureCode };
