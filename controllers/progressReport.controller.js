/* =========================================================================
   LEARNER PROGRESS REPORT (all examinations, compared)
   One page per learner covering EVERY main examination they have released
   marks for: the average, result and points of each exam with the change
   from the one before, every subject (learning area / unit) across the
   exams with its change against the previous exam it was sat in, the trend,
   the best and the mean, and a plain-language remark.

   Numbers come from the same released-marks chain as the transcript and
   the report card (buildTranscripts with view: true), so the three can
   never disagree. The institution type decides the wording (learner /
   trainee, learning area / unit), the level cells (EE1, ratings, grades)
   and whether class positions appear at all (only when positions are on).

   Mounted at /api/progress-reports (server.js): protect + page "Reports".
     GET /        ?scope=student&studentId=  |  ?scope=class&className=  [&year=]   JSON for the screen
     GET /pdf     same query                                             one PDF, a page per learner
     GET /excel   same query                                             class workbook (averages matrix + subjects)
========================================================================= */
const sql = require("mssql");
const { buildTranscripts } = require("./transcript.controller");
const { getInstitutionHeader, buildReportPdf, sendPdfBuffer, buildReportWorkbook, sendExcelBuffer } = require("../utils/reportExport");
const { buildProgress, progressRemarks, rankAverages } = require("../utils/progressCompare");
const { documentWords } = require("../utils/profileWording");

const toInt = (v) => { const n = Number.parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };
const slug = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
const signed = (n) => (n == null ? "—" : n > 0 ? `+${n}` : String(n));
const TREND = { up: "Improved", down: "Dropped", steady: "Same" };
const MAX_EXAM_COLUMNS = 8;

/* Everything for a selection. -> { ok, institution, profile, words, className, learners:[{ student, progress, remarks }] } | { ok:false, status, message } */
async function loadProgress(pool, query) {
  const scope = query.scope === "class" ? "class" : "student";
  let className = query.className ? String(query.className).trim() : null;
  const studentId = toInt(query.studentId);
  if (scope === "student" && !studentId) return { ok: false, status: 400, message: "Choose a learner." };
  if (scope === "class" && !className) return { ok: false, status: 400, message: "Choose a class." };

  const institution = await getInstitutionHeader(pool);
  const profile = institution.profile;
  const words = documentWords(profile);

  if (scope === "student") {
    const st = (await pool.request().input("id", sql.Int, studentId).query(`SELECT id, studentClass FROM Students WHERE id = @id`)).recordset[0];
    if (!st) return { ok: false, status: 404, message: "Learner not found." };
    className = st.studentClass || null;
  }

  // The whole class is loaded when positions are on (they rank within the class) or for a class report.
  const wholeClass = !!className && (scope === "class" || profile.showPositions);
  const built = await buildTranscripts(pool, wholeClass
    ? { scope: "class", className, view: true, withIds: true }
    : { scope: "student", studentId, view: true, withIds: true });
  if (!built.ok) return { ok: false, status: built.status, message: built.message };

  let pages = built.view.students;
  // Optional: one academic year only (default: every examination the learner has sat).
  const year = toInt(query.year);
  if (year) pages = pages.map((p) => ({ ...p, exams: (p.exams || []).filter((e) => Number(e.academic_year) === year) })).filter((p) => p.exams.length);
  let positions = null;
  if (profile.showPositions) {
    // examId -> Map(studentId -> {position, size})
    const perExam = new Map();
    pages.forEach((p) => p.exams.forEach((e) => {
      const id = Number(e.mainExaminationId);
      if (!perExam.has(id)) perExam.set(id, new Map());
      perExam.get(id).set(Number(p.student.id), e.average);
    }));
    positions = new Map([...perExam.entries()].map(([id, avgs]) => [id, rankAverages(avgs)]));
  }
  if (scope === "student") pages = pages.filter((p) => Number(p.student.id) === studentId);
  if (!pages.length) return { ok: false, status: 404, message: "No released examination results for this selection yet." };

  const learners = pages.map((p) => {
    const sid = Number(p.student.id);
    const posFor = positions ? new Map([...positions.entries()].map(([id, m]) => [id, m.get(sid) || null])) : null;
    const progress = buildProgress(p, { showPositions: profile.showPositions, positions: posFor, totals: profile.totals });
    return { student: p.student, progress, remarks: progressRemarks(progress, words) };
  });
  return { ok: true, institution, profile, words, className, scope, branding: built.view.branding, learners };
}

/* "68 ME1" on a levels scale, "68" on the TTC scale; AB / — otherwise. */
const cellText = (c, profile) => {
  if (!c) return "—";
  if (c.absent) return "AB";
  if (c.pct == null) return "—";
  return profile.isTtc || !c.grade ? String(c.pct) : `${c.pct} ${c.grade}`;
};

