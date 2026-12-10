/* update 60: "Create a demo school" on the landing page -> /start-school?demo=1. A demo school is a shared school
   like one opened online, but any school type, the demo fee Finance set (0 = free, no M-Pesa), one demo per phone
   number, and it is suspended when its days are over (Finance can keep it or add days). */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u60DemoSchools.test.js");
const fs = require("fs");
const path = require("path");
const express = require("express");
const SV = require("../utils/signup/service");
const ST = require("../utils/signup/store");
const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
const readFe = (f) => fs.readFileSync(path.join(__dirname, "..", "..", "frontend", f), "utf8");
const DAY = 86400000;

function demoCtx() {
  const made = [];
  const minis = {};
  const status = [];
  return {
    made, minis, status,
    keyTaken: async (k) => k === "default" || !!minis[k],
    hostRoom: (h) => ({ host1: 3 })[h] || 0,
    createMini: async (a) => { made.push(a); minis[a.key] = { status: "creating" }; return a; },
    miniOf: (k) => minis[k] || null,
    perHost: () => 50,
    setMiniStatus: async (k, st, opts) => {
      status.push([k, st, opts ? opts.note : undefined]);
      if (st === "suspended") { if (minis[k].status !== "ready") throw new Error("Only a ready school can be suspended."); minis[k].status = "suspended"; }
      else if (st === "locked") { if (!["ready", "suspended"].includes(minis[k].status)) throw new Error("Only a ready school can be locked."); minis[k].status = "locked"; } // update 62
      else { if (!["suspended", "locked"].includes(minis[k].status)) throw new Error("It is not suspended."); minis[k].status = "ready"; }
    },
  };
}
const SETUP = { modules: { exams: { on: true } }, pagesOff: { admin: [], student: [], teacher: [] } };
async function store(over = {}) {
  const st = ST.memoryStore();
  const v = SV.cleanSettings({ enabled: false, prices: {}, setup: SETUP, hosts: ["host1"], supportPhone: "0700111222", demo: { enabled: true, fee: 0, days: 7 }, ...over });
  assert.ok(v.ok, v.error);
  await st.saveSettings(v.value);
  return st;
}
const FORM = { schoolName: "Lakeview Junior School", type: "ttc", contactName: "Mary Atieno", phone: "0712345678", password: "Lake2026x", demo: true };
const fastHash = async (p) => `H:${p.length}`;
/* update 62: a free demo waits for Finance's approval first */
async function startFree(st, form, ctx, deps, now) {
  const a = await SV.startSignup(st, form, ctx, deps, now);
  assert.strictEqual(a.status, "approval");
  const id = st._signups.find((r) => r.token === a.token).id;
  await SV.approveDemo(st, id, { by: "fin" }, ctx, now);
  return a;
}

test("settings: demo schools are off by default; fee 0-100,000 and 1-60 days; they need the package and a host", async () => {
  const m = SV.mergeSettings({});
  assert.deepStrictEqual(m.demo, { enabled: false, fee: 0, days: 7 });
  assert.ok(!SV.cleanSettings({ demo: { enabled: true, fee: -1 } }).ok);
  assert.ok(!SV.cleanSettings({ demo: { enabled: true, days: 0 } }).ok);
  assert.ok(!SV.cleanSettings({ demo: { enabled: true, days: 61 } }).ok);
  assert.ok(!SV.cleanSettings({ demo: { enabled: true }, hosts: ["host1"] }).ok, "needs the default package");
  assert.ok(!SV.cleanSettings({ demo: { enabled: true }, setup: SETUP, hosts: [] }).ok, "needs a host");
  const ok = SV.cleanSettings({ demo: { enabled: true, fee: "", days: "" }, setup: SETUP, hosts: ["host1"] });
  assert.ok(ok.ok, ok.error);
  assert.deepStrictEqual(ok.value.demo, { enabled: true, fee: 0, days: 7 }, "empty = free, 7 days");
  const kept = SV.cleanSettings({ supportPhone: "07" }, { demo: { enabled: true, fee: 50, days: 14 }, setup: SETUP, hosts: ["host1"] });
  assert.deepStrictEqual(kept.value.demo, { enabled: true, fee: 50, days: 14 }, "saving other settings keeps the demo settings");
});

