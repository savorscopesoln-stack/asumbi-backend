/* Update 85 — (1) marketplace papers download as PDF / Word, and many at once as a ZIP with every marking
   scheme a separate document; (2) joint exams: the school's teachers set one main exam together (a paper per
   subject, questions with marking guides, notes) and download every paper with the marking schemes apart.
   Mocked pool only: SQL syntax is NOT verified on a real SQL Server. */
process.env.DOC_PROTECT = "0";
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool } = require("./helpers/mockPool");
const { pdfText } = require("./helpers/pdfText");
suite("u85JointExams.test.js");
const JSZip = require("jszip");
const MR = require("../utils/market/rules");
const P = require("../utils/market/paper");
const B = require("../utils/market/bundle");
const X = require("../utils/jointExams/rules");
const JS = require("../utils/jointExams/service");
const createJointRouter = require("../routes/jointExams");
const createMarketRouter = require("../routes/market");

const mkRes = () => { const r = { statusCode: 200, body: undefined, headers: {} }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.set = (k, v) => { r.headers[k] = v; return r; }; r.setHeader = (k, v) => { r.headers[k] = v; }; r.send = (b) => { r.body = b; return r; }; return r; };
/* Runs the router-level middleware (router.use) then the route's own handlers, like Express would. */
async function run(router, method, path, req) {
  const res = mkRes();
  const idx = router.stack.findIndex((l) => l.route && l.route.path === path && l.route.methods[method]);
  assert.ok(idx >= 0, `${method} ${path} is wired`);
  const chain = [...router.stack.slice(0, idx).filter((l) => !l.route).map((l) => l.handle), ...router.stack[idx].route.stack.map((l) => l.handle)];
  let i = 0;
  const step = async () => { const h = chain[i++]; if (!h) return; let called = false; await h(req, res, () => { called = true; }); if (called) await step(); };
  await step();
  return res;
}

const Q_MCQ = { type: "mcq", text: "Which organelle is the site of aerobic respiration?", marks: 2, options: [{ text: "Nucleus" }, { text: "Mitochondrion" }, { text: "Ribosome" }], answer: "B", guide: "Mitochondrion." };
const Q_STR = { type: "structured", section: "Section B", text: "Explain two adaptations of the leaf for photosynthesis.", marks: 4, guide: "Broad lamina; thin — 2 marks each." };
const TEACHER = { id: 5, role: "teacher", username: "matieno", tenant: "eregi", permissions: [] };
const OTHER = { id: 6, role: "teacher", username: "jotieno", tenant: "eregi", permissions: [] };
const ADMIN = { id: 5, role: "admin", username: "office", tenant: "eregi", permissions: [] };
const EXAM = { id: 3, title: "End of Term 1 2027 — Grade 9", level: "Grade 9", term: 1, year: 2027, instructions: "Answer all questions.", status: "open", created_by: 5, created_role: "teacher", created_name: "Mary Atieno" };

