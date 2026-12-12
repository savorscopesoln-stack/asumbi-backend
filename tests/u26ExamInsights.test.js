/* Update 26: the main examination Analytics tab and the analysis reports, from utils/examInsights.js.
   Checks the statistics against hand-worked numbers, the class scope, the comparison with an earlier
   examination, the support rule, and that every new report renders a PDF and a workbook (with data and
   empty), including the report pack registry. */
process.env.DOC_PROTECT = process.env.DOC_PROTECT || "0";
const { suite, test, assert } = require("./helpers/tinytest");
const { computeInsights, describe, bandsOf, normalizeGender } = require("../utils/examInsights");
const { INSIGHT_SHAPES } = require("../utils/insightShapes");
const { REPORTS, PACK_KEYS } = require("../controllers/mainExamExports.controller");
const { applyProfileToShape } = require("../utils/profileWording");
const { buildReportWorkbook, buildReportPdf } = require("../utils/reportExport");
const { DEFAULT_GRADING_SYSTEM: GS } = require("../utils/grading");

suite("u26ExamInsights.test.js");

const subjects = [
  { session_id: 11, code: "101", subject: "English" },
  { session_id: 12, code: "121", subject: "Mathematics" },
  { session_id: 13, code: "233", subject: "Chemistry" },
];
const m = (p) => ({ percentage: p, score: p, total_marks: 100 });
const AB = { percentage: 0, absent: true };
const NR = { not_registered: true, percentage: null };
const PEND = { percentage: null };
const row = (id, name, cls, gender, marks, avg, pos, cpos, result, failed = 0) => ({
  student_id: id, name, admission_no: `A${id}`, class: cls, gender, marks, average_percentage: avg, total_obtained: avg * 3, total_possible: 300,
  overall_position: pos, class_position: cpos, result, failed_subjects: failed,
});
const roll = {
  subjects,
  rows: [
    row(1, "Akinyi Otieno", "Form 3 East", "F", [m(90), m(80), m(70)], 80, 1, 1, "DISTINCTION"),
    row(2, "Brian Ouma", "Form 3 East", "M", [m(60), m(50), m(40)], 50, 3, 2, "PASS"),
    row(3, "Chebet Ivy", "Form 3 West", "Female", [m(70), m(66), m(68)], 68, 2, 1, "CREDIT"),
    row(4, "Dennis Kip", "Form 3 West", "male", [m(30), AB, m(30)], 20, 4, 2, "FAIL", 3),
    row(5, "Esther N", "Form 3 West", "F", [PEND, NR, PEND], null, null, null, null),
  ],
};
const prevRoll = {
  subjects: [{ code: "101", subject: "English" }, { code: "121", subject: "Mathematics" }, { code: "233", subject: "Chemistry" }],
  rows: [
    row(1, "Akinyi Otieno", "Form 3 East", "F", [m(80), m(70), m(60)], 70, 1, 1, "CREDIT"),
    row(2, "Brian Ouma", "Form 3 East", "M", [m(60), m(60), m(60)], 60, 2, 1, "CREDIT"),
    row(4, "Dennis Kip", "Form 3 West", "M", [m(40), m(40), m(40)], 40, 3, 1, "PASS"),
  ],
};

test("describe: quartiles, SD and pass rate, nearest whole number", () => {
  const d = describe([80, 50, 68, 20], 50);
  assert.strictEqual(d.n, 4);
  assert.strictEqual(d.mean, 55); // 54.5 -> 55 (update 77: nearest whole number)
  assert.strictEqual(d.median, 59); // (50+68)/2
  assert.strictEqual(d.highest, 80);
  assert.strictEqual(d.lowest, 20);
  assert.strictEqual(d.range, 60);
  assert.strictEqual(d.pass_rate, 75);
  assert.strictEqual(d.passed, 3);
  assert.strictEqual(d.sd, 26.1); // sample SD, same as SQL STDEV used by the summary
  assert.strictEqual(describe([], 50).mean, null);
});

