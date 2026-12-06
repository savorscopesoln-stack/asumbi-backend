const express = require("express");
const router = express.Router();

const {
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
} = require("../controllers/mainExam.controller");

const { downloadTranscripts } = require("../controllers/transcript.controller");

const {
  addSubjectSession,
  moveSubjectStatus,
  getSubjectSessions,
  getSubjectSessionById,
  updateSubjectSession,
  attachAssessment,
  usePaperForSubject,
  deleteSubjectSession,
  getTimetable,
  publishTimetable,
  unpublishTimetable,
} = require("../controllers/examSubjectSession.controller");

const {
  getMainExamAnalytics,
  getSubjectAnalytics,
  getMainExamStudentAnalytics,
  getStudentExaminationProfile,
} = require("../controllers/mainExamAnalytics.controller");

const {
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
  getExamInsights,
  getInsightsDetail,
} = require("../controllers/mainExamReports.controller");

const { buildExportHandler, downloadReportPack } = require("../controllers/mainExamExports.controller");
const { getSubjectCodes, updateSubjectCodes } = require("../controllers/mainExamSubjectCodes.controller");

const { protect, requirePage } = require("../middleware/authMiddleware");
const { requireFundableExamination } = require("../middleware/examWalletGuard");

/* =========================================================================
   MAIN EXAMINATIONS
   Reuses the existing "E-Assessments" page permission (§43) rather than
   introducing a new page key — Main Examinations is a sub-section of
   E-Assessments in the nav (§3: "Dashboard → E-Assessments → Main
   Examinations"), so whoever already has E-Assessments access manages
   this too. Every route is admin/sub_admin-only for now: subject
   scheduling, student/teacher access and analytics land in later phases.
========================================================================= */
router.use(protect, requirePage("E-Assessments"));

// Per-student download links for the report form (utils/reportLink.js) — before the /:mainExamId routes.
const { previewReportLinks, sendReportLinks } = require("../controllers/reportLink.controller");
router.post("/report-links/preview", previewReportLinks);
router.post("/report-links/send", sendReportLinks);
// When students may download, and what (report form / transcript / both) — utils/downloadAccess.js.
const { getDownloadAccessAdmin, putDownloadAccessAdmin, getDownloadHistoryAdmin, getProfileStatusAdmin } = require("../utils/downloadAccess");
router.get("/download-access", getDownloadAccessAdmin);
router.put("/download-access", putDownloadAccessAdmin);
// Who downloaded which report form / transcript, and when.
router.get("/download-history", getDownloadHistoryAdmin);
// Who has / has not filled in their profile (the step the public download page asks for).
router.get("/profile-status", getProfileStatusAdmin);

router.get("/", getMainExaminations);
// Phase 5 (wallet integration): requireFundableExamination is a
// pre-flight convenience that turns "no eligible students" / "no
// credits" / "insufficient credits for this cohort" into a clean 400
// before the controller does any work — see that middleware's own
// header for why it is NOT the actual security boundary.
// createMainExamination re-validates and performs the real, atomic
// reservation itself via fundNewExamination either way.
router.post("/", requireFundableExamination, createMainExamination);

/* ---------------- Transcripts (cross-exam — not scoped to one exam id) ----------------
   "Download Transcripts" on the Main Examinations list. A literal
   2-segment path, registered before the /:id routes below so it can
   never be shadowed by a single-segment :id param. */
router.get("/transcripts/download", downloadTranscripts);

router.get("/:id", getMainExaminationById);
router.put("/:id", updateMainExamination);
router.put("/:id/archive", archiveMainExamination);
// "Show on Report Cards" — flags this exam (unflagging any other) as
// the one GET /api/student/marks filters to and labels the report
// card with. Body { active: false } clears the flag instead.
router.put("/:id/report-exam", setReportCardExam);
router.delete("/:id", deleteMainExamination);

/* ---------------- Dashboard summary + audit log (§10, §53 — Phase 7) ---------------- */
router.get("/:id/dashboard", getMainExaminationDashboard);
router.get("/:id/audit-log", getMainExaminationAuditLog);

/* ---------------- Exam code (whole-exam local download) ---------------- */
router.post("/:id/exam-code", generateExamCode);

/* ---------------- Subject / learning-area scheduling (§4-§6) ---------------- */
router.get("/:mainExamId/subjects", getSubjectSessions);
router.post("/:mainExamId/subjects", addSubjectSession);
router.get("/:mainExamId/subjects/:id", getSubjectSessionById);
router.put("/:mainExamId/subjects/:id", updateSubjectSession);
router.put("/:mainExamId/subjects/:id/assessment", attachAssessment);
router.delete("/:mainExamId/subjects/:id/assessment", usePaperForSubject); // paper-and-pen exams: the paper is written on paper again
// Move a draft subject to Scheduled or Done at any time (also lets a subject be added already scheduled/done)
router.put("/:mainExamId/subjects/:id/status", moveSubjectStatus);
router.delete("/:mainExamId/subjects/:id", deleteSubjectSession);
// Replay a finished paper for individually selected students only.
const { getReplayCandidates, grantReplay, cancelReplay, extendActiveExam } = require("../controllers/examReplay.controller");
router.get("/:mainExamId/subjects/:id/replay", getReplayCandidates);
router.post("/:mainExamId/subjects/:id/replay", grantReplay);
router.post("/:mainExamId/subjects/:id/replay/cancel", cancelReplay);
// Add minutes to an exam that is currently running.
router.post("/:mainExamId/subjects/:id/extend", extendActiveExam);

