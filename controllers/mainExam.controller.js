const sql = require("mssql");
const paperExam = require("../utils/paperExam");
const { effScoreSql } = require("../utils/lmsExamShare"); // paper score with the LMS coursework share applied (final mark)
const crypto = require("crypto");
const { logExamAudit } = require("../utils/examAuditLog");
const { getPassMark } = require("./mainExamAnalytics.controller");
const {
  WalletError,
  fundNewExamination,
  cancelExaminationFunding,
  completeExaminationFunding,
  getExaminationFundingState,
} = require("../services/examFunding.service");

/* =========================================================================
   MAIN EXAMINATION CRUD
   Phase 2-3 of the Main Examination build: the parent "container"
   examination (§3 of the spec) — e.g. "2026 Second Year Final
   Examination" — that subject sessions (Mathematics, ICT, ...) get
   scheduled into later (next phase). This file deliberately does NOT
   touch e_assessments/questions/submissions/marking at all — those stay
   exactly as they are, per the spec's non-negotiable rule.
========================================================================= */

const toInt = (v) => {
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? null : n;
};

// Kept small and explicit rather than free-text, so the dashboard/status
// badges (§46/§47) always have a known, finite set of values to render.
// 'cancelled' added in Phase 5 (wallet integration) — distinct from
// 'archived': archiving is the normal soft-delete for an exam that ran
// (or is running) to completion, while cancelling means the exam is
// being called off before it ran and its reserved wallet credits are
// released back to available_credits (see updateMainExamination and
// archiveMainExamination below for exactly when each happens).
const VALID_STATUSES = ["draft", "published", "ongoing", "completed", "archived", "cancelled"];

const toDateOnly = (v) => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/* =========================================================================
   CREATE
========================================================================= */
const createMainExamination = async (req, res) => {
  try {
    const pool = req.pool;
    const {
      name,
      academic_year,
      cohort_year,
      programme,
      department,
      term,
      description,
      start_date,
      end_date,
      delivery_mode, // 'online' (default) or 'paper' — see utils/paperExam.js
      studentIds, // optional Phase 5 addition — explicit subset of the eligible cohort to fund now; defaults to the whole eligible cohort when omitted (see examFunding.service.js's fundNewExamination)
    } = req.body;

    if (!name || !String(name).trim()) {
      return res.status(400).json({ success: false, message: "Examination name is required" });
    }

    const startDateVal = toDateOnly(start_date);
    const endDateVal = toDateOnly(end_date);
    if (startDateVal && endDateVal && endDateVal < startDateVal) {
      return res.status(400).json({ success: false, message: "End date cannot be before start date" });
    }

    const cohortYearVal = toInt(cohort_year);

    const result = await pool.request()
      .input("name", sql.NVarChar, String(name).trim())
      .input("academic_year", sql.NVarChar, academic_year || null)
      .input("cohort_year", sql.Int, cohortYearVal)
      .input("programme", sql.NVarChar, programme || null)
      .input("department", sql.NVarChar, department || null)
      .input("term", sql.NVarChar, term || null)
      .input("description", sql.NVarChar, description || null)
      .input("start_date", sql.Date, startDateVal)
      .input("end_date", sql.Date, endDateVal)
      .input("created_by", sql.Int, req.user?.id || null)
      .input("delivery_mode", sql.NVarChar, paperExam.normaliseDelivery(delivery_mode) || "online")
      .query(`
        INSERT INTO main_examinations
          (name, academic_year, cohort_year, programme, department, term, description, start_date, end_date, status, created_by, delivery_mode)
        OUTPUT INSERTED.id
        VALUES
          (@name, @academic_year, @cohort_year, @programme, @department, @term, @description, @start_date, @end_date, 'draft', @created_by, @delivery_mode)
      `);

    const id = result.recordset[0].id;

    /* ================= PHASE 5: FUND THE COHORT =================
       "Sufficient students and credits: allow creation and atomically
       reserve one credit for every selected eligible student" (spec).
       requireFundableExamination (routes/mainExams.js) already ran the
       same check pre-flight, but that read is not the security
       boundary — fundNewExamination re-validates and does the actual,
       row-locked reservation. If it fails for ANY reason (wallet
       balance changed since the pre-flight read, race with another
       admin, duplicate entitlement, etc.), the just-inserted draft row
       is deleted — a compensating action so a creation request that
       didn't get funded never leaves behind an examination that
       LOOKS like it exists but was never actually paid for. */
    let funding = { reserved: 0, availableCredits: null };
    // A paper-and-pen exam uses exam credits only when the office asked for it (reserve_credits).
    if (paperExam.usesCredits(req.body)) {
      try {
        funding = await fundNewExamination(pool, {
          mainExaminationId: id,
          cohortYear: cohortYearVal,
          studentIds: Array.isArray(studentIds) ? studentIds : null,
          actorId: req.user?.id,
          actorRole: req.user?.role,
        });
      } catch (fundErr) {
        await pool.request().input("id", sql.Int, id).query(`DELETE FROM main_examinations WHERE id = @id`);
        if (fundErr instanceof WalletError) {
          return res.status(400).json({ success: false, code: fundErr.code, message: fundErr.message });
        }
        throw fundErr;
      }
    }

    await logExamAudit(pool, {
      mainExaminationId: id,
      action: "main_examination_created",
      actorId: req.user?.id,
      actorRole: req.user?.role,
      details: { name, studentsFunded: funding.reserved, delivery: paperExam.normaliseDelivery(delivery_mode) || "online", credits: paperExam.usesCredits(req.body) },
    });

    res.status(201).json({ success: true, id, funding: { studentsFunded: funding.reserved, availableCredits: funding.availableCredits } });
  } catch (err) {
    console.error("CREATE MAIN EXAMINATION ERROR:", err);
    res.status(500).json({ success: false, message: "Server error creating examination" });
  }
};