test("bands: ten bands, 90–100 closed, cumulative percentages", () => {
  const b = bandsOf([5, 15, 95, 100, 50]);
  assert.strictEqual(b.length, 10);
  assert.strictEqual(b[9].count, 2);
  assert.strictEqual(b[9].band, "90–100");
  assert.strictEqual(b[9].cumulative_pct, 100);
  assert.strictEqual(b[0].at_least_pct, 100);
  assert.strictEqual(b[5].count, 1);
});

test("gender is read the way every report reads it", () => {
  assert.strictEqual(normalizeGender("f"), "Female");
  assert.strictEqual(normalizeGender("Boy"), "Male");
  assert.strictEqual(normalizeGender(""), "Not specified");
});

test("whole examination: summary, papers, results, subjects ranked, classes ranked", () => {
  const x = computeInsights(roll, { passMark: 50, gradingSystem: GS });
  const s = x.summary;
  assert.strictEqual(s.registered, 5);
  assert.strictEqual(s.scored, 4);
  assert.strictEqual(s.not_scored, 1);
  assert.strictEqual(s.mean, 55);
  assert.strictEqual(s.pass_rate, 75);
  assert.strictEqual(s.highest_name, "Akinyi Otieno");
  assert.strictEqual(s.papers_absent, 1);
  assert.strictEqual(s.papers_pending, 2);
  assert.strictEqual(s.papers_entered, 14); // 12 + Esther's 2 registered papers
  assert.strictEqual(s.papers_sat, 11);
  assert.strictEqual(s.completion, 79); // 11/14 = 78.6
  assert.strictEqual(x.classes_available.length, 2);
  // English: 90, 60, 70, 30 -> mean 62; Maths: 80, 50, 66 (AB left out) -> 65; Chemistry: 70, 40, 68, 30 -> 52
  const by = Object.fromEntries(x.subjects.map((q) => [q.subject, q]));
  assert.strictEqual(by.English.mean, 63);
  assert.strictEqual(by.Mathematics.mean, 65);
  assert.strictEqual(by.Mathematics.absent, 1);
  assert.strictEqual(by.Mathematics.sat, 3);
  assert.strictEqual(by.Chemistry.mean, 52);
  assert.strictEqual(by.Mathematics.rank, 1);
  assert.strictEqual(by.Chemistry.rank, 3);
  assert.strictEqual(by.English.top[0].name, "Akinyi Otieno");
  assert.strictEqual(by.English.female_mean, 80); // 90, 70
  assert.strictEqual(by.English.male_mean, 45); // 60, 30
  assert.strictEqual(by.English.gender_gap, 35);
  assert.strictEqual(by.English.best_class, "Form 3 East");
  const east = x.classes.find((c) => c.class === "Form 3 East");
  const west = x.classes.find((c) => c.class === "Form 3 West");
  assert.strictEqual(east.mean, 65);
  assert.strictEqual(west.mean, 44);
  assert.strictEqual(east.rank, 1);
  assert.strictEqual(west.candidates, 3);
  assert.ok(x.matrix && x.matrix.rows.length === 3);
  const total = x.results.reduce((a, r) => a + r.number, 0);
  assert.strictEqual(total, 4);
  assert.deepStrictEqual(x.top.slice(0, 2), [1, 3]);
  assert.ok(x.findings.length >= 5, "key findings");
  assert.ok(x.findings.some((f) => /Best subject: Mathematics/.test(f)));
});

test("support rule: well below the pass mark or below it in half the subjects", () => {
  const x = computeInsights(roll, { passMark: 50, gradingSystem: GS });
  const d = x.candidates.find((c) => c.student_id === 4);
  assert.strictEqual(d.needs_support, true);
  assert.ok(/average 20%/.test(d.support_reason));
  assert.deepStrictEqual(x.support, [4]);
  assert.strictEqual(x.candidates.find((c) => c.student_id === 2).needs_support, false);
  assert.deepStrictEqual(d.marks, [30, "AB", 30]);
});

