/* Paper-and-pen main exams (utils/paperExam.js, routes/paperMarks.js) and the timetable's
   links to the school data (subject initials from the Subjects table, teacher classes and
   subjects from teaching assignments). */
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool, makeReq, makeRes } = require("./helpers/mockPool");
const P = require("../utils/paperExam");
const paperMarks = require("../routes/paperMarks");
const tt = require("../routes/timetable");
const eAssessmentController = require("../controllers/eAssessment.controller");
const { getMyTimetable } = require("../controllers/mainExamStudent.controller");

suite("paperExam.test.js");

const handler = (method, path) => {
  const layer = paperMarks.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle;
};
const res2 = () => { const r = makeRes(); r.set = () => r; return r; };

/* ---------------- helpers ---------------- */
test("marks due: the last day stays open until 23:59:59 and closes after it", () => {
  const due = new Date(Date.UTC(2026, 11, 10)); // stored date only
  assert.strictEqual(P.marksDuePassed(due, new Date(Date.UTC(2026, 11, 10, 23, 59, 0))), false);
  assert.strictEqual(P.marksDuePassed(due, new Date(Date.UTC(2026, 11, 11, 0, 0, 1))), true);
  assert.strictEqual(P.marksDuePassed(null), false);
});

test("cleanScore: blank is no mark, numbers round to 2 places, out of range and text are refused", () => {
  assert.strictEqual(P.cleanScore("", 50), null);
  assert.strictEqual(P.cleanScore(null, 50), null);
  assert.strictEqual(P.cleanScore("12.345", 50), 12.35);
  assert.strictEqual(P.cleanScore(0, 50), 0);
  assert.throws(() => P.cleanScore(-1, 50));
  assert.throws(() => P.cleanScore(51, 50));
  assert.throws(() => P.cleanScore("abc", 50));
});

test("classesForPaper: only the classes where the teacher teaches that subject (and the paper's class, if set)", () => {
  const a = [
    { subject: "Mathematics", class_id: 2, className: "Form 2" },
    { subject: "mathematics ", class_id: 1, className: "Form 1" },
    { subject: "English", class_id: 3, className: "Form 3" },
  ];
  assert.deepStrictEqual(P.classesForPaper({ subject: "Mathematics" }, a).map((c) => c.className), ["Form 1", "Form 2"]);
  assert.deepStrictEqual(P.classesForPaper({ subject: "Mathematics", class_id: 2 }, a).map((c) => c.classId), [2]);
  assert.deepStrictEqual(P.classesForPaper({ subject: "Biology" }, a), []);
});

test("delivery change: online to paper is allowed (online papers stay online); back to online is refused once marks exist or without credits", async () => {
  const online = makeMockPool([["FROM exam_subject_sessions ess LEFT JOIN e_assessments ea", () => [{ subject: "Maths", paper_label: null, delivery: null, subs: 0 }]]]).pool;
  assert.strictEqual(await P.checkDeliveryChange(online, 1, "online", "paper"), null);
  const marked = makeMockPool([["FROM exam_subject_sessions ess LEFT JOIN e_assessments ea", () => [{ subject: "Maths", paper_label: "Paper 1", delivery: "paper", subs: 3 }]]]).pool;
  assert.match(await P.checkDeliveryChange(marked, 1, "paper", "online"), /Maths · Paper 1/);
  const ent = (n) => ["FROM student_exam_entitlements WHERE main_examination_id = @id", () => [{ n }]];
  const empty = (n) => makeMockPool([["FROM exam_subject_sessions ess LEFT JOIN e_assessments ea", () => [{ subject: "Maths", delivery: "paper", subs: 0 }]], ent(n)]).pool;
  assert.strictEqual(await P.checkDeliveryChange(empty(40), 1, "paper", "online"), null);
  assert.match(await P.checkDeliveryChange(empty(0), 1, "paper", "online"), /without exam credits/);
  assert.strictEqual(await P.checkDeliveryChange(empty(0), 1, "paper", "paper"), null);
});

test("exam credits: off by default for paper and pen, always on for online, on for paper only when reserve_credits is set", () => {
  assert.strictEqual(P.usesCredits({ delivery_mode: "online" }), true);
  assert.strictEqual(P.usesCredits({}), true);
  assert.strictEqual(P.usesCredits({ delivery_mode: "paper" }), false);
  assert.strictEqual(P.usesCredits({ delivery_mode: "paper", reserve_credits: false }), false);
  assert.strictEqual(P.usesCredits({ delivery_mode: "paper", reserve_credits: true }), true);
  assert.strictEqual(P.isPaperSession({ delivery_mode: "paper" }, { e_assessment_id: null }), true);
  assert.strictEqual(P.isPaperSession({ delivery_mode: "paper" }, { e_assessment_id: 5, assessment_delivery: "paper" }), true);
  assert.strictEqual(P.isPaperSession({ delivery_mode: "paper" }, { e_assessment_id: 6, assessment_delivery: null }), false);
  assert.strictEqual(P.isPaperSession({ delivery_mode: "online" }, { e_assessment_id: null }), false);
});

