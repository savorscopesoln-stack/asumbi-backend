const { issueForRequest } = require("../utils/docKit/registry");
const sql = require("mssql");
const { applyProfileToShape } = require("../utils/profileWording");
const {
  getSummaryReport,
  getSubjectResultsReport,
  getStudentResultReport,
  getClassResultsReport,
  getGradeDistributionReport,
  getQuestionAnalysisReport,
  getTopicAnalysisReport,
  getMarkingProgressReport,
  getCandidateScheduleReport,
  getMissingMarksReport,
  getClassGenderReport,
  getExamComparisonReport,
  getExamInsights,
  getInsightsDetail,
  runHandler,
} = require("./mainExamReports.controller");
const { INSIGHT_SHAPES } = require("../utils/insightShapes");
const extras = require("../utils/examReportExtras");
const { getTimetable } = require("./examSubjectSession.controller");
const {
  getInstitutionHeader,
  buildReportWorkbook,
  sendExcelBuffer,
  buildReportPdf,
  sendPdfBuffer,
} = require("../utils/reportExport");

/* =========================================================================
   REPORT EXPORTS — Excel (§31, Phase 12) and PDF (§32, Phase 13)

   Every handler below: (1) calls the exact same *Report Express handler
   already serving the Reports tab's JSON, via runHandler — so the file
   a person downloads can never show different numbers than what they
   just saw on screen (§33, §51); (2) shapes that JSON into the generic
   {columns, rows} tables utils/reportExport.js knows how to draw;
   (3) hands it to the shared Excel or PDF builder.

   Every handler that needs a specific subject/student/class also needs
   that entity's own name for the file's title — the *Report JSON
   usually already includes it, so this only adds the one extra
   main_examinations lookup (name + academic_year) every export needs
   for its header, not a re-fetch of anything report-specific.
========================================================================= */

const toInt = (v) => {
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? null : n;
};

async function loadExamHeaderInfo(pool, mainExamId) {
  const result = await pool.request().input("id", sql.Int, mainExamId)
    .query(`SELECT name, academic_year FROM main_examinations WHERE id = @id`);
  return result.recordset[0] || { name: "", academic_year: "" };
}

/* "Total marks" cell for a candidate: marks obtained out of the marks
   possible across the papers they sat, e.g. "1400/1700". Shown just
   before the mean/average so the percentage can be checked at a glance. */
/* One paper's cell: always the % mark, never the raw marks. A compulsory paper
   not sat is 0%; "—" = not registered, or an optional paper not taken. */
function fmtPct(m) {
  if (m && m.absent && !m.not_registered) return "AB";
  if (!m || m.not_registered || m.percentage == null) return "—";
  return `${m.percentage}%`;
}

function fmtTotal(obtained, possible) {
  if (obtained == null || possible == null || !(possible > 0)) return "—";
  const f = (n) => String(Math.round(Number(n) * 100) / 100);
  return `${f(obtained)}/${f(possible)}`;
}

const slug = (s) => String(s || "report").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");

/* Per-subject mark columns/values, shared by every report that lines a
   candidate's papers up side by side (Nominal Roll, Overall Performance,
   Class Performance Ranking) — one function so a column added to one of
   these can never quietly drift out of sync with the others (§51). Keys
   the same subj_${i} way nominalCols/nominalRows always have, against
   the exam's own nominal_roll.subjects code list. */
function subjectMarkColumns(nominalSubjects) {
  return nominalSubjects.map((s, i) => ({ header: s.code || s.subject, key: `subj_${i}`, width: 12 }));
}
function subjectMarkValues(marks, base) {
  const row = { ...base };
  (marks || []).forEach((m, i) => { row[`subj_${i}`] = fmtPct(m); });
  return row;
}

/* Groups the timetable into days for the official-style PDF layout and
   derives "Break" rows from gaps between consecutive sessions on the
   same day — same logic as the on-screen Timetable tab. All times are
   read with UTC getters (see the timezone note in SHAPES.timetable). */
function buildTimetableDays(list) {
  const mins = (v) => { if (!v) return null; const d = new Date(v); return Number.isNaN(d.getTime()) ? null : d.getUTCHours() * 60 + d.getUTCMinutes(); };
  const clock = (m) => { const h = Math.floor(m / 60) % 24; return `${h % 12 === 0 ? 12 : h % 12}.${String(m % 60).padStart(2, "0")} ${h >= 12 ? "pm" : "am"}`; };
  const dur = (m) => { if (!m || m <= 0) return "-"; const h = Math.floor(m / 60); const r = m % 60; return [h ? `${h} hour${h > 1 ? "s" : ""}` : "", r ? `${r} minutes` : ""].filter(Boolean).join(" "); };
  const keyOf = (v) => { if (!v) return null; const d = new Date(v); return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10); };

  const sorted = [...list].sort((a, b) => new Date(a.start_time || a.exam_date || 0) - new Date(b.start_time || b.exam_date || 0));
  const groups = new Map();
  sorted.forEach((s) => {
    const key = keyOf(s.exam_date || s.start_time);
    if (!key) return;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  });

  let sn = 0;
  return [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, sessions]) => {
    const d = new Date(`${key}T00:00:00Z`);
    const rows = [];
    let prevEnd = null;
    sessions.forEach((s) => {
      const st = mins(s.start_time);
      let en = mins(s.end_time);
      if (en === null && st !== null && s.duration_minutes) en = st + Number(s.duration_minutes);
      if (prevEnd !== null && st !== null && st > prevEnd) {
        rows.push({ type: "break", time: `${clock(prevEnd)} - ${clock(st)}`, duration: dur(st - prevEnd) });
      }
      sn += 1;
      const dm = s.duration_minutes ? Number(s.duration_minutes) : (st !== null && en !== null ? en - st : 0);
      rows.push({
        type: "exam", sn,
        time: st !== null ? `${clock(st)}${en !== null ? ` - ${clock(en)}` : ""}` : "-",
        subject: s.subject, duration: dur(dm), venue: s.venue,
      });
      if (en !== null) prevEnd = en;
    });
    return {
      key,
      dayName: d.toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" }),
      dateLabel: d.toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC" }),
      rows,
    };
  });
}

/* -------------------------------------------------------------------------
   Small display helpers shared by the shapes below.
------------------------------------------------------------------------- */
const pctTxt = (v) => (v == null ? "—" : `${v}%`);
const titleCase = (s) => (s ? String(s).charAt(0).toUpperCase() + String(s).slice(1).toLowerCase() : s);
const ofN = (pos, n) => (pos == null ? "—" : n ? `${pos} of ${n}` : String(pos));
const utcDate = (v, opts) => { if (!v) return "—"; const d = new Date(v); return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString("en-GB", { ...opts, timeZone: "UTC" }); };
const utcTime = (v) => { if (!v) return "—"; const d = new Date(v); return Number.isNaN(d.getTime()) ? "—" : `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`; };
const QTYPE = { mcq: "Multiple choice", multiple_choice: "Multiple choice", essay: "Essay", true_false: "True / false", short_answer: "Short answer" };

/* "1, 2 Distinction · 3, 4 Credit · …" — the grade legend under a grade table. */
function gradeLegend(grades) {
  const groups = [];
  (grades || []).forEach((g) => {
    const last = groups[groups.length - 1];
    if (last && last.label === g.label) last.grades.push(g.grade);
    else groups.push({ label: g.label, grades: [g.grade] });
  });
  const txt = groups.map((x) => `${x.grades.join(", ")}${x.label ? ` ${x.label}` : ""}`).join("  ·  ");
  return txt ? `Grades: ${txt}.` : null;
}

