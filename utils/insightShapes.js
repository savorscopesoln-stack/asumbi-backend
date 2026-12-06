/* =========================================================================
   ANALYSIS REPORT SHAPES (update 26)
   PDF + Excel layouts for the new main-examination analysis reports. Each
   takes the JSON of GET /main-exams/:id/reports/<key> (the examination
   insights, utils/examInsights.js) and returns
   { title, subtitle, meta, landscape?, excelSheets, pdfSections } for the
   shared builders in utils/reportExport.js. Every shape must also render an
   EMPTY response (a new examination with no marks) without throwing.

     analysis            Examination Analysis: the board report, charts first
     class-analysis      Class Analysis: classes compared, then one page per class
     subject-top         Top Candidates per Subject
     needs-support       Candidates Needing Support
     score-distribution  Score Distribution and Spread
     individual-analysis Individual Candidate Analysis: one page per candidate
========================================================================= */

const pctTxt = (v) => (v == null ? "—" : `${v}%`);
const signed = (n) => (n == null ? "—" : n > 0 ? `+${n}` : String(n));
const dash = (v) => (v == null || v === "" ? "—" : v);
const scopeOf = (d) => d.scope || "All classes";
const prevName = (d) => (d.previous_examination && d.previous_examination.name) || (d.progress && d.progress.name) || null;
const byId = (d) => new Map((d.candidates || []).map((c) => [c.student_id, c]));
const subjName = (s) => `${s.code ? `${s.code} ` : ""}${s.subject}`;
const NONE = "No candidates have been scored yet.";

function baseMeta(d) {
  const meta = [["Scope", scopeOf(d)]];
  if (prevName(d)) meta.push(["Compared with", prevName(d)]);
  if (d.summary && d.summary.scored) meta.push(["Candidates", d.summary.scored]);
  return meta;
}

/** The headline figure cards shared by the analysis reports. */
function headlineStats(d) {
  const s = d.summary || {};
  const prev = s.previous;
  return [
    { label: "Candidates", value: s.scored ?? 0, sub: s.registered && s.registered !== s.scored ? `${s.registered} registered` : null },
    { label: "Mean", value: pctTxt(s.mean), sub: [s.mean_grade ? `Grade ${s.mean_grade}` : null, prev && s.mean_change != null ? `${signed(s.mean_change)} on before` : null].filter(Boolean).join(" · ") || null },
    { label: "Median", value: pctTxt(s.median), sub: s.q1 != null ? `Middle half ${s.q1}–${s.q3}%` : null },
    { label: "Pass rate", value: pctTxt(s.pass_rate), sub: s.scored ? `${s.passed} of ${s.scored} at ${s.pass_mark}%+` : null },
    { label: "Highest", value: pctTxt(s.highest), sub: s.highest_name || null },
    { label: "Lowest", value: pctTxt(s.lowest), sub: s.range != null ? `Range ${s.range} points` : null },
    { label: "Spread (SD)", value: s.sd ?? "—", sub: s.sd == null ? null : s.sd >= 15 ? "Widely spread" : s.sd >= 8 ? "Moderate" : "Close together" },
    { label: "75% and above", value: s.above_75 ?? 0, sub: s.below_40 != null ? `${s.below_40} below 40%` : null },
    { label: "Papers sat", value: pctTxt(s.completion), sub: s.papers_entered ? `${s.papers_absent} absent · ${s.papers_pending} pending` : null },
    { label: "Need support", value: s.needs_support ?? 0, sub: s.support_threshold != null ? `Below ${s.support_threshold}% or half failed` : null },
  ];
}

const bandBars = (d) => {
  const bands = d.bands || [];
  const max = Math.max(1, ...bands.map((b) => b.count));
  return { items: bands.map((b) => ({ label: `${b.band}%`, value: b.count, sub: `(${b.pct}%)` })), max, unit: "" };
};

const subjectCols = (withChange) => [
  { header: "Rank", key: "rank", width: 6 },
  { header: "Code", key: "code", width: 8 },
  { header: "Subject", key: "subject", width: 24 },
  { header: "Sat", key: "sat", width: 6 },
  { header: "Absent", key: "absent", width: 7 },
  { header: "Mean (%)", key: "mean", width: 9, percent: true },
  { header: "Grade", key: "mean_grade", width: 7 },
  { header: "Median (%)", key: "median", width: 9, percent: true },
  { header: "SD", key: "sd", width: 6 },
  { header: "Highest (%)", key: "highest", width: 9, percent: true },
  { header: "Lowest (%)", key: "lowest", width: 9, percent: true },
  { header: "Pass rate (%)", key: "pass_rate", width: 10, percent: true },
  ...(withChange ? [{ header: "Change", key: "change_txt", width: 8 }] : []),
  { header: "Status", key: "status", width: 11 },
  { header: "Top candidate", key: "top_txt", width: 26 },
];
const subjectRowsOf = (d) => [...(d.subjects || [])]
  .sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9))
  .map((s) => ({
    ...s, code: s.code || "—", rank: s.rank ?? "—", mean_grade: dash(s.mean_grade), sd: dash(s.sd), status: dash(s.status),
    change_txt: signed(s.change), top_txt: s.top && s.top[0] ? `${s.top[0].name} (${s.top[0].percentage}%)` : "—",
  }));

