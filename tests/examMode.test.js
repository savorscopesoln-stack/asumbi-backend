/* Update 10 — exam mode: rules (utils/examMode.js) and routes (routes/examMode.js). */
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool, makeRes } = require("./helpers/mockPool");
const EM = require("../utils/examMode");
const router = require("../routes/examMode");
const { protect } = require("../middleware/authMiddleware");

suite("examMode.test.js");

const H = 3600 * 1000;
const T0 = Date.parse("2026-12-07T08:00:00Z");
const win = (id, a, b, extra = {}) => ({ id, starts_at: new Date(T0 + a * H), ends_at: new Date(T0 + b * H), ...extra });

test("off with no switch and no windows", () => {
  assert.strictEqual(EM.isActive({}, [], T0), false);
  assert.strictEqual(EM.isActive(null, null, T0), false);
});

test("manual switch on wins at any time", () => {
  assert.strictEqual(EM.isActive({ manual_on: true }, [], T0), true);
});

test("a window is on from its start (inclusive) to its end (exclusive)", () => {
  const w = [win(1, 0, 2)];
  assert.strictEqual(EM.isActive({}, w, T0 - 1), false);
  assert.strictEqual(EM.isActive({}, w, T0), true);
  assert.strictEqual(EM.isActive({}, w, T0 + 2 * H - 1), true);
  assert.strictEqual(EM.isActive({}, w, T0 + 2 * H), false);
});

test("a cancelled window never switches on", () => {
  assert.strictEqual(EM.isActive({}, [win(1, 0, 2, { cancelled_at: new Date() })], T0 + H), false);
});

test("switch off now ends a running window but not a later one", () => {
  const w = [win(1, 0, 2), win(2, 24, 26)];
  const st = { manual_on: false, manual_off_at: new Date(T0 + H) };
  assert.strictEqual(EM.isActive(st, w, T0 + 1.5 * H), false, "running window ended by the switch");
  assert.strictEqual(EM.isActive(st, w, T0 + 25 * H), true, "next day's window still starts");
});

test("switch off before a window starts does not cancel it", () => {
  const st = { manual_off_at: new Date(T0 - H) };
  assert.strictEqual(EM.isActive(st, [win(1, 0, 2)], T0 + H), true);
});

test("cleanWindow checks order, past and length", () => {
  const now = T0;
  assert.throws(() => EM.cleanWindow({ startsAt: "x", endsAt: "y" }, now), /start and an end/);
  assert.throws(() => EM.cleanWindow({ startsAt: new Date(T0 + 2 * H), endsAt: new Date(T0 + H) }, now), /after the start/);
  assert.throws(() => EM.cleanWindow({ startsAt: new Date(T0 - 3 * H), endsAt: new Date(T0 - H) }, now), /already passed/);
  assert.throws(() => EM.cleanWindow({ startsAt: new Date(T0), endsAt: new Date(T0 + 15 * 24 * H) }, now), /14 days/);
  const ok = EM.cleanWindow({ startsAt: new Date(T0 + H), endsAt: new Date(T0 + 3 * H), label: "  End of term  " }, now);
  assert.strictEqual(ok.label, "End of term");
  assert.ok(ok.starts_at instanceof Date && ok.ends_at instanceof Date);
});

test("publicStatus lists only windows that have not ended, sorted, with the end time of the running one", () => {
  const w = [win(3, 24, 26), win(1, -5, -4), win(2, -1, 1), win(4, 30, 31, { cancelled_at: new Date() })];
  const s = EM.publicStatus({}, w, T0, "eregi");
  assert.strictEqual(s.tenant, "eregi");
  assert.deepStrictEqual(s.windows.map((x) => x.id), [2, 3]);
  assert.strictEqual(s.active, true);
  assert.strictEqual(s.until, new Date(T0 + H).toISOString());
  assert.strictEqual(s.manual.on, false);
  const m = EM.publicStatus({ manual_on: true }, w, T0);
  assert.strictEqual(m.until, null);
});

/* ---- routes ---- */
const find = (method, path) => router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
const last = (layer) => layer.route.stack[layer.route.stack.length - 1].handle;

