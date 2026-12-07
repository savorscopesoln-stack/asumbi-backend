/* =========================================================================
   DORAVO CONTRIBUTORS MARKETPLACE — rules (update 33)
   Pure functions only (no database, no network) so every rule is unit-tested:
   catalogue words, item validation, the money split, duplicate detection, what a
   buyer may see before paying, licence codes and the Word question import.

   Decisions (from the school owner):
     • sellers: teachers already on Doravo AND independent teachers (verified by Doravo)
     • payment: M-Pesa STK push at checkout, to Doravo's own paybill
     • money: 70% to the contributor, 30% to Doravo (configurable), paid out monthly
       above a minimum (KSh 500) after a 7-day hold (refund window)
     • quality: Doravo reviews every item before it goes on sale
========================================================================= */
const crypto = require("crypto");

/* ---------------- catalogue words ---------------- */
const range = (prefix, a, b) => Array.from({ length: b - a + 1 }, (_, i) => `${prefix} ${a + i}`);

const CURRICULA = {
  cbe: { label: "CBE (Competency-Based Education)", levels: ["PP1", "PP2", ...range("Grade", 1, 12)] },
  "844": { label: "8-4-4 / KCSE", levels: range("Form", 1, 4) },
  igcse: { label: "Cambridge IGCSE / A Level", levels: range("Year", 7, 13) },
  tvet: { label: "TVET (CDACC / KNEC)", levels: ["Level 3", "Level 4", "Level 5", "Level 6", "Artisan", "Certificate", "Diploma"] },
  ttc: { label: "Teacher training (DTE / DPTE)", levels: range("Year", 1, 3) },
  university: { label: "University / college", levels: range("Year", 1, 5) },
  other: { label: "Other", levels: [] },
};

const TYPES = {
  exam: { label: "Exam paper", plural: "Exam papers" },
  assignment: { label: "Assignment", plural: "Assignments" },
  question_set: { label: "Question set", plural: "Question sets" },
};

const CATEGORIES = {
  exam: { opener: "Opener exam", mid_term: "Mid-term exam", end_term: "End-term exam", mock: "Mock exam", prediction: "Prediction paper (KCSE / KJSEA / KPSEA)", cat: "CAT", entrance: "Entrance / placement test" },
  assignment: { homework: "Homework", holiday: "Holiday assignment", project: "Project", practical: "Practical", research: "Research task" },
  question_set: { topical: "Topical questions", revision: "Revision questions", quiz: "Quiz", past_style: "Past-paper style questions" },
};

const QUESTION_TYPES = { mcq: "Multiple choice", short: "Short answer", structured: "Structured", essay: "Essay / long answer" };

const DEFAULT_SETTINGS = Object.freeze({
  commissionPct: 30,  // Doravo's share; the contributor gets the rest
  holdDays: 7,        // a sale becomes payable after this many days (refund window)
  minPayout: 500,     // KSh; smaller balances roll over to the next month
  minPrice: 50,
  maxPrice: 5000,
  sampleQuestions: 2, // questions a buyer can read before paying
});

const LIMITS = { title: [5, 160], description: [20, 3000], subject: [2, 80], questions: [1, 200], text: 6000, guide: 6000, options: [2, 8], marks: [1, 100], duration: [5, 600], instructions: 3000, images: 6 };

/* ---------------- helpers ---------------- */
const str = (v) => (v == null ? "" : String(v)).replace(/\u0000/g, "").trim();
const clip = (v, n) => str(v).slice(0, n);
const int = (v, d = null) => { const n = Number.parseInt(v, 10); return Number.isFinite(n) ? n : d; };
const money = (n) => Math.round(Number(n) * 100) / 100;
const IMG_NAME_RE = /^[a-f0-9]{24}\.(png|jpe?g|webp|gif)$/i;

function mergeSettings(saved) {
  const s = { ...DEFAULT_SETTINGS };
  const src = saved && typeof saved === "object" ? saved : {};
  const num = (k, lo, hi) => { const n = Number(src[k]); if (Number.isFinite(n) && n >= lo && n <= hi) s[k] = Math.round(n * 100) / 100; };
  num("commissionPct", 0, 90); num("holdDays", 0, 60); num("minPayout", 0, 100000); num("minPrice", 10, 100000); num("maxPrice", 10, 1000000); num("sampleQuestions", 0, 10);
  if (s.maxPrice < s.minPrice) s.maxPrice = s.minPrice;
  s.holdDays = Math.round(s.holdDays); s.sampleQuestions = Math.round(s.sampleQuestions);
  return s;
}

