/* =========================================================================
   EXAMINATION INSIGHTS (update 26) — the analytics engine behind the main
   examination Analytics tab and the new analysis reports.

   One pure function over the Nominal Roll (loadNominalRoll — the same rows
   every other main-exam report is built from, §51), so the screen and every
   PDF / Excel download always show the same numbers:

     computeInsights(roll, { passMark, gradingSystem, scope, previousRoll, previousName, detail })

   scope         null = the whole examination, or a class name (only that class's candidates;
                 positions stay the examination-wide / class positions from the roll)
   previousRoll  the Nominal Roll of an earlier examination: adds changes everywhere and a
                 `progress` block (matched by student id; subjects by name, papers in order)
   detail        adds per-candidate subject detail (class mean, subject position) for the
                 individual analysis report

   Percentages follow the school rule used by every report: the nearest whole number (update 77).
   A candidate's mean is their average_percentage from the roll (absent compulsory papers
   already count as 0 there). Subject statistics use papers actually sat (AB is left out,
   as in the Subject Analysis).
========================================================================= */
const extras = require("./examReportExtras");
const { getGradeForScore, getOverallResultForScore, DEFAULT_GRADING_SYSTEM } = require("./grading");

const { floor, pctOf, isSat, subjectLabel } = extras;
const avgOf = (list) => (list.length ? list.reduce((s, v) => s + Number(v), 0) / list.length : null);
const dec1 = (n) => (n == null || !Number.isFinite(Number(n)) ? null : Math.round(Number(n) * 10) / 10);

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** Full descriptive statistics of a list of percentages. */
function describe(list, passMark) {
  const xs = list.filter((v) => v != null && Number.isFinite(Number(v))).map(Number).sort((a, b) => a - b);
  const n = xs.length;
  if (!n) return { n: 0, mean: null, median: null, q1: null, q3: null, highest: null, lowest: null, range: null, sd: null, pass_rate: null, passed: 0 };
  const m = avgOf(xs);
  const sd = n > 1 ? Math.sqrt(xs.reduce((s, v) => s + (v - m) ** 2, 0) / (n - 1)) : null;
  const passed = xs.filter((v) => v >= passMark).length;
  return {
    n,
    mean: floor(m),
    mean_exact: m,
    median: floor(quantile(xs, 0.5)),
    q1: floor(quantile(xs, 0.25)),
    q3: floor(quantile(xs, 0.75)),
    highest: floor(xs[n - 1]),
    lowest: floor(xs[0]),
    range: floor(xs[n - 1] - xs[0]),
    sd: dec1(sd),
    pass_rate: pctOf(passed, n),
    passed,
  };
}

function normalizeGender(g) {
  const v = String(g || "").trim().toLowerCase();
  if (v === "m" || v === "male" || v === "boy") return "Male";
  if (v === "f" || v === "female" || v === "girl") return "Female";
  return "Not specified";
}

const normSubject = (s) => String(s || "").replace(/\(\s*optional\s*\)/gi, "").replace(/\s+/g, " ").trim().toLowerCase();
/** Keys subjects by name; a subject sat as several papers is paired in order (1st with 1st…). */
function keyedSubjects(subjects) {
  const seen = new Map();
  return subjects.map((s) => {
    const k = normSubject(s.subject);
    const n = seen.get(k) || 0;
    seen.set(k, n + 1);
    return `${k}#${n}`;
  });
}

/** The ten score bands 0–9 … 90–100 used by every distribution chart. */
function bandsOf(values) {
  const n = values.length;
  const out = [];
  for (let i = 0; i < 10; i += 1) {
    const from = i * 10;
    const to = i === 9 ? 100 : from + 9;
    const count = values.filter((v) => (i === 9 ? v >= 90 : v >= from && v < from + 10)).length;
    out.push({ band: `${from}–${to}`, from, to, count, pct: pctOf(count, n) ?? 0 });
  }
  let below = 0;
  out.forEach((b) => { below += b.count; b.cumulative_pct = pctOf(below, n) ?? 0; });
  let atLeast = n;
  out.forEach((b) => { b.at_least_pct = pctOf(atLeast, n) ?? 0; atLeast -= b.count; });
  return out;
}

