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
const SCH = require("./schedule");
const LIB = require("../curriculumLibrary");
const CAM = require("../cambridgePlanning");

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
    // update 43: when and which version of the usage and privacy policies the teacher accepted
    const consent = { consent_at: new Date(), consent_version: R.POLICY_VERSION };
    await store.updateCustomer(c.id, consent);
    await store.audit(`T:${c.id}`, "customer.signup", "customer", c.id, { type: c.school_type, policies: R.POLICY_VERSION });
    return { ...c, ...consent };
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

/* ---------------- your data (update 43, Data Protection Act 2019) ---------------- */
async function exportMyData(store, customer) {
  const docs = await store.listDocs(customer.id);
  const full = [];
  for (const d of docs) {
    const x = d.paid ? await store.getDoc(d.id) : null; // unpaid documents are previews: only their details
    full.push({ id: d.id, kind: d.kind, title: d.title, subject: d.subject, className: d.class_name, term: d.term, year: d.year, paid: !!d.paid,
      created: iso(d.created_at), ...(x ? { header: x.header, content: x.rows } : {}) });
  }
  const orders = (await store.listOrders({ customerId: customer.id })).map((o) => ({ ref: R.accountRef(o.id), title: o.title, amount: Number(o.amount), status: o.status,
    phone: o.phone || "", receipt: o.mpesa_receipt || "", at: iso(o.created_at), paidAt: iso(o.paid_at) }));
  return {
    exportedAt: new Date().toISOString(), service: "Doravo Teacher Docs",
    profile: { ...R.customerView(customer), consentVersion: customer.consent_version || "", consentAt: iso(customer.consent_at), lastLogin: iso(customer.last_login_at) },
    documents: full, payments: orders,
  };
}
/* Deleting an account removes the documents and the personal details. Payment records stay (amount, date,
   M-Pesa code, with the phone number hidden) because Kenyan tax law requires business records to be kept. */
async function deleteAccount(store, customer, password) {
  if (!(await bcrypt.compare(String(password || ""), customer.password_hash || ""))) throw err(400, "Wrong password. Type your current password to delete your account.");
  for (const d of await store.listDocs(customer.id)) await store.deleteDoc(d.id);
  for (const o of await store.listOrders({ customerId: customer.id })) if (o.phone) await store.updateOrder(o.id, { phone: `${String(o.phone).slice(0, 5)}****${String(o.phone).slice(-2)}` });
  const crypto = require("crypto");
  await store.updateCustomer(customer.id, {
    phone: `del${customer.id}`.slice(0, 16), name: "Deleted account", email: null, school_name: null, tsc_no: null,
    password_hash: await bcrypt.hash(crypto.randomBytes(24).toString("hex"), 10), status: "deleted", failed_logins: 0, locked_until: null,
  });
  if (store.addCredits && Number(customer.plan_credits) > 0) await store.addCredits(customer.id, -Number(customer.plan_credits));
  await store.audit(`T:${customer.id}`, "customer.deleted", "customer", customer.id, null);
  return { ok: true };
}