/* ---------------- questions ---------------- */
const LETTERS = "ABCDEFGH";
function cleanQuestion(q, i) {
  const src = q && typeof q === "object" ? q : {};
  const type = QUESTION_TYPES[src.type] ? src.type : "short";
  const out = {
    id: clip(src.id, 24) || `q${i + 1}`,
    section: clip(src.section, 60),
    type,
    text: clip(src.text, LIMITS.text),
    marks: Math.min(LIMITS.marks[1], Math.max(LIMITS.marks[0], int(src.marks, 1))),
    guide: clip(src.guide, LIMITS.guide),
    lines: Math.min(40, Math.max(0, int(src.lines, type === "mcq" ? 0 : null) ?? defaultLines(type, int(src.marks, 1)))),
    images: (Array.isArray(src.images) ? src.images : []).map((x) => str(x)).filter((x) => IMG_NAME_RE.test(x)).slice(0, LIMITS.images),
  };
  if (type === "mcq") {
    out.options = (Array.isArray(src.options) ? src.options : []).slice(0, LIMITS.options[1]).map((o, k) => ({ label: LETTERS[k], text: clip(o && (o.text ?? o.option_text), 600) }));
    const ans = str(src.answer).toUpperCase();
    out.answer = out.options.some((o) => o.label === ans) ? ans : "";
  }
  return out;
}
function defaultLines(type, marks) {
  if (type === "mcq") return 0;
  if (type === "essay") return Math.min(40, Math.max(12, marks * 2));
  if (type === "structured") return Math.min(24, Math.max(4, marks * 2));
  return Math.min(10, Math.max(2, marks));
}

function cleanContent(content) {
  const src = content && typeof content === "object" ? content : {};
  const questions = (Array.isArray(src.questions) ? src.questions : []).slice(0, LIMITS.questions[1]).map(cleanQuestion);
  return { instructions: clip(src.instructions, LIMITS.instructions), questions };
}

const totalMarks = (content) => (content.questions || []).reduce((s, q) => s + (q.marks || 0), 0);
const hasFullScheme = (content) => (content.questions || []).length > 0 && content.questions.every((q) => (q.type === "mcq" ? !!q.answer : !!str(q.guide)));

/* ---------------- item ---------------- */
function cleanMeta(body) {
  const b = body && typeof body === "object" ? body : {};
  const type = TYPES[b.type] ? b.type : "exam";
  const curriculum = CURRICULA[b.curriculum] ? b.curriculum : "cbe";
  const cats = CATEGORIES[type];
  return {
    type,
    curriculum,
    level: clip(b.level, 40),
    subject: clip(b.subject, LIMITS.subject[1]),
    term: [1, 2, 3].includes(int(b.term)) ? int(b.term) : null,
    year: int(b.year) && int(b.year) >= 2000 && int(b.year) <= 2100 ? int(b.year) : null,
    category: cats[b.category] ? b.category : Object.keys(cats)[0],
    title: clip(b.title, LIMITS.title[1]),
    description: clip(b.description, LIMITS.description[1]),
    durationMin: b.durationMin === "" || b.durationMin == null ? null : Math.min(LIMITS.duration[1], Math.max(LIMITS.duration[0], int(b.durationMin, 60))),
    price: Math.max(0, Math.round(Number(b.price) || 0)),
  };
}

