/* =========================================================================
   MAIN EXAMINATION — COMBINED RESULTS (every paper of one main exam together)

   Used by the admin "Results and reports" page and the teacher "Subject
   report" page when "Main examination (combined)" is chosen instead of a
   single assessment.

   Same rules as every other main-examination report (utils/examPercentages.js):
   • each paper counts as its PERCENTAGE;
   • a compulsory paper the student is registered for but has no mark for,
     once that paper's marks are RELEASED, is ABSENT and counts as 0;
   • before release a missing mark is PENDING and is not counted;
   • an OPTIONAL paper not sat is left out ("—");
   • split / concurrent papers count once (the paper sat; highest if several);
   • subjects joined under Subject codes & key -> "Combine into" are one column.
   Marks come from the Marks table (released marks only), exactly what the
   student report card shows, so the two always agree.

   Registered = the paper targets the student's class or year of study (the
   rule the exam analytics and the report card use), or the student has a
   mark for it.
========================================================================= */
const sql = require("mssql");
const examPct = require("./examPercentages");
const combine = require("./combinedSubjects");

const compareCodes = (a, b) => {
  if (a && !b) return -1;
  if (!a && b) return 1;
  if (!a && !b) return 0;
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
};
const key = (v) => String(v || "").trim().toLowerCase();

/** Main examinations that have at least one paper attached, newest first. */
async function listCombinableExams(pool) {
  const r = await pool.request().query(`
    SELECT me.id, me.name, me.term, me.academic_year,
           COUNT(ess.id) AS papers,
           SUM(rel.has_marks) AS released_papers
    FROM main_examinations me
    JOIN exam_subject_sessions ess ON ess.main_examination_id = me.id AND ess.e_assessment_id IS NOT NULL
    -- SQL Server refuses a subquery inside SUM() (error 130), which made this list fail and left the
    -- Results page with no main examinations. The EXISTS is worked out per paper first, then summed.
    OUTER APPLY (
      SELECT CASE WHEN EXISTS (
               SELECT 1 FROM Assessments a JOIN Marks m ON m.assessmentId = a.id
               WHERE a.sourceSystem = 'e_assessment' AND a.sourceRefId = ess.e_assessment_id
             ) THEN 1 ELSE 0 END AS has_marks
    ) rel
    GROUP BY me.id, me.name, me.term, me.academic_year
    ORDER BY me.id DESC
  `);
  return r.recordset.map((e) => ({
    id: e.id, name: e.name, term: e.term || null, academic_year: e.academic_year || null,
    papers: Number(e.papers) || 0, released_papers: Number(e.released_papers) || 0,
  }));
}