/* ---------------- Subject codes + key shown on the reports ---------------- */
router.get("/:mainExamId/subject-codes", getSubjectCodes);
router.put("/:mainExamId/subject-codes", updateSubjectCodes);

/* ---------------- Timetable (§5-§6) ---------------- */
router.get("/:mainExamId/timetable", getTimetable);
router.put("/:mainExamId/publish", publishTimetable);
router.put("/:mainExamId/unpublish", unpublishTimetable);

/* ---------------- Analytics (§15-§26 — Phase 9) ----------------
   Main-exam-level and subject-level aggregation, plus the student
   drill-down (§18/§49's "Main Examination → Subject → Student" path).
   All read-only, all computed from the existing e_assessment* tables —
   no second results engine (§51). Kept on the same admin/sub_admin-only
   router guard as everything else here; a teacher-scoped subset is a
   later phase per §42's note in the Phase 7 handoff. */
router.get("/:id/analytics", getMainExamAnalytics);
router.get("/:id/analytics/students", getMainExamStudentAnalytics);
router.get("/:id/analytics/students/:studentId", getStudentExaminationProfile);
router.get("/:mainExamId/subjects/:subjectId/analytics", getSubjectAnalytics);
// update 26: the whole Analytics tab in one call (?class=<name>&compare=<mainExamId>) — the same
// computation as the analysis reports below (utils/examInsights.js).
router.get("/:id/analytics/insights", getExamInsights);

/* ---------------- Reports (§29-§33 — Phase 11) ----------------
   The 10 report types from §30, all authoritative/backend-computed
   (§33). Reports that overlap with the analytics above (summary,
   student result, question analysis, grade distribution) reuse those
   exact handlers in-process (§51 — see mainExamReports.controller.js's
   runHandler) so a report can never disagree with the dashboard. The
   Examination Timetable report (§30.9) is the already-existing
   GET /:mainExamId/timetable above, mounted a second time here so it's
   reachable from a "Reports" tab without a second implementation. */
router.get("/:mainExamId/reports/summary", getSummaryReport);
// Class Performance Ranking and Overall Performance re-mount the exact
// same Summary handler (its JSON already carries class_ranking and
// overall_ranking — §51, one computation, never a second query) so
// these can be viewed/downloaded as their own reports without
// duplicating getSummaryReport's SQL.
router.get("/:mainExamId/reports/subject-analysis", getSummaryReport);
router.get("/:mainExamId/reports/class-ranking", getSummaryReport);
router.get("/:mainExamId/reports/overall-performance", getSummaryReport);
router.get("/:mainExamId/reports/timetable", getTimetable);
router.get("/:mainExamId/reports/grade-distribution", getGradeDistributionReport);
router.get("/:mainExamId/reports/marking-progress", getMarkingProgressReport);
router.get("/:mainExamId/reports/subjects/:subjectId/results", getSubjectResultsReport);
router.get("/:mainExamId/reports/subjects/:subjectId/question-analysis", getQuestionAnalysisReport);
router.get("/:mainExamId/reports/subjects/:subjectId/topic-analysis", getTopicAnalysisReport);
router.get("/:mainExamId/reports/classes/:classId/results", getClassResultsReport);
router.get("/:mainExamId/reports/students/:studentId/result", getStudentResultReport);
router.get("/:mainExamId/reports/students/:studentId/schedule", getCandidateScheduleReport);
// Newer reports: absentees / missing marks, class & gender analysis, and
// progress against an earlier examination (?compare=<mainExamId>).
router.get("/:mainExamId/reports/missing-marks", getMissingMarksReport);
router.get("/:mainExamId/reports/class-gender-analysis", getClassGenderReport);
router.get("/:mainExamId/reports/exam-comparison", getExamComparisonReport);
// update 26: analysis reports (optional ?class= / ?classId= and ?compare=)
router.get("/:mainExamId/reports/analysis", getExamInsights);
router.get("/:mainExamId/reports/class-analysis", getExamInsights);
router.get("/:mainExamId/reports/subject-top", getExamInsights);
router.get("/:mainExamId/reports/needs-support", getExamInsights);
router.get("/:mainExamId/reports/score-distribution", getExamInsights);
router.get("/:mainExamId/reports/individual-analysis", getInsightsDetail);

