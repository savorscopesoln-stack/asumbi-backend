/**
 * In-memory stand-in for services/studentFees/repo.js — same method names and return shapes,
 * used by the unit tests so the business rules can be checked without SQL Server.
 */
function createMemoryRepo({ students = [] } = {}) {
  const db = {
    settings: {
      school_name: "Test School", currency: "KES", lock_enabled: false, lock_features: [], lock_mode: "amount",
      lock_threshold: 0, lock_grace_days: 0, lock_message: "", notify_on_payment: true, notify_sms: false,
      reminders_enabled: false, reminder_every_days: 7, last_reminder_at: null,
    },
    students: students.map((s) => ({ status: "active", ...s })),
    charges: [], payments: [], intents: [], overrides: new Map(), channels: new Map(), audit: [],
  };
  let seq = { c: 0, p: 0, i: 0, a: 0 };
  const clone = (x) => (x ? JSON.parse(JSON.stringify(x)) : x);
  const withStudent = (p) => {
    if (!p) return p;
    const s = db.students.find((x) => x.id === p.student_id);
    return { ...p, paid_at: new Date(p.paid_at), student_name: s?.name, admission_no: s?.admissionNo, student_class: s?.studentClass };
  };
  const due = (c, cut) => !c.due_date || c.due_date <= cut;

  return {
    _db: db,
    async getSettings() { return clone(db.settings); },
    async saveSettings(s) { db.settings = { ...db.settings, ...clone(s) }; },
    async markReminderSent() { db.settings.last_reminder_at = new Date().toISOString(); },

    async getStudent(id) { return clone(db.students.find((s) => s.id === Number(id))) || null; },
    async studentDirectory() { return clone(db.students); },
    async listClasses() { return [...new Set(db.students.filter((s) => s.status !== "graduated").map((s) => s.studentClass))].sort(); },
    async studentIdsForBilling({ classes = [], studentIds = [] }) {
      return db.students.filter((s) => s.status !== "graduated" && (classes.includes(s.studentClass) || studentIds.includes(s.id))).map((s) => s.id);
    },

    async getTotals(studentId, cut) {
      const ch = db.charges.filter((c) => c.student_id === studentId && c.status === "active");
      const paid = db.payments.filter((p) => p.student_id === studentId && p.status === "confirmed").reduce((a, p) => a + p.amount, 0);
      return { charged: ch.reduce((a, c) => a + c.amount, 0), dueCharged: ch.filter((c) => due(c, cut)).reduce((a, c) => a + c.amount, 0), paid };
    },
    async listBalances({ search = "", studentClass = "", dueCutoff }) {
      return db.students
        .filter((s) => s.status !== "graduated")
        .filter((s) => !search || s.name.toLowerCase().includes(search.toLowerCase()) || String(s.admissionNo).toLowerCase().includes(search.toLowerCase()))
        .filter((s) => !studentClass || s.studentClass === studentClass)
        .map((s) => {
          const ch = db.charges.filter((c) => c.student_id === s.id && c.status === "active");
          const ps = db.payments.filter((p) => p.student_id === s.id && p.status === "confirmed");
          const o = db.overrides.get(s.id);
          return {
            id: s.id, name: s.name, admissionNo: s.admissionNo, studentClass: s.studentClass, phone: s.phone,
            charged: ch.reduce((a, c) => a + c.amount, 0), dueCharged: ch.filter((c) => due(c, dueCutoff)).reduce((a, c) => a + c.amount, 0),
            paid: ps.reduce((a, p) => a + p.amount, 0), lastPaidAt: ps.length ? ps[ps.length - 1].paid_at : null,
            override: o ? clone(o) : null,
          };
        });
    },
    async overview() {
      const charged = db.charges.filter((c) => c.status === "active").reduce((a, c) => a + c.amount, 0);
      const conf = db.payments.filter((p) => p.status === "confirmed");
      const un = db.payments.filter((p) => p.status === "unmatched");
      const byCh = {};
      for (const p of conf) { byCh[p.channel] = byCh[p.channel] || { channel: p.channel, count: 0, amount: 0 }; byCh[p.channel].count++; byCh[p.channel].amount += p.amount; }
      return {
        charged, collected: conf.reduce((a, p) => a + p.amount, 0), collectedToday: 0, collected30d: conf.reduce((a, p) => a + p.amount, 0),
        unmatchedCount: un.length, unmatchedAmount: un.reduce((a, p) => a + p.amount, 0), byChannel: Object.values(byCh),
      };
    },

    async listCharges(studentId) { return clone(db.charges.filter((c) => c.student_id === studentId)); },
    async getCharge(id) { return clone(db.charges.find((c) => c.id === id)); },
    async addCharges(rows, { by, batchId }) {
      for (const r of rows) db.charges.push({ id: ++seq.c, status: "active", batch_id: batchId, created_by: by, created_at: new Date().toISOString(), ...clone(r) });
      return rows.length;
    },
    async voidCharge(id, reason, by) {
      const c = db.charges.find((x) => x.id === id && x.status === "active");
      if (!c) return null;
      Object.assign(c, { status: "void", void_reason: reason, voided_by: by });
      return clone(c);
    },
    async voidBatch(batchId, reason, by) {
      const list = db.charges.filter((c) => c.batch_id === batchId && c.status === "active");
      list.forEach((c) => Object.assign(c, { status: "void", void_reason: reason, voided_by: by }));
      return list.map((c) => c.student_id);
    },
    async listBatches() { return []; },
    async batchItems(batchId) {
      const seen = new Map();
      for (const c of db.charges) {
        if (c.batch_id !== batchId || c.status !== "active" || seen.has(c.description)) continue;
        seen.set(c.description, { description: c.description, category: c.category || null, amount: c.amount, term: c.term || null, academic_year: c.academic_year || null });
      }
      return [...seen.values()];
    },

    async listPayments({ status = "", studentId = null, search = "" } = {}) {
      return db.payments
        .filter((p) => (!status || p.status === status) && (!studentId || p.student_id === studentId))
        .filter((p) => !search || JSON.stringify(p).toLowerCase().includes(search.toLowerCase()))
        .slice().reverse().map((p) => withStudent(clone(p)));
    },
    async getPayment(id) { return withStudent(clone(db.payments.find((p) => p.id === id))) || null; },
    async ensureVerifyCode(id, code) {
      const p = db.payments.find((x) => x.id === Number(id));
      if (!p) return null;
      if (!p.verify_code) p.verify_code = code;
      return p.verify_code;
    },
    async findPaymentByVerifyCode(code) { return withStudent(clone(db.payments.find((p) => p.verify_code === code))) || null; },
    async getPaymentByRef(provider, ref) { return withStudent(clone(db.payments.find((p) => p.provider === provider && p.provider_ref === ref))) || null; },
    async insertPayment(p) {
      const existing = db.payments.find((x) => x.provider === p.provider && x.provider_ref === p.provider_ref);
      if (existing) return { payment: withStudent(clone(existing)), duplicate: true };
      const row = { id: ++seq.p, currency: "KES", created_at: new Date().toISOString(), ...clone({ ...p, raw: undefined }), paid_at: new Date(p.paid_at).toISOString() };
      db.payments.push(row);
      return { payment: withStudent(clone(row)), duplicate: false };
    },
    async allocatePayment(id, studentId, by) {
      const p = db.payments.find((x) => x.id === id && x.status === "unmatched");
      if (!p) return null;
      Object.assign(p, { student_id: studentId, status: "confirmed", allocated_by: by });
      return withStudent(clone(p));
    },
    async reversePayment(id, reason, by) {
      const p = db.payments.find((x) => x.id === id && x.status !== "reversed");
      if (!p) return null;
      Object.assign(p, { status: "reversed", reversed_reason: reason, reversed_by: by });
      return withStudent(clone(p));
    },

    async createIntent(i) {
      const row = { id: ++seq.i, status: "pending", provider_request_id: null, result_desc: null, payment_id: null, created_at: new Date().toISOString(), ...clone(i) };
      db.intents.push(row);
      return clone(row);
    },
    async getIntent(id) { return clone(db.intents.find((i) => i.id === id)) || null; },
    async getIntentByRequestId(r) { return clone(db.intents.find((i) => i.provider_request_id === r)) || null; },
    async getIntentByMerchantRef(r) { return clone(db.intents.find((i) => i.merchant_ref === r)) || null; },
    async updateIntent(id, patch, { onlyIfPending = false } = {}) {
      const i = db.intents.find((x) => x.id === id);
      if (!i || (onlyIfPending && i.status !== "pending")) return null;
      Object.assign(i, clone(patch));
      return clone(i);
    },
    async listIntents(studentId) { return clone(db.intents.filter((i) => i.student_id === studentId).reverse()); },

    async getOverride(studentId) { return clone(db.overrides.get(studentId)) || null; },
    async setOverride(studentId, o) { db.overrides.set(studentId, clone(o)); },
    async clearOverride(studentId) { db.overrides.delete(studentId); },

    async listChannels() { return [...db.channels.entries()].map(([k, v]) => ({ channel_key: k, ...clone(v) })); },
    async getChannel(k) { return db.channels.has(k) ? { channel_key: k, ...clone(db.channels.get(k)) } : null; },
    async saveChannel(k, c) { db.channels.set(k, clone(c)); },

    async audit(actor, action, studentId, detail) { db.audit.push({ id: ++seq.a, actor, action, student_id: studentId, detail: clone(detail) }); },
    async listAudit() { return clone(db.audit).reverse(); },
  };
}

module.exports = { createMemoryRepo };