/* ---------------- bundles ---------------- */
test("bundle: ids, formats, unique names; per-item folders and the joint-exam split layout keep every marking scheme a separate file", async () => {
  assert.deepStrictEqual(B.parseIds("3, 1,x,3,-2,0,7"), [3, 1, 7]);
  assert.deepStrictEqual(B.parseIds([2, "2", "9"]), [2, 9]);
  assert.strictEqual(B.parseIds(Array.from({ length: 60 }, (_, i) => i + 1)).length, B.MAX_ITEMS);
  assert.strictEqual(B.cleanFormat("exe"), "pdf"); assert.strictEqual(B.cleanFormat("both"), "both"); assert.strictEqual(B.cleanDocs("x"), "all");
  const used = new Set();
  assert.deepStrictEqual([B.uniqueName(used, "Maths"), B.uniqueName(used, "maths"), B.uniqueName(used, "Maths")], ["Maths", "maths (2)", "Maths (3)"]);

  // one item: no folder, questions + marking scheme
  assert.deepStrictEqual(B.planBundle([{ name: "Biology P1" }], { format: "pdf" }).map((f) => f.path), ["Biology P1 - questions.pdf", "Biology P1 - marking scheme.pdf"]);
  // many items, both formats: a numbered folder each (same titles never collide)
  const many = B.planBundle([{ name: "Biology P1" }, { name: "Biology P1" }], { format: "both" }).map((f) => f.path);
  assert.deepStrictEqual(many, [
    "01 Biology P1/Biology P1 - questions.pdf", "01 Biology P1/Biology P1 - questions.docx", "01 Biology P1/Biology P1 - marking scheme.pdf", "01 Biology P1/Biology P1 - marking scheme.docx",
    "02 Biology P1/Biology P1 - questions.pdf", "02 Biology P1/Biology P1 - questions.docx", "02 Biology P1/Biology P1 - marking scheme.pdf", "02 Biology P1/Biology P1 - marking scheme.docx",
  ]);
  // joint exam: papers and schemes in separate folders; schemes only
  const split = B.planBundle([{ name: "Mathematics" }, { name: "English" }], { format: "docx", layout: "split" }).map((f) => f.path);
  assert.deepStrictEqual(split, ["Question papers/Mathematics.docx", "Marking schemes/Mathematics - marking scheme.docx", "Question papers/English.docx", "Marking schemes/English - marking scheme.docx"]);
  assert.deepStrictEqual(B.planBundle([{ name: "Kiswahili" }], { layout: "split", docs: "scheme" }).map((f) => f.path), ["Marking schemes/Kiswahili - marking scheme.pdf"]);

  const calls = [];
  const zipBuf = await B.buildBundle([{ name: "A" }, { name: "B" }], { format: "pdf", layout: "split", readme: "Exam\nline 2", build: async (e, o) => { calls.push([e.name, o.scheme, o.ext]); return Buffer.from(`${e.name}:${o.scheme}`); } });
  const zip = await JSZip.loadAsync(zipBuf);
  assert.deepStrictEqual(Object.keys(zip.files).filter((n) => !zip.files[n].dir).sort(), ["Marking schemes/A - marking scheme.pdf", "Marking schemes/B - marking scheme.pdf", "Question papers/A.pdf", "Question papers/B.pdf", "READ ME.txt"]);
  assert.strictEqual(await zip.file("Marking schemes/B - marking scheme.pdf").async("string"), "B:true");
  assert.strictEqual(calls.length, 4);
  await B.buildBundle([], { build: async () => Buffer.alloc(0) }).then(() => assert.fail(), (e) => assert.strictEqual(e.status, 400));
});

test("paper: a footer option replaces the marketplace licence line (joint exams carry none); the default is unchanged", async () => {
  assert.match(P.footerLine({ schoolName: "Eregi", code: "DCL-1" }), /Licensed to Eregi · Licence DCL-1 · Doravo Contributors Marketplace/);
  assert.strictEqual(P.footerLine({ code: "DCL-1" }, "Own text"), "Own text");
  const content = MR.cleanContent({ questions: [Q_MCQ, Q_STR] });
  const meta = { title: "End Term", subject: "Biology", level: "Grade 9", durationMin: 60 };
  const pdf = await P.buildPaperPdf({ meta, content, institution: { schoolName: "Eregi School" }, scheme: true, footer: X.footerFor("Eregi School") });
  const t = pdfText(pdf);
  assert.ok(t.includes("Joint exam set by the school") && !t.includes("Licensed to"), "joint footer, no licence");
  assert.ok(t.includes("MARKING SCHEME") && t.includes("Broad lamina"));
  const docx = await JSZip.loadAsync(await P.buildPaperDocx({ meta, content, institution: { schoolName: "Eregi School" }, footer: "Contributor copy · Mary" }));
  const xml = await docx.file("word/document.xml").async("string");
  assert.ok(xml.includes("Contributor copy · Mary") && !xml.includes("Licensed to"));
  assert.ok(!xml.includes("Broad lamina"), "the question paper has no marking guide");
});

