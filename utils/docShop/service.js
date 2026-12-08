/* =========================================================================
   DORAVO TEACHER DOCS (update 40): business logic. Every function takes a store (store.js) and plain
   values, so the router stays thin and the whole flow is testable in memory.
   The documents are made by the same engine as the school version (profDocsGen + profDocFormats +
   the KICD curriculum library), so a scheme looks exactly like the one a Doravo school prints.
========================================================================= */
const bcrypt = require("bcryptjs");
const R = require("./rules");
const F = require("../profDocFormats");
const G = require("../profDocsGen");
const LIB = require("../curriculumLibrary");

const err = R.err;
const RECEIPT_RE = /^[A-Z0-9]{8,12}$/;
const iso = (d) => (d ? new Date(d).toISOString() : null);

/* ---------------- accounts ---------------- */
async function signup(store, body) {
  const b = body || {};
  const p = R.signupProblem(b);
  if (p) throw err(400, p);
  const hash = await bcrypt.hash(String(b.password), 10);
  try {
    const c = await store.insertCustomer({ phone: R.msisdn(b.phone), ...R.profile(b), password_hash: hash });
    await store.audit(`T:${c.id}`, "customer.signup", "customer", c.id, { type: c.school_type });
    return c;
  } catch (e) {
    if (e.code === "DUP") throw err(409, "This phone number already has an account. Sign in instead.");
    throw e;
  }
}
async function login(store, phoneIn, password, now = new Date()) {
  const phone = R.msisdn(phoneIn);
  if (!phone || !password) throw err(400, "Enter your phone number and password.");
  const c = await store.customerByPhone(phone);
  if (!c) throw err(401, "Wrong phone number or password.");
  if (c.status !== "active") throw err(403, "This account is suspended. Contact Doravo.");
  if (c.locked_until && new Date(c.locked_until) > now) throw err(429, "Too many wrong passwords. Try again in 15 minutes.");
  if (!(await bcrypt.compare(String(password), c.password_hash || ""))) {
    const fails = (c.failed_logins || 0) + 1;
    await store.updateCustomer(c.id, { failed_logins: fails >= 5 ? 0 : fails, locked_until: fails >= 5 ? new Date(now.getTime() + 15 * 60000) : null });
    throw err(401, "Wrong phone number or password.");
  }
  await store.updateCustomer(c.id, { failed_logins: 0, locked_until: null, last_login_at: now });
  return c;
}
async function updateProfile(store, id, body) {
  const cur = await store.customerById(id);
  if (!cur) throw err(404, "Account not found.");
  const b = { ...R.customerView(cur), ...(body || {}) };
  const p = R.profile(b);
  if (p.name.length < 3) throw err(400, "Enter your full name.");
  if (b.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(b.email))) throw err(400, "That email address does not look right.");
  await store.updateCustomer(id, p);
  return R.customerView(await store.customerById(id));
}
async function changePassword(store, id, { current, next } = {}) {
  const c = await store.customerById(id);
  if (!c || !(await bcrypt.compare(String(current || ""), c.password_hash || ""))) throw err(400, "Your current password is not right.");
  const pw = String(next || "");
  if (pw.length < 8 || !/[A-Za-z]/.test(pw) || !/\d/.test(pw)) throw err(400, "Use a password of at least 8 characters with letters and numbers.");
  await store.updateCustomer(id, { password_hash: await bcrypt.hash(pw, 10) });
  return { ok: true };
}