/* =========================================================================
   LIST
   Deliberately lightweight (§57/§58 — this can be hit often from the
   admin dashboard). Subject counts come from a single grouped
   sub-query rather than N+1 per-row lookups; full candidate/analytics
   aggregation is a later phase and lives on the detail/analytics
   endpoints instead, not here.
========================================================================= */
const getMainExaminations = async (req, res) => {
  try {
    const pool = req.pool;
    const request = pool.request();

    let where = "1=1";
    if (req.query.status) {
      request.input("status", sql.NVarChar, req.query.status);
      where += " AND me.status = @status";
    }
    if (req.query.academic_year) {
      request.input("academic_year", sql.NVarChar, req.query.academic_year);
      where += " AND me.academic_year = @academic_year";
    }

    const result = await request.query(`
      SELECT
        me.*,
        (SELECT COUNT(*) FROM exam_subject_sessions ess WHERE ess.main_examination_id = me.id) AS subject_count,
        (SELECT COUNT(*) FROM exam_subject_sessions ess WHERE ess.main_examination_id = me.id AND ess.status = 'active') AS active_subject_count,
        (SELECT COUNT(*) FROM exam_subject_sessions ess WHERE ess.main_examination_id = me.id AND ess.status IN ('completed','ended')) AS completed_subject_count
      FROM main_examinations me
      WHERE ${where}
      ORDER BY me.start_date DESC, me.id DESC
    `);

    res.json({ success: true, examinations: result.recordset });
  } catch (err) {
    console.error("LIST MAIN EXAMINATIONS ERROR:", err);
    res.status(500).json({ success: false, message: "Server error fetching examinations" });
  }
};

/* =========================================================================
   GET ONE (dashboard) — includes its subject sessions so the frontend's
   "Overview"/"Subjects" tabs (§10-§12) can render from a single call.
   Subject sessions have no results/candidate data wired in yet — that
   arrives with marking/analytics in a later phase; e_assessment_id here
   is only the reference link (§36), not a join into questions/marks.
========================================================================= */
const getMainExaminationById = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: "Invalid id" });

    const examResult = await pool.request()
      .input("id", sql.Int, id)
      .query(`SELECT * FROM main_examinations WHERE id = @id`);

    const examination = examResult.recordset[0];
    if (!examination) {
      return res.status(404).json({ success: false, message: "Main examination not found" });
    }

    const subjectsResult = await pool.request()
      .input("mainExaminationId", sql.Int, id)
      .query(`
        SELECT * FROM exam_subject_sessions
        WHERE main_examination_id = @mainExaminationId
        ORDER BY start_time ASC, id ASC
      `);

    res.json({
      success: true,
      examination,
      subjects: subjectsResult.recordset,
    });
  } catch (err) {
    console.error("GET MAIN EXAMINATION ERROR:", err);
    res.status(500).json({ success: false, message: "Server error fetching examination" });
  }
};

