/* Modular licensing (MODULES.md, decisions M1–M10): registry defaults, page locks, the mount-level gate,
   plans, the SMS allowance. No SQL Server here: mock pools stand in for the tenant database. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("modules.test.js");
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const { makeMockPool } = require("./helpers/mockPool");
const R = require("../utils/moduleRegistry");
const M = require("../utils/tenantModules");
const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
const SECRET = process.env.JWT_SECRET || "doravo_core_secret";
const row = (key, enabled, flags = [], limits = {}) => ({ module_key: key, enabled, flags_json: JSON.stringify(flags), limits_json: JSON.stringify(limits), note: null, updatedAt: new Date() });
let tk = 0; const tenant = () => `mod-t-${++tk}`; // fresh cache key per test

test("registry: every page key / route exists where it should; the plans only use real modules and valid flags", () => {
  const { PAGE_KEYS } = require("../utils/pages");
  for (const [key, def] of Object.entries(R.MODULE_DEFS)) {
    for (const k of (def.pages || {}).admin || []) assert.ok(PAGE_KEYS.includes(k), `${key}: admin page ${k}`);
    for (const p of (def.pages || {}).student || []) assert.ok(p.startsWith("/student/"), p);
    for (const p of (def.pages || {}).teacher || []) assert.ok(p.startsWith("/teacher/"), p);
  }
  for (const [pk, plan] of Object.entries(R.PLANS)) {
    for (const [mk, want] of Object.entries(plan.modules)) {
      assert.ok(M.isKnownModule(mk) && !R.MODULE_DEFS[mk].always, `${pk}: ${mk}`);
      assert.ok(Array.isArray(M.expandFlags(mk, { tier: want.tier, addons: want.addons || [] })), `${pk}: ${mk} flags`);
    }
  }
  assert.ok(R.PLANS.premium.modules.exams.addons.includes("exams_ai") && R.PLANS.premium.modules.exams.addons.includes("exams_offline"));
  assert.ok(!R.PLANS.basic.modules.exams && !R.PLANS.standard.modules.practicum, "plans differ");
  // every module that is on by default is in Premium ("everything"), so applying it never switches one off
  for (const [k, d] of Object.entries(R.MODULE_DEFS)) if (!d.always && !d.soldSeparately) assert.ok(R.PLANS.premium.modules[k], `premium lacks ${k}`);
  // update 35: Live Classes is sold on its own, never inside a plan
  for (const plan of Object.values(R.PLANS)) assert.ok(!plan.modules.live, "live is not in a plan");
  assert.ok(R.PLANS.standard.modules.timetable, "timetabling is in Standard");
  assert.deepStrictEqual(M.MODULES.lms.tiers, R.MODULE_DEFS.lms.tiers, "LMS tiers unchanged");
  assert.deepStrictEqual(M.expandFlags("boarding", {}), [], "single-tier modules need no tier");
  assert.strictEqual(M.expandFlags("exams", { addons: ["lms_live"] }), null, "another module's add-on is refused");
});

test("M5 defaults: a school with no rows keeps every module ON (all add-ons) except LMS; core is always on", async () => {
  const pool = makeMockPool([["FROM tenant_modules", () => []]]).pool;
  const all = await M.listModules(pool, tenant());
  for (const k of ["exams", "attendance", "fees", "boarding", "council", "practicum", "website", "core"]) assert.strictEqual(all[k].enabled, true, k);
  assert.ok(all.exams.flags.includes("exams_ai") && all.exams.flags.includes("exams_offline"));
  assert.strictEqual(all.lms.enabled, false, "LMS still fails closed");
  assert.deepStrictEqual(R.unlicensedPages(all).admin, ["LMS", "Live Classes"]); // update 35: Live Classes fails closed too
  assert.strictEqual(all.live.enabled, false, "Live Classes is off until bought");
  assert.ok(R.unlicensedPages(all).student.includes("/student/courses"));
});

test("explicit rows win: a module switched off, an add-on not sold, core cannot be switched off", async () => {
  const pool = makeMockPool([["FROM tenant_modules", () => [row("boarding", false), row("exams", true, ["exams_core"]), row("core", false, [], { smsMonthlyQuota: 10 })]]]).pool;
  const t = tenant();
  assert.strictEqual((await M.getModuleStatus(pool, t, "boarding")).enabled, false);
  assert.strictEqual((await M.getModuleStatus(pool, t, "core")).enabled, true);
  const all = await M.listModules(pool, t);
  const off = R.unlicensedPages(all);
  for (const k of ["Leave-out", "Gate", "Meals", "Kitchen", "Invigilator", "LMS"]) assert.ok(off.admin.includes(k), k);
  assert.ok(!off.admin.includes("E-Assessments") && !off.admin.includes("Wallet"), "base exams still on");
  assert.ok(off.student.includes("/student/meals") && off.student.includes("/student/leave"));
});

test("read error: default-on modules stay on (they had no gate before), LMS stays closed", async () => {
  const broken = { request() { return { input() { return this; }, async query() { throw new Error("Invalid object name 'tenant_modules'"); } }; } };
  const t = tenant();
  assert.strictEqual((await M.getModuleStatus(broken, t, "fees")).enabled, true);
  assert.strictEqual((await M.getModuleStatus(broken, t, "lms")).enabled, false);
});

test("page locks: Finance switches + unlicensed pages are merged; landing pages never locked", async () => {
  const P = require("../utils/tenantPageAccess");
  const pool = makeMockPool([
    ["FROM tenant_modules", () => [row("council", false), row("lms", false)]],
    ["FROM tenant_page_access", () => [{ portal: "admin", page_key: "Gate", enabled: false }, { portal: "admin", page_key: "Dashboard", enabled: false }]],
  ]).pool;
  const t = tenant(); P.invalidatePageAccessCache(t);
  const locks = await P.getPageLocks(pool, t);
  assert.ok(locks.disabled.admin.includes("Gate") && locks.disabled.admin.includes("Student Council") && locks.disabled.admin.includes("LMS"));
  assert.ok(!locks.disabled.admin.includes("Dashboard"));
  assert.deepStrictEqual(locks.unlicensed.admin.sort(), ["LMS", "Live Classes", "Student Council"]); // update 35: Live Classes is off until bought
  assert.ok(locks.unlicensed.student.includes("/student/council") && !locks.unlicensed.admin.includes("Gate"), "Finance-off is not 'not in plan'");
});

function runGate(gate, { method = "GET", path: p = "/", token, pool }) {
  return new Promise((resolve) => {
    const req = { method, path: p, headers: token ? { authorization: `Bearer ${token}` } : {}, pool, tenant: token ? "gate-t" : undefined };
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ next: false, status: this.statusCode, body: b }); } };
    Promise.resolve(gate(req, res, () => resolve({ next: true }))).catch((e) => resolve({ error: e }));
  });
}

test("moduleGate: no / invalid token passes to the route's own auth; unlicensed -> 403 MODULE_NOT_LICENSED; add-on checked; writesOnly / except", async () => {
  const { moduleGate } = require("../middleware/moduleGate");
  M.invalidateModuleCache("gate-t");
  const pool = makeMockPool([["FROM tenant_modules", () => [row("boarding", false), row("exams", true, ["exams_core"])]]]).pool;
  const token = jwt.sign({ id: 5, role: "admin", tenant: "gate-t" }, SECRET);
  assert.deepStrictEqual(await runGate(moduleGate("boarding"), { pool }), { next: true }, "public / device request");
  assert.deepStrictEqual(await runGate(moduleGate("boarding"), { pool, token: "garbage" }), { next: true });
  const off = await runGate(moduleGate("boarding"), { pool, token });
  assert.deepStrictEqual([off.status, off.body.code, off.body.module], [403, "MODULE_NOT_LICENSED", "boarding"]);
  assert.strictEqual((await runGate(moduleGate("exams"), { pool, token })).next, true);
  const ai = await runGate(moduleGate("exams", { flag: "exams_ai" }), { pool, token });
  assert.deepStrictEqual([ai.status, ai.body.flag], [403, "exams_ai"]);
  assert.strictEqual((await runGate(moduleGate("boarding", { writesOnly: true }), { pool, token })).next, true, "GET allowed when writesOnly");
  assert.strictEqual((await runGate(moduleGate("boarding", { writesOnly: true }), { pool, token, method: "POST" })).status, 403);
  assert.strictEqual((await runGate(moduleGate("boarding", { except: /^\/sync/ }), { pool, token, path: "/sync/x" })).next, true);
  assert.strictEqual((await runGate(moduleGate("attendance"), { pool, token })).next, true, "default-on module with no row");
  M.invalidateModuleCache("gate-t");
});

test("server.js: every module's API mounts carry its gate; the public website and payment hooks stay open", () => {
  const s = read("server.js");
  const mounts = {
    "/api/practicum": 'moduleGate("practicum")', "/api/leave-outs": 'moduleGate("boarding")', "/api/meals": 'moduleGate("boarding")',
    "/api/gate": 'moduleGate("boarding")', "/api/kitchen": 'moduleGate("boarding")', "/api/attendance": 'moduleGate("attendance")',
    "/api/attendance-checkin": 'moduleGate("attendance")', "/api/e-assessments/ai-marking": 'moduleGate("exams", { flag: "exams_ai" })',
    "/api/e-assessments": 'moduleGate("exams")', "/api/main-exams": 'moduleGate("exams")', "/api/wallet": 'moduleGate("exams")',
    "/api/student/main-exams": 'moduleGate("exams")', "/api/ai-marking-analytics": 'moduleGate("exams", { flag: "exams_ai" })',
    "/api/offline-exams": 'moduleGate("exams", { flag: "exams_offline" })', "/api/local-sync": 'moduleGate("exams", { flag: "exams_offline" })',
    "/api/fees": 'moduleGate("fees")', "/api/student-fees": 'moduleGate("fees")', "/api/student-council": 'moduleGate("council")',
    "/api/website": 'moduleGate("website", { writesOnly: true })',
  };
  for (const [m, gate] of Object.entries(mounts)) {
    const line = s.split("\n").find((l) => l.startsWith(`app.use("${m}",`));
    assert.ok(line && line.includes(gate), `${m} -> ${gate}`);
  }
  assert.ok(!/app\.use\("\/api\/student-fees\/hooks",[^\n]*moduleGate/.test(s), "payment callbacks are never gated");
  assert.ok(/app\.use\("\/api\/lms", requireFeesCleared\("lms"\), require\("\.\/routes\/lms"\)\)/.test(s), "LMS keeps its own requireModule inside");
});

test("guides (update 12): on by default and in every plan; Finance can switch them off per school", async () => {
  const g = R.MODULE_DEFS.guides;
  assert.ok(g && g.defaultOn && !g.always, "guides is a switchable module, on by default");
  for (const [pk, plan] of Object.entries(R.PLANS)) assert.ok(plan.modules.guides, `${pk} includes guides`);
  assert.deepStrictEqual(g.pages, { student: ["/student/guides"], teacher: ["/teacher/guides"] }, "admin Guides is not a sub-admin page key");
  const none = await M.getModuleStatus(makeMockPool([["FROM tenant_modules", () => []]]).pool, tenant(), "guides");
  assert.strictEqual(none.enabled, true, "a school with no row keeps its guides");
  const off = R.unlicensedPages({ guides: { enabled: false, flags: [] } });
  assert.ok(off.student.includes("/student/guides") && off.teacher.includes("/teacher/guides"));
  const on = R.unlicensedPages(Object.fromEntries(Object.keys(R.MODULE_DEFS).map((k) => [k, { enabled: true, flags: M.allFlags(k) }])));
  assert.ok(!on.student.includes("/student/guides"));
  assert.ok(M.expandFlags("guides", {}) && M.expandFlags("guides", {}).length === 0, "switching on needs no tier");
});

test("SMS allowance: counted per EAT month; blocks only when a set allowance is reached; refunds; read errors let SMS through", async () => {
  const Q = require("../utils/smsQuota");
  assert.strictEqual(Q.periodOf(Date.parse("2026-11-30T22:30:00Z")), "2026-12", "EAT is UTC+3");
  assert.strictEqual(Q.cleanQuota("500"), 500); assert.strictEqual(Q.cleanQuota(0), null); assert.strictEqual(Q.cleanQuota("x"), null);
  let sent = 9;
  const mk = (quota) => makeMockPool([
    ["FROM tenant_modules WHERE module_key = 'core'", () => [{ limits_json: quota == null ? null : JSON.stringify({ smsMonthlyQuota: quota }) }]],
    ["UPDATE sms_usage SET sent = sent + 1", (inp) => (inp.q == null || sent < inp.q ? [{ used: ++sent }] : [])],
    ["UPDATE sms_usage SET sent = sent - 1", () => { sent -= 1; return []; }],
  ]);
  const a = mk(10); let r = await Q.reserveSms(a.pool);
  assert.deepStrictEqual([r.ok, r.used, r.quota], [true, 10, 10]);
  r = await Q.reserveSms(a.pool); assert.deepStrictEqual([r.ok, r.quota], [false, 10], "11th message refused");
  assert.ok(a.log.some((x) => /UPDLOCK, HOLDLOCK/.test(x.sql) && /OUTPUT INSERTED\.sent/.test(x.sql)), "atomic");
  await Q.refundSms(a.pool); assert.strictEqual(sent, 9);
  sent = 1e6; assert.strictEqual((await Q.reserveSms(mk(null).pool)).ok, true, "no allowance = no limit");
  const broken = { request() { return { input() { return this; }, async query() { throw new Error("down"); } }; } };
  assert.strictEqual((await Q.reserveSms(broken)).ok, true);
  assert.strictEqual((await Q.reserveSms(undefined)).ok, true, "callers without a pool are not counted");
  assert.ok(/allowance \(10 messages\) is used up/.test(Q.quotaReachedMessage(10)));
});

test("SMS allowance is applied in BOTH senders (notificationChannels.sendSms and the fees notifier)", async () => {
  const nc = read("services/notificationChannels.js");
  assert.ok(/const slot = await reserveSms\(pool\);[\s\S]*SMS_QUOTA_REACHED[\s\S]*await refundSms\(pool\)/.test(nc));
  const fees = read("services/studentFees/notify.js");
  // Round 8: the fees notifier sends through notificationChannels.sendSms (which reserves a slot);
  // its legacy per-school AT_* fallback reserves one too.
  assert.ok(/require\("\.\.\/notificationChannels"\)\.sendSms/.test(fees) && /reserveSms\(pool\)/.test(fees));
  const { sendSms } = require("../services/notificationChannels");
  const full = makeMockPool([
    ["FROM tenant_modules WHERE module_key = 'core'", () => [{ limits_json: JSON.stringify({ smsMonthlyQuota: 1 }) }]],
    ["UPDATE sms_usage SET sent = sent + 1", () => []],
  ]).pool;
  const out = await sendSms({ to: "0712345678", message: "hi" }, full);
  assert.deepStrictEqual([out.ok, out.code], [false, "SMS_QUOTA_REACHED"], "refused before any provider call");
});

// Handlers built with a mock database (no module-cache tricks: tinytest runs tests concurrently).
const withStubs = (fn) => async (pool) => fn(require("../controllers/financeModules.controller").createHandlers({ getPool: async () => pool, assertValidTenant: () => {} }));
const callCtl = (handler, { params, body }) => new Promise((resolve) => {
  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ status: this.statusCode, body: b }); } };
  handler({ params, body, user: { id: 1, role: "finance" } }, res);
});

test("Finance applies a plan: every module row written (outside the plan = OFF), core keeps plan + SMS allowance, audited", async () => {
  const saved = {};
  const { pool } = makeMockPool([
    ["MERGE tenant_modules", (inp) => { saved[inp.k] = { enabled: !!inp.en, flags: JSON.parse(inp.fl), limits: JSON.parse(inp.li) }; return []; }],
    ["FROM tenant_modules", () => Object.entries(saved).map(([k, v]) => row(k, v.enabled, v.flags, v.limits))],
  ]);
  const out = await withStubs(async (C) => callCtl(C.applyPlan, { params: { tenantKey: "plan-t" }, body: { plan: "basic" } }))(pool);
  assert.strictEqual(out.status, 200, JSON.stringify(out.body));
  assert.deepStrictEqual([saved.attendance.enabled, saved.fees.enabled, saved.exams.enabled, saved.lms.enabled, saved.boarding.enabled], [true, true, false, false, false]);
  assert.deepStrictEqual(saved.core.limits, { plan: "basic", smsMonthlyQuota: 1000 });
  const prem = await withStubs(async (C) => callCtl(C.applyPlan, { params: { tenantKey: "plan-t" }, body: { plan: "premium", smsMonthlyQuota: null } }))(pool);
  assert.strictEqual(prem.status, 200);
  assert.ok(saved.exams.flags.includes("exams_offline") && saved.lms.flags.includes("lms_discussions") && saved.practicum.enabled);
  assert.strictEqual(saved.core.limits.smsMonthlyQuota, null, "explicit empty = no limit");
  const bad = await withStubs(async (C) => callCtl(C.applyPlan, { params: { tenantKey: "plan-t" }, body: { plan: "gold" } }))(pool);
  assert.strictEqual(bad.status, 400);
  // A single-module change after a plan makes it "custom".
  const one = await withStubs(async (C) => callCtl(C.setModule, { params: { tenantKey: "plan-t", moduleKey: "boarding" }, body: { enabled: true } }))(pool);
  assert.strictEqual(one.status, 200, JSON.stringify(one.body));
  assert.strictEqual(saved.core.limits.plan, "custom");
  const q = await withStubs(async (C) => callCtl(C.setModule, { params: { tenantKey: "plan-t", moduleKey: "core" }, body: { limits: { smsMonthlyQuota: -3 } } }))(pool);
  assert.strictEqual(q.status, 400);
  assert.ok(read("routes/finance.js").includes('router.put("/institutions/:tenantKey/plan", applyPlan)'));
});

/* ---- update 13: features inside a module ---- */
test("features: every page of a module is in exactly one feature; keys unique; API mounts belong to one feature", () => {
  const seenApi = new Set();
  for (const [mk, def] of Object.entries(R.MODULE_DEFS)) {
    const pages = []; for (const p of ["admin", "student", "teacher"]) for (const k of (def.pages || {})[p] || []) pages.push(`${p}:${k}`);
    const fp = (def.features || []).flatMap(R.featurePages).map((x) => `${x.portal}:${x.key}`);
    assert.deepStrictEqual([...fp].sort(), [...pages].sort(), `${mk}: features cover its pages exactly once`);
    const keys = (def.features || []).map((f) => f.key);
    assert.strictEqual(new Set(keys).size, keys.length, `${mk}: duplicate feature key`);
    for (const f of def.features || []) {
      assert.ok(f.label && f.desc, `${mk}.${f.key} label/desc`);
      for (const a of f.api || []) { assert.ok(!seenApi.has(a), `${a} in two features`); seenApi.add(a); }
    }
  }
  const b = R.featuresOf("boarding").map((f) => f.key);
  assert.deepStrictEqual(b, ["leave", "gate", "meals", "kitchen"], "boarding: leave-outs, gate, meal cards, kitchen");
});