test("class scope: only that class, positions kept from the roll, no class matrix", () => {
  const x = computeInsights(roll, { passMark: 50, gradingSystem: GS, scope: "Form 3 West" });
  assert.strictEqual(x.scope, "Form 3 West");
  assert.strictEqual(x.summary.registered, 3);
  assert.strictEqual(x.summary.scored, 2);
  assert.strictEqual(x.summary.mean, 44);
  assert.strictEqual(x.matrix, null);
  assert.strictEqual(x.classes.length, 1);
  assert.strictEqual(x.candidates.find((c) => c.student_id === 3).overall_position, 2);
  assert.ok(x.candidates.every((c) => c.class === "Form 3 West"));
});

test("comparison with an earlier examination: changes, movement and progress", () => {
  const x = computeInsights(roll, { passMark: 50, gradingSystem: GS, previousRoll: prevRoll, previousName: "Term 2" });
  assert.strictEqual(x.summary.previous.mean, 57);
  assert.strictEqual(x.summary.mean_change, -2);
  const a = x.candidates.find((c) => c.student_id === 1);
  assert.strictEqual(a.change, 10);
  assert.strictEqual(a.prev_average, 70);
  const b = x.candidates.find((c) => c.student_id === 2);
  assert.strictEqual(b.change, -10);
  assert.strictEqual(b.movement, -1);
  assert.strictEqual(x.progress.compared, 3);
  assert.strictEqual(x.progress.improved, 1);
  assert.strictEqual(x.progress.dropped, 2);
  assert.strictEqual(x.progress.new_candidates, 1);
  assert.deepStrictEqual(x.progress.most_improved, [1]);
  assert.strictEqual(x.progress.result_moves.up, 1);
  const eng = x.subjects.find((q) => q.subject === "English");
  assert.strictEqual(eng.prev_mean, 60);
  assert.strictEqual(eng.change, 3);
  assert.ok(x.findings.some((f) => /Term 2/.test(f)));
});

test("detail: subject positions across the examination and the class mean", () => {
  const x = computeInsights(roll, { passMark: 50, gradingSystem: GS, detail: true });
  const c = x.candidates.find((q) => q.student_id === 3);
  const eng = c.detail[0];
  assert.strictEqual(eng.percentage, 70);
  assert.strictEqual(eng.position, 2); // 90, 70, 60, 30
  assert.strictEqual(eng.of, 4);
  assert.strictEqual(eng.class_mean, 50); // West: 70, 30
  assert.strictEqual(eng.vs_class, 20);
  assert.strictEqual(x.candidates.find((q) => q.student_id === 4).detail[1].absent, true);
  assert.strictEqual(c.class_size, 2);
});

test("empty examination: no crash, honest findings", () => {
  const x = computeInsights({ subjects: [], rows: [] }, { passMark: 40, gradingSystem: GS });
  assert.strictEqual(x.summary.scored, 0);
  assert.strictEqual(x.summary.mean, null);
  assert.ok(/No candidates/.test(x.findings[0]));
});

test("the six analysis reports are registered, routable and in the report pack", () => {
  for (const k of ["analysis", "class-analysis", "subject-top", "needs-support", "score-distribution", "individual-analysis"]) {
    assert.ok(REPORTS[k], k);
    assert.ok(PACK_KEYS.includes(k), `${k} in pack`);
  }
  assert.ok(!PACK_KEYS.includes("subject-results"), "per-subject reports stay out of the pack");
  const routes = require("fs").readFileSync(require("path").join(__dirname, "../routes/mainExams.js"), "utf8");
  assert.ok(routes.includes('"/:id/analytics/insights"'));
  assert.ok(routes.includes('"/:mainExamId/reports/pack"'));
});

