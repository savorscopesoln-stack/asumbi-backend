/* =========================================================================
   PAPER-AND-PEN MARKS ENTRY  (/api/paper-marks) — see utils/paperExam.js

     GET  /exams                                     paper-and-pen main exams with the papers and
                                                     classes this user may enter marks for
     GET  /papers/:sessionId/classes/:classId        the class list with the marks entered so far
     PUT  /papers/:sessionId/classes/:classId        save marks  { marks: [{ studentId, score }] }
     GET  /exams/:id/marks                           released marks of one main exam (teacher dashboard)

   Teachers see only the papers of the subjects they teach, in the classes they teach them
   (TeacherSubjects). A saved mark is 'marked'; the admin releases it through the normal release
   protocol, after which it is locked here. After a paper's marks date only an admin can save.
========================================================================= */
const express = require("express");
const { requireRecentAuth, MARKS_WINDOW_S } = require("../utils/sessionToken"); // update 8: confirm it's you before saving marks
const sql = require("mssql");
const router = express.Router();
const { protect, authorize } = require("../middleware/authMiddleware");
const { logExamAudit } = require("../utils/examAuditLog");
const P = require("../utils/paperExam");

router.use(protect, authorize("teacher", ...P.ADMIN_ROLES));

const toInt = (v) => { const n = parseInt(v, 10); return Number.isNaN(n) ? null : n; };
const fail = (res, where, err, message) => { console.error(`PAPER MARKS ${where} ERROR:`, err); res.status(500).json({ message }); };
const OPEN_EXAM = `ISNULL(me.status, 'draft') NOT IN ('archived', 'cancelled') AND LOWER(ISNULL(me.delivery_mode, 'online')) = 'paper'`;

/* TeacherSubjects for one teacher (or for everyone, for an admin), with names. */
async function assignmentsFor(pool, user) {
  const admin = P.isAdminRole(user.role);
  const r = pool.request();
  if (!admin) r.input("t", sql.Int, toInt(user.id));
  try {
    const q = await r.query(`
      SELECT ts.teacher_id, ts.class_id, s.name AS subject, c.name AS className
      FROM TeacherSubjects ts
      JOIN Subjects s ON s.id = ts.subject_id
      JOIN Classes c ON c.id = ts.class_id
      ${admin ? "" : "WHERE ts.teacher_id = @t"}`);
    return q.recordset;
  } catch (err) {
    if (/Invalid object name/i.test(String(err.message))) return [];
    throw err;
  }
}

/* The classes this user may enter marks for on one paper. An admin also gets the paper's own class,
   or every class when no teacher is assigned to the subject. */
async function classesFor(pool, user, session, assignments) {
  const list = P.classesForPaper(session, assignments);
  if (!P.isAdminRole(user.role)) return list;
  if (session.class_id && !list.some((c) => c.classId === Number(session.class_id))) {
    const c = await pool.request().input("id", sql.Int, session.class_id).query(`SELECT id, name FROM Classes WHERE id = @id`);
    if (c.recordset[0]) list.push({ classId: c.recordset[0].id, className: c.recordset[0].name });
  }
  if (!list.length && !session.class_id) {
    const c = await pool.request().query(`SELECT id, name FROM Classes ORDER BY name`);
    c.recordset.forEach((x) => list.push({ classId: x.id, className: x.name }));
  }
  return list;
}

/* The students who sit a paper in one class: the class list, narrowed to the exam's candidates when
   the exam has a candidate list (student_exam_entitlements). Active students only. */
async function rosterFor(pool, examId, className) {
  const r = await pool.request().input("cls", sql.NVarChar, className).input("exam", sql.Int, examId).query(`
    SELECT st.id, st.name, st.admissionNo
    FROM Students st
    WHERE st.studentClass = @cls
      AND (st.status IS NULL OR LTRIM(RTRIM(st.status)) = '' OR LOWER(st.status) = 'active')
      AND (NOT EXISTS (SELECT 1 FROM student_exam_entitlements e0 WHERE e0.main_examination_id = @exam AND e0.status <> 'released')
           OR EXISTS (SELECT 1 FROM student_exam_entitlements e1 WHERE e1.main_examination_id = @exam AND e1.student_id = st.id AND e1.status <> 'released'))
    ORDER BY st.name`);
  return r.recordset;
}

