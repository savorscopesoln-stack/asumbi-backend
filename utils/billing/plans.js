/* =========================================================================
   AUTOMATIC BILLING (update 68) — the pure rules. No database here, so every rule is tested on its own.

   A school's subscription plan (set by Doravo Finance, per school):
     per_learner_year  rate x active learners, once a year         (the default, first in every list)
     per_learner_term  rate x active learners, every term
     per_year          a flat amount, once a year
     per_term          a flat amount, every term
     one_time          a flat amount, once; nothing is due after it is paid
   "next_due" is the day the next period starts and must be paid. The invoice is made `leadDays` before it.

   When it is not paid (days counted in East Africa Time, the day after the due date is day 1):
     due_soon   the last `leadDays` before the due date (reminders 7, 3, 1 and 0 days before)
     grace      day 1 .. graceDays                       everything works; reminders
     readonly   the next readonlyDays days                staff can sign in and look, but not change anything
     blocked    after that                                only the school admin signs in, to pay
   Defaults: 3 days grace, then 2 days read-only, then blocked. Finance can keep a school open until a date
   ("held"). Students are never cut off in the middle of an exam (middleware/billingGate.js).
========================================================================= */
const DAY_MS = 86400000;
const EAT_MS = 3 * 3600000;

const PLAN_TYPES = {
  per_learner_year: { label: "Per learner per year", perLearner: true, period: "year" },
  per_learner_term: { label: "Per learner per term", perLearner: true, period: "term" },
  per_year: { label: "Per year (flat)", perLearner: false, period: "year" },
  per_term: { label: "Per term (flat)", perLearner: false, period: "term" },
  one_time: { label: "One time", perLearner: false, period: "once" },
};
const PLAN_KEYS = Object.keys(PLAN_TYPES); // per_learner_year first: the default
const DEFAULT_PLAN = "per_learner_year";
const DEFAULT_TERMS = ["01-01", "05-01", "09-01"];
const DEFAULTS = { graceDays: 3, readonlyDays: 2, leadDays: 14 };
const DEFAULT_REMINDER_DAYS = [7, 3, 1, 0];
const STAGES = ["none", "ok", "due_soon", "grace", "readonly", "blocked", "held"];
const LOCKING = new Set(["readonly", "blocked"]);