const classCols = (withChange) => [
  { header: "Rank", key: "rank", width: 6 },
  { header: "Class", key: "class", width: 16 },
  { header: "Candidates", key: "n", width: 10 },
  { header: "Mean (%)", key: "mean", width: 9, percent: true },
  { header: "Grade", key: "mean_grade", width: 7 },
  { header: "Median (%)", key: "median", width: 9, percent: true },
  { header: "Highest (%)", key: "highest", width: 9, percent: true },
  { header: "Lowest (%)", key: "lowest", width: 9, percent: true },
  { header: "Pass rate (%)", key: "pass_rate", width: 10, percent: true },
  { header: "75%+", key: "above_75", width: 6 },
  { header: "Support", key: "needs_support", width: 8 },
  ...(withChange ? [{ header: "Change", key: "change_txt", width: 8 }] : []),
  { header: "Best subject", key: "best_txt", width: 22 },
  { header: "Weakest subject", key: "weak_txt", width: 22 },
];
const classRowsOf = (d) => [...(d.classes || [])]
  .sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9))
  .map((c) => ({
    ...c, rank: c.rank ?? "—", mean_grade: dash(c.mean_grade), change_txt: signed(c.change),
    best_txt: c.best_subject ? `${c.best_subject} (${c.best_subject_mean}%)` : "—",
    weak_txt: c.weakest_subject ? `${c.weakest_subject} (${c.weakest_subject_mean}%)` : "—",
  }));

const candCols = [
  { header: "Position", key: "overall_position", width: 8 },
  { header: "Adm No", key: "admission_no", width: 11 },
  { header: "Name", key: "name", width: 26 },
  { header: "Class", key: "class", width: 14 },
  { header: "Average (%)", key: "average", width: 10, percent: true },
  { header: "Grade", key: "grade", width: 7 },
  { header: "Result", key: "result", width: 14 },
];
const candRow = (c) => ({ ...c, overall_position: c.overall_position ?? "—", admission_no: dash(c.admission_no), class: dash(c.class), grade: dash(c.grade), result: dash(c.result) });

const resultCols = [
  { header: "Result", key: "label", width: 18 },
  { header: "Candidates", key: "number", width: 11 },
  { header: "% of candidates", key: "pct", width: 13, percent: true },
];

/** The 3 lowest marks of a candidate: "MAT 21%, CHE 30%, PHY 33%". */
function weakestOf(c, key) {
  const list = (c.marks || []).map((v, i) => ({ v, s: key[i] || {} })).filter((x) => typeof x.v === "number").sort((a, b) => a.v - b.v).slice(0, 3);
  const ab = (c.marks || []).map((v, i) => (v === "AB" ? key[i] : null)).filter(Boolean);
  const txt = list.map((x) => `${x.s.code || x.s.subject} ${x.v}%`);
  if (ab.length) txt.push(`AB: ${ab.map((s) => s.code || s.subject).join(", ")}`);
  return txt.join(", ") || "—";
}

const supportCols = [
  { header: "Position", key: "overall_position", width: 8 },
  { header: "Adm No", key: "admission_no", width: 11 },
  { header: "Name", key: "name", width: 24 },
  { header: "Class", key: "class", width: 13 },
  { header: "Gender", key: "gender_txt", width: 8 },
  { header: "Average (%)", key: "average", width: 10, percent: true },
  { header: "Grade", key: "grade", width: 7 },
  { header: "Below pass", key: "failed_txt", width: 10 },
  { header: "Weakest marks", key: "weakest_txt", width: 30 },
  { header: "Why", key: "support_reason", width: 34 },
];
const supportRow = (c, key) => ({
  ...candRow(c), gender_txt: c.gender === "Not specified" ? "—" : c.gender, failed_txt: `${c.failed} of ${c.sat}`,
  weakest_txt: weakestOf(c, key), support_reason: dash(c.support_reason),
});