/* Grades per subject: Code | Subject | Entered | Sat | Absent | one column per grade | Mean | Mean grade */
function subjectGradeTable(sg) {
  const grades = (sg && sg.grades) || [];
  const columns = [
    { header: "Code", key: "code", width: 8 },
    { header: "Subject", key: "subject", width: 26 },
    { header: "Entered", key: "entered", width: 9 },
    { header: "Sat", key: "sat", width: 7 },
    { header: "Absent", key: "absent", width: 8 },
    ...grades.map((g, i) => ({ header: String(g.grade), key: `g_${i}`, width: 6 })),
    { header: "Mean (%)", key: "mean", width: 10, percent: true },
    { header: "Mean grade", key: "mean_grade", width: 10 },
  ];
  const rows = ((sg && sg.rows) || []).map((r) => {
    const row = { code: r.code || "—", subject: r.subject, entered: r.entered, sat: r.sat, absent: r.absent, mean: r.mean, mean_grade: r.mean_grade || "—" };
    grades.forEach((g, i) => { row[`g_${i}`] = r.counts ? r.counts[g.grade] ?? 0 : 0; });
    return row;
  });
  return { columns, rows, legend: gradeLegend(grades) };
}

const overallResultCols = [
  { header: "Result", key: "grade", width: 18 },
  { header: "Candidates", key: "number", width: 12 },
  { header: "% of candidates", key: "percentage", width: 14, percent: true },
];

/* Subject Analysis columns/rows — shared by the Summary export and the
   standalone Subject Analysis report so the two can never drift apart. */
const subjectAnalysisCols = [
  { header: "Rank", key: "rank", width: 7 },
  { header: "Code", key: "code", width: 10 },
  { header: "Subject", key: "subject", width: 24 },
  { header: "Registered", key: "registered", width: 11 },
  { header: "Sat", key: "sat", width: 7 },
  { header: "Absent", key: "absent", width: 8 },
  { header: "Mean (%)", key: "mean", width: 10, percent: true },
  { header: "Result", key: "result", width: 14 },
  { header: "Median (%)", key: "median", width: 10, percent: true },
  { header: "Highest (%)", key: "highest", width: 11, percent: true },
  { header: "Top Student", key: "highest_student", width: 28 },
  { header: "Lowest (%)", key: "lowest", width: 10, percent: true },
  { header: "Lowest Student", key: "lowest_student", width: 28 },
  { header: "Std Dev", key: "std_dev", width: 8 },
  { header: "Pass Rate (%)", key: "pass_rate", width: 12, percent: true },
  { header: "Best Class", key: "best_class", width: 14 },
];
const subjectAnalysisRows = (list) => (list || []).map((r) => ({ ...r, rank: r.rank ?? "—", result: r.result || "—" }));

const classPerfCols = [
  { header: "Rank", key: "rank", width: 7 },
  { header: "Class", key: "class", width: 16 },
  { header: "Registered", key: "registered", width: 12 },
  { header: "Scored", key: "scored", width: 10 },
  { header: "Mean (%)", key: "mean", width: 12, percent: true },
  { header: "Result", key: "result", width: 14 },
  { header: "Highest (%)", key: "highest", width: 12, percent: true },
  { header: "Lowest (%)", key: "lowest", width: 12, percent: true },
  { header: "Pass Rate (%)", key: "pass_rate", width: 12, percent: true },
];
/* Classes ranked by mean (ties share a rank; classes with no scores last). */
function classPerfRows(list) {
  const rows = (list || []).map((r) => ({ ...r, result: r.result || "—" }));
  const ranked = rows.filter((r) => r.mean != null).sort((a, b) => b.mean - a.mean);
  let rank = 0;
  ranked.forEach((r, i) => { if (!i || ranked[i - 1].mean !== r.mean) rank = i + 1; r.rank = rank; });
  return [...ranked, ...rows.filter((r) => r.mean == null).map((r) => ({ ...r, rank: "—" }))];
}

const genderCols = [
  { header: "Class", key: "class", width: 16 },
  { header: "Gender", key: "gender", width: 14 },
  { header: "Registered", key: "registered", width: 12 },
  { header: "Scored", key: "scored", width: 10 },
  { header: "Mean (%)", key: "mean", width: 12, percent: true },
  { header: "Result", key: "result", width: 14 },
  { header: "Highest (%)", key: "highest", width: 12, percent: true },
  { header: "Lowest (%)", key: "lowest", width: 12, percent: true },
  { header: "Pass Rate (%)", key: "pass_rate", width: 12, percent: true },
];
const genderRows = (list) => (list || []).map((r) => ({ ...r, result: r.result || "—" }));

/* Candidate ranking table (overall or within class) with every paper. */
/* Update 22: merit lists show a grade for every subject.
   mode "excel": a "<code> Grade" column after each subject's mark (marks stay sortable);
   mode "pdf":   one cell per subject, "72% (B+)", so the PDF keeps the same number of columns. */
const gradeOf = (m) => (m && !m.absent && !m.not_registered && m.percentage != null && m.grade ? String(m.grade) : "");
function rankingTable(list, nominalSubjects, posKey, mode = "pdf") {
  const subjectCols = mode === "excel"
    ? nominalSubjects.flatMap((s, i) => [
      { header: s.code || s.subject, key: `subj_${i}`, width: 11 },
      { header: `${s.code || s.subject} Grade`, key: `grade_${i}`, width: 9 },
    ])
    : subjectMarkColumns(nominalSubjects);
  const columns = [
    { header: "Position", key: posKey, width: 10 },
    { header: "Admission No", key: "admission_no", width: 16 },
    { header: "Name", key: "name", width: 26 },
    { header: "Class", key: "class", width: 14 },
    ...subjectCols,
    { header: "Total", key: "total_marks", width: 14 },
    { header: "Mean (%)", key: "average_percentage", width: 12, percent: true },
    { header: "Result", key: "result", width: 14 },
  ];
  const rows = (list || []).map((r) => {
    const row = subjectMarkValues(r.marks, {
    [posKey]: r[posKey],
    admission_no: r.admission_no,
    name: r.name,
    class: r.class,
    total_marks: fmtTotal(r.total_obtained, r.total_possible),
    average_percentage: r.average_percentage,
    result: r.result || "—",
  });
    (r.marks || []).forEach((m, i) => {
      const g = gradeOf(m);
      if (mode === "excel") row[`grade_${i}`] = g || "—";
      else if (g) row[`subj_${i}`] = `${row[`subj_${i}`]} (${g})`;
    });
    return row;
  });
  return { columns, rows };
}

/* Headline figure cards from the summary's candidate stats + performance. */
function summaryStats(data) {
  const cs = data.candidate_stats || {};
  const perf = data.performance || {};
  return [
    { label: "Registered", value: cs.registered ?? "—" },
    { label: "Attempted", value: cs.attempted ?? "—", sub: cs.completed != null ? `${cs.completed} completed` : null },
    { label: "Absent", value: cs.absent ?? "—", sub: cs.incomplete ? `${cs.incomplete} incomplete` : null },
    { label: "Mean", value: pctTxt(perf.mean), sub: perf.median != null ? `Median ${perf.median}%` : null },
    { label: "Highest / lowest", value: perf.highest != null ? `${perf.highest}% / ${perf.lowest ?? "—"}%` : "—", sub: perf.std_dev != null ? `Std dev ${perf.std_dev}` : null },
    { label: "Pass rate", value: perf.pass_rate != null ? `${perf.pass_rate}%` : "—", sub: perf.pass_mark != null ? `Pass mark ${perf.pass_mark}%` : (perf.pass_rate_note || null) },
  ];
}

