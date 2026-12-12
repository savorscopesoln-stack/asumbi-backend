const { suite, test, assert } = require("./helpers/tinytest");
const extras = require("../utils/examReportExtras");
const { DEFAULT_GRADING_SYSTEM: GS } = require("../utils/grading");
const { SHAPES, REPORTS } = require("../controllers/mainExamExports.controller");
const { buildReportWorkbook, buildReportPdf } = require("../utils/reportExport");

/* Pure helpers behind the redone / new main-examination reports, plus a
   smoke test that every report shape renders (PDF + Excel) from an EMPTY
   response — a new examination with no marks must never crash an export. */
suite("examReportExtras.test.js");

const roll = {
  subjects: [{ subject: "Mathematics", code: "MAT" }, { subject: "English", code: "ENG" }],
  rows: [
    { student_id: 1, admission_no: "A1", name: "Ann", class: "F1 East", gender: "F", average_percentage: 80, overall_position: 1, result: "DISTINCTION",
      marks: [{ percentage: 85 }, { percentage: 75 }] },
    { student_id: 2, admission_no: "A2", name: "Ben", class: "F1 East", gender: "M", average_percentage: 45, overall_position: 2, result: "PASS",
      marks: [{ percentage: 90 }, { absent: true, percentage: 0 }] },
    { student_id: 3, admission_no: "A3", name: "Cy", class: "F1 West", gender: "M", average_percentage: null, overall_position: null,
      marks: [{ percentage: null }, { not_registered: true }] },
  ],
};

test("floor / pctOf follow the school rule (nearest whole number, update 77)", () => {
  assert.strictEqual(extras.floor(59.99), 60);
  assert.strictEqual(extras.floor(59.49), 59);
  assert.strictEqual(extras.floor(null), null);
  assert.strictEqual(extras.pctOf(2, 3), 67);
  assert.strictEqual(extras.pctOf(1, 0), null);
});

test("assignPositions: ties share a position (1, 2, 2, 4); no average = no position", () => {
  const rows = [
    { n: "a", avg: 70, tot: 700 }, { n: "b", avg: 60, tot: 600 }, { n: "c", avg: 60, tot: 600 },
    { n: "d", avg: 50, tot: 500 }, { n: "e", avg: null, tot: 0 },
  ];
  extras.assignPositions(rows, { avgKey: "avg", totalKey: "tot" });
  assert.deepStrictEqual(rows.map((r) => r.position), [1, 2, 2, 4, null]);
});

test("assignPositions: equal average, higher total ranks first", () => {
  const rows = [{ avg: 60, tot: 500 }, { avg: 60, tot: 540 }];
  extras.assignPositions(rows, { avgKey: "avg", totalKey: "tot", key: "pos" });
  assert.deepStrictEqual(rows.map((r) => r.pos), [2, 1]);
});

test("gradeFor: grade + remark from the Grading System, blanks without a mark", () => {
  const g = extras.gradeFor(90, GS);
  assert.ok(g.grade != null && g.grade !== "");
  assert.deepStrictEqual(extras.gradeFor(null, GS), { grade: null, remark: null });
});

test("computeGradeDistribution: overall bands add up; subject counts skip absent / unregistered", () => {
  const gd = extras.computeGradeDistribution(roll, GS);
  assert.strictEqual(gd.candidates, 2);
  assert.strictEqual(gd.overall.reduce((s, b) => s + b.number, 0), 2);
  const maths = gd.subjects.rows.find((r) => r.subject === "Mathematics");
  const english = gd.subjects.rows.find((r) => r.subject === "English");
  assert.strictEqual(maths.sat, 2);
  assert.strictEqual(english.sat, 1);
  assert.strictEqual(english.absent, 1);
  assert.strictEqual(Object.values(maths.counts).reduce((s, n) => s + n, 0), 2);
  assert.strictEqual(maths.mean, 88);
});

test("computeMissingMarks: absent and no-mark-yet listed, unregistered papers are not", () => {
  const mm = extras.computeMissingMarks(roll);
  assert.deepStrictEqual(mm.rows.map((r) => [r.admission_no, r.subject, r.status]), [
    ["A2", "English", "Absent"],
    ["A3", "Mathematics", "No mark yet"],
  ]);
  assert.deepStrictEqual(mm.by_subject.map((s) => [s.subject, s.absent, s.pending]), [["Mathematics", 0, 1], ["English", 1, 0]]);
});

