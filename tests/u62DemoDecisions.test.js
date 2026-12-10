/* update 62: a FREE demo waits for Doravo Finance's approval (SMS to Doravo, SMS answer to the requester,
   WhatsApp from the order page). When its days are over the school is LOCKED (its admin can still sign in, only
   to decide): make it a real school (pay the balance with M-Pesa, or Finance records a bank payment / agreed
   price) or delete it (a paid demo gets half its fee back: Finance > Refunds due, paid by hand). Nothing is
   deleted by itself. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u62DemoDecisions.test.js");
const fs = require("fs");
const path = require("path");
const express = require("express");
const SV = require("../utils/signup/service");
const ST = require("../utils/signup/store");
const C = require("../utils/tenancy/catalog");
const { createRegistry } = require("../utils/tenancy/registry");
const { platformSms } = require("../utils/signup/sms");
const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
const readFe = (f) => fs.readFileSync(path.join(__dirname, "..", "..", "frontend", f), "utf8");
const DAY = 86400000;
const NOW = Date.UTC(2026, 11, 1, 9, 0, 0);

function demoCtx() {
  const made = [];
  const minis = {};
  const texts = [];
  const removed = [];
  return {
    made, minis, texts, removed,
    keyTaken: async (k) => k === "default" || !!minis[k],
    hostRoom: (h) => ({ host1: 5 })[h] || 0,
    createMini: async (a) => { made.push(a); minis[a.key] = { status: "creating" }; return a; },
    miniOf: (k) => minis[k] || null,
    perHost: () => 50,
    setMiniStatus: async (k, st) => {
      if (st === "locked") { if (!["ready", "suspended"].includes(minis[k].status)) throw new Error("Only a ready school can be locked."); minis[k].status = "locked"; }
      else if (st === "suspended") { minis[k].status = "suspended"; }
      else { if (!["suspended", "locked"].includes(minis[k].status)) throw new Error("It is not suspended."); minis[k].status = "ready"; }
    },
    removeMini: async (k, o) => { removed.push([k, o]); delete minis[k]; return { removed: k }; },
    sms: { configured: true, send: async (to, message) => { texts.push({ to, message }); return { ok: true }; } },
  };
}
const SETUP = { modules: { exams: { on: true } }, pagesOff: { admin: [], student: [], teacher: [] } };
async function store(over = {}) {
  const st = ST.memoryStore();
  const v = SV.cleanSettings({ enabled: false, prices: { ttc: 30000, primary: 15000 }, setup: SETUP, hosts: ["host1"], supportPhone: "0700111222",
    manualPay: "Pay to paybill 123456.", demo: { enabled: true, fee: 0, days: 7 }, ...over });
  assert.ok(v.ok, v.error);
  await st.saveSettings(v.value);
  return st;
}
const FORM = { schoolName: "Lakeview Junior School", type: "ttc", contactName: "Mary Atieno", phone: "0712345678", password: "Lake2026x", demo: true, key: "lakeview" };
const fastHash = async (p) => `H:${p.length}`;

/* a ready demo school (free: approved; paid: M-Pesa callback) */
async function readyDemo(st, ctx, { paid = 0 } = {}) {
  if (paid) {
    await SV.startSignup(st, FORM, ctx, { hash: fastHash, stkPush: async () => ({ checkoutRequestId: "D1" }), callbackUrl: "https://x.co/cb" }, NOW);
    await SV.handleStkCallback(st, { checkoutRequestId: "D1", state: "success", receipt: "TKD1B2C3D4", amount: paid }, ctx);
  } else {
    await SV.startSignup(st, FORM, ctx, { hash: fastHash }, NOW);
    await SV.approveDemo(st, 1, { by: "fin" }, ctx, NOW);
  }
  ctx.minis.lakeview.status = "ready";
  await SV.reconcile(st, ctx, null, NOW + 1000);
  assert.strictEqual(st._signups[0].status, "ready");
  if (paid) await st.updateSignup(1, { expires_at: new Date(NOW + 7 * DAY) }); // the callback used the real clock
}

