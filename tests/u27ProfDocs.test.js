/* Update 27: Professional Documents (schemes of work, lesson plans, records of work) for all 10 school types,
   the built-in KICD curriculum library, the HoD / Deputy approval workflow and the PDF / Word / Excel exports. */
process.env.DOC_PROTECT = "0";
const { suite, test, assert } = require("./helpers/tinytest");
suite("u27ProfDocs.test.js");
const JSZip = require("jszip");
const F = require("../utils/profDocFormats");
const G = require("../utils/profDocsGen");
const LIB = require("../utils/curriculumLibrary");
const X = require("../utils/profDocExport");
const P = require("../utils/institutionProfiles");
const { pdfText } = require("./helpers/pdfText");
const router = require("../routes/profDocs");

const TYPES = ["primary", "junior", "senior", "ttc", "tvet", "tti", "cambridge", "edexcel", "ib", "american"];
const CANON = new Set(["week", "lesson", "strand", "subStrand", "subNo", "slo", "kiq", "exp", "resources", "assessment", "reflection", "trainer", "references", "differentiation", "atl", "date", "workDone", "sign"]);

/* ---------------- formats ---------------- */
test("formats: every school type has its own scheme, lesson plan and record format with known columns", () => {
  for (const t of TYPES) {
    const f = F.formatForType(t);
    assert.ok(f && f.scheme && f.lesson && f.record, t);
    for (const c of [...f.scheme.columns, ...f.record.columns]) assert.ok(CANON.has(c.key), `${t}: unknown column ${c.key}`);
    assert.ok(f.lesson.steps.columns.length >= 3 && f.lesson.steps.defaults.length >= 3, `${t}: lesson procedure`);
    assert.ok(f.defaults.lessonMinutes > 0, t);
  }
  assert.equal(F.formatForType("tvet").words.subStrand, "Session title");
  assert.equal(F.formatForType("tti").words.strand, "Topic");
  assert.ok(F.formatForType("ib").scheme.header.some((h) => h.key === "statementOfInquiry"));
  assert.ok(F.formatForType("tvet").lesson.steps.columns.some((c) => c.key === "trainee"));
  assert.equal(F.formatForType("nonsense").key, "dte");
  assert.deepEqual(F.defaultTerm(new Date(2026, 10, 30)), { term: 1, year: 2027 });
  assert.deepEqual(F.defaultTerm(new Date(2026, 4, 3)), { term: 2, year: 2026 });
});

/* ---------------- library ---------------- */
test("library: KICD designs load, keys are safe, Grade 7 Mathematics has its strands and outcomes", () => {
  const idx = LIB.builtinIndex();
  assert.ok(idx.length >= 100, `designs: ${idx.length}`);
  assert.ok(idx.filter((d) => LIB.systemOf(d) === "cbe").every((d) => d.grade >= -1 && d.grade <= 12 && d.subject));
  const d = LIB.builtinDesign("g7-mathematics");
  assert.ok(d && d.strands.length >= 5);
  const subs = d.strands.flatMap((s) => s.subs);
  assert.ok(subs.length >= 15 && subs.every((s) => s.no && s.lessons > 0));
  assert.ok(subs[0].slo.length > 3 && subs[0].kiq.length >= 1);
  assert.equal(LIB.builtinDesign("../../etc/passwd"), null);
  assert.equal(LIB.builtinDesign("g7-not-a-subject"), null);
  for (const g of [1, 4, 7, 9, 10]) assert.ok(idx.some((x) => x.grade === g), `grade ${g}`);
});