async function loadPaper(pool, sessionId) {
  const r = await pool.request().input("id", sql.Int, sessionId).query(`
    SELECT ess.*, me.name AS exam_name, me.status AS exam_status, me.delivery_mode, me.cohort_year, ea.delivery AS assessment_delivery
    FROM exam_subject_sessions ess JOIN main_examinations me ON me.id = ess.main_examination_id
    LEFT JOIN e_assessments ea ON ea.id = ess.e_assessment_id
    WHERE ess.id = @id`);
  return r.recordset[0] || null;
}

const paperOut = (s) => ({
  sessionId: s.id, subject: s.subject, paperLabel: s.paper_label || "", name: P.paperName(s),
  examDate: s.exam_date || s.start_time || null, maxMarks: Number(s.max_marks) > 0 ? Number(s.max_marks) : 100,
  marksDue: s.marks_due || null, duePassed: P.marksDuePassed(s.marks_due),
});

/* ---------------- GET /exams ---------------- */
router.get("/exams", async (req, res) => {
  try {
    const pool = req.pool;
    res.set("Cache-Control", "no-store");
    const exams = (await pool.request().query(`
      SELECT me.id, me.name, me.term, me.academic_year, me.status, me.start_date, me.end_date
      FROM main_examinations me WHERE ${OPEN_EXAM}
      ORDER BY me.start_date DESC, me.id DESC`)).recordset;
    if (!exams.length) return res.json({ exams: [] });
    for (const e of exams) await P.ensurePaperAssessmentsForExam(pool, e.id, req.user && req.user.id); // papers added before the switch
    const assignments = await assignmentsFor(pool, req.user);
    const out = [];
    for (const e of exams) {
      const sessions = (await pool.request().input("id", sql.Int, e.id)
        .query(`SELECT ess.*, ea.delivery AS assessment_delivery FROM exam_subject_sessions ess
                LEFT JOIN e_assessments ea ON ea.id = ess.e_assessment_id
                WHERE ess.main_examination_id = @id ORDER BY ess.exam_date, ess.start_time, ess.subject, ess.id`)).recordset
        // a paper that uses an online assessment is marked online, not here
        .filter((s) => !s.e_assessment_id || s.assessment_delivery === "paper");
      const ids = sessions.map((s) => s.e_assessment_id).filter(Boolean);
      // marks entered so far, per paper and class
      const counts = new Map();
      if (ids.length) {
        const q = pool.request();
        const ph = ids.map((v, i) => { q.input(`a${i}`, sql.Int, v); return `@a${i}`; });
        const rows = (await q.query(`
          SELECT x.e_assessment_id AS aid, st.studentClass AS cls, x.status
          FROM e_assessment_submissions x JOIN Students st ON st.id = x.student_id
          WHERE x.e_assessment_id IN (${ph.join(",")}) AND x.score IS NOT NULL`)).recordset;
        for (const r of rows) {
          const k = `${r.aid}|${r.cls}`;
          const c = counts.get(k) || { entered: 0, released: 0 };
          c.entered++; if (r.status === "released") c.released++;
          counts.set(k, c);
        }
      }
      const papers = [];
      for (const s of sessions) {
        const classes = await classesFor(pool, req.user, s, assignments);
        if (!classes.length) continue;
        papers.push({
          ...paperOut(s),
          classes: classes.map((c) => ({ ...c, ...(counts.get(`${s.e_assessment_id}|${c.className}`) || { entered: 0, released: 0 }) })),
        });
      }
      if (papers.length || P.isAdminRole(req.user.role)) out.push({ id: e.id, name: e.name, term: e.term, academicYear: e.academic_year, status: e.status, startDate: e.start_date, endDate: e.end_date, papers });
    }
    res.json({ exams: out, admin: P.isAdminRole(req.user.role) });
  } catch (err) { fail(res, "EXAMS", err, "Could not load the paper-and-pen exams"); }
});