/* ------------------------------------------------------------------ 1. Examination analysis */
function analysis(d) {
  const s = d.summary || {};
  const cand = byId(d);
  const key = d.subjects_key || [];
  const withChange = !!prevName(d);
  const findings = (d.findings || []).map((f, i) => `${i + 1}. ${f}`).join("\n");
  const subjRows = subjectRowsOf(d);
  const clsRows = d.scope ? [] : classRowsOf(d);
  const top = (d.top || []).map((id) => cand.get(id)).filter(Boolean);
  const support = (d.support || []).map((id) => cand.get(id)).filter(Boolean);
  const results = (d.results || []).filter((r) => r.number > 0 || (d.results || []).length <= 8);
  const gOverall = ((d.gender && d.gender.overall) || []).map((g) => ({ ...g, top_name: dash(g.top_name) }));
  const gSubjects = ((d.gender && d.gender.subjects) || []).filter((x) => x.male != null || x.female != null)
    .map((x) => ({ ...x, code: x.code || "—", gap_txt: x.gap == null ? "—" : x.gap === 0 ? "0" : `${x.gap > 0 ? "Girls" : "Boys"} +${Math.abs(x.gap)}` }));
  const genderCols = [
    { header: "Gender", key: "gender", width: 14 }, { header: "Candidates", key: "n", width: 10 },
    { header: "Mean (%)", key: "mean", width: 9, percent: true }, { header: "Median (%)", key: "median", width: 9, percent: true },
    { header: "Highest (%)", key: "highest", width: 9, percent: true }, { header: "Pass rate (%)", key: "pass_rate", width: 10, percent: true },
    { header: "Top candidate", key: "top_name", width: 26 },
  ];
  const gSubCols = [
    { header: "Code", key: "code", width: 8 }, { header: "Subject", key: "subject", width: 24 },
    { header: "Boys (%)", key: "male", width: 9, percent: true }, { header: "Girls (%)", key: "female", width: 9, percent: true },
    { header: "Gap", key: "gap_txt", width: 12 },
  ];
  const pr = d.progress;
  const improvedRows = pr ? (pr.most_improved || []).map((id) => cand.get(id)).filter(Boolean).map((c) => ({ ...candRow(c), prev: c.prev_average, change_txt: signed(c.change) })) : [];
  const droppedRows = pr ? (pr.biggest_drops || []).map((id) => cand.get(id)).filter(Boolean).map((c) => ({ ...candRow(c), prev: c.prev_average, change_txt: signed(c.change) })) : [];
  const progCols = [
    { header: "Adm No", key: "admission_no", width: 11 }, { header: "Name", key: "name", width: 26 }, { header: "Class", key: "class", width: 14 },
    { header: "Before (%)", key: "prev", width: 9, percent: true }, { header: "Now (%)", key: "average", width: 9, percent: true }, { header: "Change", key: "change_txt", width: 8 },
  ];
  const completion = (d.subjects || []).filter((x) => x.absent || x.pending).map((x) => ({ code: x.code || "—", subject: x.subject, entered: x.entered, sat: x.sat, absent: x.absent, pending: x.pending }));
  const compCols = [
    { header: "Code", key: "code", width: 8 }, { header: "Subject", key: "subject", width: 26 }, { header: "Entered", key: "entered", width: 9 },
    { header: "Sat", key: "sat", width: 7 }, { header: "Absent", key: "absent", width: 8 }, { header: "No mark yet", key: "pending", width: 11 },
  ];
  const statsRows = headlineStats(d).map((x) => ({ label: x.label, value: x.value, note: x.sub || "" }));

  const pdfSections = [
    { heading: "At a glance", aside: scopeOf(d), stats: headlineStats(d), statsPerRow: 5 },
    { heading: "Key findings", text: findings || NONE },
  ];
  if (s.scored) {
    pdfSections.push({ heading: "Score distribution", aside: "Candidates in each band of average", bars: bandBars(d) });
    pdfSections.push({ heading: "Overall results", columns: resultCols, rows: results,
      bars: { items: results.filter((r) => r.number > 0).map((r) => ({ label: r.label, value: r.number, sub: `(${r.pct}%)` })), max: Math.max(1, ...results.map((r) => r.number)), unit: "" } });
    pdfSections.push({ heading: "Subjects ranked by mean", aside: `Pass mark ${s.pass_mark}%`, pageBreakBefore: true,
      bars: { items: subjRows.filter((x) => x.mean != null).map((x) => ({ label: subjName(x), value: x.mean, sub: x.mean_grade !== "—" ? x.mean_grade : "" })), max: 100, unit: "%", mark: s.pass_mark } });
    pdfSections.push({ heading: "Subject performance", columns: subjectCols(withChange), rows: subjRows });
    if (clsRows.length > 1) {
      pdfSections.push({ heading: "Classes ranked by mean", pageBreakBefore: true,
        bars: { items: clsRows.filter((c) => c.mean != null).map((c) => ({ label: c.class, value: c.mean, sub: c.mean_grade !== "—" ? c.mean_grade : "" })), max: 100, unit: "%", mark: s.pass_mark } });
      pdfSections.push({ heading: "Class performance", columns: classCols(withChange), rows: clsRows });
    }
    if (gOverall.length) pdfSections.push({ heading: "Boys and girls", columns: genderCols, rows: gOverall, pageBreakBefore: clsRows.length <= 1 });
    if (gSubjects.length && gOverall.some((g) => g.gender === "Male") && gOverall.some((g) => g.gender === "Female")) pdfSections.push({ heading: "Boys and girls by subject", columns: gSubCols, rows: gSubjects });
    if (top.length) {
      pdfSections.push({ heading: "Top candidates", aside: "Highest averages", pageBreakBefore: true, podium: top.slice(0, 3).map((c) => ({ name: c.name, value: `${c.average}%`, sub: c.class || "" })) });
      pdfSections.push({ columns: candCols, rows: top.map(candRow) });
    }
    if (pr && pr.compared) {
      pdfSections.push({ heading: `Progress against ${prevName(d)}`, stats: [
        { label: "Compared", value: pr.compared, sub: pr.new_candidates ? `${pr.new_candidates} new` : null },
        { label: "Improved", value: pr.improved }, { label: "Dropped", value: pr.dropped, sub: pr.unchanged ? `${pr.unchanged} unchanged` : null },
        { label: "Average change", value: pr.average_change != null ? `${signed(pr.average_change)} points` : "—" },
        { label: "Result moved up", value: (pr.result_moves && pr.result_moves.up) || 0, sub: pr.result_moves ? `${pr.result_moves.down} moved down` : null },
      ], statsPerRow: 5 });
      if (improvedRows.length) pdfSections.push({ heading: "Most improved", columns: progCols, rows: improvedRows });
      if (droppedRows.length) pdfSections.push({ heading: "Biggest drops", columns: progCols, rows: droppedRows });
    }
    pdfSections.push(support.length
      ? { heading: "Candidates needing support", aside: support.length > 25 ? `The 25 lowest of ${support.length}; the full list is the Candidates Needing Support report` : `${support.length} candidate${support.length === 1 ? "" : "s"}`,
        columns: supportCols, rows: support.slice(0, 25).map((c) => supportRow(c, key)), pageBreakBefore: !(pr && pr.compared) }
      : { heading: "Candidates needing support", text: "No candidate is flagged as needing urgent support." });
    if (completion.length) pdfSections.push({ heading: "Papers not sat or not yet marked", columns: compCols, rows: completion });
  }

  return {
    title: "Examination Analysis",
    subtitle: `${scopeOf(d)}${prevName(d) ? ` · compared with ${prevName(d)}` : ""}`,
    meta: baseMeta(d),
    excelSheets: [
      { name: "At a glance", title: `At a glance — ${scopeOf(d)}`, columns: [{ header: "Figure", key: "label", width: 22 }, { header: "Value", key: "value", width: 14 }, { header: "Note", key: "note", width: 34 }], rows: statsRows },
      { name: "Key findings", title: "Key findings", columns: [{ header: "#", key: "n", width: 5 }, { header: "Finding", key: "f", width: 110 }], rows: (d.findings || []).map((f, i) => ({ n: i + 1, f })), note: !(d.findings || []).length ? NONE : null },
      { name: "Score bands", title: "Score distribution", columns: [{ header: "Band", key: "band", width: 10 }, { header: "Candidates", key: "count", width: 11 }, { header: "% of candidates", key: "pct", width: 13, percent: true }, { header: "At or below (%)", key: "cumulative_pct", width: 13, percent: true }], rows: d.bands || [] },
      { name: "Results", title: "Overall results", columns: resultCols, rows: d.results || [] },
      { name: "Subjects", title: "Subject performance", columns: subjectCols(withChange), rows: subjRows, note: !subjRows.length ? "No subjects with an attached assessment yet." : null },
      { name: "Classes", title: "Class performance", columns: classCols(withChange), rows: classRowsOf(d), note: !(d.classes || []).length ? NONE : null },
      { name: "Gender", title: "Boys and girls", columns: genderCols, rows: gOverall, note: !gOverall.length ? NONE : null },
      { name: "Gender by subject", title: "Boys and girls by subject", columns: gSubCols, rows: gSubjects, note: !gSubjects.length ? NONE : null },
      { name: "Top candidates", title: "Top candidates", columns: candCols, rows: top.map(candRow), note: !top.length ? NONE : null },
      ...(pr ? [
        { name: "Most improved", title: `Most improved — against ${prevName(d)}`, columns: progCols, rows: improvedRows, note: !improvedRows.length ? "No candidate improved." : null },
        { name: "Biggest drops", title: `Biggest drops — against ${prevName(d)}`, columns: progCols, rows: droppedRows, note: !droppedRows.length ? "No candidate dropped." : null },
      ] : []),
      { name: "Needs support", title: "Candidates needing support", columns: supportCols, rows: support.map((c) => supportRow(c, key)), note: !support.length ? "No candidate is flagged as needing urgent support." : null },
      { name: "Not sat or marked", title: "Papers not sat or not yet marked", columns: compCols, rows: completion, note: !completion.length ? "Every registered paper has a mark." : null },
    ],
    pdfSections,
  };
}