/* Problems that stop an item being SUBMITTED for review (a draft may be saved with any of them). */
function submitProblems(meta, content, settings = DEFAULT_SETTINGS) {
  const p = [];
  const [tMin] = LIMITS.title, [dMin] = LIMITS.description;
  if (meta.title.length < tMin) p.push(`Give the item a title (at least ${tMin} characters).`);
  if (meta.description.length < dMin) p.push(`Describe what the buyer gets (at least ${dMin} characters).`);
  if (meta.subject.length < LIMITS.subject[0]) p.push("Choose the subject.");
  const levels = CURRICULA[meta.curriculum].levels;
  if (levels.length ? !levels.includes(meta.level) : meta.level.length < 2) p.push("Choose the grade, form or level.");
  if (meta.type === "exam" && !meta.durationMin) p.push("Set how long the exam takes (minutes).");
  if (!(meta.price >= settings.minPrice && meta.price <= settings.maxPrice)) p.push(`Set a price between KSh ${settings.minPrice} and KSh ${settings.maxPrice}.`);
  const qs = content.questions || [];
  if (qs.length < LIMITS.questions[0]) p.push("Add at least one question.");
  qs.forEach((q, i) => {
    const n = i + 1;
    if (!q.text && !q.images.length) p.push(`Question ${n} has no text.`);
    if (q.type === "mcq") {
      if (q.options.length < 2 || q.options.some((o) => !o.text)) p.push(`Question ${n}: give at least two answer choices, none empty.`);
      if (!q.answer) p.push(`Question ${n}: choose the correct answer.`);
    } else if (!q.guide) p.push(`Question ${n}: add the marking scheme (expected answer and how marks are given).`);
  });
  return p;
}

/* ---------------- money ---------------- */
function split(gross, commissionPct = DEFAULT_SETTINGS.commissionPct) {
  const g = money(gross);
  const commission = money((g * Number(commissionPct)) / 100);
  return { gross: g, commission, net: money(g - commission) };
}
const addDays = (d, n) => new Date(new Date(d).getTime() + n * 86400000);

/* Contributor balances from earnings rows: { held, available, paid, reversed, lifetime }. */
function balances(rows, now = new Date()) {
  const b = { held: 0, available: 0, paid: 0, reversed: 0, lifetime: 0, sales: 0 };
  for (const r of rows || []) {
    const net = money(r.net);
    if (r.status === "reversed") { b.reversed = money(b.reversed + net); continue; }
    b.sales += 1; b.lifetime = money(b.lifetime + net);
    if (r.status === "paid") b.paid = money(b.paid + net);
    else if (r.status === "held" && new Date(r.available_at) > now) b.held = money(b.held + net);
    else b.available = money(b.available + net);
  }
  return b;
}

/* ---------------- duplicates / copying ---------------- */
const norm = (s) => str(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
function fingerprints(content) {
  const out = new Set();
  for (const q of content.questions || []) {
    const n = norm(q.text);
    if (n.length < 25) continue; // too short to mean anything ("Define osmosis.")
    out.add(crypto.createHash("sha1").update(n).digest("hex").slice(0, 12));
  }
  return [...out];
}
/* Share of THIS item's questions that also appear in the other item (0..1). */
function overlap(mine, theirs) {
  if (!mine.length) return 0;
  const t = new Set(theirs);
  return mine.filter((f) => t.has(f)).length / mine.length;
}

/* ---------------- what a buyer sees before paying ---------------- */
function stripAnswers(q) {
  const { guide, answer, ...rest } = q; // eslint-disable-line no-unused-vars
  return rest;
}
function preview(content, settings = DEFAULT_SETTINGS) {
  const qs = content.questions || [];
  const n = Math.min(settings.sampleQuestions, qs.length);
  const types = {};
  for (const q of qs) types[q.type] = (types[q.type] || 0) + 1;
  return {
    instructions: content.instructions || "",
    sample: qs.slice(0, n).map(stripAnswers),
    hiddenCount: qs.length - n,
    questionCount: qs.length,
    totalMarks: totalMarks(content),
    types,
    sections: [...new Set(qs.map((q) => q.section).filter(Boolean))],
  };
}
/* Images a buyer may load before paying: only those in the sample questions. */
function sampleImages(content, settings = DEFAULT_SETTINGS) {
  return new Set((content.questions || []).slice(0, settings.sampleQuestions).flatMap((q) => q.images || []));
}

/* ---------------- licences ---------------- */
const B32 = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function licenceCode(rand = crypto.randomBytes(8)) {
  let s = "";
  for (let i = 0; i < 8; i++) s += B32[rand[i] % B32.length];
  return `DCL-${s.slice(0, 4)}-${s.slice(4)}`;
}

/* ---------------- phones ---------------- */
/* 0712 345 678 / +254712345678 / 712345678 / 0110… → 2547XXXXXXXX or 2541XXXXXXXX (null if not Kenyan mobile). */
function msisdn(v) {
  const d = str(v).replace(/[^\d]/g, "");
  let m = null;
  if (/^254[17]\d{8}$/.test(d)) m = d;
  else if (/^0[17]\d{8}$/.test(d)) m = `254${d.slice(1)}`;
  else if (/^[17]\d{8}$/.test(d)) m = `254${d}`;
  return m;
}

/* ---------------- contributor profile ---------------- */
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,24}$/i;
function cleanProfile(b, { independent = false } = {}) {
  const src = b && typeof b === "object" ? b : {};
  const out = {
    displayName: clip(src.displayName, 80),
    fullName: clip(src.fullName, 120),
    bio: clip(src.bio, 1500),
    subjects: (Array.isArray(src.subjects) ? src.subjects : str(src.subjects).split(","))
      .map((s) => clip(s, 60)).filter(Boolean).slice(0, 12),
    experienceYears: Math.min(60, Math.max(0, int(src.experienceYears, 0))),
    tscNo: clip(src.tscNo, 20).replace(/\s+/g, ""),
    payoutPhone: msisdn(src.payoutPhone),
    schoolName: clip(src.schoolName, 160),
  };
  if (independent) {
    out.email = clip(src.email, 254).toLowerCase();
    out.idNo = clip(src.idNo, 20).replace(/\s+/g, "");
  }
  return out;
}
function profileProblems(p, { independent = false, acceptTerms = false, password = null } = {}) {
  const e = [];
  if (p.displayName.length < 3) e.push("Enter the name buyers will see (at least 3 characters).");
  if (!p.payoutPhone) e.push("Enter the M-Pesa number your earnings are paid to (e.g. 0712 345 678).");
  if (!p.subjects.length) e.push("List at least one subject you teach.");
  if (independent) {
    if (p.fullName.length < 5) e.push("Enter your full name as on your ID.");
    if (!EMAIL_RE.test(p.email || "")) e.push("Enter a valid email address.");
    if (!/^\d{4,12}$/.test(p.tscNo)) e.push("Enter your TSC number (Doravo checks it before you can sell).");
    if (!/^\d{6,10}$/.test(p.idNo || "")) e.push("Enter your national ID number.");
    if (password !== null && (String(password).length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password))) e.push("Use a password of at least 8 characters with letters and numbers.");
  }
  if (!acceptTerms) e.push("Accept the contributor terms (your own work, a correct marking scheme, Doravo's 30% commission).");
  return e;
}

