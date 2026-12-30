const express = require("express");
const { requireRecentAuth, MARKS_WINDOW_S } = require("../utils/sessionToken"); // update 8: confirm it's you before saving marks
const { cacheResponse } = require("../utils/responseCache");
const { getMarkingLeaderboard } = require("../controllers/markingLeaderboard.controller");
const { getMyMarkingOption, listMarkingOptions, setMarkingOption } = require("../controllers/markingOption.controller");
const { getMarkingDeadline, listMarkingDeadlines, setMarkingDeadline } = require("../controllers/markingDeadline.controller");
const { getZeroMarked, pushBackZeroMarked } = require("../controllers/zeroMarkReturn.controller");
const { grantResitBulk } = require("../controllers/resitBulk.controller");
const { recordIntegrityEvent, getIntegrityReport, getRecentIntegrity } = require("../controllers/examIntegrity.controller");
const { getSchoolSebSettings, putSchoolSebSettings } = require("../controllers/sebSchoolSettings.controller");
const { getReportCardOptions, putReportCardSource } = require("../utils/reportCardSource");
const { getReportFormSubjectsAdmin, putReportFormSubjectsAdmin } = require("../utils/reportFormSubjects");
const router = express.Router();

const {
  // update 79: teacher-set assessments (subjects they teach, picked students, counting towards a main exam)
  getTeacherSetup, getTeacherClassStudents, getTeacherAssessmentStudents, setTeacherAssessmentStudents, getCountsOptions, setCountsToExam,
  // core
  createEAssessment, updateEAssessment, getEAssessments, getEAssessmentById,
  addEAssessmentQuestion, getAssessmentQuestions, updateQuestion, deleteQuestion,
  bulkAddQuestions, parseQuestionsDocx,

  // public (no-auth) cover-page preview for the /take-assessment picker
  getPublicAssessmentCovers,

  // cover page (per-exam PDF)
  uploadCoverPage, deleteCoverPage,

  // question images (diagrams/photos)
  uploadQuestionImages, deleteQuestionImage,

  // standalone exam-password login (no portal account session)
  examLogin,
  offlineLaunch,
  identifyStudentForExams,

  // exam session / device lock
  startExamSession, activateExamSession, heartbeatExamSession, endExamSession,
  setDesktopOnly, setMusicPaper, setArtPaper, setWritingAids, setModelSheet, getAccessSettings, setAccessSettings, getStudentsActivation, setStudentsActivation, setSecuritySettings, setSebSettings, uploadSebConfig, deleteSebConfig, getSebInfo, downloadSebConfig, getSecuritySettings, getActivityLog,
  getExamSessions, unlockExamSession, unlockExamSessionsBulk,
  adminSubmitExamSession, adminSubmitExamSessionsBulk, adminStopExamSession, adminStopExamSessionsBulk, getExamSessionActivity,
  getDeviceAccess, allowDevice, revokeDevice, downloadAttendancePdf, examSessionStatus, lockExamSession,
  autosaveExamAnswers, getExamDraft, grantResit, cancelResit, getUnsubmittedSessions,

  // camera violation photos (evidence capture, no longer a lock trigger)
  uploadViolationPhoto, getViolationPhotos, getStudentExamPhotos,

  // student
  submitEAssessment, getStudentResult,

  // admin review / stats
  getPendingAssessments, reviewAssessment, toggleEAssessmentActive, getEAssessmentQuickStats,
  deleteAssessments, deleteAssignments,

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
} = require("../controllers/eAssessment.controller");

const { protect, authorize, requirePage, studentStrict } = require("../middleware/authMiddleware");
const { ownTeacherOr, listColleagues } = require("../utils/eaTeacherOwner"); // update 81
const { runCoverPageUpload } = require("../middleware/coverPageUpload");
const { runQuestionImageUpload } = require("../middleware/questionImageUpload");
const { runQuestionDocUpload } = require("../middleware/questionDocUpload");
const { examLoginConcurrencyGuard } = require("../middleware/examLoginConcurrencyGuard");
const { enforceDesktopOnly } = require("../utils/deviceRestriction");
const { enforceSeb } = require("../utils/sebRestriction");
const { enroll: enrollKiosk } = require("../controllers/kiosk.controller");
// Student exam routes: desktop-only check, then the Safe Exam Browser check.
const enforceExamClient = [enforceDesktopOnly, enforceSeb];
const { activityLogger, preResolveQuestion } = require("../utils/eAssessmentActivityLog");

