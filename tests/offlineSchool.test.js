/* Update 10 — offline school: rules (utils/offlineSchool.js), routes (routes/offlineSchool.js)
   and the write log / "already saved" middleware (middleware/offlineSchool.js). */
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool, makeRes } = require("./helpers/mockPool");
const OS = require("../utils/offlineSchool");
const router = require("../routes/offlineSchool");
const MW = require("../middleware/offlineSchool");
const { protect } = require("../middleware/authMiddleware");

suite("offlineSchool.test.js");

test("writeKey names one register, one mark sheet, one record", () => {
  assert.strictEqual(OS.writeKey("POST", "/api/attendance/save", { date: "2026-12-01T00:00:00Z", session: "Morning" }), "attendance:2026-12-01:morning");
  assert.strictEqual(OS.writeKey("POST", "/marks/save", { assessmentId: "4", subjectId: 9 }), "marks:4:9");
  assert.strictEqual(OS.writeKey("PUT", "/students/12/photo?x=1", {}), "/students/12");
  assert.strictEqual(OS.writeKey("DELETE", "/api/leave-outs/55", {}), "/leave-outs/55");
  assert.strictEqual(OS.writeKey("PUT", "/school-settings", {}), "/school-settings");
  assert.strictEqual(OS.writeKey("POST", "/students", { name: "A" }), null, "a new record never clashes");
  assert.strictEqual(OS.writeKey("GET", "/students/1"), null);
});

test("onlineOnly blocks money, sign-in and sitting exams but not cash receipts, SMS or registers", () => {
  for (const u of ["/student-fees/me/pay/mpesa", "/student-fees/me/pay/card", "/auth/change-password", "/e-assessments/12/autosave", "/e-assessments/submit", "/e-assessments/exam-session/heartbeat", "/student-council/student/elections/3/vote", "/finance/institutions/2/payments/verify"]) {
    assert.strictEqual(OS.onlineOnly(u), true, u);
  }
  for (const u of ["/student-fees/admin/payments", "/broadcast-notifications", "/attendance/save", "/marks/save", "/leave-outs"]) {
    assert.strictEqual(OS.onlineOnly(u), false, u);
  }
});

test("computer keys: 16 characters, no look-alike letters, hashed case-insensitively", () => {
  const k = OS.newComputerKey();
  assert.match(k, /^[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){3}$/);
  assert.strictEqual(OS.hashKey(k), OS.hashKey(k.toLowerCase().replace(/-/g, " ")));
  assert.notStrictEqual(OS.hashKey(k), OS.hashKey(OS.newComputerKey()));
  assert.deepStrictEqual(OS.parseComputerHeader("12.abcdefghijklmnopqrstuvwxyz"), { id: 12, secret: "abcdefghijklmnopqrstuvwxyz" });
  assert.strictEqual(OS.parseComputerHeader("12.short"), null);
  assert.strictEqual(OS.parseComputerHeader("x.abcdefghijklmnopqrstuvwxyz"), null);
});

test("classifyOps: a clash needs the same record, changed after the copy, by someone else", () => {
  const base = "2026-12-01T08:00:00Z";
  const ops = [
    { id: "op-aaaaaaa1", method: "POST", url: "/attendance/save", body: { date: "2026-12-01", session: "Morning" }, baseAt: base },
    { id: "op-aaaaaaa2", method: "POST", url: "/marks/save", body: { assessmentId: 1, subjectId: 2 }, baseAt: base },
    { id: "op-aaaaaaa3", method: "PUT", url: "/students/7", body: {}, baseAt: base },
    { id: "op-aaaaaaa4", method: "POST", url: "/students", body: {}, baseAt: base },
    { id: "op-aaaaaaa5", method: "PUT", url: "/students/8", body: {}, baseAt: base, multipart: true },
  ];
  const log = [
    { path_key: "attendance:2026-12-01:morning", at: "2026-12-01T09:00:00Z", computer_id: null, user_name: "Teacher B" },
    { path_key: "marks:1:2", at: "2026-12-01T07:00:00Z", computer_id: null, user_name: "Old" },          // before the copy
    { path_key: "/students/7", at: "2026-12-01T09:30:00Z", computer_id: 3, user_name: "This PC" },      // this computer itself
    { path_key: "/students/8", at: "2026-12-01T09:30:00Z", computer_id: null, user_name: "X" },
  ];
  const r = OS.classifyOps(ops, log, 3);
  assert.deepStrictEqual(r.map((x) => x.status), ["clash", "ok", "ok", "ok", "ok"]);
  assert.strictEqual(r[0].changedBy, "Teacher B");
  assert.strictEqual(r[0].changedAt, "2026-12-01T09:00:00.000Z");
});