/* ---------------- joint exam rules ---------------- */
test("rules: who manages, who edits a question, the office, cleaning, progress, what is missing and the printed document", () => {
  assert.ok(X.isStaff(TEACHER) && X.isStaff(ADMIN) && !X.isStaff({ role: "student" }) && !X.isStaff({ ...TEACHER, examOnly: true }));
  assert.ok(X.isOffice(ADMIN) && !X.isOffice(TEACHER));
  assert.ok(X.isOffice({ role: "sub_admin", permissions: ["E-Assessments"] }) && !X.isOffice({ role: "sub_admin", permissions: ["Fees"] }));
  // ids from different tables: teacher 5 started it; admin 5 is the office anyway; teacher 6 does not manage
  assert.ok(X.canManage(TEACHER, EXAM) && X.canManage(ADMIN, EXAM) && !X.canManage(OTHER, EXAM));
  assert.ok(!X.canManage({ id: 5, role: "sub_admin", permissions: [] }, EXAM), "same id, other table");
  const q = { author_id: 6, author_role: "teacher" };
  assert.ok(X.canEditQuestion(OTHER, EXAM, q) && X.canEditQuestion(TEACHER, EXAM, q) && !X.canEditQuestion({ id: 7, role: "teacher" }, EXAM, q));
  assert.throws(() => X.assertOpen({ ...EXAM, status: "locked" }), (e) => e.status === 409);
  assert.throws(() => X.assertOpen(null), (e) => e.status === 404);

  assert.throws(() => X.cleanExam({ title: "x" }), /name/);
  assert.deepStrictEqual(X.cleanExam({ title: "  Mock 2027 ", term: 12, year: 1999, level: "Form 4" }), { title: "Mock 2027", level: "Form 4", term: null, year: null, instructions: null });
  assert.strictEqual(X.cleanExam({ title: "TTC end of term", term: 9 }).term, 9);
  assert.deepStrictEqual(X.cleanSubjects([{ name: "Maths", subjectId: 4 }, "maths", "E", { name: "English" }]), [{ name: "Maths", subjectId: 4 }, { name: "English", subjectId: null }]);
  assert.deepStrictEqual(X.cleanPaper({ durationMin: 2, status: "weird" }), { durationMin: 5, status: "drafting" });
  assert.deepStrictEqual(X.cleanPaper({ durationMin: "", instructions: " Answer all " }), { durationMin: null, instructions: "Answer all" });
  assert.throws(() => X.cleanQuestion({ type: "short", text: "  " }), /Type the question/);
  assert.throws(() => X.cleanQuestion({ type: "mcq", text: "Pick", options: [{ text: "a" }, { text: "" }] }), /two answer choices/);
  const c = X.cleanQuestion(Q_MCQ);
  assert.strictEqual(c.answer, "B"); assert.ok(!("id" in c));
  assert.throws(() => X.cleanNote({ body: " " }), /note/);

  const g = X.paperProgress([{ data: X.cleanQuestion(Q_MCQ), author_name: "Mary" }, { data: X.cleanQuestion({ ...Q_STR, guide: "" }), author_name: "John" }, { data: X.cleanQuestion(Q_STR), author_name: "Mary" }]);
  assert.deepStrictEqual(g, { questions: 3, marks: 10, missingScheme: 1, contributors: ["Mary", "John"] });
  assert.deepStrictEqual(X.examProblems([]), ["Add the subject papers."]);
  assert.deepStrictEqual(X.examProblems([{ subject: "Maths", progress: { questions: 0 } }, { subject: "Biology", progress: g }]), ["Maths: no questions yet.", "Biology: 1 question has no answer or marking guide."]);
  const doc = X.paperDoc(EXAM, { subject: "Biology", duration_min: 90, instructions: "" }, [{ data: c }]);
  assert.deepStrictEqual(doc.meta, { title: EXAM.title, subject: "Biology", level: "Grade 9", term: 1, year: 2027, durationMin: 90 });
  assert.strictEqual(doc.content.instructions, "Answer all questions.", "falls back to the exam instructions");
});

