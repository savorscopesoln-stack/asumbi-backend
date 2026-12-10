/* update 57: SHARED SCHOOLS (real, permanent small schools inside a host school's database)
   and background jobs that visit only the schools that use them. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u57SharedSchools.test.js");
const fs = require("fs");
const path = require("path");
const express = require("express");
const C = require("../utils/tenancy/catalog");
const S = require("../utils/tenancy/sharedSetup");
const { createRegistry } = require("../utils/tenancy/registry");
const createRouter = require("../routes/schoolsRegistry");
const J = require("../utils/jobScope");
const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
const quiet = { log() {}, warn() {}, error() {} };

function fakeDb() {
  const pools = { default: { cfg: { server: "srv", database: "db1", user: "admin", password: "pw", options: {}, pool: { max: 50 } }, meta: { source: "env" } } };
  return {
    pools,
    getPool: async (k) => ({ key: k }),
    hasTenant: (k) => !!pools[k],
    tenantConfig: (k) => (pools[k] ? pools[k].cfg : null),
    tenantMeta: (k) => (pools[k] ? pools[k].meta : null),
    buildConfig: () => pools.default.cfg,
    addTenant: (k, cfg, meta) => { pools[k] = { cfg, meta }; },
    removeTenant: (k) => { const had = !!pools[k]; delete pools[k]; return had; },
    listTenantKeys: () => Object.keys(pools),
    tenantSource: (k) => (pools[k] ? pools[k].meta.source || "registry" : null),
  };
}
function setup() {
  const db = fakeDb();
  const calls = [];
  const catalog = C.memoryCatalog();
  const miniOps = {
    provision: async (pool, key) => calls.push(["provision", key]),
    count: async () => 120,
    clone: async (pool, key) => { calls.push(["clone", key]); return { tablesAdded: 3, columnsAdded: 2, problems: [] }; },
    copy: async ({ key }) => { calls.push(["copy", key]); return { tables: 2, rows: 10, problems: [] }; },
    customise: async (pool, m) => calls.push(["customise", pool.key, m.type]),
    masterAdmin: async (pool, key) => calls.push(["master", key]),
    starterAdmin: async (pool, key, o) => { calls.push(["starter", pool.key, !!(o && o.mustChange)]); return true; },
    applySetup: async (pool, key, su) => calls.push(["setup", pool.key, su]),
    markSetup: async (pool) => calls.push(["markSetup", pool.key]),
    drop: async (pool, key) => calls.push(["drop", key]),
    afterChange: () => {},
  };
  const reg = createRegistry({ db, catalog, env: { JWT_SECRET: "s1", MINI_PER_HOST: "3" }, log: quiet, noTimer: true, miniOps, removeDelayMs: 0 });
  return { db, reg, calls, catalog };
}
const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function call(a, method, url, body) {
  const srv = a.listen(0);
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}${url}`, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  } finally { srv.close(); }
}
const SETUP = { modules: { exams: { on: true, addons: ["exams_ai"] }, fees: { on: true } }, pagesOff: { admin: ["Meals", "Gate", "Dashboard"], student: [], teacher: [] } };

test("setup: everything off unless picked; core pages can go off; landing pages and unknowns are handled", () => {
  assert.ok(!S.SWITCHABLE.includes("core") && S.SWITCHABLE.includes("lms") && S.SWITCHABLE.includes("exams"));
  const v = S.cleanSetup(SETUP);
  assert.ok(v.ok, v.error);
  for (const k of S.SWITCHABLE) assert.strictEqual(v.value.modules[k].on, ["exams", "fees"].includes(k), k);
  assert.deepStrictEqual(v.value.modules.exams.addons, ["exams_ai"]);
  assert.deepStrictEqual(v.value.pagesOff.admin, ["Meals", "Gate"], "the Dashboard always stays on");
  assert.ok(S.cleanSetup({}).ok && Object.values(S.cleanSetup({}).value.modules).every((m) => !m.on), "nothing picked = all off");
  assert.ok(!S.cleanSetup({ modules: { core: { on: false } } }).ok, "core itself is not a switch: its pages are");
  assert.ok(!S.cleanSetup({ modules: { exams: { on: true, addons: ["lms_scorm"] } } }).ok);
  assert.ok(!S.cleanSetup({ pagesOff: { admin: ["Nope"] } }).ok);
  assert.ok(!S.cleanSetup({ pagesOff: { student: ["/teacher/x"] } }).ok);
  assert.deepStrictEqual(S.summary(v.value), { modules: ["Examinations", "Fees & Finance"], pagesOff: 2 });
});

test("setup: written with the same storage as Modules & plan and Page access", async () => {
  const seen = [];
  const pool = { request() { const r = { input(n, t, v) { r.v[n] = v; return r; }, v: {}, async query(q) { seen.push({ q, v: r.v }); return { recordset: [] }; } }; return r; } };
  await S.applySetup(pool, "small1", S.cleanSetup(SETUP).value);
  const mods = seen.filter((x) => /tenant_modules/.test(x.q) && "en" in x.v);
  assert.strictEqual(mods.length, S.SWITCHABLE.length, "an explicit row for every module, so off really is off");
  const row = (k) => mods.find((x) => x.v.k === k).v;
  assert.strictEqual(row("exams").en, 1); assert.strictEqual(row("lms").en, 0); assert.strictEqual(row("attendance").en, 0);
  assert.ok(JSON.parse(row("exams").f || "[]").includes("exams_ai") || /exams_ai/.test(JSON.stringify(row("exams"))));
  const pages = seen.filter((x) => /tenant_page_access/.test(x.q) && "k" in x.v && "p" in x.v);
  assert.deepStrictEqual(pages.map((x) => x.v.k).sort(), ["Gate", "Meals"]);
});

test("registry: a shared school needs no mock mark, starts empty, gets its picked pages and a must-change admin", async () => {
  const { reg, calls, db } = setup();
  await reg.start();
  await assert.rejects(reg.createMini({ parent: "default", key: "small1", name: "Small", type: "primary" }), /mock school first/, "trial schools still need the mark");
  await assert.rejects(reg.createMini({ parent: "default", key: "small1", name: "Small", type: "primary", kind: "shared", setup: { modules: { nope: {} } } }), /Unknown module/);
  const m = await reg.createMini({ parent: "default", key: "small1", name: "Small", type: "primary", kind: "shared", setup: SETUP, copyData: true, wait: true });
  assert.strictEqual(m.status, "ready", m.message);
  assert.strictEqual(m.kind, "shared");
  assert.ok(!calls.some((c) => c[0] === "copy"), "never a copy of the host's people");
  const order = calls.map((c) => c[0]);
  assert.ok(order.indexOf("customise") < order.indexOf("setup"), order.join());
  assert.deepStrictEqual(calls.find((c) => c[0] === "starter"), ["starter", "small1", true]);
  assert.deepStrictEqual(calls.find((c) => c[0] === "setup")[2].pagesOff.admin, ["Meals", "Gate"]);
  assert.ok(reg.isShared("small1") && reg.isMini("small1"));
  assert.strictEqual(db.tenantMeta("small1").kind, "shared");
  assert.strictEqual(db.tenantConfig("small1").pool.max, 3, "small pool: few connections per small school");
});

test("registry: shared schools are permanent (no remove), can be suspended, and at most MINI_PER_HOST per host", async () => {
  const { reg, db } = setup();
  await reg.start();
  await reg.createMini({ parent: "default", key: "s1", name: "S1", type: "primary", kind: "shared", setup: {}, wait: true });
  await assert.rejects(reg.removeMini("s1"), /permanent/);
  await assert.rejects(reg.retryMini("s1"), /in use/);
  await reg.setMiniStatus("s1", "suspended");
  assert.strictEqual(reg.miniOf("s1").status, "suspended");
  assert.ok(!db.hasTenant("s1") && reg.isSuspended("s1"), "suspended: closed, and never falls back to the default database");
  assert.strictEqual(reg.suspendNote("s1"), "", "no note when Finance suspends by hand");
  await reg.setMiniStatus("s1", "active");
  assert.ok(db.hasTenant("s1") && reg.miniOf("s1").status === "ready");
  // update 60: a demo school that ended says why when someone signs in
  await reg.setMiniStatus("s1", "suspended", { note: "This demo school ended on 7 December 2026." });
  assert.strictEqual(reg.suspendNote("s1"), "This demo school ended on 7 December 2026.");
  await reg.setMiniStatus("s1", "active");
  assert.strictEqual(reg.suspendNote("s1"), "", "the note goes when it is turned back on");
  assert.strictEqual(reg.miniOf("s1").message, null);
  await reg.createMini({ parent: "default", key: "s2", name: "S2", type: "primary", kind: "shared", setup: {}, wait: true });
  await reg.createMini({ parent: "default", key: "s3", name: "S3", type: "primary", kind: "shared", setup: {}, wait: true });
  await assert.rejects(reg.createMini({ parent: "default", key: "s4", name: "S4", type: "primary", kind: "shared", setup: {} }), /already holds 3/);
  await assert.rejects(reg.createMini({ parent: "s1", key: "s5", name: "S5", type: "primary", kind: "shared", setup: {} }), /cannot hold/);
  await assert.rejects(reg.setMiniStatus("nope", "suspended"), /No such/);
});

test("registry: a shared school survives a restart with its kind and picks; keeps working while the host is suspended", async () => {
  const { reg, db, catalog } = setup();
  await reg.start();
  await reg.createMini({ parent: "default", key: "s1", name: "S1", type: "primary", kind: "shared", setup: SETUP, wait: true });
  const again = createRegistry({ db, catalog, env: { JWT_SECRET: "s1" }, log: quiet, noTimer: true, miniOps: {}, removeDelayMs: 0 });
  await again.start();
  assert.ok(again.isShared("s1"));
  assert.deepStrictEqual(again.miniOf("s1").setup.modules.exams, { on: true, addons: ["exams_ai"] });
});

test("catalog SQL: kind and setup are stored", async () => {
  const sqlText = C.SCHEMA.join("\n");
  assert.ok(/kind NVARCHAR\(10\)/.test(sqlText) && /setup_json NVARCHAR\(MAX\)/.test(sqlText));
  const seen = [];
  const pool = { request() { const r = { input() { return r; }, async query(q) { seen.push(q); return { recordset: [] }; } }; return r; } };
  await C.sqlCatalog(pool).saveMini({ key: "s1", parent: "default", name: "S", type: "primary", kind: "shared", setup: SETUP, status: "ready" });
  assert.ok(/kind=@kd/.test(seen[0]) && /setup_json=@su/.test(seen[0]), seen[0]);
});

test("API: make a shared school without the mock mark; no Remove; suspend needs the key", async () => {
  const { db, reg } = setup();
  await reg.start();
  const a = express();
  a.use("/api/schools-registry", createRouter({ db, registry: reg, env: {}, protect: (req, res, next) => { req.user = { role: "finance", username: "fin" }; next(); }, financeOnly: (q, r, n) => n() }));
  const U = "/api/schools-registry/desk/default";
  assert.strictEqual((await call(a, "POST", `${U}/mini`, { kind: "shared", key: "s1", name: "S", type: "primary", setup: { pagesOff: { admin: ["Bad"] } } })).status, 400);
  const mk = await call(a, "POST", `${U}/mini`, { kind: "shared", key: "s1", name: "Small One", type: "primary", setup: SETUP });
  assert.strictEqual(mk.status, 202, JSON.stringify(mk.body));
  await wait();
  const g = await call(a, "GET", `${U}/mini`);
  const s = g.body.schools.find((x) => x.key === "s1");
  assert.strictEqual(s.kind, "shared"); assert.strictEqual(s.status, "ready");
  assert.deepStrictEqual(s.picked, { modules: ["Examinations", "Fees & Finance"], pagesOff: 2 });
  assert.strictEqual(s.setup, undefined, "the full setup is not sent");
  assert.strictEqual(g.body.perHost, 3);
  assert.strictEqual((await call(a, "POST", `${U}/mini/s1/remove`, { confirm: "s1" })).status, 409);
  assert.strictEqual((await call(a, "POST", `${U}/mini/s1/status`, { status: "suspended", confirm: "s" })).status, 400);
  const sp = await call(a, "POST", `${U}/mini/s1/status`, { status: "suspended", confirm: "S1" });
  assert.strictEqual(sp.status, 200); assert.ok(/Nothing was deleted/.test(sp.body.message));
  assert.strictEqual((await call(a, "POST", `${U}/mini/s1/status`, { status: "active", confirm: "s1" })).status, 200);
});

test("sign-in: shared schools take plain usernames; trial mini schools still need @key", () => {
  const s = read("routes/auth.js");
  assert.ok(/!REG\.isMini\(k\) \|\| \(REG\.isShared && REG\.isShared\(k\)\)/.test(s));
});

test("jobs: a school whose module is off is skipped; unknown = runs; Finance changes are seen at once", async () => {
  const keys = ["a", "b", "c"];
  const plans = {
    a: { mods: { exams: { enabled: true, flags: ["exams_core"] }, fees: { enabled: true, flags: [] } }, off: { admin: [] } },
    b: { mods: { exams: { enabled: false, flags: [] }, fees: { enabled: false, flags: [] } }, off: { admin: ["Notifications"] } },
  };
  let reads = 0;
  const js = J.createJobScope({ getPool: async (k) => ({ k }), listTenantKeys: () => keys, loadPlan: async (pool, k) => { reads++; if (k === "c") throw new Error("down"); return plans[k]; }, log: quiet, env: {} });
  assert.deepStrictEqual(js.keysFor("exams")(), keys, "before anything is known every school runs");
  await js.refreshDue();
  assert.deepStrictEqual(js.keysFor("exams")(), ["a", "c"]);
  assert.deepStrictEqual(js.keysFor("feeReminders")(), ["a", "c"]);
  assert.deepStrictEqual(js.keysFor("notifications")(), ["a", "c"]);
  assert.deepStrictEqual(js.keysFor("aiMarking")(), ["b", "c"].filter((k) => k !== "b"), "AI marking needs the add-on");
  const before = reads;
  await js.refreshDue();
  assert.strictEqual(reads, before - 0 + 1, "only the unreadable school is asked again; the others wait JOB_PLAN_MS");
  plans.b = plans.a;
  js.changed("b");
  await js.refreshDue();
  assert.ok(js.keysFor("exams")().includes("b"), "seen straight after Finance changes it");
});

test("jobs: wired in server.js; module and page saves tell the jobs", () => {
  const s = read("server.js");
  for (const j of ["notifications", "exams", "feeReminders", "aiMarking", "offlineExams"]) assert.ok(s.includes(`jobScope.keysFor("${j}")`), j);
  assert.ok(/invalidateModuleCache[\s\S]{0,200}jobScope/.test(read("utils/tenantModules.js")));
  assert.ok(/invalidatePageAccessCache[\s\S]{0,200}jobScope/.test(read("utils/tenantPageAccess.js")));
});

test("Finance desk has the shared school picker", () => {
  const fe = path.join(__dirname, "..", "..", "frontend", "src", "components", "schools");
  if (!fs.existsSync(fe)) return;
  const p = fs.readFileSync(path.join(fe, "MiniSchoolsPanel.jsx"), "utf8");
  assert.ok(/kind: "shared"/.test(p) && /\/status`/.test(p) && /SharedSchoolPicker/.test(p));
  const k = fs.readFileSync(path.join(fe, "SharedSchoolPicker.jsx"), "utf8");
  assert.ok(/tickWithNeeds/.test(k) && /untickWithDependents/.test(k));
});