test("features: state is on / partly / off from Finance's page switches", () => {
  const leave = R.findFeature("boarding", "leave");
  assert.strictEqual(R.featureState(leave, { admin: [], student: [] }), "on");
  assert.strictEqual(R.featureState(leave, { admin: ["Leave-out"], student: [] }), "partly");
  assert.strictEqual(R.featureState(leave, { admin: ["Leave-out"], student: ["/student/leave"] }), "off");
  const all = R.featureStates({ admin: ["Gate"], student: [], teacher: [] });
  assert.deepStrictEqual(all.boarding, { leave: "on", gate: "off", meals: "on", kitchen: "on" });
  assert.deepStrictEqual(R.featureForApi("/api/gate").feature.key, "gate");
});

test("Finance switches one feature: every page of it is written, audited; others untouched; unknown feature 404", async () => {
  const pages = {}; const audit = [];
  const { pool } = makeMockPool([
    ["MERGE tenant_page_access", (inp) => { pages[`${inp.p}:${inp.k}`] = !!inp.en; return []; }],
    ["FROM tenant_page_access", () => Object.entries(pages).map(([k, en]) => ({ portal: k.split(":")[0], page_key: k.slice(k.indexOf(":") + 1), enabled: en }))],
    ["finance_audit", (inp) => { audit.push(inp); return []; }],
  ]);
  const off = await withStubs(async (C) => callCtl(C.setFeature, { params: { tenantKey: "feat-t", moduleKey: "boarding", featureKey: "meals" }, body: { enabled: false } }))(pool);
  assert.strictEqual(off.status, 200, JSON.stringify(off.body));
  assert.deepStrictEqual(pages, { "admin:Meals": false, "student:/student/meals": false });
  assert.deepStrictEqual(off.body.features.boarding, { leave: "on", gate: "on", meals: "off", kitchen: "on" });
  const on = await withStubs(async (C) => callCtl(C.setFeature, { params: { tenantKey: "feat-t", moduleKey: "boarding", featureKey: "meals" }, body: { enabled: true } }))(pool);
  assert.strictEqual(on.body.features.boarding.meals, "on");
  const bad = await withStubs(async (C) => callCtl(C.setFeature, { params: { tenantKey: "feat-t", moduleKey: "boarding", featureKey: "laundry" }, body: { enabled: false } }))(pool);
  assert.strictEqual(bad.status, 404);
  const noBody = await withStubs(async (C) => callCtl(C.setFeature, { params: { tenantKey: "feat-t", moduleKey: "boarding", featureKey: "gate" }, body: {} }))(pool);
  assert.strictEqual(noBody.status, 400);
  assert.ok(read("routes/finance.js").includes('router.put("/institutions/:tenantKey/modules/:moduleKey/features/:featureKey", setFeature)'));
});

