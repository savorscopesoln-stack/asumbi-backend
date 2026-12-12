/* =========================================================================
   EXAM REPORT EXTRAS — pure functions behind the newer main-examination
   reports (grade distribution, class x subject means, absentees and
   missing marks, comparison with an earlier examination) and the extra
   columns on the older ones (positions, grades, remarks).

   Every function works on rows the existing report handlers already
   produce (loadNominalRoll's roll, the class / subject result rows), so
   no figure is ever computed from a second query (§51). All percentages
   follow the school-wide rule: the nearest whole number (update 77; was rounded down).
========================================================================= */
const { getGradeForScore, DEFAULT_GRADING_SYSTEM } = require("./grading");

const floor = (n) => (n == null || Number.isNaN(Number(n)) ? null : Math.round(Number(n) + 1e-9));
const pctOf = (part, whole) => (whole > 0 ? floor((part / whole) * 100) : null);
const mean = (list) => (list.length ? list.reduce((s, v) => s + Number(v), 0) / list.length : null);

/** A mark the candidate actually earned (sat and scored) — not absent, not unregistered. */
const isSat = (m) => !!m && !m.not_registered && !m.absent && m.percentage != null;

/** Column label: the subject, plus the paper when a subject is split into papers. */
const subjectLabel = (s) => (s && s.split_paper && s.paper_label ? `${s.subject} (${s.paper_label})` : (s && s.subject) || "");

/** Grade bands of the school's grading system, highest first: [{ grade, label, remark, minScore }]. */
function gradeBandsOf(gradingSystem) {
  const bands = gradingSystem?.gradeBands?.length ? gradingSystem.gradeBands : DEFAULT_GRADING_SYSTEM.gradeBands;
  return [...bands].sort((a, b) => Number(b.minScore) - Number(a.minScore));
}

/** Overall result labels in order (best first), plus the fail label when a fail rule is set. */
function overallLabelsOf(gradingSystem) {
  const bands = gradingSystem?.overallBands?.length ? gradingSystem.overallBands : DEFAULT_GRADING_SYSTEM.overallBands;
  const labels = [...bands].sort((a, b) => Number(b.minScore) - Number(a.minScore)).map((b) => b.label);
  const min = Number(gradingSystem?.minFailsForOverallFail);
  if (Number.isInteger(min) && min > 0) {
    const fail = String(gradingSystem?.failOverallLabel || "FAIL").trim() || "FAIL";
    if (!labels.includes(fail)) labels.push(fail);
  }
  return [...new Set(labels)];
}

/** Grade + remark for one percentage, or blanks when there is no mark. */
function gradeFor(percentage, gradingSystem) {
  if (percentage == null) return { grade: null, remark: null };
  const g = getGradeForScore(percentage, gradingSystem);
  return { grade: g.grade || null, remark: g.remark || g.label || null };
}

/**
 * Positions with ties (1, 2, 2, 4): higher average first, then higher total.
 * Rows without an average get null. Writes `key` on each row, returns rows.
 */
function assignPositions(rows, { avgKey = "average_percentage", totalKey = "total_obtained", key = "position" } = {}) {
  const ranked = rows.filter((r) => r[avgKey] != null)
    .sort((a, b) => (Number(b[avgKey]) - Number(a[avgKey])) || ((Number(b[totalKey]) || 0) - (Number(a[totalKey]) || 0)));
  let rank = 0;
  ranked.forEach((r, i) => {
    const prev = ranked[i - 1];
    if (!prev || Number(prev[avgKey]) !== Number(r[avgKey]) || (Number(prev[totalKey]) || 0) !== (Number(r[totalKey]) || 0)) rank = i + 1;
    r[key] = rank;
  });
  rows.forEach((r) => { if (r[avgKey] == null) r[key] = null; });
  return rows;
}

/** Mean / highest / lowest / pass rate of a list of percentages. */
function summaryOf(percentages, passMark) {
  const list = percentages.filter((p) => p != null).map(Number);
  if (!list.length) return { count: 0, mean: null, highest: null, lowest: null, pass_rate: null, passed: 0 };
  const pm = Number.isFinite(Number(passMark)) ? Number(passMark) : DEFAULT_GRADING_SYSTEM.passMark;
  const passed = list.filter((p) => p >= pm).length;
  return { count: list.length, mean: floor(mean(list)), highest: floor(Math.max(...list)), lowest: floor(Math.min(...list)), pass_rate: pctOf(passed, list.length), passed };
}

