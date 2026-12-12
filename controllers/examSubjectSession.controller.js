const sql = require("mssql");
const { logExamAudit } = require("../utils/examAuditLog");
const paperExam = require("../utils/paperExam");
const catShare = require("../utils/catExamShare"); // update 79: teachers' assessments counting towards this exam

/* =========================================================================
   SUBJECT / LEARNING AREA SCHEDULING (§4-§6 of the spec)
   Each row here is one examination session (e.g. "Mathematics, 02 Nov
   09:00-11:00") inside a Main Examination. It only ever REFERENCES an
   existing e_assessments row via e_assessment_id (§36) — questions,
   submissions and marking all continue to live entirely inside the
   existing e-assessment engine, untouched.
========================================================================= */

const toInt = (v) => {
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? null : n;
};

// BUGFIX (subject time selection saving 2h off, e.g. typing 7:00 shows
// back as 9:00): the dashboard sends a naive "YYYY-MM-DDTHH:mm:00"
// wall-clock string with NO timezone offset (see combineDateTime in
// MainExaminationDashboard.jsx). Per the ES2015 Date Time String
// Format, a datetime string with no offset is parsed as LOCAL time of
// whatever machine runs the parsing code — i.e. this server's own TZ
// setting, which has nothing to do with the school's timezone. mssql
// then reads that Date back out with its own (default useUTC:true)
// UTC getters when building the value it sends to SQL Server. Those
// two independent, invisible conversions stacking on top of each
// other is exactly what produced the offset. Appending "Z" pins the
// string to be parsed as that literal instant, so the wall-clock
// numbers the admin typed pass through unchanged regardless of this
// server process's TZ — matching how mssql's useUTC:true will read it
// back later (see splitDateTime()'s matching UTC getters on the
// frontend, and fmtTime/fmtDate in shared.jsx).
const toDateTime = (v) => {
  if (!v) return null;
  const s = String(v);
  const isBareDateTime = s.includes("T") && !/Z$|[+-]\d\d:\d\d$/.test(s);
  const d = new Date(isBareDateTime ? `${s}Z` : s);
  return Number.isNaN(d.getTime()) ? null : d;
};

// Date-only strings ("YYYY-MM-DD") are already spec'd as UTC midnight
// with no ambiguity, so they don't need the "Z" treatment above — kept
// as a separate alias (rather than sharing toDateTime's body) so that
// stays true even if toDateTime's datetime-specific logic changes later.
const toDateOnly = (v) => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/* The last day for entering marks (paper-and-pen exams). Date only; "" clears it. undefined = not sent. */
const marksDueOf = (v) => {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  const d = new Date(String(v).slice(0, 10));
  return Number.isNaN(d.getTime()) ? null : d;
};

/* Loads the parent Main Examination or null. Used everywhere below so a
   subject session can never be created/edited against a main exam id
   that doesn't exist. */
async function loadMainExam(pool, mainExamId) {
  const result = await pool.request()
    .input("id", sql.Int, mainExamId)
    .query(`SELECT * FROM main_examinations WHERE id = @id`);
  return result.recordset[0] || null;
}

/* =========================================================================
   MOVING A SUBJECT OUT OF DRAFT (any time, not only at "Publish timetable")

   A subject starts as 'draft'. Publishing the timetable flips every draft to
   'scheduled' ONCE, so a subject added afterwards used to sit in draft for
   good. These helpers let the admin move a draft subject to:
     scheduled → the scheduler opens/closes it at its start/end time
     done      → stored as 'ended': the paper was already sat (or is no longer
                 going to run), so it is closed and can be replayed/marked
   and let a subject be ADDED already scheduled or done.
========================================================================= */
const wallClockNow = () => require("../utils/examAccess").nowAsSchoolWallClock();

// "scheduled" | "done" | "draft" from whatever the client sent (null = not recognised)
const normaliseTarget = (v) => {
  const t = String(v || "").trim().toLowerCase();
  if (t === "scheduled") return "scheduled";
  if (t === "done" || t === "ended" || t === "completed") return "done";
  if (t === "draft" || t === "") return "draft";
  return null;
};

// row = { start_time, end_time, e_assessment_id }. Returns an error message, or null when OK.
async function checkCanMove(pool, row, target, { paper = false } = {}) {
  if (target !== "scheduled") return null; // "done" needs nothing: it is just recording what already happened
  if (!row.start_time || !row.end_time) return "Set the exam date and its start and end time before scheduling it.";
  if (paper) {
    // paper and pen: there is nothing to attach; students write on paper and teachers enter the marks
    if (new Date(row.end_time) <= wallClockNow()) return "This subject's end time has already passed, so it can't be scheduled. Move it to Done instead, or change its time.";
    return null;
  }
  if (!row.e_assessment_id) return "Attach an assessment (paper) before scheduling it.";
  const a = await pool.request().input("id", sql.Int, row.e_assessment_id)
    .query(`SELECT status, title FROM e_assessments WHERE id = @id`);
  if (!a.recordset[0]) return "The attached assessment no longer exists.";
  if (a.recordset[0].status !== "approved") return `Assessment "${a.recordset[0].title}" is not approved yet, so this subject can't be scheduled.`;
  if (new Date(row.end_time) <= wallClockNow()) {
    return "This subject's end time has already passed, so it can't be scheduled. Move it to Done instead, or change its time.";
  }
  return null;
}

// Closes out a subject that is being recorded as done: ended now, paper no longer open for new attempts.
async function markSubjectDone(pool, id, eAssessmentId) {
  await pool.request().input("id", sql.Int, id).input("now", sql.DateTime, wallClockNow())
    .query(`UPDATE exam_subject_sessions SET status = 'ended', ended_at = @now, updatedAt = GETDATE() WHERE id = @id`);
  if (eAssessmentId) {
    await pool.request().input("aid", sql.Int, eAssessmentId)
      .query(`UPDATE e_assessments SET active_status = 'Inactive' WHERE id = @aid`);
  }
}

