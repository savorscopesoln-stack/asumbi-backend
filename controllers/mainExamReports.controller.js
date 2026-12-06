const examPct = require("../utils/examPercentages");
const sql = require("mssql");
const combine = require("../utils/combinedSubjects");
const { effScoreSql } = require("../utils/lmsExamShare"); // paper score with the LMS coursework share applied (final mark)
const extras = require("../utils/examReportExtras");
const { countFailedSubjects, getOverallResultWithFails } = require("../utils/grading");
const { computeInsights } = require("../utils/examInsights");
const {
  getMainExamAnalytics,
  getSubjectAnalytics,
  getStudentExaminationProfile,
  getPassMark,
  loadNominalRoll,
  loadCombineMap,
  computeClassPerformance,
  computeGenderPerformance,
  computeSubjectAnalysis,
} = require("./mainExamAnalytics.controller");

/* =========================================================================
   MAIN EXAMINATION REPORTS (Phase 11 — §29-§33)

   §33 is the whole point of this file: "Reports must be generated from
   the backend using authoritative database data... Backend
   calculates/returns authoritative report data." Every report here is
   plain JSON — row-shaped, ready for a table or an export — with no
   calculation living only on the frontend.

   §51 "one source of truth": wherever a report needs the same numbers
   the Analytics tab already shows (the exam summary, a subject's
   question analysis, a student's per-subject scores), this file calls
   the SAME Phase 9 handler in-process via runHandler() below instead of
   re-deriving them with different SQL. A report and the dashboard can
   never disagree, because they're the same function call. Only the
   handful of genuinely report-shaped queries with no analytics
   equivalent (per-student result rows for a subject/class, the
   marking-progress-by-subject roll-up, a candidate's personal schedule)
   have their own SQL below — and those use the identical
   score/total_marks formula as everywhere else in the app.

   Report §30.9 "Examination Timetable" isn't duplicated here at all —
   it's served by the already-existing GET /main-exams/:mainExamId/timetable
   (examSubjectSession.controller.js), mounted a second time under
   /reports/timetable in routes/mainExams.js so it shows up naturally in
   a "Reports" tab without a second implementation (§14).
========================================================================= */

const toInt = (v) => {
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? null : n;
};
const round2 = (n) => (n == null ? null : Math.floor(Number(n) + 1e-9));

