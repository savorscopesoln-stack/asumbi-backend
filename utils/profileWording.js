/* =========================================================================
   PROFILE WORDING FOR SERVER-MADE DOCUMENTS
   The Main Examination exports (PDF + Excel), transcripts and merit lists
   were written for a Teacher Training College: "Student", "Subject",
   "Grade", a Position column on every candidate list. Finance can now set
   the institution type (utils/institutionProfiles.js), so these helpers
   rewrite an already-shaped report for the institution:

     • wording   Student -> Learner / Trainee, Subject -> Learning area /
                 Unit of competency / Course, Grade -> Level / Rating
     • positions when the institution does not show positions (CBE, CBET,
                 international by default) every learner-position column
                 and field is removed and candidate lists are put in
                 alphabetical order instead of rank order. Ranks of
                 SUBJECTS and CLASSES (by mean) are not learner positions
                 and stay.

   TTC (the default) is returned untouched, so its documents are exactly as
   before. Pure functions, no database access.
========================================================================= */

// Column keys that hold a learner's position (rank among learners).
const POSITION_KEYS = new Set(["overall_position", "class_position", "position", "previous_position", "current_position", "movement_txt"]);
const RANK_ORDER_KEYS = new Set(["overall_position", "class_position", "position"]);
const POSITION_FIELD = /\bposition\b/i;

const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const keepCase = (src, word) => (src.charAt(0) === src.charAt(0).toUpperCase() ? cap(word) : word.toLowerCase());

/* Word replacements for one profile, longest phrases first. */
function wordRules(profile) {
  if (!profile || profile.isTtc) return [];
  const t = profile.terms || {};
  const rules = [];
  const add = (re, fn) => rules.push([re, fn]);
  if (t.learner && t.learner.toLowerCase() !== "student") {
    add(/\bStudents\b/g, () => t.learners);
    add(/\bstudents\b/g, () => t.learners.toLowerCase());
    add(/\bStudent\b/g, () => t.learner);
    add(/\bstudent\b/g, () => t.learner.toLowerCase());
  }
  if (t.subject && t.subject.toLowerCase() !== "subject") {
    add(/\bSubjects\b/g, () => t.subjects);
    add(/\bsubjects\b/g, () => t.subjects.toLowerCase());
    add(/\bSubject\b/g, () => t.subject);
    add(/\bsubject\b/g, () => t.subject.toLowerCase());
  }
  const gradeWord = profile.layout === "competence" ? "Rating" : profile.gradeHeader || (profile.totals === "points" ? "Level" : null);
  if (gradeWord && gradeWord !== "Grade") {
    add(/\bGrades\b/g, (m) => keepCase(m, `${gradeWord}s`));
    add(/\bgrades\b/g, () => `${gradeWord.toLowerCase()}s`);
    add(/\bGrade\b(?! \d)/g, () => gradeWord);
    add(/\bgrade\b/g, () => gradeWord.toLowerCase());
  }
  if (profile.layout === "competence") {
    add(/\bPass rate\b/g, () => "Competence rate");
    add(/\bpass rate\b/g, () => "competence rate");
    add(/\bPass Rate\b/g, () => "Competence Rate");
    add(/\bPass mark\b/g, () => "Competence mark");
    add(/\bpass mark\b/g, () => "competence mark");
    // update 27 sweep: "Below pass" columns and "0 below pass" lines on CBET analysis reports
    add(/\bBelow pass\b/g, () => "Not yet competent");
    add(/\bbelow pass\b/g, () => "not yet competent");
  }
  return rules;
}

/* Ranking words, used only when positions are hidden. */
const RANK_RULES = [
  [/\s*—\s*Candidate Ranking\b/g, " — Candidate Results"],
  [/\bClass Performance Ranking\b/g, "Class Results"],
  [/\bclass performance ranking\b/gi, "Class results"],
  [/\bOverall candidate ranking\b/gi, "Candidate results"],
  [/\bClass Ranking\b/g, "Class Results"],
  [/\bOverall Ranking\b/g, "Candidate Results"],
  [/\bRanked by (average|mark)\b/gi, "In alphabetical order"],
];

function rewriteText(text, rules, hidePositions) {
  if (typeof text !== "string" || !text) return text;
  let out = text;
  if (hidePositions) {
    if (/^Position (within each class|across the whole examination)$/i.test(out)) return "";
    RANK_RULES.forEach(([re, to]) => { out = out.replace(re, to); });
  }
  rules.forEach(([re, fn]) => { out = out.replace(re, fn); });
  return out;
}

const byName = (a, b) => String(a.name || "").localeCompare(String(b.name || ""), undefined, { sensitivity: "base" });

/* One table: drop position columns (and re-order rows by name), rewrite headers. */
function rewriteTable(tbl, rules, hidePositions) {
  if (!tbl || !Array.isArray(tbl.columns)) return tbl;
  let columns = tbl.columns;
  let rows = tbl.rows;
  if (hidePositions && columns.some((c) => POSITION_KEYS.has(c.key))) {
    // A list that was IN rank order goes alphabetical; other orders (e.g. most improved first) stay.
    const rankOrdered = columns.some((c) => RANK_ORDER_KEYS.has(c.key));
    columns = columns.filter((c) => !POSITION_KEYS.has(c.key));
    if (rankOrdered && Array.isArray(rows) && rows.some((r) => r && r.name != null)) rows = [...rows].sort(byName);
  }
  columns = columns.map((c) => ({ ...c, header: rewriteText(c.header, rules, hidePositions) }));
  // Two-column "Field | Value" tables (e.g. a result slip in Excel): rewrite the labels, drop position rows.
  if (Array.isArray(rows) && columns.some((c) => c.key === "label")) {
    rows = rows
      .filter((r) => !(hidePositions && r && POSITION_FIELD.test(String(r.label || ""))))
      .map((r) => (r && typeof r.label === "string" ? { ...r, label: rewriteText(r.label, rules, hidePositions) } : r));
  }
  return { ...tbl, columns, rows };
}