test("cleanOps keeps at most 200 well-formed changes", () => {
  const many = Array.from({ length: 250 }, (_, i) => ({ id: `op-${String(i).padStart(6, "0")}`, method: "post", url: "/x" }));
  assert.strictEqual(OS.cleanOps(many).length, 200);
  assert.strictEqual(OS.cleanOps([{ id: "bad id!", url: "/x" }, { id: "op-123456789", url: 5 }]).length, 0);
  assert.strictEqual(OS.cleanOps(many)[0].method, "POST");
});

test("describeOp gives the admin a readable line", () => {
  assert.match(OS.describeOp({ method: "POST", url: "/attendance/save", body: { date: "2026-12-01", session: "Morning", records: [1, 2] } }), /Attendance register 2026-12-01 Morning \(2 students\)/);
  assert.strictEqual(OS.describeOp({ method: "DELETE", url: "/api/leave-outs/5" }), "Deleted /leave-outs/5");
});

/* ---- routes ---- */
const find = (method, path) => router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
const last = (layer) => layer.route.stack[layer.route.stack.length - 1].handle;
const okTables = ["IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='offline_school_state'", () => []];

test("admin routes need sign-in + admin; computer routes need the computer key", () => {
  for (const p of ["/admin", "/admin/clashes"]) assert.ok(find("get", p).route.stack.some((s) => s.handle === protect), p);
  for (const p of ["/admin/enable", "/admin/computers", "/admin/computers/:id/new-key", "/admin/computers/:id/revoke", "/admin/clashes/:id/keep-online", "/admin/clashes/:id/keep-offline", "/admin/clashes/:id/applied"]) {
    const l = find("post", p); assert.ok(l, p);
    assert.ok(l.route.stack.some((s) => s.handle === protect), `${p} protect`);
    assert.ok(l.route.stack.length >= 3, `${p} admin check`);
  }
  assert.ok(find("post", "/activate").route.stack.some((s) => s.handle === protect));
  for (const [m, p] of [["get", "/computer/me"], ["post", "/computer/check"], ["post", "/computer/clashes"], ["get", "/computer/clashes"]]) {
    assert.ok(find(m, p).route.stack.some((s) => s.handle === MW.requireComputer), `${m} ${p}`);
  }
});

test("adding a computer returns its key once and stores only a hash", async () => {
  const { pool, log } = makeMockPool([okTables, ["INSERT INTO offline_computers", () => [{ id: 3 }]]]);
  const res = makeRes();
  await last(find("post", "/admin/computers"))({ pool, body: { name: "Bursar PC" }, user: { name: "Admin" } }, res);
  assert.strictEqual(res.statusCode, 201);
  assert.match(res.body.key, /^[A-Z2-9]{4}-/);
  const ins = log.find((e) => e.sql.includes("INSERT INTO offline_computers"));
  assert.strictEqual(ins.inputs.hash, OS.hashKey(res.body.key));
  assert.ok(!JSON.stringify(ins.inputs).includes(res.body.key), "the plain key is not stored");
  const noName = makeRes();
  await last(find("post", "/admin/computers"))({ pool, body: { name: "  " }, user: {} }, noName);
  assert.strictEqual(noName.statusCode, 400);
});

