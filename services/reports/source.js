// Where report data comes from. Exactly the entries the book page lists:
//
//   TRANSACTION_STORE=sheets   Google Sheets (decrypted and verified by the
//                              Phase 3 code in services/sheets), plus entries made
//                              before the switch that are still in PostgreSQL
//                              until the Phase 6 migration.
//   TRANSACTION_STORE=postgres PostgreSQL only (unchanged behaviour).
//
// Never the browser's offline queue: entries waiting on a device are not on the
// server yet, so they can't be in a report. Rows that fail decryption or the
// integrity check are never returned; only their number is, so the report can
// say they are missing instead of silently leaving them out.
const db = require('../../db');
const sheets = require('../sheets/client');
const repo = require('../sheets/transactionRepo');
const { userNames, present, dateText, parseCustom } = require('../../utils/txnShape');

// books: [{ id, name }] → [{ id, name, entries, unreadable }]
async function loadBooks(books) {
  if (!books.length) return [];
  const ids = books.map((b) => b.id);
  const params = ids.map((_, i) => `$${i + 1}`).join(',');
  const { rows } = await db.query(
    `SELECT t.*, u.name AS created_by_name
       FROM transactions t
       LEFT JOIN users u ON u.id = t.created_by
      WHERE t.book_id IN (${params})`,
    ids
  );
  const byBook = new Map(ids.map((id) => [id, { entries: [], unreadable: 0 }]));
  for (const t of rows) byBook.get(t.book_id)?.entries.push({ ...t, date: dateText(t.date), customFields: parseCustom(t) });

  if (sheets.config().useSheets) {
    const fromSheet = await repo.listBooks(ids); // one shared read for all books
    const names = await userNames(Object.values(fromSheet).flatMap((b) => b.transactions.map((t) => t.created_by)));
    for (const id of ids) {
      const s = fromSheet[id];
      const target = byBook.get(id);
      target.unreadable = s.unreadable;
      for (const t of s.transactions) target.entries.push(present(t, names));
    }
  }
  return books.map((b) => ({ id: b.id, name: b.name, ...byBook.get(b.id) }));
}

module.exports = { loadBooks };
