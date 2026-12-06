/* Update 22 (second half): issued-documents register (valid / revoked, who revoked), grouped download
   history (one row per learner), individual reports on the download link (performance maths). */
const { suite, test, assert } = require("./helpers/tinytest");
const reg = require("../utils/docKit/registry");
const { buildPerformance, performanceRemarks, examsOf } = require("../utils/learnerPerformance");
const dl = require("../utils/downloadAccess");
const documents = require("../routes/documents");

suite("u23ReportsRegister.test.js");

const issueN = async (repo, n, type = "report-card") => {
  const out = [];
  for (let i = 0; i < n; i += 1) out.push(await reg.issue(repo, { type, ref: `r${type}${i}`, title: `Doc ${i}`, holderName: `Learner ${i}`, content: { i, type } }));
  return out;
};

test("u23 register: status filter, totals and who revoked", async () => {
  const repo = reg.memoryRepo();
  const cards = await issueN(repo, 4, "report-card");
  await issueN(repo, 2, "transcript");
  assert.strictEqual(await repo.revoke(cards[0].code, "Issued in error", { id: 7, name: "Mary Admin" }), true);
  assert.strictEqual(await repo.revoke(cards[0].code, "again"), false, "a revoked document cannot be revoked twice");
  await repo.revoke(cards[1].code, "Replaced");

  const valid = await repo.list({ status: "valid" });
  const revoked = await repo.list({ status: "revoked" });
  assert.strictEqual(valid.total, 4);
  assert.strictEqual(revoked.total, 2);
  assert.ok(revoked.every((r) => r.revoked_at && r.revoke_reason));
  const first = revoked.find((r) => r.code === cards[0].code);
  assert.strictEqual(first.revoked_by_name, "Mary Admin");
  assert.strictEqual(first.revoked_by, 7);

  const byReason = await repo.list({ q: "replaced" });
  assert.strictEqual(byReason.length, 1, "search also covers the revoke reason");

  const sum = await repo.summary();
  assert.strictEqual(sum.total, 6); assert.strictEqual(sum.valid, 4); assert.strictEqual(sum.revoked, 2); assert.strictEqual(sum.revoked30, 2);
  const rc = sum.byType.find((t) => t.type === "report-card");
  assert.deepStrictEqual([rc.total, rc.valid, rc.revoked], [4, 2, 2]);

  const page = await repo.list({ limit: 2, offset: 0 });
  assert.strictEqual(page.length, 2); assert.strictEqual(page.total, 6, "total counts the whole selection, not the page");
});

test("u23 register: route helpers shape rows and filters", () => {
  const row = documents._issuedRow({ doc_no: "RC-1", code: "ABCD-EFGH-JKLM ", doc_type: "report-card", title: "T", holder: "J. O.", issued_at: new Date(0), revoked_at: new Date(1), revoke_reason: "x", revoked_by_name: "Admin" });
  assert.strictEqual(row.status, "revoked"); assert.strictEqual(row.code, "ABCD-EFGH-JKLM"); assert.strictEqual(row.revokedBy, "Admin");
  assert.strictEqual(documents._issuedRow({ code: "A", revoked_at: null }).status, "valid");
  const f = documents._issuedFilters({ status: "revoked", from: "2026-11-01", to: "2026-11-30", type: "transcript" });
  assert.strictEqual(f.status, "revoked"); assert.strictEqual(f.type, "transcript");
  assert.strictEqual(f.to.toISOString().slice(0, 10), "2026-12-01", "a plain 'to' date includes that whole day");
  assert.strictEqual(documents._issuedFilters({ status: "nonsense" }).status, null);
});

test("u23 download history: grouped rows, one per learner", () => {
  const items = dl.groupedItems([
    { studentId: 5, studentName: "Jane", username: "jane", studentClass: "F2", downloads: 4, reports: 2, transcripts: 1, personal: 1, firstAt: new Date(1), lastAt: new Date(9) },
    { studentId: null, studentName: "Old", username: "old", studentClass: null, downloads: 1, reports: 1, transcripts: 0, personal: 0, firstAt: new Date(2), lastAt: new Date(2) },
  ]);
  assert.strictEqual(items.length, 2);
  assert.strictEqual(items[0].key, "s5"); assert.strictEqual(items[0].downloads, 4); assert.strictEqual(items[0].personal, 1);
  assert.strictEqual(items[1].key, "uold");
  assert.ok(dl.KINDS.includes("progress") && dl.KINDS.includes("performance"));
  assert.deepStrictEqual(dl.parsePersonal(null), ["progress", "performance"], "both offered by default");
  assert.deepStrictEqual(dl.parsePersonal(""), [], "an empty list switches them off");
  assert.deepStrictEqual(dl.parsePersonal("performance,bogus"), ["performance"]);
});

const page = (id, exams) => ({ student: { id, name: `L${id}` }, exams });
const exam = (eid, avg, subjects, start) => ({ mainExaminationId: eid, examName: `Exam ${eid}`, average: avg, overallResult: "Pass", startDate: start, subjects });
const sub = (code, name, pct) => ({ subjectCode: code, subjectName: name, percentage: pct });

test("u23 performance: class mean, best, position and code order", () => {
  const cls = [
    page(1, [exam(10, 50, [sub("121", "Maths", 40), sub("101", "English", 60)], "2026-03-01"), exam(11, 70, [sub("121", "Maths", 80), sub("101", "English", 60), sub("231", "Biology", 70)], "2026-07-01")]),
    page(2, [exam(11, 60, [sub("121", "Maths", 50), sub("101", "English", 70), sub("231", "Biology", 60)], "2026-07-01")]),
    page(3, [exam(11, 40, [sub("121", "Maths", 30), sub("101", "English", 50), sub("231", "Biology", null)], "2026-07-01")]),
  ];
  const p = buildPerformance(1, cls, { showPositions: true });
  assert.strictEqual(p.exam.id, 11, "latest exam by default");
  assert.deepStrictEqual(p.subjects.map((s) => s.code), ["101", "121", "231"], "sorted by code");
  const maths = p.subjects.find((s) => s.code === "121");
  assert.strictEqual(maths.classMean, 53.3); assert.strictEqual(maths.classBest, 80); assert.strictEqual(maths.position, 1); assert.strictEqual(maths.size, 3);
  assert.strictEqual(maths.status, "above");
  const eng = p.subjects.find((s) => s.code === "101");
  assert.strictEqual(eng.position, 2); assert.strictEqual(eng.status, "level");
  assert.deepStrictEqual(p.position, { position: 1, size: 3 });
  assert.strictEqual(p.previous.change, 20);
  assert.ok(performanceRemarks(p).includes("Up 20 marks"));
  assert.strictEqual(buildPerformance(1, cls, { showPositions: false }).position, null, "no positions when the school hides them");
  assert.strictEqual(buildPerformance(1, cls, { showPositions: false }).subjects[0].position, null);
  assert.strictEqual(buildPerformance(1, cls, { examId: 10 }).exam.id, 10);
  assert.strictEqual(examsOf(cls[0])[0].id, 11);
  assert.strictEqual(buildPerformance(99, cls), null);
  const json = JSON.stringify(p);
  assert.ok(!json.includes("L2") && !json.includes("L3"), "no other learner's name leaves the module");
});
