/* Update 17: server-drawn Savannah report cards, class packs, generic documents and the issued-documents register. */
process.env.DOC_PROTECT = "0";
const { suite, test, assert } = require("./helpers/tinytest");
suite("documents.test.js");
const reg = require("../utils/docKit/registry");
const { normaliseCard, ladderOf } = require("../utils/docKit/reportCard");
const { checkCard } = require("../utils/reportCardTruth");
const { pdfText } = require("./helpers/pdfText");
const router = require("../routes/documents");

// the route tests share one registry, so they run one after another
let last = Promise.resolve();
const serial = (name, fn) => { const p = last.then(() => fn()); last = p.catch(() => {}); test(name, () => p); };
const repo = reg.memoryRepo();
Object.assign(router._deps, {
  institution: async () => ({ schoolName: "Kisumu Hills Secondary School", motto: "Excellence", address: "P.O. Box 1, Kisumu", phone: "0712 000 000" }),
  issue: async (_req, spec) => { const r = await reg.issue(repo, spec); return { ...r, url: `https://portal.test/verify/doc/khs/${r.code}` }; },
  repo: () => repo,
  grading: async () => require("../utils/grading").DEFAULT_GRADING_SYSTEM,
  protect: () => false,
  truth: {
    studentRow: async (pool, id) => (pool.students || {})[id] || null,
    scopedMarks: async (pool, id) => ({ source: { mode: "exam" }, marks: (pool.marks || {})[id] || [] }),
    positionsFor: async () => ({ classPosition: 3, classRankedCount: 41, overallPosition: 9, overallRankedCount: 160 }),
    checkCard,
  },
});