/* ---------------- Word import (same layout as the e-assessment importer) ---------------- */
const Q_RE = /^Q(?:uestion)?\s*\.?\s*(\d+)[:.)\-]?\s*(.*)$/i;
const OPT_RE = /^([A-Ha-h])[).]\s+(.*)$/;
const ANS_RE = /^Answer\s*[:\-]?\s*([A-Ha-h])\b/i;
const TYPE_RE = /^\[\s*(essay|structured|short)\s*\]$/i;
const GUIDE_RE = /^(?:Marking\s*(?:guide|scheme)|Expected\s*answer)\s*[:\-]?\s*(.*)$/i;
const SECTION_RE = /^SECTION\s+([A-Z0-9]{1,3})\b[:.\-\s]*(.*)$/i;
const MARKS_RE = /\(\s*(\d+)\s*marks?\s*\)\s*$/i;
const INSTR_RE = /^instructions?\s*[:\-]?\s*(.*)$/i;

function parseQuestionLines(lines) {
  const questions = [];
  let cur = null, inGuide = false, section = "", instructions = [], inInstr = false;
  const push = () => {
    if (!cur) return;
    const hasOpts = cur.options.length >= 2;
    const type = cur.type || (hasOpts ? "mcq" : cur.marks >= 10 ? "essay" : cur.marks >= 4 ? "structured" : "short");
    questions.push(cleanQuestion({
      section: cur.section, type, text: cur.text.join("\n"), marks: cur.marks,
      options: type === "mcq" ? cur.options : [], answer: cur.answer, guide: cur.guide.join("\n"),
    }, questions.length));
    cur = null;
  };
  for (const raw of lines || []) {
    const t = str(raw);
    const sm = t.match(SECTION_RE);
    if (sm && t.length < 120) { push(); section = `Section ${sm[1].toUpperCase()}${sm[2] ? ` (${sm[2].replace(/[()]/g, "").trim()})` : ""}`.slice(0, 60); inGuide = false; inInstr = false; continue; }
    const qm = t.match(Q_RE);
    if (qm) {
      push(); inGuide = false; inInstr = false;
      let stem = qm[2] || "", marks = 1;
      const mm = stem.match(MARKS_RE);
      if (mm) { marks = int(mm[1], 1); stem = stem.replace(MARKS_RE, "").trim(); }
      cur = { section, text: stem ? [stem] : [], marks, options: [], answer: "", guide: [], type: null };
      continue;
    }
    if (!cur) {
      const im = t.match(INSTR_RE);
      if (im) { inInstr = true; if (im[1]) instructions.push(im[1]); continue; }
      if (inInstr && t) instructions.push(t);
      continue;
    }
    const tm = t.match(TYPE_RE);
    if (tm) { cur.type = tm[1].toLowerCase(); continue; }
    const am = t.match(ANS_RE);
    if (am) { cur.answer = am[1].toUpperCase(); inGuide = false; continue; }
    const gm = t.match(GUIDE_RE);
    if (gm) { inGuide = true; if (gm[1]) cur.guide.push(gm[1]); continue; }
    const om = !inGuide && cur.type !== "essay" && t.match(OPT_RE);
    if (om) { cur.options.push({ text: om[2].trim() }); continue; }
    if (!t) continue;
    if (inGuide) cur.guide.push(t);
    else if (!cur.options.length) {
      const mm = t.match(MARKS_RE);
      if (mm) { cur.marks = int(mm[1], cur.marks); const rest = t.replace(MARKS_RE, "").trim(); if (rest) cur.text.push(rest); }
      else cur.text.push(t);
    }
  }
  push();
  return { instructions: instructions.join("\n").slice(0, LIMITS.instructions), questions };
}