/* -------------------------------------------------------------------------
   Calls one of the Phase 9 Express handlers in-process and captures the
   JSON it would have sent, instead of re-implementing its SQL here. Real
   handlers only ever call req.pool / req.params / req.query and res.json
   / res.status(...).json(...), so a minimal stand-in for each is enough.
------------------------------------------------------------------------- */
function runHandler(handler, { pool, params = {}, query = {} }) {
  return new Promise((resolve, reject) => {
    const req = { pool, params, query };
    const res = {
      json: (data) => resolve({ statusCode: 200, data }),
      status(code) {
        return { json: (data) => resolve({ statusCode: code, data }) };
      },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

/* =========================================================================
   1. MAIN EXAMINATION SUMMARY  (§30.1)
   GET /main-exams/:mainExamId/reports/summary
========================================================================= */
const getSummaryReport = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    if (!mainExamId) return res.status(400).json({ success: false, message: "Invalid id" });

    const { statusCode, data } = await runHandler(getMainExamAnalytics, { pool, params: { id: mainExamId } });
    if (statusCode !== 200) return res.status(statusCode).json(data);

    // Nominal Roll — every registered candidate + the subjects they're
    // entered for. Own query (not part of computeMainExaminationSummary,
    // see loadNominalRoll's comment) since it's specific to this report.
    const nominalRoll = await loadNominalRoll(pool, mainExamId);
    const gradingSystem = await examPct.loadGradingSystem(pool);
    // Update 22: the merit lists (overall and class ranking) show a grade for every subject, from the
    // school's Grading System. A paper not sat (AB), not registered or not yet marked has no grade.
    const withGrades = (marks) => (marks || []).map((m) => (m && !m.absent && !m.not_registered && m.percentage != null
      ? { ...m, grade: extras.gradeFor(m.percentage, gradingSystem).grade }
      : { ...m, grade: null }));

    // Overall Performance ranking — every scored candidate, ranked
    // exam-wide (not just within their own class/stream) by the exact
    // same average_percentage the Nominal Roll already computed and
    // displays, via loadNominalRoll's assignOverallPositions (§51: one
    // pass over the roll's own rows, never a second mean calculation).
    // Candidates with nothing scored yet are left off this ranked list —
    // they still appear in the Nominal Roll itself with a "—" position.
    // `marks` is carried straight over from the Nominal Roll row (same
    // per-subject scores, same order as `nominal_roll.subjects`) so this
    // ranking can show what a candidate scored in every paper, not just
    // their mean — never a second per-subject lookup.
    const overallRanking = (nominalRoll.rows || [])
      .filter((r) => r.average_percentage != null)
      .map((r) => ({
        overall_position: r.overall_position,
        student_id: r.student_id,
        admission_no: r.admission_no,
        name: r.name,
        class: r.class,
        total_obtained: r.total_obtained,
        total_possible: r.total_possible,
        average_percentage: r.average_percentage,
        result: r.result,
        marks: withGrades(r.marks),
      }))
      .sort((a, b) => a.overall_position - b.overall_position);

    // Class Performance — one row per class/stream, rolled up from the
    // same Nominal Roll rows (§51) using the exam's configured pass mark
    // (data.performance.pass_mark), so it always agrees with the
    // exam-wide pass rate shown above it.
    // The Grading System is threaded through so every table's Result column uses the same
    // overall bands (and fail rule) the transcript uses.
    const classPerformance = computeClassPerformance(nominalRoll.rows || [], data.performance.pass_mark, gradingSystem);
    const genderPerformance = computeGenderPerformance(nominalRoll.rows || [], data.performance.pass_mark, gradingSystem);
    // Subject Analysis — every subject ranked by its mean, with highest /
    // lowest candidate and the other relevant stats, from the same Nominal
    // Roll rows (§51).
    const subjectAnalysis = computeSubjectAnalysis(nominalRoll, data.performance.pass_mark, gradingSystem);
    // Grade distribution — overall results and grades per subject, from the
    // same Nominal Roll rows and the school's Grading System.
    const gradeDist = extras.computeGradeDistribution(nominalRoll, gradingSystem);

    // Class Performance Ranking — every scored candidate, ranked WITHIN
    // their own class/stream (class_position, from loadNominalRoll's
    // assignClassPositions — §51: same pass, same figure the Nominal
    // Roll already shows for that candidate, never re-derived). Unlike
    // Overall Performance above, position here resets per class, so a
    // student can be e.g. "1st" in their class while sitting well down
    // the exam-wide Overall Performance list. Grouped by class, then by
    // position within it — the same order loadNominalRoll's own rows
    // are already sorted in, so this is just that same list narrowed to
    // scored candidates and carrying `class_position` instead of
    // `overall_position`.
    const classRanking = (nominalRoll.rows || [])
      .filter((r) => r.average_percentage != null && r.class)
      .map((r) => ({
        class_position: r.class_position,
        student_id: r.student_id,
        admission_no: r.admission_no,
        name: r.name,
        class: r.class,
        total_obtained: r.total_obtained,
        total_possible: r.total_possible,
        average_percentage: r.average_percentage,
        result: r.result,
        marks: withGrades(r.marks),
      }))
      .sort((a, b) => {
        const classCmp = String(a.class || "").localeCompare(String(b.class || ""));
        if (classCmp !== 0) return classCmp;
        return a.class_position - b.class_position;
      });

    res.json({
      success: true,
      report: "main_examination_summary",
      generated_at: new Date().toISOString(),
      examination: data.examination,
      candidate_stats: data.candidate_stats,
      performance: data.performance,
      grade_distribution: gradeDist.candidates ? gradeDist.overall : null,
      grade_distribution_note: gradeDist.candidates ? null : "No candidates have been scored yet.",
      subject_grades: gradeDist.subjects,
      grading: { system_name: gradingSystem.systemName || null, pass_mark: data.performance.pass_mark },
      subjects: data.subjects,
      overall_ranking: overallRanking,
      class_performance: classPerformance,
      gender_performance: genderPerformance,
      subject_analysis: subjectAnalysis,
      class_ranking: classRanking,
      nominal_roll: nominalRoll,
    });
  } catch (err) {
    console.error("GET SUMMARY REPORT ERROR:", err);
    res.status(500).json({ success: false, message: "Server error generating summary report" });
  }
};

/* =========================================================================
   2. SUBJECT RESULTS  (§30.2)
   GET /main-exams/:mainExamId/reports/subjects/:subjectId/results
========================================================================= */
const getSubjectResultsReport = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    const subjectId = toInt(req.params.subjectId);
    if (!mainExamId || !subjectId) return res.status(400).json({ success: false, message: "Invalid id" });

    const sessionResult = await pool.request()
      .input("id", sql.Int, subjectId).input("mainExamId", sql.Int, mainExamId)
      .query(`
        SELECT ess.id AS session_id, ess.subject, ess.status AS session_status, ess.e_assessment_id,
          ea.total_marks, ea.class_id, ea.year_of_study
        FROM exam_subject_sessions ess
        LEFT JOIN e_assessments ea ON ea.id = ess.e_assessment_id
        WHERE ess.id = @id AND ess.main_examination_id = @mainExamId
      `);
    const session = sessionResult.recordset[0];
    if (!session) return res.status(404).json({ success: false, message: "Subject session not found" });
    if (!session.e_assessment_id) {
      return res.json({ success: true, report: "subject_results", subject: session, rows: [],
        note: "No assessment is attached to this subject yet." });
    }

    const rowsResult = await pool.request()
      .input("eid", sql.Int, session.e_assessment_id)
      .input("classId", sql.Int, session.class_id || 0)
      .input("year", sql.Int, session.year_of_study || 0)
      .query(`
        SELECT st.id AS student_id, st.name, st.admissionNo, st.studentClass,
          ${effScoreSql("sub", "ea")} AS score, sub.status AS submission_status
        FROM Students st
        LEFT JOIN Classes c ON c.id = @classId
        LEFT JOIN e_assessment_submissions sub ON sub.student_id = st.id AND sub.e_assessment_id = @eid
        LEFT JOIN e_assessments ea ON ea.id = @eid
        WHERE (c.name IS NOT NULL AND c.name = st.studentClass) OR st.yearOfStudy = @year
        ORDER BY st.name
      `);

    const ended = ["ended", "marking", "completed"].includes(String(session.session_status || "").toLowerCase());
    const optionalSubject = (await examPct.loadOptionalMatcher(pool))(session.subject);
    const gradingSystem = await examPct.loadGradingSystem(pool);
    const rows = rowsResult.recordset.map((r) => {
      // Reports show the % mark. A compulsory paper not sat (exam over) is
      // included as 0; an optional paper not sat stays blank.
      const percentage = r.score != null && session.total_marks > 0
        ? round2((r.score / session.total_marks) * 100)
        : (r.score == null && ended && !optionalSubject ? 0 : null);
      // Grade and remark from the school's Grading System — only for a mark actually earned.
      const g = r.score != null ? extras.gradeFor(percentage, gradingSystem) : { grade: null, remark: null };
      return {
        student_id: r.student_id,
        name: r.name,
        admission_no: r.admissionNo,
        class: r.studentClass || null,
        marks: r.score,
        total_marks: session.total_marks,
        percentage,
        grade: g.grade,
        remark: g.remark,
        status: r.score != null ? "Completed" : (ended ? "Absent" : "Scheduled"),
      };
    });
    // Position in this subject (ties share a place); only marks actually earned are ranked.
    extras.assignPositions(rows.filter((r) => r.marks != null), { avgKey: "percentage", totalKey: "marks" });

    res.json({
      success: true,
      report: "subject_results",
      generated_at: new Date().toISOString(),
      subject: { session_id: session.session_id, subject: session.subject, total_marks: session.total_marks },
      pass_mark: gradingSystem.passMark ?? null,
      rows,
    });
  } catch (err) {
    console.error("GET SUBJECT RESULTS REPORT ERROR:", err);
    res.status(500).json({ success: false, message: "Server error generating subject results report" });
  }
};

