/* =========================================================================
   LIVE CLASSES — database tables (update 35)

   Every live-class table lives in ONE database, the "live home": the tenant
   named by LIVE_DB_TENANT (default: MARKET_DB_TENANT, then "default"), like the
   Contributors Marketplace. Schools are recorded by their tenant key, so a
   school's classrooms, attendance and recaps never mix with another school's.
   Notes are stored in the database (VARBINARY), so they survive a Render
   redeploy (Render's disk is wiped on every deploy). Video is never stored.

   ensureLiveSchema(pool) is idempotent and runs once per process.
   No foreign keys (same convention as the LMS and marketplace tables).
========================================================================= */

const STATEMENTS = [
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='live_settings' AND xtype='U')
   CREATE TABLE live_settings (id INT NOT NULL PRIMARY KEY, settings_json NVARCHAR(MAX) NULL, updated_by NVARCHAR(120) NULL, updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME())`,

  // A classroom. scope = school (tenant + teacher_id, free, audience) | public (contributor_id, priced)
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='live_rooms' AND xtype='U')
   CREATE TABLE live_rooms (
     id INT IDENTITY(1,1) PRIMARY KEY,
     scope NVARCHAR(10) NOT NULL,
     tenant NVARCHAR(64) NULL,
     teacher_id INT NULL,
     contributor_id INT NULL,
     owner_name NVARCHAR(120) NULL,
     school_name NVARCHAR(200) NULL,
     title NVARCHAR(120) NOT NULL,
     subject NVARCHAR(80) NULL,
     level NVARCHAR(40) NULL,
     curriculum NVARCHAR(40) NULL,
     description NVARCHAR(3000) NULL,
     color NVARCHAR(16) NULL,
     audience_json NVARCHAR(MAX) NULL,
     cohosts_json NVARCHAR(1000) NULL,
     settings_json NVARCHAR(2000) NULL,
     price DECIMAL(10,2) NOT NULL DEFAULT 0,
     billing NVARCHAR(10) NOT NULL DEFAULT 'once',
     max_seats INT NOT NULL DEFAULT 100,
     trial_free BIT NOT NULL DEFAULT 0,
     lms_course_id INT NULL,
     lms_lesson_id INT NULL,
     lms_course_title NVARCHAR(200) NULL,
     lms_lesson_title NVARCHAR(200) NULL,
     status NVARCHAR(12) NOT NULL DEFAULT 'draft',
     status_note NVARCHAR(500) NULL,
     code NVARCHAR(12) NOT NULL,
     rating_sum INT NOT NULL DEFAULT 0,
     rating_count INT NOT NULL DEFAULT 0,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='UX_live_rooms_code' AND object_id=OBJECT_ID('live_rooms'))
   CREATE UNIQUE INDEX UX_live_rooms_code ON live_rooms (code)`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_live_rooms_tenant' AND object_id=OBJECT_ID('live_rooms'))
   CREATE INDEX IX_live_rooms_tenant ON live_rooms (tenant, scope, status)`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_live_rooms_contributor' AND object_id=OBJECT_ID('live_rooms'))
   CREATE INDEX IX_live_rooms_contributor ON live_rooms (contributor_id, status)`,
  // Live Classes upgrade: the optional LMS link (course/lesson ids in the school's own LMS database)
  `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('live_rooms') AND name = 'lms_course_id')
   ALTER TABLE live_rooms ADD lms_course_id INT NULL`,
  `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('live_rooms') AND name = 'lms_lesson_id')
   ALTER TABLE live_rooms ADD lms_lesson_id INT NULL`,
  `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('live_rooms') AND name = 'lms_course_title')
   ALTER TABLE live_rooms ADD lms_course_title NVARCHAR(200) NULL`,
  `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('live_rooms') AND name = 'lms_lesson_title')
   ALTER TABLE live_rooms ADD lms_lesson_title NVARCHAR(200) NULL`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_live_rooms_lms' AND object_id=OBJECT_ID('live_rooms'))
   CREATE INDEX IX_live_rooms_lms ON live_rooms (lms_course_id, lms_lesson_id)`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='live_sessions' AND xtype='U')
   CREATE TABLE live_sessions (
     id INT IDENTITY(1,1) PRIMARY KEY,
     room_id INT NOT NULL,
     title NVARCHAR(120) NULL,
     starts_at DATETIME2 NOT NULL,
     duration_min INT NOT NULL DEFAULT 60,
     status NVARCHAR(12) NOT NULL DEFAULT 'scheduled',
     locked BIT NOT NULL DEFAULT 0,
     started_at DATETIME2 NULL,
     ended_at DATETIME2 NULL,
     peak INT NOT NULL DEFAULT 0,
     reminder_sent BIT NOT NULL DEFAULT 0,
     recap_json NVARCHAR(MAX) NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_live_sessions_room' AND object_id=OBJECT_ID('live_sessions'))
   CREATE INDEX IX_live_sessions_room ON live_sessions (room_id, starts_at)`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_live_sessions_status' AND object_id=OBJECT_ID('live_sessions'))
   CREATE INDEX IX_live_sessions_status ON live_sessions (status, starts_at)`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='live_notes' AND xtype='U')
   CREATE TABLE live_notes (
     id INT IDENTITY(1,1) PRIMARY KEY,
     room_id INT NOT NULL,
     name NVARCHAR(200) NOT NULL,
     mime NVARCHAR(120) NOT NULL,
     kind NVARCHAR(10) NOT NULL,
     size INT NOT NULL,
     data VARBINARY(MAX) NOT NULL,
     downloadable BIT NOT NULL DEFAULT 1,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_live_notes_room' AND object_id=OBJECT_ID('live_notes'))
   CREATE INDEX IX_live_notes_room ON live_notes (room_id)`,

  // Public learners (anyone: a parent or a learner) — phone + password.
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='live_learners' AND xtype='U')
   CREATE TABLE live_learners (
     id INT IDENTITY(1,1) PRIMARY KEY,
     phone NVARCHAR(16) NOT NULL,
     name NVARCHAR(120) NOT NULL,
     email NVARCHAR(254) NULL,
     guardian_name NVARCHAR(120) NULL,
     level NVARCHAR(40) NULL,
     password_hash NVARCHAR(200) NOT NULL,
     status NVARCHAR(12) NOT NULL DEFAULT 'active',
     failed_logins INT NOT NULL DEFAULT 0,
     locked_until DATETIME2 NULL,
     last_login_at DATETIME2 NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='UX_live_learners_phone' AND object_id=OBJECT_ID('live_learners'))
   CREATE UNIQUE INDEX UX_live_learners_phone ON live_learners (phone)`,

  // Who may enter a public class. session_id NULL = the whole class (until expires_at, if any).
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='live_access' AND xtype='U')
   CREATE TABLE live_access (
     id INT IDENTITY(1,1) PRIMARY KEY,
     room_id INT NOT NULL,
     session_id INT NULL,
     member_key NVARCHAR(80) NOT NULL,
     member_name NVARCHAR(120) NULL,
     member_phone NVARCHAR(16) NULL,
     source NVARCHAR(10) NOT NULL,
     order_id INT NULL,
     expires_at DATETIME2 NULL,
     status NVARCHAR(10) NOT NULL DEFAULT 'active',
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_live_access_member' AND object_id=OBJECT_ID('live_access'))
   CREATE INDEX IX_live_access_member ON live_access (member_key, room_id)`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_live_access_room' AND object_id=OBJECT_ID('live_access'))
   CREATE INDEX IX_live_access_room ON live_access (room_id, status)`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='live_orders' AND xtype='U')
   CREATE TABLE live_orders (
     id INT IDENTITY(1,1) PRIMARY KEY,
     room_id INT NOT NULL,
     session_id INT NULL,
     member_key NVARCHAR(80) NOT NULL,
     member_name NVARCHAR(120) NULL,
     phone NVARCHAR(16) NOT NULL,
     amount DECIMAL(10,2) NOT NULL,
     status NVARCHAR(12) NOT NULL DEFAULT 'pending',
     checkout_request_id NVARCHAR(80) NULL,
     merchant_request_id NVARCHAR(80) NULL,
     mpesa_receipt NVARCHAR(40) NULL,
     paid_amount DECIMAL(10,2) NULL,
     paid_at DATETIME2 NULL,
     confirmed_by NVARCHAR(120) NULL,
     failure_reason NVARCHAR(300) NULL,
     refund_reason NVARCHAR(500) NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  // update 71: what the M-Pesa prompt asked for (the price minus the wallet, or more); amount stays the price
  `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('live_orders') AND name = 'pay_amount')
   ALTER TABLE live_orders ADD pay_amount DECIMAL(10,2) NULL`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='UX_live_orders_receipt' AND object_id=OBJECT_ID('live_orders'))
   CREATE UNIQUE INDEX UX_live_orders_receipt ON live_orders (mpesa_receipt) WHERE mpesa_receipt IS NOT NULL`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_live_orders_checkout' AND object_id=OBJECT_ID('live_orders'))
   CREATE INDEX IX_live_orders_checkout ON live_orders (checkout_request_id)`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='live_earnings' AND xtype='U')
   CREATE TABLE live_earnings (
     id INT IDENTITY(1,1) PRIMARY KEY,
     order_id INT NOT NULL,
     contributor_id INT NOT NULL,
     room_id INT NOT NULL,
     gross DECIMAL(10,2) NOT NULL,
     commission DECIMAL(10,2) NOT NULL,
     net DECIMAL(10,2) NOT NULL,
     commission_pct DECIMAL(5,2) NOT NULL,
     status NVARCHAR(16) NOT NULL DEFAULT 'held',
     available_at DATETIME2 NOT NULL,
     payout_id INT NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='UX_live_earnings_order' AND object_id=OBJECT_ID('live_earnings'))
   CREATE UNIQUE INDEX UX_live_earnings_order ON live_earnings (order_id)`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='live_payouts' AND xtype='U')
   CREATE TABLE live_payouts (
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

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='live_attendance' AND xtype='U')
   CREATE TABLE live_attendance (
     id INT IDENTITY(1,1) PRIMARY KEY,
     session_id INT NOT NULL,
     room_id INT NOT NULL,
     member_key NVARCHAR(80) NOT NULL,
     member_name NVARCHAR(120) NULL,
     role NVARCHAR(10) NOT NULL DEFAULT 'member',
     first_join DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     last_seen DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     seconds INT NOT NULL DEFAULT 0,
     joins INT NOT NULL DEFAULT 1
   )`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='UX_live_attendance' AND object_id=OBJECT_ID('live_attendance'))
   CREATE UNIQUE INDEX UX_live_attendance ON live_attendance (session_id, member_key)`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='live_ratings' AND xtype='U')
   CREATE TABLE live_ratings (
     id INT IDENTITY(1,1) PRIMARY KEY,
     room_id INT NOT NULL,
     member_key NVARCHAR(80) NOT NULL,
     member_name NVARCHAR(120) NULL,
     stars INT NOT NULL,
     comment NVARCHAR(1000) NULL,
     hidden BIT NOT NULL DEFAULT 0,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='UX_live_ratings' AND object_id=OBJECT_ID('live_ratings'))
   CREATE UNIQUE INDEX UX_live_ratings ON live_ratings (room_id, member_key)`,

  // In-app notices for public learners (school users get the school's own Notifications inbox).
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='live_notices' AND xtype='U')
   CREATE TABLE live_notices (
     id INT IDENTITY(1,1) PRIMARY KEY,
     member_key NVARCHAR(80) NOT NULL,
     text NVARCHAR(600) NOT NULL,
     link NVARCHAR(300) NULL,
     read_at DATETIME2 NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_live_notices_member' AND object_id=OBJECT_ID('live_notices'))
   CREATE INDEX IX_live_notices_member ON live_notices (member_key, id)`,

  // Students the teacher removed from a lesson: suspended from THAT lesson (they cannot rejoin it),
  // shown the suspension screen, until the teacher allows them back.
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='live_removals' AND xtype='U')
   CREATE TABLE live_removals (
     id INT IDENTITY(1,1) PRIMARY KEY,
     session_id INT NOT NULL,
     room_id INT NOT NULL,
     member_key NVARCHAR(80) NOT NULL,
     member_name NVARCHAR(120) NULL,
     reason NVARCHAR(300) NULL,
     removed_by NVARCHAR(120) NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='UX_live_removals' AND object_id=OBJECT_ID('live_removals'))
   CREATE UNIQUE INDEX UX_live_removals ON live_removals (session_id, member_key)`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='live_audit' AND xtype='U')
   CREATE TABLE live_audit (
     id INT IDENTITY(1,1) PRIMARY KEY,
     actor NVARCHAR(160) NOT NULL,
     action NVARCHAR(60) NOT NULL,
     entity NVARCHAR(30) NULL,
     entity_id INT NULL,
     detail NVARCHAR(2000) NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
];

const done = new WeakSet();
async function ensureLiveSchema(pool) {
  if (!pool || done.has(pool)) return;
  for (const s of STATEMENTS) {
    try { await pool.request().query(s); } catch (e) { console.error("⚠️  live schema:", e.message); }
  }
  done.add(pool);
}

module.exports = { ensureLiveSchema, STATEMENTS };
