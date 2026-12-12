/* =========================================================================
   PAPER-AND-PEN MARKS ENTRY  (/api/paper-marks) — see utils/paperExam.js

     GET  /exams                                     paper-and-pen main exams with the papers and
                                                     classes this user may enter marks for
     GET  /papers/:sessionId/classes/:classId        the class list with the marks entered so far
     PUT  /papers/:sessionId/classes/:classId        save marks  { marks: [{ studentId, score }] }
     GET  /exams/:id/marks                           released marks of one main exam (teacher dashboard)
     GET  /status                                    teacher: is marks entry open for me? (menu)
     GET  /exams/:id/markers                         office: papers x classes with their marker
     PUT  /exams/:id/markers                         office: set markers { markers: [{ sessionId, classId, teacherId|null }] }
     POST /exams/:id/request                         office: { on: true|false } — ask the markers for marks

   update 70: the office picks one marker (teacher) for every paper and class and then presses
   "Request marks". A teacher sees only the papers and classes they are the marker of, only while
   the request is on and until each paper's marks date. A saved mark is 'marked'; the admin releases
   it through the normal release protocol, after which it is locked here. Admins may enter any mark.
========================================================================= */
const express = require("express");
const { requireRecentAuth, MARKS_WINDOW_S } = require("../utils/sessionToken"); // update 8: confirm it's you before saving marks
const sql = require("mssql");
const router = express.Router();
const { protect, authorize, requirePage } = require("../middleware/authMiddleware");
const { logExamAudit } = require("../utils/examAuditLog");
const P = require("../utils/paperExam");
const { withTransaction } = require("../utils/caMarks");

router.use(protect, authorize("teacher", ...P.ADMIN_ROLES));
// update 70: the marker table and the request columns (normally made at start-up by ensureSchema)
router.use((req, res, next) => { P.ensureMarkerSchema(req.pool).catch((e) => console.error("PAPER MARKERS SCHEMA:", e.message)).finally(next); });
// markers and the request are exam setup: admins, and sub-admins given the E-Assessments page (as /api/main-exams)
const examOffice = requirePage("E-Assessments");
const adminOnly = (req, res, next) => (P.isAdminRole(req.user && req.user.role) ? examOffice(req, res, next) : res.status(403).json({ message: "Only the office can do this." }));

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

/* update 70: marker rows ({ sessionId, classId, className, teacherId }) for one teacher or for some papers. */
async function markersFor(pool, { teacherId = null, sessionIds = null } = {}) {
  const r = pool.request();
  const where = [];
  if (teacherId != null) { r.input("t", sql.Int, teacherId); where.push("m.teacher_id = @t"); }
  if (sessionIds) {
    if (!sessionIds.length) return [];
    const ph = sessionIds.map((v, i) => { r.input(`s${i}`, sql.Int, v); return `@s${i}`; });
    where.push(`m.exam_subject_session_id IN (${ph.join(",")})`);
  }
  try {
    const q = await r.query(`
      SELECT m.exam_subject_session_id AS sessionId, m.class_id AS classId, c.name AS className, m.teacher_id AS teacherId, t.name AS teacherName
      FROM exam_paper_markers m
      LEFT JOIN Classes c ON c.id = m.class_id
      LEFT JOIN Teachers t ON t.id = m.teacher_id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}`);
    return q.recordset.map((x) => ({ ...x, sessionId: Number(x.sessionId), classId: Number(x.classId), teacherId: Number(x.teacherId) }));
  } catch (err) {
    if (/Invalid object name/i.test(String(err.message))) return [];
    throw err;
  }
}