/* -------------------------------------------------------------------------
   One shape function per report type: given the report's own JSON, return
   { title, subtitle?, meta?, landscape?, excelSheets: [...], pdfSections: [...] }.
   Kept side by side so a column added to one format is obviously missing
   if not added to the other.
------------------------------------------------------------------------- */
const SHAPES = {
  subjectAnalysis(data) {
    const rows = subjectAnalysisRows(data.subject_analysis);
    const note = !rows.length ? "No subjects with an attached assessment yet." : null;
    const sg = subjectGradeTable(data.subject_grades);
    return {
      title: "Subject Analysis",
      meta: [["Subjects", rows.length || null]],
      excelSheets: [
        { name: "Subject Analysis", title: "Subject Analysis — Subjects Ranked by Mean", columns: subjectAnalysisCols, rows, note },
        { name: "Grades by Subject", title: "Grades by Subject", subtitle: sg.legend, columns: sg.columns, rows: sg.rows, note: !sg.rows.length ? note : null },
      ],
      pdfSections: [
        { heading: "Subjects ranked by mean", columns: subjectAnalysisCols, rows, text: note || undefined },
        ...(sg.rows.length ? [{ heading: "Grade spread by subject", text: sg.legend, columns: sg.columns, rows: sg.rows }] : []),
      ],
    };
  },

  summary(data) {
    const cs = data.candidate_stats || {};
    const perf = data.performance || {};
    const overviewCols = [{ header: "Metric", key: "label", width: 26 }, { header: "Value", key: "value", width: 16 }];
    const overviewRows = [
      { label: "Registered Candidates", value: cs.registered ?? "-" },
      { label: "Attempted", value: cs.attempted ?? "-" },
      { label: "Completed", value: cs.completed ?? "-" },
      { label: "Incomplete", value: cs.incomplete ?? "-" },
      { label: "Absent", value: cs.absent ?? "-" },
    ];
    const perfRows = [
      { label: "Mean (%)", value: perf.mean ?? "-" },
      { label: "Median (%)", value: perf.median ?? "-" },
      { label: "Highest (%)", value: perf.highest ?? "-" },
      { label: "Lowest (%)", value: perf.lowest ?? "-" },
      { label: "Standard Deviation", value: perf.std_dev ?? "-" },
      { label: "Pass Rate", value: perf.pass_rate ?? (perf.pass_rate_note || "-") },
    ];
    const subjectCols = [
      { header: "Code", key: "code", width: 8 },
      { header: "Subject", key: "subject", width: 24 },
      { header: "Registered", key: "registered", width: 12 },
      { header: "Attempted", key: "attempted", width: 12 },
      { header: "Completed", key: "completed", width: 12 },
      { header: "Mean (%)", key: "mean", width: 12 },
      { header: "Highest (%)", key: "highest", width: 12 },
      { header: "Lowest (%)", key: "lowest", width: 12 },
    ];
    const subjectRows = (data.subjects || []).map((r) => ({ ...r, code: r.code || "—" }));
    const gradeRows = data.grade_distribution || [];
    const gradeNote = !data.grade_distribution ? (data.grade_distribution_note || "Unavailable") : null;
    const sg = subjectGradeTable(data.subject_grades);

    const nr = data.nominal_roll || { subjects: [], rows: [] };
    const nominalSubjects = nr.subjects || [];
    // Columns are headed by the short subject code; the "Subject Code Key"
    // table after the roll makes the codes unambiguous — never ship the
    // codes without it (§51).
    const nominalCols = [
      { header: "Position", key: "class_position", width: 10 },
      { header: "Admission No", key: "admission_no", width: 16 },
      { header: "Gender", key: "gender", width: 8 },
      { header: "Name", key: "name", width: 26 },
      ...subjectMarkColumns(nominalSubjects),
      { header: "Total", key: "total_marks", width: 14 },
      { header: "Average %", key: "average_percentage", width: 10, percent: true },
    ];
    const nominalRows = (nr.rows || []).map((r) => subjectMarkValues(r.marks, {
      class_position: r.class_position ?? "—",
      admission_no: r.admission_no,
      gender: r.gender || "—",
      name: r.name,
      total_marks: fmtTotal(r.total_obtained, r.total_possible),
      average_percentage: r.average_percentage,
    }));
    const keyCols = [{ header: "Code", key: "code", width: 10 }, { header: "Subject", key: "subject", width: 30 }];
    const keyRows = nominalSubjects.map((s) => ({ code: s.code || "—", subject: s.key || s.subject }));

    const overall = rankingTable(data.overall_ranking, nominalSubjects, "overall_position");
    const classRank = rankingTable(data.class_ranking, nominalSubjects, "class_position");
    const classRows = classPerfRows(data.class_performance);
    const gRows = genderRows(data.gender_performance);
    const saRows = subjectAnalysisRows(data.subject_analysis);
    const saNote = !saRows.length ? "No subjects with an attached assessment yet." : null;

    return {
      title: "Main Examination Summary",
      meta: [["Candidates", cs.registered ?? null], ["Subjects", nominalSubjects.length || null]],
      excelSheets: [
        { name: "Candidate Stats", title: "Candidate Statistics", columns: overviewCols, rows: overviewRows },
        { name: "Performance", title: "Overall Performance", columns: overviewCols, rows: perfRows },
        { name: "Subject Summary", title: "Performance by Subject", columns: subjectCols, rows: subjectRows },
        { name: "Subject Analysis", title: "Subject Analysis — Subjects Ranked by Mean", columns: subjectAnalysisCols, rows: saRows, note: saNote },
        { name: "Class Performance", title: "Class Performance", columns: classPerfCols, rows: classRows, note: !classRows.length ? "No registered candidates found." : null },
        { name: "Gender Analysis", title: "Gender Analysis", columns: genderCols, rows: gRows, note: !gRows.length ? "No registered candidates found." : null },
        { name: "Class Ranking", title: "Class Performance Ranking", columns: classRank.columns, rows: classRank.rows, note: !classRank.rows.length ? "No candidates have been scored yet." : null },
        { name: "Overall Ranking", title: "Overall Performance — Candidate Ranking", columns: overall.columns, rows: overall.rows, note: !overall.rows.length ? "No candidates have been scored yet." : null },
        { name: "Grade Distribution", title: "Grade Distribution — Overall Results", columns: overallResultCols, rows: gradeRows, note: gradeNote },
        { name: "Grades by Subject", title: "Grades by Subject", subtitle: sg.legend, columns: sg.columns, rows: sg.rows, note: !sg.rows.length ? "No subjects with an attached assessment yet." : null },
        { name: "Nominal Roll", title: "Nominal Roll", columns: nominalCols, rows: nominalRows, note: !nominalRows.length ? "No registered candidates found." : null },
        { name: "Nominal Roll Key", title: "Nominal Roll — Subject Code Key", columns: keyCols, rows: keyRows, note: !keyRows.length ? "No subjects with an attached assessment yet." : null },
      ],
      // The PDF opens with the figures, then the analysis tables, then the
      // long candidate lists — each long list on its own pages. "Performance
      // by subject" is in the Excel file only: Subject Analysis below shows
      // the same registered / sat / mean / highest / lowest per subject.
      pdfSections: [
        { heading: "At a glance", stats: summaryStats(data), statsPerRow: 6 },
        { heading: "Overall results", columns: overallResultCols, rows: gradeRows, text: gradeNote || undefined },
        { heading: "Subjects ranked by mean", columns: subjectAnalysisCols, rows: saRows, text: saNote || undefined },
        ...(sg.rows.length ? [{ heading: "Grade spread by subject", text: sg.legend, columns: sg.columns, rows: sg.rows }] : []),
        { heading: "Class performance", columns: classPerfCols, rows: classRows },
        { heading: "Gender analysis", columns: genderCols, rows: gRows },
        { heading: "Class performance ranking", aside: "Position within each class", columns: classRank.columns, rows: classRank.rows, pageBreakBefore: true },
        { heading: "Overall candidate ranking", aside: "Position across the whole examination", columns: overall.columns, rows: overall.rows },
        { heading: "Nominal roll", aside: `${nominalRows.length} candidates`, columns: nominalCols, rows: nominalRows },
        { heading: "Subject code key", columns: keyCols, rows: keyRows },
      ],
    };
  },

  subjectResults(data) {
    const subjectName = data.subject?.subject || "";
    const columns = [
      { header: "Position", key: "position", width: 9 },
      { header: "Admission No", key: "admission_no", width: 16 },
      { header: "Name", key: "name", width: 26 },
      { header: "Class", key: "class", width: 14 },
      { header: "Mark (%)", key: "percentage", width: 10, percent: true },
      { header: "Grade", key: "grade", width: 8 },
      { header: "Remark", key: "remark", width: 22 },
      { header: "Status", key: "status", width: 12 },
    ];
    const all = data.rows || [];
    const rows = [...all]
      .sort((a, b) => {
        if (a.position == null && b.position == null) return String(a.name || "").localeCompare(String(b.name || ""));
        if (a.position == null) return 1;
        if (b.position == null) return -1;
        return a.position - b.position;
      })
      .map((r) => ({ ...r, position: r.position ?? "—", class: r.class || "—", grade: r.grade || "—", remark: r.remark || "—" }));
    const earned = all.filter((r) => r.marks != null).map((r) => r.percentage);
    const st = extras.summaryOf(earned, data.pass_mark);
    const absent = all.filter((r) => r.status === "Absent").length;
    const gradeCounts = {};
    all.forEach((r) => { if (r.grade) gradeCounts[r.grade] = (gradeCounts[r.grade] || 0) + 1; });
    const gradeRows = Object.keys(gradeCounts).sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }))
      .map((g) => ({ grade: g, remark: (all.find((r) => r.grade === g) || {}).remark || "—", number: gradeCounts[g], percentage: extras.pctOf(gradeCounts[g], earned.length) }));
    const gradeCols = [{ header: "Grade", key: "grade", width: 8 }, { header: "Remark", key: "remark", width: 24 }, { header: "Candidates", key: "number", width: 12 }, { header: "% of sat", key: "percentage", width: 10, percent: true }];
    const totals = st.count ? { name: "Subject mean", percentage: st.mean } : null;
    return {
      title: `Subject Results — ${subjectName}`,
      meta: [["Subject", subjectName], ["Out of", data.subject?.total_marks != null ? `${data.subject.total_marks} marks` : null]],
      landscape: false,
      excelSheets: [
        { name: "Subject Results", title: `Subject Results — ${subjectName}`, columns, rows, totals, note: data.note },
        { name: "Grades", title: `Grades — ${subjectName}`, columns: gradeCols, rows: gradeRows, note: !gradeRows.length ? (data.note || "No marks yet.") : null },
      ],
      pdfSections: data.note && !all.length ? [{ text: data.note }] : [
        { stats: [
          { label: "Candidates", value: all.length },
          { label: "Sat", value: st.count, sub: absent ? `${absent} absent` : null },
          { label: "Mean", value: pctTxt(st.mean) },
          { label: "Highest", value: pctTxt(st.highest) },
          { label: "Lowest", value: pctTxt(st.lowest) },
          { label: "Pass rate", value: pctTxt(st.pass_rate), sub: data.pass_mark != null ? `Pass mark ${data.pass_mark}%` : null },
        ], statsPerRow: 6 },
        { heading: "Results", aside: "Ranked by mark", columns, rows, totals },
        ...(gradeRows.length ? [{ heading: "Grade spread", columns: gradeCols, rows: gradeRows }] : []),
      ],
    };
  },

  studentResult(data) {
    const s = data.student || {};
    const sd = data.standing || {};
    const fields = [
      ["Candidate", s.name],
      ["Admission no", s.admission_no],
      ["Class", sd.class || s.class],
      ["Overall result", sd.result],
      ["Total marks", fmtTotal(data.total_obtained, data.total_possible)],
      ["Average", data.overall_average != null ? `${data.overall_average}%` : "Not enough data"],
      ["Class position", ofN(sd.class_position, sd.class_size)],
      ["Overall position", ofN(sd.overall_position, sd.cohort_size)],
    ];
    const infoCols = [{ header: "Field", key: "label", width: 20 }, { header: "Value", key: "value", width: 28 }];
    const infoRows = [
      ...fields.map(([label, value]) => ({ label, value: value ?? "—" })),
      { label: "Subjects Completed", value: data.subjects_completed },
      { label: "Subjects Absent", value: data.subjects_absent },
      { label: "Subjects Upcoming", value: data.subjects_upcoming },
    ];
    const subjectCols = [
      { header: "Code", key: "code", width: 8 },
      { header: "Subject", key: "subject", width: 28 },
      { header: "Mark (%)", key: "percentage", width: 10, percent: true },
      { header: "Grade", key: "grade", width: 8 },
      { header: "Remark", key: "remark", width: 24 },
      { header: "Status", key: "status", width: 12 },
    ];
    const subjectRows = (data.subjects || []).map((x) => ({
      code: x.code || "—",
      subject: x.paper_label ? `${x.subject} (${x.paper_label})` : x.subject,
      percentage: x.status === "upcoming" ? null : x.percentage,
      grade: x.grade || "—",
      remark: x.remark || (x.status === "absent" ? "Did not sit" : "—"),
      status: titleCase(x.status) || "—",
    }));
    return {
      title: "Candidate Result Slip",
      subtitle: s.name ? `${s.name}${s.admission_no ? ` · ${s.admission_no}` : ""}` : null,
      landscape: false,
      excelSheets: [
        { name: "Student Info", title: `Candidate Result — ${s.name || ""}`, columns: infoCols, rows: infoRows },
        { name: "Subjects", title: "Subject Results", columns: subjectCols, rows: subjectRows },
      ],
      pdfSections: [
        { fields, fieldColumns: 4 },
        { heading: "Subject results", aside: `${data.subjects_completed ?? 0} completed · ${data.subjects_absent ?? 0} absent · ${data.subjects_upcoming ?? 0} upcoming`, columns: subjectCols, rows: subjectRows },
        { signatures: ["Class teacher", "Principal"] },
      ],
    };
  },

  classResults(data) {
    const subjectList = data.subjects || [];
    const className = data.class?.name || "";
    const columns = [
      { header: "Pos", key: "class_position", width: 6 },
      { header: "Admission No", key: "admission_no", width: 16 },
      { header: "Name", key: "name", width: 24 },
      ...subjectList.map((s, i) => ({ header: s.subject, key: `subj_${i}`, width: 14 })),
      { header: "Total", key: "total_marks_obtained", width: 14 },
      { header: "Average %", key: "average_percentage", width: 12, percent: true },
      { header: "Result", key: "result", width: 14 },
    ];
    const sorted = [...(data.rows || [])].sort((a, b) => {
      if (a.class_position == null && b.class_position == null) return String(a.name || "").localeCompare(String(b.name || ""));
      if (a.class_position == null) return 1;
      if (b.class_position == null) return -1;
      return a.class_position - b.class_position;
    });
    const rows = sorted.map((r) => {
      const flat = {
        class_position: r.class_position ?? "—",
        admission_no: r.admission_no,
        name: r.name,
        total_marks_obtained: fmtTotal(r.total_marks_obtained, r.total_marks_possible),
        average_percentage: r.average_percentage,
        result: r.result || "—",
      };
      (r.subjects || []).forEach((s, i) => { flat[`subj_${i}`] = fmtPct(s); });
      return flat;
    });
    // Class mean per subject — marks actually earned only (absent papers are not averaged in).
    const totals = { name: "Class mean" };
    subjectList.forEach((_, i) => {
      const list = (data.rows || []).map((r) => (r.subjects || [])[i]).filter((m) => m && !m.absent && m.percentage != null).map((m) => m.percentage);
      totals[`subj_${i}`] = list.length ? `${extras.floor(list.reduce((a, b) => a + b, 0) / list.length)}%` : "—";
    });
    const avgs = (data.rows || []).map((r) => r.average_percentage).filter((v) => v != null);
    const st = extras.summaryOf(avgs, data.pass_mark);
    totals.average_percentage = st.mean;
    return {
      title: `Class Results — ${className}`,
      meta: [["Class", className], ["Candidates", (data.rows || []).length]],
      excelSheets: [{ name: "Class Results", title: `Class Results — ${className}`, columns, rows, totals: rows.length ? totals : null }],
      pdfSections: [
        { stats: [
          { label: "Candidates", value: (data.rows || []).length, sub: `${st.count} with marks` },
          { label: "Class mean", value: pctTxt(st.mean) },
          { label: "Highest average", value: pctTxt(st.highest), sub: sorted[0] && sorted[0].class_position != null ? sorted[0].name : null },
          { label: "Lowest average", value: pctTxt(st.lowest) },
          { label: "Pass rate", value: pctTxt(st.pass_rate), sub: data.pass_mark != null ? `Pass mark ${data.pass_mark}%` : null },
        ], statsPerRow: 5 },
        { heading: "Mark sheet", aside: "Ranked by average", columns, rows, totals: rows.length ? totals : null },
        { signatures: ["Class teacher", "Deputy principal (academics)", "Principal"] },
      ],
    };
  },

  gradeDistribution(data) {
    const rows = data.grade_distribution || [];
    const sg = subjectGradeTable(data.subject_grades);
    const note = !rows.length ? (data.note || "No candidates have been scored yet.") : null;
    return {
      title: "Grade Distribution",
      meta: [["Grading system", data.grading?.system_name || null], ["Candidates", data.candidates ?? null]],
      excelSheets: [
        { name: "Overall Results", title: "Grade Distribution — Overall Results", columns: overallResultCols, rows, note },
        { name: "Grades by Subject", title: "Grades by Subject", subtitle: sg.legend, columns: sg.columns, rows: sg.rows, note: !sg.rows.length ? "No subjects with an attached assessment yet." : null },
      ],
      pdfSections: [
        { heading: "Overall results", columns: overallResultCols, rows, text: note || undefined },
        ...(sg.rows.length ? [{ heading: "Grades by subject", text: sg.legend, columns: sg.columns, rows: sg.rows }] : []),
      ],
    };
  },

  questionAnalysis(data) {
    const columns = [
      { header: "No.", key: "question_no", width: 6 },
      { header: "Question", key: "question_text", width: 40 },
      { header: "Type", key: "type", width: 14 },
      { header: "Marks", key: "marks", width: 8 },
      { header: "Attempts", key: "attempts", width: 10 },
      { header: "Correct %", key: "correct", width: 10, percent: true },
      { header: "Incorrect %", key: "incorrect", width: 10, percent: true },
      { header: "Unanswered %", key: "unanswered", width: 12, percent: true },
      { header: "Avg mark", key: "avg_marks", width: 9 },
      { header: "Difficulty", key: "difficulty", width: 12 },
      { header: "Disc. index", key: "discrimination", width: 10 },
      { header: "Discrimination", key: "discrimination_label", width: 14 },
    ];
    const rows = (data.rows || []).map((r, i) => ({
      ...r,
      question_no: r.question_no ?? i + 1,
      question_text: r.question_text || "—",
      type: QTYPE[String(r.question_type || "").toLowerCase()] || titleCase(r.question_type) || "—",
      // index is -1..1 (top 27% minus bottom 27%), shown to 2 places
      discrimination: r.discrimination != null && Number.isFinite(Number(r.discrimination)) ? Number(r.discrimination).toFixed(2) : null,
    }));
    const subjectName = data.subject?.subject || "";
    return {
      title: `Question Analysis — ${subjectName}`,
      meta: [["Subject", subjectName], ["Questions", rows.length || null]],
      excelSheets: [{ name: "Question Analysis", title: `Question Analysis — ${subjectName}`, columns, rows, note: rows.length ? null : data.discrimination_note }],
      pdfSections: [{ columns, rows, text: data.discrimination_note || undefined }],
    };
  },

  topicAnalysis(data) {
    const columns = [{ header: "Topic", key: "topic", width: 22 }, { header: "Questions", key: "questions", width: 12 }, { header: "Candidates", key: "candidates", width: 12 }, { header: "Average Achievement", key: "average", width: 16, percent: true }];
    return {
      title: `Topic / Competency Report — ${data.subject?.subject || ""}`,
      landscape: false,
      excelSheets: [{ name: "Topic Analysis", title: `Topic / Competency — ${data.subject?.subject || ""}`, columns, rows: data.rows || [], note: data.note }],
      pdfSections: [{ columns, rows: data.rows || [], text: data.note }],
    };
  },

  markingProgress(data) {
    const columns = [
      { header: "Subject", key: "subject", width: 28 },
      { header: "Scripts", key: "total_submissions", width: 10 },
      { header: "Marked", key: "marked", width: 10 },
      { header: "Unmarked", key: "unmarked", width: 10 },
      { header: "Progress %", key: "progress_pct", width: 12, percent: true },
      { header: "Status", key: "state", width: 14 },
    ];
    const list = data.rows || [];
    const rows = list.map((r) => ({
      ...r,
      state: !r.total_submissions ? "No scripts" : r.unmarked ? (r.marked ? "In progress" : "Not started") : "Complete",
    }));
    const t = list.reduce((a, r) => ({ s: a.s + (r.total_submissions || 0), m: a.m + (r.marked || 0), u: a.u + (r.unmarked || 0) }), { s: 0, m: 0, u: 0 });
    const overall = t.s ? extras.floor((t.m / t.s) * 100) : null;
    const totals = list.length ? { subject: "All subjects", total_submissions: t.s, marked: t.m, unmarked: t.u, progress_pct: overall, state: "" } : null;
    return {
      title: "Marking Progress",
      landscape: false,
      excelSheets: [{ name: "Marking Progress", title: "Marking Progress", columns, rows, totals, note: !rows.length && data.note ? data.note : null }],
      pdfSections: [
        { stats: [
          { label: "Scripts", value: t.s },
          { label: "Marked", value: t.m },
          { label: "Unmarked", value: t.u },
          { label: "Overall progress", value: pctTxt(overall), sub: `${rows.filter((r) => r.state === "Complete").length} of ${rows.length} subjects complete` },
        ], statsPerRow: 4 },
        { heading: "By subject", columns, rows, totals },
        ...(data.note ? [{ text: data.note }] : []),
      ],
    };
  },

  timetable(data) {
    const columns = [
      { header: "Date", key: "date", width: 18 },
      { header: "Start", key: "start", width: 8 },
      { header: "End", key: "end", width: 8 },
      { header: "Duration (min)", key: "duration_minutes", width: 13 },
      { header: "Subject", key: "subject", width: 28 },
      { header: "Venue", key: "venue", width: 16 },
      { header: "Status", key: "status", width: 12 },
    ];
    // timeZone "UTC" everywhere: the stored times ARE the wall-clock times
    // (see fmtTime/fmtDate in shared.jsx) — without it this export would shift
    // the schedule by the server's own timezone.
    const rows = [...(data.timetable || [])]
      .sort((a, b) => new Date(a.start_time || a.exam_date || 0) - new Date(b.start_time || b.exam_date || 0))
      .map((r) => ({
        date: utcDate(r.exam_date || r.start_time, { weekday: "short", day: "2-digit", month: "short", year: "numeric" }),
        start: utcTime(r.start_time),
        end: utcTime(r.end_time),
        duration_minutes: r.duration_minutes ?? null,
        subject: r.subject,
        venue: r.venue || "—",
        status: titleCase(r.status) || "—",
      }));
    return {
      title: "Examination Timetable",
      meta: [["Papers", rows.length || null]],
      excelSheets: [{ name: "Timetable", title: "Examination Timetable", columns, rows }],
      pdfSections: [{ timetable: { days: buildTimetableDays(data.timetable || []) } }],
    };
  },

  candidateSchedule(data) {
    const columns = [
      { header: "Date", key: "date", width: 18 },
      { header: "Time", key: "time", width: 14 },
      { header: "Subject", key: "subject", width: 28 },
      { header: "Venue", key: "venue", width: 16 },
      { header: "Status", key: "status", width: 12 },
    ];
    const rows = (data.rows || []).map((r) => ({
      date: utcDate(r.exam_date || r.start_time, { weekday: "short", day: "2-digit", month: "short", year: "numeric" }),
      time: r.start_time ? `${utcTime(r.start_time)}${r.end_time ? ` – ${utcTime(r.end_time)}` : ""}` : "—",
      subject: r.subject,
      venue: r.venue || "—",
      status: titleCase(r.status) || "—",
    }));
    const s = data.student || {};
    return {
      title: "Candidate Examination Schedule",
      subtitle: s.name ? `${s.name}${s.admission_no ? ` · ${s.admission_no}` : ""}` : null,
      landscape: false,
      excelSheets: [{ name: "My Schedule", title: `Examination Schedule — ${s.name || ""}`, columns, rows }],
      pdfSections: [{ columns, rows }],
    };
  },

  /* Classes ranked by mean, then every class's candidates ranked within the
     class (one section per class, each on its own page) — reuses
     getSummaryReport's class_performance and class_ranking (§51). */
  classRanking(data) {
    const nominalSubjects = (data.nominal_roll && data.nominal_roll.subjects) || [];
    const all = rankingTable(data.class_ranking, nominalSubjects, "class_position", "excel");
    const classRows = classPerfRows(data.class_performance);
    const classes = [...new Set((data.class_ranking || []).map((r) => r.class).filter(Boolean))];
    const perClass = classes.map((c) => {
      const list = (data.class_ranking || []).filter((r) => r.class === c);
      const t = rankingTable(list, nominalSubjects, "class_position", "pdf");
      const perf = (data.class_performance || []).find((x) => x.class === c) || {};
      const columns = t.columns.filter((col) => col.key !== "class");
      return { heading: c, aside: [`${list.length} ${list.length === 1 ? "candidate" : "candidates"}`, perf.mean != null ? `mean ${perf.mean}%` : null, perf.result || null].filter(Boolean).join(" · "), columns, rows: t.rows, pageBreakBefore: true };
    });
    return {
      title: "Class Performance Ranking",
      meta: [["Classes", classes.length || null], ["Candidates", all.rows.length || null]],
      excelSheets: [
        { name: "Class Performance", title: "Classes Ranked by Mean", columns: classPerfCols, rows: classRows, note: !classRows.length ? "No registered candidates found." : null },
        { name: "Class Ranking", title: "Class Performance Ranking", columns: all.columns, rows: all.rows, note: !all.rows.length ? "No candidates have been scored yet." : null },
      ],
      pdfSections: [
        { heading: "Classes ranked by mean", columns: classPerfCols, rows: classRows },
        ...(perClass.length ? perClass : [{ text: "No candidates have been scored yet." }]),
      ],
    };
  },

  /* Exam-wide candidate ranking (subjects included) — reuses
     getSummaryReport's overall_ranking (§51). */
  overallPerformance(data) {
    const nominalSubjects = (data.nominal_roll && data.nominal_roll.subjects) || [];
    const t = rankingTable(data.overall_ranking, nominalSubjects, "overall_position", "pdf");
    const x = rankingTable(data.overall_ranking, nominalSubjects, "overall_position", "excel");
    const perf = data.performance || {};
    return {
      title: "Overall Performance — Candidate Ranking",
      subtitle: nominalSubjects.length ? "Each subject shows the mark and (the grade)" : null,
      meta: [["Candidates", t.rows.length || null]],
      excelSheets: [{ name: "Overall Ranking", title: "Overall Performance — Candidate Ranking", columns: x.columns, rows: x.rows, note: !x.rows.length ? "No candidates have been scored yet." : null }],
      pdfSections: [
        { stats: [
          { label: "Ranked candidates", value: t.rows.length },
          { label: "Mean", value: pctTxt(perf.mean) },
          { label: "Highest", value: pctTxt(perf.highest), sub: t.rows[0] ? t.rows[0].name : null },
          { label: "Lowest", value: pctTxt(perf.lowest) },
          { label: "Pass rate", value: pctTxt(perf.pass_rate), sub: perf.pass_mark != null ? `Pass mark ${perf.pass_mark}%` : null },
        ], statsPerRow: 5 },
        { heading: "Candidate ranking", columns: t.columns, rows: t.rows, text: !t.rows.length ? "No candidates have been scored yet." : undefined },
      ],
    };
  },

  missingMarks(data) {
    const bySubjectCols = [
      { header: "Code", key: "code", width: 8 },
      { header: "Subject", key: "subject", width: 28 },
      { header: "Absent", key: "absent", width: 9 },
      { header: "No mark yet", key: "pending", width: 12 },
    ];
    const listCols = [
      { header: "Subject", key: "subject", width: 26 },
      { header: "Admission No", key: "admission_no", width: 14 },
      { header: "Name", key: "name", width: 26 },
      { header: "Class", key: "class", width: 14 },
      { header: "Status", key: "status", width: 12 },
      { header: "Note", key: "note", width: 22 },
    ];
    const rows = (data.rows || []).map((r) => ({ ...r, class: r.class || "—" }));
    const bySubject = (data.by_subject || []).map((r) => ({ ...r, code: r.code || "—" }));
    const absent = rows.filter((r) => r.status === "Absent").length;
    const none = !rows.length ? "Every registered candidate has a mark in every compulsory paper." : null;
    return {
      title: "Absentees and Missing Marks",
      landscape: false,
      meta: [["Candidates", data.candidates ?? null]],
      excelSheets: [
        { name: "By Subject", title: "Absentees and Missing Marks — by Subject", columns: bySubjectCols, rows: bySubject, note: none },
        { name: "Candidates", title: "Absentees and Missing Marks — Candidates", columns: listCols, rows, note: none },
      ],
      pdfSections: [
        { stats: [
          { label: "Absent papers", value: absent, sub: "Counted as 0 in averages" },
          { label: "Awaiting a mark", value: rows.length - absent, sub: "Not sat yet or not marked" },
          { label: "Candidates affected", value: new Set(rows.map((r) => r.admission_no)).size },
          { label: "Subjects affected", value: bySubject.length },
        ], statsPerRow: 4 },
        ...(none ? [{ text: none }] : [
          { heading: "By subject", columns: bySubjectCols, rows: bySubject },
          { heading: "Candidates", aside: `${rows.length} ${rows.length === 1 ? "paper" : "papers"}`, columns: listCols, rows },
        ]),
      ],
    };
  },

  classGenderAnalysis(data) {
    const classRows = classPerfRows(data.class_performance);
    const gRows = genderRows(data.gender_performance);
    const m = data.subject_class_means || { classes: [], rows: [] };
    const matrixCols = [
      { header: "Code", key: "code", width: 8 },
      { header: "Subject", key: "subject", width: 26 },
      ...m.classes.map((c, i) => ({ header: c, key: `c_${i}`, width: 12, percent: true })),
      { header: "All classes", key: "overall", width: 12, percent: true },
    ];
    const matrixRows = m.rows.map((r) => {
      const row = { code: r.code || "—", subject: r.subject, overall: r.overall };
      m.classes.forEach((c, i) => { row[`c_${i}`] = r.by_class ? r.by_class[c] : null; });
      return row;
    });
    return {
      title: "Class and Gender Analysis",
      meta: [["Classes", m.classes.length || null]],
      excelSheets: [
        { name: "Class Performance", title: "Classes Ranked by Mean", columns: classPerfCols, rows: classRows, note: !classRows.length ? "No registered candidates found." : null },
        { name: "Gender Analysis", title: "Gender Analysis", columns: genderCols, rows: gRows, note: !gRows.length ? "No registered candidates found." : null },
        { name: "Subject Means by Class", title: "Subject Mean (%) by Class", columns: matrixCols, rows: matrixRows, note: !matrixRows.length ? "No subjects with an attached assessment yet." : null },
      ],
      pdfSections: [
        { heading: "Classes ranked by mean", columns: classPerfCols, rows: classRows },
        { heading: "Gender analysis", columns: genderCols, rows: gRows },
        { heading: "Subject mean (%) by class", text: "Marks actually earned only; absent papers are not averaged in.", columns: matrixCols, rows: matrixRows },
      ],
    };
  },

  examComparison(data) {
    const prevName = data.previous_examination?.name || "the earlier examination";
    const st = data.stats || {};
    const S = extras.signed;
    const studentCols = [
      { header: "Admission No", key: "admission_no", width: 14 },
      { header: "Name", key: "name", width: 26 },
      { header: "Class", key: "class", width: 14 },
      { header: "Before (%)", key: "previous_mean", width: 10, percent: true },
      { header: "Now (%)", key: "current_mean", width: 10, percent: true },
      { header: "Change", key: "change_txt", width: 9 },
      { header: "Position before", key: "previous_position", width: 10 },
      { header: "Position now", key: "current_position", width: 10 },
      { header: "Places", key: "movement_txt", width: 9 },
      { header: "Result now", key: "current_result", width: 14 },
    ];
    const studentRows = (data.students || []).map((r) => ({
      ...r,
      class: r.class || "—",
      change_txt: S(r.change),
      movement_txt: S(r.movement),
      previous_position: r.previous_position ?? "—",
      current_result: r.current_result || "—",
    }));
    const subjectCols = [
      { header: "Code", key: "code", width: 8 },
      { header: "Subject", key: "subject", width: 28 },
      { header: "Before (%)", key: "previous_mean", width: 10, percent: true },
      { header: "Now (%)", key: "current_mean", width: 10, percent: true },
      { header: "Change", key: "change_txt", width: 9 },
      { header: "Rank before", key: "previous_rank", width: 10 },
      { header: "Rank now", key: "current_rank", width: 10 },
    ];
    const subjectRows = (data.subjects || []).map((r) => ({ ...r, code: r.code || "—", change_txt: S(r.change), previous_rank: r.previous_rank ?? "—", current_rank: r.current_rank ?? "—" }));
    const meanChange = data.current_mean != null && data.previous_mean != null ? data.current_mean - data.previous_mean : null;
    return {
      title: "Progress Against an Earlier Examination",
      subtitle: `Compared with: ${prevName}`,
      meta: [["Compared", st.compared ?? null]],
      excelSheets: [
        { name: "Candidates", title: `Candidate Progress — compared with ${prevName}`, columns: studentCols, rows: studentRows, note: !studentRows.length ? "No candidates have been scored yet." : null },
        { name: "Subjects", title: `Subject Means — compared with ${prevName}`, columns: subjectCols, rows: subjectRows, note: !subjectRows.length ? "No subjects with an attached assessment yet." : null },
      ],
      pdfSections: [
        { stats: [
          { label: "Examination mean", value: pctTxt(data.current_mean), sub: data.previous_mean != null ? `Before ${data.previous_mean}% (${S(meanChange)})` : null },
          { label: "Candidates compared", value: st.compared ?? 0, sub: st.new_candidates ? `${st.new_candidates} not in the earlier exam` : null },
          { label: "Improved", value: st.improved ?? 0 },
          { label: "Dropped", value: st.dropped ?? 0, sub: st.unchanged ? `${st.unchanged} unchanged` : null },
          { label: "Average change", value: st.average_change != null ? `${S(st.average_change)} points` : "—" },
        ], statsPerRow: 5 },
        { heading: "Subject means", columns: subjectCols, rows: subjectRows },
        { heading: "Candidates", aside: "Most improved first", columns: studentCols, rows: studentRows, pageBreakBefore: studentRows.length > 12 },
      ],
    };
  },
};

