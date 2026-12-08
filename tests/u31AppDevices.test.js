/* Update 31 — app devices (phone / computer notifications). Mocked pool only: SQL syntax NOT verified on a real SQL Server. */
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool, makeRes } = require("./helpers/mockPool");
const { makeTenants } = require("./helpers/tenantHarness");
suite("u31AppDevices.test.js");
const D = require("../utils/appDevices");
const router = require("../routes/appDevices");

const student = { id: 21, role: "student", source: "Students" };
const SECRET = "b".repeat(48);
const SCHEMA = ["IF OBJECT_ID('AppDevices', 'U') IS NULL", () => []];
const DEV = (rows) => ["FROM AppDevices WHERE tokenHash = @h AND revokedAt IS NULL AND createdAt >", () => rows];
const SUM = (row) => ["SUM(CASE WHEN isRead = 0 THEN 1 ELSE 0 END) AS unread", () => [row]];
const ITEMS = (rows) => ["SELECT TOP (@n) id, title, message, type, createdAt FROM Notifications", () => rows];

test("registerDevice: token is <school>.<48 hex>; only the SHA-256 is stored; the person comes from the sign-in; extra devices are capped", async () => {
  const m = makeMockPool([SCHEMA]);
  const r = await D.registerDevice(m.pool, student, "eregi", { platform: "android", label: "Tecno Spark" });
  assert.ok(r.ok); const p = D.parseDeviceToken(r.token); assert.ok(p && p.tenant === "eregi" && /^[a-f0-9]{48}$/.test(p.secret));
  assert.strictEqual(r.pollSeconds, 900);
  const ins = m.log.find((x) => /INSERT INTO AppDevices/.test(x.sql));
  assert.strictEqual(ins.inputs.h, D.hashOf(p.secret)); assert.notStrictEqual(ins.inputs.h, p.secret); assert.deepStrictEqual([ins.inputs.u, ins.inputs.s, ins.inputs.p, ins.inputs.l], [21, "Students", "android", "Tecno Spark"]);
  assert.ok(!JSON.stringify(m.log).includes(p.secret), "the secret is never sent to the database");
  assert.ok(m.log.some((x) => /SELECT TOP \(@n\) id FROM AppDevices/.test(x.sql) && x.inputs.n === D.MAX_DEVICES), "older devices revoked beyond the cap");
  const again = await D.registerDevice(makeMockPool([SCHEMA]).pool, student, "eregi", { platform: "windows" }); assert.notStrictEqual(again.token, r.token); assert.strictEqual(again.pollSeconds, 120);
});
test("registerDevice: no sign-in, exam-only sessions, unknown apps and odd school keys are refused before any write", async () => {
  for (const [u, opts, t, status] of [[null, { platform: "android" }, "x", 401], [{}, { platform: "android" }, "x", 403], [{ id: null, username: "finance", role: "finance", source: "Env", tenant: "default" }, { platform: "android" }, "x", 403], [{ ...student, examOnly: true }, { platform: "android" }, "x", 403], [student, { platform: "ios" }, "x", 400], [student, {}, "x", 400], [student, { platform: "android" }, "a b", 400]]) {
    const m = makeMockPool([SCHEMA]); const r = await D.registerDevice(m.pool, u, t, opts);
    assert.deepStrictEqual([r.ok, r.status], [false, status]); assert.ok(!m.log.some((x) => /INSERT|UPDATE/.test(x.sql)));
  }
});
test("registerDevice: the previous token of the same person is revoked; another school's token is ignored", async () => {
  const m = makeMockPool([SCHEMA]);
  await D.registerDevice(m.pool, student, "eregi", { platform: "android", previous: `eregi.${SECRET}` });
  const rev = m.log.find((x) => /WHERE tokenHash = @h AND userId = @u AND userSource = @s AND revokedAt IS NULL/.test(x.sql));
  assert.ok(rev); assert.strictEqual(rev.inputs.h, D.hashOf(SECRET)); assert.strictEqual(rev.inputs.u, 21);
  const o = makeMockPool([SCHEMA]); await D.registerDevice(o.pool, student, "eregi", { platform: "android", previous: `other.${SECRET}` });
  assert.ok(!o.log.some((x) => /WHERE tokenHash = @h AND userId = @u/.test(x.sql)));
});
test("parseDeviceToken: only <school>.<48 lowercase hex>", () => {
  assert.deepStrictEqual(D.parseDeviceToken(`eregi.${SECRET}`), { tenant: "eregi", secret: SECRET });
  for (const t of [undefined, "", SECRET, `.${SECRET}`, `eregi.${SECRET}0`, `eregi.${"B".repeat(48)}`, `er gi.${SECRET}`, `eregi.${SECRET}'--`, {}]) assert.strictEqual(D.parseDeviceToken(t), null, String(t));
});
test("deviceFeed: malformed secrets never reach the database; unknown / revoked / expired = not ok", async () => {
  for (const s of [undefined, "", "short", "B".repeat(48), `${SECRET}x`]) { const m = makeMockPool(); assert.strictEqual((await D.deviceFeed(m.pool, s, 0)).ok, false); assert.strictEqual(m.log.length, 0); }
  const m = makeMockPool([SCHEMA, DEV([])]); assert.strictEqual((await D.deviceFeed(m.pool, SECRET, 0)).ok, false);
  const q = m.log.find((x) => /FROM AppDevices WHERE tokenHash/.test(x.sql)); assert.strictEqual(q.inputs.h, D.hashOf(SECRET)); assert.ok(/revokedAt IS NULL/.test(q.sql) && /DATEADD\(day, -@d/.test(q.sql)); assert.strictEqual(q.inputs.d, D.LIFETIME_DAYS);
});
test("deviceFeed: first ask returns the count and the newest id but no old items; later asks return only newer unread items of THAT person, trimmed", async () => {
  const dev = [{ id: 4, userId: 21, userSource: "Students", lastSeenAt: new Date() }];
  const first = makeMockPool([SCHEMA, DEV(dev), SUM({ unread: 3, latestId: 90 }), ITEMS([{ id: 90 }])]);
  const a = await D.deviceFeed(first.pool, SECRET, undefined);
  assert.deepStrictEqual([a.ok, a.unread, a.latestId, a.items.length], [true, 3, 90, 0]); assert.ok(!first.log.some((x) => /SELECT TOP \(@n\) id, title/.test(x.sql)));
  const long = "x".repeat(400);
  const later = makeMockPool([SCHEMA, DEV(dev), SUM({ unread: 4, latestId: 95 }), ITEMS([{ id: 95, title: "Fees", message: long, type: "fees", createdAt: "t" }, { id: 93, title: null, message: "Hi", type: null }])]);
  const b = await D.deviceFeed(later.pool, SECRET, "90");
  assert.deepStrictEqual(b.items.map((i) => i.id), [95, 93]); assert.ok(b.items[0].message.length <= 240 && b.items[0].message.endsWith("…")); assert.strictEqual(b.items[1].title, "Notification"); assert.strictEqual(b.items[1].type, "general");
  const iq = later.log.find((x) => /SELECT TOP \(@n\) id, title/.test(x.sql)); assert.deepStrictEqual([iq.inputs.u, iq.inputs.s, iq.inputs.a], [21, "Students", 90]); assert.ok(/isRead = 0 AND archivedAt IS NULL AND id > @a/.test(iq.sql));
  const none = makeMockPool([SCHEMA, DEV(dev), SUM({ unread: 0, latestId: 95 })]); const c = await D.deviceFeed(none.pool, SECRET, "90"); assert.deepStrictEqual([c.unread, c.items.length], [0, 0]);
});
test("deviceFeed: lastSeen touched at most hourly; a failing touch never breaks the feed", async () => {
  const stale = makeMockPool([SCHEMA, DEV([{ id: 4, userId: 21, userSource: "Students", lastSeenAt: null }]), SUM({ unread: 0, latestId: 1 })]);
  await D.deviceFeed(stale.pool, SECRET, 1); assert.ok(stale.log.some((x) => /SET lastSeenAt/.test(x.sql)));
  const fresh = makeMockPool([SCHEMA, DEV([{ id: 4, userId: 21, userSource: "Students", lastSeenAt: new Date() }]), SUM({ unread: 0, latestId: 1 })]);
  await D.deviceFeed(fresh.pool, SECRET, 1); assert.ok(!fresh.log.some((x) => /SET lastSeenAt/.test(x.sql)));
  const base = makeMockPool([SCHEMA, DEV([{ id: 4, userId: 21, userSource: "Students", lastSeenAt: null }]), SUM({ unread: 2, latestId: 1 })]); const orig = base.pool.request;
  base.pool.request = () => { const r = orig(); const q = r.query; r.query = async (t) => { if (/SET lastSeenAt/.test(t)) throw new Error("deadlock"); return q(t); }; return r; };
  assert.strictEqual((await D.deviceFeed(base.pool, SECRET, 1)).unread, 2);
});
test("tenant isolation: a device registered in school A finds nothing in school B", async () => {
  const T = makeTenants({ A: [SCHEMA], B: [SCHEMA, DEV([])] });
  const r = await D.registerDevice(T.A.pool, student, "A", { platform: "android" }); T.assertQueried("A"); T.assertUntouched("B");
  assert.strictEqual((await D.deviceFeed(T.B.pool, D.parseDeviceToken(r.token).secret, 0)).ok, false);
  assert.ok(!T.B.log.some((x) => /FROM Notifications/.test(x.sql)));
});
test("revokeDevice: only the matching live token; malformed tokens never reach the database", async () => {
  const m = makeMockPool([SCHEMA]); await D.revokeDevice(m.pool, SECRET);
  const u = m.log.find((x) => /UPDATE AppDevices SET revokedAt/.test(x.sql)); assert.strictEqual(u.inputs.h, D.hashOf(SECRET)); assert.ok(/revokedAt IS NULL/.test(u.sql));
  const n = makeMockPool(); assert.strictEqual((await D.revokeDevice(n.pool, "nope")).revoked, false); assert.strictEqual(n.log.length, 0);
});

/* ---------------- routes ---------------- */
const layer = (method, path) => router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]).route.stack;
function res2() { const r = makeRes(); r.out = {}; r.set = (k, v) => { Object.assign(r.out, typeof k === "object" ? k : { [k]: v }); return r; }; r.end = () => { r.ended = true; return r; }; return r; }
test("routes (one test: it alone patches the route deps): feed 200 / uniform 404; rate limit; revoke always 204; register needs the sign-in", async () => {
  router._reset();
  const dev = [{ id: 4, userId: 21, userSource: "Students", lastSeenAt: new Date() }];
  router._deps.hasTenant = (t) => t === "eregi";
  router._deps.getPool = async () => makeMockPool([SCHEMA, DEV(dev), SUM({ unread: 2, latestId: 7 }), ITEMS([{ id: 7, title: "T", message: "M" }])]).pool;
  const feed = layer("get", "/feed")[0].handle;
  let r = res2(); await feed({ headers: { authorization: `Device eregi.${SECRET}` }, query: { after: "5" } }, r);
  assert.strictEqual(r.statusCode, 200); assert.deepStrictEqual([r.body.unread, r.body.latestId, r.body.items.length], [2, 7, 1]); assert.strictEqual(r.out["Cache-Control"], "no-store");
  for (const h of [undefined, `Bearer eregi.${SECRET}`, `Device other.${SECRET}`, "Device eregi.short"]) { r = res2(); await feed({ headers: { authorization: h }, query: {} }, r); assert.deepStrictEqual([r.statusCode, r.body], [404, { ok: false }], String(h)); }
  router._deps.getPool = async () => makeMockPool([SCHEMA, DEV([])]).pool; r = res2(); await feed({ headers: { authorization: `Device eregi.${SECRET}` }, query: {} }, r); assert.strictEqual(r.statusCode, 404);
  router._deps.getPool = async () => { throw new Error("db down"); }; r = res2(); await feed({ headers: { authorization: `Device eregi.${SECRET}` }, query: {} }, r); assert.strictEqual(r.statusCode, 404);
  router._reset(); router._deps.getPool = async () => makeMockPool([SCHEMA, DEV(dev), SUM({ unread: 0, latestId: 0 })]).pool;
  let last; for (let i = 0; i < 21; i += 1) { last = res2(); await feed({ headers: { authorization: `Device eregi.${SECRET}` }, query: {} }, last); }
  assert.strictEqual(last.statusCode, 429);
  router._reset();

  const del = layer("delete", "/")[0].handle; const pools = [];
  router._deps.getPool = async () => { const m = makeMockPool([SCHEMA]); pools.push(m); return m.pool; };
  r = res2(); await del({ headers: { authorization: `Device eregi.${SECRET}` } }, r); assert.strictEqual(r.statusCode, 204); assert.ok(pools[0].log.some((x) => /SET revokedAt/.test(x.sql)));
  r = res2(); await del({ headers: {} }, r); assert.strictEqual(r.statusCode, 204); assert.strictEqual(pools.length, 1);

  const post = layer("post", "/"); let protectedCalls = 0;
  router._deps.protect = (req, rs, next) => { protectedCalls += 1; if (!req.user) return rs.status(401).json({ message: "no" }); return next(); };
  r = res2(); await post[0].handle({ headers: {} }, r, () => {}); assert.strictEqual(r.statusCode, 401);
  const m = makeMockPool([SCHEMA]); r = res2(); let nexted = false;
  await post[0].handle({ user: student, headers: {} }, r, () => { nexted = true; }); assert.ok(nexted);
  await post[1].handle({ user: student, tenant: "eregi", pool: m.pool, body: { platform: "android" } }, r);
  assert.ok(r.body.ok && /^eregi\.[a-f0-9]{48}$/.test(r.body.token)); assert.strictEqual(protectedCalls, 2);
  r = res2(); await post[1].handle({ user: student, tenant: "eregi", pool: m.pool, body: { platform: "mac" } }, r); assert.strictEqual(r.statusCode, 400);
});
