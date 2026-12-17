/* =========================================================================
   AUTOMATIC BILLING (update 68) — what happens, school by school.
     stateOf(tenant)         the school's stage today (cached 60 s; the sign-in gate reads it on every request)
     runSchool(tenant)       once a day per school (hourly check): makes the renewal invoice, sends the reminder for
                             today, asks M-Pesa about prompts nobody answered, gives what paid invoices bought
     startPayment / buy      the school admin pays an invoice, or buys exam credits / AI-marking money / an SMS
                             bundle, with an M-Pesa prompt to Doravo's paybill (env MPESA_*_MARKET)
     handleCallback          Safaricom's answer: receipt (recordPayment) -> what was bought is given -> unlocked
     afterPayment            Finance recorded a payment by hand: the same giving, at once
   Everything here talks to the SCHOOL's own pool. Finance keeps every manual control it had.
========================================================================= */
const P = require("./plans");
const ST = require("./store");

const CHANNEL = "billing-stk";
const HOOK_BASE_TENANT = "market";
const CACHE_MS = 60000;
const PROMPT_WAIT_MS = 3 * 60000;

const err = (status, message, code) => Object.assign(new Error(message), { status, code });

/* the stage from what is stored (pure) */
function computeState(settings, openSub, today) {
  const blank = { stage: "none", daysOver: 0, daysToDue: null, readonlyFrom: null, blockFrom: null, due: null, amount: null, invoiceId: null };
  if (!settings) return blank;
  let due = openSub ? P.toDay(openSub.period_due) : null;
  const amount = openSub ? Number(openSub.total_amount) : null;
  // the renewal invoice was not made yet (Finance switched automation on late): the due date still counts
  if (!due && settings.auto && settings.nextDue && settings.nextDue <= today) due = settings.nextDue;
  const st = P.stageFor({
    due, upcoming: settings.nextDue, today, graceDays: settings.graceDays, readonlyDays: settings.readonlyDays,
    leadDays: settings.leadDays, holdUntil: settings.holdUntil, automation: settings.auto,
  });
  return { ...st, due: due || (st.stage === "due_soon" || st.stage === "ok" ? settings.nextDue : null), amount, invoiceId: openSub ? openSub.invoice_id : null, invoiceNumber: openSub ? openSub.invoice_number : null };
}

/* -------- the gate (pure): null = let it through, else { status, code, message } -------- */
const EXAM_PATH = /^\/api\/(e-assessments|main-exams|offline-exams|exam-sessions)(\/|$)/i;
const ALWAYS_OPEN = /^\/api\/(auth|finance|billing|tenant)(\/|$)/i;
const READONLY_OPEN = /^\/api\/(auth|finance|billing|tenant|market\/studio)(\/|$)/i;
const isPayer = (user) => ["admin", "module_admin"].includes(String(user.role || "").toLowerCase());
function gateDecision({ stage, method, url, user }) {
  if (!user || (stage !== "readonly" && stage !== "blocked")) return null;
  const role = String(user.role || "").toLowerCase();
  if (role === "finance" || user.isMaster) return null;
  const path = String(url || "").split("?")[0];
  if (/^\/api\/billing\/status\/?$/i.test(path)) return null; // everyone may ask why (the lock screen reads it)
  const reading = ["GET", "HEAD", "OPTIONS"].includes(String(method || "GET").toUpperCase());
  const student = role === "student" || user.examOnly;
  if (stage === "readonly") {
    if (reading || student || READONLY_OPEN.test(path)) return null;
    return { status: 403, code: "BILLING_READ_ONLY", message: "This school is read-only because the Doravo subscription is not paid. You can look at everything but not change it. The school admin can pay in Settings > Subscription & payments." };
  }
  // blocked: a student in the middle of an exam always finishes it
  if (student && (EXAM_PATH.test(path) || /^\/api\/auth(\/|$)/i.test(path))) return null;
  if (isPayer(user) && ALWAYS_OPEN.test(path)) return null;
  if (!student && /^\/api\/auth(\/|$)/i.test(path)) return null;
  return {
    status: 403, code: "BILLING_BLOCKED", payer: isPayer(user),
    message: isPayer(user)
      ? "This school is paused because the Doravo subscription is not paid. Pay in Settings > Subscription & payments and everything opens again at once."
      : "This school is paused because the Doravo subscription is not paid. Ask your school admin.",
  };
}
/* sign-in while blocked: only the school admin (to pay), Finance and the master admin */
function loginDecision(stage, { role, isMaster, source }) {
  if (stage !== "blocked" || isMaster || role === "finance") return null;
  if (["admin", "module_admin"].includes(String(role || "").toLowerCase()) && (!source || source === "Users")) return null;
  return { status: 403, code: "BILLING_BLOCKED", message: "This school is paused because the Doravo subscription is not paid. Ask your school admin." };
}