/* ---------------- M-Pesa check for Doravo Finance (update 43) ---------------- */
/* Which settings the Teacher Docs prompt uses, where each one comes from, and what is wrong. Never shows secrets. */
function mpesaCheck(env = process.env, callbackUrl = "") {
  const pick = (k) => {
    if (env[`${k}_MARKET`]) return { value: env[`${k}_MARKET`], from: `${k}_MARKET` };
    if (env[k]) return { value: env[k], from: `${k} (shared, no _MARKET value)` };
    return { value: "", from: "missing" };
  };
  const vars = {};
  for (const k of ["MPESA_ENV", "MPESA_CONSUMER_KEY", "MPESA_CONSUMER_SECRET", "MPESA_SHORTCODE", "MPESA_PASSKEY", "MPESA_TYPE", "MPESA_TILL"]) vars[k] = pick(k);
  const secret = (v) => (v ? `set (${String(v).length} characters)` : "missing");
  const envName = (vars.MPESA_ENV.value || "sandbox").toLowerCase();
  const type = String(vars.MPESA_TYPE.value || "paybill").toLowerCase() === "till" ? "till" : "paybill";
  const problems = [];
  if (envName !== "production") problems.push(`MPESA_ENV_MARKET is "${envName}". Real prompts need MPESA_ENV_MARKET = production (sandbox only reaches Safaricom's test system).`);
  if (!vars.MPESA_CONSUMER_KEY.value || !vars.MPESA_CONSUMER_SECRET.value) problems.push("MPESA_CONSUMER_KEY_MARKET and MPESA_CONSUMER_SECRET_MARKET are needed (from your Daraja production app).");
  if (!vars.MPESA_PASSKEY.value) problems.push("MPESA_PASSKEY_MARKET is missing. Safaricom emails the production passkey after Go Live.");
  if (!/^\d{5,7}$/.test(vars.MPESA_SHORTCODE.value)) problems.push("MPESA_SHORTCODE_MARKET must be your paybill number, or for a till the Store number (also called the HO number), not the till number.");
  if (type === "till" && !/^\d{5,8}$/.test(vars.MPESA_TILL.value)) problems.push("MPESA_TILL_MARKET must be the till number that receives the money.");
  if (type === "till" && vars.MPESA_TILL.value && vars.MPESA_TILL.value === vars.MPESA_SHORTCODE.value) problems.push("MPESA_SHORTCODE_MARKET and MPESA_TILL_MARKET are the same. For a till, the shortcode is the Store (HO) number and is different from the till number.");
  if (!/^https:\/\/[^/\s]+\.[^/\s]+\//i.test(String(callbackUrl || ""))) problems.push("PUBLIC_API_URL_MARKET is missing. Set it to https://asumbi-backend.onrender.com so Safaricom can tell Doravo the payment went through.");
  if (!env.FEES_WEBHOOK_SECRET) problems.push("FEES_WEBHOOK_SECRET is missing (24+ random characters). It protects the payment callback.");
  return {
    environment: envName, type, shortcode: vars.MPESA_SHORTCODE.value, till: type === "till" ? vars.MPESA_TILL.value : "",
    consumerKey: secret(vars.MPESA_CONSUMER_KEY.value), consumerSecret: secret(vars.MPESA_CONSUMER_SECRET.value), passkey: secret(vars.MPESA_PASSKEY.value),
    callbackHost: (() => { try { return new URL(callbackUrl).host; } catch { return ""; } })(),
    sources: Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, v.from])),
    problems, ready: problems.length === 0,
  };
}
/* Plain-language meaning of Daraja's error messages. */
function mpesaHint(message) {
  const m = String(message || "").toLowerCase();
  if (/invalid access token|invalid credentials|client_credentials|unauthori|wrong credentials|400\.008/.test(m)) return "The consumer key / secret do not match the environment. Use the PRODUCTION app's key and secret with MPESA_ENV_MARKET = production.";
  if (/merchant does not exist|invalid businessshortcode|invalid shortcode/.test(m)) return "Safaricom does not know this shortcode for M-Pesa Express. For a till use the Store (HO) number as MPESA_SHORTCODE_MARKET, and make sure the production Daraja app was approved for that number.";
  if (/invalid partyb|partyb/.test(m)) return "The till number (MPESA_TILL_MARKET) is wrong or not under this Store number.";
  if (/password|passkey|wrong credentials|400\.002/.test(m)) return "The passkey does not belong to this shortcode. Use the production passkey Safaricom emailed for the Store / paybill number.";
  if (/callback/.test(m)) return "Safaricom refused the callback URL. Set PUBLIC_API_URL_MARKET to https://asumbi-backend.onrender.com.";
  if (/transactiontype|transaction type/.test(m)) return "The shortcode type is wrong. Set MPESA_TYPE_MARKET = till for Buy Goods, or paybill for a paybill.";
  if (/system is busy|timed out|could not reach|spike/.test(m)) return "Safaricom was busy or unreachable. Try again in a minute.";
  if (/not set up|not configured/.test(m)) return "Some M-Pesa settings are missing (see the list above).";
  return "";
}
async function mpesaTest(mpesa, phoneIn, callbackUrl) {
  const phone = R.msisdn(phoneIn);
  if (!phone) throw err(400, "Type the phone number that should get the KSh 1 test prompt.");
  try {
    const out = await mpesa.stkPush("market", { phone, amount: 1, accountRef: "DTDTEST", description: "Test", callbackUrl });
    return { ok: true, message: `Prompt sent to 0${phone.slice(-9)}. Enter the PIN to pay KSh 1 to your own till, or cancel: either way the setup works.`, checkoutRequestId: out.checkoutRequestId || "" };
  } catch (e) {
    return { ok: false, message: String(e.message || "M-Pesa error").slice(0, 300), hint: mpesaHint(e.message) };
  }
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
  return { enabled: s.enabled, types: R.TYPES, formats, prices: s.prices, previewRows: s.previewRows, termWeeks: F.TERM_WEEKS, terms: [1, 2, 3], defaultTerm: F.defaultTerm(now), supportPhone: s.supportPhone, supportEmail: s.supportEmail, policyVersion: R.POLICY_VERSION,
    rules: { recordMinLessons: s.recordMinLessons, recordNeedsPaidScheme: s.recordNeedsPaidScheme, lessonPlanMinBuy: s.lessonPlanMinBuy } };
}
function library(type) {
  const t = R.typeOf(type);
  if (!t || !t.library) return [];
  const band = t.grades;
  return LIB.builtinForSystem(t.system).map((d) => ({ ...LIB.summarise(d), ...(t.system === "cambridge" ? { origin: "cambridge", syllabusCode: d.syllabusCode, sourceUrl: d.sourceUrl, mirrorUrl: d.mirrorUrl, status: d.status } : {}), recommended: t.system === "cbe" ? !!band && d.grade != null && d.grade >= band[0] && d.grade <= band[1] : true }))
    .sort((a, b) => (b.recommended - a.recommended) || ((a.grade ?? 99) - (b.grade ?? 99)) || String(a.category || "").localeCompare(String(b.category || "")) || a.subject.localeCompare(b.subject));
}
function builtinDesign(type, key) {
  const t = R.typeOf(type);
  if (!t || !t.library) return null;
  const d = LIB.builtinDesign(String(key || ""));
  return d && LIB.systemOf(d) === t.system ? (t.system === "cambridge" ? { ...d, origin: "cambridge" } : d) : null;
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
  if (!(term >= 1 && term <= F.maxTermForType(R.typeOf(b.type) ? b.type : customer && customer.school_type)) || !(year >= 2000 && year <= 2100)) throw err(400, "Choose the term and year.");
  return { subject, className, term, year, teacher: R.str(b.teacherName, 120) || customer.name, school: R.str(b.schoolName, 160) || customer.school_name || "" };
}
function headerFor(b, format, base, design) {
  const allowed = new Set([...(format.scheme.header || []).map((x) => x.key), ...(format.key === "cambridge" ? ["edition", "sourceUrl", "mirrorUrl", "driveUrl", "sourceNote"] : [])]);
  const extra = { ...CAM.designHeader(design) };
  for (const [k, v] of Object.entries(b.header && typeof b.header === "object" ? b.header : {})) if (allowed.has(k) && (v != null && String(v).trim())) extra[k] = R.str(v, 600);
  Object.assign(extra, CAM.designHeader(design));
  const h = b.header && typeof b.header === "object" ? b.header : {};
  if (h.sloOpener != null) extra.sloOpener = F.sloOpenerOn({ sloOpener: h.sloOpener }) ? "on" : "off"; // update 47
  if (h.coursebook) extra.coursebook = R.str(h.coursebook, 300);
  return { ...extra, teacher: base.teacher, school: base.school, subject: base.subject, className: base.className };
}
function markLastWeek(rows, lastWeek, first, last) {
  const validDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
  if ((first && !validDate(first)) || (last && !validDate(last)) || (first && last && first > last)) throw err(400, "Enter valid last-week lesson dates in order.");
  const positions = rows.map((r, i) => r.break || Number(r.week) !== lastWeek ? -1 : i).filter(i => i >= 0);
  if ((first || last) && !positions.length) throw err(400, "The final week has no teaching lessons for these dates.");
  if (first) rows[positions[0]].lessonMarker = `First lesson of last week: ${first}`;
  if (last) { const row = rows[positions[positions.length-1]]; row.lessonMarker = [row.lessonMarker, `Last lesson of last week: ${last}`].filter(Boolean).join("; "); }
  return rows;
}

