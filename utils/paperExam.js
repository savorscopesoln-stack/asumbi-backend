/* =========================================================================
   PAPER-AND-PEN MAIN EXAMINATIONS

   A main examination with delivery_mode = 'paper' is scheduled exactly like
   an online one: each subject paper has a date, time and venue, so the exam
   timetable, publishing and the dashboard keep working. The difference:
   students write on paper, and the subject teachers type the marks in.

   Each paper gets an e_assessments record with delivery = 'paper'. It has
   no questions and is never opened to students: the scheduler skips it
   (utils/examScheduler.js). A typed-in mark is stored as an
   e_assessment_submissions row with status 'marked'. From there the normal
   release protocol takes over: the admin releases through Report card
   marks → Release (or the per-paper release), the mark goes into the Marks
   table, and the student is notified. Released marks are locked for the
   teacher.

   Who may enter marks: a teacher may enter marks for a paper's subject in
   the classes where TeacherSubjects (teacher_id, subject_id, class_id)
   says they teach that subject. If the paper is for one class only
   (exam_subject_sessions.class_id), only that class counts. Admins may
   enter marks for any class.

   exam_subject_sessions.marks_due: the last moment marks may be entered or
   changed. A teacher cannot save after it; an admin can still save, or can
   move the date.
========================================================================= */
const sql = require("mssql");

const ADMIN_ROLES = ["admin", "sub_admin", "sub_admin_2", "module_admin"];
const isAdminRole = (role) => ADMIN_ROLES.includes(String(role || ""));

/** 'paper' | 'online' for a value sent by the browser; undefined when nothing usable was sent. */
function normaliseDelivery(v) {
  if (v === undefined || v === null || v === "") return undefined;
  const s = String(v).trim().toLowerCase();
  if (["paper", "pen", "paper_pen", "paper-and-pen", "paper and pen", "true", "1"].includes(s)) return "paper";
  if (["online", "false", "0"].includes(s)) return "online";
  return undefined;
}

const isPaperExam = (exam) => String(exam && exam.delivery_mode || "").toLowerCase() === "paper";

/** True when the marks date has passed (the date itself is the last day: open until 23:59:59). */
// Dates here are school wall-clock (EAT digits stored as UTC), like every exam time: compare with the
// school's clock, so the last day really ends at 23:59:59 in Kenya.
function marksDuePassed(marksDue, now = require("./examAccess").nowAsSchoolWallClock()) {
  if (!marksDue) return false;
  const d = new Date(marksDue);
  if (Number.isNaN(d.getTime())) return false;
  const hasTime = d.getUTCHours() + d.getUTCMinutes() + d.getUTCSeconds() > 0;
  const end = hasTime ? d : new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 23, 59, 59));
  return now.getTime() > end.getTime();
}

/** A paper's display name: "Mathematics", or "Mathematics · Paper 1". */
const paperName = (s) => [s.subject, s.paper_label].filter(Boolean).join(" · ");

/** Keeps a score usable: a number from 0 to max (at most 2 decimals), null for blank; throws on anything else. */
function cleanScore(v, max) {
  if (v === undefined || v === null || String(v).trim() === "") return null;
  const n = Number(String(v).trim());
  if (!Number.isFinite(n)) throw new Error("not a number");
  if (n < 0 || n > max) throw new Error(`must be from 0 to ${max}`);
  return Math.round(n * 100) / 100;
}

/* Creates the hidden paper record for one subject paper, or keeps the existing one in step with the
   paper (title, subject, out of). Returns its id. */
async function ensurePaperAssessment(pool, exam, session, actorId = null) {
  const title = `${exam.name} · ${paperName(session)}`.slice(0, 250);
  const total = Number(session.max_marks) > 0 ? Number(session.max_marks) : 100;
  if (session.e_assessment_id) {
    await pool.request()
      .input("id", sql.Int, session.e_assessment_id).input("title", sql.NVarChar, title)
      .input("subject", sql.NVarChar, session.subject).input("total", sql.Int, total)
      .query(`UPDATE e_assessments SET title = @title, subject = @subject, total_marks = @total
              WHERE id = @id AND delivery = 'paper'`);
    return session.e_assessment_id;
  }
  const insert = (classId, owner) => pool.request()
    .input("title", sql.NVarChar, title)
    .input("subject", sql.NVarChar, session.subject)
    .input("class_id", sql.Int, classId)
    .input("year", sql.Int, exam.cohort_year || null)
    .input("owner", sql.Int, owner)
    .input("duration", sql.Int, session.duration_minutes || 60)
    .input("total", sql.Int, total)
    .query(`
      INSERT INTO e_assessments
        (title, subject, class_id, year_of_study, teacher_id, duration_minutes, total_marks, instructions, status, active_status, delivery)
      OUTPUT INSERTED.id
      VALUES (@title, @subject, @class_id, @year, @owner, @duration, @total, 'Paper-and-pen paper: marks are entered by the subject teachers.', 'approved', 'Inactive', 'paper')`);
  let r;
  try {
    r = await insert(session.class_id || null, null); // no owner: it is no one's own assessment
  } catch (err) {
    // Some databases require a class and an owner on every assessment: use any class and the person
    // acting (or the first user). The paper is never opened online, so these only label the record.
    if (!/NULL/i.test(String(err.message))) throw err;
    const c = await pool.request().query(`SELECT TOP 1 id FROM Classes ORDER BY id`);
    let owner = actorId;
    if (!owner) { const u = await pool.request().query(`SELECT TOP 1 id FROM Users ORDER BY id`); owner = u.recordset[0] ? u.recordset[0].id : 0; }
    r = await insert(session.class_id || (c.recordset[0] ? c.recordset[0].id : 0), owner);
  }
  const id = r.recordset[0].id;
  await pool.request().input("sid", sql.Int, session.id).input("aid", sql.Int, id)
    .query(`UPDATE exam_subject_sessions SET e_assessment_id = @aid, updatedAt = GETDATE() WHERE id = @sid AND e_assessment_id IS NULL`);
  return id;
}

