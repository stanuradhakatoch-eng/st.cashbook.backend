// A small in-memory imitation of the Google Sheets v4 REST API, for tests.
// It implements only what the backend uses (spreadsheets.get, values.get,
// values.batchGet, values.append, values.batchUpdate, spreadsheets.batchUpdate
// addSheet/deleteSheet) and can inject failures:
//
//   fake.fail({ op, mode, times })
//     op:   'meta' | 'get' | 'batchGet' | 'append' | 'batchUpdate' | 'sheetsBatchUpdate' | '*'
//     mode: an HTTP status (401, 403, 404, 429, 500, 503 …)
//           'timeout'          hang without answering
//           'reset'            drop the connection
//           'applyThenTimeout' do the write, then hang       (uncertain write)
//           'applyThenReset'   do the write, then drop        (uncertain write)
//
// No network access and no Google account is involved.
const http = require('node:http');

const TOKEN = 'Bearer test-token';

function colToNum(c) { let n = 0; for (const ch of c) n = n * 26 + (ch.charCodeAt(0) - 64); return n; }

function parseRange(range) {
  const m = /^'((?:[^']|'')+)'!([A-Z]+)(\d*)(?::([A-Z]+)(\d*))?$/.exec(range) || /^([^!']+)!([A-Z]+)(\d*)(?::([A-Z]+)(\d*))?$/.exec(range);
  if (!m) return null;
  return {
    sheet: m[1].replace(/''/g, "'"),
    c1: colToNum(m[2]), r1: m[3] ? parseInt(m[3], 10) : 1,
    c2: m[4] ? colToNum(m[4]) : colToNum(m[2]), r2: m[5] ? parseInt(m[5], 10) : (m[4] ? Infinity : (m[3] ? parseInt(m[3], 10) : Infinity)),
  };
}