/* ---------------- formats, library, designs ---------------- */
function formatFor(type) {
  const t = R.typeOf(type);
  if (!t) throw err(400, "Choose your level first.");
  const f = F.formatForType(t.key);
  return { type: t, format: f, kinds: Object.fromEntries(R.KINDS.map((k) => [k, F.kindTitle(f, k)])) };
}
function meta(settings, now = new Date()) {
  const s = R.mergeSettings(settings);
  const formats = {};
  for (const t of R.TYPES) if (!formats[t.format]) { const f = F.formatForType(t.key); formats[t.format] = { format: f, kinds: Object.fromEntries(R.KINDS.map((k) => [k, F.kindTitle(f, k)])) }; }
  return { enabled: s.enabled, types: R.TYPES, formats, prices: s.prices, previewRows: s.previewRows, termWeeks: F.TERM_WEEKS, terms: [1, 2, 3], defaultTerm: F.defaultTerm(now), supportPhone: s.supportPhone };
}
function library(type) {
  const t = R.typeOf(type);
  if (!t || !t.library) return [];
  const band = t.grades;
  return LIB.builtinForSystem(t.system).map((d) => ({ ...LIB.summarise(d), recommended: t.system === "cbe" ? !!band && d.grade >= band[0] && d.grade <= band[1] : true }))
    .sort((a, b) => (b.recommended - a.recommended) || ((a.grade ?? 99) - (b.grade ?? 99)) || String(a.category || "").localeCompare(String(b.category || "")) || a.subject.localeCompare(b.subject));
}
function builtinDesign(type, key) {
  const t = R.typeOf(type);
  if (!t || !t.library) return null;
  const d = LIB.builtinDesign(String(key || ""));
  return d && LIB.systemOf(d) === t.system ? d : null;
}
/* A built-in design (designKey) or the teacher's own syllabus typed as an outline (design: { subject, strands }). */
function resolveDesign(type, b) {
  if (b.designKey) {
    const d = builtinDesign(type, b.designKey);
    if (!d) throw err(404, "That curriculum design is not available for this level.");
    return { design: d, designKey: d.key, custom: null };
  }
  if (b.design && typeof b.design === "object") {
    const strands = G.cleanDesign(b.design);
    if (!strands.length || !strands.some((s) => (s.subs || []).length)) throw err(400, "Type at least one topic (a line starting with \"- \") under a strand.");
    const lpw = Math.max(1, Math.min(15, R.int(b.design.lessonsPerWeek, 5)));
    const custom = { subject: R.str(b.design.subject || b.subject, 160), level: R.str(b.design.level || b.className, 80) || null, lessonsPerWeek: lpw, edition: R.str(b.design.edition, 160) || "Teacher's own syllabus", strands };
    return { design: { key: null, ...custom }, designKey: null, custom };
  }
  return { design: null, designKey: null, custom: null };
}
const lessonMinutes = (design, format) => { const m = R.int(design && design.lessonMinutes, 0); return m >= 10 && m <= 240 ? m : format.defaults.lessonMinutes; };
const findSub = (design, subNo) => {
  for (const st of (design && design.strands) || []) for (const sb of st.subs || []) if (String(sb.no) === String(subNo)) return { st, sb };
  return null;
};

function basics(b, customer) {
  const subject = R.str(b.subject, 160);
  const className = R.str(b.className, 120);
  if (!subject || !className) throw err(400, "Enter the subject and the class (e.g. Mathematics, Grade 7 East).");
  const term = R.int(b.term); const year = R.int(b.year);
  if (!(term >= 1 && term <= 4) || !(year >= 2000 && year <= 2100)) throw err(400, "Choose the term and year.");
  return { subject, className, term, year, teacher: R.str(b.teacherName, 120) || customer.name, school: R.str(b.schoolName, 160) || customer.school_name || "" };
}
function headerFor(b, format, base) {
  const allowed = new Set((format.scheme.header || []).map((x) => x.key));
  const extra = {};
  for (const [k, v] of Object.entries(b.header && typeof b.header === "object" ? b.header : {})) if (allowed.has(k)) extra[k] = R.str(v, 600);
  return { ...extra, teacher: base.teacher, school: base.school, subject: base.subject, className: base.className };
}
function blankRows(format, { weeks, perWeek, startWeek }) {
  const rows = [];
  for (let w = Math.max(1, startWeek); w <= weeks && rows.length < 400; w += 1) for (let l = 1; l <= perWeek; l += 1) rows.push({ week: String(w), lesson: String(l) });
  return rows;
}