test("featureGate: blocks a switched-off feature's API with FEATURE_OFF; partly off, other features and devices pass", async () => {
  const { featureGate } = require("../middleware/featureGate");
  const P = require("../utils/tenantPageAccess");
  const token = jwt.sign({ id: 5, role: "admin", tenant: "gate-f" }, SECRET);
  const mk = (rows) => { P.invalidatePageAccessCache("gate-t"); return makeMockPool([["FROM tenant_page_access", () => rows]]).pool; };
  const r = (portal, page_key) => ({ portal, page_key, enabled: false });
  let pool = mk([r("admin", "Gate")]);
  const gate = await runGate(featureGate("boarding", "gate"), { pool, token });
  assert.deepStrictEqual([gate.status, gate.body.code, gate.body.feature], [403, "FEATURE_OFF", "gate"]);
  P.invalidatePageAccessCache("gate-t");
  assert.strictEqual((await runGate(featureGate("boarding", "leave"), { pool, token })).next, true, "another feature keeps running");
  P.invalidatePageAccessCache("gate-t");
  assert.strictEqual((await runGate(featureGate("boarding", "gate"), { pool })).next, true, "no token: the route's own auth decides");
  pool = mk([r("admin", "Leave-out")]);
  assert.strictEqual((await runGate(featureGate("boarding", "leave"), { pool, token })).next, true, "partly off does not block the API");
  pool = mk([r("admin", "Leave-out"), r("student", "/student/leave")]);
  assert.strictEqual((await runGate(featureGate("boarding", "leave"), { pool, token })).status, 403);
  P.invalidatePageAccessCache("gate-t");
  const broken = { request() { return { input() { return this; }, async query() { throw new Error("down"); } }; } };
  assert.strictEqual((await runGate(featureGate("boarding", "leave"), { pool: broken, token })).next, true, "read error fails open");
  P.invalidatePageAccessCache("gate-t");
  assert.throws(() => featureGate("boarding", "laundry"));
  const s = read("server.js");
  for (const [mount, f] of [["/api/leave-outs", "leave"], ["/api/meals", "meals"], ["/api/gate", "gate"], ["/api/kitchen", "kitchen"]]) {
    const line = s.split("\n").find((l) => l.startsWith(`app.use("${mount}",`));
    assert.ok(line && line.includes(`featureGate("boarding", "${f}")`), `${mount} carries its feature gate`);
    assert.ok(R.featureForApi(mount) && R.featureForApi(mount).feature.key === f);
  }
});