/* ---------------- generation ---------------- */
const DESIGN = { strands: [
  { no: "1.0", name: "Numbers", subs: [{ no: "1.1", name: "Whole numbers", lessons: 4, slo: ["a", "b", "c", "d", "e", "f"], exp: ["e1", "e2"], kiq: ["Why?"] }, { no: "1.2", name: "Fractions", lessons: 3, slo: ["x"], exp: [], kiq: [] }] },
  { no: "2.0", name: "Algebra", subs: [{ no: "2.1", name: "Expressions", lessons: 5, slo: ["y"], exp: ["z"], kiq: ["How?"] }] },
] };
test("generateScheme: lessons spread over weeks, outcomes divided, breaks skipped, overflow reported", () => {
  const g = G.generateScheme({ design: DESIGN, weeks: 3, lessonsPerWeek: 3, breaks: [{ week: 2, label: "Half term" }] });
  assert.equal(g.totalLessons, 12);
  assert.equal(g.capacity, 6);
  assert.equal(g.placedLessons, 6);
  assert.equal(g.rows.length, 7);
  assert.equal(g.rows[3].break, "Half term");
  assert.equal(g.rows[0].week, 1); assert.equal(g.rows[4].week, 3);
  assert.deepEqual(g.rows[0].slo, ["a"]); // 6 outcomes over 4 lessons
  assert.ok(g.rows.slice(0, 3).every((r) => r.subNo === "1.1"));
  assert.equal(g.rows[0].part, "1/4");
  assert.deepEqual(g.unplaced.map((u) => [u.no, u.lessons]), [["1.2", 1], ["2.1", 5]]);
  const all = G.generateScheme({ design: DESIGN, weeks: 5, lessonsPerWeek: 3, subNos: ["2.1"] });
  assert.equal(all.totalLessons, 5);
  assert.equal(all.rows.filter((r) => r.subStrand === "Revision / catch-up").length, 10);
  const o = G.generateScheme({ design: DESIGN, weeks: 2, lessonsPerWeek: 5, subNos: ["1.2"], lessonsOverride: { "1.2": 7 } });
  assert.equal(o.totalLessons, 7);
});
test("recordFromScheme and lessonPlanFromRow use the scheme content", () => {
  const g = G.generateScheme({ design: DESIGN, weeks: 2, lessonsPerWeek: 2, breaks: [{ week: 2, label: "Exams" }] });
  const rec = G.recordFromScheme(g.rows);
  assert.equal(rec.length, 3);
  assert.equal(rec[0].subStrand, "Whole numbers");
  assert.equal(rec[0].workDone, "a"); // 6 outcomes over 4 lessons: the first lesson takes one
  assert.equal(rec[2].break, "Exams");
  for (const t of TYPES) {
    const plan = G.lessonPlanFromRow(g.rows[0], F.formatForType(t));
    assert.deepEqual(plan.sections.slo, ["a"], t);
    assert.ok(plan.steps.length >= 3, t);
    const keys = F.formatForType(t).lesson.steps.columns.map((c) => c.key);
    const filled = plan.steps.flatMap((s) => Object.keys(s).filter((k) => s[k] && !["stage", "time"].includes(k)));
    assert.ok(filled.length && filled.every((k) => keys.includes(k)), `${t}: steps fill ${filled}`);
  }
});
test("matchDesign: class names and subject nicknames find the library design", () => {
  const idx = LIB.builtinForSystem("cbe"); // what a CBE school's library holds (colleges get the DTE designs instead)
  assert.equal(G.matchDesign(idx, { className: "Grade 7 East", subject: "Maths" }).key, "g7-mathematics");
  assert.equal(G.matchDesign(idx, { className: "G8B", subject: "Integrated Science" }).grade, 8);
  assert.equal(G.matchDesign(idx, { className: "Grade 9 North", subject: "Pre-Technical Studies" }).grade, 9);
  assert.equal(G.matchDesign(idx, { className: "Grade 5", subject: "Science and Technology" }).grade, 5);
  assert.equal(G.matchDesign(idx, { className: "Grade 10 S1", subject: "Physics" }).key, "g10-physics");
  assert.equal(G.matchDesign(idx, { className: "Form 3 East", subject: "Mathematics" }), null); // 8-4-4 class names: no grade, no KICD guess
  assert.equal(G.matchDesign([{ key: "school-1", grade: null, subject: "Electrical Installation" }], { className: "Level 5 A", subject: "Electrical installation" }).key, "school-1");
  assert.equal(G.gradeOf("PP2"), 0);
  assert.equal(G.gradeOf("Grade 4"), 4);
});
test("cleanRows / cleanPlan / cleanDesign bound what a browser sends", () => {
  const rows = G.cleanRows(Array.from({ length: 900 }, () => ({ week: 1, slo: Array(50).fill("x".repeat(900)), evil: "<script>", strand: "s".repeat(5000) })));
  assert.equal(rows.length, G.MAX_ROWS);
  assert.equal(rows[0].slo.length, 20);
  assert.equal(rows[0].slo[0].length, 600);
  assert.equal(rows[0].strand.length, 2000);
  assert.ok(!("evil" in rows[0]));
  const p = G.cleanPlan({ fields: { "bad key": 1, date: "2027-01-06" }, sections: { slo: ["a"] }, steps: Array(40).fill({ stage: "x" }) });
  assert.deepEqual(Object.keys(p.fields), ["date"]);
  assert.equal(p.steps.length, 20);
  const d = G.cleanDesign({ strands: [{ name: "", subs: [{ name: "Topic", lessons: 999 }] }] });
  assert.equal(d[0].name, "Strand 1");
  assert.equal(d[0].subs[0].lessons, 60);
});
test("compliance: one row per teaching assignment, best status wins, missing listed", () => {
  const assignments = [
    { teacherId: 1, teacher: "Akinyi", subject: "Mathematics", className: "Grade 7 East" },
    { teacherId: 1, teacher: "Akinyi", subject: "Mathematics", className: "Grade 7 West" },
    { teacherId: 2, teacher: "Barasa", subject: "English", className: "Grade 7 East" },
  ];
  const docs = [
    { id: 1, kind: "scheme", teacher_id: 1, subject: "Mathematics", class_name: "Grade 7 East", status: "draft", term: 1, year: 2027 },
    { id: 2, kind: "scheme", teacher_id: 1, subject: "mathematics", class_name: "grade 7 east", status: "approved", term: 1, year: 2027 },
    { id: 3, kind: "scheme", teacher_id: 2, subject: "English", class_name: "Grade 7 East", status: "approved", term: 2, year: 2027 },
    { id: 4, kind: "lesson_plan", teacher_id: 1, subject: "Mathematics", class_name: "Grade 7 East", status: "draft", term: 1, year: 2027 },
  ];
  const c = G.compliance({ assignments, docs, term: 1, year: 2027 });
  assert.equal(c.rows.length, 3);
  assert.equal(c.rows[0].scheme, "approved");
  assert.equal(c.rows[0].lessonPlans, 1);
  assert.equal(c.rows[1].scheme, "missing");
  assert.equal(c.notSubmitted.length, 2);
  assert.equal(c.summary.teachersMissing, 2);
  assert.equal(c.summary.schemesApproved, 1);
});

