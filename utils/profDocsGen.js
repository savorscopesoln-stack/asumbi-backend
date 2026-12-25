/* =========================================================================
   PROFESSIONAL DOCUMENTS: GENERATION AND CHECKS (update 27). Pure functions.

   generateScheme   the teacher picks sub-strands (topics / sessions) from a curriculum design and
                    the term's weeks; every lesson gets its outcomes, experiences and inquiry
                    question from the design, spread over the lessons the design suggests
   recordFromScheme the record of work starts as the scheme's lessons, each to be dated and reflected on
   lessonPlanFromRow a lesson plan pre-filled from one scheme lesson
   compliance       who has (not) submitted a scheme / record for each teaching assignment
   matchDesign      the library design for a class + subject ("Grade 7 East" + "Maths")
   cleanRows / cleanPlan  input limits for anything a browser sends
========================================================================= */

const ASK = require("./askExperiences");
const CAM = require("./cambridgePlanning");

const MAX_ROWS = 800;
const MAX_TEXT = 2000;
const MAX_LIST = 20;

const clip = (v, n = MAX_TEXT) => String(v == null ? "" : v).replace(/\u0000/g, "").slice(0, n);
const toInt = (v, d = 0) => { const n = Number.parseInt(v, 10); return Number.isFinite(n) ? n : d; };
const list = (v) => (Array.isArray(v) ? v : v == null || v === "" ? [] : String(v).split(/\n+/)).map((x) => clip(x, 600).trim()).filter(Boolean).slice(0, MAX_LIST);

/** Items of `arr` for lesson i of n: proportional slices; when there are fewer items than lessons each lesson gets one. */
function spread(arr, n, i) {
  const L = arr.length;
  if (!L || n <= 0) return [];
  if (L <= n) return [arr[Math.min(L - 1, Math.floor((i * L) / n))]];
  const a = Math.floor((i * L) / n);
  const b = Math.floor(((i + 1) * L) / n);
  return arr.slice(a, Math.max(b, a + 1));
}

/** Sub-strands of a design in teaching order, optionally only the chosen numbers (in the order chosen). */
function chosenSubs(design, subNos) {
  const all = [];
  for (const s of (design && design.strands) || []) for (const sb of s.subs || []) all.push({ strand: s, sub: sb });
  if (!Array.isArray(subNos) || !subNos.length) return all;
  const by = new Map(all.map((x) => [String(x.sub.no), x]));
  return subNos.map((n) => by.get(String(n))).filter(Boolean);
}

/**
 * @param {object} p
 * @param {object} p.design   { strands: [{ no, name, subs: [{ no, name, lessons, slo[], exp[], kiq[], ... }] }] }
 * @param {string[]} [p.subNos] chosen sub-strands, in teaching order (default: all)
 * @param {object} [p.lessonsOverride] { "1.1": 6 } lessons per sub-strand chosen by the teacher
 * @param {number} p.weeks    weeks in the term; @param {number} p.lessonsPerWeek; @param {number} [p.startWeek=1]
 * @param {Array<{week:number,label:string}>} [p.breaks] weeks with no teaching (half-term, assessment)
 * @param {object} [p.defaults] format defaults (resources, assessment, trainer, references, ...)
 * @param {object} [p.format]   the FORMATS entry; CBE and DTE get ASK-balanced experiences (utils/askExperiences.js, utils/askLibrary.js)
 */