/* =========================================================================
   UPDATE
========================================================================= */
const updateMainExamination = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: "Invalid id" });

    const existing = await pool.request()
      .input("id", sql.Int, id)
      .query(`SELECT id, status AS current_status, delivery_mode FROM main_examinations WHERE id = @id`);
    if (!existing.recordset[0]) {
      return res.status(404).json({ success: false, message: "Main examination not found" });
    }
    const currentStatus = existing.recordset[0].current_status;

    const {
      name,
      academic_year,
      cohort_year,
      programme,
      department,
      term,
      description,
      start_date,
      end_date,
      status,
    } = req.body;
    const currentDelivery = paperExam.isPaperExam(existing.recordset[0]) ? "paper" : "online";
    const deliveryVal = paperExam.normaliseDelivery(req.body.delivery_mode);
    if (deliveryVal && deliveryVal !== currentDelivery) {
      const blocked = await paperExam.checkDeliveryChange(pool, id, currentDelivery, deliveryVal);
      if (blocked) return res.status(409).json({ success: false, message: blocked });
    }

    if (name !== undefined && !String(name).trim()) {
      return res.status(400).json({ success: false, message: "Examination name cannot be empty" });
    }
    if (status !== undefined && !VALID_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, message: `Status must be one of: ${VALID_STATUSES.join(", ")}` });
    }
    // Phase 5 transition guards: a completed exam's credits are already
    // consumed (spent) — cancelling it would incorrectly imply those
    // credits should be released, so that transition is refused
    // outright rather than silently doing nothing useful.
    if (status === "cancelled" && currentStatus === "completed") {
      return res.status(400).json({ success: false, message: "A completed examination cannot be cancelled" });
    }

    const startDateVal = start_date !== undefined ? toDateOnly(start_date) : undefined;
    const endDateVal = end_date !== undefined ? toDateOnly(end_date) : undefined;
    if (startDateVal && endDateVal && endDateVal < startDateVal) {
      return res.status(400).json({ success: false, message: "End date cannot be before start date" });
    }

    // Build the SET clause dynamically so a PATCH-style partial body only
    // touches the fields actually sent, rather than nulling out anything
    // the frontend didn't include in this particular request.
    const request = pool.request().input("id", sql.Int, id);
    const sets = [];
    const maybeSet = (field, value, type) => {
      if (value === undefined) return;
      request.input(field, type, value);
      sets.push(`${field} = @${field}`);
    };

    maybeSet("name", name !== undefined ? String(name).trim() : undefined, sql.NVarChar);
    maybeSet("academic_year", academic_year, sql.NVarChar);
    maybeSet("cohort_year", cohort_year !== undefined ? toInt(cohort_year) : undefined, sql.Int);
    maybeSet("programme", programme, sql.NVarChar);
    maybeSet("department", department, sql.NVarChar);
    maybeSet("term", term, sql.NVarChar);
    maybeSet("description", description, sql.NVarChar);
    maybeSet("start_date", startDateVal, sql.Date);
    maybeSet("end_date", endDateVal, sql.Date);
    maybeSet("status", status, sql.NVarChar);
    maybeSet("delivery_mode", deliveryVal, sql.NVarChar);

    if (sets.length === 0) {
      return res.status(400).json({ success: false, message: "No fields to update" });
    }
    sets.push("updatedAt = GETDATE()");

    await request.query(`UPDATE main_examinations SET ${sets.join(", ")} WHERE id = @id`);
    // Paper and pen: every paper gets its record (so its marks follow the release protocol); back to online: drop the empty ones.
    if (deliveryVal === "online" && currentDelivery === "paper") await paperExam.removePaperAssessments(pool, id);
    else await paperExam.ensurePaperAssessmentsForExam(pool, id, req.user?.id);

    await logExamAudit(pool, {
      mainExaminationId: id,
      action: "main_examination_updated",
      actorId: req.user?.id,
      actorRole: req.user?.role,
      details: req.body,
    });

    /* ================= PHASE 5: FUNDING SIDE EFFECTS =================
       Only fires when THIS request is the one moving status into
       'completed' or 'cancelled' (status !== currentStatus check
       avoids re-consuming/re-releasing on every unrelated field edit
       to an exam that was already in that state — both underlying
       service calls are additionally idempotent per student on their
       own, so this is a belt-and-braces skip, not the only guard). */
    let fundingResult = null;
    if (status === "completed" && currentStatus !== "completed") {
      fundingResult = await completeExaminationFunding(pool, {
        mainExaminationId: id,
        actorId: req.user?.id,
        actorRole: req.user?.role,
      });
    } else if (status === "cancelled" && currentStatus !== "cancelled") {
      fundingResult = await cancelExaminationFunding(pool, {
        mainExaminationId: id,
        reason: req.body?.cancellation_reason || "Examination cancelled by administrator",
        actorId: req.user?.id,
        actorRole: req.user?.role,
      });
    }

    res.json({ success: true, funding: fundingResult });
  } catch (err) {
    console.error("UPDATE MAIN EXAMINATION ERROR:", err);
    res.status(500).json({ success: false, message: "Server error updating examination" });
  }
};

