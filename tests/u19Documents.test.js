/* Update 19 (report overhaul Phases 4 and 5): leave-out permit, meal card, certificates
   (graduation and LMS), the LMS revoke hook into the house registry. */
process.env.DOC_PROTECT = process.env.DOC_PROTECT || "0";
const { suite, test, assert } = require("./helpers/tinytest");
const { pdfText } = require("./helpers/pdfText");
const reg = require("../utils/docKit/registry");
const { permitFacts, buildLeavePermitPdf } = require("../services/leaveOut/permitPdf");
const { buildCertificatePdf } = require("../utils/docKit/certificate");
const { certificateFacts } = require("../utils/lmsCertificatePdf");

suite("u19Documents.test.js");

let last = Promise.resolve();
const serial = (name, fn) => { const p = last.then(() => fn()); last = p.catch(() => {}); test(name, () => p); };

const repo = reg.memoryRepo();
// per-request test hooks (registry.issueForRequest / protectFor): no shared state is patched
const KIT = { repo, protect: false };

/* A pool whose queries answer from a small script: [regex, recordset] pairs, first match wins. */
function fakePool(script) {
  const log = [];
  return {
    log,
    request() {
      const inputs = {};
      const r = {
        input(k, _t, v) { inputs[k] = v; return r; },
        async query(q) { log.push({ q, inputs: { ...inputs } }); const hit = script.find(([re]) => re.test(q)); return { recordset: hit ? (typeof hit[1] === "function" ? hit[1](inputs) : hit[1]) : [] }; },
      };
      return r;
    },
  };
}
function fakeRes() {
  const res = { statusCode: 200, headers: {}, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.setHeader = (k, v) => { res.headers[String(k).toLowerCase()] = v; };
  res.send = (b) => { res.body = b; return res; };
  return res;
}
/* the last handler of an Express route, so the test calls the route body directly */
function routeHandler(router, method, path) {
  const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
  if (!layer) throw new Error(`no route ${method} ${path}`);
  const st = layer.route.stack;
  return st[st.length - 1].handle;
}

/* ----------------------------------------------------------------- permit */
test("permit facts: only approved / admin-granted leave is valid; return time = start + duration", () => {
  const f = permitFacts({ status: "approved", leave_type: "short_stay", duration: 90, approved_at: "2026-11-30T06:00:00Z", final_approver_name: "Dean Ouma" });
  assert.equal(f.valid, true);
  assert.equal(f.type, "Short stay");
  assert.equal(f.duration, "1.5 hours");
  assert.equal(f.untilDate.toISOString(), "2026-11-30T07:30:00.000Z");
  assert.equal(f.approvedBy, "Dean Ouma");
  assert.equal(permitFacts({ status: "admin_granted", is_admin_granted: 1, granted_by_name: "Admin", duration: 2880 }).duration, "2 days");
  assert.equal(permitFacts({ status: "pending" }).valid, false);
  assert.equal(permitFacts({ status: "rejected" }).valid, false);
});

test("permit PDF: learner, gate code, verification code and signatures are printed", async () => {
  const security = { docNo: "LO-2026-000007-X", code: "ABCD-EFGH-JKMN", url: "https://portal.test/verify/doc/t/ABCD-EFGH-JKMN", fingerprint: "a1b2c3d4e5f6a7b8c9d0e1f2", protect: false };
  const pdf = await buildLeavePermitPdf({ leave: { id: 7, status: "approved", leave_type: "long", duration: 4320, approved_at: new Date(), student_name: "Achieng Otieno", admissionNo: "KHS/001", studentClass: "Form 3 East", reason: "Family function", gate_code: "G-4821", final_approver_name: "Dean Ouma" }, institution: { schoolName: "Kisumu Hills" }, security });
  const text = await pdfText(pdf);
  ["Leave-out permit", "Achieng Otieno", "KHS/001", "G-4821", "Family function", "LO-2026-000007-X", "ABCD-EFGH-JKMN", "Dean of students"].forEach((t) => assert.ok(text.includes(t), `missing ${t}`));
});

serial("permit route: own approved permit 200 and registered LO-; other learner 404; pending 409", async () => {
  {
    const router = require("../routes/leaveOutRoutes")(Promise.resolve({}), require("mssql"));
    const h = routeHandler(router, "get", "/:id/permit.pdf");
    const leaves = { 5: { id: 5, student_id: 11, status: "approved", leave_type: "short_stay", duration: 120, approved_at: new Date(), student_name: "Brian Kiprotich", admissionNo: "KHS/2", studentClass: "F2", gate_code: "G-1" }, 6: { id: 6, student_id: 11, status: "pending", duration: 60 } };
    const pool = fakePool([[/FROM leave_outs/, (i) => (leaves[i.id] ? [leaves[i.id]] : [])], [/SchoolSettings/, [{ schoolName: "Kisumu Hills" }]]]);
    let res = fakeRes();
    await h({ params: { id: "5" }, user: { id: 11, role: "student" }, pool, docKit: KIT }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body && res.body.message));
    assert.ok(/^LO-/.test(res.headers["x-doc-no"]), res.headers["x-doc-no"]);
    assert.ok((await pdfText(res.body)).includes("Brian Kiprotich"));
    const found = await reg.lookup(repo, res.headers["x-doc-code"]);
    assert.equal(found.type, "leave-out");
    res = fakeRes();
    await h({ params: { id: "5" }, user: { id: 99, role: "student" }, pool, docKit: KIT }, res);
    assert.equal(res.statusCode, 404, "another learner's permit looks missing");
    res = fakeRes();
    await h({ params: { id: "6" }, user: { id: 11, role: "student" }, pool, docKit: KIT }, res);
    assert.equal(res.statusCode, 409);
    res = fakeRes();
    await h({ params: { id: "5" }, user: { id: 2, role: "teacher" }, pool, docKit: KIT }, res);
    assert.equal(res.statusCode, 403, "only leave staff besides the learner");
    res = fakeRes();
    await h({ params: { id: "5" }, user: { id: 2, role: "sub_admin" }, pool, docKit: KIT }, res);
    assert.equal(res.statusCode, 200);
  }
});

