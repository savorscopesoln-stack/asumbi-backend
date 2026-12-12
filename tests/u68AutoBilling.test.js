/* update 68: automatic Finance. Per-school plans (per learner per year first), renewal invoices, reminders before
   the due date, grace -> read-only -> paused (3 / 2 / then blocked by default), exams never cut off, in-app M-Pesa
   for renewals, invoices, exam credits, AI-marking money and SMS bundles, and the DF_dv_ setup fix. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u68AutoBilling.test.js");
const fs = require("fs");
const path = require("path");
const P = require("../utils/billing/plans");
const B = require("../utils/billing/service");
const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");
const quiet = { log() {}, warn() {}, error() {}, info() {} };

const { harness } = require("./helpers/billingHarness");

const PLAN = { planType: "per_learner_year", rate: 500, minAmount: 0, auto: true, nextDue: "2027-01-10", graceDays: 3, readonlyDays: 2, leadDays: 14, holdUntil: null, notifyPhone: null };

/* ---------------- the rules ---------------- */
test("five plans, per learner per year first and the default", () => {
  assert.deepStrictEqual(P.PLAN_KEYS, ["per_learner_year", "per_learner_term", "per_year", "per_term", "one_time"]);
  assert.strictEqual(P.DEFAULT_PLAN, "per_learner_year");
  assert.strictEqual(P.amountFor("per_learner_year", 500, 120), 60000);
  assert.strictEqual(P.amountFor("per_learner_term", 200, 10, 5000), 5000, "minimum charge");
  assert.strictEqual(P.amountFor("per_year", 80000, 999), 80000, "flat ignores learners");
  assert.strictEqual(P.nextDueAfter("per_learner_year", "2027-01-10"), "2028-01-10");
  assert.strictEqual(P.nextDueAfter("per_year", "2028-02-29"), "2029-02-28");
  assert.strictEqual(P.nextDueAfter("per_term", "2027-01-01", ["01-01", "05-01", "09-01"]), "2027-05-01");
  assert.strictEqual(P.nextDueAfter("per_learner_term", "2027-09-01"), "2028-01-01");
  assert.strictEqual(P.nextDueAfter("one_time", "2027-01-01"), null);
  assert.strictEqual(P.termNumber("2027-05-01"), 2);
  assert.ok(/one year from 10 January 2027 to 9 January 2028/.test(P.periodLabel("per_learner_year", "2027-01-10")));
  const items = P.invoiceItems("per_learner_year", 500, 120, 0, "Year");
  assert.deepStrictEqual([items[0].quantity, items[0].unitPrice], [120, 500]);
});

test("stages: 3 days grace, 2 days read-only, then paused (defaults 3 / 2 / 0); hold keeps it open", () => {
  const s = (today, extra = {}) => P.stageFor({ due: "2027-01-10", today, ...extra }).stage;
  assert.strictEqual(P.stageFor({ upcoming: "2027-03-01", today: "2027-01-01" }).stage, "ok");
  assert.strictEqual(P.stageFor({ upcoming: "2027-01-10", today: "2027-01-01" }).stage, "due_soon");
  assert.strictEqual(s("2027-01-10"), "due_soon", "the due date itself still works");
  assert.deepStrictEqual(["2027-01-11", "2027-01-12", "2027-01-13"].map((d) => s(d)), ["grace", "grace", "grace"]);
  assert.deepStrictEqual(["2027-01-14", "2027-01-15"].map((d) => s(d)), ["readonly", "readonly"]);
  assert.strictEqual(s("2027-01-16"), "blocked");
  assert.strictEqual(s("2027-01-14", { graceDays: 0, readonlyDays: 0 }), "blocked", "Finance can set 0 / 0");
  assert.strictEqual(s("2027-01-20", { holdUntil: "2027-01-31" }), "held");
  assert.strictEqual(s("2027-02-01", { holdUntil: "2027-01-31" }), "blocked");
  assert.strictEqual(s("2027-01-20", { automation: false }), "none", "automation off never locks");
  const st = P.stageFor({ due: "2027-01-10", today: "2027-01-11" });
  assert.deepStrictEqual([st.readonlyFrom, st.blockFrom], ["2027-01-14", "2027-01-16"]);
  assert.strictEqual(P.eatDay(Date.parse("2026-11-30T22:00:00Z")), "2026-12-01", "days are East Africa Time");
});

