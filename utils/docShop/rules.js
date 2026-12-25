/* =========================================================================
   DORAVO TEACHER DOCS (update 40): pure rules, no database.
   Any teacher, with or without a Doravo school, creates an account, generates schemes of work,
   records of work and lesson plans in the format of their level, previews them free and pays per
   document with M-Pesa (Doravo's own paybill) to unlock editing and the PDF / Word / Excel files.
========================================================================= */
const F = require("../profDocFormats");
const MR = require("../market/rules");

const err = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const str = (v, max = 500) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
const int = (v, d = null) => { const n = Number.parseInt(v, 10); return Number.isFinite(n) ? n : d; };
const msisdn = MR.msisdn;
const money = (n) => Math.round(Number(n || 0) * 100) / 100;

const KINDS = ["scheme", "record", "lesson_plan"];
const KIND_WORD = { scheme: "scheme of work", record: "record of work", lesson_plan: "lesson plan" };

/* The levels a customer can choose. `library` = built-in curriculum designs (KICD or Cambridge) fill the documents in. */
const TYPES = [
  { key: "eight44", label: "Kenya 8-4-4 (primary / secondary)" },
  { key: "primary", label: "Pre-primary and primary (CBE PP1–Grade 6)" },
  { key: "junior", label: "Junior school (CBE Grades 7–9)" },
  { key: "senior", label: "Senior school (CBE Grades 10–12)" },
  { key: "ttc", label: "Teacher training college (DTE)" },
  { key: "tvet", label: "TVET college (CDACC CBET)" },
  { key: "tti", label: "Technical institute (KNEC modular)" },
  { key: "cambridge", label: "International: Cambridge" },
  { key: "edexcel", label: "International: Pearson Edexcel" },
  { key: "ib", label: "International: IB MYP" },
  { key: "american", label: "International: American curriculum" },
].map((t) => {
  const f = F.formatForType(t.key);
  // update 84: terms and their default weeks per level (a TTC has Term 1 to Term 9)
  return { ...t, format: f.key, formatLabel: f.label, library: F.LIBRARY_TYPES.has(t.key), system: F.TYPE_SYSTEM[t.key] || null, grades: F.TYPE_GRADES[t.key] || null,
    terms: F.termsForType(t.key), termWeeks: F.termWeeksForType(t.key) };
});
const TYPE_KEYS = new Set(TYPES.map((t) => t.key));
const typeOf = (k) => TYPES.find((t) => t.key === String(k || "")) || null;

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  prices: { scheme: 100, record: 50, lesson_plan: 20 },
  previewRows: 6, // lessons of a scheme / record shown in full before payment (the rest show topics only)
  manualPay: "", // shown when the M-Pesa prompt cannot be sent, e.g. "Paybill 123456, account = the order number"
  supportPhone: "",
  supportEmail: "",             // update 43: shown in the usage and privacy policies
  // update 42: rules Doravo Finance sets (all off by default, so nothing changes until Finance switches them on)
  recordMinLessons: 0,          // a record of work must contain at least this many lessons (0 = no minimum)
  recordNeedsPaidScheme: false, // a record of work can only be made from a scheme of work the teacher has paid for
  lessonPlanMinBuy: 1,          // lesson plans are paid for at least this many at a time (1 = one by one)
});
function mergeSettings(v) {
  const s = v && typeof v === "object" ? v : {};
  const p = s.prices && typeof s.prices === "object" ? s.prices : {};
  const price = (k) => { const n = Number(p[k]); return Number.isFinite(n) && n >= 0 && n <= 5000 ? Math.round(n) : DEFAULT_SETTINGS.prices[k]; };
  const rows = int(s.previewRows, DEFAULT_SETTINGS.previewRows);
  return {
    enabled: s.enabled !== false,
    prices: { scheme: price("scheme"), record: price("record"), lesson_plan: price("lesson_plan") },
    previewRows: rows >= 0 && rows <= 40 ? rows : DEFAULT_SETTINGS.previewRows,
    manualPay: str(s.manualPay, 400),
    supportPhone: str(s.supportPhone, 40),
    supportEmail: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(str(s.supportEmail, 254)) ? str(s.supportEmail, 254).toLowerCase() : "",
    recordMinLessons: Math.max(0, Math.min(300, int(s.recordMinLessons, 0))),
    recordNeedsPaidScheme: s.recordNeedsPaidScheme === true,
    lessonPlanMinBuy: Math.max(1, Math.min(50, int(s.lessonPlanMinBuy, 1))),
  };
}
/* update 43: the version of the Usage Policy and the Data Collection and Protection Policy a teacher accepts */
const POLICY_VERSION = "2026-11-30";
const priceFor = (kind, settings) => mergeSettings(settings).prices[kind] ?? 0;

/* Lessons that count towards the record of work minimum (update 42): real lessons only. Half-term break
   rows, empty rows and the "Revision / catch-up" rows the scheme adds to fill the term do not count. */
