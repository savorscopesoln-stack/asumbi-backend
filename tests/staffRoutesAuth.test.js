/* Routers mounted behind `protect` only (any signed-in account) that hold staff data:
   attendance register, all-student fees, directory search. A student is now refused. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("staffRoutesAuth.test.js");

function res() {
  const r = { statusCode: 200 };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
}
function pool() {
  const log = [];
  return { log, request() { const r = { input() { return r; }, async query(q) { log.push(q); return { recordset: [] }; } }; return r; } };
}
// Drive the router like Express does, so router.use() guards are included.
function run(router, method, url, user, extra = {}) {
  return new Promise((resolve) => {
    const p = pool();
    const req = { method: method.toUpperCase(), url, originalUrl: url, path: url.split("?")[0], query: extra.query || {}, body: extra.body || {}, params: {}, headers: {}, user, pool: p };
    const r = res();
    const origJson = r.json;
    r.json = (b) => { origJson(b); resolve({ status: r.statusCode, sql: p.log.length }); return r; };
    router.handle(req, r, () => resolve({ status: 404, sql: p.log.length }));
  });
}
const student = { id: 1, role: "student", permissions: [] };
const teacher = { id: 2, role: "teacher", permissions: [] };
const admin = { id: 3, role: "admin", permissions: [] };
const subFees = { id: 4, role: "sub_admin", permissions: ["Fees"] };

test("attendance: student refused for read and save; teacher and admin allowed", async () => {
  const router = require("../routes/attendance");
  const q = { date: "2026-11-30", session: "AM" };
  assert.strictEqual((await run(router, "get", "/?date=2026-11-30&session=AM", student, { query: q })).status, 403);
  const s = await run(router, "post", "/save", student, { body: { ...q, records: [{ studentId: 1, status: "Present" }] } });
  assert.strictEqual(s.status, 403); assert.strictEqual(s.sql, 0);
  assert.strictEqual((await run(router, "get", "/?date=2026-11-30&session=AM", teacher, { query: q })).status, 200);
  assert.strictEqual((await run(router, "get", "/?date=2026-11-30&session=AM", admin, { query: q })).status, 200);
});

test("fees: student and teacher refused (list and by id); admin and sub-admin with Fees allowed", async () => {
  const router = require("../routes/fees");
  for (const u of [student, teacher]) {
    assert.strictEqual((await run(router, "get", "/", u)).status, 403);
    assert.strictEqual((await run(router, "get", "/77", u)).status, 403);
  }
  assert.strictEqual((await run(router, "get", "/", admin)).status, 200);
  assert.strictEqual((await run(router, "get", "/", subFees)).status, 200);
});

test("search: only admin", async () => {
  const router = require("../routes/searchRecords");
  for (const u of [student, teacher, subFees]) assert.strictEqual((await run(router, "get", "/?type=students", u, { query: { type: "students" } })).status, 403);
  assert.strictEqual((await run(router, "get", "/?type=students", admin, { query: { type: "students" } })).status, 200);
});

const subMeals = { id: 5, role: "sub_admin", permissions: ["Meals"] };
const subPrac = { id: 6, role: "sub_admin", permissions: ["Practicum"] };

test("meals: student reads only own card/codes; cannot assign or delete-all; Meals admin can", async () => {
  const router = require("../routes/mealRoutes");
  assert.notStrictEqual((await run(router, "get", "/my/1", student)).status, 403, "own card");
  assert.notStrictEqual((await run(router, "get", "/my/1/daily-codes", student)).status, 403, "own codes");
  assert.strictEqual((await run(router, "get", "/my/2", student)).status, 403, "someone else's card");
  assert.strictEqual((await run(router, "get", "/my/2/daily-codes", student)).status, 403, "someone else's codes");
  const del = await run(router, "delete", "/delete-all", student);
  assert.strictEqual(del.status, 403); assert.strictEqual(del.sql, 0);
  assert.strictEqual((await run(router, "post", "/assign", teacher)).status, 403);
  assert.strictEqual((await run(router, "delete", "/delete-all", subFees)).status, 403);
  assert.strictEqual((await run(router, "delete", "/delete-all", subMeals)).status, 200);
});

test("update 70: a student can download their own meal card PDF (was 403 from the Meals-staff check); not someone else's", async () => {
  const router = require("../routes/mealRoutes");
  const own = await run(router, "get", "/my/1/card.pdf", student);
  assert.strictEqual(own.status, 404, "reaches the handler (no card in the empty test database)"); // 404 "Meal card not found", not 403
  assert.ok(own.sql > 0, "the card is looked up");
  assert.strictEqual((await run(router, "get", "/my/2/card.pdf", student)).status, 403, "someone else's card");
  assert.strictEqual((await run(router, "get", "/my/2/card.pdf", teacher)).status, 403, "a teacher is not Meals staff");
});

test("practicum: student refused everywhere; teacher only its three calls; Practicum admin all", async () => {
  const router = require("../routes/practicum");
  for (const [m, u] of [["post", "/regions"], ["delete", "/regions/1"], ["get", "/"], ["post", "/deploy"]]) {
    const r = await run(router, m, u, student); assert.strictEqual(r.status, 403, `student ${m} ${u}`); assert.strictEqual(r.sql, 0);
    assert.strictEqual((await run(router, m, u, teacher)).status, 403, `teacher ${m} ${u}`);
  }
  assert.strictEqual((await run(router, "get", "/teacher/2/sessions", student)).status, 403);
  for (const [m, u] of [["get", "/teacher/2/sessions"], ["get", "/teacher/2/assignments"], ["put", "/assessments/9"]]) {
    assert.notStrictEqual((await run(router, m, u, teacher)).status, 403, `teacher ${m} ${u}`);
  }
  assert.notStrictEqual((await run(router, "get", "/meta", subPrac)).status, 403);
  assert.notStrictEqual((await run(router, "get", "/meta", admin)).status, 403);
});


test("D5 practicum: a teacher opens only their own list and scores only their own trainees", async () => {
  const router = require("../routes/practicum");
  assert.strictEqual((await run(router, "get", "/teacher/3/sessions", teacher)).status, 403, "another teacher's list");
  assert.strictEqual((await run(router, "get", "/teacher/3/assignments", teacher)).status, 403);
  // own score save: ownership condition is in the SQL; nothing updated -> 404, never a blind update
  const sqls = []; const pool = { request() { const r = { input() { return r; }, async query(q) { sqls.push(q); return { recordset: [], rowsAffected: [0] }; } }; return r; } };
  const layer = router.stack.find((l) => l.route && l.route.path === "/assessments/:id" && l.route.methods.put);
  const req = { method: "PUT", path: "/assessments/9", user: teacher, params: { id: "9" }, body: { score: 5 }, pool };
  let status = 200; const res = { status(c) { status = c; return res; }, json() { return res; } };
  await new Promise((done) => router.handle(req, res, done)).catch(() => {});
  if (!sqls.length) { req.practicumTeacherId = 2; await layer.route.stack[0].handle(req, res, () => {}); }
  assert.ok(sqls.some((q) => /UPDATE PracticumAssessments[\s\S]*a\.teacherId = @teacherId/.test(q)));
  assert.strictEqual(status, 404);
  // an admin edit is unchanged (no ownership clause)
  const adminSql = []; const p2 = { request() { const r = { input() { return r; }, async query(q) { adminSql.push(q); return { recordset: [], rowsAffected: [1] }; } }; return r; } };
  await layer.route.stack[0].handle({ params: { id: "9" }, body: { score: 5 }, pool: p2 }, { status() { return this; }, json() { return this; } }, () => {});
  assert.ok(adminSql.length === 1 && !/teacherId/.test(adminSql[0]));
});