/* =========================================================================
   ARCHIVE (safe soft-delete, §41 — "use safe archival/deactivation")
   The normal way to retire a Main Examination that already has subjects/
   candidates attached, without touching any FK-linked data.
========================================================================= */
const archiveMainExamination = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: "Invalid id" });

    const before = await pool.request()
      .input("id", sql.Int, id)
      .query(`SELECT id, status FROM main_examinations WHERE id = @id`);
    if (!before.recordset[0]) {
      return res.status(404).json({ success: false, message: "Main examination not found" });
    }
    const statusBeforeArchive = before.recordset[0].status;

    const result = await pool.request()
      .input("id", sql.Int, id)
      .query(`
        UPDATE main_examinations SET status = 'archived', updatedAt = GETDATE()
        OUTPUT INSERTED.id
        WHERE id = @id
      `);

    if (!result.recordset[0]) {
      return res.status(404).json({ success: false, message: "Main examination not found" });
    }

    /* ================= PHASE 5: IMPLICIT CANCELLATION ON ARCHIVE =================
       Archiving is the normal soft-delete for an exam that ran (or is
       running) — those entitlements are already 'consumed' and stay
       untouched. But archiving a 'draft' or 'published' exam (one that
       never got as far as 'ongoing') is, in wallet terms, the same
       thing as cancelling it: nobody sat it, so any credits reserved
       for its cohort should return to available_credits rather than
       sit reserved against an archived exam forever. 'ongoing' and
       'completed' exams are deliberately excluded from this — those
       credits were legitimately spent (or are mid-spend) on an exam
       that actually happened. */
    let fundingResult = null;
    if (statusBeforeArchive === "draft" || statusBeforeArchive === "published") {
      fundingResult = await cancelExaminationFunding(pool, {
        mainExaminationId: id,
        reason: "Examination archived before it ran",
        actorId: req.user?.id,
        actorRole: req.user?.role,
      });
    }

    await logExamAudit(pool, {
      mainExaminationId: id,
      action: "main_examination_archived",
      actorId: req.user?.id,
      actorRole: req.user?.role,
      details: fundingResult ? { creditsReleased: fundingResult.released } : undefined,
    });

    res.json({ success: true, funding: fundingResult });
  } catch (err) {
    console.error("ARCHIVE MAIN EXAMINATION ERROR:", err);
    res.status(500).json({ success: false, message: "Server error archiving examination" });
  }
};

