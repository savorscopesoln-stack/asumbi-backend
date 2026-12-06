/* Update 16: Savannah document kit, document registry and public verification. */
process.env.DOC_PROTECT = "0";
const { suite, test, assert } = require("./helpers/tinytest");
suite("docKit.test.js");
const express = require("express");
const sec = require("../utils/docKit/security");
const reg = require("../utils/docKit/registry");
const theme = require("../utils/docKit/theme");
const { buildReportPdf } = require("../utils/reportExport");
const { pdfText } = require("./helpers/pdfText");
const verifyRouter = require("../routes/docVerify");

test("document number: check character catches a changed digit or letter", () => {
  const no = sec.documentNumber("RC", 2026, 317);
  assert.ok(/^RC-2026-000317-[A-HJKMNP-Z2-9]$/.test(no), no);
  assert.ok(sec.validDocumentNumber(no));
  assert.ok(sec.validDocumentNumber(no.toLowerCase()), "case-insensitive");
  assert.ok(!sec.validDocumentNumber(no.replace("000317", "000318")), "one digit changed");
  assert.ok(!sec.validDocumentNumber(no.replace(/^RC/, "TR")), "type changed");
  assert.ok(!sec.validDocumentNumber("nonsense"));
});

test("fingerprint: 24 beads, each 0-3, the same hash always gives the same sequence, another hash another", () => {
  const a = sec.fingerprint(reg.contentHash({ x: 1 }));
  const b = sec.fingerprint(reg.contentHash({ x: 2 }));
  assert.equal(a.length, 24);
  assert.ok(a.every((v) => v >= 0 && v <= 3));
  assert.deepEqual(a, sec.fingerprint(reg.contentHash({ x: 1 })));
  assert.notDeepEqual(a, b);
  assert.ok(new Set(a).size >= 3, "uses the palette");
});

test("content hash: key order does not matter, any change in content does", () => {
  assert.equal(reg.contentHash({ a: 1, b: [1, 2] }), reg.contentHash({ b: [1, 2], a: 1 }));
  assert.notEqual(reg.contentHash({ a: 1, b: [1, 2] }), reg.contentHash({ a: 1, b: [2, 1] }));
  assert.notEqual(reg.contentHash({ mark: 68 }), reg.contentHash({ mark: 86 }));
});

test("codes: 12 characters without look-alikes; typing is forgiving; malformed is null", () => {
  const c = reg.newCode();
  assert.ok(reg.CODE_RE.test(c), c);
  assert.ok(!/[01OIL]/.test(c.replace(/-/g, "")));
  assert.equal(reg.normaliseCode(c.toLowerCase().replace(/-/g, " ")), c);
  assert.equal(reg.normaliseCode("ABCD-EFGH-IJK1"), null, "I and 1 are not in the alphabet");
  assert.equal(reg.normaliseCode(""), null);
  assert.equal(reg.normaliseCode(null), null);
});

test("registry: same document again = same number and code; changed content = new code; old code still answers", async () => {
  const repo = reg.memoryRepo();
  const spec = { type: "report-card", ref: "student:317:exam:12", title: "Report card · End of Term 3", holderName: "Jane Achieng Otieno", lines: [["Mean", "69% (B)"], ["Admission", ""]], content: { marks: [68, 74] } };
  const one = await reg.issue(repo, spec, { year: 2026 });
  const two = await reg.issue(repo, spec, { year: 2026 });
  assert.equal(one.code, two.code); assert.equal(one.docNo, two.docNo); assert.ok(two.reused);
  assert.ok(sec.validDocumentNumber(one.docNo)); assert.ok(one.docNo.startsWith("RC-2026-"));
  const three = await reg.issue(repo, { ...spec, content: { marks: [68, 75] } }, { year: 2026 });
  assert.notEqual(three.code, one.code); assert.notDeepEqual(three.fingerprint, one.fingerprint);
  const old = await reg.lookup(repo, one.code);
  assert.equal(old.status, "valid"); assert.equal(old.holder, "Jane A.", "masked name only");
  assert.deepEqual(old.lines, [["Mean", "69% (B)"]], "empty lines dropped");
  assert.deepEqual(old.fingerprint, one.fingerprint);
  assert.equal(repo.rows.length, 2);
});