/** Overall result labels (best first) and the grade letters of the Grading System. */
function labelsAndGrades(gradingSystem) {
  const labels = extras.overallLabelsOf(gradingSystem);
  const grades = [];
  extras.gradeBandsOf(gradingSystem).forEach((b) => { if (!grades.includes(String(b.grade))) grades.push(String(b.grade)); });
  return { labels, grades };
}

const gradeLetter = (p, gs) => (p == null ? null : String(getGradeForScore(p, gs).grade || "") || null);
const resultFor = (p, gs) => (p == null ? null : getOverallResultForScore(p, gs) || null);

/** Positions with ties (1, 2, 2, 4) over a list of { key, value } (higher first). */
function rankBy(list, valueKey, outKey) {
  const ranked = list.filter((x) => x[valueKey] != null).sort((a, b) => b[valueKey] - a[valueKey]);
  let rank = 0;
  ranked.forEach((x, i) => {
    if (i === 0 || ranked[i - 1][valueKey] !== x[valueKey]) rank = i + 1;
    x[outKey] = rank;
  });
  list.forEach((x) => { if (x[valueKey] == null) x[outKey] = null; });
  return list;
}

/** Who needs support: well below the pass mark, or below it in half their subjects (at least 3). */
function supportRule(passMark) {
  const floorAvg = Math.max(40, passMark - 10);
  return {
    threshold: floorAvg,
    test: (c) => c.average != null && (c.average < floorAvg || (c.sat > 0 && c.failed >= Math.max(3, Math.ceil(c.sat / 2)))),
    reason: (c) => {
      const parts = [];
      if (c.average < floorAvg) parts.push(`average ${c.average}% (below ${floorAvg}%)`);
      if (c.sat > 0 && c.failed >= Math.max(3, Math.ceil(c.sat / 2))) parts.push(`below the pass mark in ${c.failed} of ${c.sat} subjects`);
      return parts.join("; ");
    },
  };
}

function scopeRows(roll, scope) {
  const rows = (roll && roll.rows) || [];
  return scope ? rows.filter((r) => r.class === scope) : rows;
}