/* =========================================================================
   VALIDATION (§6 — "before saving/publishing the timetable, detect...")
   Returns a plain array of human-readable error strings — empty means
   valid. Deliberately synchronous-looking (awaits inside) so callers can
   just `if (errors.length) return res.status(400)...`.
========================================================================= */
async function validateSessionInput(pool, { mainExam, subject, class_id, exam_date, start_time, end_time, duration_minutes, mainExamId, excludeId, allow_concurrent, paper_label }) {
  const errors = [];
  const concurrent = !!allow_concurrent;
  const paperLabel = paper_label ? String(paper_label).trim() : "";
  if (concurrent && !paperLabel) {
    errors.push("Enter a paper name (e.g. Paper 1) for a concurrent / split paper.");
  }

  if (!subject || !String(subject).trim()) {
    errors.push("Subject / learning area is required.");
  }

  const hasStart = !!start_time;
  const hasEnd = !!end_time;
  if (hasStart !== hasEnd) {
    errors.push("Both start time and end time are required together.");
  }
  if (hasStart && hasEnd && !(start_time < end_time)) {
    errors.push("End time must be after start time.");
  }
  if (duration_minutes !== null && duration_minutes !== undefined && toInt(duration_minutes) !== null && toInt(duration_minutes) <= 0) {
    errors.push("Duration must be a positive number of minutes.");
  }

  // Scheduling outside the Main Examination's own date range.
  if (exam_date && mainExam?.start_date && exam_date < new Date(mainExam.start_date)) {
    errors.push("Exam date is before the Main Examination's start date.");
  }
  if (exam_date && mainExam?.end_date && exam_date > new Date(mainExam.end_date)) {
    errors.push("Exam date is after the Main Examination's end date.");
  }

  // Duplicate subject scheduling within the same Main Examination.
  if (subject && String(subject).trim()) {
    const dupRequest = pool.request()
      .input("mainExaminationId", sql.Int, mainExamId)
      .input("subject", sql.NVarChar, String(subject).trim());
    let dupQuery = `
      SELECT TOP 1 id FROM exam_subject_sessions
      WHERE main_examination_id = @mainExaminationId
        AND LOWER(LTRIM(RTRIM(subject))) = LOWER(@subject)
    `;
    // A concurrent / split paper may share its subject with other papers,
    // but never repeat the same paper name for that subject.
    if (concurrent) {
      dupRequest.input("paperLabel", sql.NVarChar, paperLabel);
      dupQuery += " AND LOWER(LTRIM(RTRIM(ISNULL(paper_label, '')))) = LOWER(@paperLabel)";
    }
    if (excludeId) {
      dupRequest.input("excludeId", sql.Int, excludeId);
      dupQuery += " AND id <> @excludeId";
    }
    const dup = await dupRequest.query(dupQuery);
    if (dup.recordset[0]) {
      errors.push(concurrent
        ? `"${subject}" (${paperLabel}) is already scheduled for this Main Examination.`
        : `"${subject}" is already scheduled for this Main Examination.`);
    }
  }

  // Overlapping examinations — same Main Examination, same candidate
  // group (class_id), overlapping time ranges. A NULL class_id is
  // treated as "whole cohort" and so is checked for overlap against
  // every other session, since it has no narrower candidate group to
  // distinguish it by.
  if (hasStart && hasEnd) {
    const overlapRequest = pool.request()
      .input("mainExaminationId", sql.Int, mainExamId)
      .input("startTime", sql.DateTime, start_time)
      .input("endTime", sql.DateTime, end_time);
    let overlapQuery = `
      SELECT TOP 1 id, subject FROM exam_subject_sessions
      WHERE main_examination_id = @mainExaminationId
        AND start_time IS NOT NULL AND end_time IS NOT NULL
        AND start_time < @endTime AND end_time > @startTime
    `;
    // Concurrent papers of the SAME subject are allowed to run together;
    // they still may not clash with any other subject.
    if (concurrent && subject && String(subject).trim()) {
      overlapRequest.input("subjectName", sql.NVarChar, String(subject).trim());
      overlapQuery += " AND NOT (allow_concurrent = 1 AND LOWER(LTRIM(RTRIM(subject))) = LOWER(@subjectName))";
    }
    if (class_id) {
      overlapRequest.input("classId", sql.Int, class_id);
      overlapQuery += " AND (class_id = @classId OR class_id IS NULL)";
    }
    if (excludeId) {
      overlapRequest.input("excludeId", sql.Int, excludeId);
      overlapQuery += " AND id <> @excludeId";
    }
    const overlap = await overlapRequest.query(overlapQuery);
    if (overlap.recordset[0]) {
      errors.push(`Overlaps with "${overlap.recordset[0].subject}", already scheduled at that time.`);
    }
  }

  return errors;
}