/* =========================================================================
   SET / UNSET AS REPORT-CARD EXAM
   Exactly one Main Examination can be flagged as "the one students see
   on their report card" at a time (§ student report card exam
   selection — the "Show on Report Cards" button on the Main
   Examinations list). Selecting a new one automatically unflags
   whatever was selected before, so admins never have to remember to
   unset the old one first.

   GET /api/student/marks (routes/marks.js) reads main_examinations.
   is_report_exam to both label the report card with this exam's name
   and restrict the marks it shows to just this exam's subject papers.
========================================================================= */
const setReportCardExam = async (req, res) => {
  const pool = req.pool;
  const transaction = new sql.Transaction(pool);
  try {
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: "Invalid id" });

    // Body-less PUT (or { active: true }) selects this exam; { active: false }
    // just clears the flag if this exam happens to be the current one.
    const active = req.body?.active !== false;

    const existing = await pool.request()
      .input("id", sql.Int, id)
      .query(`SELECT id, name FROM main_examinations WHERE id = @id`);
    if (!existing.recordset[0]) {
      return res.status(404).json({ success: false, message: "Main examination not found" });
    }

    await transaction.begin();
    if (active) {
      await new sql.Request(transaction).query(`UPDATE main_examinations SET is_report_exam = 0 WHERE is_report_exam = 1`);
      // one source only: picking an exam drops any single e-assessment selection
      try { await require("../utils/reportCardSource").ensureColumn(pool); } catch (_) {}
      await new sql.Request(transaction).query(`UPDATE e_assessments SET is_report_assessment = 0 WHERE is_report_assessment = 1`);
      await new sql.Request(transaction)
        .input("id", sql.Int, id)
        .query(`UPDATE main_examinations SET is_report_exam = 1, updatedAt = GETDATE() WHERE id = @id`);
    } else {
      await new sql.Request(transaction)
        .input("id", sql.Int, id)
        .query(`UPDATE main_examinations SET is_report_exam = 0, updatedAt = GETDATE() WHERE id = @id`);
    }
    await transaction.commit();

    await logExamAudit(pool, {
      mainExaminationId: id,
      action: active ? "report_card_exam_selected" : "report_card_exam_unselected",
      actorId: req.user?.id,
      actorRole: req.user?.role,
      details: { name: existing.recordset[0].name },
    });

    res.json({ success: true, is_report_exam: active });
  } catch (err) {
    try { await transaction.rollback(); } catch (_) {}
    console.error("SET REPORT CARD EXAM ERROR:", err);
    res.status(500).json({ success: false, message: "Server error setting report card exam" });
  }
};

/* =========================================================================
   DELETE (hard delete)
   Only allowed while the examination has no subject sessions attached
   yet — i.e. an admin who created it by mistake before scheduling
   anything. Once subjects exist, this refuses and points at the
   archive endpoint instead (§41 — "do not allow deletion that violates
   existing foreign-key relationships").
========================================================================= */
const deleteMainExamination = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: "Invalid id" });

    const subjectCount = await pool.request()
      .input("id", sql.Int, id)
      .query(`SELECT COUNT(*) AS cnt FROM exam_subject_sessions WHERE main_examination_id = @id`);

    if ((subjectCount.recordset[0]?.cnt || 0) > 0) {
      return res.status(409).json({
        success: false,
        message: "This examination has scheduled subjects and can't be deleted. Archive it instead.",
      });
    }

    // Phase 5: student_exam_entitlements.main_examination_id has an FK
    // back to this table, so a funded exam's DELETE would fail on that
    // constraint anyway — this check exists to give a clear, actionable
    // 409 instead of a raw SQL foreign-key error. Deliberately refuses
    // rather than auto-releasing: releasing wallet credits is a
    // deliberate cancellation action (PUT status='cancelled', above),
    // not a side effect an admin should get for free by hitting delete.
    const fundingState = await getExaminationFundingState(pool, id);
    if (fundingState.isFunded) {
      return res.status(409).json({
        success: false,
        message: "This examination has wallet credits reserved or consumed against it and can't be deleted. Cancel it first to release unused credits, or archive it instead.",
      });
    }

    const result = await pool.request()
      .input("id", sql.Int, id)
      .query(`DELETE FROM main_examinations OUTPUT DELETED.id WHERE id = @id`);

    if (!result.recordset[0]) {
      return res.status(404).json({ success: false, message: "Main examination not found" });
    }

    await logExamAudit(pool, {
      action: "main_examination_deleted",
      actorId: req.user?.id,
      actorRole: req.user?.role,
      details: { id },
    });

    res.json({ success: true });
  } catch (err) {
    console.error("DELETE MAIN EXAMINATION ERROR:", err);
    res.status(500).json({ success: false, message: "Server error deleting examination" });
  }
};