/* -------------------------------------------------------------------------
   REPORTS registry — one entry per report type. `handler` is the Express
   handler serving the report's JSON; `params` lists which route params it
   expects; `shape` is one of the SHAPES functions above.
------------------------------------------------------------------------- */
const REPORTS = {
  summary: { handler: getSummaryReport, params: ["mainExamId"], shape: SHAPES.summary },
  "subject-analysis": { handler: getSummaryReport, params: ["mainExamId"], shape: SHAPES.subjectAnalysis },
  "class-ranking": { handler: getSummaryReport, params: ["mainExamId"], shape: SHAPES.classRanking },
  "overall-performance": { handler: getSummaryReport, params: ["mainExamId"], shape: SHAPES.overallPerformance },
  "subject-results": { handler: getSubjectResultsReport, params: ["mainExamId", "subjectId"], shape: SHAPES.subjectResults },
  "student-result": { handler: getStudentResultReport, params: ["mainExamId", "studentId"], shape: SHAPES.studentResult },
  "class-results": { handler: getClassResultsReport, params: ["mainExamId", "classId"], shape: SHAPES.classResults },
  "grade-distribution": { handler: getGradeDistributionReport, params: ["mainExamId"], shape: SHAPES.gradeDistribution },
  "question-analysis": { handler: getQuestionAnalysisReport, params: ["mainExamId", "subjectId"], shape: SHAPES.questionAnalysis },
  "topic-analysis": { handler: getTopicAnalysisReport, params: ["mainExamId", "subjectId"], shape: SHAPES.topicAnalysis },
  "marking-progress": { handler: getMarkingProgressReport, params: ["mainExamId"], shape: SHAPES.markingProgress },
  timetable: { handler: getTimetable, params: ["mainExamId"], shape: SHAPES.timetable },
  "candidate-schedule": { handler: getCandidateScheduleReport, params: ["mainExamId", "studentId"], shape: SHAPES.candidateSchedule },
  "missing-marks": { handler: getMissingMarksReport, params: ["mainExamId"], shape: SHAPES.missingMarks },
  "class-gender-analysis": { handler: getClassGenderReport, params: ["mainExamId"], shape: SHAPES.classGenderAnalysis },
  "exam-comparison": { handler: getExamComparisonReport, params: ["mainExamId"], shape: SHAPES.examComparison },
  // update 26: the analysis reports, all from the examination insights (utils/examInsights.js).
  // Optional query: class / classId (one class) and compare (an earlier examination).
  analysis: { handler: getExamInsights, params: ["mainExamId"], shape: INSIGHT_SHAPES.analysis },
  "class-analysis": { handler: getExamInsights, params: ["mainExamId"], shape: INSIGHT_SHAPES.classAnalysis },
  "subject-top": { handler: getExamInsights, params: ["mainExamId"], shape: INSIGHT_SHAPES.subjectTop },
  "needs-support": { handler: getExamInsights, params: ["mainExamId"], shape: INSIGHT_SHAPES.needsSupport },
  "score-distribution": { handler: getExamInsights, params: ["mainExamId"], shape: INSIGHT_SHAPES.scoreDistribution },
  "individual-analysis": { handler: getInsightsDetail, params: ["mainExamId"], shape: INSIGHT_SHAPES.individualAnalysis },
};

