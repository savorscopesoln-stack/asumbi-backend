/* The in-memory school + billing service used by u68AutoBilling and u71Wallet (moved here in update 71). */
const B = require("../../utils/billing/service");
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

function harness({ settings, today = "2027-01-01", learners, prices = {}, mpesaConfigured = true, wallet } = {}) {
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
    ...(wallet !== undefined ? { wallet } : {}), // update 71: the school's Doravo wallet (u71Wallet.test.js)
  });
  return { svc, school, sms, office, pushes, setDay: (d) => { clock = Date.parse(`${d}T06:00:00Z`); svc.invalidate("t1"); }, st: school.store.st };
}

module.exports = { memorySchool, harness, quiet };