test("creating a paper-and-pen exam without credits touches no wallet (guard skipped, nothing reserved)", async () => {
  const { requireFundableExamination } = require("../middleware/examWalletGuard");
  const { createMainExamination } = require("../controllers/mainExam.controller");
  const { pool, log } = makeMockPool([
    ["INSERT INTO main_examinations", () => [{ id: 77 }]],
  ]);
  const req = makeReq({ pool, body: { name: "End term", delivery_mode: "paper" }, user: { id: 1, role: "admin" } });
  let nexted = false;
  await requireFundableExamination(req, makeRes(), () => { nexted = true; });
  assert.strictEqual(nexted, true);
  assert.strictEqual(req.examFunding, null);
  const res = makeRes();
  await createMainExamination(req, res);
  assert.ok(res.statusCode === 200 || res.statusCode === 201, `status ${res.statusCode}`);
  assert.ok(!log.some((l) => /wallet|entitlement/i.test(l.sql)), "no wallet / entitlement query");
  assert.ok(!log.some((l) => /DELETE FROM main_examinations/.test(l.sql)), "the exam is kept");
  const audit = log.find((l) => l.inputs && Object.values(l.inputs).some((v) => typeof v === "string" && v.includes('"credits"')));
  if (audit) assert.ok(Object.values(audit.inputs).some((v) => typeof v === "string" && v.includes('"credits":false')));
});

test("a paper of a paper-and-pen exam can use an online assessment while no marks are typed (its empty paper record is removed)", async () => {
  const { attachAssessment } = require("../controllers/examSubjectSession.controller");
  const mk = (subs) => makeMockPool([
    ["SELECT * FROM main_examinations WHERE id = @id", () => [{ id: 4, delivery_mode: "paper", status: "draft" }]],
    ["FROM exam_subject_sessions ess LEFT JOIN e_assessments ea ON ea.id = ess.e_assessment_id WHERE ess.id = @id", () => [{ id: 9, status: "draft", e_assessment_id: 50, assessment_delivery: "paper", subs }]],
    ["SELECT delivery FROM e_assessments WHERE id = @id", () => [{ delivery: null }]],
    ["SELECT id, status, title FROM e_assessments", () => [{ id: 61, status: "approved", title: "Maths online" }]],
    ["UPDATE exam_subject_sessions SET e_assessment_id = @eAssessmentId", () => [{ id: 9 }]],
    ["DELETE FROM e_assessments OUTPUT DELETED.id", () => [{ id: 50 }]],
  ]);
  const ok = mk(0);
  const res = makeRes();
  await attachAssessment(makeReq({ pool: ok.pool, params: { mainExamId: "4", id: "9" }, body: { e_assessment_id: 61 }, user: { id: 1, role: "admin" } }), res);
  assert.strictEqual(res.statusCode, 200);
  const del = ok.log.find((l) => l.matched === "DELETE FROM e_assessments OUTPUT DELETED.id");
  assert.ok(del && del.inputs.aid === 50, "the empty paper record is removed");

  const typed = mk(12);
  const res2_ = makeRes();
  await attachAssessment(makeReq({ pool: typed.pool, params: { mainExamId: "4", id: "9" }, body: { e_assessment_id: 61 }, user: { id: 1, role: "admin" } }), res2_);
  assert.strictEqual(res2_.statusCode, 409);
  assert.ok(!typed.log.some((l) => l.matched === "UPDATE exam_subject_sessions SET e_assessment_id = @eAssessmentId"), "nothing changed");
});

