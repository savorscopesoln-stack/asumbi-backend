/* CBE competencies and values, CBET unit marks, profile-aware server documents,
   the multi-exam progress report and the international institution types. */
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool, makeReq, makeRes } = require("./helpers/mockPool");
const P = require("../utils/institutionProfiles");
const { getGradeForScore } = require("../utils/grading");
const W = require("../utils/profileWording");
const C = require("../utils/cbetMarks");
const comp = require("../routes/competencies");
const cbetRoute = require("../routes/cbetMarks");
const { buildProgress, progressRemarks, rankAverages } = require("../utils/progressCompare");

suite("cbeCbetProgress.test.js");

const scale = (key) => ({ ...P.gradingPreset(key) });
const profileOf = (type, opts) => P.profileFromSettings({ institutionType: type, institutionOptions: opts ? JSON.stringify(opts) : null });

/* ---------------- data ---------------- */
test("ten institution types, international ones complete, TTC still the default", () => {
  assert.deepStrictEqual(P.TYPE_KEYS, ["ttc", "primary", "junior", "senior", "tvet", "tti", "cambridge", "edexcel", "ib", "american"]);
  for (const k of P.TYPE_KEYS) {
    const t = P.DATA.types[k];
    assert.ok(["kenya", "international"].includes(t.family), `${k} family`);
    assert.ok(t.gradingPresets.includes(t.defaultGrading), `${k} default offered`);
    t.gradingPresets.forEach((g) => assert.ok(P.DATA.gradingPresets[g], `${k} preset ${g}`));
    t.rubricTemplates.forEach((r) => assert.ok(P.rubricTemplate(r), `${k} rubric ${r}`));
  }
  assert.deepStrictEqual(P.TYPE_KEYS.filter((k) => P.DATA.types[k].competencies), ["primary", "junior", "senior"]);
  assert.deepStrictEqual(P.TYPE_KEYS.filter((k) => P.DATA.types[k].cbetComponents), ["tvet"]);
  assert.strictEqual(P.catalogForUi().types.ib.family, "international");
});

test("KICD lists: 7 core competencies, 8 values, 4 levels", () => {
  assert.strictEqual(P.DATA.cbe.competencies.length, 7);
  assert.strictEqual(P.DATA.cbe.values.length, 8);
  assert.deepStrictEqual(P.DATA.cbe.levels.map(([c]) => c), ["EE", "ME", "AE", "BE"]);
  const codes = [...P.DATA.cbe.competencies, ...P.DATA.cbe.values].map(([c]) => c);
  assert.strictEqual(new Set(codes).size, codes.length);
  codes.forEach((c) => assert.ok(c.length <= 20, `${c} fits the column`));
});

test("international grading presets resolve at their cut-offs", () => {
  const ig = scale("cambridge_igcse");
  assert.strictEqual(getGradeForScore(90, ig).grade, "A*"); assert.strictEqual(getGradeForScore(89, ig).grade, "A");
  assert.strictEqual(getGradeForScore(60, ig).grade, "C"); assert.strictEqual(getGradeForScore(19, ig).grade, "U");
  const g9 = scale("gcse_9to1");
  assert.strictEqual(getGradeForScore(40, g9).grade, "4"); assert.strictEqual(getGradeForScore(9, g9).grade, "U");
  const ib = scale("ib_1to7");
  assert.strictEqual(getGradeForScore(88, ib).points, 7); assert.strictEqual(getGradeForScore(87, ib).points, 6);
  assert.strictEqual(getGradeForScore(47, ib).grade, "4"); assert.strictEqual(getGradeForScore(46, ib).grade, "3");
  const us = scale("us_letter_gpa");
  assert.strictEqual(getGradeForScore(93, us).points, 4); assert.strictEqual(getGradeForScore(90, us).grade, "A-");
  assert.strictEqual(getGradeForScore(64, us).grade, "F"); assert.strictEqual(getGradeForScore(64, us).points, 0);
  const al = scale("alevel_astar_e");
  assert.strictEqual(getGradeForScore(40, al).grade, "E"); assert.strictEqual(getGradeForScore(39, al).grade, "U");
});

test("primary school uses the 4-level scale with points and no positions", () => {
  const p = profileOf("primary");
  assert.strictEqual(p.showPositions, false);
  assert.strictEqual(p.competencies, true);
  assert.strictEqual(P.getType("primary").defaultGrading, "cbe_4level");
  assert.strictEqual(getGradeForScore(75, scale("cbe_4level")).points, 4);
});

