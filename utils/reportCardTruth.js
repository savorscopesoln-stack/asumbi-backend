/* =========================================================================
   REPORT CARD TRUTH (update 17, report overhaul Phase 2)

   The report card is laid out in the browser (it knows the institution
   profile, the grading columns, the competencies...). From Phase 2 the PDF
   itself is drawn by the server in the Savannah house style and registered
   in the document registry, so the printed QR code must only ever vouch for
   figures the SERVER knows to be true. This module is that source of truth:

   - studentRow:       name / class / photo straight from Students
   - scopedMarks:      the marks the report card may show (same scope as
                       GET /api/student/marks?reportCard=1)
   - positionsFor:     class and overall positions (moved here from the
                       /api/student/positions handler, which now calls it)
   - checkCard:        compares what the browser wants printed with the
                       database; any changed mark is refused.
========================================================================= */
const sql = require("mssql");
const { getReportCardSource } = require("./reportCardSource");
const { annotateSplitSubjects, countedSubjectsClause } = require("./reportFormSubjects");

const scopeClause = (source) => (source.mode === "assessment"
  ? "a.sourceRefId = @sourceId"
  : `a.sourceRefId IN (SELECT ess.e_assessment_id FROM exam_subject_sessions ess
                        WHERE ess.main_examination_id = @sourceId AND ess.e_assessment_id IS NOT NULL)`);

async function studentRow(pool, studentId) {
  const r = await pool.request().input("id", sql.Int, studentId)
    .query(`SELECT TOP 1 * FROM Students WHERE id = @id`);
  const s = r.recordset[0];
  if (!s) return null;
  return {
    id: s.id,
    name: s.name || [s.firstName, s.lastName].filter(Boolean).join(" ") || null,
    admissionNo: s.admissionNo || s.admission_no || null,
    className: s.studentClass || s.className || s.class || null,
    photoUrl: s.photoUrl || s.photo_url || null,
  };
}

async function scopedMarks(pool, studentId, source = null) {
  const src = source || await getReportCardSource(pool);
  if (src.mode === "none") return { source: src, marks: [] };
  const r = await pool.request()
    .input("studentId", sql.Int, studentId)
    .input("sourceId", sql.Int, src.id)
    .query(`
      SELECT m.subjectId, s.name AS subjectName, s.code AS subjectCode, m.percentage
      FROM Marks m
      JOIN Subjects s ON s.id = m.subjectId
      JOIN Assessments a ON a.id = m.assessmentId AND a.sourceSystem = 'e_assessment' AND ${scopeClause(src)}
      WHERE m.studentId = @studentId
      ORDER BY m.createdAt DESC`);
  // newest mark per subject wins (the browser does the same with its subject map)
  const seen = new Set();
  const marks = [];
  r.recordset.forEach((m) => {
    const k = String(m.subjectName || "").toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    marks.push({ subjectId: m.subjectId, subjectName: m.subjectName, subjectCode: m.subjectCode, percentage: m.percentage == null ? null : Number(m.percentage) });
  });
  return { source: src, marks };
}

/* Positions on the report-card source. Ties share a competition rank (1, 1, 3).
   Optional subjects and subjects not on the report form never count; a split
   subject counts once (the paper that was sat). */
async function positionsFor(pool, studentId, source = null) {
  const empty = { classPosition: null, overallPosition: null, classRankedCount: 0, overallRankedCount: 0, averageScore: null };
  const src = source || await getReportCardSource(pool);
  if (src.mode === "none") return empty;
  const countedClause = await countedSubjectsClause(pool, src, "m.subjectId");
  const annotated = await annotateSplitSubjects(pool, src);
  const groupBySubjectId = new Map();
  (annotated.subjects || []).forEach((s) => { if (s.id != null && s.split_group) groupBySubjectId.set(Number(s.id), s.split_group); });
  const marksResult = await pool.request()
    .input("sourceId", sql.Int, src.id)
    .query(`
      SELECT st.id AS studentId, st.studentClass, m.subjectId, m.percentage
      FROM Students st
      INNER JOIN Marks m ON m.studentId = st.id
      INNER JOIN Assessments a
        ON a.id = m.assessmentId
       AND a.sourceSystem = 'e_assessment'
       AND ${scopeClause(src)}
      WHERE ISNULL(st.status, '') <> 'graduated'
        AND m.percentage IS NOT NULL
        ${countedClause}
    `);
  const examPct = require("./examPercentages");
  const perStudent = new Map();
  marksResult.recordset.forEach((r) => {
    if (!perStudent.has(r.studentId)) perStudent.set(r.studentId, { studentId: r.studentId, studentClass: r.studentClass, items: [] });
    perStudent.get(r.studentId).items.push({ percentage: Number(r.percentage), group: groupBySubjectId.get(Number(r.subjectId)) || null, sat: true });
  });
  const averages = [...perStudent.values()].map((st) => {
    const counted = examPct.countedWithoutSplitDuplicates(st.items);
    return { studentId: st.studentId, studentClass: st.studentClass, averageScore: counted.length ? counted.reduce((a, x) => a + x.percentage, 0) / counted.length : null };
  }).filter((x) => x.averageScore != null);
  const rankOf = (list, value) => 1 + list.filter((x) => x.averageScore > value).length;
  const mine = averages.find((x) => Number(x.studentId) === Number(studentId));
  if (!mine) return empty;
  const sameClass = averages.filter((x) => x.studentClass === mine.studentClass);
  return {
    classPosition: rankOf(sameClass, mine.averageScore),
    overallPosition: rankOf(averages, mine.averageScore),
    classRankedCount: sameClass.length,
    overallRankedCount: averages.length,
    averageScore: mine.averageScore,
  };
}

const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();

/* Pure. card.subjects: [{ name, score }] from the browser; marks: scopedMarks().marks.
   A mark may differ by less than 1 (the browser rounds to whole marks, the database keeps decimals).
   Returns { ok, problems: [string] }. */
function checkCard(card, marks) {
  const byName = new Map((marks || []).map((m) => [norm(m.subjectName), m]));
  const problems = [];
  (card.subjects || []).forEach((s) => {
    const db = byName.get(norm(s.name));
    const has = s.score !== null && s.score !== undefined && s.score !== "";
    if (has) {
      const v = Number(s.score);
      if (!db || db.percentage == null) problems.push(`${s.name}: no mark on record`);
      else if (!Number.isFinite(v) || Math.abs(v - db.percentage) >= 1) problems.push(`${s.name}: mark differs from the record`);
    } else if (db && db.percentage != null) {
      problems.push(`${s.name}: a mark is on record but none was sent`);
    }
  });
  return { ok: problems.length === 0, problems };
}

module.exports = { studentRow, scopedMarks, positionsFor, checkCard, scopeClause };