const BOOKS = require("./coursebooks");
function generateScheme(p) {
  const weeks = Math.max(1, Math.min(20, toInt(p.weeks, 13)));
  const perWeek = Math.max(1, Math.min(15, toInt(p.lessonsPerWeek, 5)));
  const startWeek = Math.max(1, Math.min(weeks, toInt(p.startWeek, 1)));
  const breaks = new Map((Array.isArray(p.breaks) ? p.breaks : []).filter((b) => b && toInt(b.week) >= 1).map((b) => [toInt(b.week), clip(b.label || "No teaching", 120)]));
  const defaults = p.defaults || {};
  const override = p.lessonsOverride && typeof p.lessonsOverride === "object" ? p.lessonsOverride : {};
  // update 38: CBE and DTE lessons always carry Knowledge, Skill and Attitude experiences (at least 3)
  const prePrimary = isPrePrimary(p.design, p.className);
  const ask = ASK.usesAsk(p.format) && !prePrimary;
  // update 44: learning experiences come from the ASK library per learning area and are never repeated
  // inside one scheme; built-in resources and assessment are written per learning area and lesson
  const LIBR = require("./askLibrary");
  const used = new Set();
  const subject = (p.design && p.design.subject) || "";
  const designKey = (p.design && p.design.key) || "";
  const family = LIBR.familyOf(subject, designKey);
  const fd = (p.format && p.format.defaults) || {};
  const sw = /kiswahili/i.test(subject) && !/english/i.test(subject);
  const ownResources = !ask || (defaults.resources && defaults.resources !== fd.resources);
  const ownAssessment = !ask || (defaults.assessment && defaults.assessment !== fd.assessment);

  // the queue of lessons, sub-strand by sub-strand
  const queue = [];
  for (const { strand, sub } of chosenSubs(p.design, p.subNos)) {
    // update 47: a teacher's own resources list is kept as typed; the book is added only if they chose one
    const bookRef = (ask || (prePrimary && p.design && p.design.system === "cbe")) && p.format && p.format.key !== "dte" && (!ownResources || p.coursebook || prePrimary) ? BOOKS.referenceText({ design: p.design, sub, coursebook: p.coursebook, sw }) : "";
    const n = Math.max(1, Math.min(60, toInt(override[sub.no], toInt(sub.lessons, 0) || 2)));
    for (let i = 0; i < n; i++) {
      queue.push({
        strand: clip(sub.strand || strand.name, 200), subStrand: clip(sub.name, 200), subNo: clip(sub.no, 20),
        ...(CAM.isCambridge(p.design) ? { sourceRef: CAM.sourceReference(sub) } : {}),
        part: n > 1 ? `${i + 1}/${n}` : "",
        slo: spread(sub.slo || [], n, i),
        exp: ask ? ASK.askExperiences({ exp: spread(sub.exp || [], n, i), pool: sub.exp, slo: sub.slo, topic: sub.name, index: i, vary: true, subject, designKey, used }, p.format) : spread(sub.exp || [], n, i),
        kiq: spread(sub.kiq || [], n, i).slice(0, 2),
        // update 47: CBE rows open the resources with the KICD-approved course book and the curriculum design (page when matched)
        resources: clip([bookRef, sub.resources || (prePrimary ? ((defaults.resources && defaults.resources !== fd.resources) ? defaults.resources : "Pictures and locally available objects") : ownResources ? (defaults.resources || "") : LIBR.resourcesFor(family, `${designKey}|${sub.no}|${i}`, sw, p.format && p.format.key === "dte", { namedBooks: !!bookRef }))].filter(Boolean).join("; "), 600),
        assessment: clip(sub.assessment || (prePrimary ? ((defaults.assessment && defaults.assessment !== fd.assessment) ? defaults.assessment : "Observation and oral questions") : ownAssessment ? (defaults.assessment || "") : LIBR.assessmentFor(i, n, `${designKey}|${sub.no}`, sw)), 300),
        ...(defaults.trainer ? { trainer: clip(defaults.trainer, 300) } : {}),
        ...(defaults.references ? { references: clip(defaults.references, 300) } : {}),
        ...(defaults.differentiation ? { differentiation: clip(defaults.differentiation, 300) } : {}),
        ...(defaults.atl ? { atl: clip(defaults.atl, 200) } : {}),
        reflection: "",
      });
    }
  }
  const total = queue.length;
  const rows = [];
  let q = 0;
  const schedule = Array.isArray(p.scheduleSlots) ? p.scheduleSlots : (() => {
    const a = [];
    for (let w = startWeek; w <= weeks; w++) {
      if (breaks.has(w)) { a.push({ week: w, break: breaks.get(w) }); continue; }
      for (let l = 1; l <= perWeek; l++) a.push({ week: w, lesson: l });
    }
    return a;
  })();
  for (const slot of schedule) {
    if (slot.break) { rows.push({ week: slot.week, break: clip(slot.break, 250) }); continue; }
    const {week, lesson} = slot;
    if (q < queue.length) rows.push({ week, lesson, ...queue[q++] });
    else rows.push({ week, lesson, strand: "", subStrand: "Revision / catch-up", slo: [], exp: [], kiq: [], resources: "", assessment: "", reflection: "" });
  }
  const left = new Map();
  for (const x of queue.slice(q)) { const k = x.subNo; left.set(k, { no: k, name: x.subStrand, lessons: (left.get(k) || { lessons: 0 }).lessons + 1 }); }
  const capacity = schedule.filter(x => !x.break).length;
  return { rows, totalLessons: total, placedLessons: q, capacity, unplaced: [...left.values()] };
}