/* ---------------- profile for documents ---------------- */
test("profileFromSettings: unknown -> TTC with positions; Finance option wins", () => {
  const t = P.profileFromSettings(null);
  assert.strictEqual(t.key, "ttc"); assert.strictEqual(t.isTtc, true); assert.strictEqual(t.showPositions, true);
  assert.strictEqual(profileOf("junior").showPositions, false);
  assert.strictEqual(profileOf("junior", { showPositions: true }).showPositions, true);
  assert.strictEqual(profileOf("tvet").layout, "competence");
});

const sampleShape = () => ({
  title: "Class Results — 3A",
  meta: [["Subjects", 3]],
  excelSheets: [
    { name: "Class Ranking", title: "Class Performance Ranking", columns: [{ header: "Position", key: "class_position" }, { header: "Name", key: "name" }, { header: "Subject", key: "subject" }, { header: "Grade", key: "grade" }], rows: [{ class_position: 1, name: "Zed" }, { class_position: 2, name: "Amy" }] },
    { name: "Overall Ranking", title: "Overall Performance — Candidate Ranking", columns: [{ header: "Position", key: "overall_position" }, { header: "Name", key: "name" }], rows: [] },
    { name: "Student Info", title: "x", columns: [{ header: "Field", key: "label" }, { header: "Value", key: "value" }], rows: [{ label: "Class position", value: "1 of 2" }, { label: "Subjects Completed", value: 3 }] },
  ],
  pdfSections: [
    { fields: [["Candidate", "Amy"], ["Class position", "1 of 2"], ["Overall position", "3 of 9"]] },
    { heading: "Mark sheet", aside: "Ranked by average", columns: [{ header: "Pos", key: "class_position" }, { header: "Name", key: "name" }], rows: [{ class_position: 1, name: "Zed" }, { class_position: 2, name: "Amy" }] },
    { heading: "Subjects ranked by mean", columns: [{ header: "Rank", key: "rank" }, { header: "Subject", key: "subject" }], rows: [{ rank: 1, subject: "Maths" }] },
    { stats: [{ label: "Pass rate", value: "50%", sub: "Pass mark 50%" }] },
    { signatures: ["Class teacher", "Principal"] },
  ],
});

test("applyProfileToShape: TTC is returned untouched", () => {
  const s = sampleShape();
  assert.strictEqual(W.applyProfileToShape(s, profileOf("ttc")), s);
});

test("applyProfileToShape: junior school wording, no learner positions, alphabetical lists", () => {
  const out = W.applyProfileToShape(sampleShape(), profileOf("junior"));
  const sheet = out.excelSheets[0];
  assert.deepStrictEqual(sheet.columns.map((c) => c.header), ["Name", "Learning area", "Level"]);
  assert.deepStrictEqual(sheet.rows.map((r) => r.name), ["Amy", "Zed"]);
  assert.strictEqual(sheet.name, "Class Results");
  assert.strictEqual(sheet.title, "Class Results");
  assert.strictEqual(out.excelSheets[1].name, "Candidate Results");
  assert.deepStrictEqual(out.excelSheets[2].rows.map((r) => r.label), ["Learning areas Completed"]);
  assert.deepStrictEqual(out.pdfSections[0].fields.map(([k]) => k), ["Candidate"]);
  assert.deepStrictEqual(out.pdfSections[1].columns.map((c) => c.key), ["name"]);
  assert.strictEqual(out.pdfSections[1].aside, "In alphabetical order");
  // ranks of SUBJECTS are not learner positions
  assert.deepStrictEqual(out.pdfSections[2].columns.map((c) => c.header), ["Rank", "Learning area"]);
  assert.strictEqual(out.pdfSections[2].heading, "Learning areas ranked by mean");
  assert.deepStrictEqual(out.meta, [["Learning areas", 3]]);
});