/* ---------------- schemes ---------------- */
function buildScheme(type, b) {
  const { format } = formatFor(type);
  const { design, designKey, custom } = resolveDesign(type, b);
  const term = R.int(b.term, 1);
  const weeks = Math.max(1, Math.min(20, R.int(b.weeks, F.TERM_WEEKS[term] || 13)));
  const perWeek = Math.max(1, Math.min(15, R.int(b.lessonsPerWeek, (design && design.lessonsPerWeek) || 5)));
  const startWeek = Math.max(1, Math.min(weeks, R.int(b.startWeek, 1)));
  const breaks = (Array.isArray(b.breaks) ? b.breaks : []).slice(0, 10).map((x) => ({ week: R.int(x && x.week), label: R.str(x && x.label, 60) || "Half-term break" })).filter((x) => x.week >= 1 && x.week <= 20);
  if (!design) {
    if (!b.blank) throw err(400, "Pick a curriculum design, type your own topics, or start a blank scheme.");
    return { format, design: null, designKey: null, custom: null, weeks, perWeek, startWeek, out: { rows: G.cleanRows(blankRows(format, { weeks, perWeek, startWeek })), totalLessons: 0, placedLessons: 0, capacity: 0, unplaced: [] } };
  }
  const out = G.generateScheme({
    design, subNos: Array.isArray(b.subNos) && b.subNos.length ? b.subNos.slice(0, 200).map(String) : null, lessonsOverride: b.lessonsOverride && typeof b.lessonsOverride === "object" ? b.lessonsOverride : null,
    weeks, lessonsPerWeek: perWeek, startWeek, breaks, defaults: format.defaults, format,
  });
  return { format, design, designKey, custom, weeks, perWeek, startWeek, out };
}
/* Preview (nothing saved) or save (`save: true`). The preview never carries the full content. */
async function generateScheme(store, customer, body, settings) {
  const b = body || {};
  const type = R.typeOf(b.type) ? b.type : customer.school_type;
  const built = buildScheme(type, b);
  const summary = { totalLessons: built.out.totalLessons, placedLessons: built.out.placedLessons, capacity: built.out.capacity, unplaced: built.out.unplaced || [], rows: built.out.rows.length };
  if (!b.save) return { preview: true, summary, rows: R.maskRows(built.out.rows, R.mergeSettings(settings).previewRows), price: R.priceFor("scheme", settings) };
  const base = basics(b, customer);
  const header = { ...headerFor(b, built.format, base), lessonsPerWeek: built.perWeek, weeks: built.weeks, startWeek: built.startWeek, edition: built.design ? built.design.edition || "" : "" };
  const id = await store.insertDoc({
    customer_id: customer.id, kind: "scheme", school_type: type, format: built.format.key, subject: base.subject, class_name: base.className, term: base.term, year: base.year,
    title: R.str(b.title, 200) || `${F.kindTitle(built.format, "scheme")}: ${base.subject}, ${base.className}`, design_key: built.designKey, design: built.custom, source_id: null, row_index: null,
    header, rows: built.out.rows,
  });
  await store.audit(`T:${customer.id}`, "doc.created", "doc", id, { kind: "scheme", type });
  return { id, summary };
}