async function buildCombinedResults(pool, mainExamId) {
  await require("./subjectResolve").healSubjectText(pool); // update 21: renamed subjects (throttled, never throws)
  const exam = (await pool.request().input("id", sql.Int, mainExamId)
    .query(`SELECT id, name, term, academic_year FROM main_examinations WHERE id = @id`)).recordset[0];
  if (!exam) return null;

  const sessions = (await pool.request().input("id", sql.Int, mainExamId).query(`
    SELECT ess.id AS session_id, ess.subject, ess.paper_label, ess.allow_concurrent, ess.report_key,
           ess.report_combine_with, ess.e_assessment_id, ea.total_marks, ea.year_of_study, c.name AS class_name
    FROM exam_subject_sessions ess
    JOIN e_assessments ea ON ea.id = ess.e_assessment_id
    LEFT JOIN Classes c ON c.id = ea.class_id
    WHERE ess.main_examination_id = @id
  `)).recordset;

  const empty = { exam, columns: [], rows: [], papers: sessions.length, released_papers: 0, pending_students: 0 };
  if (!sessions.length) return empty;

  // Subject ids/codes by name (marks store the subject id; sessions store the name).
  const names = [...new Set(sessions.map((s) => String(s.subject || "").trim()).filter(Boolean))];
  const subjReq = pool.request();
  const ph = names.map((n, i) => { subjReq.input(`n${i}`, sql.NVarChar, n); return `@n${i}`; });
  const subjRows = names.length ? (await subjReq.query(`SELECT id, name, code FROM Subjects WHERE name IN (${ph.join(",")})`)).recordset : [];
  const subjByName = new Map(subjRows.map((s) => [key(s.name), s]));
  sessions.forEach((s) => { const sub = subjByName.get(key(s.subject)); s.subject_id = sub?.id ?? null; s.code = sub?.code ?? null; });
  sessions.sort((a, b) => compareCodes(a.code, b.code) || String(a.subject).localeCompare(String(b.subject)) || a.session_id - b.session_id);

  // Released marks of every paper (a resit kept-best can leave two rows: keep the higher).
  const eReq = pool.request();
  const eids = [...new Set(sessions.map((s) => s.e_assessment_id))];
  const eph = eids.map((v, i) => { eReq.input(`e${i}`, sql.Int, v); return `@e${i}`; });
  const marks = (await eReq.query(`
    SELECT m.studentId, m.score, m.percentage, a.sourceRefId AS eid
    FROM Marks m
    JOIN Assessments a ON a.id = m.assessmentId AND a.sourceSystem = 'e_assessment'
    WHERE a.sourceRefId IN (${eph.join(",")})
  `)).recordset;
  const markBy = new Map(); // `${studentId}:${eid}` -> { score, percentage }
  const released = new Set();
  marks.forEach((m) => {
    released.add(Number(m.eid));
    const k = `${m.studentId}:${m.eid}`;
    const cur = markBy.get(k);
    if (!cur || Number(m.percentage ?? -1) > Number(cur.percentage ?? -1)) markBy.set(k, m);
  });
  const markedStudents = new Set(marks.map((m) => Number(m.studentId)));

  // Candidates: students in a targeted class / year, plus anyone with a mark.
  const classNames = new Set(sessions.map((s) => key(s.class_name)).filter(Boolean));
  const years = new Set(sessions.map((s) => s.year_of_study).filter((y) => y != null).map(Number));
  const students = (await pool.request().query(`SELECT id, name, admissionNo, studentClass, yearOfStudy FROM Students`)).recordset
    .filter((st) => markedStudents.has(Number(st.id)) || classNames.has(key(st.studentClass)) || (st.yearOfStudy != null && years.has(Number(st.yearOfStudy))));

  const gradingSystem = await examPct.loadGradingSystem(pool);
  const isOptional = await examPct.loadOptionalMatcher(pool);
  const combineMap = combine.buildCombineMap(sessions.map((s) => ({ session_id: s.session_id, report_combine_with: s.report_combine_with })));
  const byId = new Map(sessions.map((s) => [s.session_id, s]));

  const columns = combine.planFold(sessions.map((s) => s.session_id), combineMap).map((p) => {
    const main = byId.get(p.pid);
    const members = p.combined ? p.members.map((id) => byId.get(id)) : [main];
    return {
      key: main.session_id,
      subject: p.combined ? combine.combinedLabel(members, main) : main.subject,
      subject_id: main.subject_id,
      code: main.code,
      paper_label: p.combined ? null : main.paper_label || null,
      optional: members.every((m) => isOptional(m.subject)),
      split_group: examPct.splitGroupKey(main),
      combined: !!p.combined,
      released: members.some((m) => released.has(Number(m.e_assessment_id))),
    };
  });
  const colByKey = new Map(columns.map((c) => [c.key, c]));

  let pendingStudents = 0;
  const rows = [];
  students.forEach((st) => {
    const cells = sessions.map((s) => {
      const mark = markBy.get(`${st.id}:${s.e_assessment_id}`);
      const registered = !!mark
        || (s.class_name && key(s.class_name) === key(st.studentClass))
        || (s.year_of_study != null && st.yearOfStudy != null && Number(s.year_of_study) === Number(st.yearOfStudy));
      const optional = isOptional(s.subject);
      const rel = released.has(Number(s.e_assessment_id));
      const base = { session_id: s.session_id, total_marks: s.total_marks, optional };
      if (!registered) return { ...base, not_registered: true, score: null, absent: false };
      if (mark) {
        // Marks.percentage is authoritative (it already reflects the paper's total).
        const pct = mark.percentage != null ? examPct.round2(mark.percentage) : undefined;
        return { ...base, not_registered: false, score: mark.score, ...(pct !== undefined ? { percentage: pct } : {}), absent: false };
      }
      return { ...base, not_registered: false, score: null, absent: rel && !optional, pending: !rel && !optional };
    });
    if (cells.every((c) => c.not_registered)) return;

    const counted = [];
    const folded = combine.foldCells(cells, combineMap).map((c) => {
      const col = colByKey.get(c.session_id);
      if (c.not_registered) return { key: col.key, status: "n/a", percentage: null };
      const percentage = combine.cellPercentage(c);
      const sat = c.combined ? !!c.sat : c.score != null;
      let status = sat ? "sat" : c.absent ? "absent" : (c.pending || (c.combined && percentage == null && !c.optional)) ? "pending" : "optional";
      if (percentage != null) counted.push({ percentage, group: col.split_group, sat, key: col.key });
      return { key: col.key, status, percentage };
    });
    const countedItems = examPct.countedWithoutSplitDuplicates(counted);
    const countedKeys = new Set(countedItems.map((x) => x.key));
    folded.forEach((f) => {
      f.counted = countedKeys.has(f.key);
      // The other paper of a split subject whose sat paper is the one counted: nothing is missing.
      if (!f.counted && f.percentage != null && colByKey.get(f.key).split_group) f.status = f.status === "sat" ? "sat_not_counted" : "spare";
    });
    const sum = examPct.summarisePercentages(countedItems, gradingSystem);
    if (sum.average == null) { pendingStudents++; return; }
    rows.push({
      student_id: st.id, name: st.name, admission_no: st.admissionNo, student_class: st.studentClass,
      cells: folded, total: sum.total, possible: sum.possible, average: sum.average, counted: countedItems.length,
    });
  });
  rows.sort((a, b) => b.average - a.average || String(a.name).localeCompare(String(b.name)));

  return {
    exam, columns, rows,
    papers: sessions.length,
    released_papers: sessions.filter((s) => released.has(Number(s.e_assessment_id))).length,
    pending_students: pendingStudents,
  };
}

module.exports = { listCombinableExams, buildCombinedResults };