test("activate: only office accounts; students and teachers refused, school must be offline-ready, key must match a waiting computer", async () => {
  const h = last(find("post", "/activate"));
  const st = makeRes();
  await h({ pool: makeMockPool([]).pool, user: { role: "student" }, body: {} }, st);
  assert.strictEqual(st.statusCode, 403);
  const te = makeRes();
  await h({ pool: makeMockPool([]).pool, user: { role: "teacher" }, body: {} }, te);
  assert.strictEqual(te.statusCode, 403);

  const off = makeRes();
  await h({ pool: makeMockPool([okTables, ["FROM offline_school_state WHERE id = 1", () => [{ enabled: false }]]]).pool, user: { role: "admin" }, body: { key: "x" } }, off);
  assert.strictEqual(off.statusCode, 409);

  const wrong = makeRes();
  await h({ pool: makeMockPool([okTables, ["FROM offline_school_state WHERE id = 1", () => [{ enabled: true }]]]).pool, user: { role: "admin" }, body: { key: "AAAA-BBBB-CCCC-DDDD" } }, wrong);
  assert.strictEqual(wrong.statusCode, 400);
  assert.strictEqual(wrong.body.code, "BAD_KEY");

  const { pool, log } = makeMockPool([
    okTables,
    ["FROM offline_school_state WHERE id = 1", () => [{ enabled: true }]],
    ["UPDATE offline_computers SET status = 'active'", () => [{ id: 3, name: "Bursar PC" }]],
  ]);
  const good = makeRes();
  await h({ pool, user: { role: "sub_admin", name: "Bursar" }, body: { key: "aaaa bbbb cccc dddd" }, tenant: "default" }, good);
  assert.strictEqual(good.statusCode, 200);
  assert.strictEqual(good.body.computerId, 3);
  assert.ok(good.body.secret.length >= 40);
  const up = log.find((e) => e.sql.includes("UPDATE offline_computers SET status = 'active'"));
  assert.strictEqual(up.inputs.hash, OS.hashKey("AAAABBBBCCCCDDDD"));
  assert.strictEqual(up.inputs.secret, OS.hashSecret(good.body.secret));
});

test("revoke wipes the computer's secret and key", async () => {
  const { pool, log } = makeMockPool([okTables]);
  const res = makeRes();
  await last(find("post", "/admin/computers/:id/revoke"))({ pool, params: { id: "3" }, user: { name: "A" }, tenant: "default" }, res);
  const u = log.find((e) => e.sql.includes("SET status = 'revoked'"));
  assert.ok(u && u.sql.includes("secret_hash = NULL") && u.sql.includes("key_hash = NULL"));
  assert.strictEqual(u.inputs.id, 3);
});

test("computer/check reads the write log for the touched records only", async () => {
  const { pool, log } = makeMockPool([
    ["FROM offline_write_log", () => [{ path_key: "marks:1:2", at: "2026-12-01T10:00:00Z", computer_id: null, user_name: "T" }]],
  ]);
  const res = makeRes();
  await last(find("post", "/computer/check"))({ pool, offlineComputer: { id: 3 }, body: { ops: [
    { id: "op-11111111", method: "POST", url: "/marks/save", body: { assessmentId: 1, subjectId: 2 }, baseAt: "2026-12-01T08:00:00Z" },
    { id: "op-22222222", method: "POST", url: "/students", body: {}, baseAt: "2026-12-01T08:00:00Z" },
  ] } }, res);
  assert.deepStrictEqual(res.body.results.map((r) => r.status), ["clash", "ok"]);
  const q = log.find((e) => e.sql.includes("FROM offline_write_log"));
  assert.strictEqual(q.inputs.k0, "marks:1:2");
  assert.strictEqual(q.inputs.k1, undefined);
});

test("keep-offline hands the change back once; a decided clash answers 409", async () => {
  const h = last(find("post", "/admin/clashes/:id/keep-offline"));
  const r1 = makeRes();
  await h({ pool: makeMockPool([okTables, ["UPDATE offline_clashes SET status = 'applying'", () => [{ op_id: "op-1", method: "POST", url: "/marks/save", body: "{\"a\":1}" }]]]).pool, params: { id: "1" } }, r1);
  assert.deepStrictEqual(r1.body.op, { id: "op-1", method: "POST", url: "/marks/save", body: { a: 1 } });
  const r2 = makeRes();
  await h({ pool: makeMockPool([okTables]).pool, params: { id: "1" } }, r2);
  assert.strictEqual(r2.statusCode, 409);
});

/* ---- middleware ---- */
function fakeRes() {
  const listeners = {};
  const r = makeRes();
  r.on = (ev, fn) => { listeners[ev] = fn; };
  r.removeListener = (ev) => { delete listeners[ev]; };
  r.finish = (code) => { r.statusCode = code; if (listeners.finish) listeners.finish(); };
  return r;
}
const tick = () => new Promise((r) => setTimeout(r, 15));