/* Reports a report pack can hold: no subject, class or candidate in the URL. */
const PACK_KEYS = Object.keys(REPORTS).filter((k) => REPORTS[k].params.length === 1);
const QUERY_KEYS = ["class", "classId", "compare"];

/* Builds one report file. Returns { buffer, filename } or { error: { statusCode, data } }.
   Shared by the single-report routes and the report pack (ZIP). */
async function produceExport(req, reportKey, format, routeParams, query) {
  const config = REPORTS[reportKey];
  const pool = req.pool;
  const mainExamId = toInt(routeParams.mainExamId);
  const params = {};
  config.params.forEach((p) => { params[p] = routeParams[p]; });
  const q = {};
  QUERY_KEYS.forEach((k) => { if (query && query[k] != null && query[k] !== "") q[k] = query[k]; });

  const { statusCode, data } = await runHandler(config.handler, { pool, params, query: q });
  if (statusCode !== 200) return { error: { statusCode, data } };

  const [examInfo, institution] = await Promise.all([loadExamHeaderInfo(pool, mainExamId), getInstitutionHeader(pool)]);
  // Institution type: learner / trainee wording, levels or ratings, and no position columns where positions are off (TTC unchanged).
  const shaped = applyProfileToShape(config.shape(data), institution.profile);
  const scopeSlug = data && data.scope ? `-${slug(data.scope)}` : "";
  const filenameBase = `${slug(examInfo.name)}-${reportKey}${scopeSlug}`;

  if (format === "excel") {
    const buffer = await buildReportWorkbook(shaped.excelSheets, {
      schoolName: institution.schoolName,
      examinationName: examInfo.name,
      academicYear: examInfo.academic_year,
    });
    return { buffer, filename: `${filenameBase}.xlsx` };
  }

  // update 16: register the document so its QR code and code can be checked online
  const rowCount = (shaped.pdfSections || []).reduce((n, sec) => n + ((sec && sec.rows) || []).length, 0);
  const extra = QUERY_KEYS.filter((k) => q[k] != null).map((k) => `${k}=${q[k]}`);
  const security = await issueForRequest(req, {
    type: "exam-report",
    ref: [`${mainExamId}:${reportKey}:${Object.values(params).join(":")}`, ...extra].join(":"),
    title: [shaped.title, examInfo.name, data && data.scope ? data.scope : null].filter(Boolean).join(" · "),
    lines: [["Report", shaped.title], ["Examination", examInfo.name], ["Academic year", examInfo.academic_year], ...(data && data.scope ? [["Class", data.scope]] : []), ["Rows", rowCount || null]],
    content: { title: shaped.title, subtitle: shaped.subtitle || null, meta: shaped.meta || [], sections: (shaped.pdfSections || []).map((sec) => ({ h: sec.heading || null, rows: sec.rows || [], stats: sec.stats || [] })) },
  });
  const buffer = await buildReportPdf({
    security,
    institution,
    examinationName: examInfo.name,
    academicYear: examInfo.academic_year,
    reportTitle: shaped.title,
    subtitle: shaped.subtitle,
    meta: shaped.meta,
    landscape: shaped.landscape !== false,
    sections: shaped.pdfSections,
  });
  return { buffer, filename: `${filenameBase}.pdf` };
}