/* ---------------- routes ---------------- */
let TYPE = "junior";
const SENT = []; // update 34: notifications the routes sent
Object.assign(router._deps, {
  institution: async () => ({ schoolName: "Kisumu Hills Comprehensive School", address: "P.O. Box 1, Kisumu", profile: P.profileFromSettings({ institutionType: TYPE }) }),
  issue: async (_req, spec) => ({ docNo: "PD-0001", code: "ABCD-EFGH-JKMN", url: "https://portal.test/verify/doc/khs/ABCD-EFGH-JKMN", spec }),
  protect: () => false,
  notifyUsers: async (_pool, recipients, opts) => { SENT.push({ to: recipients.map((r) => `${r.source}:${r.id}`), title: opts.title, message: opts.message, link: opts.link }); },
  officeRecipients: async () => [{ id: 1, source: "Users" }],
});
let REPO;
router._deps.repo = () => REPO;
const reset = (seed) => { REPO = router.memoryRepo(seed); };
// route tests share REPO / TYPE, so they run one after another
let last = Promise.resolve();
const serial = (name, fn) => { const p = last.then(() => fn()); last = p.catch(() => {}); test(name, () => p); };
const layer = (method, path) => router.stack.find((x) => x.route && x.route.path === path && x.route.methods[method]);
async function call(method, path, { user, params = {}, query = {}, body = {} } = {}) {
  const l = layer(method, path);
  if (!l) throw new Error(`no route ${method} ${path}`);
  const res = { statusCode: 200, headers: {}, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.set = res.setHeader;
  res.json = (b) => { res.body = b; return res; };
  res.send = (b) => { res.body = b; return res; };
  await l.route.stack[l.route.stack.length - 1].handle({ user, params, query, body, pool: {}, get: () => "portal.test", protocol: "https" }, res);
  return res;
}
const T1 = { id: 11, role: "teacher", name: "Mrs. Akinyi" };
const T2 = { id: 12, role: "teacher", name: "Mr. Barasa (HoD Maths)" };
const ADMIN = { id: 1, role: "admin", name: "Principal" };
const SUB = { id: 5, role: "sub_admin", name: "Deputy", permissions: ["Professional Documents"] };
const SUBNO = { id: 6, role: "sub_admin", name: "Bursar", permissions: ["Fees"] };
const SEED = () => ({
  assignments: [{ teacherId: 11, teacher: "Mrs. Akinyi", subjectId: 3, subject: "Mathematics", classId: 7, className: "Grade 7 East" }, { teacherId: 12, teacher: "Mr. Barasa", subjectId: 4, subject: "English", classId: 7, className: "Grade 7 East" }],
  teachers: [{ id: 11, name: "Mrs. Akinyi" }, { id: 12, name: "Mr. Barasa" }],
  settings: { reviewers: [{ teacherId: 12, subjects: ["Mathematics"] }] },
});

serial("routes: teacher flow from assignment to approved, stamped, registered PDF / Word / Excel", async () => {
  TYPE = "junior"; reset(SEED());
  const meta = await call("get", "/meta", { user: T1 });
  assert.equal(meta.body.formatKey, "cbe");
  assert.equal(meta.body.library, true);
  assert.equal(meta.body.isTeacher, true);
  const mine = await call("get", "/my/assignments", { user: T1 });
  assert.equal(mine.body.assignments.length, 1);
  assert.equal(mine.body.assignments[0].designKey, "g7-mathematics");
  const gen = await call("post", "/generate/scheme", { user: T1, body: { designKey: "g7-mathematics", term: 1, weeks: 13, lessonsPerWeek: 5, breaks: [{ week: 7, label: "Half-term break" }] } });
  assert.equal(gen.statusCode, 200);
  assert.equal(gen.body.capacity, 60);
  assert.equal(gen.body.placedLessons, 60);
  assert.ok(gen.body.unplaced.length > 0);
  const created = await call("post", "/docs", { user: T1, body: { kind: "scheme", subject: "Mathematics", className: "Grade 7 East", term: 1, year: 2027, designKey: "g7-mathematics", header: { lessonsPerWeek: 5, edition: gen.body.design.edition, evil: "x" }, rows: gen.body.rows } });
  assert.equal(created.statusCode, 201);
  const id = created.body.id;
  const stored = REPO._state.docs.find((d) => d.id === id);
  assert.equal(stored.teacher_id, 11);
  assert.ok(!("evil" in stored.header));
  // others cannot see a draft; the bursar has no page
  assert.equal((await call("get", "/docs/:id", { user: T2, params: { id } })).statusCode, 404);
  assert.equal((await call("get", "/docs/:id", { user: SUBNO, params: { id } })).statusCode, 404);
  assert.equal((await call("get", "/docs/:id", { user: SUB, params: { id } })).statusCode, 200);
  // review before submit is refused
  assert.equal((await call("post", "/docs/:id/approve", { user: T2, params: { id } })).statusCode, 404); // reviewer teachers do not see drafts
  assert.equal((await call("post", "/docs/:id/approve", { user: SUB, params: { id } })).statusCode, 409); // the office sees it, but it is not submitted
  assert.equal((await call("post", "/docs/:id/submit", { user: T1, params: { id } })).statusCode, 200);
  assert.equal((await call("put", "/docs/:id", { user: T1, params: { id }, body: { rows: [] } })).statusCode, 409);
  // reviewer teacher (HoD Maths) returns it with a comment; a comment is required
  assert.equal((await call("post", "/docs/:id/return", { user: T2, params: { id }, body: {} })).statusCode, 400);
  assert.equal((await call("post", "/docs/:id/return", { user: T2, params: { id }, body: { comment: "Add resources for week 3." } })).statusCode, 200);
  const back = await call("get", "/docs/:id", { user: T1, params: { id } });
  assert.equal(back.body.doc.status, "returned");
  assert.equal(back.body.canEdit, true);
  assert.deepEqual(back.body.comments.map((c) => c.action), ["submitted", "returned"]);
  const rows = back.body.doc.rows; rows[0].resources = "Number cards, place value chart";
  assert.equal((await call("put", "/docs/:id", { user: T1, params: { id }, body: { rows } })).statusCode, 200);
  assert.equal((await call("post", "/docs/:id/submit", { user: T1, params: { id } })).statusCode, 200);
  assert.equal((await call("post", "/docs/:id/approve", { user: T2, params: { id }, body: { comment: "Good" } })).statusCode, 200);
  const ap = REPO._state.docs.find((d) => d.id === id);
  assert.equal(ap.status, "approved");
  assert.ok(!Number.isNaN(new Date(ap.approved_at).getTime()));
  assert.equal(ap.reviewed_by_name, "Mr. Barasa (HoD Maths)");
  // exports
  const pdf = await call("get", "/docs/:id/export/:fmt", { user: T1, params: { id, fmt: "pdf" } });
  assert.equal(pdf.statusCode, 200);
  const text = pdfText(pdf.body);
  for (const s of ["Scheme of Work", "APPROVED", "Specific learning outcomes", "Key inquiry question", "Number cards, place value chart", "HALF-TERM BREAK", "Mr. Barasa"]) assert.ok(text.includes(s), `PDF has ${s}`);
  const docx = await call("get", "/docs/:id/export/:fmt", { user: T1, params: { id, fmt: "docx" } });
  const zip = await JSZip.loadAsync(docx.body);
  const xml = await zip.file("word/document.xml").async("string");
  assert.ok(xml.includes('w:orient="landscape"') && xml.includes("Status: APPROVED") && xml.includes("ABCD-EFGH-JKMN"));
  const mammoth = require("mammoth");
  const raw = (await mammoth.extractRawText({ buffer: docx.body })).value;
  assert.ok(raw.includes("SCHEME OF WORK") && raw.includes("Whole") || raw.includes("Numbers"));
  const xl = await call("get", "/docs/:id/export/:fmt", { user: T1, params: { id, fmt: "excel" } });
  const XLSX = require("xlsx");
  assert.equal(xl.statusCode, 200, JSON.stringify(xl.body).slice(0, 200));
  const wb = XLSX.read(xl.body, { type: "buffer" });
  assert.deepEqual(wb.SheetNames, ["Scheme of Work", "Details"]);
  // approved: locked for the teacher
  assert.equal((await call("delete", "/docs/:id", { user: T1, params: { id } })).statusCode, 403);
  // record of work and a lesson plan from the scheme
  const rec = await call("post", "/docs/:id/record", { user: T1, params: { id } });
  assert.equal(rec.statusCode, 201);
  assert.equal((await call("post", "/docs/:id/record", { user: T1, params: { id } })).body.existing, true);
  const recDoc = REPO._state.docs.find((d) => d.id === rec.body.id);
  assert.equal(recDoc.kind, "record");
  assert.equal(recDoc.rows.length, rows.length);
  const lp = await call("post", "/docs/:id/lesson-plan", { user: T1, params: { id }, body: { rowIndex: 0 } });
  assert.equal(lp.statusCode, 201);
  const plan = REPO._state.docs.find((d) => d.id === lp.body.id);
  assert.ok(plan.rows.sections.slo.length >= 1);
  assert.ok(plan.rows.sections.competencies.length >= 1, "competencies from the design");
  assert.equal(plan.rows.steps[0].stage, "Introduction");
  const lpPdf = await call("get", "/docs/:id/export/:fmt", { user: T1, params: { id: lp.body.id, fmt: "pdf" } });
  const lpText = pdfText(lpPdf.body);
  assert.ok(lpText.includes("Lesson Plan") && lpText.includes("Lesson procedure") && lpText.includes("DRAFT"));
  const lpDocx = await call("get", "/docs/:id/export/:fmt", { user: T1, params: { id: lp.body.id, fmt: "docx" } });
  assert.ok(!(await (await JSZip.loadAsync(lpDocx.body)).file("word/document.xml").async("string")).includes("landscape"));
  // the reviewer cannot review English; nor their own documents
  const eng = await call("post", "/docs", { user: T2, body: { kind: "scheme", subject: "Mathematics", className: "Grade 7 East", term: 1, year: 2027, rows: [{ week: 1, lesson: 1, subStrand: "x" }] } });
  await call("post", "/docs/:id/submit", { user: T2, params: { id: eng.body.id } });
  assert.equal((await call("post", "/docs/:id/approve", { user: T2, params: { id: eng.body.id } })).statusCode, 403); // never their own
  assert.equal((await call("post", "/docs/:id/approve", { user: SUB, params: { id: eng.body.id } })).statusCode, 200);
});

serial("routes: compliance lists who has not submitted; office settings; teachers cannot open it", async () => {
  TYPE = "junior"; reset(SEED());
  const c0 = await call("get", "/compliance", { user: ADMIN, query: { term: 1, year: 2027 } });
  assert.equal(c0.body.notSubmitted.length, 2);
  assert.equal((await call("get", "/compliance", { user: T1 })).statusCode, 403);
  const hod = await call("get", "/compliance", { user: T2, query: { term: 1, year: 2027 } });
  assert.deepEqual(hod.body.rows.map((r) => r.subject), ["Mathematics"]);
  const pdf = await call("get", "/compliance/:fmt", { user: ADMIN, params: { fmt: "pdf" }, query: { term: 1, year: 2027 } });
  const text = pdfText(pdf.body);
  assert.ok(text.includes("Not submitted") && text.includes("Mrs. Akinyi") && text.includes("Not started"));
  const xl = await call("get", "/compliance/:fmt", { user: SUB, params: { fmt: "excel" }, query: { term: 1, year: 2027 } });
  assert.equal(xl.statusCode, 200);
  assert.equal((await call("put", "/settings", { user: T2, body: {} })).statusCode, 403);
  const s = await call("put", "/settings", { user: ADMIN, body: { reviewers: [{ teacherId: 12, subjects: [] }, { teacherId: "x" }], reviewerTitle: "Deputy (Academics)", termWeeks: { 1: 12, 2: 99 }, breaks: [{ term: 1, week: 6, label: "Half term" }] } });
  assert.deepEqual(s.body.settings.reviewers, [{ teacherId: 12, subjects: [] }]);
  assert.deepEqual(s.body.settings.termWeeks, { 1: 12 });
  const meta = await call("get", "/meta", { user: T2 });
  assert.equal(meta.body.reviewer, true);
  assert.equal(meta.body.reviewerTitle, "Deputy (Academics)");
  assert.deepEqual(meta.body.terms, [1]);
});

serial("routes: every school type gets its own format; non-KICD schools use their own syllabus designs", async () => {
  for (const t of TYPES) {
    TYPE = t; reset(SEED());
    const meta = await call("get", "/meta", { user: T1 });
    assert.equal(meta.body.formatKey, F.TYPE_FORMAT[t], t);
    const lib = await call("get", "/library", { user: T1 });
    assert.equal(lib.body.builtIn, F.LIBRARY_TYPES.has(t), t);
    if (!F.LIBRARY_TYPES.has(t)) {
      assert.equal(lib.body.designs.length, 0, t);
      assert.equal((await call("get", "/library/:key", { user: T1, params: { key: "g7-mathematics" } })).statusCode, 404, t);
    }
    // a reviewer (or office) adds the school's own design; teachers cannot
    assert.equal((await call("post", "/library", { user: T1, body: { subject: "Electrical Installation", strands: [{ name: "Wiring", subs: [{ name: "Domestic wiring", lessons: 3, slo: ["install a lighting circuit"] }] }] } })).statusCode, 403);
    const add = await call("post", "/library", { user: ADMIN, body: { subject: t === "american" ? "Algebra I" : "Electrical Installation", level: "Level 5", lessonsPerWeek: 4, strands: [{ name: "Wiring", subs: [{ name: "Domestic wiring", lessons: 3, slo: ["install a lighting circuit", "test the circuit"], exp: ["demonstration", "practice"] }] }] } });
    assert.equal(add.statusCode, 201, t);
    const gen = await call("post", "/generate/scheme", { user: T1, body: { designKey: add.body.key, term: 1 } });
    assert.equal(gen.body.totalLessons, 3, t);
    const doc = await call("post", "/docs", { user: T1, body: { kind: "scheme", subject: "X", className: "Y", term: 1, year: 2027, rows: gen.body.rows } });
    const pdf = await call("get", "/docs/:id/export/:fmt", { user: T1, params: { id: doc.body.id, fmt: "pdf" } });
    const text = pdfText(pdf.body);
    const f = F.formatForType(t);
    assert.ok(text.includes(f.scheme.title), `${t}: ${f.scheme.title}`);
    for (const c of f.scheme.columns.slice(2, 5)) assert.ok(text.includes(c.label.split(" ")[0]), `${t}: column ${c.label}`);
    const termWord = P.profileFromSettings({ institutionType: t }).terms.period;
    assert.ok(text.includes(termWord), `${t}: ${termWord}`);
    const lp = await call("post", "/docs/:id/lesson-plan", { user: T1, params: { id: doc.body.id }, body: { rowIndex: 0 } });
    const lpText = pdfText((await call("get", "/docs/:id/export/:fmt", { user: T1, params: { id: lp.body.id, fmt: "pdf" } })).body);
    assert.ok(lpText.includes(f.lesson.title) && lpText.includes(f.lesson.steps.columns[2].label.split(" ")[0]), `${t}: lesson plan`);
  }
  TYPE = "american"; reset(SEED());
  assert.deepEqual((await call("get", "/meta", { user: T1 })).body.terms, [1, 2]);
});

serial("routes: input checks and ownership", async () => {
  TYPE = "senior"; reset(SEED());
  assert.equal((await call("post", "/docs", { user: ADMIN, body: { kind: "scheme" } })).statusCode, 403);
  assert.equal((await call("post", "/docs", { user: T1, body: { kind: "poem", subject: "x", className: "y", term: 1, year: 2027 } })).statusCode, 400);
  assert.equal((await call("post", "/docs", { user: T1, body: { kind: "scheme", subject: "x", className: "y", term: 9, year: 2027 } })).statusCode, 400);
  const d = await call("post", "/docs", { user: T1, body: { kind: "scheme", subject: "Physics", className: "Grade 10 S1", term: 1, year: 2027, rows: [] } });
  assert.equal((await call("post", "/docs/:id/submit", { user: T1, params: { id: d.body.id } })).statusCode, 400);
  assert.equal((await call("put", "/docs/:id", { user: T2, params: { id: d.body.id }, body: {} })).statusCode, 404);
  assert.equal((await call("get", "/docs/:id", { user: T1, params: { id: "abc" } })).statusCode, 400);
  assert.equal((await call("post", "/docs/:id/lesson-plan", { user: T1, params: { id: d.body.id }, body: { rowIndex: 4 } })).statusCode, 400);
  assert.equal((await call("get", "/docs/:id/export/:fmt", { user: T1, params: { id: d.body.id, fmt: "exe" } })).statusCode, 400);
  assert.equal((await call("delete", "/docs/:id", { user: T1, params: { id: d.body.id } })).statusCode, 200);
  const lib = await call("get", "/library", { user: T1 });
  assert.ok(lib.body.designs.find((x) => x.key === "g10-physics").recommended);
  assert.ok(!lib.body.designs.find((x) => x.key === "g7-mathematics").recommended);
  // a school copy of a built-in design replaces it in the list and in generation
  const copy = await call("post", "/library", { user: ADMIN, body: { subject: "Physics", grade: 10, baseKey: "g10-physics", strands: [{ name: "Mechanics", subs: [{ name: "Motion", lessons: 2, slo: ["describe motion"] }] }] } });
  const lib2 = await call("get", "/library", { user: T1 });
  assert.ok(!lib2.body.designs.some((x) => x.key === "g10-physics"));
  assert.ok(lib2.body.designs.some((x) => x.key === copy.body.key));
  const g = await call("post", "/generate/scheme", { user: T1, body: { designKey: "g10-physics" } });
  assert.equal(g.body.totalLessons, 2);
});

test("PDF approval stamp is drawn for every status", async () => {
  const R = require("../utils/reportExport");
  for (const st of ["APPROVED", "RETURNED", "SUBMITTED", "DRAFT"]) {
    const buf = await R.buildReportPdf({ institution: { schoolName: "Test" }, reportTitle: "Stamp", security: { protect: false }, sections: [{ approval: { status: st, stampLine: "06 Jan 2027", lines: [["Approved by", "HoD"]], note: "Fine" } }] });
    const t = pdfText(buf);
    assert.ok(t.includes(st), `${st}: ${t.replace(/[^\x20-\x7e]+/g, "~").slice(0, 400)}`);
  }
  assert.equal(X.approvalBlock({ status: "approved", approved_at: new Date(2027, 0, 6), reviewed_by_name: "HoD" }, {}).status, "APPROVED");
});

/* ---------------- update 27 sweep: wording follows the school type everywhere ---------------- */
const W = require("../utils/profileWording");
test("sweep: on-screen analysis findings and support reasons use the school's words (TVET: unit, trainee, not yet competent)", () => {
  const tvet = P.profileFromSettings({ institutionType: "tvet" });
  const ins = W.applyProfileToInsights({
    findings: ["Mathematics is the weakest subject: 12 candidates below pass.", "Below pass in 3 subjects."],
    candidates: [{ support_reason: "Below pass in 4 of 6 subjects" }, { support_reason: null }],
  }, tvet);
  const all = ins.findings.join(" ") + " " + ins.candidates[0].support_reason;
  assert.ok(!/below pass/i.test(all), all);
  assert.ok(/not yet competent/i.test(all), all);
  assert.ok(/unit/i.test(all), `subject word: ${all}`);
  assert.strictEqual(ins.candidates[1].support_reason, null);
  // TTC keeps the original wording
  const ttc = P.profileFromSettings({ institutionType: "ttc" });
  const same = W.applyProfileToInsights({ findings: ["Below pass in 3 subjects."] }, ttc);
  assert.strictEqual(same.findings[0], "Below pass in 3 subjects.");
});
test("sweep: report field VALUES are rewritten as well as labels (\"3 sat · 1 below pass\")", () => {
  const tvet = P.profileFromSettings({ institutionType: "tvet" });
  const out = W.applyProfileToShape({ title: "Subject analysis", pdfSections: [{ fields: [["Subjects", "3 sat · 1 below pass"]] }], excelSheets: [] }, tvet);
  const [label, value] = out.pdfSections[0].fields[0];
  assert.ok(!/subject/i.test(label) && !/below pass/i.test(value), `${label} = ${value}`);
});
test("library: sub strand names are clean (no column bleed, dangling brackets or empty names)", () => {
  const bad = [];
  for (const d of LIB.builtinForSystem("cbe")) {
    const des = LIB.builtinDesign(d.key);
    for (const s of des.strands) {
      if (/[●•\uf0b7]/.test(s.name) || !s.name) bad.push(`${d.key} ${s.no} ${s.name}`);
      for (const sb of s.subs) {
        const n = sb.name || "";
        if (!n || n.length > 70 || /^[a-z]/.test(n) || /[●•]|\blearners?\b|^Sub strand\b|\s\d\)$/.test(n) || (n.match(/\(/g) || []).length !== (n.match(/\)/g) || []).length) bad.push(`${d.key} ${sb.no} ${n}`);
      }
    }
  }
  assert.deepStrictEqual(bad, []);
  const g7 = LIB.builtinIndex().find((d) => d.key === "g7-mathematics");
  assert.strictEqual(g7.lessons, 150, "G7 Mathematics = 150 lessons (KICD)");
  const g9 = LIB.builtinDesign("g9-mathematics");
  const geo = g9.strands.find((s) => s.no === "4.0");
  assert.ok(geo.subs.some((sb) => sb.no === "4.2" && /Scale Drawing/.test(sb.name)), "G9 4.2 Scale Drawing sits in Geometry");
  assert.ok(!g9.strands.find((s) => s.no === "2.0").subs.some((sb) => /^2\.[45]$/.test(sb.no)), "no stray Algebra 2.4 / 2.5");
});