/* =========================================================================
   3. STUDENT RESULT REPORT  (§30.3)
   GET /main-exams/:mainExamId/reports/students/:studentId/result
   Same shape the Analytics "Student Examination Profile" drill-down
   already computes — reused verbatim (§51).
========================================================================= */
const getStudentResultReport = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    const studentId = toInt(req.params.studentId);
    if (!mainExamId || !studentId) return res.status(400).json({ success: false, message: "Invalid id" });

    const { statusCode, data } = await runHandler(getStudentExaminationProfile, {
      pool, params: { id: mainExamId, studentId },
    });
    if (statusCode !== 200) return res.status(statusCode).json(data);

    // Grade + remark per subject (Grading System), and the candidate's
    // standing from the Nominal Roll — the same positions every ranking
    // report shows. Standing is best-effort: a failure never blocks the slip.
    const gradingSystem = await examPct.loadGradingSystem(pool);
    const subjects = (data.subjects || []).map((s) => {
      const g = s.status === "completed" ? extras.gradeFor(s.percentage, gradingSystem) : { grade: null, remark: null };
      return { ...s, grade: g.grade, remark: g.remark };
    });
    let standing = null;
    try {
      const roll = await loadNominalRoll(pool, mainExamId);
      const me = (roll.rows || []).find((r) => r.student_id === studentId);
      if (me) {
        const scored = (roll.rows || []).filter((r) => r.average_percentage != null);
        standing = {
          class: me.class || null,
          result: me.result || null,
          class_position: me.class_position ?? null,
          class_size: scored.filter((r) => r.class === me.class).length,
          overall_position: me.overall_position ?? null,
          cohort_size: scored.length,
        };
      }
    } catch (e) {
      console.error("STUDENT RESULT STANDING (non-fatal):", e.message);
    }

    res.json({
      success: true,
      report: "student_result",
      generated_at: new Date().toISOString(),
      student: data.student,
      total_obtained: data.total_obtained,
      total_possible: data.total_possible,
      standing,
      overall_average: data.overall_average,
      subjects_completed: data.subjects_completed,
      subjects_absent: data.subjects_absent,
      subjects_upcoming: data.subjects_upcoming,
      subjects,
    });
  } catch (err) {
    console.error("GET STUDENT RESULT REPORT ERROR:", err);
    res.status(500).json({ success: false, message: "Server error generating student result report" });
  }
};

