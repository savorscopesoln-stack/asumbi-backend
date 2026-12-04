/* requestRemark: a student may only flag their own submission for a remark. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("remarkRequestOwnership.test.js");
const { requestRemark } = require("../controllers/eAssessment.controller");

// fake pool: rows = { submissionId: studentId }
function pool(rows) {
  const log = [];
  return { log, request() {
    const ins = {};
    const r = { input(n, _t, v) { ins[n] = v; return r; },
      async query(q) {
        log.push({ q, ins: { ...ins } });
        const own = rows[ins.submission_id];
        const hit = own !== undefined && (!/student_id = @student_id/.test(q) || own === ins.student_id);
        return { recordset: [], rowsAffected: [hit ? 1 : 0] };
      } };
    return r;
  } };
}
const res = () => { const r = { statusCode: 200 }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };

test("student can request a remark on their own submission", async () => {
  const p = pool({ 10: 5 }); const r = res();
  await requestRemark({ pool: p, params: { id: "10" }, body: { reason: "q3" }, user: { id: 5, role: "student" } }, r);
  assert.strictEqual(r.statusCode, 201);
  assert.ok(/student_id = @student_id/.test(p.log[0].q)); assert.strictEqual(p.log[0].ins.student_id, 5);
});

test("student cannot flag another student's submission (404, nothing updated)", async () => {
  const p = pool({ 10: 6 }); const r = res();
  await requestRemark({ pool: p, params: { id: "10" }, body: {}, user: { id: 5, role: "student" } }, r);
  assert.strictEqual(r.statusCode, 404);
});

test("bad id refused before SQL", async () => {
  const p = pool({}); const r = res();
  await requestRemark({ pool: p, params: { id: "x" }, body: {}, user: { id: 5, role: "student" } }, r);
  assert.strictEqual(r.statusCode, 400); assert.strictEqual(p.log.length, 0);
});

test("teacher (Submissions screen 'Request remark') can flag a paper allocated to them; scoped by TEACHER_SUB_ACCESS", async () => {
  const p = pool({ 10: 5 }); const r = res();
  await requestRemark({ pool: p, params: { id: "10" }, body: { reason: "mis-marked q2" }, user: { id: 9, role: "teacher" } }, r);
  assert.strictEqual(r.statusCode, 201);
  const q = p.log[0].q;
  assert.ok(/e_assessment_submission_assignments aa WHERE aa\.submission_id = s\.id AND aa\.teacher_id = @teacherId/.test(q) && /FROM e_assessment_submissions s/.test(q));
  assert.strictEqual(p.log[0].ins.teacherId, 9);
  assert.ok(!/student_id = @student_id/.test(q));
});

test("route lets students AND teachers in (it used to be student-only, so the teacher button always got 403)", () => {
  const src = require("fs").readFileSync(require("path").join(__dirname, "..", "routes", "eAssessments.js"), "utf8");
  assert.ok(/router\.post\("\/submissions\/:id\/request-remark", protect, authorize\("student", "teacher"\), requestRemark\)/.test(src));
});

test("D16: the request records who asked, and the admin's decision notifies THAT person", async () => {
  const p = pool({ 10: 5 }); const r = res();
  await requestRemark({ pool: p, params: { id: "10" }, body: {}, user: { id: 2, role: "teacher" } }, r);
  assert.ok(/remark_requested_by = @requested_by/.test(p.log[0].q));
  assert.strictEqual(p.log[0].ins.requested_by, 2); assert.strictEqual(p.log[0].ins.requested_role, "teacher");

  const { reviewRemarkRequest } = require("../controllers/eAssessment.controller");
  const run = async (row) => {
    const notes = [];
    const pl = { request() { const ins = {}; const q = { input(n, _t, v) { ins[n] = v; return q; }, async query(sqlText) {
      if (/INSERT INTO Notifications/.test(sqlText)) notes.push({ ...ins });
      return { recordset: /SELECT s\.student_id/.test(sqlText) ? [row] : [], rowsAffected: [1] };
    } }; return q; } };
    const out = res(); await reviewRemarkRequest({ pool: pl, params: { id: "10" }, body: { status: "approved" }, user: { id: 1, role: "admin" } }, out);
    return notes;
  };
  const t = await run({ student_id: 5, remark_requested_by: 2, remark_requested_role: "teacher", title: "Bio CAT", student_name: "Jane" });
  assert.strictEqual(t.length, 1); assert.strictEqual(t[0].recipientId0, 2); assert.strictEqual(t[0].recipientSource0, "Teachers");
  assert.ok(/Jane's "Bio CAT"/.test(t[0].message));
  const s = await run({ student_id: 5, remark_requested_by: 5, remark_requested_role: "student", title: "Bio CAT" });
  assert.strictEqual(s[0].recipientId0, 5); assert.strictEqual(s[0].recipientSource0, "Students");
  const old = await run({ student_id: 5, remark_requested_by: null, remark_requested_role: null, title: "Bio CAT" }); // requests filed before D16
  assert.strictEqual(old[0].recipientSource0, "Students");
});