const shortExam = (name) => (String(name || "").length > 18 ? `${String(name).slice(0, 17)}…` : String(name || ""));

/* PDF/Excel sections for one learner. */
function learnerSections(L, ctx, first) {
  const { profile, words } = ctx;
  const { student, progress, remarks } = L;
  const o = progress.overall;
  const exams = progress.exams;
  const shown = exams.slice(-MAX_EXAM_COLUMNS);
  const offset = exams.length - shown.length;
  const pointsCol = profile.totals === "points" || profile.totals === "gpa";
  const latestPos = [...exams].reverse().find((e) => e.position != null);

  const examCols = [
    { header: "Examination", key: "name", width: 30 },
    { header: "Term", key: "term", width: 10 },
    { header: "Year", key: "year", width: 8 },
    { header: "Average (%)", key: "average", width: 11, percent: true },
    { header: "Change", key: "change", width: 9 },
    { header: profile.layout === "competence" ? "Competence" : "Result", key: "result", width: 20 },
    ...(pointsCol ? [{ header: words.pointsLabel, key: "points", width: 11 }] : []),
    ...(profile.showPositions ? [{ header: "Class position", key: "position", width: 12 }] : []),
  ];
  const examRows = exams.map((e) => ({
    name: e.name, term: e.term || "—", year: e.year || "—", average: e.average, change: signed(e.change), result: e.result,
    points: e.points ?? "—", position: e.position != null ? `${e.position} of ${e.classSize}` : "—",
  }));

  const subjCols = [
    { header: words.subject, key: "name", width: 26 },
    ...shown.map((e, i) => ({ header: shortExam(e.name), key: `e${i}`, width: 11 })),
    { header: "Change", key: "change", width: 8 },
    { header: "Trend", key: "trend", width: 9 },
    { header: "Best", key: "best", width: 8 },
    { header: "Mean", key: "mean", width: 8 },
  ];
  const subjRows = progress.subjects.map((s) => {
    const row = { name: s.name, change: signed(s.change), trend: TREND[s.trend] || "—", best: s.best ? s.best.pct : "—", mean: s.mean ?? "—" };
    shown.forEach((_, i) => { row[`e${i}`] = cellText(s.cells[i + offset], profile); });
    return row;
  });

  return [
    {
      heading: student.name || words.Learner,
      aside: [student.admissionNo && `Adm. ${student.admissionNo}`, student.studentClass, student.yearOfStudy && `Year ${student.yearOfStudy}`].filter(Boolean).join(" · "),
      pageBreakBefore: !first,
      stats: [
        { label: "Examinations", value: o.examsCount },
        { label: "Latest average", value: o.latest ? `${o.latest.average}%` : "—", sub: o.latest ? o.latest.name : null },
        { label: "Change from last", value: signed(o.changeSinceLast), sub: TREND[o.trend] || null },
        { label: "Best examination", value: o.best ? `${o.best.average}%` : "—", sub: o.best ? o.best.name : null },
        profile.showPositions && latestPos
          ? { label: "Latest class position", value: `${latestPos.position} of ${latestPos.classSize}` }
          : { label: "Change since first", value: signed(o.changeSinceFirst), sub: o.first ? o.first.name : null },
      ],
      statsPerRow: 5,
    },
    { heading: "Examinations compared", columns: examCols, rows: examRows },
    {
      heading: `${words.subject === "Subject" ? "Subjects" : (profile.terms?.subjects || "Subjects")} across examinations`,
      aside: offset > 0 ? `Latest ${shown.length} of ${exams.length} examinations` : "Change: against the previous exam sat",
      columns: subjCols, rows: subjRows,
    },
    { heading: "Remarks", text: remarks },
    { signatures: [`Class ${String(profile.terms?.teacher || "teacher").toLowerCase()}`, "Principal", "Parent / guardian"] },
  ];
}

const sendFail = (res, r) => res.status(r.status || 500).json({ success: false, message: r.message || "Could not build the progress report" });

const getProgress = async (req, res) => {
  try {
    const r = await loadProgress(req.pool, req.query || {});
    if (!r.ok) return sendFail(res, r);
    res.set("Cache-Control", "no-store");
    res.json({
      profile: { key: r.profile.key, layout: r.profile.layout, totals: r.profile.totals, showPositions: r.profile.showPositions, terms: r.profile.terms },
      words: r.words, className: r.className, scope: r.scope, branding: r.branding, learners: r.learners,
    });
  } catch (err) {
    console.error("PROGRESS REPORT:", err);
    res.status(500).json({ success: false, message: "Could not build the progress report" });
  }
};