/* ---------------- Excel / PDF export (§29, §31-§33 — Phase 12-13) ----------------
   Same URL shape as the JSON report routes just above, with /excel or
   /pdf appended — each pulls its data from the EXACT SAME handler
   (buildExportHandler → runHandler, see mainExamExports.controller.js)
   so a downloaded file is always consistent with the on-screen report. */
router.get("/:mainExamId/reports/summary/excel", buildExportHandler("summary", "excel"));
router.get("/:mainExamId/reports/summary/pdf", buildExportHandler("summary", "pdf"));
router.get("/:mainExamId/reports/subject-analysis/excel", buildExportHandler("subject-analysis", "excel"));
router.get("/:mainExamId/reports/subject-analysis/pdf", buildExportHandler("subject-analysis", "pdf"));
router.get("/:mainExamId/reports/class-ranking/excel", buildExportHandler("class-ranking", "excel"));
router.get("/:mainExamId/reports/class-ranking/pdf", buildExportHandler("class-ranking", "pdf"));
router.get("/:mainExamId/reports/overall-performance/excel", buildExportHandler("overall-performance", "excel"));
router.get("/:mainExamId/reports/overall-performance/pdf", buildExportHandler("overall-performance", "pdf"));
router.get("/:mainExamId/reports/timetable/excel", buildExportHandler("timetable", "excel"));
router.get("/:mainExamId/reports/timetable/pdf", buildExportHandler("timetable", "pdf"));
router.get("/:mainExamId/reports/grade-distribution/excel", buildExportHandler("grade-distribution", "excel"));
router.get("/:mainExamId/reports/grade-distribution/pdf", buildExportHandler("grade-distribution", "pdf"));
router.get("/:mainExamId/reports/marking-progress/excel", buildExportHandler("marking-progress", "excel"));
router.get("/:mainExamId/reports/marking-progress/pdf", buildExportHandler("marking-progress", "pdf"));
router.get("/:mainExamId/reports/subjects/:subjectId/results/excel", buildExportHandler("subject-results", "excel"));
router.get("/:mainExamId/reports/subjects/:subjectId/results/pdf", buildExportHandler("subject-results", "pdf"));
router.get("/:mainExamId/reports/subjects/:subjectId/question-analysis/excel", buildExportHandler("question-analysis", "excel"));
router.get("/:mainExamId/reports/subjects/:subjectId/question-analysis/pdf", buildExportHandler("question-analysis", "pdf"));
router.get("/:mainExamId/reports/subjects/:subjectId/topic-analysis/excel", buildExportHandler("topic-analysis", "excel"));
router.get("/:mainExamId/reports/subjects/:subjectId/topic-analysis/pdf", buildExportHandler("topic-analysis", "pdf"));
router.get("/:mainExamId/reports/classes/:classId/results/excel", buildExportHandler("class-results", "excel"));
router.get("/:mainExamId/reports/classes/:classId/results/pdf", buildExportHandler("class-results", "pdf"));
router.get("/:mainExamId/reports/students/:studentId/result/excel", buildExportHandler("student-result", "excel"));
router.get("/:mainExamId/reports/students/:studentId/result/pdf", buildExportHandler("student-result", "pdf"));
router.get("/:mainExamId/reports/students/:studentId/schedule/excel", buildExportHandler("candidate-schedule", "excel"));
router.get("/:mainExamId/reports/students/:studentId/schedule/pdf", buildExportHandler("candidate-schedule", "pdf"));
router.get("/:mainExamId/reports/missing-marks/excel", buildExportHandler("missing-marks", "excel"));
router.get("/:mainExamId/reports/missing-marks/pdf", buildExportHandler("missing-marks", "pdf"));
router.get("/:mainExamId/reports/class-gender-analysis/excel", buildExportHandler("class-gender-analysis", "excel"));
router.get("/:mainExamId/reports/class-gender-analysis/pdf", buildExportHandler("class-gender-analysis", "pdf"));
router.get("/:mainExamId/reports/exam-comparison/excel", buildExportHandler("exam-comparison", "excel"));
router.get("/:mainExamId/reports/exam-comparison/pdf", buildExportHandler("exam-comparison", "pdf"));
for (const key of ["analysis", "class-analysis", "subject-top", "needs-support", "score-distribution", "individual-analysis"]) {
  router.get(`/:mainExamId/reports/${key}/excel`, buildExportHandler(key, "excel"));
  router.get(`/:mainExamId/reports/${key}/pdf`, buildExportHandler(key, "pdf"));
}
// several reports in one ZIP (?keys=a,b,c&format=pdf|excel|both)
router.get("/:mainExamId/reports/pack", downloadReportPack);

/* =========================================================================
   ROUTE-LEVEL ERROR HANDLER
========================================================================= */
router.use((err, req, res, next) => {
  console.error("MAIN EXAM ROUTE ERROR:", err);
  res.status(500).json({ success: false, message: err.message || "Server Error" });
});

module.exports = router;