function createFakeSheets({ spreadsheetId = 'TEST_SPREADSHEET_0123456789abcdef', title = 'Cashbook Test' } = {}) {
  const sheets = new Map(); // title -> { sheetId, rows: [[...]] }
  let nextSheetId = 100;
  const faults = [];
  const calls = [];
  const inputOptions = new Set();
  let delayMs = 0;

  const addSheet = (name, rows = []) => { const s = { sheetId: nextSheetId++, rows }; sheets.set(name, s); return s; };

  function takeFault(op) {
    const i = faults.findIndex((f) => f.op === op || f.op === '*');
    if (i < 0) return null;
    const f = faults[i];
    if (--f.times <= 0) faults.splice(i, 1);
    return f.mode;
  }

  function lastRow(s) {
    let n = s.rows.length;
    while (n > 0 && (!s.rows[n - 1] || s.rows[n - 1].every((v) => v === '' || v === null || v === undefined))) n--;
    return n;
  }

  function readRange(r) {
    const s = sheets.get(r.sheet);
    if (!s) return { error: 400 };
    const end = Math.min(r.r2, s.rows.length);
    const out = [];
    for (let i = r.r1; i <= end; i++) {
      const row = (s.rows[i - 1] || []).slice(r.c1 - 1, r.c2);
      while (row.length && (row[row.length - 1] === '' || row[row.length - 1] === undefined)) row.pop();
      out.push(row);
    }
    while (out.length && out[out.length - 1].length === 0) out.pop();
    return { values: out };
  }

  function writeRange(r, values) {
    const s = sheets.get(r.sheet);
    if (!s) return false;
    values.forEach((vals, i) => {
      const rowIdx = r.r1 - 1 + i;
      while (s.rows.length <= rowIdx) s.rows.push([]);
      const row = s.rows[rowIdx];
      vals.forEach((v, j) => { row[r.c1 - 1 + j] = v; });
    });
    return true;
  }

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const gError = (res, status) => send(res, status, { error: { code: status, message: status === 429 ? 'Quota exceeded' : `fake error ${status}`, status: 'FAKE' } },
    status === 429 ? { 'Retry-After': '1' } : {});

  async function handle(req, res, body) {
    const url = new URL(req.url, 'http://x');
    const p = decodeURIComponent(url.pathname);
    let op; let m;
    if ((m = /^\/v4\/spreadsheets\/([^/:]+):batchUpdate$/.exec(p))) op = 'sheetsBatchUpdate';
    else if ((m = /^\/v4\/spreadsheets\/([^/:]+)\/values:batchUpdate$/.exec(p))) op = 'batchUpdate';
    else if ((m = /^\/v4\/spreadsheets\/([^/:]+)\/values:batchGet$/.exec(p))) op = 'batchGet';
    else if ((m = /^\/v4\/spreadsheets\/([^/:]+)\/values\/(.+):append$/.exec(p))) op = 'append';
    else if ((m = /^\/v4\/spreadsheets\/([^/:]+)\/values\/(.+)$/.exec(p))) op = 'get';
    else if ((m = /^\/v4\/spreadsheets\/([^/:]+)$/.exec(p))) op = 'meta';
    else return send(res, 404, { error: { code: 404, message: 'no route' } });

    calls.push({ op, id: m[1], range: m[2] || url.searchParams.getAll('ranges').join(',') || null, query: url.search });
    if (req.headers.authorization !== TOKEN) return gError(res, 401);
    if (m[1] !== spreadsheetId) return gError(res, 404);
    const vio = url.searchParams.get('valueInputOption') || body?.valueInputOption;
    if (vio) inputOptions.add(vio);

    const fault = takeFault(op);
    if (typeof fault === 'number') return gError(res, fault);
    if (fault === 'timeout') return; // never answer
    if (fault === 'reset') return req.socket.destroy();
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));

    const after = (status, payload) => {
      if (fault === 'applyThenTimeout') return;
      if (fault === 'applyThenReset') return req.socket.destroy();
      send(res, status, payload);
    };

    if (op === 'meta') {
      return send(res, 200, {
        spreadsheetId, properties: { title },
        sheets: [...sheets.entries()].map(([t, s]) => ({ properties: { sheetId: s.sheetId, title: t, gridProperties: { rowCount: 1000, columnCount: 26 } } })),
      });
    }
    if (op === 'get') {
      const r = parseRange(m[2]);
      const out = r && readRange(r);
      if (!out || out.error) return send(res, 400, { error: { code: 400, message: `Unable to parse range: ${m[2]}` } });
      return send(res, 200, { range: m[2], majorDimension: 'ROWS', ...(out.values.length ? { values: out.values } : {}) });
    }
    if (op === 'batchGet') {
      const ranges = url.searchParams.getAll('ranges');
      const valueRanges = [];
      for (const rg of ranges) {
        const r = parseRange(rg);
        const out = r && readRange(r);
        if (!out || out.error) return send(res, 400, { error: { code: 400, message: `Unable to parse range: ${rg}` } });
        valueRanges.push({ range: rg, ...(out.values.length ? { values: out.values } : {}) });
      }
      return send(res, 200, { spreadsheetId, valueRanges });
    }
    if (op === 'append') {
      const r = parseRange(m[2]);
      const s = r && sheets.get(r.sheet);
      if (!s) return send(res, 400, { error: { code: 400, message: `Unable to parse range: ${m[2]}` } });
      const values = body?.values || [];
      const start = lastRow(s) + 1;
      writeRange({ sheet: r.sheet, c1: 1, r1: start }, values);
      return after(200, { spreadsheetId, updates: { updatedRange: `'${r.sheet}'!A${start}:V${start + values.length - 1}`, updatedRows: values.length } });
    }
    if (op === 'batchUpdate') {
      for (const d of body?.data || []) {
        const r = parseRange(d.range);
        if (!r || !writeRange(r, d.values || [])) return send(res, 400, { error: { code: 400, message: `Unable to parse range: ${d.range}` } });
      }
      return after(200, { spreadsheetId, totalUpdatedRows: (body?.data || []).length });
    }
    if (op === 'sheetsBatchUpdate') {
      const replies = [];
      for (const rq of body?.requests || []) {
        if (rq.addSheet) {
          const t = rq.addSheet.properties.title;
          if (sheets.has(t)) return send(res, 400, { error: { code: 400, message: 'A sheet with that name already exists' } });
          const s = addSheet(t);
          replies.push({ addSheet: { properties: { sheetId: s.sheetId, title: t } } });
        } else if (rq.deleteSheet) {
          for (const [t, s] of sheets) if (s.sheetId === rq.deleteSheet.sheetId) sheets.delete(t);
          replies.push({});
        }
      }
      return after(200, { spreadsheetId, replies });
    }
  }

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { /* ignore */ }
      handle(req, res, body).catch(() => { try { send(res, 500, { error: { code: 500 } }); } catch { /* closed */ } });
    });
  });

  return {
    spreadsheetId,
    listen: () => new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}/`))),
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
    addSheet,
    sheet: (name) => sheets.get(name),
    removeSheet: (name) => sheets.delete(name),
    fail: ({ op = '*', mode, times = 1 }) => faults.push({ op, mode, times }),
    clearFaults: () => { faults.length = 0; },
    setDelay: (ms) => { delayMs = ms; },
    calls,
    resetCalls: () => { calls.length = 0; },
    inputOptions,
  };
}

module.exports = { createFakeSheets };