/* ---------------- schemes ---------------- */
function buildScheme(type, b) {
  const { format } = formatFor(type);
  const { design, designKey, custom } = resolveDesign(type, b);
  const term = R.int(b.term, 1);
  const weeks = Math.max(1, Math.min(20, R.int(b.weeks, F.termWeeksForType(type)[term] || 13)));
  const perWeek = Math.max(1, Math.min(15, R.int(b.lessonsPerWeek, (design && design.lessonsPerWeek) || 5)));
  const startWeek = Math.max(1, Math.min(weeks, R.int(b.startWeek, 1)));
  const startLesson = b.startLesson == null ? 1 : Number(b.startLesson);
  const endWeek = b.endWeek == null ? weeks : Number(b.endWeek);
  const endLesson = b.endLesson == null ? perWeek : Number(b.endLesson);
  const schedule = SCH.makeSchedule({ weeks, perWeek, startWeek, startLesson, endWeek, endLesson, breaks: b.breaks || [], doubleLessons: b.doubleLessons || [], weekOneMonday: b.weekOneMonday || "", lessonDays: b.lessonDays || [] });
  const first = R.str(b.firstLastWeekDate, 10), last = R.str(b.lastLastWeekDate, 10);
  let out;
  if (!design) {
    if (!b.blank) throw err(400, "Pick a curriculum design, type your own topics, or start a blank scheme.");
    out = { rows: schedule.slots.map(x => ({...x})), totalLessons: 0, placedLessons: 0, capacity: schedule.capacity, unplaced: [] };
  } else {
    out = G.generateScheme({
      design, subNos: Array.isArray(b.subNos) && b.subNos.length ? b.subNos.slice(0, 200).map(String) : null, lessonsOverride: b.lessonsOverride && typeof b.lessonsOverride === "object" ? b.lessonsOverride : null,
      weeks, lessonsPerWeek: perWeek, startWeek, scheduleSlots: schedule.slots, defaults: format.defaults, format, className: R.str(b.className, 120),
      coursebook: R.str((b.header && b.header.coursebook) || b.coursebook || "", 300),
    });
  }
  out.rows = SCH.mergePairs(markLastWeek(out.rows, endWeek, first, last), schedule.pairs);
  out.rows = G.cleanRows(out.rows);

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
  const header = { ...headerFor(b, built.format, base, built.design), lessonsPerWeek: built.perWeek, weeks: built.weeks, startWeek: built.startWeek, edition: built.design ? built.design.edition || "" : "" };
  const id = await store.insertDoc({
    customer_id: customer.id, kind: "scheme", school_type: type, format: built.format.key, subject: base.subject, class_name: base.className, term: base.term, year: base.year,
    title: R.str(b.title, 200) || `${F.kindTitle(built.format, "scheme")}: ${base.subject}, ${base.className}`, design_key: built.designKey, design: built.custom, source_id: null, row_index: null,
    header, rows: built.out.rows,
  });
  await store.audit(`T:${customer.id}`, "doc.created", "doc", id, { kind: "scheme", type });
  return { id, summary };
}

/* ---------------- lesson plans and records ---------------- */
/* Update 42: lesson plans the teacher already paid for in a set unlock as they are made. The credit is taken
   atomically from the customer; the order it came from is noted so a refund of that order re-locks the plan. */