/* sweep (update 27): the whole flow under EVERY school type, scanning the downloads for another system's words */
serial("sweep: every school type runs scheme -> record -> lesson plan -> approve -> PDF / Word / Excel in its own words", async () => {
  const XLSX = require("xlsx");
  const mammoth = require("mammoth");
  const SUBJ = { primary: ["Mathematics", "Grade 5 Blue"], junior: ["Mathematics", "Grade 8 East"], senior: ["Biology", "Grade 10 S1"], ttc: ["Mathematics Education", "DPTE Year 1"],
    tvet: ["Perform Electrical Installation", "Electrical Level 5"], tti: ["Electrical Machines", "Diploma EE Module II"], cambridge: ["Mathematics", "Year 8"],
    edexcel: ["Mathematics", "Year 10"], ib: ["Sciences", "MYP 3"], american: ["Algebra I", "Grade 9"] };
  const T = { id: 11, role: "teacher", name: "Ann Teacher" }, H = { id: 12, role: "teacher", name: "Hod Person" };
  const problems = [];
  for (const key of P.TYPE_KEYS) {
    TYPE = key;
    const [subject, cls] = SUBJ[key] || ["Mathematics", "Class 1"];
    reset({ assignments: [{ teacherId: 11, teacher: "Ann Teacher", subjectId: 1, subject, classId: 1, className: cls }], teachers: [{ id: 11, name: "Ann Teacher" }, { id: 12, name: "Hod Person" }], settings: { reviewers: [{ teacherId: 12, subjects: [] }] } });
    const meta = (await call("get", "/meta", { user: T })).body;
    let designKey = (await call("get", "/my/assignments", { user: T })).body.assignments?.[0]?.designKey;
    if (!designKey) {
      await call("post", "/library", { user: ADMIN, body: { subject, level: cls, lessonsPerWeek: 4, edition: "School syllabus 2026",
        strands: [{ no: "1", name: "Block one", subs: [{ no: "1.1", name: "First topic", lessons: 6, slo: ["state the idea"], exp: ["discuss in pairs"] }, { no: "1.2", name: "Second topic", lessons: 5, slo: ["explain"], exp: ["practical"] }] }] } });
      designKey = (await call("get", "/my/assignments", { user: T })).body.assignments?.[0]?.designKey;
    }
    if (!designKey) { problems.push(`${key}: no design matched`); continue; }
    const term = (meta.terms || [1])[0];
    const gen = await call("post", "/generate/scheme", { user: T, body: { designKey, term, weeks: 12, lessonsPerWeek: 4 } });
    if (gen.statusCode !== 200) { problems.push(`${key}: generate ${gen.statusCode}`); continue; }
    const id = (await call("post", "/docs", { user: T, body: { kind: "scheme", subject, className: cls, term, year: 2027, designKey, header: {}, rows: gen.body.rows } })).body.id;
    const rec = (await call("post", "/docs/:id/record", { user: T, params: { id } })).body.id;
    const lp = (await call("post", "/docs/:id/lesson-plan", { user: T, params: { id }, body: { rowIndex: 0 } })).body.id;
    const bad = [];
    if (meta.format.words.strand !== "Strand") bad.push(/\bSub[- ]?strand\b|\bStrand\b/);
    if (!["cbe", "dte"].includes(meta.formatKey)) bad.push(/\bKICD\b|key inquiry|Learning area/i);
    if (meta.termWord === "Semester") bad.push(/\bTerm \d/);
    if (meta.formatKey === "cbet") bad.push(/\bLesson plan\b|(?<!\()\bScheme of work\b/i);
    for (const [kind, d] of [["scheme", id], ["record", rec], ["plan", lp]]) {
      await call("post", "/docs/:id/submit", { user: T, params: { id: d } });
      if ((await call("post", "/docs/:id/approve", { user: H, params: { id: d }, body: {} })).statusCode !== 200) problems.push(`${key}/${kind}: approve`);
      for (const fmt of ["pdf", "docx", "excel"]) {
        const r = await call("get", "/docs/:id/export/:fmt", { user: T, params: { id: d, fmt } });
        if (r.statusCode !== 200) { problems.push(`${key}/${kind}/${fmt}: ${r.statusCode}`); continue; }
        const text = fmt === "pdf" ? pdfText(r.body) : fmt === "docx" ? (await mammoth.extractRawText({ buffer: r.body })).value
          : (() => { const wb = XLSX.read(r.body); return wb.SheetNames.map((n) => n + "\n" + XLSX.utils.sheet_to_csv(wb.Sheets[n])).join("\n"); })();
        if (fmt === "pdf" && !text.includes("APPROVED")) problems.push(`${key}/${kind}: no stamp`);
        for (const re of bad) { const m = text.match(re); if (m) problems.push(`${key}/${kind}/${fmt}: "${m[0]}"`); }
      }
    }
  }
  assert.deepStrictEqual(problems, []);
});

/* ---------------- update 34: notifications + stand-alone lesson plans ---------------- */
serial("u34: submit tells the subject's reviewer; return / approve / comment tell the teacher; none to yourself", async () => {
  TYPE = "junior"; reset(SEED()); SENT.length = 0;
  const created = await call("post", "/docs", { user: T1, body: { kind: "lesson_plan", subject: "Mathematics", className: "Grade 7 East", term: 1, year: 2027, topic: "Fractions" } });
  assert.equal(created.statusCode, 201);
  const id = created.body.id;
  const doc = REPO._state.docs.find((d) => d.id === id);
  assert.equal(doc.kind, "lesson_plan");
  assert.equal(doc.rows.fields.subStrand, "Fractions");
  assert.ok(doc.rows.steps.length >= 3, "the school's lesson steps are laid out");
  assert.ok(/Fractions/.test(doc.title));
  // no learning outcomes yet -> cannot submit
  assert.equal((await call("post", "/docs/:id/submit", { user: T1, params: { id } })).statusCode, 400);
  doc.rows.sections.slo = ["Identify proper and improper fractions."];
  assert.equal((await call("post", "/docs/:id/submit", { user: T1, params: { id } })).statusCode, 200);
  assert.deepEqual(SENT.map((n) => [n.to.join(","), n.title, n.link]), [["Teachers:12", "Document submitted for review", "/teacher/professional-documents"]]);
  assert.ok(/lesson plan for Mathematics, Grade 7 East/.test(SENT[0].message));
  await call("post", "/docs/:id/comment", { user: T1, params: { id }, body: { text: "Please look at step 2" } });
  assert.deepEqual(SENT.slice(1).map((n) => [n.to.join(","), n.title]), [["Teachers:12", "Teacher replied on a document"]], "the teacher's reply goes to the reviewer, never back to the teacher");
  SENT.splice(1);
  await call("post", "/docs/:id/return", { user: T2, params: { id }, body: { comment: "Add a resource list." } });
  assert.deepEqual(SENT.slice(1).map((n) => [n.to.join(","), n.title]), [["Teachers:11", "Document returned for changes"]]);
  assert.ok(/Add a resource list/.test(SENT[1].message));
  await call("post", "/docs/:id/submit", { user: T1, params: { id } });
  await call("post", "/docs/:id/approve", { user: SUB, params: { id }, body: {} });
  await call("post", "/docs/:id/comment", { user: SUB, params: { id }, body: { text: "Well done" } });
  assert.deepEqual(SENT.slice(2).map((n) => n.title), ["Document submitted for review", "Document approved", "New comment on your document"]);
});
serial("u34: English has no reviewer teacher, so the office hears about it; a lesson plan can start from a design topic", async () => {
  TYPE = "junior"; reset(SEED()); SENT.length = 0;
  const lib = await call("get", "/library/:key", { user: T1, params: { key: "g7-mathematics" } });
  const sub = lib.body.design.strands[0].subs[0];
  const fromDesign = await call("post", "/docs", { user: T1, body: { kind: "lesson_plan", subject: "Mathematics", className: "Grade 7 East", term: 1, year: 2027, designKey: "g7-mathematics", subNo: sub.no } });
  assert.equal(fromDesign.statusCode, 201);
  const d1 = REPO._state.docs.find((d) => d.id === fromDesign.body.id);
  assert.equal(d1.rows.fields.subStrand, sub.name);
  assert.deepEqual(d1.rows.sections.slo, sub.slo);
  assert.equal((await call("post", "/docs", { user: T1, body: { kind: "lesson_plan", subject: "Mathematics", className: "Grade 7 East", term: 1, year: 2027, designKey: "g7-mathematics", subNo: "99.99" } })).statusCode, 400);
  const eng = await call("post", "/docs", { user: T2, body: { kind: "lesson_plan", subject: "English", className: "Grade 7 East", term: 1, year: 2027, topic: "Listening" } });
  const e = REPO._state.docs.find((d) => d.id === eng.body.id);
  e.rows.sections.slo = ["Listen for main ideas."];
  assert.equal((await call("post", "/docs/:id/submit", { user: T2, params: { id: eng.body.id } })).statusCode, 200);
  assert.deepEqual(SENT.map((n) => [n.to.join(","), n.link]), [["Users:1", "/professional-documents"]]);
});

/* update 36: lesson plans timed to the design's lesson length; POST /approaches (research-backed ways to teach a lesson) */
const minsOf = (steps) => steps.reduce((n, s) => n + (parseInt(String(s.time || ""), 10) || 0), 0);
serial("routes (update 36): plans add up to the lesson length; approaches for CBE and for a DTE college", async () => {
  TYPE = "junior"; reset(SEED());
  const design = LIB.builtinDesign("g7-integrated-science");
  const sub = design.strands[1].subs[0];
  const lp = await call("post", "/docs", { user: T1, body: { kind: "lesson_plan", subject: "Integrated Science", className: "Grade 7 East", term: 1, year: 2027, designKey: design.key, subNo: sub.no } });
  assert.equal(lp.statusCode, 201);
  const plan = REPO._state.docs.find((d) => d.id === lp.body.id);
  assert.equal(minsOf(plan.rows.steps), 40, "Grade 7: 40-minute lessons");
  const a = await call("post", "/approaches", { user: T1, body: { subject: "Integrated Science", className: "Grade 7 East", designKey: design.key, subNo: sub.no } });
  assert.equal(a.statusCode, 200);
  assert.equal(a.body.minutes, 40);
  assert.equal(a.body.approaches[0].key, "inquiry5e");
  assert.ok(a.body.approaches.every((x) => minsOf(x.steps) === 40 && x.evidence.length));
  const own = await call("post", "/approaches", { user: T1, body: { subject: "Mathematics", subStrand: "Fractions", slo: ["add fractions using objects and diagrams"], className: "Grade 4 North", minutes: 35 } });
  assert.equal(own.statusCode, 200);
  assert.ok(own.body.approaches.some((x) => x.key === "cpa"));
  assert.ok(own.body.approaches.every((x) => minsOf(x.steps) === 35));
  assert.equal((await call("post", "/approaches", { user: T1, body: {} })).statusCode, 400, "nothing to go on");
  // a college: DTE designs, 60-minute lessons, teacher trainees, microteaching offered; Grade designs are blocked
  TYPE = "ttc"; reset(SEED());
  const dte = LIB.builtinDesign("dte-curriculum-studies");
  const d = await call("post", "/approaches", { user: T1, body: { subject: dte.subject, designKey: dte.key, subNo: dte.strands[0].subs[0].no } });
  assert.equal(d.statusCode, 200);
  assert.equal(d.body.minutes, 60);
  assert.ok(d.body.approaches.some((x) => x.key === "micro"));
  assert.ok(d.body.approaches.every((x) => minsOf(x.steps) === 60));
  const dlp = await call("post", "/docs", { user: T1, body: { kind: "lesson_plan", subject: dte.subject, className: "Year 1", term: 1, year: 2027, designKey: dte.key, subNo: dte.strands[0].subs[0].no } });
  assert.equal(dlp.statusCode, 201);
  assert.equal(minsOf(REPO._state.docs.find((x) => x.id === dlp.body.id).rows.steps), 60, "DTE: one-hour lessons");
  const cross = await call("post", "/approaches", { user: T1, body: { subject: "Integrated Science", designKey: "g7-integrated-science", subNo: sub.no } });
  assert.equal(cross.statusCode, 404, "a college cannot open a Grade 7 design");
  TYPE = "junior";
});

serial("PP school designs retain PP1 and PP2 identifiers through save, list, edit and generation", async () => {
  TYPE = "primary"; reset(SEED());
  for (const [grade, label] of [[-1, "PP1"], [0, "PP2"]]) {
    const sample = { subject: `${label} test activities`, grade, lessonsPerWeek: 5, strands: [{ name: "Sample", subs: [{ name: "Practice", lessons: 2, slo: ["Identify a sample"], exp: ["Practise"], kiq: ["Why?"] }] }] };
    const added = await call("post", "/library", { user: ADMIN, body: sample });
    assert.equal(added.statusCode, 201, label);
    const item = (await call("get", "/library", { user: T1 })).body.designs.find(d => d.key === added.body.key);
    assert.equal(item.grade, grade, `${label} list`);
    const opened = await call("get", "/library/:key", { user: T1, params: { key: added.body.key } });
    assert.equal(opened.body.design.grade, grade, `${label} detail`);
    const updated = await call("put", "/library/school/:id", { user: ADMIN, params: { id: added.body.key.replace('school-', '') }, body: {...sample, subject: `${label} edited`} });
    assert.equal(updated.statusCode, 200, `${label} update`);
    const reloaded = await call("get", "/library/:key", { user: T1, params: { key: added.body.key } });
    assert.equal(reloaded.body.design.grade, grade, `${label} after edit`);
    const generated = await call("post", "/generate/scheme", { user: T1, body: { designKey: added.body.key, term: 1 } });
    assert.equal(generated.statusCode, 200, label);
    assert.equal(generated.body.totalLessons, 2, label);
    assert.ok(generated.body.rows.some(row => row.subStrand === "Practice"), label);
  }
});