test("plans: demo is open on its own (paid sign-up can stay closed) and offers every school type at the demo fee", async () => {
  const st = await store();
  const ctx = demoCtx();
  const p = await SV.plans(st, ctx);
  assert.strictEqual(p.open, false, "paid sign-up still closed");
  assert.strictEqual(p.demo.open, true);
  assert.strictEqual(p.demo.days, 7);
  assert.ok(p.demo.types.length >= 5 && p.demo.types.every((t) => t.price === 0));
  assert.ok(p.demo.types.some((t) => t.type === "ttc"));
  await assert.rejects(SV.startSignup(st, { ...FORM, demo: false }, ctx, { hash: fastHash }), /not open/, "the paid form is still closed");
  const off = await store({ demo: { enabled: false } });
  assert.strictEqual((await SV.plans(off, ctx)).demo.open, false);
  await assert.rejects(SV.startSignup(off, FORM, ctx, { hash: fastHash }), /Demo schools are not open/);
});

test("free demo: no M-Pesa, made once Finance approves it, ends after the days set; one demo per phone", async () => {
  const st = await store();
  const ctx = demoCtx();
  const now = Date.UTC(2026, 11, 1, 9, 0, 0);
  let pushed = 0;
  const deps = { hash: fastHash, stkPush: async () => { pushed += 1; return {}; }, callbackUrl: "https://x.co/cb" };
  const a = await SV.startSignup(st, { ...FORM, key: "lakeview" }, ctx, deps, now - 3600000);
  assert.strictEqual(a.status, "approval", "update 62: waits for Finance");
  assert.strictEqual(ctx.made.length, 0, "not made before approval");
  await SV.approveDemo(st, 1, { by: "fin" }, ctx, now);
  assert.strictEqual(pushed, 0, "no M-Pesa prompt for a free demo");
  assert.strictEqual(a.demo, true);
  assert.strictEqual(a.days, 7);
  assert.strictEqual(a.login, "admin@lakeview");
  assert.strictEqual(ctx.made.length, 1);
  const m = ctx.made[0];
  assert.deepStrictEqual([m.parent, m.key, m.kind, m.type, m.starterHash], ["host1", "lakeview", "shared", "ttc", "H:9"]);
  assert.strictEqual(m.setup.modules.exams.on, true, "the default package");
  const row = st._signups[0];
  assert.ok(row.demo && row.amount === 0 && row.confirmed_by === "free demo" && row.approved_by === "fin");
  assert.strictEqual(new Date(row.expires_at).getTime(), now + 7 * DAY, "the days start at approval");
  ctx.minis.lakeview.status = "ready";
  const o = await SV.orderStatus(st, a.token, ctx, {}, now + 1000);
  assert.strictEqual(o.status, "ready");
  assert.ok(o.demo && o.expiresAt === new Date(now + 7 * DAY).toISOString() && !o.ended);
  await assert.rejects(SV.startSignup(st, { ...FORM, schoolName: "Another Demo School", key: "another" }, ctx, deps, now + 5000), /already opened a demo school \(Lakeview Junior School, sign in as admin@lakeview\)/);
  const other = await SV.startSignup(st, { ...FORM, schoolName: "Another Demo School", key: "another", phone: "0722000111" }, ctx, deps, now + 6000);
  assert.strictEqual(other.status, "approval", "a different phone can ask for one");
});

test("paid demo: the demo fee is asked with M-Pesa (Doravo demo), then made like any sign-up", async () => {
  const st = await store({ demo: { enabled: true, fee: 200, days: 7 } });
  const ctx = demoCtx();
  const sent = [];
  const a = await SV.startSignup(st, { ...FORM, key: "lake" }, ctx, { hash: fastHash, stkPush: async (t, p) => { sent.push(p); return { checkoutRequestId: "D1" }; }, callbackUrl: "https://x.co/cb" });
  assert.strictEqual(a.status, "pending");
  assert.deepStrictEqual([sent[0].amount, sent[0].description], [200, "Doravo demo"]);
  assert.strictEqual(ctx.made.length, 0, "not made before the money arrives");
  const r = await SV.handleStkCallback(st, { checkoutRequestId: "D1", state: "success", receipt: "TKD1B2C3D4", amount: 200 }, ctx);
  assert.ok(r.provisioned);
  assert.ok(st._signups[0].expires_at, "the days start when it is made");
});

