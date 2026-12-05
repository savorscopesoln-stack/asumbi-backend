/**
 * Student fees — business rules. Knows nothing about Express or SQL; it gets a repo
 * (services/studentFees/repo.js) and a notifier (notify.js).
 */
const crypto = require("crypto");
const { BANKS, getBank, MPESA_CHANNEL } = require("./banks");
const locks = require("./locks");
const mpesa = require("./providers/mpesa");
const pesapal = require("./providers/pesapal");
const { ADAPTERS } = require("./providers/bankIpn");
const { parseStatement } = require("./statementImport");
const { newVerifyCode } = require("./verifyCode");
const { toAmount, normalizeKePhone, normAdm, todayISO, addDaysISO, fmtKes, hookUrl, tenantEnv } = require("./util");

const MAX_MPESA = 250000; // M-Pesa single-transaction ceiling (KES)
const MANUAL_METHODS = { cash: "Cash", cheque: "Cheque", bank_slip: "Bank deposit slip", bank_transfer: "Bank transfer / PesaLink", other: "Other" };
const CHANNEL_LABELS = {
  mpesa_stk: "M-Pesa (prompt)",
  mpesa_c2b: "M-Pesa paybill",
  bank_ipn: "Bank",
  card: "Card / Pesapal",
  statement: "Statement import",
  manual: "Recorded by office",
};

const httpError = (status, message) => Object.assign(new Error(message), { status });

/* Payment matching uses a short-lived copy of the student list (admission no. + phone). */
const directoryCache = new Map(); // tenant → { exp, byAdm: Map, byPhone: Map<phone, student[]> }

