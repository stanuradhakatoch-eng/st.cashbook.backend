const Model = require('./Model');

// Daily report settings, one row per business (Phase 5). Only settings live
// here: never transaction data. Recipients is a JSON array of email addresses,
// each one checked against the business's team when saved and again when sent.
class ReportSetting extends Model {
  static tableName = 'report_settings';

  static columns = {
    business_id:     'TEXT PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE',
    enabled:         'INTEGER NOT NULL DEFAULT 0',
    report_time:     "TEXT NOT NULL DEFAULT '21:00'",          // HH:MM, business local time
    timezone:        "TEXT NOT NULL DEFAULT 'Asia/Kolkata'",   // IANA name
    format:          "TEXT NOT NULL DEFAULT 'pdf' CHECK (format IN ('pdf','excel','both'))",
    recipients:      "TEXT NOT NULL DEFAULT '[]'",
    include_details: 'INTEGER NOT NULL DEFAULT 1',
    last_scheduled_date: 'TEXT',                                // last local date a scheduled run was created for
    updated_by:      'TEXT REFERENCES users(id) ON DELETE SET NULL',
    created_at:      'TEXT DEFAULT (CURRENT_TIMESTAMP)',
    updated_at:      'TEXT DEFAULT (CURRENT_TIMESTAMP)',
  };
}

module.exports = ReportSetting;