/** Per-subject statistics for a set of roll rows. */
function subjectStats(subjects, rows, passMark, gradingSystem, grades) {
  return subjects.map((s, i) => {
    const cells = rows.map((r) => ({ r, m: (r.marks || [])[i] })).filter((x) => x.m && !x.m.not_registered);
    const sat = cells.filter((x) => isSat(x.m));
    const absent = cells.filter((x) => x.m.absent).length;
    const pending = cells.filter((x) => !x.m.absent && x.m.percentage == null && !x.m.optional).length;
    const values = sat.map((x) => Number(x.m.percentage));
    const st = describe(values, passMark);
    const counts = {};
    grades.forEach((g) => { counts[g] = 0; });
    values.forEach((v) => { const g = gradeLetter(v, gradingSystem); if (g != null && g in counts) counts[g] += 1; });
    const ordered = [...sat].sort((a, b) => Number(b.m.percentage) - Number(a.m.percentage));
    const pick = (x) => ({ student_id: x.r.student_id, name: x.r.name, admission_no: x.r.admission_no, class: x.r.class, percentage: floor(x.m.percentage), grade: gradeLetter(x.m.percentage, gradingSystem) });
    // top five, plus anyone tied with the fifth
    const cut = ordered.length > 5 ? Number(ordered[4].m.percentage) : -1;
    const top = ordered.filter((x, j) => j < 5 || Number(x.m.percentage) === cut).map(pick);
    const bottom = ordered.slice(-3).reverse().map(pick);
    const byGender = {};
    ["Male", "Female"].forEach((g) => {
      const list = sat.filter((x) => normalizeGender(x.r.gender) === g).map((x) => Number(x.m.percentage));
      byGender[g] = list.length ? floor(avgOf(list)) : null;
    });
    const byClass = new Map();
    sat.forEach((x) => { if (!x.r.class) return; if (!byClass.has(x.r.class)) byClass.set(x.r.class, []); byClass.get(x.r.class).push(Number(x.m.percentage)); });
    const classMeans = [...byClass.entries()].map(([c, list]) => ({ class: c, mean: floor(avgOf(list)), exact: avgOf(list), n: list.length }))
      .sort((a, b) => b.exact - a.exact);
    return {
      index: i,
      session_id: s.session_id,
      code: s.code || null,
      subject: subjectLabel(s),
      entered: cells.length,
      sat: sat.length,
      absent,
      pending,
      ...st,
      mean_grade: gradeLetter(st.mean, gradingSystem),
      grade_counts: counts,
      above_75: values.filter((v) => v >= 75).length,
      below_pass: values.filter((v) => v < passMark).length,
      male_mean: byGender.Male,
      female_mean: byGender.Female,
      gender_gap: byGender.Male != null && byGender.Female != null ? byGender.Female - byGender.Male : null,
      best_class: classMeans.length > 1 ? classMeans[0].class : null,
      best_class_mean: classMeans.length > 1 ? classMeans[0].mean : null,
      weakest_class: classMeans.length > 1 ? classMeans[classMeans.length - 1].class : null,
      weakest_class_mean: classMeans.length > 1 ? classMeans[classMeans.length - 1].mean : null,
      top,
      bottom,
      status: st.mean == null ? null : st.mean >= 70 ? "Strong" : st.mean >= passMark ? "On track" : st.mean >= passMark - 10 ? "Borderline" : "Weak",
      spread: st.sd == null ? null : st.sd >= 18 ? "Very spread" : st.sd >= 12 ? "Spread" : "Consistent",
    };
  });
}

/** One compact candidate record (scored or not). */
function candidateOf(r, subjects, passMark, gradingSystem) {
  const sat = [];
  let absent = 0;
  let pending = 0;
  const marks = subjects.map((s, i) => {
    const m = (r.marks || [])[i];
    if (!m || m.not_registered) return null;
    if (m.absent) { absent += 1; return "AB"; }
    if (m.percentage == null) { if (!m.optional) pending += 1; return null; }
    sat.push({ i, p: Number(m.percentage) });
    return floor(m.percentage);
  });
  const best = sat.length ? sat.reduce((a, b) => (b.p > a.p ? b : a)) : null;
  const weak = sat.length ? sat.reduce((a, b) => (b.p < a.p ? b : a)) : null;
  const label = (x) => (x ? { code: subjects[x.i].code || null, subject: subjectLabel(subjects[x.i]), percentage: floor(x.p) } : null);
  const failed = r.failed_subjects != null ? Number(r.failed_subjects) : sat.filter((x) => x.p < passMark).length;
  return {
    student_id: r.student_id,
    name: r.name,
    admission_no: r.admission_no || null,
    class: r.class || null,
    gender: normalizeGender(r.gender),
    average: r.average_percentage != null ? floor(r.average_percentage) : null,
    total_obtained: r.total_obtained ?? null,
    total_possible: r.total_possible ?? null,
    overall_position: r.overall_position ?? null,
    class_position: r.class_position ?? null,
    result: r.result || null,
    grade: gradeLetter(r.average_percentage, gradingSystem),
    sat: sat.length,
    absent,
    pending,
    failed,
    marks,
    best: label(best),
    weakest: best && weak && best.i !== weak.i ? label(weak) : null,
  };
}

