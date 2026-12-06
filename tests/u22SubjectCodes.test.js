/* Update 22: subject codes on every report that lists subjects, subjects in code order (smallest first),
   exam codes from the subject's own code (Subjects.code), the transcript CODE column, and the report header
   whose detail labels no longer wrap over the next row. */
process.env.DOC_PROTECT = process.env.DOC_PROTECT || "0";
const { suite, test, assert } = require("./helpers/tinytest");
const { pdfText } = require("./helpers/pdfText");
const { compareSubjectCodes, sortByCode } = require("../utils/subjectOrder");
const { assignSubjectCodes } = require("../controllers/mainExamAnalytics.controller");

suite("u22SubjectCodes.test.js");

test("subjectOrder: numeric-aware, smallest code first, no-code subjects last by name, stable", () => {
  const list = [
    { code: "233", name: "Chemistry" }, { code: "", name: "Life skills" }, { code: "101", name: "English" },
    { code: "9822E", name: "Option E" }, { code: "121", name: "Mathematics" }, { code: null, name: "Assembly" },
    { code: "9811", name: "Option A" }, { code: "231/2", name: "Biology P2" }, { code: "231/1", name: "Biology P1" },
  ];
  assert.deepEqual(sortByCode(list).map((s) => s.code || s.name),
    ["101", "121", "231/1", "231/2", "233", "9811", "9822E", "Assembly", "Life skills"]);
  assert.ok(compareSubjectCodes("102", "11") > 0, "102 after 11 (numbers, not text)");
  assert.equal(compareSubjectCodes(" 101 ", "101"), 0);
  const tie = [{ code: "101", name: "A", k: 1 }, { code: "101", name: "A", k: 2 }];
  assert.deepEqual(sortByCode(tie).map((x) => x.k), [1, 2], "stable");
  assert.deepEqual(sortByCode([{ subjectCode: "2" }, { subjectCode: "1" }], { code: (s) => s.subjectCode }).map((s) => s.subjectCode), ["1", "2"]);
  assert.deepEqual(sortByCode(null), []);
});

test("assignSubjectCodes: the subject's own code wins over a generated one; papers become 231/1, 231/2", () => {
  const t = (h) => new Date(2026, 9, 1, h);
  const subjects = [
    { session_id: 1, subject: "English", subject_code: "101", start_time: t(8) },
    { session_id: 2, subject: "Biology", subject_code: "231", paper_label: "Paper 2", start_time: t(9) },
    { session_id: 3, subject: "Biology", subject_code: "231", paper_label: "Paper 1", start_time: t(10) },
    { session_id: 4, subject: "Home Science", subject_code: null, start_time: t(11) },
    { session_id: 5, subject: "Mathematics", subject_code: "121", report_code: "MATHS", start_time: t(12) },
  ];
  const codes = assignSubjectCodes(subjects);
  assert.equal(codes.get(1), "101");
  assert.equal(codes.get(2), "231/2", "the paper number, not the schedule order");
  assert.equal(codes.get(3), "231/1");
  assert.equal(codes.get(4), "HOME", "no own code: generated as before");
  assert.equal(codes.get(5), "MATHS", "an admin code still wins");
  const gen = assignSubjectCodes(subjects, { ignoreOverrides: true });
  assert.equal(gen.get(5), "121", "without overrides: the subject's own code");
});

test("assignSubjectCodes: papers without numbers are numbered in schedule order; a clash falls back to a generated code", () => {
  const t = (h) => new Date(2026, 9, 1, h);
  const codes = assignSubjectCodes([
    { session_id: 7, subject: "Physics", subject_code: "232", start_time: t(10) },
    { session_id: 6, subject: "Physics", subject_code: "232", start_time: t(8) },
    { session_id: 8, subject: "Agriculture", subject_code: "443", start_time: t(9) },
    { session_id: 9, subject: "Art", report_code: "443", start_time: t(7) },
  ]);
  assert.equal(codes.get(6), "232/1");
  assert.equal(codes.get(7), "232/2");
  assert.equal(codes.get(9), "443");
  assert.equal(codes.get(8), "AGRI", "443 is the admin's code for Art");
});