test("offlineWrites: a change already saved is answered without running the route", async () => {
  const { pool } = makeMockPool([["FROM offline_applied_ops WHERE op_id", () => [{ op_id: "op-12345678" }]]]);
  const res = fakeRes();
  let ran = false;
  MW.offlineWrites({ method: "POST", originalUrl: "/api/attendance/save", headers: { "x-offline-op": "op-12345678" }, pool, tenant: "t-dup" }, res, () => { ran = true; });
  await tick();
  assert.strictEqual(ran, false);
  assert.strictEqual(res.body.duplicate, true);
});

test("offlineWrites: logs the record after a successful change when the school is offline-ready", async () => {
  const { pool, log } = makeMockPool([["FROM offline_school_state WHERE id = 1", () => [{ enabled: true }]]]);
  const req = { method: "POST", originalUrl: "/api/attendance/save", headers: {}, pool, tenant: "t-log", body: { date: "2026-12-01", session: "Morning" } };
  const res = fakeRes();
  let ran = false;
  MW.offlineWrites(req, res, () => { ran = true; });
  assert.strictEqual(ran, true);
  req.user = { id: 9, name: "Teacher" };
  res.finish(200);
  await tick();
  const ins = log.find((e) => e.sql.includes("INSERT INTO offline_write_log"));
  assert.ok(ins, "logged");
  assert.strictEqual(ins.inputs.k, "attendance:2026-12-01:morning");
  assert.strictEqual(ins.inputs.uid, 9);
});

test("offlineWrites: nothing is logged for reads, failures, or when the school is not offline-ready", async () => {
  const { pool, log } = makeMockPool([["FROM offline_school_state WHERE id = 1", () => [{ enabled: false }]]]);
  let n = 0;
  MW.offlineWrites({ method: "GET", originalUrl: "/api/students", headers: {}, pool }, fakeRes(), () => { n += 1; });
  const r1 = fakeRes();
  MW.offlineWrites({ method: "PUT", originalUrl: "/api/students/4", headers: {}, pool, tenant: "t-off" }, r1, () => { n += 1; });
  r1.finish(400);
  const r2 = fakeRes();
  MW.offlineWrites({ method: "PUT", originalUrl: "/api/students/4", headers: {}, pool, tenant: "t-off" }, r2, () => { n += 1; });
  r2.finish(200);
  await tick();
  assert.strictEqual(n, 3);
  assert.ok(!log.some((e) => e.sql.includes("INSERT INTO offline_write_log")));
});

test("requireComputer: 401 without a key, 410 for a cut-off computer, passes an approved one", async () => {
  const secret = "s".repeat(43);
  const mk = (row) => makeMockPool([okTables, ["FROM offline_computers WHERE id = @id", () => (row ? [row] : [])]]).pool;
  const r0 = makeRes(); let p0 = false;
  await MW.requireComputer({ headers: {}, pool: mk(null) }, r0, () => { p0 = true; });
  assert.strictEqual(r0.statusCode, 401); assert.strictEqual(p0, false);

  const r1 = makeRes();
  await MW.requireComputer({ headers: { "x-offline-computer": `41.${secret}` }, pool: mk({ id: 41, name: "PC", status: "revoked", secret_hash: null }), tenant: "t-a" }, r1, () => {});
  assert.strictEqual(r1.statusCode, 410);

  const r2 = makeRes(); let p2 = false;
  const req = { headers: { "x-offline-computer": `42.${secret}` }, pool: mk({ id: 42, name: "PC 2", status: "active", secret_hash: OS.hashSecret(secret) }), tenant: "t-b" };
  await MW.requireComputer(req, r2, () => { p2 = true; });
  assert.strictEqual(p2, true);
  assert.deepStrictEqual(req.offlineComputer, { id: 42, name: "PC 2" });

  const r3 = makeRes();
  await MW.requireComputer({ headers: { "x-offline-computer": `43.${"w".repeat(43)}` }, pool: mk({ id: 43, name: "PC 3", status: "active", secret_hash: OS.hashSecret(secret) }), tenant: "t-c" }, r3, () => {});
  assert.strictEqual(r3.statusCode, 410, "wrong secret");
});