/* ---------------- lesson plans and records ---------------- */
async function createLessonPlan(store, customer, body) {
  const b = body || {};
  const type = R.typeOf(b.type) ? b.type : customer.school_type;
  const { format } = formatFor(type);
  const base = basics(b, customer);
  const { design, designKey, custom } = resolveDesign(type, b);
  let seed = {};
  if (design && b.subNo) {
    const hit = findSub(design, b.subNo);
    if (!hit) throw err(400, "That topic is not in the design.");
    seed = { strand: hit.st.name, subStrand: hit.sb.name, subNo: hit.sb.no, slo: hit.sb.slo, exp: hit.sb.exp, kiq: hit.sb.kiq, competencies: hit.sb.competencies, values: hit.sb.values, pcis: hit.sb.pcis, links: hit.sb.links, pool: hit.sb.exp, sloAll: hit.sb.slo };
  } else if (b.topic) seed = { subStrand: R.str(b.topic, 200) };
  else throw err(400, "Pick the topic from a curriculum design, or type the topic.");
  const plan = G.cleanPlan(G.lessonPlanFromRow(seed, format, { minutes: R.int(b.minutes, 0) || lessonMinutes(design, format) }));
  const id = await store.insertDoc({
    customer_id: customer.id, kind: "lesson_plan", school_type: type, format: format.key, subject: base.subject, class_name: base.className, term: base.term, year: base.year,
    title: `${F.kindTitle(format, "lesson_plan")}: ${seed.subStrand} (${base.className})`.slice(0, 200), design_key: designKey, design: custom, source_id: null, row_index: null,
    header: headerFor(b, format, base), rows: plan,
  });
  await store.audit(`T:${customer.id}`, "doc.created", "doc", id, { kind: "lesson_plan", type });
  return { id };
}
async function ownDoc(store, customer, id) {
  const doc = await store.getDoc(R.int(id, 0));
  if (!doc || doc.customer_id !== customer.id) throw err(404, "Document not found.");
  return doc;
}
async function ownScheme(store, customer, id) {
  const s = await ownDoc(store, customer, id);
  if (s.kind !== "scheme") throw err(400, "Open a scheme of work first.");
  return s;
}
const designOfDoc = (doc) => (doc.design ? doc.design : doc.design_key ? builtinDesign(doc.school_type, doc.design_key) : null);
async function recordFromScheme(store, customer, schemeId) {
  const s = await ownScheme(store, customer, schemeId);
  const existing = (await store.listDocs(customer.id)).find((d) => d.kind === "record" && d.source_id === s.id);
  if (existing) return { id: existing.id, existing: true };
  const { format } = formatFor(s.school_type);
  const id = await store.insertDoc({
    customer_id: customer.id, kind: "record", school_type: s.school_type, format: s.format, subject: s.subject, class_name: s.class_name, term: s.term, year: s.year,
    title: `${F.kindTitle(format, "record")}: ${s.subject}, ${s.class_name}`.slice(0, 200), design_key: s.design_key, design: s.design, source_id: s.id, row_index: null,
    header: { ...s.header }, rows: G.recordFromScheme(s.rows),
  });
  await store.audit(`T:${customer.id}`, "doc.created", "doc", id, { kind: "record", from: s.id });
  return { id };
}
async function planFromScheme(store, customer, schemeId, rowIndex) {
  const s = await ownScheme(store, customer, schemeId);
  const i = R.int(rowIndex, -1);
  const row = Array.isArray(s.rows) ? s.rows[i] : null;
  if (!row || row.break) throw err(400, "Pick a lesson from the scheme.");
  const existing = (await store.listDocs(customer.id)).find((d) => d.kind === "lesson_plan" && d.source_id === s.id && d.row_index === i);
  if (existing) return { id: existing.id, existing: true };
  const { format } = formatFor(s.school_type);
  const design = designOfDoc(s);
  const hit = design ? findSub(design, row.subNo) : null;
  const extra = hit ? { competencies: hit.sb.competencies, values: hit.sb.values, pcis: hit.sb.pcis, links: hit.sb.links, pool: hit.sb.exp, sloAll: hit.sb.slo } : {};
  const plan = G.lessonPlanFromRow({ ...row, ...extra }, format, { minutes: lessonMinutes(design, format) });
  plan.fields.week = String(row.week || ""); plan.fields.lessonNo = String(row.lesson || "");
  const id = await store.insertDoc({
    customer_id: customer.id, kind: "lesson_plan", school_type: s.school_type, format: s.format, subject: s.subject, class_name: s.class_name, term: s.term, year: s.year,
    title: `${F.kindTitle(format, "lesson_plan")}: ${row.subStrand || s.subject} (week ${row.week}, ${format.words.lesson.toLowerCase()} ${row.lesson})`.slice(0, 200),
    design_key: s.design_key, design: s.design, source_id: s.id, row_index: i, header: { ...s.header }, rows: G.cleanPlan(plan),
  });
  await store.audit(`T:${customer.id}`, "doc.created", "doc", id, { kind: "lesson_plan", from: s.id, row: i });
  return { id };
}