test("applyProfileToShape: TVET says trainee / unit / rating / competence rate; TTI keeps positions", () => {
  const out = W.applyProfileToShape(sampleShape(), profileOf("tvet"));
  assert.strictEqual(out.excelSheets[0].columns.find((c) => c.key === "grade").header, "Rating");
  assert.strictEqual(out.excelSheets[0].columns.find((c) => c.key === "subject").header, "Unit of competency");
  assert.strictEqual(out.pdfSections[3].stats[0].label, "Competence rate");
  assert.strictEqual(out.pdfSections[3].stats[0].sub, "Competence mark 50%");
  assert.deepStrictEqual(out.pdfSections[4].signatures, ["Class trainer", "Principal"]);
  const tti = W.applyProfileToShape(sampleShape(), profileOf("tti"));
  assert.ok(tti.excelSheets[0].columns.some((c) => c.key === "class_position"));
  assert.strictEqual(tti.excelSheets[0].columns.find((c) => c.key === "subject").header, "Unit");
});

test("applyProfileToShape: positions switched off on a TTC hides them but keeps TTC wording", () => {
  const out = W.applyProfileToShape(sampleShape(), profileOf("ttc", { showPositions: false }));
  assert.ok(!out.excelSheets[0].columns.some((c) => c.key === "class_position"));
  assert.strictEqual(out.excelSheets[0].columns.find((c) => c.key === "subject").header, "Subject");
});

test("applyProfileToShape works on the real class-results export shape", () => {
  const { SHAPES } = require("../controllers/mainExamExports.controller");
  const shaped = SHAPES.classResults({ class: { name: "G7" }, subjects: [{ subject: "Maths" }], pass_mark: 41, rows: [
    { class_position: 1, name: "Zed", admission_no: "2", subjects: [{ percentage: 80 }], average_percentage: 80, result: "EE" },
    { class_position: 2, name: "Amy", admission_no: "1", subjects: [{ percentage: 50 }], average_percentage: 50, result: "ME" },
  ] });
  const out = W.applyProfileToShape(shaped, profileOf("junior"));
  const table = out.pdfSections.find((s) => Array.isArray(s.columns));
  assert.ok(!table.columns.some((c) => c.key === "class_position"));
  assert.deepStrictEqual(table.rows.map((r) => r.name), ["Amy", "Zed"]);
});

test("documentWords: TTC transcript wording unchanged; CBE / CBET / GPA wording", () => {
  const t = W.documentWords(profileOf("ttc"));
  assert.strictEqual(t.transcriptTitle, "STUDENT ACADEMIC TRANSCRIPT");
  assert.deepStrictEqual(t.headers, ["SUBJECT", "MARKS %", "POINTS", "DESCRIPTION"]);
  assert.strictEqual(t.pointsLabel, "Aggregate Points");
  const j = W.documentWords(profileOf("junior"));
  assert.strictEqual(j.transcriptTitle, "LEARNER ACADEMIC TRANSCRIPT");
  assert.deepStrictEqual(j.headers, ["LEARNING AREA", "MARKS %", "LEVEL", "DESCRIPTION"]);
  assert.strictEqual(j.pointsLabel, "Total Points");
  const v = W.documentWords(profileOf("tvet"));
  assert.deepStrictEqual(v.headers.slice(2), ["RATING", "COMPETENCE"]);
  assert.strictEqual(v.showPointsTotal, false);
  assert.strictEqual(W.documentWords(profileOf("american")).pointsLabel, "GPA");
});

test("transcript PDF renders for a junior school and a TVET profile", async () => {
  const { buildTranscriptPdf } = require("../utils/transcriptPdf");
  const page = {
    student: { name: "Amy", admissionNo: "1", studentClass: "Grade 7" },
    generalRemarks: "",
    exams: [{ examName: "End term", term: "Term 1", academic_year: 2026, average: 70, overallResult: "MEETING EXPECTATION", totalMarks: 140, totalPossible: 200, aggregatePoints: 12, gpa: 6,
      subjects: [{ subjectName: "Maths", percentage: 80, grade: "EE2", bandPoints: 7, points: "Exceeding Expectation", result: "EXCEEDING" }, { subjectName: "English", percentage: 60, grade: "ME1", bandPoints: 5, points: "Meeting Expectation", result: "MEETING" }] }],
  };
  for (const type of ["junior", "tvet", "ttc"]) {
    const buf = await buildTranscriptPdf({ institution: { schoolName: "X", profile: profileOf(type) }, officials: [], classTeachers: [], title: "End term", subtitle: "", students: [page] });
    assert.ok(Buffer.isBuffer(buf) && buf.length > 1000, `${type} pdf`);
  }
});

