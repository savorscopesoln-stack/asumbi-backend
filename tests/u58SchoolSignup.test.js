/* update 58: a NEW school's first-sign-in setup, opening a school online (pay, made at once) and
   feature requests from schools to Finance. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u58SchoolSignup.test.js");
const fs = require("fs");
const path = require("path");
const express = require("express");
const C = require("../utils/tenancy/catalog");
const { createRegistry } = require("../utils/tenancy/registry");
const SS = require("../utils/schoolSetup");
const SV = require("../utils/signup/service");
const ST = require("../utils/signup/store");
const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
const quiet = { log() {}, warn() {}, error() {} };
const HASH = "$2a$10$abcdefghijklmnopqrstuuJ8t2y1qQ8sZbXcVwq0Yh3m4nO5pR6sG";

/* ---------------- a tiny fake SQL pool: answers by pattern ---------------- */
function fakePool(handlers) {
  const seen = [];
  return {
    seen,
    request() {
      const v = {};
      const r = {
        input(k, _t, val) { v[k] = val === undefined ? _t : val; return r; },
        async query(q) { seen.push({ q, v: { ...v } }); for (const [re, fn] of handlers) if (re.test(q)) return fn(v, q); return { recordset: [], rowsAffected: [0] }; },
        async batch(q) { return r.query(q); },
      };
      return r;
    },
  };
}

test("setup: an existing school (no school_setup row) is never asked; a new one is until finished", async () => {
  let row = null;
  const pool = fakePool([
    [/IF OBJECT_ID\(N'school_setup', N'U'\) IS NULL SELECT/, () => ({ recordset: [{ req: !!(row && !row.completed) }] })],
    [/INSERT INTO school_setup/, () => { row = row || { completed: false }; return { recordset: [] }; }],
  ]);
  assert.strictEqual(await SS.isRequired(pool), false, "no row = an existing school");
  await SS.markRequired(pool);
  assert.strictEqual(await SS.isRequired(pool), true);
  assert.ok(pool.seen.some((x) => /CREATE TABLE school_setup/.test(x.q)));
});

test("setup: teacher and learner are checked before anything is written", async () => {
  const pool = fakePool([]);
  await assert.rejects(SS.addTeacher(pool, require("mssql"), { name: "Jo", staffId: "T1", phone: "0712345678" }), /full name/);
  await assert.rejects(SS.addTeacher(pool, require("mssql"), { name: "Jane Akinyi", staffId: "T 1", phone: "0712345678" }), /staff number/);
  await assert.rejects(SS.addTeacher(pool, require("mssql"), { name: "Jane Akinyi", staffId: "T1", phone: "12345" }), /phone/);
  await assert.rejects(SS.addLearner(pool, require("mssql"), { name: "Otieno Brian", admissionNo: "A1", gender: "x", yearOfStudy: 1 }), /Male or Female/);
  await assert.rejects(SS.addLearner(pool, require("mssql"), { name: "Otieno Brian", admissionNo: "A1", gender: "Male", yearOfStudy: 20 }), /year of study/);
  assert.strictEqual(pool.seen.length, 0, "nothing reached the database");
  await assert.rejects(SS.saveDetails(pool, require("mssql"), "x", { schoolName: "Hill", phone: "07", address: "Kisumu" }), /phone/);
});

test("setup: a learner gets a one-time password, must change it, and lands in the picked class", async () => {
  const pool = fakePool([
    [/SELECT name FROM Classes WHERE id/, () => ({ recordset: [{ name: "Grade 4" }] })],
    [/SELECT TOP 1 id FROM Students/, () => ({ recordset: [] })],
    [/AS n$/m, () => ({ recordset: [{ n: 0 }] })],
    [/INSERT INTO Students/, () => ({ recordset: [{ id: 7 }] })],
  ]);
  const r = await SS.addLearner(pool, require("mssql"), { name: "Otieno Brian", admissionNo: "ADM/001", classId: 3, gender: "Male", yearOfStudy: 4 }, { password: () => "Pw12345678" });
  assert.deepStrictEqual(r.credentials, { username: "ADM/001", password: "Pw12345678" });
  assert.strictEqual(r.className, "Grade 4");
  const ins = pool.seen.find((x) => /INSERT INTO Students/.test(x.q));
  assert.ok(/'student', 1\)/.test(ins.q), "mustChangePassword = 1");
  assert.ok(ins.v.p !== "Pw12345678" && /^\$2[aby]\$/.test(ins.v.p), "only the hash is stored");
  assert.strictEqual(ins.v.c, "Grade 4");
});