/* =========================================================================
   DASHBOARD SUMMARY (§10, Phase 7)
   Powers the Main Examination Dashboard's top summary cards and the
   Overview tab. Everything here is computed from the SAME authoritative
   tables the rest of the app already trusts (§51 — "one source of
   truth"): exam_subject_sessions for schedule/status, e_assessments for
   the audience (class_id/year_of_study) and total_marks, and
   e_assessment_submissions for actual attempts/scores. Nothing is
   calculated a second time or duplicated into a new results table.

   Deliberately NOT called from anywhere in the student exam-taking path
   (§58) — this is an admin/teacher-dashboard-only query, one roundtrip
   of small aggregates rather than pulling every submission row into
   Node to sum in JS.
========================================================================= */
const getMainExaminationDashboard = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: "Invalid id" });

    const examResult = await pool.request()
      .input("id", sql.Int, id)
      .query(`SELECT * FROM main_examinations WHERE id = @id`);
    const examination = examResult.recordset[0];
    if (!examination) {
      return res.status(404).json({ success: false, message: "Main examination not found" });
    }

    // Subject sessions + the linked assessment's audience/total_marks in
    // one query — small row count (a handful to a few dozen subjects per
    // Main Examination), so this is cheap even joined.
    const subjectsResult = await pool.request()
      .input("mainExaminationId", sql.Int, id)
      .query(`
        SELECT
          ess.id, ess.subject, ess.status, ess.exam_date, ess.start_time, ess.end_time,
          ess.duration_minutes, ess.venue, ess.e_assessment_id, ess.marks_due, ess.max_marks,
          ess.allow_concurrent, ess.paper_label, ess.instructions, ess.class_id AS session_class_id,
          ea.title AS assessment_title, ea.total_marks, ea.class_id, ea.year_of_study, ea.delivery AS assessment_delivery,
          c.name AS class_name
        FROM exam_subject_sessions ess
        LEFT JOIN e_assessments ea ON ea.id = ess.e_assessment_id
        LEFT JOIN Classes c ON c.id = ea.class_id
        WHERE ess.main_examination_id = @mainExaminationId
        ORDER BY ess.start_time ASC, ess.exam_date ASC, ess.id ASC
      `);
    const subjects = subjectsResult.recordset;

    // §7/§37: only 'active'/'ended' are ever set by the scheduler today;
    // 'scheduled' not yet due reads as "Upcoming" (WAITING has no
    // separate stored status — see examScheduler.js's own comment on
    // this). 'draft' subjects haven't been published yet, so they're
    // excluded from the "Scheduled" published-count on purpose.
    const subjectCounts = {
      total: subjects.length,
      draft: 0,
      scheduled: 0, // published, not yet due
      active: 0,
      ended: 0,
    };
    for (const s of subjects) {
      if (s.status === "draft") subjectCounts.draft++;
      else if (s.status === "active") subjectCounts.active++;
      else if (s.status === "ended" || s.status === "completed") subjectCounts.ended++;
      else subjectCounts.scheduled++;
    }

    const eAssessmentIds = [...new Set(subjects.map((s) => s.e_assessment_id).filter(Boolean))];

    let candidateCount = 0;
    let completedAttempts = 0;
    let averagePerformance = null;
    let passRate = null;

    // Same GradingSystem-backed pass mark Analytics uses (getPassMark
    // has its own fallback to 40% if that row isn't configured yet on
    // this tenant) — fetched unconditionally so passRateNote below can
    // always cite the real configured value, even with 0 candidates.
    const passMark = await getPassMark(pool);

    if (eAssessmentIds.length) {
      // Registered candidates = distinct students whose class or year of
      // study matches ANY of this Main Examination's subject audiences —
      // the same class/year matching rule getEAssessments already uses
      // for a student's own assessment list (§18's "Registered
      // Candidates"), not a re-derived definition.
      const candidatesResult = await pool.request()
        .input("mainExaminationId", sql.Int, id)
        .query(`
          SELECT COUNT(DISTINCT st.id) AS candidate_count
          FROM Students st
          WHERE EXISTS (
            SELECT 1
            FROM exam_subject_sessions ess
            JOIN e_assessments ea ON ea.id = ess.e_assessment_id
            LEFT JOIN Classes c ON c.id = ea.class_id
            WHERE ess.main_examination_id = @mainExaminationId
              AND ( (c.name IS NOT NULL AND c.name = st.studentClass) OR ea.year_of_study = st.yearOfStudy
          OR (ea.delivery = 'paper' AND EXISTS (SELECT 1 FROM e_assessment_submissions px WHERE px.e_assessment_id = ea.id AND px.student_id = st.id)) )
          )
        `);
      candidateCount = candidatesResult.recordset[0]?.candidate_count || 0;

      // Completed attempts + overall average performance, both computed
      // directly by SQL over e_assessment_submissions — the SAME table
      // and score column the existing per-assessment quick-stats
      // (getEAssessmentQuickStats) and student result view read from, so
      // this dashboard can never disagree with either (§51). Average is
      // taken over ALL submissions pooled together (score-as-percentage-
      // of-that-subject's-total_marks), not an average of per-subject
      // averages, so a subject with more candidates isn't under- or
      // over-weighted (§17 — "do not create misleading rankings").
      const idParams = eAssessmentIds.map((_, i) => `@eid${i}`).join(",");
      const submissionsRequest = pool.request().input("passMark", sql.Float, passMark);
      eAssessmentIds.forEach((eid, i) => submissionsRequest.input(`eid${i}`, sql.Int, eid));
      // effScoreSql contains a subquery (the LMS mark), and SQL Server refuses an aggregate over an
      // expression with a subquery (error 130). So the percentage is worked out per row in a derived
      // table first, and AVG / SUM run over that plain column.
      const submissionsResult = await submissionsRequest.query(`
        SELECT
          COUNT(*) AS total_submissions,
          AVG(x.p) AS avg_percentage,
          SUM(CASE WHEN x.p >= @passMark THEN 1 ELSE 0 END) AS passed_count
        FROM (
          SELECT CASE WHEN s.score IS NOT NULL AND ea.total_marks > 0
                      THEN CAST(${effScoreSql("s", "ea")} AS FLOAT) * 100.0 / ea.total_marks END AS p
          FROM e_assessment_submissions s
          JOIN e_assessments ea ON ea.id = s.e_assessment_id
          WHERE s.e_assessment_id IN (${idParams})
        ) x
      `);
      const row = submissionsResult.recordset[0] || {};
      completedAttempts = row.total_submissions || 0;
      averagePerformance = row.avg_percentage != null ? Math.round(Number(row.avg_percentage) + 1e-9) : null;
      // Same "pooled across all submissions, not averaged per subject"
      // rule as averagePerformance above (§17) — a subject with more
      // candidates isn't under- or over-weighted in the pass rate either.
      passRate = completedAttempts > 0 ? Math.round((Number(row.passed_count || 0) / completedAttempts) * 1000) / 10 : null;
    }

    const passRateNote = completedAttempts > 0
      ? `Candidates scoring at or above the configured pass mark (${passMark}%).`
      : "Unavailable — no candidates have been scored yet.";

    res.json({
      success: true,
      examination,
      summary: {
        subjects_total: subjectCounts.total,
        subjects_scheduled: subjectCounts.total - subjectCounts.draft,
        subjects_active: subjectCounts.active,
        subjects_completed: subjectCounts.ended,
        subjects_upcoming: subjectCounts.scheduled,
        subjects_draft: subjectCounts.draft,
        candidates: candidateCount,
        completed_attempts: completedAttempts,
        average_performance: averagePerformance,
        pass_rate: passRate,
        pass_rate_note: passRateNote,
      },
      subjects,
    });
  } catch (err) {
    console.error("GET MAIN EXAMINATION DASHBOARD ERROR:", err);
    res.status(500).json({ success: false, message: "Server error loading dashboard" });
  }
};

