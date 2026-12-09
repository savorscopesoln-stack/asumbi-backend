/**
 * Student fees tables (SQL Server). Idempotent and additive: safe to run on every boot,
 * never drops or rewrites existing data. Called once per tenant from server.js, next to
 * the other ensure*Schema calls.
 */
const STATEMENTS = [
  `IF OBJECT_ID(N'fee_settings', N'U') IS NULL
   CREATE TABLE fee_settings (
     id INT NOT NULL CONSTRAINT PK_fee_settings PRIMARY KEY CONSTRAINT CK_fee_settings_single CHECK (id = 1),
     school_name NVARCHAR(200) NULL,
     currency NVARCHAR(8) NOT NULL CONSTRAINT DF_fee_settings_currency DEFAULT N'KES',
     lock_enabled BIT NOT NULL CONSTRAINT DF_fee_settings_lock_enabled DEFAULT 0,
     lock_features NVARCHAR(MAX) NULL,
     lock_mode NVARCHAR(16) NOT NULL CONSTRAINT DF_fee_settings_lock_mode DEFAULT N'amount',
     lock_threshold DECIMAL(18,2) NOT NULL CONSTRAINT DF_fee_settings_lock_threshold DEFAULT 0,
     lock_grace_days INT NOT NULL CONSTRAINT DF_fee_settings_lock_grace DEFAULT 0,
     lock_message NVARCHAR(500) NULL,
     notify_on_payment BIT NOT NULL CONSTRAINT DF_fee_settings_notify_pay DEFAULT 1,
     notify_sms BIT NOT NULL CONSTRAINT DF_fee_settings_notify_sms DEFAULT 0,
     reminders_enabled BIT NOT NULL CONSTRAINT DF_fee_settings_rem_enabled DEFAULT 0,
     reminder_every_days INT NOT NULL CONSTRAINT DF_fee_settings_rem_days DEFAULT 7,
     last_reminder_at DATETIME2 NULL,
     updated_by NVARCHAR(100) NULL,
     updated_at DATETIME2 NULL
   )`,
  `IF NOT EXISTS (SELECT 1 FROM fee_settings WHERE id = 1)
   INSERT INTO fee_settings (id) VALUES (1)`,
  // Course registration fee rule (locks.js): opens once this % of all charged fees is paid. 0 = general rule.
  `IF COL_LENGTH(N'fee_settings', N'registration_min_percent') IS NULL
   ALTER TABLE fee_settings ADD registration_min_percent DECIMAL(5,2) NOT NULL CONSTRAINT DF_fee_settings_reg_pct DEFAULT 0`,

  `IF OBJECT_ID(N'fee_charges', N'U') IS NULL
   CREATE TABLE fee_charges (
     id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_fee_charges PRIMARY KEY,
     student_id INT NOT NULL,
     description NVARCHAR(200) NOT NULL,
     category NVARCHAR(60) NULL,
     term NVARCHAR(40) NULL,
     academic_year NVARCHAR(20) NULL,
     amount DECIMAL(18,2) NOT NULL,
     due_date DATE NULL,
     batch_id NVARCHAR(40) NULL,
     status NVARCHAR(16) NOT NULL CONSTRAINT DF_fee_charges_status DEFAULT N'active',
     void_reason NVARCHAR(300) NULL,
     voided_by NVARCHAR(100) NULL,
     voided_at DATETIME2 NULL,
     created_by NVARCHAR(100) NULL,
     created_at DATETIME2 NOT NULL CONSTRAINT DF_fee_charges_created DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE OBJECT_SCHEMA_NAME(object_id) = SCHEMA_NAME() AND name = N'IX_fee_charges_student' AND object_id = OBJECT_ID(N'fee_charges'))
   CREATE INDEX IX_fee_charges_student ON fee_charges (student_id, status) INCLUDE (amount, due_date)`,

  `IF OBJECT_ID(N'fee_payments', N'U') IS NULL
   CREATE TABLE fee_payments (
     id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_fee_payments PRIMARY KEY,
     student_id INT NULL,
     amount DECIMAL(18,2) NOT NULL,
     currency NVARCHAR(8) NOT NULL CONSTRAINT DF_fee_payments_currency DEFAULT N'KES',
     channel NVARCHAR(30) NOT NULL,
     provider NVARCHAR(40) NOT NULL,
     bank_key NVARCHAR(40) NULL,
     provider_ref NVARCHAR(100) NOT NULL,
     account_ref NVARCHAR(100) NULL,
     payer_name NVARCHAR(150) NULL,
     payer_phone NVARCHAR(30) NULL,
     narration NVARCHAR(400) NULL,
     status NVARCHAR(16) NOT NULL,
     paid_at DATETIME2 NOT NULL,
     recorded_by NVARCHAR(100) NULL,
     allocated_by NVARCHAR(100) NULL,
     allocated_at DATETIME2 NULL,
     reversed_reason NVARCHAR(300) NULL,
     reversed_by NVARCHAR(100) NULL,
     reversed_at DATETIME2 NULL,
     raw NVARCHAR(MAX) NULL,
     created_at DATETIME2 NOT NULL CONSTRAINT DF_fee_payments_created DEFAULT SYSUTCDATETIME(),
     CONSTRAINT UQ_fee_payments_provider_ref UNIQUE (provider, provider_ref)
   )`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE OBJECT_SCHEMA_NAME(object_id) = SCHEMA_NAME() AND name = N'IX_fee_payments_student' AND object_id = OBJECT_ID(N'fee_payments'))
   CREATE INDEX IX_fee_payments_student ON fee_payments (student_id, status) INCLUDE (amount, paid_at)`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE OBJECT_SCHEMA_NAME(object_id) = SCHEMA_NAME() AND name = N'IX_fee_payments_status' AND object_id = OBJECT_ID(N'fee_payments'))
   CREATE INDEX IX_fee_payments_status ON fee_payments (status, paid_at)`,
  // Round 7: per-payment receipt verification code (QR / public verify page). Filled the first
  // time a receipt is printed, so older payments get one too.
  `IF COL_LENGTH(N'fee_payments', N'verify_code') IS NULL
   ALTER TABLE fee_payments ADD verify_code NVARCHAR(16) NULL`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE OBJECT_SCHEMA_NAME(object_id) = SCHEMA_NAME() AND name = N'UX_fee_payments_verify_code' AND object_id = OBJECT_ID(N'fee_payments'))
   EXEC(N'CREATE UNIQUE INDEX UX_fee_payments_verify_code ON fee_payments (verify_code) WHERE verify_code IS NOT NULL')`,

  `IF OBJECT_ID(N'fee_payment_intents', N'U') IS NULL
   CREATE TABLE fee_payment_intents (
     id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_fee_payment_intents PRIMARY KEY,
     student_id INT NOT NULL,
     amount DECIMAL(18,2) NOT NULL,
     channel NVARCHAR(30) NOT NULL,
     phone NVARCHAR(30) NULL,
     status NVARCHAR(16) NOT NULL CONSTRAINT DF_fee_intents_status DEFAULT N'pending',
     merchant_ref NVARCHAR(60) NOT NULL CONSTRAINT UQ_fee_intents_merchant_ref UNIQUE,
     provider_request_id NVARCHAR(100) NULL,
     result_desc NVARCHAR(300) NULL,
     payment_id INT NULL,
     created_at DATETIME2 NOT NULL CONSTRAINT DF_fee_intents_created DEFAULT SYSUTCDATETIME(),
     updated_at DATETIME2 NOT NULL CONSTRAINT DF_fee_intents_updated DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE OBJECT_SCHEMA_NAME(object_id) = SCHEMA_NAME() AND name = N'IX_fee_intents_request' AND object_id = OBJECT_ID(N'fee_payment_intents'))
   CREATE INDEX IX_fee_intents_request ON fee_payment_intents (provider_request_id)`,

  `IF OBJECT_ID(N'fee_lock_overrides', N'U') IS NULL
   CREATE TABLE fee_lock_overrides (
     student_id INT NOT NULL CONSTRAINT PK_fee_lock_overrides PRIMARY KEY,
     mode NVARCHAR(10) NOT NULL,
     until_date DATE NULL,
     reason NVARCHAR(300) NULL,
     set_by NVARCHAR(100) NULL,
     set_at DATETIME2 NOT NULL CONSTRAINT DF_fee_overrides_set DEFAULT SYSUTCDATETIME()
   )`,

  `IF OBJECT_ID(N'fee_channels', N'U') IS NULL
   CREATE TABLE fee_channels (
     channel_key NVARCHAR(40) NOT NULL CONSTRAINT PK_fee_channels PRIMARY KEY,
     enabled BIT NOT NULL CONSTRAINT DF_fee_channels_enabled DEFAULT 0,
     account_name NVARCHAR(150) NULL,
     account_number NVARCHAR(60) NULL,
     branch NVARCHAR(100) NULL,
     paybill NVARCHAR(20) NULL,
     account_format NVARCHAR(100) NULL,
     ipn_enabled BIT NOT NULL CONSTRAINT DF_fee_channels_ipn DEFAULT 0,
     ipn_field_map NVARCHAR(MAX) NULL,
     notes NVARCHAR(300) NULL,
     updated_by NVARCHAR(100) NULL,
     updated_at DATETIME2 NULL
   )`,

  `IF OBJECT_ID(N'fee_audit', N'U') IS NULL
   CREATE TABLE fee_audit (
     id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_fee_audit PRIMARY KEY,
     actor NVARCHAR(100) NULL,
     action NVARCHAR(60) NOT NULL,
     student_id INT NULL,
     detail NVARCHAR(MAX) NULL,
     created_at DATETIME2 NOT NULL CONSTRAINT DF_fee_audit_created DEFAULT SYSUTCDATETIME()
   )`,
];

async function ensureStudentFeesSchema(pool) {
  for (const stmt of STATEMENTS) {
    await pool.request().batch(stmt);
  }
  // Round 8: before the fix, fee notices on older Notifications tables were stored without
  // recipientSource, so the student inbox (recipientSource = 'Students') never showed them.
  // Only the fees notifier wrote type 'fees', so these rows are all student notices.
  try {
    await pool.request().batch(`
      IF COL_LENGTH('Notifications', 'recipientSource') IS NOT NULL AND COL_LENGTH('Notifications', 'type') IS NOT NULL
        UPDATE Notifications SET recipientSource = N'Students' WHERE recipientSource IS NULL AND [type] = N'fees'`);
  } catch (e) {
    console.warn("[fees] fee-notice recipientSource repair skipped:", e.message);
  }
}

module.exports = { ensureStudentFeesSchema, STATEMENTS };