/* ---------------- service ---------------- */
test("service: create with subjects, add questions under the teacher's name, refuse a locked exam, others cannot edit someone's question", async () => {
  const m = makeMockPool([
    ["INSERT INTO joint_exams", () => [{ id: 3 }]],
    ["SELECT TOP 1 * FROM joint_exams WHERE id = @id", (i) => (i.id === 3 ? [EXAM] : i.id === 4 ? [{ ...EXAM, id: 4, status: "locked" }] : [])],
    ["SELECT subject, position FROM joint_exam_papers", () => [{ subject: "Mathematics", position: 1 }]],
    ["SELECT TOP 1 name FROM Teachers", (i) => [{ name: i.id === 5 ? "Mary Atieno" : "John Otieno" }]],
    ["SELECT TOP 1 * FROM joint_exam_papers WHERE id = @id AND exam_id = @e", (i) => (i.id === 10 ? [{ id: 10, exam_id: i.e, subject: "Biology" }] : [])],
    ["SELECT COUNT(*) AS n, ISNULL(MAX(position), 0) AS mx", () => [{ n: 2, mx: 7 }]],
    ["INSERT INTO joint_exam_questions", (i, n) => [{ id: 100 + n }]],
    ["SELECT TOP 1 * FROM joint_exam_questions WHERE id = @id", () => [{ id: 101, exam_id: 3, paper_id: 10, position: 8, author_id: 5, author_role: "teacher", author_name: "Mary Atieno", data: JSON.stringify(X.cleanQuestion(Q_MCQ)) }]],
  ]);
  const out = await JS.createExam(m.pool, TEACHER, { title: EXAM.title, level: "Grade 9", term: 1, year: 2027, subjects: [{ name: "Mathematics" }, { name: "Biology", subjectId: 9 }] });
  assert.deepStrictEqual(out, { id: 3 });
  const ins = m.log.find((l) => /INSERT INTO joint_exams/.test(l.sql));
  assert.deepStrictEqual([ins.inputs.cb, ins.inputs.cr, ins.inputs.cn], [5, "teacher", "Mary Atieno"]);
  const paperIns = m.log.filter((l) => /INSERT INTO joint_exam_papers/.test(l.sql));
  assert.deepStrictEqual(paperIns.map((l) => [l.inputs.s, l.inputs.sid, l.inputs.p]), [["Biology", 9, 2]], "Mathematics already there; Biology goes after it");

  const added = await JS.addQuestions(m.pool, OTHER, 3, 10, [Q_MCQ, Q_STR], { source: "word" });
  assert.deepStrictEqual(added, { added: 2, ids: [101, 102] });
  const qIns = m.log.filter((l) => /INSERT INTO joint_exam_questions/.test(l.sql));
  assert.deepStrictEqual(qIns.map((l) => [l.inputs.pos, l.inputs.an, l.inputs.src, JSON.parse(l.inputs.d).type]), [[8, "John Otieno", "word", "mcq"], [9, "John Otieno", "word", "structured"]]);

  await JS.addQuestions(m.pool, TEACHER, 4, 10, [Q_MCQ]).then(() => assert.fail(), (e) => assert.strictEqual(e.status, 409));
  await JS.addQuestions(m.pool, TEACHER, 3, 99, [Q_MCQ]).then(() => assert.fail(), (e) => assert.strictEqual(e.status, 404));
  await JS.editQuestion(m.pool, OTHER, 3, 10, 101, Q_STR).then(() => assert.fail(), (e) => { assert.strictEqual(e.status, 403); assert.match(e.message, /Mary Atieno/); });
  assert.deepStrictEqual(await JS.editQuestion(m.pool, TEACHER, 3, 10, 101, Q_STR), { ok: true });
  assert.deepStrictEqual(await JS.editQuestion(m.pool, ADMIN, 3, 10, 101, Q_STR), { ok: true }, "the office can correct any question");
  await JS.setStatus(m.pool, OTHER, 3, "locked").then(() => assert.fail(), (e) => assert.strictEqual(e.status, 403));
  assert.deepStrictEqual(await JS.setStatus(m.pool, TEACHER, 3, "locked"), { ok: true, status: "locked" });
  await JS.removePaper(m.pool, OTHER, 3, 10).then(() => assert.fail(), (e) => assert.strictEqual(e.status, 403));
  for (const s of JS.STATEMENTS) assert.ok(/IF NOT EXISTS/.test(s) && !/dbo\./.test(s));
});