test("every analysis report renders a PDF and a workbook from real data, a class and a comparison", async () => {
  const meta = { schoolName: "Test College", examinationName: "Term 3", academicYear: "2026" };
  const variants = [
    computeInsights(roll, { passMark: 50, gradingSystem: GS, detail: true }),
    computeInsights(roll, { passMark: 50, gradingSystem: GS, detail: true, scope: "Form 3 East" }),
    computeInsights(roll, { passMark: 50, gradingSystem: GS, detail: true, previousRoll: prevRoll, previousName: "Term 2" }),
  ];
  for (const v of variants) {
    for (const [name, shape] of Object.entries(INSIGHT_SHAPES)) {
      const shaped = shape({ success: true, ...v });
      assert.ok(shaped.title, `${name} title`);
      assert.ok(shaped.pdfSections.length > 0, `${name} sections`);
      const xlsx = await buildReportWorkbook(shaped.excelSheets, meta);
      assert.ok(xlsx.length > 0, `${name} workbook`);
      const pdf = await buildReportPdf({ institution: { schoolName: "Test College" }, examinationName: "Term 3", academicYear: "2026",
        reportTitle: shaped.title, subtitle: shaped.subtitle, meta: shaped.meta, landscape: shaped.landscape !== false, sections: shaped.pdfSections });
      assert.strictEqual(pdf.slice(0, 5).toString(), "%PDF-", `${name} pdf`);
    }
  }
});

test("analysis report: charts and tables carry the same numbers as the screen", () => {
  const v = computeInsights(roll, { passMark: 50, gradingSystem: GS });
  const s = INSIGHT_SHAPES.analysis({ success: true, ...v });
  const glance = s.pdfSections[0].stats;
  assert.strictEqual(glance.find((x) => x.label === "Mean").value, "55%");
  assert.strictEqual(glance.find((x) => x.label === "Pass rate").value, "75%");
  const bars = s.pdfSections.find((x) => x.heading === "Subjects ranked by mean").bars.items;
  assert.deepStrictEqual(bars.map((b) => b.value), [65, 63, 52]);
  const support = s.pdfSections.find((x) => x.heading === "Candidates needing support");
  assert.strictEqual(support.rows[0].name, "Dennis Kip");
  assert.ok(/AB: 121/.test(support.rows[0].weakest_txt));
  assert.ok(s.pdfSections.some((x) => Array.isArray(x.podium) && x.podium[0].name === "Akinyi Otieno"));
});

test("institutions without positions: no position columns and no podium", () => {
  const v = computeInsights(roll, { passMark: 50, gradingSystem: GS });
  const s = applyProfileToShape(INSIGHT_SHAPES.analysis({ success: true, ...v }), { showPositions: false, terms: {}, isTtc: false });
  assert.ok(!s.pdfSections.some((x) => Array.isArray(x.podium) && x.podium.length));
  assert.ok(!s.pdfSections.some((x) => (x.columns || []).some((c) => c.key === "overall_position")));
  const top = applyProfileToShape(INSIGHT_SHAPES.subjectTop({ success: true, ...v }), { showPositions: false, terms: {}, isTtc: false });
  assert.ok(!top.pdfSections.some((x) => (x.columns || []).some((c) => c.key === "position")));
});

test("insights JSON: institutions without positions get none on screen either", () => {
  const { hidePositions } = require("../controllers/mainExamReports.controller");
  const v = hidePositions(computeInsights(roll, { passMark: 50, gradingSystem: GS, detail: true, previousRoll: prevRoll }));
  assert.ok(v.candidates.every((c) => c.overall_position == null && c.class_position == null && c.prev_position == null && c.movement == null));
  assert.ok(v.candidates.every((c) => (c.detail || []).every((d) => !d || d.position == null)));
  assert.ok(v.top.length > 0, "the highest averages are still listed");
});

test("the Report Centre and the Analytics tab offer every analysis report", () => {
  const fs = require("fs"), path = require("path");
  const rc = fs.readFileSync(path.join(__dirname, "../../frontend/src/pages/ReportCentre.jsx"), "utf8");
  const tab = fs.readFileSync(path.join(__dirname, "../../frontend/src/components/mainExams/ExamInsights.jsx"), "utf8");
  for (const k of ["analysis", "class-analysis", "subject-top", "needs-support", "score-distribution", "individual-analysis"]) {
    assert.ok(rc.includes(`key: "${k}"`), `Report Centre: ${k}`);
    assert.ok(tab.includes(`key: "${k}"`), `Analytics tab: ${k}`);
  }
});