/* =========================================================================
   AUDIT LOG (§53, Audit Log tab)
   Read-only tail of exam_audit_log for this Main Examination — every
   controller/scheduler action in this file, examSubjectSession.controller.js
   and examScheduler.js already writes here via logExamAudit(); this just
   reads it back, newest first.
========================================================================= */
const getMainExaminationAuditLog = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: "Invalid id" });

    const limit = Math.min(toInt(req.query.limit) || 200, 500);

    const result = await pool.request()
      .input("mainExaminationId", sql.Int, id)
      .input("limit", sql.Int, limit)
      .query(`
        SELECT TOP (@limit)
          al.id, al.exam_subject_session_id, al.action, al.actor_id, al.actor_role,
          al.details, al.createdAt,
          COALESCE(u.name, u.username) AS actor_name,
          ess.subject AS subject_name
        FROM exam_audit_log al
        LEFT JOIN Users u ON u.id = al.actor_id
        LEFT JOIN exam_subject_sessions ess ON ess.id = al.exam_subject_session_id
        WHERE al.main_examination_id = @mainExaminationId
        ORDER BY al.createdAt DESC, al.id DESC
      `);

    res.json({ success: true, events: result.recordset });
  } catch (err) {
    console.error("GET MAIN EXAMINATION AUDIT LOG ERROR:", err);
    res.status(500).json({ success: false, message: "Server error loading audit log" });
  }
};