// Wrap the promise-based multer runners (see photoUpload.js's runPhotoUpload
// for the pattern this follows) so a bad file (wrong type/too large) comes
// back as a normal JSON 400 instead of an unhandled multer error.
const coverPageMiddleware = async (req, res, next) => {
  try { await runCoverPageUpload(req, res); next(); }
  catch (err) { res.status(400).json({ message: err.message || "Upload failed" }); }
};
const questionImageMiddleware = async (req, res, next) => {
  try { await runQuestionImageUpload(req, res); next(); }
  catch (err) { res.status(400).json({ message: err.message || "Upload failed" }); }
};
const questionDocMiddleware = async (req, res, next) => {
  try { await runQuestionDocUpload(req, res); next(); }
  catch (err) { res.status(400).json({ message: err.message || "Upload failed" }); }
};

/* =========================================================================
   ACTIVITY LOG — records who did what, when, for every student / teacher /
   admin action in this module (see utils/eAssessmentActivityLog.js for the
   route→action table). Mounted once, first, so it sees every response.
   preResolveQuestion captures a question's exam before a delete removes it.
========================================================================= */
router.use(activityLogger);
router.param("questionId", preResolveQuestion);

/* =========================================================================
   HEALTH CHECK
========================================================================= */
router.get("/health", (req, res) => {
  res.json({ success: true, message: "E-Assessment API Running", timestamp: new Date() });
});

/* =========================================================================
   STANDALONE EXAM LOGIN — deliberately NOT behind `protect`.
   Lets a student reach /take-assessment/:id without ever going through
   the normal student-portal login, using their username + the exam
   password set on this specific assessment (see AdminEAssessments →
   Create/Edit Assessment → "Exam Password").
========================================================================= */
router.post("/exam-login", examLoginConcurrencyGuard, examLogin);

/* =========================================================================
   SUPPORT DATA
========================================================================= */
router.get("/classes", protect, getClasses);
router.get("/subjects", protect, getSubjects);
router.get("/teachers", protect, requirePage("E-Assessments"), getTeachers);

