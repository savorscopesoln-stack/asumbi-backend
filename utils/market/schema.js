/* =========================================================================
   CONTRIBUTORS MARKETPLACE — database tables (update 33)

   All marketplace tables live in ONE database, the "market home": the tenant
   named by MARKET_DB_TENANT (default: the default database). Schools are
   buyers and are recorded by their tenant key; their own databases only get
   the e-assessments / question-bank rows a purchase is delivered into.

   ensureMarketSchema(pool) is idempotent (IF NOT EXISTS everywhere) and runs
   once per process, the first time a marketplace route needs the database.
   No foreign keys (same convention as the LMS tables): the code keeps the
   links, and a missing row never blocks a write.
========================================================================= */

const STATEMENTS = [
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='mkt_settings' AND xtype='U')
   CREATE TABLE mkt_settings (
     id INT NOT NULL PRIMARY KEY,
     settings_json NVARCHAR(MAX) NULL,
     updated_by NVARCHAR(120) NULL,
     updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,

  // Sellers. kind = teacher (a Doravo school's teacher: tenant + teacher_id) | independent (own login: email + password_hash)
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='mkt_contributors' AND xtype='U')
   CREATE TABLE mkt_contributors (
     id INT IDENTITY(1,1) PRIMARY KEY,
     kind NVARCHAR(16) NOT NULL,
     tenant NVARCHAR(64) NULL,
     teacher_id INT NULL,
     email NVARCHAR(254) NULL,
     password_hash NVARCHAR(200) NULL,
     display_name NVARCHAR(80) NOT NULL,
     full_name NVARCHAR(120) NULL,
     bio NVARCHAR(1500) NULL,
     subjects_json NVARCHAR(1000) NULL,
     experience_years INT NULL,
     tsc_no NVARCHAR(20) NULL,
     id_no NVARCHAR(20) NULL,
     payout_phone NVARCHAR(16) NULL,
     school_name NVARCHAR(160) NULL,
     status NVARCHAR(16) NOT NULL DEFAULT 'pending',
     status_note NVARCHAR(1000) NULL,
     verified_by NVARCHAR(120) NULL,
     verified_at DATETIME2 NULL,
     terms_at DATETIME2 NULL,
     last_login_at DATETIME2 NULL,
     failed_logins INT NOT NULL DEFAULT 0,
     locked_until DATETIME2 NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='UX_mkt_contributors_email' AND object_id=OBJECT_ID('mkt_contributors'))
   CREATE UNIQUE INDEX UX_mkt_contributors_email ON mkt_contributors (email) WHERE email IS NOT NULL`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='UX_mkt_contributors_teacher' AND object_id=OBJECT_ID('mkt_contributors'))
   CREATE UNIQUE INDEX UX_mkt_contributors_teacher ON mkt_contributors (tenant, teacher_id) WHERE teacher_id IS NOT NULL`,

  // An item is what is sold. Its listed (live) details are copied here from the approved revision.
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='mkt_items' AND xtype='U')
   CREATE TABLE mkt_items (
     id INT IDENTITY(1,1) PRIMARY KEY,
     contributor_id INT NOT NULL,
     type NVARCHAR(20) NOT NULL,
     curriculum NVARCHAR(20) NOT NULL,
     level NVARCHAR(40) NULL,
     subject NVARCHAR(80) NULL,
     term INT NULL,
     year INT NULL,
     category NVARCHAR(30) NULL,
     title NVARCHAR(160) NOT NULL,
     description NVARCHAR(3000) NULL,
     duration_min INT NULL,
     total_marks INT NULL,
     question_count INT NULL,
     price DECIMAL(10,2) NOT NULL DEFAULT 0,
     status NVARCHAR(16) NOT NULL DEFAULT 'draft',
     status_note NVARCHAR(1000) NULL,
     live_revision_id INT NULL,
     fingerprints NVARCHAR(MAX) NULL,
     sales_count INT NOT NULL DEFAULT 0,
     rating_sum INT NOT NULL DEFAULT 0,
     rating_count INT NOT NULL DEFAULT 0,
     listed_at DATETIME2 NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_mkt_items_browse' AND object_id=OBJECT_ID('mkt_items'))
   CREATE INDEX IX_mkt_items_browse ON mkt_items (status, type, curriculum, subject)`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_mkt_items_owner' AND object_id=OBJECT_ID('mkt_items'))
   CREATE INDEX IX_mkt_items_owner ON mkt_items (contributor_id, status)`,

  // Every version of an item: the contributor edits a draft revision, the moderator approves it, buyers get the approved one.
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='mkt_revisions' AND xtype='U')
   CREATE TABLE mkt_revisions (
     id INT IDENTITY(1,1) PRIMARY KEY,
     item_id INT NOT NULL,
     rev_no INT NOT NULL,
     meta_json NVARCHAR(MAX) NOT NULL,
     content_json NVARCHAR(MAX) NOT NULL,
     status NVARCHAR(16) NOT NULL DEFAULT 'draft',
     notes NVARCHAR(2000) NULL,
     submitted_at DATETIME2 NULL,
     reviewed_by NVARCHAR(120) NULL,
     reviewed_at DATETIME2 NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_mkt_revisions_item' AND object_id=OBJECT_ID('mkt_revisions'))
   CREATE INDEX IX_mkt_revisions_item ON mkt_revisions (item_id, status)`,

  // A school's purchase attempt (one M-Pesa STK push). Money is recorded ONLY from the callback or a Finance confirmation.
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='mkt_orders' AND xtype='U')
   CREATE TABLE mkt_orders (
     id INT IDENTITY(1,1) PRIMARY KEY,
     item_id INT NOT NULL,
     revision_id INT NULL,
     tenant NVARCHAR(64) NOT NULL,
     school_name NVARCHAR(200) NULL,
     buyer_user_id INT NULL,
     buyer_name NVARCHAR(160) NULL,
     phone NVARCHAR(16) NULL,
     amount DECIMAL(10,2) NOT NULL,
     status NVARCHAR(16) NOT NULL DEFAULT 'pending',
     checkout_request_id NVARCHAR(80) NULL,
     merchant_request_id NVARCHAR(80) NULL,
     mpesa_receipt NVARCHAR(40) NULL,
     paid_amount DECIMAL(10,2) NULL,
     paid_at DATETIME2 NULL,
     failure_reason NVARCHAR(300) NULL,
     confirmed_by NVARCHAR(120) NULL,
     refund_reason NVARCHAR(500) NULL,
     refunded_by NVARCHAR(120) NULL,
     refunded_at DATETIME2 NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  // update 71: what the M-Pesa prompt asked for (the price minus the wallet, or more); amount stays the price
  `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('mkt_orders') AND name = 'pay_amount')
   ALTER TABLE mkt_orders ADD pay_amount DECIMAL(10,2) NULL`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='UX_mkt_orders_receipt' AND object_id=OBJECT_ID('mkt_orders'))
   CREATE UNIQUE INDEX UX_mkt_orders_receipt ON mkt_orders (mpesa_receipt) WHERE mpesa_receipt IS NOT NULL`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_mkt_orders_checkout' AND object_id=OBJECT_ID('mkt_orders'))
   CREATE INDEX IX_mkt_orders_checkout ON mkt_orders (checkout_request_id)`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_mkt_orders_tenant' AND object_id=OBJECT_ID('mkt_orders'))
   CREATE INDEX IX_mkt_orders_tenant ON mkt_orders (tenant, status)`,

  // What a paid order gives the school: the right to use the item (every teacher at that school).
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='mkt_licences' AND xtype='U')
   CREATE TABLE mkt_licences (
     id INT IDENTITY(1,1) PRIMARY KEY,
     order_id INT NOT NULL,
     item_id INT NOT NULL,
     revision_id INT NULL,
     tenant NVARCHAR(64) NOT NULL,
     code NVARCHAR(20) NOT NULL,
     deliveries INT NOT NULL DEFAULT 0,
     revoked_at DATETIME2 NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='UX_mkt_licences_order' AND object_id=OBJECT_ID('mkt_licences'))
   CREATE UNIQUE INDEX UX_mkt_licences_order ON mkt_licences (order_id)`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_mkt_licences_tenant' AND object_id=OBJECT_ID('mkt_licences'))
   CREATE INDEX IX_mkt_licences_tenant ON mkt_licences (tenant, item_id)`,

  // The contributor's share of each sale. held -> (payout) -> paid; reversed on refund.
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='mkt_earnings' AND xtype='U')
   CREATE TABLE mkt_earnings (
     id INT IDENTITY(1,1) PRIMARY KEY,
     order_id INT NOT NULL,
     contributor_id INT NOT NULL,
     item_id INT NOT NULL,
     gross DECIMAL(10,2) NOT NULL,
     commission DECIMAL(10,2) NOT NULL,
     net DECIMAL(10,2) NOT NULL,
     commission_pct DECIMAL(5,2) NOT NULL,
     status NVARCHAR(16) NOT NULL DEFAULT 'held',
     available_at DATETIME2 NOT NULL,
     payout_id INT NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='UX_mkt_earnings_order' AND object_id=OBJECT_ID('mkt_earnings'))
   CREATE UNIQUE INDEX UX_mkt_earnings_order ON mkt_earnings (order_id)`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_mkt_earnings_contributor' AND object_id=OBJECT_ID('mkt_earnings'))
   CREATE INDEX IX_mkt_earnings_contributor ON mkt_earnings (contributor_id, status)`,

  // Monthly payouts by Doravo Finance (M-Pesa to the contributor's payout number).
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='mkt_payouts' AND xtype='U')
   CREATE TABLE mkt_payouts (
     id INT IDENTITY(1,1) PRIMARY KEY,
     contributor_id INT NOT NULL,
     month CHAR(7) NOT NULL,
     amount DECIMAL(12,2) NOT NULL,
     sales INT NOT NULL DEFAULT 0,
     phone NVARCHAR(16) NULL,
     status NVARCHAR(16) NOT NULL DEFAULT 'pending',
     receipt NVARCHAR(40) NULL,
     note NVARCHAR(500) NULL,
     created_by NVARCHAR(120) NULL,
     paid_by NVARCHAR(120) NULL,
     paid_at DATETIME2 NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_mkt_payouts_month' AND object_id=OBJECT_ID('mkt_payouts'))
   CREATE INDEX IX_mkt_payouts_month ON mkt_payouts (month, status)`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='mkt_ratings' AND xtype='U')
   CREATE TABLE mkt_ratings (
     id INT IDENTITY(1,1) PRIMARY KEY,
     item_id INT NOT NULL,
     tenant NVARCHAR(64) NOT NULL,
     school_name NVARCHAR(200) NULL,
     user_id INT NULL,
     user_name NVARCHAR(160) NULL,
     stars INT NOT NULL,
     comment NVARCHAR(1000) NULL,
     hidden BIT NOT NULL DEFAULT 0,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='UX_mkt_ratings_school' AND object_id=OBJECT_ID('mkt_ratings'))
   CREATE UNIQUE INDEX UX_mkt_ratings_school ON mkt_ratings (item_id, tenant)`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='mkt_reports' AND xtype='U')
   CREATE TABLE mkt_reports (
     id INT IDENTITY(1,1) PRIMARY KEY,
     item_id INT NOT NULL,
     tenant NVARCHAR(64) NULL,
     school_name NVARCHAR(200) NULL,
     user_id INT NULL,
     reporter NVARCHAR(160) NULL,
     reason NVARCHAR(30) NOT NULL,
     details NVARCHAR(2000) NULL,
     status NVARCHAR(16) NOT NULL DEFAULT 'open',
     resolution_note NVARCHAR(1000) NULL,
     resolved_by NVARCHAR(120) NULL,
     resolved_at DATETIME2 NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,

  // A teacher asks the school office to buy an item.
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='mkt_requests' AND xtype='U')
   CREATE TABLE mkt_requests (
     id INT IDENTITY(1,1) PRIMARY KEY,
     item_id INT NOT NULL,
     tenant NVARCHAR(64) NOT NULL,
     teacher_id INT NOT NULL,
     teacher_name NVARCHAR(160) NULL,
     note NVARCHAR(500) NULL,
     status NVARCHAR(16) NOT NULL DEFAULT 'open',
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     closed_at DATETIME2 NULL
   )`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='mkt_deliveries' AND xtype='U')
   CREATE TABLE mkt_deliveries (
     id INT IDENTITY(1,1) PRIMARY KEY,
     licence_id INT NOT NULL,
     tenant NVARCHAR(64) NOT NULL,
     target NVARCHAR(20) NOT NULL,
     ref_id INT NULL,
     user_id INT NULL,
     user_name NVARCHAR(160) NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='mkt_notices' AND xtype='U')
   CREATE TABLE mkt_notices (
     id INT IDENTITY(1,1) PRIMARY KEY,
     contributor_id INT NOT NULL,
     text NVARCHAR(600) NOT NULL,
     read_at DATETIME2 NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='mkt_audit' AND xtype='U')
   CREATE TABLE mkt_audit (
     id INT IDENTITY(1,1) PRIMARY KEY,
     actor NVARCHAR(160) NULL,
     action NVARCHAR(60) NOT NULL,
     entity NVARCHAR(30) NULL,
     entity_id INT NULL,
     detail NVARCHAR(2000) NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
];

const TABLES = ["mkt_settings", "mkt_contributors", "mkt_items", "mkt_revisions", "mkt_orders", "mkt_licences", "mkt_earnings", "mkt_payouts", "mkt_ratings", "mkt_reports", "mkt_requests", "mkt_deliveries", "mkt_notices", "mkt_audit"];

const done = new WeakMap();
/** Create the marketplace tables once per pool (idempotent). A failure is retried on the next call. */
function ensureMarketSchema(pool) {
  if (!pool || typeof pool.request !== "function") return Promise.resolve(false);
  if (done.has(pool)) return done.get(pool);
  const p = (async () => {
    for (const s of STATEMENTS) await pool.request().query(s);
    return true;
  })().catch((e) => { done.delete(pool); throw e; });
  done.set(pool, p);
  return p;
}

module.exports = { ensureMarketSchema, STATEMENTS, TABLES };