/* ---------------- reading and editing ---------------- */
const summaryView = (d, settings) => ({
  id: d.id, kind: d.kind, type: d.school_type, format: d.format, subject: d.subject, className: d.class_name, term: d.term, year: d.year, title: d.title,
  sourceId: d.source_id, rowIndex: d.row_index, paid: !!d.paid, paidAt: iso(d.paid_at), price: d.paid ? 0 : R.priceFor(d.kind, settings), created: iso(d.created_at), updated: iso(d.updated_at),
});
async function listDocs(store, customer, settings) {
  return (await store.listDocs(customer.id)).map((d) => summaryView(d, settings));
}
async function readDoc(store, customer, id, settings) {
  const d = await ownDoc(store, customer, id);
  const view = { ...summaryView(d, settings), header: d.header || {} };
  if (d.paid) return { doc: { ...view, rows: d.rows }, locked: false, lockedCount: 0 };
  const rows = R.maskBody(d.kind, d.rows, settings);
  return { doc: { ...view, rows }, locked: true, lockedCount: d.kind === "lesson_plan" ? 0 : R.lockedCount(rows) };
}
async function updateDoc(store, customer, id, body) {
  const d = await ownDoc(store, customer, id);
  const b = body || {};
  const patch = {};
  if ("rows" in b) {
    if (!d.paid) throw err(402, "Unlock this document to edit the lessons.");
    patch.rows = d.kind === "lesson_plan" ? G.cleanPlan(b.rows) : G.cleanRows(b.rows);
  }
  if (b.title != null) patch.title = R.str(b.title, 200) || d.title;
  if (b.subject != null && R.str(b.subject, 160)) patch.subject = R.str(b.subject, 160);
  if (b.className != null && R.str(b.className, 120)) patch.class_name = R.str(b.className, 120);
  if (b.term != null) { const t = R.int(b.term); if (t >= 1 && t <= 4) patch.term = t; }
  if (b.year != null) { const y = R.int(b.year); if (y >= 2000 && y <= 2100) patch.year = y; }
  if (b.header && typeof b.header === "object") {
    const { format } = formatFor(d.school_type);
    const allowed = new Set(["teacher", "school", "subject", "className", "lessonsPerWeek", "weeks", "startWeek", "edition", "date", ...(format.scheme.header || []).map((x) => x.key)]);
    const h = { ...(d.header || {}) };
    for (const [k, v] of Object.entries(b.header)) if (allowed.has(k)) h[k] = R.str(v, 600);
    if (patch.subject) h.subject = patch.subject;
    if (patch.class_name) h.className = patch.class_name;
    patch.header = h;
  }
  await store.updateDoc(d.id, patch);
  return { ok: true };
}
async function deleteDoc(store, customer, id) {
  const d = await ownDoc(store, customer, id);
  await store.deleteDoc(d.id);
  await store.audit(`T:${customer.id}`, "doc.deleted", "doc", d.id, { kind: d.kind, paid: !!d.paid });
  return { ok: true };
}

