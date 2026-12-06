/* Update 22 (u24): the merit lists in the admin reports download show a grade for every subject.
   Overall Performance (candidate ranking) and Class Ranking: PDF cells read "72% (B+)", Excel adds a
   "<code> Grade" column after every subject mark. AB / not-registered papers carry no grade. */
process.env.DOC_PROTECT = process.env.DOC_PROTECT || "0";
const { suite, test, assert } = require("./helpers/tinytest");
const { SHAPES } = require("../controllers/mainExamExports.controller");
const extras = require("../utils/examReportExtras");

suite("u24MeritGrades.test.js");

const subjects = [{ code: "101", subject: "English" }, { code: "121", subject: "Mathematics" }, { code: "233", subject: "Chemistry" }];
const mk = (p, g) => ({ percentage: p, absent: false, grade: g });
const data = {
  nominal_roll: { subjects },
  performance: { mean: 60, highest: 80, lowest: 40, pass_rate: 50, pass_mark: 50 },
  overall_ranking: [
    { overall_position: 1, admission_no: "A1", name: "Akinyi Otieno", class: "Form 3 East", total_marks: 240, average_percentage: 80, result: "Pass",
      marks: [mk(81, "A"), mk(79, "A-"), mk(80, "A")] },
    { overall_position: 2, admission_no: "A2", name: "Brian Ouma", class: "Form 3 West", total_marks: 80, average_percentage: 40, result: "Fail",
      marks: [mk(60, "B-"), { percentage: null, absent: true, grade: null }, { percentage: null, not_registered: true, grade: null }] },
  ],
};
data.class_ranking = data.overall_ranking.map((r) => ({ ...r, class_position: 1 }));

test("overallPerformance PDF: every subject cell shows the mark and the grade; AB has none", () => {
  const s = SHAPES.overallPerformance(data);
  const sec = s.pdfSections.find((x) => x.heading === "Candidate ranking");
  assert.deepEqual(sec.columns.filter((c) => c.key.startsWith("subj_")).map((c) => c.header), ["101", "121", "233"]);
  const [a, b] = sec.rows;
  assert.equal(a.subj_0, "81% (A)"); assert.equal(a.subj_1, "79% (A-)"); assert.equal(a.subj_2, "80% (A)");
  assert.equal(b.subj_0, "60% (B-)");
  assert.ok(!/[A-E][+-]?$/.test(String(b.subj_1).replace(/^AB$/, "")), `AB cell has no grade: ${b.subj_1}`);
  assert.ok(String(b.subj_1).startsWith("AB"));
  assert.ok(/Each subject shows the mark and \(the grade\)/.test(s.subtitle));
});

test("overallPerformance Excel: a Grade column after every subject mark", () => {
  const s = SHAPES.overallPerformance(data);
  const sh = s.excelSheets[0];
  const hdr = sh.columns.map((c) => c.header);
  assert.deepEqual(hdr.slice(4, 10), ["101", "101 Grade", "121", "121 Grade", "233", "233 Grade"]);
  assert.equal(sh.rows[0].grade_1, "A-");
  assert.equal(sh.rows[1].grade_0, "B-");
  assert.equal(sh.rows[1].grade_1, "—");
  assert.equal(sh.rows[1].grade_2, "—");
  assert.ok(!/ [A-E]/.test(String(sh.rows[0].subj_0)), "Excel mark cell stays a pure mark");
});

test("classRanking: per-class PDF tables and the Excel sheet carry subject grades too", () => {
  const s = SHAPES.classRanking(data);
  const pdfRows = s.pdfSections.filter((x) => x.rows && x.columns && x.columns.some((c) => c.key === "subj_0")).flatMap((x) => x.rows);
  assert.ok(pdfRows.some((r) => r.subj_0 === "81% (A)"));
  const sh = s.excelSheets.find((x) => x.name === "Class Ranking");
  assert.ok(sh.columns.some((c) => c.header === "233 Grade"));
  assert.equal(sh.rows[0].grade_2, "A");
});

test("ranking marks with no grade attached (older data) still render a plain mark", () => {
  const d = { ...data, overall_ranking: [{ ...data.overall_ranking[0], marks: [{ percentage: 81, absent: false }, { percentage: 79, absent: false }, { percentage: 80, absent: false }] }] };
  const sec = SHAPES.overallPerformance(d).pdfSections.find((x) => x.heading === "Candidate ranking");
  assert.equal(sec.rows[0].subj_0, "81%");
});

test("gradeFor maps a percentage to the school's grade (what getSummaryReport attaches to each mark)", () => {
  const gs = [{ min: 80, max: 100, grade: "A" }, { min: 75, max: 79.99, grade: "A-" }, { min: 0, max: 74.99, grade: "E" }];
  const g = extras.gradeFor(79, gs);
  assert.ok(g && g.grade, "a grade comes back");
});