/* =========================================================================
   ADD SUBJECT SESSION
========================================================================= */
const addSubjectSession = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    if (!mainExamId) return res.status(400).json({ success: false, message: "Invalid main examination id" });

    const mainExam = await loadMainExam(pool, mainExamId);
    if (!mainExam) return res.status(404).json({ success: false, message: "Main examination not found" });

    const {
      subject, class_id, e_assessment_id, exam_date, start_time, end_time,
      duration_minutes, venue, max_marks, instructions,
    } = req.body;
    const allowConcurrent = req.body.allow_concurrent === true || req.body.allow_concurrent === 1 || req.body.allow_concurrent === "1" || req.body.allow_concurrent === "true";
    const paperLabel = allowConcurrent && req.body.paper_label ? String(req.body.paper_label).trim() : null;

    const examDateVal = toDateOnly(exam_date);
    const startVal = toDateTime(start_time);
    const endVal = toDateTime(end_time);

    // Optional: add the subject already 'scheduled' or 'done' (default: draft, as before).
    const target = normaliseTarget(req.body.status);
    if (target === null) return res.status(400).json({ success: false, message: "Status must be draft, scheduled or done." });

    const errors = await validateSessionInput(pool, {
      mainExam, subject, class_id: toInt(class_id), exam_date: examDateVal,
      start_time: startVal, end_time: endVal, duration_minutes, mainExamId,
      allow_concurrent: allowConcurrent, paper_label: paperLabel,
    });
    if (errors.length) return res.status(400).json({ success: false, message: errors[0], errors });

    // In a paper-and-pen exam a paper is written on paper unless an online assessment is picked for it
    // (it then runs online like any online paper and shows in the exam's "Online papers" subfolder).
    const paperExamRow = paperExam.isPaperExam(mainExam);
    const paper = paperExamRow && !toInt(e_assessment_id);
    const moveError = await checkCanMove(pool, { start_time: startVal, end_time: endVal, e_assessment_id: toInt(e_assessment_id) }, target, { paper });
    if (moveError) return res.status(400).json({ success: false, message: moveError, errors: [moveError] });

    const derivedDuration = duration_minutes !== undefined && duration_minutes !== null
      ? toInt(duration_minutes)
      : (startVal && endVal ? Math.round((endVal - startVal) / 60000) : null);

    const result = await pool.request()
      .input("mainExaminationId", sql.Int, mainExamId)
      .input("eAssessmentId", sql.Int, toInt(e_assessment_id))
      .input("subject", sql.NVarChar, String(subject).trim())
      .input("classId", sql.Int, toInt(class_id))
      .input("examDate", sql.Date, examDateVal)
      .input("startTime", sql.DateTime, startVal)
      .input("endTime", sql.DateTime, endVal)
      .input("durationMinutes", sql.Int, derivedDuration)
      .input("venue", sql.NVarChar, venue || null)
      .input("maxMarks", sql.Int, toInt(max_marks))
      .input("instructions", sql.NVarChar, instructions || null)
      .input("allowConcurrent", sql.Bit, allowConcurrent ? 1 : 0)
      .input("paperLabel", sql.NVarChar, paperLabel)
      .input("marksDue", sql.DateTime, marksDueOf(req.body.marks_due) || null)
      // a subject that is going to be marked done is first stored as 'draft' and then closed by markSubjectDone
      .input("status", sql.NVarChar, target === "scheduled" ? "scheduled" : "draft")
      .query(`
        INSERT INTO exam_subject_sessions
          (main_examination_id, e_assessment_id, subject, class_id, exam_date, start_time, end_time, duration_minutes, venue, max_marks, instructions, status, allow_concurrent, paper_label, marks_due)
        OUTPUT INSERTED.id
        VALUES
          (@mainExaminationId, @eAssessmentId, @subject, @classId, @examDate, @startTime, @endTime, @durationMinutes, @venue, @maxMarks, @instructions, @status, @allowConcurrent, @paperLabel, @marksDue)
      `);

    const id = result.recordset[0].id;
    if (paperExamRow) await paperExam.ensurePaperAssessmentsForExam(pool, mainExamId, req.user?.id);
    if (target === "done") await markSubjectDone(pool, id, toInt(e_assessment_id));

    await logExamAudit(pool, {
      mainExaminationId: mainExamId,
      examSubjectSessionId: id,
      action: "subject_session_added",
      actorId: req.user?.id,
      actorRole: req.user?.role,
      details: { subject, status: target },
    });

    // update 79: a new paper of a subject takes the teachers' assessments that count towards this exam in that subject
    try { await catShare.refreshForExam(pool, mainExamId); } catch (e) { console.error("EXAM SHARE REFRESH (ADD PAPER) FAILED:", e.message); }

    res.status(201).json({ success: true, id, status: target === "done" ? "ended" : target });
  } catch (err) {
    console.error("ADD SUBJECT SESSION ERROR:", err);
    res.status(500).json({ success: false, message: "Server error adding subject" });
  }
};

/* =========================================================================
   LIST SUBJECT SESSIONS (also doubles as the raw timetable data — §5)
========================================================================= */
const getSubjectSessions = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    if (!mainExamId) return res.status(400).json({ success: false, message: "Invalid main examination id" });

    const result = await pool.request()
      .input("mainExaminationId", sql.Int, mainExamId)
      .query(`
        SELECT * FROM exam_subject_sessions
        WHERE main_examination_id = @mainExaminationId
        ORDER BY start_time ASC, exam_date ASC, id ASC
      `);

    res.json({ success: true, subjects: result.recordset });
  } catch (err) {
    console.error("LIST SUBJECT SESSIONS ERROR:", err);
    res.status(500).json({ success: false, message: "Server error fetching subjects" });
  }
};

/* =========================================================================
   GET ONE SUBJECT SESSION
========================================================================= */
const getSubjectSessionById = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    const id = toInt(req.params.id);
    if (!mainExamId || !id) return res.status(400).json({ success: false, message: "Invalid id" });

    const result = await pool.request()
      .input("mainExaminationId", sql.Int, mainExamId)
      .input("id", sql.Int, id)
      .query(`SELECT * FROM exam_subject_sessions WHERE id = @id AND main_examination_id = @mainExaminationId`);

    if (!result.recordset[0]) return res.status(404).json({ success: false, message: "Subject session not found" });
    res.json({ success: true, subject: result.recordset[0] });
  } catch (err) {
    console.error("GET SUBJECT SESSION ERROR:", err);
    res.status(500).json({ success: false, message: "Server error fetching subject" });
  }
};