test("service: the exam page shows papers with progress, who wrote each question, what the viewer may edit, notes and what is missing", async () => {
  const m = makeMockPool([
    ["SELECT TOP 1 * FROM joint_exams WHERE id = @id", () => [EXAM]],
    ["SELECT * FROM joint_exam_papers WHERE exam_id = @e", () => [{ id: 10, subject: "Biology", status: "ready", duration_min: 60 }, { id: 11, subject: "English", status: "drafting" }]],
    ["SELECT * FROM joint_exam_questions WHERE exam_id = @e", () => [
      { id: 1, paper_id: 10, position: 1, author_id: 6, author_role: "teacher", author_name: "John Otieno", data: JSON.stringify(X.cleanQuestion(Q_MCQ)) },
      { id: 2, paper_id: 10, position: 2, author_id: 5, author_role: "teacher", author_name: "Mary Atieno", data: JSON.stringify(X.cleanQuestion({ ...Q_STR, guide: "" })) },
    ]],
    ["FROM joint_exam_notes WHERE exam_id = @e", () => [{ id: 1, paper_id: 10, body: "Q2 needs a guide", author_id: 6, author_role: "teacher", author_name: "John Otieno" }]],
  ]);
  const d = await JS.getExam(m.pool, OTHER, 3);
  assert.strictEqual(d.exam.canManage, false);
  const bio = d.papers[0];
  assert.deepStrictEqual(bio.progress, { questions: 2, marks: 6, missingScheme: 1, contributors: ["John Otieno", "Mary Atieno"] });
  assert.deepStrictEqual(bio.questions.map((q) => [q.author, q.mine, q.canEdit, q.type]), [["John Otieno", true, true, "mcq"], ["Mary Atieno", false, false, "structured"]]);
  assert.deepStrictEqual(bio.notes.map((n) => [n.body, n.mine]), [["Q2 needs a guide", true]]);
  assert.deepStrictEqual(d.problems, ["Biology: 1 question has no answer or marking guide.", "English: no questions yet."]);
  const asMgr = await JS.getExam(m.pool, TEACHER, 3);
  assert.ok(asMgr.exam.canManage && asMgr.papers[0].questions.every((q) => q.canEdit));
});