/* =========================================================================
   4. CLASS RESULTS  (§30.4)
   GET /main-exams/:mainExamId/reports/classes/:classId/results
========================================================================= */
const getClassResultsReport = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    const classId = toInt(req.params.classId);
    if (!mainExamId || !classId) return res.status(400).json({ success: false, message: "Invalid id" });

    const classResult = await pool.request().input("classId", sql.Int, classId)
      .query(`SELECT id, name FROM Classes WHERE id = @classId`);
    const klass = classResult.recordset[0];
    if (!klass) return res.status(404).json({ success: false, message: "Class not found" });

    // Classes has no year_of_study column of its own — every other query
    // in this codebase resolves a class's year through its students
    // (Students.yearOfStudy), so this does the same: a class's students
    // share one year of study by convention, exactly like the existing
    // "year" assessment-target resolution in AdminEAssessments' backend.
    const yearResult = await pool.request().input("className", sql.NVarChar, klass.name)
      .query(`SELECT TOP 1 yearOfStudy FROM Students WHERE studentClass = @className AND yearOfStudy IS NOT NULL ORDER BY yearOfStudy`);
    const classYear = yearResult.recordset[0]?.yearOfStudy || 0;

    const subjectsResult = await pool.request()
      .input("mainExamId", sql.Int, mainExamId).input("classId", sql.Int, classId).input("year", sql.Int, classYear).input("pclass", sql.NVarChar, klass.name)
      .query(`
        SELECT ess.id AS session_id, ess.subject, ess.report_key, ess.allow_concurrent, ess.paper_label, ess.status AS session_status, ess.e_assessment_id, ea.total_marks
        FROM exam_subject_sessions ess
        JOIN e_assessments ea ON ea.id = ess.e_assessment_id
        WHERE ess.main_examination_id = @mainExamId
          AND (ea.class_id = @classId OR ea.year_of_study = @year
               -- a paper-and-pen paper with marks entered for this class
               OR (ea.delivery = 'paper' AND EXISTS (SELECT 1 FROM e_assessment_submissions px JOIN Students pst ON pst.id = px.student_id
                                                     WHERE px.e_assessment_id = ea.id AND pst.studentClass = @pclass)))
        ORDER BY ess.start_time ASC, ess.id ASC
      `);
    const subjects = subjectsResult.recordset;
    const eAssessmentIds = subjects.map((s) => s.e_assessment_id).filter(Boolean);

    const studentsResult = await pool.request().input("className", sql.NVarChar, klass.name)
      .query(`SELECT id, name, admissionNo FROM Students WHERE studentClass = @className ORDER BY name`);
    const students = studentsResult.recordset;

    let submissions = [];
    if (eAssessmentIds.length && students.length) {
      const req1 = pool.request().input("className", sql.NVarChar, klass.name);
      const idParams = eAssessmentIds.map((v, i) => { req1.input(`eid${i}`, sql.Int, v); return `@eid${i}`; }).join(",");
      const subsResult = await req1.query(`
        SELECT sub.student_id, sub.e_assessment_id, ${effScoreSql("sub", "ea")} AS score
        FROM e_assessment_submissions sub
        JOIN e_assessments ea ON ea.id = sub.e_assessment_id
        JOIN Students st ON st.id = sub.student_id
        WHERE sub.e_assessment_id IN (${idParams}) AND st.studentClass = @className
      `);
      submissions = subsResult.recordset;
    }
    const subMap = {}; // `${studentId}:${eAssessmentId}` -> score
    submissions.forEach((s) => { subMap[`${s.student_id}:${s.e_assessment_id}`] = s.score; });

    const gradingSystem = await examPct.loadGradingSystem(pool);
    const isOptional = await examPct.loadOptionalMatcher(pool);
    // Combined subjects (Subject codes & key -> "Combine into") are ONE column and ONE mark here.
    const combineMap = await loadCombineMap(pool, mainExamId);
    const subById = new Map(subjects.map((x) => [x.session_id, x]));
    const columns = combine.planFold(subjects.map((x) => x.session_id), combineMap).map((p) => {
      const main = subById.get(p.pid);
      if (!p.combined) return { session_id: main.session_id, subject: main.subject, paper_label: main.paper_label || null, total_marks: main.total_marks };
      const members = p.members.map((id) => subById.get(id));
      return { session_id: main.session_id, subject: combine.combinedLabel(members, main), paper_label: null, total_marks: members.reduce((a, m) => a + (Number(m.total_marks) || 0), 0), combined: true, combined_subjects: members.map((m) => m.subject) };
    });
    const columnById = new Map(columns.map((c) => [c.session_id, c]));

    const rows = students.map((st) => {
      const counted = [];
      const cells = subjects.map((sub) => {
        const score = subMap[`${st.id}:${sub.e_assessment_id}`];
        const optional = isOptional(sub.subject);
        // Not sat: a compulsory paper counts as 0 once its session is over; an optional one is left out.
        const absent = score == null && !optional && examPct.isSessionOver(sub.session_status);
        return { session_id: sub.session_id, not_registered: false, score: score ?? null, total_marks: sub.total_marks, optional, absent };
      });
      const subjectMarks = combine.foldCells(cells, combineMap).map((c) => {
        const percentage = combine.cellPercentage(c);
        const sat = c.combined ? c.sat : c.score != null;
        if (percentage != null) counted.push({ percentage, group: examPct.splitGroupKey(subById.get(c.session_id)), sat });
        const col = columnById.get(c.session_id);
        return { subject: col.subject, paper_label: col.paper_label || null, score: c.score ?? null, total_marks: c.total_marks, percentage, absent: !!c.absent, optional: !!c.optional, grade: null, ...(c.combined ? { combined: true } : {}) };
      });
      const countedFinal = examPct.countedWithoutSplitDuplicates(counted);
      const sum = examPct.summarisePercentages(countedFinal, gradingSystem);
      // Overall result — same rule as the Nominal Roll / transcript (band of the
      // average, unless the "minimum failed subjects" rule forces the fail label).
      const failed = countFailedSubjects(countedFinal.map((x) => x.percentage), gradingSystem);
      return {
        student_id: st.id,
        name: st.name,
        admission_no: st.admissionNo,
        subjects: subjectMarks,
        total_marks_obtained: sum.total,
        total_marks_possible: sum.possible,
        average_percentage: sum.average,
        failed_subjects: failed,
        result: sum.average != null ? getOverallResultWithFails(sum.average, failed, gradingSystem) : null,
        grade: null,
      };
    });
    // Position within the class (ties share a place) — higher average, then higher total.
    extras.assignPositions(rows, { totalKey: "total_marks_obtained", key: "class_position" });

    res.json({
      success: true,
      report: "class_results",
      generated_at: new Date().toISOString(),
      class: { id: klass.id, name: klass.name },
      pass_mark: gradingSystem.passMark ?? null,
      subjects: columns,
      rows,
    });
  } catch (err) {
    console.error("GET CLASS RESULTS REPORT ERROR:", err);
    res.status(500).json({ success: false, message: "Server error generating class results report" });
  }
};

