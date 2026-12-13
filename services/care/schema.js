/* =========================================================================
   STUDENT CARE SCHEMA (update 91) — discipline, counselling, sick bay.
   Called from utils/ensureSchema.js. Every statement is safe to run on every start.
     discipline_incidents   incidents + the action taken (warning, punishment, suspension, expulsion)
     counselling_notes      private notes (counsellor = "Counselling" page, and the principal)
     clinic_visits          sick bay visits (back to class, rest, sent home, hospital)
     leave_outs             + origin / origin_id / return_not_before (suspension, sent home, hospital)
========================================================================= */
const tableIfMissing = (name, body) => `
  IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='${name}' AND xtype='U')
  CREATE TABLE ${name} (${body})`;

const indexIfMissing = (table, index, cols) => `
  IF OBJECT_ID(N'${table}', N'U') IS NOT NULL AND NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'${index}' AND object_id = OBJECT_ID(QUOTENAME(N'${table}')))
  CREATE INDEX ${index} ON ${table} (${cols})`;

const columnIfMissing = (table, name, type) => `
  IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='${table}' AND xtype='U')
  AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'${name}' AND Object_ID = Object_ID(N'${table}'))
  ALTER TABLE ${table} ADD ${name} ${type}`;

const SCHEMA = [
  tableIfMissing("discipline_incidents", `
    id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    student_id INT NOT NULL,
    class_name NVARCHAR(100) NULL,
    incident_date DATE NOT NULL,
    category NVARCHAR(40) NOT NULL,
    description NVARCHAR(1000) NOT NULL,
    place NVARCHAR(100) NULL,
    witnesses NVARCHAR(300) NULL,
    reported_by_source NVARCHAR(20) NOT NULL,
    reported_by_id INT NULL,
    reported_by_name NVARCHAR(200) NULL,
    status NVARCHAR(20) NOT NULL,
    action NVARCHAR(20) NULL,
    action_detail NVARCHAR(500) NULL,
    suspend_from DATE NULL,
    return_on DATE NULL,
    handled_by_name NVARCHAR(200) NULL,
    handled_at DATETIME NULL,
    leave_out_id INT NULL,
    share_parent BIT NOT NULL CONSTRAINT DF_discipline_share DEFAULT 0,
    parent_text NVARCHAR(500) NULL,
    parent_sms_at DATETIME NULL,
    parent_sms_count INT NULL,
    refer_counsellor BIT NOT NULL CONSTRAINT DF_discipline_refer DEFAULT 0,
    referral_seen_at DATETIME NULL,
    referral_seen_by NVARCHAR(200) NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NULL`),
  indexIfMissing("discipline_incidents", "IX_discipline_incidents_student", "student_id, incident_date"),
  indexIfMissing("discipline_incidents", "IX_discipline_incidents_status", "status, incident_date"),

  tableIfMissing("counselling_notes", `
    id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    student_id INT NOT NULL,
    session_date DATE NOT NULL,
    topic NVARCHAR(40) NOT NULL,
    notes NVARCHAR(4000) NOT NULL,
    follow_up DATE NULL,
    incident_id INT NULL,
    author_id INT NULL,
    author_name NVARCHAR(200) NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NULL`),
  indexIfMissing("counselling_notes", "IX_counselling_notes_student", "student_id, session_date"),

  tableIfMissing("clinic_visits", `
    id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    student_id INT NOT NULL,
    class_name NVARCHAR(100) NULL,
    visit_time DATETIME NOT NULL,
    complaint NVARCHAR(300) NOT NULL,
    temperature DECIMAL(4,1) NULL,
    findings NVARCHAR(300) NULL,
    treatment NVARCHAR(500) NULL,
    outcome NVARCHAR(20) NOT NULL,
    hospital NVARCHAR(150) NULL,
    days_away INT NULL,
    left_at DATETIME NULL,
    leave_out_id INT NULL,
    share_parent BIT NOT NULL CONSTRAINT DF_clinic_share DEFAULT 0,
    parent_sms_at DATETIME NULL,
    parent_sms_count INT NULL,
    recorded_by_id INT NULL,
    recorded_by_name NVARCHAR(200) NULL,
    discharged_by_name NVARCHAR(200) NULL,
    created_at DATETIME NOT NULL`),
  indexIfMissing("clinic_visits", "IX_clinic_visits_time", "visit_time"),
  indexIfMissing("clinic_visits", "IX_clinic_visits_student", "student_id, visit_time"),

  // A leave the school created itself: why (origin) and from which record, and the first day the student may come back.
  columnIfMissing("leave_outs", "origin", "NVARCHAR(20) NULL"),
  columnIfMissing("leave_outs", "origin_id", "INT NULL"),
  columnIfMissing("leave_outs", "return_not_before", "DATE NULL"),
];

async function ensureCareSchema(pool) {
  for (const q of SCHEMA) {
    try {
      await pool.request().query(q);
    } catch (e) {
      console.error("⚠️  Student care schema step failed:", e.message);
    }
  }
}

module.exports = { SCHEMA, ensureCareSchema };