/**
 * Grade distribution from the nominal roll:
 *   overall  — candidates per overall result (DISTINCTION, CREDIT, …)
 *   subjects — per subject: candidates per grade, absent, sat, mean, mean grade
 */
function computeGradeDistribution(roll, gradingSystem) {
  const rows = (roll && roll.rows) || [];
  const subjects = (roll && roll.subjects) || [];
  const scored = rows.filter((r) => r.average_percentage != null);
  const labels = overallLabelsOf(gradingSystem);
  scored.forEach((r) => { if (r.result && !labels.includes(r.result)) labels.push(r.result); });
  const overall = labels.map((label) => {
    const number = scored.filter((r) => r.result === label).length;
    return { grade: label, number, percentage: pctOf(number, scored.length) ?? 0 };
  });

  const bands = gradeBandsOf(gradingSystem);
  const grades = [];
  bands.forEach((b) => { if (!grades.some((g) => g.grade === String(b.grade))) grades.push({ grade: String(b.grade), label: b.label || "" }); });
  const subjectRows = subjects.map((s, i) => {
    const marks = rows.map((r) => (r.marks || [])[i]).filter((m) => m && !m.not_registered);
    const sat = marks.filter(isSat);
    const counts = {};
    grades.forEach((g) => { counts[g.grade] = 0; });
    sat.forEach((m) => {
      const g = String(getGradeForScore(m.percentage, gradingSystem).grade || "");
      if (g in counts) counts[g] += 1;
    });
    const m = sat.length ? floor(mean(sat.map((x) => x.percentage))) : null;
    return {
      code: s.code || null,
      subject: subjectLabel(s),
      entered: marks.length,
      sat: sat.length,
      absent: marks.filter((x) => x.absent).length,
      counts,
      mean: m,
      mean_grade: m != null ? String(getGradeForScore(m, gradingSystem).grade || "") : null,
    };
  });
  return { overall, candidates: scored.length, subjects: { grades, rows: subjectRows } };
}

/**
 * Mean per subject for every class (and overall), from the nominal roll.
 * Only marks actually earned count; an absent paper is reported separately.
 */
function computeSubjectClassMatrix(roll) {
  const rows = (roll && roll.rows) || [];
  const subjects = (roll && roll.subjects) || [];
  const classes = [...new Set(rows.map((r) => r.class).filter(Boolean))].sort((a, b) => String(a).localeCompare(String(b)));
  const out = subjects.map((s, i) => {
    const byClass = {};
    classes.forEach((c) => {
      const list = rows.filter((r) => r.class === c).map((r) => (r.marks || [])[i]).filter(isSat).map((m) => m.percentage);
      byClass[c] = list.length ? floor(mean(list)) : null;
    });
    const all = rows.map((r) => (r.marks || [])[i]).filter(isSat).map((m) => m.percentage);
    return { code: s.code || null, subject: subjectLabel(s), by_class: byClass, overall: all.length ? floor(mean(all)) : null };
  });
  return { classes, rows: out };
}

/**
 * Candidates with a registered paper and no mark: absent (session over,
 * counted as 0) or still pending (no mark yet). Optional papers that were
 * not taken are not listed.
 */
function computeMissingMarks(roll) {
  const rows = (roll && roll.rows) || [];
  const subjects = (roll && roll.subjects) || [];
  const list = [];
  rows.forEach((r) => {
    (r.marks || []).forEach((m, i) => {
      if (!m || m.not_registered) return;
      const s = subjects[i] || {};
      if (m.absent) list.push({ col: i, subject: subjectLabel(s), code: s.code || null, admission_no: r.admission_no, name: r.name, class: r.class, gender: r.gender || null, status: "Absent", note: "Counted as 0" });
      else if (m.percentage == null && !m.optional) list.push({ col: i, subject: subjectLabel(s), code: s.code || null, admission_no: r.admission_no, name: r.name, class: r.class, gender: r.gender || null, status: "No mark yet", note: "Not sat or not marked" });
    });
  });
  list.sort((a, b) => String(a.subject).localeCompare(String(b.subject)) || String(a.class || "").localeCompare(String(b.class || "")) || String(a.name || "").localeCompare(String(b.name || "")));
  const bySubject = subjects.map((s, i) => {
    const items = list.filter((x) => x.col === i);
    return { code: s.code || null, subject: subjectLabel(s), absent: items.filter((x) => x.status === "Absent").length, pending: items.filter((x) => x.status !== "Absent").length };
  }).filter((x) => x.absent || x.pending);
  return { rows: list.map(({ col, ...rest }) => rest), by_subject: bySubject };
}