/** A record of work from a scheme: one row per lesson, to be dated and reflected on as the term runs. */
function recordFromScheme(schemeRows, format) {
  const cambridge = format && format.key === "cambridge";
  return (schemeRows || []).map((r) => (r.break
    ? { week: r.week, break: r.break }
    : { week: r.week, lesson: r.lesson, ...(r.lessonMarker ? { lessonMarker: r.lessonMarker } : {}), ...(r.periods ? { periods: r.periods } : {}), ...(cambridge && r.teachingPeriods != null ? { teachingPeriods: r.teachingPeriods } : {}),
      ...(cambridge && r.subNo ? { subNo: r.subNo } : {}), ...(cambridge && r.sourceRef ? { sourceRef: r.sourceRef } : {}), ...(cambridge && r.part ? { part: r.part } : {}),
      date: "", strand: r.strand || "", subStrand: r.subStrand || "", ...(cambridge ? { slo: list(r.slo).slice(0, 3) } : {}),
      workDone: cambridge ? "" : list(r.slo).slice(0, 3).join("; "), reflection: "", covered: false }));
}

/** A lesson plan pre-filled from one scheme lesson. */
function lessonPlanFromRow(row, format, opts = {}) {
  const r = row || {};
  const learners = (() => { const w = (format && format.words && format.words.learner) || "learner"; return w.endsWith("s") ? w : `${w}s`; })();
  const fields = { strand: clip(r.strand, 200), subStrand: clip(r.subStrand, 200), subNo: clip(r.subNo || "", 40), ...(r.sourceRef ? { sourceRef: clip(r.sourceRef, 300) } : {}) };
  const sections = {
    slo: list(r.slo), kiq: list(r.kiq), resources: clip(r.resources || "", 600),
    competencies: list(r.competencies), values: list(r.values), pcis: list(r.pcis), links: list(r.links),
  };
  if (r.references) sections.references = clip(r.references, 400);
  if (format && format.key === "cambridge") {
    if (r.assessment) sections.assessment = clip(r.assessment, 300);
    if (!fields.sourceRef && opts.design && r.subNo) {
      const sub = chosenSubs(opts.design, [r.subNo]).map((x) => x.sub)[0];
      if (sub) fields.sourceRef = CAM.sourceReference(sub);
    }
  }
  let exp = list(r.exp);
  // Pre-primary keeps the source / teacher experiences; older-learner filler can be inappropriate.
  const prePrimary = isPrePrimary(opts.design, opts.className);
  if (prePrimary) {
    sections.exp = exp;
    // Suggestions, not claims that the curriculum specifies a particular resource or assessment.
    if (!sections.resources) {
      const sub = opts.design ? chosenSubs(opts.design, [r.subNo]).map((x) => x.sub)[0] : null;
      const ref = sub && opts.design.system === "cbe" ? BOOKS.referenceText({ design: opts.design, sub, coursebook: opts.coursebook, sw: false }) : "";
      sections.resources = clip([ref, "Pictures and locally available objects"].filter(Boolean).join("; "), 600);
    }
  }
  // update 38: CBE / DTE plans list at least 3 learning experiences, one each for Knowledge, Skill and Attitude
  if (!prePrimary && ASK.usesAsk(format) && (exp.length || r.subStrand)) {
    exp = ASK.askExperiences({ exp, pool: list(r.pool), slo: [...list(r.slo), ...list(r.sloAll)], topic: r.subStrand, subject: opts.subject || r.subject || "", designKey: opts.designKey || "", index: r.askIndex != null ? toInt(r.askIndex, 0) : Math.max(0, toInt(String(r.part || "").split("/")[0], 1) - 1) }, format);
    sections.exp = exp;
    // update 44: a complete KICD plan: resources, organisation of learning and an extended activity
    const LIBR = require("./askLibrary");
    const subj = opts.subject || r.subject || "";
    const swp = /kiswahili/i.test(subj) || ASK.isSwahili([...exp, ...list(r.slo)].join(" "));
    const trainee = format.key === "dte";
    const fam = LIBR.familyOf(subj, opts.designKey || "");
    const topicP = LIBR.topicPhrase(String(r.subStrand || "").replace(/[.;:,]+$/, ""), swp) || (swp ? "mada hii" : "the topic");
    const seed = `${opts.designKey || subj}|${r.subNo || r.subStrand || ""}|${r.part || ""}`;
    if (!sections.resources) {
      // update 47: a plan made straight from the design cites the KICD-approved course book and the design
      const sub = opts.design ? chosenSubs(opts.design, [r.subNo]).map((x) => x.sub)[0] : null;
      const bookRef = sub && !trainee ? BOOKS.referenceText({ design: opts.design, sub, coursebook: opts.coursebook, sw: swp }) : "";
      sections.resources = clip([bookRef, LIBR.resourcesFor(fam, seed, swp, trainee, { namedBooks: !!bookRef })].filter(Boolean).join("; "), 600);
    }
    if (!r.organisation) sections.organisation = LIBR.organisationFor(exp, { sw: swp, pl: learners });
    if (!r.extended) sections.extended = LIBR.extendedFor(fam, { sw: swp, trainee, pl: learners, topic: topicP, seed });
  }
  const kiq = list(r.kiq)[0];
  const stepsDef = ((format && format.lesson && format.lesson.steps && format.lesson.steps.defaults) || []).map((s) => ({ ...s }));
  const main = stepsDef.filter((s, i) => i > 0 && i < stepsDef.length - 1);
  const activityKey = (format && format.lesson.steps.columns.some((c) => c.key === "activity")) ? "activity" : (format && format.lesson.steps.columns.some((c) => c.key === "trainer")) ? "trainee" : "learner";
  const teacherKey = (format && format.lesson.steps.columns.some((c) => c.key === "trainer")) ? "trainer" : "teacher";
  if (stepsDef.length) {
    stepsDef[0][activityKey] = kiq ? `Link to the previous lesson; pose the inquiry question: ${kiq}` : "Link to the previous lesson and share the lesson outcomes.";
    if (activityKey !== "activity") stepsDef[0][teacherKey] = "Introduces the lesson and the outcomes.";
    main.forEach((s, i) => {
      const part = spread(exp, main.length, i);
      s[activityKey] = part.join("; ") || "";
      if (activityKey !== "activity") s[teacherKey] = i === 0 ? "Explains, demonstrates and guides." : "Guides, observes and gives feedback.";
    });
    const last = stepsDef[stepsDef.length - 1];
    last[activityKey] = kiq ? `Summarise the key points; ${learners} answer: ${kiq}` : "Summarise the key points and check the outcomes.";
    if (activityKey !== "activity") last[teacherKey] = "Sums up and checks learning.";
  }
  // update 36: the template times add up to one length (35 min for CBE); fit them to this lesson's length
  const minutes = toInt(opts.minutes, 0) || (format && format.defaults && format.defaults.lessonMinutes) || 0;
  const steps = require("./pedagogy").scaleStepTimes(stepsDef, minutes);
  if (minutes && format && format.lesson.fields.some((f) => f.key === "duration")) fields.duration = `${minutes} min`;
  return { fields, sections, steps };
}

