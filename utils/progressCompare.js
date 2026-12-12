/* =========================================================================
   MULTI-EXAM PROGRESS REPORT — the comparison maths (pure, no database)
   Input: one learner's transcript view page (controllers/transcript.controller
   buildTranscripts with view: true), i.e. every main examination the learner
   has released marks for, each with its subjects and percentages.
   Output: the exams in date order with their averages, results, points and
   (only when the institution shows positions) class positions; every
   subject across the exams with the change against the previous exam it
   was sat in, the trend, best and mean; and the overall movement.

   Marks are rounded to the nearest whole number (update 77) everywhere else in the
   system (the report card, the transcript), so changes here are computed
   on the same rounded figures and always match what is printed.
========================================================================= */
const { sortByCode } = require("./subjectOrder");
const floor = (n) => (n == null || Number.isNaN(Number(n)) ? null : Math.round(Number(n) + 1e-9));
const nameKey = (s) => String(s || "").replace(/\(\s*optional\s*\)/gi, "").replace(/\s+/g, " ").trim().toLowerCase();
const STEADY_BAND = 0; // any change of at least 1 mark counts as up / down

function trendOf(delta) {
  if (delta == null) return null;
  if (delta > STEADY_BAND) return "up";
  if (delta < -STEADY_BAND) return "down";
  return "steady";
}

const byDate = (a, b) => {
  const da = a.startDate ? new Date(a.startDate).getTime() : NaN;
  const db = b.startDate ? new Date(b.startDate).getTime() : NaN;
  if (Number.isFinite(da) && Number.isFinite(db) && da !== db) return da - db;
  return (Number(a.mainExaminationId) || 0) - (Number(b.mainExaminationId) || 0);
};

/* Competition ranking (1, 1, 3) of class averages. averages: Map(studentKey -> avg|null) -> Map(studentKey -> {position, size}) */
function rankAverages(averages) {
  const list = [...averages.entries()].filter(([, v]) => v != null).map(([k, v]) => [k, floor(v)]).sort((a, b) => b[1] - a[1]);
  const out = new Map();
  let pos = 0;
  list.forEach(([k, v], i) => { if (i === 0 || list[i - 1][1] !== v) pos = i + 1; out.set(k, { position: pos, size: list.length }); });
  return out;
}

/**
 * page: { student, exams:[{ mainExaminationId, startDate, examName, term, academic_year, average, overallResult, aggregatePoints, gpa, subjects:[...] }] }
 * opts: { showPositions, positions: Map(examId -> {position,size}) | null, totals: "marks"|"points"|"gpa"|"none" }
 */