/* ------------------------------------------------------------- meal card */
serial("meal card PDF: learner gets own card (ID-); another learner's id is 404; codes not printed", async () => {
  {
    const router = require("../routes/mealRoutes");
    const h = routeHandler(router, "get", "/my/:id/card.pdf");
    const pool = fakePool([[/FROM meal_cards/, (i) => (Number(i.id) === 11 ? [{ id: 3, card_number: "MC-0042", meals_per_day: 3, meals_remaining: 41, status: "active", student_id: 11, name: "Achieng Otieno", admissionNo: "KHS/001", studentClass: "F3" }] : [])], [/SchoolSettings/, [{ schoolName: "Kisumu Hills" }]]]);
    let res = fakeRes();
    await h({ params: { id: "11" }, user: { id: 11, role: "student" }, pool, docKit: KIT }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body && res.body.message));
    assert.ok(/^ID-/.test(res.headers["x-doc-no"]));
    const text = await pdfText(res.body);
    ["Meal card", "MC-0042", "Achieng Otieno", "Catering officer"].forEach((t) => assert.ok(text.includes(t), `missing ${t}`));
    res = fakeRes();
    await h({ params: { id: "12" }, user: { id: 11, role: "student" }, pool, docKit: KIT }, res);
    assert.equal(res.statusCode, 404);
  }
});

/* ---------------------------------------------------------- certificates */
test("certificate builder: one page per holder, each with its own code; works without a registry", async () => {
  const sec = (n) => ({ docNo: `CT-2026-00000${n}-X`, code: `ABCD-EFGH-JKM${n}`, url: `https://portal.test/verify/doc/t/ABCD-EFGH-JKM${n}`, fingerprint: "a1b2c3d4e5f6a7b8c9d0e1f2" });
  const pdf = await buildCertificatePdf({ protect: false, institution: { schoolName: "Kisumu Teachers College" }, certificates: [
    { kicker: "Certificate of completion", title: "Completion of studies", holder: "Achieng Otieno", body: "has completed ...", details: [["Year", "2026"]], signatures: [{ title: "Principal", name: "Dr. Mwangi" }], security: sec(2) },
    { kicker: "Certificate of completion", title: "Completion of studies", holder: "Brian Kiprotich", security: sec(3) },
    { kicker: "Course certificate", title: "Assessment basics", holder: "Mary Wanjiru", security: null },
  ] });
  const text = await pdfText(pdf);
  ["Achieng Otieno", "Brian Kiprotich", "Mary Wanjiru", "ABCD-EFGH-JKM2", "ABCD-EFGH-JKM3", "CT-2026-000002-X", "Dr. Mwangi", "Page 3 of 3"].forEach((t) => assert.ok(text.includes(t), `missing ${t}`));
  assert.equal((pdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) || []).length, 3, "three pages");
  let err = null; try { await buildCertificatePdf({ certificates: [] }); } catch (e) { err = e; } assert.ok(err, "empty list refused");
});

