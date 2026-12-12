/* Update 81: the teacher who set an e-assessment runs it like the admin (who sits and when, Start / Stop,
   desktop only, Safe Exam Browser, security, stats, attendance PDF, delete). Approval stays with the admin. */
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
suite("eaTeacherOwner.test.js");
const { makeMockPool, makeReq, makeRes } = require("./helpers/mockPool");
const O = require("../utils/eaTeacherOwner");

const row = (o) => ({ id: 1, teacher_id: 5, status: "approved", active_status: "Inactive", submitted: 0, class_id: 3, ...o });

test("ownerDecision: only the owner; Start needs approval; delete refused once scripts are in", () => {
  assert.deepStrictEqual(O.ownerDecision(5, [row()], [1]), { ok: true });
  assert.strictEqual(O.ownerDecision(6, [row()], [1]).status, 403, "another teacher");
  assert.strictEqual(O.ownerDecision(5, [row({ teacher_id: null })], [1]).status, 403, "admin-made assessment");
  assert.strictEqual(O.ownerDecision(5, [], [1]).status, 404);
  assert.strictEqual(O.ownerDecision(5, [], []).status, 400);
  assert.strictEqual(O.ownerDecision(5, [row({ status: "pending" })], [1], { start: true }).message, O.MSG.notApproved);
  assert.strictEqual(O.ownerDecision(5, [row({ status: "rejected" })], [1], { start: true }).ok, false);
  assert.strictEqual(O.ownerDecision(5, [row({ status: "pending", active_status: "Active" })], [1], { start: true }).ok, true, "stopping is always allowed");
  assert.strictEqual(O.ownerDecision(5, [row()], [1], { start: true }).ok, true);
  assert.strictEqual(O.ownerDecision(5, [row({ submitted: 2 })], [1], { delete: true }).status, 409);
  assert.strictEqual(O.ownerDecision(5, [row(), row({ id: 2, teacher_id: 9 })], [1, 2], { delete: true }).status, 403, "every id must be theirs");
});

const run = async (mw, req) => {
  const res = makeRes(); let passed = false;
  await mw(req, res, () => { passed = true; });
  return { res, passed };
};

test("ownTeacherOr: admins pass by page as before; teachers by ownership; student ids kept to the class", async () => {
  const { pool } = makeMockPool([
    ["FROM e_assessments ea WHERE ea.id IN", () => [row({ id: 7 })]],
    ["JOIN Classes c ON UPPER", () => [{ id: 100 }, { id: 101 }]],
  ]);
  let r = await run(O.ownTeacherOr("E-Assessments"), makeReq({ pool, params: { id: "7" }, user: { id: 1, role: "admin" } }));
  assert.ok(r.passed, "admin");
  r = await run(O.ownTeacherOr("E-Assessments"), makeReq({ pool, params: { id: "7" }, user: { id: 2, role: "sub_admin", permissions: [] } }));
  assert.ok(!r.passed && r.res.statusCode === 403, "sub-admin without the page");
  r = await run(O.ownTeacherOr("E-Assessments"), makeReq({ pool, params: { id: "7" }, user: { id: 5, role: "teacher" } }));
  assert.ok(r.passed, "owner teacher");
  r = await run(O.ownTeacherOr("E-Assessments"), makeReq({ pool, params: { id: "7" }, user: { id: 6, role: "teacher" } }));
  assert.ok(!r.passed && r.res.statusCode === 403, "other teacher");
  const req = makeReq({ pool, params: { id: "7" }, body: { restrict_students: true, student_ids: [100, 999, "101"] }, user: { id: 5, role: "teacher" } });
  r = await run(O.ownTeacherOr("E-Assessments", { classOnly: true }), req);
  assert.ok(r.passed);
  assert.deepStrictEqual(req.body.student_ids, [100, 101]);
  r = await run(O.ownTeacherOr("E-Assessments", { delete: true }), makeReq({ pool, body: { ids: [7] }, user: { id: 5, role: "teacher" } }));
  assert.ok(r.passed, "delete own, no scripts");
});

test("routes: the per-assessment controls use ownTeacherOr; approval stays admin-only", () => {
  const src = fs.readFileSync(path.join(__dirname, "../routes/eAssessments.js"), "utf8");
  for (const p of ["/admin/:id/toggle-active\", protect, ownTeacherOr(\"E-Assessments\", { start: true })", "/admin/:id/desktop-only\", protect, ownTeacherOr", "/admin/:id/access\", protect, ownTeacherOr(\"E-Assessments\", { classOnly: true })",
    "/admin/:id/security\", protect, ownTeacherOr", "/admin/:id/seb\", protect, ownTeacherOr", "/admin/:id/quick-stats\", protect, ownTeacherOr", "/admin/:id/attendance-pdf\", protect, ownTeacherOr",
    "/admin/delete-assessments\", protect, ownTeacherOr(\"E-Assessments\", { delete: true })", "/teacher/colleagues\""]) {
    assert.ok(src.includes(p), p);
  }
  assert.ok(src.includes("router.put(\"/admin/:id/review\", protect, requirePage(\"E-Assessments\"), reviewAssessment);"), "approve / reject is still admin only");
});