/* =========================================================================
   EXAM CODE (whole-exam local download)
   Generates (or, on request, regenerates) a short, human-typeable code
   for this Main Examination — an invigilator types this once into the
   local exam server's admin panel to pull down EVERY subject's
   questions/roster plus the timetable in one shot, instead of
   authorizing and pulling each subject's assessment individually. See
   GET /local-sync/pull-exam/:examCode in syncController.js for the
   consuming side.

   8 chars drawn from an unambiguous alphabet (no 0/O/1/I/L) so it reads
   and re-types cleanly off a whiteboard/screen; re-rolls on the rare
   collision against the unique index rather than trusting randomness
   alone.
========================================================================= */
const EXAM_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function randomExamCode() {
  let out = "";
  const bytes = crypto.randomBytes(8);
  for (let i = 0; i < 8; i++) out += EXAM_CODE_ALPHABET[bytes[i] % EXAM_CODE_ALPHABET.length];
  return out;
}

const generateExamCode = async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: "Invalid id" });

    const examResult = await pool.request()
      .input("id", sql.Int, id)
      .query(`SELECT id, exam_code FROM main_examinations WHERE id = @id`);
    const examination = examResult.recordset[0];
    if (!examination) return res.status(404).json({ success: false, message: "Main examination not found" });

    // Already has one and the caller didn't explicitly ask to roll a new
    // one — just hand back the existing code so re-clicking "Generate"
    // doesn't invalidate a code an invigilator may already have written
    // down, unless they explicitly asked to regenerate.
    if (examination.exam_code && !req.body?.regenerate) {
      return res.json({ success: true, exam_code: examination.exam_code });
    }

    let code = null;
    for (let attempt = 0; attempt < 5 && !code; attempt++) {
      const candidate = randomExamCode();
      const clash = await pool.request()
        .input("code", sql.NVarChar(20), candidate)
        .query(`SELECT 1 FROM main_examinations WHERE exam_code = @code`);
      if (!clash.recordset.length) code = candidate;
    }
    if (!code) {
      return res.status(500).json({ success: false, message: "Could not generate a unique exam code — please try again" });
    }

    await pool.request()
      .input("id", sql.Int, id)
      .input("code", sql.NVarChar(20), code)
      .query(`UPDATE main_examinations SET exam_code = @code, updatedAt = GETDATE() WHERE id = @id`);

    await logExamAudit(pool, {
      mainExaminationId: id,
      action: "exam_code_generated",
      actorId: req.user?.id,
      actorRole: req.user?.role,
      details: { regenerated: !!examination.exam_code },
    });

    res.json({ success: true, exam_code: code });
  } catch (err) {
    console.error("GENERATE EXAM CODE ERROR:", err);
    res.status(500).json({ success: false, message: "Server error generating exam code" });
  }
};

module.exports = {
  createMainExamination,
  getMainExaminations,
  getMainExaminationById,
  updateMainExamination,
  archiveMainExamination,
  setReportCardExam,
  deleteMainExamination,
  getMainExaminationDashboard,
  getMainExaminationAuditLog,
  generateExamCode,
};