/* ---------- design matching ---------- */
const SYN = [
  // update 41, Senior School: the specific subjects first, so "Fasihi ya Kiswahili" is not "Kiswahili",
  // "Literature in English" is not "English" and "Essential Mathematics" is not "Core Mathematics"
  [/\bfasihi\b/, "fasihi ya kiswahili"], [/\bliterature\b|\blit\b/, "literature in english"],
  [/\bessential math/, "essential mathematics"], [/\bgeneral sci(ence)?\b/, "general science"],
  [/\bmusic\b/, "music and dance"], [/\btheatre\b|\bdrama\b/, "theatre and film"], [/\bfine arts?\b|\bart (and|&) design\b/, "fine arts"],
  [/\bsports? (and|&) rec/, "sports and recreation"], [/\bhome science\b|\bhomesci\b/, "home science"],
  [/\bbusiness( studies)?\b/, "business studies"], [/\bgeog(raphy)?\b/, "geography"],
  [/\bbio(logy)?\b/, "biology"], [/\bchem(istry)?\b/, "chemistry"], [/\bphys(ics)?\b(?!\s*(and|&)?\s*(health|ed))/, "physics"],
  [/\bindigenous\b/, "indigenous languages"], [/\bksl\b|sign language/, "kenya sign language"],
  [/\bmandarin\b|\bchinese\b/, "mandarin chinese"],
  [/\bmarine\b/, "marine and fisheries technology"], [/\bmedia tech/, "media technology"], [/\bpower mech/, "power mechanics"],
  [/\bmetal ?work\b/, "metalwork"], [/\bwood ?work\b/, "woodwork"], [/\bbuilding( construction)?\b/, "building construction"],
  [/\belectricity\b|\belectrical\b/, "electricity"], [/\baviation\b/, "aviation"],
  [/\bcore math/, "mathematics"],
  [/\bmaths?\b|\bmathematic(s|al)( activities)?\b/, "mathematics"],
  [/\bcre\b|christian religious/, "christian religious education"], [/\bire\b|islamic religious/, "islamic religious education"], [/\bhre\b|hindu religious/, "hindu religious education"],
  [/\bsci(ence)?\s*(and|&)\s*tech(nology)?\b|\bscitech\b|\bscience\s*technology\b/, "science and technology"],
  [/\bint(egrated)?\.?\s*sci(ence)?\b|\bisc\b/, "integrated science"],
  [/\bagric(ulture)?(\s*(and|&)\s*nutrition)?\b/, "agriculture"], [/\bpre[\s-]*tech(nical)?(\s*studies)?\b|\bpts\b/, "pre-technical studies"],
  [/\bcreative arts?\s*(and|&)\s*sports?\b|\bcas\b/, "creative arts and sports"], [/\bsocial studies\b|\bsst\b/, "social studies"],
  [/\benglish( language)?( activities)?\b|\beng\b/, "english"], [/\bkiswahili( language)?( activities)?\b|\bkisw?\b/, "kiswahili"],
  [/\benvironmental( activities)?\b/, "environmental activities"], [/\bcreative( arts)?( activities)?\b/, "creative"],
  [/\bcomputer (science|studies)\b/, "computer studies"], [/\bhistory\b/, "history and citizenship"], [/\bcsl\b|community service/, "community service learning"],
  [/\bphysical (and health )?education\b|\bpe\b/, "physical education"], [/\bict\b/, "ict skills"],
];
function normSubject(s) {
  const t = String(s || "").toLowerCase().replace(/\b([a-z])\.(?=[a-z]\b)/g, "$1").replace(/[^a-z0-9&\s-]/g, " ").replace(/\s+/g, " ").trim();
  for (const [re, to] of SYN) if (re.test(t)) return to;
  return t;
}
/** Internal curriculum identifiers: -1 = PP1, 0 = PP2; positive values are school grades. */
function gradeOf(className) {
  const value = String(className || "");
  const pp = value.match(/\b(?:pp\s*|pre[\s-]*primary\s*)(1|2|one|two)(?:[a-z]\b|\b)/i);
  if (pp) return /^(?:1|one)$/i.test(pp[1]) ? -1 : 0;
  const m = value.match(/\b(?:grade|gr\.?|g)\s*(\d{1,2})(?![0-9])/i) || value.match(/^\s*(\d{1,2})\s*[a-z]?\s*$/i);
  return m ? Number(m[1]) : null;
}
/** Prefer an explicit curriculum level; fall back to the teacher's class name. */
function isPrePrimary(design, className) {
  const grade = design && design.grade;
  if (grade != null && grade !== "") return Number(grade) === -1 || Number(grade) === 0;
  const inferred = gradeOf(className || (design && design.level) || "");
  return inferred === -1 || inferred === 0;
}
function matchDesign(index, { className, grade, subject, syllabusCode, system }) {
  if (system === "cambridge" || (index || []).some((d) => d && d.system === "cambridge")) return CAM.matchDesign(index, { className, subject, syllabusCode });
  const g = grade == null || grade === "" ? gradeOf(className) : Number(grade);
  const want = normSubject(subject);
  if (!want) return null;
  // no grade in the class name (Form 3, Level 5, Year 8): only designs without a grade (school designs)
  const cands = (index || []).filter((d) => (g == null ? d.grade == null : d.grade === g || d.grade == null));
  const exact = cands.find((d) => normSubject(d.subject) === want);
  if (exact) return exact;
  return cands.find((d) => normSubject(d.subject).startsWith(want) || want.startsWith(normSubject(d.subject))) || null;
}