const handler = (path) => { const l = router.stack.find((x) => x.route && x.route.path === path); return l.route.stack[l.route.stack.length - 1].handle; };
const layers = (path) => router.stack.find((x) => x.route && x.route.path === path).route.stack.map((x) => x.handle);
function fakeRes() {
  const res = { statusCode: 200, headers: {}, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.json = (b) => { res.body = b; return res; };
  res.send = (b) => { res.body = b; return res; };
  return res;
}
const pages = (buf) => (buf.toString("latin1").match(/\/Type \/Page[^s]/g) || []).length;
const POOL = {
  students: { 7: { id: 7, name: "Jane Achieng Otieno", admissionNo: "KHS/041", className: "Form 3 East", photoUrl: null } },
  marks: { 7: [{ subjectName: "English", percentage: 72.4 }, { subjectName: "Mathematics", percentage: 81 }, { subjectName: "Chemistry", percentage: 49.9 }] },
};
const CARD = {
  title: "Report Form",
  learner: { name: "Typed Name", className: "Form 1", admissionNo: "X" },
  exam: { name: "End of Term 3", year: "2026" },
  maxPoints: 12,
  subjects: [
    { name: "English", code: "101", score: 72, grade: "B+", points: 10, remark: "Good" },
    { name: "Mathematics", code: "121", score: 81, grade: "A", points: 12, remark: "Excellent" },
    { name: "Chemistry", code: "233", score: 49, grade: "C-", points: 5, remark: "Needs attention" },
  ],
  summary: { mean: 67, grade: "B", result: "CREDIT", totalMarks: 202, maxMarks: 300, totalPoints: 27, maxPoints: 36 },
  remarks: [{ title: "Class teacher's remarks", name: "Mrs. Akinyi", text: "Keep it up." }, { title: "Principal's remarks", name: "Dr. Kimani", text: "A solid term." }],
};

test("normaliseCard: bounded strings and lists; numbers or null; unknown fields dropped", () => {
  const c = normaliseCard({ learner: { name: "x".repeat(500) }, subjects: Array.from({ length: 90 }, (_, i) => ({ name: `S${i}`, score: i % 3 ? String(i) : "abc" })), evil: "<script>", maxPoints: 99 });
  assert.equal(c.learner.name.length, 80);
  assert.equal(c.subjects.length, 40);
  assert.equal(c.subjects[0].score, null, "not a number -> null");
  assert.equal(c.subjects[1].score, 1);
  assert.equal(c.maxPoints, 12);
  assert.equal(c.evil, undefined);
  assert.equal(c.title, "Report Form");
});

test("ladder: points scale when the grading has points, else marks in tens", () => {
  assert.deepEqual(ladderOf({ score: 81, points: 12 }, 12), { steps: 12, on: 12, ratio: 1 });
  assert.equal(ladderOf({ score: 64, points: null }, 0).on, 6);
  assert.equal(ladderOf({ score: null, points: null }, 12).on, 0);
});

test("checkCard: a changed, invented or hidden mark is refused; floor rounding is fine", () => {
  const marks = POOL.marks[7];
  assert.ok(checkCard({ subjects: CARD.subjects }, marks).ok, "72.4 shown as 72 and 49.9 as 49 is fine");
  assert.ok(!checkCard({ subjects: [{ name: "English", score: 92 }] }, marks).ok, "raised mark");
  assert.ok(!checkCard({ subjects: [{ name: "Physics", score: 60 }] }, marks).ok, "invented subject mark");
  assert.ok(!checkCard({ subjects: [{ name: "Chemistry", score: null }] }, marks).ok, "hiding a low mark");
  assert.ok(checkCard({ subjects: [{ name: "physics", score: null, note: "AB" }] }, marks).ok, "absent without a record is fine");
});

serial("student report card: own record only, server name/positions, registered, verify code printed", async () => {
  const res = fakeRes();
  await handler("/report-card")({ user: { id: 7, role: "student" }, body: { studentId: 99, card: CARD }, pool: POOL }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body && res.body.message));
  assert.ok(/^RC-\d{4}-\d{6}-[A-Z0-9]$/.test(res.headers["x-doc-no"]), res.headers["x-doc-no"]);
  const text = await pdfText(res.body);
  assert.ok(text.includes("Jane Achieng Otieno"), "name from the Students table, not the typed one");
  assert.ok(!text.includes("Typed Name"));
  assert.ok(text.includes(res.headers["x-doc-code"]), "code printed");
  assert.ok(text.includes("SCAN TO VERIFY"));
  assert.ok(text.includes("41"), "server class size");
  const found = await reg.lookup(repo, res.headers["x-doc-code"]);
  assert.equal(found.holder, "Jane A.");
  assert.equal(found.type, "report-card");
  const marksLine = found.lines.find((l) => l[0] === "Marks");
  assert.ok(marksLine && /101 72/.test(marksLine[1]) && /233 49/.test(marksLine[1]), JSON.stringify(found.lines));
  assert.ok(found.lines.some((l) => l[0] === "Class position" && l[1] === "3 of 41"));
  // the same card again = the same code (idempotent)
  const res2 = fakeRes();
  await handler("/report-card")({ user: { id: 7, role: "student" }, body: { card: CARD }, pool: POOL }, res2);
  assert.equal(res2.headers["x-doc-code"], res.headers["x-doc-code"]);
});

serial("student report card: a tampered mark is refused with 409 and nothing is registered", async () => {
  const before = repo.rows.length;
  const res = fakeRes();
  const bad = { ...CARD, subjects: CARD.subjects.map((x) => (x.name === "Chemistry" ? { ...x, score: 79, grade: "B+" } : x)) };
  await handler("/report-card")({ user: { id: 7, role: "student" }, body: { card: bad }, pool: POOL }, res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, "MARKS_CHANGED");
  assert.equal(repo.rows.length, before);
});

