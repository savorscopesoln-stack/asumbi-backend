/* =========================================================================
   LEARNER PERFORMANCE REPORT (update 22) — the maths (pure, no database)
   One learner, one examination (the latest by default), every subject set
   against the learner's class: the class mean, the class best, the
   learner's position in that subject, and the difference from the mean.
   Used by the report download link ("My performance") so a learner can
   download an individual analysis of their own results.

   Input: transcript view pages (buildTranscripts view: true, withIds: true)
   for the learner's whole class, so the class figures come from the same
   released marks as the report form and the transcript. Only the class
   aggregates leave this module — never another learner's name or mark.

   Marks are rounded to the nearest whole number like every other document (update 77).
========================================================================= */
const { sortByCode } = require("./subjectOrder");

const floor = (n) => (n == null || Number.isNaN(Number(n)) ? null : Math.round(Number(n) + 1e-9));
const nameKey = (s) => String(s || "").replace(/\(\s*optional\s*\)/gi, "").replace(/\s+/g, " ").trim().toLowerCase();
const subjectKey = (s) => (s.subjectCode ? `c:${String(s.subjectCode).trim().toLowerCase()}` : `n:${nameKey(s.subjectName)}`);
const mean = (xs) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null);

const byDate = (a, b) => {
  const da = a.startDate ? new Date(a.startDate).getTime() : NaN;
  const db = b.startDate ? new Date(b.startDate).getTime() : NaN;
  if (Number.isFinite(da) && Number.isFinite(db) && da !== db) return da - db;
  return (Number(a.mainExaminationId) || 0) - (Number(b.mainExaminationId) || 0);
};

/* Competition rank (1, 1, 3) of `value` within `values` (higher is better). */
function rankOf(value, values) {
  if (value == null) return null;
  return values.filter((v) => v > value).length + 1;
}

/* The examinations a learner can choose from (newest first). */
function examsOf(page) {
  return [...((page && page.exams) || [])].filter((e) => (e.subjects || []).some((s) => s.percentage != null || s.absent)).sort(byDate).reverse()
    .map((e) => ({ id: e.mainExaminationId, name: e.examName, term: e.term || null, year: e.academic_year || null }));
}

/**
 * buildPerformance(studentId, classPages, { examId, showPositions })
 *  -> null when the learner has no released marks, else
 *  { exam:{id,name,term,year}, average, result, classMean, classBest, position:{position,size}|null, sat, total,
 *    subjects:[{code,name,pct,grade,absent,classMean,classBest,classLow,diff,position,size,status}],
 *    strengths:[name], weaknesses:[name], previous:{name,average,change}|null, bands:{above,level,below} }
 */
function buildPerformance(studentId, classPages, opts = {}) {
  const pages = Array.isArray(classPages) ? classPages : [];
  const me = pages.find((p) => Number(p.student && p.student.id) === Number(studentId));
  if (!me) return null;
  const choices = examsOf(me);
  if (!choices.length) return null;
  const pick = opts.examId != null ? choices.find((e) => Number(e.id) === Number(opts.examId)) : null;
  const examId = (pick || choices[0]).id;
  const examOf = (p) => (p.exams || []).find((e) => Number(e.mainExaminationId) === Number(examId));
  const mine = examOf(me);
  if (!mine) return null;

  // Class figures per subject (only learners of the same exam with a mark).
  const perSubject = new Map();
  const averages = [];
  pages.forEach((p) => {
    const e = examOf(p);
    if (!e) return;
    if (e.average != null) averages.push(floor(e.average));
    (e.subjects || []).forEach((s) => {
      if (s.percentage == null) return;
      const k = subjectKey(s);
      if (!perSubject.has(k)) perSubject.set(k, []);
      perSubject.get(k).push(floor(s.percentage));
    });
  });

  const subjects = sortByCode((mine.subjects || []).map((s) => {
    const marks = perSubject.get(subjectKey(s)) || [];
    const pct = s.percentage == null ? null : floor(s.percentage);
    const cm = mean(marks);
    const diff = pct == null || cm == null ? null : Math.round((pct - cm) * 10) / 10;
    return {
      code: s.subjectCode || null, name: String(s.subjectName || "Subject").replace(/\s*\(\s*optional\s*\)\s*/gi, " ").trim(),
      pct, grade: s.grade || s.result || null, absent: !!s.absent,
      classMean: cm, classBest: marks.length ? Math.max(...marks) : null, classLow: marks.length ? Math.min(...marks) : null,
      diff, position: rankOf(pct, marks), size: marks.length,
      status: diff == null ? "none" : diff >= 5 ? "above" : diff <= -5 ? "below" : "level",
    };
  }));

  const marked = subjects.filter((s) => s.pct != null);
  const ranked = [...marked].sort((a, b) => (b.diff ?? -1e9) - (a.diff ?? -1e9));
  const average = mine.average == null ? null : floor(mine.average);

  // The previous examination the learner sat, for the change line.
  const ordered = [...(me.exams || [])].filter((e) => e.average != null).sort(byDate);
  const at = ordered.findIndex((e) => Number(e.mainExaminationId) === Number(examId));
  const prev = at > 0 ? ordered[at - 1] : null;

  return {
    exam: { id: examId, name: mine.examName, term: mine.term || null, year: mine.academic_year || null },
    exams: choices,
    average, result: mine.overallResult || null, points: mine.aggregatePoints ?? null,
    classMean: mean(averages), classBest: averages.length ? Math.max(...averages) : null,
    position: opts.showPositions && average != null ? { position: rankOf(average, averages), size: averages.length } : null,
    sat: marked.length, total: subjects.length,
    subjects: opts.showPositions ? subjects : subjects.map((s) => ({ ...s, position: null })),
    strengths: ranked.filter((s) => (s.diff ?? 0) > 0).slice(0, 3).map((s) => s.name),
    weaknesses: ranked.filter((s) => (s.diff ?? 0) < 0).slice(-3).reverse().map((s) => s.name),
    previous: prev ? { name: prev.examName, average: floor(prev.average), change: average == null ? null : average - floor(prev.average) } : null,
    bands: { above: subjects.filter((s) => s.status === "above").length, level: subjects.filter((s) => s.status === "level").length, below: subjects.filter((s) => s.status === "below").length },
  };
}

/* Plain-language summary for the report. */
function performanceRemarks(p, words = { learner: "learner" }) {
  if (!p) return "";
  const out = [];
  if (p.average != null && p.classMean != null) {
    const d = Math.round((p.average - p.classMean) * 10) / 10;
    out.push(d >= 0 ? `An average of ${p.average}% is ${d} marks above the class mean of ${p.classMean}%.` : `An average of ${p.average}% is ${Math.abs(d)} marks below the class mean of ${p.classMean}%.`);
  }
  if (p.previous && p.previous.change != null) {
    const c = p.previous.change;
    out.push(c > 0 ? `Up ${c} marks from ${p.previous.name}.` : c < 0 ? `Down ${Math.abs(c)} marks from ${p.previous.name}.` : `The same average as ${p.previous.name}.`);
  }
  if (p.strengths.length) out.push(`Strongest against the class: ${p.strengths.join(", ")}.`);
  if (p.weaknesses.length) out.push(`Needs most attention: ${p.weaknesses.join(", ")}.`);
  if (!out.length) out.push(`Keep working steadily, ${words.learner}.`);
  return out.join(" ");
}

module.exports = { buildPerformance, performanceRemarks, examsOf, rankOf };
