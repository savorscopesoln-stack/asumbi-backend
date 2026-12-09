/**
 * QR + face / RFID check-in tables (SQL Server). Idempotent and additive: safe on every boot,
 * never drops or rewrites data. Standalone — the existing Attendance register is not touched.
 *
 *   att_settings  one row per school (location check on/off, location, QR rotation, photo retention)
 *   att_sessions  a register a teacher/admin opens for one or more classes (or the whole school)
 *   att_checkins  one row per student per session; photo_path is cleared after the retention period
 *   att_cards     RFID card number → student
 */
const STATEMENTS = [
  `IF OBJECT_ID(N'att_settings', N'U') IS NULL
   CREATE TABLE att_settings (
     id INT NOT NULL CONSTRAINT PK_att_settings PRIMARY KEY CONSTRAINT CK_att_settings_single CHECK (id = 1),
     school_name NVARCHAR(200) NULL,
     school_lat FLOAT NULL,
     school_lng FLOAT NULL,
     radius_m INT NOT NULL CONSTRAINT DF_att_settings_radius DEFAULT 200,
     max_accuracy_m INT NOT NULL CONSTRAINT DF_att_settings_acc DEFAULT 250,
     require_location BIT NOT NULL CONSTRAINT DF_att_settings_reqloc DEFAULT 1,
     qr_rotate_seconds INT NOT NULL CONSTRAINT DF_att_settings_rotate DEFAULT 20,
     photo_retention_days INT NOT NULL CONSTRAINT DF_att_settings_retention DEFAULT 7,
     default_late_minutes INT NOT NULL CONSTRAINT DF_att_settings_late DEFAULT 15,
     updated_by NVARCHAR(100) NULL,
     updated_at DATETIME2 NULL
   )`,
  `IF NOT EXISTS (SELECT 1 FROM att_settings WHERE id = 1)
   INSERT INTO att_settings (id) VALUES (1)`,
  // Location check is opt-in. Off (default): students type the 4-digit passcode shown under the QR.
  `IF COL_LENGTH(N'att_settings', N'location_check') IS NULL
   ALTER TABLE att_settings ADD location_check BIT NOT NULL CONSTRAINT DF_att_settings_locchk DEFAULT 0`,

  `IF OBJECT_ID(N'att_sessions', N'U') IS NULL
   CREATE TABLE att_sessions (
     id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_att_sessions PRIMARY KEY,
     title NVARCHAR(150) NULL,
     session_date DATE NOT NULL,
     period NVARCHAR(60) NOT NULL,
     classes NVARCHAR(MAX) NOT NULL,
     opens_at DATETIME2 NOT NULL,
     closes_at DATETIME2 NOT NULL,
     late_after_minutes INT NULL,
     require_location BIT NOT NULL CONSTRAINT DF_att_sessions_reqloc DEFAULT 1,
     secret NVARCHAR(64) NOT NULL,
     closed_at DATETIME2 NULL,
     closed_by NVARCHAR(100) NULL,
     created_by_role NVARCHAR(30) NULL,
     created_by_id INT NULL,
     created_by_name NVARCHAR(150) NULL,
     created_at DATETIME2 NOT NULL CONSTRAINT DF_att_sessions_created DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE OBJECT_SCHEMA_NAME(object_id) = SCHEMA_NAME() AND name = N'IX_att_sessions_date' AND object_id = OBJECT_ID(N'att_sessions'))
   CREATE INDEX IX_att_sessions_date ON att_sessions (session_date) INCLUDE (opens_at, closes_at, closed_at)`,

  `IF OBJECT_ID(N'att_checkins', N'U') IS NULL
   CREATE TABLE att_checkins (
     id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_att_checkins PRIMARY KEY,
     session_id INT NOT NULL,
     student_id INT NOT NULL,
     status NVARCHAR(16) NOT NULL,
     method NVARCHAR(16) NOT NULL,
     checked_at DATETIME2 NOT NULL CONSTRAINT DF_att_checkins_at DEFAULT SYSUTCDATETIME(),
     photo_path NVARCHAR(400) NULL,
     photo_deleted_at DATETIME2 NULL,
     had_photo BIT NOT NULL CONSTRAINT DF_att_checkins_hadphoto DEFAULT 0,
     lat FLOAT NULL,
     lng FLOAT NULL,
     accuracy_m INT NULL,
     distance_m INT NULL,
     device_id NVARCHAR(64) NULL,
     card_uid NVARCHAR(40) NULL,
     flag NVARCHAR(200) NULL,
     note NVARCHAR(300) NULL,
     recorded_by NVARCHAR(100) NULL,
     updated_at DATETIME2 NULL,
     CONSTRAINT UQ_att_checkins_session_student UNIQUE (session_id, student_id)
   )`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE OBJECT_SCHEMA_NAME(object_id) = SCHEMA_NAME() AND name = N'IX_att_checkins_student' AND object_id = OBJECT_ID(N'att_checkins'))
   CREATE INDEX IX_att_checkins_student ON att_checkins (student_id, checked_at)`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE OBJECT_SCHEMA_NAME(object_id) = SCHEMA_NAME() AND name = N'IX_att_checkins_photo' AND object_id = OBJECT_ID(N'att_checkins'))
   CREATE INDEX IX_att_checkins_photo ON att_checkins (checked_at) WHERE photo_path IS NOT NULL`,

  `IF OBJECT_ID(N'att_cards', N'U') IS NULL
   CREATE TABLE att_cards (
     id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_att_cards PRIMARY KEY,
     uid NVARCHAR(40) NOT NULL,
     student_id INT NOT NULL,
     label NVARCHAR(60) NULL,
     active BIT NOT NULL CONSTRAINT DF_att_cards_active DEFAULT 1,
     last_seen_at DATETIME2 NULL,
     created_by NVARCHAR(100) NULL,
     created_at DATETIME2 NOT NULL CONSTRAINT DF_att_cards_created DEFAULT SYSUTCDATETIME(),
     CONSTRAINT UQ_att_cards_uid UNIQUE (uid)
   )`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE OBJECT_SCHEMA_NAME(object_id) = SCHEMA_NAME() AND name = N'IX_att_cards_student' AND object_id = OBJECT_ID(N'att_cards'))
   CREATE INDEX IX_att_cards_student ON att_cards (student_id)`,
];

async function ensureAttendanceCheckinSchema(pool) {
  for (const s of STATEMENTS) {
    try {
      await pool.request().query(s);
    } catch (e) {
      console.error("[attendance-checkin] schema step failed:", e.message);
    }
  }
}

module.exports = { ensureAttendanceCheckinSchema, STATEMENTS };