test("reminders: 7, 3, 1 and 0 days before, then one per stage; plain words", () => {
  const k = (today) => P.reminderKey(P.stageFor({ upcoming: "2027-01-10", today }));
  assert.deepStrictEqual(["2027-01-03", "2027-01-05", "2027-01-07", "2027-01-09", "2027-01-10"].map(k), ["before:7", null, "before:3", "before:1", "before:0"]);
  assert.strictEqual(P.reminderKey(P.stageFor({ due: "2027-01-10", today: "2027-01-12" })), "stage:grace");
  const t = P.reminderText("stage:readonly", { school: "A", amount: 60000, due: "2027-01-10", blockFrom: "2027-01-16" });
  assert.ok(/read-only/.test(t) && /16 January 2027/.test(t) && /KSh 60,000/.test(t));
  for (const key of ["before:3", "before:0", "stage:grace", "stage:readonly", "stage:blocked"]) {
    assert.ok(!/click|please/i.test(P.reminderText(key, { amount: 1, due: "2027-01-10", readonlyFrom: "2027-01-14", blockFrom: "2027-01-16" })), key);
  }
});

test("Finance's form is checked; automation needs a rate and a due date", () => {
  assert.ok(P.cleanSettings({ auto: true, rate: 500 }).error);
  assert.ok(P.cleanSettings({ auto: true, nextDue: "2027-01-10" }).error);
  assert.ok(P.cleanSettings({ nextDue: "2027-02-30" }).error);
  assert.ok(P.cleanSettings({ notifyPhone: "12345" }).error);
  const v = P.cleanSettings({ auto: true, rate: "450", nextDue: "2027-01-10" }).value;
  assert.deepStrictEqual([v.planType, v.graceDays, v.readonlyDays, v.leadDays], ["per_learner_year", 3, 2, 14]);
  const p = P.cleanPrices({ smsBundles: [{ sms: 1000, price: 800 }], creditUnitPrice: 50, terms: ["09-01", "01-05", "bad"] }).value;
  assert.deepStrictEqual(p.terms, ["01-05", "09-01"]);
  assert.ok(P.cleanPrices({ smsBundles: [{ sms: 1.5, price: 1 }] }).error);
  assert.strictEqual(P.accountRef(123456789012345).length <= 12, true);
});

/* ---------------- the gate ---------------- */
test("gate: read-only refuses changes only; paused lets only the admin pay; students finish exams; Finance never stopped", () => {
  const g = (stage, method, url, user) => B.gateDecision({ stage, method, url, user });
  const teacher = { role: "teacher" }; const admin = { role: "admin" }; const student = { role: "student" };
  assert.strictEqual(g("grace", "POST", "/api/marks", teacher), null, "grace: everything works");
  assert.strictEqual(g("held", "POST", "/api/marks", teacher), null);
  assert.strictEqual(g("readonly", "GET", "/api/marks", teacher), null);
  assert.strictEqual(g("readonly", "POST", "/api/marks", teacher).code, "BILLING_READ_ONLY");
  assert.strictEqual(g("readonly", "POST", "/api/billing/pay", admin), null, "the admin can pay while read-only");
  assert.strictEqual(g("readonly", "POST", "/api/e-assessments/5/submit", student), null);
  assert.strictEqual(g("blocked", "GET", "/api/students", teacher).code, "BILLING_BLOCKED");
  assert.strictEqual(g("blocked", "GET", "/api/students", admin).payer, true);
  assert.strictEqual(g("blocked", "POST", "/api/billing/pay", admin), null);
  assert.strictEqual(g("blocked", "GET", "/api/billing/status", admin), null);
  assert.strictEqual(g("blocked", "POST", "/api/billing/pay", teacher).code, "BILLING_BLOCKED", "only the admin pays");
  assert.strictEqual(g("blocked", "GET", "/api/billing/status", teacher), null, "everyone can read why (the lock screen needs it)");
  assert.strictEqual(g("blocked", "POST", "/api/e-assessments/9/autosave", student), null, "an exam in progress is never cut off");
  assert.strictEqual(g("blocked", "POST", "/api/main-exams/3/submit", { role: "teacher", examOnly: true }), null);
  assert.strictEqual(g("blocked", "GET", "/api/students", student).code, "BILLING_BLOCKED");
  assert.strictEqual(g("blocked", "POST", "/api/anything", { role: "finance" }), null);
  assert.strictEqual(g("blocked", "POST", "/api/anything", { role: "admin", isMaster: true }), null);
  assert.strictEqual(B.loginDecision("blocked", { role: "teacher", source: "Teachers" }).code, "BILLING_BLOCKED");
  assert.strictEqual(B.loginDecision("blocked", { role: "admin", source: "Users" }), null);
  assert.strictEqual(B.loginDecision("readonly", { role: "teacher" }), null, "read-only still signs in");
});