/* ---------- compliance ---------- */
/**
 * assignments: [{ teacherId, teacher, subjectId, subject, classId, className }]
 * docs: [{ id, kind, teacher_id, subject, class_name, status, term, year, submitted_at, approved_at, reviewed_at, lessonPlans? }]
 * -> rows: one per assignment with scheme / record status and lesson-plan count; notSubmitted: those with no submitted scheme
 */
function compliance({ assignments, docs, term, year }) {
  const key = (t, s, c) => `${t}|${String(s || "").trim().toLowerCase()}|${String(c || "").trim().toLowerCase()}`;
  const inTerm = (d) => toInt(d.term) === toInt(term) && toInt(d.year) === toInt(year);
  const best = (a, b) => {
    const rank = { approved: 4, submitted: 3, returned: 2, draft: 1 };
    return !a || (rank[b.status] || 0) > (rank[a.status] || 0) ? b : a;
  };
  const scheme = new Map(); const record = new Map(); const plans = new Map();
  for (const d of docs || []) {
    if (d.kind !== "lesson_plan" && !inTerm(d)) continue;
    const k = key(d.teacher_id, d.subject, d.class_name);
    if (d.kind === "scheme") scheme.set(k, best(scheme.get(k), d));
    else if (d.kind === "record") record.set(k, best(record.get(k), d));
    else if (d.kind === "lesson_plan" && inTerm(d)) plans.set(k, (plans.get(k) || 0) + 1);
  }
  const rows = (assignments || []).map((a) => {
    const k = key(a.teacherId, a.subject, a.className);
    const s = scheme.get(k); const r = record.get(k);
    return {
      teacherId: a.teacherId, teacher: a.teacher, subject: a.subject, className: a.className,
      scheme: s ? s.status : "missing", schemeId: s ? s.id : null, schemeSubmitted: s ? s.submitted_at || null : null,
      record: r ? r.status : "missing", recordId: r ? r.id : null, recordChecked: r ? r.reviewed_at || null : null,
      lessonPlans: plans.get(k) || 0,
    };
  });
  rows.sort((x, y) => String(x.teacher).localeCompare(String(y.teacher)) || String(x.subject).localeCompare(String(y.subject)) || String(x.className).localeCompare(String(y.className), undefined, { numeric: true }));
  const submitted = (st) => st === "submitted" || st === "approved";
  return {
    rows,
    notSubmitted: rows.filter((r) => !submitted(r.scheme)),
    summary: {
      assignments: rows.length,
      schemesSubmitted: rows.filter((r) => submitted(r.scheme)).length,
      schemesApproved: rows.filter((r) => r.scheme === "approved").length,
      recordsSubmitted: rows.filter((r) => submitted(r.record)).length,
      teachersMissing: new Set(rows.filter((r) => !submitted(r.scheme)).map((r) => r.teacherId)).size,
    },
  };
}