/* Every paper of a paper exam gets its record. Safe to call often (it only creates what is missing). */
async function ensurePaperAssessmentsForExam(pool, examId, actorId = null) {
  const e = await pool.request().input("id", sql.Int, examId).query(`SELECT * FROM main_examinations WHERE id = @id`);
  const exam = e.recordset[0];
  if (!exam || !isPaperExam(exam)) return 0;
  const s = await pool.request().input("id", sql.Int, examId)
    .query(`SELECT ess.*, ea.delivery AS assessment_delivery FROM exam_subject_sessions ess
            LEFT JOIN e_assessments ea ON ea.id = ess.e_assessment_id
            WHERE ess.main_examination_id = @id`);
  let n = 0;
  for (const session of s.recordset) {
    // a paper that uses an online assessment (the exam's "Online papers") is left alone
    if (session.e_assessment_id && session.assessment_delivery !== "paper") continue;
    await ensurePaperAssessment(pool, exam, session, actorId);
    n++;
  }
  return n;
}

/* Checks whether an exam may change between online and paper. Returns an error message, or null.
   Online -> paper is always allowed: papers that already have an online assessment stay online
   (they show in the exam's "Online papers" subfolder) and the rest become paper and pen.
   Paper -> online needs no marks typed in yet, and exam credits reserved: a paper-and-pen exam
   created without credits cannot become an online exam (create a new online exam instead). */
async function checkDeliveryChange(pool, examId, from, to) {
  if (from === to || to === "paper") return null;
  const s = await pool.request().input("id", sql.Int, examId).query(`
    SELECT ess.subject, ess.paper_label, ea.delivery,
      (SELECT COUNT(*) FROM e_assessment_submissions x WHERE x.e_assessment_id = ess.e_assessment_id) AS subs
    FROM exam_subject_sessions ess LEFT JOIN e_assessments ea ON ea.id = ess.e_assessment_id
    WHERE ess.main_examination_id = @id AND ess.e_assessment_id IS NOT NULL`);
  const marked = s.recordset.filter((r) => r.delivery === "paper" && r.subs > 0);
  if (marked.length) return `Marks have already been entered for ${marked.map(paperName).join(", ")}, so this exam stays paper and pen.`;
  let funded = 1;
  try {
    const f = await pool.request().input("id", sql.Int, examId)
      .query(`SELECT COUNT(*) AS n FROM student_exam_entitlements WHERE main_examination_id = @id AND status <> 'released'`);
    funded = Number(f.recordset[0] ? f.recordset[0].n : 0);
  } catch (_) { /* no wallet tables on this database: nothing to check */ }
  if (!funded) return "This exam was created without exam credits, so it stays paper and pen. Create a new online exam instead.";
  return null;
}

/* Paper exams only use exam credits when the office asks for it (reserve_credits); online exams always do. */
const usesCredits = (body) => normaliseDelivery(body && body.delivery_mode) !== "paper"
  || body.reserve_credits === true || body.reserve_credits === "true" || body.reserve_credits === 1;

/* Is this subject paper written on paper? (A paper exam's paper can instead use an online assessment.) */
const isPaperSession = (exam, session) => isPaperExam(exam) && (!session.e_assessment_id || session.assessment_delivery === "paper");

/* The delivery of the assessment attached to one paper, with how many submissions it has. */
async function attachedState(pool, sessionId) {
  const r = await pool.request().input("id", sql.Int, sessionId).query(`
    SELECT ess.id, ess.status, ess.e_assessment_id, ea.delivery AS assessment_delivery,
      (SELECT COUNT(*) FROM e_assessment_submissions x WHERE x.e_assessment_id = ess.e_assessment_id) AS subs
    FROM exam_subject_sessions ess LEFT JOIN e_assessments ea ON ea.id = ess.e_assessment_id
    WHERE ess.id = @id`);
  return r.recordset[0] || null;
}