test("an online paper of a paper-and-pen exam goes back to paper and pen until students submit", async () => {
  const { usePaperForSubject } = require("../controllers/examSubjectSession.controller");
  const mk = (subs, status = "scheduled") => makeMockPool([
    ["SELECT * FROM main_examinations WHERE id = @id", () => [{ id: 4, delivery_mode: "paper", status: "draft" }]],
    ["FROM exam_subject_sessions ess LEFT JOIN e_assessments ea ON ea.id = ess.e_assessment_id WHERE ess.id = @id", () => [{ id: 9, status, e_assessment_id: 61, assessment_delivery: null, subs }]],
  ]);
  const ok = mk(0);
  const res = makeRes();
  await usePaperForSubject(makeReq({ pool: ok.pool, params: { mainExamId: "4", id: "9" }, user: { id: 1, role: "admin" } }), res);
  assert.strictEqual(res.statusCode, 200);
  assert.ok(ok.log.some((l) => /UPDATE exam_subject_sessions SET e_assessment_id = NULL/.test(l.sql)));
  for (const [subs, status] of [[3, "scheduled"], [0, "active"]]) {
    const no = mk(subs, status);
    const r = makeRes();
    await usePaperForSubject(makeReq({ pool: no.pool, params: { mainExamId: "4", id: "9" }, user: { id: 1, role: "admin" } }), r);
    assert.strictEqual(r.statusCode, 409);
    assert.ok(!no.log.some((l) => /SET e_assessment_id = NULL/.test(l.sql)));
  }
});

test("paper marks: a paper that uses an online assessment is not offered for marks entry", async () => {
  const { pool } = makeMockPool([
    ["FROM exam_subject_sessions ess JOIN main_examinations me ON me.id = ess.main_examination_id LEFT JOIN e_assessments ea", () => [{ id: 9, subject: "Maths", delivery_mode: "paper", e_assessment_id: 61, assessment_delivery: null, main_examination_id: 4 }]],
  ]);
  const res = res2();
  await handler("get", "/papers/:sessionId/classes/:classId")(makeReq({ pool, params: { sessionId: "9", classId: "2" }, user: { id: 1, role: "admin" } }), res);
  assert.strictEqual(res.statusCode, 409);
});

/* ---------------- PUT /papers/:sessionId/classes/:classId ---------------- */
// update 70: a teacher works only on the papers and classes the office made them the marker of
// (exam_paper_markers), and only while the office has asked for marks (marks_requested_at).
function paperPool({ due = null, teaches = true, requested = true, existing = [] } = {}) {
  return makeMockPool([
    ["FROM exam_subject_sessions ess JOIN main_examinations me ON me.id = ess.main_examination_id LEFT JOIN e_assessments ea", () => [{
      id: 7, main_examination_id: 3, subject: "Mathematics", paper_label: "Paper 1", class_id: null, max_marks: 50,
      e_assessment_id: 90, marks_due: due, exam_name: "End term", exam_status: "scheduled", delivery_mode: "paper", assessment_delivery: "paper",
      marks_requested_at: requested ? new Date(Date.UTC(2026, 10, 1)) : null,
    }]],
    ["FROM exam_paper_markers m", (i) => (teaches && (i.t == null || i.t === 11) ? [{ sessionId: 7, classId: 4, className: "Form 2", teacherId: 11, teacherName: "T" }] : [])],
    ["FROM TeacherSubjects ts", () => [{ teacher_id: 11, class_id: 4, subject: "Mathematics", className: "Form 2" }]],
    ["FROM Students st", () => [{ id: 101, name: "A", admissionNo: "1" }, { id: 102, name: "B", admissionNo: "2" }, { id: 103, name: "C", admissionNo: "3" }]],
    ["SELECT id, student_id, score, status FROM e_assessment_submissions WHERE e_assessment_id = @aid", () => existing],
  ]);
}
const put = (pool, user, marks) => {
  const res = res2();
  return handler("put", "/papers/:sessionId/classes/:classId")(makeReq({ pool, user, params: { sessionId: "7", classId: "4" }, body: { marks } }), res).then(() => res);
};
const teacher = { id: 11, role: "teacher" };

test("paper marks: a teacher saves marks for their own class; new marks are inserted as 'marked' with who entered them", async () => {
  const { pool, log } = paperPool();
  const res = await put(pool, teacher, [{ studentId: 101, score: 40 }, { studentId: 102, score: "" }]);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.saved, 1);
  const ins = log.find((l) => /INSERT INTO e_assessment_submissions/.test(l.sql));
  assert.ok(ins && /'marked'/.test(ins.sql));
  assert.strictEqual(ins.inputs.by, 11);
  assert.strictEqual(ins.inputs.score, 40);
});

test("paper marks: a teacher who is not the marker of that paper and class is refused (403), even if they teach it", async () => {
  const { pool, log } = paperPool({ teaches: false });
  const res = await put(pool, teacher, [{ studentId: 101, score: 40 }]);
  assert.strictEqual(res.statusCode, 403);
  assert.ok(/not the marker/.test(res.body.message));
  assert.ok(!log.some((l) => /INSERT INTO e_assessment_submissions/.test(l.sql)));
  const other = await put(paperPool().pool, { id: 12, role: "teacher" }, [{ studentId: 101, score: 40 }]);
  assert.strictEqual(other.statusCode, 403, "another teacher");
});