/* ---------------- CBET ---------------- */
test("CBET: formative 60 / summative 40 per component, weighted overall", () => {
  const r = C.computeUnit({ formativeTheory: 50, summativeTheory: 40, formativePractical: 70, summativePractical: 60, theoryWeight: 30 });
  assert.strictEqual(r.theory, 46); // 30 + 16
  assert.strictEqual(r.practical, 66); // 42 + 24
  assert.strictEqual(r.overall, 60); // 13.8 + 46.2
  assert.strictEqual(r.competent, true); assert.strictEqual(r.status, "C");
});

test("CBET: competent needs theory >= 40, practical >= 50 and overall >= 50", () => {
  const lowTheory = C.computeUnit({ formativeTheory: 30, summativeTheory: 30, formativePractical: 90, summativePractical: 90, theoryWeight: 10 });
  assert.strictEqual(lowTheory.overall, 84); assert.strictEqual(lowTheory.competent, false);
  assert.deepStrictEqual(lowTheory.reasons, ["theory below 40"]);
  assert.strictEqual(C.ratingFor(lowTheory, () => ({ label: "Attained Mastery" })), "Not Yet Competent");
  const lowPrac = C.computeUnit({ formativeTheory: 90, summativeTheory: 90, formativePractical: 49, summativePractical: 49, theoryWeight: 50 });
  assert.deepStrictEqual(lowPrac.reasons, ["practical below 50"]);
  const edge = C.computeUnit({ formativeTheory: 40, summativeTheory: 40, formativePractical: 50, summativePractical: 50, theoryWeight: 30 });
  assert.strictEqual(edge.competent, false); // overall 47
  assert.deepStrictEqual(edge.reasons, ["overall below 50"]);
  const ok = C.computeUnit({ formativeTheory: 40, summativeTheory: 40, formativePractical: 54, summativePractical: 54, theoryWeight: 30 });
  assert.strictEqual(ok.overall, 49.8); assert.strictEqual(ok.competent, false);
});

test("CBET: missing marks are incomplete; a practical-only unit needs no theory", () => {
  assert.strictEqual(C.computeUnit({ formativeTheory: 60, formativePractical: 60, summativePractical: 60, theoryWeight: 30 }).status, "INCOMPLETE");
  const pr = C.computeUnit({ formativePractical: 70, summativePractical: 70, theoryWeight: 0 });
  assert.strictEqual(pr.overall, 70); assert.strictEqual(pr.competent, true);
  assert.strictEqual(C.cleanTheoryWeight("abc"), 30); assert.strictEqual(C.cleanTheoryWeight(101), 30);
  assert.ok(Number.isNaN(C.cleanMark(101))); assert.strictEqual(C.cleanMark(""), null); assert.strictEqual(C.cleanMark("55.555"), 55.56);
});

test("CBET save validation", () => {
  assert.strictEqual(cbetRoute.validateSave({}).ok, false);
  const base = { className: "ICT L6", subjectId: 3, year: 2026, term: "Term 1", theoryWeight: 40 };
  assert.match(cbetRoute.validateSave({ ...base, marks: [{ studentId: 1, formativeTheory: 120 }] }).message, /between 0 and 100/);
  const v = cbetRoute.validateSave({ ...base, marks: [{ studentId: 1, formativeTheory: 60, summativePractical: "" }] });
  assert.strictEqual(v.ok, true); assert.strictEqual(v.value.theoryWeight, 40);
  assert.strictEqual(v.value.marks[0].summativePractical, null);
});

test("student CBET units: latest term, computed results, rating capped at NYC", async () => {
  const { pool } = makeMockPool([
    ["SELECT TOP 1 academic_year, term FROM cbet_unit_marks", () => [{ academic_year: 2026, term: "Term 2" }]],
    ["FROM cbet_unit_marks m LEFT JOIN Subjects", () => [
      { subject_id: 1, subjectName: "Welding", formative_theory: 30, summative_theory: 30, formative_practical: 90, summative_practical: 90, theory_weight: 10 },
      { subject_id: 2, subjectName: "Drawing", formative_theory: 85, summative_theory: 85, formative_practical: 85, summative_practical: 85, theory_weight: 30 },
    ]],
    ["GradingSystem", () => []],
  ]);
  const res = makeRes(); res.set = () => res;
  await cbetRoute.studentCbetUnits(makeReq({ pool, query: { studentId: "5" } }), res);
  assert.deepStrictEqual(res.body.period, { year: 2026, term: "Term 2" });
  const [drawing, welding] = res.body.units;
  assert.strictEqual(welding.status, "NYC"); assert.strictEqual(welding.rating, "Not Yet Competent");
  assert.strictEqual(drawing.status, "C");
});