/* ---------------- routes ---------------- */
test("router: staff only; whole-exam ZIP has every subject paper and, apart, every marking scheme; one paper downloads as questions or scheme", async () => {
  const PAPERS = [
    { paper: { id: 10, subject: "Biology", duration_min: 60 }, questions: [X.cleanQuestion(Q_MCQ), X.cleanQuestion(Q_STR)] },
    { paper: { id: 11, subject: "English" }, questions: [] },
    { paper: { id: 12, subject: "Mathematics" }, questions: [X.cleanQuestion({ type: "short", text: "Work out 12 x 12.", marks: 2, guide: "144" })] },
  ];
  const service = { papersForPrint: async (pool, id, pid) => ({ exam: EXAM, papers: pid ? PAPERS.filter((x) => x.paper.id === pid) : PAPERS }), listExams: async () => [] };
  const router = createJointRouter({ protect: (req, res, next) => next(), service, institutionOf: async () => ({ schoolName: "Eregi School" }) });
  const paths = router.stack.filter((l) => l.route).map((l) => `${Object.keys(l.route.methods)[0].toUpperCase()} ${l.route.path}`);
  for (const p of ["GET /", "POST /", "GET /subjects", "GET /:id", "PUT /:id", "POST /:id/status", "DELETE /:id", "POST /:id/papers", "PUT /:id/papers/:pid", "DELETE /:id/papers/:pid",
    "POST /:id/papers/:pid/questions", "PUT /:id/papers/:pid/questions/:qid", "DELETE /:id/papers/:pid/questions/:qid", "POST /:id/papers/:pid/questions/:qid/move",
    "POST /:id/papers/:pid/import", "POST /:id/papers/:pid/notes", "GET /:id/papers/:pid/download", "GET /:id/download"]) assert.ok(paths.includes(p), p);

  const student = await run(router, "get", "/", { user: { id: 1, role: "student" }, query: {}, params: {} });
  assert.strictEqual(student.statusCode, 403);

  const z = await run(router, "get", "/:id/download", { user: TEACHER, params: { id: "3" }, query: { format: "both" }, pool: {} });
  assert.strictEqual(z.statusCode, 200); assert.strictEqual(z.headers["Content-Type"], "application/zip");
  const zip = await JSZip.loadAsync(z.body);
  const files = Object.keys(zip.files).filter((n) => !zip.files[n].dir).sort();
  assert.deepStrictEqual(files, ["Marking schemes/Biology - marking scheme.docx", "Marking schemes/Biology - marking scheme.pdf", "Marking schemes/Mathematics - marking scheme.docx", "Marking schemes/Mathematics - marking scheme.pdf",
    "Question papers/Biology.docx", "Question papers/Biology.pdf", "Question papers/Mathematics.docx", "Question papers/Mathematics.pdf", "READ ME.txt"]);
  const readme = await zip.file("READ ME.txt").async("string");
  assert.ok(/Not included \(no questions yet\): English/.test(readme) && /still open/.test(readme));
  const paperTxt = pdfText(await zip.file("Question papers/Biology.pdf").async("nodebuffer"));
  const schemeTxt = pdfText(await zip.file("Marking schemes/Biology - marking scheme.pdf").async("nodebuffer"));
  assert.ok(!paperTxt.includes("Broad lamina") && schemeTxt.includes("Broad lamina") && schemeTxt.includes("MARKING SCHEME"));
  assert.ok(paperTxt.includes("EREGI SCHOOL") && paperTxt.includes("Biology"));

  const one = await run(router, "get", "/:id/papers/:pid/download", { user: TEACHER, params: { id: "3", pid: "12" }, query: { doc: "scheme", format: "docx" }, pool: {} });
  assert.strictEqual(one.statusCode, 200);
  assert.match(one.headers["Content-Disposition"], /Mathematics - marking scheme\.docx/);
  const empty = await run(router, "get", "/:id/papers/:pid/download", { user: TEACHER, params: { id: "3", pid: "11" }, query: {}, pool: {} });
  assert.strictEqual(empty.statusCode, 400);
  const badId = await run(router, "get", "/:id/download", { user: TEACHER, params: { id: "abc" }, query: {}, pool: {} });
  assert.strictEqual(badId.statusCode, 404);
});