/* =========================================================================
   5. GRADE DISTRIBUTION  (§30.5)
   GET /main-exams/:mainExamId/reports/grade-distribution
   Overall results (DISTINCTION, CREDIT, …) and grades per subject, from
   the Nominal Roll and the school's Grading System (§51).
========================================================================= */
const getGradeDistributionReport = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    if (!mainExamId) return res.status(400).json({ success: false, message: "Invalid id" });

    const exam = await pool.request().input("id", sql.Int, mainExamId)
      .query(`SELECT id, name FROM main_examinations WHERE id = @id`);
    const examination = exam.recordset[0];
    if (!examination) return res.status(404).json({ success: false, message: "Main examination not found" });

    // Same Nominal Roll + Grading System every other result report uses (§51).
    const [roll, gradingSystem] = await Promise.all([loadNominalRoll(pool, mainExamId), examPct.loadGradingSystem(pool)]);
    const gd = extras.computeGradeDistribution(roll, gradingSystem);

    res.json({
      success: true,
      report: "grade_distribution",
      generated_at: new Date().toISOString(),
      examination: { id: examination.id, name: examination.name },
      grading: { system_name: gradingSystem.systemName || null, pass_mark: gradingSystem.passMark ?? null },
      candidates: gd.candidates,
      grade_distribution: gd.candidates ? gd.overall : null,
      subject_grades: gd.subjects,
      note: gd.candidates ? null : "No candidates have been scored yet.",
    });
  } catch (err) {
    console.error("GET GRADE DISTRIBUTION REPORT ERROR:", err);
    res.status(500).json({ success: false, message: "Server error generating grade distribution report" });
  }
};

/* =========================================================================
   6. QUESTION ANALYSIS  (§30.6)
   GET /main-exams/:mainExamId/reports/subjects/:subjectId/question-analysis
   Reuses the Phase 9 subject-analytics computation verbatim (§51) —
   the questions + discrimination arrays already have exactly the shape
   §30.6 asks for.
========================================================================= */
const getQuestionAnalysisReport = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    const subjectId = toInt(req.params.subjectId);
    if (!mainExamId || !subjectId) return res.status(400).json({ success: false, message: "Invalid id" });

    const { statusCode, data } = await runHandler(getSubjectAnalytics, {
      pool, params: { mainExamId, subjectId },
    });
    if (statusCode !== 200) return res.status(statusCode).json(data);

    const discByQuestion = {};
    (data.discrimination || []).forEach((d) => { discByQuestion[d.question_id] = d; });

    const rows = (data.questions || []).map((q, i) => ({
      question_no: i + 1,
      question_id: q.question_id,
      question_text: extras.plainText(q.question_text, 90),
      avg_marks: q.avg_marks_awarded ?? null,
      question_type: q.question_type,
      marks: q.marks,
      attempts: q.attempts,
      correct: q.correct_pct,
      incorrect: q.incorrect_pct,
      unanswered: q.unanswered_pct,
      difficulty: q.difficulty,
      discrimination: discByQuestion[q.question_id]?.discrimination_index ?? null,
      discrimination_label: discByQuestion[q.question_id]?.label ?? (data.discrimination_note ? "Insufficient data" : null),
    }));

    // A paper-and-pen paper has no online questions: its marks are one total per candidate.
    let paperNote = null;
    if (!rows.length) {
      try {
        const pr = await pool.request().input("sid", sql.Int, subjectId).input("mid", sql.Int, mainExamId).query(`
          SELECT TOP 1 ea.delivery FROM exam_subject_sessions ess JOIN e_assessments ea ON ea.id = ess.e_assessment_id
          WHERE ess.id = @sid AND ess.main_examination_id = @mid`);
        if (pr.recordset[0] && pr.recordset[0].delivery === "paper") {
          paperNote = "This paper was written on paper and its marks were entered as one total per candidate, so there is no question-by-question breakdown. Use Subject results for its marks.";
        }
      } catch (_) { /* older database without the delivery column */ }
    }

    res.json({
      success: true,
      report: "question_analysis",
      generated_at: new Date().toISOString(),
      subject: data.subject ? { subject: data.subject.subject } : null,
      rows,
      discrimination_note: paperNote || data.discrimination_note,
      ...(paperNote ? { paper: true } : {}),
    });
  } catch (err) {
    console.error("GET QUESTION ANALYSIS REPORT ERROR:", err);
    res.status(500).json({ success: false, message: "Server error generating question analysis report" });
  }
};

/* =========================================================================
   7. TOPIC / COMPETENCY REPORT  (§30.7)
   GET /main-exams/:mainExamId/reports/subjects/:subjectId/topic-analysis
   §23: this schema's e_assessment_questions table has no topic/
   competency column, so this always comes back empty with an honest
   note rather than a fabricated breakdown (§50).
========================================================================= */
const getTopicAnalysisReport = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    const subjectId = toInt(req.params.subjectId);
    if (!mainExamId || !subjectId) return res.status(400).json({ success: false, message: "Invalid id" });

    const sessionResult = await pool.request()
      .input("id", sql.Int, subjectId).input("mainExamId", sql.Int, mainExamId)
      .query(`SELECT id, subject FROM exam_subject_sessions WHERE id = @id AND main_examination_id = @mainExamId`);
    const session = sessionResult.recordset[0];
    if (!session) return res.status(404).json({ success: false, message: "Subject session not found" });

    res.json({
      success: true,
      report: "topic_analysis",
      generated_at: new Date().toISOString(),
      subject: { subject: session.subject },
      rows: [],
      note: "Not available: questions are not tagged with a topic or competency yet, so there is nothing to group by. Use Question analysis for a per-question breakdown.",
    });
  } catch (err) {
    console.error("GET TOPIC ANALYSIS REPORT ERROR:", err);
    res.status(500).json({ success: false, message: "Server error generating topic analysis report" });
  }
};

