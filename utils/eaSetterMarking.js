/* =========================================================================
   UPDATE 83: THE TEACHER WHO SET AN E-ASSESSMENT MARKS IT
   Once the admin approves a teacher's e-assessment, every script of it is allocated to that teacher
   (e_assessment_submission_assignments), with no allocation from the admin. This covers the scripts that
   are already in at approval and the ones that come in later (online, offline sync, resits).
   • Only assessments a TEACHER created count (e_assessments.created_by_role = 'teacher'). An admin's
     assessment stores the admin's user id in teacher_id, and that id can equal a teacher's id.
   • Each script is handed over once (e_assessment_submissions.setter_assigned_at). If the admin later
     retrieves it or gives it to someone else, it is not pulled back to the setter.
   • A script already allocated to someone is left alone. Answers split to other teachers by question
     stay with those teachers; the setter gets the rest.
   • Paper-and-pen records (delivery = 'paper') are never touched.
========================================================================= */
const sql = require("mssql");

async function ensureColumns(pool) {
  await pool.request().query(`
    IF OBJECT_ID(N'e_assessments', N'U') IS NOT NULL
      AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'created_by_role' AND Object_ID = Object_ID(N'e_assessments'))
    BEGIN
      ALTER TABLE e_assessments ADD created_by_role NVARCHAR(20) NULL;
      -- Older assessments: a teacher made it when its owner is a teacher and NOT also an admin user id.
      -- When both tables have that id we cannot tell, so it stays NULL (no automatic marking).
      IF OBJECT_ID(N'Teachers', N'U') IS NOT NULL
        EXEC(N'UPDATE ea SET created_by_role = ''teacher'' FROM e_assessments ea
               WHERE ea.teacher_id IS NOT NULL AND ISNULL(ea.delivery, ''online'') <> ''paper''
                 AND EXISTS (SELECT 1 FROM Teachers t WHERE t.id = ea.teacher_id)
                 AND (OBJECT_ID(N''Users'', N''U'') IS NULL OR NOT EXISTS (SELECT 1 FROM Users u WHERE u.id = ea.teacher_id))');
    END`);
  await pool.request().query(`
    IF OBJECT_ID(N'e_assessment_submissions', N'U') IS NOT NULL
      AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'setter_assigned_at' AND Object_ID = Object_ID(N'e_assessment_submissions'))
    ALTER TABLE e_assessment_submissions ADD setter_assigned_at DATETIME NULL`);
}

/* Who created the assessment: 'teacher' for the teacher portal, otherwise the staff role. */
const roleOfCreator = (user) => {
  const r = String((user && user.role) || "").toLowerCase().trim();
  return r === "teacher" ? "teacher" : (r || "admin").slice(0, 20);
};

const ELIGIBLE = `
  ea.created_by_role = 'teacher' AND ea.status = 'approved' AND ea.teacher_id IS NOT NULL
  AND ISNULL(ea.delivery, 'online') <> 'paper'
  AND s.setter_assigned_at IS NULL
  AND (@aid IS NULL OR ea.id = @aid)
  AND (@tid IS NULL OR ea.teacher_id = @tid)
  AND (@sid IS NULL OR s.id = @sid)`;

/* The SQL, exported for tests. One statement each: allocate, then mark as handed over. */
const ALLOCATE_SQL = `
  INSERT INTO e_assessment_submission_assignments (submission_id, teacher_id, assigned_at)
  OUTPUT inserted.submission_id, inserted.teacher_id
  SELECT s.id, ea.teacher_id, GETDATE()
  FROM e_assessments ea
  INNER JOIN e_assessment_submissions s ON s.e_assessment_id = ea.id
  WHERE ${ELIGIBLE}
    AND EXISTS (SELECT 1 FROM Teachers t WHERE t.id = ea.teacher_id)
    AND NOT EXISTS (SELECT 1 FROM e_assessment_submission_assignments x WHERE x.submission_id = s.id)`;
const MARK_SQL = `
  UPDATE s SET setter_assigned_at = GETDATE()
  FROM e_assessment_submissions s
  INNER JOIN e_assessments ea ON ea.id = s.e_assessment_id
  WHERE ${ELIGIBLE}`;

/* Hand the scripts to their setter. Scope with assessmentId, teacherId and/or submissionId (all optional).
   Never throws: a failure here must not break a submit, an approval or a list. -> { allocated } */
async function allocateToSetter(pool, { assessmentId = null, teacherId = null, submissionId = null } = {}) {
  const req = () => pool.request()
    .input("aid", sql.Int, Number(assessmentId) || null)
    .input("tid", sql.Int, Number(teacherId) || null)
    .input("sid", sql.Int, Number(submissionId) || null);
  try {
    const r = await req().query(ALLOCATE_SQL);
    await req().query(MARK_SQL);
    return { allocated: (r.recordset || []).length };
  } catch (err) {
    console.error("SETTER MARKING ALLOCATION FAILED:", err.message);
    return { allocated: 0 };
  }
}

module.exports = { ensureColumns, roleOfCreator, allocateToSetter, ALLOCATE_SQL, MARK_SQL };