/* Builds one Express handler for a given report key + format ("excel" |
   "pdf"). Registered twice per report in routes/mainExams.js. */
function buildExportHandler(reportKey, format) {
  return async (req, res) => {
    try {
      const mainExamId = toInt(req.params.mainExamId);
      if (!mainExamId) return res.status(400).json({ success: false, message: "Invalid main examination id" });
      const out = await produceExport(req, reportKey, format, req.params, req.query);
      if (out.error) return res.status(out.error.statusCode).json(out.error.data);
      return format === "excel" ? sendExcelBuffer(res, out.buffer, out.filename) : sendPdfBuffer(res, out.buffer, out.filename);
    } catch (err) {
      console.error(`EXPORT REPORT ERROR (${reportKey}/${format}):`, err);
      res.status(500).json({ success: false, message: "Server error generating export" });
    }
  };
}

/* update 26: REPORT PACK — several reports in one ZIP.
   GET /main-exams/:mainExamId/reports/pack?keys=analysis,summary,…&format=pdf|excel|both
   (+ class / classId / compare, passed to every report that uses them).
   Each PDF is registered in Issued documents like a single download. A report
   that cannot be made (e.g. a comparison with no earlier examination) is left
   out and named in READ-ME.txt; the pack fails only if nothing could be made. */