/* ---------------- competencies ---------------- */
test("competency save validation: levels, items, notes", () => {
  const base = { className: "Grade 7", year: 2026, term: "Term 1" };
  assert.match(comp.validateSave({ ...base, changes: [{ studentId: 1, itemCode: "cc_comm", level: "XX" }] }).message, /not a valid level/);
  assert.match(comp.validateSave({ ...base, changes: [{ studentId: 1, itemCode: "nope", level: "EE" }] }).message, /Unknown item/);
  assert.match(comp.validateSave({ ...base, term: "Term; DROP" , changes: [{ studentId: 1, itemCode: "cc_comm", level: "EE" }] }).message, /valid term/);
  const ok = comp.validateSave({ ...base, changes: [{ studentId: 1, itemCode: "v_love", level: "me" }, { studentId: 1, itemCode: "cc_dl", level: "" }, { studentId: 1, itemCode: "co_curricular", note: "  Football  " }] });
  assert.strictEqual(ok.ok, true);
  assert.deepStrictEqual(ok.value.changes.map((c) => [c.level, c.note]), [["ME", null], [null, null], [null, "Football"]]);
});

test("competency rows group into ratings and notes", () => {
  const g = comp.groupRows([
    { student_id: 4, item_code: "cc_comm", level: "EE" }, { student_id: 4, item_code: "co_curricular", note: "Choir" },
    { student_id: 5, item_code: "v_unity", level: "AE" }, { student_id: 5, item_code: "v_peace", level: null },
  ]);
  assert.deepStrictEqual(g.ratings, { 4: { cc_comm: "EE" }, 5: { v_unity: "AE" } });
  assert.deepStrictEqual(g.notes, { 4: { co_curricular: "Choir" } });
});

test("student competencies: falls back to the most recently rated term", async () => {
  const { pool, log } = makeMockPool([
    ["SELECT TOP 1 academic_year, term FROM learner_competency_ratings", () => [{ academic_year: 2026, term: "Term 3" }]],
    ["FROM learner_competency_ratings WHERE student_id = @s AND academic_year", () => [{ student_id: 9, item_code: "cc_se", level: "ME" }, { student_id: 9, item_code: "teacher_remark", note: "Keep it up" }]],
  ]);
  const res = makeRes(); res.set = () => res;
  await comp.studentCompetencies(makeReq({ pool, query: { studentId: "9" } }), res);
  assert.deepStrictEqual(res.body.period, { year: 2026, term: "Term 3" });
  assert.deepStrictEqual(res.body.ratings, { cc_se: "ME" });
  assert.deepStrictEqual(res.body.notes, { teacher_remark: "Keep it up" });
  assert.strictEqual(res.body.catalog.competencies.length, 7);
  assert.ok(log.some((l) => l.inputs.t === "Term 3"));
});

/* ---------------- progress report ---------------- */
const page3 = () => ({
  student: { id: 1, name: "Amy" },
  exams: [
    { mainExaminationId: 12, startDate: "2026-07-01", examName: "Mid term 2", term: "Term 2", academic_year: 2026, average: 62.9, overallResult: "ME", aggregatePoints: 11,
      subjects: [{ subjectName: "Maths", percentage: 70.5, grade: "ME1" }, { subjectName: "English", percentage: 55, grade: "ME2" }] },
    { mainExaminationId: 10, startDate: "2026-03-01", examName: "Opener", term: "Term 1", academic_year: 2026, average: 50, overallResult: "ME", aggregatePoints: 10,
      subjects: [{ subjectName: "Maths", percentage: 60, grade: "ME1" }, { subjectName: "English", percentage: 40, grade: "AE1" }] },
    { mainExaminationId: 15, startDate: "2026-10-01", examName: "End year", term: "Term 3", academic_year: 2026, average: 58, overallResult: "ME", aggregatePoints: 10,
      subjects: [{ subjectName: "Maths", percentage: 65, grade: "ME1" }, { subjectName: "English", absent: true }, { subjectName: "Science (Optional)", percentage: 77, grade: "EE2" }] },
  ],
});