function createFeesService({ repo, tenant = "default", notifier, now = () => new Date() }) {
  const notify = notifier || { notifyStudent: async () => {} };

  /* ---------------- helpers ---------------- */
  async function settings() {
    return repo.getSettings();
  }
  const dueCutoff = (s) => addDaysISO(todayISO(now()), -(Number(s.lock_grace_days) || 0));

  /* Round 8: a student admitted without an admission number (round 7: NULL or a PENDING-<login>
     placeholder) pays with the login ID until the number is assigned. */
  const realAdm = (s) => (s && s.admissionNo && !/^PENDING-/i.test(String(s.admissionNo)) ? String(s.admissionNo) : null);
  const payRef = (s) => realAdm(s) || (s && s.username ? String(s.username) : null) || (s && s.admissionNo) || null;

  async function directory() {
    const hit = directoryCache.get(tenant);
    if (hit && hit.exp > Date.now()) return hit;
    const list = await repo.studentDirectory();
    const byAdm = new Map();
    const byPhone = new Map();
    for (const s of list) {
      const k = normAdm(payRef(s));
      if (k) byAdm.set(k, s);
      const p = normalizeKePhone(s.phone);
      if (p) byPhone.set(p, [...(byPhone.get(p) || []), s]);
    }
    const value = { exp: Date.now() + 60 * 1000, byAdm, byPhone };
    directoryCache.set(tenant, value);
    return value;
  }

  /**
   * Finds the student a payment belongs to:
   *   1. the account / bill reference ("ADM123", "0123456789#ADM123", "ADM 123")
   *   2. an admission number anywhere in the narration
   *   3. the payer's phone, only if exactly one student has it
   */
  async function matchStudent({ accountRef, narration, phone }) {
    const dir = await directory();
    const tryToken = (t) => {
      const k = normAdm(t);
      return k && k.length >= 2 ? dir.byAdm.get(k) : null;
    };
    if (accountRef) {
      const whole = tryToken(accountRef);
      if (whole) return { student: whole, matchedBy: "account reference" };
      for (const part of String(accountRef).split(/[#*:;,|\s]+/)) {
        const s = tryToken(part);
        if (s) return { student: s, matchedBy: "account reference" };
      }
    }
    if (narration) {
      // Single words first, then 2–4 neighbouring words joined ("ATT 2023 101" → ATT2023101),
      // because banks often break a reference up with spaces.
      const words = String(narration).split(/[\s,;:#*|()]+/).filter(Boolean);
      for (let size = 1; size <= 4; size++) {
        for (let i = 0; i + size <= words.length; i++) {
          const s = tryToken(words.slice(i, i + size).join(""));
          if (s) return { student: s, matchedBy: "narration" };
        }
      }
    }
    const p = normalizeKePhone(phone);
    if (p && (dir.byPhone.get(p) || []).length === 1) return { student: dir.byPhone.get(p)[0], matchedBy: "phone number" };
    return { student: null, matchedBy: null };
  }

  async function totalsFor(studentId, s) {
    return repo.getTotals(studentId, dueCutoff(s || (await settings())));
  }

  /** Lock state for one student (cached 30 s; payments clear the cache). */
  async function access(studentId) {
    const cached = locks.cacheGet(tenant, studentId);
    if (cached) return cached;
    const s = await settings();
    const [totals, override] = await Promise.all([totalsFor(studentId, s), repo.getOverride(studentId)]);
    const result = locks.evaluateLock({ settings: s, totals, override, today: todayISO(now()) });
    locks.cacheSet(tenant, studentId, result);
    return result;
  }

  async function wasLocked(studentId) {
    try { return (await access(studentId)).locked; } catch { return false; }
  }

  /* ---------------- recording payments (every channel ends here) ---------------- */
  /**
   * p: { student_id?, amount, channel, provider, provider_ref, bank_key?, account_ref?, narration?,
   *      payer_name?, payer_phone?, paid_at?, raw?, recorded_by? }
   * Idempotent on (provider, provider_ref). Returns { payment, duplicate, matchedBy }.
   */
  async function recordPayment(p) {
    const amount = toAmount(p.amount);
    if (!amount || amount <= 0) throw httpError(400, "Payment amount must be more than zero.");
    if (!p.provider || !p.provider_ref) throw httpError(400, "Payment reference is missing.");

    let studentId = p.student_id || null;
    let matchedBy = studentId ? "direct" : null;
    if (!studentId) {
      const m = await matchStudent({ accountRef: p.account_ref, narration: p.narration, phone: p.payer_phone });
      studentId = m.student ? m.student.id : null;
      matchedBy = m.matchedBy;
    }
    const lockedBefore = studentId ? await wasLocked(studentId) : false;

    const { payment, duplicate } = await repo.insertPayment({
      ...p,
      amount,
      student_id: studentId,
      status: studentId ? "confirmed" : "unmatched",
      paid_at: p.paid_at || now(),
      provider_ref: String(p.provider_ref).slice(0, 100),
    });
    if (duplicate) return { payment, duplicate: true, matchedBy };

    await repo.audit(p.recorded_by || `system:${p.provider}`, "payment_recorded", studentId, {
      id: payment.id, amount, channel: p.channel, provider: p.provider, ref: p.provider_ref, matchedBy, status: payment.status,
    });
    if (studentId) await afterPaymentConfirmed(studentId, payment, lockedBefore);
    return { payment, duplicate: false, matchedBy };
  }

  async function afterPaymentConfirmed(studentId, payment, lockedBefore) {
    locks.invalidate(tenant, studentId);
    const s = await settings();
    if (!s.notify_on_payment) return;
    const [student, now2] = await Promise.all([repo.getStudent(studentId), access(studentId)]);
    if (!student) return;
    const balanceText = now2.balance > 0 ? `Balance: ${fmtKes(now2.balance)}.` : now2.balance < 0 ? `Credit: ${fmtKes(-now2.balance)}.` : "Your fees are fully paid.";
    const restored = lockedBefore && !now2.locked;
    await notify.notifyStudent(student, {
      title: "Fee payment received",
      message: `${fmtKes(payment.amount)} received (ref ${payment.provider_ref}). ${balanceText}${restored ? " All features are available again." : ""}`,
      sms: s.notify_sms,
      smsText: `${s.school_name || "School"}: ${fmtKes(payment.amount)} fee payment received, ref ${payment.provider_ref}. ${balanceText}`,
    });
  }

  /* ---------------- student view ---------------- */
  async function publicChannels() {
    const saved = new Map((await repo.listChannels()).map((c) => [c.channel_key, c]));
    const out = [];
    const mp = saved.get("mpesa");
    const stk = mpesa.isConfigured(tenant);
    const shortcode = (mp && mp.paybill) || (stk ? mpesa.cfg(tenant).shortcode : null);
    if (stk || (mp && mp.enabled && shortcode)) {
      out.push({
        key: "mpesa", kind: "mpesa", name: "M-Pesa", stk,
        paybill: mpesa.cfg(tenant).type === "till" ? null : shortcode,
        till: mpesa.cfg(tenant).type === "till" ? mpesa.cfg(tenant).till : null,
        accountFormat: (mp && mp.account_format) || "{admNo}",
      });
    }
    for (const b of BANKS) {
      const c = saved.get(b.key);
      if (!c || !c.enabled || !c.account_number) continue;
      out.push({
        key: b.key, kind: "bank", name: b.name,
        paybill: c.paybill || b.paybill || null,
        accountName: c.account_name || "", accountNumber: c.account_number, branch: c.branch || "",
        accountFormat: c.account_format || "{account}",
      });
    }
    if (pesapal.isConfigured(tenant)) out.push({ key: "card", kind: "card", name: "Card or bank checkout (Pesapal)" });
    return out;
  }

  async function studentSummary(studentId) {
    const student = await repo.getStudent(studentId);
    if (!student) throw httpError(404, "Student not found.");
    const s = await settings();
    const [totals, charges, payments, intents, acc, channels] = await Promise.all([
      totalsFor(studentId, s),
      repo.listCharges(studentId),
      repo.listPayments({ studentId, limit: 200 }),
      repo.listIntents(studentId, 5),
      access(studentId),
      publicChannels(),
    ]);
    return {
      student: { id: student.id, name: student.name, admissionNo: realAdm(student), payRef: payRef(student), studentClass: student.studentClass, phone: student.phone || "" },
      currency: s.currency || "KES",
      schoolName: s.school_name || "",
      totals: { charged: totals.charged, paid: totals.paid, balance: round2(totals.charged - totals.paid), overdue: acc.overdue },
      access: { locked: acc.locked, features: acc.features, message: acc.message, reason: acc.reason },
      lockableFeatures: locks.LOCKABLE_FEATURES,
      charges: charges.filter((c) => c.status === "active"),
      payments: payments.filter((p) => p.status !== "unmatched").map(publicPayment),
      pending: intents.filter((i) => i.status === "pending").map(publicIntent),
      channels,
    };
  }

  /* ---------------- M-Pesa STK push ---------------- */
  async function startStk(studentId, { phone, amount }) {
    const student = await repo.getStudent(studentId);
    if (!student) throw httpError(404, "Student not found.");
    const msisdn = normalizeKePhone(phone);
    if (!msisdn) throw httpError(400, "Enter a Safaricom number like 0712 345 678.");
    const amt = toAmount(amount);
    if (!amt || amt < 1) throw httpError(400, "Enter an amount of at least KES 1.");
    if (amt !== Math.round(amt)) throw httpError(400, "M-Pesa takes whole shillings only.");
    if (amt > MAX_MPESA) throw httpError(400, `M-Pesa allows up to ${fmtKes(MAX_MPESA)} per payment. Split it into smaller payments.`);
    if (!mpesa.isConfigured(tenant)) throw httpError(503, "M-Pesa payments are not set up for this school yet.");

    const intent = await repo.createIntent({
      student_id: studentId, amount: amt, channel: "mpesa_stk", phone: msisdn,
      merchant_ref: `STK${studentId}-${Date.now().toString(36)}${crypto.randomBytes(3).toString("hex")}`,
    });
    try {
      const r = await mpesa.stkPush(tenant, {
        phone: msisdn,
        amount: amt,
        accountRef: payRef(student) || `STD${studentId}`,
        description: "School fees",
        callbackUrl: hookUrl(tenant, "stk"),
      });
      const updated = await repo.updateIntent(intent.id, { provider_request_id: r.checkoutRequestId, result_desc: r.customerMessage || "Check your phone and enter your M-Pesa PIN." });
      return publicIntent(updated);
    } catch (e) {
      await repo.updateIntent(intent.id, { status: "failed", result_desc: e.message });
      throw httpError(e.status || 502, e.message || "M-Pesa could not send the prompt.");
    }
  }

  async function handleStkCallback(body) {
    const r = mpesa.parseStkCallback(body);
    if (!r) return { ok: false, reason: "not an STK callback" };
    const intent = await repo.getIntentByRequestId(r.checkoutRequestId);
    if (r.state !== "success") {
      if (intent) await repo.updateIntent(intent.id, { status: r.state === "cancelled" ? "cancelled" : "failed", result_desc: r.resultDesc }, { onlyIfPending: true });
      return { ok: true, state: r.state };
    }
    if (!r.receipt || !r.amount) return { ok: false, reason: "success callback without receipt/amount" };
    const res = await recordPayment({
      student_id: intent ? intent.student_id : null,
      amount: r.amount,
      channel: "mpesa_stk",
      provider: "mpesa",
      provider_ref: r.receipt,
      account_ref: intent ? intent.merchant_ref : null,
      payer_phone: r.phone,
      narration: "M-Pesa prompt payment",
      paid_at: r.paidAt,
      raw: body,
    });
    if (intent) await repo.updateIntent(intent.id, { status: "completed", payment_id: res.payment.id, result_desc: `Paid · ${r.receipt}` });
    return { ok: true, state: "success", paymentId: res.payment.id, duplicate: res.duplicate };
  }

  /** Student polls this while waiting for the PIN; after ~20 s we also ask Safaricom directly. */
  async function intentStatus(studentId, intentId) {
    let intent = await repo.getIntent(intentId);
    if (!intent || intent.student_id !== studentId) throw httpError(404, "Payment not found.");
    const ageMs = now().getTime() - new Date(intent.created_at).getTime();
    if (intent.status === "pending" && intent.channel === "mpesa_stk" && intent.provider_request_id && ageMs > 20000) {
      try {
        const q = await mpesa.stkQuery(tenant, intent.provider_request_id);
        if (q.state === "cancelled" || q.state === "failed") {
          intent = (await repo.updateIntent(intent.id, { status: q.state, result_desc: q.resultDesc }, { onlyIfPending: true })) || (await repo.getIntent(intent.id));
        } else if (q.state === "success") {
          intent = (await repo.updateIntent(intent.id, { result_desc: "Approved on the phone — waiting for M-Pesa's confirmation." })) || intent;
        }
      } catch {
        /* keep polling */
      }
    }
    if (intent.status === "pending" && ageMs > 10 * 60 * 1000) {
      intent = (await repo.updateIntent(intent.id, { status: "failed", result_desc: "No answer from M-Pesa. If money left your account, it will show here once the school receives it." }, { onlyIfPending: true })) || intent;
    }
    if (intent.channel === "card" && intent.status === "pending" && intent.provider_request_id && ageMs > 5000) {
      await syncPesapal(intent.provider_request_id).catch(() => {});
      intent = await repo.getIntent(intent.id);
    }
    return publicIntent(intent);
  }

  /* ---------------- M-Pesa C2B (paid from the M-Pesa menu) ---------------- */
  async function handleC2BConfirmation(body) {
    const p = mpesa.parseC2B(body);
    if (!p) return { ok: false };
    const res = await recordPayment(p);
    return { ok: true, paymentId: res.payment.id, status: res.payment.status, duplicate: res.duplicate };
  }
  /** Validation (only if Safaricom enabled external validation on the shortcode): accept unless the amount is silly. */
  function c2bValidation(body) {
    const amount = Number(body && body.TransAmount);
    if (!amount || amount <= 0) return { ResultCode: "C2B00013", ResultDesc: "Rejected" };
    return { ResultCode: "0", ResultDesc: "Accepted" };
  }

  /* ---------------- bank IPNs ---------------- */
  async function handleBankIpn(bankKey, req) {
    const bank = getBank(bankKey);
    if (!bank) throw httpError(404, "Unknown bank");
    const adapter = ADAPTERS[bank.api] || ADAPTERS.generic;
    const ch = await repo.getChannel(bank.key);
    if (!ch || !ch.ipn_enabled) throw httpError(403, `Real-time notifications from ${bank.name} are switched off in Banks & channels.`);
    const auth = adapter.verify(req, tenant, bank.key);
    if (!auth.ok) throw httpError(401, "Bank notification failed authentication");
    const p = adapter.parse(req.body || {}, bank.key, ch.ipn_field_map);
    if (!p) throw httpError(400, "Notification is missing a reference or amount");
    if (p.ignore) return { ack: adapter.ack(req.body), ignored: p.reason };
    // The school's account number appears in some payloads as the reference — drop it so the
    // admission number (if any) is what gets matched.
    if (p.account_ref && ch.account_number && normAdm(p.account_ref) === normAdm(ch.account_number)) p.account_ref = null;
    if (p.account_ref && ch.account_number && String(p.account_ref).includes(ch.account_number)) {
      p.account_ref = String(p.account_ref).replace(ch.account_number, " ").trim();
    }
    const res = await recordPayment({ ...p, provider: bank.key });
    return { ack: adapter.ack(req.body), paymentId: res.payment.id, status: res.payment.status, duplicate: res.duplicate };
  }

  /* ---------------- Card / Pesapal ---------------- */
  async function startCard(studentId, { amount, email, phone, returnUrl }) {
    const student = await repo.getStudent(studentId);
    if (!student) throw httpError(404, "Student not found.");
    const amt = toAmount(amount);
    if (!amt || amt < 10) throw httpError(400, "Enter an amount of at least KES 10.");
    if (!pesapal.isConfigured(tenant)) throw httpError(503, "Card payments are not set up for this school yet.");
    const intent = await repo.createIntent({
      student_id: studentId, amount: amt, channel: "card", phone: normalizeKePhone(phone),
      merchant_ref: `CRD${studentId}-${Date.now().toString(36)}${crypto.randomBytes(3).toString("hex")}`,
    });
    const [first, ...rest] = String(student.name || "Student").split(" ");
    try {
      const r = await pesapal.submitOrder(tenant, {
        merchantRef: intent.merchant_ref,
        amount: amt,
        description: `School fees ${payRef(student) || ""}`.trim(),
        callbackUrl: safeReturnUrl(returnUrl),
        ipnUrl: hookUrl(tenant, "pesapal"),
        email, phone: normalizeKePhone(phone) || undefined, firstName: first, lastName: rest.join(" ") || undefined,
      });
      await repo.updateIntent(intent.id, { provider_request_id: r.orderTrackingId, result_desc: "Waiting for the card payment" });
      return { intentId: intent.id, redirectUrl: r.redirectUrl };
    } catch (e) {
      await repo.updateIntent(intent.id, { status: "failed", result_desc: e.message });
      throw httpError(e.status || 502, e.message);
    }
  }
  function safeReturnUrl(u) {
    const app = String(tenantEnv(tenant, "FEES_APP_URL") || tenantEnv(tenant, "FRONTEND_URL") || "").replace(/\/+$/, "");
    if (u && app && String(u).startsWith(app + "/")) return u;
    return `${app}/student/fees?card=done`;
  }
  async function syncPesapal(orderTrackingId) {
    const intent = await repo.getIntentByRequestId(orderTrackingId);
    const st = await pesapal.getStatus(tenant, orderTrackingId);
    if (st.state === "success") {
      const res = await recordPayment({
        student_id: intent ? intent.student_id : null,
        amount: st.amount || (intent && intent.amount),
        channel: "card",
        provider: "pesapal",
        provider_ref: st.confirmationCode || orderTrackingId,
        account_ref: intent ? intent.merchant_ref : st.merchantRef,
        narration: [st.method, st.account].filter(Boolean).join(" · ") || "Pesapal",
        paid_at: st.paidAt,
        raw: { orderTrackingId, status: st },
      });
      if (intent) await repo.updateIntent(intent.id, { status: "completed", payment_id: res.payment.id, result_desc: `Paid · ${st.method || "card"}` });
      return { state: "success", paymentId: res.payment.id };
    }
    if (st.state === "failed" && intent) await repo.updateIntent(intent.id, { status: "failed", result_desc: st.description || "Card payment failed" }, { onlyIfPending: true });
    if (st.state === "reversed") {
      const existing = await repo.getPaymentByRef("pesapal", st.confirmationCode || orderTrackingId);
      if (existing && existing.status !== "reversed") await reversePayment(existing.id, "Reversed by Pesapal", "system:pesapal");
    }
    return { state: st.state };
  }

  /* ---------------- admin: balances & students ---------------- */
  async function balances({ search, studentClass, filter = "all" }) {
    const s = await settings();
    const rows = await repo.listBalances({ search, studentClass, dueCutoff: dueCutoff(s) });
    const today = todayISO(now());
    const out = rows.map((r) => {
      const acc = locks.evaluateLock({ settings: s, totals: r, override: r.override, today });
      return {
        id: r.id, name: r.name, admissionNo: r.admissionNo, username: r.username, studentClass: r.studentClass, phone: r.phone,
        charged: r.charged, paid: r.paid, balance: acc.balance, overdue: acc.overdue, lastPaidAt: r.lastPaidAt || null,
        locked: acc.locked, lockReason: acc.reason, override: r.override,
      };
    });
    const f = {
      owing: (x) => x.balance > 0,
      overdue: (x) => x.overdue > 0,
      locked: (x) => x.locked,
      credit: (x) => x.balance < 0,
      clear: (x) => x.balance <= 0,
    }[filter];
    return f ? out.filter(f) : out;
  }

  async function overview() {
    const [o, all] = await Promise.all([repo.overview(), balances({ filter: "all" })]);
    const owing = all.filter((x) => x.balance > 0);
    return {
      ...o,
      outstanding: round2(owing.reduce((a, x) => a + x.balance, 0)),
      studentsOwing: owing.length,
      studentsLocked: all.filter((x) => x.locked).length,
      studentsTotal: all.length,
      collectionRate: o.charged > 0 ? Math.round((o.collected / o.charged) * 1000) / 10 : null,
      byChannel: o.byChannel.map((c) => ({ ...c, label: CHANNEL_LABELS[c.channel] || c.channel })),
    };
  }

  async function studentStatement(studentId) {
    const sum = await studentSummary(studentId);
    const [override, allPayments] = await Promise.all([repo.getOverride(studentId), repo.listPayments({ studentId, limit: 500 })]);
    return { ...sum, override, payments: allPayments.map(publicPayment) };
  }

  /* ---------------- admin: charges ---------------- */
  async function addCharges({ classes = [], studentIds = [], items = [], term, academic_year, due_date, notifyStudents = true }, by) {
    const cleanItems = (items || [])
      .map((i) => ({ description: String(i.description || "").trim().slice(0, 200), category: i.category ? String(i.category).slice(0, 60) : null, amount: toAmount(i.amount) }))
      .filter((i) => i.description && i.amount);
    if (!cleanItems.length) throw httpError(400, "Add at least one fee item with a description and amount.");
    if (cleanItems.some((i) => i.amount === 0)) throw httpError(400, "Fee items cannot be zero.");
    if (due_date && !/^\d{4}-\d{2}-\d{2}$/.test(due_date)) throw httpError(400, "Due date must be a date.");
    const ids = await repo.studentIdsForBilling({ classes: classes.map(String), studentIds: studentIds.map(Number).filter(Boolean) });
    if (!ids.length) throw httpError(400, "No active students match the classes / students you picked.");
    const batchId = `B${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
    const rows = [];
    for (const sid of ids) for (const it of cleanItems) rows.push({ student_id: sid, ...it, term: term || null, academic_year: academic_year || null, due_date: due_date || null });
    await repo.addCharges(rows, { by, batchId });
    locks.invalidate(tenant);
    const total = cleanItems.reduce((a, i) => a + i.amount, 0);
    await repo.audit(by, "charges_added", ids.length === 1 ? ids[0] : null, { batchId, students: ids.length, items: cleanItems, term, academic_year, due_date });
    if (notifyStudents) {
      const dir = await directory();
      const byId = new Map([...dir.byAdm.values()].map((x) => [x.id, x]));
      for (const sid of ids) {
        const st = byId.get(sid) || { id: sid };
        await notify.notifyStudent(st, {
          title: "New fees charge",
          message: `${cleanItems.map((i) => i.description).join(", ")}: ${fmtKes(total)}${due_date ? `, due ${due_date}` : ""}.`,
          sms: false,
        });
      }
    }
    return { batchId, students: ids.length, charges: rows.length, totalPerStudent: total };
  }
  async function voidCharge(id, reason, by) {
    if (!reason || String(reason).trim().length < 3) throw httpError(400, "Give a reason for removing the charge.");
    const c = await repo.voidCharge(id, String(reason).trim(), by);
    if (!c) throw httpError(404, "Charge not found or already removed.");
    locks.invalidate(tenant, c.student_id);
    await repo.audit(by, "charge_voided", c.student_id, { id, amount: c.amount, reason });
    return c;
  }
  async function voidBatch(batchId, reason, by) {
    if (!reason || String(reason).trim().length < 3) throw httpError(400, "Give a reason for removing the charges.");
    const ids = await repo.voidBatch(batchId, String(reason).trim(), by);
    if (!ids.length) throw httpError(404, "No active charges in that batch.");
    locks.invalidate(tenant);
    await repo.audit(by, "batch_voided", null, { batchId, count: ids.length, reason });
    return { voided: ids.length };
  }

  /* ---------------- admin: payments ---------------- */
  async function manualPayment({ student_id, amount, method = "cash", reference, paid_at, bank_key, note }, by) {
    const student = await repo.getStudent(Number(student_id));
    if (!student) throw httpError(400, "Pick the student this payment is for.");
    if (!MANUAL_METHODS[method]) throw httpError(400, "Unknown payment method.");
    const ref = String(reference || "").trim();
    if (method !== "cash" && !ref) throw httpError(400, "Enter the cheque / slip / transfer reference.");
    const paidAt = paid_at ? new Date(paid_at.length === 10 ? `${paid_at}T12:00:00+03:00` : paid_at) : now();
    if (Number.isNaN(paidAt.getTime()) || paidAt.getTime() > now().getTime() + 60000) throw httpError(400, "Payment date can't be in the future.");
    const res = await recordPayment({
      student_id: student.id,
      amount,
      channel: "manual",
      provider: method === "bank_transfer" || method === "bank_slip" ? (getBank(bank_key) ? bank_key : "manual") : "manual",
      bank_key: getBank(bank_key) ? bank_key : null,
      provider_ref: ref ? `${method.toUpperCase()}-${ref}` : `CASH-${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(2).toString("hex").toUpperCase()}`,
      narration: [MANUAL_METHODS[method], note].filter(Boolean).join(" · "),
      paid_at: paidAt,
      recorded_by: by,
    });
    if (res.duplicate) throw httpError(409, `That reference is already recorded (receipt FR-${String(res.payment.id).padStart(6, "0")}).`);
    return publicPayment(res.payment);
  }
  async function allocatePayment(paymentId, studentId, by) {
    const student = await repo.getStudent(Number(studentId));
    if (!student) throw httpError(400, "Pick a student.");
    const lockedBefore = await wasLocked(student.id);
    const p = await repo.allocatePayment(paymentId, student.id, by);
    if (!p) throw httpError(409, "This payment is not waiting to be matched any more.");
    await repo.audit(by, "payment_allocated", student.id, { id: paymentId, amount: p.amount, ref: p.provider_ref });
    await afterPaymentConfirmed(student.id, p, lockedBefore);
    return publicPayment(p);
  }
  async function reversePayment(paymentId, reason, by) {
    if (!reason || String(reason).trim().length < 3) throw httpError(400, "Give a reason for reversing the payment.");
    const p = await repo.reversePayment(paymentId, String(reason).trim(), by);
    if (!p) throw httpError(409, "Payment not found or already reversed.");
    if (p.student_id) locks.invalidate(tenant, p.student_id);
    await repo.audit(by, "payment_reversed", p.student_id, { id: paymentId, amount: p.amount, ref: p.provider_ref, reason });
    return publicPayment(p);
  }

  /* ---------------- admin: locks ---------------- */
  async function saveLockSettings(input, by) {
    const cur = await settings();
    const next = {
      ...cur,
      school_name: input.school_name !== undefined ? String(input.school_name).slice(0, 200) : cur.school_name,
      lock_enabled: input.lock_enabled !== undefined ? !!input.lock_enabled : cur.lock_enabled,
      lock_features: input.lock_features !== undefined ? locks.cleanFeatures(input.lock_features) : cur.lock_features,
      lock_mode: input.lock_mode === "percent" ? "percent" : input.lock_mode === "amount" ? "amount" : cur.lock_mode,
      lock_threshold: input.lock_threshold !== undefined ? Math.max(0, toAmount(input.lock_threshold) || 0) : cur.lock_threshold,
      registration_min_percent: input.registration_min_percent !== undefined ? Math.min(100, Math.max(0, Number(input.registration_min_percent) || 0)) : (cur.registration_min_percent || 0),
      lock_grace_days: input.lock_grace_days !== undefined ? Math.min(365, Math.max(0, parseInt(input.lock_grace_days, 10) || 0)) : cur.lock_grace_days,
      lock_message: input.lock_message !== undefined ? String(input.lock_message).slice(0, 500) : cur.lock_message,
      notify_on_payment: input.notify_on_payment !== undefined ? !!input.notify_on_payment : cur.notify_on_payment,
      notify_sms: input.notify_sms !== undefined ? !!input.notify_sms : cur.notify_sms,
      reminders_enabled: input.reminders_enabled !== undefined ? !!input.reminders_enabled : cur.reminders_enabled,
      reminder_every_days: input.reminder_every_days !== undefined ? Math.min(60, Math.max(1, parseInt(input.reminder_every_days, 10) || 7)) : cur.reminder_every_days,
    };
    if (next.lock_mode === "percent" && next.lock_threshold > 100) throw httpError(400, "Percentage must be 100 or less.");
    if (next.lock_enabled && !next.lock_features.length) throw httpError(400, "Pick at least one feature to lock, or switch locks off.");
    await repo.saveSettings(next, by);
    locks.invalidate(tenant);
    await repo.audit(by, "settings_saved", null, {
      lock_enabled: next.lock_enabled, lock_features: next.lock_features, lock_mode: next.lock_mode,
      lock_threshold: next.lock_threshold, lock_grace_days: next.lock_grace_days, registration_min_percent: next.registration_min_percent,
    });
    return settings();
  }
  async function setOverride(studentId, { mode, until_date, reason }, by) {
    const student = await repo.getStudent(Number(studentId));
    if (!student) throw httpError(404, "Student not found.");
    if (mode === "auto") {
      await repo.clearOverride(student.id);
    } else {
      if (mode !== "lock" && mode !== "unlock") throw httpError(400, "Choose lock, unlock or automatic.");
      if (until_date && (!/^\d{4}-\d{2}-\d{2}$/.test(until_date) || until_date < todayISO(now()))) throw httpError(400, "The end date must be today or later.");
      if (!reason || String(reason).trim().length < 3) throw httpError(400, "Give a reason (it is kept in the audit log).");
      await repo.setOverride(student.id, { mode, until_date: until_date || null, reason: String(reason).trim() }, by);
    }
    locks.invalidate(tenant, student.id);
    await repo.audit(by, "lock_override", student.id, { mode, until_date: until_date || null, reason });
    const acc = await access(student.id);
    if (mode === "lock" && acc.locked) {
      await notify.notifyStudent(student, { title: "Some features are paused", message: acc.message });
    } else if (mode === "unlock") {
      await notify.notifyStudent(student, {
        title: "Access restored",
        message: until_date ? `The fees office has restored your access until ${until_date}.` : "The fees office has restored your access.",
      });
    }
    return acc;
  }

  /* ---------------- admin: reminders ---------------- */
  async function sendReminders({ filter = "overdue", minBalance = 0, sms } = {}, by) {
    const s = await settings();
    const rows = (await balances({ filter: filter === "locked" ? "locked" : filter === "owing" ? "owing" : "overdue" })).filter(
      (r) => r.balance > (toAmount(minBalance) || 0)
    );
    const useSms = sms === undefined ? s.notify_sms : !!sms;
    for (const r of rows) {
      await notify.notifyStudent(
        { id: r.id, phone: r.phone },
        {
          title: r.locked ? "Fees overdue: some features are paused" : "Fees reminder",
          message: `Your fees balance is ${fmtKes(r.balance)}${r.overdue > 0 ? ` (${fmtKes(r.overdue)} overdue)` : ""}. Pay on the Fees page by M-Pesa or bank.`,
          sms: useSms,
          smsText: (() => { const ref = payRef(r); return `${s.school_name || "School"}: fees balance for ${r.name}${realAdm(r) ? ` (${realAdm(r)})` : ""} is ${fmtKes(r.balance)}. Pay via M-Pesa or bank${ref ? `, account ${ref}` : ""}.`; })(),
        }
      );
    }
    await repo.markReminderSent();
    await repo.audit(by || "system:reminders", "reminders_sent", null, { filter, count: rows.length, sms: useSms });
    return { sent: rows.length, sms: useSms };
  }

  /* ---------------- admin: channels ---------------- */
  async function listChannels() {
    const saved = new Map((await repo.listChannels()).map((c) => [c.channel_key, c]));
    const m = mpesa.cfg(tenant);
    const mp = saved.get("mpesa") || {};
    return {
      mpesa: {
        ...MPESA_CHANNEL,
        configured: mpesa.isConfigured(tenant),
        env: m.env,
        type: m.type,
        shortcode: m.shortcode || null,
        till: m.till || null,
        enabled: mp.enabled !== undefined ? mp.enabled : mpesa.isConfigured(tenant),
        paybill: mp.paybill || m.shortcode || "",
        account_format: mp.account_format || "{admNo}",
        hooks: { stk: hookUrl(tenant, "stk"), c2bConfirm: hookUrl(tenant, "c2b-confirm"), c2bValidate: hookUrl(tenant, "c2b-validate") },
      },
      card: { configured: pesapal.isConfigured(tenant), env: pesapal.cfg(tenant).base.includes("cybqa") ? "sandbox" : "production", ipn: hookUrl(tenant, "pesapal") },
      banks: BANKS.map((b) => {
        const c = saved.get(b.key) || {};
        return {
          ...b,
          enabled: !!c.enabled,
          account_name: c.account_name || "",
          account_number: c.account_number || "",
          branch: c.branch || "",
          paybill: c.paybill || b.paybill || "",
          account_format: c.account_format || "{account}",
          ipn_enabled: !!c.ipn_enabled,
          ipn_field_map: c.ipn_field_map || null,
          notes: c.notes || "",
          ipnUrl: hookUrl(tenant, `bank-${b.key}`),
          updated_at: c.updated_at || null,
        };
      }),
    };
  }
  async function saveChannel(key, input, by) {
    const k = String(key).toLowerCase();
    if (k !== "mpesa" && !getBank(k)) throw httpError(404, "Unknown channel.");
    const accountFormat = String(input.account_format || (k === "mpesa" ? "{admNo}" : "{account}")).slice(0, 100);
    if (!/\{(account|admNo)\}/.test(accountFormat)) throw httpError(400, "The account format must contain {account} or {admNo}.");
    if (input.enabled && k !== "mpesa" && !String(input.account_number || "").trim()) throw httpError(400, "Enter the school's account number before switching this bank on.");
    if (input.paybill && !/^\d{5,7}$/.test(String(input.paybill).trim())) throw httpError(400, "Paybill numbers are 5–7 digits.");
    let fieldMap = null;
    if (input.ipn_field_map) {
      fieldMap = typeof input.ipn_field_map === "string" ? safeJson(input.ipn_field_map) : input.ipn_field_map;
      if (!fieldMap || typeof fieldMap !== "object" || Array.isArray(fieldMap)) throw httpError(400, "Field map must be a JSON object, e.g. {\"reference\":\"txn.id\"}.");
    }
    await repo.saveChannel(k, {
      enabled: !!input.enabled,
      account_name: String(input.account_name || "").trim().slice(0, 150),
      account_number: String(input.account_number || "").replace(/\s+/g, "").slice(0, 60),
      branch: String(input.branch || "").trim().slice(0, 100),
      paybill: String(input.paybill || "").trim(),
      account_format: accountFormat,
      ipn_enabled: !!input.ipn_enabled,
      ipn_field_map: fieldMap,
      notes: String(input.notes || "").slice(0, 300),
    }, by);
    await repo.audit(by, "channel_saved", null, { key: k, enabled: !!input.enabled, ipn_enabled: !!input.ipn_enabled });
    return listChannels();
  }
  async function registerC2B(by) {
    const r = await mpesa.registerC2BUrls(tenant, { confirmationUrl: hookUrl(tenant, "c2b-confirm"), validationUrl: hookUrl(tenant, "c2b-validate") });
    await repo.audit(by, "c2b_registered", null, { response: r && (r.ResponseDescription || r.ResponseCode) });
    return r;
  }

  /* ---------------- admin: statement import ---------------- */
  async function previewStatement(buffer, filename, source) {
    const src = String(source || "").toLowerCase();
    if (src !== "mpesa" && !getBank(src)) throw httpError(400, "Pick the bank (or M-Pesa) this statement is from.");
    const parsed = parseStatement(buffer, filename);
    const channel = src === "mpesa" ? null : await repo.getChannel(src);
    const out = [];
    for (const r of parsed.rows) {
      let accountRef = r.accountRef;
      if (channel && channel.account_number && accountRef && normAdm(accountRef) === normAdm(channel.account_number)) accountRef = "";
      const m = await matchStudent({ accountRef, narration: `${r.narration} ${r.payer}`, phone: null });
      const existing = await repo.getPaymentByRef(src, r.reference);
      out.push({
        ...r,
        date: r.date.toISOString(),
        student: m.student ? { id: m.student.id, name: m.student.name, admissionNo: m.student.admissionNo, studentClass: m.student.studentClass } : null,
        matchedBy: m.matchedBy,
        alreadyImported: !!existing,
      });
    }
    return {
      source: src, filename, columns: parsed.columns, skipped: parsed.skipped, rows: out,
      summary: {
        lines: out.length,
        matched: out.filter((x) => x.student && !x.alreadyImported).length,
        unmatched: out.filter((x) => !x.student && !x.alreadyImported).length,
        alreadyImported: out.filter((x) => x.alreadyImported).length,
        total: round2(out.filter((x) => !x.alreadyImported).reduce((a, x) => a + x.amount, 0)),
      },
    };
  }
  /** rows: [{ reference, amount, date, narration, payer, accountRef, student_id|null }] — unmatched rows go to the "to match" queue. */
  async function commitStatement(source, rows, by) {
    const src = String(source || "").toLowerCase();
    if (src !== "mpesa" && !getBank(src)) throw httpError(400, "Unknown statement source.");
    if (!Array.isArray(rows) || !rows.length) throw httpError(400, "Nothing selected to import.");
    if (rows.length > 5000) throw httpError(400, "Import at most 5,000 lines at a time.");
    let imported = 0, unmatched = 0, duplicates = 0;
    for (const r of rows) {
      const res = await recordPayment({
        student_id: r.student_id ? Number(r.student_id) : null,
        amount: r.amount,
        channel: "statement",
        provider: src,
        bank_key: src === "mpesa" ? null : src,
        provider_ref: String(r.reference || "").trim(),
        account_ref: r.accountRef || null,
        narration: r.narration || null,
        payer_name: r.payer || null,
        paid_at: r.date ? new Date(r.date) : now(),
        recorded_by: by,
      });
      if (res.duplicate) duplicates++;
      else if (res.payment.status === "unmatched") unmatched++;
      else imported++;
    }
    await repo.audit(by, "statement_imported", null, { source: src, imported, unmatched, duplicates });
    return { imported, unmatched, duplicates };
  }

  return {
    // shared
    settings, access, matchStudent, recordPayment,
    // student
    studentSummary, startStk, intentStatus, startCard,
    // hooks
    handleStkCallback, handleC2BConfirmation, c2bValidation, handleBankIpn, syncPesapal,
    // admin
    overview, balances, studentStatement, addCharges, voidCharge, voidBatch, listBatches: () => repo.listBatches(),
    listPayments: async (f) => (await repo.listPayments(f)).map(publicPayment),
    manualPayment, allocatePayment, reversePayment,
    saveLockSettings, setOverride, sendReminders,
    listChannels, saveChannel, registerC2B,
    previewStatement, commitStatement,
    listAudit: (n) => repo.listAudit(n),
    listClasses: () => repo.listClasses(),
    getPayment: (id) => repo.getPayment(id),
    /** Verification code for a payment's receipt (created on first print, then fixed). */
    receiptCode: async (id) => {
      for (let i = 0; i < 4; i++) {
        try { return await repo.ensureVerifyCode(id, newVerifyCode()); } catch (e) { if (i === 3) throw e; } // unique clash: retry
      }
      return null;
    },
    getStudent: (id) => repo.getStudent(id),
    /** The payment channels students see (M-Pesa paybill / till, banks, card) — printed on fee structures. */
    paymentChannels: () => publicChannels(),
    batchItems: (batchId) => repo.batchItems(String(batchId || "").slice(0, 40)),
  };
}

const round2 = (n) => Math.round(n * 100) / 100;
const safeJson = (s) => { try { return JSON.parse(s); } catch { return null; } };

function publicPayment(p) {
  if (!p) return p;
  return {
    id: p.id,
    receiptNo: `FR-${String(p.id).padStart(6, "0")}`,
    student_id: p.student_id,
    student_name: p.student_name,
    admission_no: p.admission_no,
    student_class: p.student_class,
    amount: Number(p.amount),
    channel: p.channel,
    channelLabel: CHANNEL_LABELS[p.channel] || p.channel,
    provider: p.provider,
    bank_key: p.bank_key || null,
    bankName: p.bank_key ? (getBank(p.bank_key) || {}).name || p.bank_key : p.provider === "mpesa" ? "M-Pesa" : null,
    reference: p.provider_ref,
    account_ref: p.account_ref,
    payer_name: p.payer_name,
    payer_phone: p.payer_phone,
    narration: p.narration,
    status: p.status,
    paid_at: p.paid_at,
    recorded_by: p.recorded_by,
    reversed_reason: p.reversed_reason,
  };
}
function publicIntent(i) {
  if (!i) return i;
  return { id: i.id, amount: Number(i.amount), channel: i.channel, phone: i.phone, status: i.status, message: i.result_desc || "", created_at: i.created_at, payment_id: i.payment_id || null };
}

module.exports = { createFeesService, publicPayment, CHANNEL_LABELS, MANUAL_METHODS, _directoryCache: directoryCache };