test("update 70: before the office presses Request marks (or after it stops it) the marker is refused (403); an admin is not", async () => {
  const t = await put(paperPool({ requested: false }).pool, teacher, [{ studentId: 101, score: 40 }]);
  assert.strictEqual(t.statusCode, 403);
  assert.ok(/not asked for marks/.test(t.body.message));
  const a = await put(paperPool({ requested: false }).pool, { id: 1, role: "admin" }, [{ studentId: 101, score: 40 }]);
  assert.strictEqual(a.statusCode, 200);
});

test("paper marks: out-of-range marks and students outside the class list are refused (400), nothing saved", async () => {
  const { pool, log } = paperPool();
  const res = await put(pool, teacher, [{ studentId: 101, score: 60 }, { studentId: 999, score: 10 }]);
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(res.body.errors.length, 2);
  assert.ok(!log.some((l) => /INSERT INTO e_assessment_submissions|UPDATE e_assessment_submissions/.test(l.sql)));
});

test("paper marks: after the last day a teacher cannot save (409) but an admin can", async () => {
  const past = new Date(Date.UTC(2020, 0, 1));
  const t = await put(paperPool({ due: past }).pool, teacher, [{ studentId: 101, score: 40 }]);
  assert.strictEqual(t.statusCode, 409);
  const a = await put(paperPool({ due: past }).pool, { id: 1, role: "admin" }, [{ studentId: 101, score: 40 }]);
  assert.strictEqual(a.statusCode, 200);
  assert.strictEqual(a.body.saved, 1);
});

test("paper marks: released marks are locked, a cleared mark is removed, a changed mark is updated", async () => {
  const { pool, log } = paperPool({ existing: [
    { id: 1, student_id: 101, score: 30, status: "released" },
    { id: 2, student_id: 102, score: 20, status: "marked" },
    { id: 3, student_id: 103, score: 10, status: "marked" },
  ] });
  const res = await put(pool, teacher, [{ studentId: 101, score: 35 }, { studentId: 102, score: "" }, { studentId: 103, score: 12 }]);
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual([res.body.saved, res.body.cleared, res.body.locked], [1, 1, 1]);
  assert.ok(log.some((l) => /DELETE FROM e_assessment_submissions WHERE id = @id AND status <> 'released'/.test(l.sql) && l.inputs.id === 2));
  const upd = log.find((l) => /UPDATE e_assessment_submissions SET score = @score/.test(l.sql));
  assert.strictEqual(upd.inputs.id, 3);
  assert.ok(/status <> 'released'/.test(upd.sql));
});

/* ---------------- other places that must leave paper papers alone ---------------- */
test("a paper-and-pen paper can never be started online (toggle refused, 409)", async () => {
  const { pool } = makeMockPool([
    ["SELECT active_status, class_id, year_of_study, title FROM e_assessments", () => [{ active_status: "Inactive", class_id: 3, year_of_study: null, title: "End term · Maths" }]],
    ["SELECT delivery AS paper_delivery FROM e_assessments", () => [{ paper_delivery: "paper" }]],
  ]);
  const res = makeRes();
  await eAssessmentController.toggleEAssessmentActive(makeReq({ pool, params: { id: "90" }, user: { id: 1, role: "admin" } }), res);
  assert.strictEqual(res.statusCode, 409);
});

test("student exam timetable: a paper-and-pen paper is never 'active' and reads done once its time has passed", async () => {
  const { pool } = makeMockPool([
    ["FROM Students WHERE id = @id", () => [{ id: 5, studentClass: "Form 2", yearOfStudy: 2 }]],
    ["FROM exam_subject_sessions", () => [
      { session_id: 1, subject: "Maths", status: "scheduled", start_time: "2020-01-01T08:00:00Z", end_time: "2020-01-01T10:00:00Z", e_assessment_id: 90, delivery: "paper", main_examination_id: 3, main_examination_name: "End term" },
      { session_id: 2, subject: "English", status: "active", start_time: "2999-01-01T08:00:00Z", end_time: "2999-01-01T10:00:00Z", e_assessment_id: 91, delivery: "paper", main_examination_id: 3, main_examination_name: "End term" },
    ]],
    ["FROM e_assessment_submissions", () => []],
  ]);
  const res = makeRes();
  await getMyTimetable(makeReq({ pool, params: { mainExamId: "3" }, user: { id: 5, role: "student" } }), res);
  assert.deepStrictEqual(res.body.timetable.map((t) => t.status), ["completed", "upcoming"]);
});