/* =========================================================================
   ADMIN — ASSESSMENT MANAGEMENT
========================================================================= */
router.post("/admin/assign-teacher", protect, requirePage("E-Assessments"), assignTeacher);
router.post("/admin/assign-teachers-bulk", protect, requirePage("E-Assessments"), assignTeachersBulk);
router.get("/admin/assigned-teachers", protect, requirePage("E-Assessments"), getAssignedTeachers);
// update 83: the e-assessment markers list is its own; this copies Who teaches what into it once (then editable)
router.post("/admin/markers/copy-teaching", protect, requirePage("E-Assessments"), copyMarkersFromTeaching);
router.get("/admin/pending", protect, requirePage("E-Assessments"), getPendingAssessments);
router.put("/admin/:id/review", protect, requirePage("E-Assessments"), reviewAssessment);
router.put("/admin/:id/counts-to-exam", protect, requirePage("E-Assessments"), setCountsToExam); // update 79
router.put("/admin/:id/toggle-active", protect, ownTeacherOr("E-Assessments", { start: true }), toggleEAssessmentActive); // update 81: also the teacher who set it (Start needs approval)
router.get("/admin/activity-log", protect, requirePage("E-Assessments"), getActivityLog);
router.put("/admin/:id/desktop-only", protect, ownTeacherOr("E-Assessments"), setDesktopOnly);
// Music paper switch: admin roles AND the teacher who owns the paper (gate is inside the handler).
router.put("/:id/music-paper", protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2", "module_admin"), setMusicPaper);
// Art & Craft paper switch: same roles and gate as the music-paper switch.
router.put("/:id/art-paper", protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2", "module_admin"), setArtPaper);
router.put("/:id/writing-aids", protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2", "module_admin"), setWritingAids);
router.get("/admin/:id/access", protect, ownTeacherOr("E-Assessments"), getAccessSettings);
router.put("/admin/:id/access", protect, ownTeacherOr("E-Assessments", { classOnly: true }), setAccessSettings);
router.get("/admin/students-activation", protect, requirePage("E-Assessments"), getStudentsActivation);
router.put("/admin/students-activation/status", protect, requirePage("E-Assessments"), setStudentsActivation);
router.put("/admin/:id/security", protect, ownTeacherOr("E-Assessments"), setSecuritySettings);
router.get("/admin/report-card-release-status", protect, requirePage("E-Assessments"), getReportCardReleaseStatus);
router.put("/admin/report-card-release", protect, requirePage("E-Assessments"), releaseReportCardMarks);
router.get("/admin/report-card-options", protect, requirePage("E-Assessments"), getReportCardOptions);
router.put("/admin/report-card-source", protect, requirePage("E-Assessments"), putReportCardSource);
// Subjects shown on the report form + which of them are optional (excluded from the average)
router.get("/admin/report-form-subjects", protect, requirePage("E-Assessments"), getReportFormSubjectsAdmin);
router.put("/admin/report-form-subjects", protect, requirePage("E-Assessments"), putReportFormSubjectsAdmin);
// School Safe Exam Browser settings (every generated .seb file). Before the /admin/:id routes.
router.get("/admin/seb-settings", protect, requirePage("E-Assessments"), getSchoolSebSettings);
router.put("/admin/seb-settings", protect, requirePage("E-Assessments"), putSchoolSebSettings);
router.put("/admin/:id/seb", protect, ownTeacherOr("E-Assessments"), setSebSettings);
router.put("/admin/:id/seb-config", protect, ownTeacherOr("E-Assessments"), uploadSebConfig);
router.delete("/admin/:id/seb-config", protect, ownTeacherOr("E-Assessments"), deleteSebConfig);
router.get("/admin/device-access", protect, requirePage("E-Assessments"), getDeviceAccess);
router.put("/admin/device-access/:id/allow", protect, requirePage("E-Assessments"), allowDevice);
router.put("/admin/device-access/:id/revoke", protect, requirePage("E-Assessments"), revokeDevice);
router.get("/admin/:id/quick-stats", protect, ownTeacherOr("E-Assessments"), getEAssessmentQuickStats);
router.get("/admin/:id/attendance-pdf", protect, ownTeacherOr("E-Assessments"), downloadAttendancePdf);
router.delete("/admin/delete-assessments", protect, ownTeacherOr("E-Assessments", { delete: true }), deleteAssessments);
router.delete("/admin/delete-assignments", protect, requirePage("E-Assessments"), deleteAssignments);

/* =========================================================================
   ADMIN — SUBMISSIONS / ASSIGNMENT
========================================================================= */
router.get("/submissions", protect, requirePage("E-Assessments"), getAllSubmissions);
// Manual split marking: choose which teacher marks which questions of one assessment.
const { getSplit, saveSplit, clearSplitRules } = require("../controllers/questionSplit.controller");
router.get("/admin/assessments/:id/split", protect, requirePage("E-Assessments"), getSplit);
router.post("/admin/assessments/:id/split", protect, requirePage("E-Assessments"), saveSplit);
router.delete("/admin/assessments/:id/split", protect, requirePage("E-Assessments"), clearSplitRules);
router.post("/admin/assign-submission", protect, requirePage("E-Assessments"), assignSubmission);
router.post("/admin/bulk-assign-submissions", protect, requirePage("E-Assessments"), bulkAssignSubmissions);
router.post("/admin/smart-distribute", protect, requirePage("E-Assessments"), smartDistribute);
router.post("/admin/retrieve-submissions", protect, requirePage("E-Assessments"), retrieveSubmissions);
router.post("/admin/allocate-submissions", protect, requirePage("E-Assessments"), allocateSubmissions);
router.get("/admin/assignment-batches", protect, requirePage("E-Assessments"), getAssignmentBatches);
router.post("/admin/assignment-batches/:id/undo", protect, requirePage("E-Assessments"), undoAssignmentBatch);

/* =========================================================================
   ADMIN — REMARK REQUESTS
========================================================================= */
// Marking leaderboard: visible to every teacher as well as admins (everyone sees the same race)
router.get("/marking-leaderboard", protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2"), getMarkingLeaderboard);
// Marking option 1 / 2 per teacher (option 1 is the default)
router.get("/marking-option", protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2"), getMyMarkingOption);
router.get("/admin/marking-options", protect, requirePage("E-Assessments"), listMarkingOptions);
router.put("/admin/marking-options/:teacherId", protect, requirePage("E-Assessments"), setMarkingOption);
router.put("/admin/marking-options", protect, requirePage("E-Assessments"), setMarkingOption);
// Marking deadline per assessment: admin sets it (Marking tab), teachers see a countdown while marking
router.get("/marking-deadline/:assessmentId", protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2"), getMarkingDeadline);
router.get("/admin/marking-deadlines", protect, requirePage("E-Assessments"), listMarkingDeadlines);
router.put("/admin/marking-deadlines", protect, requirePage("E-Assessments"), setMarkingDeadline);
// Suggested remarks: answers marked 0, grouped by the teacher who marked them, pushable back to that teacher
router.get("/admin/zero-marked", protect, requirePage("E-Assessments"), getZeroMarked);
router.post("/admin/zero-marked/push-back", protect, requirePage("E-Assessments"), pushBackZeroMarked);
router.get("/admin/remark-requests", protect, requirePage("E-Assessments"), getRemarkRequests);
router.put("/admin/remark-requests/:id/review", protect, requirePage("E-Assessments"), reviewRemarkRequest);

/* =========================================================================
   ADMIN — RELEASE MARKS
========================================================================= */
router.get("/admin/released-marks", protect, requirePage("E-Assessments"), getReleasedMarks);
router.get("/admin/marks-table", protect, requirePage("E-Assessments"), getMarksTable);
router.put("/admin/recall-marks", protect, requirePage("E-Assessments"), recallMarks);
router.get("/admin/past-exams", protect, requirePage("E-Assessments"), getPastExams);
router.get("/admin/past-exams/:id", protect, requirePage("E-Assessments"), getPastExamFolder);
router.put("/admin/past-exams/:id/archive", protect, requirePage("E-Assessments"), archivePastExam);
router.put("/admin/past-exams/:id/restore", protect, requirePage("E-Assessments"), restorePastExam);
router.put("/admin/release-marks", protect, requirePage("E-Assessments"), releaseMarks);
router.put("/admin/bulk-release-marks", protect, requirePage("E-Assessments"), bulkReleaseMarks);

/* =========================================================================
   GRADING SYSTEM
   GET is deliberately just `protect` (any logged-in role) — the
   student, teacher and admin report screens all need to render a
   grade from this, not just the admin who configures it. Only the
   PUT (Admin → E-Assessments → Grading System tab) is gated by
   requirePage("E-Assessments").
========================================================================= */
router.get("/grading-system", protect, cacheResponse({ ttl: 60, shared: true }), getGradingSystem);
router.put("/admin/grading-system", protect, requirePage("E-Assessments"), updateGradingSystem);

/* =========================================================================
   ADMIN — EXAM SESSION / DEVICE-LOCK MANAGEMENT
========================================================================= */
router.get("/admin/exam-sessions", protect, requirePage("E-Assessments"), getExamSessions);
router.get("/admin/exam-sessions/unsubmitted", protect, requirePage("E-Assessments"), getUnsubmittedSessions);
router.put("/admin/exam-sessions/unlock-bulk", protect, requirePage("E-Assessments"), unlockExamSessionsBulk);
router.put("/admin/exam-sessions/:id/unlock", protect, requirePage("E-Assessments"), unlockExamSession);
// Live control: watch, stop (pause) or submit one student's exam — or many — at any moment
router.get("/admin/exam-sessions/:id/activity", protect, requirePage("E-Assessments"), getExamSessionActivity);
router.put("/admin/exam-sessions/stop-bulk", protect, requirePage("E-Assessments"), adminStopExamSessionsBulk);
router.put("/admin/exam-sessions/:id/stop", protect, requirePage("E-Assessments"), adminStopExamSession);
router.post("/admin/exam-sessions/submit-bulk", protect, requirePage("E-Assessments"), adminSubmitExamSessionsBulk);
router.post("/admin/exam-sessions/:id/submit", protect, requirePage("E-Assessments"), adminSubmitExamSession);
router.post("/admin/resit", protect, requirePage("E-Assessments"), grantResit);
router.post("/admin/resit/bulk", protect, requirePage("E-Assessments"), grantResitBulk);
router.post("/admin/resit/cancel", protect, requirePage("E-Assessments"), cancelResit);

/* =========================================================================
   STUDENT
========================================================================= */
router.post("/submit", protect, studentStrict, enforceExamClient, submitEAssessment);
router.get("/results/:assessmentId", protect, studentStrict, getStudentResult);

/* exam session lifecycle (single-device token binding) */
router.post("/:id/start-exam", protect, studentStrict, enforceExamClient, startExamSession);
router.post("/:id/autosave", protect, studentStrict, enforceExamClient, autosaveExamAnswers);
router.get("/:id/draft", protect, studentStrict, enforceExamClient, getExamDraft);
router.get("/:id/security-settings", protect, studentStrict, getSecuritySettings);
router.post("/exam-session/activate", protect, studentStrict, enforceExamClient, activateExamSession);
router.post("/exam-session/heartbeat", protect, studentStrict, enforceExamClient, heartbeatExamSession);
router.post("/exam-session/status", protect, studentStrict, examSessionStatus);
router.post("/exam-session/lock", protect, studentStrict, lockExamSession);
router.post("/exam-session/end", protect, studentStrict, endExamSession);

/* exam integrity (anti-cheat reporting): the student device records every
   suspicious action against its exam session; at the assessment's limit the
   server answers action:"submit" and the page submits at once. Admins read
   per-student tallies + timelines, and the school-wide recent flags. */
router.post("/exam-session/integrity", protect, studentStrict, enforceExamClient, recordIntegrityEvent);
router.get("/admin/integrity-recent", protect, requirePage("E-Assessments"), getRecentIntegrity);
router.get("/admin/:id/integrity", protect, requirePage("E-Assessments"), getIntegrityReport);

/* camera violation photos — student uploads (fire-and-forget, evidence
   only, never a lock trigger), admin reviews per session */
router.post("/violation-photo", protect, studentStrict, uploadViolationPhoto);
router.get("/admin/exam-sessions/:sessionId/violation-photos", protect, requirePage("E-Assessments"), getViolationPhotos);
router.get("/admin/student-photos/:eAssessmentId/:studentId", protect, requirePage("E-Assessments"), getStudentExamPhotos);

/* =========================================================================
   TEACHER / MARKING
========================================================================= */
router.get("/submissions/:assessmentId", protect, authorize("teacher"), getAssessmentSubmissions);
router.get("/marking/next", protect, authorize("teacher"), getNextSubmissionForMarking);
router.get("/marking/all/:id", protect, authorize("teacher"), getAllSubmissionsForMarking);
router.get("/marking/submission/:id", protect, authorize("teacher"), getSubmissionForMarking);
router.get("/marking/:id", protect, authorize("teacher"), getSubmissionForMarking);
router.post("/save-marking", protect, authorize("teacher"), requireRecentAuth("marks", { within: MARKS_WINDOW_S }), saveMarking);
router.post("/save-marking/bulk", protect, authorize("teacher"), requireRecentAuth("marks", { within: MARKS_WINDOW_S }), saveMarkingBulk);

// Marking-session cache — draft autosave so marking survives a refresh,
// a closed tab, or continuing on a different device (see the controller
// for details). Never touches e_assessment_answers.
router.get("/marking-session/:id", protect, authorize("teacher"), getMarkingSession);
router.put("/marking-session/:id", protect, authorize("teacher"), saveMarkingSession);
router.delete("/marking-session/:id", protect, authorize("teacher"), clearMarkingSession);

/* student requests a remark on their own submission */
// Teachers use this from the Submissions screen (the only UI for it); scoped to their allocated papers in the controller.
router.post("/submissions/:id/request-remark", protect, authorize("student", "teacher"), requestRemark);

/* =========================================================================
   CORE ASSESSMENT ROUTES
========================================================================= */
// No `protect` — a student hits this before they've logged in at all
// (see the /take-assessment picker's pre-login cover banner). Must
// stay above the "/:id" route below so "/public/covers" isn't parsed
// as an :id.
router.get("/public/covers", getPublicAssessmentCovers);
router.post("/public/:id/kiosk-enroll", enrollKiosk);
router.get("/public/:id/seb-info", getSebInfo);
router.get("/public/:id/seb-config", downloadSebConfig);

// Step 1 of the picker. Built for a whole school behind ONE public IP (400+
// students): the limit is per username (stops guessing/hammering one account),
// plus a very high per-IP ceiling that only a flood would reach.
const identifyHits = new Map();
const hit = (key, max, windowMs, now) => {
  const rec = identifyHits.get(key) || { n: 0, reset: now + windowMs };
  if (now > rec.reset) { rec.n = 0; rec.reset = now + windowMs; }
  rec.n += 1;
  identifyHits.set(key, rec);
  return rec.n > max;
};
const identifyLimiter = (req, res, next) => {
  const now = Date.now();
  const u = String(req.body?.username || "").trim().toLowerCase().slice(0, 60);
  if (identifyHits.size > 20000) { for (const [k, v] of identifyHits) if (now > v.reset) identifyHits.delete(k); }
  const tooMany = hit(`u:${u}`, 40, 10 * 60 * 1000, now) || hit(`ip:${req.ip || "x"}`, 6000, 10 * 60 * 1000, now);
  if (tooMany) return res.status(429).json({ success: false, message: "Too many attempts. Please wait a minute and try again." });
  next();
};
router.post("/public/identify", identifyLimiter, identifyStudentForExams);
// Offline paper one-click start: no exam password (typed offline), no SEB check (nothing is sat online here).
router.post("/public/offline-launch", identifyLimiter, offlineLaunch);
router.get("/public/:id/seb-info", getSebInfo);
router.get("/public/:id/seb-config", downloadSebConfig);

/* update 79: teacher-set assessments — keep above /:id */
router.get("/teacher/setup", protect, authorize("teacher"), getTeacherSetup);
// update 81: colleagues a teacher can add as question setters (names only)
router.get("/teacher/colleagues", protect, authorize("teacher"), async (req, res) => {
  try { res.json({ success: true, teachers: await listColleagues(req.pool, req.user.id) }); }
  catch (err) { console.error("TEACHER COLLEAGUES ERROR:", err.message); res.status(500).json({ success: false, teachers: [], message: "The teachers did not load." }); }
});
router.get("/teacher/class-students", protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2", "module_admin"), getTeacherClassStudents);
router.get("/teacher/:id/students", protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2", "module_admin"), getTeacherAssessmentStudents);
router.put("/teacher/:id/students", protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2", "module_admin"), setTeacherAssessmentStudents);
router.get("/counts-options", protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2", "module_admin"), getCountsOptions);
router.put("/:id/counts-to-exam", protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2", "module_admin"), setCountsToExam);
router.get("/", protect, getEAssessments);
router.post("/", protect, authorize("teacher"), createEAssessment);
router.put("/:id", protect, authorize("teacher"), updateEAssessment);
/* =========================================================================
   QUESTION MANAGEMENT
   Every route below is also reachable by admin/sub_admin/sub_admin_2 (and
   module_admin, via the admin bypass in authorize()) on ANY assessment —
   not just teacher-owned ones — see canManageAssessmentQuestions() in
   eAssessment.controller.js, which every one of these already calls
   internally. The route-level authorize() list has to include the
   sub-admin tiers explicitly (only "admin"/"module_admin" bypass
   automatically); leaving it as authorize("teacher") alone, as it
   originally was, rejected admin/sub_admin requests before that inner
   check ever ran — this is what /admin-e-assessments/:id/questions
   (App.jsx) is supposed to reach.
========================================================================= */
router.post("/:id/questions", protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2"), addEAssessmentQuestion);
router.get("/:id/questions", protect, enforceExamClient, getAssessmentQuestions);
router.put("/questions/:questionId/model-sheet", protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2", "module_admin"), setModelSheet);
router.put("/questions/:questionId", protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2"), updateQuestion);
router.delete("/questions/:questionId", protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2"), deleteQuestion);

/* =========================================================================
   COVER PAGE — per-exam PDF, shown to students before they start
========================================================================= */
router.post("/:id/cover-page", protect, authorize("teacher"), coverPageMiddleware, uploadCoverPage);
router.delete("/:id/cover-page", protect, authorize("teacher"), deleteCoverPage);

/* =========================================================================
   QUESTIONS FROM A WORD DOCUMENT — parse-then-review-then-bulk-save
========================================================================= */
router.post("/:id/questions/import-docx", protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2"), questionDocMiddleware, parseQuestionsDocx);
router.post("/:id/questions/bulk", protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2"), bulkAddQuestions);

/* =========================================================================
   QUESTION IMAGES — diagrams/photos attached to a single question
========================================================================= */
router.post("/questions/:questionId/images", protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2"), questionImageMiddleware, uploadQuestionImages);
router.delete("/questions/:questionId/images/:imageId", protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2"), deleteQuestionImage);

/* =========================================================================
   IMPORTANT: keep /:id LAST — it will otherwise swallow the named routes above
========================================================================= */
router.get("/:id", protect, enforceExamClient, getEAssessmentById);

/* =========================================================================
   ROUTE-LEVEL ERROR HANDLER
========================================================================= */
router.use((err, req, res, next) => {
  console.error("E-ASSESSMENT ROUTE ERROR:", err);
  res.status(500).json({ success: false, message: err.message || "Server Error" });
});

module.exports = router;