test("registry: revoked documents answer 'revoked'; unknown and malformed codes answer null", async () => {
  const repo = reg.memoryRepo();
  const r = await reg.issue(repo, { type: "transcript", ref: "s:1", title: "Transcript", content: 1 });
  assert.ok(await repo.revoke(r.code, "re-issued"));
  assert.equal((await reg.lookup(repo, r.code)).status, "revoked");
  assert.equal(await reg.lookup(repo, "AAAA-BBBB-CCCC"), null);
  assert.equal(await reg.lookup(repo, "<script>"), null);
  const again = await reg.issue(repo, { type: "transcript", ref: "s:1", title: "Transcript", content: 1 });
  assert.notEqual(again.code, r.code, "a revoked document is never re-used");
});

test("issueForRequest: never throws; with a broken database the document is produced without verification", async () => {
  const req = { pool: { request() { throw new Error("db down"); } }, tenant: "t1", get: () => "api.example" };
  const quiet = console.error; console.error = () => {};
  try { assert.equal(await reg.issueForRequest(req, { type: "exam-report", ref: "x", title: "X", content: 1 }), null); }
  finally { console.error = quiet; }
  const ok = await reg.issueForRequest({ ...req, user: { id: 9 } }, { type: "exam-report", ref: "x", title: "X", content: 1 }, { repo: reg.memoryRepo() });
  assert.ok(ok.url.includes(`/t1/${ok.code}`), ok.url);
});

