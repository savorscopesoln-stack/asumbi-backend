/* =========================================================================
   UPDATE 83: E-ASSESSMENT MARKERS (its own list)
   Who marks which subject in which class FOR E-ASSESSMENTS ONLY. The E-Assessments "Assign teacher" screen
   saves here. This list also decides which subjects and classes a teacher may set an e-assessment for.
   It is NOT "Who teaches what" (TeacherSubjects): the timetable, paper-and-pen marks entry, class lists,
   class teachers, ranking and reports keep reading TeacherSubjects and never read this table.
   The list starts empty. The admin can fill it by hand or press "Copy from Who teaches what" and then edit it.
========================================================================= */
const sql = require("mssql");

const TABLE = "e_assessment_markers";

async function ensureTable(pool) {
  await pool.request().query(`
    IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_markers' AND xtype='U')
    CREATE TABLE e_assessment_markers (
      id INT IDENTITY(1,1) PRIMARY KEY,
      teacher_id INT NOT NULL,
      subject_id INT NOT NULL,
      class_id INT NOT NULL,
      created_by INT NULL,
      created_at DATETIME NOT NULL DEFAULT GETDATE()
    )`);
  await pool.request().query(`
    IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_markers' AND xtype='U')
    AND NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'UX_ea_markers_tsc' AND object_id = Object_ID(N'e_assessment_markers'))
    CREATE UNIQUE INDEX UX_ea_markers_tsc ON e_assessment_markers (teacher_id, subject_id, class_id)`);
}

/* Copy every Who-teaches-what row that is not on the e-assessment list yet. Returns the rows added. */
async function copyFromTeaching(pool, { teacherIds = null } = {}) {
  const ids = Array.isArray(teacherIds) ? teacherIds.map(Number).filter((n) => Number.isInteger(n) && n > 0) : null;
  const r = await pool.request().query(`
    INSERT INTO e_assessment_markers (teacher_id, subject_id, class_id)
    OUTPUT inserted.id, inserted.teacher_id, inserted.subject_id, inserted.class_id
    SELECT DISTINCT ts.teacher_id, ts.subject_id, ts.class_id
    FROM TeacherSubjects ts
    INNER JOIN Teachers t ON t.id = ts.teacher_id
    INNER JOIN Subjects s ON s.id = ts.subject_id
    INNER JOIN Classes c ON c.id = ts.class_id
    WHERE ${ids && ids.length ? `ts.teacher_id IN (${ids.join(",")}) AND ` : ""}
      NOT EXISTS (SELECT 1 FROM e_assessment_markers m WHERE m.teacher_id = ts.teacher_id AND m.subject_id = ts.subject_id AND m.class_id = ts.class_id)`);
  return r.recordset || [];
}

/* The subjects and classes one teacher marks / may set e-assessments for, with names. */
async function pairsFor(pool, teacherId) {
  const r = await pool.request().input("t", sql.Int, Number(teacherId) || 0).query(`
    SELECT DISTINCT m.subject_id, s.name AS subject, m.class_id, c.name AS class_name
    FROM e_assessment_markers m JOIN Subjects s ON s.id = m.subject_id JOIN Classes c ON c.id = m.class_id
    WHERE m.teacher_id = @t
    ORDER BY c.name, s.name`);
  return r.recordset || [];
}

module.exports = { TABLE, ensureTable, copyFromTeaching, pairsFor };
