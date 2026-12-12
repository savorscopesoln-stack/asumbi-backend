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

/* ---------------- an in-memory school ---------------- */
function memorySchool({ settings = null, learners = 120, phone = "0712345678" } = {}) {
  const st = { settings: settings ? { ...settings } : null, invoices: [], links: [], payments: [], events: [], learners, credits: 0, ai: 0, sms: 0 };
  const store = {
    st,
    async ensure() {},
    async getSettings() { return st.settings ? { ...st.settings } : null; },
    async saveSettings(v) { st.settings = { ...v }; },
    async setNextDue(from, to) { if (st.settings && st.settings.nextDue === from) { st.settings.nextDue = to; return true; } return false; },
    async learners() { return st.learners; },
    async profile() { return { schoolName: "Test Academy", phone }; },
    async openSubscription() {
      const l = st.links.filter((x) => x.kind === "subscription").map((x) => ({ x, i: st.invoices.find((i) => i.id === x.invoice_id) }))
        .filter((y) => y.i && y.i.status === "issued").sort((a, b) => (a.x.period_due < b.x.period_due ? -1 : 1))[0];
      return l ? { invoice_id: l.i.id, period_due: l.x.period_due, total_amount: l.i.total_amount, invoice_number: l.i.invoice_number } : null;
    },
    async openInvoices() { return st.invoices.filter((i) => i.status === "issued").map((i) => ({ ...i, ...(st.links.find((x) => x.invoice_id === i.id) || {}) })); },
    async recentInvoices() { return st.invoices.map((i) => ({ ...i })); },
    async invoice(id) { const i = st.invoices.find((x) => x.id === id); return i ? { ...i, ...(st.links.find((x) => x.invoice_id === id) || {}) } : null; },
    async subscriptionFor(due) { const x = st.links.find((l) => l.kind === "subscription" && l.period_due === due); return x ? { ...x, status: (st.invoices.find((i) => i.id === x.invoice_id) || {}).status } : null; },
    async linkInvoice({ invoiceId, kind, periodDue = null, label = null, learners = null, payload = null }) {
      if (kind === "subscription" && st.links.some((l) => l.kind === "subscription" && l.period_due === periodDue)) throw new Error("duplicate key UX_billing_invoices_period");
      st.links.push({ invoice_id: invoiceId, kind, period_due: periodDue, label, learners, payload: payload ? JSON.stringify(payload) : null, fulfilled_at: null });
    },
    async dropLink(id) { st.links = st.links.filter((l) => l.invoice_id !== id); },
    async unfulfilledPaid() { return st.links.filter((l) => !l.fulfilled_at && (st.invoices.find((i) => i.id === l.invoice_id) || {}).status === "paid").map((l) => l.invoice_id); },
    async claimFulfil(id) { const l = st.links.find((x) => x.invoice_id === id && !x.fulfilled_at); if (!l) return null; l.fulfilled_at = new Date(); return { ...l }; },
    async unclaimFulfil(id, note) { const l = st.links.find((x) => x.invoice_id === id); if (l) { l.fulfilled_at = null; l.note = note; } },
    async addPayment(p) { const row = { id: st.payments.length + 1, invoice_id: p.invoiceId, checkout_id: p.checkoutId || null, phone: p.phone, amount: p.amount, status: p.status, note: p.note || null, createdAt: new Date() }; st.payments.push(row); return { ...row }; },
    async payment(id) { const p = st.payments.find((x) => x.id === id); return p ? { ...p } : null; },
    async paymentByCheckout(c) { const p = st.payments.find((x) => x.checkout_id === c); return p ? { ...p } : null; },
    async pendingFor(id) { return st.payments.find((x) => x.invoice_id === id && x.status === "pending") || null; },
    async stalePending() { return []; },
    async setPayment(id, { status, receipt, note }, onlyFrom = null) { const p = st.payments.find((x) => x.id === id); if (!p || (onlyFrom && p.status !== onlyFrom)) return false; p.status = status; if (receipt) p.receipt = receipt; if (note) p.note = note; return true; },
    async recentPayments() { return st.payments; },
    async once(kind, ref, detail) { if (st.events.some((e) => e.kind === kind && e.ref === ref)) return false; st.events.push({ kind, ref, detail }); return true; },
    async event(kind, ref, detail) { st.events.push({ kind, ref: `${ref}:${st.events.length}`, detail }); return true; },
    async recentEvents() { return st.events; },
  };
  const invoicing = {
    async createInvoice(_pool, { items, dueDate }) {
      const total = items.reduce((s, x) => s + x.quantity * x.unitPrice, 0);
      const inv = { id: st.invoices.length + 1, invoice_number: `INV-2026-${String(st.invoices.length + 1).padStart(5, "0")}`, total_amount: Math.round(total * 100) / 100, currency: "KES", status: "issued", due_date: dueDate, items };
      st.invoices.push(inv); return { ...inv };
    },
    async voidInvoice(_pool, { invoiceId }) { const i = st.invoices.find((x) => x.id === invoiceId); if (i.status === "paid") throw Object.assign(new Error("paid"), { code: "ALREADY_PAID" }); i.status = "void"; },
    async recordPayment(_pool, { amount, invoiceId, paymentReference }) {
      const i = st.invoices.find((x) => x.id === invoiceId);
      if (i.status === "paid") throw Object.assign(new Error("already paid"), { code: "ALREADY_PAID" });
      if (Number(amount) < i.total_amount) throw Object.assign(new Error("underpaid"), { code: "UNDERPAID" });
      i.status = "paid"; i.institution_payment_id = 900 + invoiceId; i.ref = paymentReference;
      return { payment: { id: i.institution_payment_id }, receipt: { id: 1 }, invoice: i };
    },
  };
  return { store, invoicing };
}

function harness({ settings, today = "2027-01-01", learners, prices = {}, mpesaConfigured = true } = {}) {
  const school = memorySchool({ settings, learners });
  let clock = Date.parse(`${today}T06:00:00Z`);
  const sms = []; const office = []; const pushes = [];
  const pool = { request() { return { input() { return this; }, async query() { return { recordset: [] }; } }; } };
  const svc = B.createBilling({
    getPool: async () => pool, storeOf: () => school.store, invoicing: school.invoicing, now: () => clock, log: quiet,
    priceStore: async () => ({ async get() { return prices; }, async save() {} }),
    sms: { async send(to, text) { sms.push({ to, text }); return { ok: true }; } },
    notifyOffice: async (_p, _page, opts) => { office.push(opts); },
    mpesa: {
      isConfigured: () => mpesaConfigured,
      async stkPush(t, p) { pushes.push({ t, ...p }); return { checkoutRequestId: `ws_CO_${pushes.length}`, customerMessage: "Check your phone" }; },
      async stkQuery() { return { state: "pending" }; },
    },
    walletLedger: { async createIssuance(_p, a) { school.store.st.issuance = a; return { id: 1 }; }, async applyIssuance() { school.store.st.credits += school.store.st.issuance.creditQuantity; return {}; } },
    aiLedger: { async getOrCreateInstitutionWallet() { return { id: 5 }; }, async topUpWallet(_p, a) { school.store.st.ai += a.amount; return {}; } },
    callbackUrl: (t) => `https://api.doravo.test/api/billing/hooks/stk/${t}/tok`,
  });
  return { svc, school, sms, office, pushes, setDay: (d) => { clock = Date.parse(`${d}T06:00:00Z`); svc.invalidate("t1"); }, st: school.store.st };
}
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