const SHEET_BAD = /[\\/?*[\]:]/g;

/** Apply the institution profile to a shaped export { title, subtitle, meta, excelSheets, pdfSections }. */
function applyProfileToShape(shaped, profile) {
  if (!shaped || !profile) return shaped;
  const hidePositions = !profile.showPositions;
  const rules = wordRules(profile);
  if (!rules.length && !hidePositions) return shaped;
  const tx = (s) => rewriteText(s, rules, hidePositions);

  const usedSheetNames = new Set();
  const excelSheets = (shaped.excelSheets || []).map((sh) => {
    const t = rewriteTable(sh, rules, hidePositions);
    let name = String(tx(sh.name) || "Sheet").replace(SHEET_BAD, " ").slice(0, 31);
    let n = 2;
    while (usedSheetNames.has(name.toLowerCase())) name = `${name.slice(0, 28)} ${n++}`;
    usedSheetNames.add(name.toLowerCase());
    return { ...t, name, title: tx(sh.title), subtitle: tx(sh.subtitle), note: tx(sh.note) };
  });

  const pdfSections = (shaped.pdfSections || []).map((sec) => {
    let out = rewriteTable(sec, rules, hidePositions);
    out = { ...out, heading: tx(sec.heading), aside: tx(sec.aside), text: tx(sec.text) };
    if (Array.isArray(sec.fields)) {
      out.fields = sec.fields
        .filter(([label]) => !(hidePositions && POSITION_FIELD.test(String(label || ""))))
        .map(([label, value]) => [tx(label), typeof value === "string" ? tx(value) : value]); // update 27: values too ("3 sat · 1 below pass")
    }
    // a podium ranks learners 1-2-3: not shown where positions are off (update 26)
    if (hidePositions && Array.isArray(sec.podium)) out.podium = null;
    if (Array.isArray(sec.stats)) out.stats = sec.stats.map((s) => ({ ...s, label: tx(s.label), sub: tx(s.sub) }));
    if (Array.isArray(sec.signatures)) out.signatures = sec.signatures.map((s) => (profile.terms?.teacher && /^Class teacher$/i.test(s) ? `Class ${profile.terms.teacher.toLowerCase()}` : s));
    return out;
  });

  return {
    ...shaped,
    title: tx(shaped.title),
    subtitle: tx(shaped.subtitle),
    meta: Array.isArray(shaped.meta) ? shaped.meta.map(([k, v]) => [tx(k), v]) : shaped.meta,
    excelSheets,
    pdfSections,
  };
}

/** Words a transcript / progress report uses. TTC keeps the original wording exactly. */
function documentWords(profile) {
  const p = profile || { isTtc: true, terms: {} };
  const t = p.terms || {};
  if (p.isTtc) {
    return {
      learner: "student", Learner: "Student", learners: "students", subject: "Subject", className: "Class",
      transcriptTitle: "STUDENT ACADEMIC TRANSCRIPT", nameLabel: "Student Name",
      headers: ["SUBJECT", "MARKS %", "POINTS", "DESCRIPTION"], pointsLabel: "Aggregate Points", showPointsTotal: true,
    };
  }
  const Learner = t.learner || "Learner";
  const competence = p.layout === "competence";
  const pointsScale = p.totals === "points" || p.totals === "gpa";
  const gradeHead = (competence ? "Rating" : p.gradeHeader || (pointsScale ? "Level" : "Grade")).toUpperCase();
  return {
    learner: Learner.toLowerCase(), Learner, learners: (t.learners || `${Learner}s`).toLowerCase(),
    subject: t.subject || "Subject", className: t.className || "Class",
    transcriptTitle: `${Learner.toUpperCase()} ACADEMIC TRANSCRIPT`, nameLabel: `${Learner} Name`,
    headers: [String(t.subject || "Subject").toUpperCase(), "MARKS %", gradeHead, competence ? "COMPETENCE" : "DESCRIPTION"],
    pointsLabel: p.totals === "gpa" ? "GPA" : "Total Points",
    showPointsTotal: pointsScale,
  };
}

/** Update 27 sweep: the analysis the SCREEN shows (key findings, why a learner needs support) gets the
    same wording as the downloads: Learning area / Unit / Course for "subject", competence mark for CBET. */
function applyProfileToInsights(insights, profile) {
  if (!insights || !profile) return insights;
  const rules = wordRules(profile);
  if (!rules.length) return insights;
  const tx = (s) => rewriteText(s, rules, false);
  if (Array.isArray(insights.findings)) insights.findings = insights.findings.map(tx);
  for (const c of insights.candidates || []) if (c && typeof c.support_reason === "string") c.support_reason = tx(c.support_reason);
  return insights;
}

module.exports = { applyProfileToShape, applyProfileToInsights, documentWords, wordRules, rewriteText, POSITION_KEYS };