test("free demo: waits for approval, keeps its key, Doravo gets an SMS; the order page says so", async () => {
  const st = await store();
  const ctx = demoCtx();
  const a = await SV.startSignup(st, FORM, ctx, { hash: fastHash }, NOW);
  assert.strictEqual(a.status, "approval");
  assert.strictEqual(a.supportPhone, "0700111222");
  assert.ok(/Doravo will approve your demo school soon\. You will get an SMS on 0712345678\./.test(a.message), a.message);
  assert.strictEqual(ctx.made.length, 0, "nothing made yet");
  assert.strictEqual(ctx.texts.length, 1);
  assert.strictEqual(ctx.texts[0].to, "0700111222", "SMS to Doravo's support phone");
  assert.ok(/new demo school request DSU1: Lakeview Junior School \(.+\), Mary Atieno 0712345678\. Approve or decline it in Finance > Online sign-up > Approvals\./.test(ctx.texts[0].message), ctx.texts[0].message);
  const k = await SV.checkKey(st, { key: "lakeview" }, ctx);
  assert.strictEqual(k.free, false, "the key stays reserved while waiting");
  const o = await SV.orderStatus(st, a.token, ctx, {}, NOW + 60 * 60000);
  assert.deepStrictEqual([o.status, o.step, o.supportPhone, o.phone], ["approval", "Waiting for Doravo to approve your demo school", "0700111222", "0712345678"]);
  assert.strictEqual(ctx.made.length, 0, "the order page does not make it");
  await SV.reconcile(st, ctx, null, NOW + 2 * DAY);
  assert.strictEqual(ctx.made.length, 0, "nor does the reconcile job");
  await assert.rejects(SV.startSignup(st, { ...FORM, schoolName: "Lakeview Two", key: "lake2" }, ctx, { hash: fastHash }, NOW + 5000), /already asked for a demo school \(Lakeview Junior School\)\. Doravo will answer by SMS soon, or call 0700111222/);
  const d = await SV.deskOverview(st, ctx);
  assert.strictEqual(d.counts.approvals, 1);
  assert.strictEqual(d.smsReady, true);
  assert.deepStrictEqual(await SV.deskAlerts(st), { approvals: 1, decisions: 0, refunds: 0, openRequests: 0, total: 1 });
});

test("approve: made now, days start at approval, the requester gets the login by SMS; answered once", async () => {
  const st = await store();
  const ctx = demoCtx();
  await SV.startSignup(st, FORM, ctx, { hash: fastHash }, NOW);
  ctx.texts.length = 0;
  const later = NOW + 3 * 3600000;
  const out = await SV.approveDemo(st, 1, { by: "fin@doravo" }, ctx, later);
  assert.ok(out.made && out.sms);
  assert.strictEqual(ctx.made.length, 1);
  assert.deepStrictEqual([ctx.made[0].key, ctx.made[0].kind, ctx.made[0].starterHash], ["lakeview", "shared", "H:9"]);
  const row = st._signups[0];
  assert.deepStrictEqual([row.status, row.approved_by, row.confirmed_by, row.paid_amount], ["creating", "fin@doravo", "free demo", 0]);
  assert.strictEqual(new Date(row.expires_at).getTime(), later + 7 * DAY);
  assert.strictEqual(ctx.texts[0].to, row.phone);
  assert.ok(/your demo school Lakeview Junior School is approved\. Sign in at www\.doravocore\.co\.ke as admin@lakeview with the password you chose\. It is free for 7 days\./.test(ctx.texts[0].message), ctx.texts[0].message);
  await assert.rejects(SV.approveDemo(st, 1, {}, ctx), /answered already/);
  await assert.rejects(SV.declineDemo(st, 1, {}, ctx), /answered already/);
});