/* =========================================================================
   8. MARKING PROGRESS REPORT  (§30.8)
   GET /main-exams/:mainExamId/reports/marking-progress
   Main-exam-wide, one row per subject — a roll-up of the same
   status/marks columns the marking analytics endpoint reads, grouped
   across every subject in one query rather than one call per subject
   (§57/§58).
========================================================================= */
const getMarkingProgressReport = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    if (!mainExamId) return res.status(400).json({ success: false, message: "Invalid id" });

    const { statusCode, data } = await runHandler(getMainExamAnalytics, { pool, params: { id: mainExamId } });
    if (statusCode !== 200) return res.status(statusCode).json(data);
    const eAssessmentIds = data.subjects.map((s) => s.e_assessment_id).filter(Boolean);

    let markingMap = {};
    if (eAssessmentIds.length) {
      const request = pool.request();
      const idParams = eAssessmentIds.map((v, i) => { request.input(`eid${i}`, sql.Int, v); return `@eid${i}`; }).join(",");
      const result = await request.query(`
        SELECT s.e_assessment_id,
          COUNT(*) AS total_submissions,
          SUM(CASE WHEN s.status IN ('marked','released') THEN 1 ELSE 0 END) AS marked,
          SUM(CASE WHEN s.status = 'submitted' THEN 1 ELSE 0 END) AS unmarked
        FROM e_assessment_submissions s
        WHERE s.e_assessment_id IN (${idParams})
        GROUP BY s.e_assessment_id
      `);
      result.recordset.forEach((r) => { markingMap[r.e_assessment_id] = r; });
    }

    // Paper-and-pen papers are marked by hand and their marks typed in (Enter marks), so they have
    // no online marking progress. They are left out; the count says how many were left out.
    const paperIds = new Set();
    if (eAssessmentIds.length) {
      try {
        const pr = pool.request();
        const ph = eAssessmentIds.map((v, i) => { pr.input(`pp${i}`, sql.Int, v); return `@pp${i}`; }).join(",");
        (await pr.query(`SELECT id FROM e_assessments WHERE delivery = 'paper' AND id IN (${ph})`)).recordset
          .forEach((r) => paperIds.add(Number(r.id)));
      } catch (_) { /* older database without the delivery column: no paper papers */ }
    }
    const paperPapers = data.subjects.filter((s) => paperIds.has(Number(s.e_assessment_id))).length;

    const rows = data.subjects.filter((s) => !paperIds.has(Number(s.e_assessment_id))).map((s) => {
      const m = markingMap[s.e_assessment_id] || { total_submissions: 0, marked: 0, unmarked: 0 };
      return {
        session_id: s.session_id,
        subject: s.subject,
        total_submissions: m.total_submissions || 0,
        marked: m.marked || 0,
        unmarked: m.unmarked || 0,
        progress_pct: m.total_submissions ? round2(((m.marked || 0) / m.total_submissions) * 100) : null,
      };
    });

    res.json({
      success: true, report: "marking_progress", generated_at: new Date().toISOString(), rows,
      paper_papers: paperPapers,
      note: paperPapers ? `${paperPapers} paper${paperPapers === 1 ? " is" : "s are"} written on paper and marked by hand, so ${paperPapers === 1 ? "it is" : "they are"} not shown here.` : null,
    });
  } catch (err) {
    console.error("GET MARKING PROGRESS REPORT ERROR:", err);
    res.status(500).json({ success: false, message: "Server error generating marking progress report" });
  }
};

/* =========================================================================
   10. CANDIDATE EXAMINATION SCHEDULE  (§30.10)
   GET /main-exams/:mainExamId/reports/students/:studentId/schedule
   (§30.9 "Examination Timetable" is the whole-cohort version of this —
   served by the existing GET /main-exams/:mainExamId/timetable, reused
   as-is under /reports/timetable in routes/mainExams.js.)
========================================================================= */
const getCandidateScheduleReport = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    const studentId = toInt(req.params.studentId);
    if (!mainExamId || !studentId) return res.status(400).json({ success: false, message: "Invalid id" });

    const studentResult = await pool.request().input("studentId", sql.Int, studentId)
      .query(`SELECT id, name, admissionNo, studentClass, yearOfStudy FROM Students WHERE id = @studentId`);
    const student = studentResult.recordset[0];
    if (!student) return res.status(404).json({ success: false, message: "Student not found" });

    const examResult = await pool.request().input("id", sql.Int, mainExamId)
      .query(`SELECT id, name FROM main_examinations WHERE id = @id`);
    const examination = examResult.recordset[0];
    if (!examination) return res.status(404).json({ success: false, message: "Main examination not found" });

    const rowsResult = await pool.request()
      .input("mainExamId", sql.Int, mainExamId)
      .input("studentId", sql.Int, studentId)
      .input("studentClass", sql.NVarChar, student.studentClass || "")
      .input("yearOfStudy", sql.Int, student.yearOfStudy || 0)
      .query(`
        SELECT ess.subject, ess.exam_date, ess.start_time, ess.end_time, ess.venue, ess.status AS session_status,
          ${effScoreSql("sub", "ea")} AS score, ea.total_marks
        FROM exam_subject_sessions ess
        JOIN e_assessments ea ON ea.id = ess.e_assessment_id
        LEFT JOIN Classes c ON c.id = ea.class_id
        LEFT JOIN e_assessment_submissions sub ON sub.e_assessment_id = ess.e_assessment_id AND sub.student_id = @studentId
        WHERE ess.main_examination_id = @mainExamId
          AND ( (c.name IS NOT NULL AND c.name = @studentClass) OR ea.year_of_study = @yearOfStudy
            OR (ea.delivery = 'paper' AND sub.id IS NOT NULL) )
        ORDER BY ess.start_time ASC, ess.id ASC
      `);

    const rows = rowsResult.recordset.map((r) => ({
      subject: r.subject,
      exam_date: r.exam_date,
      start_time: r.start_time,
      end_time: r.end_time,
      venue: r.venue,
      status: r.score != null ? "Completed" : (r.session_status || "Scheduled"),
    }));

    res.json({
      success: true,
      report: "candidate_schedule",
      generated_at: new Date().toISOString(),
      student: { id: student.id, name: student.name, admission_no: student.admissionNo },
      examination: { id: examination.id, name: examination.name },
      rows,
    });
  } catch (err) {
    console.error("GET CANDIDATE SCHEDULE REPORT ERROR:", err);
    res.status(500).json({ success: false, message: "Server error generating candidate schedule report" });
  }
};