/* ---------------- timetable ---------------- */
test("timetable: subject initials come from the Subjects table; teachers with no classes/subjects get their teaching assignments", () => {
  const project = {
    classes: [{ id: "1", name: "Form 1" }, { id: "2", name: "Form 2" }],
    subjects: [{ id: "10", name: "Mathematics", short: "OLD" }, { id: "99", name: "Clubs", short: "CLB" }],
    teachers: [
      { id: "5", name: "Otieno", classIds: [], subjectIds: [] },
      { id: "6", name: "Achieng", classIds: ["1"], subjectIds: [] },
      { id: "7", name: "Kamau", classIds: [], subjectIds: [] },
    ],
  };
  const links = {
    initials: new Map([["10", "MAT"]]),
    assignments: [
      { teacherId: "5", subjectId: "10", classId: "1" },
      { teacherId: "5", subjectId: "10", classId: "3" }, // class not in the setup
      { teacherId: "6", subjectId: "10", classId: "2" },
    ],
  };
  const { project: out, filled } = tt.applySchoolLinks(project, links);
  assert.strictEqual(out.subjects.find((s) => s.id === "10").short, "MAT");
  assert.strictEqual(out.subjects.find((s) => s.id === "99").short, "CLB"); // not a school subject: kept as typed
  assert.deepStrictEqual(out.teachers[0].classIds, ["1"]);
  assert.deepStrictEqual(out.teachers[0].subjectIds, ["10"]);
  assert.deepStrictEqual(out.teachers[1].classIds, ["1"]); // set by hand: kept
  assert.deepStrictEqual(out.teachers[2].classIds, []); // no assignments: fill by hand
  assert.deepStrictEqual(filled, ["5"]);
});

test("timetable: an empty Subjects initial clears an old typed one (no automatic initials)", () => {
  const { project } = tt.applySchoolLinks({ classes: [], teachers: [], subjects: [{ id: "10", name: "Mathematics", short: "MAT" }] }, { initials: new Map([["10", ""]]), assignments: [] });
  assert.strictEqual(project.subjects[0].short, "");
});

/* ---------------- update 7: paper marks count like any other marks ---------------- */
const { getMarkingProgressReport, getQuestionAnalysisReport } = require("../controllers/mainExamReports.controller");

const listPool = () => makeMockPool([
  ["SELECT ea.*, t.name AS teacher_name", () => [
    { id: 90, title: "End term · Maths", delivery: "paper", total_marks: 50, my_submission_status: "released", my_score: 40, main_exam_name: "End term" },
    { id: 91, title: "End term · English", delivery: "paper", total_marks: 50, my_submission_status: "marked", my_score: 30, main_exam_name: "End term" },
    { id: 92, title: "CAT 1", delivery: null, total_marks: 20, my_submission_status: "released", my_score: 15 },
  ]],
]);

test("student list: released paper-and-pen marks come back only for the Results summary (include_paper=1), flagged paper", async () => {
  const student = { id: 5, role: "student" };
  let res = makeRes();
  await eAssessmentController.getEAssessments(makeReq({ pool: listPool().pool, query: {}, user: student }), res);
  const plain = res.body.assessments || res.body.data || res.body;
  assert.deepStrictEqual(plain.map((a) => a.id), [92], "the take-exam list never shows paper papers");

  res = makeRes();
  await eAssessmentController.getEAssessments(makeReq({ pool: listPool().pool, query: { include_paper: "1" }, user: student }), res);
  const withPaper = res.body.assessments || res.body.data || res.body;
  assert.deepStrictEqual(withPaper.map((a) => a.id), [90, 92], "released paper mark in, unreleased paper mark out");
  assert.strictEqual(withPaper[0].paper, true);
  assert.ok(!withPaper[1].paper);

  // staff never get paper rows from this list, even if they ask
  res = makeRes();
  await eAssessmentController.getEAssessments(makeReq({ pool: listPool().pool, query: { include_paper: "1" }, user: { id: 1, role: "admin" } }), res);
  const staff = res.body.assessments || res.body.data || res.body;
  assert.ok(!staff.some((a) => a.delivery === "paper"));
});

