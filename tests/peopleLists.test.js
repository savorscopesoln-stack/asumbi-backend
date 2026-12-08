/* GET /api/students: a student only gets their own row; nobody gets password hashes / secrets. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("peopleLists.test.js");
const { stripSecrets, studentsSelfOnly } = require("../utils/peopleLists");
const fs = require("fs"), path = require("path");

test("stripSecrets drops credentials, keeps ordinary columns (incl. passport photo, mustChangePassword)", () => {
  const [o] = stripSecrets([{ id: 1, name: "A", password: "$2b$..", passwordHash: "x", mfaSecret: "s", resetToken: "t", pin: "1234", passportPhoto: "p.jpg", photoUrl: "u", mustChangePassword: 1, phone: "07" }]);
  assert.deepStrictEqual(Object.keys(o).sort(), ["id", "mustChangePassword", "name", "passportPhoto", "phone", "photoUrl"]);
});

test("student: only their own row, by token id, secrets stripped; staff fall through to the (cached) list", async () => {
  const log = [];
  const pool = { request() { const ins = {}; const r = { input(n, _t, v) { ins[n] = v; return r; }, async query(q) { log.push({ q, ins: { ...ins } }); return { recordset: [{ id: ins.id, name: "Me", password: "hash" }] }; } }; return r; } };
  let body = null, nexted = false;
  const res = { status() { return this; }, json(b) { body = b; return this; } };
  await studentsSelfOnly({ user: { id: 7, role: "student" }, pool, query: { classLevel: "ALL" } }, res, () => { nexted = true; });
  assert.ok(!nexted && /WHERE id = @id/.test(log[0].q) && log[0].ins.id === 7);
  assert.deepStrictEqual(body, [{ id: 7, name: "Me" }]);
  for (const role of ["teacher", "admin", "sub_admin"]) { nexted = false; await studentsSelfOnly({ user: { id: 2, role }, pool }, res, () => { nexted = true; }); assert.ok(nexted, role); }
});

test("server.js: /api/students runs studentsSelfOnly BEFORE the shared cache and strips secrets; students-with-meals is staff-only", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.ok(/app\.get\("\/api\/students", protect, studentsSelfOnly, cacheResponse\(\{ ttl: 30, shared: true \}\)/.test(src));
  const i = src.indexOf('app.get("/api/students", protect'); const body = src.slice(i, src.indexOf("\n});", i));
  assert.ok(/res\.json\(stripSecrets\(result\.recordset\)\)/.test(body));
  assert.ok(/app\.get\("\/api\/students-with-meals", protect, authorize\("teacher", "sub_admin", "sub_admin_2"\)/.test(src));
});

test("students cannot read another learner's marks/positions/profile by changing ?studentId= (token id wins); staff keep it", () => {
  const { ownStudentIdForStudents, marksScopeForStudents } = require("../utils/peopleLists");
  const st = { user: { id: 7, role: "student" }, query: { studentId: "99", reportCard: "1" } }; ownStudentIdForStudents(st, {}, () => {});
  assert.deepStrictEqual(st.query, { studentId: "7", reportCard: "1" });
  const t = { user: { id: 2, role: "teacher" }, query: { studentId: "99" } }; ownStudentIdForStudents(t, {}, () => {});
  assert.strictEqual(t.query.studentId, "99");
  const m1 = { user: { id: 7, role: "student" } }; marksScopeForStudents(m1, {}, () => {}); assert.strictEqual(m1.marksOnlyStudentId, 7);
  const m2 = { user: { id: 2, role: "teacher" } }; marksScopeForStudents(m2, {}, () => {}); assert.strictEqual(m2.marksOnlyStudentId, null);
  const src = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  for (const r of ["/api/student/marks", "/api/student/positions", "/api/report-card-source", "/api/student/profile"]) assert.ok(new RegExp(`app\\.get\\("${r.replace(/\//g, "\\/")}", protect, ownStudentIdForStudents,`).test(src), r);
  const i = src.indexOf('app.get("/api/marks/:assessmentId(\\\\d+)", protect, marksScopeForStudents,'); assert.ok(i > 0);
  assert.ok(/AND studentId = @onlyStudentId/.test(src.slice(i, src.indexOf("\n});", i))));
});

test("denyStudents: class/school-wide lists and the teacher profile lookup are closed to students; staff pass", () => {
  const { denyStudents } = require("../utils/peopleLists");
  let code = null, nexted = false; const res = { status(c) { code = c; return this; }, json() { return this; } };
  denyStudents({ user: { role: "student", id: 1 } }, res, () => { nexted = true; }); assert.ok(code === 403 && !nexted);
  for (const role of ["teacher", "admin", "sub_admin"]) { nexted = false; denyStudents({ user: { role } }, res, () => { nexted = true; }); assert.ok(nexted, role); }
  const src = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  for (const r of ["/api/marks/filter", "/api/marks/report", "/api/graduations", "/api/teacher/profile"]) assert.ok(new RegExp(`app\\.get\\("${r.replace(/\//g, "\\/")}", protect, denyStudents,`).test(src), r);
  assert.ok(/app\.get\("\/api\/student\/summary", protect, ownStudentIdForStudents,/.test(src));
});