/* ---- update 95: every module licensed on its own; a school can buy just one ("stand-alone") ---- */
const U95 = ["academics", "parents", "care", "library", "stores", "visitors", "idcards"];

test("update 95: the new modules are on by default (no row = every page kept) and in Premium; Standard has the office ones", async () => {
  for (const k of U95) {
    assert.ok(R.MODULE_DEFS[k] && R.MODULE_DEFS[k].defaultOn && !R.MODULE_DEFS[k].always, k);
    assert.ok(R.PLANS.premium.modules[k], `premium has ${k}`);
  }
  for (const k of ["academics", "parents", "care", "visitors"]) assert.ok(R.PLANS.standard.modules[k], `standard has ${k}`);
  assert.ok(R.PLANS.basic.modules.academics, "report cards stay in Basic");
  const pool = makeMockPool([["FROM tenant_modules", () => []]]).pool;
  const all = await M.listModules(pool, tenant());
  for (const k of U95) assert.strictEqual(all[k].enabled, true, k);
  assert.deepStrictEqual(R.unlicensedPages(all).admin, ["LMS", "Live Classes"]);
  assert.strictEqual(R.moduleForPage ? R.moduleForPage("admin", "ID Cards") : "idcards", "idcards");
  // a single module switched off takes exactly its own pages away
  const off = R.unlicensedPages(await M.listModules(makeMockPool([["FROM tenant_modules", () => [row("care", false), row("idcards", false)]]]).pool, tenant()));
  for (const k of ["Discipline", "Counselling", "Sick bay", "ID Cards"]) assert.ok(off.admin.includes(k), k);
  assert.ok(off.teacher.includes("/teacher/discipline") && !off.admin.includes("Library") && !off.admin.includes("Parents"));
});