async function spendPlanCredit(store, customer, docId) {
  if (!store.useCredit) return false;
  const used = await store.useCredit(customer.id);
  if (!used.ok) return false;
  const src = (await store.listOrders({ customerId: customer.id }))
    .filter((o) => o.status === "paid" && o.kind === "lesson_plan" && Number(o.credits) > 0).sort((a, b) => a.id - b.id)[0] || null;
  if (src) await store.updateOrder(src.id, { credits: Number(src.credits) - 1 });
  await unlockDoc(store, docId, src ? src.id : null, new Date());
  await store.audit(`T:${customer.id}`, "doc.unlocked_credit", "doc", docId, { order: src ? src.id : null, left: used.left });
  return true;
}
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
    seed = { strand: hit.sb.strand || hit.st.name, subStrand: hit.sb.name, subNo: hit.sb.no, slo: hit.sb.slo, exp: hit.sb.exp, kiq: hit.sb.kiq, competencies: hit.sb.competencies, values: hit.sb.values, pcis: hit.sb.pcis, links: hit.sb.links, pool: hit.sb.exp, sloAll: hit.sb.slo,
      ...(CAM.isCambridge(design) ? { sourceRef: CAM.sourceReference(hit.sb), resources: hit.sb.resources, assessment: hit.sb.assessment } : {}) };
  } else if (b.topic) seed = { subStrand: R.str(b.topic, 200) };
  else throw err(400, "Pick the topic from a curriculum design, or type the topic.");
  const plan = G.cleanPlan(G.lessonPlanFromRow(seed, format, { minutes: R.int(b.minutes, 0) || lessonMinutes(design, format), subject: (design && design.subject) || base.subject, className: base.className, designKey, design: seed.subNo ? design : null, coursebook: R.str((b.header && b.header.coursebook) || b.coursebook || "", 200) }));
  const id = await store.insertDoc({
    customer_id: customer.id, kind: "lesson_plan", school_type: type, format: format.key, subject: base.subject, class_name: base.className, term: base.term, year: base.year,
    title: `${F.kindTitle(format, "lesson_plan")}: ${seed.subStrand} (${base.className})`.slice(0, 200), design_key: designKey, design: custom, source_id: null, row_index: null,
    header: headerFor(b, format, base, design), rows: plan,
  });
  await store.audit(`T:${customer.id}`, "doc.created", "doc", id, { kind: "lesson_plan", type });
  const prepaid = await spendPlanCredit(store, customer, id);
  return { id, ...(prepaid ? { prepaid: true } : {}) };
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
/* Update 42: the rules Doravo Finance can switch on for a record of work. Checked when the record is made and
   again before it is paid for (a record made before a rule was switched on is still held to it). */