/* =========================================================================
   UPDATE / EDIT SCHEDULE
   Full validation re-runs on every edit (not just at publish time) so a
   schedule change after publishing can never silently create a conflict.
========================================================================= */
const updateSubjectSession = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    const id = toInt(req.params.id);
    if (!mainExamId || !id) return res.status(400).json({ success: false, message: "Invalid id" });

    const mainExam = await loadMainExam(pool, mainExamId);
    if (!mainExam) return res.status(404).json({ success: false, message: "Main examination not found" });

    const existing = await pool.request()
      .input("id", sql.Int, id)
      .input("mainExaminationId", sql.Int, mainExamId)
      .query(`SELECT * FROM exam_subject_sessions WHERE id = @id AND main_examination_id = @mainExaminationId`);
    const current = existing.recordset[0];
    if (!current) return res.status(404).json({ success: false, message: "Subject session not found" });

    // Once a session is live or past, its schedule is frozen — editing a
    // running/finished exam's time window would contradict §8/§9's
    // backend-is-the-source-of-truth rule and could orphan an
    // in-progress student attempt.
    if (["active", "ended", "marking", "completed"].includes(current.status)) {
      // The marks date of a paper-and-pen paper can always be moved (it is about marking, not the sitting).
      const onlyMarksDue = req.body && req.body.marks_due !== undefined && req.body.allow_concurrent === undefined && req.body.paper_label === undefined;
      if (onlyMarksDue || (req.body && req.body.marks_due !== undefined && paperExam.isPaperExam(mainExam))) {
        await pool.request().input("id", sql.Int, id).input("marksDue", sql.DateTime, marksDueOf(req.body.marks_due))
          .query(`UPDATE exam_subject_sessions SET marks_due = @marksDue, updatedAt = GETDATE() WHERE id = @id`);
        await logExamAudit(pool, {
          mainExaminationId: mainExamId, examSubjectSessionId: id, action: "subject_session_marks_due_updated",
          actorId: req.user?.id, actorRole: req.user?.role, details: { marks_due: req.body.marks_due || null },
        });
        if (onlyMarksDue) return res.json({ success: true, schedule_locked: true, message: "The date for marks was saved." });
      }
      // The split / concurrent-paper setting only affects how reports group papers,
      // never the schedule, so it may still be set on a session that is live or finished
      // (needed for papers that were sat before the setting existed).
      if (req.body && (req.body.allow_concurrent !== undefined || req.body.paper_label !== undefined)) {
        const b = req.body;
        const flag = b.allow_concurrent !== undefined
          ? (b.allow_concurrent === true || b.allow_concurrent === 1 || b.allow_concurrent === "1" || b.allow_concurrent === "true")
          : !!current.allow_concurrent;
        const label = flag ? (b.paper_label !== undefined ? (String(b.paper_label || "").trim() || null) : current.paper_label) : null;
        if (flag && !label) return res.status(400).json({ success: false, message: "Enter a paper name (e.g. Paper 1) for a concurrent / split paper." });
        await pool.request()
          .input("id", sql.Int, id)
          .input("allowConcurrent", sql.Bit, flag ? 1 : 0)
          .input("paperLabel", sql.NVarChar, label)
          .query(`UPDATE exam_subject_sessions SET allow_concurrent = @allowConcurrent, paper_label = @paperLabel, updatedAt = GETDATE() WHERE id = @id`);
        await logExamAudit(pool, {
          mainExaminationId: mainExamId, examSubjectSessionId: id, action: "subject_session_split_updated",
          actorId: req.user?.id, actorRole: req.user?.role, details: { allow_concurrent: flag, paper_label: label },
        });
        return res.json({ success: true, schedule_locked: true, message: `Schedule is locked (${current.status}); the split-paper setting was saved.` });
      }
      return res.status(409).json({ success: false, message: `Cannot edit schedule once a session is ${current.status}.` });
    }

    const body = req.body;
    const subject = body.subject !== undefined ? body.subject : current.subject;
    const classId = body.class_id !== undefined ? toInt(body.class_id) : current.class_id;
    const examDateVal = body.exam_date !== undefined ? toDateOnly(body.exam_date) : current.exam_date;
    const startVal = body.start_time !== undefined ? toDateTime(body.start_time) : current.start_time;
    const endVal = body.end_time !== undefined ? toDateTime(body.end_time) : current.end_time;
    const durationInput = body.duration_minutes !== undefined ? body.duration_minutes : current.duration_minutes;
    const allowConcurrent = body.allow_concurrent !== undefined
      ? (body.allow_concurrent === true || body.allow_concurrent === 1 || body.allow_concurrent === "1" || body.allow_concurrent === "true")
      : !!current.allow_concurrent;
    const paperLabel = allowConcurrent
      ? (body.paper_label !== undefined ? (String(body.paper_label || "").trim() || null) : current.paper_label)
      : null;

    const errors = await validateSessionInput(pool, {
      mainExam, subject, class_id: classId, exam_date: examDateVal,
      start_time: startVal, end_time: endVal, duration_minutes: durationInput,
      mainExamId, excludeId: id,
      allow_concurrent: allowConcurrent, paper_label: paperLabel,
    });
    if (errors.length) return res.status(400).json({ success: false, message: errors[0], errors });

    const derivedDuration = durationInput !== undefined && durationInput !== null
      ? toInt(durationInput)
      : (startVal && endVal ? Math.round((endVal - startVal) / 60000) : null);

    const request = pool.request()
      .input("id", sql.Int, id)
      .input("subject", sql.NVarChar, String(subject).trim())
      .input("classId", sql.Int, classId)
      .input("examDate", sql.Date, examDateVal)
      .input("startTime", sql.DateTime, startVal)
      .input("endTime", sql.DateTime, endVal)
      .input("durationMinutes", sql.Int, derivedDuration)
      .input("venue", sql.NVarChar, body.venue !== undefined ? (body.venue || null) : current.venue)
      .input("maxMarks", sql.Int, body.max_marks !== undefined ? toInt(body.max_marks) : current.max_marks)
      .input("instructions", sql.NVarChar, body.instructions !== undefined ? (body.instructions || null) : current.instructions)
      .input("eAssessmentId", sql.Int, body.e_assessment_id !== undefined && !paperExam.isPaperExam(mainExam) ? toInt(body.e_assessment_id) : current.e_assessment_id)
      .input("marksDue", sql.DateTime, body.marks_due !== undefined ? marksDueOf(body.marks_due) : current.marks_due)
      .input("allowConcurrent", sql.Bit, allowConcurrent ? 1 : 0)
      .input("paperLabel", sql.NVarChar, paperLabel);

    await request.query(`
      UPDATE exam_subject_sessions SET
        subject = @subject, class_id = @classId, exam_date = @examDate,
        start_time = @startTime, end_time = @endTime, duration_minutes = @durationMinutes,
        venue = @venue, max_marks = @maxMarks, instructions = @instructions,
        e_assessment_id = @eAssessmentId,
        allow_concurrent = @allowConcurrent, paper_label = @paperLabel, marks_due = @marksDue, updatedAt = GETDATE()
      WHERE id = @id
    `);
    if (paperExam.isPaperExam(mainExam)) await paperExam.ensurePaperAssessmentsForExam(pool, mainExamId, req.user?.id); // keeps title / out of in step

    // Update 21: a changed subject is copied to the linked paper too, and its released marks follow it,
    // so transcripts and reports never show the old name with no mark beside the new one.
    if (String(subject || "").trim() !== String(current.subject || "").trim()) {
      try {
        const eaId = body.e_assessment_id !== undefined && !paperExam.isPaperExam(mainExam) ? toInt(body.e_assessment_id) : current.e_assessment_id;
        if (eaId) await pool.request().input("eaId", sql.Int, eaId).input("subject", sql.NVarChar, String(subject).trim())
          .query(`UPDATE e_assessments SET subject = @subject WHERE id = @eaId`);
        await require("../utils/subjectResolve").healSubjectText(pool, { force: true });
      } catch (syncErr) {
        console.error("SUBJECT SESSION: paper subject sync skipped:", syncErr.message);
      }
    }

    await logExamAudit(pool, {
      mainExaminationId: mainExamId,
      examSubjectSessionId: id,
      action: "subject_session_schedule_updated",
      actorId: req.user?.id,
      actorRole: req.user?.role,
      details: req.body,
    });

    res.json({ success: true });
  } catch (err) {
    console.error("UPDATE SUBJECT SESSION ERROR:", err);
    res.status(500).json({ success: false, message: "Server error updating subject" });
  }
};