/* ---------------- public card ---------------- */
function itemCard(row) {
  if (!row) return null;
  const cats = CATEGORIES[row.type] || {};
  return {
    id: row.id,
    type: row.type, typeLabel: (TYPES[row.type] || {}).label || row.type,
    curriculum: row.curriculum, curriculumLabel: (CURRICULA[row.curriculum] || {}).label || row.curriculum,
    level: row.level, subject: row.subject, term: row.term, year: row.year,
    category: row.category, categoryLabel: cats[row.category] || row.category,
    title: row.title, description: row.description,
    durationMin: row.duration_min, totalMarks: row.total_marks, questionCount: row.question_count,
    price: Number(row.price), sales: row.sales_count || 0,
    rating: row.rating_count ? Math.round((row.rating_sum / row.rating_count) * 10) / 10 : null,
    ratingCount: row.rating_count || 0,
    hasAttachment: !!row.live_attachment,
    contributor: row.contributor_name ? { id: row.contributor_id, name: row.contributor_name, verified: row.contributor_status === "verified", kind: row.contributor_kind } : null,
    listedAt: row.listed_at,
  };
}

/* ---------------- ratings, reports, payouts (update 33) ---------------- */
const REPORT_REASONS = {
  wrong_answers: "Wrong answers or marking scheme",
  copied: "Copied from someone else / copyright",
  not_as_described: "Not what the description says",
  poor_quality: "Poor quality (errors, unreadable)",
  inappropriate: "Inappropriate content",
  other: "Something else",
};
function cleanRating(b) {
  const src = b && typeof b === "object" ? b : {};
  const stars = int(src.stars);
  if (!(stars >= 1 && stars <= 5)) return { error: "Choose from 1 to 5 stars." };
  return { stars, comment: clip(src.comment, 1000) };
}
function cleanReport(b) {
  const src = b && typeof b === "object" ? b : {};
  const reason = REPORT_REASONS[src.reason] ? src.reason : null;
  if (!reason) return { error: "Choose what is wrong with this item." };
  const details = clip(src.details, 2000);
  if (reason === "other" && details.length < 10) return { error: "Tell Doravo what is wrong (at least 10 characters)." };
  return { reason, details };
}

/* "2026-11" for a date (UTC). */
const monthKey = (d = new Date()) => { const x = new Date(d); return `${x.getUTCFullYear()}-${String(x.getUTCMonth() + 1).padStart(2, "0")}`; };
const MONTH_RE = /^(20\d\d)-(0[1-9]|1[0-2])$/;
/* The payout for month M covers every sale that became payable up to the end of M. */
function monthEnd(month) {
  const m = MONTH_RE.exec(String(month || ""));
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]), 1)); // first instant of the next month
}

