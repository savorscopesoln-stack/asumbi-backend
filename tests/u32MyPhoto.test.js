/* Update 32 — /api/me/photo (avatar photo for every portal). Mocked pool only: SQL syntax NOT verified on a real SQL Server. */
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool } = require("./helpers/mockPool");
suite("u32MyPhoto.test.js");
const router = require("../routes/myPhoto");
const { ownRow, isOffice, deps } = router._test;

const route = (method) => router.stack.find((l) => l.route && l.route.path === "/" && l.route.methods[method]).route.stack[0].handle;
const mkRes = () => { const r = { statusCode: 200, body: undefined, headers: {} }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.set = (k, v) => { r.headers[k] = v; return r; }; return r; };

const student = { id: 21, role: "student", source: "Students" };
const teacher = { id: 7, role: "teacher", source: "Teachers" };
const admin = { id: 3, role: "admin", source: "Users" };

test("ownRow: only the token's own row in its own table; finance env, exam-only and report-link sessions have none", () => {
  assert.deepStrictEqual(ownRow(student), { table: "Students", id: 21 });
  assert.deepStrictEqual(ownRow(teacher), { table: "Teachers", id: 7 });
  assert.deepStrictEqual(ownRow(admin), { table: "Users", id: 3 });
  for (const u of [null, {}, { id: null, role: "finance", source: "Env" }, { ...student, examOnly: true }, { ...student, reportLinkSession: true }, { id: 4, source: "Students; DROP TABLE x" }, { id: "1 OR 1=1", source: "Users" }, { id: -2, source: "Users" }]) {
    assert.strictEqual(ownRow(u), null, JSON.stringify(u));
  }
  assert.ok(isOffice(admin) && isOffice({ ...admin, role: "sub_admin_2" }) && isOffice({ ...admin, role: "module_admin" }));
  assert.ok(!isOffice(student) && !isOffice(teacher) && !isOffice({ id: 3, role: "admin", source: "Students" }));
});

test("GET reads the person's own photo (never ?id= from the query) and answers null when there is none / the column is missing", async () => {
  const get = route("get");
  for (const [u, table] of [[student, "Students"], [teacher, "Teachers"], [admin, "Users"]]) {
    const m = makeMockPool([[`SELECT photoUrl FROM ${table} WHERE id = @id`, () => [{ photoUrl: "/uploads/eregi/photos/1.jpg" }]]]);
    const r = mkRes(); await get({ user: u, pool: m.pool, query: { id: 999 } }, r);
    assert.deepStrictEqual(r.body, { photoUrl: "/uploads/eregi/photos/1.jpg" });
    assert.strictEqual(m.log[0].inputs.id, u.id); assert.strictEqual(r.headers["Cache-Control"], "no-store");
  }
  const none = makeMockPool([]); let r = mkRes(); await get({ user: student, pool: none.pool }, r); assert.deepStrictEqual(r.body, { photoUrl: null });
  const broken = { request() { return { input() { return this; }, async query() { throw new Error("Invalid column name 'photoUrl'"); } }; } };
  r = mkRes(); await get({ user: admin, pool: broken }, r); assert.deepStrictEqual([r.statusCode, r.body], [200, { photoUrl: null }]);
  const nobody = makeMockPool([]); r = mkRes(); await get({ user: { id: null, role: "finance", source: "Env" }, pool: nobody.pool }, r);
  assert.deepStrictEqual(r.body, { photoUrl: null }); assert.strictEqual(nobody.log.length, 0);
});

test("PUT / DELETE: office accounts only; the new photo is saved on their own Users row and the old file is removed", async () => {
  const realPhoto = deps.photo; const deleted = [];
  deps.photo = () => ({
    runPhotoUpload: async (req) => { req.file = req._file; },
    photoUrlFor: (f) => `/uploads/eregi/photos/${f}`,
    deletePhotoByUrl: (u) => deleted.push(u),
  });
  try {
    const put = route("put"), del = route("delete");
    for (const u of [student, teacher, { id: null, role: "finance", source: "Env" }]) {
      const m = makeMockPool([]); const r = mkRes(); await put({ user: u, pool: m.pool, _file: { filename: "x.jpg" } }, r);
      assert.strictEqual(r.statusCode, 403); assert.strictEqual(m.log.length, 0);
      const r2 = mkRes(); await del({ user: u, pool: m.pool }, r2); assert.strictEqual(r2.statusCode, 403);
    }
    let m = makeMockPool([["SELECT photoUrl FROM Users WHERE id = @id", () => [{ photoUrl: "/uploads/eregi/photos/old.jpg" }]]]);
    let r = mkRes(); await put({ user: admin, pool: m.pool, _file: { filename: "new.jpg", path: "/tmp/new.jpg" } }, r);
    assert.deepStrictEqual(r.body.photoUrl, "/uploads/eregi/photos/new.jpg");
    const upd = m.log.find((x) => /UPDATE Users SET photoUrl = @photoUrl WHERE id = @id/.test(x.sql));
    assert.ok(upd); assert.deepStrictEqual([upd.inputs.id, upd.inputs.photoUrl], [3, "/uploads/eregi/photos/new.jpg"]);
    assert.deepStrictEqual(deleted, ["/uploads/eregi/photos/old.jpg"]);
    r = mkRes(); await put({ user: admin, pool: makeMockPool([]).pool }, r); assert.strictEqual(r.statusCode, 400);
    deleted.length = 0;
    m = makeMockPool([["SELECT photoUrl FROM Users WHERE id = @id", () => [{ photoUrl: "/uploads/eregi/photos/new.jpg" }]]]);
    r = mkRes(); await del({ user: admin, pool: m.pool }, r);
    assert.deepStrictEqual(r.body.photoUrl, null); assert.ok(m.log.some((x) => /UPDATE Users SET photoUrl = NULL WHERE id = @id/.test(x.sql) && x.inputs.id === 3));
    assert.deepStrictEqual(deleted, ["/uploads/eregi/photos/new.jpg"]);
  } finally { deps.photo = realPhoto; }
});