/* ------------------------------------------------------------------ 2. Class analysis */
function classAnalysis(d) {
  const s = d.summary || {};
  const cand = [...(d.candidates || [])];
  const key = d.subjects_key || [];
  const clsRows = classRowsOf(d);
  const withChange = !!prevName(d);
  const pdfSections = [];
  if (!d.scope && clsRows.length > 1) {
    pdfSections.push({ heading: "Classes compared", aside: `Pass mark ${s.pass_mark}%`,
      bars: { items: clsRows.filter((c) => c.mean != null).map((c) => ({ label: c.class, value: c.mean, sub: c.mean_grade !== "—" ? c.mean_grade : "" })), max: 100, unit: "%", mark: s.pass_mark } });
    pdfSections.push({ columns: classCols(withChange), rows: clsRows });
  }
  const subjCols = [
    { header: "Code", key: "code", width: 8 }, { header: "Subject", key: "subject", width: 26 },
    { header: "Class mean (%)", key: "cm", width: 12, percent: true },
    { header: "Examination mean (%)", key: "em", width: 14, percent: true }, { header: "Difference", key: "diff_txt", width: 10 },
  ];
  const matrix = d.matrix;
  const subjectMeansFor = (cls) => (matrix && matrix.rows
    ? matrix.rows.map((m) => ({ code: m.code || "—", subject: m.subject, cm: m.by_class[cls] ?? null, em: m.overall }))
    : (d.subjects || []).map((x) => ({ code: x.code || "—", subject: x.subject, cm: x.mean, em: null })))
    .filter((x) => x.cm != null)
    .map((x) => ({ ...x, diff_txt: x.em != null ? signed(x.cm - x.em) : "—" }));
  const excelClassSubjects = [];
  const excelTop = [];
  clsRows.forEach((c, idx) => {
    const list = cand.filter((x) => x.class === c.class);
    const scored = list.filter((x) => x.average != null).sort((a, b) => (b.average - a.average) || ((a.class_position || 1e9) - (b.class_position || 1e9)));
    const means = subjectMeansFor(c.class);
    means.forEach((m) => excelClassSubjects.push({ class: c.class, ...m }));
    const top5 = scored.slice(0, 5).map((x) => ({ ...candRow(x), class_position: x.class_position ?? "—" }));
    top5.forEach((t) => excelTop.push(t));
    const sup = list.filter((x) => x.needs_support).sort((a, b) => a.average - b.average);
    pdfSections.push({ heading: c.class, aside: `${c.n || 0} candidates · rank ${c.rank}`, pageBreakBefore: pdfSections.length > 0 || idx > 0, stats: [
      { label: "Mean", value: pctTxt(c.mean), sub: [c.mean_grade !== "—" ? `Grade ${c.mean_grade}` : null, c.change != null ? `${signed(c.change)} on before` : null].filter(Boolean).join(" · ") || null },
      { label: "Median", value: pctTxt(c.median), sub: c.q1 != null ? `Middle half ${c.q1}–${c.q3}%` : null },
      { label: "Pass rate", value: pctTxt(c.pass_rate), sub: c.n ? `${c.passed} of ${c.n}` : null },
      { label: "Highest", value: pctTxt(c.highest), sub: c.top_name || null },
      { label: "Lowest", value: pctTxt(c.lowest), sub: c.sd != null ? `SD ${c.sd}` : null },
      { label: "Need support", value: c.needs_support ?? 0, sub: `${c.above_75 ?? 0} at 75%+` },
    ], statsPerRow: 6 });
    if (means.length) {
      pdfSections.push({ heading: "Subject means", aside: "Bar = class mean; vertical line = pass mark",
        bars: { items: means.map((m) => ({ label: subjName(m), value: m.cm, sub: m.em != null ? `exam ${m.em}%` : "" })), max: 100, unit: "%", mark: s.pass_mark } });
      pdfSections.push({ columns: subjCols, rows: means });
    }
    if (top5.length) pdfSections.push({ heading: "Top five in the class", columns: [{ header: "Class position", key: "class_position", width: 9 }, ...candCols.filter((x) => x.key !== "class")], rows: top5 });
    pdfSections.push(sup.length
      ? { heading: "Needing support", columns: supportCols.filter((x) => x.key !== "class"), rows: sup.map((x) => supportRow(x, key)) }
      : { heading: "Needing support", text: "No candidate in this class is flagged as needing urgent support." });
  });
  if (!pdfSections.length) pdfSections.push({ heading: "Classes", text: NONE });
  return {
    title: "Class Analysis",
    subtitle: `${scopeOf(d)}${prevName(d) ? ` · compared with ${prevName(d)}` : ""}`,
    meta: baseMeta(d),
    excelSheets: [
      { name: "Classes", title: "Classes compared", columns: classCols(withChange), rows: clsRows, note: !clsRows.length ? NONE : null },
      { name: "Subject means by class", title: "Subject means by class", columns: [{ header: "Class", key: "class", width: 14 }, ...subjCols], rows: excelClassSubjects, note: !excelClassSubjects.length ? NONE : null },
      { name: "Top five per class", title: "Top five in each class", columns: [{ header: "Class position", key: "class_position", width: 9 }, ...candCols], rows: excelTop, note: !excelTop.length ? NONE : null },
    ],
    pdfSections,
  };
}