const normSubject = (s) => String(s || "").replace(/\(\s*optional\s*\)/gi, "").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Compares two examinations candidate by candidate (matched by student id)
 * and subject by subject (matched by subject name).
 *   current / previous: { roll, subjectAnalysis }
 */
function compareExams(current, previous) {
  const prevById = new Map(((previous.roll && previous.roll.rows) || []).map((r) => [r.student_id, r]));
  const students = ((current.roll && current.roll.rows) || []).filter((r) => r.average_percentage != null).map((r) => {
    const p = prevById.get(r.student_id);
    const prevAvg = p && p.average_percentage != null ? p.average_percentage : null;
    const change = prevAvg != null ? r.average_percentage - prevAvg : null;
    const movement = p && p.overall_position != null && r.overall_position != null ? p.overall_position - r.overall_position : null;
    return {
      student_id: r.student_id,
      admission_no: r.admission_no,
      name: r.name,
      class: r.class,
      previous_mean: prevAvg,
      current_mean: r.average_percentage,
      change,
      previous_position: p ? p.overall_position ?? null : null,
      current_position: r.overall_position ?? null,
      movement,
      previous_result: p ? p.result || null : null,
      current_result: r.result || null,
    };
  });
  students.sort((a, b) => {
    if (a.change == null && b.change == null) return (a.current_position || 1e9) - (b.current_position || 1e9);
    if (a.change == null) return 1;
    if (b.change == null) return -1;
    return b.change - a.change || (a.current_position || 1e9) - (b.current_position || 1e9);
  });

  // A subject split into papers appears more than once under one name:
  // pair them in order (1st with 1st, 2nd with 2nd).
  const keyed = (list) => {
    const seen = new Map();
    return (list || []).map((s) => {
      const k = normSubject(s.subject);
      const n = seen.get(k) || 0;
      seen.set(k, n + 1);
      return [`${k}#${n}`, s];
    });
  };
  const prevSubj = new Map(keyed(previous.subjectAnalysis));
  const subjects = keyed(current.subjectAnalysis).map(([k, s]) => {
    const p = prevSubj.get(k);
    return {
      code: s.code || null,
      subject: s.subject,
      previous_mean: p ? p.mean ?? null : null,
      current_mean: s.mean ?? null,
      change: p && p.mean != null && s.mean != null ? s.mean - p.mean : null,
      previous_rank: p ? p.rank ?? null : null,
      current_rank: s.rank ?? null,
    };
  });

  const matched = students.filter((s) => s.change != null);
  return {
    students,
    subjects,
    stats: {
      compared: matched.length,
      improved: matched.filter((s) => s.change > 0).length,
      dropped: matched.filter((s) => s.change < 0).length,
      unchanged: matched.filter((s) => s.change === 0).length,
      new_candidates: students.length - matched.length,
      average_change: matched.length ? floor(mean(matched.map((s) => s.change))) : null,
    },
  };
}

/** "+5" / "-3" / "0" / "—" */
const signed = (n) => (n == null ? "—" : n > 0 ? `+${n}` : String(n));

/** Plain text from question HTML, cut to `max` characters. */
function plainText(html, max = 90) {
  const s = String(html || "")
    .replace(/<\s*br\s*\/?>/gi, " ").replace(/<\/(p|div|li)>/gi, " ").replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

module.exports = {
  floor, pctOf, isSat, subjectLabel, gradeBandsOf, overallLabelsOf, gradeFor, assignPositions, summaryOf,
  computeGradeDistribution, computeSubjectClassMatrix, computeMissingMarks, compareExams, signed, plainText,
};