test("update 95: their APIs are gated by their own module (parents, care, library, stores, visitors, id-cards)", () => {
  const s = read("server.js");
  const want = { "/api/parent-office": "parents", "/api/care": "care", "/api/library": "library", "/api/stores": "stores", "/api/visitors": "visitors", "/api/id-cards": "idcards" };
  for (const [mount, mod] of Object.entries(want)) {
    const line = s.split("\n").find((l) => l.startsWith(`app.use("${mount}",`));
    assert.ok(line && line.includes(`moduleGate("${mod}")`), `${mount} -> ${mod}`);
  }
  assert.ok(read("routes/gate.js").includes('moduleGate("visitors")'), "the Gate page's visitor book follows the Visitor book licence");
});

test("update 95: an unlicensed Parent portal counts as switched off (sign-in, guard, leave waiting for a parent)", async () => {
  const S = require("../services/parents/settings");
  const pool = (licensed) => makeMockPool([
    ["FROM tenant_modules", () => (licensed ? [] : [row("parents", false)])],
    ["FROM parent_settings", () => [{ portal_on: 1, messages_on: 1, leave_approval: 1, app_first: 1 }]],
  ]).pool;
  assert.strictEqual((await S.licensedParentSettings(pool(true), tenant())).portal_on, true);
  const off = await S.licensedParentSettings(pool(false), tenant());
  assert.strictEqual(off.portal_on, false);
  assert.strictEqual(off.licensed, false);
  const P = require("../services/parents/portal");
  assert.strictEqual((await P.parentGateForNewLeave(pool(false), 7, tenant())).wait, false);
  assert.ok(read("middleware/parentAuth.js").includes("licensedParentSettings"));
  assert.ok(read("services/parents/password.js").includes("licensedParentSettings(pool, tenant)"));
  assert.ok(read("routes/leaveOutRoutes.js").includes('parentGateForNewLeave)(pool, student_id, req.tenant || "default")'));
});