/* ------------------------------------------------------------------ 3. Top candidates per subject */
function subjectTop(d) {
  const subjects = [...(d.subjects || [])].sort((a, b) => String(a.code || "~").localeCompare(String(b.code || "~"), undefined, { numeric: true }));
  const cols = [
    { header: "Position", key: "position", width: 8 }, { header: "Adm No", key: "admission_no", width: 11 },
    { header: "Name", key: "name", width: 26 }, { header: "Class", key: "class", width: 14 },
    { header: "Mark (%)", key: "percentage", width: 9, percent: true }, { header: "Grade", key: "grade", width: 7 },
  ];
  const rank = (list) => { let r = 0; return list.map((x, i) => { if (!i || list[i - 1].percentage !== x.percentage) r = i + 1; return { ...x, position: r, admission_no: dash(x.admission_no), class: dash(x.class), grade: dash(x.grade) }; }); };
  const all = [];
  const pdfSections = [];
  subjects.forEach((s) => {
    const rows = rank(s.top || []);
    rows.forEach((r) => all.push({ code: s.code || "—", subject: s.subject, ...r }));
    if (rows.length) pdfSections.push({ heading: subjName(s), aside: `Mean ${pctTxt(s.mean)} · ${s.sat} sat · pass rate ${pctTxt(s.pass_rate)}`, columns: cols, rows });
  });
  if (!pdfSections.length) pdfSections.push({ heading: "Subjects", text: NONE });
  return {
    title: "Top Candidates per Subject",
    subtitle: `${scopeOf(d)} · the five highest marks in every subject (ties included)`,
    meta: baseMeta(d),
    excelSheets: [{ name: "Top per subject", title: "Top candidates per subject", columns: [{ header: "Code", key: "code", width: 8 }, { header: "Subject", key: "subject", width: 24 }, ...cols], rows: all, note: !all.length ? NONE : null }],
    pdfSections,
  };
}

