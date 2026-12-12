/* =========================================================================
   UPDATE 79: A TEACHER'S OWN STUDENTS
   GET /api/teacher/my-students  (teachers only; never cached across users)
   -> { students: [{ ...register record, subjects: ["Mathematics", ...], class_teacher: bool }], classes, subjects, message }
   A teacher sees only:
     • the students of every class they teach a subject in (TeacherSubjects, filled by the admin), with the
       subject(s) they teach that class, and
     • every student of the class they are the class teacher of (ClassTeachers), marked "Class teacher".
   Students are linked to classes by name, the same way as everywhere else (Students.studentClass = Classes.name,
   trimmed, any case). Secrets are stripped like /api/students.
========================================================================= */
const express = require("express");
const sql = require("mssql");
const { stripSecrets } = require("../utils/peopleLists");

const toInt = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : null; };
const key = (v) => String(v || "").trim().toUpperCase();

/* Pure: joins the teacher's (class, subject) pairs and class-teacher classes onto the class's students. */
function buildMyStudents(students, pairs, ctClasses) {
  const subjectsByClass = new Map();
  for (const p of pairs || []) {
    const k = key(p.class_name);
    if (!k) continue;
    if (!subjectsByClass.has(k)) subjectsByClass.set(k, new Set());
    if (p.subject) subjectsByClass.get(k).add(String(p.subject).trim());
  }
  const ct = new Set((ctClasses || []).map(key).filter(Boolean));
  const out = [];
  for (const s of students || []) {
    const k = key(s.studentClass);
    const subj = subjectsByClass.get(k);
    const isCt = ct.has(k);
    if (!subj && !isCt) continue;
    out.push({ ...s, subjects: subj ? [...subj].sort((a, b) => a.localeCompare(b)) : [], class_teacher: isCt });
  }
  return out.sort((a, b) => String(a.studentClass || "").localeCompare(String(b.studentClass || "")) || String(a.name || "").localeCompare(String(b.name || "")));
}

function teacherMyStudentsRouter(deps = {}) {
  const router = express.Router();
  const protect = deps.protect || require("../middleware/authMiddleware").protect;

  router.get("/my-students", protect, async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    if (String(req.user?.role || "").toLowerCase() !== "teacher") return res.status(403).json({ message: "Teachers only." });
    const tid = toInt(req.user.id);
    if (!tid) return res.status(400).json({ message: "Unknown teacher." });
    try {
      const pool = req.pool;
      const pairs = (await pool.request().input("t", sql.Int, tid).query(`
        SELECT DISTINCT c.name AS class_name, s.name AS subject
        FROM TeacherSubjects ts JOIN Subjects s ON s.id = ts.subject_id JOIN Classes c ON c.id = ts.class_id
        WHERE ts.teacher_id = @t`)).recordset || [];
      let ctClasses = [];
      try {
        ctClasses = ((await pool.request().input("t", sql.Int, tid)
          .query(`SELECT DISTINCT className FROM ClassTeachers WHERE teacherId = @t AND className IS NOT NULL`)).recordset || []).map((r) => r.className);
      } catch { ctClasses = []; } // a school without the class teachers list yet
      const classKeys = [...new Set([...pairs.map((p) => key(p.class_name)), ...ctClasses.map(key)].filter(Boolean))];
      if (!classKeys.length) {
        return res.json({ students: [], classes: [], subjects: [], message: "Ask the admin to assign you your subjects and classes." });
      }
      const rows = (await pool.request().input("classes", sql.NVarChar(sql.MAX), JSON.stringify(classKeys)).query(`
        SELECT * FROM Students
        WHERE ISNULL(status, '') <> 'graduated'
          AND UPPER(LTRIM(RTRIM(studentClass))) IN (SELECT CAST(value AS NVARCHAR(200)) FROM OPENJSON(@classes))`)).recordset || [];
      const students = buildMyStudents(stripSecrets(rows), pairs, ctClasses);
      res.json({
        students,
        classes: [...new Set(students.map((s) => String(s.studentClass || "").trim()).filter(Boolean))].sort(),
        subjects: [...new Set(pairs.map((p) => String(p.subject || "").trim()).filter(Boolean))].sort(),
        class_teacher_of: ctClasses,
        message: null,
      });
    } catch (err) {
      console.error("TEACHER MY STUDENTS ERROR:", err);
      res.status(500).json({ message: "Could not load your students." });
    }
  });

  return router;
}

module.exports = teacherMyStudentsRouter;
module.exports.buildMyStudents = buildMyStudents;
