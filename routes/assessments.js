const express = require("express");
const router = express.Router();
const { authorize } = require("../middleware/authMiddleware");

// Writes (create / edit / delete / marks) are staff-only. Mounted behind protect in server.js, which
// only proves the caller is signed in, so without this a student account could change or delete
// assessments and their marks. Reads stay open to every signed-in role, as before.
const staffOnly = authorize("teacher", "admin", "sub_admin", "sub_admin_2", "module_admin");
// D15: editing or deleting an assessment (and with it all its marks) is for admins only.
const adminOnlyEdit = authorize("admin");
// Text values are always bound as parameters (never pasted into the SQL).
const txt = (v, fallback = "") => (v === undefined || v === null ? fallback : String(v));
const dateOrNull = (v) => (v ? String(v) : null);

/* =========================================================
   SAFE INT
========================================================= */
const toInt = (v) => {
  const n = parseInt(v);
  return isNaN(n) ? null : n;
};

/* =========================================================
   GET ALL ASSESSMENTS
========================================================= */
router.get("/", async (req, res) => {
  try {
    const pool = req.pool;

    const result = await pool.request().query(`
      SELECT * FROM Assessments
      ORDER BY id DESC
    `);

    res.json(result.recordset || []);
  } catch (err) {
    console.log(err);
    res.status(500).json([]);
  }
});

/* =========================================================
   GET SINGLE ASSESSMENT
========================================================= */
router.get("/:id", async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);

    const result = await pool.request().query(`
      SELECT * FROM Assessments WHERE id = ${id}
    `);

    res.json(result.recordset[0] || null);
  } catch (err) {
    console.log(err);
    res.status(500).json(null);
  }
});

/* =========================================================
   GET SUBJECTS FOR ASSESSMENT (FIXED)
========================================================= */
router.get("/:id/subjects", async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);

    const result = await pool.request().query(`
      SELECT s.id, s.name
      FROM AssessmentSubjects ast
      JOIN Subjects s ON ast.subjectId = s.id
      WHERE ast.assessmentId = ${id}
    `);

    res.json(result.recordset || []);
  } catch (err) {
    console.log(err);
    res.status(500).json([]);
  }
});