/* ------------------------------------------------------------------ 4. Candidates needing support */
function needsSupport(d) {
  const s = d.summary || {};
  const key = d.subjects_key || [];
  const cand = byId(d);
  const list = (d.support || []).map((id) => cand.get(id)).filter(Boolean);
  const rows = list.map((c) => supportRow(c, key));
  const classes = [...new Set(list.map((c) => c.class || "No class"))].sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }));
  const pdfSections = [{ stats: [
    { label: "Need support", value: list.length, sub: s.scored ? `of ${s.scored} candidates` : null },
    { label: "Rule", value: `< ${s.support_threshold ?? 40}%`, sub: "or below pass in half their subjects" },
    { label: "Below 40%", value: s.below_40 ?? 0 },
    { label: "Failed a subject", value: s.failed_any ?? 0, sub: s.pass_mark != null ? `below ${s.pass_mark}%` : null },
  ], statsPerRow: 4 }];
  if (!list.length) pdfSections.push({ heading: "Candidates", text: s.scored ? "No candidate is flagged as needing urgent support." : NONE });
  classes.forEach((cls) => {
    const r = rows.filter((x) => (x.class === "—" ? "No class" : x.class) === cls);
    pdfSections.push({ heading: cls, aside: `${r.length} candidate${r.length === 1 ? "" : "s"}`, columns: supportCols.filter((c) => c.key !== "class"), rows: r });
  });
  return {
    title: "Candidates Needing Support",
    subtitle: `${scopeOf(d)} · average below ${s.support_threshold ?? 40}% or below the pass mark in half their subjects (at least 3)`,
    meta: baseMeta(d),
    excelSheets: [{ name: "Needs support", title: "Candidates needing support", columns: supportCols, rows, note: !rows.length ? "No candidate is flagged as needing urgent support." : null }],
    pdfSections,
  };
}