test("wired in: protect runs the gate, sign-in refuses a paused school, hook before the body parser, data manager cannot edit billing", () => {
  const auth = read("middleware/authMiddleware.js");
  assert.ok(/return billingGate\(req, res, \(\) => trialGate\(req, res, next\)\);/.test(auth));
  assert.ok(/BILLING GATE ERROR \(allowing request\)/.test(auth), "fails open");
  assert.ok(/loginDecision\(st\.stage/.test(read("routes/auth.js")));
  const server = read("server.js");
  assert.ok(server.indexOf('app.use("/api/billing/hooks"') > 0 && server.indexOf('app.use("/api/billing/hooks"') < server.indexOf("const defaultJson = express.json("), "hook before express.json");
  assert.ok(/startBillingScheduler\(getPool, listTenantKeys\)/.test(server));
  const m = server.match(/for \(const t of \[([\s\S]*?)\]\) RECORD_TABLE_BLOCKLIST\.add\(t\);/);
  for (const t of ["billing_settings", "billing_invoices", "billing_payments", "billing_events"]) assert.ok(m[1].includes(`"${t}"`), t);
  const fin = read("routes/finance.js");
  for (const r of ["/billing/prices", "/billing/overview", "/institutions/:tenantKey/billing", "/institutions/:tenantKey/billing/skip"]) assert.ok(fin.includes(`"${r}"`), r);
  assert.ok(/afterPayment\(tenantKey, parsedInvoiceId\)/.test(read("controllers/finance.controller.js")), "Finance's manual payment gives what was bought");
});

/* ---------------- the service ---------------- */
test("renewal invoice: made 14 days before, once, with the learner count; reminders once each", async () => {
  const h = harness({ settings: PLAN, today: "2026-12-20", learners: 120 });
  let r = await h.svc.runSchool("t1");
  assert.strictEqual(r.renewal.made, false, "21 days before: not yet");
  h.setDay("2026-12-27");
  r = await h.svc.runSchool("t1");
  assert.strictEqual(r.renewal.made, true);
  assert.strictEqual(h.st.invoices.length, 1);
  assert.strictEqual(h.st.invoices[0].total_amount, 60000);
  assert.strictEqual(h.st.invoices[0].due_date, "2027-01-10");
  r = await h.svc.runSchool("t1");
  assert.strictEqual(h.st.invoices.length, 1, "never twice");
  h.setDay("2027-01-03");
  r = await h.svc.runSchool("t1");
  assert.strictEqual(r.reminder.key, "before:7");
  assert.strictEqual(h.sms.length, 1); assert.ok(/due in 7 days/.test(h.sms[0].text));
  await h.svc.runSchool("t1");
  assert.strictEqual(h.sms.length, 1, "the same reminder is not sent twice");
  h.setDay("2027-01-11");
  r = await h.svc.runSchool("t1");
  assert.deepStrictEqual([r.stage, r.reminder.key], ["grace", "stage:grace"]);
  h.setDay("2027-01-14"); assert.strictEqual((await h.svc.stateOf("t1")).stage, "readonly");
  h.setDay("2027-01-16"); assert.strictEqual((await h.svc.stateOf("t1")).stage, "blocked");
});

test("paying with M-Pesa: prompt to Doravo's paybill, callback -> receipt, next due date moves on, school unlocked", async () => {
  const h = harness({ settings: PLAN, today: "2027-01-16" });
  await h.svc.runSchool("t1");
  assert.strictEqual((await h.svc.stateOf("t1")).stage, "blocked");
  const inv = h.st.invoices[0];
  await assert.rejects(() => h.svc.startPayment("t1", { invoiceId: inv.id, phone: "123" }), /phone number/);
  const p = await h.svc.startPayment("t1", { invoiceId: inv.id, phone: "0712 345 678" });
  assert.strictEqual(p.status, "pending");
  assert.deepStrictEqual([h.pushes[0].t, h.pushes[0].phone, h.pushes[0].amount, h.pushes[0].accountRef], ["market", "254712345678", 60000, `DB${inv.id}`]);
  await assert.rejects(() => h.svc.startPayment("t1", { invoiceId: inv.id, phone: "0712345678" }), /less than 3 minutes/);
  const r = await h.svc.handleCallback("t1", { checkoutRequestId: "ws_CO_1", state: "success", receipt: "SLK1ABC", amount: 60000 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(inv.status, "paid"); assert.strictEqual(inv.ref, "SLK1ABC", "the M-Pesa code is the payment reference");
  assert.strictEqual(h.st.settings.nextDue, "2028-01-10");
  assert.strictEqual((await h.svc.stateOf("t1")).stage, "ok", "unlocked at once");
  const again = await h.svc.handleCallback("t1", { checkoutRequestId: "ws_CO_1", state: "success", receipt: "SLK1ABC", amount: 60000 });
  assert.strictEqual(again.already, true, "Safaricom sending it twice changes nothing");
  assert.strictEqual(h.st.settings.nextDue, "2028-01-10");
});

// update 71: the school types the amount; the extra goes to the school's Doravo wallet (shared with the Marketplace)
test("wallet (u71): pay more on an invoice -> paid + rest in the school's wallet; exam credits then paid from the wallet; an invoice paid meanwhile keeps the money in the wallet", async () => {
  const W = require("../utils/wallet/store").memoryStore();
  const own = require("../utils/wallet/rules").owner("school", "t1");
  const h = harness({ settings: PLAN, today: "2027-01-16", wallet: W, prices: { creditUnitPrice: 50 } });
  await h.svc.runSchool("t1");
  const inv = h.st.invoices[0];
  await assert.rejects(() => h.svc.startPayment("t1", { invoiceId: inv.id, phone: "0712345678", amount: 1000 }), /at least KSh 60,000/);
  await h.svc.startPayment("t1", { invoiceId: inv.id, phone: "0712345678", amount: 65000 });
  assert.strictEqual(h.pushes[0].amount, 65000);
  const r = await h.svc.handleCallback("t1", { checkoutRequestId: "ws_CO_1", state: "success", receipt: "SLK1ABC", amount: 65000 });
  assert.strictEqual(r.ok, true); assert.strictEqual(inv.status, "paid"); assert.strictEqual(inv.ref, "SLK1ABC");
  assert.strictEqual((await W.wallet(own)).balance, 5000);
  assert.strictEqual((await h.svc.stateOf("t1")).stage, "ok");
  await h.svc.handleCallback("t1", { checkoutRequestId: "ws_CO_1", state: "success", receipt: "SLK1ABC", amount: 65000 });
  assert.strictEqual((await W.wallet(own)).balance, 5000, "Safaricom sending it twice changes nothing");
  // exam credits from the wallet, no prompt
  const b = await h.svc.buy("t1", { kind: "credits", quantity: 40, useWallet: true, by: "admin" });
  assert.strictEqual(b.paidFrom, "wallet");
  assert.strictEqual(h.pushes.length, 1, "no M-Pesa prompt");
  assert.strictEqual((await W.wallet(own)).balance, 3000);
  assert.strictEqual(h.st.credits, 40, "the credits are given");
  assert.strictEqual(h.st.invoices.find((i) => i.id === b.invoiceId).status, "paid");
  assert.match(h.st.invoices.find((i) => i.id === b.invoiceId).ref, /^WALLET-/);
  // the wallet is too small: refused before anything, and the invoice can still be paid with M-Pesa
  await assert.rejects(() => h.svc.buy("t1", { kind: "credits", quantity: 100, useWallet: true }), (e) => e.status === 409 && /KSh 2,000/.test(e.message));
  // a prompt whose invoice was paid another way meanwhile: the money stays in the wallet, nothing is paid twice
  const c = await h.svc.buy("t1", { kind: "credits", quantity: 20, phone: "0712345678", payAmount: 1000 });
  h.st.invoices.find((i) => i.id === c.invoiceId).status = "paid";
  await h.svc.handleCallback("t1", { checkoutRequestId: "ws_CO_2", state: "success", receipt: "SLK1ABD", amount: 1000 });
  assert.strictEqual((await W.wallet(own)).balance, 4000);
  assert.strictEqual(h.st.credits, 40);
});

test("underpaid and cancelled prompts change nothing; M-Pesa not set up gives the manual route", async () => {
  const h = harness({ settings: PLAN, today: "2027-01-12" });
  await h.svc.runSchool("t1");
  const inv = h.st.invoices[0];
  await h.svc.startPayment("t1", { invoiceId: inv.id, phone: "0712345678" });
  await h.svc.handleCallback("t1", { checkoutRequestId: "ws_CO_1", state: "cancelled", resultDesc: "You cancelled" });
  assert.strictEqual(h.st.payments[0].status, "cancelled");
  h.st.payments[0].createdAt = new Date(0);
  await h.svc.startPayment("t1", { invoiceId: inv.id, phone: "0712345678" });
  const r = await h.svc.handleCallback("t1", { checkoutRequestId: "ws_CO_2", state: "success", receipt: "X1", amount: 100 });
  assert.strictEqual(r.reason, "underpaid"); assert.strictEqual(inv.status, "issued");
  const m = harness({ settings: PLAN, today: "2027-01-12", mpesaConfigured: false });
  await m.svc.runSchool("t1");
  const out = await m.svc.startPayment("t1", { invoiceId: 1, phone: "0712345678" });
  assert.strictEqual(out.status, "manual"); assert.ok(/DB1/.test(out.message));
});

test("buying: exam credits, AI-marking money and SMS bundles are given once paid; off until Finance sets prices", async () => {
  const h = harness({ settings: PLAN, today: "2026-11-30", prices: { creditUnitPrice: 50, aiTopupEnabled: true, aiTopupMin: 500, smsBundles: [{ sms: 1000, price: 900 }] } });
  const c = await h.svc.buy("t1", { kind: "credits", quantity: 40, phone: "0712345678" });
  assert.strictEqual(h.st.invoices.find((i) => i.id === c.invoiceId).total_amount, 2000);
  await h.svc.handleCallback("t1", { checkoutRequestId: "ws_CO_1", state: "success", receipt: "C1", amount: 2000 });
  assert.strictEqual(h.st.credits, 40);
  await h.svc.buy("t1", { kind: "ai_topup", amount: 1500, phone: "0712345678" });
  await h.svc.handleCallback("t1", { checkoutRequestId: "ws_CO_2", state: "success", receipt: "A1", amount: 1500 });
  assert.strictEqual(h.st.ai, 1500);
  await assert.rejects(() => h.svc.buy("t1", { kind: "ai_topup", amount: 100, phone: "0712345678" }), /from KSh 500/);
  await assert.rejects(() => h.svc.buy("t1", { kind: "sms", bundle: 4, phone: "0712345678" }), /Pick an SMS bundle/);
  const off = harness({ settings: PLAN, today: "2026-11-30" });
  await assert.rejects(() => off.svc.buy("t1", { kind: "credits", quantity: 1, phone: "0712345678" }), /cannot be bought in the app yet/);
  await assert.rejects(() => off.svc.buy("t1", { kind: "ai_topup", amount: 900, phone: "0712345678" }), /cannot be paid in the app yet/);
});

test("Finance records the payment by hand: the same giving and unlocking; skip a period; automation off never locks", async () => {
  const h = harness({ settings: PLAN, today: "2027-01-16" });
  await h.svc.runSchool("t1");
  await h.school.invoicing.recordPayment(null, { amount: 60000, invoiceId: 1, paymentReference: "MANUAL1" });
  const r = await h.svc.afterPayment("t1", 1);
  assert.strictEqual(r.kind, "subscription");
  assert.strictEqual(h.st.settings.nextDue, "2028-01-10");
  assert.strictEqual((await h.svc.stateOf("t1")).stage, "ok");
  const s = harness({ settings: PLAN, today: "2027-01-16" });
  await s.svc.runSchool("t1");
  await assert.rejects(() => s.svc.skipPeriod("t1", "", "fin"), /Write why/);
  await s.svc.skipPeriod("t1", "Pilot school", "fin");
  assert.strictEqual(s.st.invoices[0].status, "void");
  assert.strictEqual(s.st.settings.nextDue, "2028-01-10");
  assert.strictEqual((await s.svc.stateOf("t1")).stage, "ok");
  const off = harness({ settings: { ...PLAN, auto: false }, today: "2027-03-01" });
  await off.svc.runSchool("t1");
  assert.strictEqual(off.st.invoices.length, 0);
  assert.strictEqual((await off.svc.stateOf("t1")).stage, "none");
  const none = harness({ settings: null });
  assert.strictEqual((await none.svc.runSchool("t1")).skipped, true, "a school with no plan costs one read");
});

test("one-time plan: after it is paid nothing more is due", async () => {
  const h = harness({ settings: { ...PLAN, planType: "one_time", rate: 30000 }, today: "2027-01-05" });
  await h.svc.runSchool("t1");
  assert.strictEqual(h.st.invoices[0].total_amount, 30000);
  await h.svc.startPayment("t1", { invoiceId: 1, phone: "0712345678" });
  await h.svc.handleCallback("t1", { checkoutRequestId: "ws_CO_1", state: "success", receipt: "O1", amount: 30000 });
  assert.strictEqual(h.st.settings.nextDue, null);
  h.setDay("2030-01-01");
  assert.strictEqual((await h.svc.stateOf("t1")).stage, "ok");
});

test("state read errors let the school work (fails open)", async () => {
  const svc = B.createBilling({ getPool: async () => ({}), storeOf: () => ({ async getSettings() { throw new Error("down"); } }), log: quiet });
  assert.strictEqual((await svc.stateOf("x")).stage, "none");
});

test("SMS bundles are used after the month's allowance; bundle row never counted as a month", async () => {
  const Q = require("../utils/smsQuota");
  assert.strictEqual(Q.BUNDLE.length, 7, "fits the CHAR(7) period column");
  const src = read("utils/smsQuota.js");
  assert.ok(/WHERE period = '\$\{BUNDLE\}' AND sent > 0/.test(src));
  assert.ok(/buy an SMS bundle/.test(Q.quotaReachedMessage(10)));
  let left = 2; const log = [];
  const pool = { request() { const r = { input() { return r; }, async query(q) {
    log.push(q);
    if (/FROM tenant_modules/.test(q)) return { recordset: [{ limits_json: JSON.stringify({ smsMonthlyQuota: 5 }) }] };
    if (/sent = sent \+ 1/.test(q)) return { recordset: [] }; // the month is full
    if (/sent = sent - 1 OUTPUT/.test(q)) return { recordset: left > 0 ? [{ left: --left }] : [] };
    return { recordset: [] };
  } }; return r; } };
  assert.deepStrictEqual([(await Q.reserveSms(pool)).ok, (await Q.reserveSms(pool)).ok, (await Q.reserveSms(pool)).ok], [true, true, false]);
  await Q.addBundle(pool, 1000);
  assert.ok(log.some((q) => /INSERT INTO sms_usage \(period, sent\) VALUES \('BUNDLES', @n\)/.test(q)));
  await assert.rejects(() => Q.addBundle(pool, 0));
});

test("DF_dv_ fix: the setup still fills columns that only have a Doravo safe default (a class's real year of study)", () => {
  const src = read("utils/schoolSetup.js");
  assert.ok(/LEFT JOIN sys\.default_constraints d ON d\.object_id = c\.default_object_id/.test(src));
  assert.ok(/c\.default_object_id = 0 OR d\.name LIKE 'DF\[_\]dv\[_\]%'/.test(src));
  assert.ok(/DF_dv_/.test(read("utils/tenancy/mini.js")), "the name the safe defaults use");
});