test("marketplace: library ZIP of bought items (paper + scheme apart, licence line each), never an item the school does not own; studio ZIP + Word; deliver to a joint exam", async () => {
  const lic = { 1: { id: 1, code: "DCL-AAAA-1111", item_id: 21, revision_id: 31, live_revision_id: 31, tenant: "eregi", title: "Biology End Term" }, 2: { id: 2, code: "DCL-BBBB-2222", item_id: 22, revision_id: 32, live_revision_id: 32, tenant: "eregi", title: "Maths CAT" } };
  const rev = (title, q) => ({ meta_json: JSON.stringify({ type: "exam", title, subject: "Science", level: "Grade 9", durationMin: 60 }), content_json: JSON.stringify({ questions: [q] }), rev_no: 1 });
  const mp = makeMockPool([
    ["FROM mkt_licences l INNER JOIN mkt_items i", (i) => (lic[i.id] && i.t === "eregi" ? [lic[i.id]] : [])],
    ["SELECT TOP 1 * FROM mkt_revisions WHERE id = @id", (i) => (i.id === 31 ? [rev("Biology End Term", Q_STR)] : i.id === 32 ? [rev("Maths CAT", Q_MCQ)] : [])],
  ]);
  const router = createMarketRouter({ marketPool: async () => mp.pool, protect: (req, res, next) => { req.user = req.user || TEACHER; next(); }, institutionOf: async () => ({ schoolName: "Eregi School" }) });
  const paths = router.stack.filter((l) => l.route).map((l) => `${Object.keys(l.route.methods)[0].toUpperCase()} ${l.route.path}`);
  for (const p of ["GET /shop/library-zip", "GET /studio/items-zip", "GET /shop/library/:id/paper", "GET /studio/items/:id/paper"]) assert.ok(paths.includes(p), p);

  const res = await run(router, "get", "/shop/library-zip", { user: TEACHER, headers: {}, query: { ids: "1,2", format: "pdf" }, pool: {} });
  assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body && res.body.message));
  assert.match(res.headers["Content-Disposition"], /Marketplace papers \(2\)\.zip/);
  const zip = await JSZip.loadAsync(res.body);
  const files = Object.keys(zip.files).filter((n) => !zip.files[n].dir).sort();
  assert.deepStrictEqual(files, ["01 Biology End Term/Biology End Term - marking scheme.pdf", "01 Biology End Term/Biology End Term - questions.pdf", "02 Maths CAT/Maths CAT - marking scheme.pdf", "02 Maths CAT/Maths CAT - questions.pdf"]);
  const t = pdfText(await zip.file("02 Maths CAT/Maths CAT - questions.pdf").async("nodebuffer"));
  assert.ok(t.includes("DCL-BBBB-2222") && t.includes("Licensed to Eregi School"), "each paper keeps its own licence line");

  const notMine = await run(router, "get", "/shop/library-zip", { user: TEACHER, headers: {}, query: { ids: "1,9" }, pool: {} });
  assert.strictEqual(notMine.statusCode, 404);
  const none = await run(router, "get", "/shop/library-zip", { user: TEACHER, headers: {}, query: { ids: "" }, pool: {} });
  assert.strictEqual(none.statusCode, 400);
  const student = await run(router, "get", "/shop/library-zip", { user: { id: 1, role: "student", tenant: "eregi" }, headers: {}, query: { ids: "1" }, pool: {} });
  assert.strictEqual(student.statusCode, 403);
});

test("frontend wiring: the joint exams page, routes and menus exist; the market library offers ZIP and the joint exam target", () => {
  const fs = require("fs"), path = require("path");
  const src = (p) => fs.readFileSync(path.join(__dirname, "../../frontend/src", p), "utf8");
  const server = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  assert.ok(/app\.use\("\/api\/joint-exams", moduleGate\("exams"\), require\("\.\/routes\/jointExams"\)\(\)\)/.test(server));
  const app = src("App.jsx");
  assert.ok(app.includes('path="/joint-exams"') && app.includes('path="joint-exams"'));
  const hubs = src("moduleHubs.js");
  assert.ok(hubs.includes('route: "/joint-exams"') && hubs.includes('path: "/teacher/joint-exams"'));
  const shop = src("components/market/MarketShop.jsx");
  assert.ok(shop.includes("/market/shop/library-zip") && shop.includes('"joint-exam"'));
  const studio = src("components/market/ContributorStudio.jsx");
  assert.ok(studio.includes("/market/studio/items-zip"));
  const jx = src("components/jointExams/JointExams.jsx");
  for (const s of ["/joint-exams", "/download?format=", "/download?doc=", "/notes", "/import", 'data-guide="jx-download"', "Marking scheme (Word)"]) assert.ok(jx.includes(s), s);
});