test("computeSubjectClassMatrix: each subject's mean per class (sat marks only)", () => {
  const m = extras.computeSubjectClassMatrix(roll);
  assert.ok(m.classes.includes("F1 East"));
  const maths = m.rows.find((r) => r.subject === "Mathematics");
  assert.strictEqual(maths.by_class["F1 East"], 88);
  const english = m.rows.find((r) => r.subject === "English");
  assert.strictEqual(english.by_class["F1 East"], 75);
});

test("compareExams: matched by student id and subject name; most improved first", () => {
  const prev = {
    roll: { rows: [{ student_id: 1, average_percentage: 70, overall_position: 2 }, { student_id: 2, average_percentage: 50, overall_position: 1 }] },
    subjectAnalysis: [{ subject: "Mathematics (Optional)", mean: 80, rank: 1 }],
  };
  const cur = { roll, subjectAnalysis: [{ subject: "Mathematics", mean: 87, rank: 1 }, { subject: "English", mean: 75, rank: 2 }] };
  const c = extras.compareExams(cur, prev);
  assert.deepStrictEqual(c.students.map((s) => [s.student_id, s.change, s.movement]), [[1, 10, 1], [2, -5, -1]]);
  assert.deepStrictEqual(c.stats, { compared: 2, improved: 1, dropped: 1, unchanged: 0, new_candidates: 0, average_change: 3 });
  assert.strictEqual(c.subjects[0].change, 7);
  assert.strictEqual(c.subjects[1].change, null);
});

test("split papers: labelled with the paper, counted per paper, paired in order when compared", () => {
  const split = {
    subjects: [{ subject: "Maths", paper_label: "Paper 1", split_paper: true }, { subject: "Maths", paper_label: "Paper 2", split_paper: true }],
    rows: [{ student_id: 1, name: "Ann", class: "F1", average_percentage: 50, marks: [{ absent: true, percentage: 0 }, { percentage: 60 }] }],
  };
  const mm = extras.computeMissingMarks(split);
  assert.deepStrictEqual(mm.by_subject.map((s) => [s.subject, s.absent]), [["Maths (Paper 1)", 1]]);
  assert.strictEqual(mm.rows[0].col, undefined);
  const c = extras.compareExams(
    { roll: split, subjectAnalysis: [{ subject: "Maths", mean: 40 }, { subject: "Maths", mean: 60 }] },
    { roll: { rows: [] }, subjectAnalysis: [{ subject: "Maths", mean: 30 }, { subject: "Maths", mean: 70 }] },
  );
  assert.deepStrictEqual(c.subjects.map((s) => s.change), [10, -10]);
});

test("signed / plainText", () => {
  assert.strictEqual(extras.signed(3), "+3");
  assert.strictEqual(extras.signed(-2), "-2");
  assert.strictEqual(extras.signed(null), "—");
  assert.strictEqual(extras.plainText("<p>Solve&nbsp;<b>x</b></p><p>now</p>"), "Solve x now");
  assert.strictEqual(extras.plainText("abcdefghij", 5), "abcd…");
});

test("every main-exam report has a shape, and the 3 new reports are registered", () => {
  for (const key of ["missing-marks", "class-gender-analysis", "exam-comparison"]) assert.ok(REPORTS[key], key);
  for (const [key, cfg] of Object.entries(REPORTS)) assert.strictEqual(typeof cfg.shape, "function", key);
  assert.ok(Object.keys(SHAPES).length >= 16);
});

test("every report shape renders a PDF and a workbook from an empty response", async () => {
  const meta = { schoolName: "Test College", examinationName: "Term 3", academicYear: "2026" };
  for (const [key, cfg] of Object.entries(REPORTS)) {
    let shaped;
    try {
      shaped = cfg.shape({ success: true });
    } catch (e) {
      throw new Error(`${key}: shape threw on empty data — ${e.message}`);
    }
    assert.ok(shaped.title, `${key}: title`);
    const xlsx = await buildReportWorkbook(shaped.excelSheets, meta);
    assert.ok(Buffer.isBuffer(xlsx) && xlsx.length > 0, `${key}: workbook`);
    const pdf = await buildReportPdf({
      institution: { schoolName: "Test College" }, examinationName: "Term 3", academicYear: "2026",
      reportTitle: shaped.title, subtitle: shaped.subtitle, meta: shaped.meta, landscape: shaped.landscape !== false, sections: shaped.pdfSections,
    });
    assert.strictEqual(pdf.slice(0, 5).toString(), "%PDF-", `${key}: pdf`);
  }
});