/* =========================================================================
   MOVE A DRAFT SUBJECT TO SCHEDULED OR DONE
   PUT /:mainExamId/subjects/:id/status   { status: "scheduled" | "done" }
   Only a draft can be moved this way. Whatever else a subject is doing is
   owned by the scheduler and the marking workflow.
========================================================================= */
const moveSubjectStatus = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    const id = toInt(req.params.id);
    if (!mainExamId || !id) return res.status(400).json({ success: false, message: "Invalid id" });

    const target = normaliseTarget(req.body?.status);
    if (target !== "scheduled" && target !== "done") {
      return res.status(400).json({ success: false, message: "Choose Scheduled or Done." });
    }

    const found = await pool.request().input("id", sql.Int, id).input("mid", sql.Int, mainExamId)
      .query(`SELECT id, subject, status, start_time, end_time, e_assessment_id
              FROM exam_subject_sessions WHERE id = @id AND main_examination_id = @mid`);
    const row = found.recordset[0];
    if (!row) return res.status(404).json({ success: false, message: "Subject session not found" });
    if (row.status !== "draft") {
      return res.status(409).json({ success: false, message: `Only a draft subject can be moved. "${row.subject}" is already ${row.status}.` });
    }

    const examRow = await loadMainExam(pool, mainExamId);
    let paper = false;
    if (paperExam.isPaperExam(examRow)) {
      await paperExam.ensurePaperAssessmentsForExam(pool, mainExamId, req.user?.id);
      const again = await paperExam.attachedState(pool, id);
      if (again) row.e_assessment_id = again.e_assessment_id;
      paper = paperExam.isPaperSession(examRow, again || row); // an online paper of a paper exam needs its approved assessment
    }
    const problem = await checkCanMove(pool, row, target, { paper });
    if (problem) return res.status(409).json({ success: false, message: problem });

    if (target === "scheduled") {
      await pool.request().input("id", sql.Int, id)
        .query(`UPDATE exam_subject_sessions SET status = 'scheduled', updatedAt = GETDATE() WHERE id = @id AND status = 'draft'`);
    } else {
      await markSubjectDone(pool, id, row.e_assessment_id);
    }

    await logExamAudit(pool, {
      mainExaminationId: mainExamId,
      examSubjectSessionId: id,
      action: "subject_session_status_moved",
      actorId: req.user?.id,
      actorRole: req.user?.role,
      details: { subject: row.subject, from: "draft", to: target === "done" ? "ended" : "scheduled" },
    });

    res.json({
      success: true,
      status: target === "done" ? "ended" : "scheduled",
      message: target === "done" ? `"${row.subject}" marked as done.` : `"${row.subject}" scheduled.`,
    });
  } catch (err) {
    console.error("MOVE SUBJECT STATUS ERROR:", err);
    res.status(500).json({ success: false, message: "Server error moving the subject" });
  }
};