/* ------------------------------------------------------------------ 5. Score distribution and spread */
function scoreDistribution(d) {
  const s = d.summary || {};
  const bandCols = [
    { header: "Band", key: "band", width: 10 }, { header: "Candidates", key: "count", width: 11 },
    { header: "% of candidates", key: "pct", width: 13, percent: true }, { header: "At or below (%)", key: "cumulative_pct", width: 13, percent: true },
    { header: "At least band start (%)", key: "at_least_pct", width: 16, percent: true },
  ];
  const spreadCols = [
    { header: "Code", key: "code", width: 8 }, { header: "Subject", key: "subject", width: 24 }, { header: "Sat", key: "n", width: 6 },
    { header: "Lowest (%)", key: "lowest", width: 9, percent: true }, { header: "Lower quartile (%)", key: "q1", width: 12, percent: true },
    { header: "Median (%)", key: "median", width: 9, percent: true }, { header: "Upper quartile (%)", key: "q3", width: 12, percent: true },
    { header: "Highest (%)", key: "highest", width: 9, percent: true }, { header: "Range", key: "range", width: 7 }, { header: "SD", key: "sd", width: 6 },
    { header: "Spread", key: "spread", width: 12 },
  ];
  const spreadRows = (d.subjects || []).filter((x) => x.n).map((x) => ({ ...x, code: x.code || "—", sd: dash(x.sd), spread: dash(x.spread) }));
  const classSpread = d.scope ? [] : (d.classes || []).filter((c) => c.n).map((c) => ({ ...c, code: "", subject: c.class, sd: dash(c.sd), spread: c.sd == null ? "—" : c.sd >= 18 ? "Very spread" : c.sd >= 12 ? "Spread" : "Consistent" }));
  const gradeCols = [{ header: "Grade of average", key: "grade", width: 14 }, { header: "Candidates", key: "number", width: 11 }, { header: "% of candidates", key: "pct", width: 13, percent: true }];
  const grades = (d.grade_distribution || []);
  const pdfSections = [
    { stats: [
      { label: "Mean", value: pctTxt(s.mean) }, { label: "Median", value: pctTxt(s.median) },
      { label: "Middle half", value: s.q1 != null ? `${s.q1}–${s.q3}%` : "—" }, { label: "Range", value: s.range != null ? `${s.lowest}–${s.highest}%` : "—" },
      { label: "Spread (SD)", value: s.sd ?? "—" }, { label: "Pass rate", value: pctTxt(s.pass_rate) },
    ], statsPerRow: 6 },
  ];
  if (s.scored) {
    pdfSections.push({ heading: "Averages in bands of ten", bars: bandBars(d) });
    pdfSections.push({ columns: bandCols, rows: d.bands || [] });
    pdfSections.push({ heading: "Grades of the candidates' averages", columns: gradeCols, rows: grades,
      bars: { items: grades.filter((g) => g.number > 0).map((g) => ({ label: g.grade, value: g.number, sub: `(${g.pct}%)` })), max: Math.max(1, ...grades.map((g) => g.number)), unit: "" } });
    pdfSections.push({ heading: "Spread of marks in each subject", aside: "Half the candidates scored between the quartiles", columns: spreadCols, rows: spreadRows, pageBreakBefore: true });
    if (classSpread.length > 1) pdfSections.push({ heading: "Spread of averages in each class", columns: spreadCols.map((c) => (c.key === "subject" ? { ...c, header: "Class" } : c)).filter((c) => c.key !== "code"), rows: classSpread });
  } else pdfSections.push({ heading: "Distribution", text: NONE });
  return {
    title: "Score Distribution and Spread",
    subtitle: scopeOf(d),
    meta: baseMeta(d),
    excelSheets: [
      { name: "Bands", title: "Averages in bands of ten", columns: bandCols, rows: d.bands || [] },
      { name: "Grades of averages", title: "Grades of the candidates' averages", columns: gradeCols, rows: grades },
      { name: "Subject spread", title: "Spread of marks in each subject", columns: spreadCols, rows: spreadRows, note: !spreadRows.length ? NONE : null },
      { name: "Class spread", title: "Spread of averages in each class", columns: spreadCols.filter((c) => c.key !== "code").map((c) => (c.key === "subject" ? { ...c, header: "Class" } : c)), rows: classSpread, note: !classSpread.length ? "One class only, or no marks yet." : null },
    ],
    pdfSections,
  };
}