test("admin routes are behind sign-in; /status is public", () => {
  assert.strictEqual(find("get", "/status").route.stack.length, 1);
  for (const [m, p] of [["get", "/"], ["post", "/switch"], ["post", "/windows"], ["delete", "/windows/:id"]]) {
    const l = find(m, p);
    assert.ok(l, `${m} ${p}`);
    assert.ok(l.route.stack.some((s) => s.handle === protect), `${m} ${p} uses protect`);
    assert.ok(l.route.stack.length >= 3, `${m} ${p} has a page check`);
  }
});

test("GET /status answers the saved switch and windows", async () => {
  const future = new Date(Date.now() + 2 * H), later = new Date(Date.now() + 4 * H);
  const { pool } = makeMockPool([
    ["FROM exam_mode_state WHERE id = 1", () => [{ manual_on: false, manual_off_at: null }]],
    ["FROM exam_mode_windows", () => [{ id: 7, starts_at: future, ends_at: later, label: "Mocks", cancelled_at: null }]],
  ]);
  const res = makeRes(); res.set = () => res;
  await last(find("get", "/status"))({ pool, tenant: "default" }, res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.active, false);
  assert.strictEqual(res.body.windows.length, 1);
  assert.strictEqual(res.body.windows[0].label, "Mocks");
});

test("POST /switch on stores the switch and who changed it", async () => {
  const { pool, log } = makeMockPool([
    ["FROM exam_mode_state WHERE id = 1", () => [{ manual_on: true }]],
  ]);
  const res = makeRes();
  await last(find("post", "/switch"))({ pool, body: { on: true }, user: { id: 4, name: "Admin A" }, tenant: "default" }, res);
  assert.strictEqual(res.body.active, true);
  const w = log.find((e) => e.sql.includes("UPDATE exam_mode_state"));
  assert.ok(w);
  assert.strictEqual(w.inputs.on, 1);
  assert.strictEqual(w.inputs.byName, "Admin A");
  assert.strictEqual(w.inputs.offAt, null);
});

test("POST /switch off records the moment it was switched off", async () => {
  const { pool, log } = makeMockPool([]);
  const res = makeRes();
  await last(find("post", "/switch"))({ pool, body: { on: false }, user: { id: 4 }, tenant: "default" }, res);
  const w = log.find((e) => e.sql.includes("UPDATE exam_mode_state"));
  assert.strictEqual(w.inputs.on, 0);
  assert.ok(w.inputs.offAt instanceof Date);
  assert.strictEqual(res.body.active, false);
});

test("POST /windows refuses a bad period with 400 and saves a good one", async () => {
  const { pool, log } = makeMockPool([["INSERT INTO exam_mode_windows", () => [{ id: 11 }]]]);
  const bad = makeRes();
  await last(find("post", "/windows"))({ pool, body: { startsAt: "2020-01-01T00:00", endsAt: "2020-01-01T02:00" }, user: { id: 1 } }, bad);
  assert.strictEqual(bad.statusCode, 400);
  const good = makeRes();
  await last(find("post", "/windows"))({ pool, body: { startsAt: new Date(Date.now() + H).toISOString(), endsAt: new Date(Date.now() + 3 * H).toISOString(), label: "KCSE mocks" }, user: { id: 1, name: "A" } }, good);
  assert.strictEqual(good.statusCode, 201);
  assert.strictEqual(good.body.id, 11);
  assert.strictEqual(log.find((e) => e.sql.includes("INSERT INTO exam_mode_windows")).inputs.label, "KCSE mocks");
});

test("DELETE /windows/:id cancels (keeps the row) and rejects a bad id", async () => {
  const { pool, log } = makeMockPool([]);
  const bad = makeRes();
  await last(find("delete", "/windows/:id"))({ pool, params: { id: "x" } }, bad);
  assert.strictEqual(bad.statusCode, 400);
  const ok = makeRes();
  await last(find("delete", "/windows/:id"))({ pool, params: { id: "5" } }, ok);
  const u = log.find((e) => e.sql.includes("UPDATE exam_mode_windows SET cancelled_at"));
  assert.ok(u);
  assert.strictEqual(u.inputs.id, 5);
});