/* Removes one empty paper record (no marks typed). Returns true when removed. */
async function removePaperRecord(pool, assessmentId) {
  const r = await pool.request().input("aid", sql.Int, assessmentId).query(`
    DELETE FROM e_assessments OUTPUT DELETED.id
    WHERE id = @aid AND delivery = 'paper'
      AND NOT EXISTS (SELECT 1 FROM e_assessment_submissions x WHERE x.e_assessment_id = @aid)`);
  return !!(r.recordset && r.recordset.length);
}

/* After switching a paper exam back to online: detach and remove the empty paper records. */
async function removePaperAssessments(pool, examId) {
  const s = await pool.request().input("id", sql.Int, examId).query(`
    SELECT ess.id, ess.e_assessment_id FROM exam_subject_sessions ess
    JOIN e_assessments ea ON ea.id = ess.e_assessment_id
    WHERE ess.main_examination_id = @id AND ea.delivery = 'paper'
      AND NOT EXISTS (SELECT 1 FROM e_assessment_submissions x WHERE x.e_assessment_id = ea.id)`);
  for (const r of s.recordset) {
    await pool.request().input("sid", sql.Int, r.id).query(`UPDATE exam_subject_sessions SET e_assessment_id = NULL, updatedAt = GETDATE() WHERE id = @sid`);
    await pool.request().input("aid", sql.Int, r.e_assessment_id).query(`DELETE FROM e_assessments WHERE id = @aid AND delivery = 'paper'`);
  }
  return s.recordset.length;
}

/* The classes a teacher may enter marks for on one paper: [{ classId, className }].
   assignments = TeacherSubjects rows joined to names: { subject, class_id, className }. */
function classesForPaper(session, assignments) {
  const subj = String(session.subject || "").trim().toLowerCase();
  const out = new Map();
  for (const a of assignments) {
    if (String(a.subject || "").trim().toLowerCase() !== subj) continue;
    if (session.class_id && Number(a.class_id) !== Number(session.class_id)) continue;
    if (!out.has(Number(a.class_id))) out.set(Number(a.class_id), { classId: Number(a.class_id), className: a.className });
  }
  return [...out.values()].sort((x, y) => String(x.className).localeCompare(String(y.className), undefined, { numeric: true }));
}

/* ---------------- markers and the marks request (update 70) ----------------
   The office decides who types the marks of each paper in each class (exam_paper_markers, one
   teacher per paper and class) and then presses "Request marks" on the exam
   (main_examinations.marks_requested_at). A teacher sees marks entry only while a request is on
   and only for the papers and classes they are the marker of, until each paper's marks date. */
const MARKER_SCHEMA = [
  `IF OBJECT_ID(N'exam_paper_markers', N'U') IS NULL
   CREATE TABLE exam_paper_markers (
     id INT IDENTITY(1,1) PRIMARY KEY,
     exam_subject_session_id INT NOT NULL,
     class_id INT NOT NULL,
     teacher_id INT NOT NULL,
     assigned_by INT NULL,
     assigned_at DATETIME NOT NULL DEFAULT GETDATE()
   )`,
  `IF OBJECT_ID(N'exam_paper_markers', N'U') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'exam_paper_markers') AND name = N'UX_exam_paper_markers_paper_class')
   CREATE UNIQUE INDEX UX_exam_paper_markers_paper_class ON exam_paper_markers (exam_subject_session_id, class_id)`,
  `IF OBJECT_ID(N'exam_paper_markers', N'U') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'exam_paper_markers') AND name = N'IX_exam_paper_markers_teacher')
   CREATE INDEX IX_exam_paper_markers_teacher ON exam_paper_markers (teacher_id)`,
  `IF OBJECT_ID(N'main_examinations', N'U') IS NOT NULL
     AND COL_LENGTH(N'main_examinations', N'marks_requested_at') IS NULL
   ALTER TABLE main_examinations ADD marks_requested_at DATETIME NULL`,
  `IF OBJECT_ID(N'main_examinations', N'U') IS NOT NULL
     AND COL_LENGTH(N'main_examinations', N'marks_requested_by') IS NULL
   ALTER TABLE main_examinations ADD marks_requested_by INT NULL`,
];
const markerSchemaDone = new WeakSet();
/** Creates the marker table and the request columns once per connection pool (safe to call on every request). */
async function ensureMarkerSchema(pool) {
  if (!pool || markerSchemaDone.has(pool)) return;
  for (const q of MARKER_SCHEMA) await pool.request().query(q);
  markerSchemaDone.add(pool);
}

/** Is a paper (with its exam's marks_requested_at and marks_due) open to its marker right now? */
const markerCanWork = (s) => !!(s && s.marks_requested_at) && !marksDuePassed(s.marks_due);

module.exports = {
  MARKER_SCHEMA, ensureMarkerSchema, markerCanWork,
  ADMIN_ROLES, isAdminRole, normaliseDelivery, isPaperExam, marksDuePassed, paperName, cleanScore,
  ensurePaperAssessment, ensurePaperAssessmentsForExam, checkDeliveryChange, removePaperAssessments, classesForPaper,
  usesCredits, isPaperSession, attachedState, removePaperRecord,
};
