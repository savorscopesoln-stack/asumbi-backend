/* Phase 15 regression suite. Run with: node tests/run-all.js
   (or `npm test` from backend/, see package.json).

   No live SQL Server is reachable in this environment, so every test
   here runs the real controller/utility code against a mocked
   mssql-pool (tests/helpers/mockPool.js) rather than a live database.
   That verifies logic, query shape, and response behavior faithfully,
   but it is NOT a substitute for running this once against a real
   staging database — see the manual checklist in tests/README.md for
   what still needs that. */
process.env.DOC_PROTECT = process.env.DOC_PROTECT || "0"; // tests read PDF text; production PDFs are encrypted against editing (update 16)
const { summarize } = require("./helpers/tinytest");

require("./mainExamCrud.test.js");
require("./scheduling.test.js");
require("./splitPaperTotals.test.js");
require("./combinedSubjects.test.js");
require("./rankingTies.test.js");
require("./scheduler.test.js");
require("./studentDashboard.test.js");
require("./reportExport.test.js");
require("./docKit.test.js");
require("./documents.test.js");
require("./u19Documents.test.js");
require("./u21RenamedSubjects.test.js");
require("./u22SubjectCodes.test.js");
require("./u23ReportsRegister.test.js");
require("./u24MeritGrades.test.js");
require("./u26ExamInsights.test.js");
require("./u27ProfDocs.test.js");
require("./examReportExtras.test.js");
require("./optionalSubjects.test.js");
require("./downloadAccess.test.js");
require("./reportProfileWhileClosed.test.js");
require("./generalRemarks.test.js");
require("./regression.test.js");
require("./walletLedger.test.js");
require("./walletController.test.js");
require("./financeInvoicing.test.js");
require("./tenantControl.test.js");
require("./institutionProfiles.test.js");
require("./cbeCbetProgress.test.js");
require("./timetable.test.js");
require("./paperExam.test.js");
require("./caMarks.test.js");
require("./sessionToken.test.js");
require("./appKey.test.js");
require("./scoreRound.test.js");
require("./customInvoice.test.js");
require("./aiMarkingLedger.test.js");
require("./aiMarkingFinance.test.js");
require("./aiMarkingSchemaFile.test.js");
require("./aiMarkingTeacher.test.js");
require("./deviceAccess.test.js");
require("./sebConfigFile.test.js");
require("./examAccess.test.js");
require("./offlinePaperGate.test.js");
require("./submitQueue.test.js");
require("./examAutosaveLock.test.js");
require("./examClock.test.js");
require("./resitSchedule.test.js");
require("./assessmentsRoutes.test.js");
require("./registerRoutesAuth.test.js");
require("./staffRoutesAuth.test.js");
require("./remarkRequestOwnership.test.js");
require("./promoteYear.test.js");
require("./mealCardUpdate.test.js");
require("./peopleLists.test.js");
require("./eAssessmentQuestionsGate.test.js");
require("./studentStrict.test.js");
require("./modules.test.js");
require("./combinedResults.test.js");
require("./lmsExamShare.test.js");
require("./catExamShare.test.js"); // update 79
require("./teaching.test.js"); // update 80
require("./eaTeacherOwner.test.js"); // update 81
require("./u83SubmissionsList.test.js");
require("./u84TermFit.test.js"); // update 84: schemes of work fill the term exactly; TTC Term 1-9
require("./u85JointExams.test.js"); // update 85: marketplace ZIP downloads + joint exams (marking schemes as separate documents)
require("./u86Deletes.test.js"); // update 86: delete buttons for everything that can be created
require("./sqlAggregateSubquery.test.js");
require("./admissions.test.js");
// Were outside this list (they passed standalone but never ran with npm test).
require("./lmsDataExport.test.js");
require("./responseCache.test.js");
require("./sebRestriction.test.js");
require("./eAssessmentAttendance.test.js");
require("./assignTeachersBulk.test.js");
require("./assignmentEngine.test.js");
require("./aiMarkingJobs.test.js");
require("./aiMarkingEngine.test.js");
require("./aiMarkingWorker.test.js");
require("./tenantModules.test.js");
require("./tenantPageAccess.test.js");
require("./componentAccess.test.js");
require("./financeAccount.test.js");
require("./loginLookup.test.js");
require("./lmsSchema.test.js");
require("./lmsPermissions.test.js");
require("./lmsSettings.test.js");
require("./lmsFoundation.test.js");
require("./lmsIsolation.test.js");
require("./safeSpreadsheet.test.js");
require("./uploadPreview.test.js");
require("./lmsCourses.test.js");
require("./lmsCourseParts.test.js");
require("./lmsEnrolment.test.js");
require("./lmsCourseCopy.test.js");
require("./lmsApproval.test.js");
require("./lmsMyCourses.test.js");
require("./lmsLessons.test.js");
require("./lmsMedia.test.js");
require("./lmsLessonVersions.test.js");
require("./lmsProgress.test.js");
require("./lmsPrerequisites.test.js");
require("./lmsOutcomes.test.js");
require("./lmsAnnouncements.test.js");
require("./lmsNotifications.test.js");
require("./lmsPlanner.test.js");
require("./lmsDashboard.test.js");
require("./lmsCalendarFeed.test.js");
require("./u31AppDevices.test.js");
require("./u32MyPhoto.test.js");
require("./lmsAssignments.test.js");
require("./lmsSubmissions.test.js");
require("./lmsRubrics.test.js");
require("./lmsRelease.test.js");
require("./lmsExtensions.test.js");
require("./lmsQuizMarking.test.js");
require("./lmsQuestionCsv.test.js");
require("./lmsQuestionBank.test.js");
require("./lmsQuizzes.test.js");
require("./lmsQuizAttempts.test.js");
require("./lmsQuizGrading.test.js");
require("./lmsQuizRules.test.js");
require("./lmsPracticeModes.test.js");
require("./lmsFlashcards.test.js");
require("./lmsResultsAdapter.test.js");
require("./lmsQuizAnalytics.test.js");
require("./lmsGradeCalc.test.js");
require("./lmsGradebook.test.js");
require("./lmsGradebookLinks.test.js");
require("./lmsGradeView.test.js");
require("./lmsGradebookExport.test.js");
require("./lmsGradebookResults.test.js");
require("./lmsCertificates.test.js");
require("./lmsBadges.test.js");
require("./lmsReports.test.js");
require("./lmsReports2.test.js");
require("./lmsDiscussions.test.js");
require("./lmsDiscussionMod.test.js");
require("./lmsDiscussionNotices.test.js");
require("./lmsGroups.test.js");
require("./lmsGroupForums.test.js");
require("./lmsPeerReview.test.js");
require("./lmsPeerReviewLearner.test.js");
require("./lmsHelp.test.js");
require("./lmsAnalytics.test.js");
require("./lmsDashboards.test.js");
require("./lmsModeration.test.js");
require("./lmsPaths.test.js");
require("./lmsGuardian.test.js");
require("./lmsOfflinePacks.test.js");
require("./lmsOfflinePackFiles.test.js");
require("./lmsOfflineSync.test.js");
require("./lmsOfflineDrafts.test.js");
require("./lmsOfflineQuiz.test.js");
require("./lmsOfflineRetention.test.js");
require("./lmsPathLearners.test.js");
require("./lmsCompetency.test.js");
require("./lmsGroupAssignments.test.js");
require("./lmsGroupMarking.test.js");
require("./lmsMarking.test.js");
require("./aiMarkingReview.test.js");
require("./aiReviewHelpers.test.js");
require("./aiMarkingScheme.test.js");
require("./aiMarkingCalibration.test.js");
require("./aiMarkingAnalytics.test.js");
require("./aiMarkingSecurity.test.js");
require("./indexSpecs.test.js");
require("./notificationsArchive.test.js");
require("./examMode.test.js");
require("./offlineSchool.test.js");
require("./u33Market.test.js");
require("./u34Dashboards.test.js");
require("./u35LiveClasses.test.js");
require("./u36DteLibrary.test.js");
require("./u37Pedagogy.test.js");
require("./u38BugHunt.test.js");
require("./u39AskExperiences.test.js");
require("./u40TeacherDocs.test.js");
require("./u41SeniorLibrary.test.js");
require("./u41FinanceAppFix.test.js");
require("./u42RecordRules.test.js");
require("./u43PaymentSafety.test.js");
require("./u44CurriculumAsk.test.js");
require("./u106PrePrimaryLevels.test.js");
require("./u45ApiSpeed.test.js");
require("./u46ApiProxy.test.js");
require("./u47ProfDocsRefs.test.js");
require("./u48LinkAuditReferrals.test.js");
require("./u49SystemSettings.test.js");
require("./u50AllFourImprovements.test.js");
require("./u84ExamIntegrity.test.js"); // exam integrity events, auto-submit limit, admin report
require("./u87AssessmentMode.test.js"); // assessment mode: online / pen-and-paper / blend (setup + settings)
require("./u51Festive.test.js");
require("./u52Tenancy.test.js");
require("./u53MiniSchools.test.js");
require("./u57SharedSchools.test.js");
require("./u58SchoolSignup.test.js");
require("./u60DemoSchools.test.js");
require("./u62DemoDecisions.test.js");
require("./u64SetupImport.test.js");
require("./u66SetupRequiredColumns.test.js");
require("./u67SweepSafeDefaults.test.js");
require("./u68AutoBilling.test.js");
require("./u71Wallet.test.js");
require("./u72SendMoney.test.js");
require("./leaveOverstay.test.js"); // update 88: returned leaves closed; overstay notices
require("./leaveOutside.test.js"); // update 89: students outside — countdown list, SMS reminders, WhatsApp numbers
require("./welfareGate.test.js"); // update 90: pick-up check, visitor log, daily summary, contacts, remind all overdue
require("./parentPortal.test.js"); // update 90: parent portal — phone sign-in, children, fees, results, leave approval, messages, notices
require("./parentPassword.test.js"); // update 92: parents sign in with phone + password (1234 first), office reset
require("./studentCare.test.js"); // update 91: discipline, counselling, sick bay, kitchen allergies, gate early return
require("./libraryStores.test.js"); // update 93: library (QR/ISBN lending, lost books to fees, clearance) + stores, meal cost, assets
require("./idCards.test.js"); // update 95: ID cards (register, QR codes, reprints, cancel) + module licensing tests in modules.test.js
require("./u96PasswordReset.test.js"); // update 96: forgot password with a code (school SMS allowance / Doravo Finance), Finance notification settings, Academics licence
require("./u98IdCardDesign.test.js"); // update 98: ID card security features, background picture, stamp, logo from School settings
require("./u99LibraryResources.test.js"); // update 99: library resources by school type (free shelf for everyone, suggested books, Activity book category)
require("./u100EmergencyLeaveList.test.js"); // emergency leave list: health desk keeps it; only listed students see auto-approved emergency
require("./u101StaffRolesDutyRoster.test.js"); // premade staff templates, teacher-held roles, duty roster + automatic TOD
require("./u102LiveEvents.test.js"); // more premade templates + live event streaming (nominated broadcasters)
require("./u100TeacherDates.test.js");
require("./u101TeacherStructure.test.js");
require("./u102BreaksAndPlatformSms.test.js");

// If any test promise never settles, Node's event loop simply empties and the
// process exits with code 0 and NO summary — a silent false pass. Detect it.
let finished = false;
process.on("exit", (code) => {
  if (!finished && code === 0) {
    console.error("\nFAIL: the run ended before every test settled (a test promise never resolved).");
    process.exitCode = 1;
  }
});

(async () => {
  const ok = await summarize();
  finished = true;
  process.exit(ok ? 0 : 1);
})();