/* ---------------- payments ---------------- */
async function unlockDoc(store, docId, orderId, at) {
  await store.updateDoc(docId, { paid: true, paid_order_id: orderId, paid_at: at });
}
/* deps: { stkPush(tenant, {...}), callbackUrl } */
async function startPayment(store, customer, docId, phoneIn, settings, deps) {
  const s = R.mergeSettings(settings);
  if (!s.enabled) throw err(503, "Teacher Docs payments are paused for a moment. Try again later.");
  const d = await ownDoc(store, customer, docId);
  if (d.paid) throw err(409, "This document is already unlocked.");
  const amount = R.priceFor(d.kind, s);
  if (amount <= 0) {
    const orderId = await store.insertOrder({ customer_id: customer.id, doc_id: d.id, kind: d.kind, title: d.title, amount: 0, phone: null, status: "paid" });
    await store.updateOrder(orderId, { paid_amount: 0, paid_at: new Date(), confirmed_by: "free" });
    await unlockDoc(store, d.id, orderId, new Date());
    return { orderId, status: "paid", amount: 0, message: "Unlocked. This document is free today." };
  }
  const phone = R.msisdn(phoneIn);
  if (!phone) throw err(400, "Enter the M-Pesa number that will pay (e.g. 0712 345 678).");
  const orderId = await store.insertOrder({ customer_id: customer.id, doc_id: d.id, kind: d.kind, title: d.title, amount, phone, status: "pending" });
  try {
    const out = await deps.stkPush("market", { phone, amount: Math.ceil(amount), accountRef: R.accountRef(orderId), description: "Teacher Docs", callbackUrl: deps.callbackUrl });
    await store.updateOrder(orderId, { checkout_request_id: out.checkoutRequestId || null, merchant_request_id: out.merchantRequestId || null });
    await store.audit(`T:${customer.id}`, "order.started", "order", orderId, { doc: d.id, amount });
    return { orderId, status: "pending", amount, message: out.customerMessage || "Check your phone and enter your M-Pesa PIN." };
  } catch (e) {
    if (e.status === 503) {
      // M-Pesa prompts are not set up: the order waits for a manual payment that Doravo Finance confirms with the receipt
      await store.updateOrder(orderId, { manual: true });
      await store.audit(`T:${customer.id}`, "order.manual", "order", orderId, { doc: d.id, amount });
      return { orderId, status: "pending", manual: true, amount, accountRef: R.accountRef(orderId),
        message: s.manualPay ? `${s.manualPay} Use account ${R.accountRef(orderId)} and KSh ${Math.ceil(amount)}.` : `The M-Pesa prompt is not available right now. Contact Doravo${s.supportPhone ? ` on ${s.supportPhone}` : ""} with order ${R.accountRef(orderId)}.` };
    }
    await store.updateOrder(orderId, { status: "failed", failure_reason: String(e.message || "M-Pesa error").slice(0, 300) });
    throw err(502, `M-Pesa could not send the prompt: ${e.message}`);
  }
}
/* From the STK callback or a Finance confirmation. Idempotent; a status query never marks an order paid. */
async function completePayment(store, orderId, { receipt, amount, paidAt, confirmedBy } = {}) {
  const o = await store.getOrder(orderId);
  if (!o) return { ok: false, reason: "order not found" };
  if (o.status === "paid") return { ok: true, already: true, orderId: o.id };
  if (o.status === "refunded") return { ok: false, reason: "order was refunded" };
  const paid = amount == null ? Number(o.amount) : Number(amount);
  if (paid + 0.001 < Math.ceil(Number(o.amount))) {
    await store.updateOrder(o.id, { status: "failed", failure_reason: `Paid KSh ${paid}, expected KSh ${o.amount}. Doravo Finance will check.` }, ["pending", "failed", "cancelled"]);
    await store.audit(confirmedBy || "mpesa", "order.underpaid", "order", o.id, { paid, expected: o.amount, receipt });
    return { ok: false, reason: "underpaid" };
  }
  const at = paidAt ? new Date(paidAt) : new Date();
  let changed;
  try {
    changed = await store.updateOrder(o.id, { status: "paid", mpesa_receipt: receipt ? String(receipt).slice(0, 40) : null, paid_amount: paid, paid_at: at, confirmed_by: confirmedBy || null, failure_reason: null }, ["pending", "failed", "cancelled"]);
  } catch (e) {
    if (e.code === "DUP") return { ok: false, reason: "receipt already used on another order" };
    throw e;
  }
  if (!changed) return { ok: true, already: true, orderId: o.id };
  if (await store.getDoc(o.doc_id)) await unlockDoc(store, o.doc_id, o.id, at);
  await store.audit(confirmedBy || "mpesa", "order.paid", "order", o.id, { receipt, amount: paid, doc: o.doc_id });
  return { ok: true, already: false, orderId: o.id };
}
async function handleStkCallback(store, parsed) {
  if (!parsed || !parsed.checkoutRequestId) return { ok: false, reason: "not an STK callback" };
  const o = await store.orderByCheckout(parsed.checkoutRequestId);
  if (!o) return { ok: false, reason: "unknown checkout id" };
  if (parsed.state !== "success") {
    await store.updateOrder(o.id, { status: parsed.state === "cancelled" ? "cancelled" : "failed", failure_reason: String(parsed.resultDesc || "").slice(0, 300) }, ["pending"]);
    return { ok: true, state: parsed.state, orderId: o.id };
  }
  return completePayment(store, o.id, { receipt: parsed.receipt, amount: parsed.amount, paidAt: parsed.paidAt, confirmedBy: null });
}
async function orderStatus(store, customer, id, deps = {}, now = new Date()) {
  let o = await store.getOrder(R.int(id, 0));
  if (!o || o.customer_id !== customer.id) throw err(404, "Payment not found.");
  if (o.status === "pending" && !o.manual && o.checkout_request_id && deps.stkQuery && now - new Date(o.created_at) > 25000) {
    try {
      const q = await deps.stkQuery("market", o.checkout_request_id);
      if (q && (q.state === "failed" || q.state === "cancelled")) { await store.updateOrder(o.id, { status: q.state, failure_reason: String(q.resultDesc || "").slice(0, 300) }, ["pending"]); o = await store.getOrder(o.id); }
    } catch { /* only a hint */ }
  }
  if (o.status === "pending" && !o.manual && now - new Date(o.created_at) > 10 * 60000) {
    await store.updateOrder(o.id, { status: "failed", failure_reason: "No answer from M-Pesa. If money left your phone, send the M-Pesa message to Doravo." }, ["pending"]);
    o = await store.getOrder(o.id);
  }
  return { id: o.id, docId: o.doc_id, status: o.status, manual: !!o.manual, amount: Number(o.amount), receipt: o.mpesa_receipt || "", failureReason: o.failure_reason || "", accountRef: R.accountRef(o.id) };
}
const orderView = (o) => ({
  id: o.id, ref: R.accountRef(o.id), docId: o.doc_id, kind: o.kind, title: o.title || "", amount: Number(o.amount), status: o.status, manual: !!o.manual, phone: o.phone || "",
  receipt: o.mpesa_receipt || "", paidAt: iso(o.paid_at), at: iso(o.created_at), failureReason: o.failure_reason || "", refundReason: o.refund_reason || "",
  customer: o.customer_name ? { id: o.customer_id, name: o.customer_name, phone: o.customer_phone } : undefined, confirmedBy: o.confirmed_by || "",
});
async function customerOrders(store, customer) { return (await store.listOrders({ customerId: customer.id })).map(orderView); }