async function loadPaper(pool, sessionId) {
  const r = await pool.request().input("id", sql.Int, sessionId).query(`
    SELECT ess.*, me.name AS exam_name, me.status AS exam_status, me.delivery_mode, me.cohort_year, me.marks_requested_at, ea.delivery AS assessment_delivery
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
    const admin = P.isAdminRole(req.user.role);
    // update 70: a teacher only sees exams the office has asked for marks for
    const exams = (await pool.request().query(`
      SELECT me.id, me.name, me.term, me.academic_year, me.status, me.start_date, me.end_date, me.marks_requested_at
      FROM main_examinations me WHERE ${OPEN_EXAM}${admin ? "" : " AND me.marks_requested_at IS NOT NULL"}
      ORDER BY me.start_date DESC, me.id DESC`)).recordset;
    if (!exams.length) return res.json({ exams: [], admin });
    for (const e of exams) await P.ensurePaperAssessmentsForExam(pool, e.id, req.user && req.user.id); // papers added before the switch
    const assignments = admin ? await assignmentsFor(pool, req.user) : [];
    const mine = admin ? [] : await markersFor(pool, { teacherId: toInt(req.user.id) });
    const allMarkers = admin ? await markersFor(pool) : [];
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
        let classes;
        if (admin) {
          classes = await classesFor(pool, req.user, s, assignments);
          for (const m of allMarkers.filter((x) => x.sessionId === Number(s.id))) {
            if (!classes.some((c) => c.classId === m.classId)) classes.push({ classId: m.classId, className: m.className });
          }
        } else {
          if (P.marksDuePassed(s.marks_due)) continue; // the marks date has passed: gone from the teacher's list
          classes = mine.filter((m) => m.sessionId === Number(s.id)).map((m) => ({ classId: m.classId, className: m.className }));
        }
        if (!classes.length) continue;
        papers.push({
          ...paperOut(s),
          classes: classes.map((c) => ({ ...c, ...(counts.get(`${s.e_assessment_id}|${c.className}`) || { entered: 0, released: 0 }) })),
        });
      }
      if (papers.length || admin) out.push({ id: e.id, name: e.name, term: e.term, academicYear: e.academic_year, status: e.status, startDate: e.start_date, endDate: e.end_date, marksRequestedAt: e.marks_requested_at || null, papers });
    }
    res.json({ exams: out, admin });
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
  let cls;
  if (P.isAdminRole(req.user.role)) {
    const classes = await classesFor(pool, req.user, s, await assignmentsFor(pool, req.user));
    cls = classes.find((c) => c.classId === classId);
    if (!cls) {
      // an admin may also open a class the office set a marker for
      const m = (await markersFor(pool, { sessionIds: [Number(s.id)] })).find((x) => x.classId === classId);
      if (m) cls = { classId: m.classId, className: m.className };
    }
    if (!cls) { res.status(404).json({ message: "This class does not sit this paper." }); return null; }
  } else {
    // update 70: only the marker the office chose, only while the office has asked for marks
    if (!s.marks_requested_at) { res.status(403).json({ message: "The office has not asked for marks for this exam yet." }); return null; }
    const m = (await markersFor(pool, { teacherId: toInt(req.user.id), sessionIds: [Number(s.id)] })).find((x) => x.classId === classId);
    if (!m) { res.status(403).json({ message: `You are not the marker for ${P.paperName(s)} in this class. Ask the office if this is wrong.` }); return null; }
    cls = { classId: m.classId, className: m.className };
  }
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
    // update 70: the whole class in one transaction, so a failure part-way saves nothing
    await withTransaction(pool, async (request) => {
      for (const { sid, score } of clean) {
        const x = existing.get(sid);
        if (x && x.status === "released") { if (score !== (x.score == null ? null : Number(x.score))) locked++; continue; }
        if (score === null) {
          if (x) { await request().input("id", sql.Int, x.id).query(`DELETE FROM e_assessment_submissions WHERE id = @id AND status <> 'released'`); cleared++; }
          continue;
        }
        if (x) {
          if (x.score != null && Number(x.score) === score && x.status === "marked") continue;
          await request().input("id", sql.Int, x.id).input("score", sql.Decimal(9, 2), score).input("by", sql.Int, toInt(req.user.id))
            .query(`UPDATE e_assessment_submissions SET score = @score, status = 'marked', entered_by = @by WHERE id = @id AND status <> 'released'`);
        } else {
          await request().input("aid", sql.Int, aid).input("sid", sql.Int, sid).input("score", sql.Decimal(9, 2), score).input("by", sql.Int, toInt(req.user.id))
            .query(`INSERT INTO e_assessment_submissions (e_assessment_id, student_id, submitted_at, status, score, entered_by)
                    VALUES (@aid, @sid, GETDATE(), 'marked', @score, @by)`);
        }
        saved++;
      }
    });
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

/* ---------------- GET /status — teacher: is marks entry open for me? (update 70) ----------------
   { show, papers }: show is true while the office has asked for marks and at least one paper and
   class this teacher is the marker of is still before its marks date. Admins always see the page. */
router.get("/status", async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    if (P.isAdminRole(req.user.role)) return res.json({ show: true, papers: 0, admin: true });
    let rows = [];
    try {
      rows = (await req.pool.request().input("t", sql.Int, toInt(req.user.id)).query(`
        SELECT m.exam_subject_session_id AS sessionId, m.class_id AS classId, ess.marks_due, me.marks_requested_at
        FROM exam_paper_markers m
        JOIN exam_subject_sessions ess ON ess.id = m.exam_subject_session_id
        JOIN main_examinations me ON me.id = ess.main_examination_id
        LEFT JOIN e_assessments ea ON ea.id = ess.e_assessment_id
        WHERE m.teacher_id = @t AND me.marks_requested_at IS NOT NULL AND ${OPEN_EXAM}
          AND (ess.e_assessment_id IS NULL OR ea.delivery = 'paper')`)).recordset;
    } catch (err) {
      if (!/Invalid (object|column) name/i.test(String(err.message))) throw err;
    }
    const open = rows.filter((r) => P.markerCanWork(r));
    res.json({ show: open.length > 0, papers: open.length });
  } catch (err) { fail(res, "STATUS", err, "Could not check marks entry"); }
});

/* Papers of one paper-and-pen exam that are marked here (not online), for the office screens. */
async function examPapers(pool, examId) {
  const e = (await pool.request().input("id", sql.Int, examId).query(`
    SELECT me.id, me.name, me.status, me.delivery_mode, me.marks_requested_at FROM main_examinations me WHERE me.id = @id`)).recordset[0];
  if (!e) return null;
  const sessions = (await pool.request().input("id", sql.Int, examId)
    .query(`SELECT ess.*, ea.delivery AS assessment_delivery FROM exam_subject_sessions ess
            LEFT JOIN e_assessments ea ON ea.id = ess.e_assessment_id
            WHERE ess.main_examination_id = @id ORDER BY ess.exam_date, ess.start_time, ess.subject, ess.id`)).recordset
    .filter((s) => !s.e_assessment_id || s.assessment_delivery === "paper");
  return { exam: e, sessions };
}

async function teacherList(pool) {
  try {
    return (await pool.request().query(`SELECT id, name FROM Teachers ORDER BY name`)).recordset.map((t) => ({ id: Number(t.id), name: t.name }));
  } catch (err) {
    if (/Invalid object name/i.test(String(err.message))) return [];
    throw err;
  }
}

/* ---------------- GET /exams/:id/markers — office: who types the marks (update 70) ----------------
   Every paper with its classes (the paper's own class, the classes where someone teaches the subject,
   or every class when nobody does, plus any class that already has a marker). Each class carries the
   chosen marker and the teachers who teach that subject there (suggested). */
router.get("/exams/:id/markers", adminOnly, async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    const pool = req.pool;
    const id = toInt(req.params.id);
    const found = id && await examPapers(pool, id);
    if (!found || !P.isPaperExam(found.exam)) return res.status(404).json({ message: "This is not a paper-and-pen exam." });
    const assignments = await assignmentsFor(pool, req.user); // every teacher's (admin)
    const markers = await markersFor(pool, { sessionIds: found.sessions.map((s) => Number(s.id)) });
    const teachers = await teacherList(pool);
    const nameOf = new Map(teachers.map((t) => [t.id, t.name]));
    const papers = [];
    for (const s of found.sessions) {
      const classes = await classesFor(pool, req.user, s, assignments);
      for (const m of markers.filter((x) => x.sessionId === Number(s.id))) {
        if (!classes.some((c) => c.classId === m.classId)) classes.push({ classId: m.classId, className: m.className });
      }
      const subj = String(s.subject || "").trim().toLowerCase();
      papers.push({
        ...paperOut(s),
        classes: classes.map((c) => {
          const m = markers.find((x) => x.sessionId === Number(s.id) && x.classId === c.classId);
          const suggested = [...new Set(assignments
            .filter((a) => String(a.subject || "").trim().toLowerCase() === subj && Number(a.class_id) === c.classId)
            .map((a) => Number(a.teacher_id)))].map((tid) => ({ id: tid, name: nameOf.get(tid) || `Teacher ${tid}` }));
          return { classId: c.classId, className: c.className, teacherId: m ? m.teacherId : null, teacherName: m ? (m.teacherName || nameOf.get(m.teacherId) || null) : null, suggested };
        }),
      });
    }
    const slots = papers.reduce((n, p) => n + p.classes.length, 0);
    const assigned = papers.reduce((n, p) => n + p.classes.filter((c) => c.teacherId).length, 0);
    res.json({
      exam: { id: found.exam.id, name: found.exam.name, status: found.exam.status, marksRequestedAt: found.exam.marks_requested_at || null },
      papers, teachers, slots, assigned,
    });
  } catch (err) { fail(res, "MARKERS", err, "Could not load the markers"); }
});

/* ---------------- PUT /exams/:id/markers — office: set markers (update 70) ---------------- */
router.put("/exams/:id/markers", adminOnly, async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    const found = id && await examPapers(pool, id);
    if (!found || !P.isPaperExam(found.exam)) return res.status(404).json({ message: "This is not a paper-and-pen exam." });
    const list = Array.isArray(req.body && req.body.markers) ? req.body.markers : null;
    if (!list || !list.length) return res.status(400).json({ message: "Send the markers to save." });
    const sessionIds = new Set(found.sessions.map((s) => Number(s.id)));
    const teacherIds = new Set((await teacherList(pool)).map((t) => t.id));
    const before = await markersFor(pool, { sessionIds: [...sessionIds] });
    const errors = [];
    const clean = [];
    for (const m of list) {
      const sid = toInt(m && m.sessionId), cid = toInt(m && m.classId);
      const tid = m && m.teacherId != null && m.teacherId !== "" ? toInt(m.teacherId) : null;
      if (!sid || !sessionIds.has(sid) || !cid) { errors.push({ sessionId: sid, classId: cid, message: "not a paper of this exam" }); continue; }
      if (tid != null && !teacherIds.has(tid)) { errors.push({ sessionId: sid, classId: cid, message: "teacher not found" }); continue; }
      clean.push({ sid, cid, tid });
    }
    if (errors.length) return res.status(400).json({ message: `${errors.length} marker${errors.length === 1 ? "" : "s"} could not be saved.`, errors });
    let set = 0, removed = 0;
    for (const { sid, cid, tid } of clean) {
      if (tid == null) {
        if (before.some((b) => b.sessionId === sid && b.classId === cid)) {
          await pool.request().input("s", sql.Int, sid).input("c", sql.Int, cid)
            .query(`DELETE FROM exam_paper_markers WHERE exam_subject_session_id = @s AND class_id = @c`);
          removed++;
        }
        continue;
      }
      const old = before.find((b) => b.sessionId === sid && b.classId === cid);
      if (old && old.teacherId === tid) continue;
      await pool.request().input("s", sql.Int, sid).input("c", sql.Int, cid).input("t", sql.Int, tid).input("by", sql.Int, toInt(req.user.id))
        .query(`
          UPDATE exam_paper_markers WITH (UPDLOCK, HOLDLOCK) SET teacher_id = @t, assigned_by = @by, assigned_at = GETDATE()
          WHERE exam_subject_session_id = @s AND class_id = @c;
          IF @@ROWCOUNT = 0
            INSERT INTO exam_paper_markers (exam_subject_session_id, class_id, teacher_id, assigned_by) VALUES (@s, @c, @t, @by);`);
      set++;
    }
    await logExamAudit(pool, { mainExaminationId: id, action: "paper_markers_set", actorId: req.user?.id, actorRole: req.user?.role, details: { set, removed } });
    // while marks are requested, a newly chosen marker is told straight away
    if (found.exam.marks_requested_at) {
      const fresh = [...new Set(clean.filter((c) => c.tid != null && !before.some((b) => b.sessionId === c.sid && b.classId === c.cid && b.teacherId === c.tid)).map((c) => c.tid))];
      await notifyMarkers(pool, fresh, found.exam, req.user);
    }
    res.json({ ok: true, set, removed, message: `${set} marker${set === 1 ? "" : "s"} saved${removed ? `, ${removed} removed` : ""}.` });
  } catch (err) { fail(res, "SET MARKERS", err, "Could not save the markers"); }
});

async function notifyMarkers(pool, teacherIds, exam, user) {
  if (!teacherIds.length) return;
  try {
    await require("../utils/notify").notifyUsers(pool, teacherIds.map((tid) => ({ id: tid, source: "Teachers" })), {
      title: "Marks requested",
      message: `The office has asked for your marks for "${exam.name}". Open Marks entry to type them in.`,
      type: "marks", link: "/teacher/marks",
      createdBy: toInt(user && user.id) || null, createdBySource: (user && user.source) || null, createdByName: (user && (user.name || user.username)) || null,
    });
  } catch (err) { console.error("PAPER MARKERS NOTIFY:", err.message); }
}

/* ---------------- POST /exams/:id/request — office: ask the markers for marks (update 70) ----------------
   { on: true } shows marks entry to every marker of the exam (until each paper's marks date) and
   tells them; { on: false } stops the request and hides it again. Marks already typed are kept. */
router.post("/exams/:id/request", adminOnly, async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    const found = id && await examPapers(pool, id);
    if (!found || !P.isPaperExam(found.exam)) return res.status(404).json({ message: "This is not a paper-and-pen exam." });
    if (["archived", "cancelled"].includes(String(found.exam.status || "").toLowerCase())) return res.status(409).json({ message: "This exam is closed." });
    const on = !!(req.body && (req.body.on === true || req.body.on === "true" || req.body.on === 1));
    const markers = await markersFor(pool, { sessionIds: found.sessions.map((s) => Number(s.id)) });
    if (on && !markers.length) return res.status(409).json({ message: "Choose at least one marker first." });
    await pool.request().input("id", sql.Int, id).input("by", sql.Int, on ? toInt(req.user.id) : null)
      .query(on
        ? `UPDATE main_examinations SET marks_requested_at = ISNULL(marks_requested_at, GETDATE()), marks_requested_by = @by WHERE id = @id`
        : `UPDATE main_examinations SET marks_requested_at = NULL, marks_requested_by = NULL WHERE id = @id`);
    await logExamAudit(pool, { mainExaminationId: id, action: on ? "paper_marks_requested" : "paper_marks_request_stopped", actorId: req.user?.id, actorRole: req.user?.role, details: { markers: markers.length } });
    const teachers = [...new Set(markers.map((m) => m.teacherId))];
    if (on && !found.exam.marks_requested_at) await notifyMarkers(pool, teachers, found.exam, req.user);
    res.json({
      ok: true, on, markers: markers.length, teachers: teachers.length,
      message: on ? `Marks requested from ${teachers.length} teacher${teachers.length === 1 ? "" : "s"}.` : "The request is stopped. Teachers no longer see marks entry for this exam.",
    });
  } catch (err) { fail(res, "REQUEST", err, "Could not change the request"); }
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
module.exports._test = { rosterFor, classesFor, paperOut, markersFor };