test("update 95: stand-alone — only the chosen module(s) on with every add-on, all others off, plan \"standalone\"", async () => {
  const { standaloneRows } = require("../controllers/financeModules.controller");
  const rows = standaloneRows(["idcards"]);
  const on = rows.filter((r) => r.enabled).map((r) => r.moduleKey);
  assert.deepStrictEqual(on, ["idcards"]);
  assert.ok(!rows.some((r) => r.moduleKey === "core"), "core is never written as a module row here");
  assert.strictEqual(rows.length, Object.keys(R.MODULE_DEFS).filter((k) => !R.MODULE_DEFS[k].always).length);
  const ex = standaloneRows(["exams", "lms"]);
  assert.ok(ex.find((r) => r.moduleKey === "exams").flags.includes("exams_offline"), "top tier + add-ons");
  assert.ok(ex.find((r) => r.moduleKey === "lms").enabled && ex.find((r) => r.moduleKey === "lms").flags.length > 0);
  for (const bad of [[], ["core"], ["gold"], null]) assert.strictEqual(standaloneRows(bad), null, JSON.stringify(bad));
  // through the handler
  const saved = {};
  const { pool } = makeMockPool([
    ["MERGE tenant_modules", (inp) => { saved[inp.k] = { enabled: !!inp.en, flags: JSON.parse(inp.fl), limits: JSON.parse(inp.li) }; return []; }],
    ["FROM tenant_modules", () => Object.entries(saved).map(([k, v]) => row(k, v.enabled, v.flags, v.limits))],
  ]);
  const out = await withStubs(async (C) => callCtl(C.applyStandalone, { params: { tenantKey: "sa-t" }, body: { modules: ["library"], smsMonthlyQuota: 200 } }))(pool);
  assert.strictEqual(out.status, 200, JSON.stringify(out.body));
  assert.strictEqual(saved.library.enabled, true);
  for (const k of ["exams", "fees", "attendance", "academics", "boarding", "guides", "idcards", "parents"]) assert.strictEqual(saved[k].enabled, false, k);
  assert.deepStrictEqual(saved.core.limits, { plan: "standalone", smsMonthlyQuota: 200 });
  const pages = R.unlicensedPages(await M.listModules(pool, tenant()));
  assert.ok(!pages.admin.includes("Library") && pages.admin.includes("Marks") && pages.admin.includes("Fees") && pages.admin.includes("Visitors"));
  const bad = await withStubs(async (C) => callCtl(C.applyStandalone, { params: { tenantKey: "sa-t" }, body: { modules: [] } }))(pool);
  assert.strictEqual(bad.status, 400);
  assert.ok(read("routes/finance.js").includes('router.put("/institutions/:tenantKey/standalone", applyStandalone)'));
});

test("update 95: /api/visitors — the principal and office accounts with Visitors or Gate; everyone else refused", () => {
  const { canUseVisitors } = require("../routes/visitors");
  assert.strictEqual(canUseVisitors({ role: "admin" }), true);
  assert.strictEqual(canUseVisitors({ role: "sub_admin", permissions: ["Visitors"] }), true);
  assert.strictEqual(canUseVisitors({ role: "sub_admin_2", permissions: ["Gate"] }), true);
  assert.strictEqual(canUseVisitors({ role: "sub_admin", permissions: ["Library"] }), false);
  assert.strictEqual(canUseVisitors({ role: "teacher", permissions: ["Visitors"] }), false);
  assert.strictEqual(canUseVisitors({ role: "student" }), false);
});