test("ending: the reconcile job locks a demo whose days are over, with a note; once", async () => {
  const st = await store();
  const ctx = demoCtx();
  const now = Date.UTC(2026, 11, 1, 9, 0, 0);
  await startFree(st, { ...FORM, key: "lakeview" }, ctx, { hash: fastHash }, now);
  await SV.reconcile(st, ctx, null, now + 2000); // creating -> ready (follows the registry)
  ctx.minis.lakeview.status = "ready";
  let r = await SV.reconcile(st, ctx, null, now + 3000);
  assert.strictEqual(r.ended, 0, "not before the days are over");
  r = await SV.reconcile(st, ctx, null, now + 7 * DAY + 60000);
  assert.strictEqual(r.ended, 1);
  assert.strictEqual(ctx.minis.lakeview.status, "locked", "update 62: locked, its admin can still decide");
  const [k, s, note] = ctx.status[0];
  assert.deepStrictEqual([k, s], ["lakeview", "locked"]);
  assert.ok(/ended on 8 December 2026\. The school admin can sign in to make it a real school or delete it\. Help: Doravo on 0700111222\./.test(note), note);
  r = await SV.reconcile(st, ctx, null, now + 8 * DAY);
  assert.strictEqual(r.ended, 0, "only once");
  const view = (await SV.deskOverview(st, ctx)).signups[0];
  assert.ok(view.demo && view.endedAt && view.expiresAt);
  assert.strictEqual((await SV.orderStatus(st, st._signups[0].token, ctx, {}, now + 8 * DAY)).ended, true);
});

test("Finance: add days (turns it back on), keep it (a regular school from now); not for paid schools", async () => {
  const st = await store();
  const ctx = demoCtx();
  const now = Date.UTC(2026, 11, 1, 9, 0, 0);
  await startFree(st, { ...FORM, key: "lakeview" }, ctx, { hash: fastHash }, now);
  ctx.minis.lakeview.status = "ready";
  await SV.reconcile(st, ctx, null, now + 1000);
  await SV.reconcile(st, ctx, null, now + 7 * DAY + 1000);
  assert.strictEqual(ctx.minis.lakeview.status, "locked");
  await assert.rejects(SV.demoAction(st, 1, { action: "x" }, ctx), /keep or extend/);
  const later = now + 9 * DAY;
  const ext = await SV.demoAction(st, 1, { action: "extend", days: 5 }, ctx, later);
  assert.strictEqual(ctx.minis.lakeview.status, "ready", "back on");
  assert.strictEqual(ext.expiresAt, new Date(later + 5 * DAY).toISOString(), "counted from today when it had ended");
  assert.strictEqual(ext.endedAt, null);
  const ext2 = await SV.demoAction(st, 1, { action: "extend" }, ctx, later);
  assert.strictEqual(ext2.expiresAt, new Date(later + 12 * DAY).toISOString(), "added to the end date while running; default = the demo days");
  const kept = await SV.demoAction(st, 1, { action: "keep" }, ctx, later);
  assert.ok(!kept.demo && !kept.expiresAt);
  assert.strictEqual((await SV.reconcile(st, ctx, null, later + 60 * DAY)).ended, 0, "a kept school never ends");
  await assert.rejects(SV.demoAction(st, 1, { action: "keep" }, ctx), /not a demo/);
  assert.strictEqual(st._signups[0].outcome, "converted", "update 62: kept = converted");
});

test("the demo school's admin sees when it ends; other schools see nothing", async () => {
  const st = await store();
  const ctx = demoCtx();
  const now = Date.UTC(2026, 11, 1, 9, 0, 0);
  await startFree(st, { ...FORM, key: "lakeview" }, ctx, { hash: fastHash }, now);
  assert.deepStrictEqual(await SV.demoInfo(st, "lakeview"), { demo: false }, "not ready yet");
  ctx.minis.lakeview.status = "ready";
  await SV.reconcile(st, ctx, null, now + 1000);
  const info = await SV.demoInfo(st, "LakeView");
  assert.deepStrictEqual([info.demo, info.endsAt, info.supportPhone, info.ended], [true, new Date(now + 7 * DAY).toISOString(), "0700111222", false]);
  assert.deepStrictEqual(await SV.demoInfo(st, "asumbi"), { demo: false });
});

