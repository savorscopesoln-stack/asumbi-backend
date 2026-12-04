/* Main examination combined results (utils/mainExamCombined.js): every paper of one main exam
   together, for the admin and teacher report pages. Same rules as the official main-exam reports. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("combinedResults.test.js");
const fs = require("fs");
const path = require("path");
const { makeMockPool } = require("./helpers/mockPool");
const { buildCombinedResults, listCombinableExams } = require("../utils/mainExamCombined");
const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");

const SESSIONS = [
  { session_id: 1, subject: "Mathematics", paper_label: null, allow_concurrent: 0, e_assessment_id: 101, total_marks: 50, year_of_study: null, class_name: "Y1A" },
  { session_id: 2, subject: "English", paper_label: null, allow_concurrent: 0, e_assessment_id: 102, total_marks: 100, year_of_study: 1, class_name: null },
  { session_id: 3, subject: "French (Optional)", paper_label: null, allow_concurrent: 0, e_assessment_id: 103, total_marks: 100, year_of_study: 1, class_name: null },
  { session_id: 4, subject: "Science Paper 1", paper_label: "Paper 1", allow_concurrent: 1, e_assessment_id: 104, total_marks: 100, year_of_study: 1, class_name: null },
  { session_id: 5, subject: "Science Paper 2", paper_label: "Paper 2", allow_concurrent: 1, e_assessment_id: 105, total_marks: 100, year_of_study: 1, class_name: null },
  { session_id: 6, subject: "History", paper_label: null, allow_concurrent: 0, e_assessment_id: 106, total_marks: 100, year_of_study: 1, class_name: null },
  { session_id: 7, subject: "Physics", paper_label: null, allow_concurrent: 0, e_assessment_id: 107, total_marks: 100, year_of_study: 2, class_name: null },
].map((s) => ({ report_key: null, report_combine_with: null, ...s }));
const SUBJECTS = SESSIONS.map((s, i) => ({ id: 200 + i, name: s.subject, code: String(9800 + i) }));
const STUDENTS = [
  { id: 1, name: "Alice", admissionNo: "A1", studentClass: "Y1A", yearOfStudy: 1 },
  { id: 2, name: "Brian", admissionNo: "B2", studentClass: "Y1A", yearOfStudy: 1 },
  { id: 3, name: "Cate", admissionNo: "C3", studentClass: "Y2A", yearOfStudy: 2 },
  { id: 4, name: "Dan", admissionNo: "D4", studentClass: "Y1B", yearOfStudy: 1 },
  { id: 5, name: "Eve", admissionNo: "E5", studentClass: "Y3A", yearOfStudy: 3 }, // not in this exam at all
];
const m = (studentId, eid, score, percentage) => ({ studentId, eid, score, percentage });
const MARKS = [
  m(1, 101, 40, 80), m(1, 102, 70, 70), m(1, 103, 90, 90), m(1, 104, 60, 60),
  m(2, 101, 25, 50), m(2, 105, 80, 80), m(2, 101, 20, 40), // a kept-best resit leaves two rows: the higher (50) wins
  m(3, 107, 65, 65),
];
const pool = () => makeMockPool([
  ["FROM main_examinations WHERE id = @id", () => [{ id: 5, name: "End of Term 2", term: "2", academic_year: "2026" }]],
  ["FROM exam_subject_sessions ess JOIN e_assessments ea", () => SESSIONS.map((s) => ({ ...s }))],
  ["FROM Subjects WHERE name IN", () => SUBJECTS],
  ["FROM Marks m JOIN Assessments a", () => MARKS],
  ["FROM Students", () => STUDENTS],
]).pool;

test("combined results: every paper together — percentages, absent = 0 after release, pending and optional not counted, split papers once", async () => {
  const r = await buildCombinedResults(pool(), 5);
  assert.strictEqual(r.exam.name, "End of Term 2");
  assert.strictEqual(r.papers, 7);
  assert.strictEqual(r.released_papers, 6, "History has no marks yet");
  assert.deepStrictEqual(r.columns.map((c) => c.subject), SESSIONS.map((s) => s.subject), "one column per paper, in code order");
  assert.ok(r.columns.find((c) => c.subject === "French (Optional)").optional);
  assert.ok(!r.columns.find((c) => c.subject === "History").released);

  const by = Object.fromEntries(r.rows.map((x) => [x.name, x]));
  assert.deepStrictEqual(r.rows.map((x) => x.name), ["Alice", "Cate", "Brian", "Dan"], "ranked by average; Eve is not in this exam");
  const cell = (name, subject) => by[name].cells.find((c) => c.key === SESSIONS.find((s) => s.subject === subject).session_id);

  // Alice: 80 + 70 + 90 (optional, sat) + 60 (Science P1; P2 absent is the spare) — History pending
  assert.strictEqual(by.Alice.total, 300); assert.strictEqual(by.Alice.average, 75); assert.strictEqual(by.Alice.counted, 4);
  assert.strictEqual(cell("Alice", "Mathematics").percentage, 80, "Marks.percentage, not the raw 40/50");
  assert.strictEqual(cell("Alice", "Science Paper 2").status, "spare");
  assert.strictEqual(cell("Alice", "History").status, "pending");
  assert.strictEqual(cell("Alice", "History").counted, false);
  assert.strictEqual(cell("Alice", "Physics").status, "n/a", "a Year 2 paper is not Alice's");

  // Brian: Maths 50 (best of the resit), English absent 0, Science P2 80 (P1 is the spare), French optional not sat
  assert.strictEqual(cell("Brian", "Mathematics").percentage, 50);
  assert.strictEqual(cell("Brian", "English").status, "absent");
  assert.strictEqual(cell("Brian", "English").percentage, 0);
  assert.strictEqual(cell("Brian", "French (Optional)").status, "optional");
  assert.strictEqual(cell("Brian", "Science Paper 1").status, "spare");
  assert.strictEqual(by.Brian.total, 130); assert.strictEqual(by.Brian.average, 43, "floored like every report"); assert.strictEqual(by.Brian.counted, 3);

  // Cate (Year 2): only Physics. Dan (Y1B): no Maths (Y1A only); English 0 and Science once (0).
  assert.strictEqual(by.Cate.average, 65); assert.strictEqual(by.Cate.counted, 1);
  assert.strictEqual(cell("Dan", "Mathematics").status, "n/a");
  assert.strictEqual(by.Dan.average, 0); assert.strictEqual(by.Dan.counted, 2);
});

test("combined results: subjects joined under \"Combine into\" are one column and one mark", async () => {
  const sessions = [
    { session_id: 1, subject: "Biology", paper_label: null, allow_concurrent: 0, e_assessment_id: 101, total_marks: 50, year_of_study: 1, class_name: null, report_key: "Biology & Chemistry", report_combine_with: null },
    { session_id: 2, subject: "Chemistry", paper_label: null, allow_concurrent: 0, e_assessment_id: 102, total_marks: 50, year_of_study: 1, class_name: null, report_key: null, report_combine_with: 1 },
  ];
  const p = makeMockPool([
    ["FROM main_examinations WHERE id = @id", () => [{ id: 9, name: "Mock" }]],
    ["FROM exam_subject_sessions ess JOIN e_assessments ea", () => sessions.map((s) => ({ ...s }))],
    ["FROM Subjects WHERE name IN", () => [{ id: 1, name: "Biology", code: "1" }, { id: 2, name: "Chemistry", code: "2" }]],
    ["FROM Marks m JOIN Assessments a", () => [m(1, 101, 30, 60), m(1, 102, 40, 80)]],
    ["FROM Students", () => [STUDENTS[0]]],
  ]).pool;
  const r = await buildCombinedResults(p, 9);
  assert.strictEqual(r.columns.length, 1);
  assert.ok(r.columns[0].combined);
  assert.strictEqual(r.rows[0].cells.length, 1);
  assert.strictEqual(r.rows[0].cells[0].percentage, 70, "(30 + 40) / (50 + 50)");
  assert.strictEqual(r.rows[0].average, 70);
});

test("listCombinableExams: no subquery inside an aggregate (SQL Server error 130 left the Results page empty)", async () => {
  const src = read("utils/mainExamCombined.js");
  const body = src.slice(src.indexOf("async function listCombinableExams"), src.indexOf("async function buildCombinedResults"));
  assert.ok(!/SUM\s*\(\s*CASE\s+WHEN\s+EXISTS/i.test(body), "EXISTS must not sit inside SUM()");
  assert.ok(/OUTER APPLY/i.test(body), "per-paper flag worked out with OUTER APPLY, then summed");
});

test("combined results: unknown exam -> null; an exam with no papers -> empty; the exam list reads released papers", async () => {
  assert.strictEqual(await buildCombinedResults(makeMockPool([]).pool, 1), null);
  const r = await buildCombinedResults(makeMockPool([["FROM main_examinations WHERE id = @id", () => [{ id: 2, name: "Empty" }]]]).pool, 2);
  assert.deepStrictEqual([r.columns.length, r.rows.length, r.papers], [0, 0, 0]);
  const list = await listCombinableExams(makeMockPool([["FROM main_examinations me", () => [{ id: 3, name: "T3", papers: 4, released_papers: 2 }]]]).pool);
  assert.deepStrictEqual(list, [{ id: 3, name: "T3", term: null, academic_year: null, papers: 4, released_papers: 2 }]);
});

test("staff-only reads: combined results, stats, class names and the assessment lookups refuse students", () => {
  const server = read("server.js");
  assert.match(server, /app\.use\("\/api\/combined-results", moduleGate\("exams"\), require\("\.\/routes\/combinedResults"\)\)/);
  const route = read("routes/combinedResults.js");
  assert.match(route, /router\.use\(protect, authorize\("teacher", "admin", "sub_admin", "sub_admin_2", "module_admin"\)\)/);
  assert.ok(!/authorize\([^)]*"student"/.test(route));
  for (const p of ["/api/student-classes", "/api/stats", "/api/assessment-classes/:assessmentId", "/api/assessment-students/:assessmentId", "/api/assessment-subjects/:assessmentId"]) {
    assert.ok(server.includes(`app.get("${p}", protect, denyStudents,`), p);
  }
  assert.ok(server.indexOf("denyStudents } = require(\"./utils/peopleLists\")") < server.indexOf('app.get("/api/student-classes"'), "declared before first use");
  assert.match(server, /FROM AssessmentSubjects asub\s+JOIN Subjects s ON asub\.subjectId = s\.id/, "assessment subjects are the assessment's own, not every subject per student");
});