test("verify URL: the portal when configured (never localhost first), else the API page", () => {
  const saved = { a: process.env.PUBLIC_APP_URL, b: process.env.FRONTEND_URL, c: process.env.DOC_VERIFY_URL };
  try {
    delete process.env.DOC_VERIFY_URL;
    process.env.FRONTEND_URL = "http://localhost:5173,https://portal.school.ke/";
    delete process.env.PUBLIC_APP_URL;
    assert.equal(reg.verifyUrlFor(null, "khss", "AAAA-BBBB-CCCC"), "https://portal.school.ke/verify/doc/khss/AAAA-BBBB-CCCC");
    delete process.env.FRONTEND_URL;
    assert.equal(reg.verifyUrlFor({ protocol: "https", get: () => "api.school.ke" }, "khss", "AAAA-BBBB-CCCC"), "https://api.school.ke/api/doc-verify/khss/AAAA-BBBB-CCCC/page");
  } finally {
    for (const [k, v] of [["PUBLIC_APP_URL", saved.a], ["FRONTEND_URL", saved.b], ["DOC_VERIFY_URL", saved.c]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

async function withServer(fn) {
  const app = express(); app.use("/api/doc-verify", verifyRouter);
  const server = await new Promise((res) => { const s = app.listen(0, "127.0.0.1", () => res(s)); });
  try { return await fn(`http://127.0.0.1:${server.address().port}/api/doc-verify`); } finally { server.close(); }
}

test("public route: genuine, revoked and unknown answers; nothing private; the page draws the fingerprint", async () => {
  const repo = reg.memoryRepo();
  const saved = { ...verifyRouter._deps };
  Object.assign(verifyRouter._deps, { hasTenant: (t) => t === "khss", getPool: async () => ({}), repo: () => repo, schoolName: async () => "Kisumu Hills" });
  verifyRouter._resetAll();
  try {
    const r = await reg.issue(repo, { type: "report-card", ref: "s:317", title: "Report card", holderName: "Jane Achieng", lines: [["Mean", "69%"]], content: { m: 1 } });
    await withServer(async (base) => {
      const good = await (await fetch(`${base}/khss/${r.code.toLowerCase()}`)).json();
      assert.equal(good.valid, true); assert.equal(good.status, "valid"); assert.equal(good.holder, "Jane A."); assert.equal(good.school, "Kisumu Hills");
      assert.deepEqual(Object.keys(good).sort(), ["docNo", "fingerprint", "holder", "issuedAt", "lines", "school", "status", "success", "title", "type", "valid"].sort());
      const page = await (await fetch(`${base}/khss/${r.code}/page`)).text();
      assert.ok(page.includes("Genuine document") && page.includes("<svg") && page.includes(r.docNo));
      for (const bad of [`${base}/other/${r.code}`, `${base}/khss/AAAA-BBBB-CCCC`, `${base}/khss/x`]) assert.deepEqual(await (await fetch(bad)).json(), { success: true, valid: false });
      await repo.revoke(r.code, "x");
      assert.equal((await (await fetch(`${base}/khss/${r.code}`)).json()).status, "revoked");
      assert.ok((await (await fetch(`${base}/khss/${r.code}/page`)).text()).includes("Revoked"));
    });
  } finally { Object.assign(verifyRouter._deps, saved); verifyRouter._resetAll(); }
});

test("public route: rate limited per client (30 a minute)", () => {
  verifyRouter._resetAll();
  let blocked = false;
  for (let i = 0; i < 31; i += 1) blocked = verifyRouter._limited("1.2.3.4", 1000);
  assert.ok(blocked); assert.ok(!verifyRouter._limited("5.6.7.8", 1000));
  verifyRouter._resetAll();
});

test("engine PDF: Savannah fonts embedded, document number, verify code and microtext printed; encrypted by default", async () => {
  assert.ok(theme.fontsAvailable(), "house fonts shipped in assets/fonts/doravo");
  const repo = reg.memoryRepo();
  const r = await reg.issue(repo, { type: "exam-report", ref: "1:summary", title: "Summary", content: [1] });
  const security = { ...r, url: reg.verifyUrlFor(null, "khss", r.code) };
  const args = { institution: { schoolName: "Asumbi Test School", motto: "Excel" }, examinationName: "Term 3", reportTitle: "Summary Report", security,
    sections: [{ heading: "Results", columns: [{ key: "a", header: "Name" }, { key: "b", header: "Mark" }], rows: [{ a: "Jane", b: 68 }] }, { signatures: ["Principal"] }] };
  const buf = await buildReportPdf(args);
  const raw = buf.toString("latin1");
  assert.ok(raw.includes("SpaceGrotesk") && raw.includes("DMSans"), "house typefaces embedded");
  assert.ok(!raw.includes("/Encrypt"), "DOC_PROTECT=0 in tests");
  const text = pdfText(buf);
  for (const t of [r.docNo, r.code, "SCAN TO VERIFY", "Summary Report", "Signature / date", "OFFICIAL SEAL"]) assert.ok(text.includes(t), `missing ${t}`);
  assert.ok(text.includes(`ASUMBI TEST SCHOOL · ${r.docNo.toUpperCase()} · GENUINE`), "microtext rule carries the document number");
  delete process.env.DOC_PROTECT;
  try {
    const locked = await buildReportPdf(args);
    assert.ok(locked.toString("latin1").includes("/Encrypt"), "production PDFs are encrypted");
    const off = await buildReportPdf({ ...args, security: { ...security, protect: false } });
    assert.ok(!off.toString("latin1").includes("/Encrypt"), "a caller can opt out");
  } finally { process.env.DOC_PROTECT = "0"; }
});

test("engine PDF: without a registry entry it still renders with the house style and the seal", async () => {
  const buf = await buildReportPdf({ institution: { schoolName: "Asumbi Test School" }, examinationName: "Term 3", reportTitle: "Grade Distribution", landscape: false, sections: [{ heading: "Grades", columns: [{ key: "g", header: "Grade" }], rows: [{ g: "A" }] }] });
  const text = pdfText(buf);
  assert.ok(text.includes("Grade Distribution") && text.includes("OFFICIAL SEAL") && !text.includes("SCAN TO VERIFY"));
  assert.equal(theme.safeText("▲ 3 ▼ 2 ✓"), "+ 3 - 2 Yes");
});