serial("result slip: own document type; two slips share one A4 page", async () => {
  const res = fakeRes();
  await handler("/report-card")({ user: { id: 7, role: "student" }, body: { card: CARD, layout: "slip" }, pool: POOL }, res);
  assert.equal(res.statusCode, 200);
  assert.ok(/^RS-/.test(res.headers["x-doc-no"]));
  const packRes = fakeRes();
  await handler("/report-cards")({ user: { id: 1, role: "admin" }, body: { layout: "slip", cards: [1, 2, 3].map((i) => ({ card: { ...CARD, learner: { name: `Learner ${i}` } } })) }, pool: POOL }, packRes);
  assert.equal(packRes.statusCode, 200);
  assert.equal(pages(packRes.body), 2, "3 slips -> 2 pages");
});

serial("class pack: staff only; one registered card (own code) per learner", async () => {
  const guard = layers("/report-cards")[1];
  const denied = fakeRes();
  let passed = false;
  guard({ user: { role: "student" } }, denied, () => { passed = true; });
  assert.equal(denied.statusCode, 403);
  assert.ok(!passed);
  const before = repo.rows.length;
  const res = fakeRes();
  const cards = ["Brian Kiprop", "Mary Wanjiru", "Kevin Omondi"].map((n) => ({ card: { ...CARD, learner: { name: n, className: "Form 3 East" } } }));
  await handler("/report-cards")({ user: { id: 1, role: "teacher" }, body: { cards, kind: "transcript" }, pool: POOL }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(pages(res.body), 3);
  const added = repo.rows.slice(before);
  assert.equal(added.length, 3);
  assert.equal(new Set(added.map((r) => r.code)).size, 3);
  assert.ok(added.every((r) => r.doc_type === "transcript"));
  const text = await pdfText(res.body);
  assert.ok(text.includes("Transcript") && text.includes("Mary Wanjiru"));
});

serial("generic document: spec is bounded and cleaned; bars, podium and table are drawn and registered", async () => {
  const spec = router._cleanSpec({
    type: "nonsense", title: "Merit list", sections: [
      { heading: "Top three", podium: [{ name: "Jane", value: "81%" }, { name: "Brian", value: "79%" }, { name: "Mary", value: "77%" }, { name: "Extra" }] },
      { heading: "Subject means", bars: { items: [{ label: "Mathematics", value: 64 }, { label: "Bad", value: "x" }], mark: 50 } },
      { heading: "List", columns: [{ key: "pos", header: "Pos" }, { key: "bad key!" }, { key: "name", header: "Name" }], rows: [{ pos: 1, name: "Jane", secret: "no" }] },
      { junk: true },
    ],
  });
  assert.equal(spec.type, "document");
  assert.equal(spec.sections.length, 3, "empty section dropped");
  assert.equal(spec.sections[0].podium.length, 3);
  assert.equal(spec.sections[1].bars.items.length, 1);
  assert.deepEqual(spec.sections[2].columns.map((c) => c.key), ["pos", "name"]);
  assert.deepEqual(spec.sections[2].rows[0], { pos: 1, name: "Jane" });
  const huge = router._cleanSpec({ sections: [{ columns: [{ key: "a" }, { key: "b" }], rows: Array.from({ length: 9000 }, () => ({ a: 1, b: 2 })) }] });
  assert.equal(huge.sections[0].rows.length, 6000, "row cap");

  const res = fakeRes();
  await handler("/render")({ user: { id: 1, role: "admin" }, body: { type: "list", title: "Merit list", examinationName: "Term 3", sections: spec.sections, lines: [["Candidates", "3"]] }, pool: POOL }, res);
  assert.equal(res.statusCode, 200);
  assert.ok(/^LS-/.test(res.headers["x-doc-no"]));
  const text = await pdfText(res.body);
  ["Top three", "Brian", "Mathematics", "64%", "pass mark", "Jane", res.headers["x-doc-code"]].forEach((t) => assert.ok(text.includes(t), `missing ${t}`));
  const found = await reg.lookup(repo, res.headers["x-doc-code"]);
  assert.ok(found.lines.some((l) => l[0] === "Issued by" && l[1] === "admin"));
  const empty = fakeRes();
  await handler("/render")({ user: { id: 1, role: "admin" }, body: { sections: [] }, pool: POOL }, empty);
  assert.equal(empty.statusCode, 400);
});

serial("update 18: analysis, teacher report and practicum types; text keeps line breaks; letters one per page", async () => {
  assert.equal(reg.TYPES.analysis, "AN"); assert.equal(reg.TYPES["teacher-report"], "TS"); assert.equal(reg.TYPES.practicum, "TP");
  const c = router._cleanSpec({ sections: [{ heading: "Notes", text: "1. First\r\n2. Second\u0007\n\n\n\n3. Third" }] });
  assert.equal(c.sections[0].text, "1. First\n2. Second \n\n3. Third");
  assert.equal(router._cleanSpec({ sections: Array.from({ length: 250 }, (_, i) => ({ text: `s${i}` })) }).sections.length, 250, "250 sections fit (cap is 600 since update 19)");

  const analysis = fakeRes();
  await handler("/render")({ user: { id: 2, role: "teacher" }, pool: POOL, body: { type: "analysis", title: "Examination analysis", examinationName: "End of Term 3", landscape: false,
    sections: [{ heading: "At a glance", stats: [{ label: "Mean", value: "61%" }] }, { heading: "Notes", text: "1. Mathematics leads.\n2. Chemistry needs support." }] } }, analysis);
  assert.equal(analysis.statusCode, 200);
  assert.ok(/^AN-/.test(analysis.headers["x-doc-no"]));
  const at = await pdfText(analysis.body);
  ["Mathematics leads.", "Chemistry needs support.", "61%"].forEach((t) => assert.ok(at.includes(t), `missing ${t}`));

  // the browser's table-export shape (utils/serverPdf.js tablesToSpec): c0.. keys, note as aside
  const list = fakeRes();
  await handler("/render")({ user: { id: 2, role: "teacher" }, pool: POOL, body: { type: "list", title: "Marks", sections: [{ heading: "Form 3 East", aside: "3 learners",
    columns: [{ key: "c0", header: "Name" }, { key: "c1", header: "Score", align: "right" }], rows: [{ c0: "Jane", c1: "72" }, { c0: "Brian", c1: "64" }] }] } }, list);
  assert.equal(list.statusCode, 200);
  const lt = await pdfText(list.body);
  ["Form 3 East", "Brian", "64"].forEach((t) => assert.ok(lt.includes(t), `missing ${t}`));

  const letter = (name) => [
    { pageBreakBefore: true, heading: "RE: Practicum student assignment", fields: [["To", name], ["Date", "1 December 2026"]], fieldColumns: 2 },
    { text: `Dear ${name},\n\nYou have been assigned:`, columns: [{ key: "no", header: "No." }, { key: "student", header: "Student" }], rows: [{ no: 1, student: "Peter Ouma" }] },
    { text: "Yours faithfully,", signatures: ["Practicum coordinator"] },
  ];
  const letters = fakeRes();
  await handler("/render")({ user: { id: 1, role: "admin" }, pool: POOL, body: { type: "practicum", title: "Practicum letters", landscape: false, sections: [...letter("Mr. Odhiambo"), ...letter("Ms. Wanjiru"), ...letter("Mr. Kiprop")] } }, letters);
  assert.equal(letters.statusCode, 200);
  assert.ok(/^TP-/.test(letters.headers["x-doc-no"]));
  assert.equal(pages(letters.body), 3, "one letter per page");
  const pt = await pdfText(letters.body);
  ["Mr. Odhiambo", "Ms. Wanjiru", "Mr. Kiprop", "Peter Ouma", "Practicum coordinator"].forEach((t) => assert.ok(pt.includes(t), `missing ${t}`));
});

serial("register: admin list with search; revoke needs a reason and the check then says revoked", async () => {
  const res0 = fakeRes();
  await handler("/render")({ user: { id: 1, role: "admin" }, body: { title: "Revocable list", ref: "rev-1", sections: [{ text: "hello" }] }, pool: POOL }, res0);
  const code = res0.headers["x-doc-code"];
  const list = fakeRes();
  await handler("/issued")({ query: { q: "Revocable" }, pool: POOL }, list);
  assert.ok(list.body.rows.some((r) => r.code === code));
  const noReason = fakeRes();
  await handler("/issued/:code/revoke")({ params: { code }, body: {}, pool: POOL }, noReason);
  assert.equal(noReason.statusCode, 400);
  const ok = fakeRes();
  await handler("/issued/:code/revoke")({ params: { code: code.replace(/-/g, "").toLowerCase() }, body: { reason: "Issued in error" }, pool: POOL }, ok);
  assert.equal(ok.statusCode, 200);
  assert.equal((await reg.lookup(repo, code)).status, "revoked");
  const again = fakeRes();
  await handler("/issued/:code/revoke")({ params: { code }, body: { reason: "again" }, pool: POOL }, again);
  assert.equal(again.statusCode, 404);
  const adminGuard = layers("/issued")[1];
  const denied = fakeRes();
  adminGuard({ user: { id: 3, role: "teacher" } }, denied, () => {});
  assert.notEqual(denied.statusCode, 200);
});

serial("class pack: staff positions for the assessment are printed; junk positions are dropped", async () => {
  const res = fakeRes();
  await handler("/report-cards")({ user: { id: 1, role: "admin" }, body: { cards: [
    { card: { ...CARD, learner: { name: "Pos Learner" }, positions: { classPosition: 4, classRankedCount: 38, overallPosition: "abc", overallRankedCount: -2 } } },
  ] }, pool: POOL }, res);
  assert.equal(res.statusCode, 200);
  const text = await pdfText(res.body);
  assert.ok(text.includes("Class position"), "class position printed");
  assert.ok(text.includes("/ 38"), "ranked count printed");
  assert.ok(!text.includes("Overall position"), "invalid overall position not printed");
});

test("positionsFor: ranks the learner in class and school from the source's marks (split papers counted once)", async () => {
  const { positionsFor } = require("../utils/reportCardTruth");
  const rows = [
    { studentId: 1, studentClass: "F3E", subjectId: 1, percentage: 80 }, { studentId: 1, studentClass: "F3E", subjectId: 2, percentage: 60 },
    { studentId: 2, studentClass: "F3E", subjectId: 1, percentage: 90 }, { studentId: 2, studentClass: "F3E", subjectId: 2, percentage: 90 },
    { studentId: 3, studentClass: "F3W", subjectId: 1, percentage: 75 }, { studentId: 3, studentClass: "F3W", subjectId: 2, percentage: 75 },
    { studentId: 4, studentClass: "F3E", subjectId: 1, percentage: 20 },
  ];
  const queries = [];
  const pool = { request() { const r = { input() { return r; }, async query(q) { queries.push(q); return { recordset: rows }; } }; return r; } };
  const p = await positionsFor(pool, 1, { mode: "assessment", id: 5 });
  assert.deepEqual([p.classPosition, p.classRankedCount, p.overallPosition, p.overallRankedCount], [2, 3, 3, 4]);
  assert.equal(p.averageScore, 70);
  assert.ok(/sourceRefId = @sourceId/.test(queries[0]), "scoped to the assessment");
  const none = await positionsFor(pool, 99, { mode: "assessment", id: 5 });
  assert.equal(none.classPosition, null);
  const off = await positionsFor(pool, 1, { mode: "none" });
  assert.equal(off.overallPosition, null);
});

test("report-link session: may POST only the report form PDF; every other write stays refused", () => {
  const { isAllowedForReportSession } = require("../utils/reportLink");
  assert.equal(isAllowedForReportSession("POST", "/api/documents/report-card"), true);
  assert.equal(isAllowedForReportSession("POST", "/api/documents/report-cards"), false);
  assert.equal(isAllowedForReportSession("POST", "/api/documents/render"), false);
  assert.equal(isAllowedForReportSession("POST", "/api/student/marks"), false);
  assert.equal(isAllowedForReportSession("GET", "/api/documents/report-card"), false);
  assert.equal(isAllowedForReportSession("GET", "/api/student/marks?x=1"), true);
  assert.equal(isAllowedForReportSession("DELETE", "/api/documents/report-card"), false);
});

test("transcript: Savannah build registers each learner and prints the code; works unregistered too", async () => {
  const { buildTranscriptPdf } = require("../utils/transcriptPdf");
  const r2 = reg.memoryRepo();
  const page = (name, id) => ({ student: { id, name, studentClass: "Form 3 East" }, generalRemarks: "Good year.",
    exams: [{ examName: "End of Term 1", term: "Term 1", academic_year: 2026, average: 64, overallResult: "CREDIT", totalMarks: 128, totalPossible: 200,
      subjects: [{ subjectName: "English", percentage: 61, grade: "B-", points: "B-", result: "CREDIT" }, { subjectName: "Mathematics", percentage: 67, grade: "B", points: "B", result: "CREDIT" }] }] });
  const issued = [];
  const buf = await buildTranscriptPdf({ institution: { schoolName: "Kisumu Hills" }, officials: [{ title: "Principal", name: "Dr. Kimani" }], classTeachers: [], title: "End of Term 1", subtitle: "", students: [page("Jane Achieng", 1), page("Brian Ouma", 2)], protect: false,
    issue: async (p) => { const r = await reg.issue(r2, { type: "transcript", ref: `student:${p.student.id}`, holderName: p.student.name, content: p.exams }); issued.push(r); return { ...r, url: `https://x.test/verify/doc/t/${r.code}` }; } });
  assert.equal(issued.length, 2);
  assert.notEqual(issued[0].code, issued[1].code);
  assert.ok(/^TR-/.test(issued[0].docNo));
  const text = await pdfText(buf);
  [issued[0].code, issued[1].code, issued[0].docNo, "Jane Achieng", "Brian Ouma", "VERIFICATION CODE", "Page 1 of 2"].forEach((t) => assert.ok(text.includes(t), `missing ${t}`));
  assert.equal((await reg.lookup(r2, issued[1].code)).holder, "Brian O.");
  const plain = await buildTranscriptPdf({ institution: { schoolName: "Kisumu Hills" }, officials: [], classTeachers: [], title: "End of Term 1", subtitle: "", students: [page("Jane Achieng", 1)], protect: false });
  const t2 = await pdfText(plain);
  assert.ok(t2.includes("Jane Achieng") && !t2.includes("VERIFICATION CODE"));
});

test("fee statement: ledger merges charges and payments by date, reversed payments move nothing; PDF registered", async () => {
  const { statementLedger, buildStatementPdf } = require("../services/studentFees/statementPdf");
  const summary = { student: { id: 7, name: "Jane Achieng", admissionNo: "KHS/041", studentClass: "Form 3" }, currency: "KES", totals: { charged: 30000, paid: 20000, balance: 10000 },
    charges: [{ description: "Tuition", amount: 18000, due_date: "2026-01-06", status: "active" }, { description: "Boarding", amount: 12000, due_date: "2026-01-06", status: "active" }, { description: "Voided", amount: 999, due_date: "2026-01-06", status: "void" }],
    payments: [{ receiptNo: "FR-000001", amount: 20000, paid_at: "2026-01-04T09:00:00Z", status: "confirmed" }, { receiptNo: "FR-000002", amount: 5000, paid_at: "2026-02-01T09:00:00Z", status: "reversed" }, { receiptNo: "FR-000003", amount: 1, paid_at: "2026-02-02T09:00:00Z", status: "unmatched" }] };
  const led = statementLedger(summary);
  assert.equal(led.rows.length, 4);
  assert.equal(led.rows[0].ref, "FR-000001");
  assert.equal(led.rows[0].balance, "(20,000.00)");
  assert.equal(led.rows[3].balance, "10,000.00");
  assert.deepEqual(led.totals, { charged: 30000, paid: 20000, balance: 10000 });
  const r3 = reg.memoryRepo();
  const sec = await reg.issue(r3, { type: "statement", ref: "student:7:statement:2026-11-30", holderName: "Jane Achieng", content: led });
  const text = await pdfText(await buildStatementPdf({ summary, institution: { schoolName: "Kisumu Hills" }, security: { ...sec, url: "https://x.test/v", protect: false } }));
  ["Fee Statement", "Jane Achieng", "Kenya Shillings ten thousand only", "REVERSED", sec.code, sec.docNo].forEach((t) => assert.ok(text.includes(t), `missing ${t}`));
  assert.ok(/^FS-/.test(sec.docNo));
});

test("receipt and fee structure: Savannah build keeps the amount in words, verify code and document number", async () => {
  const { buildReceiptPdf } = require("../services/studentFees/receiptPdf");
  const rText = await pdfText(await buildReceiptPdf({ payment: { receiptNo: "FR-000123", amount: 12500, paid_at: new Date(), channelLabel: "M-Pesa", reference: "TKU8", status: "reversed", reversed_reason: "Duplicate" },
    student: { name: "Jane Achieng" }, schoolName: "Kisumu Hills", balance: 0, verify: { code: "7K2M-9QXA", url: "https://x.test/r" }, protect: false }));
  ["FR-000123", "Kenya Shillings twelve thousand five hundred only", "7K2M-9QXA", "REVERSED", "Fully paid", "Page 1 of 1"].forEach((t) => assert.ok(rText.includes(t), `receipt missing ${t}`));
  const { buildFeeStructurePdf } = require("../services/feeStructures/pdf");
  const structure = { name: "Form 3 boarders", academic_year: "2027", classes: ["Form 3"], residence: "all", terms: ["Term 1", "Term 2"], items: [{ vote_head: "Tuition", amounts: { "Term 1": 1000, "Term 2": 500 } }] };
  const fText = await pdfText(await buildFeeStructurePdf({ structure, school: { name: "Kisumu Hills" }, security: { docNo: "FT-2026-000004-K", code: "Q7MX-2KPA-9D4E", url: "https://x.test/f", fingerprint: null }, protect: false }));
  ["Fee structure 2027", "Kenya Shillings one thousand five hundred only", "FT-2026-000004-K", "Q7MX-2KPA-9D4E", "1,500"].forEach((t) => assert.ok(fText.includes(t), `fee structure missing ${t}`));
});

/* Update 19 */
serial("generic document: up to 600 sections pass; more is refused with 413, never cut off", async () => {
  const ok = router._cleanSpec({ sections: Array.from({ length: 600 }, (_, i) => ({ text: `Part ${i}` })) });
  assert.equal(ok.sections.length, 600);
  let err = null;
  try { router._cleanSpec({ sections: Array.from({ length: 601 }, () => ({ text: "x" })) }); } catch (e) { err = e; }
  assert.ok(err && err.status === 413 && /601/.test(err.message));
  const res = fakeRes();
  await handler("/render")({ user: { id: 1, role: "admin" }, body: { title: "Letters", sections: Array.from({ length: 700 }, () => ({ text: "x" })) }, pool: POOL }, res);
  assert.equal(res.statusCode, 413);
  assert.equal(res.body.code, "TOO_LARGE");
});

test("CORS exposes the document headers the browser reads (X-Doc-No, X-Doc-Code, X-Doc-Url)", () => {
  const src = require("fs").readFileSync(require("path").join(__dirname, "..", "server.js"), "utf8");
  const m = src.match(/exposedHeaders\s*:\s*\[([^\]]*)\]/);
  assert.ok(m, "exposedHeaders list present");
  ["X-Doc-No", "X-Doc-Code", "X-Doc-Url", "Content-Disposition"].forEach((h) => assert.ok(m[1].includes(h), `missing ${h}`));
});