const MAX_PACK = 16;
async function downloadReportPack(req, res) {
  try {
    const mainExamId = toInt(req.params.mainExamId);
    if (!mainExamId) return res.status(400).json({ success: false, message: "Invalid main examination id" });
    const format = ["pdf", "excel", "both"].includes(String(req.query.format)) ? String(req.query.format) : "pdf";
    const keys = [...new Set(String(req.query.keys || "").split(",").map((k) => k.trim()).filter(Boolean))];
    const bad = keys.filter((k) => !PACK_KEYS.includes(k));
    if (!keys.length) return res.status(400).json({ success: false, message: "Choose at least one report for the pack." });
    if (bad.length) return res.status(400).json({ success: false, message: `These reports cannot go in a pack: ${bad.join(", ")}.` });
    if (keys.length > MAX_PACK) return res.status(400).json({ success: false, message: `A pack holds up to ${MAX_PACK} reports.` });

    const JSZip = require("jszip");
    const zip = new JSZip();
    const formats = format === "both" ? ["pdf", "excel"] : [format];
    const made = [];
    const skipped = [];
    for (const key of keys) {
      for (const f of formats) {
        // reports are made one after another: each reads the whole roll, so this keeps memory flat
        const out = await produceExport(req, key, f, req.params, req.query);
        if (out.error) {
          skipped.push(`${key} (${f === "excel" ? "Excel" : "PDF"}): ${(out.error.data && out.error.data.message) || "could not be made"}`);
          break; // the other format would fail for the same reason
        }
        zip.file(out.filename, out.buffer);
        made.push(out.filename);
      }
    }
    if (!made.length) return res.status(400).json({ success: false, message: skipped.join(" ") || "None of the reports could be made." });
    const examInfo = await loadExamHeaderInfo(req.pool, mainExamId);
    zip.file("READ-ME.txt", [
      `Report pack: ${examInfo.name || "Main examination"}${examInfo.academic_year ? ` (${examInfo.academic_year})` : ""}`,
      `Made: ${new Date().toISOString().replace("T", " ").slice(0, 16)} UTC`,
      req.query.class || req.query.classId ? `Class: ${req.query.class || `id ${req.query.classId}`}` : "Scope: all classes",
      "",
      "Files:",
      ...made.map((f) => `  ${f}`),
      ...(skipped.length ? ["", "Not included:", ...skipped.map((x) => `  ${x}`)] : []),
      "",
      "Every PDF carries its own verification code and QR code (Issued documents).",
    ].join("\r\n"));
    const buffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 6 } });
    const name = `${slug(examInfo.name)}-report-pack${req.query.class ? `-${slug(req.query.class)}` : ""}.zip`;
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", require("../utils/contentDisposition").attachment(name, "report-pack"));
    res.setHeader("X-Pack-Files", String(made.length));
    res.setHeader("X-Pack-Skipped", String(skipped.length));
    return res.send(buffer);
  } catch (err) {
    console.error("REPORT PACK ERROR:", err);
    res.status(500).json({ success: false, message: "Server error making the report pack" });
  }
}

module.exports = { REPORTS, SHAPES, PACK_KEYS, buildExportHandler, produceExport, downloadReportPack };
