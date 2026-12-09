/* =========================================================================
   OFFLINE EXAMS - tables (additive, safe on a live database, never throws)

   e_assessments.offline_mode  per-paper switch (Invigilation page); default 0 = online as before
   offline_exam_settings       school switch: offline exams on/off (default off)
   offline_exam_ca             the school's certificate authority
   offline_exam_rooms          invigilator laptops (token stored as sha256)
   offline_exam_downloads      who downloaded which paper on which device
   offline_exam_copies         answers uploaded after the exam, one row per
                               student + paper + source ('student' | 'room')
   offline_exam_events         warnings and actions (internet on, time added,
                               paper stopped, reopened, ...)
   offline_exam_groups         exam rooms set by the exams office: a named group of
                               students (optionally for one main examination)
   offline_exam_group_invigilators  staff / teacher accounts that invigilate a group;
                               they see only that group's students
   offline_exam_group_students the students placed in a group (seat_no: update 48)
   offline_exam_blocks         update 48: rooms grouped into blocks; a block has a supervisor
   offline_exam_plans          update 48: per scope ("exam:<id>" or "all") the invigilation rules
                               (ratio, fixed / rotation, people left out, supervisors) and the schedule
========================================================================= */
const STATEMENTS = [
  `IF EXISTS (SELECT * FROM sysobjects WHERE uid=SCHEMA_ID() AND name='e_assessments' AND xtype='U')
   AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'offline_mode' AND Object_ID = Object_ID(N'e_assessments'))
     ALTER TABLE e_assessments ADD offline_mode BIT NOT NULL CONSTRAINT DF_e_assessments_offline_mode DEFAULT 0`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE uid=SCHEMA_ID() AND name='offline_exam_settings' AND xtype='U')
   CREATE TABLE offline_exam_settings (
     k NVARCHAR(60) NOT NULL PRIMARY KEY,
     v NVARCHAR(400) NULL,
     updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     updated_by INT NULL
   )`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE uid=SCHEMA_ID() AND name='offline_exam_ca' AND xtype='U')
   CREATE TABLE offline_exam_ca (
     id INT IDENTITY(1,1) PRIMARY KEY,
     cert_pem NVARCHAR(MAX) NOT NULL,
     key_sealed NVARCHAR(MAX) NOT NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE uid=SCHEMA_ID() AND name='offline_exam_rooms' AND xtype='U')
   CREATE TABLE offline_exam_rooms (
     id INT IDENTITY(1,1) PRIMARY KEY,
     name NVARCHAR(120) NOT NULL,
     token_hash NVARCHAR(128) NOT NULL,
     is_active BIT NOT NULL DEFAULT 1,
     created_by INT NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     last_seen_at DATETIME2 NULL,
     address NVARCHAR(200) NULL,
     address_at DATETIME2 NULL,
     ips NVARCHAR(400) NULL,
     cert_issued_at DATETIME2 NULL
   )`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE uid=SCHEMA_ID() AND name='offline_exam_downloads' AND xtype='U')
   CREATE TABLE offline_exam_downloads (
     id INT IDENTITY(1,1) PRIMARY KEY,
     assessment_id INT NOT NULL,
     student_id INT NOT NULL,
     device_id NVARCHAR(100) NOT NULL,
     platform NVARCHAR(120) NULL,
     downloaded_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     CONSTRAINT UQ_offline_exam_download UNIQUE (assessment_id, student_id, device_id)
   )`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE uid=SCHEMA_ID() AND name='offline_exam_copies' AND xtype='U')
   CREATE TABLE offline_exam_copies (
     id INT IDENTITY(1,1) PRIMARY KEY,
     assessment_id INT NOT NULL,
     student_id INT NOT NULL,
     source NVARCHAR(10) NOT NULL,
     room_id INT NULL,
     device_id NVARCHAR(100) NULL,
     seq INT NOT NULL DEFAULT 0,
     answers_json NVARCHAR(MAX) NULL,
     answered INT NOT NULL DEFAULT 0,
     started_at DATETIME2 NULL,
     submitted_at DATETIME2 NULL,
     is_final BIT NOT NULL DEFAULT 0,
     stopped BIT NOT NULL DEFAULT 0,
     extra_minutes INT NOT NULL DEFAULT 0,
     received_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     status NVARCHAR(20) NOT NULL DEFAULT 'pending',
     submission_id INT NULL,
     note NVARCHAR(400) NULL,
     CONSTRAINT UQ_offline_exam_copy UNIQUE (assessment_id, student_id, source)
   )`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE uid=SCHEMA_ID() AND name='offline_exam_events' AND xtype='U')
   CREATE TABLE offline_exam_events (
     id INT IDENTITY(1,1) PRIMARY KEY,
     assessment_id INT NULL,
     student_id INT NULL,
     room_id INT NULL,
     device_id NVARCHAR(100) NULL,
     type NVARCHAR(40) NOT NULL,
     detail NVARCHAR(400) NULL,
     at DATETIME2 NULL,
     received_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     dedupe_key NVARCHAR(200) NULL
   )`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE uid=SCHEMA_ID() AND name='offline_exam_groups' AND xtype='U')
   CREATE TABLE offline_exam_groups (
     id INT IDENTITY(1,1) PRIMARY KEY,
     name NVARCHAR(120) NOT NULL,
     main_examination_id INT NULL,
     notes NVARCHAR(400) NULL,
     is_active BIT NOT NULL DEFAULT 1,
     created_by INT NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE uid=SCHEMA_ID() AND name='offline_exam_group_invigilators' AND xtype='U')
   CREATE TABLE offline_exam_group_invigilators (
     id INT IDENTITY(1,1) PRIMARY KEY,
     group_id INT NOT NULL,
     user_kind NVARCHAR(10) NOT NULL,
     user_id INT NOT NULL,
     added_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     CONSTRAINT UQ_offline_exam_group_invigilator UNIQUE (group_id, user_kind, user_id)
   )`,

  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE uid=SCHEMA_ID() AND name='offline_exam_group_students' AND xtype='U')
   CREATE TABLE offline_exam_group_students (
     id INT IDENTITY(1,1) PRIMARY KEY,
     group_id INT NOT NULL,
     student_id INT NOT NULL,
     added_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     CONSTRAINT UQ_offline_exam_group_student UNIQUE (group_id, student_id)
   )`,

  /* update 48: seats per room, rooms grouped into blocks (each with a supervisor), seat numbers,
     and one invigilation plan (rules + the generated schedule) per scope. */
  `IF COL_LENGTH('offline_exam_groups', 'seats') IS NULL ALTER TABLE offline_exam_groups ADD seats INT NULL`,
  `IF COL_LENGTH('offline_exam_groups', 'block_id') IS NULL ALTER TABLE offline_exam_groups ADD block_id INT NULL`,
  `IF COL_LENGTH('offline_exam_group_students', 'seat_no') IS NULL ALTER TABLE offline_exam_group_students ADD seat_no INT NULL`,
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE uid=SCHEMA_ID() AND name='offline_exam_blocks' AND xtype='U')
   CREATE TABLE offline_exam_blocks (
     id INT IDENTITY(1,1) PRIMARY KEY,
     name NVARCHAR(120) NOT NULL,
     main_examination_id INT NULL,
     sort_order INT NOT NULL DEFAULT 0,
     sup_kind NVARCHAR(10) NULL,
     sup_id INT NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE uid=SCHEMA_ID() AND name='offline_exam_plans' AND xtype='U')
   CREATE TABLE offline_exam_plans (
     id INT IDENTITY(1,1) PRIMARY KEY,
     scope_key NVARCHAR(20) NOT NULL,
     settings NVARCHAR(MAX) NULL,
     schedule NVARCHAR(MAX) NULL,
     generated_at DATETIME2 NULL,
     updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     CONSTRAINT UQ_offline_exam_plans_scope UNIQUE (scope_key)
   )`,

  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE OBJECT_SCHEMA_NAME(object_id) = SCHEMA_NAME() AND name='IX_offline_exam_group_students_student' AND object_id = OBJECT_ID('offline_exam_group_students'))
     CREATE INDEX IX_offline_exam_group_students_student ON offline_exam_group_students (student_id)`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE OBJECT_SCHEMA_NAME(object_id) = SCHEMA_NAME() AND name='IX_offline_exam_group_invigilators_user' AND object_id = OBJECT_ID('offline_exam_group_invigilators'))
     CREATE INDEX IX_offline_exam_group_invigilators_user ON offline_exam_group_invigilators (user_kind, user_id)`,

  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE OBJECT_SCHEMA_NAME(object_id) = SCHEMA_NAME() AND name='IX_offline_exam_events_assessment' AND object_id = OBJECT_ID('offline_exam_events'))
     CREATE INDEX IX_offline_exam_events_assessment ON offline_exam_events (assessment_id, student_id)`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE OBJECT_SCHEMA_NAME(object_id) = SCHEMA_NAME() AND name='IX_offline_exam_events_dedupe' AND object_id = OBJECT_ID('offline_exam_events'))
     CREATE INDEX IX_offline_exam_events_dedupe ON offline_exam_events (dedupe_key)`,
];

async function ensureOfflineExamsSchema(pool) {
  for (const stmt of STATEMENTS) {
    try {
      await pool.request().query(stmt);
    } catch (err) {
      console.error("[offline-exams] schema step skipped:", err.message);
    }
  }
}

module.exports = { ensureOfflineExamsSchema, STATEMENTS };