test("student result: a paper-and-pen mark shows the released mark only, never a marked paper", async () => {
  const sub = (status) => makeMockPool([
    ["FROM e_assessment_submissions s", () => [{ id: 7, status, score: 40, total_marks: 50, assessment_title: "End term · Maths", assessment_subject: "Maths", assessment_delivery: "paper", answers_json: "x" }]],
    ["FROM e_assessment_answers", () => { throw new Error("must not read answers for a paper mark"); }],
  ]);
  let res = makeRes();
  await eAssessmentController.getStudentResult(makeReq({ pool: sub("released").pool, params: { assessmentId: "90" }, user: { id: 5, role: "student" } }), res);
  assert.strictEqual(res.body.paper, true);
  assert.strictEqual(res.body.released, true);
  assert.deepStrictEqual(res.body.questions, []);
  assert.deepStrictEqual([res.body.submission.score, res.body.submission.total_marks], [40, 50]);
  assert.ok(!("answers_json" in res.body.submission));

  res = makeRes();
  await eAssessmentController.getStudentResult(makeReq({ pool: sub("marked").pool, params: { assessmentId: "90" }, user: { id: 5, role: "student" } }), res);
  assert.strictEqual(res.body.paper, true);
  assert.strictEqual(res.body.released, false);
  assert.strictEqual(res.body.submission, null, "an unreleased paper mark is not shown");
});

test("remark: a paper-and-pen mark cannot be sent for online re-marking (409)", async () => {
  const { pool, log } = makeMockPool([
    ["SELECT TOP 1 a.delivery AS paper_delivery", () => [{ paper_delivery: "paper" }]],
  ]);
  const res = makeRes();
  await eAssessmentController.requestRemark(makeReq({ pool, params: { id: "7" }, body: { reason: "x" }, user: { id: 5, role: "student" } }), res);
  assert.strictEqual(res.statusCode, 409);
  const upd = log.find((l) => /SET remark_requested = 1/.test(l.sql));
  assert.ok(upd && /pa\.delivery = 'paper'/.test(upd.sql), "the update itself skips paper marks");
});

test("admin marking list: paper-and-pen marks are not scripts to assign or mark", async () => {
  const { pool, log } = makeMockPool([["FROM e_assessment_submissions s", () => []]]);
  const res = makeRes();
  await eAssessmentController.getAllSubmissions(makeReq({ pool, user: { id: 1, role: "admin" } }), res);
  assert.ok(log.some((l) => /ISNULL\(a\.delivery, ''\) <> 'paper'/.test(l.sql)));
});

test("marking progress: paper-and-pen papers are left out with a note; online papers stay", async () => {
  const { pool } = makeMockPool([
    ["SELECT * FROM main_examinations WHERE id = @id", () => [{ id: 3, name: "End term", delivery_mode: "paper" }]],
    ["LEFT JOIN e_assessments ea ON ea.id = ess.e_assessment_id", () => [
      { session_id: 1, subject: "Maths", e_assessment_id: 90, total_marks: 50, assessment_delivery: "paper" },
      { session_id: 2, subject: "Computer", e_assessment_id: 95, total_marks: 40, assessment_delivery: "online" },
    ]],
    ["SUM(CASE WHEN s.status = 'submitted' THEN 1 ELSE 0 END) AS unmarked", () => [
      { e_assessment_id: 90, total_submissions: 30, marked: 30, unmarked: 0 },
      { e_assessment_id: 95, total_submissions: 20, marked: 5, unmarked: 15 },
    ]],
    ["SELECT id FROM e_assessments WHERE delivery = 'paper'", () => [{ id: 90 }]],
  ]);
  const res = makeRes();
  await getMarkingProgressReport(makeReq({ pool, params: { mainExamId: "3" }, user: { id: 1, role: "admin" } }), res);
  assert.strictEqual(res.statusCode || 200, 200, JSON.stringify(res.body));
  assert.deepStrictEqual(res.body.rows.map((r) => r.subject), ["Computer"]);
  assert.strictEqual(res.body.paper_papers, 1);
  assert.ok(/written on paper/.test(res.body.note));
});

test("analytics: a mark entered for a paper-and-pen paper makes the student a candidate (class not set on the paper)", () => {
  const fs = require("fs");
  const src = fs.readFileSync(require.resolve("../controllers/mainExamAnalytics.controller"), "utf8");
  const n = (src.match(/ea\.delivery = 'paper' AND EXISTS \(SELECT 1 FROM e_assessment_submissions px WHERE px\.e_assessment_id = ea\.id AND px\.student_id = st\.id\)/g) || []).length;
  assert.ok(n >= 4, `registered / candidates / per-subject / results all accept a paper mark (found ${n})`);
  assert.ok(/subj\.assessment_delivery === "paper" && scoreMap\.has/.test(src));
});