/* =========================================================
   GET CLASSES
========================================================= */
router.get("/:id/classes", async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);

    const result = await pool.request().query(`
      SELECT DISTINCT s.studentClass
      FROM AssessmentStudents ast
      JOIN Students s ON ast.studentId = s.id
      WHERE ast.assessmentId = ${id}
    `);

    res.json(result.recordset || []);
  } catch (err) {
    console.log(err);
    res.status(500).json([]);
  }
});
/* =========================================================
   CREATE ASSESSMENT (FIXED SUBJECTS)
========================================================= */
router.post("/", staffOnly, async (req, res) => {
  try {
    const pool = req.pool;
    const a = req.body;

    // examScope labels whether this is a combined, multi-subject event
    // ('main' — an Endterm/Midterm series) or a single-subject one-off
    // ('subject' — a CAT/assignment). Respect an explicit value from the
    // caller; otherwise fall back to the same heuristic the schema
    // backfill uses — more than one subject attached means it's almost
    // certainly a paper series. Whitelisted, not interpolated raw, since
    // it goes straight into the VALUES list below.
    const examScope = a.examScope === "main" || a.examScope === "subject"
      ? a.examScope
      : (Array.isArray(a.subjects) && a.subjects.length > 1 ? "main" : "subject");

    const result = await pool.request()
      .input("name", txt(a.name))
      .input("assessmentType", txt(a.assessmentType || "Exam"))
      .input("targetClass", txt(a.targetClass || ""))
      .input("term", txt(a.term || ""))
      .input("year", txt(a.year || ""))
      .input("totalMarks", Number(a.totalMarks || 100) || 100)
      .input("startDate", dateOrNull(a.startDate))
      .input("endDate", dateOrNull(a.endDate))
      .input("examScope", examScope)
      .query(`
      INSERT INTO Assessments
      (name, assessmentType, targetClass, term, year, totalMarks, startDate, endDate, status, examScope)
      OUTPUT INSERTED.id
      VALUES
      (@name, @assessmentType, @targetClass, @term, @year, @totalMarks, @startDate, @endDate, 'Active', @examScope)
    `);

    const assessmentId = result.recordset[0].id;

    /* ================= SAVE SUBJECTS (FIX HERE) ================= */
    if (Array.isArray(a.subjects) && a.subjects.length > 0) {
      for (const subjectId of a.subjects) {
        const sid = toInt(subjectId);
        if (!sid) continue;

        await pool.request()
          .input("assessmentId", assessmentId)
          .input("subjectId", sid)
          .query(`
            INSERT INTO AssessmentSubjects (assessmentId, subjectId)
            VALUES (@assessmentId, @subjectId)
          `);
      }
    }

    /* ================= SAVE STUDENTS ================= */
    if (Array.isArray(a.students)) {
      for (const studentId of a.students) {
        const sid = toInt(studentId);
        if (!sid) continue;

        await pool.request()
          .input("assessmentId", assessmentId)
          .input("studentId", sid)
          .query(`
            INSERT INTO AssessmentStudents (assessmentId, studentId)
            VALUES (@assessmentId, @studentId)
          `);
      }
    }

    res.json({ id: assessmentId });

  } catch (err) {
    console.log(err);
    res.status(500).json({ message: "Create failed" });
  }
});
/* =========================================================
   UPDATE ASSESSMENT (FIXED)
========================================================= */
router.put("/:id", adminOnlyEdit, async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    const a = req.body;

    if (!id) return res.status(400).json({ message: "Invalid assessment id" });
    await pool.request()
      .input("id", id)
      .input("name", txt(a.name))
      .input("assessmentType", txt(a.assessmentType))
      .input("targetClass", txt(a.targetClass))
      .input("term", txt(a.term))
      .input("year", txt(a.year))
      .input("totalMarks", Number.isFinite(Number(a.totalMarks)) ? Number(a.totalMarks) : 100)
      .input("startDate", dateOrNull(a.startDate))
      .input("endDate", dateOrNull(a.endDate))
      .query(`
      UPDATE Assessments
      SET
        name = @name,
        assessmentType = @assessmentType,
        targetClass = @targetClass,
        term = @term,
        year = @year,
        totalMarks = @totalMarks,
        startDate = @startDate,
        endDate = @endDate
      WHERE id = @id
    `);

    /* RESET SUBJECTS */
await pool.request().query(`
  DELETE FROM AssessmentSubjects WHERE assessmentId=${id}
`);

if (Array.isArray(a.subjects)) {
  for (const subjectId of a.subjects) {
    const sid = toInt(subjectId);
    if (!sid) continue;

    await pool.request()
      .input("assessmentId", id)
      .input("subjectId", sid)
      .query(`
        INSERT INTO AssessmentSubjects (assessmentId, subjectId)
        VALUES (@assessmentId, @subjectId)
      `);
  }
}

    /* RESET STUDENTS */
    await pool.request().query(`
      DELETE FROM AssessmentStudents WHERE assessmentId=${id}
    `);

    if (Array.isArray(a.students)) {
      for (const studentId of a.students) {
        const sid = toInt(studentId);
        if (!sid) continue;

        await pool.request().query(`
          INSERT INTO AssessmentStudents (assessmentId, studentId)
          VALUES (${id}, ${sid})
        `);
      }
    }

    res.json({ message: "Updated" });

  } catch (err) {
    console.log(err);
    res.status(500).json({ message: "Update failed" });
  }
});

/* =========================================================
   DELETE ASSESSMENT
========================================================= */
router.delete("/:id", adminOnlyEdit, async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid assessment id" });

    await pool.request().query(`DELETE FROM AssessmentSubjects WHERE assessmentId=${id}`);
    await pool.request().query(`DELETE FROM AssessmentStudents WHERE assessmentId=${id}`);
    await pool.request().query(`DELETE FROM Marks WHERE assessmentId=${id}`);
    await pool.request().query(`DELETE FROM Assessments WHERE id=${id}`);

    res.json({ message: "Deleted" });

  } catch (err) {
    console.log(err);
    res.status(500).json({ message: "Delete failed" });
  }
});

module.exports = router;