/* Loads a paper + class and checks this user may work on it. Sends the error and returns null when not. */
async function openPaper(req, res) {
  const pool = req.pool;
  const sessionId = toInt(req.params.sessionId);
  const classId = toInt(req.params.classId);
  if (!sessionId || !classId) { res.status(400).json({ message: "Choose a paper and a class." }); return null; }
  const s = await loadPaper(pool, sessionId);
  if (!s || !P.isPaperExam(s) || ["archived", "cancelled"].includes(s.exam_status)) { res.status(404).json({ message: "This paper is not part of an open paper-and-pen exam." }); return null; }
  if (s.e_assessment_id && s.assessment_delivery !== "paper") { res.status(409).json({ message: "This paper is written online: its marks come from online marking, not from here." }); return null; }
  const classes = await classesFor(pool, req.user, s, await assignmentsFor(pool, req.user));
  const cls = classes.find((c) => c.classId === classId);
  if (!cls) { res.status(403).json({ message: `You are not set to teach ${s.subject} in this class. Ask the office to add it to your teaching assignments.` }); return null; }
  const aid = s.e_assessment_id || await P.ensurePaperAssessment(pool, { name: s.exam_name, cohort_year: s.cohort_year }, s, req.user && req.user.id);
  return { pool, s, cls, aid, admin: P.isAdminRole(req.user.role) };
}

/* ---------------- GET /papers/:sessionId/classes/:classId ---------------- */
router.get("/papers/:sessionId/classes/:classId", async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    const ctx = await openPaper(req, res);
    if (!ctx) return;
    const { pool, s, cls, aid, admin } = ctx;
    const roster = await rosterFor(pool, s.main_examination_id, cls.className);
    const subs = (await pool.request().input("aid", sql.Int, aid)
      .query(`SELECT student_id, score, status FROM e_assessment_submissions WHERE e_assessment_id = @aid`)).recordset;
    const byStudent = new Map(subs.map((x) => [Number(x.student_id), x]));
    const paper = paperOut(s);
    res.json({
      exam: { id: s.main_examination_id, name: s.exam_name },
      paper, classId: cls.classId, className: cls.className,
      canSave: admin || !paper.duePassed,
      students: roster.map((st) => {
        const x = byStudent.get(Number(st.id));
        return { id: st.id, name: st.name, admissionNo: st.admissionNo || "", score: x && x.score != null ? Number(x.score) : null, released: !!x && x.status === "released" };
      }),
    });
  } catch (err) { fail(res, "CLASS", err, "Could not load the class list"); }
});