const isDay = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`))
  && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
/* today in East Africa Time, "YYYY-MM-DD" */
const eatDay = (now = Date.now()) => new Date(Number(now) + EAT_MS).toISOString().slice(0, 10);
/* a Date / ISO string / "YYYY-MM-DD" -> "YYYY-MM-DD" (a SQL DATE comes back as UTC midnight) */
function toDay(v) {
  if (!v) return null;
  if (typeof v === "string" && isDay(v)) return v;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}
const ms = (day) => Date.parse(`${day}T00:00:00Z`);
/* whole days from a to b (b - a) */
const dayDiff = (a, b) => Math.round((ms(b) - ms(a)) / DAY_MS);
const addDays = (day, n) => new Date(ms(day) + n * DAY_MS).toISOString().slice(0, 10);
function addYears(day, n) {
  const [y, m, d] = day.split("-").map(Number);
  const last = new Date(Date.UTC(y + n, m, 0)).getUTCDate(); // 29 Feb -> 28 Feb
  return `${String(y + n).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(Math.min(d, last)).padStart(2, "0")}`;
}

/* "MM-DD" list -> sorted, unique, valid; falls back to the default terms */
function cleanTerms(list) {
  const out = [...new Set((Array.isArray(list) ? list : []).map((t) => String(t || "").trim())
    .filter((t) => /^\d{2}-\d{2}$/.test(t) && isDay(`2024-${t}`)))].sort();
  return out.length ? out.slice(0, 6) : [...DEFAULT_TERMS];
}
/* the first term start strictly after `day` */
function nextTermStart(day, terms = DEFAULT_TERMS) {
  const t = cleanTerms(terms);
  const year = Number(day.slice(0, 4));
  for (const y of [year, year + 1]) {
    for (const md of t) {
      const cand = `${y}-${md}`;
      if (isDay(cand) && cand > day) return cand;
    }
  }
  return addYears(day, 1);
}
/* which term of its year a day is in: 1-based */
function termNumber(day, terms = DEFAULT_TERMS) {
  const t = cleanTerms(terms);
  const md = day.slice(5);
  let n = 1;
  t.forEach((s, i) => { if (md >= s) n = i + 1; });
  return n;
}

/* the due date of the period after the one that starts on `due` (null for one_time) */
function nextDueAfter(planType, due, terms) {
  const p = PLAN_TYPES[planType] || PLAN_TYPES[DEFAULT_PLAN];
  if (p.period === "once") return null;
  if (p.period === "term") return nextTermStart(due, terms);
  return addYears(due, 1);
}

const longDay = (day) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/* what the invoice line says */
function periodLabel(planType, due, terms) {
  const p = PLAN_TYPES[planType] || PLAN_TYPES[DEFAULT_PLAN];
  if (p.period === "once") return "Doravo school account (one time)";
  if (p.period === "term") return `Doravo subscription, Term ${termNumber(due, terms)} ${due.slice(0, 4)} (from ${longDay(due)})`;
  return `Doravo subscription, one year from ${longDay(due)} to ${longDay(addDays(addYears(due, 1), -1))}`;
}

const money = (n) => Math.round(Number(n) * 100) / 100;
/* the amount for one period; perLearner plans never go below minAmount */
function amountFor(planType, rate, learners, minAmount = 0) {
  const p = PLAN_TYPES[planType] || PLAN_TYPES[DEFAULT_PLAN];
  const r = Math.max(0, Number(rate) || 0);
  if (!p.perLearner) return money(r);
  return money(Math.max(r * Math.max(0, Math.floor(Number(learners) || 0)), Math.max(0, Number(minAmount) || 0)));
}
/* the invoice lines for one period */
function invoiceItems(planType, rate, learners, minAmount, label) {
  const p = PLAN_TYPES[planType] || PLAN_TYPES[DEFAULT_PLAN];
  const total = amountFor(planType, rate, learners, minAmount);
  if (p.perLearner && money(Number(rate) * learners) >= Number(minAmount || 0) && learners > 0) {
    return [{ description: `${label}: ${learners} active learner(s)`.slice(0, 200), quantity: learners, unitPrice: money(rate) }];
  }
  return [{ description: (p.perLearner ? `${label} (minimum charge)` : label).slice(0, 200), quantity: 1, unitPrice: total }];
}

/* -> { stage, daysOver, daysToDue, readonlyFrom, blockFrom }
   due: the OLDEST due date still unpaid (null = nothing unpaid); upcoming: next_due when nothing is unpaid. */
function stageFor({ due = null, upcoming = null, today, graceDays = DEFAULTS.graceDays, readonlyDays = DEFAULTS.readonlyDays, leadDays = DEFAULTS.leadDays, holdUntil = null, automation = true }) {
  const g = Math.max(0, Math.floor(Number(graceDays) || 0));
  const r = Math.max(0, Math.floor(Number(readonlyDays) || 0));
  const lead = Math.max(0, Math.floor(Number(leadDays) || 0));
  const base = { daysOver: 0, daysToDue: null, readonlyFrom: null, blockFrom: null };
  if (!automation) return { stage: "none", ...base };
  const d = toDay(due) || null;
  if (!d) {
    const u = toDay(upcoming);
    if (!u) return { stage: "ok", ...base };
    const left = dayDiff(today, u);
    return { stage: left <= lead ? "due_soon" : "ok", ...base, daysToDue: left };
  }
  const over = dayDiff(d, today);
  const out = { ...base, daysOver: Math.max(0, over), daysToDue: over <= 0 ? -over : 0, readonlyFrom: addDays(d, g + 1), blockFrom: addDays(d, g + r + 1) };
  let stage;
  if (over <= 0) stage = -over <= lead ? "due_soon" : "ok";
  else if (over <= g) stage = "grace";
  else if (over <= g + r) stage = "readonly";
  else stage = "blocked";
  const hold = toDay(holdUntil);
  if (hold && today <= hold && (stage === "grace" || LOCKING.has(stage))) stage = "held";
  return { stage, ...out };
}

/* which reminder (if any) belongs to today: "before:7" ... "before:0", "stage:grace" / "stage:readonly" / "stage:blocked" */
function reminderKey(st, reminderDays = DEFAULT_REMINDER_DAYS) {
  if (!st) return null;
  if (st.stage === "due_soon" && reminderDays.includes(st.daysToDue)) return `before:${st.daysToDue}`;
  if (st.stage === "grace" || st.stage === "readonly" || st.stage === "blocked") return `stage:${st.stage}`;
  return null;
}

const ksh = (n) => `KSh ${Number(n || 0).toLocaleString("en-KE", { maximumFractionDigits: 2 })}`;
/* the reminder text (SMS and in-app); plain words */
function reminderText(key, { school = "Your school", amount = 0, due, readonlyFrom, blockFrom }) {
  const where = "The school admin can pay with M-Pesa in Doravo: Settings > Subscription & payments.";
  if (!key) return "";
  if (key.startsWith("before:")) {
    const n = Number(key.split(":")[1]);
    const when = n === 0 ? "today" : n === 1 ? "tomorrow" : `in ${n} days (${longDay(due)})`;
    return `Doravo: the subscription of ${school} (${ksh(amount)}) is due ${when}. ${where}`;
  }
  if (key === "stage:grace") return `Doravo: the subscription of ${school} (${ksh(amount)}) was due on ${longDay(due)} and is not paid. From ${longDay(readonlyFrom)} the school becomes read-only. ${where}`;
  if (key === "stage:readonly") return `Doravo: ${school} is now read-only because the subscription (${ksh(amount)}) is not paid. From ${longDay(blockFrom)} only the school admin can sign in. ${where}`;
  if (key === "stage:blocked") return `Doravo: ${school} is paused because the subscription (${ksh(amount)}) is not paid. Only the school admin can sign in, to pay. Everything opens again as soon as it is paid.`;
  return "";
}

const int = (v, lo, hi, dflt) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : dflt; };
/* Finance's form for one school -> { value } or { error } */
function cleanSettings(b = {}, current = {}) {
  const planType = PLAN_KEYS.includes(b.planType) ? b.planType : current.planType || DEFAULT_PLAN;
  const rate = Number(b.rate ?? current.rate ?? 0);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100000000) return { error: "The rate must be a number from 0." };
  const minAmount = Number(b.minAmount ?? current.minAmount ?? 0);
  if (!Number.isFinite(minAmount) || minAmount < 0 || minAmount > 100000000) return { error: "The minimum charge must be a number from 0." };
  const auto = b.auto === undefined ? !!current.auto : !!b.auto;
  let nextDue = b.nextDue === undefined ? toDay(current.nextDue) : (b.nextDue ? String(b.nextDue).slice(0, 10) : null);
  if (nextDue && !isDay(nextDue)) return { error: "The next due date is not a date." };
  if (auto && !nextDue) return { error: "Set the next due date before you switch automatic billing on." };
  if (auto && !(rate > 0)) return { error: "Set the rate before you switch automatic billing on." };
  let holdUntil = b.holdUntil === undefined ? toDay(current.holdUntil) : (b.holdUntil ? String(b.holdUntil).slice(0, 10) : null);
  if (holdUntil && !isDay(holdUntil)) return { error: "\"Keep open until\" is not a date." };
  const phone = String(b.notifyPhone ?? current.notifyPhone ?? "").replace(/\s+/g, "").slice(0, 20);
  if (phone && !/^(\+?254|0)[17]\d{8}$/.test(phone)) return { error: "The phone for reminders must look like 0712 345 678." };
  return {
    value: {
      planType, rate: money(rate), minAmount: money(minAmount), auto, nextDue, holdUntil,
      graceDays: int(b.graceDays ?? current.graceDays, 0, 60, DEFAULTS.graceDays),
      readonlyDays: int(b.readonlyDays ?? current.readonlyDays, 0, 60, DEFAULTS.readonlyDays),
      leadDays: int(b.leadDays ?? current.leadDays, 0, 90, DEFAULTS.leadDays),
      notifyPhone: phone || null,
      note: String(b.note ?? current.note ?? "").trim().slice(0, 300) || null,
    },
  };
}

/* Finance's price list (one for all schools) -> { value } or { error } */
const DEFAULT_PRICES = {
  creditUnitPrice: 0, // exam credits, per credit (0 = schools cannot buy them in the app)
  aiTopupMin: 500, // AI-marking wallet: smallest top-up in KSh
  aiTopupEnabled: false,
  smsBundles: [], // [{ sms, price }]
  terms: DEFAULT_TERMS,
  reminderDays: DEFAULT_REMINDER_DAYS,
  defaultPlan: { planType: DEFAULT_PLAN, rate: 0, minAmount: 0, ...DEFAULTS },
};
function cleanPrices(b = {}) {
  const num = (v, max = 100000000) => { const n = Number(v); return Number.isFinite(n) && n >= 0 && n <= max ? money(n) : null; };
  const creditUnitPrice = num(b.creditUnitPrice ?? 0);
  if (creditUnitPrice === null) return { error: "The price per exam credit must be a number from 0." };
  const aiTopupMin = num(b.aiTopupMin ?? DEFAULT_PRICES.aiTopupMin);
  if (aiTopupMin === null || aiTopupMin < 10) return { error: "The smallest AI-marking top-up must be at least KSh 10." };
  const bundles = [];
  for (const x of Array.isArray(b.smsBundles) ? b.smsBundles.slice(0, 8) : []) {
    const sms = Number(x && x.sms); const price = Number(x && x.price);
    if (!Number.isInteger(sms) || sms < 1 || sms > 1000000 || !(price > 0) || price > 10000000) return { error: "Each SMS bundle needs a whole number of SMS and a price above 0." };
    bundles.push({ sms, price: money(price) });
  }
  const reminderDays = [...new Set((Array.isArray(b.reminderDays) ? b.reminderDays : DEFAULT_REMINDER_DAYS).map(Number)
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 60))].sort((a, c) => c - a);
  const dp = cleanSettings({ ...(b.defaultPlan || {}), auto: false, nextDue: null, holdUntil: null }, {});
  if (dp.error) return { error: `Default plan: ${dp.error}` };
  return {
    value: {
      creditUnitPrice, aiTopupMin, aiTopupEnabled: !!b.aiTopupEnabled, smsBundles: bundles,
      terms: cleanTerms(b.terms), reminderDays: reminderDays.length ? reminderDays : DEFAULT_REMINDER_DAYS,
      defaultPlan: { planType: dp.value.planType, rate: dp.value.rate, minAmount: dp.value.minAmount, graceDays: dp.value.graceDays, readonlyDays: dp.value.readonlyDays, leadDays: dp.value.leadDays },
    },
  };
}
function mergePrices(saved) {
  const s = saved && typeof saved === "object" ? saved : {};
  const c = cleanPrices({ ...DEFAULT_PRICES, ...s, defaultPlan: { ...DEFAULT_PRICES.defaultPlan, ...(s.defaultPlan || {}) } });
  return c.value || JSON.parse(JSON.stringify(DEFAULT_PRICES));
}

/* M-Pesa account reference (12 characters at most): DB<invoice id> */
const accountRef = (invoiceId) => `DB${invoiceId}`.slice(0, 12);

module.exports = {
  PLAN_TYPES, PLAN_KEYS, DEFAULT_PLAN, DEFAULT_TERMS, DEFAULTS, DEFAULT_REMINDER_DAYS, DEFAULT_PRICES, STAGES, LOCKING,
  isDay, eatDay, toDay, dayDiff, addDays, addYears, cleanTerms, nextTermStart, termNumber, nextDueAfter, periodLabel,
  amountFor, invoiceItems, stageFor, reminderKey, reminderText, cleanSettings, cleanPrices, mergePrices, accountRef, ksh, longDay, money,
};