serial("graduation certificates route: drawn from the Graduations records, each registered CT-; caps and empty input", async () => {
  {
    const router = require("../routes/graduation");
    const h = routeHandler(router, "post", "/completion-certificates.pdf");
    const pool = fakePool([
      [/FROM Graduations/, [{ id: 1, studentId: 11, name: "Achieng Otieno", admissionNo: "KTC/1", studentClass: "PTE 3", graduationYear: 2026 }, { id: 2, studentId: 12, name: "Brian Kiprotich", admissionNo: "KTC/2", studentClass: "PTE 3", graduationYear: 2026 }]],
      [/SchoolOfficials/, [{ title: "Principal", name: "Dr. Jane Mwangi" }, { title: "Dean of studies", name: "Mr. Ouma" }]],
      [/SchoolSettings/, [{ schoolName: "Kisumu Teachers College" }]],
    ]);
    const before = (await repo.list({ type: "certificate" })).length;
    let res = fakeRes();
    await h({ body: { ids: [1, 2, "2", "x"] }, user: { id: 1, role: "admin" }, pool, docKit: KIT }, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body && res.body.message));
    const text = await pdfText(res.body);
    ["Achieng Otieno", "Brian Kiprotich", "Dr. Jane Mwangi", "Dean of studies", "Kisumu Teachers College", "in the year 2026"].forEach((t) => assert.ok(text.includes(t), `missing ${t}`));
    assert.equal((await repo.list({ type: "certificate" })).length - before, 2, "one registry entry per graduate");
    const q = pool.log.find((x) => /FROM Graduations/.test(x.q));
    assert.deepEqual(Object.values(q.inputs).sort(), [1, 2], "ids de-duplicated and cleaned");
    res = fakeRes(); await h({ body: { ids: [] }, user: { id: 1, role: "admin" }, pool, docKit: KIT }, res); assert.equal(res.statusCode, 400);
    res = fakeRes(); await h({ body: { ids: Array.from({ length: 401 }, (_, i) => i + 1) }, user: { id: 1, role: "admin" }, pool, docKit: KIT }, res); assert.equal(res.statusCode, 413);
  }
});

test("LMS certificate facts: result, LMS code and completion date are printed; no grade gives no result line", () => {
  const f = certificateFacts({ id: 4, code: "QWER-TYUP-ASDF", final_percent: 78.25, grade_label: "B+", issued_at: "2026-11-30T08:00:00Z", course_title: "Assessment basics", student_name: "Mary Wanjiru" }, { principal: { title: "Principal", name: "Dr. Mwangi" } });
  assert.equal(f.title, "Assessment basics");
  assert.equal(f.holder, "Mary Wanjiru");
  assert.ok(f.body.includes("78.3% · B+"));
  assert.deepEqual(f.details.find((d) => d[0] === "Certificate code"), ["Certificate code", "QWER-TYUP-ASDF"]);
  assert.equal(f.details.find((d) => d[0] === "Completed")[1], "30 November 2026");
  assert.equal(f.signatures[1].name, "Dr. Mwangi");
  const g = certificateFacts({ id: 5, code: "X", final_percent: null, course_title: "C", student_name: "N" });
  assert.equal(g.details[0][1], null);
  assert.ok(!/achieved/.test(g.body));
});

test("registry revokeByRef: revokes every active copy of one record, nothing else", async () => {
  const r = reg.memoryRepo();
  const a = await reg.issue(r, { type: "certificate", ref: "lms-cert:9", content: { v: 1 } });
  const b = await reg.issue(r, { type: "certificate", ref: "lms-cert:9", content: { v: 2 } });
  const c = await reg.issue(r, { type: "certificate", ref: "lms-cert:10", content: { v: 1 } });
  assert.equal(await r.revokeByRef("certificate", "lms-cert:9", "Revoked in the LMS"), 2);
  assert.equal((await reg.lookup(r, a.code)).status, "revoked");
  assert.equal((await reg.lookup(r, b.code)).status, "revoked");
  assert.equal((await reg.lookup(r, c.code)).status, "valid");
  assert.equal(await r.revokeByRef("certificate", "lms-cert:9", "again"), 0);
});