/* -------------------------------------------------------------------------
   computeInsights
------------------------------------------------------------------------- */
function computeInsights(roll, opts = {}) {
  const gradingSystem = opts.gradingSystem || DEFAULT_GRADING_SYSTEM;
  const passMark = Number.isFinite(Number(opts.passMark)) ? Number(opts.passMark) : (Number(gradingSystem.passMark) || 40);
  const scope = opts.scope || null;
  const subjects = (roll && roll.subjects) || [];
  const allRows = (roll && roll.rows) || [];
  const rows = scopeRows(roll, scope);
  const { labels, grades } = labelsAndGrades(gradingSystem);
  const support = supportRule(passMark);
  const classesAll = [...new Set(allRows.map((r) => r.class).filter(Boolean))].sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }));

  // ---- candidates ----
  const candidates = rows.map((r) => candidateOf(r, subjects, passMark, gradingSystem));
  const scored = candidates.filter((c) => c.average != null);
  const avgs = scored.map((c) => c.average);

  // ---- previous examination (same scope) ----
  const prevRoll = opts.previousRoll || null;
  const prevRows = prevRoll ? scopeRows(prevRoll, scope) : [];
  const prevById = new Map(((prevRoll && prevRoll.rows) || []).map((r) => [r.student_id, r]));
  const prevScopedAvgs = prevRows.filter((r) => r.average_percentage != null).map((r) => Number(r.average_percentage));
  const prevSummary = prevRoll ? describe(prevScopedAvgs, passMark) : null;
  if (prevRoll) {
    candidates.forEach((c) => {
      const p = prevById.get(c.student_id);
      c.prev_average = p && p.average_percentage != null ? floor(p.average_percentage) : null;
      c.change = c.average != null && c.prev_average != null ? c.average - c.prev_average : null;
      c.prev_position = p ? p.overall_position ?? null : null;
      c.movement = c.prev_position != null && c.overall_position != null ? c.prev_position - c.overall_position : null;
      c.prev_result = p ? p.result || null : null;
    });
  }

  // ---- support ----
  candidates.forEach((c) => {
    c.needs_support = support.test(c);
    if (c.needs_support) c.support_reason = support.reason(c);
  });

  // ---- summary ----
  const st = describe(avgs, passMark);
  const topCand = scored.length ? scored.filter((c) => c.average === st.highest) : [];
  const lowCand = scored.length ? scored.filter((c) => c.average === st.lowest) : [];
  const names = (list) => (list.length > 2 ? `${list.slice(0, 2).map((c) => c.name).join(", ")} +${list.length - 2} more` : list.map((c) => c.name).join(", "));
  let entered = 0, satPapers = 0, absentPapers = 0, pendingPapers = 0;
  rows.forEach((r) => (r.marks || []).forEach((m) => {
    if (!m || m.not_registered) return;
    if (m.optional && m.percentage == null && !m.absent) return; // an optional paper not taken is not "missing"
    entered += 1;
    if (isSat(m)) satPapers += 1;
    else if (m.absent) absentPapers += 1;
    else pendingPapers += 1;
  }));
  const summary = {
    registered: candidates.length,
    scored: scored.length,
    not_scored: candidates.length - scored.length,
    classes: scope ? 1 : classesAll.length,
    subjects: subjects.length,
    ...st,
    highest_name: names(topCand),
    lowest_name: names(lowCand),
    mean_grade: gradeLetter(st.mean, gradingSystem),
    mean_result: resultFor(st.mean, gradingSystem),
    above_75: avgs.filter((v) => v >= 75).length,
    below_40: avgs.filter((v) => v < 40).length,
    failed_any: scored.filter((c) => c.failed > 0).length,
    needs_support: candidates.filter((c) => c.needs_support).length,
    papers_entered: entered,
    papers_sat: satPapers,
    papers_absent: absentPapers,
    papers_pending: pendingPapers,
    completion: pctOf(satPapers, entered),
    pass_mark: passMark,
    support_threshold: support.threshold,
    previous: prevSummary && prevSummary.n ? {
      name: opts.previousName || null, n: prevSummary.n, mean: prevSummary.mean, median: prevSummary.median, pass_rate: prevSummary.pass_rate,
      highest: prevSummary.highest, lowest: prevSummary.lowest, sd: prevSummary.sd,
    } : null,
  };
  if (summary.previous) {
    summary.mean_change = st.mean != null ? st.mean - summary.previous.mean : null;
    summary.pass_rate_change = st.pass_rate != null && summary.previous.pass_rate != null ? st.pass_rate - summary.previous.pass_rate : null;
    summary.median_change = st.median != null && summary.previous.median != null ? st.median - summary.previous.median : null;
  }
  delete summary.mean_exact;

  // ---- distributions ----
  const bands = bandsOf(avgs);
  const resultsKnown = new Set(labels);
  scored.forEach((c) => { if (c.result && !resultsKnown.has(c.result)) { labels.push(c.result); resultsKnown.add(c.result); } });
  const results = labels.map((label) => {
    const number = scored.filter((c) => c.result === label).length;
    return { label, number, pct: pctOf(number, scored.length) ?? 0 };
  });
  const gradeDist = grades.map((g) => {
    const number = scored.filter((c) => c.grade === g).length;
    return { grade: g, number, pct: pctOf(number, scored.length) ?? 0 };
  });

  // ---- subjects ----
  const subjectRows = subjectStats(subjects, rows, passMark, gradingSystem, grades);
  subjectRows.forEach((s) => { s._exact = s.mean_exact; });
  rankBy(subjectRows, "_exact", "rank");
  if (prevRoll) {
    const prevSubjects = (prevRoll.subjects) || [];
    const prevStats = subjectStats(prevSubjects, prevRows, passMark, gradingSystem, grades);
    rankBy(prevStats.map((s) => { s._exact = s.mean_exact; return s; }), "_exact", "rank");
    const prevByKey = new Map(keyedSubjects(prevSubjects).map((k, i) => [k, prevStats[i]]));
    keyedSubjects(subjects).forEach((k, i) => {
      const p = prevByKey.get(k);
      const s = subjectRows[i];
      s.prev_mean = p ? p.mean : null;
      s.prev_rank = p ? p.rank : null;
      s.prev_pass_rate = p ? p.pass_rate : null;
      s.change = s.mean != null && s.prev_mean != null ? s.mean - s.prev_mean : null;
    });
  }
  subjectRows.forEach((s) => { delete s._exact; delete s.mean_exact; });

  // ---- classes ----
  const classNames = scope ? [scope] : classesAll;
  const matrix = extras.computeSubjectClassMatrix({ subjects, rows });
  const classRows = classNames.map((cls) => {
    const list = candidates.filter((c) => c.class === cls);
    const sc = list.filter((c) => c.average != null);
    const d = describe(sc.map((c) => c.average), passMark);
    const means = matrix.rows.map((m) => ({ code: m.code, subject: m.subject, mean: m.by_class[cls] })).filter((m) => m.mean != null);
    const bestS = means.length ? means.reduce((a, b) => (b.mean > a.mean ? b : a)) : null;
    const weakS = means.length > 1 ? means.reduce((a, b) => (b.mean < a.mean ? b : a)) : null;
    const top = sc.length ? sc.reduce((a, b) => (b.average > a.average ? b : a)) : null;
    const resultCounts = {};
    labels.forEach((l) => { resultCounts[l] = sc.filter((c) => c.result === l).length; });
    const g = (gender) => { const x = sc.filter((c) => c.gender === gender).map((c) => c.average); return { n: x.length, mean: x.length ? floor(avgOf(x)) : null }; };
    const row = {
      class: cls,
      candidates: list.length,
      ...d,
      mean_grade: gradeLetter(d.mean, gradingSystem),
      mean_result: resultFor(d.mean, gradingSystem),
      above_75: sc.filter((c) => c.average >= 75).length,
      needs_support: list.filter((c) => c.needs_support).length,
      best_subject: bestS ? bestS.subject : null,
      best_subject_mean: bestS ? bestS.mean : null,
      weakest_subject: weakS ? weakS.subject : null,
      weakest_subject_mean: weakS ? weakS.mean : null,
      top_name: top ? top.name : null,
      top_average: top ? top.average : null,
      result_counts: resultCounts,
      male: g("Male"),
      female: g("Female"),
    };
    if (prevRoll) {
      const pl = prevRows.filter((r) => r.class === cls && r.average_percentage != null).map((r) => Number(r.average_percentage));
      row.prev_mean = pl.length ? floor(avgOf(pl)) : null;
      row.change = row.mean != null && row.prev_mean != null ? row.mean - row.prev_mean : null;
    }
    return row;
  });
  classRows.forEach((c) => { c._exact = c.mean_exact; });
  rankBy(classRows, "_exact", "rank");
  classRows.forEach((c) => { delete c._exact; delete c.mean_exact; });

  // ---- gender ----
  const genderNames = ["Male", "Female", "Not specified"].filter((g) => candidates.some((c) => c.gender === g));
  const gender = {
    overall: genderNames.map((g) => {
      const list = candidates.filter((c) => c.gender === g);
      const sc = list.filter((c) => c.average != null);
      const d = describe(sc.map((c) => c.average), passMark);
      const rc = {};
      labels.forEach((l) => { rc[l] = sc.filter((c) => c.result === l).length; });
      delete d.mean_exact;
      return { gender: g, candidates: list.length, ...d, result_counts: rc, top_name: sc.length ? sc.reduce((a, b) => (b.average > a.average ? b : a)).name : null };
    }),
    subjects: subjectRows.map((s) => ({ code: s.code, subject: s.subject, male: s.male_mean, female: s.female_mean, gap: s.gender_gap })),
    classes: classRows.map((c) => ({ class: c.class, male: c.male.mean, female: c.female.mean, male_n: c.male.n, female_n: c.female.n,
      gap: c.male.mean != null && c.female.mean != null ? c.female.mean - c.male.mean : null })),
  };

  // ---- candidate lists ----
  const byAvg = [...scored].sort((a, b) => (b.average - a.average) || ((a.overall_position || 1e9) - (b.overall_position || 1e9)));
  const top = byAvg.slice(0, 10).map((c) => c.student_id);
  const supportList = candidates.filter((c) => c.needs_support).sort((a, b) => a.average - b.average).map((c) => c.student_id);

  // ---- progress against the earlier examination ----
  let progress = null;
  if (prevRoll) {
    const matched = candidates.filter((c) => c.change != null);
    const improved = [...matched].filter((c) => c.change > 0).sort((a, b) => b.change - a.change);
    const dropped = [...matched].filter((c) => c.change < 0).sort((a, b) => a.change - b.change);
    const buckets = [
      { band: "Down 15+", test: (v) => v <= -15 }, { band: "Down 5–14", test: (v) => v > -15 && v <= -5 },
      { band: "Steady (±4)", test: (v) => v > -5 && v < 5 }, { band: "Up 5–14", test: (v) => v >= 5 && v < 15 }, { band: "Up 15+", test: (v) => v >= 15 },
    ].map((b) => ({ band: b.band, count: matched.filter((c) => b.test(c.change)).length }));
    progress = {
      name: opts.previousName || null,
      compared: matched.length,
      improved: improved.length,
      dropped: dropped.length,
      unchanged: matched.filter((c) => c.change === 0).length,
      new_candidates: scored.length - matched.length,
      average_change: matched.length ? floor(avgOf(matched.map((c) => c.change))) : null,
      most_improved: improved.slice(0, 10).map((c) => c.student_id),
      biggest_drops: dropped.slice(0, 10).map((c) => c.student_id),
      change_bands: buckets,
      result_moves: (() => {
        const order = new Map(labels.map((l, i) => [l, i]));
        let up = 0, down = 0, same = 0;
        matched.forEach((c) => {
          if (!c.prev_result || !c.result || !order.has(c.prev_result) || !order.has(c.result)) return;
          const d = order.get(c.prev_result) - order.get(c.result);
          if (d > 0) up += 1; else if (d < 0) down += 1; else same += 1;
        });
        return { up, down, same };
      })(),
    };
  }

  // ---- per-candidate detail (individual analysis) ----
  if (opts.detail) {
    // subject positions are examination-wide (all classes), like the merit list
    const subjectRank = subjects.map((s, i) => {
      const list = allRows.map((r) => ({ id: r.student_id, m: (r.marks || [])[i] })).filter((x) => isSat(x.m))
        .map((x) => ({ id: x.id, v: Number(x.m.percentage) }));
      rankBy(list, "v", "pos");
      return { n: list.length, pos: new Map(list.map((x) => [x.id, x.pos])) };
    });
    const fullMatrix = extras.computeSubjectClassMatrix({ subjects, rows: allRows });
    const examMeans = subjects.map((s, i) => {
      const list = allRows.map((r) => (r.marks || [])[i]).filter(isSat).map((m) => Number(m.percentage));
      return list.length ? floor(avgOf(list)) : null;
    });
    const classSizes = new Map();
    allRows.forEach((r) => { if (r.class && r.average_percentage != null) classSizes.set(r.class, (classSizes.get(r.class) || 0) + 1); });
    const examSize = allRows.filter((r) => r.average_percentage != null).length;
    candidates.forEach((c) => {
      c.class_size = c.class ? classSizes.get(c.class) || null : null;
      c.exam_size = examSize;
      c.detail = subjects.map((s, i) => {
        const v = c.marks[i];
        if (v == null) return null;
        const classMean = c.class ? fullMatrix.rows[i].by_class[c.class] ?? null : null;
        return {
          code: s.code || null,
          subject: subjectLabel(s),
          percentage: v === "AB" ? null : v,
          absent: v === "AB",
          grade: v === "AB" ? null : gradeLetter(v, gradingSystem),
          class_mean: classMean,
          exam_mean: examMeans[i],
          vs_class: v !== "AB" && classMean != null ? v - classMean : null,
          position: v === "AB" ? null : subjectRank[i].pos.get(c.student_id) ?? null,
          of: subjectRank[i].n,
        };
      });
    });
  }

  const findings = keyFindings({ summary, subjects: subjectRows, classes: scope ? [] : classRows, gender, candidates, byAvg, progress, passMark, scope });

  return {
    scope,
    classes_available: classesAll,
    pass_mark: passMark,
    grading: { system_name: gradingSystem.systemName || null, labels, grades, pass_mark: passMark },
    subjects_key: subjects.map((s) => ({ code: s.code || null, subject: subjectLabel(s) })),
    summary,
    bands,
    results,
    grade_distribution: gradeDist,
    subjects: subjectRows,
    classes: classRows,
    matrix: scope ? null : matrix,
    gender,
    candidates,
    top,
    support: supportList,
    progress,
    findings,
  };
}