function buildProgress(page, opts = {}) {
  const exams = [...(page.exams || [])].sort(byDate).map((e, i) => {
    const pos = opts.showPositions && opts.positions ? opts.positions.get(Number(e.mainExaminationId)) || null : null;
    return {
      index: i,
      id: e.mainExaminationId ?? null,
      name: e.examName || `Exam ${i + 1}`,
      term: e.term || null,
      year: e.academic_year || null,
      average: floor(e.average),
      result: e.overallResult || "—",
      points: opts.totals === "gpa" ? (e.gpa ?? null) : (e.aggregatePoints ?? null),
      position: pos ? pos.position : null,
      classSize: pos ? pos.size : null,
    };
  });

  // Subjects collected across the exams (by date), then put in code order below.
  const order = [];
  const rows = new Map();
  [...(page.exams || [])].sort(byDate).forEach((e, ei) => {
    (e.subjects || []).forEach((s) => {
      const k = nameKey(s.subjectName);
      if (!k) return;
      if (!rows.has(k)) { rows.set(k, { name: String(s.subjectName).trim(), code: s.subjectCode || null, cells: new Array(exams.length).fill(null) }); order.push(k); }
      const r = rows.get(k);
      if (!r.code && s.subjectCode) r.code = s.subjectCode;
      r.cells[ei] = {
        pct: s.absent ? null : floor(s.percentage),
        absent: !!s.absent,
        grade: s.absent ? "AB" : (s.grade && s.grade !== "—" ? s.grade : (s.points || null)),
        label: s.absent ? "ABSENT" : (s.points || null),
      };
    });
  });

  // Update 22: listed by subject code, smallest first (no code: last, by name).
  const subjects = sortByCode(order, { code: (k) => rows.get(k).code, name: (k) => rows.get(k).name }).map((k) => {
    const r = rows.get(k);
    const sat = r.cells.map((c, i) => (c && c.pct != null ? { i, pct: c.pct } : null)).filter(Boolean);
    const last = sat[sat.length - 1] || null;
    const prev = sat.length > 1 ? sat[sat.length - 2] : null;
    const change = last && prev ? last.pct - prev.pct : null;
    const best = sat.length ? sat.reduce((a, b) => (b.pct > a.pct ? b : a)) : null;
    return {
      name: r.name,
      code: r.code,
      cells: r.cells,
      latest: last ? last.pct : null,
      previous: prev ? prev.pct : null,
      change,
      trend: trendOf(change),
      best: best ? { pct: best.pct, exam: exams[best.i]?.name || null } : null,
      mean: sat.length ? floor(sat.reduce((a, b) => a + b.pct, 0) / sat.length) : null,
      sat: sat.length,
    };
  });

  const withAvg = exams.filter((e) => e.average != null);
  const first = withAvg[0] || null;
  const latest = withAvg[withAvg.length - 1] || null;
  const previous = withAvg.length > 1 ? withAvg[withAvg.length - 2] : null;
  exams.forEach((e, i) => {
    const before = exams.slice(0, i).reverse().find((x) => x.average != null);
    e.change = e.average != null && before ? e.average - before.average : null;
    e.trend = trendOf(e.change);
  });
  const best = withAvg.length ? withAvg.reduce((a, b) => (b.average > a.average ? b : a)) : null;
  const improved = subjects.filter((s) => s.trend === "up").map((s) => s.name);
  const dropped = subjects.filter((s) => s.trend === "down").map((s) => s.name);

  return {
    exams,
    subjects,
    overall: {
      examsCount: exams.length,
      first: first ? { name: first.name, average: first.average } : null,
      latest: latest ? { name: latest.name, average: latest.average, result: latest.result } : null,
      changeSinceLast: latest && previous ? latest.average - previous.average : null,
      changeSinceFirst: latest && first && latest !== first ? latest.average - first.average : null,
      trend: trendOf(latest && previous ? latest.average - previous.average : null),
      best: best ? { name: best.name, average: best.average } : null,
      improved,
      dropped,
    },
  };
}

/* One plain-language summary sentence set for the remarks box. */
function progressRemarks(progress, words = { learner: "learner", subjects: "subjects" }) {
  const o = progress.overall;
  if (!o.latest) return "No examination results yet.";
  const parts = [];
  if (o.examsCount === 1 || o.changeSinceLast == null) {
    parts.push(`Average ${o.latest.average}% in ${o.latest.name}.`);
  } else {
    const d = o.changeSinceLast;
    parts.push(d > 0 ? `Average rose by ${d} marks from the previous examination to ${o.latest.average}% in ${o.latest.name}.`
      : d < 0 ? `Average fell by ${Math.abs(d)} marks from the previous examination to ${o.latest.average}% in ${o.latest.name}.`
        : `Average held steady at ${o.latest.average}% in ${o.latest.name}.`);
  }
  if (o.changeSinceFirst != null && o.examsCount > 2) parts.push(`Since ${o.first.name} the average has ${o.changeSinceFirst >= 0 ? "gained" : "lost"} ${Math.abs(o.changeSinceFirst)} marks.`);
  if (o.improved.length) parts.push(`Improved in ${o.improved.slice(0, 4).join(", ")}${o.improved.length > 4 ? ` and ${o.improved.length - 4} more` : ""}.`);
  if (o.dropped.length) parts.push(`Needs attention in ${o.dropped.slice(0, 4).join(", ")}${o.dropped.length > 4 ? ` and ${o.dropped.length - 4} more` : ""}.`);
  return parts.join(" ");
}

module.exports = { buildProgress, progressRemarks, rankAverages, trendOf, floor };