const FILLER = /^revision\s*\/\s*catch-up$/i;
function lessonCount(rows) {
  if (!Array.isArray(rows)) return 0;
  return rows.filter((r) => r && typeof r === "object" && !r.break && (
    String(r.strand || "").trim() || (String(r.subStrand || "").trim() && !FILLER.test(String(r.subStrand).trim())) || (Array.isArray(r.slo) && r.slo.some((x) => String(x || "").trim()))
  )).reduce((n, r) => n + (Number(r.periods) === 2 ? (r.teachingPeriods == null ? 2 : Math.max(0, Math.min(2, Number(r.teachingPeriods) || 0))) : 1), 0);
}

/* ---------------- accounts ---------------- */
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,24}$/i;
function signupProblem(b) {
  if (str(b.name, 120).length < 3) return "Enter your full name.";
  if (!msisdn(b.phone)) return "Enter a Safaricom or Airtel number, e.g. 0712 345 678.";
  const email = str(b.email, 254);
  if (email && !EMAIL_RE.test(email)) return "That email address does not look right.";
  const pw = String(b.password || "");
  if (pw.length < 8 || !/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return "Use a password of at least 8 characters with letters and numbers.";
  if (b.schoolType && !TYPE_KEYS.has(String(b.schoolType))) return "Choose your level from the list.";
  if (!b.terms) return "Accept the Usage Policy and the Data Collection and Protection Policy to continue.";
  return null;
}
function profile(b) {
  return {
    name: str(b.name, 120),
    email: str(b.email, 254).toLowerCase() || null,
    school_name: str(b.schoolName, 160) || null,
    school_type: TYPE_KEYS.has(String(b.schoolType)) ? String(b.schoolType) : "junior",
    tsc_no: str(b.tscNo, 20) || null,
  };
}
const customerView = (c) => (c ? {
  id: c.id, name: c.name, phone: c.phone, email: c.email || "", schoolName: c.school_name || "", schoolType: c.school_type || "junior",
  tscNo: c.tsc_no || "", status: c.status, planCredits: Math.max(0, Number(c.plan_credits) || 0), joined: c.created_at ? new Date(c.created_at).toISOString() : null,
} : null);

/* ---------------- preview (before payment) ----------------
   Scheme / record: the first `previewRows` lessons in full; the rest keep the week, lesson, strand and
   sub strand (so the teacher sees the whole term and can pick lesson plans) and every other cell is locked.
   Lesson plan: the details and the first item of each section; the steps show their stage names only. */
const OUTLINE_KEYS = new Set(["week", "lesson", "strand", "subStrand", "subNo", "sourceRef", "part", "break", "lessonMarker", "periods", "topic", "unit", "date"]);
const LOCK = "🔒";
function maskRows(rows, previewRows) {
  let shown = 0;
  return (Array.isArray(rows) ? rows : []).map((r) => {
    if (r && r.break) return r;
    const count = Number(r && r.periods) === 2 ? 2 : 1;
    if (shown + count <= previewRows) { shown += count; return r; }
    shown += count;
    const out = { locked: true };
    for (const [k, v] of Object.entries(r || {})) out[k] = OUTLINE_KEYS.has(k) ? v : Array.isArray(v) ? [LOCK] : v === "" || v == null || typeof v === "boolean" ? v : LOCK;
    return out;
  });
}
function maskPlan(plan) {
  const p = plan && typeof plan === "object" && !Array.isArray(plan) ? plan : { fields: {}, sections: {}, steps: [] };
  const sections = {};
  for (const [k, v] of Object.entries(p.sections || {})) {
    if (Array.isArray(v)) sections[k] = v.length ? [v[0], ...(v.length > 1 ? [`${LOCK} ${v.length - 1} more after you unlock`] : [])] : [];
    else { const t = String(v || ""); sections[k] = t.length > 90 ? `${t.slice(0, 90)}… ${LOCK}` : t; }
  }
  const steps = (p.steps || []).map((st) => { const o = {}; for (const [k, v] of Object.entries(st || {})) o[k] = k === "stage" || k === "time" ? v : v ? LOCK : v; return o; });
  return { ...p, sections, steps, locked: true };
}
function maskBody(kind, body, settings) {
  return kind === "lesson_plan" ? maskPlan(body) : maskRows(body, mergeSettings(settings).previewRows);
}
const lockedCount = (rows) => (Array.isArray(rows) ? rows.filter((r) => r && r.locked).length : 0);

/* M-Pesa account reference on the customer's statement: DTD<order id>. */
const accountRef = (orderId) => `DTD${orderId}`;
const ORDER_RE = /^DTD(\d{1,9})$/i;

module.exports = {
  err, str, int, msisdn, money, KINDS, KIND_WORD, TYPES, TYPE_KEYS, typeOf, DEFAULT_SETTINGS, mergeSettings, priceFor, lessonCount, POLICY_VERSION,
  signupProblem, profile, customerView, maskRows, maskPlan, maskBody, lockedCount, accountRef, ORDER_RE, LOCK, OUTLINE_KEYS,
};