/** Plain-language key findings, most important first. */
function keyFindings({ summary: s, subjects, classes, gender, candidates, byAvg, progress, passMark, scope }) {
  const out = [];
  if (!s.scored) {
    out.push(s.registered ? `${s.registered} candidates are registered${scope ? ` in ${scope}` : ""}, but nobody has a mark yet.` : "No candidates are registered for this examination yet.");
    return out;
  }
  const word = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  let meanLine = `The mean is ${s.mean}%${s.mean_grade ? ` (grade ${s.mean_grade})` : ""} across ${word(s.scored, "candidate", "candidates")}${scope ? ` in ${scope}` : ""}`;
  if (s.previous && s.mean_change != null) meanLine += s.mean_change === 0 ? `, the same as ${s.previous.name || "the earlier examination"}` : `, ${s.mean_change > 0 ? "up" : "down"} ${Math.abs(s.mean_change)} points on ${s.previous.name || "the earlier examination"}`;
  out.push(`${meanLine}.`);
  out.push(`${s.pass_rate}% reached the pass mark of ${passMark}% (${s.passed} of ${s.scored}); half the candidates scored between ${s.q1}% and ${s.q3}%.`);
  const ranked = subjects.filter((x) => x.mean != null).sort((a, b) => a.rank - b.rank);
  if (ranked.length > 1) {
    const b = ranked[0];
    const w = ranked[ranked.length - 1];
    out.push(`Best subject: ${b.subject} (mean ${b.mean}%). Weakest: ${w.subject} (mean ${w.mean}%), ${b.mean - w.mean} points lower.`);
    const below = ranked.filter((x) => x.mean < passMark);
    if (below.length) out.push(`${word(below.length, "subject has", "subjects have")} a mean below the pass mark: ${below.map((x) => `${x.subject} (${x.mean}%)`).join(", ")}.`);
    const spread = [...ranked].filter((x) => x.sd != null).sort((a, c) => c.sd - a.sd)[0];
    if (spread && spread.sd >= 15) out.push(`${spread.subject} has the widest spread of marks (SD ${spread.sd}): some candidates are far ahead of others.`);
  }
  const cls = classes.filter((c) => c.mean != null);
  if (cls.length > 1) {
    const sorted = [...cls].sort((a, b) => a.rank - b.rank);
    const f = sorted[0];
    const l = sorted[sorted.length - 1];
    out.push(`Top class: ${f.class} (mean ${f.mean}%). Lowest: ${l.class} (mean ${l.mean}%), a gap of ${f.mean - l.mean} points.`);
  }
  const m = gender.overall.find((g) => g.gender === "Male");
  const fe = gender.overall.find((g) => g.gender === "Female");
  if (m && fe && m.mean != null && fe.mean != null) {
    const gap = fe.mean - m.mean;
    out.push(gap === 0 ? `Girls and boys have the same mean (${fe.mean}%).` : `${gap > 0 ? "Girls" : "Boys"} lead by ${Math.abs(gap)} points (girls ${fe.mean}%, boys ${m.mean}%).`);
    const big = gender.subjects.filter((x) => x.gap != null).sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap))[0];
    if (big && Math.abs(big.gap) >= 8) out.push(`The biggest gender gap is in ${big.subject}: ${big.gap > 0 ? "girls" : "boys"} ahead by ${Math.abs(big.gap)} points.`);
  }
  if (byAvg.length) {
    const t = byAvg[0];
    out.push(`Top candidate: ${t.name}${t.class && !scope ? ` (${t.class})` : ""} with an average of ${t.average}%${t.grade ? `, grade ${t.grade}` : ""}.`);
  }
  if (progress && progress.compared) {
    const best = candidates.find((c) => c.student_id === progress.most_improved[0]);
    out.push(`${progress.improved} of ${progress.compared} candidates improved on ${progress.name || "the earlier examination"}${best ? `; the most improved is ${best.name} (+${best.change} points)` : ""}.`);
  }
  if (s.needs_support) out.push(`${word(s.needs_support, "candidate needs", "candidates need")} support (average below ${s.support_threshold}% or below the pass mark in half their subjects).`);
  else out.push("No candidate is flagged as needing urgent support.");
  if (s.papers_absent || s.papers_pending) out.push(`${word(s.papers_absent, "paper was", "papers were")} missed (absent, counted as 0) and ${word(s.papers_pending, "mark is", "marks are")} still to come.`);
  return out;
}

module.exports = { computeInsights, describe, bandsOf, normalizeGender, supportRule, quantile };