/* ---------------- Doravo Finance desk ---------------- */
async function deskOverview(store, settings, now = new Date()) {
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return { ...(await store.stats(month)), byKind: await store.salesByKind(), settings: R.mergeSettings(settings) };
}
async function deskOrders(store, q = {}) { return (await store.listOrders({ status: R.str(q.status, 12) || null, q: R.str(q.q, 120) || null })).map(orderView); }
async function confirmOrder(store, id, receiptIn, by) {
  const receipt = String(receiptIn || "").trim().toUpperCase();
  if (!RECEIPT_RE.test(receipt)) throw err(400, "Enter the M-Pesa receipt (8 to 12 letters and numbers).");
  const used = await store.orderByReceipt(receipt);
  if (used && used.id !== R.int(id, 0)) throw err(409, `That receipt is already on order ${R.accountRef(used.id)}.`);
  const o = await store.getOrder(R.int(id, 0));
  if (!o) throw err(404, "Order not found.");
  const r = await completePayment(store, o.id, { receipt, amount: o.amount, confirmedBy: by });
  if (!r.ok) throw err(409, `Could not confirm: ${r.reason}.`);
  return orderView(await store.getOrder(o.id));
}
async function refundOrder(store, id, reason, by) {
  const o = await store.getOrder(R.int(id, 0));
  if (!o) throw err(404, "Order not found.");
  if (o.status !== "paid") throw err(409, "Only paid orders can be refunded.");
  const why = R.str(reason, 300);
  if (why.length < 4) throw err(400, "Write the reason for the refund.");
  await store.updateOrder(o.id, { status: "refunded", refund_reason: why, refunded_at: new Date() }, ["paid"]);
  const d = await store.getDoc(o.doc_id);
  if (d && d.paid_order_id === o.id) await store.updateDoc(d.id, { paid: false, paid_order_id: null, paid_at: null });
  await store.audit(by, "order.refunded", "order", o.id, { reason: why });
  return { ok: true };
}
async function deskCustomers(store, q = {}) {
  return (await store.listCustomers({ q: R.str(q.q, 120) || null })).map((c) => ({ ...R.customerView(c), docs: c.docs || 0, spent: Number(c.spent || 0), lastLogin: iso(c.last_login_at) }));
}
async function setCustomerStatus(store, id, suspended, by) {
  const c = await store.customerById(R.int(id, 0));
  if (!c) throw err(404, "Customer not found.");
  await store.updateCustomer(c.id, { status: suspended ? "suspended" : "active" });
  await store.audit(by, suspended ? "customer.suspended" : "customer.restored", "customer", c.id, null);
  return R.customerView(await store.customerById(c.id));
}
/* Forgotten password: Finance reads a one-time password to the teacher over the phone (after checking the
   caller uses the account's number). The teacher signs in with it and changes it under Account. */