/* ---------------- update 70: markers, Request marks, the teacher's menu ---------------- */
const mainOf = (extra = {}) => [{ id: 3, name: "End term", status: "scheduled", delivery_mode: "paper", marks_requested_at: null, ...extra }];
const sessionsOf = () => [{ id: 7, main_examination_id: 3, subject: "Mathematics", paper_label: "Paper 1", class_id: null, max_marks: 50, e_assessment_id: 90, assessment_delivery: "paper" }];
function officePool({ main = mainOf(), markers = [], teachers = [{ id: 11, name: "Mr Otieno" }, { id: 12, name: "Ms Akinyi" }] } = {}) {
  return makeMockPool([
    ["FROM main_examinations me WHERE me.id = @id", () => main],
    ["FROM exam_subject_sessions ess LEFT JOIN e_assessments ea ON ea.id = ess.e_assessment_id WHERE ess.main_examination_id = @id", () => sessionsOf()],
    ["FROM exam_paper_markers m", () => markers],
    ["SELECT id, name FROM Teachers", () => teachers],
    ["FROM TeacherSubjects ts", () => [{ teacher_id: 11, class_id: 4, subject: "Mathematics", className: "Form 2" }]],
  ]);
}
const admin = { id: 1, role: "admin" };
const call = (method, path, pool, user, params = {}, body = {}) => {
  const res = res2();
  return handler(method, path)(makeReq({ pool, user, params, body }), res).then(() => res);
};

test("update 70 GET /exams/:id/markers: every paper and class, with the chosen marker and the subject teachers suggested", async () => {
  const { pool } = officePool({ markers: [{ sessionId: 7, classId: 4, className: "Form 2", teacherId: 12, teacherName: "Ms Akinyi" }] });
  const res = await call("get", "/exams/:id/markers", pool, admin, { id: "3" });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.papers.length, 1);
  const c = res.body.papers[0].classes[0];
  assert.deepStrictEqual([c.classId, c.teacherId, c.teacherName], [4, 12, "Ms Akinyi"]);
  assert.deepStrictEqual(c.suggested, [{ id: 11, name: "Mr Otieno" }]);
  assert.deepStrictEqual([res.body.slots, res.body.assigned], [1, 1]);
});

test("update 70 PUT /exams/:id/markers: sets (upsert), removes, refuses unknown papers or teachers, writes the audit log", async () => {
  {
    const { pool, log } = officePool({ markers: [{ sessionId: 7, classId: 5, className: "Form 3", teacherId: 11 }] });
    const res = await call("put", "/exams/:id/markers", pool, admin, { id: "3" }, { markers: [{ sessionId: 7, classId: 4, teacherId: 12 }, { sessionId: 7, classId: 5, teacherId: null }] });
    assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepStrictEqual([res.body.set, res.body.removed], [1, 1]);
    const up = log.find((l) => /UPDATE exam_paper_markers/.test(l.sql));
    assert.ok(up && /INSERT INTO exam_paper_markers/.test(up.sql));
    assert.deepStrictEqual([up.inputs.s, up.inputs.c, up.inputs.t], [7, 4, 12]);
    assert.ok(log.some((l) => /DELETE FROM exam_paper_markers/.test(l.sql) && l.inputs.c === 5));
    assert.ok(log.some((l) => /INSERT INTO exam_audit_log/i.test(l.sql)));
    assert.ok(!log.some((l) => /INSERT INTO Notifications/i.test(l.sql)), "no notice before marks are requested");
  }
  {
    const { pool, log } = officePool();
    const res = await call("put", "/exams/:id/markers", pool, admin, { id: "3" }, { markers: [{ sessionId: 99, classId: 4, teacherId: 12 }, { sessionId: 7, classId: 4, teacherId: 555 }] });
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.body.errors.length, 2);
    assert.ok(!log.some((l) => /INTO exam_paper_markers|DELETE FROM exam_paper_markers/.test(l.sql)));
  }
  {
    // while marks are requested, a newly chosen marker is told straight away
    const { pool, log } = officePool({ main: mainOf({ marks_requested_at: new Date() }) });
    const res = await call("put", "/exams/:id/markers", pool, admin, { id: "3" }, { markers: [{ sessionId: 7, classId: 4, teacherId: 12 }] });
    assert.strictEqual(res.statusCode, 200);
    const n = log.find((l) => /INSERT INTO Notifications/i.test(l.sql));
    assert.ok(n && n.inputs.recipientId0 === 12 && n.inputs.recipientSource0 === "Teachers" && n.inputs.link === "/teacher/marks");
  }
});