test("routes: demo start is public; /demo/mine for the school admin; Finance-only demo actions", async () => {
  const st = await store();
  const ctx = demoCtx();
  const protect = (req, res, next) => { const r = req.headers["x-role"]; if (!r) return res.status(401).json({}); req.user = { role: r, username: "u" }; req.tenant = "lakeview"; next(); };
  const financeOnly = (req, res, next) => (req.user.role === "finance" ? next() : res.status(403).json({ message: "Finance only" }));
  const mpesa = { isConfigured: () => true, stkPush: async () => ({ checkoutRequestId: "R1" }), stkQuery: async () => null };
  const app = express();
  app.use(express.json());
  app.use("/api/signup", require("../routes/signup")({ store: st, ctx, protect, financeOnly, mpesa, callbackUrl: () => "https://x.co/cb", enable: async () => ({}) }));
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}/api/signup`;
  const j = async (method, url, body, role) => { const r = await fetch(base + url, { method, headers: { "content-type": "application/json", ...(role ? { "x-role": role } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() }; };
  try {
    const p = await j("GET", "/plans");
    assert.ok(p.body.demo.open && p.body.demo.days === 7);
    const s = await j("POST", "/start", { ...FORM, key: "lakeview" });
    assert.strictEqual(s.status, 201, JSON.stringify(s.body));
    assert.strictEqual((await j("POST", "/desk/signups/1/approve", {}, "admin")).status, 403, "update 62: only Finance approves");
    assert.strictEqual((await j("POST", "/desk/signups/1/approve", {}, "finance")).status, 200);
    ctx.minis.lakeview.status = "ready";
    assert.strictEqual((await j("GET", `/order/${s.body.token}`)).body.status, "ready");
    assert.strictEqual((await j("GET", "/demo/mine")).status, 401);
    assert.strictEqual((await j("GET", "/demo/mine", null, "teacher")).status, 403);
    assert.strictEqual((await j("GET", "/demo/mine", null, "admin")).body.demo, true);
    assert.strictEqual((await j("POST", "/desk/signups/1/demo", { action: "extend" }, "admin")).status, 403);
    const e = await j("POST", "/desk/signups/1/demo", { action: "extend", days: 3 }, "finance");
    assert.strictEqual(e.status, 200, JSON.stringify(e.body));
    assert.ok(/now ends on/.test(e.body.message));
    const put = await j("PUT", "/desk/settings", { demo: { enabled: true, fee: 0, days: 99 } }, "finance");
    assert.strictEqual(put.status, 400);
  } finally { srv.close(); }
});

test("wiring: storage columns, registry note, sign-in message, landing buttons and the demo form", () => {
  const store = read("utils/signup/store.js");
  for (const c of ["demo", "expires_at", "ended_at"]) assert.ok(store.includes(`COL_LENGTH(N'pf_signups', N'${c}') IS NULL ALTER TABLE pf_signups ADD ${c}`), c);
  assert.ok(!/FROM sys\.indexes WHERE name/.test(store));
  const reg = read("utils/tenancy/registry.js");
  assert.ok(/async function setMiniStatus\(key, status, opts = \{\}\)/.test(reg) && reg.includes("suspendNote,"));
  assert.ok(read("server.js").includes("tenantRegistry.suspendNote(tenant)"));
  const auth = read("routes/auth.js");
  assert.ok(/REG\.isSuspended\(wantedTenant\)[\s\S]{0,200}REG\.suspendNote/.test(auth), "admin@<key> of an ended demo is told why");
  assert.ok(read("routes/signup.js").includes("setMiniStatus: (k, status, opts) => reg().setMiniStatus(k, status, opts)"));
  const chrome = readFe("src/components/LandingChrome.jsx");
  assert.ok(/to="\/start-school\?demo=1"[^>]*>[^<]*<?[^]*?Create a demo school/.test(chrome), "header button");
  const landing = readFe("src/pages/Landing.jsx");
  assert.ok(landing.includes('to="/start-school?demo=1"') && landing.includes("Create a demo school"), "hero button");
  const start = readFe("src/pages/StartSchool.jsx");
  assert.ok(start.includes('get("demo")') && start.includes("demo: true"), "the form sends demo");
});