test("decline: the requester gets the reason by SMS; that phone may ask again", async () => {
  const st = await store();
  const ctx = demoCtx();
  await SV.startSignup(st, FORM, ctx, { hash: fastHash }, NOW);
  ctx.texts.length = 0;
  const out = await SV.declineDemo(st, 1, { note: "Use your school's official number.", by: "fin" }, ctx);
  assert.strictEqual(out.signup.status, "declined");
  assert.ok(/request for Lakeview Junior School was not approved\. Use your school's official number\. Questions: 0700111222\./.test(ctx.texts[0].message), ctx.texts[0].message);
  const o = await SV.orderStatus(st, st._signups[0].token, ctx, {});
  assert.strictEqual(o.step, "Your demo request was not approved");
  assert.strictEqual(o.note, "Use your school's official number.");
  assert.strictEqual(ctx.made.length, 0);
  const again = await SV.startSignup(st, { ...FORM, key: "lakeview2" }, ctx, { hash: fastHash }, NOW + 60000);
  assert.strictEqual(again.status, "approval");
});

test("paid demo: still made at once after M-Pesa (no approval)", async () => {
  const st = await store({ demo: { enabled: true, fee: 500, days: 7 } });
  const ctx = demoCtx();
  await readyDemo(st, ctx, { paid: 500 });
  assert.strictEqual(ctx.made.length, 1);
  assert.strictEqual(st._signups[0].approved_by, undefined);
});

test("no SMS account: nothing breaks, the reason is kept for Finance", async () => {
  const st = await store();
  const ctx = { ...demoCtx(), sms: platformSms({}) };
  assert.strictEqual(ctx.sms.configured, false);
  const a = await SV.startSignup(st, FORM, ctx, { hash: fastHash }, NOW);
  assert.strictEqual(a.status, "approval");
  assert.ok(/SMS to Doravo not sent: Doravo SMS is not set up/.test(st._signups[0].sms_note), st._signups[0].sms_note);
  const d = await SV.deskOverview(st, ctx);
  assert.strictEqual(d.smsReady, false);
  assert.ok(/not set up/.test(d.signups[0].smsNote));
});

test("Doravo SMS: sends with Doravo's own Africa's Talking account", async () => {
  const sent = [];
  const channels = { normalizePhone: (p) => (p ? `+254${String(p).slice(-9)}` : null), atSendRaw: async (o) => { sent.push(o); return { ok: true }; } };
  const s = platformSms({ DORAVO_SMS_USERNAME: "doravo", DORAVO_SMS_API_KEY: "k1", DORAVO_SMS_SENDER: "DORAVO", DORAVO_SMS_SANDBOX: "1" }, { channels });
  assert.ok(s.configured);
  assert.deepStrictEqual(await s.send("0712345678", "hi"), { ok: true });
  assert.deepStrictEqual(sent[0].cfg, { atUsername: "doravo", atApiKey: "k1", atSenderId: "DORAVO", atSandbox: true });
  assert.strictEqual(sent[0].to, "+254712345678");
  assert.deepStrictEqual(await s.send("", "x"), { ok: false, reason: "no phone number" });
  const bad = platformSms({ DORAVO_SMS_USERNAME: "d", DORAVO_SMS_API_KEY: "k" }, { channels: { ...channels, atSendRaw: async () => { throw new Error("down"); } } });
  assert.deepStrictEqual(await bad.send("0712345678", "x"), { ok: false, reason: "down" });
  assert.ok(read("services/notificationChannels.js").includes("atSendRaw, // update 62"));
});

test("end of the days: LOCKED (not deleted), SMS to the school, Finance sees it under Decisions until someone decides", async () => {
  const st = await store();
  const ctx = demoCtx();
  await readyDemo(st, ctx);
  ctx.texts.length = 0;
  const r = await SV.reconcile(st, ctx, null, NOW + 8 * DAY);
  assert.strictEqual(r.ended, 1);
  assert.strictEqual(ctx.minis.lakeview.status, "locked");
  assert.ok(/free days of your demo school Lakeview Junior School are over\. Sign in as admin@lakeview at www\.doravocore\.co\.ke to make it a real school or delete it\./.test(ctx.texts[0].message), ctx.texts[0].message);
  for (let d = 9; d < 40; d += 10) await SV.reconcile(st, ctx, null, NOW + d * DAY);
  assert.strictEqual(ctx.removed.length, 0, "never deleted by itself");
  const desk = await SV.deskOverview(st, ctx);
  assert.strictEqual(desk.counts.decisions, 1, "still waiting for a decision");
  assert.strictEqual((await SV.deskAlerts(st)).decisions, 1);
  const v = desk.signups[0];
  assert.deepStrictEqual([v.decide, v.price, v.balance, v.refundIfDeleted], [true, 30000, 30000, 0]);
  const info = await SV.demoInfo(st, "lakeview");
  assert.deepStrictEqual([info.demo, info.ended, info.price, info.paid, info.balance, info.refund, info.priceSet], [true, true, 30000, 0, 30000, 0, true]);
});

test("demos paused before update 62 (suspended) are locked once so their admin can decide", async () => {
  const st = await store();
  const ctx = demoCtx();
  await readyDemo(st, ctx);
  await st.updateSignup(1, { ended_at: new Date(NOW), expires_at: new Date(NOW) });
  ctx.minis.lakeview.status = "suspended";
  const ctx2 = { ...ctx, _relocked: false }; // a fresh server start
  await SV.reconcile(st, ctx2, null, NOW + DAY);
  assert.strictEqual(ctx.minis.lakeview.status, "locked");
});

test("convert (admin): M-Pesa for the price minus the demo fee; the callback makes it permanent and unlocks it", async () => {
  const st = await store({ demo: { enabled: true, fee: 1000, days: 7 } });
  const ctx = demoCtx();
  await readyDemo(st, ctx, { paid: 1000 });
  await SV.reconcile(st, ctx, null, NOW + 8 * DAY);
  assert.strictEqual(ctx.minis.lakeview.status, "locked");
  const info = await SV.demoInfo(st, "lakeview");
  assert.deepStrictEqual([info.price, info.paid, info.balance, info.refund], [30000, 1000, 29000, 500]);
  const pushes = [];
  const deps = { stkPush: async (t, p) => { pushes.push([t, p]); return { checkoutRequestId: "CV1" }; }, callbackUrl: "https://x.co/cb" };
  const out = await SV.startConvert(st, "lakeview", { phone: "0722000111" }, ctx, deps, NOW + 9 * DAY);
  assert.deepStrictEqual([out.status, out.amount], ["pending", 29000]);
  assert.deepStrictEqual(pushes[0], ["market", { phone: "254722000111", amount: 29000, accountRef: "DSU1", description: "Doravo school", callbackUrl: "https://x.co/cb" }]);
  await assert.rejects(SV.startConvert(st, "lakeview", {}, ctx, deps, NOW + 9 * DAY + 60000), /already sent an M-Pesa prompt for KSh 29,000/);
  await assert.rejects(SV.deleteDemo(st, await st.signupByTenant("lakeview"), {}, ctx, NOW + 9 * DAY + 60000), /payment for this school is in progress/);
  assert.strictEqual((await SV.demoInfo(st, "lakeview", {}, NOW + 9 * DAY + 1000)).convert.inProgress, true);
  ctx.texts.length = 0;
  const cb = await SV.handleStkCallback(st, { checkoutRequestId: "CV1", state: "success", receipt: "TKC1B2C3D4", amount: 29000 }, ctx);
  assert.ok(cb.ok);
  const row = st._signups[0];
  assert.deepStrictEqual([row.outcome, row.demo, row.convert_status, row.convert_receipt, row.expires_at, row.ended_at], ["converted", false, "paid", "TKC1B2C3D4", null, null]);
  assert.strictEqual(ctx.minis.lakeview.status, "ready", "unlocked");
  assert.ok(/Lakeview Junior School is now a full Doravo school\. Payment TKC1B2C3D4 received\./.test(ctx.texts[0].message));
  assert.deepStrictEqual(await SV.demoInfo(st, "lakeview"), { demo: false }, "no demo banner any more");
  assert.ok((await SV.handleStkCallback(st, { checkoutRequestId: "CV1", state: "success", receipt: "TKC1B2C3D4", amount: 29000 }, ctx)).already, "callback twice: once");
  await assert.rejects(SV.startConvert(st, "lakeview", {}, ctx, deps), /real school already/);
  assert.strictEqual((await SV.reconcile(st, ctx, null, NOW + 90 * DAY)).ended, 0, "never ends again");
  const d = await SV.deskOverview(st, ctx);
  assert.strictEqual(d.counts.decisions, 0);
  assert.strictEqual(d.counts.revenue, 30000, "demo fee + balance");
});

test("convert: cancelled / underpaid prompts; a lost callback is found by the reconcile job; balance 0 = at once", async () => {
  const st = await store({ demo: { enabled: true, fee: 1000, days: 7 } });
  const ctx = demoCtx();
  await readyDemo(st, ctx, { paid: 1000 });
  let n = 0;
  const deps = { stkPush: async () => ({ checkoutRequestId: `CV${++n}` }), callbackUrl: "https://x.co/cb" };
  await SV.startConvert(st, "lakeview", {}, ctx, deps, NOW + DAY);
  await SV.handleStkCallback(st, { checkoutRequestId: "CV1", state: "cancelled", resultDesc: "Request cancelled by user" }, ctx);
  assert.strictEqual(st._signups[0].convert_status, "cancelled");
  const again = await SV.startConvert(st, "lakeview", {}, ctx, deps, NOW + DAY + 1000);
  assert.strictEqual(again.status, "pending", "can try again at once after a cancel");
  await SV.handleStkCallback(st, { checkoutRequestId: "CV2", state: "success", receipt: "TKU1B2C3D4", amount: 100 }, ctx);
  assert.strictEqual(st._signups[0].convert_status, "failed");
  assert.ok(/Paid KSh 100, the balance is KSh 29,000/.test(st._signups[0].convert_note), st._signups[0].convert_note);
  assert.ok(st._signups[0].demo, "still a demo");
  // lost callback: Safaricom's status answer
  const t0 = Date.now();
  await SV.startConvert(st, "lakeview", {}, ctx, deps, t0);
  const r = await SV.reconcile(st, ctx, async () => ({ state: "success" }), t0 + 30000);
  assert.strictEqual(r.paid, 1);
  assert.strictEqual(st._signups[0].outcome, "converted");
  // the demo fee already covers the price
  const st2 = await store({ prices: { ttc: 800 }, demo: { enabled: true, fee: 1000, days: 7 } });
  const ctx2 = demoCtx();
  await readyDemo(st2, ctx2, { paid: 1000 });
  const z = await SV.startConvert(st2, "lakeview", {}, ctx2, {}, NOW + DAY);
  assert.strictEqual(z.status, "converted");
  assert.strictEqual(st2._signups[0].outcome, "converted");
});

test("convert: no price for that type -> contact Doravo; M-Pesa not set up -> pay by hand with DSU<id>", async () => {
  const st = await store({ prices: { primary: 100 } });
  const ctx = demoCtx();
  await readyDemo(st, ctx);
  await assert.rejects(SV.startConvert(st, "lakeview", {}, ctx, {}), /has not set the price for .+ schools yet\. Contact Doravo on 0700111222/);
  const st2 = await store();
  const ctx2 = demoCtx();
  await readyDemo(st2, ctx2);
  const m = await SV.startConvert(st2, "lakeview", {}, ctx2, { stkPush: null });
  assert.strictEqual(m.status, "manual");
  assert.ok(/Pay to paybill 123456\. Use account DSU1 and KSh 30,000\./.test(m.message), m.message);
});

test("Finance converts by hand: a reference or a note is needed; an agreed price is accepted", async () => {
  const st = await store();
  const ctx = demoCtx();
  await readyDemo(st, ctx);
  await SV.reconcile(st, ctx, null, NOW + 8 * DAY);
  await assert.rejects(SV.financeConvert(st, 1, {}, ctx), /reference, or a note/);
  await assert.rejects(SV.financeConvert(st, 1, { note: "okay", amount: -1 }, ctx), /amount/);
  const v = await SV.financeConvert(st, 1, { receipt: "eqb 778812", amount: "20000", note: "Agreed price, bank transfer", by: "fin" }, ctx);
  assert.deepStrictEqual([v.outcome, v.convertReceipt, v.convertAmount, v.convertNote, v.outcomeBy, v.demo], ["converted", "EQB778812", 20000, "Agreed price, bank transfer", "fin", false]);
  assert.strictEqual(ctx.minis.lakeview.status, "ready");
  await assert.rejects(SV.financeConvert(st, 1, { note: "again" }, ctx), /real school already/);
  await assert.rejects(SV.deleteDemo(st, await st.getSignup(1), {}, ctx), /real school already/);
});

test("delete: paid demo -> half back under Refunds due; Finance records the M-Pesa code; free demo -> nothing due", async () => {
  const st = await store({ demo: { enabled: true, fee: 1500, days: 7 } });
  const ctx = demoCtx();
  await readyDemo(st, ctx, { paid: 1500 });
  await SV.reconcile(st, ctx, null, NOW + 8 * DAY);
  ctx.texts.length = 0;
  const out = await SV.deleteDemo(st, await st.signupByTenant("lakeview"), { by: "admin:admin@lakeview" }, ctx);
  assert.deepStrictEqual(out, { refund: 750, schoolName: "Lakeview Junior School" });
  assert.deepStrictEqual(ctx.removed[0], ["lakeview", { demo: true }]);
  const row = st._signups[0];
  assert.deepStrictEqual([row.status, row.outcome, row.refund_amount, row.refund_status], ["removed", "deleted", 750, "due"]);
  assert.ok(/demo school Lakeview Junior School was deleted\. Doravo will send KSh 750 \(half the demo fee\) to 0712345678\./.test(ctx.texts[0].message), ctx.texts[0].message);
  let d = await SV.deskOverview(st, ctx);
  assert.deepStrictEqual([d.counts.refunds, d.counts.refundsDue, d.counts.decisions], [1, 750, 0]);
  assert.strictEqual(d.counts.revenue, 1500, "a deleted demo's fee was still received");
  assert.strictEqual((await SV.deskAlerts(st)).refunds, 1);
  await assert.rejects(SV.deleteDemo(st, await st.getSignup(1), {}, ctx), /was deleted/);
  await assert.rejects(SV.markRefundPaid(st, 1, { receipt: "x" }, ctx), /M-Pesa code of the refund/);
  const v = await SV.markRefundPaid(st, 1, { receipt: "tkr1b2c3d4", by: "fin" }, ctx);
  assert.deepStrictEqual([v.refundStatus, v.refundReceipt, v.refundBy], ["paid", "TKR1B2C3D4", "fin"]);
  assert.ok(/we sent you KSh 750, half the demo fee for Lakeview Junior School\. M-Pesa TKR1B2C3D4\./.test(ctx.texts.at(-1).message));
  await assert.rejects(SV.markRefundPaid(st, 1, { receipt: "TKR1B2C3D4" }, ctx), /recorded already/);
  d = await SV.deskOverview(st, ctx);
  assert.strictEqual(d.counts.refunds, 0);
  assert.strictEqual(d.counts.revenue, 750, "less the refund sent");
  assert.strictEqual((await SV.orderStatus(st, row.token, ctx, {})).step, "This demo school was deleted");
  // the phone still had its demo (one per 90 days)
  await assert.rejects(SV.startSignup(st, { ...FORM, key: "lake3" }, ctx, { hash: fastHash, stkPush: async () => ({}) }, NOW + 9 * DAY), /already opened a demo school/);

  const st2 = await store();
  const ctx2 = demoCtx();
  await readyDemo(st2, ctx2);
  const o2 = await SV.deleteDemo(st2, await st2.getSignup(1), { by: "fin" }, ctx2);
  assert.strictEqual(o2.refund, 0);
  assert.strictEqual(st2._signups[0].refund_status, null);
  await assert.rejects(SV.markRefundPaid(st2, 1, { receipt: "TKR1B2C3D4" }, ctx2), /No refund is due/);
});

test("Finance 'keep' and 'add days' still work; keep counts as converted", async () => {
  const st = await store();
  const ctx = demoCtx();
  await readyDemo(st, ctx);
  await SV.reconcile(st, ctx, null, NOW + 8 * DAY);
  await SV.demoAction(st, 1, { action: "extend", days: 3 }, ctx, NOW + 8 * DAY);
  assert.strictEqual(ctx.minis.lakeview.status, "ready", "add days unlocks it");
  await SV.demoAction(st, 1, { action: "keep" }, ctx, NOW + 8 * DAY);
  assert.strictEqual(st._signups[0].outcome, "converted");
});

test("routes: Finance approve/decline/convert/delete/refund; the admin converts or deletes (key typed)", async () => {
  const st = await store({ demo: { enabled: true, fee: 0, days: 7 } });
  const ctx = demoCtx();
  const protect = (req, res, next) => { const r = req.headers["x-role"]; if (!r) return res.status(401).json({}); req.user = { role: r, username: "u" }; req.tenant = "lakeview"; next(); };
  const financeOnly = (req, res, next) => (req.user.role === "finance" ? next() : res.status(403).json({ message: "Finance only" }));
  const pushes = [];
  const mpesa = { isConfigured: () => true, stkPush: async (t, p) => { pushes.push(p); return { checkoutRequestId: "R9" }; }, stkQuery: async () => null };
  const app = express();
  app.use(express.json());
  app.use("/api/signup", require("../routes/signup")({ store: st, ctx, protect, financeOnly, mpesa, callbackUrl: () => "https://x.co/cb", enable: async () => ({}) }));
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}/api/signup`;
  const j = async (method, url, body, role) => { const r = await fetch(base + url, { method, headers: { "content-type": "application/json", ...(role ? { "x-role": role } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() }; };
  try {
    const s = await j("POST", "/start", FORM);
    assert.strictEqual(s.body.status, "approval");
    for (const a of ["approve", "decline", "convert", "delete", "refund"]) assert.strictEqual((await j("POST", `/desk/signups/1/${a}`, {}, "admin")).status, 403, a);
    const ap = await j("POST", "/desk/signups/1/approve", {}, "finance");
    assert.strictEqual(ap.status, 200, JSON.stringify(ap.body));
    assert.ok(/Approved\. Lakeview Junior School is being made\. The requester got an SMS\./.test(ap.body.message), ap.body.message);
    ctx.minis.lakeview.status = "ready";
    await j("GET", `/order/${s.body.token}`);
    assert.strictEqual((await j("POST", "/demo/convert", {}, "teacher")).status, 403);
    const cv = await j("POST", "/demo/convert", { phone: "0712345678" }, "admin");
    assert.strictEqual(cv.status, 200, JSON.stringify(cv.body));
    assert.deepStrictEqual([cv.body.status, cv.body.amount, pushes[0].amount], ["pending", 30000, 30000]);
    const mine = await j("GET", "/demo/mine", null, "admin");
    assert.strictEqual(mine.body.convert.status, "pending");
    await st.updateSignup(1, { convert_started_at: new Date(Date.now() - 10 * 60000) }); // the prompt timed out
    assert.strictEqual((await j("POST", "/demo/delete", { confirm: "wrong" }, "admin")).status, 400);
    const del = await j("POST", "/demo/delete", { confirm: "LakeView" }, "admin");
    assert.strictEqual(del.status, 200, JSON.stringify(del.body));
    assert.strictEqual(del.body.message, "Lakeview Junior School was deleted.");
    assert.strictEqual(st._signups[0].outcome_by, "admin:u");
    assert.strictEqual((await j("POST", "/desk/signups/1/delete", {}, "finance")).status, 409);
    const dec = await j("POST", "/desk/signups/1/decline", {}, "finance");
    assert.strictEqual(dec.status, 409);
  } finally { srv.close(); }
});

function fakeDb() {
  const pools = { default: { cfg: { server: "srv", database: "db1", user: "admin", password: "pw", options: {}, pool: { max: 50 } }, meta: { source: "env" } } };
  return {
    pools, getPool: async (k) => ({ key: k }), hasTenant: (k) => !!pools[k], tenantConfig: (k) => (pools[k] ? pools[k].cfg : null),
    tenantMeta: (k) => (pools[k] ? pools[k].meta : null), buildConfig: () => pools.default.cfg,
    addTenant: (k, cfg, meta) => { pools[k] = { cfg, meta }; }, removeTenant: (k) => { const had = !!pools[k]; delete pools[k]; return had; },
    listTenantKeys: () => Object.keys(pools), tenantSource: (k) => (pools[k] ? pools[k].meta.source || "registry" : null),
  };
}

test("registry: a locked school stays connected (its admin can sign in) with a note; a demo can be removed", async () => {
  const db = fakeDb();
  const calls = [];
  const miniOps = {
    provision: async () => {}, count: async () => 120, clone: async () => ({ tablesAdded: 0, columnsAdded: 0, problems: [] }), copy: async () => ({ tables: 0, rows: 0, problems: [] }),
    customise: async () => {}, masterAdmin: async () => {}, starterAdmin: async () => true, applySetup: async () => {}, markSetup: async () => {},
    drop: async (pool, key) => calls.push(["drop", key]), afterChange: () => {},
  };
  const catalog = C.memoryCatalog();
  const quiet = { log() {}, warn() {}, error() {}, info() {} };
  const reg = createRegistry({ db, catalog, env: { JWT_SECRET: "s1" }, log: quiet, noTimer: true, miniOps, removeDelayMs: 0 });
  await reg.start();
  await reg.createMini({ parent: "default", key: "demo1", name: "Demo 1", type: "primary", kind: "shared", setup: {}, wait: true });
  await reg.setMiniStatus("demo1", "locked", { note: "The free days of this demo school ended." });
  assert.strictEqual(reg.miniOf("demo1").status, "locked");
  assert.ok(reg.isLocked("demo1") && !reg.isSuspended("demo1"));
  assert.ok(db.hasTenant("demo1"), "still connected");
  assert.strictEqual(reg.lockNote("demo1"), "The free days of this demo school ended.");
  const again = createRegistry({ db, catalog, env: { JWT_SECRET: "s1" }, log: quiet, noTimer: true, miniOps, removeDelayMs: 0 });
  await again.start();
  assert.ok(again.isLocked("demo1") && db.hasTenant("demo1"), "locked after a restart too");
  await reg.setMiniStatus("demo1", "active");
  assert.ok(!reg.isLocked("demo1") && reg.miniOf("demo1").status === "ready");
  // a paused (suspended) demo can be locked: its connection comes back
  await reg.setMiniStatus("demo1", "suspended");
  assert.ok(!db.hasTenant("demo1"));
  await reg.setMiniStatus("demo1", "locked", { note: "n" });
  assert.ok(db.hasTenant("demo1") && reg.isLocked("demo1"));
  await assert.rejects(reg.removeMini("demo1"), /permanent/, "a shared school is still permanent");
  const out = await reg.removeMini("demo1", { demo: true });
  assert.deepStrictEqual(out, { removed: "demo1" });
  assert.ok(!reg.miniOf("demo1") && !db.hasTenant("demo1"));
  assert.deepStrictEqual(calls.at(-1), ["drop", "demo1"]);
});

test("wiring: server lets only sign-in and the decision page through for a locked school; sign-in answer; columns", () => {
  const server = read("server.js");
  assert.ok(server.includes("tenantRegistry.isLocked(tenant)") && server.includes("(auth|signup\\/demo)") && server.includes('code: "DEMO_ENDED"'));
  const auth = read("routes/auth.js");
  assert.ok(/const demoEnded = !!\(REG\.isLocked && REG\.isLocked\(tenant\)\);/.test(auth));
  assert.ok(/demoEnded && !\(role === "admin" && source === "Users"\)/.test(auth), "only the admin signs in");
  assert.ok(auth.includes("setupRequired: demoEnded ? false : setupRequired,") && auth.includes("        demoEnded,\n"));
  const store = read("utils/signup/store.js");
  for (const c of ["approved_by", "outcome", "convert_checkout_id", "convert_receipt", "refund_amount", "refund_status", "refund_receipt", "sms_note"]) assert.ok(store.includes(`["${c}",`), c);
  assert.ok(!/FROM sys\.indexes WHERE name/.test(store));
  assert.ok(/status IN \(N'paid', N'creating', N'approval'\)/.test(store), "a request waiting for approval keeps its key");
  assert.ok(read("routes/signup.js").includes("removeMini: (k, opts) => reg().removeMini(k, opts)"));
  assert.ok(read("utils/financeScope.js").includes('"/api/signup/desk"'));
  // frontend
  const desk = readFe("src/components/signup/SignupDesk.jsx");
  for (const w of ["Approvals", "Decisions", "Refunds due", "/approve", "/decline", "/convert", "/delete", "/refund"]) assert.ok(desk.includes(w), w);
  const start = readFe("src/pages/StartSchool.jsx");
  assert.ok(start.includes('data-testid="demo-whatsapp"') && start.includes("waLink(") && start.includes('o.status === "approval"'), "waiting page + WhatsApp");
  assert.ok(readFe("src/config/site.js").includes("https://wa.me/${SITE.whatsapp}"));
  const fin = readFe("src/pages/finance/FinanceDashboard.jsx");
  assert.ok(fin.includes('"/signup/desk/alerts"') && fin.includes('data-testid="fin-signups-badge"'), "the Finance badge");
  assert.ok(readFe("src/api.js").includes('error.response?.data?.code === "DEMO_ENDED"'));
  const ended = readFe("src/pages/DemoDecision.jsx");
  for (const w of ["/signup/demo/mine", "/signup/demo/convert", "/signup/demo/delete", "Make it a real school", "Delete this demo school"]) assert.ok(ended.includes(w), w);
  const app = readFe("src/App.jsx");
  assert.ok(app.includes("demoEnded") && app.includes("/demo-decision"));
});