function createBilling(deps = {}) {
  const db = () => deps.db || require("../../config/db");
  const getPool = (t) => (deps.getPool ? deps.getPool(t) : db().getPool(t));
  const storeOf = deps.storeOf || ((pool) => ST.sqlStore(pool));
  const now = deps.now || (() => Date.now());
  const today = () => P.eatDay(now());
  const log = deps.log || console;
  const invoicing = () => deps.invoicing || require("../../services/invoicing.service");
  const wallet = () => deps.walletLedger || require("../../services/walletLedger.service");
  const aiLedger = () => deps.aiLedger || require("../../services/aiMarkingLedger.service");
  const mpesa = () => deps.mpesa || require("../../services/studentFees/providers/mpesa");
  const sms = () => deps.sms || require("../signup/sms").platformSms(process.env, { category: "billing", getSettings: async () => (await require("../../services/passwordReset/platform").platformStore()()).get() });
  const notifyOffice = deps.notifyOffice || ((pool, page, opts) => require("../notify").notifyOffice(pool, page, opts));
  const catalogTenant = () => String(process.env.CATALOG_DB_TENANT || process.env.FESTIVE_DB_TENANT || process.env.DOCSHOP_DB_TENANT || "default").toLowerCase();
  const priceStore = deps.priceStore || (async () => ST.priceStore(await getPool(catalogTenant())));
  const callbackUrl = deps.callbackUrl || ((tenant) => {
    const U = require("../../services/studentFees/util");
    const base = U.publicApiBase(HOOK_BASE_TENANT) || U.publicApiBase(tenant);
    return `${base}/api/billing/hooks/stk/${encodeURIComponent(tenant)}/${U.hookToken(tenant, CHANNEL)}`;
  });

  // update 71: the school's Doravo wallet (shared with the Marketplace). Tests that inject getPool and no wallet keep the old flow.
  const WS = () => require("../wallet/service");
  const walletOf = "wallet" in deps ? async () => deps.wallet : deps.getPool ? async () => null
    : async () => { try { return await WS().walletStore(db()); } catch (e) { log.warn?.("[billing] wallet not available:", e.message); return null; } };
  const schoolOwner = async (tenant, store) => {
    let name = null; try { name = (await store.profile()).schoolName || null; } catch { name = null; }
    return require("../wallet/rules").owner("school", tenant, name || tenant);
  };

  let pricesCache = null;
  async function prices() {
    if (pricesCache && now() - pricesCache.at < CACHE_MS) return pricesCache.value;
    let saved = null;
    try { saved = await (await priceStore()).get(); } catch (e) { log.warn?.("[billing] price list not readable:", e.message); }
    const value = P.mergePrices(saved);
    pricesCache = { at: now(), value };
    return value;
  }
  async function savePrices(body, by) {
    const c = P.cleanPrices(body);
    if (c.error) throw err(400, c.error);
    await (await priceStore()).save(c.value, by);
    pricesCache = null;
    return c.value;
  }

  /* ---------------- the stage ---------------- */
  const cache = new Map(); // tenant -> { at, state }
  const invalidate = (tenant) => cache.delete(String(tenant || "").toLowerCase());
  async function readState(tenant, pool) {
    const store = storeOf(pool || await getPool(tenant));
    const settings = await store.getSettings();
    const openSub = settings ? await store.openSubscription() : null;
    return { ...computeState(settings, openSub, today()), settings };
  }
  /* cached, and never throws: a problem reading it lets the school work (like the trial gate) */
  async function stateOf(tenant, pool) {
    const k = String(tenant || "default").toLowerCase();
    const hit = cache.get(k);
    if (hit && now() - hit.at < CACHE_MS) return hit.state;
    try {
      const state = await readState(k, pool);
      cache.set(k, { at: now(), state });
      return state;
    } catch (e) {
      if (!/Invalid object name/i.test(e.message)) log.warn?.(`[billing] state of ${k} not readable (letting it work):`, e.message);
      const state = computeState(null, null, today());
      cache.set(k, { at: now(), state });
      return state;
    }
  }

  /* ---------------- Finance: one school's plan ---------------- */
  async function getSchool(tenant) {
    const pool = await getPool(tenant);
    const store = storeOf(pool);
    await store.ensure();
    const settings = (await store.getSettings()) || { ...P.cleanSettings({ ...(await prices()).defaultPlan }, {}).value, auto: false };
    const learners = await store.learners();
    const state = computeState(settings, await store.openSubscription(), today());
    return {
      settings, learners, state, estimate: P.amountFor(settings.planType, settings.rate, learners, settings.minAmount),
      invoices: await store.recentInvoices(15), payments: await store.recentPayments(10), events: await store.recentEvents(15),
    };
  }
  async function saveSchool(tenant, body, by) {
    const pool = await getPool(tenant);
    const store = storeOf(pool);
    await store.ensure();
    const current = (await store.getSettings()) || {};
    const c = P.cleanSettings(body, current);
    if (c.error) throw err(400, c.error);
    await store.saveSettings(c.value, by);
    await store.event("settings", by || "finance", `plan ${c.value.planType}, rate ${c.value.rate}, due ${c.value.nextDue || "-"}, automatic ${c.value.auto ? "on" : "off"}`);
    invalidate(tenant);
    return getSchool(tenant);
  }
  /* Finance lets the school off the period that is due now: its open renewal invoice is voided and the due date moves on */
  async function skipPeriod(tenant, reason, by) {
    if (!String(reason || "").trim()) throw err(400, "Write why this period is not charged.");
    const pool = await getPool(tenant);
    const store = storeOf(pool);
    await store.ensure();
    const s = await store.getSettings();
    if (!s || !s.nextDue) throw err(409, "This school has no due date set.");
    const pr = await prices();
    const open = await store.subscriptionFor(s.nextDue);
    if (open && open.status === "issued") await invoicing().voidInvoice(pool, { invoiceId: open.invoice_id, reason: `Not charged: ${String(reason).trim()}`.slice(0, 300), actorRole: "finance" });
    await store.setNextDue(s.nextDue, P.nextDueAfter(s.planType, s.nextDue, pr.terms));
    await store.event("skip", s.nextDue, `${by || "finance"}: ${String(reason).trim()}`);
    invalidate(tenant);
    return getSchool(tenant);
  }
  /* Finance: make the renewal invoice now instead of waiting for the lead days */
  async function invoiceNow(tenant, by) {
    const pool = await getPool(tenant);
    const r = await ensureRenewal(tenant, pool, await prices(), { force: true, by });
    invalidate(tenant);
    if (!r.made && r.reason) throw err(409, r.reason);
    return getSchool(tenant);
  }
  /* every school at once, for Finance's overview */
  async function overview() {
    const out = [];
    for (const t of db().listTenantKeys()) {
      try {
        const st = await readState(t);
        if (!st.settings) continue;
        out.push({ tenantKey: t, stage: st.stage, due: st.due, amount: st.amount, daysOver: st.daysOver, planType: st.settings.planType, rate: st.settings.rate, auto: st.settings.auto, nextDue: st.settings.nextDue, holdUntil: st.settings.holdUntil });
      } catch (e) { if (!/Invalid object name/i.test(e.message)) out.push({ tenantKey: t, error: e.message }); }
    }
    return out;
  }

  /* ---------------- renewal invoices ---------------- */
  async function ensureRenewal(tenant, pool, pr, { force = false, by = null } = {}) {
    const store = storeOf(pool);
    const s = await store.getSettings();
    if (!s || !s.nextDue) return { made: false, reason: "Set the next due date first." };
    if (!force && !s.auto) return { made: false };
    if (!(s.rate > 0)) return { made: false, reason: "Set the rate first." };
    if (!force && P.dayDiff(today(), s.nextDue) > s.leadDays) return { made: false };
    const existing = await store.subscriptionFor(s.nextDue);
    if (existing && existing.status !== "void") return { made: false, reason: "The invoice for this period is already made." };
    if (existing) await store.dropLink(existing.invoice_id); // Finance voided it: make a fresh one
    const learners = P.PLAN_TYPES[s.planType].perLearner ? await store.learners() : null;
    const label = P.periodLabel(s.planType, s.nextDue, pr.terms);
    const items = P.invoiceItems(s.planType, s.rate, learners || 0, s.minAmount, label);
    const profile = await store.profile();
    const inv = await invoicing().createInvoice(pool, {
      invoiceType: "custom", items, dueDate: s.nextDue, billTo: { name: profile.schoolName || tenant, email: profile.email || null, phone: profile.phone || null },
      notes: `Made automatically by Doravo${by ? ` (asked by ${by})` : ""}. Pay with M-Pesa in Settings > Subscription & payments.`, actorRole: "system",
    });
    try {
      await store.linkInvoice({ invoiceId: inv.id, kind: "subscription", periodDue: s.nextDue, label, learners });
    } catch (e) { // two servers at once: keep one invoice
      await invoicing().voidInvoice(pool, { invoiceId: inv.id, reason: "Made twice at the same moment", actorRole: "system" }).catch(() => {});
      return { made: false, reason: "The invoice for this period is already made." };
    }
    await store.event("invoice", `${s.nextDue}`, `${inv.invoice_number} ${P.ksh(inv.total_amount)}${learners != null ? `, ${learners} learners` : ""}`);
    await notifyOffice(pool, null, { title: "Doravo subscription invoice", message: `Invoice ${inv.invoice_number} for ${P.ksh(inv.total_amount)} is due on ${P.longDay(s.nextDue)}. Pay with M-Pesa in Settings > Subscription & payments.`, type: "billing", link: "/billing" });
    return { made: true, invoice: inv };
  }

  /* ---------------- reminders ---------------- */
  async function remind(tenant, pool, state, pr) {
    const key = P.reminderKey(state, pr.reminderDays);
    if (!key || !state.due) return null;
    const store = storeOf(pool);
    if (!(await store.once("reminder", `${state.due}:${key}`))) return null;
    const profile = await store.profile();
    const amount = state.amount != null ? state.amount : P.amountFor(state.settings.planType, state.settings.rate, await store.learners(), state.settings.minAmount);
    const text = P.reminderText(key, { school: profile.schoolName || tenant, amount, due: state.due, readonlyFrom: state.readonlyFrom, blockFrom: state.blockFrom });
    await notifyOffice(pool, null, { title: "Doravo subscription", message: text, type: "billing", link: "/billing" });
    const phone = state.settings.notifyPhone || profile.phone;
    const r = phone ? await sms().send(phone, text) : { ok: false, reason: "no phone number" };
    await store.event("reminder-sent", `${state.due}:${key}`, `${key}: SMS ${r.ok ? "sent" : `not sent (${r.reason})`}`);
    return { key, sms: r.ok };
  }

  /* ---------------- giving what was paid for ---------------- */
  async function fulfil(tenant, pool, invoiceId) {
    const store = storeOf(pool);
    const link = await store.claimFulfil(invoiceId);
    if (!link) return { already: true };
    try {
      const inv = await store.invoice(invoiceId);
      const payload = (() => { try { return JSON.parse(link.payload || "null") || {}; } catch { return {}; } })();
      const pr = await prices();
      if (link.kind === "subscription") {
        const s = await store.getSettings();
        const due = P.toDay(link.period_due);
        if (s && due && s.nextDue === due) await store.setNextDue(due, P.nextDueAfter(s.planType, due, pr.terms));
        await store.event("paid", `subscription:${invoiceId}`, `${inv.invoice_number}: period from ${due} paid`);
      } else if (link.kind === "credits") {
        const W = wallet();
        const found = await pool.request().input("p", require("mssql").Int, inv.institution_payment_id)
          .query(`SELECT TOP 1 id FROM credit_issuances WHERE institution_payment_id = @p AND @p IS NOT NULL ORDER BY id`);
        const issuanceId = found.recordset[0] ? found.recordset[0].id
          : (await W.createIssuance(pool, { institutionPaymentId: inv.institution_payment_id || null, creditQuantity: Number(payload.credits), unitPrice: Number(payload.unitPrice) || null, currency: inv.currency || "KES", issuedBy: null, notes: `Bought in the app (${inv.invoice_number})` })).id;
        await W.applyIssuance(pool, { issuanceId, actorRole: "system" });
        await store.event("paid", `credits:${invoiceId}`, `${payload.credits} exam credits added (${inv.invoice_number})`);
      } else if (link.kind === "ai_topup") {
        const L = aiLedger();
        const w = await L.getOrCreateInstitutionWallet(pool);
        await L.topUpWallet(pool, { walletId: w.id, amount: Number(payload.amount), financeReference: inv.invoice_number || `INV${invoiceId}`, actorRole: "system", notes: "Paid in the app with M-Pesa" });
        await store.event("paid", `ai:${invoiceId}`, `${P.ksh(payload.amount)} added to the AI-marking wallet (${inv.invoice_number})`);
      } else if (link.kind === "sms") {
        await require("../smsQuota").addBundle(pool, Number(payload.sms));
        await store.event("paid", `sms:${invoiceId}`, `${payload.sms} SMS added (${inv.invoice_number})`);
      }
      invalidate(tenant);
      return { ok: true, kind: link.kind };
    } catch (e) {
      await store.unclaimFulfil(invoiceId, e.message).catch(() => {});
      log.error?.(`[billing] could not give what invoice ${invoiceId} of ${tenant} bought (will retry):`, e.message);
      return { ok: false, reason: e.message };
    }
  }
  /* Finance recorded a payment by hand (or anything else marked an invoice paid) */
  async function afterPayment(tenant, invoiceId) {
    try {
      if (!invoiceId) return null;
      const pool = await getPool(tenant);
      const r = await fulfil(tenant, pool, Number(invoiceId));
      invalidate(tenant);
      return r;
    } catch (e) { return { ok: false, reason: e.message }; }
  }

  /* ---------------- paying with M-Pesa ---------------- */
  const phoneOk = (v) => require("../market/rules").msisdn(v);
  /* update 71: amount = what the admin typed (at least the invoice minus the school's wallet); useWallet pays it from the wallet */
  async function startPayment(tenant, { invoiceId, phone, by, amount: typed = null, useWallet = false } = {}) {
    const pool = await getPool(tenant);
    const store = storeOf(pool);
    await store.ensure();
    const inv = await store.invoice(Number(invoiceId));
    if (!inv) throw err(404, "That invoice was not found.");
    if (inv.status === "paid") throw err(409, `Invoice ${inv.invoice_number} is already paid.`);
    if (inv.status !== "issued") throw err(409, `Invoice ${inv.invoice_number} is cancelled. Ask Doravo for a new one.`);
    const wallet = await walletOf();
    const owner = wallet ? await schoolOwner(tenant, store) : null;
    const p = wallet ? await WS().planFor(wallet, owner, { price: Number(inv.total_amount), amount: typed, useWallet }) : { mode: "mpesa", amount: Math.ceil(Number(inv.total_amount)) };
    if (p.mode === "wallet") {
      const row = await store.addPayment({ invoiceId: inv.id, phone: null, amount: Number(inv.total_amount), status: "pending", note: "Doravo wallet", by });
      let r;
      try {
        r = await WS().payFromWallet({ wallet, owner, area: "billing", ref: `pay:${tenant}:${row.id}`, price: Number(inv.total_amount), actor: by, label: `invoice ${inv.invoice_number}`,
          complete: (amt) => complete(tenant, pool, row, { amount: amt, by: "wallet" }) });
      } catch (e) {
        await store.setPayment(row.id, { status: "failed", note: String(e.message || "Not paid").slice(0, 300) }, "pending").catch(() => {});
        throw e;
      }
      return { status: "paid", paymentId: row.id, amount: Number(inv.total_amount), paidFrom: "wallet", balance: r.balance, message: `Invoice ${inv.invoice_number} is paid from the school's Doravo wallet.` };
    }
    const payer = phoneOk(phone);
    if (!payer) throw err(400, "Enter the M-Pesa phone number, like 0712 345 678.");
    const pending = await store.pendingFor(inv.id);
    if (pending) throw err(409, "An M-Pesa prompt for this invoice was sent less than 3 minutes ago. Enter your PIN on the phone, or try again in 3 minutes.");
    const amount = p.amount;
    const M = mpesa();
    const configured = M.isConfigured ? M.isConfigured(HOOK_BASE_TENANT) : true;
    const cb = callbackUrl(tenant);
    if (!configured || !/^https:\/\/[^/\s]+\//i.test(cb)) {
      const row = await store.addPayment({ invoiceId: inv.id, phone: payer, amount, status: "manual", note: "M-Pesa prompt not set up", by });
      return { status: "manual", paymentId: row.id, amount, message: `The M-Pesa prompt is not available right now. Pay ${P.ksh(amount)} to Doravo and quote ${P.accountRef(inv.id)}. Doravo Finance records it and the school opens at once.` };
    }
    let out;
    try {
      out = await M.stkPush(HOOK_BASE_TENANT, { phone: payer, amount, accountRef: P.accountRef(inv.id), description: "Doravo", callbackUrl: cb });
    } catch (e) {
      throw err(502, `M-Pesa could not send the prompt (${String(e.message || "error").slice(0, 120)}). No money was taken. Try again in a minute.`);
    }
    const row = await store.addPayment({ invoiceId: inv.id, checkoutId: out.checkoutRequestId || null, phone: payer, amount, status: "pending", by });
    return { status: "pending", paymentId: row.id, amount, message: out.customerMessage || `Check ${payer.replace(/^254/, "0")} and enter your M-Pesa PIN to pay ${P.ksh(amount)}.` };
  }

  /* the school admin buys something: an invoice for it, then the prompt */
  async function buy(tenant, { kind, quantity, amount, bundle, phone, by, payAmount = null, useWallet = false } = {}) {
    const pr = await prices();
    let items; let payload; let label;
    if (kind === "credits") {
      const q = Number(quantity);
      if (!(pr.creditUnitPrice > 0)) throw err(409, "Exam credits cannot be bought in the app yet. Contact Doravo.");
      if (!Number.isInteger(q) || q < 1 || q > 100000) throw err(400, "Enter how many exam credits, a whole number from 1.");
      label = "Exam credits"; items = [{ description: "Exam credits", quantity: q, unitPrice: pr.creditUnitPrice }]; payload = { credits: q, unitPrice: pr.creditUnitPrice };
    } else if (kind === "ai_topup") {
      const a = Math.ceil(Number(amount));
      if (!pr.aiTopupEnabled) throw err(409, "AI-marking top-ups cannot be paid in the app yet. Contact Doravo.");
      if (!Number.isFinite(a) || a < pr.aiTopupMin || a > 1000000) throw err(400, `Enter an amount from ${P.ksh(pr.aiTopupMin)} to KSh 1,000,000.`);
      label = "AI marking wallet top-up"; items = [{ description: "AI marking wallet top-up", quantity: 1, unitPrice: a }]; payload = { amount: a };
    } else if (kind === "sms") {
      const b = pr.smsBundles[Number(bundle)];
      if (!b) throw err(400, "Pick an SMS bundle.");
      label = `SMS bundle: ${b.sms} messages`; items = [{ description: label, quantity: 1, unitPrice: b.price }]; payload = { sms: b.sms, price: b.price };
    } else throw err(400, "Pick what to buy.");
    if (!useWallet && !phoneOk(phone)) throw err(400, "Enter the M-Pesa phone number, like 0712 345 678.");
    const pool = await getPool(tenant);
    const store = storeOf(pool);
    await store.ensure();
    const profile = await store.profile();
    const inv = await invoicing().createInvoice(pool, {
      invoiceType: "custom", items, dueDate: today(), billTo: { name: profile.schoolName || tenant, email: profile.email || null, phone: profile.phone || null },
      notes: `Bought in the app${by ? ` by ${by}` : ""}.`, actorRole: "system",
    });
    await store.linkInvoice({ invoiceId: inv.id, kind, label, payload });
    try {
      return { invoiceId: inv.id, invoiceNumber: inv.invoice_number, ...(await startPayment(tenant, { invoiceId: inv.id, phone, by, amount: payAmount, useWallet })) };
    } catch (e) { // no prompt went out: the invoice is not left behind
      await invoicing().voidInvoice(pool, { invoiceId: inv.id, reason: "The M-Pesa prompt could not be sent", actorRole: "system" }).catch(() => {});
      throw e;
    }
  }

  /* the money arrived: receipt, invoice paid, what it bought given, school unlocked */
  async function complete(tenant, pool, pay, { receipt = null, amount = null, by = "mpesa" } = {}) {
    const store = storeOf(pool);
    const inv = await store.invoice(pay.invoice_id);
    const paid = amount == null ? Number(pay.amount) : Number(amount);
    if (inv && inv.status === "issued") {
      const profile = await store.profile();
      try {
        await invoicing().recordPayment(pool, {
          amount: paid, currency: inv.currency || "KES", method: by === "wallet" ? "Doravo wallet" : "M-Pesa", paymentReference: receipt || (by === "wallet" ? `WALLET-${pay.id}` : `STK-${pay.checkout_id || pay.id}`),
          notes: `Paid in the app (${by}), phone ${pay.phone || "-"}`, invoiceId: inv.id, institutionName: profile.schoolName || tenant, actorRole: "system", tenantKey: tenant,
        });
      } catch (e) {
        if (e.code === "UNDERPAID") {
          await store.setPayment(pay.id, { status: "failed", receipt, note: `Paid ${P.ksh(paid)}, the invoice is ${P.ksh(inv.total_amount)}. Doravo Finance will contact you.` });
          await store.event("underpaid", `${pay.id}`, `${receipt || ""} ${P.ksh(paid)} for ${inv.invoice_number}`);
          return { ok: false, reason: "underpaid" };
        }
        if (e.code !== "ALREADY_PAID" && e.code !== "DUPLICATE_PAYMENT") throw e;
      }
    }
    await store.setPayment(pay.id, { status: "paid", receipt });
    const r = await fulfil(tenant, pool, pay.invoice_id);
    invalidate(tenant);
    if (pay.phone && by === "mpesa") await sms().send(pay.phone, `Doravo: payment ${receipt || ""} of ${P.ksh(paid)} received for invoice ${inv ? inv.invoice_number : ""}. Thank you. Your receipt is in Settings > Subscription & payments.`).catch(() => {});
    return { ok: true, fulfilled: r };
  }

  /* update 71: M-Pesa money goes into the school's wallet first, then the invoice is paid from it */
  async function completeVia(tenant, pool, pay, opts = {}) {
    const wallet = await walletOf();
    if (!wallet) return complete(tenant, pool, pay, opts);
    const store = storeOf(pool);
    const inv = await store.invoice(pay.invoice_id);
    const owner = await schoolOwner(tenant, store);
    const paid = opts.amount == null ? Number(pay.amount) : Number(opts.amount);
    const ref = `pay:${tenant}:${pay.id}`;
    if (inv && inv.status !== "issued") { // paid some other way (or cancelled) meanwhile: the money waits in the wallet
      const k = require("../wallet/rules").keys("billing", ref);
      const r = await wallet.move(owner, { delta: paid, kind: "topup", area: "billing", ref, receipt: opts.receipt || null, note: `Invoice ${inv.invoice_number} was already ${inv.status === "paid" ? "paid" : "cancelled"}`, actor: opts.by || "mpesa", idem: k.in });
      await store.setPayment(pay.id, { status: "paid", receipt: opts.receipt || null, note: `Invoice already ${inv.status === "paid" ? "paid" : "cancelled"}: ${P.ksh(paid)} went to the school's Doravo wallet.` });
      return { ok: true, inWallet: true, balance: r.balance };
    }
    return WS().settle({ wallet, owner, area: "billing", ref, price: inv ? Number(inv.total_amount) : paid, paid, receipt: opts.receipt || null, actor: opts.by || "mpesa", label: inv ? `invoice ${inv.invoice_number}` : "",
      complete: (amt) => complete(tenant, pool, pay, { ...opts, amount: amt }),
      fail: (msg) => store.setPayment(pay.id, { status: "failed", receipt: opts.receipt || null, note: msg }) });
  }

  async function handleCallback(tenant, parsed) {
    const pool = await getPool(tenant);
    const store = storeOf(pool);
    const pay = await store.paymentByCheckout(parsed.checkoutRequestId);
    if (!pay) return { ok: false, reason: "unknown checkout id" };
    if (pay.status === "paid") return { ok: true, already: true };
    if (parsed.state !== "success") {
      await store.setPayment(pay.id, { status: parsed.state === "cancelled" ? "cancelled" : "failed", note: parsed.resultDesc }, "pending");
      return { ok: true, state: parsed.state };
    }
    return completeVia(tenant, pool, pay, { receipt: parsed.receipt, amount: parsed.amount, by: "mpesa" });
  }

  /* the page polls this: asks Safaricom when the callback is late */
  async function paymentStatus(tenant, paymentId) {
    const pool = await getPool(tenant);
    const store = storeOf(pool);
    let pay = await store.payment(Number(paymentId));
    if (!pay) throw err(404, "That payment was not found.");
    if (pay.status === "pending" && pay.checkout_id && now() - new Date(pay.createdAt).getTime() > 20000) {
      await askSafaricom(tenant, pool, pay);
      pay = await store.payment(pay.id);
    }
    if (pay.status === "pending" && now() - new Date(pay.createdAt).getTime() > PROMPT_WAIT_MS * 3) {
      await store.setPayment(pay.id, { status: "failed", note: "No answer from M-Pesa" }, "pending");
      pay = await store.payment(pay.id);
    }
    return { id: pay.id, status: pay.status, receipt: pay.receipt, amount: Number(pay.amount), note: pay.note, invoiceId: pay.invoice_id };
  }
  async function askSafaricom(tenant, pool, pay) {
    try {
      const M = mpesa();
      if (!M.stkQuery) return null;
      const q = await M.stkQuery(HOOK_BASE_TENANT, pay.checkout_id);
      if (!q) return null;
      if (q.state === "success") return completeVia(tenant, pool, pay, { by: "mpesa-status" });
      if (q.state === "failed" || q.state === "cancelled") await storeOf(pool).setPayment(pay.id, { status: q.state, note: q.resultDesc }, "pending");
      return q;
    } catch { return null; }
  }

  /* ---------------- the school's own page ---------------- */
  async function schoolView(tenant) {
    const pool = await getPool(tenant);
    const store = storeOf(pool);
    const settings = await store.getSettings();
    const pr = await prices();
    const state = await stateOf(tenant, pool);
    const hasTables = !!settings;
    let usage = null;
    try { usage = await require("../smsQuota").smsUsage(pool); } catch { usage = null; }
    const M = mpesa();
    return {
      state: { stage: state.stage, due: state.due, amount: state.amount, daysOver: state.daysOver, daysToDue: state.daysToDue, readonlyFrom: state.readonlyFrom, blockFrom: state.blockFrom, invoiceId: state.invoiceId },
      plan: settings ? { planType: settings.planType, label: P.PLAN_TYPES[settings.planType].label, rate: settings.rate, minAmount: settings.minAmount, nextDue: settings.nextDue, auto: settings.auto, graceDays: settings.graceDays, readonlyDays: settings.readonlyDays, learners: await store.learners() } : null,
      open: hasTables ? (await store.openInvoices()).map((i) => ({ id: i.id, number: i.invoice_number, amount: Number(i.total_amount), due: P.toDay(i.due_date), label: i.label || i.notes || "Invoice", kind: i.kind || "finance" })) : [],
      history: hasTables ? (await store.recentInvoices(20)).filter((i) => i.status !== "issued").map((i) => ({ id: i.id, number: i.invoice_number, amount: Number(i.total_amount), status: i.status, paidAt: i.paid_at, label: i.label || "Invoice", receiptId: i.receipt_id, receiptNumber: i.receipt_number })) : [],
      shop: { creditUnitPrice: pr.creditUnitPrice, aiTopupEnabled: pr.aiTopupEnabled, aiTopupMin: pr.aiTopupMin, smsBundles: pr.smsBundles },
      sms: usage,
      mpesa: M.isConfigured ? !!M.isConfigured(HOOK_BASE_TENANT) : true,
    };
  }

  /* ---------------- the daily run ---------------- */
  async function runSchool(tenant) {
    const pool = await getPool(tenant);
    const store = storeOf(pool);
    const settings = await store.getSettings();
    if (!settings) return { skipped: true };
    const pr = await prices();
    const out = { tenant };
    for (const id of await store.unfulfilledPaid()) await fulfil(tenant, pool, id);
    for (const pay of await store.stalePending()) await askSafaricom(tenant, pool, pay);
    try { out.renewal = await ensureRenewal(tenant, pool, pr); } catch (e) { out.renewal = { made: false, reason: e.message }; log.warn?.(`[billing] renewal invoice for ${tenant}:`, e.message); }
    invalidate(tenant);
    const state = await stateOf(tenant, pool);
    out.stage = state.stage;
    out.reminder = await remind(tenant, pool, state, pr);
    if (state.stage === "blocked" || state.stage === "readonly") await store.once("stage", `${state.due}:${state.stage}`, `school ${state.stage}`);
    return out;
  }

  return {
    prices, savePrices, stateOf, invalidate, getSchool, saveSchool, skipPeriod, invoiceNow, overview, ensureRenewal, remind,
    fulfil, afterPayment, startPayment, buy, complete, completeVia, handleCallback, paymentStatus, schoolView, runSchool, callbackUrl, walletOf,
  };
}