test("update 70 POST /exams/:id/request: needs a marker; on = request + notify the markers; off = stop", async () => {
  {
    const { pool, log } = officePool();
    const res = await call("post", "/exams/:id/request", pool, admin, { id: "3" }, { on: true });
    assert.strictEqual(res.statusCode, 409, "no markers yet");
    assert.ok(!log.some((l) => /UPDATE main_examinations/.test(l.sql)));
  }
  {
    const { pool, log } = officePool({ markers: [{ sessionId: 7, classId: 4, teacherId: 11 }, { sessionId: 7, classId: 5, teacherId: 11 }] });
    const res = await call("post", "/exams/:id/request", pool, admin, { id: "3" }, { on: true });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.teachers, 1);
    assert.ok(log.some((l) => /UPDATE main_examinations SET marks_requested_at = ISNULL\(marks_requested_at, GETDATE\(\)\)/.test(l.sql)));
    const n = log.find((l) => /INSERT INTO Notifications/i.test(l.sql));
    assert.ok(n && n.inputs.recipientId0 === 11 && n.inputs.recipientId1 === undefined, "one notice per teacher");
  }
  {
    const { pool, log } = officePool({ main: mainOf({ marks_requested_at: new Date() }), markers: [{ sessionId: 7, classId: 4, teacherId: 11 }] });
    const res = await call("post", "/exams/:id/request", pool, admin, { id: "3" }, { on: false });
    assert.strictEqual(res.statusCode, 200);
    assert.ok(log.some((l) => /SET marks_requested_at = NULL/.test(l.sql)));
    assert.ok(!log.some((l) => /INSERT INTO Notifications/i.test(l.sql)));
  }
});

test("update 70 GET /status: shows the teacher's menu only while a requested paper is before its marks date", async () => {
  const st = async (rows) => {
    const { pool } = makeMockPool([["FROM exam_paper_markers m JOIN exam_subject_sessions ess", () => rows]]);
    return (await call("get", "/status", pool, teacher)).body;
  };
  const future = new Date(Date.now() + 5 * 86400000), past = new Date(Date.UTC(2020, 0, 1)), on = new Date();
  assert.strictEqual((await st([])).show, false);
  assert.strictEqual((await st([{ sessionId: 7, classId: 4, marks_due: past, marks_requested_at: on }])).show, false, "deadline passed");
  assert.deepStrictEqual(await st([{ sessionId: 7, classId: 4, marks_due: future, marks_requested_at: on }, { sessionId: 8, classId: 4, marks_due: null, marks_requested_at: on }]), { show: true, papers: 2 });
  const { pool } = makeMockPool([]);
  assert.strictEqual((await call("get", "/status", pool, admin)).body.show, true);
});

test("update 70 GET /exams: a teacher gets only requested exams and only their marker papers; past-deadline papers drop off", async () => {
  const future = new Date(Date.now() + 5 * 86400000);
  const { pool, log } = makeMockPool([
    ["FROM main_examinations me WHERE", () => [{ id: 3, name: "End term", status: "scheduled", marks_requested_at: new Date() }]],
    ["FROM exam_subject_sessions ess", () => [
      { ...sessionsOf()[0], marks_due: future },
      { ...sessionsOf()[0], id: 8, subject: "English", marks_due: new Date(Date.UTC(2020, 0, 1)) },
      { ...sessionsOf()[0], id: 9, subject: "Kiswahili", marks_due: future },
    ]],
    ["FROM exam_paper_markers m", () => [{ sessionId: 7, classId: 4, className: "Form 2", teacherId: 11 }, { sessionId: 8, classId: 4, className: "Form 2", teacherId: 11 }]],
    ["FROM Students st", () => [{ id: 101, name: "A", admissionNo: "1" }]],
  ]);
  const res = await call("get", "/exams", pool, teacher);
  assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
  assert.ok(log.find((l) => /FROM main_examinations me WHERE/.test(l.sql)).sql.includes("marks_requested_at IS NOT NULL"));
  assert.strictEqual(res.body.exams.length, 1);
  assert.deepStrictEqual(res.body.exams[0].papers.map((p) => p.sessionId), [7]);
  assert.deepStrictEqual(res.body.exams[0].papers[0].classes.map((c) => c.classId), [4]);
  assert.ok(!log.some((l) => /FROM TeacherSubjects/.test(l.sql)), "teaching assignments are not used for teachers any more");
});

test("update 70 schema: marker table and request columns are guarded and scoped (no bare sys.indexes name lookup)", async () => {
  assert.ok(P.MARKER_SCHEMA.length >= 5);
  for (const q of P.MARKER_SCHEMA) {
    assert.ok(/IF (NOT EXISTS|OBJECT_ID)/.test(q), "guarded");
    if (/sys\.indexes/.test(q)) assert.ok(/object_id = OBJECT_ID\(N'exam_paper_markers'\)/.test(q));
  }
  const { pool, log } = makeMockPool([]);
  await P.ensureMarkerSchema(pool);
  await P.ensureMarkerSchema(pool);
  assert.strictEqual(log.length, P.MARKER_SCHEMA.length, "once per pool");
});