async function resetCustomerPassword(store, id, by) {
  const c = await store.customerById(R.int(id, 0));
  if (!c) throw err(404, "Customer not found.");
  const crypto = require("crypto");
  const A = "abcdefghjkmnpqrstuvwxyz", D = "23456789";
  const pick = (set) => set[crypto.randomInt(set.length)];
  const temp = `${pick(A)}${pick(A)}${pick(A)}${pick(A)}${pick(D)}${pick(D)}${pick(D)}${pick(D)}`;
  await store.updateCustomer(c.id, { password_hash: await bcrypt.hash(temp, 10), failed_logins: 0, locked_until: null });
  await store.audit(by, "customer.password_reset", "customer", c.id, null);
  return { tempPassword: temp };
}
async function saveSettings(store, body, by) {
  const s = R.mergeSettings(body);
  await store.saveSettings(s);
  await store.audit(by, "settings.saved", "settings", null, s);
  return s;
}

module.exports = {
  signup, login, updateProfile, changePassword, formatFor, meta, library, builtinDesign, resolveDesign, buildScheme, generateScheme, createLessonPlan,
  recordFromScheme, planFromScheme, listDocs, readDoc, updateDoc, deleteDoc, ownDoc, startPayment, completePayment, handleStkCallback, orderStatus,
  customerOrders, orderView, deskOverview, deskOrders, confirmOrder, refundOrder, deskCustomers, setCustomerStatus, resetCustomerPassword, saveSettings, RECEIPT_RE,
};