let instance = null;
const billing = () => (instance = instance || createBilling());

/* hourly check; each school is fully looked at once a day (EAT), or sooner when a prompt is waiting */
function startBillingScheduler(getPool, listTenantKeys, { svc = billing(), env = process.env, log = console } = {}) {
  if (String(env.BILLING_WORKER || "true").toLowerCase() === "false") return null;
  let running = false;
  const lastDay = new Map();
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const day = P.eatDay();
      for (const tenant of listTenantKeys()) {
        if (lastDay.get(tenant) === day) continue;
        try {
          const r = await svc.runSchool(tenant);
          lastDay.set(tenant, day);
          if (r && !r.skipped && (r.renewal?.made || r.reminder)) log.log?.(`[billing] ${tenant}: stage ${r.stage}${r.renewal?.made ? ", invoice made" : ""}${r.reminder ? `, reminder ${r.reminder.key}` : ""}`);
        } catch (e) {
          if (/Invalid object name/i.test(e.message)) lastDay.set(tenant, day);
          else log.warn?.(`[billing] run failed for ${tenant}:`, e.message);
        }
      }
    } finally { running = false; }
  };
  const timer = setInterval(tick, 60 * 60 * 1000);
  timer.unref?.();
  setTimeout(tick, 3 * 60 * 1000).unref?.();
  return { stop: () => clearInterval(timer), tick, forget: (t) => lastDay.delete(t) };
}

module.exports = { createBilling, billing, computeState, gateDecision, loginDecision, startBillingScheduler, CHANNEL, HOOK_BASE_TENANT };