/* ---------------- PUT /papers/:sessionId/classes/:classId ---------------- */
router.put("/papers/:sessionId/classes/:classId", requireRecentAuth("marks", { within: MARKS_WINDOW_S }), async (req, res) => {
  try {
    const ctx = await openPaper(req, res);
    if (!ctx) return;
    const { pool, s, cls, aid, admin } = ctx;
    const paper = paperOut(s);
    if (paper.duePassed && !admin) return res.status(409).json({ message: "The date for entering marks for this paper has passed. Ask the office to move it if you still need to make changes." });
    const marks = Array.isArray(req.body && req.body.marks) ? req.body.marks : null;
    if (!marks) return res.status(400).json({ message: "Send the marks to save." });
    const roster = new Set((await rosterFor(pool, s.main_examination_id, cls.className)).map((x) => Number(x.id)));
    const errors = [];
    const clean = [];
    for (const m of marks) {
      const sid = toInt(m && m.studentId);
      if (!sid || !roster.has(sid)) { errors.push({ studentId: sid, message: "not in this class list" }); continue; }
      try { clean.push({ sid, score: P.cleanScore(m.score, paper.maxMarks) }); }
      catch (e) { errors.push({ studentId: sid, message: e.message }); }
    }
    if (errors.length) return res.status(400).json({ message: `Some marks could not be saved: ${errors.length} need correcting (each must be from 0 to ${paper.maxMarks}).`, errors });

    const existing = new Map((await pool.request().input("aid", sql.Int, aid)
      .query(`SELECT id, student_id, score, status FROM e_assessment_submissions WHERE e_assessment_id = @aid`)).recordset.map((x) => [Number(x.student_id), x]));
    let saved = 0, cleared = 0, locked = 0;
    for (const { sid, score } of clean) {
      const x = existing.get(sid);
      if (x && x.status === "released") { if (score !== (x.score == null ? null : Number(x.score))) locked++; continue; }
      if (score === null) {
        if (x) { await pool.request().input("id", sql.Int, x.id).query(`DELETE FROM e_assessment_submissions WHERE id = @id AND status <> 'released'`); cleared++; }
        continue;
      }
      if (x) {
        if (x.score != null && Number(x.score) === score && x.status === "marked") continue;
        await pool.request().input("id", sql.Int, x.id).input("score", sql.Decimal(9, 2), score).input("by", sql.Int, toInt(req.user.id))
          .query(`UPDATE e_assessment_submissions SET score = @score, status = 'marked', entered_by = @by WHERE id = @id AND status <> 'released'`);
      } else {
        await pool.request().input("aid", sql.Int, aid).input("sid", sql.Int, sid).input("score", sql.Decimal(9, 2), score).input("by", sql.Int, toInt(req.user.id))
          .query(`INSERT INTO e_assessment_submissions (e_assessment_id, student_id, submitted_at, status, score, entered_by)
                  VALUES (@aid, @sid, GETDATE(), 'marked', @score, @by)`);
      }
      saved++;
    }
    await logExamAudit(pool, {
      mainExaminationId: s.main_examination_id, examSubjectSessionId: s.id, action: "paper_marks_entered",
      actorId: req.user?.id, actorRole: req.user?.role, details: { classId: cls.classId, className: cls.className, saved, cleared, locked },
    });
    const parts = [`${saved} mark${saved === 1 ? "" : "s"} saved`];
    if (cleared) parts.push(`${cleared} cleared`);
    if (locked) parts.push(`${locked} not changed because ${locked === 1 ? "it was" : "they were"} already released`);
    res.json({ ok: true, saved, cleared, locked, message: `${parts.join(", ")}. The office releases them to students.` });
  } catch (err) { fail(res, "SAVE", err, "Could not save the marks"); }
});

/* ---------------- GET /exams/:id/marks — released marks of a main exam (online or paper) ----------------
   Same rows as /api/marks/:assessmentId ({ studentId, subjectId, score, percentage, grade }) but for every
   paper of the exam, so the teacher dashboard can show a main exam. Released marks only (the Marks table). */
router.get("/exams/:id/marks", async (req, res) => {
  try {
    const id = toInt(req.params.id);
    if (!id) return res.json([]);
    res.set("Cache-Control", "no-store");
    const r = await req.pool.request().input("id", sql.Int, id).query(`
      SELECT m.studentId, m.subjectId, m.score, m.percentage, m.grade
      FROM Marks m
      JOIN Assessments a ON a.id = m.assessmentId AND a.sourceSystem = 'e_assessment'
      WHERE a.sourceRefId IN (SELECT ess.e_assessment_id FROM exam_subject_sessions ess
                              WHERE ess.main_examination_id = @id AND ess.e_assessment_id IS NOT NULL)`);
    res.json(r.recordset || []);
  } catch (err) { fail(res, "EXAM MARKS", err, "Could not load the marks"); }
});

/* ---------------- GET /main-exams — every main exam a teacher may look at (dashboard picker) ---------------- */
router.get("/main-exams", async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    const r = await req.pool.request().query(`
      SELECT id, name, term, academic_year, status, ISNULL(delivery_mode, 'online') AS delivery_mode
      FROM main_examinations WHERE ISNULL(status, 'draft') NOT IN ('cancelled')
      ORDER BY start_date DESC, id DESC`);
    res.json({ exams: r.recordset });
  } catch (err) { fail(res, "MAIN EXAMS", err, "Could not load the main examinations"); }
});

module.exports = router;
module.exports._test = { rosterFor, classesFor, paperOut };