/* =========================================================================
   11. ABSENTEES AND MISSING MARKS
   GET /main-exams/:mainExamId/reports/missing-marks
   Every registered compulsory paper with no mark: absent (session over,
   counted as 0) or still waiting for a mark — from the Nominal Roll.
========================================================================= */
const getMissingMarksReport = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    if (!mainExamId) return res.status(400).json({ success: false, message: "Invalid id" });
    const exam = await pool.request().input("id", sql.Int, mainExamId).query(`SELECT id, name FROM main_examinations WHERE id = @id`);
    if (!exam.recordset[0]) return res.status(404).json({ success: false, message: "Main examination not found" });
    const roll = await loadNominalRoll(pool, mainExamId);
    const mm = extras.computeMissingMarks(roll);
    res.json({
      success: true,
      report: "missing_marks",
      generated_at: new Date().toISOString(),
      examination: exam.recordset[0],
      candidates: (roll.rows || []).length,
      by_subject: mm.by_subject,
      rows: mm.rows,
    });
  } catch (err) {
    console.error("GET MISSING MARKS REPORT ERROR:", err);
    res.status(500).json({ success: false, message: "Server error generating missing marks report" });
  }
};

/* =========================================================================
   12. CLASS AND GENDER ANALYSIS
   GET /main-exams/:mainExamId/reports/class-gender-analysis
   Class means, gender means, and every subject's mean per class — the
   first two straight from the Summary report, the matrix from the same
   Nominal Roll (§51).
========================================================================= */
const getClassGenderReport = async (req, res) => {
  try {
    const { statusCode, data } = await runHandler(getSummaryReport, { pool: req.pool, params: req.params });
    if (statusCode !== 200) return res.status(statusCode).json(data);
    const matrix = extras.computeSubjectClassMatrix(data.nominal_roll);
    res.json({
      success: true,
      report: "class_gender_analysis",
      generated_at: new Date().toISOString(),
      examination: data.examination,
      performance: data.performance,
      class_performance: data.class_performance,
      gender_performance: data.gender_performance,
      subject_class_means: matrix,
    });
  } catch (err) {
    console.error("GET CLASS GENDER REPORT ERROR:", err);
    res.status(500).json({ success: false, message: "Server error generating class and gender analysis" });
  }
};

/* =========================================================================
   13. PROGRESS AGAINST AN EARLIER EXAMINATION
   GET /main-exams/:mainExamId/reports/exam-comparison?compare=<mainExamId>
   Each candidate's mean and position in this examination against the
   earlier one (matched by student), and each subject's mean (matched by
   subject name). Both sides come from the Summary report itself (§51).
========================================================================= */
const getExamComparisonReport = async (req, res) => {
  try {
    const pool = req.pool;
    const mainExamId = toInt(req.params.mainExamId);
    const compareId = toInt(req.query.compare);
    if (!mainExamId) return res.status(400).json({ success: false, message: "Invalid id" });
    if (!compareId) return res.status(400).json({ success: false, message: "Choose the earlier examination to compare with." });
    if (compareId === mainExamId) return res.status(400).json({ success: false, message: "Choose a different examination to compare with." });

    const [cur, prev] = await Promise.all([
      runHandler(getSummaryReport, { pool, params: { mainExamId } }),
      runHandler(getSummaryReport, { pool, params: { mainExamId: compareId } }),
    ]);
    if (cur.statusCode !== 200) return res.status(cur.statusCode).json(cur.data);
    if (prev.statusCode !== 200) return res.status(prev.statusCode === 404 ? 404 : prev.statusCode).json(prev.data);

    const cmp = extras.compareExams(
      { roll: cur.data.nominal_roll, subjectAnalysis: cur.data.subject_analysis },
      { roll: prev.data.nominal_roll, subjectAnalysis: prev.data.subject_analysis },
    );
    const name = (d) => (d.examination && d.examination.name) || "";
    res.json({
      success: true,
      report: "exam_comparison",
      generated_at: new Date().toISOString(),
      examination: { id: mainExamId, name: name(cur.data) },
      previous_examination: { id: compareId, name: name(prev.data) },
      current_mean: cur.data.performance ? cur.data.performance.mean : null,
      previous_mean: prev.data.performance ? prev.data.performance.mean : null,
      stats: cmp.stats,
      students: cmp.students,
      subjects: cmp.subjects,
    });
  } catch (err) {
    console.error("GET EXAM COMPARISON REPORT ERROR:", err);
    res.status(500).json({ success: false, message: "Server error generating examination comparison" });
  }
};

/* =========================================================================
   14. EXAMINATION INSIGHTS (update 26)
   GET /main-exams/:id/analytics/insights            (the Analytics tab)
   GET /main-exams/:mainExamId/reports/analysis       and the other analysis reports
   Query: class=<class name> or classId=<Classes.id> to look at one class;
          compare=<mainExamId> to compare with an earlier examination.
   Everything comes from utils/examInsights.computeInsights over the Nominal
   Roll, so the screen and every download agree (§51).
========================================================================= */
const MAX_INDIVIDUAL_PAGES = 400;

