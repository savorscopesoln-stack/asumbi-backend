/* routes/assessments.js — writes are staff-only and every text value is a bound parameter
   (never pasted into the SQL). Real router, fake pool. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("assessmentsRoutes.test.js");

const router = require("../routes/assessments");

function fakePool() {
  const log = [];
  return {
    log,
    request() {
      const inputs = {};
      const r = {
        // mssql accepts input(name, value) and input(name, type, value)
        input(name, a, b) { inputs[name] = arguments.length >= 3 ? b : a; return r; },
        async query(q) { log.push({ sql: q.replace(/\s+/g, " "), inputs: { ...inputs } }); return { recordset: /OUTPUT INSERTED\.id/.test(q) ? [{ id: 9 }] : [] }; },
      };
      return r;
    },
  };
}
function res() {
  const r = { statusCode: 200 };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
}
// run every handler of a route in order, like Express would
async function call(method, path, req) {
  const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
  assert.ok(layer, `${method} ${path} exists`);
  const out = res();
  for (const h of layer.route.stack.map((s) => s.handle)) {
    let nextCalled = false;
    await h(req, out, () => { nextCalled = true; });
    if (!nextCalled) break;
  }
  return out;
}

test("a student cannot create, edit or delete assessments or save marks (403, no SQL run)", async () => {
  for (const [m, p, body] of [["post", "/", { name: "x" }], ["put", "/:id", { name: "x" }], ["delete", "/:id", {}], ["post", "/marks/save", { assessmentId: 1, data: [{ studentId: 1, rawScore: 5 }] }]]) {
    const pool = fakePool();
    const r = await call(m, p, { pool, user: { id: 5, role: "student" }, params: { id: "3" }, body });
    assert.strictEqual(r.statusCode, 403, `${m} ${p}`);
    assert.strictEqual(pool.log.length, 0, `${m} ${p} ran no SQL`);
  }
});

test("reads stay open to every signed-in role", async () => {
  const pool = fakePool();
  const r = await call("get", "/", { pool, user: { id: 5, role: "student" }, params: {}, body: {} });
  assert.strictEqual(r.statusCode, 200);
});

test("create: an apostrophe or an injection attempt is a bound value, never part of the SQL", async () => {
  const pool = fakePool();
  const evil = "Mid-Term O'Level'); DROP TABLE Marks; --";
  const r = await call("post", "/", { pool, user: { id: 1, role: "teacher" }, params: {}, body: { name: evil, term: "Term 1", year: "2026", startDate: "2026-01-10", subjects: [4, "x"] } });
  assert.strictEqual(r.statusCode, 200); assert.deepStrictEqual(r.body, { id: 9 });
  const ins = pool.log.find((l) => /INSERT INTO Assessments/.test(l.sql));
  assert.ok(!ins.sql.includes("DROP TABLE") && !ins.sql.includes("O'Level"));
  assert.strictEqual(ins.inputs.name, evil); assert.strictEqual(ins.inputs.startDate, "2026-01-10"); assert.strictEqual(ins.inputs.endDate, null);
  assert.strictEqual(pool.log.filter((l) => /INSERT INTO AssessmentSubjects/.test(l.sql)).length, 1, "bad subject id skipped");
});

test("update: values bound, bad id refused before any SQL", async () => {
  const pool = fakePool();
  const r = await call("put", "/:id", { pool, user: { id: 1, role: "admin" }, params: { id: "7" }, body: { name: "A'B", assessmentType: "CAT", totalMarks: "50" } });
  assert.strictEqual(r.statusCode, 200);
  const up = pool.log.find((l) => /UPDATE Assessments/.test(l.sql));
  assert.ok(!up.sql.includes("A'B")); assert.strictEqual(up.inputs.name, "A'B"); assert.strictEqual(up.inputs.totalMarks, 50); assert.strictEqual(up.inputs.id, 7);
  const bad = fakePool();
  const r2 = await call("put", "/:id", { pool: bad, user: { id: 1, role: "admin" }, params: { id: "abc" }, body: {} });
  assert.strictEqual(r2.statusCode, 400); assert.strictEqual(bad.log.length, 0);
});

test("D15: teachers and sub-admins can no longer edit or delete an assessment (admins only)", async () => {
  for (const role of ["teacher", "sub_admin", "sub_admin_2"]) for (const m of ["put", "delete"]) {
    const pool = fakePool();
    const r = await call(m, "/:id", { pool, user: { id: 2, role }, params: { id: "3" }, body: { name: "x" } });
    assert.strictEqual(r.statusCode, 403, `${role} ${m}`); assert.strictEqual(pool.log.length, 0);
  }
  const pool = fakePool();
  const r = await call("delete", "/:id", { pool, user: { id: 1, role: "module_admin" }, params: { id: "3" }, body: {} });
  assert.notStrictEqual(r.statusCode, 403);
});