/* ---------- input limits ---------- */
const ROW_KEYS = ["week", "lesson", "break", "lessonMarker", "periods", "teachingPeriods", "strand", "subStrand", "subNo", "sourceRef", "part", "slo", "exp", "kiq", "resources", "assessment", "reflection", "trainer", "references",
  "differentiation", "atl", "date", "workDone", "covered", "competencies", "values", "pcis", "links"];
const LIST_KEYS = new Set(["slo", "exp", "kiq", "competencies", "values", "pcis", "links"]);
function cleanRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, MAX_ROWS).map((r) => {
    const o = {};
    if (!r || typeof r !== "object") return o;
    for (const k of ROW_KEYS) {
      if (r[k] === undefined) continue;
      if (k === "week" || k === "lesson") o[k] = r[k] === "" || r[k] == null ? "" : clip(r[k], 12);
      else if (k === "covered") o[k] = !!r[k];
      else if (k === "periods") o[k] = Number(r[k]) === 2 ? 2 : 1;
      else if (k === "teachingPeriods") o[k] = Math.max(0, Math.min(2, toInt(r[k], 0)));
      else if (LIST_KEYS.has(k)) o[k] = list(r[k]);
      else o[k] = clip(r[k], k === "date" ? 20 : MAX_TEXT);
    }
    return o;
  });
}
function cleanObject(obj, maxKeys = 40, maxLen = MAX_TEXT) {
  const out = {};
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj).slice(0, maxKeys)) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,40}$/.test(k)) continue;
    out[k] = Array.isArray(v) ? list(v) : clip(v, maxLen);
  }
  return out;
}
function cleanPlan(plan) {
  const p = plan && typeof plan === "object" ? plan : {};
  const steps = Array.isArray(p.steps) ? p.steps.slice(0, 20).map((s) => cleanObject(s, 10, 3000)) : [];
  return { fields: cleanObject(p.fields), sections: cleanObject(p.sections, 40, 4000), steps };
}