/* =========================================================================
   ATTACH / REPLACE ASSESSMENT
   Split out from the general update above so the frontend's "Assign
   Assessment" action (§41) can be a single lightweight call — and so it
   still works even once the schedule itself is frozen (a completed
   exam's assessment reference shouldn't need to go through the
   active/ended edit-lock above).
========================================================================= */
const attachAssessment = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    const id = toInt(req.params.id);
    const eAssessmentId = toInt(req.body.e_assessment_id);
    if (!mainExamId || !id) return res.status(400).json({ success: false, message: "Invalid id" });
    if (!eAssessmentId) return res.status(400).json({ success: false, message: "e_assessment_id is required" });
    // A paper-and-pen exam may use an online assessment for one of its papers. The paper's empty
    // paper record is then removed; once marks are typed in for it, the paper stays paper and pen.
    const examForAttach = await loadMainExam(pool, mainExamId);
    let replacedPaperRecord = null;
    if (paperExam.isPaperExam(examForAttach)) {
      const st = await paperExam.attachedState(pool, id);
      if (st && st.assessment_delivery === "paper") {
        if (Number(st.subs) > 0) return res.status(409).json({ success: false, message: "Marks have already been entered for this paper under Marks entry, so it stays paper and pen. Clear them first to use an online assessment." });
        replacedPaperRecord = st.e_assessment_id;
      }
      const picked = await pool.request().input("id", sql.Int, eAssessmentId).query(`SELECT delivery FROM e_assessments WHERE id = @id`);
      if (picked.recordset[0] && picked.recordset[0].delivery === "paper") return res.status(400).json({ success: false, message: "Pick an online assessment." });
    }

    // Phase 6 — must reference a real, existing assessment that has
    // cleared the EXISTING approval workflow (§14: "approval workflow
    // where applicable" is preserved, not bypassed by going through a
    // Main Examination instead). Pending/rejected assessments can still
    // be attached to a *draft* subject session while questions are being
    // built, but not once that would let the scheduler auto-activate an
    // unapproved exam.
    const assessment = await pool.request()
      .input("id", sql.Int, eAssessmentId)
      .query(`SELECT id, status, title FROM e_assessments WHERE id = @id`);
    if (!assessment.recordset[0]) {
      return res.status(404).json({ success: false, message: "Assessment not found" });
    }

    // One e_assessment can't be the live paper for two subject sessions
    // at once — the scheduler flips its single active_status column, so
    // two sessions sharing it would fight over that one switch.
    const alreadyUsed = await pool.request()
      .input("eAssessmentId", sql.Int, eAssessmentId)
      .input("excludeId", sql.Int, id)
      .query(`
        SELECT TOP 1 id, main_examination_id FROM exam_subject_sessions
        WHERE e_assessment_id = @eAssessmentId AND id <> @excludeId
      `);
    if (alreadyUsed.recordset[0]) {
      return res.status(409).json({
        success: false,
        message: "This assessment is already attached to another subject session.",
      });
    }

    const result = await pool.request()
      .input("id", sql.Int, id)
      .input("mainExaminationId", sql.Int, mainExamId)
      .input("eAssessmentId", sql.Int, eAssessmentId)
      .query(`
        UPDATE exam_subject_sessions SET e_assessment_id = @eAssessmentId, updatedAt = GETDATE()
        OUTPUT INSERTED.id
        WHERE id = @id AND main_examination_id = @mainExaminationId
      `);

    if (!result.recordset[0]) return res.status(404).json({ success: false, message: "Subject session not found" });
    if (replacedPaperRecord) await paperExam.removePaperRecord(pool, replacedPaperRecord);

    await logExamAudit(pool, {
      mainExaminationId: mainExamId,
      examSubjectSessionId: id,
      action: "assessment_attached",
      actorId: req.user?.id,
      actorRole: req.user?.role,
      details: { e_assessment_id: eAssessmentId },
    });
    try { await catShare.refreshForExam(pool, mainExamId); } catch (e) { console.error("EXAM SHARE REFRESH (ATTACH) FAILED:", e.message); } // update 79

    res.json({ success: true });
  } catch (err) {
    console.error("ATTACH ASSESSMENT ERROR:", err);
    res.status(500).json({ success: false, message: "Server error attaching assessment" });
  }
};

/* =========================================================================
   BACK TO PAPER AND PEN — DELETE /:mainExamId/subjects/:id/assessment
   Paper-and-pen exams only: takes the online assessment off one paper so it is written on paper
   again (its paper record comes back, and teachers enter the marks). Refused while the paper is
   running or once students have submitted the online assessment.
========================================================================= */
const usePaperForSubject = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    const id = toInt(req.params.id);
    if (!mainExamId || !id) return res.status(400).json({ success: false, message: "Invalid id" });
    const exam = await loadMainExam(pool, mainExamId);
    if (!exam) return res.status(404).json({ success: false, message: "Main examination not found" });
    if (!paperExam.isPaperExam(exam)) return res.status(409).json({ success: false, message: "Only a paper of a paper-and-pen exam can go back to paper and pen." });
    const st = await paperExam.attachedState(pool, id);
    if (!st) return res.status(404).json({ success: false, message: "Subject session not found" });
    if (!st.e_assessment_id || st.assessment_delivery === "paper") return res.json({ success: true, message: "This paper is already written on paper." });
    if (st.status === "active") return res.status(409).json({ success: false, message: "This paper is running now. Wait until it ends." });
    if (Number(st.subs) > 0) return res.status(409).json({ success: false, message: "Students have already submitted the online assessment for this paper, so it stays online." });
    await pool.request().input("id", sql.Int, id).input("mid", sql.Int, mainExamId)
      .query(`UPDATE exam_subject_sessions SET e_assessment_id = NULL, updatedAt = GETDATE() WHERE id = @id AND main_examination_id = @mid`);
    await pool.request().input("aid", sql.Int, st.e_assessment_id)
      .query(`UPDATE e_assessments SET active_status = 'Inactive' WHERE id = @aid`); // the online assessment is kept, just not opened for this paper
    await paperExam.ensurePaperAssessmentsForExam(pool, mainExamId, req.user?.id);
    try { await catShare.refreshForExam(pool, mainExamId); } catch (e) { console.error("EXAM SHARE REFRESH (BACK TO PAPER) FAILED:", e.message); } // update 79
    await logExamAudit(pool, {
      mainExaminationId: mainExamId, examSubjectSessionId: id, action: "subject_back_to_paper",
      actorId: req.user?.id, actorRole: req.user?.role, details: { removed_e_assessment_id: st.e_assessment_id },
    });
    res.json({ success: true, message: "This paper is written on paper again. Teachers enter its marks under Marks entry." });
  } catch (err) {
    console.error("USE PAPER FOR SUBJECT ERROR:", err);
    res.status(500).json({ success: false, message: "Server error changing the paper" });
  }
};

