/* =========================================================================
   ID CARDS SCHEMA (update 95). Called from utils/ensureSchema.js. Every statement is safe to run on every start.
     idcard_settings  one row (id = 1): the chosen designs, expiry dates, signature, back text (settings_json)
     idcard_cards     one row per card printed: who (holder_key student:12 / teacher:5 / user:3 / manual:<n>),
                      the details printed on it, the design, expiry, its verification code (issued_documents,
                      type "id-card") and whether it is active, replaced by a newer card or cancelled.
========================================================================= */
const tableIfMissing = (name, body) => `
  IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='${name}' AND xtype='U')
  CREATE TABLE ${name} (${body})`;

const indexIfMissing = (table, index, cols) => `
  IF OBJECT_ID(N'${table}', N'U') IS NOT NULL AND NOT EXISTS (SELECT * FROM sys.indexes WHERE name = N'${index}' AND object_id = OBJECT_ID(QUOTENAME(N'${table}')))
  CREATE INDEX ${index} ON ${table} (${cols})`;

const SCHEMA = [
  tableIfMissing("idcard_settings", `
    id INT NOT NULL PRIMARY KEY,
    settings_json NVARCHAR(MAX) NULL,
    updated_at DATETIME NULL,
    updated_by_name NVARCHAR(200) NULL`),
  tableIfMissing("idcard_cards", `
    id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    holder_key NVARCHAR(120) NOT NULL,
    holder_type NVARCHAR(10) NOT NULL,
    holder_name NVARCHAR(200) NOT NULL,
    number NVARCHAR(60) NULL,
    class_role NVARCHAR(120) NULL,
    template_id NVARCHAR(40) NULL,
    serial INT NOT NULL,
    expires_on DATE NULL,
    doc_code NVARCHAR(20) NULL,
    doc_no NVARCHAR(40) NULL,
    verify_url NVARCHAR(400) NULL,
    status NVARCHAR(10) NOT NULL,
    extra_json NVARCHAR(MAX) NULL,
    issued_at DATETIME NOT NULL,
    issued_by_name NVARCHAR(200) NULL,
    revoked_at DATETIME NULL,
    revoke_reason NVARCHAR(300) NULL,
    revoked_by_name NVARCHAR(200) NULL`),
  indexIfMissing("idcard_cards", "IX_idcard_cards_holder", "holder_key, status"),
  indexIfMissing("idcard_cards", "IX_idcard_cards_status", "status, issued_at"),
];

async function ensureIdCardSchema(pool) {
  for (const q of SCHEMA) {
    try {
      await pool.request().query(q);
    } catch (e) {
      console.error("⚠️  ID cards schema step failed:", e.message);
    }
  }
}

module.exports = { SCHEMA, ensureIdCardSchema };