/* Which contributors get paid this run.
   rows: earnings { id, contributor_id, net, status, available_at, payout_id } plus contributor { status, payout_phone } per id.
   Returns { pay: [{ contributorId, amount, sales, earningIds, phone }], carry: [{ contributorId, amount, reason }] }. */
function payoutPlan(rows, contributors, { month, minPayout = DEFAULT_SETTINGS.minPayout } = {}) {
  const cutoff = monthEnd(month);
  if (!cutoff) throw new Error("month must look like 2026-11");
  const by = new Map();
  for (const r of rows || []) {
    if (r.status !== "held" || r.payout_id) continue;
    if (new Date(r.available_at) >= cutoff) continue;
    const k = Number(r.contributor_id);
    const cur = by.get(k) || { contributorId: k, amount: 0, sales: 0, earningIds: [] };
    cur.amount = money(cur.amount + money(r.net)); cur.sales += 1; cur.earningIds.push(r.id);
    by.set(k, cur);
  }
  const pay = [], carry = [];
  for (const c of [...by.values()].sort((a, b) => b.amount - a.amount || a.contributorId - b.contributorId)) {
    const who = (contributors && (contributors.get ? contributors.get(c.contributorId) : contributors[c.contributorId])) || {};
    if (who.status !== "verified") carry.push({ ...c, reason: "Contributor is not verified (or is suspended)." });
    else if (!who.payout_phone) carry.push({ ...c, reason: "No M-Pesa payout number on the profile." });
    else if (c.amount < minPayout) carry.push({ ...c, reason: `Below the KSh ${minPayout} minimum; carried to next month.` });
    else pay.push({ ...c, phone: who.payout_phone });
  }
  return { pay, carry };
}

/* Order states and who may move them. */
const ORDER_FINAL = new Set(["paid", "refunded"]);
function canRefund(order, earning, now = new Date()) {
  if (!order || order.status !== "paid") return "Only a paid order can be refunded.";
  if (earning && earning.status === "paid") return "The contributor has already been paid for this sale; settle it with them first.";
  if (earning && earning.payout_id) return "This sale is in a payout that is not yet paid; cancel that payout first.";
  void now;
  return null;
}

/* Market questions -> the school's e-assessment question rows (insertQuestionRow payload). */
function toEAssessmentQuestion(q, imageUrls = []) {
  const parts = [];
  if (q.section) parts.push(`[${q.section}]`);
  parts.push(q.text || "");
  const base = { question_text: parts.join(" ").trim() || "(see diagram)", marks: q.marks || 1, images: imageUrls, time_limit: 60 };
  if (q.type === "mcq") return { ...base, question_type: "mcq", options: (q.options || []).map((o) => ({ label: o.label, text: o.text })), correct_answer: q.answer || null };
  return { ...base, question_type: "essay", marking_guide: q.guide || null };
}
/* Market questions -> LMS question bank bodies (utils/lmsQuizMarking.validateQuestion). */
function toBankQuestion(q, meta = {}) {
  const stem = (q.text || "(see diagram)").slice(0, 4000);
  const common = { stem, points: Math.max(1, Math.min(100, q.marks || 1)), subject: clip(meta.subject, 100), topic: clip(q.section || meta.level, 100) };
  if (q.type === "mcq" && (q.options || []).length >= 2 && q.answer) {
    const seen = new Set();
    const options = q.options.map((o) => ({ text: clip(o.text, 500) || o.label, correct: o.label === q.answer }))
      .filter((o) => { const k = o.text.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
    if (options.length >= 2 && options.filter((o) => o.correct).length === 1) return { ...common, type: "mcq_single", options, explanation: clip(q.guide, 2000) };
  }
  return { ...common, type: "essay", explanation: clip(q.guide, 2000) };
}

module.exports = {
  CURRICULA, TYPES, CATEGORIES, QUESTION_TYPES, DEFAULT_SETTINGS, LIMITS,
  mergeSettings, cleanQuestion, cleanContent, cleanMeta, submitProblems, totalMarks, hasFullScheme, defaultLines,
  split, balances, addDays, fingerprints, overlap, preview, stripAnswers, sampleImages,
  licenceCode, msisdn, cleanProfile, profileProblems, parseQuestionLines, itemCard, IMG_NAME_RE, money, norm,
  REPORT_REASONS, cleanRating, cleanReport, monthKey, monthEnd, payoutPlan, ORDER_FINAL, canRefund, toEAssessmentQuestion, toBankQuestion, str, clip, int,
};
