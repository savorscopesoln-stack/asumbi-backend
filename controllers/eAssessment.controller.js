const subjectResolve = require("../utils/subjectResolve");
const sql = require("mssql");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const fs = require("fs");
const path = require("path");
const { cleanGradingPayload, saveGradingSystem } = require("../utils/gradingSave");
const mammoth = require("mammoth");
const { PDFDocument } = require("pdf-lib");
const { notifyUsers, notifyOne } = require("../utils/notify");
const { withTransientRetry, isTransientDbError } = require("../utils/transientDbRetry");
const { coverPageUrlFor, deleteCoverPageByUrl } = require("../middleware/coverPageUpload");
const { questionImagesDir, questionImageUrlFor, deleteQuestionImageByUrl } = require("../middleware/questionImageUpload");
const { saveViolationPhoto, violationPhotoUrlFor } = require("../middleware/violationPhotoUpload");
const { getPool, listTenantKeys } = require("../config/db");
const { persistAttempt, draftToAnswerArray, hasSavedAnswers, FINALIZE_GRACE_MINUTES } = require("../utils/examAttempts");
const { isQueueBusy } = require("../utils/submitQueue");
const { clockStartSql, secondsLeftSql, resitExpirySecondsSql } = require("../utils/examClock");
const { parseResitSchedule, formatEAT, resitState, resitAccessError, resitVisibleSql, resitListedSql } = require("../utils/resitSchedule");
const { queryActivityLog, logActivity } = require("../utils/eAssessmentActivityLog");
const { generateAttendancePdf } = require("../utils/eAssessmentAttendance");
const assignmentEngine = require("../utils/assignmentEngine");
const eaMarkers = require("../utils/eaMarkers"); // update 83: who marks what for e-assessments (not Who teaches what)
const setterMarking = require("../utils/eaSetterMarking"); // update 83: the teacher who set an approved assessment marks it
const lmsShare = require("../utils/lmsExamShare"); // LMS coursework share (final mark = paper % + LMS %), applied when marks are released
const catShare = require("../utils/catExamShare"); // update 79: a teacher's assessment that counts towards a Main Examination
const examIntegrity = require("../utils/examIntegrity"); // anti-cheat event tally + auto-submit limit
const { notArchived } = require("../utils/archivedExams");

/* A teacher may open a submission when it was assigned to them as a whole OR
   when some of its answered questions were allocated to them (the
   "more teachers than submissions" split — utils/assignmentEngine.js).
   Alias `s` = e_assessment_submissions, parameter @teacherId. */
const TEACHER_SUB_ACCESS = `(
  EXISTS (SELECT 1 FROM e_assessment_submission_assignments aa WHERE aa.submission_id = s.id AND aa.teacher_id = @teacherId)
  OR EXISTS (SELECT 1 FROM e_assessment_answer_assignments ax0 INNER JOIN e_assessment_answers an0 ON an0.id = ax0.answer_id
             WHERE an0.submission_id = s.id AND ax0.teacher_id = @teacherId))`;
/* The same check for ONE assessment's list (@assessmentId): the allocations are looked up once
   for this assessment, not row by row across every assessment (update 83, the submissions timeout). */
const TEACHER_SUB_ACCESS_ONE = `(
  s.id IN (SELECT aa.submission_id FROM e_assessment_submission_assignments aa WHERE aa.teacher_id = @teacherId)
  OR s.id IN (SELECT an0.submission_id FROM e_assessment_answer_assignments ax0
              INNER JOIN e_assessment_answers an0 ON an0.id = ax0.answer_id
              WHERE ax0.teacher_id = @teacherId AND ax0.e_assessment_id = @assessmentId))`;
/* Which answers of such a submission the teacher sees: the ones allocated to
   them; essay answers nobody was allocated stay with a whole-submission
   assignee; auto-marked (non-essay) answers are always visible for context.
   Aliases: a = answers, q = questions, ax = answer assignment (LEFT JOIN). */
const TEACHER_ANSWER_VISIBLE = `(
  ax.teacher_id = @teacherId
  OR (ax.id IS NULL AND (
        ISNULL(q.question_type, 'mcq') NOT IN ('essay', 'descriptive')
        OR EXISTS (SELECT 1 FROM e_assessment_submission_assignments aa2 WHERE aa2.submission_id = a.submission_id AND aa2.teacher_id = @teacherId))))`;

/* ACTIVE vs UPCOMING (what a student sees on their list).
   Active   = Start/Stop switch is on.
   Upcoming = not active yet, but an opening time (available_from) is scheduled
              and the scheduler hasn't opened or closed it yet.
   Upcoming exams are listed but can't be entered: examLogin still requires
   active_status = 'Active'. Alias `ea` = e_assessments. */
const SQL_IS_ACTIVE = `(ea.active_status = 'Active')`;
const SQL_IS_UPCOMING = `(ISNULL(ea.active_status, 'Inactive') <> 'Active'
  AND ea.available_from IS NOT NULL
  AND ea.schedule_opened_at IS NULL
  AND ea.schedule_closed_at IS NULL)`;
const SQL_ACTIVE_OR_UPCOMING = `(${SQL_IS_ACTIVE} OR ${SQL_IS_UPCOMING})`;
const SQL_SCHEDULE_STATE = `CASE WHEN ${SQL_IS_ACTIVE} THEN 'active' WHEN ${SQL_IS_UPCOMING} THEN 'upcoming' ELSE 'closed' END`;

// An explicit resit overrides paper targeting and its window, but never its
// own start/expiry. Also return scheduled/expired rows so login can explain why
// access is refused instead of silently falling through to a normal attempt.
const getResitAccess = async (pool, assessmentId, studentId) => {
  try {
    const r = await pool.request()
      .input("aid", sql.Int, assessmentId)
      .input("sid", sql.Int, studentId)
      .query(`SELECT status, resit_allowed, attempt_no, resit_starts_at, resit_expires_at, resit_expired_at
              FROM e_assessment_exam_sessions WHERE e_assessment_id = @aid AND student_id = @sid`);
    const row = r.recordset[0];
    const state = resitState(row);
    const open = state === "open" && ["issued", "active", "locked"].includes(row?.status);
    return { row, state, open, error: resitAccessError(row) };
  } catch (e) {
    if (e && (e.number === 207 || e.number === 208)) return { row: null, state: null, open: false, error: null };
    throw e;
  }
};
const hasPendingResit = async (pool, assessmentId, studentId) => (await getResitAccess(pool, assessmentId, studentId)).open;

// History must never break the real action it describes.
const safeRecord = async (pool, args) => { try { return await assignmentEngine.recordBatch(pool, args); } catch (e) { console.error("ASSIGNMENT HISTORY ERROR:", e.message); return null; } };
const { sendPdfBuffer } = require("../utils/reportExport");
const { buildSebFile, inspectSebFile, MAX_SEB_BYTES } = require("../utils/sebConfigFile");
const SEB_SCHOOL = require("../utils/sebSettings"); // school Safe Exam Browser settings (E-Assessments > Safe Exam Browser)
const { checkSeb, sendSebBlocked, parseKeys: parseSebKeys, invalidateSebCache } = require("../utils/sebRestriction");
const { checkStudentAccess, getPermittedStudents, toWallClock, isActiveStudent, isOfflinePaper } = require("../utils/examAccess");
const { checkDesktopOnly, sendBlocked, invalidateDesktopOnlyCache, invalidateDeviceAccessCache } = require("../utils/deviceRestriction");

/* =========================================================================
   HELPERS
========================================================================= */
const toInt = (v) => {
  const n = parseInt(v);
  return isNaN(n) ? null : n;
};

// Used only by examLogin (see section on load-test hardening): turns a
// transient DB/pool error — the pool was momentarily saturated and
// withTransientRetry's one retry didn't clear it — into a controlled,
// diagnosable 503 instead of a generic 500. This is the "pool
// temporarily busy → client can retry shortly" behavior, as opposed to
// the connection-reset-style failures seen under the original 900-VU
// login burst. Any non-transient error still falls through to the
// normal 500 handler below.
function respondDbBusy(res, err) {
  if (isTransientDbError(err)) {
    console.error("⚠️ EXAM LOGIN — DB pool busy:", err.message);
    res.set("Retry-After", "2");
    return res.status(503).json({
      success: false,
      code: "DB_BUSY",
      message: "The system is under heavy load right now. Please try again in a few seconds.",
    });
  }
  console.error("EXAM LOGIN ERROR:", err);
  return res.status(500).json({ success: false, message: "Server error" });
}

// 6-char token, uppercase letters + digits, ambiguous chars (0,O,1,I) removed
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const generateToken = () => {
  let out = "";
  for (let i = 0; i < 6; i++) {
    out += ALPHABET[crypto.randomInt(0, ALPHABET.length)];
  }
  return out;
};

/* =========================================================================
   UPDATE 79: TEACHERS SET ASSESSMENTS ONLY FOR WHAT THEY TEACH
   Update 83: the list is e_assessment_markers (teacher_id, subject_id, class_id), filled on the E-Assessments
   "Assign teacher" screen. It is no longer Who teaches what (TeacherSubjects), which feeds the timetable.
   -> { none: true } no subject or class assigned at all | { ok: true|false }.
========================================================================= */
const NO_SUBJECTS_MESSAGE = "Ask the admin to assign you your subjects and classes.";
const teacherTeaches = async (pool, teacherId, subject, classId) => {
  const r = await pool.request().input("t", sql.Int, toInt(teacherId)).input("subj", sql.NVarChar, String(subject || "").trim()).input("c", sql.Int, toInt(classId) || 0).query(`
    SELECT COUNT(*) AS n,
           SUM(CASE WHEN ts.class_id = @c AND UPPER(LTRIM(RTRIM(s.name))) = UPPER(LTRIM(RTRIM(@subj))) THEN 1 ELSE 0 END) AS hit
    FROM e_assessment_markers ts JOIN Subjects s ON s.id = ts.subject_id
    WHERE ts.teacher_id = @t`);
  const row = (r.recordset && r.recordset[0]) || {};
  if (!Number(row.n)) return { none: true, ok: false };
  return { none: false, ok: Number(row.hit) > 0 };
};
const teacherScopeError = (t, subject, className) => (t.none
  ? NO_SUBJECTS_MESSAGE
  : `You can only set assessments for the subjects and classes you teach, and ${subject}${className ? ` in ${className}` : ""} is not one of them. ${NO_SUBJECTS_MESSAGE}`);

/* Active students of a class (by its name, the way Students.studentClass stores it). */
const classStudentIds = async (pool, classId) => {
  const r = await pool.request().input("c", sql.Int, toInt(classId) || 0).query(`
    SELECT st.id FROM Students st JOIN Classes c ON UPPER(LTRIM(RTRIM(st.studentClass))) = UPPER(LTRIM(RTRIM(c.name)))
    WHERE c.id = @c AND (st.status IS NULL OR LTRIM(RTRIM(st.status)) = '' OR LOWER(st.status) = 'active')`);
  return new Set((r.recordset || []).map((x) => x.id));
};

/* The picked students of a teacher's assessment (only students of its class are kept). */
const savePickedStudents = async (pool, id, classId, studentIds) => {
  const inClass = await classStudentIds(pool, classId);
  const ids = [...new Set((studentIds || []).map(toInt).filter((x) => x && inClass.has(x)))];
  await pool.request().input("id", sql.Int, id).query(`DELETE FROM e_assessment_allowed_students WHERE e_assessment_id = @id`);
  for (let i = 0; i < ids.length; i += 500) {
    await pool.request().input("id", sql.Int, id).input("ids", sql.NVarChar(sql.MAX), JSON.stringify(ids.slice(i, i + 500))).query(`
      INSERT INTO e_assessment_allowed_students (e_assessment_id, student_id)
      SELECT @id, CAST(value AS INT) FROM OPENJSON(@ids)`);
  }
  await pool.request().input("id", sql.Int, id).query(`UPDATE e_assessments SET restrict_students = 1 WHERE id = @id`);
  return ids.length;
};

/* =========================================================================
   CORE ASSESSMENT CRUD
========================================================================= */
const createEAssessment = async (req, res) => {
  try {
    const pool = req.pool;
    const { title, subject, class_id, year_of_study, duration_minutes, instructions, total_marks, exam_password, questions_deadline, question_setter_teacher_ids } = req.body;
    const teacher_id = req.user?.id || null;
    // A paper whose subject is Music is identified automatically; the teacher
    // can still send music_paper explicitly (true/false) to override it.
    const musicPaper = typeof req.body.music_paper === "boolean" ? req.body.music_paper : /music/i.test(String(subject || ""));
    // Same for Art & Craft (art, arts, craft, creative arts, visual art, art and craft ...).
    const artPaper = typeof req.body.art_paper === "boolean" ? req.body.art_paper : ART_SUBJECT_RE.test(String(subject || ""));

    if (!title || !subject || !class_id) {
      return res.status(400).json({ message: "Missing required fields" });
    }

    // update 79: a teacher sets assessments only for a subject + class they teach, for the students they pick,
    // and may make it count towards a Main Examination (utils/catExamShare.js). It waits for the admin's approval.
    const isTeacherRole = String(req.user?.role || "").toLowerCase() === "teacher";
    if (isTeacherRole) {
      const t = await teacherTeaches(pool, teacher_id, subject, class_id);
      if (!t.ok) return res.status(403).json({ message: teacherScopeError(t, subject), code: t.none ? "NO_SUBJECTS" : "NOT_YOUR_SUBJECT" });
      if (Array.isArray(req.body.student_ids) && !req.body.student_ids.map(toInt).filter(Boolean).length) {
        return res.status(400).json({ message: "Pick at least one student who sits this assessment." });
      }
    }
    const counts = await catShare.validate(pool, { subject, examId: req.body.counts_to_exam_id, weight: req.body.counts_to_weight });
    if (!counts.ok) return res.status(counts.status).json({ message: counts.message });

    const yearOfStudyVal = toInt(year_of_study) || null;

    const result = await pool.request()
      .input("title", sql.NVarChar, title)
      .input("subject", sql.NVarChar, subject)
      .input("class_id", sql.Int, class_id)
      .input("year_of_study", sql.Int, yearOfStudyVal)
      .input("teacher_id", sql.Int, teacher_id)
      .input("duration_minutes", sql.Int, duration_minutes || 30)
      .input("total_marks", sql.Int, total_marks || 100)
      .input("instructions", sql.NVarChar, instructions || "")
      .input("exam_password", sql.NVarChar, (exam_password || "").trim() || null)
      .input("questions_deadline", sql.DateTime, questions_deadline ? new Date(questions_deadline) : null)
      .input("music_paper", sql.Bit, musicPaper ? 1 : 0)
      .input("art_paper", sql.Bit, artPaper ? 1 : 0)
      .query(`
        INSERT INTO e_assessments
          (title, subject, class_id, year_of_study, teacher_id, duration_minutes, total_marks, instructions, status, active_status, exam_password, questions_deadline, music_paper, art_paper)
        OUTPUT INSERTED.id
        VALUES
          (@title, @subject, @class_id, @year_of_study, @teacher_id, @duration_minutes, @total_marks, @instructions, 'pending', 'Inactive', @exam_password, @questions_deadline, @music_paper, @art_paper)
      `);
    // active_status starts explicitly 'Inactive' (never left NULL) so the
    // admin's Start/Stop button and the isActive check on the frontend
    // (a.active_status === "Active") always agree on a freshly-created
    // assessment's state — previously this was left NULL, which the
    // frontend read as "active" but the toggle endpoint read as
    // "inactive", so the very first click looked like it did nothing.

    const assessmentId = result.recordset[0].id;
    // update 83: remember whether a teacher or an admin made it (a teacher's approved assessment is marked by them)
    try {
      await pool.request().input("id", sql.Int, assessmentId).input("r", sql.NVarChar(20), setterMarking.roleOfCreator(req.user))
        .query(`UPDATE e_assessments SET created_by_role = @r WHERE id = @id`);
    } catch (e) { console.error("CREATED BY ROLE NOT SAVED:", e.message); }

    // update 79: who sits it, and whether it counts towards a Main Examination
    let pickedCount = null;
    if (Array.isArray(req.body.student_ids)) {
      pickedCount = await savePickedStudents(pool, assessmentId, class_id, req.body.student_ids);
      if (isTeacherRole && !pickedCount) {
        await pool.request().input("id", sql.Int, assessmentId).query(`DELETE FROM e_assessments WHERE id = @id`);
        return res.status(400).json({ message: "None of the picked students is in that class. Pick the students again." });
      }
    }
    if (counts.examId) await catShare.save(pool, assessmentId, counts);

    if (Array.isArray(question_setter_teacher_ids)) {
      for (const tId of question_setter_teacher_ids) {
        const tid = toInt(tId);
        if (!tid) continue;
        await pool.request()
          .input("e_assessment_id", sql.Int, assessmentId)
          .input("teacher_id", sql.Int, tid)
          .query(`
            INSERT INTO e_assessment_question_setters (e_assessment_id, teacher_id)
            VALUES (@e_assessment_id, @teacher_id)
          `);
      }
    }

    if (isTeacherRole) {
      try {
        const who = await pool.request().input("id", sql.Int, toInt(teacher_id)).query(`SELECT name FROM Teachers WHERE id = @id`);
        const tName = (who.recordset[0] && who.recordset[0].name) || "A teacher";
        await require("../utils/notify").notifyOffice(pool, "/e-assessments", {
          title: "Assessment waiting for approval",
          message: `${tName} set "${title}" (${subject}) for ${pickedCount != null ? `${pickedCount} student${pickedCount === 1 ? "" : "s"}` : "a class"}${counts.examId ? `. It counts for ${counts.weight} marks of ${subject} in "${counts.exam_name}"` : ""}. Approve it under E-assessments.`,
          type: "exam", link: "/e-assessments",
        });
      } catch (e) { console.error("NOTIFY ADMIN (NEW ASSESSMENT) FAILED:", e.message); }
    }

    res.status(201).json({ success: true, assessment_id: assessmentId, picked_count: pickedCount, counts_to_exam_id: counts.examId, counts_to_weight: counts.weight });
  } catch (err) {
    console.error("CREATE E-ASSESSMENT ERROR:", err);
    res.status(500).json({ message: "Create assessment failed" });
  }
};
const updateEAssessment = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    const { title, subject, class_id, year_of_study, duration_minutes, instructions, total_marks, exam_password, questions_deadline, question_setter_teacher_ids } = req.body;

    if (!id) return res.status(400).json({ message: "Invalid assessment ID" });
    if (!title || !subject || !class_id) {
      return res.status(400).json({ message: "Missing required fields" });
    }

    const yearOfStudyVal = toInt(year_of_study) || null;

    const existing = await pool.request().input("id", sql.Int, id)
      .query(`SELECT id, teacher_id, status, subject, class_id, counts_to_exam_id, counts_to_weight FROM e_assessments WHERE id = @id`);
    if (!existing.recordset.length) {
      return res.status(404).json({ message: "Assessment not found" });
    }
    // update 79: a teacher edits only their own assessment, for a subject + class they teach
    const cur = existing.recordset[0];
    const isTeacherRole = String(req.user?.role || "").toLowerCase() === "teacher";
    if (isTeacherRole) {
      if (Number(cur.teacher_id) !== Number(req.user?.id)) return res.status(403).json({ message: "Only the teacher who set this assessment can change it." });
      const t = await teacherTeaches(pool, req.user.id, subject, class_id);
      if (!t.ok) return res.status(403).json({ message: teacherScopeError(t, subject), code: t.none ? "NO_SUBJECTS" : "NOT_YOUR_SUBJECT" });
    }
    const countsSent = "counts_to_exam_id" in (req.body || {}) || "counts_to_weight" in (req.body || {});
    let counts = null;
    if (countsSent) {
      const sameAsBefore = (toInt(req.body.counts_to_exam_id) || null) === (toInt(cur.counts_to_exam_id) || null)
        && (catShare.parseWeight(req.body.counts_to_weight) || 0) === (Number(cur.counts_to_weight) || 0);
      if (!sameAsBefore) {
        const perm = catShare.canChange(req.user, cur);
        if (!perm.ok) return res.status(403).json({ message: perm.message });
      }
      counts = await catShare.validate(pool, { catId: id, subject, examId: req.body.counts_to_exam_id, weight: req.body.counts_to_weight });
      if (!counts.ok) return res.status(counts.status).json({ message: counts.message });
    }
    if (isTeacherRole && Array.isArray(req.body.student_ids) && !req.body.student_ids.map(toInt).filter(Boolean).length) {
      return res.status(400).json({ message: "Pick at least one student who sits this assessment." });
    }

    await pool.request()
      .input("id", sql.Int, id)
      .input("title", sql.NVarChar, title)
      .input("subject", sql.NVarChar, subject)
      .input("class_id", sql.Int, class_id)
      .input("year_of_study", sql.Int, yearOfStudyVal)
      .input("duration_minutes", sql.Int, duration_minutes || 30)
      .input("total_marks", sql.Int, total_marks || 100)
      .input("instructions", sql.NVarChar, instructions || "")
      .input("exam_password", sql.NVarChar, (exam_password || "").trim() || null)
      .input("questions_deadline", sql.DateTime, questions_deadline ? new Date(questions_deadline) : null)
      // update 81: a form that does not send the password / deadline leaves them as they are
      .input("keep_pw", sql.Bit, "exam_password" in (req.body || {}) ? 0 : 1)
      .input("keep_dl", sql.Bit, "questions_deadline" in (req.body || {}) ? 0 : 1)
      .query(`
        UPDATE e_assessments
        SET title = @title,
            subject = @subject,
            class_id = @class_id,
            year_of_study = @year_of_study,
            duration_minutes = @duration_minutes,
            total_marks = @total_marks,
            instructions = @instructions,
            exam_password = CASE WHEN @keep_pw = 1 THEN exam_password ELSE @exam_password END,
            questions_deadline = CASE WHEN @keep_dl = 1 THEN questions_deadline ELSE @questions_deadline END
        WHERE id = @id
      `);

    // Only touch the music-paper flag when the caller explicitly sent it.
    if (typeof req.body.music_paper === "boolean") {
      await pool.request()
        .input("id", sql.Int, id)
        .input("v", sql.Bit, req.body.music_paper ? 1 : 0)
        .query(`UPDATE e_assessments SET music_paper = @v WHERE id = @id`);
    }

    // Same for the art-paper flag.
    if (typeof req.body.art_paper === "boolean") {
      await pool.request()
        .input("id", sql.Int, id)
        .input("v", sql.Bit, req.body.art_paper ? 1 : 0)
        .query(`UPDATE e_assessments SET art_paper = @v WHERE id = @id`);
    }

    // Only touch the setter list when the caller explicitly sent one —
    // an array (including empty, to clear it) replaces the list; omitting
    // the field entirely leaves the existing assignments untouched.
    if (Array.isArray(question_setter_teacher_ids)) {
      await pool.request().input("id", sql.Int, id)
        .query(`DELETE FROM e_assessment_question_setters WHERE e_assessment_id = @id`);
      for (const tId of question_setter_teacher_ids) {
        const tid = toInt(tId);
        if (!tid) continue;
        await pool.request()
          .input("e_assessment_id", sql.Int, id)
          .input("teacher_id", sql.Int, tid)
          .query(`
            INSERT INTO e_assessment_question_setters (e_assessment_id, teacher_id)
            VALUES (@e_assessment_id, @teacher_id)
          `);
      }
    }

    // update 79: picked students, counting towards a Main Examination; a rejected assessment the teacher changed goes
    // back to the admin for approval
    if (Array.isArray(req.body.student_ids)) await savePickedStudents(pool, id, class_id, req.body.student_ids);
    if (counts) await catShare.save(pool, id, counts);
    if (isTeacherRole && String(cur.status || "").toLowerCase() === "rejected") {
      await pool.request().input("id", sql.Int, id).query(`UPDATE e_assessments SET status = 'pending' WHERE id = @id`);
    }
    if (counts || Array.isArray(req.body.student_ids) || Number(cur.counts_to_weight) > 0) {
      try { await catShare.refreshCat(pool, id); } catch (e) { console.error("EXAM SHARE REFRESH (UPDATE) FAILED:", e.message); }
    }

    res.json({ success: true, message: "Assessment updated successfully" });
  } catch (err) {
    console.error("UPDATE E-ASSESSMENT ERROR:", err);
    res.status(500).json({ message: "Update failed", error: err.message });
  }
};

/* =========================================================================
   COVER PAGE (per-exam PDF)
   ─────────────────────────
   Each assessment can carry its own cover page — shown to students
   before they start that specific exam (see TakeEAssessment.jsx's
   "reveal" screen). Uploaded/replaced/removed independently of the
   title/subject/etc. fields above since it's a file, not a form field.
========================================================================= */
const uploadCoverPage = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid assessment ID" });
    if (!req.file) return res.status(400).json({ message: "No PDF uploaded" });

    const permission = await canManageAssessmentQuestions(pool, req, id);
    if (!permission.ok) {
      return res.status(permission.status).json({ message: permission.message });
    }

    const existing = await pool.request().input("id", sql.Int, id)
      .query(`SELECT cover_page_url FROM e_assessments WHERE id = @id`);
    if (!existing.recordset.length) {
      return res.status(404).json({ message: "Assessment not found" });
    }

    const newUrl = coverPageUrlFor(req.file.filename);

    // Read page 1's own size (points) straight off the uploaded PDF so the
    // student-facing preview can be sized to this exact cover page's shape
    // instead of a fixed generic box — see cover_page_width/height in
    // ensureSchema.js. Best-effort: a malformed/unreadable PDF still saves
    // fine, it just falls back to the frontend's default A4 ratio.
    let pageWidth = null;
    let pageHeight = null;
    try {
      const pdfDoc = await PDFDocument.load(fs.readFileSync(req.file.path));
      const firstPage = pdfDoc.getPage(0);
      const size = firstPage.getSize();
      pageWidth = size.width;
      pageHeight = size.height;
    } catch (dimErr) {
      console.error("COVER PAGE DIMENSION READ ERROR:", dimErr.message);
    }

    await pool.request()
      .input("id", sql.Int, id)
      .input("cover_page_url", sql.NVarChar(500), newUrl)
      .input("cover_page_width", sql.Float, pageWidth)
      .input("cover_page_height", sql.Float, pageHeight)
      .query(`
        UPDATE e_assessments
        SET cover_page_url = @cover_page_url,
            cover_page_width = @cover_page_width,
            cover_page_height = @cover_page_height
        WHERE id = @id
      `);

    // Replacing an existing cover page — clean up the old file now that
    // the DB row points at the new one.
    const oldUrl = existing.recordset[0].cover_page_url;
    if (oldUrl && oldUrl !== newUrl) deleteCoverPageByUrl(oldUrl);

    res.json({ success: true, cover_page_url: newUrl, cover_page_width: pageWidth, cover_page_height: pageHeight });
  } catch (err) {
    console.error("UPLOAD COVER PAGE ERROR:", err);
    res.status(500).json({ success: false, message: err.message || "Cover page upload failed" });
  }
};

const deleteCoverPage = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid assessment ID" });

    const permission = await canManageAssessmentQuestions(pool, req, id);
    if (!permission.ok) {
      return res.status(permission.status).json({ message: permission.message });
    }

    const existing = await pool.request().input("id", sql.Int, id)
      .query(`SELECT cover_page_url FROM e_assessments WHERE id = @id`);
    if (!existing.recordset.length) {
      return res.status(404).json({ message: "Assessment not found" });
    }

    await pool.request().input("id", sql.Int, id)
      .query(`
        UPDATE e_assessments
        SET cover_page_url = NULL, cover_page_width = NULL, cover_page_height = NULL
        WHERE id = @id
      `);

    const oldUrl = existing.recordset[0].cover_page_url;
    if (oldUrl) deleteCoverPageByUrl(oldUrl);

    res.json({ success: true });
  } catch (err) {
    console.error("DELETE COVER PAGE ERROR:", err);
    res.status(500).json({ success: false, message: err.message || "Cover page removal failed" });
  }
};

// Students (including exam-only sessions) never receive exam_password or
// correct_answer in a payload — only admin/teacher accounts managing the
// assessment need to see either of those.
const STAFF_ROLES = ["admin", "sub_admin", "sub_admin_2", "module_admin", "teacher"];
const redactForRole = (row, role) => {
  if (STAFF_ROLES.includes(role)) return row;
  const { exam_password, seb_keys, seb_config_name, seb_quit_password, ...rest } = row; // never send secrets to students
  return rest;
};

const getEAssessments = async (req, res) => {
  try {
    const pool = req.pool;

    // A teacher must see: (a) assessments THEY created/own
    // (e_assessments.teacher_id, set from req.user.id in createEAssessment),
    // (b) assessments they didn't create but where an admin (or another
    // teacher) has assigned them one or more submissions to mark, via
    // e_assessment_submission_assignments, AND (c) assessments where the
    // admin picked them as a permitted question-setter (e_assessment_
    // question_setters) — this is the case that matters BEFORE any
    // submissions exist yet, since a teacher can't be assigned a
    // submission for an exam nobody has taken. Without (b)/(c) a teacher
    // who isn't the creator has no way to ever find the assessment.
    // Admin and sub_admin still see everything (needed for review/
    // approval). A student sees only assessments that actually target
    // them: either their own class directly (ea.class_id, matched via
    // Classes.name = Students.studentClass — the same name-matching
    // already used for the "assessment now open" notification), or a
    // whole-year assessment (ea.year_of_study matching their own
    // Students.yearOfStudy — see the ClassMultiSelect/year-of-study
    // work on the admin side) — AND only ones that are currently Active
    // (ea.active_status = 'Active') or UPCOMING (scheduled to open later,
    // see SQL_IS_UPCOMING; listed but not enterable). Approval status no
    // longer decides what a student sees; the Start/Stop toggle and the
    // schedule do.
    const isTeacher = req.user?.role === "teacher";
    const isStudent = req.user?.role === "student";
    // update 83: hand the teacher any new scripts of their own approved assessments
    if (isTeacher) await setterMarking.allocateToSetter(pool, { teacherId: toInt(req.user.id) });

    const request = pool.request();
    if (isTeacher) request.input("teacherId", sql.Int, toInt(req.user.id));
    if (isStudent) request.input("studentId", sql.Int, toInt(req.user.id));

    const result = await request.query(`
      SELECT ea.*, t.name AS teacher_name, c.name AS class_name,
        ${isTeacher ? "CASE WHEN ea.teacher_id = @teacherId THEN 0 ELSE 1 END" : "0"} AS assigned_only,
        (SELECT COUNT(*) FROM e_assessment_questions eq WHERE eq.e_assessment_id = ea.id) AS question_count,
        (SELECT COUNT(*) FROM e_assessment_submissions es WHERE es.e_assessment_id = ea.id) AS submission_count,
        (SELECT COUNT(*) FROM e_assessment_allowed_students al2 WHERE al2.e_assessment_id = ea.id) AS allowed_count,
        (SELECT TOP 1 sc.file_name FROM e_assessment_seb_configs sc WHERE sc.assessment_id = ea.id) AS seb_config_name
        ${isStudent ? `,
        sub.id AS my_submission_id, sub.status AS my_submission_status,
        sub.score AS my_score, sub.submitted_at AS my_submitted_at,
        CASE WHEN ${resitListedSql("mysess")} THEN 1 ELSE 0 END AS my_resit_allowed,
        ISNULL(mysess.attempt_no, 1) AS my_attempt_no,
        mysess.status AS my_session_status, mysess.resit_starts_at AS my_resit_starts_at,
        mysess.resit_expires_at AS my_resit_expires_at,
        CASE WHEN mysess.resit_expired_at IS NOT NULL OR (mysess.resit_allowed = 1 AND mysess.resit_expires_at IS NOT NULL AND mysess.resit_expires_at <= GETUTCDATE()) THEN 'expired'
             WHEN mysess.resit_allowed = 1 AND mysess.resit_starts_at IS NOT NULL AND mysess.resit_starts_at > GETUTCDATE() THEN 'scheduled'
             WHEN mysess.resit_allowed = 1 THEN 'open' ELSE NULL END AS my_resit_state` : ""}
        ,${SQL_SCHEDULE_STATE} AS schedule_state,
        CASE WHEN EXISTS (SELECT 1 FROM exam_subject_sessions xs JOIN main_examinations xm ON xm.id = xs.main_examination_id
                          WHERE xs.e_assessment_id = ea.id AND xm.status = 'archived') THEN 1 ELSE 0 END AS exam_archived,
        mx.main_exam_id, mx.main_exam_name,
        cte.name AS counts_to_exam_name -- update 79: the Main Examination this assessment counts towards
      FROM e_assessments ea
      LEFT JOIN Teachers t ON ea.teacher_id = t.id
      LEFT JOIN Classes c ON ea.class_id = c.id
      LEFT JOIN main_examinations cte ON cte.id = ea.counts_to_exam_id
      -- Round 10: a paper of a main examination is managed from the Examinations module;
      -- E-Assessments lists standalone assessments by default and links each paper back to its exam.
      OUTER APPLY (SELECT TOP 1 xs2.main_examination_id AS main_exam_id, xm2.name AS main_exam_name
                   FROM exam_subject_sessions xs2 JOIN main_examinations xm2 ON xm2.id = xs2.main_examination_id
                   WHERE xs2.e_assessment_id = ea.id ORDER BY xs2.id) mx
      ${isStudent ? `
      LEFT JOIN e_assessment_submissions sub
        ON sub.e_assessment_id = ea.id AND sub.student_id = @studentId
      LEFT JOIN e_assessment_exam_sessions mysess
        ON mysess.e_assessment_id = ea.id AND mysess.student_id = @studentId` : ""}
      ${isTeacher ? `
      WHERE ${notArchived("ea.id")} AND (ea.teacher_id = @teacherId
         OR EXISTS (
              SELECT 1
              FROM e_assessment_submissions s
              INNER JOIN e_assessment_submission_assignments aa
                ON aa.submission_id = s.id AND aa.teacher_id = @teacherId
              WHERE s.e_assessment_id = ea.id
            )
         OR EXISTS (
              SELECT 1 FROM e_assessment_answer_assignments axl
              WHERE axl.e_assessment_id = ea.id AND axl.teacher_id = @teacherId
            )
         OR EXISTS (
              SELECT 1 FROM e_assessment_question_setters qs
              WHERE qs.e_assessment_id = ea.id AND qs.teacher_id = @teacherId
            ))` : isStudent ? `
      WHERE NOT EXISTS (SELECT 1 FROM e_assessment_blocked_students dz
                        WHERE dz.student_id = @studentId)
        AND (
          (
            (
              ea.class_id IN (
                SELECT c2.id FROM Classes c2
                JOIN Students st ON st.studentClass = c2.name
                WHERE st.id = @studentId
              )
              OR ea.year_of_study = (SELECT yearOfStudy FROM Students WHERE id = @studentId)
            )
            AND ${SQL_ACTIVE_OR_UPCOMING}
            AND NOT (mysess.resit_expired_at IS NOT NULL OR (mysess.resit_allowed = 1 AND mysess.resit_expires_at IS NOT NULL AND mysess.resit_expires_at <= GETUTCDATE()))
            AND (ISNULL(ea.restrict_students, 0) = 0
                 OR EXISTS (SELECT 1 FROM e_assessment_allowed_students al
                            WHERE al.e_assessment_id = ea.id AND al.student_id = @studentId))
          )
          -- An explicit resit overrides class/year and the paper's allow-list, but
          -- never global student deactivation or its own start/expiry.
          OR ${resitListedSql("mysess")}
          -- A student's OWN marked papers stay listed for good: once a teacher has released the
          -- marks they must never vanish just because the paper was stopped / closed, the
          -- student moved to another class or year, or the access list changed. (Results
          -- Summary is built from this list; the marked paper itself is read by getStudentResult.)
          OR sub.status = 'released'
        )` : ""}
      ORDER BY ${isStudent ? `CASE WHEN ${SQL_IS_ACTIVE} THEN 0 ELSE 1 END, ea.available_from ASC, ` : ""}ea.id DESC
    `);
    // Paper-and-pen papers (delivery = 'paper', utils/paperExam.js) have no questions and are never
    // opened online, so they stay off every list of papers to sit, set or mark. Their released marks
    // count like any other: the student's Results summary asks for them with ?include_paper=1 and
    // gets each released paper mark (flagged paper: true; there is no marked paper to open).
    const withPaper = isStudent && String(req.query?.include_paper || "") === "1";
    const rows = (result.recordset || [])
      .filter((r) => r.delivery !== "paper" || (withPaper && String(r.my_submission_status || "").toLowerCase() === "released"))
      .map((r) => (r.delivery === "paper" ? { ...r, paper: true } : r))
      .map((r) => redactForRole(r, req.user?.role));

    // Attach each assessment's permitted question-setter teacher ids
    // (admin/sub_admin only need this — it's what pre-fills the "Teachers
    // allowed to add questions" picker when they reopen Edit) — plus their
    // names, so the assessment card's "Teacher" row can show who's actually
    // assigned to add questions instead of always reading "Not assigned"
    // (ea.teacher_id, which teacher_name above comes from, is the exam's
    // *owner/creator* and is usually blank for an admin-created assessment
    // — a completely separate thing from who was picked as a question setter).
    // update 81: a teacher gets them too, for the assessments they set (their Edit form shows the picker).
    const setterForTeacher = isTeacher && rows.some((r) => Number(r.assigned_only) === 0);
    if (rows.length && (setterForTeacher || ["admin", "sub_admin", "sub_admin_2", "module_admin"].includes(req.user?.role))) {
      const setterResult = await pool.request().query(`
        SELECT qs.e_assessment_id, qs.teacher_id, t.name AS teacher_name
        FROM e_assessment_question_setters qs
        LEFT JOIN Teachers t ON t.id = qs.teacher_id
      `);
      const idsByAssessment = {};
      const namesByAssessment = {};
      for (const s of setterResult.recordset || []) {
        (idsByAssessment[s.e_assessment_id] ||= []).push(s.teacher_id);
        (namesByAssessment[s.e_assessment_id] ||= []).push(s.teacher_name || `Teacher #${s.teacher_id}`);
      }
      for (const r of rows) {
        if (isTeacher && Number(r.assigned_only) !== 0) continue;
        r.question_setter_teacher_ids = idsByAssessment[r.id] || [];
        r.question_setter_names = namesByAssessment[r.id] || [];
      }
    }

    res.json(rows);
  } catch (err) {
    console.error("GET ASSESSMENTS ERROR:", err);
    res.status(500).json([]);
  }
};

// Public (no-auth) list for the /take-assessment picker. Returns
// { active: [...], upcoming: [...] }. Every currently Active or Upcoming
// assessment is listed (cover page optional). Times are sent as "seconds
// from now", computed by the database, so the browser's timezone never
// matters. No questions, passwords or other sensitive fields are returned.
const getPublicAssessmentCovers = async (req, res) => {
  try {
    const pool = req.pool;
    const result = await pool.request().query(`
      SELECT TOP 100 ea.id, ea.title, ea.subject, ea.duration_minutes,
        ea.cover_page_url, ea.cover_page_width, ea.cover_page_height,
        CONVERT(VARCHAR(16), ea.available_from, 126) AS start_label,
        CASE WHEN ea.available_from  IS NULL THEN NULL
             ELSE DATEDIFF(SECOND, GETDATE(), ea.available_from)  END AS seconds_until_start,
        CASE WHEN ea.available_until IS NULL THEN NULL
             ELSE DATEDIFF(SECOND, GETDATE(), ea.available_until) END AS seconds_until_end,
        ${SQL_SCHEDULE_STATE} AS schedule_state
      FROM e_assessments ea
      WHERE ${SQL_ACTIVE_OR_UPCOMING}
      ORDER BY CASE WHEN ${SQL_IS_ACTIVE} THEN 0 ELSE 1 END, ea.available_from ASC, ea.id DESC
    `);
    const rows = result.recordset || [];
    res.json({
      active: rows.filter((r) => r.schedule_state === "active"),
      upcoming: rows.filter((r) => r.schedule_state === "upcoming"),
    });
  } catch (err) {
    console.error("GET PUBLIC ASSESSMENT COVERS ERROR:", err);
    res.status(500).json({ active: [], upcoming: [], message: "Failed to load assessments" });
  }
};

/* =========================================================================
   STUDENT IDENTIFY (public) — step 1 of the /take-assessment picker.
   POST /e-assessments/public/identify   { username }   (username = the
   student's assessment number)

   Finds the student (searching every tenant DB, same as exam-login), and
   reports their name, school and whether their account is active. If it is,
   it also returns ONLY the active assessments THIS student may sit (class /
   year match, trainee access list, open/close window, deactivation), plus any
   closed paper they were granted a resit for. No passwords, questions or
   other sensitive fields are returned, and entering the exam still needs the
   exam password via /exam-login.
========================================================================= */
// Short in-memory cache (15s) so refreshes / double-clicks / the 60s background
// poll of one student don't each hit the database. Only successful lookups cached.
const identifyCache = new Map();
const IDENTIFY_TTL_MS = 15000;
const clearResitCaches = () => { identifyCache.clear(); examSessionsCache.clear(); };

const identifyStudentForExams = async (req, res) => {
  try {
    const username = String(req.body?.username || "").trim();
    if (!username || username.length > 60) {
      return res.status(400).json({ success: false, message: "Enter your assessment number." });
    }
    const cacheKey = username.toLowerCase();
    const cached = identifyCache.get(cacheKey);
    if (cached && Date.now() - cached.at < IDENTIFY_TTL_MS) {
      res.set("Cache-Control", "no-store");
      return res.json(cached.body);
    }

    let pool = null;
    let tenant = null;
    let student = null;
    for (const tenantKey of listTenantKeys()) {
      let candidatePool;
      try {
        candidatePool = await getPool(tenantKey);
        const r = await withTransientRetry(
          () => candidatePool.request()
            .input("username", sql.NVarChar, username)
            .query(`SELECT TOP 1 id, username, name, status, studentClass, yearOfStudy FROM Students WHERE username = @username`),
          { label: `identify:fetch-student:${tenantKey}` }
        );
        if (r.recordset.length) { pool = candidatePool; tenant = tenantKey; student = r.recordset[0]; break; }
      } catch (dbErr) {
        if (isTransientDbError && isTransientDbError(dbErr)) return respondDbBusy(res, dbErr);
        /* try next tenant */
      }
    }

    res.set("Cache-Control", "no-store");
    if (!student) {
      return res.status(404).json({ success: false, code: "NOT_FOUND", message: "We couldn't find that assessment number. Check it and try again." });
    }

    let schoolName = "";
    try {
      const sr = await pool.request().query(`SELECT TOP 1 schoolName FROM SchoolSettings WHERE id = 1`);
      schoolName = sr.recordset[0]?.schoolName || "";
    } catch (e) { /* school settings optional */ }

    const identity = { username: student.username, name: student.name || "", school: schoolName, class: student.studentClass || "" };

    if (!isActiveStudent(student.status)) {
      return res.json({
        success: true, active: false, student: identity, assessments: [],
        message: "Your account isn't active, so you can't sit for assessments. Please contact the school office.",
      });
    }

    const result = await pool.request()
      .input("cls", sql.NVarChar, student.studentClass || "")
      .input("yr", sql.NVarChar, student.yearOfStudy == null ? "" : String(student.yearOfStudy))
      .input("sid", sql.Int, student.id)
      .query(`
        SELECT TOP 100 ea.id, ea.title, ea.subject, ea.duration_minutes,
          ea.cover_page_url, ISNULL(ea.require_seb, 0) AS require_seb,
          CASE WHEN ${resitListedSql("mysess")} AND mysess.resit_expires_at IS NOT NULL
                 THEN DATEDIFF(SECOND, GETUTCDATE(), mysess.resit_expires_at)
               WHEN ${resitListedSql("mysess")} THEN NULL
               WHEN ea.available_until IS NULL THEN NULL
               ELSE DATEDIFF(SECOND, GETDATE(), ea.available_until) END AS seconds_until_end,
          CASE WHEN ${resitListedSql("mysess")} AND mysess.resit_starts_at IS NOT NULL
                 THEN DATEDIFF(SECOND, GETUTCDATE(), mysess.resit_starts_at) ELSE NULL END AS seconds_until_start,
          CASE WHEN ${resitListedSql("mysess")} THEN 1 ELSE 0 END AS is_resit,
          mysess.resit_starts_at, mysess.resit_expires_at,
          CASE WHEN mysess.resit_expired_at IS NOT NULL OR (${resitListedSql("mysess")} AND mysess.resit_expires_at IS NOT NULL AND mysess.resit_expires_at <= GETUTCDATE()) THEN 'expired'
               WHEN ${resitVisibleSql("mysess")} AND mysess.resit_starts_at > GETUTCDATE() THEN 'scheduled'
               WHEN ${resitVisibleSql("mysess")} THEN 'open' ELSE NULL END AS resit_state
        FROM e_assessments ea
        LEFT JOIN e_assessment_exam_sessions mysess ON mysess.e_assessment_id = ea.id AND mysess.student_id = @sid
        WHERE ${resitListedSql("mysess")}
          OR (${SQL_IS_ACTIVE}
              AND NOT (mysess.resit_expired_at IS NOT NULL OR (mysess.resit_allowed = 1 AND mysess.resit_expires_at IS NOT NULL AND mysess.resit_expires_at <= GETUTCDATE()))
              AND ((ea.class_id IS NULL AND ea.year_of_study IS NULL)
                   OR ea.class_id IN (SELECT c.id FROM Classes c WHERE c.name = @cls)
                   OR (ea.year_of_study IS NOT NULL AND CAST(ea.year_of_study AS NVARCHAR(20)) = @yr)
                   OR EXISTS (SELECT 1 FROM e_assessment_allowed_students al
                              WHERE al.e_assessment_id = ea.id AND al.student_id = @sid)))
        ORDER BY ea.id DESC
      `);

    const assessments = [];
    for (const row of result.recordset || []) {
      let allowed = true;
      let offline = false;
      if (row.is_resit && row.resit_state === "expired") { assessments.push({ ...row, require_seb: !!row.require_seb, offline: false }); continue; }
      try {
        const check = await checkStudentAccess(pool, row.id, student.id, { skipWindow: !!row.is_resit, allowOffline: !!row.is_resit, explicitResit: !!row.is_resit, tenant });
        // An offline paper stays on the list, flagged, so the student is sent to
        // the offline exams page instead of starting it online.
        offline = check.code === "OFFLINE_PAPER";
        allowed = !!check.allowed || offline;
      } catch (e) { allowed = true; } // a hiccup must not hide an exam; exam-login re-checks anyway
      if (allowed) assessments.push({ ...row, require_seb: !!row.require_seb, offline });
    }

    const body = { success: true, active: true, student: identity, assessments };
    if (identifyCache.size > 5000) identifyCache.clear();
    identifyCache.set(cacheKey, { at: Date.now(), body });
    return res.json(body);
  } catch (err) {
    console.error("IDENTIFY STUDENT ERROR:", err);
    return res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
  }
};

const getEAssessmentById = async (req, res) => {
  try {
    const pool = req.pool;
    const assessmentId = toInt(req.params.id);

    // A student may only ever fetch an assessment's content through the
    // exam-only session created by /e-assessments/exam-login (username +
    // this assessment's admin-set exam password) — and only for the exact
    // assessment that token was scoped to. A regular, otherwise-valid
    // student-portal login session is deliberately NOT enough on its own;
    // this is what stops a student who is simply logged into the portal
    // from opening someone else's — or even their own — exam without the
    // exam password.
    if (req.user?.role === "student") {
      if (!req.user.examOnly || req.user.examAssessmentId !== assessmentId) {
        return res.status(403).json({ message: "You must sign in with your username and this assessment's exam password to view it." });
      }
    }

    const assessmentResult = await pool.request()
      .input("id", sql.Int, assessmentId)
      .query(`
        SELECT ea.*, c.name AS class_name, t.name AS teacher_name
        FROM e_assessments ea
        LEFT JOIN Classes  c ON ea.class_id   = c.id
        LEFT JOIN Teachers t ON ea.teacher_id = t.id
        WHERE ea.id = @id
      `);

    if (!assessmentResult.recordset.length) {
      return res.status(404).json({ message: "Assessment not found" });
    }
    const assessment = redactForRole(assessmentResult.recordset[0], req.user?.role);

    // A student taking the exam gets their TRUE remaining time here,
    // computed server-side from when their session was first activated
    // — not the assessment's nominal duration. Without this, the
    // frontend's countdown has no way to know how much time has
    // already elapsed, and (see TakeEAssessment.jsx's enterActive())
    // would reset to the full duration on every refresh or resume —
    // letting a student reset their exam clock indefinitely just by
    // reloading the page or getting locked/unlocked.
    let remaining_seconds = null;
    if (req.user?.role === "student" && req.user.examOnly && req.user.examAssessmentId === assessmentId) {
      const totalSeconds = (assessment.duration_minutes || 30) * 60;
      // Time left on the DB clock, anchored to when the PAPER started (not
      // when this student logged in) — see utils/examClock.js.
      const sessionResult = await pool.request()
        .input("aid", sql.Int, assessmentId)
        .input("sid", sql.Int, req.user.id)
        .query(`
          SELECT CASE WHEN es.activated_at IS NOT NULL THEN ${secondsLeftSql("a", "es")} END AS seconds_left,
                 ${resitExpirySecondsSql("es")} AS resit_seconds_left,
                 es.status, es.resit_allowed, es.resit_starts_at, es.resit_expires_at, es.resit_expired_at
          FROM e_assessment_exam_sessions es
          INNER JOIN e_assessments a ON a.id = es.e_assessment_id
          WHERE es.e_assessment_id = @aid AND es.student_id = @sid
        `);
      const session = sessionResult.recordset[0];
      const scheduleError = resitAccessError(session);
      if (scheduleError) return res.status(scheduleError.status).json({ code: scheduleError.code, message: scheduleError.message });
      const left = session?.seconds_left;
      remaining_seconds = left == null ? totalSeconds : Math.max(0, Number(left));
      if (session?.resit_seconds_left != null) remaining_seconds = Math.min(remaining_seconds, Math.max(0, Number(session.resit_seconds_left)));
    }

    const questionResult = await pool.request()
      .input("id", sql.Int, assessmentId)
      .query(`
        SELECT q.id AS question_id, q.question_text, q.marks, q.correct_answer,
               q.question_type, o.option_label, o.option_text
        FROM e_assessment_questions q
        LEFT JOIN e_assessment_options o ON q.id = o.question_id
        WHERE q.e_assessment_id = @id
        ORDER BY q.id, o.option_label
      `);

    // Diagrams/photos attached to each question — fetched as a separate
    // query (like options above, joining it in directly would multiply
    // rows against the options join) and merged into the map below.
    const imageResult = await pool.request()
      .input("id", sql.Int, assessmentId)
      .query(`
        SELECT qi.question_id, qi.id, qi.image_url
        FROM e_assessment_question_images qi
        INNER JOIN e_assessment_questions q ON q.id = qi.question_id
        WHERE q.e_assessment_id = @id
        ORDER BY qi.question_id, qi.sort_order, qi.id
      `);
    const imagesByQuestion = {};
    imageResult.recordset.forEach((row) => {
      (imagesByQuestion[row.question_id] ||= []).push({ id: row.id, image_url: row.image_url });
    });

    // Students taking the exam must never receive the answer key —
    // only admin/teacher (building/marking the assessment) get it.
    const includeAnswers = STAFF_ROLES.includes(req.user?.role);

    const map = {};
    questionResult.recordset.forEach((row) => {
      if (!map[row.question_id]) {
        map[row.question_id] = {
          id: row.question_id,
          question_text: row.question_text,
          marks: row.marks,
          ...(includeAnswers ? { correct_answer: row.correct_answer } : {}),
          question_type: row.question_type || "mcq",
          options: [],
          images: imagesByQuestion[row.question_id] || [],
        };
      }
      if (row.option_label) {
        map[row.question_id].options.push({ option_label: row.option_label, option_text: row.option_text });
      }
    });

    res.json({ assessment, questions: Object.values(map), remaining_seconds });
  } catch (err) {
    console.error("GET ASSESSMENT ERROR:", err);
    res.status(500).json({ message: "Server Error" });
  }
};

/* =========================================================================
   STANDALONE EXAM LOGIN (no portal account session required)
   ─────────────────────────────────────────────────────────
   Body: { assessmentId, username, examPassword }

   Lets a student reach /take-assessment/:id directly (e.g. from a link
   shared by their teacher) using just their username + the exam
   password set on this specific assessment — no prior /login needed.

   Deliberately never responds with HTTP 401/403: the frontend's global
   axios interceptor treats any 401/403 as "session invalid" and wipes
   localStorage + redirects to /login, which would yank a student who
   was never logged in in the first place off of this page. Bad
   credentials here are reported as normal 400-level JSON instead.

   The issued token is a normal student JWT (so all the existing
   protect/authorize("student") routes work unchanged) plus two extra
   claims — examOnly + examAssessmentId — that scope it to this one
   assessment. See redactForRole/getEAssessmentById and the exam-only
   checks in startExamSession/submitEAssessment/getStudentResult below.
========================================================================= */

/* =========================================================================
   OFFLINE PAPER: one-click start (POST /e-assessments/public/offline-launch)
   Body { assessmentId, username }. No exam password here: the paper is
   encrypted with it, so the student types it on the offline exams page after
   the internet is off. This only checks that the paper is offline and that
   the student may download it today, then hands back a short-lived launch code
   (15 minutes, one computer) for the Safe Exam Browser file. The Safe Exam
   Browser and Desktop-only checks do not apply: nothing is sat online here,
   and the paper itself opens only inside Safe Exam Browser's offline page.
========================================================================= */
const offlineLaunch = async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const assessmentId = toInt(req.body && req.body.assessmentId);
    const username = String((req.body && req.body.username) || "").trim();
    if (!assessmentId || !username) {
      return res.status(400).json({ success: false, message: "Choose a paper and enter your assessment number." });
    }
    let pool = null, tenant = null, found = false;
    for (const tenantKey of listTenantKeys()) {
      const candidatePool = await getPool(tenantKey);
      let r;
      try {
        r = await withTransientRetry(
          () => candidatePool.request().input("id", sql.Int, assessmentId).query(`SELECT id FROM e_assessments WHERE id = @id`),
          { label: `offline-launch:fetch-assessment:${tenantKey}` }
        );
      } catch (dbErr) { return respondDbBusy(res, dbErr); }
      if (r.recordset.length) { pool = candidatePool; tenant = tenantKey; found = true; break; }
    }
    if (!found) return res.status(404).json({ success: false, message: "Assessment not found" });
    req.auditPool = pool;
    req.auditAssessmentId = assessmentId;

    let student;
    try {
      const sRes = await withTransientRetry(
        () => pool.request().input("username", sql.NVarChar, username)
          .query(`SELECT id, username, name, status FROM Students WHERE username = @username`),
        { label: "offline-launch:fetch-student" }
      );
      student = sRes.recordset[0];
    } catch (dbErr) { return respondDbBusy(res, dbErr); }
    if (!student) return res.status(400).json({ success: false, message: "No student account found with that assessment number." });
    req.auditActor = { id: student.id, username: student.username };
    if (!isActiveStudent(student.status)) {
      return res.status(400).json({ success: false, code: "STUDENT_INACTIVE", message: "Your account isn't active, so you can't take this assessment. Please contact the school office." });
    }

    let offlinePaper = false;
    try { offlinePaper = await isOfflinePaper(pool, assessmentId, tenant); }
    catch (dbErr) { return respondDbBusy(res, dbErr); }
    if (!offlinePaper) {
      return res.status(400).json({ success: false, code: "NOT_OFFLINE", online: true, message: "This paper is no longer set to be sat offline. Open it from Take assessment and start it online." });
    }

    const OS = require("../services/offlineExams/service");
    const offlineRepo = require("../services/offlineExams/repo");
    let acc;
    try { acc = await checkStudentAccess(pool, assessmentId, student.id, { skipWindow: true, allowOffline: true, tenant }); }
    catch (dbErr) { return respondDbBusy(res, dbErr); }
    if (!acc.allowed) return res.status(400).json({ success: false, code: acc.code, message: acc.message });
    try { await OS.assertDownloadable(pool, offlineRepo, { assessmentId, studentId: student.id }); }
    catch (e) {
      if (e instanceof OS.OfflineError) return res.status(400).json({ success: false, code: e.code, message: e.message });
      return respondDbBusy(res, e);
    }
    return res.json({
      success: true,
      offline: true,
      launch_code: OS.signLaunch({ tenant, studentId: student.id, assessmentId }),
      launch_minutes: OS.LAUNCH_MINUTES,
    });
  } catch (err) {
    console.error("OFFLINE LAUNCH ERROR:", err);
    return res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
  }
};

const examLogin = async (req, res) => {
  try {
    const assessmentId = toInt(req.body.assessmentId);
    const username = (req.body.username || "").trim();
    const examPassword = (req.body.examPassword || "").trim();

    if (!assessmentId || !username || !examPassword) {
      return res.status(400).json({ success: false, message: "Assessment, username and exam password are all required" });
    }

    // MULTI-TENANT: there's no JWT yet at this point (that's the whole
    // point of exam-login — a student reaches it via a shared link with
    // no prior /login), so server.js's DB middleware has no tenant hint
    // and req.pool is just the "default" tenant. The assessment could
    // live in ANY configured tenant DB, so try each one in turn (same
    // pattern as routes/auth.js's POST /login) until the assessment id is
    // found, then look the student up in THAT SAME tenant's Students
    // table — a student's account and the assessment they're sitting
    // always live in one database together, never split across two.
    let pool = null;
    let tenant = null;
    let assessment = null;

    for (const tenantKey of listTenantKeys()) {
      const candidatePool = await getPool(tenantKey);

      // Both queries below are wrapped in withTransientRetry: under a login
      // burst, the pool can be momentarily saturated (all DB_POOL_MAX
      // connections busy) — that surfaces as a pool-acquire-timeout error,
      // not a real query failure, so one quick retry after a short backoff
      // is safe and often succeeds once a connection frees up. This never
      // retries on bad credentials/validation, since those aren't thrown
      // errors here at all — see isTransientDbError.
      let aRes;
      try {
        aRes = await withTransientRetry(
          () => candidatePool.request()
            .input("id", sql.Int, assessmentId)
            .query(`SELECT id, title, subject, duration_minutes, class_id, status, active_status, exam_password FROM e_assessments WHERE id = @id`),
          { label: `exam-login:fetch-assessment:${tenantKey}` }
        );
      } catch (dbErr) {
        return respondDbBusy(res, dbErr);
      }

      if (aRes.recordset.length) {
        pool = candidatePool;
        tenant = tenantKey;
        assessment = aRes.recordset[0];
        break;
      }
    }

    if (!assessment) {
      return res.status(404).json({ success: false, message: "Assessment not found" });
    }

    // Activity log: no JWT exists yet, and req.pool is only the default
    // tenant — tell the logger which tenant DB/assessment this really is.
    req.auditPool = pool;
    req.auditAssessmentId = assessment.id;

    if (!assessment.exam_password) {
      return res.status(400).json({ success: false, message: "This assessment has no exam password configured. Ask your teacher to set one, or log in to the student portal normally." });
    }
    if (assessment.exam_password !== examPassword) {
      return res.status(400).json({ success: false, message: "Incorrect exam password" });
    }
    // ACCOUNT STATUS: the moment the exam password is accepted, look the
    // trainee up and refuse an inactive account before anything else (paper
    // active check, device/SEB checks, token). Blank status = active so
    // legacy rows aren't locked out; anything else (inactive, graduated,
    // suspended...) is refused. 400 on purpose, like the other login errors.
    let sRes;
    try {
      sRes = await withTransientRetry(
        () => pool.request()
          .input("username", sql.NVarChar, username)
          .query(`SELECT id, username, name, status FROM Students WHERE username = @username`),
        { label: "exam-login:fetch-student" }
      );
    } catch (dbErr) {
      return respondDbBusy(res, dbErr);
    }

    if (!sRes.recordset.length) {
      return res.status(400).json({ success: false, message: "No student account found with that username" });
    }
    const student = sRes.recordset[0];
    req.auditActor = { id: student.id, username: student.username };

    if (!isActiveStudent(student.status)) {
      return res.status(400).json({
        success: false,
        code: "STUDENT_INACTIVE",
        message: "Your account isn't active, so you can't take this assessment. Please contact the school office.",
      });
    }

    let resit;
    try { resit = await getResitAccess(pool, assessment.id, student.id); }
    catch (dbErr) { return respondDbBusy(res, dbErr); }
    if (resit.error) return res.status(resit.error.status).json({ success: false, code: resit.error.code, message: resit.error.message });

    // OFFLINE PAPER: the exam password is right, so instead of an online exam
    // session hand back a short-lived launch code. The student site puts it in
    // the Safe Exam Browser file; the offline exams page swaps it for the paper
    // (POST /offline-exams/launch), so the download starts by itself. Checked
    // before the Start/Stop and SEB checks: the paper is sat offline, in SEB,
    // and opens at its own time on the offline page. A granted replay or a
    // session already running online carries on online (below), as before.
    {
      let offlinePaper = false;
      try { offlinePaper = await isOfflinePaper(pool, assessment.id, tenant); }
      catch (dbErr) { return respondDbBusy(res, dbErr); }
      if (offlinePaper) {
        let online = resit.open;
        try {
          if (!online) {
            const live = await pool.request().input("aid", sql.Int, assessment.id).input("sid", sql.Int, student.id)
              .query(`SELECT TOP 1 1 AS x FROM e_assessment_exam_sessions WHERE e_assessment_id = @aid AND student_id = @sid AND status = 'active'`);
            online = !!live.recordset.length;
          }
        } catch (dbErr) { return respondDbBusy(res, dbErr); }
        if (!online) {
          const OS = require("../services/offlineExams/service");
          const offlineRepo = require("../services/offlineExams/repo");
          let acc;
          try { acc = await checkStudentAccess(pool, assessment.id, student.id, { skipWindow: true, allowOffline: true, tenant }); }
          catch (dbErr) { return respondDbBusy(res, dbErr); }
          if (!acc.allowed) return res.status(400).json({ success: false, code: acc.code, message: acc.message });
          try { await OS.assertDownloadable(pool, offlineRepo, { assessmentId: assessment.id, studentId: student.id }); }
          catch (e) {
            if (e instanceof OS.OfflineError) return res.status(400).json({ success: false, code: e.code, message: e.message });
            return respondDbBusy(res, e);
          }
          res.set("Cache-Control", "no-store");
          return res.json({
            success: false,
            offline: true,
            code: "OFFLINE_PAPER",
            launch_code: OS.signLaunch({ tenant, studentId: student.id, assessmentId: assessment.id }),
            launch_minutes: OS.LAUNCH_MINUTES,
            message: "This paper is sat offline in Safe Exam Browser. It downloads by itself when Safe Exam Browser opens.",
          });
        }
      }
    }

    // Only the Start/Stop (active_status) toggle decides whether students
    // can enter — approval status is no longer checked here. Strict
    // comparison on purpose: a NULL active_status is NOT treated as active,
    // matching the student list query in getEAssessments.
    // Exception: a student who was granted a resit / replay of a closed paper.
    const replayEntry = resit.open;
    if (assessment.active_status !== "Active" && !replayEntry) {
      return res.status(400).json({ success: false, message: "This assessment isn't active right now." });
    }

    // Desktop-only switch: reject phones/tablets before any token is issued.
    const deviceCheck = await checkDesktopOnly(req, pool, tenant, assessment.id, { username });
    if (deviceCheck.blocked) return sendBlocked(res, deviceCheck.device);

    // Safe Exam Browser switch: refuse to issue a token to any other browser.
    const sebCheck = await checkSeb(req, pool, tenant, assessment.id, { username });
    if (sebCheck.blocked) return sendSebBlocked(res, sebCheck.stale, sebCheck.kioskInvalid);

    // Trainee access list + open/close window (see utils/examAccess.js).
    // 400 (never 401/403) on purpose — see the note above this function.
    let accessCheck;
    try {
      // A granted replay is allowed outside the paper's open/close window.
      const pendingResit = replayEntry;
      // Offline paper: no online sign-in, except a session already running
      // online or a replay an admin granted (both handled online as before).
      let liveOnline = false;
      if (!pendingResit) {
        const live = await pool.request().input("aid", sql.Int, assessment.id).input("sid", sql.Int, student.id)
          .query(`SELECT TOP 1 1 AS x FROM e_assessment_exam_sessions WHERE e_assessment_id = @aid AND student_id = @sid AND status = 'active'`)
          .catch(() => ({ recordset: [] }));
        liveOnline = !!live.recordset.length;
      }
      accessCheck = await checkStudentAccess(pool, assessment.id, student.id, { skipWindow: pendingResit, allowOffline: pendingResit || liveOnline, explicitResit: pendingResit, tenant });
    }
    catch (dbErr) { return respondDbBusy(res, dbErr); }
    if (!accessCheck.allowed) {
      return res.status(400).json({ success: false, code: accessCheck.code, offline: !!accessCheck.offline, message: accessCheck.message });
    }

    // Short-lived on purpose: just long enough to sit the exam, not a
    // standing session. duration_minutes + 20 min buffer, clamped.
    const minutes = Math.min(Math.max((assessment.duration_minutes || 30) + 20, 30), 240);

    const token = jwt.sign(
      {
        id: student.id,
        username: student.username,
        role: "student",
        permissions: [],
        source: "Students",
        tenant,
        mustChangePassword: false,
        examOnly: true,
        examAssessmentId: assessment.id,
      },
      process.env.JWT_SECRET || "doravo_core_secret",
      { expiresIn: `${minutes}m` }
    );

    return res.json({
      success: true,
      token,
      user: {
        id: student.id,
        username: student.username,
        name: student.name || "",
        role: "student",
        permissions: [],
        source: "Students",
        tenant,
        mustChangePassword: false,
        examOnly: true,
        examAssessmentId: assessment.id,
      },
      assessment: {
        id: assessment.id,
        title: assessment.title,
        subject: assessment.subject,
        duration_minutes: assessment.duration_minutes,
      },
    });
  } catch (err) {
    console.error("EXAM LOGIN ERROR:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};


/* =========================================================================
   QUESTIONS
========================================================================= */

// Shared gate for add/update/delete question actions. Admin/sub_admin
// always pass. A teacher passes only if they created the assessment
// (legacy path) OR the admin explicitly picked them as a permitted
// question-setter in e_assessment_question_setters. Returns
// { ok: true } or { ok: false, status, message } for the caller to
// respond with directly.
async function canManageAssessmentQuestions(pool, req, e_assessmentId) {
  const role = req.user?.role;
  if (["admin", "sub_admin", "sub_admin_2", "module_admin"].includes(role)) return { ok: true };

  const teacherId = toInt(req.user?.id);
  const result = await pool.request()
    .input("id", sql.Int, e_assessmentId)
    .input("teacherId", sql.Int, teacherId)
    .query(`
      SELECT
        (SELECT teacher_id FROM e_assessments WHERE id = @id) AS owner_teacher_id,
        (SELECT COUNT(*) FROM e_assessment_question_setters
          WHERE e_assessment_id = @id AND teacher_id = @teacherId) AS is_setter
    `);
  const row = result.recordset[0];
  if (!row || row.owner_teacher_id == null) {
    return { ok: false, status: 404, message: "Assessment not found" };
  }
  if (row.owner_teacher_id === teacherId || row.is_setter > 0) {
    return { ok: true };
  }
  return {
    ok: false, status: 403,
    message: "You have not been assigned to add questions to this assessment.",
  };
}

// Shared insert logic behind addEAssessmentQuestion (one question, typed
// in by hand) and bulkAddQuestions (many questions at once, from the Word
// document importer) — both need exactly the same question-row + options
// + images insert, just called a different number of times.
async function insertQuestionRow(pool, e_assessmentId, payload) {
  const { question_text, marks, options, correct_answer, question_type, time_limit, marking_guide, images } = payload;
  const type = question_type === "essay" ? "essay" : "mcq";

  const questionResult = await pool.request()
    .input("e_assessment_id", sql.Int, e_assessmentId)
    .input("question_text", sql.NVarChar(sql.MAX), question_text)
    .input("marks", sql.Int, marks || 1)
    .input("correct_answer", sql.NVarChar(sql.MAX), type === "mcq" ? correct_answer || null : null)
    .input("marking_guide", sql.NVarChar(sql.MAX), type === "essay" ? marking_guide || null : null)
    .input("question_type", sql.NVarChar(50), type)
    .input("time_limit", sql.Int, time_limit || 60)
    .query(`
      INSERT INTO e_assessment_questions
        (e_assessment_id, question_text, question_type, marks, time_limit, correct_answer, marking_guide)
      OUTPUT INSERTED.id
      VALUES
        (@e_assessment_id, @question_text, @question_type, @marks, @time_limit, @correct_answer, @marking_guide)
    `);

  const questionId = questionResult.recordset[0].id;

  if (type === "mcq" && Array.isArray(options)) {
    for (const o of options) {
      await pool.request()
        .input("question_id", sql.Int, questionId)
        .input("option_label", sql.NVarChar(10), o.label || o.option_label)
        .input("option_text", sql.NVarChar(sql.MAX), o.text || o.option_text)
        .query(`
          INSERT INTO e_assessment_options (question_id, option_label, option_text)
          VALUES (@question_id, @option_label, @option_text)
        `);
    }
  }

  if (Array.isArray(images)) {
    let sortOrder = 0;
    for (const img of images) {
      const url = typeof img === "string" ? img : img?.image_url || img?.url;
      if (!url) continue;
      await pool.request()
        .input("question_id", sql.Int, questionId)
        .input("image_url", sql.NVarChar(500), url)
        .input("sort_order", sql.Int, sortOrder++)
        .query(`
          INSERT INTO e_assessment_question_images (question_id, image_url, sort_order)
          VALUES (@question_id, @image_url, @sort_order)
        `);
    }
  }

  return { questionId, type };
}

const addEAssessmentQuestion = async (req, res) => {
  try {
    const pool = req.pool;
    const e_assessmentId = toInt(req.params.id);
    const { question_text } = req.body;

    if (!e_assessmentId || !question_text) {
      return res.status(400).json({ message: "Missing required fields" });
    }

    const permission = await canManageAssessmentQuestions(pool, req, e_assessmentId);
    if (!permission.ok) {
      return res.status(permission.status).json({ message: permission.message });
    }

    // Enforce the admin-set "add questions by" deadline server-side —
    // the frontend disables the button too, but that alone can always be
    // bypassed by calling the API directly, so the real gate lives here.
    const deadlineCheck = await pool.request().input("id", sql.Int, e_assessmentId)
      .query(`SELECT questions_deadline FROM e_assessments WHERE id = @id`);
    if (!deadlineCheck.recordset.length) {
      return res.status(404).json({ message: "Assessment not found" });
    }
    const deadline = deadlineCheck.recordset[0].questions_deadline;
    if (deadline && new Date(deadline) < new Date()) {
      return res.status(403).json({
        message: `The deadline to add questions to this assessment passed on ${new Date(deadline).toLocaleString()}.`,
      });
    }

    const { questionId, type } = await insertQuestionRow(pool, e_assessmentId, req.body);

    res.json({ success: true, question_id: questionId, question_type: type });
  } catch (err) {
    console.error("ADD QUESTION ERROR:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

// Bulk version of the above — used by the "Import from Word Document"
// flow in AddQuestions.jsx. The teacher previews/edits the parsed
// questions client-side first (parseQuestionsDocx never writes to the
// e_assessment_questions table itself, only to disk for images), then
// this endpoint saves the reviewed list in one call. Same deadline gate
// as addEAssessmentQuestion, checked once up front rather than per
// question.
const bulkAddQuestions = async (req, res) => {
  try {
    const pool = req.pool;
    const e_assessmentId = toInt(req.params.id);
    const questions = Array.isArray(req.body.questions) ? req.body.questions : [];

    if (!e_assessmentId || !questions.length) {
      return res.status(400).json({ message: "No questions to import" });
    }

    const permission = await canManageAssessmentQuestions(pool, req, e_assessmentId);
    if (!permission.ok) {
      return res.status(permission.status).json({ message: permission.message });
    }

    const deadlineCheck = await pool.request().input("id", sql.Int, e_assessmentId)
      .query(`SELECT questions_deadline FROM e_assessments WHERE id = @id`);
    if (!deadlineCheck.recordset.length) {
      return res.status(404).json({ message: "Assessment not found" });
    }
    const deadline = deadlineCheck.recordset[0].questions_deadline;
    if (deadline && new Date(deadline) < new Date()) {
      return res.status(403).json({
        message: `The deadline to add questions to this assessment passed on ${new Date(deadline).toLocaleString()}.`,
      });
    }

    let imported = 0;
    for (const q of questions) {
      if (!q || !String(q.question_text || "").trim()) continue;
      await insertQuestionRow(pool, e_assessmentId, q);
      imported++;
    }

    res.json({ success: true, imported });
  } catch (err) {
    console.error("BULK ADD QUESTIONS ERROR:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/* =========================================================================
   QUESTION IMAGES (diagrams/photos attached to a single question)
========================================================================= */
const uploadQuestionImages = async (req, res) => {
  try {
    const pool = req.pool;
    const questionId = toInt(req.params.questionId);
    if (!questionId) return res.status(400).json({ message: "Invalid question ID" });
    if (!req.files || !req.files.length) {
      return res.status(400).json({ message: "No images uploaded" });
    }

    const parent = await pool.request().input("id", sql.Int, questionId)
      .query(`SELECT e_assessment_id FROM e_assessment_questions WHERE id = @id`);
    if (!parent.recordset.length) {
      return res.status(404).json({ success: false, message: "Question not found" });
    }
    const permission = await canManageAssessmentQuestions(pool, req, parent.recordset[0].e_assessment_id);
    if (!permission.ok) {
      return res.status(permission.status).json({ success: false, message: permission.message });
    }

    const countResult = await pool.request().input("id", sql.Int, questionId)
      .query(`SELECT COUNT(*) AS c, ISNULL(MAX(sort_order), -1) AS maxOrder FROM e_assessment_question_images WHERE question_id = @id`);
    let sortOrder = countResult.recordset[0].maxOrder + 1;

    const inserted = [];
    for (const file of req.files) {
      const url = questionImageUrlFor(file.filename);
      const result = await pool.request()
        .input("question_id", sql.Int, questionId)
        .input("image_url", sql.NVarChar(500), url)
        .input("sort_order", sql.Int, sortOrder++)
        .query(`
          INSERT INTO e_assessment_question_images (question_id, image_url, sort_order)
          OUTPUT INSERTED.id
          VALUES (@question_id, @image_url, @sort_order)
        `);
      inserted.push({ id: result.recordset[0].id, image_url: url });
    }

    res.json({ success: true, images: inserted });
  } catch (err) {
    console.error("UPLOAD QUESTION IMAGES ERROR:", err);
    res.status(500).json({ success: false, message: err.message || "Image upload failed" });
  }
};

const deleteQuestionImage = async (req, res) => {
  try {
    const pool = req.pool;
    const questionId = toInt(req.params.questionId);
    const imageId = toInt(req.params.imageId);
    if (!questionId || !imageId) return res.status(400).json({ message: "Invalid ID" });

    const parent = await pool.request().input("id", sql.Int, questionId)
      .query(`SELECT e_assessment_id FROM e_assessment_questions WHERE id = @id`);
    if (!parent.recordset.length) {
      return res.status(404).json({ success: false, message: "Question not found" });
    }
    const permission = await canManageAssessmentQuestions(pool, req, parent.recordset[0].e_assessment_id);
    if (!permission.ok) {
      return res.status(permission.status).json({ success: false, message: permission.message });
    }

    const imgResult = await pool.request()
      .input("id", sql.Int, imageId)
      .input("qid", sql.Int, questionId)
      .query(`SELECT image_url FROM e_assessment_question_images WHERE id = @id AND question_id = @qid`);
    if (!imgResult.recordset.length) {
      return res.status(404).json({ success: false, message: "Image not found" });
    }

    await pool.request().input("id", sql.Int, imageId)
      .query(`DELETE FROM e_assessment_question_images WHERE id = @id`);

    deleteQuestionImageByUrl(imgResult.recordset[0].image_url);

    res.json({ success: true });
  } catch (err) {
    console.error("DELETE QUESTION IMAGE ERROR:", err);
    res.status(500).json({ success: false, message: err.message || "Image removal failed" });
  }
};

/* =========================================================================
   IMPORT QUESTIONS FROM A WORD DOCUMENT (.docx)
   ─────────────────────────────────────────────
   Lets a teacher upload a question paper they already have as a Word
   document instead of retyping every question by hand. This endpoint
   only PARSES the document and returns the result for the teacher to
   review/edit on the frontend — nothing is saved to
   e_assessment_questions until they confirm via POST .../questions/bulk
   (bulkAddQuestions above). Any diagrams embedded in the document ARE
   written to disk immediately (uploads/question-images) so the preview
   can show them; if the teacher discards a parsed question before
   importing, its image file is simply left orphaned on disk — the same
   trade-off this codebase already accepts elsewhere for uploaded files
   that end up unused.

   Expected document format (plain text, one question per block):

     Q1: What is the capital of France? (2 marks)
     A) Paris
     B) London
     C) Berlin
     D) Madrid
     Answer: A

     Q2: Explain the water cycle shown below. (5 marks)
     [Essay]
     Marking guide: Should mention evaporation, condensation, precipitation.

   - A line starting "Q<number>" (optionally "Question") starts a new
     question. A trailing "(N marks)" on that line sets its marks.
   - Lines "A) ..." / "B. ..." etc. become MCQ options.
   - A line "Answer: <letter>" sets the correct option and marks the
     question as MCQ.
   - A line "[Essay]" forces the question to be treated as essay even if
     it has option-like lines.
   - A line "Marking guide: ..." sets the essay marking guide.
   - Any image in a paragraph is attached to whichever question that
     paragraph falls under.

   Questions that come out MCQ with no recognised "Answer:" line are
   still returned (flagged with needs_review) rather than dropped, so
   the teacher can fix them in the preview instead of silently losing
   a question.
========================================================================= */
const QUESTION_LINE_RE = /^Q(?:uestion)?\s*\.?\s*(\d+)[:.)\-]?\s*(.*)$/i;
const OPTION_LINE_RE = /^([A-Za-z])[).]\s+(.*)$/;
const ANSWER_LINE_RE = /^Answer\s*[:\-]?\s*([A-Za-z])\b/i;
const ESSAY_MARKER_RE = /^\[?\s*Essay\s*\]?$/i;
const MARKING_GUIDE_RE = /^Marking\s*guide\s*[:\-]?\s*(.*)$/i;
const TRAILING_MARKS_RE = /\(\s*(\d+)\s*marks?\s*\)\s*$/i;
const IMG_SRC_RE = /<img[^>]*src="([^"]+)"[^>]*>/gi;

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function finalizeParsedQuestion(q) {
  if (!q) return null;
  const hasOptions = q.options.length >= 2;
  let type = q.forceType || (hasOptions ? "mcq" : "essay");
  let needs_review = false;

  if (type === "mcq" && !q.correct_answer) {
    needs_review = true; // parsed as MCQ but no "Answer:" line found
  }
  if (type === "mcq" && !hasOptions) {
    // marked essay-with-answer-line by mistake, or malformed — fall back
    type = "essay";
  }

  return {
    question_text: q.textParts.join(" ").trim() || "(untitled question)",
    question_type: type,
    marks: q.marks || 1,
    options: type === "mcq" ? q.options : [],
    correct_answer: type === "mcq" ? (q.correct_answer || null) : null,
    marking_guide: type === "essay" ? (q.markingGuideParts.join(" ").trim() || null) : null,
    images: q.images,
    needs_review,
  };
}

const parseQuestionsDocx = async (req, res) => {
  try {
    const pool = req.pool;
    const e_assessmentId = toInt(req.params.id);
    if (!e_assessmentId) return res.status(400).json({ message: "Invalid assessment ID" });
    if (!req.file) return res.status(400).json({ message: "No document uploaded" });

    const permission = await canManageAssessmentQuestions(pool, req, e_assessmentId);
    if (!permission.ok) {
      return res.status(permission.status).json({ message: permission.message });
    }

    const QUESTION_IMAGES_DIR = questionImagesDir(req);
    const extByType = {
      "image/png": ".png", "image/jpeg": ".jpg", "image/jpg": ".jpg",
      "image/gif": ".gif", "image/bmp": ".bmp", "image/webp": ".webp",
    };

    const mammothOptions = {
      // Uploaded DOCX style maps are untrusted and are not used by the question importer.
      includeEmbeddedStyleMap: false,
      convertImage: mammoth.images.imgElement((image) =>
        image.read().then((buffer) => {
          const ext = extByType[image.contentType] || ".png";
          const filename = `${Date.now()}-${crypto.randomInt(0, 1e9)}${ext}`;
          fs.writeFileSync(path.join(QUESTION_IMAGES_DIR, filename), buffer);
          return { src: questionImageUrlFor(filename) };
        })
      ),
    };

    const result = await mammoth.convertToHtml({ buffer: req.file.buffer }, mammothOptions);
    const html = result.value || "";

    // Walk the document's paragraphs/list items in order — each becomes
    // one "line" of text plus any images it contains.
    const blocks = [...html.matchAll(/<p[^>]*>([\s\S]*?)<\/p>|<li[^>]*>([\s\S]*?)<\/li>/gi)]
      .map((m) => m[1] ?? m[2] ?? "");

    const questions = [];
    let current = null;
    let inMarkingGuide = false;

    for (const block of blocks) {
      const images = [...block.matchAll(IMG_SRC_RE)].map((m) => m[1]);
      const text = decodeHtmlEntities(block.replace(/<[^>]+>/g, "")).trim();

      const qMatch = text.match(QUESTION_LINE_RE);
      if (qMatch) {
        if (current) questions.push(current);
        let stem = qMatch[2] || "";
        let marks = 1;
        const marksMatch = stem.match(TRAILING_MARKS_RE);
        if (marksMatch) {
          marks = toInt(marksMatch[1]) || 1;
          stem = stem.replace(TRAILING_MARKS_RE, "").trim();
        }
        current = {
          textParts: stem ? [stem] : [],
          marks,
          options: [],
          correct_answer: null,
          forceType: null,
          markingGuideParts: [],
          images: [...images],
        };
        inMarkingGuide = false;
        continue;
      }

      if (!current) continue; // stray text before the first "Q..." line — ignore

      if (images.length) current.images.push(...images);

      if (ESSAY_MARKER_RE.test(text)) {
        current.forceType = "essay";
        continue;
      }

      const answerMatch = text.match(ANSWER_LINE_RE);
      if (answerMatch) {
        current.correct_answer = answerMatch[1].toUpperCase();
        inMarkingGuide = false;
        continue;
      }

      const guideMatch = text.match(MARKING_GUIDE_RE);
      if (guideMatch) {
        inMarkingGuide = true;
        if (guideMatch[1]) current.markingGuideParts.push(guideMatch[1]);
        continue;
      }

      const optMatch = !inMarkingGuide && text.match(OPTION_LINE_RE);
      if (optMatch && current.forceType !== "essay") {
        current.options.push({ label: optMatch[1].toUpperCase(), text: optMatch[2].trim() });
        continue;
      }

      if (!text) continue; // blank separator line

      if (inMarkingGuide) {
        current.markingGuideParts.push(text);
      } else if (!current.options.length) {
        // continuation of a multi-line question stem
        current.textParts.push(text);
      }
      // stray lines after options have started (and before "Answer:")
      // are otherwise ignored — safest default for an unrecognised format
    }
    if (current) questions.push(current);

    const parsed = questions.map(finalizeParsedQuestion).filter(Boolean);

    res.json({
      success: true,
      questions: parsed,
      warning: parsed.length === 0
        ? "No questions were recognised in this document. Make sure each question starts with \"Q1:\", \"Q2:\", etc."
        : undefined,
    });
  } catch (err) {
    console.error("PARSE QUESTIONS DOCX ERROR:", err);
    res.status(500).json({ success: false, message: err.message || "Failed to read that document" });
  }
};

/* Subjects that are identified as an Art & Craft paper automatically. Word
   boundaries keep "Party", "Smart" or "Earth" from matching. */
const ART_SUBJECT_RE = /\b(art|arts|craft|crafts|visual art|visual arts|creative arts?|fine art|art\s*(and|&)\s*craft|art\s*(and|&)\s*design)\b/i;

/* ---- music paper helpers: marker overlays + model answer sheet ---------- */
const PNG_DATA_URL_RE = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/;
const MAX_SHEET_CHARS = 1_500_000;
const MAX_SHEETS = 3;
// Keep only well-formed PNG data URLs (never trust the client), max 3, each size-capped.
const cleanPngList = (list) => (Array.isArray(list) ? list : [])
  .map((v) => (typeof v === "string" ? v : v?.png))
  .filter((v) => typeof v === "string" && v.length <= MAX_SHEET_CHARS && PNG_DATA_URL_RE.test(v))
  .slice(0, MAX_SHEETS);
const parseMusicAnnotations = (raw) => {
  if (!raw) return [];
  try { const a = JSON.parse(raw); return Array.isArray(a) ? a.map((v) => (typeof v === "string" && PNG_DATA_URL_RE.test(v) ? v : "")) : []; }
  catch { return []; }
};

const getAssessmentQuestions = async (req, res) => {
  try {
    const pool = req.pool;
    const assessmentId = toInt(req.params.id);

    // Same rule as getEAssessmentById: a student only ever sees a paper through the exam-only session
    // for THAT assessment (exam-login with its exam password). Without this, any student logged into
    // the portal could read any paper (e.g. tomorrow's exam) via GET /e-assessments/:id/questions.
    // No student screen calls this route; staff are unaffected.
    if (String(req.user?.role || "").toLowerCase() === "student") {
      if (!req.user.examOnly || req.user.examAssessmentId !== assessmentId) {
        return res.status(403).json({ message: "You must sign in with your username and this assessment's exam password to view it." });
      }
    }

    const result = await pool.request()
      .input("assessmentId", sql.Int, assessmentId)
      .query(`
        SELECT q.id, q.question_text, q.marks, q.correct_answer, q.marking_guide,
               q.question_type, q.model_answer_sheet, o.option_label, o.option_text
        FROM e_assessment_questions q
        LEFT JOIN e_assessment_options o ON q.id = o.question_id
        WHERE q.e_assessment_id = @assessmentId
        ORDER BY q.id
      `);
    // The model answer is for staff only — never sent to a student sitting the exam.
    const isStaffViewer = req.user?.role && req.user.role !== "student" && !req.user?.examOnly;

    const imageResult = await pool.request()
      .input("assessmentId", sql.Int, assessmentId)
      .query(`
        SELECT qi.question_id, qi.id, qi.image_url
        FROM e_assessment_question_images qi
        INNER JOIN e_assessment_questions q ON q.id = qi.question_id
        WHERE q.e_assessment_id = @assessmentId
        ORDER BY qi.question_id, qi.sort_order, qi.id
      `);
    const imagesByQuestion = {};
    imageResult.recordset.forEach((row) => {
      (imagesByQuestion[row.question_id] ||= []).push({ id: row.id, image_url: row.image_url });
    });

    const map = {};
    result.recordset.forEach((row) => {
      if (!map[row.id]) {
        map[row.id] = {
          id: row.id,
          question_text: row.question_text,
          marks: row.marks,
          correct_answer: row.correct_answer,
          marking_guide: row.marking_guide,
          question_type: row.question_type || "mcq",
          ...(isStaffViewer ? { model_answer_sheet: row.model_answer_sheet || null } : {}),
          options: [],
          images: imagesByQuestion[row.id] || [],
        };
      }
      if (row.option_label) {
        map[row.id].options.push({ option_label: row.option_label, option_text: row.option_text });
      }
    });

    res.json(Object.values(map));
  } catch (err) {
    console.error("GET QUESTIONS ERROR:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

const updateQuestion = async (req, res) => {
  try {
    const pool = req.pool;
    const questionId = toInt(req.params.questionId);
    const { question_text, marks, correct_answer, marking_guide, essay_answer, options, question_type, time_limit } = req.body;
    const type = question_type === "essay" || question_type === "descriptive" ? "essay" : "mcq";

    const parent = await pool.request().input("id", sql.Int, questionId)
      .query(`SELECT e_assessment_id FROM e_assessment_questions WHERE id = @id`);
    if (!parent.recordset.length) {
      return res.status(404).json({ success: false, message: "Question not found" });
    }
    const permission = await canManageAssessmentQuestions(pool, req, parent.recordset[0].e_assessment_id);
    if (!permission.ok) {
      return res.status(permission.status).json({ success: false, message: permission.message });
    }

    await pool.request()
      .input("id", sql.Int, questionId)
      .input("question_text", sql.NVarChar(sql.MAX), question_text)
      .input("marks", sql.Int, marks || 1)
      .input("correct_answer", sql.NVarChar(sql.MAX), type === "mcq" ? correct_answer || null : null)
      .input("marking_guide", sql.NVarChar(sql.MAX), type === "essay" ? (marking_guide || essay_answer || null) : null)
      .input("question_type", sql.NVarChar(50), type)
      .input("time_limit", sql.Int, time_limit || 60)
      .query(`
        UPDATE e_assessment_questions
        SET question_text = @question_text, marks = @marks, correct_answer = @correct_answer,
            marking_guide = @marking_guide, question_type = @question_type, time_limit = @time_limit
        WHERE id = @id
      `);

    await pool.request().input("id", sql.Int, questionId)
      .query(`DELETE FROM e_assessment_options WHERE question_id = @id`);

    if (type === "mcq" && Array.isArray(options)) {
      for (const option of options) {
        await pool.request()
          .input("question_id", sql.Int, questionId)
          .input("option_label", sql.NVarChar(10), option.label || option.option_label)
          .input("option_text", sql.NVarChar(sql.MAX), option.text || option.option_text)
          .query(`
            INSERT INTO e_assessment_options (question_id, option_label, option_text)
            VALUES (@question_id, @option_label, @option_text)
          `);
      }
    }

    res.json({ success: true, message: "Question updated successfully" });
  } catch (err) {
    console.error("UPDATE QUESTION ERROR:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

const deleteQuestion = async (req, res) => {
  try {
    const pool = req.pool;
    const questionId = toInt(req.params.questionId);
    if (!questionId) return res.status(400).json({ success: false, message: "Invalid question ID" });

    const parent = await pool.request().input("id", sql.Int, questionId)
      .query(`SELECT e_assessment_id FROM e_assessment_questions WHERE id = @id`);
    if (!parent.recordset.length) {
      return res.status(404).json({ success: false, message: "Question not found" });
    }
    const permission = await canManageAssessmentQuestions(pool, req, parent.recordset[0].e_assessment_id);
    if (!permission.ok) {
      return res.status(permission.status).json({ success: false, message: permission.message });
    }

    // Clean up attached images too (rows + files on disk) so nothing is orphaned.
    const imgs = await pool.request().input("id", sql.Int, questionId)
      .query(`SELECT image_url FROM e_assessment_question_images WHERE question_id = @id`);
    await pool.request().input("id", sql.Int, questionId).query(`DELETE FROM e_assessment_question_images WHERE question_id = @id`);
    await pool.request().input("id", sql.Int, questionId).query(`DELETE FROM e_assessment_options WHERE question_id = @id`);
    await pool.request().input("id", sql.Int, questionId).query(`DELETE FROM e_assessment_answers WHERE question_id = @id`);
    await pool.request().input("id", sql.Int, questionId).query(`DELETE FROM e_assessment_questions WHERE id = @id`);
    imgs.recordset.forEach((r) => deleteQuestionImageByUrl(r.image_url));

    res.json({ success: true, message: "Question deleted successfully" });
  } catch (err) {
    console.error("DELETE QUESTION ERROR:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/* =========================================================================
   EXAM SESSION / SINGLE-DEVICE TOKEN LOCK
   ------------------------------------------------------------------------
   Honest limitation: a web page cannot disable a physical device or block
   it "until restart" — no browser API reaches the OS. What this DOES do:
     - issue a one-time 6-character token per (student, assessment)
     - bind that token to the first device that activates it
     - reject / lock the session the instant a second device tries the
       same token (checked continuously via heartbeat)
     - the frontend then shows a full-screen lock overlay that traps
       input on the offending device until the exam ends or an admin
       clears the lock — this is the realistic, honest version of
       "locks the device."
========================================================================= */

// A session counts as "live" while it is active and still inside the exam's
// duration (+ the same grace window the server's auto-submit uses). Sessions
// past that are closed by utils/examAttempts.finalizeExpiredAttempts, so they
// never block a student from sitting their next exam.
const findOtherLiveSession = async (pool, studentId, assessmentId) => {
  const r = await pool.request()
    .input("sid", sql.Int, studentId)
    .input("aid", sql.Int, assessmentId)
    .input("grace", sql.Int, FINALIZE_GRACE_MINUTES)
    .query(`
      SELECT TOP 1 es.e_assessment_id, a.title
      FROM e_assessment_exam_sessions es
      INNER JOIN e_assessments a ON a.id = es.e_assessment_id
      WHERE es.student_id = @sid
        AND es.e_assessment_id <> @aid
        AND es.status = 'active'
        AND es.activated_at IS NOT NULL
        AND (ISNULL(es.resit_allowed, 0) = 0 OR es.resit_expires_at IS NULL OR es.resit_expires_at > GETUTCDATE())
        AND DATEADD(MINUTE, ISNULL(a.duration_minutes, 30) + @grace, ${clockStartSql("a", "es")}) > GETDATE()
      ORDER BY es.activated_at DESC
    `);
  return r.recordset[0] || null;
};

// Student starts the exam -> issue (or resume) a token for this device-binding cycle
const startExamSession = async (req, res) => {
  try {
    const pool = req.pool;
    const e_assessment_id = toInt(req.params.id);
    const student_id = req.user?.id;
    if (!e_assessment_id || !student_id) {
      return res.status(400).json({ message: "Missing assessment or student" });
    }

    // Starting an exam session — the very first step of taking an exam —
    // requires the exam-only token issued by /e-assessments/exam-login for
    // this exact assessment. A general student-portal login is never
    // sufficient by itself: without the admin-set exam password for THIS
    // assessment, a portal session cannot start (or resume) it.
    if (!req.user?.examOnly || req.user.examAssessmentId !== e_assessment_id) {
      return res.status(403).json({ message: "You must sign in with your username and this assessment's exam password to start it." });
    }

    const existing = await pool.request()
      .input("aid", sql.Int, e_assessment_id)
      .input("sid", sql.Int, student_id)
      .query(`SELECT * FROM e_assessment_exam_sessions WHERE e_assessment_id = @aid AND student_id = @sid`);
    const resitError = resitAccessError(existing.recordset[0]);
    if (resitError) return res.status(resitError.status).json({ code: resitError.code, message: resitError.message });

    // ONE SESSION PER STUDENT: a student can only be sitting one exam at a
    // time. If they already have a live (active, still inside its time
    // window) session for a DIFFERENT assessment, starting another is
    // refused until that one is submitted or runs out. The same assessment
    // is never affected — resuming it is handled just below, and the
    // (assessment, student) pair already has exactly one session row.
    const otherLive = await findOtherLiveSession(pool, student_id, e_assessment_id);
    if (otherLive) {
      return res.status(409).json({
        code: "ACTIVE_EXAM_SESSION",
        message: `You already have an exam in progress ("${otherLive.title || "another assessment"}"). Submit it first — only one exam session per student is allowed at a time.`,
        active_assessment_id: otherLive.e_assessment_id,
      });
    }

    // Trainee access list + open/close window. A student already mid-exam
    // (session active) keeps their own timer past the closing time.
    {
      const midExam = existing.recordset[0]?.status === "active";
      const pendingReplay = resitState(existing.recordset[0]) === "open" && ["issued", "active", "locked"].includes(existing.recordset[0]?.status);
      const access = await checkStudentAccess(pool, e_assessment_id, student_id, { skipWindow: midExam || pendingReplay, allowOffline: midExam || pendingReplay, explicitResit: pendingReplay, tenant: req.tenant });
      if (!access.allowed) {
        return res.status(409).json({ code: access.code, offline: !!access.offline, message: access.message });
      }
    }

    if (existing.recordset.length) {
      const row = existing.recordset[0];
      if (row.status === "ended") {
        return res.status(409).json({ message: "This assessment has already been completed" });
      }
      // Resume: return same token, do not re-issue (keeps device binding intact)
      return res.json({
        success: true,
        token: row.token,
        status: row.status,
        device_bound: !!row.device_id,
        attempt_no: row.attempt_no || 1,
      });
    }

    let token, sessionId;
    // At most 2 attempts total: SQL Server deadlock victims (error 1205)
    // are a well-known, genuinely transient outcome of many concurrent
    // INSERTs racing for the same table/index pages — exactly what a
    // login burst produces here, since every student's first start-exam
    // call inserts into this same table within milliseconds of each
    // other. A deadlock victim is not a data problem and is safe to
    // retry once; it is NOT the same as the 2627 unique-violation case
    // below (a real duplicate row), which is handled by re-fetching
    // instead of retrying the insert.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        token = generateToken();
        const result = await pool.request()
          .input("aid", sql.Int, e_assessment_id)
          .input("sid", sql.Int, student_id)
          .input("token", sql.Char(6), token)
          .query(`
            INSERT INTO e_assessment_exam_sessions (e_assessment_id, student_id, token, status)
            OUTPUT INSERTED.id
            VALUES (@aid, @sid, @token, 'issued')
          `);
        sessionId = result.recordset[0].id;
        break;
      } catch (insertErr) {
        // Race condition: another near-simultaneous request (e.g. a double-fired
        // React effect) already inserted the row between our SELECT and INSERT.
        // Instead of failing, just fetch and return the row that won the race.
        if (insertErr.number === 2627) {
          const retry = await pool.request()
            .input("aid", sql.Int, e_assessment_id)
            .input("sid", sql.Int, student_id)
            .query(`SELECT * FROM e_assessment_exam_sessions WHERE e_assessment_id = @aid AND student_id = @sid`);

          if (retry.recordset.length) {
            const row = retry.recordset[0];
            if (row.status === "ended") {
              return res.status(409).json({ message: "This assessment has already been completed" });
            }
            return res.json({
              success: true,
              token: row.token,
              status: row.status,
              device_bound: !!row.device_id,
              attempt_no: row.attempt_no || 1,
            });
          }
          throw insertErr; // no row found after all — genuine error, let the outer catch handle it
        }

        if (insertErr.number === 1205 && attempt === 0) {
          console.warn(`⚠️ start-exam: deadlock victim on insert (aid=${e_assessment_id}, sid=${student_id}), retrying once`);
          await new Promise((r) => setTimeout(r, 100));
          continue; // one retry only
        }

        throw insertErr; // not a race condition or deadlock — genuine error, let the outer catch handle it
      }
    }

    res.json({ success: true, session_id: sessionId, token, status: "issued", device_bound: false, attempt_no: 1 });
  } catch (err) {
    console.error("START EXAM SESSION ERROR:", err);
    res.status(500).json({ message: "Failed to start exam session" });
  }
};
// Frontend calls this immediately after showing the token, binding this browser as "the device"
const activateExamSession = async (req, res) => {
  try {
    const pool = req.pool;
    const { token, device_id, device_label } = req.body;
    const student_id = req.user?.id;
    if (!token || !device_id) return res.status(400).json({ message: "token and device_id are required" });

    const result = await pool.request()
      .input("token", sql.Char(6), token)
      .input("sid", sql.Int, student_id)
      .query(`SELECT * FROM e_assessment_exam_sessions WHERE token = @token AND student_id = @sid`);

    if (!result.recordset.length) return res.status(404).json({ message: "Invalid or expired token" });
    const row = result.recordset[0];
    const resitError = resitAccessError(row);
    if (resitError) return res.status(resitError.status).json({ code: resitError.code, message: resitError.message });

    if (row.status === "locked") {
      return res.status(423).json({ locked: true, message: "This exam session is locked. Ask an admin to unlock it." });
    }
    if (row.status === "ended") {
      return res.status(409).json({ message: "This assessment has already been completed" });
    }

    if (!row.device_id) {
      // First activation: the access list / window may have changed since the
      // token was issued, so re-check before the clock starts.
      // An unlocked session (activated_at already set) is a student already
      // mid-exam coming back, so — like start-exam does for an active session —
      // the open/close window must not shut them out after the lock.
      const resumingAfterUnlock = !!row.activated_at;
      const explicitResit = resitState(row) === "open";
      const access = await checkStudentAccess(pool, row.e_assessment_id, student_id, { skipWindow: resumingAfterUnlock || explicitResit, allowOffline: resumingAfterUnlock || explicitResit, explicitResit, tenant: req.tenant });
      if (!access.allowed) {
        return res.status(409).json({ code: access.code, offline: !!access.offline, message: access.message });
      }
      // Late arrival: the clock runs from when the paper STARTED, so a student
      // who only gets in after the paper's time is up has nothing to sit.
      const timeCheck = await pool.request()
        .input("aid", sql.Int, row.e_assessment_id)
        .input("attempt", sql.Int, row.attempt_no || 1)
        .input("resit", sql.Bit, row.resit_allowed ? 1 : 0)
        .query(`
          SELECT CASE WHEN @attempt <= 1 AND @resit = 0 AND a.started_at IS NOT NULL
                      THEN DATEDIFF(SECOND, GETDATE(), DATEADD(MINUTE, ISNULL(a.duration_minutes, 30), a.started_at)) END AS paper_seconds_left
          FROM e_assessments a WHERE a.id = @aid
        `);
      const paperLeft = timeCheck.recordset[0]?.paper_seconds_left;
      if (paperLeft != null && Number(paperLeft) <= 0) {
        return res.status(409).json({
          code: "PAPER_TIME_OVER",
          message: "The time for this paper has already ended, so you can no longer start it. Please contact your invigilator or the school office.",
        });
      }
      // First activation — one live session per student: re-check here too,
      // since two exams could both have been "issued" before either started.
      const otherLive = await findOtherLiveSession(pool, student_id, row.e_assessment_id);
      if (otherLive) {
        return res.status(409).json({
          code: "ACTIVE_EXAM_SESSION",
          message: `You already have an exam in progress ("${otherLive.title || "another assessment"}"). Submit it first — only one exam session per student is allowed at a time.`,
          active_assessment_id: otherLive.e_assessment_id,
        });
      }
      // First activation — bind this device.
      // activated_at is the original exam start: keep it on a resume after an
      // unlock (COALESCE) so the session's clock is not reset.
      await pool.request()
        .input("id", sql.Int, row.id)
        .input("device_id", sql.NVarChar(200), device_id)
        .input("device_label", sql.NVarChar(300), device_label || "")
        .query(`
          UPDATE e_assessment_exam_sessions
          SET device_id = @device_id, device_label = @device_label,
              status = 'active', activated_at = ISNULL(activated_at, GETDATE()), last_heartbeat = GETDATE()
          WHERE id = @id
        `);
      // A newly bound device may have a different clock from the one that wrote
      // the draft; forget the old client timestamp so its first sync is never
      // rejected as "older than what the server holds" (answers entered after
      // the unlock were being dropped, leaving only the pre-lock answers).
      try {
        await pool.request()
          .input("aid", sql.Int, row.e_assessment_id)
          .input("sid", sql.Int, student_id)
          .query(`UPDATE e_assessment_drafts SET client_saved_at = NULL WHERE e_assessment_id = @aid AND student_id = @sid`);
      } catch (_) { /* draft table/column optional — never block activation */ }
      return res.json({ success: true, status: "active" });
    }

    if (row.device_id !== device_id) {
      // A different device tried to use this token — lock it out
      await pool.request()
        .input("id", sql.Int, row.id)
        .query(`
          UPDATE e_assessment_exam_sessions
          SET status = 'locked', locked_at = GETDATE(), lock_reason = 'Token used on a second device'
          WHERE id = @id
        `);
      return res.status(423).json({ locked: true, message: "This exam token is already in use on another device." });
    }

    // Same device resuming
    await pool.request().input("id", sql.Int, row.id)
      .query(`UPDATE e_assessment_exam_sessions SET last_heartbeat = GETDATE() WHERE id = @id`);
    res.json({ success: true, status: "active" });
  } catch (err) {
    console.error("ACTIVATE EXAM SESSION ERROR:", err);
    res.status(500).json({ message: "Failed to activate exam session" });
  }
};

// Frontend pings this every ~10s while the exam is open
const heartbeatExamSession = async (req, res) => {
  try {
    const pool = req.pool;
    const { token, device_id } = req.body;
    if (!token || !device_id) return res.status(400).json({ message: "token and device_id are required" });

    // Fast path: the normal heartbeat (live session, bound device) is ONE
    // statement instead of a SELECT then an UPDATE. With hundreds of students
    // pinging every few seconds this halves the heartbeat load on the pool.
    const fast = await pool.request()
      .input("token", sql.Char(6), token)
      .input("device", sql.NVarChar(200), device_id)
      .query(`UPDATE e_assessment_exam_sessions SET last_heartbeat = GETDATE()
              WHERE token = @token AND status = 'active' AND device_id = @device
                AND (ISNULL(resit_allowed, 0) = 0 OR resit_expires_at IS NULL OR resit_expires_at > GETUTCDATE())`);
    if (fast.rowsAffected[0]) return res.json({ locked: false, ended: false });

    const result = await pool.request().input("token", sql.Char(6), token)
      .query(`SELECT * FROM e_assessment_exam_sessions WHERE token = @token`);
    if (!result.recordset.length) return res.status(404).json({ locked: false, ended: true, message: "Session not found" });

    const row = result.recordset[0];
    const scheduleError = resitAccessError(row);
    if (scheduleError) return res.status(scheduleError.status).json({ locked: false, ended: scheduleError.code === "RESIT_EXPIRED", code: scheduleError.code, message: scheduleError.message });
    if (row.status === "ended") return res.json({ locked: false, ended: true });
    if (row.status === "locked") return res.status(423).json({ locked: true, ended: false });

    if (row.device_id && row.device_id !== device_id) {
      await pool.request().input("id", sql.Int, row.id).query(`
        UPDATE e_assessment_exam_sessions
        SET status = 'locked', locked_at = GETDATE(), lock_reason = 'Device mismatch on heartbeat'
        WHERE id = @id
      `);
      return res.status(423).json({ locked: true, ended: false });
    }

    await pool.request().input("id", sql.Int, row.id)
      .query(`UPDATE e_assessment_exam_sessions SET last_heartbeat = GETDATE() WHERE id = @id`);
    res.json({ locked: false, ended: false });
  } catch (err) {
    console.error("HEARTBEAT ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

// Called on submit / time-up to close out the session cleanly
const endExamSession = async (req, res) => {
  try {
    const pool = req.pool;
    const { token } = req.body;
    if (!token) return res.status(400).json({ message: "token is required" });

    await pool.request().input("token", sql.Char(6), token).query(`
      UPDATE e_assessment_exam_sessions SET status = 'ended', ended_at = GETDATE() WHERE token = @token
    `);
    res.json({ success: true });
  } catch (err) {
    console.error("END EXAM SESSION ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

/* =========================================================================
   AUTOSAVE / DEVICE SYNC — the exam is cached on the student's device and
   the device posts its answers here every 30 seconds (and again the moment
   it comes back online). The row is overwritten each time and is what the
   server submits if time runs out before the student does
   (utils/examAttempts).
   Because a device may queue/retry syncs while offline, each request carries
   client_saved_at (when the device last changed an answer). A request whose
   client_saved_at is OLDER than what the server already holds is ignored, so
   a late-arriving retry can never overwrite newer answers.
========================================================================= */
/* A drawing (music paper) is stored inside the answer as a PNG data URL.
   Cap a single answer so one runaway/hand-crafted payload can't bloat the DB. */
const MAX_ANSWER_CHARS = 6 * 1024 * 1024;
const answerTooLarge = (val) => typeof val === "string" && val.length > MAX_ANSWER_CHARS;

const autosaveExamAnswers = async (req, res) => {
  try {
    const pool = req.pool;
    const assessmentId = toInt(req.params.id);
    const student_id = req.user?.id;
    const { answers, token, device_id } = req.body;
    const clientSavedAtRaw = Number(req.body.client_saved_at);
    const clientSavedAt = Number.isFinite(clientSavedAtRaw) && clientSavedAtRaw > 0 ? Math.floor(clientSavedAtRaw) : null;
    if (!assessmentId || !student_id) return res.status(400).json({ message: "Missing assessment or student" });
    if (req.user?.examOnly && req.user.examAssessmentId !== assessmentId) {
      return res.status(403).json({ message: "This exam session isn't valid for this assessment" });
    }
    if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
      return res.status(400).json({ message: "answers must be an object of questionId -> answer" });
    }

    // Only the live, bound device of an active session may save.
    const sessRes = await pool.request()
      .input("aid", sql.Int, assessmentId)
      .input("sid", sql.Int, student_id)
      .query(`SELECT status, token, device_id, resit_allowed, resit_starts_at, resit_expires_at, resit_expired_at FROM e_assessment_exam_sessions WHERE e_assessment_id = @aid AND student_id = @sid`);
    const sess = sessRes.recordset[0];
    if (!sess) return res.status(404).json({ message: "No exam session found" });
    const scheduleError = resitAccessError(sess);
    if (scheduleError) return res.status(scheduleError.status).json({ code: scheduleError.code, ended: scheduleError.code === "RESIT_EXPIRED", message: scheduleError.message });
    if (sess.status === "ended") return res.status(409).json({ ended: true, message: "This assessment has already been completed" });
    // A LOCKED session still accepts a save from the device that is bound to it.
    // The student's progress must reach the server the moment a device locks
    // (violation, admin lock, flaky network) so that after an admin unlocks it
    // — on this device or another — nothing typed before the lock is missing.
    // It only stores answers already entered; it never submits, reopens or
    // unlocks anything. A different device (e.g. the second device that caused
    // the lock) is still refused, and an unlock clears the binding.
    const lockedFlush = sess.status === "locked" && !!sess.device_id && !!device_id && sess.device_id === device_id;
    if (sess.status === "locked" && !lockedFlush) return res.status(423).json({ locked: true, message: "Exam session is locked" });
    if (token && sess.token !== token) return res.status(403).json({ message: "Token does not match this session" });
    if (sess.device_id && device_id && sess.device_id !== device_id) {
      return res.status(423).json({ locked: true, message: "Device mismatch" });
    }

    if (Object.values(answers).some(answerTooLarge)) {
      return res.status(413).json({ message: "One of your answers is too large to save. Clear some of the drawing and try again." });
    }

    // Keep only non-empty answers, keyed by question id.
    const clean = {};
    Object.entries(answers).forEach(([qid, val]) => {
      if (!/^\d+$/.test(qid)) return;
      if (val === null || val === undefined || String(val).trim() === "") return;
      clean[qid] = typeof val === "string" ? val : String(val);
    });
    // First sync after (re)entering the exam — e.g. resuming on a new device after
    // an unlock: ADD to what the server already holds instead of replacing it, so
    // a device that failed to download the saved draft can't wipe earlier progress.
    // After that first sync the normal "latest copy wins" behaviour applies, which
    // is what lets a student clear an answer.
    if (req.body.merge_existing === true) {
      try {
        const ex = await pool.request()
          .input("aid", sql.Int, assessmentId)
          .input("sid", sql.Int, student_id)
          .query(`SELECT answers_json FROM e_assessment_drafts WHERE e_assessment_id = @aid AND student_id = @sid`);
        const prev = ex.recordset[0]?.answers_json ? JSON.parse(ex.recordset[0].answers_json) : null;
        if (prev && typeof prev === "object" && !Array.isArray(prev)) {
          Object.entries(prev).forEach(([qid, val]) => {
            if (!(qid in clean) && val !== null && val !== undefined && String(val).trim() !== "") clean[qid] = String(val);
          });
        }
      } catch (_) { /* unreadable draft: fall back to saving what the device sent */ }
    }
    const json = JSON.stringify(clean);
    const count = Object.keys(clean).length;
    // Never let an empty payload (e.g. a device that failed to restore its
    // answers) overwrite a real draft.
    if (count === 0) return res.json({ success: true, saved: 0, skipped: true, session_status: sess.status });

    // The UPDATE only applies when this sync is not older than what the server
    // already holds (client_saved_at). @@ROWCOUNT = 0 then means either "no
    // row yet" (insert it) or "a newer sync already landed" (ignore this one).
    const saveRes = await pool.request()
      .input("aid", sql.Int, assessmentId)
      .input("sid", sql.Int, student_id)
      .input("json", sql.NVarChar(sql.MAX), json)
      .input("count", sql.Int, count)
      .input("cts", sql.BigInt, clientSavedAt)
      .query(`
        UPDATE e_assessment_drafts
        SET answers_json = @json, answered_count = @count, saved_at = GETDATE(),
            client_saved_at = ISNULL(@cts, client_saved_at)
        WHERE e_assessment_id = @aid AND student_id = @sid
          AND (@cts IS NULL OR client_saved_at IS NULL OR client_saved_at <= @cts);
        IF @@ROWCOUNT = 0
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM e_assessment_drafts WHERE e_assessment_id = @aid AND student_id = @sid)
          BEGIN
            INSERT INTO e_assessment_drafts (e_assessment_id, student_id, answers_json, answered_count, client_saved_at)
            VALUES (@aid, @sid, @json, @count, @cts);
            SELECT 1 AS applied;
          END
          ELSE SELECT 0 AS applied;
        END
        ELSE SELECT 1 AS applied;
      `);
    const applied = !saveRes.recordset?.length || saveRes.recordset[0].applied === 1;

    // Server clock is the authority on time left; the device re-syncs its
    // offline countdown from this on every successful sync.
    let secondsLeft = null;
    try {
      const t = await pool.request()
        .input("aid", sql.Int, assessmentId)
        .input("sid", sql.Int, student_id)
        .query(`
          SELECT ${secondsLeftSql("a", "es")} AS seconds_left
          FROM e_assessment_exam_sessions es
          INNER JOIN e_assessments a ON a.id = es.e_assessment_id
          WHERE es.e_assessment_id = @aid AND es.student_id = @sid
            AND es.status = 'active' AND es.activated_at IS NOT NULL
        `);
      if (t.recordset.length && t.recordset[0].seconds_left != null) {
        secondsLeft = Math.max(0, Number(t.recordset[0].seconds_left));
      }
    } catch (_) { /* optional */ }

    res.json({
      success: true,
      saved: count,
      applied,
      stale: !applied,
      saved_at: new Date().toISOString(),
      session_status: sess.status,
      seconds_left: secondsLeft,
    });
  } catch (err) {
    console.error("AUTOSAVE EXAM ERROR:", err);
    res.status(500).json({ message: "Autosave failed" });
  }
};

// Returns the last autosaved answers so a student who comes back (new
// device after an unlock, cleared browser, etc.) continues where they were.
const getExamDraft = async (req, res) => {
  try {
    const pool = req.pool;
    const assessmentId = toInt(req.params.id);
    const student_id = req.user?.id;
    if (req.user?.examOnly && req.user.examAssessmentId !== assessmentId) {
      return res.status(403).json({ message: "This exam session isn't valid for this assessment" });
    }
    const sr = await pool.request().input("aid", sql.Int, assessmentId).input("sid", sql.Int, student_id)
      .query(`SELECT status, resit_allowed, resit_starts_at, resit_expires_at, resit_expired_at FROM e_assessment_exam_sessions WHERE e_assessment_id = @aid AND student_id = @sid`);
    const scheduleError = resitAccessError(sr.recordset[0]);
    if (scheduleError) return res.status(scheduleError.status).json({ code: scheduleError.code, message: scheduleError.message });
    const r = await pool.request()
      .input("aid", sql.Int, assessmentId)
      .input("sid", sql.Int, student_id)
      .query(`SELECT answers_json, saved_at FROM e_assessment_drafts WHERE e_assessment_id = @aid AND student_id = @sid`);

    // Time left according to the SERVER clock (exam start + duration), so a
    // page refresh can't hand the student a fresh full-length timer — and so
    // the on-screen clock agrees with when the server auto-submits.
    let secondsLeft = null;
    try {
      const t = await pool.request()
        .input("aid", sql.Int, assessmentId)
        .input("sid", sql.Int, student_id)
        .query(`
          SELECT ${secondsLeftSql("a", "es")} AS seconds_left
          FROM e_assessment_exam_sessions es
          INNER JOIN e_assessments a ON a.id = es.e_assessment_id
          WHERE es.e_assessment_id = @aid AND es.student_id = @sid
            AND es.status = 'active' AND es.activated_at IS NOT NULL
        `);
      if (t.recordset.length && t.recordset[0].seconds_left != null) {
        secondsLeft = Math.max(0, Number(t.recordset[0].seconds_left));
      }
    } catch (_) { /* fall back to the full duration on the client */ }

    let answers = {};
    let savedAt = null;
    if (r.recordset.length) {
      try { answers = JSON.parse(r.recordset[0].answers_json) || {}; } catch (_) { answers = {}; }
      savedAt = r.recordset[0].saved_at;
    }
    res.json({ answers, saved_at: savedAt, seconds_left: secondsLeft });
  } catch (err) {
    console.error("GET EXAM DRAFT ERROR:", err);
    res.status(500).json({ answers: {} });
  }
};

/* =========================================================================
   ADMIN — GRANT RESIT
   Gives one student another attempt at one assessment. Their current
   submission stays untouched (and keeps its marks) until they actually
   submit the resit; at that point it is archived and replaced. The exam
   session is reset with a fresh token so they can sign in and sit it again.
========================================================================= */
const grantResit = async (req, res) => {
  try {
    const pool = req.pool;
    const assessmentId = toInt(req.body?.assessment_id);
    const studentId = toInt(req.body?.student_id);
    if (!assessmentId || assessmentId < 1 || !studentId || studentId < 1) {
      return res.status(400).json({ message: "assessment_id and student_id are required" });
    }
    const schedule = req.resitSchedule || parseResitSchedule(req.body);
    if (schedule.error) return res.status(400).json({ success: false, message: schedule.error });

    let assessment = req.resitContext?.assessment;
    if (!assessment) {
      const assessmentRes = await pool.request().input("aid", sql.Int, assessmentId)
        .query(`SELECT id, title FROM e_assessments WHERE id = @aid`);
      assessment = assessmentRes.recordset[0];
    }
    if (!assessment) return res.status(404).json({ message: "Assessment not found" });
    let student = req.resitContext?.student;
    if (!student) {
      const studentRes = await pool.request().input("sid", sql.Int, studentId)
        .query(`SELECT st.id, st.status,
                  CASE WHEN EXISTS (SELECT 1 FROM e_assessment_blocked_students bz WHERE bz.student_id = st.id) THEN 1 ELSE 0 END AS deactivated
                FROM Students st WHERE st.id = @sid`);
      student = studentRes.recordset[0];
    }
    if (!student) return res.status(404).json({ message: "Student not found" });
    if (!isActiveStudent(student.status)) return res.status(409).json({ message: "This student's account is not active." });
    if (student.deactivated) return res.status(409).json({ message: "This student's e-assessment access is deactivated." });

    const sessRes = await pool.request()
      .input("aid", sql.Int, assessmentId)
      .input("sid", sql.Int, studentId)
      .query(`SELECT * FROM e_assessment_exam_sessions WHERE e_assessment_id = @aid AND student_id = @sid`);
    const sess = sessRes.recordset[0];
    const subRes = await pool.request()
      .input("aid", sql.Int, assessmentId)
      .input("sid", sql.Int, studentId)
      .query(`SELECT id FROM e_assessment_submissions WHERE e_assessment_id = @aid AND student_id = @sid`);
    const hasSubmission = subRes.recordset.length > 0;

    if (sess && sess.resit_allowed && ["issued", "active", "locked"].includes(sess.status) && resitState(sess) !== "expired") {
      return res.status(409).json({ message: "A resit has already been granted and not yet taken" });
    }
    if (sess && (sess.status === "active" || sess.status === "locked") && !hasSubmission && resitState(sess) !== "expired") {
      return res.status(409).json({ message: "This student is still sitting the exam. Unlock or wait for them to finish first." });
    }

    const policy = req.body.score_policy === "keep_best" ? "keep_best" : "replace";
    const expiredUnused = !!sess && !sess.activated_at && !hasSubmission && (sess.resit_expired_at || (sess.resit_allowed && resitState(sess) === "expired" && sess.status === "issued"));
    const hadAttempt = !!(hasSubmission || (sess && !expiredUnused && (sess.activated_at || sess.status !== "issued" || sess.resit_allowed)));
    const nextAttempt = expiredUnused ? (sess.attempt_no || 1) : hadAttempt ? (sess?.attempt_no || 1) + 1 : 1;
    const grantedBy = toInt(req.user?.id);

    let newToken = null;
    for (let i = 0; i < 5 && !newToken; i++) {
      const t = generateToken();
      try {
        if (sess) {
          const updated = await pool.request()
            .input("id", sql.Int, sess.id)
            .input("token", sql.Char(6), t)
            .input("attempt", sql.Int, nextAttempt)
            .input("by", sql.Int, grantedBy)
            .input("policy", sql.NVarChar(20), policy)
            .input("starts", sql.DateTime2, schedule.starts)
            .input("expires", sql.DateTime2, schedule.expires)
            .query(`
              UPDATE e_assessment_exam_sessions
              SET status = 'issued', token = @token, device_id = NULL, device_label = NULL,
                  locked_at = NULL, lock_reason = NULL, ended_at = NULL, activated_at = NULL,
                  last_heartbeat = NULL, auto_submitted = 0,
                  resit_allowed = 1, attempt_no = @attempt, resit_policy = @policy,
                  resit_granted_at = GETUTCDATE(), resit_granted_by = @by,
                  resit_starts_at = @starts, resit_expires_at = @expires, resit_expired_at = NULL
              WHERE id = @id AND ((ISNULL(resit_allowed, 0) = 0 AND (status NOT IN ('active','locked')
                    OR EXISTS (SELECT 1 FROM e_assessment_submissions sub WHERE sub.e_assessment_id = e_assessment_exam_sessions.e_assessment_id AND sub.student_id = e_assessment_exam_sessions.student_id)))
                    OR status = 'ended' OR resit_expired_at IS NOT NULL
                    OR (resit_expires_at IS NOT NULL AND resit_expires_at <= GETUTCDATE()))
            `);
          if (updated.rowsAffected && updated.rowsAffected[0] === 0) return res.status(409).json({ message: "A resit has already been granted and not yet taken" });
        } else {
          await pool.request()
            .input("aid", sql.Int, assessmentId)
            .input("sid", sql.Int, studentId)
            .input("token", sql.Char(6), t)
            .input("attempt", sql.Int, nextAttempt)
            .input("by", sql.Int, grantedBy)
            .input("policy", sql.NVarChar(20), policy)
            .input("starts", sql.DateTime2, schedule.starts)
            .input("expires", sql.DateTime2, schedule.expires)
            .query(`
              INSERT INTO e_assessment_exam_sessions
                (e_assessment_id, student_id, token, status, resit_allowed, attempt_no, resit_policy, resit_granted_at, resit_granted_by, resit_starts_at, resit_expires_at)
              VALUES (@aid, @sid, @token, 'issued', 1, @attempt, @policy, GETUTCDATE(), @by, @starts, @expires)
            `);
        }
        newToken = t;
      } catch (e) {
        if (e.number === 2627 || e.number === 2601) continue;
        throw e;
      }
    }
    if (!newToken) return res.status(500).json({ message: "Could not issue a new exam token. Please try again." });

    await pool.request().input("aid", sql.Int, assessmentId).input("sid", sql.Int, studentId)
      .query(`DELETE FROM e_assessment_drafts WHERE e_assessment_id = @aid AND student_id = @sid`);
    clearResitCaches();

    if (!req.skipResitNotification) {
      try {
        const when = schedule.starts.getTime() <= Date.now() + 1000 ? "now" : `on ${formatEAT(schedule.starts)}`;
        await notifyOne(pool, studentId, "Students", {
          title: "Resit Opportunity",
          message: `You have been given another attempt at "${assessment.title || "an assessment"}". It opens ${when} and expires on ${formatEAT(schedule.expires)}. Sign in to the exam during that window.`,
          type: "exam",
        });
      } catch (e) { console.error("RESIT NOTIFY ERROR:", e.message); }
    }

    res.json({ success: true, message: "Resit granted", attempt_no: nextAttempt, score_policy: policy,
      starts_at: schedule.starts.toISOString(), expires_at: schedule.expires.toISOString(), scheduled: schedule.starts.getTime() > Date.now() });
  } catch (err) {
    console.error("GRANT RESIT ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

// Admin: cancel a resit that was granted but not yet taken.
const cancelResit = async (req, res) => {
  try {
    const pool = req.pool;
    const assessmentId = toInt(req.body.assessment_id);
    const studentId = toInt(req.body.student_id);
    const r = await pool.request()
      .input("aid", sql.Int, assessmentId)
      .input("sid", sql.Int, studentId)
      .query(`
        UPDATE e_assessment_exam_sessions
        SET resit_allowed = 0, status = 'ended', ended_at = GETDATE(), resit_expired_at = NULL,
            attempt_no = CASE WHEN attempt_no > 1 THEN attempt_no - 1 ELSE 1 END
        WHERE e_assessment_id = @aid AND student_id = @sid AND resit_allowed = 1 AND status = 'issued' AND activated_at IS NULL
          AND (resit_expires_at IS NULL OR resit_expires_at > GETUTCDATE())
      `);
    if (r.rowsAffected && !r.rowsAffected[0]) {
      return res.status(409).json({ message: "No pending resit to cancel (it may have expired or the student may have already started it)" });
    }
    clearResitCaches();
    res.json({ success: true, message: "Resit cancelled" });
  } catch (err) {
    console.error("CANCEL RESIT ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

// Read-only session check used by a locked screen. Unlike /activate it NEVER
// changes the row — the old locked screen polled /activate, and when two
// devices were both waiting, whichever polled second hit the "different
// device" branch and re-locked the session right after the admin freed it.
// `can_resume` is true only once an admin has unlocked it (status 'issued').
const examSessionStatus = async (req, res) => {
  try {
    const pool = req.pool;
    const { token, device_id } = req.body;
    const student_id = req.user?.id;
    if (!token) return res.status(400).json({ message: "token is required" });

    const result = await pool.request()
      .input("token", sql.Char(6), token)
      .input("sid", sql.Int, student_id)
      .query(`SELECT status, device_id, lock_reason, resit_allowed, resit_starts_at, resit_expires_at, resit_expired_at FROM e_assessment_exam_sessions WHERE token = @token AND student_id = @sid`);
    if (!result.recordset.length) return res.status(404).json({ message: "Invalid or expired token" });

    const row = result.recordset[0];
    const scheduleError = resitAccessError(row);
    if (scheduleError) return res.status(scheduleError.status).json({ code: scheduleError.code, message: scheduleError.message, ended: scheduleError.code === "RESIT_EXPIRED" });
    res.json({
      status: row.status,
      locked: row.status === "locked",
      ended: row.status === "ended",
      can_resume: row.status === "issued" || (row.status === "active" && !!device_id && row.device_id === device_id),
      lock_reason: row.lock_reason || null,
    });
  } catch (err) {
    console.error("EXAM SESSION STATUS ERROR:", err);
    res.status(500).json({ message: "Failed to check exam session" });
  }
};

// Student device reports a local lock (too many violations etc.) so the
// session shows as Locked on the admin screen. Before this, those locks
// lived only in the student's browser: the server row stayed 'active', the
// admin saw no Unlock button, and the student could never be released.
const lockExamSession = async (req, res) => {
  try {
    const pool = req.pool;
    const { token, device_id, reason, reason_code } = req.body;
    const student_id = req.user?.id;
    if (!token) return res.status(400).json({ message: "token is required" });
    const fullReason = String(reason || "Locked by this device").slice(0, 300);
    const codePrefix = reason_code ? `[${String(reason_code).replace(/[^a-z_]/gi, "").slice(0, 30)}] ` : "";

    const result = await pool.request()
      .input("token", sql.Char(6), token)
      .input("sid", sql.Int, student_id)
      .query(`SELECT id, status, device_id FROM e_assessment_exam_sessions WHERE token = @token AND student_id = @sid`);
    if (!result.recordset.length) return res.status(404).json({ message: "Invalid or expired token" });

    const row = result.recordset[0];
    if (row.status === "ended") return res.json({ success: true, status: "ended" });
    if (row.status === "issued") return res.json({ success: true, status: row.status }); // not bound yet — nothing to lock
    if (row.device_id && device_id && row.device_id !== device_id) {
      return res.status(403).json({ message: "Not the bound device" });
    }

    const doLock = (text) => pool.request()
      .input("id", sql.Int, row.id)
      .input("reason", sql.NVarChar(300), text)
      .query(`
        UPDATE e_assessment_exam_sessions
        SET lock_reason = CASE WHEN status = 'locked' AND lock_reason IS NOT NULL THEN lock_reason ELSE @reason END,
            locked_at   = CASE WHEN status = 'locked' AND locked_at IS NOT NULL THEN locked_at ELSE GETDATE() END,
            status = 'locked'
        WHERE id = @id AND status <> 'ended'
      `);
    try {
      // First lock reason wins: a later event must not overwrite what the admin sees.
      try {
        await doLock(`${codePrefix}${fullReason}`.slice(0, 300));
      } catch (wide) {
        // lock_reason may be a narrower column — keep as much of the reason as fits
        await doLock(`${codePrefix}${fullReason}`.slice(0, 100));
      }
    } catch (e) {
      // lock_reason may be a narrower column than expected — the lock itself
      // matters more than its wording, so retry with a short fixed reason.
      await doLock("Locked by this device");
    }
    res.json({ success: true, status: "locked" });
  } catch (err) {
    console.error("LOCK EXAM SESSION ERROR:", err);
    res.status(500).json({ message: "Failed to lock exam session" });
  }
};

/* ─────────────────────────────────────────────────────────
   DEVICE SESSIONS (Admin > E-Assessments > Device Locks)
   Every exam session in four groups, each with the STEP the
   device has reached:
     not_started → token issued, student hasn't entered (or was
                   unlocked and hasn't resumed yet)
     active      → entered; answering (N of M answered, connection)
     locked      → locked by the device-binding / violation rules
     submitted   → finished (manually or auto-submitted at time up)
   Steps: 1 token issued · 2 entered / device verified ·
          3 answering · 4 submitted
───────────────────────────────────────────────────────── */

// How many questions an autosaved draft ({ "<qid>": value }) has an answer for.
// Essays count when they have text or a table; "<p><br></p>" doesn't.
const countDraftAnswers = (json) => {
  if (!json) return 0;
  let draft;
  try { draft = JSON.parse(json); } catch { return 0; }
  if (!draft || typeof draft !== "object") return 0;
  return Object.values(draft).filter((v) => {
    if (v == null) return false;
    const t = String(v);
    if (/<table\b/i.test(t)) return true;
    return t.replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").trim().length > 0;
  }).length;
};

// Heartbeats arrive every few seconds while a device is connected; this is
// how long without one before we call it "no signal".
const HEARTBEAT_STALE_SECONDS = 60;

// Turns a raw session row into the grouped/stepped shape the admin screen shows.
const describeExamSession = (r) => {
  const total = r.total_questions || 0;
  const answered = r.status === "ended" ? (r.submitted_answer_count || 0) : (r.draft_answered_count || 0);
  const hbAge = r.last_heartbeat_age == null ? null : Number(r.last_heartbeat_age);
  const connection = r.status === "active"
    ? (hbAge != null && hbAge <= HEARTBEAT_STALE_SECONDS ? "online" : "no_signal")
    : null;
  const progress = total ? `${answered} of ${total} answered` : `${answered} answered`;

  const resit_state = resitState(r);
  let group, step, label;
  if (r.resit_expired_at || (resit_state === "expired" && r.status === "issued")) {
    group = "not_started"; step = r.activated_at ? 3 : 1;
    label = r.activated_at ? "Resit expired — no saved answers" : "Resit expired — not taken";
  } else if (r.status === "ended") {
    group = "submitted"; step = 4;
    label = `Submitted — ${progress}${r.auto_submitted ? " (auto-submitted at time up)" : ""}`;
  } else if (r.status === "locked") {
    group = "locked";
    step = r.activated_at ? 3 : 2;
    label = r.activated_at ? `Locked while answering — ${progress}` : "Locked before starting";
  } else if (r.status === "active") {
    group = "active";
    if (answered === 0) { step = 2; label = "Entered — nothing answered yet"; }
    else if (total && answered >= total) { step = 3; label = `All ${total} answered — hasn't submitted yet`; }
    else { step = 3; label = `Answering — ${progress}`; }
  } else {
    group = "not_started"; step = 1;
    label = r.activated_at ? "Unlocked — waiting to resume"
          : resit_state === "scheduled" ? `Resit scheduled — opens ${formatEAT(r.resit_starts_at)}`
          : r.resit_allowed ? "Resit granted — hasn't entered yet"
          : "Token issued — hasn't entered yet";
  }

  const { draft_answered_count, last_heartbeat_age, submitted_answer_count, ...rest } = r; // never ship the drafts themselves
  return { ...rest, resit_state, group, step, step_label: label, answered_count: answered, total_questions: total, connection };
};

// Admin: every exam session (not started / active / locked / submitted) with its
// step and progress, so the screen can group them, count them, search them and
// export each group.
// Short-lived cache + in-flight de-duplication. The Device Locks tab polls this
// endpoint, and the page also fires it on load; when the query was slow each
// poll started ANOTHER copy while the first was still running, the copies
// competed for the same connections, and everything snowballed into the 45s
// ETIMEOUT. Now identical requests inside a few seconds share one query.
const EXAM_SESSIONS_TTL_MS = 5000;
const examSessionsCache = new Map(); // key -> { at, promise }

const queryExamSessions = async (pool, aid) => {
  const request = pool.request();
  if (aid) request.input("aid", sql.Int, aid);
  const result = await request.query(`
      SELECT es.id, es.e_assessment_id, es.student_id, es.token, es.status, es.device_id, es.device_label,
             es.issued_at, es.activated_at, es.last_heartbeat, es.locked_at, es.lock_reason, es.ended_at,
             es.auto_submitted, es.resit_allowed, es.attempt_no, es.resit_starts_at, es.resit_expires_at, es.resit_expired_at,
             st.name AS student_name, st.studentClass AS student_class, st.username AS student_username,
             a.title AS assessment_title, a.subject AS subject_name,
             ISNULL(a.duration_minutes, 30) AS duration_minutes,
             ISNULL(vpc.n, 0) AS photo_count,
             ISNULL(qc.n, 0) AS total_questions,
             sub.id AS submission_id, sub.submitted_at AS submitted_at,
             -- only finished sessions need the submitted-answer count, and DATALENGTH
             -- avoids converting every essay to NVARCHAR(MAX) just to measure it
             CASE WHEN es.status = 'ended' AND sub.id IS NOT NULL THEN
               (SELECT COUNT(*) FROM e_assessment_answers ans
                 WHERE ans.submission_id = sub.id
                   AND (ISNULL(ans.selected_answer, '') <> '' OR DATALENGTH(ans.essay_answer) > 0))
             END AS submitted_answer_count,
             CASE WHEN es.status IN ('active','locked') AND es.activated_at IS NOT NULL
                  THEN ${secondsLeftSql("a", "es")} END AS seconds_left,
             CASE WHEN es.last_heartbeat IS NOT NULL THEN DATEDIFF(SECOND, es.last_heartbeat, GETDATE()) END AS last_heartbeat_age,
             d.answered_count AS draft_answered_count
      FROM e_assessment_exam_sessions es
      LEFT JOIN Students st ON st.id = es.student_id
      LEFT JOIN e_assessments a ON a.id = es.e_assessment_id
      LEFT JOIN e_assessment_submissions sub
             ON sub.e_assessment_id = es.e_assessment_id AND sub.student_id = es.student_id
      LEFT JOIN e_assessment_drafts d
             ON d.e_assessment_id = es.e_assessment_id AND d.student_id = es.student_id
            AND es.status IN ('active','locked')
      -- aggregated once, instead of a correlated COUNT per session row (slow with many students)
      LEFT JOIN (SELECT session_id, COUNT(*) AS n FROM e_assessment_violation_photos GROUP BY session_id) vpc ON vpc.session_id = es.id
      LEFT JOIN (SELECT e_assessment_id, COUNT(*) AS n FROM e_assessment_questions GROUP BY e_assessment_id) qc ON qc.e_assessment_id = es.e_assessment_id
      WHERE (es.status IN ('locked','active','issued') OR (es.status = 'ended' AND (sub.id IS NOT NULL OR es.resit_expired_at IS NOT NULL)))
        AND ${notArchived("es.e_assessment_id")}
        ${aid ? "AND es.e_assessment_id = @aid" : ""}
      ORDER BY CASE es.status WHEN 'locked' THEN 0 WHEN 'active' THEN 1 WHEN 'issued' THEN 2 ELSE 3 END,
               ISNULL(es.last_heartbeat, ISNULL(es.ended_at, es.issued_at)) DESC
    `);
  return (result.recordset || []).map(describeExamSession);
};

const getExamSessions = async (req, res) => {
  try {
    const aid = toInt(req.query.assessmentId);
    const key = `${req.dbTenant || "default"}:${aid || 0}`;
    const hit = examSessionsCache.get(key);
    let promise;
    if (hit && Date.now() - hit.at < EXAM_SESSIONS_TTL_MS) {
      promise = hit.promise; // fresh result, or the same query still running
    } else {
      promise = queryExamSessions(req.pool, aid);
      examSessionsCache.set(key, { at: Date.now(), promise });
      promise.catch(() => { if (examSessionsCache.get(key)?.promise === promise) examSessionsCache.delete(key); });
    }
    res.json(await promise);
  } catch (err) {
    console.error("GET EXAM SESSIONS ERROR:", err);
    res.status(500).json([]);
  }
};

// Admin: students who sat down for an exam (a session exists and has ended)
// but have NO submission — e.g. time ran out with nothing saved, or the
// session was closed. They have no row on the submissions tab, so this is
// where an admin finds them to grant a resit.
const getUnsubmittedSessions = async (req, res) => {
  try {
    const pool = req.pool;
    const result = await pool.request().query(`
      SELECT es.id, es.e_assessment_id, es.student_id, es.status, es.attempt_no,
             es.activated_at, es.ended_at, es.auto_submitted,
             st.name AS student_name, st.studentClass AS student_class,
             a.title AS assessment_title, a.subject AS subject_name
      FROM e_assessment_exam_sessions es
      INNER JOIN e_assessments a ON a.id = es.e_assessment_id
      LEFT JOIN Students st ON st.id = es.student_id
      WHERE es.status = 'ended'
        AND ISNULL(es.resit_allowed, 0) = 0
        AND (es.activated_at IS NOT NULL OR es.resit_expired_at IS NULL)
        AND ${notArchived("es.e_assessment_id")}
        AND NOT EXISTS (
          SELECT 1 FROM e_assessment_submissions s
          WHERE s.e_assessment_id = es.e_assessment_id AND s.student_id = es.student_id
        )
      ORDER BY es.ended_at DESC
    `);
    res.json(result.recordset || []);
  } catch (err) {
    console.error("GET UNSUBMITTED SESSIONS ERROR:", err);
    res.status(500).json([]);
  }
};

// Admin: unlock — clears device binding so the student can resume on a chosen device
const unlockExamSession = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    const result = await pool.request().input("id", sql.Int, id).query(`
      UPDATE e_assessment_exam_sessions
      SET status = 'issued', device_id = NULL, device_label = NULL,
          locked_at = NULL, lock_reason = NULL
      WHERE id = @id AND status = 'locked'
    `);
    // Only a locked row can be unlocked — never revive a submitted exam.
    if (!result.rowsAffected[0]) {
      return res.status(409).json({ message: "This session is not locked (it may already be unlocked or finished)" });
    }
    res.json({ success: true, message: "Session unlocked" });
  } catch (err) {
    console.error("UNLOCK EXAM SESSION ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

// Admin: unlock MANY locked sessions at once (e.g. a network blip locked half
// the room). Same effect as unlockExamSession per row — clears the device
// binding so each student can resume on a device of their choice — and, like
// it, only ever touches rows that are currently 'locked'. Must be told what to
// unlock, explicitly: a list of session ids, one assessment, or all:true.
const unlockExamSessionsBulk = async (req, res) => {
  try {
    const pool = req.pool;
    const ids = Array.isArray(req.body?.sessionIds)
      ? [...new Set(req.body.sessionIds.map(toInt).filter(Boolean))]
      : null;
    const aid = toInt(req.body?.assessmentId);
    const all = req.body?.all === true;

    if (ids && ids.length > 2000) return res.status(400).json({ message: "Too many sessions at once (max 2000)" });
    if (!(ids && ids.length) && !aid && !all) {
      return res.status(400).json({ message: "Say what to unlock: sessionIds, assessmentId, or all: true" });
    }

    const request = pool.request();
    let scope = "1 = 1";
    if (ids && ids.length) scope = `id IN (${ids.join(",")})`; // integers only (toInt above) — safe to inline
    else if (aid) { request.input("aid", sql.Int, aid); scope = "e_assessment_id = @aid"; }

    const result = await request.query(`
      UPDATE e_assessment_exam_sessions
      SET status = 'issued', device_id = NULL, device_label = NULL,
          locked_at = NULL, lock_reason = NULL
      WHERE status = 'locked' AND ${scope}
    `);
    const unlocked = result.rowsAffected[0] || 0;
    res.json({ success: true, unlocked, message: unlocked ? `${unlocked} session${unlocked === 1 ? "" : "s"} unlocked` : "Nothing to unlock" });
  } catch (err) {
    console.error("BULK UNLOCK EXAM SESSIONS ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

/* =========================================================================
   ADMIN LIVE CONTROL — submit, stop or watch ONE student's exam at any moment
   ─────────────────────────────────────────────────────────────────────────
   SUBMIT  (POST /admin/exam-sessions/:id/submit, /submit-bulk)
           Ends the exam now and submits the student's LAST AUTOSAVE (the
           device syncs every ~30s) — the same path the time-up sweep uses, so
           marking, split rules and the "Submitted" group all behave normally.
           It is final: the student's screen goes to "Exam finished".
   STOP    (PUT /admin/exam-sessions/:id/stop, /stop-bulk)
           PAUSES the exam: the session is locked, the student's screen shows
           the locked page within ~10s, and nothing they type is lost (a locked
           bound device can still flush its answers). It is reversible — use
           Unlock to let them resume — and if nobody unlocks it, the saved
           answers are submitted automatically when the time ends.
   WATCH   (GET /admin/exam-sessions/:id/activity)
           Live view of one session: connection, time left, the answers saved
           so far, and the student's recent activity-log events.
========================================================================= */
const ADMIN_STOP_REASON = "[admin_stop] Stopped by the invigilator";
const ADMIN_BULK_MAX = 2000;

// Sessions an admin action should touch: an explicit id list, or every
// session of one assessment. Never "everything" — the caller must say what.
const sessionsForAdminAction = async (pool, body) => {
  const ids = Array.isArray(body?.sessionIds)
    ? [...new Set(body.sessionIds.map(toInt).filter(Boolean))] : null;
  const aid = toInt(body?.assessmentId);
  if (ids && ids.length > ADMIN_BULK_MAX) return { error: `Too many sessions at once (max ${ADMIN_BULK_MAX})` };
  if (!(ids && ids.length) && !aid) return { error: "Say which sessions: sessionIds or assessmentId" };
  const request = pool.request();
  let scope;
  if (ids && ids.length) scope = `id IN (${ids.join(",")})`; // integers only (toInt) — safe to inline
  else { request.input("aid", sql.Int, aid); scope = "e_assessment_id = @aid"; }
  const r = await request.query(`SELECT id, e_assessment_id, student_id, status, activated_at FROM e_assessment_exam_sessions WHERE ${scope}`);
  return { rows: r.recordset || [] };
};

// Submit one session from its last autosave. Returns a short result code.
const forceSubmitSession = async (pool, row) => {
  if (row.status === "ended") return "already_ended";
  if (row.status === "issued" && !row.activated_at) return "not_started"; // never entered: nothing to submit
  const d = await pool.request()
    .input("aid", sql.Int, row.e_assessment_id).input("sid", sql.Int, row.student_id)
    .query(`SELECT answers_json FROM e_assessment_drafts WHERE e_assessment_id = @aid AND student_id = @sid`);
  let draft = {};
  try { draft = d.recordset[0]?.answers_json ? JSON.parse(d.recordset[0].answers_json) : {}; } catch (_) { draft = {}; }

  const closeSession = () => pool.request().input("id", sql.Int, row.id).query(`
    UPDATE e_assessment_exam_sessions SET status = 'ended', ended_at = GETDATE(), auto_submitted = 1
    WHERE id = @id AND status IN ('active','locked','issued')`);

  if (!hasSavedAnswers(draft)) { await closeSession(); return "closed_no_answers"; }

  const q = await pool.request().input("aid", sql.Int, row.e_assessment_id)
    .query(`SELECT id, question_type FROM e_assessment_questions WHERE e_assessment_id = @aid`);
  const types = {};
  q.recordset.forEach((x) => { types[x.id] = x.question_type; });

  const out = await persistAttempt(pool, {
    assessmentId: row.e_assessment_id, studentId: row.student_id,
    answers: draftToAnswerArray(draft, types), auto: true,
  });
  if (out.ok) return "submitted";
  await closeSession(); // a submission already exists (duplicate) — just close the session
  return "already_submitted";
};

const submitSummary = (results) => {
  const n = (k) => results.filter((r) => r === k).length;
  const submitted = n("submitted") + n("closed_no_answers") + n("already_submitted");
  const parts = [];
  if (n("submitted")) parts.push(`${n("submitted")} submitted`);
  if (n("closed_no_answers")) parts.push(`${n("closed_no_answers")} closed with no saved answers`);
  if (n("already_submitted")) parts.push(`${n("already_submitted")} already had a submission`);
  const skipped = n("already_ended") + n("not_started") + n("failed");
  if (skipped) parts.push(`${skipped} skipped (already finished / not started / failed)`);
  return { submitted, message: parts.length ? parts.join(", ") : "Nothing to submit" };
};

const adminSubmitExamSession = async (req, res) => {
  try {
    const id = toInt(req.params.id);
    const found = await sessionsForAdminAction(req.pool, { sessionIds: [id] });
    if (found.error || !found.rows.length) return res.status(404).json({ message: "Session not found" });
    const result = await forceSubmitSession(req.pool, found.rows[0]);
    examSessionsCache.clear();
    if (result === "not_started") return res.status(409).json({ message: "This student has not entered the exam yet, so there is nothing to submit" });
    if (result === "already_ended") return res.status(409).json({ message: "This exam is already finished" });
    res.json({ success: true, result, message: submitSummary([result]).message });
  } catch (err) {
    if (err?.code === "QUEUE_BUSY") return res.status(503).json({ message: "The server is busy submitting exams — try again in a few seconds" });
    console.error("ADMIN SUBMIT EXAM SESSION ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

const adminSubmitExamSessionsBulk = async (req, res) => {
  try {
    const found = await sessionsForAdminAction(req.pool, req.body);
    if (found.error) return res.status(400).json({ message: found.error });
    const results = [];
    for (const row of found.rows) {
      try { results.push(await forceSubmitSession(req.pool, row)); }
      catch (e) { console.error(`ADMIN BULK SUBMIT failed (session ${row.id}):`, e.message); results.push("failed"); }
    }
    examSessionsCache.clear();
    const { submitted, message } = submitSummary(results);
    res.json({ success: true, submitted, message });
  } catch (err) {
    console.error("ADMIN BULK SUBMIT EXAM SESSIONS ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

const stopSessionsSql = (scope) => `
  UPDATE e_assessment_exam_sessions
  SET status = 'locked', locked_at = GETDATE(), lock_reason = @reason
  WHERE status = 'active' AND ${scope}`;

const adminStopExamSession = async (req, res) => {
  try {
    const id = toInt(req.params.id);
    const r = await req.pool.request().input("id", sql.Int, id).input("reason", sql.NVarChar(300), ADMIN_STOP_REASON)
      .query(stopSessionsSql("id = @id"));
    examSessionsCache.clear();
    if (!r.rowsAffected[0]) return res.status(409).json({ message: "Only an exam that is currently active can be stopped (it may already be locked or finished)" });
    res.json({ success: true, message: "Exam stopped — the student's screen locks within a few seconds. Unlock to let them resume." });
  } catch (err) {
    console.error("ADMIN STOP EXAM SESSION ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

const adminStopExamSessionsBulk = async (req, res) => {
  try {
    const found = await sessionsForAdminAction(req.pool, req.body);
    if (found.error) return res.status(400).json({ message: found.error });
    const ids = found.rows.filter((r) => r.status === "active").map((r) => r.id);
    if (!ids.length) return res.json({ success: true, stopped: 0, message: "No active exams to stop" });
    const r = await req.pool.request().input("reason", sql.NVarChar(300), ADMIN_STOP_REASON)
      .query(stopSessionsSql(`id IN (${ids.join(",")})`));
    examSessionsCache.clear();
    const stopped = r.rowsAffected[0] || 0;
    res.json({ success: true, stopped, message: `${stopped} exam${stopped === 1 ? "" : "s"} stopped — unlock to let students resume` });
  } catch (err) {
    console.error("ADMIN BULK STOP EXAM SESSIONS ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

// A drawing is a PNG data URL inside the answer — never ship megabytes to the
// live view, and cap very long essays (the full text is in the marking screen).
const ACTIVITY_ANSWER_MAX_CHARS = 6000;
const liveAnswerText = (v) => {
  if (v == null) return "";
  const t = String(v);
  if (/data:image\//i.test(t)) return "[drawing]";
  return t.length > ACTIVITY_ANSWER_MAX_CHARS ? `${t.slice(0, ACTIVITY_ANSWER_MAX_CHARS)}…` : t;
};

const getExamSessionActivity = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    const s = await pool.request().input("id", sql.Int, id).query(`
      SELECT es.id, es.e_assessment_id, es.student_id, es.token, es.status, es.device_label,
             es.issued_at, es.activated_at, es.last_heartbeat, es.locked_at, es.lock_reason,
             es.ended_at, es.auto_submitted,
             st.name AS student_name, st.studentClass AS student_class, st.username AS student_username,
             a.title AS assessment_title, a.subject AS subject_name,
             ISNULL(a.duration_minutes, 30) AS duration_minutes,
             CASE WHEN es.status IN ('active','locked') AND es.activated_at IS NOT NULL
                  THEN ${secondsLeftSql("a", "es")} END AS seconds_left,
             CASE WHEN es.last_heartbeat IS NOT NULL THEN DATEDIFF(SECOND, es.last_heartbeat, GETDATE()) END AS last_heartbeat_age,
             (SELECT COUNT(*) FROM e_assessment_violation_photos vp WHERE vp.session_id = es.id) AS photo_count
      FROM e_assessment_exam_sessions es
      LEFT JOIN Students st ON st.id = es.student_id
      LEFT JOIN e_assessments a ON a.id = es.e_assessment_id
      WHERE es.id = @id`);
    const session = s.recordset[0];
    if (!session) return res.status(404).json({ message: "Session not found" });

    const questions = (await pool.request().input("aid", sql.Int, session.e_assessment_id)
      .query(`SELECT id, question_text, question_type, marks FROM e_assessment_questions WHERE e_assessment_id = @aid ORDER BY id`)).recordset;

    // Live answers come from the autosaved draft; once submitted the draft is
    // gone, so fall back to the submission's own answers.
    let answers = {}; let answersSource = "none"; let savedAt = null;
    const d = await pool.request().input("aid", sql.Int, session.e_assessment_id).input("sid", sql.Int, session.student_id)
      .query(`SELECT answers_json, saved_at FROM e_assessment_drafts WHERE e_assessment_id = @aid AND student_id = @sid`);
    if (d.recordset[0]?.answers_json) {
      try { answers = JSON.parse(d.recordset[0].answers_json) || {}; answersSource = "autosave"; savedAt = d.recordset[0].saved_at; } catch (_) { answers = {}; }
    } else if (session.status === "ended") {
      const a = await pool.request().input("aid", sql.Int, session.e_assessment_id).input("sid", sql.Int, session.student_id).query(`
        SELECT ans.question_id, ans.selected_answer, ans.essay_answer, sub.submitted_at
        FROM e_assessment_submissions sub
        JOIN e_assessment_answers ans ON ans.submission_id = sub.id
        WHERE sub.e_assessment_id = @aid AND sub.student_id = @sid`);
      a.recordset.forEach((r) => { answers[r.question_id] = r.essay_answer != null ? r.essay_answer : r.selected_answer; savedAt = r.submitted_at; });
      if (a.recordset.length) answersSource = "submission";
    }

    const items = questions.map((q) => ({
      question_id: q.id, type: q.question_type, marks: q.marks,
      question: String(q.question_text || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300),
      answer: liveAnswerText(answers[q.id]),
    }));
    const answeredCount = items.filter((i) => i.answer.replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").trim().length > 0).length;

    // Recent events for this student on this exam (login, device, lock, stop, submit…).
    // Answers are never stored in the log — only counts and outcomes.
    const ev = await pool.request().input("aid", sql.Int, session.e_assessment_id).input("sid", sql.Int, session.student_id).query(`
      SELECT TOP 60 created_at, actor_role, action, outcome, ip, device, details
      FROM e_assessment_activity_log
      WHERE assessment_id = @aid AND (student_id = @sid OR (actor_id = @sid AND actor_role = 'student'))
      ORDER BY created_at DESC`);

    const hbAge = session.last_heartbeat_age == null ? null : Number(session.last_heartbeat_age);
    res.json({
      session: {
        ...session,
        connection: session.status === "active" ? (hbAge != null && hbAge <= HEARTBEAT_STALE_SECONDS ? "online" : "no_signal") : null,
      },
      progress: { answered: answeredCount, total: items.length, source: answersSource, saved_at: savedAt },
      answers: items,
      events: ev.recordset || [],
    });
  } catch (err) {
    console.error("GET EXAM SESSION ACTIVITY ERROR:", err);
    res.status(500).json({ message: "Failed to load the live activity" });
  }
};

/* =========================================================================
   CAMERA VIOLATION PHOTOS
   Student side: TakeEAssessment.jsx's webcam eye/gaze check no longer
   locks the exam on its own (see the HONEST SCOPE NOTE at the top of
   that file) — instead it silently, continuously uploads a timestamped,
   captioned snapshot from the student's own camera every time their
   eyes are off the screen, for an invigilator to review afterward.
   Admin side: getViolationPhotos lets that review actually happen —
   listed per exam session, newest first, alongside the same student/
   assessment context as getExamSessions above.
========================================================================= */
const uploadViolationPhoto = async (req, res) => {
  try {
    const pool = req.pool;
    const student_id = req.user?.id;
    const { assessment_id, token, device_id, image, reason, screenshot, question_id, question_number, answer_text } = req.body;
    const e_assessment_id = toInt(assessment_id);

    if (!student_id) return res.status(401).json({ success: false, message: "Unauthorized" });
    if (!e_assessment_id || !token || !image) {
      return res.status(400).json({ success: false, message: "assessment_id, token and image are required" });
    }
    // Same guardrail as every other exam-session endpoint: an exam-only
    // token is only ever valid for the one assessment it was issued for.
    if (req.user?.examOnly && req.user.examAssessmentId !== e_assessment_id) {
      return res.status(403).json({ success: false, message: "This exam session isn't valid for this assessment" });
    }

    const sessionRes = await pool.request()
      .input("token", sql.Char(6), token)
      .input("sid", sql.Int, student_id)
      .input("aid", sql.Int, e_assessment_id)
      .query(`SELECT id FROM e_assessment_exam_sessions WHERE token = @token AND student_id = @sid AND e_assessment_id = @aid`);
    if (!sessionRes.recordset.length) {
      return res.status(404).json({ success: false, message: "Exam session not found" });
    }
    const sessionId = sessionRes.recordset[0].id;

    let filename;
    try {
      filename = saveViolationPhoto(image);
    } catch (imgErr) {
      return res.status(400).json({ success: false, message: imgErr.message || "Invalid image" });
    }

    // Optional full-screen screenshot taken at the same moment. A bad or
    // missing screenshot never fails the webcam photo.
    let screenshotFile = null;
    if (screenshot) {
      try { screenshotFile = saveViolationPhoto(screenshot); } catch { screenshotFile = null; }
    }

    // Which question the student was on. The question text comes from the
    // database (not trusted from the browser) when the id belongs to this
    // assessment.
    let qId = toInt(question_id) || null;
    let qText = null;
    if (qId) {
      const qRes = await pool.request()
        .input("qid", sql.Int, qId).input("aid", sql.Int, e_assessment_id)
        .query(`SELECT question_text FROM e_assessment_questions WHERE id = @qid AND e_assessment_id = @aid`);
      if (qRes.recordset.length) qText = qRes.recordset[0].question_text;
      else qId = null;
    }

    await pool.request()
      .input("session_id", sql.Int, sessionId)
      .input("e_assessment_id", sql.Int, e_assessment_id)
      .input("student_id", sql.Int, student_id)
      .input("device_id", sql.NVarChar(200), device_id || "")
      .input("reason", sql.NVarChar(300), (reason || "").slice(0, 300))
      .input("photo_url", sql.NVarChar(500), violationPhotoUrlFor(filename))
      .input("screenshot_url", sql.NVarChar(500), screenshotFile ? violationPhotoUrlFor(screenshotFile) : null)
      .input("question_id", sql.Int, qId)
      .input("question_number", sql.Int, toInt(question_number) || null)
      .input("question_text", sql.NVarChar(sql.MAX), qText)
      .input("answer_text", sql.NVarChar(sql.MAX), typeof answer_text === "string" ? answer_text.slice(0, 4000) : null)
      .query(`
        INSERT INTO e_assessment_violation_photos
          (session_id, e_assessment_id, student_id, device_id, reason, photo_url,
           screenshot_url, question_id, question_number, question_text, answer_text)
        VALUES (@session_id, @e_assessment_id, @student_id, @device_id, @reason, @photo_url,
                @screenshot_url, @question_id, @question_number, @question_text, @answer_text)
      `);

    // Fire-and-forget from the student's point of view — this must never
    // slow down or interrupt the exam they're sitting.
    res.json({ success: true });
  } catch (err) {
    console.error("UPLOAD VIOLATION PHOTO ERROR:", err);
    res.status(500).json({ success: false, message: "Failed to save violation photo" });
  }
};

// Admin: review the evidence photos captured for one exam session (see
// getExamSessions above for the row this drills into).
const getViolationPhotos = async (req, res) => {
  try {
    const pool = req.pool;
    const sessionId = toInt(req.params.sessionId);
    if (!sessionId) return res.status(400).json({ message: "sessionId is required" });

    const result = await pool.request()
      .input("session_id", sql.Int, sessionId)
      .query(`
        SELECT id, session_id, e_assessment_id, student_id, device_id, reason, photo_url, createdAt,
               screenshot_url, question_id, question_number, question_text, answer_text
        FROM e_assessment_violation_photos
        WHERE session_id = @session_id
        ORDER BY createdAt DESC
      `);
    res.json(result.recordset || []);
  } catch (err) {
    console.error("GET VIOLATION PHOTOS ERROR:", err);
    res.status(500).json([]);
  }
};

/* =========================================================================
   STUDENT — SUBMIT / RESULT
========================================================================= */
const submitEAssessment = async (req, res) => {
  const pool = req.pool;
  try {
    const { assessment_id, token, device_id } = req.body;
    let answers = req.body.answers;
    const auto = req.body.auto === true;
    const student_id = req.user?.id;

    if (!assessment_id || !Array.isArray(answers)) {
      return res.status(400).json({ success: false, message: "Invalid submission payload" });
    }
    if (!student_id) return res.status(401).json({ success: false, message: "Unauthorized" });
    if (answers.some((a) => answerTooLarge(a?.essay_answer))) {
      return res.status(413).json({ success: false, message: "One of your answers is too large to submit. Clear some of the drawing and try again." });
    }

    if (req.user?.examOnly && req.user.examAssessmentId !== toInt(assessment_id)) {
      return res.status(403).json({ success: false, message: "This exam session isn't valid for this assessment" });
    }

    // Validate the exam session token/device before accepting the submission.
    let session = null;
    if (token) {
      const sessionCheck = await pool.request().input("token", sql.Char(6), token)
        .query(`SELECT * FROM e_assessment_exam_sessions WHERE token = @token`);
      session = sessionCheck.recordset[0];
      if (!session) return res.status(404).json({ success: false, message: "Invalid or expired exam token." });
      if ((session.e_assessment_id != null && Number(session.e_assessment_id) !== Number(assessment_id))
          || (session.student_id != null && Number(session.student_id) !== Number(student_id))) {
        return res.status(403).json({ success: false, message: "This token does not belong to this student or assessment." });
      }
      if (session.status === "locked" && !(auto && resitAccessError(session)?.code === "RESIT_EXPIRED")) return res.status(423).json({ success: false, message: "Exam session is locked. Submission rejected." });
      if (session.device_id && device_id && session.device_id !== device_id) return res.status(423).json({ success: false, message: "Device mismatch. Submission rejected." });
    } else if (auto) {
      const sessionCheck = await pool.request().input("aid", sql.Int, toInt(assessment_id)).input("sid", sql.Int, student_id)
        .query(`SELECT * FROM e_assessment_exam_sessions WHERE e_assessment_id = @aid AND student_id = @sid`);
      session = sessionCheck.recordset[0];
    }
    const scheduleError = resitAccessError(session);
    if (scheduleError) {
      const expired = scheduleError.code === "RESIT_EXPIRED";
      if (!expired || !auto || !session?.activated_at || !session.resit_allowed || session.resit_expired_at) {
        if (expired && auto && session?.resit_expired_at) return res.json({ success: true, expired: true, submission_id: null });
        return res.status(scheduleError.status).json({ success: false, code: scheduleError.code, message: scheduleError.message });
      }
      // At the hard cutoff only the server's last autosave can be submitted.
      // An offline device may not add or change answers after expiry.
      const draft = await pool.request().input("aid", sql.Int, toInt(assessment_id)).input("sid", sql.Int, student_id)
        .query(`SELECT answers_json FROM e_assessment_drafts WHERE e_assessment_id = @aid AND student_id = @sid`);
      let saved = {};
      try { saved = draft.recordset[0]?.answers_json ? JSON.parse(draft.recordset[0].answers_json) : {}; } catch { saved = {}; }
      if (!hasSavedAnswers(saved)) {
        await pool.request().input("aid", sql.Int, toInt(assessment_id)).input("sid", sql.Int, student_id).query(`
          UPDATE e_assessment_exam_sessions SET status = 'ended', ended_at = GETDATE(), resit_allowed = 0, resit_expired_at = GETUTCDATE(), auto_submitted = 1
          WHERE e_assessment_id = @aid AND student_id = @sid AND resit_allowed = 1`);
        return res.json({ success: true, expired: true, submission_id: null });
      }
      const qs = await pool.request().input("aid", sql.Int, toInt(assessment_id))
        .query(`SELECT id, question_type FROM e_assessment_questions WHERE e_assessment_id = @aid`);
      const types = {};
      (qs.recordset || []).forEach((q) => { types[q.id] = q.question_type; });
      answers = draftToAnswerArray(saved, types);
    }

    // One shared code path (utils/examAttempts) writes the submission, so a
    // normal submit, a time-up submit and the server's autosave finalizer
    // all behave identically — including archiving the previous attempt
    // when an admin has granted this student a resit.
    const result = await persistAttempt(pool, {
      assessmentId: Number(assessment_id),
      studentId: Number(student_id),
      answers,
      auto,
    });

    if (!result.ok) {
      if (result.reason === "RESIT_EXPIRED" || result.reason === "RESIT_NOT_STARTED") {
        return res.status(result.reason === "RESIT_EXPIRED" ? 410 : 409).json({ success: false, code: result.reason, message: result.message });
      }
      return res.status(409).json({
        success: false,
        message: "You have already submitted this assessment",
        submission_id: result.submissionId,
      });
    }

    return res.status(201).json({ success: true, submission_id: result.submissionId, message: "Assessment submitted successfully" });
  } catch (err) {
    // Too many submissions at once: not a failure. The student's answers are
    // still in their browser and in the autosave; the page retries on its own.
    if (isQueueBusy(err)) {
      res.set("Retry-After", String(err.retryAfterSec || 5));
      return res.status(503).json({
        success: false,
        busy: true,
        retry_after: err.retryAfterSec || 5,
        message: "Many students are submitting right now. Your answers are safe — saving them in a moment…",
      });
    }
    console.error("SUBMIT ERROR:", err);
    return res.status(500).json({ success: false, message: "Submission failed", error: err.message });
  }
};

/* Saved teacher highlights arrive as a JSON string column. Malformed/legacy
   values just mean "no point-by-point data" — never an error for the student. */
const parseStoredHighlights = (raw) => {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((h) => h && !h.prior && typeof h.text === "string")
      .map((h) => ({
        id: String(h.id ?? ""),
        text: h.text.slice(0, 500),
        mark: Number(h.mark) || 0,
        status: Number(h.mark) > 0 ? "correct" : "wrong",
        reason: typeof h.reason === "string" ? h.reason.slice(0, 500) : "",
      }));
  } catch {
    return [];
  }
};

/* Student-facing view of an approved AI evaluation: which expected points the
   answer hit, which it missed, and the reason given per criterion. Only
   teacher-approved ("approved"/"adjusted") evaluations are returned. When the
   teacher adjusted the mark, the AI's per-criterion marks are NOT sent (they
   would not add up to the final mark) — just which points were matched. */
const loadReleasedAiPoints = async (pool, submissionId) => {
  const r = await pool.request().input("submissionId", sql.Int, submissionId).query(`
    SELECT e.question_id, e.review_state, e.criteria_json, sv.criteria_json AS scheme_criteria_json
    FROM ai_marking_evaluations e
    LEFT JOIN ai_marking_scheme_versions sv ON sv.id = e.scheme_version_id
    WHERE e.submission_id = @submissionId
      AND e.review_state IN ('approved','adjusted')
      AND e.status IN ('success','needs_review')
  `);
  const out = {};
  for (const row of r.recordset) {
    let stored; let scheme;
    try { stored = JSON.parse(row.criteria_json || "null"); } catch { stored = null; }
    try { scheme = JSON.parse(row.scheme_criteria_json || "[]"); } catch { scheme = []; }
    if (!stored || !Array.isArray(stored.criteria)) continue;
    const schemeById = new Map((Array.isArray(scheme) ? scheme : []).map((c) => [c.criterionId, c]));
    const adjusted = row.review_state === "adjusted";

    out[row.question_id] = {
      adjusted,
      criteria: stored.criteria.map((c) => {
        const s = schemeById.get(c.criterionId) || {};
        const expected = Array.isArray(s.expectedPoints) ? s.expectedPoints : [];
        const matched = new Set(Array.isArray(c.matchedPoints) ? c.matchedPoints : []);
        return {
          label: String(c.label ?? s.label ?? ""),
          max_marks: Number(c.maxMarks ?? s.maxMarks) || 0,
          marks: adjusted ? null : Number(c.marksAwarded) || 0,
          explanation: typeof c.explanation === "string" ? c.explanation.slice(0, 600) : "",
          points: expected.map((text, i) => ({ text: String(text).slice(0, 300), met: matched.has(i) })),
        };
      }),
    };
  }
  return out;
};

const getStudentResult = async (req, res) => {
  try {
    const pool = req.pool;
    const assessmentId = toInt(req.params.assessmentId);
    const studentId = req.user?.id;

    if (req.user?.examOnly && req.user.examAssessmentId !== assessmentId) {
      return res.status(403).json({ message: "This exam session isn't valid for this assessment" });
    }

    const subResult = await pool.request()
      .input("assessmentId", sql.Int, assessmentId)
      .input("studentId", sql.Int, studentId)
      .query(`
        SELECT s.*, a.title AS assessment_title, a.subject AS assessment_subject,
               a.total_marks AS total_marks, t.name AS teacher_name, a.delivery AS assessment_delivery
        FROM e_assessment_submissions s
        LEFT JOIN e_assessments a ON a.id = s.e_assessment_id
        LEFT JOIN Teachers t ON t.id = a.teacher_id
        WHERE s.e_assessment_id = @assessmentId AND s.student_id = @studentId
      `);

    const submission = fixTotalMarks(subResult.recordset[0] || null);
    if (!submission) return res.json({ submission: null, released: false, questions: [] });
    // Written on paper: there is no marked paper to show, only the released mark.
    if (submission.assessment_delivery === "paper") {
      const released = submission.status === "released";
      return res.json({
        paper: true, released, questions: [],
        message: "This paper was written on paper, so there is no marked paper to open. Your mark is on your Results summary and your report card.",
        submission: released ? {
          id: submission.id, status: submission.status, score: submission.score, total_marks: submission.total_marks,
          assessment_title: submission.assessment_title, assessment_subject: submission.assessment_subject, released_at: submission.released_at,
        } : null,
      });
    }

    // Marks/answers are only ever shown to the student once the submission
    // has actually been released (see releaseMarks/bulkReleaseMarks) — a
    // submission sitting at 'submitted' or 'marked' means a teacher/admin
    // hasn't signed off on it yet, so no per-question detail goes out,
    // same principle as the exam_password redaction above.
    if (submission.status !== "released") {
      return res.json({ submission, released: false, questions: [] });
    }

    // Full marked-paper breakdown: every question on the paper, this
    // student's own answer, whether it was correct (MCQ) and the marks/
    // remarks a teacher gave it (essay) — mirrors the shape TakeEAssessment
    // shows while sitting the exam (question_text/options/images), just
    // overlaid with the answer + marking outcome instead of blank inputs.
    const questionsResult = await pool.request()
      .input("assessmentId", sql.Int, assessmentId)
      .input("submissionId", sql.Int, submission.id)
      .query(`
        SELECT q.id, q.question_text, q.marks AS max_marks, q.correct_answer, q.question_type,
               o.option_label, o.option_text,
               ans.selected_answer, ans.essay_answer, ans.is_correct, ans.marks_awarded, ans.remarks,
               ans.highlights, ans.highlighted_html, ans.music_annotations, q.model_answer_sheet
        FROM e_assessment_questions q
        LEFT JOIN e_assessment_options o ON q.id = o.question_id
        LEFT JOIN e_assessment_answers ans ON ans.question_id = q.id AND ans.submission_id = @submissionId
        WHERE q.e_assessment_id = @assessmentId
        ORDER BY q.id, o.id
      `);

    const imageResult = await pool.request()
      .input("assessmentId", sql.Int, assessmentId)
      .query(`
        SELECT qi.question_id, qi.id, qi.image_url
        FROM e_assessment_question_images qi
        INNER JOIN e_assessment_questions q ON q.id = qi.question_id
        WHERE q.e_assessment_id = @assessmentId
        ORDER BY qi.question_id, qi.sort_order, qi.id
      `);
    const imagesByQuestion = {};
    imageResult.recordset.forEach((row) => {
      (imagesByQuestion[row.question_id] ||= []).push({ id: row.id, image_url: row.image_url });
    });

    const map = {};
    questionsResult.recordset.forEach((row) => {
      if (!map[row.id]) {
        map[row.id] = {
          id: row.id,
          question_text: row.question_text,
          question_type: row.question_type || "mcq",
          max_marks: row.max_marks,
          correct_answer: row.correct_answer,
          selected_answer: row.selected_answer,
          essay_answer: row.essay_answer,
          is_correct: row.is_correct,
          marks_awarded: row.marks_awarded,
          remarks: row.remarks,
          // Teacher's point-by-point marking of an essay: `highlights` is the
          // saved list ({id,text,mark,status?}) and `highlighted_html` is the
          // answer with the <mark> spans + ✓/✗ badges baked in. The client
          // sanitises the HTML before rendering it.
          highlights: parseStoredHighlights(row.highlights),
          highlighted_html: row.highlighted_html || null,
          // Music paper: the marker's overlays on the student's drawing, and the
          // model answer — this endpoint only runs once marks are released.
          music_annotations: parseMusicAnnotations(row.music_annotations),
          model_answer_sheet: row.model_answer_sheet || null,
          ai_points: null,
          options: [],
          images: imagesByQuestion[row.id] || [],
        };
      }
      if (row.option_label) {
        map[row.id].options.push({ option_label: row.option_label, option_text: row.option_text });
      }
    });

    // Per-point breakdown for answers that were marked with AI assistance and
    // then signed off by the teacher (approved / adjusted). Best-effort: a
    // school without the AI-marking tables, or any failure here, must never
    // stop the student seeing their paper.
    try {
      const aiPoints = await loadReleasedAiPoints(pool, submission.id);
      for (const [qid, pts] of Object.entries(aiPoints)) {
        if (map[qid]) map[qid].ai_points = pts;
      }
    } catch (aiErr) {
      console.warn("GET RESULT: AI point breakdown unavailable:", aiErr.message);
    }

    res.json({ submission, released: true, questions: Object.values(map) });
  } catch (err) {
    console.error("GET RESULT ERROR:", err);
    res.status(500).json({ message: "Failed to load result" });
  }
};

/* =========================================================================
   ADMIN — REVIEW / TOGGLE / STATS
========================================================================= */
const getPendingAssessments = async (req, res) => {
  try {
    const pool = req.pool;
    const result = await pool.request().query(`
      SELECT ea.*, t.name AS teacher_name, c.name AS class_name, cte.name AS counts_to_exam_name,
        (SELECT COUNT(*) FROM e_assessment_allowed_students al2 WHERE al2.e_assessment_id = ea.id) AS allowed_count
      FROM e_assessments ea
      LEFT JOIN Teachers t ON ea.teacher_id = t.id
      LEFT JOIN Classes c ON ea.class_id = c.id
      LEFT JOIN main_examinations cte ON cte.id = ea.counts_to_exam_id
      WHERE ea.status = 'pending'
      ORDER BY ea.id DESC
    `);
    res.json(result.recordset || []);
  } catch (err) {
    console.error("GET PENDING ERROR:", err);
    res.status(500).json([]);
  }
};

const reviewAssessment = async (req, res) => {
  try {
    const pool = req.pool;
    const assessmentId = toInt(req.params.id);
    const { status, admin_comment } = req.body;
    if (!["approved", "rejected"].includes(status)) return res.status(400).json({ message: "Invalid status" });

    const existing = await pool.request().input("id", sql.Int, assessmentId)
      .query(`SELECT teacher_id, title FROM e_assessments WHERE id = @id`);

    await pool.request()
      .input("id", sql.Int, assessmentId)
      .input("status", sql.NVarChar, status)
      .input("admin_comment", sql.NVarChar, admin_comment || "")
      .query(`UPDATE e_assessments SET status = @status, admin_comment = @admin_comment WHERE id = @id`);

    // update 79: approved = it starts counting towards its Main Examination (if set); rejected = it stops
    try { await catShare.refreshCat(pool, assessmentId); } catch (e) { console.error("EXAM SHARE REFRESH (REVIEW) FAILED:", e.message); }
    // update 83: approved -> the teacher who set it marks every script (no allocation needed). Never throws.
    const setter = status === "approved" ? await setterMarking.allocateToSetter(pool, { assessmentId }) : { allocated: 0 };

    if (existing.recordset.length && existing.recordset[0].teacher_id) {
      const { teacher_id, title } = existing.recordset[0];
      await notifyOne(pool, teacher_id, "Teachers", {
        title: status === "approved" ? "Assessment Approved" : "Assessment Rejected",
        message: status === "approved"
          ? `Your assessment "${title}" was approved and can now be activated for students. You mark it: its scripts come to you automatically.`
          : `Your assessment "${title}" was rejected.${admin_comment ? ` Reason: ${admin_comment}` : ""}`,
        type: "exam",
      });
    }

    res.json({ success: true, message: `Assessment ${status}`, setter_allocated: setter.allocated });
  } catch (err) {
    console.error("REVIEW ERROR:", err);
    res.status(500).json({ message: "Review failed" });
  }
};

// Admin switch: restrict an assessment to Windows/Mac laptops & desktops.
// Takes an explicit { enabled: true|false } (never a blind flip) and is
// allowed at any time — including while the exam is live; students already
// on a phone/tablet are rejected on their next heartbeat/autosave.
// Admin: browse / export the E-Assessment activity log (who did what, when).
const getActivityLog = async (req, res) => {
  try {
    const fmt = String(req.query.format || "").toLowerCase();
    const wantsCsv = fmt === "csv";
    const wantsAll = fmt === "all"; // every matching row as JSON — the admin page builds the letterhead PDF/CSV from it
    const { rows, total, page, limit } = await queryActivityLog(req.pool, req.query, { forCsv: wantsCsv || wantsAll });

    if (!wantsCsv) return res.json({ success: true, rows, total, page, limit });

    const esc = (v) => {
      let t = v == null ? "" : String(v);
      if (/^[=+\-@]/.test(t)) t = "'" + t; // stop spreadsheet formula injection
      return `"${t.replace(/"/g, '""')}"`;
    };
    const header = ["Time","Portal","Role","Actor","Username","Action","Outcome","HTTP","Assessment","Student","IP","Device","Details"];
    const lines = [header.map(esc).join(",")];
    for (const r of rows) {
      lines.push([
        r.created_at ? new Date(r.created_at).toISOString() : "",
        r.portal, r.actor_role, r.actor_name, r.actor_username, r.action, r.outcome, r.http_status,
        r.assessment_title || r.assessment_id, r.student_name || r.student_username || r.student_id,
        r.ip, r.device, r.details,
      ].map(esc).join(","));
    }
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="e-assessment-activity-${new Date().toISOString().slice(0,10)}.csv"`);
    res.send("\uFEFF" + lines.join("\r\n"));
  } catch (err) {
    console.error("GET ACTIVITY LOG ERROR:", err);
    res.status(500).json({ success: false, message: "Failed to load the activity log" });
  }
};

/* =========================================================================
   TRAINEE ACCESS + OPEN/CLOSE WINDOW (Admin > E-Assessments > "Who can sit")
   GET  /admin/:id/access -> { restrict_students, available_from,
        available_until, allowed_student_ids, students: [...] }
        (students = active trainees in the assessment's class / year)
   PUT  /admin/:id/access  body { restrict_students: bool,
        student_ids?: number[], available_from?: string|null,
        available_until?: string|null }
        Times are East Africa Time wall-clock ("YYYY-MM-DDTHH:mm").
========================================================================= */
const getAccessSettings = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid assessment ID" });

    const a = await pool.request().input("id", sql.Int, id).query(`
      SELECT ISNULL(restrict_students, 0) AS restrict_students, available_from, available_until
      FROM e_assessments WHERE id = @id`);
    if (!a.recordset.length) return res.status(404).json({ message: "Assessment not found" });

    const pickable = await pool.request().input("aid", sql.Int, id).query(`
      SELECT st.id, st.name, st.username, st.studentClass
      FROM e_assessments ea
      INNER JOIN Students st ON (
           st.studentClass IN (SELECT c.name FROM Classes c WHERE c.id = ea.class_id)
        OR (ea.year_of_study IS NOT NULL AND st.yearOfStudy = ea.year_of_study)
      )
      WHERE ea.id = @aid
        AND (st.status IS NULL OR LTRIM(RTRIM(st.status)) = '' OR LOWER(st.status) = 'active')
      ORDER BY st.studentClass, st.name`);
    const allowed = await pool.request().input("aid", sql.Int, id)
      .query(`SELECT student_id FROM e_assessment_allowed_students WHERE e_assessment_id = @aid`);

    res.json({
      success: true,
      restrict_students: !!a.recordset[0].restrict_students,
      available_from: a.recordset[0].available_from,
      available_until: a.recordset[0].available_until,
      allowed_student_ids: allowed.recordset.map((r) => r.student_id),
      students: pickable.recordset,
    });
  } catch (err) {
    console.error("GET ACCESS SETTINGS ERROR:", err);
    res.status(500).json({ message: "Failed to load the access settings" });
  }
};

const setAccessSettings = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid assessment ID" });
    const body = req.body || {};
    if (typeof body.restrict_students !== "boolean") {
      return res.status(400).json({ message: "`restrict_students` (true/false) is required" });
    }
    const exists = await pool.request().input("id", sql.Int, id).query(`SELECT id FROM e_assessments WHERE id = @id`);
    if (!exists.recordset.length) return res.status(404).json({ message: "Assessment not found" });

    const touchesWindow = "available_from" in body || "available_until" in body;
    let from = null, until = null;
    if (touchesWindow) {
      from = toWallClock(body.available_from);
      until = toWallClock(body.available_until);
      if (body.available_from && !from) return res.status(400).json({ message: "The opening date/time isn't valid" });
      if (body.available_until && !until) return res.status(400).json({ message: "The closing date/time isn't valid" });
      if (from && until && until <= from) {
        return res.status(400).json({ message: "The closing time must be after the opening time" });
      }
      if (from || until) {
        // Assessments run by a Main Examination timetable are opened/closed by
        // that schedule, so a second window here would just conflict with it.
        const linked = await pool.request().input("id", sql.Int, id).query(
          `SELECT TOP 1 1 AS x FROM exam_subject_sessions WHERE e_assessment_id = @id AND status <> 'draft'`);
        if (linked.recordset.length) {
          return res.status(409).json({ message: "This assessment is scheduled as a Main Examination subject. Set its times from the Main Examination timetable instead." });
        }
      }
    }

    const ids = Array.isArray(body.student_ids)
      ? [...new Set(body.student_ids.map(toInt).filter(Boolean))]
      : null;
    if (body.restrict_students && ids && ids.length === 0) {
      return res.status(400).json({ message: "Pick at least one trainee, or choose \"All active trainees\"." });
    }

    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      const rq = new sql.Request(tx).input("id", sql.Int, id).input("r", sql.Bit, body.restrict_students ? 1 : 0);
      if (touchesWindow) {
        rq.input("from", sql.DateTime, from).input("until", sql.DateTime, until);
        await rq.query(`
          UPDATE e_assessments
          SET restrict_students = @r, available_from = @from, available_until = @until,
              schedule_opened_at = NULL, schedule_closed_at = NULL
          WHERE id = @id`);
      } else {
        await rq.query(`UPDATE e_assessments SET restrict_students = @r WHERE id = @id`);
      }
      if (ids) {
        await new sql.Request(tx).input("id", sql.Int, id)
          .query(`DELETE FROM e_assessment_allowed_students WHERE e_assessment_id = @id`);
        for (const sid of ids) {
          await new sql.Request(tx).input("id", sql.Int, id).input("sid", sql.Int, sid)
            .query(`INSERT INTO e_assessment_allowed_students (e_assessment_id, student_id) VALUES (@id, @sid)`);
        }
      }
      await tx.commit();
    } catch (txErr) {
      try { await tx.rollback(); } catch { /* already rolled back */ }
      throw txErr;
    }

    // update 79: the students it counts for in a Main Examination follow the picked students
    try { await catShare.refreshCat(pool, id); } catch (e) { console.error("EXAM SHARE REFRESH (ACCESS) FAILED:", e.message); }

    const fresh = await pool.request().input("id", sql.Int, id).query(`
      SELECT ISNULL(restrict_students, 0) AS restrict_students, available_from, available_until,
             (SELECT COUNT(*) FROM e_assessment_allowed_students WHERE e_assessment_id = @id) AS allowed_count
      FROM e_assessments WHERE id = @id`);
    const f = fresh.recordset[0];
    res.json({
      success: true,
      restrict_students: !!f.restrict_students,
      available_from: f.available_from,
      available_until: f.available_until,
      allowed_count: f.allowed_count,
      message: "Trainee access and schedule saved.",
    });
  } catch (err) {
    console.error("SET ACCESS SETTINGS ERROR:", err);
    res.status(500).json({ message: "Failed to save the access settings" });
  }
};

/* =========================================================================
   ACTIVATE / DEACTIVATE STUDENTS (Admin > E-Assessments > "Students" tab)
   GET /admin/students-activation -> every student with ALL their details
        (for searching) + `deactivated` / `account_active` flags.
   PUT /admin/students-activation/status  body { student_ids: number[], active: bool }
        active=false -> the student can no longer see / log in to / start ANY
                        e-assessment (their portal account is untouched)
        active=true  -> access restored
   Enforced everywhere access is checked (exam login, the student's list,
   starting/resuming a session). Someone already typing keeps their open page
   until they refresh/resume — they cannot start or resume after that.
========================================================================= */
const getStudentsActivation = async (req, res) => {
  try {
    const r = await req.pool.request().query(`
      SELECT st.id, st.name, st.admissionNo, st.username, st.studentClass, st.yearOfStudy,
             st.gender, st.email, st.phone, st.assessmentNumber, st.status,
             CASE WHEN bz.id IS NULL THEN 0 ELSE 1 END AS deactivated
      FROM Students st
      LEFT JOIN e_assessment_blocked_students bz ON bz.student_id = st.id
      ORDER BY st.studentClass, st.name`);
    const students = r.recordset.map((s) => ({
      ...s,
      deactivated: !!s.deactivated,
      account_active: isActiveStudent(s.status),
    }));
    res.json({ success: true, students });
  } catch (err) {
    console.error("GET STUDENTS ACTIVATION ERROR:", err);
    res.status(500).json({ message: "Failed to load the students" });
  }
};

const setStudentsActivation = async (req, res) => {
  try {
    const pool = req.pool;
    const body = req.body || {};
    if (typeof body.active !== "boolean") {
      return res.status(400).json({ message: "`active` (true/false) is required" });
    }
    const ids = Array.isArray(body.student_ids)
      ? [...new Set(body.student_ids.map(toInt).filter(Boolean))]
      : [];
    if (!ids.length) return res.status(400).json({ message: "Pick at least one student" });
    if (ids.length > 5000) return res.status(400).json({ message: "Too many students at once (max 5000)" });

    const by = toInt(req.user?.id) || null;
    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      for (const sid of ids) {
        const rq = new sql.Request(tx).input("sid", sql.Int, sid);
        if (body.active) {
          await rq.query(`DELETE FROM e_assessment_blocked_students WHERE student_id = @sid`);
        } else {
          await rq.input("by", sql.Int, by).query(`
            IF NOT EXISTS (SELECT 1 FROM e_assessment_blocked_students WHERE student_id = @sid)
              INSERT INTO e_assessment_blocked_students (student_id, deactivated_by) VALUES (@sid, @by)`);
        }
      }
      await tx.commit();
    } catch (txErr) {
      try { await tx.rollback(); } catch { /* already rolled back */ }
      throw txErr;
    }

    res.json({
      success: true,
      active: body.active,
      student_ids: ids,
      message: `${ids.length} student${ids.length === 1 ? "" : "s"} ${body.active ? "activated" : "deactivated"} for all assessments.`,
    });
  } catch (err) {
    console.error("SET STUDENTS ACTIVATION ERROR:", err);
    res.status(500).json({ message: "Failed to update the students" });
  }
};

const setDesktopOnly = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid assessment ID" });
    if (typeof req.body?.enabled !== "boolean") {
      return res.status(400).json({ message: "`enabled` (true/false) is required" });
    }
    const enabled = req.body.enabled;

    const r = await pool.request()
      .input("id", sql.Int, id)
      .input("v", sql.Bit, enabled ? 1 : 0)
      .query(`UPDATE e_assessments SET desktop_only = @v WHERE id = @id; SELECT @@ROWCOUNT AS n;`);
    if (!r.recordset[0]?.n) return res.status(404).json({ message: "Assessment not found" });

    invalidateDesktopOnlyCache(req.user?.tenant, id); // this server instance sees it instantly
    res.json({
      success: true,
      desktop_only: enabled,
      message: enabled
        ? "Desktop-only is ON — phones and tablets are now blocked from this exam."
        : "Desktop-only is OFF — any device can take this exam.",
    });
  } catch (err) {
    console.error("SET DESKTOP-ONLY ERROR:", err);
    res.status(500).json({ message: "Failed to update the device restriction" });
  }
};


/* =========================================================================
   SAFE EXAM BROWSER — auto-launch support (public, no login: a student hits
   these before signing in).
     GET /e-assessments/public/:id/seb-info    -> { require_seb }
     GET /e-assessments/public/:id/seb-config  -> .seb file. Opening it makes
        the INSTALLED Safe Exam Browser start and load this exam's page.
   The config is deterministic (no timestamps) so its SEB Config Key stays
   stable; it holds nothing secret — just the exam's start URL.
========================================================================= */
const zlib = require("zlib");
const { getReportCardSource } = require("../utils/reportCardSource");

const findAssessmentAnyTenant = async (id) => {
  for (const tenantKey of listTenantKeys()) {
    try {
      const pool = await getPool(tenantKey);
      const r = await pool.request().input("id", sql.Int, id)
        .query(`SELECT a.id, a.title, ISNULL(a.require_seb,0) AS require_seb,
                 a.seb_quit_password, c.file_name AS seb_config_name, c.data AS seb_config
                 FROM e_assessments a
                 LEFT JOIN e_assessment_seb_configs c ON c.assessment_id = a.id
                 WHERE a.id = @id`);
      if (r.recordset[0]) return { ...r.recordset[0], _pool: pool, _tenant: tenantKey };
    } catch (e) { /* try next tenant */ }
  }
  return null;
};

// Offline paper (see utils/examAccess.js isOfflinePaper)? A hiccup = not offline here;
// exam-login and start-exam still refuse an offline paper on their own.
const sebOffline = async (a) => {
  if (!a || !a._pool) return false;
  try { return await isOfflinePaper(a._pool, a.id, a._tenant); } catch { return false; }
};

const getSebInfo = async (req, res) => {
  try {
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid assessment ID" });
    const a = await findAssessmentAnyTenant(id);
    const offline = await sebOffline(a);
    res.set("Cache-Control", "no-store");
    // offline: this paper is sat on the offline exams page, not online. Its .seb
    // (seb-config below) is then the school's offline exams file, never an upload.
    return res.json({ require_seb: !!(a && a.require_seb), custom_config: !offline && !!(a && a.seb_config_name), offline });
  } catch (err) {
    console.error("GET SEB INFO ERROR:", err.message);
    return res.json({ require_seb: false });
  }
};

const xmlEsc = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// API address for the static offline exams page (same rule as routes/offlineExams.js publicApiBase).
const offlineApiBase = (req) => {
  const fixed = String(process.env.OFFLINE_EXAMS_API_URL || "").trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(fixed)) return fixed;
  const proto = String(req.get("x-forwarded-proto") || req.protocol || "https").split(",")[0].trim();
  const host = String(req.get("x-forwarded-host") || req.get("host") || "").split(",")[0].trim();
  return `${proto}://${host}/api`;
};

const downloadSebConfig = async (req, res) => {
  try {
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid assessment ID" });
    const a = await findAssessmentAnyTenant(id);
    if (!a) return res.status(404).json({ message: "Assessment not found" });

    // Offline paper: hand out the school's offline exams file instead. It opens the
    // offline exams page (download today's papers, sit them without internet), keeps
    // the downloaded papers between runs and carries the school certificate.
    if (await sebOffline(a)) {
      const OS = require("../services/offlineExams/service");
      const offlineRepo = require("../services/offlineExams/repo");
      const { buildOfflineSebPlist } = require("../services/offlineExams/seb");
      const ca = await OS.ensureCa(a._pool, offlineRepo, a._tenant);
      const origin = OS.pickOrigin(req.query.origin);
      // ?k= launch code (from exam-login): the offline page downloads this paper by itself.
      const k = String(req.query.k || "");
      const launch = /^[A-Za-z0-9._-]{20,2000}$/.test(k) ? `&k=${encodeURIComponent(k)}` : "";
      const startURL = `${origin}/offline-exams/index.html?api=${encodeURIComponent(offlineApiBase(req))}${launch}`;
      const sebSettings = await SEB_SCHOOL.getSebSettings(a._pool, offlineRepo);
      const plist = buildOfflineSebPlist({
        startURL,
        quitURL: `${origin}/offline-exams/quit`,
        caCertPem: ca.certPem,
        quitPassword: SEB_SCHOOL.effectiveQuitPassword(sebSettings),
        settings: sebSettings,
        allowUrls: [offlineApiBase(req)],
      });
      res.set({
        "Content-Type": "application/seb",
        "Content-Disposition": 'attachment; filename="offline-exams.seb"',
        "Cache-Control": "no-store",
        "X-Seb-Source": "offline",
        "X-Seb-Start-Url": require("../utils/docKit/registry").headerSafe(startURL) || "",
      });
      return res.send(buildSebFile(plist));
    }

    // An admin-uploaded configuration (SEB Config Tool file) replaces the generated one.
    if (a.seb_config && a.seb_config.length) {
      res.set({
        "Content-Type": "application/seb",
        "Content-Disposition": `attachment; filename="exam-${id}.seb"`,
        "Cache-Control": "no-store",
        "X-Seb-Source": "uploaded",
      });
      return res.send(Buffer.from(a.seb_config));
    }

    // Student site origin: ?origin= is honoured only if it is in FRONTEND_URL.
    // The exam link is used AS IS (e.g. https://www.doravocore.co.ke/take-assessment/5077).
    // The origin the student is on (?origin=) is accepted when it is:
    //   - listed in FRONTEND_URL or SEB_ALLOWED_ORIGINS (comma separated), or
    //   - the host of a DB_TENANT_ORIGIN_MAP entry, or
    //   - on the same registered domain as THIS API (api.doravocore.co.ke -> doravocore.co.ke
    //     and www.doravocore.co.ke), except shared hosts like vercel.app / onrender.com.
    // Anything else falls back to the first configured origin (never to a stranger's site,
    // since a .seb file sends students' browsers to its startURL).
    // Tolerant of messy env values: separators can be commas, spaces, semicolons or
    // newlines, and two addresses pasted together with no separator
    // ("https://a.co.kehttps://b.co.ke") are pulled apart. Anything that is not a
    // real http(s) address is dropped (a bad one used to end up in the .seb file and
    // SEB then showed "DNS_PROBE_FINISHED_NXDOMAIN ... typo in doravo.co.kehttps").
    const splitList = (v) => String(v || "")
      .split(/[\s,;]+/)
      .flatMap((t) => t.split(/(?=https?:\/\/)/i))
      .map((t) => {
        t = t.trim().replace(/\/+$/, "");
        if (!/^https?:\/\//i.test(t)) return t; // e.g. map entries like "origin:tenant" are handled by the caller
        try { return new URL(t).origin; } catch { return ""; }
      })
      .filter(Boolean);
    const allowed = [...splitList(process.env.FRONTEND_URL || "http://localhost:5173"), ...splitList(process.env.SEB_ALLOWED_ORIGINS)];
    for (const pair of String(process.env.DB_TENANT_ORIGIN_MAP || "").split(",")) {
      const t = pair.trim();
      const i = t.lastIndexOf(":");
      const o = (i > 7 ? t.slice(0, i) : t).trim().replace(/\/+$/, "");
      try { if (/^https?:\/\//i.test(o)) allowed.push(new URL(o).origin); } catch { /* ignore */ }
    }
    let asked = String(req.query.origin || "").trim().replace(/\/+$/, "");
    try { asked = /^https?:\/\//i.test(asked) ? new URL(asked).origin : ""; } catch { asked = ""; }
    const norm = (o) => o.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "");
    const SHARED_HOSTS = /(^|\.)(vercel\.app|onrender\.com|railway\.app|herokuapp\.com|netlify\.app|azurewebsites\.net|fly\.dev|github\.io|localhost)$/i;
    const sameParentAsApi = (o) => {
      try {
        const host = new URL(o).hostname.toLowerCase();
        const apiHost = String(req.get("x-forwarded-host") || req.get("host") || "").split(",")[0].split(":")[0].toLowerCase();
        const labels = apiHost.split(".");
        if (labels.length < 3 || SHARED_HOSTS.test(apiHost)) return false;
        const parent = labels.slice(1).join(".");
        return host === parent || host.endsWith("." + parent);
      } catch { return false; }
    };
    let origin;
    if (allowed.includes(asked)) origin = asked;
    else if (asked && /^https?:\/\//i.test(asked) && (allowed.some((o) => norm(o) === norm(asked)) || sameParentAsApi(asked))) origin = asked;
    else {
      origin = allowed[0];
      if (asked) console.warn(`SEB CONFIG: origin "${asked}" is not allowed; using "${origin}". Add it to FRONTEND_URL or SEB_ALLOWED_ORIGINS.`);
    }
    const startURL = `${origin}/take-assessment/${id}`;

    const bool = (k, v) => `<key>${k}</key><${v ? "true" : "false"}/>`;
    // School Safe Exam Browser settings (E-Assessments > Safe Exam Browser): task bar
    // switches and the school quit password.
    const sebSettings = await SEB_SCHOOL.getSebSettings(a._pool, require("../services/offlineExams/repo"));
    // Quit password set on the assessment (admin screen), else the school's. SEB wants the SHA-256 hex of it.
    const quitPw = String(a.seb_quit_password || "").trim() || String(sebSettings.quit_password || "").trim();
    const quitHash = quitPw ? require("crypto").createHash("sha256").update(quitPw, "utf8").digest("hex") : "";
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>startURL</key><string>${xmlEsc(startURL)}</string>
<key>sendBrowserExamKey</key><true/>
<!-- start from a clean browser session every time: no cookies/cache from an earlier run -->
${bool("examSessionClearCookiesOnStart", true)}
${bool("examSessionClearCookiesOnEnd", true)}
${bool("allowPreferencesWindow", false)}
<!-- quit: the button is shown, protected by the assessment's quit password -->
${bool("allowQuit", true)}
${quitHash ? `<key>hashedQuitPassword</key><string>${quitHash}</string>` : ""}
<key>quitURL</key><string>${xmlEsc(origin)}/take-assessment</string>
${bool("quitURLConfirm", false)}
${bool("URLFilterEnable", false)}
${bool("enableURLFilter", false)}
${bool("enableClipboard", false)}
${bool("allowCopy", false)}
${bool("allowPaste", false)}
${bool("enableRightMouse", false)}
${bool("enablePrintScreen", false)}
${bool("allowScreenSharing", false)}
${bool("allowVirtualMachine", false)}
<!-- completely fullscreen -->
<key>browserViewMode</key><integer>1</integer>
<key>mainBrowserWindowWidth</key><string>100%</string>
<key>mainBrowserWindowHeight</key><string>100%</string>
${bool("showMenuBar", false)}
${bool("enableBrowserWindowToolbar", false)}
${bool("hideBrowserWindowToolbar", true)}
${bool("showNavigationButtons", false)}
<!-- the only controls on the bar: network (Wi-Fi), battery, refresh and quit -->
${bool("showTaskBar", true)}
<key>taskBarHeight</key><integer>40</integer>
${SEB_SCHOOL.taskBarKeys(sebSettings)}
${bool("showInputLanguage", false)}
</dict></plist>`;

    // .seb = gzip( "plnd" + gzip(plist) )  — TWO gzip layers (see utils/sebConfigFile.js).
    // A single layer made SEB for macOS crash on open (nil plist data -> uncaught NSException).
    const body = buildSebFile(plist);
    res.set({
      "Content-Type": "application/seb",
      "Content-Disposition": `attachment; filename="exam-${id}.seb"`,
      "Cache-Control": "no-store",
      "X-Seb-Start-Url": require("../utils/docKit/registry").headerSafe(startURL) || "", // handy for checking which link the file opens
    });
    return res.send(body);
  } catch (err) {
    console.error("SEB CONFIG ERROR:", err.message);
    return res.status(500).json({ message: "Could not build the SEB file" });
  }
};

/* =========================================================================
   SAFE EXAM BROWSER — uploaded configuration
     PUT    /e-assessments/admin/:id/seb-config   { file_name, data_base64 }
     DELETE /e-assessments/admin/:id/seb-config
   The uploaded .seb (made in the SEB Config Tool) is stored with the
   assessment and handed to students instead of the generated file.
   Remember to paste that file's Config Key into "SEB keys" so the server can
   verify requests really come from SEB started with it.
========================================================================= */
const uploadSebConfig = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid assessment ID" });
    const b64 = String(req.body?.data_base64 || "").replace(/^data:[^,]*,/, "");
    if (!b64) return res.status(400).json({ message: "No file received." });
    const buf = Buffer.from(b64, "base64");
    if (buf.length > MAX_SEB_BYTES) return res.status(400).json({ message: "The file is too large to be a SEB configuration (limit 1 MB)." });
    const info = inspectSebFile(buf);
    if (!info.ok) return res.status(400).json({ message: info.message });
    const name = String(req.body?.file_name || "config.seb").replace(/[^\w.\- ]+/g, "_").slice(0, 200) || "config.seb";

    const exists = await pool.request().input("id", sql.Int, id).query("SELECT 1 AS ok FROM e_assessments WHERE id = @id");
    if (!exists.recordset[0]) return res.status(404).json({ message: "Assessment not found" });

    await pool.request()
      .input("id", sql.Int, id)
      .input("name", sql.NVarChar(255), name)
      .input("data", sql.VarBinary(sql.MAX), buf)
      .query(`
        IF EXISTS (SELECT 1 FROM e_assessment_seb_configs WHERE assessment_id = @id)
          UPDATE e_assessment_seb_configs SET file_name = @name, data = @data, uploaded_at = GETDATE() WHERE assessment_id = @id
        ELSE
          INSERT INTO e_assessment_seb_configs (assessment_id, file_name, data) VALUES (@id, @name, @data)
      `);

    let warning = "";
    if (info.kind === "plain" && info.startURL && !/\/take-assessment\/\d+/.test(info.startURL)) {
      warning = `The file's Start URL (${info.startURL}) is not this exam's page (…/take-assessment/${id}). Students would open the wrong page.`;
    }
    res.json({ success: true, seb_config_name: name, kind: info.kind, start_url: info.startURL || "", warning,
      message: "Configuration saved. Students will now download this file." });
  } catch (err) {
    console.error("UPLOAD SEB CONFIG ERROR:", err);
    res.status(500).json({ message: "Failed to save the SEB configuration" });
  }
};

const deleteSebConfig = async (req, res) => {
  try {
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid assessment ID" });
    await req.pool.request().input("id", sql.Int, id).query("DELETE FROM e_assessment_seb_configs WHERE assessment_id = @id");
    res.json({ success: true, message: "Uploaded configuration removed. The automatic file will be used." });
  } catch (err) {
    console.error("DELETE SEB CONFIG ERROR:", err);
    res.status(500).json({ message: "Failed to remove the SEB configuration" });
  }
};

/* =========================================================================
   SAFE EXAM BROWSER switch + allowed keys (see utils/sebRestriction.js)
   Body: { enabled?: boolean, keys?: string }  — keys = one Config Key /
   Browser Exam Key (64 hex chars) per line; "" clears them.
========================================================================= */
const setSebSettings = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid assessment ID" });

    const hasEnabled = typeof req.body?.enabled === "boolean";
    const hasKeys = typeof req.body?.keys === "string";
    const hasQuit = typeof req.body?.quitPassword === "string";
    if (!hasEnabled && !hasKeys && !hasQuit) return res.status(400).json({ message: "Send `enabled` (true/false), `keys` (text) and/or `quitPassword` (text)" });
    let quitValue = null;
    if (hasQuit) {
      quitValue = req.body.quitPassword.trim();
      if (quitValue.length > 100) return res.status(400).json({ message: "The quit password can be at most 100 characters." });
      if (!quitValue) quitValue = null; // empty clears it
    }

    let keysValue = null;
    if (hasKeys) {
      const { keys, invalid } = parseSebKeys(req.body.keys);
      if (invalid.length) {
        return res.status(400).json({ message: `Each key must be 64 hexadecimal characters. Not valid: ${invalid.slice(0, 3).map((k) => k.slice(0, 12) + "…").join(", ")}` });
      }
      if (keys.length > 10) return res.status(400).json({ message: "At most 10 keys per assessment." });
      keysValue = keys.length ? keys.join("\n") : null;
    }

    const sets = [];
    const request = pool.request().input("id", sql.Int, id);
    if (hasEnabled) { sets.push("require_seb = @en"); request.input("en", sql.Bit, req.body.enabled ? 1 : 0); }
    if (hasKeys) { sets.push("seb_keys = @keys"); request.input("keys", sql.NVarChar(sql.MAX), keysValue); }

    if (hasQuit) { sets.push("seb_quit_password = @quit"); request.input("quit", sql.NVarChar(100), quitValue); }

    const r = await request.query(
      `UPDATE e_assessments SET ${sets.join(", ")} WHERE id = @id;
       SELECT @@ROWCOUNT AS n;
       SELECT ISNULL(require_seb, 0) AS require_seb, seb_keys, seb_quit_password FROM e_assessments WHERE id = @id;`
    );
    if (!r.recordsets[0][0]?.n) return res.status(404).json({ message: "Assessment not found" });

    invalidateSebCache(req.user?.tenant, id);
    const row = r.recordsets[1][0] || {};
    res.json({
      success: true,
      require_seb: !!row.require_seb,
      seb_keys: row.seb_keys || "",
      seb_quit_password: row.seb_quit_password || "",
      message: hasQuit && !hasEnabled && !hasKeys
        ? (row.seb_quit_password ? "Quit password saved. Students need to download the exam file again for it to apply." : "Quit password removed.")
        : row.require_seb
        ? (row.seb_keys ? "Safe Exam Browser is REQUIRED — only SEB with a matching key can take this exam." : "Safe Exam Browser is REQUIRED, but no key is saved yet — only a basic check is applied. Add a Config Key for real protection.")
        : "Safe Exam Browser is not required for this assessment.",
    });
  } catch (err) {
    console.error("SET SEB SETTINGS ERROR:", err);
    res.status(500).json({ message: "Failed to update the Safe Exam Browser setting" });
  }
};

/* =========================================================================
   EXAM SECURITY SWITCHES (per assessment)
   setSecuritySettings — admin/teacher turns individual security features
                         ON/OFF for one assessment. Partial updates allowed.
   getSecuritySettings — the exam page reads the switches before the exam
                         starts (student, exam-only token for THIS exam) and
                         the admin page can read them too.
   Unknown/NULL values are treated as ON (strict) everywhere.
========================================================================= */
const SECURITY_FIELDS = ["require_camera", "require_screen_share", "require_fullscreen", "lock_on_violations"];

const securityFromRow = (row) => {
  const out = {};
  for (const k of SECURITY_FIELDS) out[k] = row && row[k] != null ? !!row[k] : true;
  // Anti-cheat auto-submit limit (NULL = default 3; 0 = record only).
  out.integrity_max_serious = row && row.integrity_max_serious != null
    ? Number(row.integrity_max_serious)
    : examIntegrity.DEFAULT_MAX_SERIOUS;
  // What happens at the limit: submit the attempt, or lock for the invigilator.
  out.integrity_action = examIntegrity.effectiveAction(row);
  return out;
};

const setSecuritySettings = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid assessment ID" });

    const updates = SECURITY_FIELDS.filter((k) => k in (req.body || {}));
    const hasThreshold = "integrity_max_serious" in (req.body || {});
    const hasAction = "integrity_action" in (req.body || {});
    if (!updates.length && !hasThreshold && !hasAction) return res.status(400).json({ message: "Send at least one of: " + SECURITY_FIELDS.join(", ") + ", integrity_max_serious, integrity_action" });
    for (const k of updates) {
      if (typeof req.body[k] !== "boolean") return res.status(400).json({ message: `\`${k}\` must be true or false` });
    }
    let threshold;
    if (hasThreshold) {
      threshold = examIntegrity.cleanThreshold(req.body.integrity_max_serious);
      if (threshold === "BAD") {
        return res.status(400).json({ message: "`integrity_max_serious` must be a whole number from 0 (record only) to 20, or null for the default (3)" });
      }
    }
    let integrityAction;
    if (hasAction) {
      integrityAction = examIntegrity.cleanAction(req.body.integrity_action);
      if (integrityAction === "BAD") {
        return res.status(400).json({ message: "`integrity_action` must be \"submit\" or \"lock\", or null for the default (submit)" });
      }
    }
    await examIntegrity.ensure(pool);

    const request = pool.request().input("id", sql.Int, id);
    updates.forEach((k) => request.input(k, sql.Bit, req.body[k] ? 1 : 0));
    const clauses = updates.map((k) => `${k} = @${k}`);
    if (hasThreshold) {
      request.input("integrity_max_serious", sql.Int, threshold); // null resets to the default
      clauses.push("integrity_max_serious = @integrity_max_serious");
    }
    if (hasAction) {
      request.input("integrity_action", sql.NVarChar(10), integrityAction); // null resets to the default
      clauses.push("integrity_action = @integrity_action");
    }
    const r = await request.query(
      `UPDATE e_assessments SET ${clauses.join(", ")} WHERE id = @id;
       SELECT @@ROWCOUNT AS n;
       SELECT ${SECURITY_FIELDS.join(", ")}, integrity_max_serious, integrity_action FROM e_assessments WHERE id = @id;`
    );
    if (!r.recordsets[0][0]?.n) return res.status(404).json({ message: "Assessment not found" });

    res.json({ success: true, security: securityFromRow(r.recordsets[1][0]), message: "Security settings updated." });
  } catch (err) {
    console.error("SET SECURITY SETTINGS ERROR:", err);
    res.status(500).json({ message: "Failed to update the security settings" });
  }
};

const getSecuritySettings = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid assessment ID" });

    // A student may only read the switches of the exam their exam-only token is scoped to.
    if (req.user?.role === "student" && (!req.user.examOnly || req.user.examAssessmentId !== id)) {
      return res.status(403).json({ message: "Not allowed for this assessment." });
    }

    await examIntegrity.ensure(pool);
    const r = await pool.request().input("id", sql.Int, id)
      .query(`SELECT ${SECURITY_FIELDS.join(", ")}, integrity_max_serious, integrity_action FROM e_assessments WHERE id = @id`);
    if (!r.recordset.length) return res.status(404).json({ message: "Assessment not found" });
    const security = securityFromRow(r.recordset[0]);
    if (/\bDoravoExamKiosk\/\d/i.test(String(req.get("user-agent") || ""))) security.require_screen_share = false;
    res.json({ success: true, security });
  } catch (err) {
    console.error("GET SECURITY SETTINGS ERROR:", err);
    res.status(500).json({ message: "Failed to load the security settings" });
  }
};

/* =========================================================================
   MUSIC PAPER SWITCH
   Identifies a paper as a Music paper (answers need drawing: staves, notes,
   rests). When ON, students get the drawing pad on this assessment's essay
   questions. Allowed for admin/sub_admin and for teachers who own / set
   questions for the assessment (same gate as editing its questions).
   Can be flipped at any time; students pick it up on their next page load.
========================================================================= */
const setMusicPaper = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid assessment ID" });
    if (typeof req.body?.enabled !== "boolean") {
      return res.status(400).json({ message: "`enabled` (true/false) is required" });
    }
    const permission = await canManageAssessmentQuestions(pool, req, id);
    if (!permission.ok) return res.status(permission.status).json({ message: permission.message });

    const enabled = req.body.enabled;
    const r = await pool.request()
      .input("id", sql.Int, id)
      .input("v", sql.Bit, enabled ? 1 : 0)
      .query(`UPDATE e_assessments SET music_paper = @v WHERE id = @id; SELECT @@ROWCOUNT AS n;`);
    if (!r.recordset[0]?.n) return res.status(404).json({ message: "Assessment not found" });

    res.json({
      success: true,
      music_paper: enabled,
      message: enabled
        ? "Music paper is ON — students get the drawing pad on the essay questions."
        : "Music paper is OFF — students answer with the normal text box only.",
    });
  } catch (err) {
    console.error("SET MUSIC-PAPER ERROR:", err);
    res.status(500).json({ message: "Failed to update the music paper setting" });
  }
};


/* =========================================================================
   ART & CRAFT PAPER SWITCH
   Same idea as the Music paper switch: when ON, students get a drawing /
   colouring pad on this assessment's essay questions. The drawing is stored
   exactly like a music sheet (a PNG inside the answer) so marking, the
   red-pen overlay, the model answer and the marked paper all work unchanged.
========================================================================= */
const setArtPaper = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid assessment ID" });
    if (typeof req.body?.enabled !== "boolean") {
      return res.status(400).json({ message: "`enabled` (true/false) is required" });
    }
    const permission = await canManageAssessmentQuestions(pool, req, id);
    if (!permission.ok) return res.status(permission.status).json({ message: permission.message });

    const enabled = req.body.enabled;
    const r = await pool.request()
      .input("id", sql.Int, id)
      .input("v", sql.Bit, enabled ? 1 : 0)
      .query(`UPDATE e_assessments SET art_paper = @v WHERE id = @id; SELECT @@ROWCOUNT AS n;`);
    if (!r.recordset[0]?.n) return res.status(404).json({ message: "Assessment not found" });

    res.json({
      success: true,
      art_paper: enabled,
      message: enabled
        ? "Art & Craft paper is ON — students get the drawing pad on the essay questions."
        : "Art & Craft paper is OFF — students answer with the normal text box only.",
    });
  } catch (err) {
    console.error("SET ART-PAPER ERROR:", err);
    res.status(500).json({ message: "Failed to update the art & craft paper setting" });
  }
};

/* =========================================================================
   WRITING AIDS SWITCHES
   Per-paper on/off for the essay box typing helps:
     auto_capitalize - first letter of each sentence becomes a capital
     auto_fullstop   - Enter adds the full stop to an unfinished line
   Send either or both as booleans; anything omitted is left unchanged.
========================================================================= */
const setWritingAids = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid assessment ID" });
    const fields = ["auto_capitalize", "auto_fullstop"].filter((f) => typeof req.body?.[f] === "boolean");
    if (!fields.length) {
      return res.status(400).json({ message: "Send `auto_capitalize` and/or `auto_fullstop` (true/false)" });
    }
    const permission = await canManageAssessmentQuestions(pool, req, id);
    if (!permission.ok) return res.status(permission.status).json({ message: permission.message });

    const r = pool.request().input("id", sql.Int, id);
    fields.forEach((f) => r.input(f, sql.Bit, req.body[f] ? 1 : 0));
    const out = await r.query(
      `UPDATE e_assessments SET ${fields.map((f) => `${f} = @${f}`).join(", ")} WHERE id = @id; SELECT @@ROWCOUNT AS n;`
    );
    if (!out.recordset[0]?.n) return res.status(404).json({ message: "Assessment not found" });

    const result = { success: true };
    fields.forEach((f) => { result[f] = req.body[f]; });
    res.json(result);
  } catch (err) {
    console.error("SET WRITING-AIDS ERROR:", err);
    res.status(500).json({ message: "Failed to update the typing-help settings" });
  }
};


/* =========================================================================
   REJECTED DEVICES + PER-DEVICE ALLOW-LIST (Desktop-only switch)
   getDeviceAccess  — every phone/tablet the switch rejected, with student,
                      assessment, platform (Android/iPhone/...), attempts.
   setDeviceAccess  — "Allow" / "Revoke" one of those devices. Allowed
                      devices pass the Desktop-only check for that student +
                      assessment (see utils/deviceRestriction.js).
========================================================================= */
const getDeviceAccess = async (req, res) => {
  try {
    const pool = req.pool;
    const request = pool.request();
    const where = [];
    const status = String(req.query.status || "").toLowerCase();
    if (status === "blocked" || status === "allowed") { request.input("status", sql.NVarChar(10), status); where.push("d.status = @status"); }
    const aid = toInt(req.query.assessmentId);
    if (aid) { request.input("aid", sql.Int, aid); where.push("d.e_assessment_id = @aid"); }
    const platform = String(req.query.platform || "").toLowerCase().replace(/[^a-z]/g, "");
    if (platform) { request.input("platform", sql.NVarChar(30), platform); where.push("d.platform = @platform"); }
    where.push(notArchived("d.e_assessment_id"));
    const r = await request.query(`
      SELECT TOP 500 d.id, d.e_assessment_id, d.student_id, d.device_key, d.platform, d.user_agent, d.ip, d.reason,
             d.attempts, d.first_seen, d.last_seen, d.status, d.allowed_at,
             st.name AS student_name, st.username AS student_username, st.studentClass AS student_class,
             a.title AS assessment_title, ISNULL(a.desktop_only, 0) AS desktop_only, ISNULL(a.require_seb, 0) AS require_seb,
             us.name AS allowed_by_name
      FROM e_assessment_device_access d
      LEFT JOIN Students st ON st.id = d.student_id
      LEFT JOIN e_assessments a ON a.id = d.e_assessment_id
      LEFT JOIN Users us ON us.id = d.allowed_by
      ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY CASE d.status WHEN 'blocked' THEN 0 ELSE 1 END, d.last_seen DESC
    `);
    res.json(r.recordset || []);
  } catch (err) {
    console.error("GET DEVICE ACCESS ERROR:", err);
    res.status(500).json([]);
  }
};

const setDeviceAccess = (allow) => async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid device record" });
    const r = await pool.request()
      .input("id", sql.Int, id)
      .input("status", sql.NVarChar(10), allow ? "allowed" : "blocked")
      .input("by", sql.Int, allow ? (req.user?.id ?? null) : null)
      .query(`
        UPDATE e_assessment_device_access
        SET status = @status, allowed_by = @by, allowed_at = CASE WHEN @status = 'allowed' THEN GETDATE() ELSE NULL END
        WHERE id = @id;
        SELECT e_assessment_id FROM e_assessment_device_access WHERE id = @id;
      `);
    if (!r.recordset.length) return res.status(404).json({ message: "Device record not found" });
    req._auditAssessmentId = r.recordset[0].e_assessment_id; // so the activity log names the exam
    invalidateDeviceAccessCache(); // this server instance applies it instantly
    res.json({
      success: true,
      status: allow ? "allowed" : "blocked",
      message: allow
        ? "Device allowed — the student can now use it for this exam (they may need to press Try again)."
        : "Device blocked again.",
    });
  } catch (err) {
    console.error("SET DEVICE ACCESS ERROR:", err);
    res.status(500).json({ message: "Failed to update the device" });
  }
};
const allowDevice = setDeviceAccess(true);
const revokeDevice = setDeviceAccess(false);


/* Printable register (school logo + header) of the students who did this
   assessment and those who didn't — see utils/eAssessmentAttendance.js. */
const downloadAttendancePdf = async (req, res) => {
  try {
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid assessment ID" });
    const out = await generateAttendancePdf(req.pool, id, req.query.tz, req);
    if (!out) return res.status(404).json({ message: "Assessment not found" });
    sendPdfBuffer(res, out.buffer, out.filename);
  } catch (err) {
    console.error("ATTENDANCE PDF ERROR:", err);
    res.status(500).json({ message: "Could not create the attendance PDF" });
  }
};

const toggleEAssessmentActive = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);

    const current = await pool.request().input("id", sql.Int, id)
      .query(`SELECT active_status, class_id, year_of_study, title FROM e_assessments WHERE id = @id`);
    if (!current.recordset.length) return res.status(404).json({ message: "Assessment not found" });
    // A paper-and-pen paper (utils/paperExam.js) is sat on paper: it is never opened online.
    let paperDelivery = false;
    try {
      const d = await pool.request().input("id", sql.Int, id).query(`SELECT delivery AS paper_delivery FROM e_assessments WHERE id = @id`);
      paperDelivery = !!(d.recordset && d.recordset[0] && d.recordset[0].paper_delivery === "paper");
    } catch (_) { /* column not added yet: no paper-and-pen papers exist */ }
    if (paperDelivery) {
      return res.status(409).json({ message: "This is a paper-and-pen paper. Students write it on paper and the subject teachers enter the marks, so it is never opened online." });
    }

    // Phase 6 — Main Examination integration guard: once an assessment is
    // attached to a Main Examination subject session (mainExams routes'
    // attachAssessment), its active_status is owned by the exam scheduler
    // (utils/examScheduler.js), which flips it automatically on the
    // published schedule. Letting the old manual Start/Stop button here
    // fight that would let an admin either open an exam before its
    // scheduled time or close one the scheduler just opened. A subject
    // session that's still 'draft' (never published) hasn't handed control
    // over yet, so manual toggling is still fine at that stage.
    const linkedSession = await pool.request().input("id", sql.Int, id)
      .query(`
        SELECT TOP 1 main_examination_id, status FROM exam_subject_sessions
        WHERE e_assessment_id = @id AND status <> 'draft'
      `);
    if (linkedSession.recordset.length) {
      return res.status(409).json({
        message: "This assessment is scheduled as a Main Examination subject. Manage its Start/Stop from the Main Examination's timetable instead.",
        main_examination_id: linkedSession.recordset[0].main_examination_id,
      });
    }

    const { class_id, year_of_study, title } = current.recordset[0];
    const next = current.recordset[0].active_status === "Active" ? "Inactive" : "Active";
    await pool.request().input("id", sql.Int, id).input("active_status", sql.NVarChar(20), next)
      .query(`UPDATE e_assessments
              SET active_status = @active_status${next === "Active" ? ", started_at = GETDATE()" : ""}
              WHERE id = @id`);

    if (next === "Active" && (class_id || year_of_study)) {
      // A year-wide assessment (year_of_study set) targets every student
      // in that year of study directly via Students.yearOfStudy, rather
      // than the single class_id it also carries for backward-compat
      // display — that class_id is only a "representative" class, not
      // the whole audience, once year_of_study is set.
      // Only active students who are actually permitted to sit it.
      const students = { recordset: await getPermittedStudents(pool, id) };
      await notifyUsers(
        pool,
        (students.recordset || []).map((s) => ({ id: s.id, source: "Students" })),
        {
          title: "Assessment Now Open",
          message: `"${title}" is now open — you can take it from your E-Assessments page.`,
          type: "exam",
        }
      );
    }

    res.json({ success: true, active_status: next });
  } catch (err) {
    console.error("TOGGLE ACTIVE ERROR:", err);
    res.status(500).json({ message: "Toggle failed" });
  }
};

const getEAssessmentQuickStats = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);

    const result = await pool.request().input("id", sql.Int, id).query(`
      SELECT
        COUNT(*) AS submitted_count,
        SUM(CASE WHEN status = 'marked' OR score IS NOT NULL THEN 1 ELSE 0 END) AS marked_count,
        SUM(CASE WHEN status = 'released' THEN 1 ELSE 0 END) AS released_count,
        SUM(CASE WHEN remark_requested = 1 THEN 1 ELSE 0 END) AS remark_count,
        AVG(CAST(score AS FLOAT)) AS average_score,
        MAX(score) AS highest_score,
        MIN(score) AS lowest_score
      FROM e_assessment_submissions
      WHERE e_assessment_id = @id
        AND ${notArchived("e_assessment_id")}
    `);
    const row = result.recordset[0] || {};

    res.json({
      submitted_count: row.submitted_count || 0,
      marked_count: row.marked_count || 0,
      released_count: row.released_count || 0,
      remark_count: row.remark_count || 0,
      average_score: row.average_score != null ? Math.round((Number(row.average_score) + Number.EPSILON) * 100) / 100 : null,
      highest_score: row.highest_score,
      lowest_score: row.lowest_score,
    });
  } catch (err) {
    console.error("QUICK STATS ERROR:", err);
    res.status(500).json({ message: "Failed to get stats" });
  }
};

/* =========================================================================
   CLASSES / SUBJECTS / TEACHERS
========================================================================= */
const getClasses = async (req, res) => {
  try {
    const pool = req.pool;
    const result = await pool.request().query(`SELECT id, name FROM Classes ORDER BY name ASC`);
    res.json(result.recordset.map((c) => ({ id: c.id, name: c.name, class_id: c.id, class_name: c.name })));
  } catch (err) {
    console.error("GET CLASSES ERROR:", err);
    res.status(500).json([]);
  }
};

const getSubjects = async (req, res) => {
  try {
    const pool = req.pool;
    const result = await pool.request().query(`SELECT id, name FROM Subjects ORDER BY name ASC`);
    res.json(result.recordset.map((s) => ({ id: s.id, name: s.name, subject_name: s.name })));
  } catch (err) {
    console.error("GET SUBJECTS ERROR:", err);
    res.status(500).json([]);
  }
};

const getTeachers = async (req, res) => {
  try {
    const pool = req.pool;
    const result = await pool.request().query(`SELECT id, name, email, subject, staffId FROM Teachers ORDER BY name ASC`);
    res.json(result.recordset);
  } catch (err) {
    console.error("GET TEACHERS ERROR:", err);
    res.status(500).json([]);
  }
};

const assignTeacher = async (req, res) => {
  try {
    const pool = req.pool;
    const { teacher_id, subject_id, class_id } = req.body;
    if (!teacher_id || !subject_id || !class_id) return res.status(400).json({ message: "Missing fields" });

    const exists = await pool.request()
      .input("teacher_id", sql.Int, teacher_id).input("subject_id", sql.Int, subject_id).input("class_id", sql.Int, class_id)
      .query(`SELECT id FROM e_assessment_markers WHERE teacher_id = @teacher_id AND subject_id = @subject_id AND class_id = @class_id`);
    if (exists.recordset.length > 0) return res.status(400).json({ message: "Teacher already assigned" });

    await pool.request()
      .input("teacher_id", sql.Int, teacher_id).input("subject_id", sql.Int, subject_id).input("class_id", sql.Int, class_id)
      .input("by", sql.Int, toInt(req.user?.id) || null)
      .query(`INSERT INTO e_assessment_markers (teacher_id, subject_id, class_id, created_by) VALUES (@teacher_id, @subject_id, @class_id, @by)`);

    const names = await pool.request()
      .input("subject_id", sql.Int, subject_id).input("class_id", sql.Int, class_id)
      .query(`
        SELECT (SELECT name FROM Subjects WHERE id = @subject_id) AS subject_name,
               (SELECT name FROM Classes  WHERE id = @class_id)  AS class_name
      `);
    const { subject_name, class_name } = names.recordset[0] || {};

    await notifyOne(pool, teacher_id, "Teachers", {
      title: "New Class Allocation",
      message: `You've been allocated to mark ${subject_name || "a subject"} e-assessments for ${class_name || "a class"}.`,
      type: "allocation",
    });

    res.json({ success: true, message: "Teacher assigned successfully" });
  } catch (err) {
    console.error("ASSIGN TEACHER ERROR:", err);
    res.status(500).json({ message: "Assignment failed" });
  }
};


/* Assign MANY teachers to MANY subjects across MANY classes in one go (the
   "select all teachers / all subjects / all classes" option on the admin
   screen). Creates every missing (teacher, subject, class) row in a single
   statement and skips the ones that already exist, so it is safe to run
   twice. Each affected teacher gets ONE notification, not one per row. */
const assignTeachersBulk = async (req, res) => {
  try {
    const pool = req.pool;
    const ints = (v) => [...new Set((Array.isArray(v) ? v : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    const teacherIds = ints(req.body.teacher_ids);
    const subjectIds = ints(req.body.subject_ids);
    const classIds = ints(req.body.class_ids);
    if (!teacherIds.length || !subjectIds.length || !classIds.length) {
      return res.status(400).json({ message: "Pick at least one teacher, one subject and one class" });
    }
    const combos = teacherIds.length * subjectIds.length * classIds.length;
    if (combos > 20000) {
      return res.status(400).json({ message: `That would create ${combos} assignments. Please narrow the selection (limit 20,000).` });
    }
    // Only validated integers are inlined (never user text).
    const r = await pool.request().query(`
      INSERT INTO e_assessment_markers (teacher_id, subject_id, class_id)
      OUTPUT inserted.id, inserted.teacher_id, inserted.subject_id, inserted.class_id
      SELECT t.id, s.id, c.id
      FROM Teachers t CROSS JOIN Subjects s CROSS JOIN Classes c
      WHERE t.id IN (${teacherIds.join(",")}) AND s.id IN (${subjectIds.join(",")}) AND c.id IN (${classIds.join(",")})
        AND NOT EXISTS (SELECT 1 FROM e_assessment_markers x WHERE x.teacher_id = t.id AND x.subject_id = s.id AND x.class_id = c.id)
    `);
    const perTeacher = {};
    for (const row of r.recordset || []) perTeacher[row.teacher_id] = (perTeacher[row.teacher_id] || 0) + 1;
    const created = Object.values(perTeacher).reduce((a, b) => a + b, 0);

    for (const [tid, count] of Object.entries(perTeacher)) {
      try {
        await notifyOne(pool, Number(tid), "Teachers", {
          title: "New Class Allocation",
          message: `You've been allocated ${count} new subject/class assignment${count === 1 ? "" : "s"} to mark in E-Assessments.`,
          type: "allocation",
        });
      } catch (_) { /* a failed notification must not undo the assignments */ }
    }
    const batchId = await safeRecord(pool, {
      kind: "ea_marker", summary: `E-assessment markers: assigned ${created} teacher/subject/class combination(s) to ${Object.keys(perTeacher).length} teacher(s)`, userId: req.user?.id,
      changes: (r.recordset || []).map((x) => ({ kind: "em_added", target_id: x.id, teacher_id: x.teacher_id, subject_id: x.subject_id, class_id: x.class_id })),
    });
    res.json({ success: true, created, skipped: combos - created, teachers: Object.keys(perTeacher).length, batch_id: batchId });
  } catch (err) {
    console.error("ASSIGN TEACHERS BULK ERROR:", err);
    res.status(500).json({ message: "Assignment failed" });
  }
};

const getAssignedTeachers = async (req, res) => {
  try {
    const pool = req.pool;
    const result = await pool.request().query(`
      SELECT ts.id, ts.teacher_id, t.name AS teacher_name, t.email, t.staffId,
             ts.subject_id, s.name AS subject_name, ts.class_id, c.name AS class_name
      FROM e_assessment_markers ts
      LEFT JOIN Teachers t ON ts.teacher_id = t.id
      LEFT JOIN Subjects s ON ts.subject_id = s.id
      LEFT JOIN Classes c ON ts.class_id = c.id
      ORDER BY t.name ASC, c.name ASC
    `);
    res.json({ success: true, data: result.recordset || [] });
  } catch (err) {
    console.error("GET ASSIGNED TEACHERS ERROR:", err);
    res.status(500).json({ success: false, message: "Failed to fetch assigned teachers" });
  }
};

/* update 83: POST /admin/markers/copy-teaching { teacher_ids? } -> fill the e-assessment markers list from
   Who teaches what (only rows not on it yet). The admin then edits it here; Who teaches what is not changed. */
const copyMarkersFromTeaching = async (req, res) => {
  try {
    const pool = req.pool;
    const added = await eaMarkers.copyFromTeaching(pool, { teacherIds: Array.isArray(req.body?.teacher_ids) ? req.body.teacher_ids : null });
    const batchId = added.length ? await safeRecord(pool, {
      kind: "ea_marker", summary: `E-assessment markers: copied ${added.length} row(s) from Who teaches what`, userId: req.user?.id,
      changes: added.map((x) => ({ kind: "em_added", target_id: x.id, teacher_id: x.teacher_id, subject_id: x.subject_id, class_id: x.class_id })),
    }) : null;
    res.json({
      success: true, created: added.length, batch_id: batchId,
      message: added.length ? `Copied ${added.length} row(s) from Who teaches what. Edit them here as you need.` : "Nothing new to copy: every Who teaches what row is already on this list.",
    });
  } catch (err) {
    console.error("COPY MARKERS FROM TEACHING ERROR:", err);
    res.status(500).json({ message: "Could not copy from Who teaches what" });
  }
};

const deleteAssignments = async (req, res) => {
  try {
    const pool = req.pool;
    const { ids } = req.body;
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ message: "No ids provided" });

    const wanted = assignmentEngine.ints(ids);
    // remember what is being removed so it can be put back with Undo
    const gone = [];
    for (const part of (function* () { for (let i = 0; i < wanted.length; i += 1000) yield wanted.slice(i, i + 1000); })()) {
      const r = await pool.request().query(`SELECT id, teacher_id, subject_id, class_id FROM e_assessment_markers WHERE id IN (${part.join(",")})`);
      gone.push(...(r.recordset || []));
    }
    for (const id of ids) {
      await pool.request().input("id", sql.Int, id).query(`DELETE FROM e_assessment_markers WHERE id = @id`);
    }
    const batchId = await safeRecord(pool, {
      kind: "ea_marker", summary: `E-assessment markers: removed ${gone.length} teacher/subject/class assignment(s)`, userId: req.user?.id,
      changes: gone.map((x) => ({ kind: "em_removed", target_id: x.id, teacher_id: x.teacher_id, subject_id: x.subject_id, class_id: x.class_id })),
    });

    // the teacher no longer marks these classes -> their pending submissions go back to "unassigned"
    let recalled = { submissions: 0, answers: 0, perTeacher: {} };
    try {
      recalled = await assignmentEngine.unassignAfterRemoval(pool, gone);
      for (const [tid, count] of Object.entries(recalled.perTeacher)) {
        try {
          await notifyOne(pool, Number(tid), "Teachers", {
            title: "Marking Allocation Removed",
            message: `${count} item${count === 1 ? "" : "s"} waiting to be marked ${count === 1 ? "was" : "were"} taken back because your class allocation changed.`,
            type: "allocation",
          });
        } catch (_) { /* notification is optional */ }
      }
    } catch (e) { console.error("UNASSIGN AFTER REMOVAL ERROR:", e.message); }

    const back = recalled.submissions + recalled.answers;
    res.json({
      success: true, batch_id: batchId, unassigned_submissions: recalled.submissions, unassigned_answers: recalled.answers,
      message: back ? `Assignments deleted — ${recalled.submissions} submission(s)${recalled.answers ? ` and ${recalled.answers} answer(s)` : ""} went back to unassigned` : "Assignments deleted",
    });
  } catch (err) {
    console.error("DELETE ASSIGNMENTS ERROR:", err);
    res.status(500).json({ message: "Delete failed" });
  }
};

/* =========================================================================
   DELETE ASSESSMENTS
========================================================================= */
/* ── delete assessments ──────────────────────────────────────────────────
   Used to fail for papers that had been through a Main Examination: those
   papers carry far more linked rows (violation photos, device access, drafts,
   marking assignments, sync records, ...) than the old hard-coded list of six
   tables cleaned up, so SQL Server refused the delete.

   Now, per assessment and inside one transaction:
     1. rows hanging off its answers / submissions / questions are removed
        (found from the database catalog, not a fixed list),
     2. every other e_assessment_* table keyed by e_assessment_id is cleared
        (audit *_log tables are kept, as before),
     3. anything still linked by a declared foreign key is removed too — but
        only inside e_assessment_* tables; a link from any other area is
        reported by name instead of being wiped,
     4. a Main Examination subject slot that used the paper is detached
        (slot kept, paper cleared, back to draft if it had not run yet).
   RULE: a paper scheduled in a Main Examination (its subject slot is past
   'draft') can only be deleted once its RESULTS ARE PUBLISHED — i.e. it has
   submitted papers and every one of them has been released to the students.
   Slots that are still drafts, and slots of a cancelled Main Examination, don't
   count as scheduled. One failure never stops the others — the response lists
   what was and wasn't deleted. */
const qIdent = (n) => `[${String(n).replace(/]/g, "]]")}]`;

async function eaTablesWithColumn(pool, column) {
  const r = await pool.request().input("c", sql.NVarChar, column).query(`
    SELECT t.name AS table_name
    FROM sys.tables t
    INNER JOIN sys.columns c ON c.object_id = t.object_id AND c.name = @c
    WHERE t.name LIKE 'e[_]assessment[_]%' AND t.name <> 'e_assessments' AND t.object_id = OBJECT_ID(QUOTENAME(t.name))
  `);
  return r.recordset.map((x) => x.table_name);
}

async function eaFkChildren(pool, table) {
  const r = await pool.request().input("t", sql.NVarChar, table).query(`
    SELECT OBJECT_NAME(fkc.parent_object_id) AS child_table,
           COL_NAME(fkc.parent_object_id, fkc.parent_column_id) AS child_col,
           COL_NAME(fkc.referenced_object_id, fkc.referenced_column_id) AS parent_col
    FROM sys.foreign_key_columns fkc
    WHERE fkc.referenced_object_id = OBJECT_ID(@t)
  `);
  return r.recordset;
}

// Delete `where` rows of `table` after the rows that reference them through a declared FK.
async function eaDeleteWithDependents(pool, tx, id, table, where, trail = []) {
  if (trail.length > 6) throw new Error(`too many levels of linked records under ${table}`);
  for (const c of await eaFkChildren(pool, table)) {
    if (c.child_table === table || trail.includes(c.child_table)) continue;
    if (!/^e_assessment/i.test(c.child_table)) {
      throw new Error(`it is still linked to records in "${c.child_table}" — remove those first`);
    }
    await eaDeleteWithDependents(
      pool, tx, id, c.child_table,
      `${qIdent(c.child_col)} IN (SELECT ${qIdent(c.parent_col)} FROM ${qIdent(table)} WHERE ${where})`,
      [...trail, table]
    );
  }
  await new sql.Request(tx).input("id", sql.Int, id).query(`DELETE FROM ${qIdent(table)} WHERE ${where}`);
}

async function eaPurgeAssessment(pool, id) {
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const run = (query) => new sql.Request(tx).input("id", sql.Int, id).query(query);
    const skipLogs = (names) => names.filter((n) => !/_logs?$/i.test(n));

    // 1. children of answers, then of submissions, then of questions
    const keyed = [
      ["answer_id", "SELECT a.id FROM e_assessment_answers a INNER JOIN e_assessment_submissions s ON a.submission_id = s.id WHERE s.e_assessment_id = @id"],
      ["submission_id", "SELECT id FROM e_assessment_submissions WHERE e_assessment_id = @id"],
      ["question_id", "SELECT id FROM e_assessment_questions WHERE e_assessment_id = @id"],
    ];
    for (const [col, parentIds] of keyed) {
      for (const table of skipLogs(await eaTablesWithColumn(pool, col))) {
        if (table === "e_assessment_submissions" || table === "e_assessment_questions") continue;
        await run(`DELETE FROM ${qIdent(table)} WHERE ${qIdent(col)} IN (${parentIds})`);
      }
    }

    // 2. everything else keyed by the assessment id — submissions and questions last
    const direct = skipLogs(await eaTablesWithColumn(pool, "e_assessment_id"))
      .sort((x, y) => (Number(/^e_assessment_(submissions|questions)$/.test(x)) - Number(/^e_assessment_(submissions|questions)$/.test(y))));
    for (const table of direct) {
      await run(`DELETE FROM ${qIdent(table)} WHERE e_assessment_id = @id`);
    }

    // 3. detach it from any Main Examination timetable slot (the slot stays)
    const unlinked = await run(`
      UPDATE exam_subject_sessions
      SET e_assessment_id = NULL,
          status = CASE WHEN LOWER(status) IN ('scheduled', 'waiting') THEN 'draft' ELSE status END,
          updatedAt = GETDATE()
      WHERE e_assessment_id = @id;
      SELECT @@ROWCOUNT AS n;
    `);

    // 4. the assessment itself (plus anything still tied to it by a declared FK)
    await eaDeleteWithDependents(pool, tx, id, "e_assessments", "id = @id");

    await tx.commit();
    return { unlinkedSlots: unlinked.recordset?.[0]?.n || 0 };
  } catch (err) {
    try { await tx.rollback(); } catch { /* already rolled back */ }
    throw err;
  }
}

const deleteAssessments = async (req, res) => {
  try {
    const pool = req.pool;
    const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(toInt).filter(Boolean))];
    if (!ids.length) return res.status(400).json({ success: false, message: "No assessments selected" });

    const deleted = [];
    const failed = [];
    let unlinkedSlots = 0;

    for (const id of ids) {
      const info = await pool.request().input("id", sql.Int, id).query(`
        SELECT ea.title,
               (SELECT COUNT(*) FROM exam_subject_sessions ess
                  INNER JOIN main_examinations me ON me.id = ess.main_examination_id
                 WHERE ess.e_assessment_id = ea.id
                   AND LOWER(ess.status) <> 'draft'
                   AND LOWER(me.status) <> 'cancelled') AS scheduled_slots,
               (SELECT COUNT(*) FROM e_assessment_submissions s
                 WHERE s.e_assessment_id = ea.id AND s.submitted_at IS NOT NULL) AS submitted_count,
               (SELECT COUNT(*) FROM e_assessment_submissions s
                 WHERE s.e_assessment_id = ea.id AND s.submitted_at IS NOT NULL
                   AND LOWER(ISNULL(s.status, '')) <> 'released') AS unreleased_count
        FROM e_assessments ea WHERE ea.id = @id
      `);
      const row = info.recordset[0];
      if (!row) { deleted.push(id); continue; } // already gone

      // Scheduled in a Main Examination → only deletable once every submitted paper has been released.
      const resultsPublished = row.submitted_count > 0 && row.unreleased_count === 0;
      if (row.scheduled_slots > 0 && !resultsPublished) {
        failed.push({
          id,
          title: row.title,
          message: row.submitted_count === 0
            ? "It is scheduled in a Main Examination and its results have not been published yet"
            : `It is scheduled in a Main Examination and results are not published yet (${row.unreleased_count} of ${row.submitted_count} submitted paper(s) not released)`,
        });
        continue;
      }
      try {
        const out = await eaPurgeAssessment(pool, id);
        unlinkedSlots += out.unlinkedSlots;
        deleted.push(id);
      } catch (err) {
        console.error(`DELETE ASSESSMENT ${id} ERROR:`, err);
        failed.push({ id, title: row.title, message: err.message });
      }
    }

    let message = deleted.length ? `${deleted.length} assessment(s) deleted` : "Nothing was deleted";
    if (unlinkedSlots) message += ` — ${unlinkedSlots} Main Examination subject slot(s) now have no paper attached`;
    if (failed.length) message += `. Could not delete: ${failed.map((f) => `"${f.title}" (${f.message})`).join("; ")}`;
    res.status(failed.length && !deleted.length ? 409 : 200).json({
      success: !failed.length, message, deleted, failed, unlinkedSlots,
    });
  } catch (err) {
    console.error("DELETE ASSESSMENTS ERROR:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/* =========================================================================
   SUBMISSIONS / MARKING / ASSIGNMENT
========================================================================= */
const getAllSubmissions = async (req, res) => {
  try {
    const pool = req.pool;
    await setterMarking.allocateToSetter(pool); // update 83: teacher-set approved assessments are marked by their setter
    const result = await pool.request().query(`
      SELECT
  s.id, s.e_assessment_id, s.student_id, s.submitted_at, s.status, s.score,
  s.remark_requested, s.remark_status, s.remark_reason, s.admin_comment, s.released_at,
  a.title AS assessment_title, a.subject AS subject_name, a.total_marks AS total_marks,
  st.name AS student_name,
  ISNULL(vpc.n, 0) AS photo_count,
  aa.teacher_id AS assigned_teacher_id, t.name AS assigned_teacher_name,
  -- what still needs a teacher: answered essays with no mark yet (MCQs are graded automatically,
  -- so a score alone does NOT mean the paper has been marked)
  ISNULL(pe.n, 0) AS pending_essay_count,
  ISNULL(qt.essay_n, 0) AS essay_question_count,
  ISNULL(qt.mcq_n, 0) AS mcq_question_count,
  (SELECT COUNT(*) FROM e_assessment_answer_assignments axc INNER JOIN e_assessment_answers anc ON anc.id = axc.answer_id
    WHERE anc.submission_id = s.id) AS alloc_count,
  STUFF((SELECT DISTINCT ', ' + t2.name FROM e_assessment_answer_assignments ax2
           INNER JOIN e_assessment_answers an2 ON an2.id = ax2.answer_id
           INNER JOIN Teachers t2 ON t2.id = ax2.teacher_id
         WHERE an2.submission_id = s.id FOR XML PATH(''), TYPE).value('.', 'NVARCHAR(MAX)'), 1, 2, '') AS alloc_teachers
FROM e_assessment_submissions s
LEFT JOIN e_assessments a ON a.id = s.e_assessment_id
LEFT JOIN Students st ON st.id = s.student_id
LEFT JOIN e_assessment_submission_assignments aa ON aa.submission_id = s.id
LEFT JOIN Teachers t ON t.id = aa.teacher_id
-- aggregated once (one pass) instead of a correlated COUNT that re-scanned the photos table for every submission row
LEFT JOIN (
  SELECT e_assessment_id, student_id, COUNT(*) AS n
  FROM e_assessment_violation_photos GROUP BY e_assessment_id, student_id
) vpc ON vpc.e_assessment_id = s.e_assessment_id AND vpc.student_id = s.student_id
LEFT JOIN (
  SELECT an.submission_id, COUNT(*) AS n
  FROM e_assessment_answers an
  INNER JOIN e_assessment_questions q ON q.id = an.question_id
  WHERE q.question_type = 'essay' AND an.marks_awarded IS NULL AND DATALENGTH(an.essay_answer) > 0
  GROUP BY an.submission_id
) pe ON pe.submission_id = s.id
LEFT JOIN (
  SELECT e_assessment_id,
         SUM(CASE WHEN question_type = 'essay' THEN 1 ELSE 0 END) AS essay_n,
         SUM(CASE WHEN question_type <> 'essay' THEN 1 ELSE 0 END) AS mcq_n
  FROM e_assessment_questions GROUP BY e_assessment_id
) qt ON qt.e_assessment_id = s.e_assessment_id
WHERE ${notArchived("s.e_assessment_id")}
  -- paper-and-pen marks are typed in, not marked online: they are not scripts to assign or mark
  AND ISNULL(a.delivery, '') <> 'paper'
ORDER BY s.submitted_at DESC
    `);
    res.json(result.recordset);
  } catch (err) {
    console.error("GET ALL SUBMISSIONS ERROR:", err);
    res.status(500).json({ message: "Failed to fetch submissions" });
  }
};

const getAssessmentSubmissions = async (req, res) => {
  try {
    const pool = req.pool;
    const assessmentId = toInt(req.params.assessmentId);

    // Only show a teacher the submissions that were actually distributed
    // to THEM (e_assessment_submission_assignments.teacher_id). Without
    // this join/filter, every teacher saw every submission for the
    // assessment regardless of who admin assigned it to.
    const isTeacher = req.user?.role === "teacher";
    await setterMarking.allocateToSetter(pool, { assessmentId }); // update 83: the setter marks their approved assessment

    const request = pool.request().input("assessmentId", sql.Int, assessmentId);
    if (isTeacher) request.input("teacherId", sql.Int, toInt(req.user.id));

    // update 83: the photo and returned-answer counts used to be correlated subqueries run once per
    // submission (each one scanned e_assessment_violation_photos, which had no index on
    // assessment + student), and the teacher filter searched every assessment's allocations. With a
    // few hundred scripts that hit the 45 s request timeout. Now each count is aggregated ONCE for
    // this assessment, and the teacher filter is limited to this assessment's allocations.
    const result = await request.query(`
      SELECT
        s.id,
        s.e_assessment_id,
        s.student_id,
        s.submitted_at,
        s.status,
        s.score,
        s.remark_requested,
        s.remark_status,
        s.remark_reason,
        s.admin_comment,
        a.total_marks AS total_marks,
        st.name AS student_name,
        ISNULL(vp.n, 0) AS photo_count,
        -- answers the admin pushed back for re-marking (Suggested Remarks) that are still waiting
        ISNULL(rp.n, 0) AS returned_pending
      FROM e_assessment_submissions s
      LEFT JOIN e_assessments a ON a.id = s.e_assessment_id
      LEFT JOIN Students st ON st.id = s.student_id
      LEFT JOIN (
        SELECT student_id, COUNT(*) AS n FROM e_assessment_violation_photos
        WHERE e_assessment_id = @assessmentId GROUP BY student_id
      ) vp ON vp.student_id = s.student_id
      LEFT JOIN (
        SELECT ra.submission_id, COUNT(*) AS n FROM e_assessment_answers ra
        WHERE ra.return_status = 'pending' ${isTeacher ? "AND ra.returned_to = @teacherId" : ""}
        GROUP BY ra.submission_id
      ) rp ON rp.submission_id = s.id
      WHERE s.e_assessment_id = @assessmentId
      ${isTeacher ? "AND " + TEACHER_SUB_ACCESS_ONE : ""}
      ORDER BY s.id DESC
    `);
    res.json({ success: true, submissions: result.recordset });
  } catch (err) {
    console.error("GET SUBMISSIONS ERROR:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/* Evidence for the marking screens: the camera photos taken while each
   student sat this assessment (see uploadViolationPhoto) plus the student's
   profile photo, so a teacher who flags a response has something to compare
   against. Called only AFTER the caller has already enforced the teacher's
   submission-assignment check, so it never widens who can see what. Returns
   { [student_id]: { name, profile_photo_url, photos: [...] } }. */
const loadStudentEvidence = async (pool, eAssessmentId, studentIds) => {
  const ids = [...new Set((studentIds || []).map(toInt).filter(Boolean))];
  const out = {};
  if (!ids.length) return out;
  const idList = ids.join(","); // integers only (toInt) — safe to inline
  try {
    const studentsRes = await pool.request().query(
      `SELECT id, name, photoUrl FROM Students WHERE id IN (${idList})`
    );
    studentsRes.recordset.forEach((st) => {
      out[st.id] = { name: st.name, profile_photo_url: st.photoUrl || null, photos: [] };
    });
    const photosRes = await pool.request()
      .input("aid", sql.Int, eAssessmentId)
      .query(`
        SELECT id, student_id, reason, photo_url, createdAt,
               screenshot_url, question_id, question_number, question_text, answer_text
        FROM e_assessment_violation_photos
        WHERE e_assessment_id = @aid AND student_id IN (${idList})
        ORDER BY createdAt ASC
      `);
    photosRes.recordset.forEach((ph) => {
      if (!out[ph.student_id]) out[ph.student_id] = { name: null, profile_photo_url: null, photos: [] };
      out[ph.student_id].photos.push({
        id: ph.id, reason: ph.reason, photo_url: ph.photo_url, created_at: ph.createdAt,
        screenshot_url: ph.screenshot_url || null,
        question_id: ph.question_id || null,
        question_number: ph.question_number || null,
        question_text: ph.question_text || null,
        answer_text: ph.answer_text || null,
      });
    });
  } catch (err) {
    // Evidence is a nice-to-have on the marking screen — never block marking.
    console.error("LOAD STUDENT EVIDENCE ERROR:", err);
  }
  return out;
};

// Admin: every camera photo for one student on one assessment (all of their
// sessions/attempts), plus their profile photo.
const getStudentExamPhotos = async (req, res) => {
  try {
    const eAssessmentId = toInt(req.params.eAssessmentId);
    const studentId = toInt(req.params.studentId);
    if (!eAssessmentId || !studentId) return res.status(400).json({ message: "eAssessmentId and studentId are required" });
    const map = await loadStudentEvidence(req.pool, eAssessmentId, [studentId]);
    res.json(map[studentId] || { name: null, profile_photo_url: null, photos: [] });
  } catch (err) {
    console.error("GET STUDENT EXAM PHOTOS ERROR:", err);
    res.status(500).json({ message: "Failed to load photos" });
  }
};

const getSubmissionForMarking = async (req, res) => {
  try {
    const pool = req.pool;
    const submissionId = toInt(req.params.id);

    // Direct-by-ID lookup, so it needs its own ownership check: a teacher
    // must not be able to open a submission just by guessing/typing its
    // id if it wasn't distributed to them.
    if (req.user?.role === "teacher") {
      const owns = await pool.request()
        .input("id", sql.Int, submissionId)
        .input("teacherId", sql.Int, toInt(req.user.id))
        .query(`SELECT s.id FROM e_assessment_submissions s WHERE s.id = @id AND ${TEACHER_SUB_ACCESS}`);
      if (!owns.recordset.length) {
        return res.status(403).json({ message: "This submission was not assigned to you." });
      }
    }

    const submission = await pool.request().input("id", sql.Int, submissionId)
      .query(`SELECT * FROM e_assessment_submissions WHERE id = @id`);

    const isTeacherViewer = req.user?.role === "teacher";
    const answersReq = pool.request().input("id", sql.Int, submissionId);
    if (isTeacherViewer) answersReq.input("teacherId", sql.Int, toInt(req.user.id));
    const answers = await answersReq.query(`
      SELECT a.id, a.question_id, a.selected_answer, a.essay_answer, a.is_correct, a.marks_awarded, a.remarks, a.highlights, a.highlighted_html, a.music_annotations,
             a.return_status, a.return_note, a.returned_at,
             q.question_text, q.correct_answer, q.marks AS max_marks, q.question_type, q.model_answer_sheet
      FROM e_assessment_answers a
      INNER JOIN e_assessment_questions q ON q.id = a.question_id
      ${isTeacherViewer ? "LEFT JOIN e_assessment_answer_assignments ax ON ax.answer_id = a.id" : ""}
      WHERE a.submission_id = @id
      ${isTeacherViewer ? "AND " + TEACHER_ANSWER_VISIBLE : ""}
      ORDER BY q.id
    `);

    const subRow = submission.recordset[0] || {};
    const evidence = subRow.student_id
      ? (await loadStudentEvidence(pool, subRow.e_assessment_id, [subRow.student_id]))[subRow.student_id] || null
      : null;

    res.json({ submission: subRow, answers: (answers.recordset || []).map((r) => ({ ...r, music_annotations: parseMusicAnnotations(r.music_annotations) })), evidence });
  } catch (err) {
    console.error("MARKING FETCH ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

const getAllSubmissionsForMarking = async (req, res) => {
  try {
    const pool = req.pool;
    const e_assessmentId = toInt(req.params.id);
    if (!e_assessmentId) return res.status(400).json({ success: false, message: "Invalid e_assessment ID" });

    // Same fix as getAssessmentSubmissions: a teacher can only mark the
    // submissions that were distributed to them, not every submission for
    // the assessment. Admin/sub_admin (who don't hit this teacher-only
    // route in practice) fall back to the unfiltered query.
    const isTeacher = req.user?.role === "teacher";
    await setterMarking.allocateToSetter(pool, { assessmentId: e_assessmentId }); // update 83
    const request = pool.request().input("e_assessmentId", sql.Int, e_assessmentId);
    if (isTeacher) request.input("teacherId", sql.Int, toInt(req.user.id));

    const submissionsResult = await request.query(`
      SELECT s.*
      FROM e_assessment_submissions s
      WHERE s.e_assessment_id = @e_assessmentId
      ${isTeacher ? "AND " + TEACHER_SUB_ACCESS : ""}
    `);
    const submissions = submissionsResult.recordset;
    if (!submissions.length) return res.status(200).json([]);

    const evidenceByStudent = await loadStudentEvidence(pool, e_assessmentId, submissions.map((s) => s.student_id));

    const finalData = [];
    for (const submission of submissions) {
      const answersReq = pool.request().input("submissionId", sql.Int, submission.id);
      if (isTeacher) answersReq.input("teacherId", sql.Int, toInt(req.user.id));
      const answersResult = await answersReq.query(`
        SELECT a.id, a.submission_id, a.question_id, a.essay_answer, a.marks_awarded, a.remarks, a.highlights, a.highlighted_html, a.music_annotations,
       a.return_status, a.return_note, a.returned_at,
       q.question_text, q.question_type, q.marks AS max_marks, q.marking_guide, q.model_answer_sheet
FROM e_assessment_answers a
INNER JOIN e_assessment_questions q ON a.question_id = q.id
${isTeacher ? "LEFT JOIN e_assessment_answer_assignments ax ON ax.answer_id = a.id" : ""}
WHERE a.submission_id = @submissionId
${isTeacher ? "AND " + TEACHER_ANSWER_VISIBLE : ""}
      `);
      finalData.push({
        submission,
        answers: answersResult.recordset.map((r) => ({ ...r, music_annotations: parseMusicAnnotations(r.music_annotations) })),
        evidence: evidenceByStudent[submission.student_id] || { name: null, profile_photo_url: null, photos: [] },
      });
    }
    res.status(200).json(finalData);
  } catch (err) {
    console.error("GET ALL SUBMISSIONS FOR MARKING ERROR:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/* PUT /questions/:questionId/model-sheet  { sheets: [png|{png}] }
   The question setter's model-answer drawing for a music-paper essay question.
   Stored in the same <img data-music-sheet> format a student's answer uses. */
const setModelSheet = async (req, res) => {
  try {
    const pool = req.pool;
    const questionId = toInt(req.params.questionId);
    if (!questionId) return res.status(400).json({ success: false, message: "Invalid question ID" });
    const parent = await pool.request().input("id", sql.Int, questionId)
      .query(`SELECT e_assessment_id FROM e_assessment_questions WHERE id = @id`);
    if (!parent.recordset.length) return res.status(404).json({ success: false, message: "Question not found" });
    const permission = await canManageAssessmentQuestions(pool, req, parent.recordset[0].e_assessment_id);
    if (!permission.ok) return res.status(permission.status).json({ success: false, message: permission.message });

    const sheets = cleanPngList(req.body?.sheets);
    // the pad's paper id travels with each sheet so an art model answer stays an art sheet
    const tplOf = (i) => { const t = Array.isArray(req.body?.sheets) ? req.body.sheets[i]?.tpl : null; return typeof t === "string" && /^[\w-]{1,24}$/.test(t) ? t : "treble"; };
    const html = sheets.map((png, i) => `<p><img data-music-sheet="1" data-tpl="${tplOf(i)}" src="${png}" alt="Model answer"></p>`).join("");
    await pool.request()
      .input("id", sql.Int, questionId)
      .input("v", sql.NVarChar(sql.MAX), html || null)
      .query(`UPDATE e_assessment_questions SET model_answer_sheet = @v WHERE id = @id`);
    res.json({ success: true, model_answer_sheet: html || null });
  } catch (err) {
    console.error("SET MODEL SHEET ERROR:", err);
    res.status(500).json({ success: false, message: "Failed to save the model answer" });
  }
};

const saveMarking = async (req, res) => {
  try {
    const pool = req.pool;
    const { scores, remarks, highlights, essayHTML, musicAnnotations } = req.body;
    if (!scores || typeof scores !== "object" || !Object.keys(scores).length) {
      return res.status(400).json({ success: false, message: "No scores provided" });
    }

    const answerIds = Object.keys(scores).map(Number).filter((n) => !isNaN(n));
    if (!answerIds.length) return res.status(400).json({ success: false, message: "No valid answer ids provided" });

    for (const answerId of answerIds) {
      const mark = Number(scores[answerId]) || 0;
      // The client always sends its full current highlight state per
      // answer (empty array included), so this is authoritative — write
      // it as-is. Strip the `prior: true` placeholder ("Previously
      // marked") the frontend synthesizes for already-graded answers; it
      // isn't real highlight data and shouldn't be persisted as if it were.
      const hlList = (highlights?.[answerId] || []).filter((h) => !h.prior);
      const hlJson = hlList.length ? JSON.stringify(hlList) : null;
      // The marked-up essay HTML (the <mark class="hl-mark"> spans) — only
      // meaningful alongside actual highlight data, so it's dropped
      // whenever hlList is empty (an override-only mark, or highlights
      // that were all removed again before saving).
      const markedHtml = hlList.length ? (essayHTML?.[answerId] || null) : null;

      const mkReq = () => pool.request()
        .input("answerId", sql.Int, answerId)
        .input("mark", sql.Int, mark)
        .input("remarks", sql.NVarChar(sql.MAX), remarks?.[answerId] || "")
        .input("highlights", sql.NVarChar(sql.MAX), hlJson)
        .input("highlightedHtml", sql.NVarChar(sql.MAX), markedHtml)
        .input("markerId", sql.Int, toInt(req.user?.id) || null);
      try {
        // marked_at keeps the FIRST time the answer was marked (the leaderboard
        // measures how fast work gets done, not when it was last tweaked).
        await mkReq().query(`
          UPDATE e_assessment_answers
          SET marks_awarded = @mark,
              remarks = @remarks,
              highlights = @highlights,
              highlighted_html = @highlightedHtml,
              marked_by = @markerId,
              marked_at = ISNULL(marked_at, GETDATE()),
              return_status = CASE WHEN return_status = 'pending' THEN 'done' ELSE return_status END
          WHERE id = @answerId
        `);
      } catch (e) {
        if (!/invalid column name/i.test(String(e.message))) throw e;
        await mkReq().query(`
          UPDATE e_assessment_answers
          SET marks_awarded = @mark, remarks = @remarks,
              highlights = @highlights, highlighted_html = @highlightedHtml
          WHERE id = @answerId
        `);
      }

      // Music paper: marker overlays. Only written when the client sent this
      // answer's key (so marking screens that don't know about drawings never
      // wipe them). Overlays are positional: index i = i-th drawing sheet, ""
      // = not annotated. All-empty clears the column.
      if (musicAnnotations && Object.prototype.hasOwnProperty.call(musicAnnotations, answerId)) {
        const raw = Array.isArray(musicAnnotations[answerId]) ? musicAnnotations[answerId].slice(0, MAX_SHEETS) : [];
        const list = raw.map((v) => (typeof v === "string" && v.length <= MAX_SHEET_CHARS && PNG_DATA_URL_RE.test(v) ? v : ""));
        await pool.request()
          .input("answerId", sql.Int, answerId)
          .input("ann", sql.NVarChar(sql.MAX), list.some(Boolean) ? JSON.stringify(list) : null)
          .query(`UPDATE e_assessment_answers SET music_annotations = @ann WHERE id = @answerId`);
      }
    }

    const idList = answerIds.join(",");
    const subLookup = await pool.request().query(`
      SELECT DISTINCT submission_id FROM e_assessment_answers WHERE id IN (${idList})
    `);
    const submissionIds = subLookup.recordset.map((r) => r.submission_id);

    const results = [];
    for (const submissionId of submissionIds) {
      // Safety net: MCQ answers are supposed to get marks_awarded set the
      // moment the student submits (see submitEAssessment), but some
      // marking screens only ever send essay answer ids in `scores` and
      // never touch the MCQ rows — if an MCQ answer's marks_awarded is
      // still NULL for any reason when a teacher saves marking, make sure
      // it gets graded here instead of silently contributing 0 forever.
      await pool.request()
        .input("submission_id", sql.Int, submissionId)
        .query(`
          UPDATE a
          SET a.marks_awarded = CASE
                WHEN a.selected_answer IS NOT NULL AND q.correct_answer IS NOT NULL
                     AND LOWER(LTRIM(RTRIM(a.selected_answer))) = LOWER(LTRIM(RTRIM(q.correct_answer)))
                THEN ISNULL(q.marks, 0)
                ELSE 0
              END,
              a.is_correct = CASE
                WHEN a.selected_answer IS NOT NULL AND q.correct_answer IS NOT NULL
                     AND LOWER(LTRIM(RTRIM(a.selected_answer))) = LOWER(LTRIM(RTRIM(q.correct_answer)))
                THEN 1 ELSE 0
              END
          FROM e_assessment_answers a
          INNER JOIN e_assessment_questions q ON q.id = a.question_id
          WHERE a.submission_id = @submission_id
            AND q.question_type <> 'essay'
            AND a.marks_awarded IS NULL
        `);

      const totalResult = await pool.request()
        .input("submission_id", sql.Int, submissionId)
        .query(`SELECT ISNULL(SUM(marks_awarded), 0) AS total FROM e_assessment_answers WHERE submission_id = @submission_id`);
      const totalScore = totalResult.recordset[0].total;

      const unmarkedEssays = await pool.request()
        .input("submission_id", sql.Int, submissionId)
        .query(`
          SELECT COUNT(*) AS cnt
          FROM e_assessment_answers a
          INNER JOIN e_assessment_questions q ON q.id = a.question_id
          WHERE a.submission_id = @submission_id AND q.question_type = 'essay' AND a.marks_awarded IS NULL
            -- an essay the student left blank has nothing to mark (it counts as 0) and is never
            -- handed out when answered questions are split between teachers, so it must not
            -- keep the submission from being finished
            AND LEN(LTRIM(RTRIM(CAST(ISNULL(a.essay_answer, '') AS NVARCHAR(MAX))))) > 0
        `);
      const isFullyMarked = unmarkedEssays.recordset[0].cnt === 0;

      if (isFullyMarked) {
        const doneReq = () => pool.request()
          .input("submission_id", sql.Int, submissionId).input("score", sql.Float, totalScore)
          .input("markerId", sql.Int, toInt(req.user?.id) || null);
        try {
          await doneReq().query(`
            UPDATE e_assessment_submissions
            SET score = @score, status = 'marked', remark_completed = 1, remark_requested = 0, remark_status = 'completed',
                marking_completed_at = ISNULL(marking_completed_at, GETDATE()),
                marking_completed_by = ISNULL(marking_completed_by, @markerId)
            WHERE id = @submission_id
          `);
        } catch (e) {
          if (!/invalid column name/i.test(String(e.message))) throw e;
          await doneReq().query(`
            UPDATE e_assessment_submissions
            SET score = @score, status = 'marked', remark_completed = 1, remark_requested = 0, remark_status = 'completed'
            WHERE id = @submission_id
          `);
        }
      } else {
        await pool.request()
          .input("submission_id", sql.Int, submissionId).input("score", sql.Float, totalScore)
          .query(`UPDATE e_assessment_submissions SET score = @score WHERE id = @submission_id`);
      }
      results.push({ submission_id: submissionId, total_score: totalScore, fully_marked: isFullyMarked });
    }

    res.json({ success: true, results, message: "Marked successfully" });
  } catch (err) {
    console.error("SAVE MARKING ERROR:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

const saveMarkingBulk = saveMarking; // same shape/body contract — kept as distinct route name for the frontend

/* ═════════════════════════════════════════════════════════════════════
   MARKING SESSION CACHE — autosave / resume-anywhere for the marking UI
   (see the table comment in ensureSchema.js for the full rationale).
   Scoped to (assessment, teacher) so it works the same whether the
   teacher is back on the same device or has logged in on another one.
═════════════════════════════════════════════════════════════════════ */
const getMarkingSession = async (req, res) => {
  try {
    const pool = req.pool;
    const e_assessmentId = toInt(req.params.id);
    const teacherId = toInt(req.user?.id);
    if (!e_assessmentId) return res.status(400).json({ message: "Invalid assessment id" });

    const result = await pool.request()
      .input("e_assessmentId", sql.Int, e_assessmentId)
      .input("teacherId", sql.Int, teacherId)
      .query(`
        SELECT state, updatedAt FROM e_assessment_marking_sessions
        WHERE e_assessment_id = @e_assessmentId AND teacher_id = @teacherId
      `);

    if (!result.recordset.length) return res.json({ state: null, updatedAt: null });

    const row = result.recordset[0];
    let state = null;
    try { state = JSON.parse(row.state); } catch { state = null; }
    res.json({ state, updatedAt: row.updatedAt });
  } catch (err) {
    console.error("GET MARKING SESSION ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

const saveMarkingSession = async (req, res) => {
  try {
    const pool = req.pool;
    const e_assessmentId = toInt(req.params.id);
    const teacherId = toInt(req.user?.id);
    if (!e_assessmentId) return res.status(400).json({ message: "Invalid assessment id" });

    const { state } = req.body;
    if (!state || typeof state !== "object") {
      return res.status(400).json({ message: "No session state provided" });
    }

    // Guard against a runaway payload (shouldn't happen — this is just
    // scores/remarks/highlights/flags for one batch — but NVARCHAR(MAX)
    // is effectively unbounded, so cap it defensively).
    // Never slice: cutting JSON mid-string leaves an unparseable draft that
    // getMarkingSession silently turns into null. Reject instead.
    let serialized = JSON.stringify(state);
    // Diagnostics + safety net: per-answer HTML is the bulk of a draft and is
    // reconstructible from the original answers, so shed it when the draft is
    // large (big NVARCHAR(MAX) writes over a remote link are what time out).
    if (serialized.length > 1_000_000) {
      const sizes = Object.fromEntries(Object.entries(state).map(([k, v]) => [k, JSON.stringify(v ?? null).length]));
      console.warn(`MARKING SESSION large draft (assessment ${e_assessmentId}, ${serialized.length} chars):`, sizes);
      if (state.essayHTML) {
        serialized = JSON.stringify({ ...state, essayHTML: {} });
      }
    }
    if (serialized.length > 15_000_000) {
      return res.status(413).json({ message: "Marking draft too large" });
    }

    // One round trip (the old SELECT-then-write sent the big payload on a
    // second request and let overlapping autosaves pile up).
    await pool.request()
      .input("e_assessmentId", sql.Int, e_assessmentId)
      .input("teacherId", sql.Int, teacherId)
      .input("state", sql.NVarChar(sql.MAX), serialized)
      .query(`
        SET LOCK_TIMEOUT 8000; -- fail fast if an earlier abandoned write still holds the row
        UPDATE e_assessment_marking_sessions
        SET state = @state, updatedAt = GETDATE()
        WHERE e_assessment_id = @e_assessmentId AND teacher_id = @teacherId;
        IF @@ROWCOUNT = 0
          INSERT INTO e_assessment_marking_sessions (e_assessment_id, teacher_id, state)
          VALUES (@e_assessmentId, @teacherId, @state);
      `);

    res.json({ success: true, updatedAt: new Date().toISOString() });
  } catch (err) {
    console.error("SAVE MARKING SESSION ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

// Called once the batch is fully saved & finished — the cached draft has
// served its purpose (everything it held is now committed to
// e_assessment_answers), so drop it rather than let a stale draft get
// pulled back on the next visit.
const clearMarkingSession = async (req, res) => {
  try {
    const pool = req.pool;
    const e_assessmentId = toInt(req.params.id);
    const teacherId = toInt(req.user?.id);
    if (!e_assessmentId) return res.status(400).json({ message: "Invalid assessment id" });

    // keep the "who marked what" record before the draft disappears (marking leaderboard)
    try { await require("../utils/markingBackfill").backfillMarkersFromSessions(pool, { teacherId, assessmentId: e_assessmentId }); } catch { /* never block clearing */ }

    await pool.request()
      .input("e_assessmentId", sql.Int, e_assessmentId)
      .input("teacherId", sql.Int, teacherId)
      .query(`
        DELETE FROM e_assessment_marking_sessions
        WHERE e_assessment_id = @e_assessmentId AND teacher_id = @teacherId
      `);

    res.json({ success: true });
  } catch (err) {
    console.error("CLEAR MARKING SESSION ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

const assignSubmission = async (req, res) => {
  try {
    const pool = req.pool;
    const { submissionId, teacherId } = req.body;
    if (!submissionId || !teacherId) return res.status(400).json({ success: false, message: "submissionId and teacherId are required" });
    const changes = await assignmentEngine.distributeBySubmission(pool, [submissionId], [teacherId]);
    const batchId = await safeRecord(pool, { kind: "submission", summary: "Assigned 1 submission to a teacher", userId: req.user?.id, changes });
    res.json({ success: true, message: "Submission assigned successfully", batch_id: batchId });
  } catch (err) {
    console.error("ASSIGN SUBMISSION ERROR:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

const bulkAssignSubmissions = async (req, res) => {
  try {
    const pool = req.pool;
    const { submission_ids, teacher_ids } = req.body;
    if (!Array.isArray(submission_ids) || !submission_ids.length) return res.status(400).json({ message: "No submissions provided" });
    if (!Array.isArray(teacher_ids) || !teacher_ids.length) return res.status(400).json({ message: "No teachers provided" });
    const teachers = assignmentEngine.ints(teacher_ids);
    const changes = await assignmentEngine.distributeBySubmission(pool, submission_ids, teachers);
    const batchId = await safeRecord(pool, { kind: "submission", summary: `Distributed ${submission_ids.length} submission(s) across ${teachers.length} teacher(s)`, userId: req.user?.id, changes });
    res.json({ success: true, message: `${submission_ids.length} submission(s) distributed across ${teachers.length} teacher(s)`, batch_id: batchId });
  } catch (err) {
    console.error("BULK ASSIGN ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

/* ALLOCATE SUBMISSIONS — give a chosen NUMBER of a subject's unassigned, unmarked
   submissions to ONE teacher (e.g. the 400 just retrieved from teacher A -> teacher B).
   body: { teacher_id, subject_name, assessment_id?, limit? }
   Only submissions nobody holds (no teacher, no question allocation) and not yet marked are
   taken — oldest first — so nothing assigned to someone else is ever moved. Recorded in the
   assignment history, so it can be undone. */
const allocateSubmissions = async (req, res) => {
  try {
    const pool = req.pool;
    const teacherId = toInt(req.body?.teacher_id);
    const subjectName = String(req.body?.subject_name || "").trim();
    const assessmentId = toInt(req.body?.assessment_id) || null;
    const limit = toInt(req.body?.limit) || null;
    if (!teacherId) return res.status(400).json({ message: "Choose a teacher" });
    if (!subjectName) return res.status(400).json({ message: "Subject is required" });

    const t = await pool.request().input("id", sql.Int, teacherId).query(`SELECT id, name FROM Teachers WHERE id = @id`);
    if (!t.recordset.length) return res.status(404).json({ message: "Teacher not found" });

    const rq = pool.request().input("subject", sql.NVarChar(300), subjectName);
    if (assessmentId) rq.input("aid", sql.Int, assessmentId);
    if (limit) rq.input("lim", sql.Int, limit);
    const found = await rq.query(`
      SELECT ${limit ? "TOP (@lim)" : ""} s.id
      FROM e_assessment_submissions s
      INNER JOIN e_assessments a ON a.id = s.e_assessment_id
      WHERE a.subject = @subject
        AND (s.status IS NULL OR s.status = 'submitted')
        ${assessmentId ? "AND s.e_assessment_id = @aid" : ""}
        AND NOT EXISTS (SELECT 1 FROM e_assessment_submission_assignments aa WHERE aa.submission_id = s.id)
        AND NOT EXISTS (SELECT 1 FROM e_assessment_answer_assignments ax INNER JOIN e_assessment_answers an ON an.id = ax.answer_id WHERE an.submission_id = s.id)
      ORDER BY s.submitted_at ASC, s.id ASC`);
    const ids = (found.recordset || []).map((r) => r.id);
    if (!ids.length) return res.json({ success: true, allocated: 0, message: "There are no unassigned, unmarked submissions to allocate for this subject." });

    const changes = await assignmentEngine.distributeBySubmission(pool, ids, [teacherId]);
    const teacherName = t.recordset[0].name || `teacher #${teacherId}`;
    const batchId = await safeRecord(pool, { kind: "submission", summary: `Allocated ${ids.length} ${subjectName} submission(s) to ${teacherName}`, userId: req.user?.id, changes });
    try {
      await notifyOne(pool, teacherId, "Teachers", {
        title: "New Marking Allocation",
        message: `You've been given ${ids.length} ${subjectName} submission${ids.length === 1 ? "" : "s"} to mark.`,
        type: "allocation",
      });
    } catch (_) { /* notification is optional */ }
    res.json({ success: true, allocated: ids.length, teacher: teacherName, batch_id: batchId,
      message: `${ids.length} submission(s) allocated to ${teacherName}` });
  } catch (err) {
    console.error("ALLOCATE SUBMISSIONS ERROR:", err);
    res.status(500).json({ message: "Could not allocate the submissions" });
  }
};

/* SMART DISTRIBUTE — one entry point for "Distribute Equally" / "Auto-Assign All".
   More teachers than submissions -> split by ANSWERED QUESTIONS (every teacher
   gets work); otherwise share out whole submissions as before. Either way the
   action is recorded so it can be undone. */
const smartDistribute = async (req, res) => {
  try {
    const pool = req.pool;
    const submissionIds = assignmentEngine.ints(req.body.submission_ids);
    const teacherIds = assignmentEngine.ints(req.body.teacher_ids);
    if (!submissionIds.length) return res.status(400).json({ message: "No submissions provided" });
    if (!teacherIds.length) return res.status(400).json({ message: "No teachers provided" });

    const mode = assignmentEngine.chooseMode(teacherIds.length, submissionIds.length);
    if (mode === assignmentEngine.MODE.SUBMISSION) {
      const changes = await assignmentEngine.distributeBySubmission(pool, submissionIds, teacherIds);
      const batchId = await safeRecord(pool, { kind: "submission", summary: `Distributed ${submissionIds.length} submission(s) across ${teacherIds.length} teacher(s)`, userId: req.user?.id, changes });
      return res.json({ success: true, mode, submissions: submissionIds.length, teachers: teacherIds.length, batch_id: batchId,
        message: `${submissionIds.length} submission(s) split across ${teacherIds.length} teacher(s)` });
    }

    const out = await assignmentEngine.distributeByQuestion(pool, submissionIds, teacherIds);
    if (!out.total) {
      return res.json({ success: true, mode, allocated: 0, batch_id: null, message: "There are no answered, unmarked essay questions left to allocate." });
    }
    const used = Object.keys(out.perTeacher).length;
    const batchId = await safeRecord(pool, {
      kind: "question",
      summary: `More teachers (${teacherIds.length}) than submissions (${submissionIds.length}): split ${out.total} answered question(s) across ${used} teacher(s)`,
      userId: req.user?.id, changes: out.changes,
    });
    for (const [tid, count] of Object.entries(out.perTeacher)) {
      try {
        await notifyOne(pool, Number(tid), "Teachers", {
          title: "New Marking Allocation",
          message: `You've been allocated ${count} answered question${count === 1 ? "" : "s"} to mark.`,
          type: "allocation",
        });
      } catch (_) { /* a failed notification must not undo the allocation */ }
    }
    res.json({
      success: true, mode, allocated: out.total, teachers: used, per_teacher: out.perTeacher, batch_id: batchId,
      message: `More teachers than submissions, so the ${out.total} answered question(s) were split across ${used} teacher(s)`,
    });
  } catch (err) {
    console.error("SMART DISTRIBUTE ERROR:", err);
    res.status(500).json({ message: "Distribution failed" });
  }
};

/* RETRIEVE SUBMISSIONS — "Retrieve" button on a subject card. Takes the pending
   (not yet marked) submissions / answers of that subject back from every teacher
   (or only the listed ones) so they are unassigned again and can be
   re-distributed. Anything already marked stays with the teacher who marked it. */
const retrieveSubmissions = async (req, res) => {
  try {
    const pool = req.pool;
    const subjectName = String(req.body?.subject_name || "").trim();
    if (!subjectName) return res.status(400).json({ message: "Subject is required" });
    const teacherIds = assignmentEngine.ints(req.body?.teacher_ids);

    const out = await assignmentEngine.recallAssigned(pool, { subjectName, teacherIds });
    const total = out.submissions + out.answers;
    if (!total) return res.json({ success: true, submissions: 0, answers: 0, message: "Nothing to retrieve: no unmarked work is assigned to a teacher for this subject." });

    for (const [tid, count] of Object.entries(out.perTeacher)) {
      try {
        await notifyOne(pool, Number(tid), "Teachers", {
          title: "Marking Allocation Recalled",
          message: `${count} item${count === 1 ? "" : "s"} for ${subjectName} ${count === 1 ? "was" : "were"} taken back by the admin.`,
          type: "allocation",
        });
      } catch (_) { /* notification is optional */ }
    }
    res.json({
      success: true, submissions: out.submissions, answers: out.answers, teachers: Object.keys(out.perTeacher).length,
      message: `Retrieved ${out.submissions} submission(s)${out.answers ? ` and ${out.answers} answer(s)` : ""} from ${Object.keys(out.perTeacher).length} teacher(s). They are unassigned again.`,
    });
  } catch (err) {
    console.error("RETRIEVE SUBMISSIONS ERROR:", err);
    res.status(500).json({ message: "Could not retrieve the submissions" });
  }
};

const getAssignmentBatches = async (req, res) => {
  try {
    const r = await req.pool.request().query(`
      SELECT TOP 30 b.id, b.kind, b.summary, b.created_at, b.undone_at, u.name AS created_by_name,
             (SELECT COUNT(*) FROM e_assessment_assignment_changes c WHERE c.batch_id = b.id) AS change_count
      FROM e_assessment_assignment_batches b
      LEFT JOIN Users u ON u.id = b.created_by
      ORDER BY b.id DESC
    `);
    res.json(r.recordset || []);
  } catch (err) {
    console.error("GET ASSIGNMENT BATCHES ERROR:", err);
    res.status(500).json([]);
  }
};

const undoAssignmentBatch = async (req, res) => {
  try {
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid action" });
    const out = await assignmentEngine.undoBatch(req.pool, id, req.user?.id);
    if (out.status !== 200) return res.status(out.status).json({ message: out.message });
    const extra = [];
    if (out.keptMarked) extra.push(`${out.keptMarked} left as they are because marking has already started`);
    if (out.changedSince) extra.push(`${out.changedSince} skipped because they were changed afterwards`);
    res.json({ success: true, restored: out.restored, kept_marked: out.keptMarked, changed_since: out.changedSince,
      message: `Undone: ${out.restored} item${out.restored === 1 ? "" : "s"} restored${extra.length ? " (" + extra.join("; ") + ")" : ""}` });
  } catch (err) {
    console.error("UNDO ASSIGNMENT ERROR:", err);
    res.status(500).json({ message: "Could not undo that action" });
  }
};

const getNextSubmissionForMarking = async (req, res) => {
  try {
    const pool = req.pool;

    // Same distribution rule: a teacher can only be handed a submission
    // that was actually assigned to them, never one assigned to (or
    // unassigned and belonging to) another teacher.
    const isTeacher = req.user?.role === "teacher";
    const request = pool.request();
    if (isTeacher) request.input("teacherId", sql.Int, toInt(req.user.id));

    const result = await request.query(`
      SELECT TOP 1 s.*
      FROM e_assessment_submissions s
      WHERE s.status = 'submitted'
      ${isTeacher ? "AND " + TEACHER_SUB_ACCESS : ""}
      ORDER BY NEWID()
    `);
    res.json(result.recordset[0] || null);
  } catch (err) {
    console.error("GET NEXT FOR MARKING ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

/* =========================================================================
   REMARK REQUESTS
========================================================================= */
const requestRemark = async (req, res) => {
  try {
    const pool = req.pool;
    const submission_id = toInt(req.params.id);
    const { reason } = req.body;
    if (!submission_id) return res.status(400).json({ message: "Invalid submission" });

    // A student may only ask for a remark on their OWN submission. Without this check any student
    // could flag (and re-open an already reviewed request on) someone else's paper by id.
    // A teacher (the "Request remark" button on teacher/TeacherSubmissions.jsx, which unlocks a marked
    // paper for re-marking once an admin approves) may only flag a paper allocated to THEM, the same
    // rule as the submissions list (TEACHER_SUB_ACCESS).
    const role = String(req.user?.role || "").toLowerCase();
    const ownOnly = role === "student";
    const teacherOnly = role === "teacher";
    const rq = pool.request().input("submission_id", sql.Int, submission_id).input("reason", sql.NVarChar(sql.MAX), reason || "");
    if (ownOnly) rq.input("student_id", sql.Int, toInt(req.user.id));
    if (teacherOnly) rq.input("teacherId", sql.Int, toInt(req.user.id));
    // D16: remember who asked, so reviewRemarkRequest tells THEM the outcome.
    rq.input("requested_by", sql.Int, toInt(req.user.id)).input("requested_role", sql.NVarChar(12), teacherOnly ? "teacher" : ownOnly ? "student" : role.slice(0, 12));
    const upd = await rq.query(`
      UPDATE s
      SET remark_requested = 1, remark_reason = @reason, remark_status = 'pending',
          remark_requested_by = @requested_by, remark_requested_role = @requested_role
      FROM e_assessment_submissions s
      WHERE s.id = @submission_id${ownOnly ? " AND s.student_id = @student_id" : ""}${teacherOnly ? " AND " + TEACHER_SUB_ACCESS : ""}
        -- a paper-and-pen mark was marked by hand and typed in: there is no online script to re-mark
        AND NOT EXISTS (SELECT 1 FROM e_assessments pa WHERE pa.id = s.e_assessment_id AND pa.delivery = 'paper')
    `);
    if (!upd.rowsAffected || !upd.rowsAffected[0]) {
      let paperMark = false;
      try {
        const d = await pool.request().input("sid", sql.Int, submission_id).query(
          `SELECT TOP 1 a.delivery AS paper_delivery FROM e_assessment_submissions s JOIN e_assessments a ON a.id = s.e_assessment_id WHERE s.id = @sid`);
        paperMark = !!(d.recordset && d.recordset[0] && d.recordset[0].paper_delivery === "paper");
      } catch (_) { /* older database: no paper-and-pen papers */ }
      if (paperMark) return res.status(409).json({ message: "This paper was written on paper and marked by hand. Speak to your subject teacher about the mark." });
      return res.status(404).json({ message: "Submission not found" });
    }

    res.status(201).json({ success: true, message: "Remark request created successfully" });
  } catch (err) {
    console.error("CREATE REMARK ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

const getRemarkRequests = async (req, res) => {
  try {
    const pool = req.pool;
    const result = await pool.request().query(`
      SELECT s.*, a.title AS assessment_title, a.subject AS subject_name, st.name AS student_name,
             aa.teacher_id AS assigned_teacher_id, t.name AS teacher_name
      FROM e_assessment_submissions s
      LEFT JOIN e_assessments a ON a.id = s.e_assessment_id
      LEFT JOIN Students st ON st.id = s.student_id
      LEFT JOIN e_assessment_submission_assignments aa ON aa.submission_id = s.id
      LEFT JOIN Teachers t ON t.id = aa.teacher_id
      WHERE (s.remark_requested = 1 OR s.remark_status IS NOT NULL)
        AND ${notArchived("s.e_assessment_id")}
      ORDER BY s.submitted_at DESC
    `);
    res.status(200).json(result.recordset);
  } catch (err) {
    console.error("GET REMARK REQUESTS ERROR:", err);
    res.status(500).json({ message: "Failed to fetch remark requests", error: err.message });
  }
};

const reviewRemarkRequest = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    const { status, admin_comment } = req.body;

    const validStatuses = ["approved", "rejected", "revision", "pending"];
    if (!validStatuses.includes(status)) return res.status(400).json({ message: "Invalid status" });

    const existing = await pool.request().input("id", sql.Int, id).query(`
      SELECT s.student_id, s.remark_requested_by, s.remark_requested_role, a.title, st.name AS student_name
      FROM e_assessment_submissions s
      LEFT JOIN Students st ON st.id = s.student_id
      LEFT JOIN e_assessments a ON a.id = s.e_assessment_id
      WHERE s.id = @id
    `);

    await pool.request()
      .input("id", sql.Int, id).input("status", sql.NVarChar(50), status)
      .input("admin_comment", sql.NVarChar(sql.MAX), admin_comment || "").query(`
        UPDATE e_assessment_submissions
        SET remark_status = @status, admin_comment = @admin_comment,
            remark_requested = CASE WHEN @status = 'pending' THEN 1 ELSE 0 END,
            reviewed_at = GETDATE()
        WHERE id = @id
      `);

    if (existing.recordset.length && status !== "pending") {
      const { student_id, remark_requested_by, remark_requested_role, title, student_name } = existing.recordset[0];
      const statusLabel = { approved: "approved", rejected: "rejected", revision: "sent for revision" }[status] || status;
      // D16: the outcome goes to whoever asked. A teacher's request used to notify the student
      // ("your remark request…") although the student never filed one.
      if (remark_requested_role === "teacher" && remark_requested_by) {
        await notifyOne(pool, remark_requested_by, "Teachers", {
          title: "Remark Request Update",
          message: `Your remark request for ${student_name || "a student"}'s "${title || "assessment"}" was ${statusLabel}.${admin_comment ? ` ${admin_comment}` : ""}`,
          type: "exam",
        });
      } else {
        await notifyOne(pool, student_id, "Students", {
          title: "Remark Request Update",
          message: `Your remark request for "${title || "an assessment"}" was ${statusLabel}.${admin_comment ? ` ${admin_comment}` : ""}`,
          type: "exam",
        });
      }
    }

    res.json({ success: true, message: `Remark request ${status}` });
  } catch (err) {
    console.error("REVIEW REMARK ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

/* =========================================================================
   RELEASE MARKS
========================================================================= */
/* `SELECT s.*, ..., a.total_marks AS total_marks` returns TWO columns named
   total_marks when the submissions table has one of its own — the driver
   then hands back an array (e.g. [0, 30]) instead of a number, which the
   screens printed as "030" and turned into NaN%. The assessment's total
   is the last one selected, so take that. */
const fixTotalMarks = (row) => {
  if (row && Array.isArray(row.total_marks)) {
    row.total_marks = row.total_marks[row.total_marks.length - 1];
  }
  return row;
};

const getReleasedMarks = async (req, res) => {
  try {
    const pool = req.pool;
    const result = await pool.request().query(`
      SELECT s.*, a.title AS assessment_title, a.subject AS subject_name, a.total_marks AS total_marks,
       st.name AS student_name
FROM e_assessment_submissions s
LEFT JOIN e_assessments a ON a.id = s.e_assessment_id
LEFT JOIN Students st ON st.id = s.student_id
WHERE s.status = 'released'
  AND ${notArchived("s.e_assessment_id")}
ORDER BY s.released_at DESC
    `);
    res.status(200).json(result.recordset.map(fixTotalMarks));
  } catch (err) {
    console.error("GET RELEASED MARKS ERROR:", err);
    res.status(500).json({ message: "Failed to fetch released marks", error: err.message });
  }
};

/* =========================================================================
   RELEASED MARKS — recalled from the Marks table, student by student
   GET /e-assessments/admin/marks-table?examId=&className=&subject=
   One row per student, one column per subject (raw score, not percentage).
   Reads the Marks table itself (what release writes into), so it matches the
   report card / transcript source. Optional filters: main examination,
   class, subject (name). Columns are per Assessment; when a subject appears
   under more than one assessment the assessment name is added to the label.
========================================================================= */
const getMarksTable = async (req, res) => {
  try {
    const pool = req.pool;
    const examId = Number(req.query.examId) || null;
    const className = String(req.query.className || "").trim();
    const subjectQ = String(req.query.subject || "").trim();

    const r = pool.request();
    let where = "WHERE m.score IS NOT NULL";
    if (examId) { r.input("examId", sql.Int, examId); where += " AND ess.main_examination_id = @examId"; }
    if (className) { r.input("className", sql.NVarChar, className); where += " AND st.studentClass = @className"; }
    if (subjectQ) { r.input("subject", sql.NVarChar, subjectQ); where += " AND LOWER(COALESCE(sub.name, ea.subject, a.name)) = LOWER(@subject)"; }

    const rows = (await r.query(`
      SELECT m.id AS markId, m.studentId, m.score, m.assessmentId,
             st.name AS studentName, st.admissionNo, st.studentClass,
             a.name AS assessmentName, a.totalMarks,
             COALESCE(sub.name, ea.subject, a.name) AS subjectName,
             ess.main_examination_id AS examId, me.name AS examName
      FROM Marks m
      INNER JOIN Students st ON st.id = m.studentId
      INNER JOIN Assessments a ON a.id = m.assessmentId
      LEFT JOIN Subjects sub ON sub.id = m.subjectId
      LEFT JOIN e_assessments ea ON a.sourceSystem = 'e_assessment' AND ea.id = a.sourceRefId
      OUTER APPLY (SELECT TOP 1 x.main_examination_id FROM exam_subject_sessions x WHERE x.e_assessment_id = ea.id) ess
      LEFT JOIN main_examinations me ON me.id = ess.main_examination_id
      ${where}
      ORDER BY st.studentClass, st.name, subjectName
    `)).recordset;

    // Filter dropdown sources (independent of the current filters)
    const exams = (await pool.request().query(
      `SELECT id, name FROM main_examinations ORDER BY start_date DESC, id DESC`
    ).catch(() => ({ recordset: [] }))).recordset;

    // Columns: one per assessment
    const colMap = new Map();
    rows.forEach((x) => {
      if (!colMap.has(x.assessmentId)) {
        colMap.set(x.assessmentId, {
          key: String(x.assessmentId), subject: x.subjectName || "Subject",
          assessment: x.assessmentName || "", total: Number(x.totalMarks) || null,
        });
      }
    });
    const columns = [...colMap.values()];
    const subjectCount = columns.reduce((acc, c) => acc.set(c.subject, (acc.get(c.subject) || 0) + 1), new Map());
    columns.forEach((c) => { c.label = subjectCount.get(c.subject) > 1 && c.assessment ? `${c.subject} (${c.assessment})` : c.subject; });
    columns.sort((a, b) => a.label.localeCompare(b.label));

    const stuMap = new Map();
    rows.forEach((x) => {
      if (!stuMap.has(x.studentId)) {
        stuMap.set(x.studentId, {
          id: x.studentId, name: x.studentName, admissionNo: x.admissionNo || "",
          studentClass: x.studentClass || "", marks: {},
        });
      }
      const st = stuMap.get(x.studentId);
      const key = String(x.assessmentId);
      // a student can have more than one row for the same assessment: keep the highest
      if (st.marks[key] == null || Number(x.score) > st.marks[key]) st.marks[key] = Number(x.score);
    });
    const students = [...stuMap.values()].map((s) => ({
      ...s, total: Object.values(s.marks).reduce((t, v) => t + Number(v), 0),
    }));

    const allSubjects = [...new Set(columns.map((c) => c.subject))].sort((a, b) => a.localeCompare(b));
    res.json({ columns, students, exams, subjects: allSubjects });
  } catch (err) {
    console.error("GET MARKS TABLE ERROR:", err);
    res.status(500).json({ message: "Failed to fetch marks from the Marks table", error: err.message });
  }
};

/* =========================================================================
   RECALL RELEASED MARKS — remove them from the Marks table
   PUT /e-assessments/admin/recall-marks   body: { items: [{ studentId, assessmentId }] }
   (assessmentId = Assessments.id, as returned by GET /admin/marks-table)
   For each item, in one transaction: deletes the student's Marks row(s) for
   that e-assessment and puts the released submission(s) back to 'marked'
   (released_at cleared), so the mark can be corrected and released again
   normally. Only marks that came from an e-assessment release are recalled;
   manually entered marks are never touched.
========================================================================= */
const recallMarks = async (req, res) => {
  const pool = req.pool;
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!items.length) return res.status(400).json({ message: "No marks selected" });
    if (items.length > 1000) return res.status(400).json({ message: "Too many marks in one request (max 1000 — the page sends them in batches)" });

    let recalled = 0, skipped = 0;
    for (const it of items) {
      const studentId = Number(it?.studentId), assessmentId = Number(it?.assessmentId);
      if (!studentId || !assessmentId) { skipped++; continue; }
      const transaction = new sql.Transaction(pool);
      try {
        await transaction.begin();
        const a = (await new sql.Request(transaction).input("id", sql.Int, assessmentId)
          .query(`SELECT sourceRefId FROM Assessments WHERE id = @id AND sourceSystem = 'e_assessment'`)).recordset[0];
        if (!a) { await transaction.rollback(); skipped++; continue; }

        const del = await new sql.Request(transaction)
          .input("sid", sql.Int, studentId).input("aid", sql.Int, assessmentId)
          .query(`DELETE FROM Marks WHERE studentId = @sid AND assessmentId = @aid`);
        await new sql.Request(transaction)
          .input("sid", sql.Int, studentId).input("eid", sql.Int, a.sourceRefId)
          .query(`UPDATE e_assessment_submissions SET status = 'marked', released_at = NULL
                  WHERE student_id = @sid AND e_assessment_id = @eid AND status = 'released'`);
        await transaction.commit();
        if (del.rowsAffected?.[0] > 0) recalled++; else skipped++;

        logActivity(pool, {
          actorId: req.user?.id, actorRole: req.user?.role, actorUsername: req.user?.username, portal: "admin",
          action: "marks_recalled", assessmentId: a.sourceRefId, studentId, ip: req.ip,
          details: { marksTableAssessmentId: assessmentId },
        });
      } catch (innerErr) {
        try { await transaction.rollback(); } catch (_) {}
        console.error("RECALL MARKS ITEM ERROR:", innerErr);
        skipped++;
      }
    }
    res.json({ success: true, recalled_count: recalled, skipped_count: skipped });
  } catch (err) {
    console.error("RECALL MARKS ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

/* =========================================================================
   PAST EXAMS — finished, fully released main examinations filed away
   GET  /e-assessments/admin/past-exams          every main exam + whether it can be filed away
   GET  /e-assessments/admin/past-exams/:id      its papers and every submission (the "folder")
   PUT  /e-assessments/admin/past-exams/:id/archive   file it (only when done and fully released)
   PUT  /e-assessments/admin/past-exams/:id/restore   bring it back to the active lists
   Nothing is deleted or moved: filing sets main_examinations.status = 'archived', and the
   e-assessment lists then leave that exam's papers/submissions out of the active tabs.
   Released marks stay in the Marks table, so report cards and transcripts are unaffected.
========================================================================= */
const PAST_EXAM_STATS_SQL = `
  SELECT me.id, me.name, me.academic_year, me.term, me.status, me.start_date, me.end_date,
    (SELECT COUNT(DISTINCT ess.e_assessment_id) FROM exam_subject_sessions ess WHERE ess.main_examination_id = me.id AND ess.e_assessment_id IS NOT NULL) AS paper_count,
    (SELECT COUNT(*) FROM e_assessment_submissions s WHERE s.e_assessment_id IN (SELECT e_assessment_id FROM exam_subject_sessions WHERE main_examination_id = me.id AND e_assessment_id IS NOT NULL)) AS submission_count,
    (SELECT COUNT(*) FROM e_assessment_submissions s WHERE s.status = 'released' AND s.e_assessment_id IN (SELECT e_assessment_id FROM exam_subject_sessions WHERE main_examination_id = me.id AND e_assessment_id IS NOT NULL)) AS released_count,
    (SELECT COUNT(*) FROM exam_subject_sessions ess WHERE ess.main_examination_id = me.id AND ess.status = 'active') AS active_sessions,
    ISNULL(me.delivery_mode, 'online') AS delivery_mode,
    (SELECT COUNT(*) FROM exam_subject_sessions ess JOIN e_assessments ea ON ea.id = ess.e_assessment_id
       WHERE ess.main_examination_id = me.id AND ISNULL(ea.delivery, '') <> 'paper') AS online_paper_count
  FROM main_examinations me`;

const withEligibility = (r) => {
  const subs = Number(r.submission_count) || 0, rel = Number(r.released_count) || 0;
  const archived = r.status === "archived";
  let reason = null;
  if (!archived) {
    if (!Number(r.paper_count)) reason = "No papers";
    else if (Number(r.active_sessions)) reason = "A paper is still running";
    else if (!subs) reason = "No submissions yet";
    else if (rel < subs) reason = `${subs - rel} submission(s) not released yet`;
  }
  return { ...r, archived, can_archive: !archived && !reason, blocked_reason: reason };
};

const getPastExams = async (req, res) => {
  try {
    const rows = (await req.pool.request().query(`${PAST_EXAM_STATS_SQL} ORDER BY me.start_date DESC, me.id DESC`)).recordset;
    res.json(rows.map(withEligibility));
  } catch (err) {
    console.error("GET PAST EXAMS ERROR:", err);
    res.status(500).json({ message: "Failed to load past exams", error: err.message });
  }
};

const getPastExamFolder = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid exam" });
    const pool = req.pool;
    const exam = (await pool.request().input("id", sql.Int, id).query(`${PAST_EXAM_STATS_SQL} WHERE me.id = @id`)).recordset[0];
    if (!exam) return res.status(404).json({ message: "Exam not found" });
    const papers = (await pool.request().input("id", sql.Int, id).query(`
      SELECT DISTINCT ea.id, ea.title, ea.subject, ea.total_marks, c.name AS class_name,
             ISNULL(ea.delivery, 'online') AS delivery, ess.id AS session_id, ess.paper_label, ess.exam_date,
             ess.start_time, ess.marks_due, ess.status AS session_status, ea.status AS assessment_status
      FROM exam_subject_sessions ess
      JOIN e_assessments ea ON ea.id = ess.e_assessment_id
      LEFT JOIN Classes c ON c.id = ea.class_id
      WHERE ess.main_examination_id = @id
      ORDER BY ea.subject, ea.title`)).recordset;
    const submissions = (await pool.request().input("id", sql.Int, id).query(`
      SELECT s.id, s.e_assessment_id, s.student_id, st.name AS student_name, st.admissionNo,
             s.score, s.status, s.submitted_at, s.released_at
      FROM e_assessment_submissions s
      LEFT JOIN Students st ON st.id = s.student_id
      WHERE s.e_assessment_id IN (SELECT e_assessment_id FROM exam_subject_sessions WHERE main_examination_id = @id AND e_assessment_id IS NOT NULL)
      ORDER BY st.name`)).recordset;
    res.json({ exam: withEligibility(exam), papers: papers.map(fixTotalMarks), submissions });
  } catch (err) {
    console.error("GET PAST EXAM FOLDER ERROR:", err);
    res.status(500).json({ message: "Failed to load the exam folder", error: err.message });
  }
};

const setPastExamArchived = (archive) => async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid exam" });
    const pool = req.pool;
    const row = (await pool.request().input("id", sql.Int, id).query(`${PAST_EXAM_STATS_SQL} WHERE me.id = @id`)).recordset[0];
    if (!row) return res.status(404).json({ message: "Exam not found" });
    const e = withEligibility(row);
    if (archive) {
      if (e.archived) return res.status(400).json({ message: "Already in Past Exams" });
      if (!e.can_archive) return res.status(400).json({ message: `Can't move to Past Exams yet: ${e.blocked_reason}` });
    } else if (!e.archived) {
      return res.status(400).json({ message: "This exam is not in Past Exams" });
    }
    await pool.request().input("id", sql.Int, id).input("st", sql.NVarChar, archive ? "archived" : "completed")
      .query(`UPDATE main_examinations SET status = @st, updatedAt = GETDATE() WHERE id = @id`);
    logActivity(pool, {
      actorId: req.user?.id, actorRole: req.user?.role, actorUsername: req.user?.username, portal: "admin",
      action: archive ? "exam_moved_to_past" : "exam_restored_from_past", ip: req.ip,
      details: { mainExaminationId: id, name: row.name },
    });
    examSessionsCache.clear(); // device-lock list is cached for a few seconds — drop it so the change shows at once
    res.json({ success: true });
  } catch (err) {
    console.error("PAST EXAM ARCHIVE ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};
const archivePastExam = setPastExamArchived(true);
const restorePastExam = setPastExamArchived(false);

/* =========================================================================
   ENSURE ASSESSMENT FOR E-ASSESSMENT  (schema fix — §"Marks labeling")

   Marks.assessmentId is meant to always point at Assessments.id — that's
   how routes/assessments.js, server.js's /api/marks/* endpoints, and the
   new /api/marks/report endpoint all read it. Historically, releasing an
   online exam's marks broke that: it inserted e_assessments.id directly
   into Marks.assessmentId instead, so the same column silently pointed
   into two unrelated tables depending on where a mark came from.

   This get-or-creates a real Assessments row for a given e_assessment
   (tagged sourceSystem='e_assessment', sourceRefId=<e_assessments.id> so
   it's never duplicated on a second release) and returns its id, so every
   Marks row — manual or online — is consistent from here on.

   Runs inside the caller's transaction so it commits/rolls back with the
   rest of the release.
========================================================================= */
const ensureAssessmentForEAssessment = async (transaction, eAssessmentId, subjectId) => {
  const existing = await new sql.Request(transaction)
    .input("sourceRefId", sql.Int, eAssessmentId)
    .query(`
      SELECT TOP 1 id FROM Assessments
      WHERE sourceSystem = 'e_assessment' AND sourceRefId = @sourceRefId
    `);
  if (existing.recordset.length) return existing.recordset[0].id;

  const eaResult = await new sql.Request(transaction)
    .input("id", sql.Int, eAssessmentId)
    .query(`
      SELECT ea.id, ea.title, ea.subject, ea.total_marks, ea.class_id,
             c.name AS class_name,
             ess.main_examination_id, me.term, me.academic_year
      FROM e_assessments ea
      LEFT JOIN Classes c ON c.id = ea.class_id
      LEFT JOIN exam_subject_sessions ess ON ess.e_assessment_id = ea.id
      LEFT JOIN main_examinations me ON me.id = ess.main_examination_id
      WHERE ea.id = @id
    `);
  const ea = eaResult.recordset[0];

  // A subject slot inside a Main Examination is a combined, multi-paper
  // event ('main'); a standalone CAT/assignment turned into an
  // e-assessment is a one-off single-subject assessment ('subject').
  const examScope = ea?.main_examination_id ? "main" : "subject";

  const insertResult = await new sql.Request(transaction)
    .input("name", sql.NVarChar, ea?.title || "Online Assessment")
    .input("assessmentType", sql.NVarChar, "E-Assessment")
    .input("targetClass", sql.NVarChar, ea?.class_name || "")
    .input("term", sql.NVarChar, ea?.term || "")
    .input("year", sql.NVarChar, ea?.academic_year || "")
    .input("totalMarks", sql.Int, ea?.total_marks || 100)
    .input("examScope", sql.NVarChar, examScope)
    .input("sourceRefId", sql.Int, eAssessmentId)
    .query(`
      INSERT INTO Assessments
      (name, assessmentType, targetClass, term, year, totalMarks, status, examScope, sourceSystem, sourceRefId)
      OUTPUT INSERTED.id
      VALUES
      (@name, @assessmentType, @targetClass, @term, @year, @totalMarks, 'Active', @examScope, 'e_assessment', @sourceRefId)
    `);
  const assessmentId = insertResult.recordset[0].id;

  if (subjectId) {
    await new sql.Request(transaction)
      .input("assessmentId", sql.Int, assessmentId)
      .input("subjectId", sql.Int, subjectId)
      .query(`
        IF NOT EXISTS (SELECT 1 FROM AssessmentSubjects WHERE assessmentId = @assessmentId AND subjectId = @subjectId)
        INSERT INTO AssessmentSubjects (assessmentId, subjectId) VALUES (@assessmentId, @subjectId)
      `);
  }

  return assessmentId;
};

/* Writes a released e-assessment mark into Marks. Normally that is a plain
   insert. If the student already has a mark for this assessment (only
   possible after a "keep best" resit — "replace" removes the old one when
   the resit is submitted) the higher percentage is kept, so a resit can
   only ever improve the official mark under that policy. */
const writeReleasedMark = async (transaction, { studentId, subjectId, assessmentId, score, percentage }) => {
  const existing = await new sql.Request(transaction)
    .input("studentId", sql.Int, studentId)
    .input("assessmentId", sql.Int, assessmentId)
    .query(`SELECT TOP 1 id, percentage FROM Marks WHERE studentId = @studentId AND assessmentId = @assessmentId ORDER BY id DESC`);

  if (existing.recordset.length) {
    const old = existing.recordset[0];
    if (percentage != null && (old.percentage == null || percentage > Number(old.percentage))) {
      await new sql.Request(transaction)
        .input("id", sql.Int, old.id)
        .input("score", sql.Float, score) // update 77: half marks are kept (sql.Int cut 37.5 to 37)
        .input("percentage", sql.Float, percentage)
        .query(`UPDATE Marks SET score = @score, percentage = @percentage, createdAt = GETDATE() WHERE id = @id`);
    }
    return; // otherwise the earlier, higher mark stays
  }

  await new sql.Request(transaction)
    .input("studentId", sql.Int, studentId)
    .input("subjectId", sql.Int, subjectId)
    .input("assessmentId", sql.Int, assessmentId)
    .input("score", sql.Float, score)
    .input("percentage", sql.Float, percentage)
    .query(`
      INSERT INTO Marks (studentId, subjectId, assessmentId, score, percentage, createdAt)
      VALUES (@studentId, @subjectId, @assessmentId, @score, @percentage, GETDATE())
    `);
};

const releaseMarks = async (req, res) => {
  const pool = req.pool;
  const transaction = new sql.Transaction(pool);
  try {
    const { submission_id } = req.body;
    if (!submission_id) return res.status(400).json({ message: "submission_id is required" });

    // An assessment with an LMS share gets a fresh copy of the LMS marks before its FIRST release.
    await lmsShare.prepareRelease(pool, [submission_id]);
    await catShare.prepareRelease(pool, [submission_id]); // update 79: assessments counting in this exam paper

    await transaction.begin();

    const subResult = await new sql.Request(transaction).input("id", sql.Int, submission_id).query(`
      SELECT s.id, s.student_id, s.score, ISNULL(a.total_marks, 100) AS total_marks, s.status,
       a.id AS assessment_id, a.subject, a.title, a.lms_weight,
       (SELECT TOP 1 lm.lms_percent FROM e_assessment_lms_marks lm WHERE lm.e_assessment_id = a.id AND lm.student_id = s.student_id) AS lms_percent,
       ${catShare.catSumsSelectSql("s", "a")}
FROM e_assessment_submissions s
LEFT JOIN e_assessments a ON a.id = s.e_assessment_id
WHERE s.id = @id
    `);

    if (!subResult.recordset.length) { await transaction.rollback(); return res.status(404).json({ message: "Submission not found" }); }
    const sub = subResult.recordset[0];
    if (sub.status === "released") { await transaction.rollback(); return res.status(400).json({ message: "Marks already released" }); }
    if (sub.score == null) { await transaction.rollback(); return res.status(400).json({ message: "Submission has not been marked yet" }); }

    // Final percentage: the paper, plus the LMS coursework share when the assessment has one (utils/lmsExamShare.js).
    // update 79: and the share of any teacher's assessment counting in this exam paper (utils/catExamShare.js)
    const percentage = sub.total_marks ? catShare.blendWithSums((sub.score / sub.total_marks) * 100, sub.lms_percent, sub.lms_weight, sub.cat_weight, sub.cat_points) : null;
    const markScore = percentage != null && (Number(sub.lms_weight) > 0 || Number(sub.cat_weight) > 0) ? Math.round(percentage * sub.total_marks / 100) : sub.score;

    // e_assessments stores the subject as text, Marks needs the subject's id — look it up
    // Update 21: the session's subject first (it may have been edited after the paper was set), then the
    // paper's text, then the subject an earlier release of this paper used — so a renamed subject still matches.
    const subjectId = await subjectResolve.subjectIdForRelease(new sql.Request(transaction), sub.assessment_id, sub.subject);

    // Get-or-create the Assessments row this e_assessment maps to, so
    // Marks.assessmentId points at Assessments.id like every other mark
    // (see ensureAssessmentForEAssessment above — this used to insert
    // sub.assessment_id, which was actually e_assessments.id).
    const assessmentId = await ensureAssessmentForEAssessment(transaction, sub.assessment_id, subjectId);

    await writeReleasedMark(transaction, { studentId: sub.student_id, subjectId, assessmentId, score: markScore, percentage });

    await new sql.Request(transaction).input("id", sql.Int, submission_id).query(`
      UPDATE e_assessment_submissions SET status = 'released', released_at = GETDATE() WHERE id = @id
    `);

    await transaction.commit();
    await catShare.afterRelease(pool, [submission_id]); // update 79: an assessment counting in an exam updates its papers

    await notifyOne(pool, sub.student_id, "Students", {
      title: "Exam Results Released",
      message: `Your results for "${sub.title || "an assessment"}" have been released. Score: ${sub.score}/${sub.total_marks}.`,
      type: "exam",
    });

    res.json({ success: true, message: "Marks released successfully" });
  } catch (err) {
    console.error("RELEASE MARKS ERROR:", err);
    try { await transaction.rollback(); } catch (_) {}
    res.status(500).json({ message: err.message });
  }
};

/* Releases the given submissions into the Marks table (same per-submission
   work as releaseMarks) and returns how many were released. Skips anything
   already released or not yet marked. */
const releaseSubmissions = async (pool, submissionIds) => {
  let released = 0;
  await lmsShare.prepareRelease(pool, submissionIds); // fresh LMS marks before an assessment's first release
  await catShare.prepareRelease(pool, submissionIds); // update 79: assessments counting in these exam papers
    for (const id of submissionIds) {
      const transaction = new sql.Transaction(pool);
      try {
        await transaction.begin();
        const subResult = await new sql.Request(transaction).input("id", sql.Int, id).query(`
  SELECT s.id, s.student_id, s.score, ISNULL(a.total_marks, 100) AS total_marks, s.status,
         a.id AS assessment_id, a.subject, a.title, a.lms_weight,
         (SELECT TOP 1 lm.lms_percent FROM e_assessment_lms_marks lm WHERE lm.e_assessment_id = a.id AND lm.student_id = s.student_id) AS lms_percent,
         ${catShare.catSumsSelectSql("s", "a")}
  FROM e_assessment_submissions s
  LEFT JOIN e_assessments a ON a.id = s.e_assessment_id
  WHERE s.id = @id
`);
        const sub = subResult.recordset[0];
        if (!sub || sub.status === "released" || sub.score == null) { await transaction.rollback(); continue; }

        // Final percentage incl. the LMS coursework share (see releaseMarks).
        const percentage = sub.total_marks ? catShare.blendWithSums((sub.score / sub.total_marks) * 100, sub.lms_percent, sub.lms_weight, sub.cat_weight, sub.cat_points) : null;
        const markScore = percentage != null && (Number(sub.lms_weight) > 0 || Number(sub.cat_weight) > 0) ? Math.round(percentage * sub.total_marks / 100) : sub.score;

        // e_assessments stores the subject as text, Marks needs the subject's id — look it up
        // Update 21: see releaseMarks — session text, paper text, then the subject an earlier release used.
        const subjectId = await subjectResolve.subjectIdForRelease(new sql.Request(transaction), sub.assessment_id, sub.subject);

        // Get-or-create the Assessments row this e_assessment maps to —
        // see ensureAssessmentForEAssessment above; keeps this in sync
        // with the single releaseMarks() fix.
        const assessmentId = await ensureAssessmentForEAssessment(transaction, sub.assessment_id, subjectId);

        await writeReleasedMark(transaction, { studentId: sub.student_id, subjectId, assessmentId, score: markScore, percentage });

        await new sql.Request(transaction).input("id", sql.Int, id).query(`
          UPDATE e_assessment_submissions SET status = 'released', released_at = GETDATE() WHERE id = @id
        `);
        await transaction.commit();
        released++;

        await notifyOne(pool, sub.student_id, "Students", {
          title: "Exam Results Released",
          message: `Your results for "${sub.title || "an assessment"}" have been released. Score: ${sub.score}/${sub.total_marks}.`,
          type: "exam",
        });
      } catch (innerErr) {
        try { await transaction.rollback(); } catch (_) {}
        console.error("BULK RELEASE ITEM ERROR:", innerErr);
      }
    }
  if (released) await catShare.afterRelease(pool, submissionIds); // update 79
  return released;
};

const bulkReleaseMarks = async (req, res) => {
  const pool = req.pool;
  try {
    const { submission_ids } = req.body;
    if (!Array.isArray(submission_ids) || !submission_ids.length) return res.status(400).json({ message: "No submissions provided" });

    const released = await releaseSubmissions(pool, submission_ids);
    res.json({ success: true, released_count: released });
  } catch (err) {
    console.error("BULK RELEASE MARKS ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

/* =========================================================================
   REPORT CARD MARKS — release
   For whatever the admin picked under "Report Card Marks" (one assessment, or
   every paper of a main examination): shows marking progress and, only when
   marking is COMPLETE, releases every marked submission into the Marks table
   so the report card can read it.
     GET /e-assessments/admin/report-card-release-status
     PUT /e-assessments/admin/report-card-release
   Complete = every submission is marked (none still awaiting marking, none
   with a re-mark request open) and at least one submission exists.
========================================================================= */
const reportCardReleaseStatus = async (pool) => {
  const source = await getReportCardSource(pool);
  if (source.mode === "none") return { source, items: [], complete: false, reason: "Pick an assessment or main examination first." };

  const idsResult = source.mode === "assessment"
    ? { recordset: [{ id: source.id }] }
    : await pool.request().input("id", sql.Int, source.id).query(
        `SELECT DISTINCT e_assessment_id AS id FROM exam_subject_sessions WHERE main_examination_id = @id AND e_assessment_id IS NOT NULL`);
  const ids = idsResult.recordset.map((r) => r.id);
  if (!ids.length) return { source, items: [], complete: false, reason: "No assessments are attached to this examination yet." };

  const req = pool.request();
  const ph = ids.map((v, i) => { req.input(`a${i}`, sql.Int, v); return `@a${i}`; });
  const rows = (await req.query(`
    SELECT a.id, a.title, a.subject,
      COUNT(s.id) AS total,
      SUM(CASE WHEN s.status = 'released' THEN 1 ELSE 0 END) AS released,
      SUM(CASE WHEN s.status = 'marked' AND s.score IS NOT NULL THEN 1 ELSE 0 END) AS ready,
      SUM(CASE WHEN s.status NOT IN ('marked','released') OR s.score IS NULL AND s.status <> 'released' THEN 1 ELSE 0 END) AS unmarked,
      SUM(CASE WHEN s.status <> 'released' AND ISNULL(s.remark_requested,0) = 1 AND ISNULL(s.remark_completed,0) = 0 THEN 1 ELSE 0 END) AS remark_open
    FROM e_assessments a
    LEFT JOIN e_assessment_submissions s ON s.e_assessment_id = a.id
    WHERE a.id IN (${ph.join(",")})
    GROUP BY a.id, a.title, a.subject
    ORDER BY a.subject, a.title`)).recordset.map((r) => ({
      id: r.id, title: r.title, subject: r.subject,
      total: r.total, released: r.released, ready: r.ready, unmarked: r.unmarked, remark_open: r.remark_open,
    }));

  const totalSubs = rows.reduce((n, r) => n + r.total, 0);
  const pending = rows.reduce((n, r) => n + r.unmarked + r.remark_open, 0);
  const ready = rows.reduce((n, r) => n + r.ready, 0);
  const complete = totalSubs > 0 && pending === 0;
  const reason = totalSubs === 0 ? "No student has submitted yet."
    : pending > 0 ? `Marking is not complete — ${pending} submission${pending === 1 ? " is" : "s are"} still waiting to be marked.` : null;
  return { source, items: rows, complete, ready, pending, reason };
};

const getReportCardReleaseStatus = async (req, res) => {
  try {
    const st = await reportCardReleaseStatus(req.pool);
    res.json({
      mode: st.source.mode, id: st.source.id, name: st.source.name,
      items: st.items, complete: st.complete, ready: st.ready || 0, pending: st.pending || 0, reason: st.reason || null,
    });
  } catch (err) {
    console.error("REPORT CARD RELEASE STATUS ERROR:", err);
    res.status(500).json({ message: "Could not check marking progress" });
  }
};

const releaseReportCardMarks = async (req, res) => {
  const pool = req.pool;
  try {
    const st = await reportCardReleaseStatus(pool);
    if (st.source.mode === "none") return res.status(400).json({ message: st.reason });
    // server-side guard — the button is disabled in the UI, but never trust it
    if (!st.complete) return res.status(409).json({ message: st.reason || "Marking is not complete." });
    if (!st.ready) return res.json({ success: true, released_count: 0, message: "Everything has already been released." });

    const req2 = pool.request();
    const ph = st.items.map((r, i) => { req2.input(`a${i}`, sql.Int, r.id); return `@a${i}`; });
    const subs = (await req2.query(
      `SELECT id FROM e_assessment_submissions WHERE e_assessment_id IN (${ph.join(",")}) AND status = 'marked' AND score IS NOT NULL`)).recordset;
    const released = await releaseSubmissions(pool, subs.map((x) => x.id));
    res.json({ success: true, released_count: released, message: `${released} mark${released === 1 ? "" : "s"} released to the marks table` });
  } catch (err) {
    console.error("RELEASE REPORT CARD MARKS ERROR:", err);
    res.status(500).json({ message: "Could not release the marks" });
  }
};

/* =========================================================================
   GRADING SYSTEM
   Single configurable scale (see GradingSystem table in ensureSchema.js)
   that every report screen — reports.jsx, StudentReport.jsx,
   TeacherReports.jsx — reads instead of each hard-coding its own grade
   boundaries. GET is intentionally NOT behind requirePage: a student
   or teacher viewing their own report needs this too, same reasoning
   as GET /api/school-settings being public. PUT is admin-only, gated
   on the route by requirePage("E-Assessments").
========================================================================= */
const getGradingSystem = async (req, res) => {
  try {
    const pool = req.pool;
    const result = await pool.request().query(`SELECT TOP 1 * FROM GradingSystem WHERE id = 1`);
    const row = result.recordset[0];

    if (!row) {
      // Table not migrated yet on this tenant for some reason — fall
      // back to the same numbers the old hard-coded functions used,
      // so a report screen never breaks because of a missing row.
      return res.json({
        id: 1,
        systemName: "KNEC Standard",
        passMark: 40,
        totalMarks: null,
        minFailsForOverallFail: null,
        failOverallLabel: "FAIL",
        gradeBands: [
          { minScore: 80, grade: "1", label: "Distinction", remark: "Excellent Performance" },
          { minScore: 75, grade: "2", label: "Distinction", remark: "Good Performance" },
          { minScore: 70, grade: "3", label: "Credit", remark: "Good Performance" },
          { minScore: 60, grade: "4", label: "Credit", remark: "Fair Performance" },
          { minScore: 50, grade: "5", label: "Pass", remark: "Weak Performance" },
          { minScore: 40, grade: "6", label: "Pass", remark: "Needs Improvement" },
          { minScore: 0, grade: "7", label: "Fail", remark: "Needs Improvement" },
        ],
        overallBands: [
          { minScore: 75, label: "DISTINCTION" },
          { minScore: 60, label: "CREDIT" },
          { minScore: 40, label: "PASS" },
          { minScore: 0, label: "REFERRED" },
        ],
      });
    }

    let gradeBands = [];
    let overallBands = [];
    try { gradeBands = JSON.parse(row.gradeBandsJson || "[]"); } catch (_) {}
    try { overallBands = JSON.parse(row.overallBandsJson || "[]"); } catch (_) {}

    res.json({
      id: row.id,
      systemName: row.systemName,
      passMark: row.passMark,
      totalMarks: row.totalMarks ?? null,
      minFailsForOverallFail: row.minFailsForOverallFail ?? null,
      failOverallLabel: row.failOverallLabel || "FAIL",
      gradeBands,
      overallBands,
      updatedAt: row.updatedAt,
    });
  } catch (err) {
    console.error("GET GRADING SYSTEM ERROR:", err);
    res.status(500).json({ message: "Failed to load grading system" });
  }
};

const updateGradingSystem = async (req, res) => {
  try {
    const pool = req.pool;
    // Normalize + validate every band before persisting — a bad row
    // here would silently break every report/result-slip in the app.
    // Rules live in utils/gradingSave.js (shared with the Finance
    // institution-type switch, which can load a preset).
    const checked = cleanGradingPayload(req.body || {});
    if (!checked.ok) return res.status(400).json({ message: checked.message });
    const row = await saveGradingSystem(pool, checked.value, req.user?.id || null);
    if (!row) return res.status(500).json({ message: "Failed to update grading system" });
    res.json({
      success: true,
      id: row.id,
      systemName: row.systemName,
      passMark: row.passMark,
      totalMarks: row.totalMarks ?? null,
      minFailsForOverallFail: row.minFailsForOverallFail ?? null,
      failOverallLabel: row.failOverallLabel || "FAIL",
      gradeBands: JSON.parse(row.gradeBandsJson),
      overallBands: JSON.parse(row.overallBandsJson),
      updatedAt: row.updatedAt,
    });
  } catch (err) {
    console.error("UPDATE GRADING SYSTEM ERROR:", err);
    res.status(500).json({ message: "Failed to update grading system" });
  }
};

/* =========================================================================
   EXPORTS (single source of truth — no other module.exports in this file)
========================================================================= */
/* =========================================================================
   UPDATE 79: TEACHER-SET ASSESSMENTS
   GET  /teacher/setup                 -> { pairs: [{ subject_id, subject, class_id, class_name }], exams, message }
   GET  /teacher/class-students?class_id=  -> { students } (a class the teacher teaches)
   GET  /teacher/:id/students          -> { restrict_students, allowed_student_ids, students } (own assessment)
   PUT  /teacher/:id/students  { student_ids } (own assessment, before any mark is released)
   GET  /counts-options                -> { exams } Main Examinations an assessment can count towards
   PUT  /admin/:id/counts-to-exam  { counts_to_exam_id, counts_to_weight } (admins, any time)
========================================================================= */
const teacherPairs = (pool, teacherId) => eaMarkers.pairsFor(pool, toInt(teacherId)); // update 83: the e-assessment list

const getTeacherSetup = async (req, res) => {
  try {
    const [pairs, exams] = await Promise.all([teacherPairs(req.pool, req.user.id), catShare.listOpenExams(req.pool)]);
    res.json({ success: true, pairs, exams, message: pairs.length ? null : NO_SUBJECTS_MESSAGE });
  } catch (err) {
    console.error("TEACHER ASSESSMENT SETUP ERROR:", err);
    res.status(500).json({ success: false, message: "Could not load your subjects and classes." });
  }
};

const listClassStudents = async (pool, classId) => {
  const r = await pool.request().input("c", sql.Int, toInt(classId) || 0).query(`
    SELECT st.id, st.name, st.admissionNo, st.studentClass
    FROM Students st JOIN Classes c ON UPPER(LTRIM(RTRIM(st.studentClass))) = UPPER(LTRIM(RTRIM(c.name)))
    WHERE c.id = @c AND (st.status IS NULL OR LTRIM(RTRIM(st.status)) = '' OR LOWER(st.status) = 'active')
    ORDER BY st.name`);
  return (r.recordset || []).map((x) => ({ id: x.id, name: x.name, admission_no: x.admissionNo || null, student_class: x.studentClass }));
};

const getTeacherClassStudents = async (req, res) => {
  try {
    const classId = toInt(req.query.class_id);
    if (!classId) return res.status(400).json({ success: false, message: "Pick a class first." });
    const isTeacherRole = String(req.user?.role || "").toLowerCase() === "teacher";
    if (isTeacherRole && !(await teacherPairs(req.pool, req.user.id)).some((p) => Number(p.class_id) === classId)) {
      return res.status(403).json({ success: false, message: `You don't teach that class. ${NO_SUBJECTS_MESSAGE}` });
    }
    res.json({ success: true, students: await listClassStudents(req.pool, classId) });
  } catch (err) {
    console.error("TEACHER CLASS STUDENTS ERROR:", err);
    res.status(500).json({ success: false, message: "Could not load the students." });
  }
};

const ownAssessment = async (pool, req, id) => {
  const a = await catShare.loadCat(pool, id);
  if (!a) return { status: 404, message: "Assessment not found." };
  const admin = catShare.isAdmin(req.user);
  if (!admin && Number(a.teacher_id) !== Number(req.user?.id)) return { status: 403, message: "Only the teacher who set this assessment can do this." };
  return { a };
};

const getTeacherAssessmentStudents = async (req, res) => {
  try {
    const own = await ownAssessment(req.pool, req, toInt(req.params.id));
    if (!own.a) return res.status(own.status).json({ success: false, message: own.message });
    const allowed = await req.pool.request().input("id", sql.Int, own.a.id)
      .query(`SELECT student_id FROM e_assessment_allowed_students WHERE e_assessment_id = @id`);
    res.json({
      success: true,
      restrict_students: Number(own.a.restrict_students) === 1,
      allowed_student_ids: (allowed.recordset || []).map((x) => x.student_id),
      students: await listClassStudents(req.pool, own.a.class_id),
      released_count: own.a.released_count,
    });
  } catch (err) {
    console.error("TEACHER ASSESSMENT STUDENTS ERROR:", err);
    res.status(500).json({ success: false, message: "Could not load the students." });
  }
};

const setTeacherAssessmentStudents = async (req, res) => {
  try {
    const own = await ownAssessment(req.pool, req, toInt(req.params.id));
    if (!own.a) return res.status(own.status).json({ success: false, message: own.message });
    if (own.a.released_count > 0 && !catShare.isAdmin(req.user)) {
      return res.status(409).json({ success: false, message: "Marks of this assessment were already released, so only the admin can change who sits it." });
    }
    const ids = Array.isArray(req.body?.student_ids) ? req.body.student_ids : null;
    if (!ids || !ids.map(toInt).filter(Boolean).length) return res.status(400).json({ success: false, message: "Pick at least one student who sits this assessment." });
    const n = await savePickedStudents(req.pool, own.a.id, own.a.class_id, ids);
    if (!n) return res.status(400).json({ success: false, message: "None of the picked students is in this assessment's class." });
    try { await catShare.refreshCat(req.pool, own.a.id); } catch (e) { console.error("EXAM SHARE REFRESH (STUDENTS) FAILED:", e.message); }
    res.json({ success: true, allowed_count: n, message: `${n} student${n === 1 ? "" : "s"} can sit this assessment.` });
  } catch (err) {
    console.error("SET TEACHER ASSESSMENT STUDENTS ERROR:", err);
    res.status(500).json({ success: false, message: "Could not save the students." });
  }
};

const getCountsOptions = async (req, res) => {
  try { res.json({ success: true, exams: await catShare.listOpenExams(req.pool) }); }
  catch (err) { console.error("COUNTS OPTIONS ERROR:", err); res.status(500).json({ success: false, message: "Could not load the examinations." }); }
};

const setCountsToExam = async (req, res) => {
  try {
    const id = toInt(req.params.id);
    const a = await catShare.loadCat(req.pool, id);
    if (!a) return res.status(404).json({ success: false, message: "Assessment not found." });
    const perm = catShare.canChange(req.user, a);
    if (!perm.ok) return res.status(403).json({ success: false, message: perm.message });
    const v = await catShare.validate(req.pool, { catId: id, subject: a.subject, examId: req.body?.counts_to_exam_id, weight: req.body?.counts_to_weight });
    if (!v.ok) return res.status(v.status).json({ success: false, message: v.message });
    await catShare.save(req.pool, id, v);
    const r = await catShare.refreshCat(req.pool, id);
    res.json({
      success: true, counts_to_exam_id: v.examId, counts_to_weight: v.weight, papers: r.papers, students: r.students,
      message: !v.examId ? "This assessment no longer counts towards a main examination."
        : String(a.status || "").toLowerCase() !== "approved" ? `Saved. It counts for ${v.weight} marks once it is approved.`
        : r.papers ? `Saved. It now counts for ${v.weight} marks of ${a.subject} for ${r.students} student${r.students === 1 ? "" : "s"}.`
        : `Saved. "${v.exam_name}" has no ${a.subject} paper yet; it counts as soon as that paper is added.`,
    });
  } catch (err) {
    console.error("SET COUNTS TO EXAM ERROR:", err);
    res.status(500).json({ success: false, message: "Could not save how this assessment counts." });
  }
};

module.exports = {
  getTeacherSetup, getTeacherClassStudents, getTeacherAssessmentStudents, setTeacherAssessmentStudents, getCountsOptions, setCountsToExam, // update 79
  generateToken, // used by examReplay.controller (first sitting for students who never sat the paper)
  clearResitCaches,
  setDesktopOnly,
  setMusicPaper,
  setArtPaper,
  setWritingAids,
  setModelSheet,
  getAccessSettings, getStudentsActivation, setStudentsActivation,
  setAccessSettings,
  setSecuritySettings,
  setSebSettings,
  uploadSebConfig,
  deleteSebConfig,
  getSebInfo,
  downloadSebConfig,
  getSecuritySettings,
  getActivityLog,
  // core
  createEAssessment, updateEAssessment, getEAssessments, getEAssessmentById,
  addEAssessmentQuestion, getAssessmentQuestions, updateQuestion, deleteQuestion,
  bulkAddQuestions, parseQuestionsDocx,
  insertQuestionRow, // update 33: the marketplace delivers bought papers through the same insert

  // public (no-auth) cover-page preview for the /take-assessment picker
  getPublicAssessmentCovers,
  identifyStudentForExams,

  // cover page (per-exam PDF)
  uploadCoverPage, deleteCoverPage,

  // question images (diagrams/photos)
  uploadQuestionImages, deleteQuestionImage,

  // standalone exam-password login (no portal account session)
  examLogin,
  offlineLaunch,

  // exam session / device lock
  startExamSession, activateExamSession, heartbeatExamSession, endExamSession,
  getExamSessions, unlockExamSession, unlockExamSessionsBulk,
  adminSubmitExamSession, adminSubmitExamSessionsBulk, adminStopExamSession, adminStopExamSessionsBulk, getExamSessionActivity, examSessionStatus, lockExamSession,
  autosaveExamAnswers, getExamDraft, grantResit, cancelResit, getUnsubmittedSessions,

  // camera violation photos (evidence capture, no longer a lock trigger)
  uploadViolationPhoto, getViolationPhotos, getStudentExamPhotos,

  // student
  submitEAssessment, getStudentResult,

  // admin review / stats
  getPendingAssessments, reviewAssessment, toggleEAssessmentActive, getEAssessmentQuickStats,
  deleteAssessments, deleteAssignments,
  getDeviceAccess, allowDevice, revokeDevice, downloadAttendancePdf,

  // support data
  getClasses, getSubjects, getTeachers, assignTeacher, assignTeachersBulk, getAssignedTeachers, copyMarkersFromTeaching,

  // submissions / marking
  getAllSubmissions, getAssessmentSubmissions, getSubmissionForMarking, getAllSubmissionsForMarking,
  saveMarking, saveMarkingBulk, assignSubmission, bulkAssignSubmissions, smartDistribute, retrieveSubmissions, allocateSubmissions, getAssignmentBatches, undoAssignmentBatch, getNextSubmissionForMarking,
  getMarkingSession, saveMarkingSession, clearMarkingSession,

  // remarks
  requestRemark, getRemarkRequests, reviewRemarkRequest,

  // release
  getReleasedMarks, getMarksTable, recallMarks, getPastExams, getPastExamFolder, archivePastExam, restorePastExam, releaseMarks, bulkReleaseMarks, getReportCardReleaseStatus, releaseReportCardMarks,

  // grading system
  getGradingSystem, updateGradingSystem,
};