test("progress: exams in date order with change against the previous exam", () => {
  const p = buildProgress(page3(), { showPositions: false, totals: "points" });
  assert.deepStrictEqual(p.exams.map((e) => e.name), ["Opener", "Mid term 2", "End year"]);
  assert.deepStrictEqual(p.exams.map((e) => e.average), [50, 63, 58]);
  assert.deepStrictEqual(p.exams.map((e) => e.change), [null, 13, -5]);
  assert.deepStrictEqual(p.exams.map((e) => e.trend), [null, "up", "down"]);
  assert.ok(p.exams.every((e) => e.position === null));
  assert.strictEqual(p.overall.changeSinceLast, -5);
  assert.strictEqual(p.overall.changeSinceFirst, 8);
  assert.deepStrictEqual(p.overall.best, { name: "Mid term 2", average: 63 });
});

test("progress: subjects across exams, absent papers skipped for the change", () => {
  const p = buildProgress(page3(), { showPositions: false });
  const maths = p.subjects.find((s) => s.name === "Maths");
  assert.deepStrictEqual(maths.cells.map((c) => c.pct), [60, 71, 65]);
  assert.strictEqual(maths.change, -6); assert.strictEqual(maths.trend, "down");
  assert.deepStrictEqual(maths.best, { pct: 71, exam: "Mid term 2" }); assert.strictEqual(maths.mean, 65);
  const eng = p.subjects.find((s) => s.name === "English");
  assert.strictEqual(eng.cells[2].absent, true);
  assert.strictEqual(eng.change, 15); assert.strictEqual(eng.trend, "up"); // 40 -> 55, the absent paper is not a 0
  const sci = p.subjects.find((s) => /Science/.test(s.name));
  assert.strictEqual(sci.change, null); assert.strictEqual(sci.trend, null);
  assert.match(progressRemarks(p), /fell by 5 marks/);
  assert.match(progressRemarks(p), /Improved in English/);
});

test("progress: class positions only when positions are on; ties share a place", () => {
  const ranks = rankAverages(new Map([[1, 70.2], [2, 70.4], [3, 55], [4, null]]));   // both show as 70: a tie
  assert.deepStrictEqual(ranks.get(1), { position: 1, size: 3 });
  assert.deepStrictEqual(ranks.get(2), { position: 1, size: 3 });
  assert.deepStrictEqual(ranks.get(3), { position: 3, size: 3 });
  assert.strictEqual(ranks.get(4), undefined);
  const positions = new Map([[10, { position: 4, size: 30 }], [12, { position: 2, size: 30 }]]);
  const on = buildProgress(page3(), { showPositions: true, positions });
  assert.deepStrictEqual(on.exams.map((e) => e.position), [4, 2, null]);
  const off = buildProgress(page3(), { showPositions: false, positions });
  assert.deepStrictEqual(off.exams.map((e) => e.position), [null, null, null]);
});

test("progress PDF sections: no position column unless positions are on; TVET wording", () => {
  const { learnerSections } = require("../controllers/progressReport.controller");
  const L = { student: { name: "Amy", admissionNo: "1", studentClass: "G7" }, progress: buildProgress(page3(), { showPositions: false, totals: "points" }), remarks: "x" };
  const junior = profileOf("junior");
  const secs = learnerSections(L, { profile: junior, words: W.documentWords(junior) }, true);
  const examTable = secs.find((s) => s.heading === "Examinations compared");
  assert.ok(!examTable.columns.some((c) => c.key === "position"));
  assert.ok(examTable.columns.some((c) => c.header === "Total Points"));
  const subj = secs.find((s) => /across examinations/.test(s.heading || ""));
  assert.strictEqual(subj.heading, "Learning areas across examinations");
  assert.strictEqual(subj.rows.find((r) => r.name === "Maths").e1, "71 ME1");
  const ttc = profileOf("ttc");
  const L2 = { ...L, progress: buildProgress(page3(), { showPositions: true, positions: new Map([[10, { position: 1, size: 5 }]]) }) };
  const ttcSecs = learnerSections(L2, { profile: ttc, words: W.documentWords(ttc) }, true);
  assert.ok(ttcSecs.find((s) => s.heading === "Examinations compared").columns.some((c) => c.key === "position"));
  // update 22: subjects are listed by code, then name (none of these have a code, so: English, Maths, Science)
  const ttcRows = ttcSecs.find((s) => /across examinations/.test(s.heading || "")).rows;
  assert.deepStrictEqual(ttcRows.map((r) => r.name), ["English", "Maths", "Science (Optional)"]);
  assert.strictEqual(ttcRows.find((r) => r.name === "Maths").e0, "60");
});