/* ------------------------------------------------------------------ 6. Individual candidate analysis */
function individualAnalysis(d) {
  const s = d.summary || {};
  const list = [...(d.candidates || [])].filter((c) => c.average != null)
    .sort((a, b) => String(a.class || "").localeCompare(String(b.class || ""), undefined, { numeric: true }) || ((a.class_position || 1e9) - (b.class_position || 1e9)) || String(a.name).localeCompare(String(b.name)));
  const unscored = (d.candidates || []).filter((c) => c.average == null);
  const detailCols = [
    { header: "Code", key: "code", width: 8 }, { header: "Subject", key: "subject", width: 24 },
    { header: "Mark (%)", key: "mark", width: 9 }, { header: "Grade", key: "grade", width: 7 },
    { header: "Class mean (%)", key: "class_mean", width: 11, percent: true }, { header: "Against class", key: "vs_txt", width: 11 },
    { header: "Exam mean (%)", key: "exam_mean", width: 11, percent: true }, { header: "Position", key: "position", width: 10 },
  ];
  const pdfSections = [];
  const sheetRows = [];
  const markRows = [];
  list.forEach((c, i) => {
    const det = (c.detail || []).filter(Boolean);
    const sat = det.filter((x) => !x.absent && x.percentage != null).sort((a, b) => b.percentage - a.percentage);
    const strong = sat.slice(0, 2).map((x) => `${x.subject} (${x.percentage}%)`);
    const weak = sat.length > 2 ? sat.slice(-2).reverse().filter((x) => x.percentage < (s.pass_mark ?? 40) + 15).map((x) => `${x.subject} (${x.percentage}%)`) : [];
    const above = sat.filter((x) => x.vs_class != null && x.vs_class > 0).length;
    const notes = [
      strong.length ? `Strongest: ${strong.join(", ")}.` : null,
      weak.length ? `Needs attention: ${weak.join(", ")}.` : null,
      sat.length ? `Above the class mean in ${above} of ${sat.length} subjects.` : null,
      det.some((x) => x.absent) ? `Absent (counted as 0): ${det.filter((x) => x.absent).map((x) => x.subject).join(", ")}.` : null,
      c.change != null ? `${c.change >= 0 ? "Up" : "Down"} ${Math.abs(c.change)} points on ${prevName(d) || "the earlier examination"} (${c.prev_average}%).` : null,
      c.needs_support ? `Flagged for support: ${c.support_reason}.` : null,
    ].filter(Boolean).join(" ");
    pdfSections.push({ heading: c.name, aside: [c.admission_no, c.class].filter(Boolean).join(" · "), pageBreakBefore: i > 0, fields: [
      ["Admission no", dash(c.admission_no)], ["Class", dash(c.class)], ["Gender", c.gender === "Not specified" ? "—" : c.gender],
      ["Average", pctTxt(c.average)], ["Grade", dash(c.grade)], ["Result", dash(c.result)],
      ["Class position", c.class_position != null ? `${c.class_position}${c.class_size ? ` of ${c.class_size}` : ""}` : "—"],
      ["Overall position", c.overall_position != null ? `${c.overall_position}${c.exam_size ? ` of ${c.exam_size}` : ""}` : "—"],
      ["Total marks", c.total_obtained != null && c.total_possible ? `${Math.round(c.total_obtained * 100) / 100} / ${Math.round(c.total_possible * 100) / 100}` : "—"],
      ["Subjects", `${c.sat} sat · ${c.failed} below pass${c.absent ? ` · ${c.absent} absent` : ""}`],
      ...(c.change != null ? [["Before", `${c.prev_average}% (${signed(c.change)})`]] : []),
    ], fieldColumns: 3 });
    if (sat.length) pdfSections.push({ heading: "Marks", bars: { items: det.map((x) => ({ label: subjName(x), value: x.absent ? 0 : x.percentage, sub: x.absent ? "AB" : x.grade || "" })), max: 100, unit: "%", mark: s.pass_mark } });
    const rows = det.map((x) => ({ ...x, code: x.code || "—", mark: x.absent ? "AB" : x.percentage != null ? `${x.percentage}%` : "—", grade: dash(x.grade), vs_txt: signed(x.vs_class), position: x.position != null ? `${x.position} of ${x.of}` : "—" }));
    pdfSections.push({ columns: detailCols, rows });
    if (notes) pdfSections.push({ heading: "Comment", text: notes });
    sheetRows.push({ ...candRow(c), class_position: c.class_position ?? "—", sat: c.sat, failed: c.failed, prev: c.prev_average, change_txt: signed(c.change), notes });
    det.forEach((x) => markRows.push({ admission_no: dash(c.admission_no), name: c.name, class: dash(c.class), ...rows.find((r) => r.subject === x.subject && r.code === (x.code || "—")) }));
  });
  if (!pdfSections.length) pdfSections.push({ heading: "Candidates", text: NONE });
  if (unscored.length && list.length) pdfSections.push({ heading: "Not included", text: `${unscored.length} registered candidate${unscored.length === 1 ? " has" : "s have"} no mark yet: ${unscored.slice(0, 30).map((c) => c.name).join(", ")}${unscored.length > 30 ? "…" : ""}.` });
  return {
    title: "Individual Candidate Analysis",
    subtitle: `${scopeOf(d)} · one page per candidate${prevName(d) ? ` · compared with ${prevName(d)}` : ""}`,
    meta: baseMeta(d),
    landscape: false,
    excelSheets: [
      { name: "Candidates", title: "Individual candidate analysis", columns: [
        { header: "Class position", key: "class_position", width: 9 }, ...candCols, { header: "Sat", key: "sat", width: 6 }, { header: "Below pass", key: "failed", width: 9 },
        ...(prevName(d) ? [{ header: "Before (%)", key: "prev", width: 9, percent: true }, { header: "Change", key: "change_txt", width: 8 }] : []),
        { header: "Comment", key: "notes", width: 80 },
      ], rows: sheetRows, note: !sheetRows.length ? NONE : null },
      { name: "Subject marks", title: "Every candidate's marks against the class", columns: [
        { header: "Adm No", key: "admission_no", width: 11 }, { header: "Name", key: "name", width: 24 }, { header: "Class", key: "class", width: 14 }, ...detailCols,
      ], rows: markRows, note: !markRows.length ? NONE : null },
    ],
    pdfSections,
  };
}

const INSIGHT_SHAPES = { analysis, classAnalysis, subjectTop, needsSupport, scoreDistribution, individualAnalysis };
module.exports = { INSIGHT_SHAPES, headlineStats, weakestOf };