/* =========================================================================
   REMOVE SUBJECT SESSION (safely — §41)
   Blocked once the session is live/past, same reasoning as the edit-lock
   above — never delete out from under a running or finished exam.
========================================================================= */
const deleteSubjectSession = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    const id = toInt(req.params.id);
    if (!mainExamId || !id) return res.status(400).json({ success: false, message: "Invalid id" });

    const existing = await pool.request()
      .input("id", sql.Int, id)
      .input("mainExaminationId", sql.Int, mainExamId)
      .query(`SELECT status, subject, e_assessment_id FROM exam_subject_sessions WHERE id = @id AND main_examination_id = @mainExaminationId`);
    const current = existing.recordset[0];
    if (!current) return res.status(404).json({ success: false, message: "Subject session not found" });

    // Only a session that's actually LIVE right now is protected — removing
    // it mid-sitting would pull the rug out from under a student who could
    // be actively taking it. Once a subject is done (ended/marking/
    // completed) there's no live attempt left to disrupt, and the
    // underlying e_assessment/questions/submissions/marks all live on the
    // referenced e_assessments row, not on this scheduling row (§36) — so
    // deleting this row never touches results, it just drops the subject's
    // slot out of this examination's timetable.
    if (current.status === "active") {
      return res.status(409).json({ success: false, message: "Cannot remove a subject while it is active — end it first." });
    }

    await pool.request().input("id", sql.Int, id).query(`DELETE FROM exam_subject_sessions WHERE id = @id`);
    // a paper-and-pen paper's record goes with it when no marks were entered on it
    if (current.e_assessment_id) {
      await pool.request().input("aid", sql.Int, current.e_assessment_id).query(`
        DELETE FROM e_assessments WHERE id = @aid AND delivery = 'paper'
          AND NOT EXISTS (SELECT 1 FROM e_assessment_submissions x WHERE x.e_assessment_id = @aid)`);
    }

    await logExamAudit(pool, {
      mainExaminationId: mainExamId,
      action: "subject_session_removed",
      actorId: req.user?.id,
      actorRole: req.user?.role,
      details: { subject: current.subject },
    });
    // update 79: an assessment counted towards this exam's papers follows the paper list
    try { await catShare.refreshForExam(pool, mainExamId); } catch (e) { console.error("EXAM SHARE REFRESH (REMOVE PAPER) FAILED:", e.message); }

    res.json({ success: true });
  } catch (err) {
    console.error("DELETE SUBJECT SESSION ERROR:", err);
    res.status(500).json({ success: false, message: "Server error removing subject" });
  }
};

/* =========================================================================
   TIMETABLE (derived — §5, "do not manually duplicate timetable
   information"). Same rows as getSubjectSessions, just explicitly the
   read-only, presentation-oriented endpoint the Timetable tab/print/
   PDF/Excel views (later phase) will call.
========================================================================= */
const getTimetable = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    if (!mainExamId) return res.status(400).json({ success: false, message: "Invalid main examination id" });

    const mainExam = await loadMainExam(pool, mainExamId);
    if (!mainExam) return res.status(404).json({ success: false, message: "Main examination not found" });

    const result = await pool.request()
      .input("mainExaminationId", sql.Int, mainExamId)
      .query(`
        SELECT id, subject, class_id, exam_date, start_time, end_time, duration_minutes, venue, status
        FROM exam_subject_sessions
        WHERE main_examination_id = @mainExaminationId
        ORDER BY start_time ASC, exam_date ASC, id ASC
      `);

    res.json({ success: true, examination: { id: mainExam.id, name: mainExam.name }, timetable: result.recordset });
  } catch (err) {
    console.error("GET TIMETABLE ERROR:", err);
    res.status(500).json({ success: false, message: "Server error fetching timetable" });
  }
};

