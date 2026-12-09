/* Graduation module tables — created on server start, safe to run every boot.
   Also creates the old Graduations table if it is missing: nothing used to create it,
   so a new school's Graduation page and "Promote years" both failed on it. */
async function ensureGraduationSchema(pool) {
  const run = (q) => pool.request().query(q);
  try {
    await run(`
      IF OBJECT_ID(N'Graduations', N'U') IS NULL
      CREATE TABLE Graduations (
        id INT IDENTITY(1,1) PRIMARY KEY,
        studentId INT NOT NULL,
        name NVARCHAR(200) NULL,
        admissionNo NVARCHAR(100) NULL,
        studentClass NVARCHAR(100) NULL,
        graduationYear INT NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);
    await run(`
      IF OBJECT_ID(N'grad_ceremonies', N'U') IS NULL
      CREATE TABLE grad_ceremonies (
        id INT IDENTITY(1,1) PRIMARY KEY,
        name NVARCHAR(150) NOT NULL,
        graduation_year INT NOT NULL,
        ceremony_date DATE NULL,
        venue NVARCHAR(200) NULL,
        status NVARCHAR(20) NOT NULL DEFAULT 'draft',
        rules_json NVARCHAR(MAX) NULL,
        marks_exam_id INT NULL,
        tentative_published_at DATETIME NULL,
        final_published_at DATETIME NULL,
        completed_at DATETIME NULL,
        created_by NVARCHAR(120) NULL,
        created_at DATETIME NOT NULL DEFAULT GETDATE(),
        updated_at DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);
    await run(`
      IF OBJECT_ID(N'grad_candidates', N'U') IS NULL
      CREATE TABLE grad_candidates (
        id INT IDENTITY(1,1) PRIMARY KEY,
        ceremony_id INT NOT NULL,
        student_id INT NOT NULL,
        added_manually BIT NOT NULL DEFAULT 0,
        decision NVARCHAR(10) NOT NULL DEFAULT 'auto',
        decision_reason NVARCHAR(400) NULL,
        clear_library BIT NOT NULL DEFAULT 0,
        clear_property BIT NOT NULL DEFAULT 0,
        clear_deposit BIT NOT NULL DEFAULT 0,
        hold BIT NOT NULL DEFAULT 0,
        hold_reason NVARCHAR(400) NULL,
        on_tentative BIT NOT NULL DEFAULT 0,
        on_final BIT NOT NULL DEFAULT 0,
        snapshot_json NVARCHAR(MAX) NULL,
        gown_size NVARCHAR(10) NULL,
        gown_number NVARCHAR(30) NULL,
        gown_deposit DECIMAL(12,2) NULL,
        gown_issued_at DATETIME NULL,
        gown_issued_by NVARCHAR(120) NULL,
        gown_returned_at DATETIME NULL,
        gown_condition NVARCHAR(120) NULL,
        gown_deposit_refunded BIT NOT NULL DEFAULT 0,
        updated_at DATETIME NOT NULL DEFAULT GETDATE(),
        updated_by NVARCHAR(120) NULL
      )
    `);
    await run(`
      IF OBJECT_ID(N'grad_candidates', N'U') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE OBJECT_SCHEMA_NAME(object_id) = SCHEMA_NAME() AND name = N'UX_grad_candidates' AND object_id = OBJECT_ID(N'grad_candidates'))
      CREATE UNIQUE INDEX UX_grad_candidates ON grad_candidates (ceremony_id, student_id)
    `);
    await run(`
      IF OBJECT_ID(N'grad_events', N'U') IS NULL
      CREATE TABLE grad_events (
        id INT IDENTITY(1,1) PRIMARY KEY,
        ceremony_id INT NOT NULL,
        student_id INT NULL,
        action NVARCHAR(40) NOT NULL,
        detail NVARCHAR(400) NULL,
        by_name NVARCHAR(120) NULL,
        at DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);
    await run(`
      IF OBJECT_ID(N'grad_events', N'U') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE OBJECT_SCHEMA_NAME(object_id) = SCHEMA_NAME() AND name = N'IX_grad_events_ceremony' AND object_id = OBJECT_ID(N'grad_events'))
      CREATE INDEX IX_grad_events_ceremony ON grad_events (ceremony_id, at)
    `);
  } catch (err) {
    console.error("⚠️  Graduation schema ensure failed:", err.message);
  }
}

module.exports = { ensureGraduationSchema };