function recordRuleProblem(format, scheme, rows, settings) {
  const s = R.mergeSettings(settings);
  const kinds = { scheme: F.kindTitle(format, "scheme").toLowerCase(), record: F.kindTitle(format, "record").toLowerCase() };
  const word = (format.words && format.words.lesson ? format.words.lesson : "Lesson").toLowerCase();
  if (s.recordNeedsPaidScheme && !(scheme && scheme.paid)) {
    return err(402, scheme
      ? `Unlock (pay for) this ${kinds.scheme} first. A ${kinds.record} can only be made from a ${kinds.scheme} you have paid for.`
      : `A ${kinds.record} can only be made from a ${kinds.scheme} you have paid for, and its ${kinds.scheme} is no longer in your documents. Make and unlock the ${kinds.scheme} again.`,
    { code: "SCHEME_NOT_PAID" });
  }
  if (s.recordMinLessons > 0) {
    const n = R.lessonCount(rows);
    if (n < s.recordMinLessons) {
      return err(400, `A ${kinds.record} needs at least ${s.recordMinLessons} ${word}s. This ${kinds.scheme} has ${n} ${word}${n === 1 ? "" : "s"} (breaks and revision / catch-up rows do not count). Add more topics or weeks to the ${kinds.scheme}, then try again.`,
        { code: "RECORD_TOO_SHORT", have: n, need: s.recordMinLessons });
    }
  }
  return null;
}
async function recordFromScheme(store, customer, schemeId, settings) {
  const s = await ownScheme(store, customer, schemeId);
  const existing = (await store.listDocs(customer.id)).find((d) => d.kind === "record" && d.source_id === s.id);
  if (existing) return { id: existing.id, existing: true };
  const { format } = formatFor(s.school_type);
  const rows = G.recordFromScheme(s.rows, format);
  const problem = recordRuleProblem(format, s, rows, settings);
  if (problem) throw problem;
  const id = await store.insertDoc({
    customer_id: customer.id, kind: "record", school_type: s.school_type, format: s.format, subject: s.subject, class_name: s.class_name, term: s.term, year: s.year,
    title: `${F.kindTitle(format, "record")}: ${s.subject}, ${s.class_name}`.slice(0, 200), design_key: s.design_key, design: s.design, source_id: s.id, row_index: null,
    header: { ...s.header }, rows,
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
  const extra = hit ? { competencies: hit.sb.competencies, values: hit.sb.values, pcis: hit.sb.pcis, links: hit.sb.links, pool: hit.sb.exp, sloAll: hit.sb.slo,
    ...(CAM.isCambridge(design) ? { sourceRef: CAM.sourceReference(hit.sb) } : {}) } : {};
  const plan = G.lessonPlanFromRow({ ...row, ...extra }, format, { minutes: lessonMinutes(design, format) * (Number(row.periods) === 2 ? 2 : 1), subject: (design && design.subject) || s.subject, design, className: s.class_name, designKey: s.design_key || "" });
  plan.fields.week = String(row.week || ""); plan.fields.lessonNo = String(row.lesson || "");
  const id = await store.insertDoc({
    customer_id: customer.id, kind: "lesson_plan", school_type: s.school_type, format: s.format, subject: s.subject, class_name: s.class_name, term: s.term, year: s.year,
    title: `${F.kindTitle(format, "lesson_plan")}: ${row.subStrand || s.subject} (week ${row.week}, ${format.words.lesson.toLowerCase()} ${row.lesson})`.slice(0, 200),
    design_key: s.design_key, design: s.design, source_id: s.id, row_index: i, header: { ...s.header }, rows: G.cleanPlan(plan),
  });
  await store.audit(`T:${customer.id}`, "doc.created", "doc", id, { kind: "lesson_plan", from: s.id, row: i });
  const prepaid = await spendPlanCredit(store, customer, id);
  return { id, ...(prepaid ? { prepaid: true } : {}) };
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
  const planCredits = Math.max(0, Number(customer.plan_credits) || 0);
  if (d.paid) return { doc: { ...view, rows: d.rows }, locked: false, lockedCount: 0, planCredits };
  const rows = R.maskBody(d.kind, d.rows, settings);
  const out = { doc: { ...view, rows }, locked: true, lockedCount: d.kind === "lesson_plan" ? 0 : R.lockedCount(rows), planCredits };
  if (d.kind === "lesson_plan") { const b = await planBundle(store, customer, d, settings); if (b.size > 1) out.bundle = bundleView(b, settings); }
  if (d.kind === "record") {
    const scheme = d.source_id ? await store.getDoc(d.source_id) : null;
    const p = recordRuleProblem(formatFor(d.school_type).format, scheme && scheme.customer_id === customer.id ? scheme : null, d.rows, settings);
    if (p) out.blocked = p.message;
  }
  return out;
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
    const allowed = new Set(["teacher", "school", "subject", "className", "lessonsPerWeek", "weeks", "startWeek", "edition", "date", "sloOpener", "coursebook", ...(format.key === "cambridge" ? ["sourceUrl", "mirrorUrl", "driveUrl", "sourceNote"] : []), ...(format.scheme.header || []).map((x) => x.key)]);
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
/* Update 42: when Finance sells lesson plans in sets of N, one payment covers N plans: this one, the teacher's
   other locked plans (oldest first), and the rest as prepaid plans that unlock as soon as they are made. */
async function planBundle(store, customer, d, settings) {
  const size = R.mergeSettings(settings).lessonPlanMinBuy;
  if (size <= 1) return { size: 1, docs: [d], credits: 0 };
  const others = (await store.listDocs(customer.id)).filter((x) => x.kind === "lesson_plan" && !x.paid && x.id !== d.id).sort((a, b) => a.id - b.id);
  const docs = [d, ...others.slice(0, size - 1)];
  return { size, docs, credits: size - docs.length };
}
const bundleView = (b, settings) => ({
  size: b.size, credits: b.credits, unitPrice: R.priceFor("lesson_plan", settings), amount: R.priceFor("lesson_plan", settings) * b.size,
  docs: b.docs.map((x) => ({ id: x.id, title: x.title })),
});
/* deps: { stkPush(tenant, {...}), callbackUrl, wallet?, amount?, useWallet? }
   update 71: with a wallet the teacher types the amount (at least price − wallet) or pays from the wallet. */
async function startPayment(store, customer, docId, phoneIn, settings, deps) {
  const W = deps.wallet ? require("../wallet/service") : null;
  const owner = W ? require("../wallet/rules").owner("docs", customer.id, `${customer.name || "Teacher"} (0${String(customer.phone || "").slice(-9)})`) : null;
  const s = R.mergeSettings(settings);
  if (!s.enabled) throw err(503, "Teacher Docs payments are paused for a moment. Try again later.");
  const d = await ownDoc(store, customer, docId);
  if (d.paid) throw err(409, "This document is already unlocked.");
  if (d.kind === "record") {
    const scheme = d.source_id ? await store.getDoc(d.source_id) : null;
    const problem = recordRuleProblem(formatFor(d.school_type).format, scheme && scheme.customer_id === customer.id ? scheme : null, d.rows, s);
    if (problem) throw problem;
  }
  if (d.kind === "lesson_plan" && Number(customer.plan_credits) > 0 && (await spendPlanCredit(store, customer, d.id))) {
    return { orderId: null, status: "paid", amount: 0, prepaid: true, message: "Unlocked with one of the lesson plans you already paid for." };
  }
  let amount = R.priceFor(d.kind, s);
  let bundle = null;
  if (d.kind === "lesson_plan" && amount > 0 && s.lessonPlanMinBuy > 1) {
    const b = await planBundle(store, customer, d, s);
    bundle = { quantity: b.size, doc_ids: b.docs.map((x) => x.id), title: `${b.size} × ${F.kindTitle(formatFor(d.school_type).format, "lesson_plan")}` };
    amount = amount * b.size;
  }
  const orderBase = { customer_id: customer.id, doc_id: d.id, kind: d.kind, title: bundle ? bundle.title : d.title, ...(bundle ? { quantity: bundle.quantity, doc_ids: bundle.doc_ids } : {}) };
  if (amount <= 0) {
    const orderId = await store.insertOrder({ customer_id: customer.id, doc_id: d.id, kind: d.kind, title: d.title, amount: 0, phone: null, status: "paid" });
    await store.updateOrder(orderId, { paid_amount: 0, paid_at: new Date(), confirmed_by: "free" });
    await unlockDoc(store, d.id, orderId, new Date());
    return { orderId, status: "paid", amount: 0, message: "Unlocked. This document is free today." };
  }
  const p = W ? await W.planFor(deps.wallet, owner, { price: Math.ceil(amount), amount: deps.amount, useWallet: !!deps.useWallet }) : { mode: "mpesa", amount: Math.ceil(amount) };
  if (p.mode === "wallet") {
    const orderId = await store.insertOrder({ ...orderBase, amount, phone: null, status: "pending", pay_amount: 0 });
    const r = await W.payFromWallet({ wallet: deps.wallet, owner, area: "docs", ref: `order:${orderId}`, price: Math.ceil(amount), actor: `T:${customer.id}`, label: orderBase.title,
      complete: (amt) => completePayment(store, orderId, { amount: amt, confirmedBy: "wallet" }) });
    await store.audit(`T:${customer.id}`, "order.wallet", "order", orderId, { doc: d.id, amount });
    return { orderId, status: "paid", amount, paidFrom: "wallet", balance: r.balance, ...(bundle ? { quantity: bundle.quantity } : {}), message: "Paid from your Doravo wallet. The document is unlocked." };
  }
  const phone = R.msisdn(phoneIn);
  if (!phone) throw err(400, "Enter the M-Pesa number that will pay (e.g. 0712 345 678).");
  // update 43: a second tap within 90 s does not send a second prompt (no paying twice by accident)
  const now = Date.now();
  const recent = (await store.listOrders({ customerId: customer.id })).find((o) => o.status === "pending" && !o.manual && o.checkout_request_id
    && (o.doc_id === d.id || (o.doc_ids || []).includes(d.id)) && now - new Date(o.created_at).getTime() < 90000);
  if (recent) {
    return { orderId: recent.id, status: "pending", amount: Number(recent.amount), reused: true,
      message: `We already sent an M-Pesa prompt to 0${String(recent.phone || phone).slice(-9)}. Check your phone and enter your PIN.` };
  }
  const orderId = await store.insertOrder({ ...orderBase, amount, phone, status: "pending", ...(W ? { pay_amount: p.amount } : {}) });
  try {
    if (deps.callbackUrl !== undefined && !/^https:\/\/[^/\s]+\//i.test(String(deps.callbackUrl || ""))) {
      // without a public https callback Safaricom refuses the prompt; Finance sees why under Teacher Docs > M-Pesa check
      await store.audit("system", "mpesa.misconfigured", "order", orderId, { reason: "PUBLIC_API_URL_MARKET is missing or not https" });
      throw Object.assign(new Error("M-Pesa callback URL is not set"), { status: 503 });
    }
    const out = await deps.stkPush("market", { phone, amount: p.amount, accountRef: R.accountRef(orderId), description: "Teacher Docs", callbackUrl: deps.callbackUrl });
    await store.updateOrder(orderId, { checkout_request_id: out.checkoutRequestId || null, merchant_request_id: out.merchantRequestId || null });
    await store.audit(`T:${customer.id}`, "order.started", "order", orderId, { doc: d.id, amount, ...(p.amount !== Math.ceil(amount) ? { prompt: p.amount } : {}) });
    return { orderId, status: "pending", amount, payAmount: p.amount, ...(bundle ? { quantity: bundle.quantity } : {}), message: out.customerMessage || "Check your phone and enter your M-Pesa PIN." };
  } catch (e) {
    if (e.status === 503) {
      // M-Pesa prompts are not set up: the order waits for a manual payment that Doravo Finance confirms with the receipt
      await store.updateOrder(orderId, { manual: true });
      await store.audit(`T:${customer.id}`, "order.manual", "order", orderId, { doc: d.id, amount });
      return { orderId, status: "pending", manual: true, amount, payAmount: p.amount, accountRef: R.accountRef(orderId),
        message: s.manualPay ? `${s.manualPay} Use account ${R.accountRef(orderId)} and KSh ${p.amount}.` : `The M-Pesa prompt is not available right now. Contact Doravo${s.supportPhone ? ` on ${s.supportPhone}` : ""} with order ${R.accountRef(orderId)}.` };
    }
    await store.updateOrder(orderId, { status: "failed", failure_reason: String(e.message || "M-Pesa error").slice(0, 300) });
    await store.audit("system", "mpesa.prompt_failed", "order", orderId, { error: String(e.message || "").slice(0, 300) });
    throw err(502, `M-Pesa could not send the prompt (${String(e.message || "error").slice(0, 120)}). No money was taken. Try again in a minute${s.supportPhone ? ` or call Doravo on ${s.supportPhone}` : ""}.`);
  }
}
/* From the STK callback or a Finance confirmation. Idempotent; a status query never marks an order paid.
   update 71: with { wallet } the M-Pesa money goes into the teacher's wallet and the price is taken from it. */
async function completePayment(store, orderId, { receipt, amount, paidAt, confirmedBy, wallet } = {}) {
  if (wallet) {
    const o = await store.getOrder(orderId);
    if (!o) return { ok: false, reason: "order not found" };
    if (o.status === "paid") return completePayment(store, orderId, { receipt, amount: o.amount, paidAt, confirmedBy }); // adds a late receipt
    const W = require("../wallet/service");
    const c = store.customerById ? await store.customerById(o.customer_id) : null;
    const owner = require("../wallet/rules").owner("docs", o.customer_id, c ? `${c.name || "Teacher"} (0${String(c.phone || "").slice(-9)})` : null);
    const paid = amount == null ? Number(o.pay_amount != null && o.pay_amount > 0 ? o.pay_amount : o.amount) : Number(amount);
    return W.settle({ wallet, owner, area: "docs", ref: `order:${o.id}`, price: Math.ceil(Number(o.amount)), paid, receipt, actor: confirmedBy || "mpesa", label: `Teacher Docs ${R.accountRef(o.id)}`,
      complete: (amt) => completePayment(store, o.id, { receipt, amount: amt, paidAt, confirmedBy }),
      fail: (msg) => store.updateOrder(o.id, { status: "failed", failure_reason: msg.slice(0, 300) }, ["pending", "failed", "cancelled"]) });
  }
  const o = await store.getOrder(orderId);
  if (!o) return { ok: false, reason: "order not found" };
  if (o.status === "paid") {
    // paid earlier from Safaricom's status answer: the late callback adds the receipt
    if (receipt && !o.mpesa_receipt) { try { await store.updateOrder(o.id, { mpesa_receipt: String(receipt).slice(0, 40) }); } catch { /* receipt on another order */ } }
    return { ok: true, already: true, orderId: o.id };
  }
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
  const ids = o.doc_ids && o.doc_ids.length ? o.doc_ids : [o.doc_id];
  let unlocked = 0;
  for (const id of ids) {
    const doc = await store.getDoc(id);
    // a plan deleted, or unlocked by another payment, since this order started becomes a prepaid plan instead
    if (doc && doc.customer_id === o.customer_id && !doc.paid) { await unlockDoc(store, id, o.id, at); unlocked += 1; }
    else if (doc && doc.paid && doc.paid_order_id === o.id) unlocked += 1;
  }
  // Nobody pays and gets nothing (update 43): a lesson plan paid for twice becomes a prepaid plan; any other
  // document that was already unlocked (or deleted) is flagged for Doravo Finance to refund.
  const credits = o.kind === "lesson_plan" ? Math.max(0, (o.quantity || 1) - unlocked) : 0;
  if (credits && store.addCredits) { await store.updateOrder(o.id, { credits }); await store.addCredits(o.customer_id, credits); }
  if (o.kind !== "lesson_plan" && unlocked === 0) {
    const note = `Paid but the document was already unlocked or deleted. Refund KSh ${Math.ceil(paid)} to the teacher.`;
    await store.updateOrder(o.id, { note });
    await store.audit(confirmedBy || "mpesa", "order.refund_due", "order", o.id, { doc: o.doc_id, amount: paid });
  }
  await store.audit(confirmedBy || "mpesa", "order.paid", "order", o.id, { receipt, amount: paid, doc: o.doc_id, ...(ids.length > 1 || credits ? { docs: ids, unlocked, credits } : {}) });
  /* Referral conversion (best-effort): the referred teacher's first PAID document
     earns the referrer a pending reward. Deduped in utils/referrals, and only
     when this teacher actually arrived with a referral code at sign-up. */
  if (paid > 0) {
    try {
      const cust = await store.customerById(o.customer_id);
      await require("../referrals").attributeConversionHome({
        referredType: "teacher", referredKey: `customer:${o.customer_id}`,
        referredLabel: cust ? cust.name : "", guardContact: cust ? cust.phone : "",
        detail: { via: "first_paid_doc", orderId: o.id, amount: paid },
      });
    } catch { /* referrals are best-effort */ }
  }
  return { ok: true, already: false, orderId: o.id };
}
async function handleStkCallback(store, parsed, wallet = null) {
  if (!parsed || !parsed.checkoutRequestId) return { ok: false, reason: "not an STK callback" };
  const o = await store.orderByCheckout(parsed.checkoutRequestId);
  if (!o) return { ok: false, reason: "unknown checkout id" };
  if (parsed.state !== "success") {
    await store.updateOrder(o.id, { status: parsed.state === "cancelled" ? "cancelled" : "failed", failure_reason: String(parsed.resultDesc || "").slice(0, 300) }, ["pending"]);
    return { ok: true, state: parsed.state, orderId: o.id };
  }
  return completePayment(store, o.id, { receipt: parsed.receipt, amount: parsed.amount, paidAt: parsed.paidAt, confirmedBy: null, wallet });
}
async function orderStatus(store, customer, id, deps = {}, now = new Date()) {
  let o = await store.getOrder(R.int(id, 0));
  if (!o || o.customer_id !== customer.id) throw err(404, "Payment not found.");
  if (o.status === "pending" && !o.manual && o.checkout_request_id && deps.stkQuery && now - new Date(o.created_at) > 15000) {
    await askSafaricom(store, o, deps.stkQuery, deps.wallet || null);
    o = await store.getOrder(o.id);
  }
  if (o.status === "pending" && !o.manual && now - new Date(o.created_at) > 10 * 60000) {
    await store.updateOrder(o.id, { status: "failed", failure_reason: "No answer from M-Pesa. If money left your phone, send the M-Pesa message to Doravo." }, ["pending"]);
    o = await store.getOrder(o.id);
  }
  return { id: o.id, docId: o.doc_id, status: o.status, manual: !!o.manual, amount: Number(o.amount), payAmount: o.pay_amount == null ? null : Number(o.pay_amount), quantity: o.quantity || 1, credits: o.credits || 0, claimed: !!o.claim_receipt, note: o.note || "", receipt: o.mpesa_receipt || "", failureReason: o.failure_reason || "", accountRef: R.accountRef(o.id) };
}
/* update 43: Safaricom's own status answer (server to server, with Doravo's credentials) is enough to unlock:
   if the callback never reaches us, the teacher still gets the document. The receipt is added by the callback
   when it arrives. */
async function askSafaricom(store, o, stkQuery, wallet = null) {
  try {
    const q = await stkQuery("market", o.checkout_request_id);
    if (!q) return null;
    if (q.state === "success") return completePayment(store, o.id, { amount: wallet ? null : o.amount, confirmedBy: "mpesa-status", wallet });
    if (q.state === "failed" || q.state === "cancelled") await store.updateOrder(o.id, { status: q.state, failure_reason: String(q.resultDesc || "").slice(0, 300) }, ["pending"]);
    return q;
  } catch { return null; /* only a hint; the callback or the next check decides */ }
}
/* Runs every minute on the server: prompts 20 s to 30 min old whose callback has not arrived. */
async function reconcilePending(store, stkQuery, now = new Date(), wallet = null) {
  if (!store.pendingPrompts) return { checked: 0 };
  const list = await store.pendingPrompts(new Date(now.getTime() - 20000), new Date(now.getTime() - 30 * 60000));
  let paid = 0;
  for (const o of list) { const r = await askSafaricom(store, o, stkQuery, wallet); if (r && r.ok && !r.already) paid += 1; }
  return { checked: list.length, paid };
}
/* "I paid but it is still locked": the teacher types the M-Pesa code; Doravo Finance checks it and confirms.
   A claim never unlocks by itself (anyone could type a code). */
async function claimPayment(store, customer, docId, receiptIn, settings) {
  const receipt = String(receiptIn || "").trim().toUpperCase().replace(/\s+/g, "");
  if (!RECEIPT_RE.test(receipt)) throw err(400, "Type the M-Pesa code from the payment SMS, e.g. TKA1B2C3D4.");
  const d = await ownDoc(store, customer, docId);
  if (d.paid) return { ok: true, already: true, message: "This document is already unlocked." };
  const used = await store.orderByReceipt(receipt);
  if (used && used.status === "paid") throw err(409, "That M-Pesa code has already been used for another payment.");
  const s = R.mergeSettings(settings);
  let o = (await store.listOrders({ customerId: customer.id })).find((x) => (x.doc_id === d.id || (x.doc_ids || []).includes(d.id)) && x.status !== "paid" && x.status !== "refunded");
  if (!o) {
    const id = await store.insertOrder({ customer_id: customer.id, doc_id: d.id, kind: d.kind, title: d.title, amount: R.priceFor(d.kind, s), phone: customer.phone, status: "pending" });
    await store.updateOrder(id, { manual: true });
    o = await store.getOrder(id);
  }
  await store.updateOrder(o.id, { claim_receipt: receipt, claimed_at: new Date() });
  await store.audit(`T:${customer.id}`, "order.claimed", "order", o.id, { receipt, doc: d.id });
  return { ok: true, orderId: o.id, message: `Thank you. Doravo will check M-Pesa code ${receipt} and unlock your document${s.supportPhone ? `. Questions: ${s.supportPhone}` : ""}.` };
}
const orderView = (o) => ({
  id: o.id, ref: R.accountRef(o.id), docId: o.doc_id, kind: o.kind, title: o.title || "", amount: Number(o.amount), quantity: o.quantity || 1, credits: o.credits || 0, status: o.status, manual: !!o.manual, phone: o.phone || "",
  receipt: o.mpesa_receipt || "", paidAt: iso(o.paid_at), at: iso(o.created_at), failureReason: o.failure_reason || "", refundReason: o.refund_reason || "",
  customer: o.customer_name ? { id: o.customer_id, name: o.customer_name, phone: o.customer_phone } : undefined, confirmedBy: o.confirmed_by || "",
  claimReceipt: o.claim_receipt || "", claimedAt: iso(o.claimed_at), note: o.note || "",
});
async function customerOrders(store, customer) { return (await store.listOrders({ customerId: customer.id })).map(orderView); }

/* ---------------- Doravo Finance desk ---------------- */
async function deskOverview(store, settings, now = new Date()) {
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return { ...(await store.stats(month)), byKind: await store.salesByKind(), settings: R.mergeSettings(settings) };
}
async function deskOrders(store, q = {}) { return (await store.listOrders({ status: R.str(q.status, 12) || null, q: R.str(q.q, 120) || null })).map(orderView); }
async function confirmOrder(store, id, receiptIn, by, wallet = null) {
  const receipt = String(receiptIn || "").trim().toUpperCase();
  if (!RECEIPT_RE.test(receipt)) throw err(400, "Enter the M-Pesa receipt (8 to 12 letters and numbers).");
  const used = await store.orderByReceipt(receipt);
  if (used && used.id !== R.int(id, 0)) throw err(409, `That receipt is already on order ${R.accountRef(used.id)}.`);
  const o = await store.getOrder(R.int(id, 0));
  if (!o) throw err(404, "Order not found.");
  const r = await completePayment(store, o.id, { receipt, amount: wallet ? null : o.amount, confirmedBy: by, wallet });
  if (!r.ok) throw err(409, r.inWallet ? `The money is in the teacher's Doravo wallet, but it does not cover this order (${r.reason}).` : `Could not confirm: ${r.reason}.`);
  return orderView(await store.getOrder(o.id));
}
async function refundOrder(store, id, reason, by) {
  const o = await store.getOrder(R.int(id, 0));
  if (!o) throw err(404, "Order not found.");
  if (o.status !== "paid") throw err(409, "Only paid orders can be refunded.");
  const why = R.str(reason, 300);
  if (why.length < 4) throw err(400, "Write the reason for the refund.");
  await store.updateOrder(o.id, { status: "refunded", refund_reason: why, refunded_at: new Date() }, ["paid"]);
  // re-lock every document this order unlocked (a set of lesson plans, including prepaid ones already used)
  for (const d of await store.listDocs(o.customer_id)) if (d.paid && d.paid_order_id === o.id) await store.updateDoc(d.id, { paid: false, paid_order_id: null, paid_at: null });
  const d = await store.getDoc(o.doc_id);
  if (d && d.paid && d.paid_order_id === o.id) await store.updateDoc(d.id, { paid: false, paid_order_id: null, paid_at: null });
  if (o.credits > 0 && store.addCredits) { await store.addCredits(o.customer_id, -o.credits); await store.updateOrder(o.id, { credits: 0 }); }
  await store.audit(by, "order.refunded", "order", o.id, { reason: why, ...(o.credits ? { creditsRemoved: o.credits } : {}) });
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
  exportMyData, deleteAccount, mpesaCheck, mpesaHint, mpesaTest, reconcilePending, claimPayment, askSafaricom,
  signup, login, updateProfile, changePassword, formatFor, meta, library, builtinDesign, resolveDesign, buildScheme, generateScheme, createLessonPlan,
  recordFromScheme, planFromScheme, listDocs, readDoc, updateDoc, deleteDoc, ownDoc, startPayment, completePayment, handleStkCallback, orderStatus,
  customerOrders, orderView, deskOverview, deskOrders, confirmOrder, refundOrder, deskCustomers, setCustomerStatus, resetCustomerPassword, saveSettings, RECEIPT_RE,
};