/* =========================================================================
   PUBLISH TIMETABLE (§6, §41)
   Validates every subject session as a whole (not just each one in
   isolation) before letting the Main Examination move out of draft:
   every session needs a subject, a full time window and an assessment
   attached. Flips the main examination to 'published' and every
   still-draft subject session to 'scheduled' — from that point on the
   scheduler (next phase) owns activation/ending.
========================================================================= */
const publishTimetable = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    if (!mainExamId) return res.status(400).json({ success: false, message: "Invalid main examination id" });

    const mainExam = await loadMainExam(pool, mainExamId);
    if (!mainExam) return res.status(404).json({ success: false, message: "Main examination not found" });

    const subjectsResult = await pool.request()
      .input("mainExaminationId", sql.Int, mainExamId)
      .query(`
        SELECT ess.*, ea.status AS assessment_status, ea.title AS assessment_title
        FROM exam_subject_sessions ess
        LEFT JOIN e_assessments ea ON ea.id = ess.e_assessment_id
        WHERE ess.main_examination_id = @mainExaminationId
      `);
    const subjects = subjectsResult.recordset;

    if (subjects.length === 0) {
      return res.status(400).json({ success: false, message: "Add at least one subject before publishing the timetable." });
    }

    const errors = [];
    for (const s of subjects) {
      if (!s.start_time || !s.end_time) errors.push(`${s.subject}: missing exam date/time.`);
      if (!s.e_assessment_id) errors.push(`${s.subject}: no assessment attached.`);
      else if (s.assessment_status !== "approved") errors.push(`${s.subject}: assessment "${s.assessment_title}" is not yet approved.`);
    }
    if (errors.length) {
      return res.status(400).json({ success: false, message: "Timetable is not ready to publish.", errors });
    }

    await pool.request()
      .input("mainExaminationId", sql.Int, mainExamId)
      .query(`
        UPDATE exam_subject_sessions SET status = 'scheduled', updatedAt = GETDATE()
        WHERE main_examination_id = @mainExaminationId AND status = 'draft'
      `);

    await pool.request()
      .input("id", sql.Int, mainExamId)
      .query(`UPDATE main_examinations SET status = 'published', updatedAt = GETDATE() WHERE id = @id`);

    await logExamAudit(pool, {
      mainExaminationId: mainExamId,
      action: "timetable_published",
      actorId: req.user?.id,
      actorRole: req.user?.role,
      details: { subject_count: subjects.length },
    });

    // update 34: tell the candidates' classes and the setting teachers that the timetable is out
    try {
      const ids = [...new Set(subjects.map((x) => toInt(x.e_assessment_id)).filter(Boolean))].slice(0, 200);
      if (ids.length) {
        const r = await pool.request().query(`
          SELECT DISTINCT c.name AS className, ea.teacher_id
          FROM e_assessments ea LEFT JOIN Classes c ON c.id = ea.class_id
          WHERE ea.id IN (${ids.join(",")})`);
        const rows = r.recordset || [];
        const N = require("../utils/notify");
        const title = `${mainExam.name || mainExam.title || "Main examination"}: timetable published`;
        const by = { type: "exam", createdBy: toInt(req.user?.id) || null, createdBySource: req.user?.source || null, createdByName: req.user?.name || req.user?.username || null };
        const classes = [...new Set(rows.map((x) => x.className).filter(Boolean))];
        if (classes.length) await N.notifyClasses(pool, classes, { ...by, title, message: `The timetable for ${mainExam.name || mainExam.title || "the main examination"} is out (${subjects.length} paper${subjects.length === 1 ? "" : "s"}). Check your dates and times.`, link: "/student/timetable" });
        const teachers = [...new Set(rows.map((x) => toInt(x.teacher_id)).filter(Boolean))].map((id) => ({ id, source: "Teachers" }));
        if (teachers.length) await N.notifyUsers(pool, teachers, { ...by, title, message: `The main examination timetable with your paper has been published.`, link: "/teacher/e-assessments" });
      }
    } catch (e) { console.log("MAIN EXAM TIMETABLE NOTIFY:", e.message); }

    res.json({ success: true });
  } catch (err) {
    console.error("PUBLISH TIMETABLE ERROR:", err);
    res.status(500).json({ success: false, message: "Server error publishing timetable" });
  }
};

/* =========================================================================
   UNPUBLISH (revert to draft)
   The mirror image of publishTimetable — lets an admin walk a published
   timetable back to 'draft' to fix a mistake, as long as nothing has
   actually happened yet: if any subject has gone active/ended/marking/
   completed, the exam is effectively underway/finished and reverting
   would contradict real history (and the auto-activation scheduler,
   which only ever moves a session forward), so that's refused instead.
========================================================================= */
const unpublishTimetable = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    if (!mainExamId) return res.status(400).json({ success: false, message: "Invalid main examination id" });

    const mainExam = await loadMainExam(pool, mainExamId);
    if (!mainExam) return res.status(404).json({ success: false, message: "Main examination not found" });

    if (mainExam.status !== "published") {
      return res.status(409).json({ success: false, message: `Cannot revert to draft — this examination is ${mainExam.status}.` });
    }

    const subjectsResult = await pool.request()
      .input("mainExaminationId", sql.Int, mainExamId)
      .query(`SELECT status, subject FROM exam_subject_sessions WHERE main_examination_id = @mainExaminationId`);

    const started = (subjectsResult.recordset || []).find((s) =>
      ["active", "ended", "marking", "completed"].includes(s.status)
    );
    if (started) {
      return res.status(409).json({
        success: false,
        message: `Cannot revert to draft — "${started.subject}" has already ${started.status === "active" ? "started" : started.status}.`,
      });
    }

    // Only rows the publish step itself flipped (draft -> scheduled) get
    // reversed; anything else is left exactly as it is.
    await pool.request()
      .input("mainExaminationId", sql.Int, mainExamId)
      .query(`
        UPDATE exam_subject_sessions SET status = 'draft', updatedAt = GETDATE()
        WHERE main_examination_id = @mainExaminationId AND status = 'scheduled'
      `);

    await pool.request()
      .input("id", sql.Int, mainExamId)
      .query(`UPDATE main_examinations SET status = 'draft', updatedAt = GETDATE() WHERE id = @id`);

    await logExamAudit(pool, {
      mainExaminationId: mainExamId,
      action: "timetable_reverted_to_draft",
      actorId: req.user?.id,
      actorRole: req.user?.role,
      details: {},
    });

    res.json({ success: true });
  } catch (err) {
    console.error("UNPUBLISH TIMETABLE ERROR:", err);
    res.status(500).json({ success: false, message: "Server error reverting examination to draft" });
  }
};

module.exports = {
  usePaperForSubject,
  addSubjectSession,
  moveSubjectStatus,
  getSubjectSessions,
  getSubjectSessionById,
  updateSubjectSession,
  attachAssessment,
  deleteSubjectSession,
  getTimetable,
  publishTimetable,
  unpublishTimetable,
};