/* Removes every position from the insights (institutions that do not rank learners). */
function hidePositions(insights) {
  (insights.candidates || []).forEach((c) => {
    c.overall_position = null; c.class_position = null; c.prev_position = null; c.movement = null;
    (c.detail || []).forEach((d) => { if (d) d.position = null; });
  });
  return insights;
}

function insightsHandler({ detail = false, report = "insights" } = {}) {
  return async (req, res) => {
    try {
      const pool = req.pool;
      const mainExamId = toInt(req.params.mainExamId || req.params.id);
      if (!mainExamId) return res.status(400).json({ success: false, message: "Invalid id" });
      const q = req.query || {};
      const compareId = toInt(q.compare);
      if (compareId && compareId === mainExamId) return res.status(400).json({ success: false, message: "Choose a different examination to compare with." });

      const exam = await pool.request().input("id", sql.Int, mainExamId)
        .query(`SELECT id, name, academic_year, term FROM main_examinations WHERE id = @id`);
      const examination = exam.recordset[0];
      if (!examination) return res.status(404).json({ success: false, message: "Main examination not found" });

      // ?only=classes: just the classes that sat (the Report Centre's class picker) — no statistics
      if (q.only === "classes") {
        const roll = await loadNominalRoll(pool, mainExamId);
        const counts = {};
        (roll.rows || []).forEach((r) => { if (r.class) counts[r.class] = (counts[r.class] || 0) + 1; });
        const classes = Object.keys(counts).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).map((name) => ({ name, candidates: counts[name] }));
        return res.json({ success: true, examination, classes, max_individual_pages: MAX_INDIVIDUAL_PAGES });
      }

      let scope = String(q.class || "").trim() || null;
      const classId = toInt(q.classId);
      if (!scope && classId) {
        const c = await pool.request().input("classId", sql.Int, classId).query(`SELECT name FROM Classes WHERE id = @classId`);
        if (!c.recordset[0]) return res.status(404).json({ success: false, message: "Class not found" });
        scope = c.recordset[0].name;
      }

      let previous = null;
      if (compareId) {
        const p = await pool.request().input("id", sql.Int, compareId)
          .query(`SELECT id, name, academic_year, term FROM main_examinations WHERE id = @id`);
        if (!p.recordset[0]) return res.status(404).json({ success: false, message: "The examination to compare with was not found." });
        previous = p.recordset[0];
      }

      const [roll, gradingSystem, passMark, prevRoll] = await Promise.all([
        loadNominalRoll(pool, mainExamId),
        examPct.loadGradingSystem(pool),
        getPassMark(pool),
        previous ? loadNominalRoll(pool, previous.id) : Promise.resolve(null),
      ]);
      // a class name that matches no candidate's class (typo, other school's class) is reported, not guessed
      if (scope && !(roll.rows || []).some((r) => r.class === scope)) {
        const known = [...new Set((roll.rows || []).map((r) => r.class).filter(Boolean))];
        const hit = known.find((c) => String(c).trim().toLowerCase() === scope.toLowerCase());
        if (hit) scope = hit;
        else return res.status(404).json({ success: false, message: `No candidates from ${scope} sat this examination.` });
      }
      if (detail) {
        const n = (roll.rows || []).filter((r) => !scope || r.class === scope).length;
        if (n > MAX_INDIVIDUAL_PAGES) {
          return res.status(400).json({ success: false, message: `Choose a class: one PDF holds up to ${MAX_INDIVIDUAL_PAGES} candidate pages and this examination has ${n} candidates.` });
        }
      }

      const insights = computeInsights(roll, {
        passMark, gradingSystem, scope, detail,
        previousRoll: prevRoll, previousName: previous ? previous.name : null,
      });
      // Institution type: where positions are not shown (Settings › Institution type), none are sent to
      // the screen either. The downloads drop them again in applyProfileToShape. TTC unchanged.
      let showPositions = true;
      try {
        const { getInstitutionHeader } = require("../utils/reportExport");
        const inst = await getInstitutionHeader(pool);
        if (inst && inst.profile && inst.profile.showPositions === false) showPositions = false;
        // update 27: findings and support reasons in the school's own words (learning area, unit, competence mark)
        if (inst && inst.profile) require("../utils/profileWording").applyProfileToInsights(insights, inst.profile);
      } catch (_e) { /* no settings row: positions shown, as before */ }
      if (!showPositions) hidePositions(insights);
      res.json({
        success: true,
        report,
        generated_at: new Date().toISOString(),
        examination,
        previous_examination: previous,
        show_positions: showPositions,
        ...insights,
      });
    } catch (err) {
      console.error("GET EXAM INSIGHTS ERROR:", err);
      res.status(500).json({ success: false, message: "Server error building the examination analysis" });
    }
  };
}

const getExamInsights = insightsHandler();
const getInsightsDetail = insightsHandler({ detail: true, report: "individual_analysis" });

module.exports = {
  getExamInsights,
  getInsightsDetail,
  MAX_INDIVIDUAL_PAGES,
  hidePositions,
  getSummaryReport,
  getSubjectResultsReport,
  getStudentResultReport,
  getClassResultsReport,
  getGradeDistributionReport,
  getQuestionAnalysisReport,
  getTopicAnalysisReport,
  getMarkingProgressReport,
  getCandidateScheduleReport,
  getMissingMarksReport,
  getClassGenderReport,
  getExamComparisonReport,
  runHandler, // reused by mainExamExports.controller.js (Phase 12-13) so the
              // Excel/PDF exporters call the exact same report handlers
              // in-process rather than re-deriving their data (§51).
};