test("transcript PDF: a CODE column, subjects in code order", async () => {
  const { buildTranscriptPdf } = require("../utils/transcriptPdf");
  const page = { student: { id: 1, name: "Jane Achieng", studentClass: "Form 3 East" }, generalRemarks: "",
    exams: [{ examName: "End of Term 1", term: "Term 1", academic_year: 2026, average: 64, overallResult: "CREDIT", totalMarks: 192, totalPossible: 300,
      subjects: [
        { subjectCode: "233", subjectName: "Chemistry", percentage: 49, grade: "D+", points: "D+", result: "PASS" },
        { subjectCode: "101", subjectName: "English", percentage: 72, grade: "B+", points: "B+", result: "CREDIT" },
        { subjectCode: "121", subjectName: "Mathematics", percentage: 81, grade: "A", points: "A", result: "CREDIT" },
      ] }] };
  const buf = await buildTranscriptPdf({ institution: { schoolName: "Kisumu Hills" }, officials: [], classTeachers: [], title: "End of Term 1", subtitle: "", students: [page], protect: false });
  const text = await pdfText(buf);
  assert.ok(/CODE/.test(text), "CODE column");
  const i101 = text.indexOf("English"), i121 = text.indexOf("Mathematics"), i233 = text.indexOf("Chemistry");
  assert.ok(i101 > -1 && i101 < i121 && i121 < i233, `code order: ${i101} ${i121} ${i233}`);
  ["101", "121", "233"].forEach((c) => assert.ok(text.includes(c), `code ${c}`));
});

test("report card: subjects in code order with their codes", async () => {
  const { buildReportCardsPdf, normaliseCard } = require("../utils/docKit/reportCard");
  const card = normaliseCard({ title: "Report Form", learner: { name: "Jane Achieng", className: "Form 3 East", admissionNo: "041" }, exam: { name: "End of Term 1", year: "2026" }, maxPoints: 12,
    subjects: [{ name: "Chemistry", code: "233", score: 49, grade: "D+", points: 4 }, { name: "English", code: "101", score: 72, grade: "B+", points: 10 }, { name: "Mathematics", code: "121", score: 81, grade: "A", points: 12 }],
    summary: { mean: 67, grade: "B", result: "CREDIT", totalMarks: 202, maxMarks: 300 } });
  assert.deepEqual(card.subjects.map((s) => s.code), ["101", "121", "233"]);
  const text = await pdfText(await buildReportCardsPdf({ institution: { schoolName: "Kisumu Hills" }, cards: [card], protect: false }));
  const e = text.indexOf("English"), m = text.indexOf("Mathematics"), c = text.indexOf("Chemistry");
  assert.ok(e > -1 && e < m && m < c, "order on the card");
  assert.ok(text.includes("CODE"), "CODE column");
});

test("progress report: subjects in code order", () => {
  const { buildProgress } = require("../utils/progressCompare");
  const exam = (id, date) => ({ mainExaminationId: id, examName: `Exam ${id}`, exam_date: date, average: 60,
    subjects: [{ subjectCode: "233", subjectName: "Chemistry", percentage: 50 }, { subjectCode: "101", subjectName: "English", percentage: 70 }, { subjectName: "Life skills", percentage: 80 }, { subjectCode: "121", subjectName: "Mathematics", percentage: 60 }] });
  const p = buildProgress({ exams: [exam(1, "2026-03-01"), exam(2, "2026-07-01")] });
  const names = (p.subjects || p.rows || []).map((s) => s.name || s.subject || s.subjectName);
  assert.ok(names.length >= 4, `rows: ${JSON.stringify(names)}`);
  assert.deepEqual(names.slice(0, 4), ["English", "Mathematics", "Chemistry", "Life skills"]);
});

test("report header: long detail labels are fitted, never wrapped over the next row", async () => {
  const { buildReportPdf } = require("../utils/reportExport");
  const buf = await buildReportPdf({
    institution: { schoolName: "St. Mary's Kisumu Hills Girls' National Secondary School" },
    examinationName: "End of Term 2 Examination 2026", academicYear: 2026, reportTitle: "Candidate Result Slip", subtitle: "Jane Achieng Otieno",
    meta: [["Learners per grade", "12"], ["Examination", "End of Term 2"], ["Class teacher", "Mrs. Akinyi Otieno Wanjiru"]],
    sections: [{ heading: "Subjects", head: ["Code", "Subject"], body: [["101", "English"]] }],
  });
  const text = await pdfText(buf);
  assert.ok(text.includes("LEARNERS PER GRADE"), "the label stays on one line");
  assert.ok(text.includes("EXAMINATION"), "the next label is intact");
});