const downloadProgressPdf = async (req, res) => {
  try {
    const r = await loadProgress(req.pool, req.query || {});
    if (!r.ok) return sendFail(res, r);
    const sections = r.learners.flatMap((L, i) => learnerSections(L, r, i === 0));
    const one = r.scope === "student";
    // update 16: registered so the QR code and code can be checked online
    const security = await require("../utils/docKit/registry").issueForRequest(req, {
      type: "progress-report",
      ref: one ? `student:${r.learners[0].student.id ?? r.learners[0].student.name}:${toInt(req.query?.year) || "all"}` : `class:${r.className}:${toInt(req.query?.year) || "all"}`,
      title: `${r.words.Learner} Progress Report`,
      holderName: one ? r.learners[0].student.name : null,
      lines: [["Scope", one ? r.words.Learner : `${r.words.className} ${r.className}`], ["Learners", r.learners.length], ["Year", toInt(req.query?.year) || "All years"]],
      content: sections.map((sec) => ({ h: sec.heading || null, rows: sec.rows || [], stats: sec.stats || [], fields: sec.fields || [] })),
    });
    const buffer = await buildReportPdf({
      security,
      institution: r.institution,
      examinationName: toInt(req.query?.year) ? "Examinations" : "All examinations",
      academicYear: toInt(req.query?.year),
      reportTitle: `${r.words.Learner} Progress Report`,
      subtitle: one ? r.learners[0].student.name : `${r.words.className}: ${r.className} · ${r.learners.length} ${r.words.learners}`,
      sections,
      // Portrait fits a learner's whole progress on one page; many exam columns need landscape.
      landscape: r.learners.some((L) => Math.min(L.progress.exams.length, MAX_EXAM_COLUMNS) > 5),
    });
    const base = one ? `progress-report-${r.learners[0].student.name}` : `progress-reports-${r.className}`;
    return sendPdfBuffer(res, buffer, `${slug(base) || "progress-report"}.pdf`);
  } catch (err) {
    console.error("PROGRESS REPORT PDF:", err);
    res.status(500).json({ success: false, message: "Could not build the progress report" });
  }
};

/* Class workbook: learners x examinations (averages) and every subject change. */
const downloadProgressExcel = async (req, res) => {
  try {
    const r = await loadProgress(req.pool, req.query || {});
    if (!r.ok) return sendFail(res, r);
    const examNames = [];
    r.learners.forEach((L) => L.progress.exams.forEach((e) => { if (!examNames.includes(e.name)) examNames.push(e.name); }));
    const avgCols = [
      { header: "Admission No", key: "adm", width: 16 }, { header: "Name", key: "name", width: 26 },
      ...examNames.map((n, i) => ({ header: n, key: `x${i}`, width: 14, percent: true })),
      { header: "Change since previous", key: "chg", width: 12 }, { header: "Trend", key: "trend", width: 10 },
    ];
    const avgRows = r.learners.map((L) => {
      const row = { adm: L.student.admissionNo, name: L.student.name, chg: signed(L.progress.overall.changeSinceLast), trend: TREND[L.progress.overall.trend] || "—" };
      examNames.forEach((n, i) => { const e = L.progress.exams.find((x) => x.name === n); row[`x${i}`] = e ? e.average : null; });
      return row;
    });
    const subjCols = [
      { header: "Admission No", key: "adm", width: 16 }, { header: "Name", key: "name", width: 26 }, { header: r.words.subject, key: "subject", width: 26 },
      { header: "Previous", key: "prev", width: 10 }, { header: "Latest", key: "latest", width: 10 }, { header: "Change", key: "chg", width: 10 },
      { header: "Trend", key: "trend", width: 10 }, { header: "Best", key: "best", width: 8 }, { header: "Mean", key: "mean", width: 8 },
    ];
    const subjRows = r.learners.flatMap((L) => L.progress.subjects.map((s) => ({
      adm: L.student.admissionNo, name: L.student.name, subject: s.name, prev: s.previous ?? "—", latest: s.latest ?? "—",
      chg: signed(s.change), trend: TREND[s.trend] || "—", best: s.best ? s.best.pct : "—", mean: s.mean ?? "—",
    })));
    const buffer = await buildReportWorkbook([
      { name: "Averages by exam", title: `${r.words.Learner} averages across examinations`, columns: avgCols, rows: avgRows },
      { name: "Subject changes", title: `${r.words.subject} change against the previous examination`, columns: subjCols, rows: subjRows },
    ], { schoolName: r.institution.schoolName, examinationName: "All examinations", academicYear: null });
    const base = r.scope === "student" ? `progress-${r.learners[0].student.name}` : `progress-${r.className}`;
    return sendExcelBuffer(res, buffer, `${slug(base) || "progress"}.xlsx`);
  } catch (err) {
    console.error("PROGRESS REPORT EXCEL:", err);
    res.status(500).json({ success: false, message: "Could not build the progress workbook" });
  }
};

module.exports = { loadProgress, learnerSections, getProgress, downloadProgressPdf, downloadProgressExcel };