test("setup: finish refuses while a step is missing", async () => {
  const pool = fakePool([
    [/IF OBJECT_ID\(N'school_setup'/, () => ({ recordset: [{ req: true }] })],
    [/FROM SchoolSettings/, () => ({ recordset: [{ schoolName: "Hill School", phone: "0712345678", address: "Kisumu" }] })],
    [/details_saved_at AS saved/, () => ({ recordset: [{ saved: new Date() }] })],
    [/FROM Classes/, () => ({ recordset: [{ id: 1, name: "Grade 1" }] })],
    [/FROM Subjects/, () => ({ recordset: [] })],
    [/AS teachers/, () => ({ recordset: [{ teachers: 1, learners: 0 }] })],
  ]);
  const st = await SS.status(pool);
  assert.deepStrictEqual(st.done, { details: true, classes: true, subjects: false, assessmentMode: false, teacher: true, learner: false });
  await assert.rejects(SS.finish(pool, require("mssql"), "admin"), /a subject, how exams are run \(Online, Pen and paper or Blend\), a learner/);
});

/* ---------------- registry: the sign-up password and the setup mark ---------------- */
function fakeDb() {
  const pools = { default: { cfg: { server: "s", database: "d", user: "u", password: "p", options: {}, pool: { max: 50 } }, meta: { source: "env" } } };
  return {
    pools, getPool: async (k) => ({ key: k }), hasTenant: (k) => !!pools[k], tenantConfig: (k) => (pools[k] ? pools[k].cfg : null), tenantMeta: (k) => (pools[k] ? pools[k].meta : null),
    buildConfig: () => pools.default.cfg, addTenant: (k, cfg, meta) => { pools[k] = { cfg, meta }; }, removeTenant: (k) => { delete pools[k]; }, listTenantKeys: () => Object.keys(pools),
    tenantSource: (k) => (pools[k] ? "registry" : null),
  };
}
function regSetup() {
  const calls = [];
  const miniOps = {
    provision: async () => {}, count: async () => 120, clone: async () => ({ problems: [] }), copy: async () => ({ problems: [] }), customise: async () => {}, masterAdmin: async () => {},
    starterAdmin: async (pool, key, o) => { calls.push(["starter", key, o]); return true; }, applySetup: async (pool, key, su) => calls.push(["setup", key, su]),
    markSetup: async (pool) => calls.push(["markSetup", pool.key]), drop: async () => {}, afterChange: () => {},
  };
  const reg = createRegistry({ db: fakeDb(), catalog: C.memoryCatalog(), env: { JWT_SECRET: "s1" }, log: quiet, noTimer: true, miniOps, removeDelayMs: 0 });
  return { reg, calls };
}

test("registry: a school opened online uses the owner's password hash, is marked for setup, and forgets the hash", async () => {
  const { reg, calls } = regSetup();
  await reg.start();
  const m = await reg.createMini({ parent: "default", key: "hill", name: "Hill", type: "primary", kind: "shared", setup: {}, starterHash: HASH, wait: true });
  assert.strictEqual(m.status, "ready", m.message);
  const st = calls.find((c) => c[0] === "starter");
  assert.strictEqual(st[2].hash, HASH);
  assert.strictEqual(st[2].mustChange, true);
  assert.ok(calls.some((c) => c[0] === "markSetup" && c[1] === "hill"), "the admin must fill in the school setup");
  assert.ok(!("starterHash" in (reg.miniOf("hill").setup || {})), "not kept once the admin exists");
  // a bad hash is ignored (falls back to the usual starter password)
  await reg.createMini({ parent: "default", key: "hill2", name: "Hill 2", type: "primary", kind: "shared", setup: {}, starterHash: "plain-password", wait: true });
  assert.strictEqual(calls.filter((c) => c[0] === "starter")[1][2].hash, null);
  // update 59: trial mini schools are marked too, blank or copied from the host
  await reg.setMock("default", true);
  await reg.createMini({ parent: "default", key: "trial1", name: "T", type: "primary", copyData: false, wait: true });
  await reg.createMini({ parent: "default", key: "trial2", name: "T2", type: "primary", copyData: true, wait: true });
  assert.ok(calls.some((c) => c[0] === "markSetup" && c[1] === "trial1"), "a blank trial does the setup");
  assert.ok(calls.some((c) => c[0] === "markSetup" && c[1] === "trial2"), "a copied trial does the setup");
});

test("setup (update 59): copied details do not count until the admin saves them; marking starts afresh", async () => {
  let saved = null;
  let amSaved = null;
  const settings = { schoolName: "Asumbi TTC", phone: "0712345678", address: "Homa Bay" }; // copied from the host
  const pool = fakePool([
    [/IF OBJECT_ID\(N'school_setup', N'U'\) IS NULL SELECT/, () => ({ recordset: [{ req: true }] })],
    [/details_saved_at AS saved/, () => ({ recordset: [{ saved, amSaved }] })],
    [/UPDATE school_setup SET assessment_mode_saved_at/, () => { amSaved = new Date(); return { recordset: [] }; }],
    [/UPDATE SchoolSettings SET assessmentMode/, (v) => { settings.assessmentMode = v.m; return { recordset: [], rowsAffected: [1] }; }],
    [/UPDATE school_setup SET details_saved_at/, () => { saved = new Date(); return { recordset: [] }; }],
    [/FROM SchoolSettings/, () => ({ recordset: [settings] })],
    [/FROM Classes/, () => ({ recordset: [{ id: 1, name: "Year 1" }] })],
    [/FROM Subjects/, () => ({ recordset: [{ id: 2, name: "English" }] })],
    [/AS teachers/, () => ({ recordset: [{ teachers: 40, learners: 900 }] })],
  ]);
  let st = await SS.status(pool);
  assert.strictEqual(st.done.details, false, "the host's details are shown, but must be saved");
  assert.deepStrictEqual({ ...st.done, details: true }, { details: true, classes: true, subjects: true, assessmentMode: false, teacher: true, learner: true });
  await assert.rejects(SS.finish(pool, require("mssql"), "admin"), /school details/);
  await SS.saveDetails(pool, require("mssql"), "trial2", { schoolName: "Hillside Trial School", phone: "0712 000 111", address: "Kisumu" }, 1);
  st = await SS.status(pool);
  assert.strictEqual(st.done.details, true);
  assert.strictEqual(st.complete, false, "the assessment-mode step is still missing");
  await assert.rejects(SS.finish(pool, require("mssql"), "admin"), /how exams are run/);
  await SS.saveAssessmentMode(pool, require("mssql"), "trial2", { assessmentMode: "blend" }, 1);
  st = await SS.status(pool);
  assert.strictEqual(st.done.assessmentMode, true);
  assert.strictEqual(st.complete, true);
  // older setup tables get the new column; a copied (finished) row is reset when the school is made
  assert.ok(pool.seen.some((x) => /COL_LENGTH\(N'school_setup', N'details_saved_at'\) IS NULL ALTER TABLE school_setup ADD details_saved_at/.test(x.q)));
  const p2 = fakePool([]);
  await SS.markRequired(p2);
  assert.ok(p2.seen.some((x) => /UPDATE school_setup SET required = 1, completed_at = NULL, completed_by = NULL, details_saved_at = NULL/.test(x.q)));
});

test("sign-in (update 59): trial mini school admins are sent to the setup too", () => {
  const src = require("fs").readFileSync(require("path").join(__dirname, "../routes/auth.js"), "utf8");
  assert.ok(/REG\.isMini && REG\.isMini\(tenant\)\) \{ \/\/ update 59/.test(src));
  const reg = require("fs").readFileSync(require("path").join(__dirname, "../utils/tenancy/registry.js"), "utf8");
  assert.ok(!/if \(kindOf\(m\) === "shared"\) await ops\.markSetup/.test(reg), "markSetup is no longer shared-only");
});

/* ---------------- online sign-up ---------------- */
function signupCtx() {
  const made = [];
  const minis = {};
  const used = new Set(["default", "asumbi"]);
  const room = { host1: 2, host2: 5 };
  return {
    made, minis, room,
    keyTaken: async (k) => used.has(k) || !!minis[k],
    hostRoom: (h) => room[h] || 0,
    createMini: async (a) => { made.push(a); minis[a.key] = { status: "creating" }; return a; },
    miniOf: (k) => minis[k] || null,
    perHost: () => 50,
  };
}
const SETUP = { modules: { exams: { on: true } }, pagesOff: { admin: [], student: [], teacher: [] } };
async function openStore(over = {}) {
  const store = ST.memoryStore();
  const v = SV.cleanSettings({ enabled: true, prices: { primary: 5000, senior: 8000 }, setup: SETUP, hosts: ["host1", "host2"], supportPhone: "0700000000", ...over });
  assert.ok(v.ok, v.error);
  await store.saveSettings(v.value);
  return store;
}
const FORM = { schoolName: "Hillside Academy Kisumu", type: "primary", contactName: "Mary Atieno", phone: "0712345678", password: "Hill2026x" };
const fastHash = async (p) => `H:${p.length}`;

test("sign-up: closed until Finance sets a fee, the package and a host", async () => {
  const store = ST.memoryStore();
  const ctx = signupCtx();
  const p = await SV.plans(store, ctx);
  assert.strictEqual(p.open, false);
  assert.ok(!SV.cleanSettings({ enabled: true, prices: {}, setup: SETUP, hosts: ["host1"] }).ok, "needs a fee");
  assert.ok(!SV.cleanSettings({ enabled: true, prices: { primary: 10 }, hosts: ["host1"] }).ok, "needs the package");
  assert.ok(!SV.cleanSettings({ enabled: true, prices: { primary: 10 }, setup: SETUP, hosts: [] }).ok, "needs a host");
  assert.ok(!SV.cleanSettings({ prices: { primary: -5 } }).ok);
  await assert.rejects(SV.startSignup(store, FORM, ctx, { hash: fastHash }), /not open/);
  const open = await SV.plans(await openStore(), ctx);
  assert.strictEqual(open.open, true);
  assert.deepStrictEqual(open.types.map((t) => [t.type, t.price]), [["primary", 5000], ["senior", 8000]], "only types with a fee are offered");
  ctx.room.host1 = 0; ctx.room.host2 = 0;
  assert.strictEqual((await SV.plans(await openStore(), ctx)).open, false, "no room anywhere = closed");
});

test("sign-up: keys are suggested free, taken keys and keys being opened are refused", async () => {
  const store = await openStore();
  const ctx = signupCtx();
  assert.strictEqual(SV.suggestKey("Hillside Academy, Kisumu"), "hillside_kisumu");
  assert.strictEqual(SV.suggestKey("St. Mary's School"), "st_mary_s");
  assert.deepStrictEqual(await SV.checkKey(store, { name: "Asumbi" }, ctx), { key: "asumbi2", free: true });
  assert.strictEqual((await SV.checkKey(store, { key: "asumbi" }, ctx)).free, false);
  assert.strictEqual((await SV.checkKey(store, { key: "admin" }, ctx)).free, false, "reserved");
  await SV.startSignup(store, { ...FORM, key: "hill" }, ctx, { hash: fastHash, stkPush: async () => ({ checkoutRequestId: "C1" }), callbackUrl: "https://x.co/cb" });
  assert.strictEqual((await SV.checkKey(store, { key: "hill" }, ctx)).free, false, "held while being paid for");
  await assert.rejects(SV.startSignup(store, { ...FORM, key: "hill", phone: "0722000000" }, ctx, { hash: fastHash, stkPush: async () => ({}) }), /being opened/);
});

test("sign-up: the form is checked; the fee for the type is asked with M-Pesa; a double tap sends one prompt", async () => {
  const store = await openStore();
  const ctx = signupCtx();
  const sent = [];
  const deps = { hash: fastHash, stkPush: async (t, p) => { sent.push([t, p]); return { checkoutRequestId: `C${sent.length}`, customerMessage: "Enter PIN" }; }, callbackUrl: "https://api.x.co/api/signup/hooks/stk/t" };
  await assert.rejects(SV.startSignup(store, { ...FORM, password: "short" }, ctx, deps), /8 characters/);
  await assert.rejects(SV.startSignup(store, { ...FORM, type: "ttc" }, ctx, deps), /type of school/, "a type without a fee");
  await assert.rejects(SV.startSignup(store, { ...FORM, phone: "12" }, ctx, deps), /M-Pesa number/);
  const a = await SV.startSignup(store, { ...FORM, key: "hill" }, ctx, deps);
  assert.strictEqual(a.status, "pending");
  assert.strictEqual(a.login, "admin@hill");
  assert.strictEqual(sent[0][0], "market", "Doravo's own paybill");
  assert.strictEqual(sent[0][1].amount, 5000);
  assert.strictEqual(sent[0][1].phone, "254712345678");
  assert.strictEqual(sent[0][1].accountRef, "DSU1");
  const b = await SV.startSignup(store, { ...FORM, key: "hill" }, ctx, deps);
  assert.ok(b.reused && sent.length === 1, "no second prompt within 90 s");
  const row = store._signups[0];
  assert.strictEqual(row.admin_hash, "H:9", "only the hash of the password is kept");
  assert.ok(!JSON.stringify(row).includes("Hill2026x"));
});

test("sign-up: a paid prompt makes the school once, in the host with most room, with the default package and the owner's password", async () => {
  const store = await openStore();
  const ctx = signupCtx();
  const a = await SV.startSignup(store, { ...FORM, key: "hill", motto: "Rise" }, ctx, { hash: fastHash, stkPush: async () => ({ checkoutRequestId: "CK9" }), callbackUrl: "https://x.co/c" });
  const r1 = await SV.handleStkCallback(store, { checkoutRequestId: "CK9", state: "success", receipt: "TKA1B2C3D4", amount: 5000 }, ctx);
  assert.ok(r1.ok && r1.provisioned, JSON.stringify(r1));
  const r2 = await SV.handleStkCallback(store, { checkoutRequestId: "CK9", state: "success", receipt: "TKA1B2C3D4", amount: 5000 }, ctx);
  assert.ok(r2.already, "a repeated callback changes nothing");
  assert.strictEqual(ctx.made.length, 1, "made once");
  const m = ctx.made[0];
  assert.deepStrictEqual([m.parent, m.key, m.kind, m.type, m.name, m.motto, m.starterHash], ["host2", "hill", "shared", "primary", "Hillside Academy Kisumu", "Rise", "H:9"]);
  assert.strictEqual(m.setup.modules.exams.on, true);
  let s = await SV.orderStatus(store, a.token, ctx);
  assert.strictEqual(s.status, "creating");
  ctx.minis.hill.status = "ready";
  s = await SV.orderStatus(store, a.token, ctx);
  assert.strictEqual(s.status, "ready");
  assert.strictEqual(s.login, "admin@hill");
  assert.ok(!("admin_hash" in s) && !JSON.stringify(s).includes("H:9"));
});

test("sign-up: cancelled, underpaid and no-room cases; Finance confirms a hand payment and retries", async () => {
  const store = await openStore();
  const ctx = signupCtx();
  const deps = { hash: fastHash, stkPush: async () => ({ checkoutRequestId: `X${Math.random()}` }), callbackUrl: "https://x.co/c" };
  const a = await SV.startSignup(store, { ...FORM, key: "aaa" }, ctx, deps);
  const ra = store._signups.find((x) => x.token === a.token);
  await SV.handleStkCallback(store, { checkoutRequestId: ra.checkout_request_id, state: "cancelled", resultDesc: "Request cancelled by user" }, ctx);
  assert.strictEqual((await SV.orderStatus(store, a.token, ctx)).status, "cancelled");
  const b = await SV.startSignup(store, { ...FORM, key: "bbb", phone: "0722111222" }, ctx, deps);
  const rb = store._signups.find((x) => x.token === b.token);
  const u = await SV.handleStkCallback(store, { checkoutRequestId: rb.checkout_request_id, state: "success", receipt: "TKB1B2C3D4", amount: 100 }, ctx);
  assert.strictEqual(u.reason, "underpaid");
  assert.strictEqual(ctx.made.length, 0);
  // no room: paid but waiting, then Finance adds room and the minute job makes it
  const c = await SV.startSignup(store, { ...FORM, key: "ccc", phone: "0733111222" }, ctx, { ...deps, stkPush: null });
  assert.ok(c.manual, "no M-Pesa prompt: pay by hand");
  ctx.room.host1 = 0; ctx.room.host2 = 0; // the hosts filled up before Finance confirmed
  const rc = store._signups.find((x) => x.token === c.token);
  await assert.rejects(SV.confirmSignup(store, rc.id, "bad", "fin", ctx), /M-Pesa code/);
  const conf = await SV.confirmSignup(store, rc.id, "tkc1b2c3d4", "fin", ctx);
  assert.strictEqual(conf.status, "paid");
  assert.ok(/Waiting for room/.test(conf.note));
  assert.strictEqual(ctx.made.length, 0);
  ctx.room.host1 = 3;
  const rec = await SV.reconcile(store, ctx, null);
  assert.strictEqual(rec.made, 1);
  assert.strictEqual(ctx.made[0].parent, "host1");
  await assert.rejects(SV.confirmSignup(store, rc.id, "TKC1B2C3D4", "fin", ctx), /already paid/);
  const d = await SV.startSignup(store, { ...FORM, key: "ddd", phone: "0744111222" }, ctx, { ...deps, stkPush: null });
  await assert.rejects(SV.confirmSignup(store, store._signups.find((x) => x.token === d.token).id, "TKC1B2C3D4", "fin", ctx), /used for another/, "a receipt pays once");
});

test("sign-up: the desk shows counts and room; the hash never leaves the server", async () => {
  const store = await openStore();
  const ctx = signupCtx();
  await SV.startSignup(store, { ...FORM, key: "hill" }, ctx, { hash: fastHash, stkPush: null });
  const o = await SV.deskOverview(store, ctx);
  assert.strictEqual(o.counts.pending, 1);
  assert.deepStrictEqual(o.hosts, [{ key: "host1", room: 2 }, { key: "host2", room: 5 }]);
  assert.ok(!JSON.stringify(o).includes("H:9"), "admin_hash is not in the desk answer");
});

test("feature requests: one open request per thing; approve switches it on; answered once", async () => {
  const store = ST.memoryStore();
  await assert.rejects(SV.requestFeature(store, { tenant: "hill", body: {} }), /which feature/);
  const a = await SV.requestFeature(store, { tenant: "hill", schoolName: "Hill", user: "admin", body: { module: "lms", note: "We need online lessons" } });
  const b = await SV.requestFeature(store, { tenant: "hill", user: "admin", body: { module: "lms" } });
  assert.ok(b.already && b.id === a.id);
  const switched = [];
  const out = await SV.decideRequest(store, a.id, { decision: "approve", note: "On for a term", by: "fin" }, { enable: async (t, item) => { switched.push([t, item.module]); return { module: item.module, pages: [] }; } });
  assert.deepStrictEqual(switched, [["hill", "lms"]]);
  assert.strictEqual(out.request.status, "done");
  await assert.rejects(SV.decideRequest(store, a.id, { decision: "decline" }, {}), /answered already/);
  const c = await SV.requestFeature(store, { tenant: "hill", body: { module: "lms" } });
  assert.ok(!c.already, "a new request after the old one was answered");
});

test("routes: public plans + start, the hook token, Finance-only desk; wired in server.js and the finance allow-list", async () => {
  const store = await openStore();
  const ctx = signupCtx();
  const protect = (req, res, next) => { const r = req.headers["x-role"]; if (!r) return res.status(401).json({}); req.user = { role: r, username: "u" }; req.tenant = "hill"; next(); };
  const financeOnly = (req, res, next) => (req.user.role === "finance" ? next() : res.status(403).json({ message: "Finance only" }));
  const mpesa = { isConfigured: () => true, stkPush: async () => ({ checkoutRequestId: "R1" }), stkQuery: async () => null, parseStkCallback: (b) => b };
  const app = express();
  app.use(express.json());
  app.use("/api/signup", require("../routes/signup")({ store, ctx, protect, financeOnly, mpesa, callbackUrl: () => "https://x.co/cb", enable: async () => ({}) }));
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}/api/signup`;
  const j = async (method, url, body, role) => { const r = await fetch(base + url, { method, headers: { "content-type": "application/json", ...(role ? { "x-role": role } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() }; };
  try {
    assert.strictEqual((await j("GET", "/plans")).body.open, true);
    const s = await j("POST", "/start", { ...FORM, key: "hill" });
    assert.strictEqual(s.status, 201, JSON.stringify(s.body));
    assert.strictEqual((await j("GET", `/order/${s.body.token}`)).body.status, "pending");
    assert.strictEqual((await j("GET", "/order/nope")).status, 404);
    assert.strictEqual((await j("GET", "/desk")).status, 401);
    assert.strictEqual((await j("GET", "/desk", null, "admin")).status, 403);
    assert.strictEqual((await j("GET", "/desk", null, "finance")).status, 200);
    assert.strictEqual((await j("PUT", "/desk/settings", { hosts: ["nope"] }, "finance")).status, 400);
    assert.strictEqual((await j("POST", "/requests", { module: "lms" }, "teacher")).status, 403, "only the school admin asks");
    assert.strictEqual((await j("POST", "/requests", { module: "lms" }, "admin")).status, 201);
    const list = await j("GET", "/desk/requests?status=open", null, "finance");
    assert.strictEqual(list.body.requests[0].tenant, "hill");
  } finally { srv.close(); }
  const server = read("server.js");
  assert.ok(server.indexOf('app.use("/api/signup/hooks"') < server.indexOf("const defaultJson = express.json"), "hook before the body parser");
  assert.ok(/app\.use\("\/api\/signup", require\("\.\/routes\/signup"\)\(\)\)/.test(server));
  assert.ok(/app\.use\("\/api\/school-setup", require\("\.\/routes\/schoolSetup"\)\(\)\)/.test(server));
  assert.ok(read("utils/financeScope.js").includes('"/api/signup/desk"'));
  const { verifyHookToken } = require("../services/studentFees/util");
  const url = (() => { try { return require("../routes/signupHooks").signupHookUrl(); } catch { return ""; } })();
  if (url) assert.ok(verifyHookToken("market", "signup-stk", url.split("/").pop()));
});

test("auth: only an admin of a shared or trial mini school is asked for the setup (other schools: no extra query)", () => {
  const src = read("routes/auth.js");
  assert.ok(/role === "admin" && source === "Users" && REG\.isMini && REG\.isMini\(tenant\)/.test(src));
  assert.ok((src.match(/setupRequired,/g) || []).length >= 2, "in the login and the password-change answers");
});