/* ---------- custom (school) design ---------- */
function cleanDesign(d) {
  const strands = (Array.isArray(d && d.strands) ? d.strands : []).slice(0, 60).map((s, i) => ({
    no: clip(s.no || `${i + 1}.0`, 12), name: clip(s.name, 200).trim() || `Strand ${i + 1}`,
    subs: (Array.isArray(s.subs) ? s.subs : []).slice(0, 80).map((sb, j) => ({
      no: clip(sb.no || `${i + 1}.${j + 1}`, 16), name: clip(sb.name, 200).trim() || `Sub strand ${j + 1}`,
      lessons: Math.max(1, Math.min(60, toInt(sb.lessons, 2))),
      slo: list(sb.slo), exp: list(sb.exp), kiq: list(sb.kiq).slice(0, 6),
      ...(sb.resources ? { resources: clip(sb.resources, 600) } : {}), ...(sb.assessment ? { assessment: clip(sb.assessment, 300) } : {}),
      competencies: list(sb.competencies).slice(0, 8), values: list(sb.values).slice(0, 8), pcis: list(sb.pcis).slice(0, 8), links: list(sb.links).slice(0, 8),
    })),
  }));
  return strands;
}

module.exports = { generateScheme, recordFromScheme, lessonPlanFromRow, compliance, matchDesign, normSubject, gradeOf, spread, cleanRows, cleanPlan, cleanDesign, cleanObject, MAX_ROWS };
