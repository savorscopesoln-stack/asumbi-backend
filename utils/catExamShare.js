/* =========================================================================
   A TEACHER'S ASSESSMENT THAT COUNTS TOWARDS A MAIN EXAMINATION (update 79)
   A teacher sets an e-assessment (a CAT / test) for a subject and class they teach, picks the students who sit it,
   and can make it count towards a Main Examination: "this assessment is worth N marks of that exam's <subject> mark".

   Rules (the same everywhere; all enforced here):
   - Settings ON THE ASSESSMENT: `e_assessments.counts_to_exam_id` (main_examinations.id) and
     `e_assessments.counts_to_weight` = N (more than 0 and less than 100; empty = does not count).
   - The papers it counts in = every paper (exam_subject_sessions row with an online/paper e-assessment) of that exam
     with the SAME subject. Split papers (Paper 1, Paper 2) each take the same share, so the combined subject mark
     takes it exactly once.
   - Only an APPROVED assessment counts.
   - Final paper percentage, for a student the assessment was set for:
       paper % x (100 - N)/100 + assessment % x N/100        e.g. N = 30: paper 60 %, assessment 80 % -> 66 %
     Set for the student but not sat (or not marked yet) = 0 for the assessment part.
     NOT set for the student (not selected) = the paper counts in full, as before.
     Did not sit the PAPER = absent, as before.
   - Works together with the LMS coursework share of the paper (utils/lmsExamShare.js):
       paper % x (100 - LMS - N)/100 + LMS % x LMS/100 + assessment % x N/100. The shares must stay under 100.
   - "Set for the student" = the picked students (restrict_students = 1), or every active student of the
     assessment's class / year of study when it is open to all of them.
   - The assessment % per student is copied into `e_assessment_exam_cat_marks` (one row per assessment, paper and
     student it was set for) whenever: the settings or the picked students change, the admin approves or rejects
     it, its marks are released, a paper of that subject is added to the exam, or just before the paper's marks are
     released. Copying also rewrites the released report-card marks of the papers concerned.
   - Reports read it through lmsExamShare.effScoreSql, so every exam report, analysis, report card and transcript
     uses the final mark without other changes.
   - Who may change it: the assessment's teacher while it waits for approval (or was rejected; saving sends it back
     for approval); after approval only admins.
   Every query is parameterised.
========================================================================= */
const sql = require("mssql");

const ADMIN_ROLES = ["admin", "sub_admin", "sub_admin_2", "module_admin"];
const OPEN_EXAM_STATUSES = ["draft", "published", "ongoing"];

const posInt = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const isAdmin = (user) => ADMIN_ROLES.includes(String(user?.role || "").toLowerCase());

/* Pure. -> 0 (off) | N between 0 and 100 | null (invalid). Same rule as the LMS share. */
function parseWeight(v) {
  if (v === null || v === undefined || v === "" || v === 0 || v === "0" || v === false) return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n >= 100) return null;
  return round2(n);
}

/* Pure. Final percentage of a paper.
   examPct: the paper %, null = did not sit (stays null).
   lmsPct / lmsWeight: the paper's LMS share (lmsExamShare).
   cats: [{ percent, weight }] the assessments counting in this paper FOR THIS STUDENT (percent null = not sat = 0). */
function blendAll(examPct, lmsPct, lmsWeight, cats = []) {
  if (examPct === null || examPct === undefined || Number.isNaN(Number(examPct))) return null;
  const clamp = (v) => (v === null || v === undefined || Number.isNaN(Number(v)) ? 0 : Math.min(100, Math.max(0, Number(v))));
  const lw = Number(lmsWeight) > 0 && Number(lmsWeight) < 100 ? Number(lmsWeight) : 0;
  const list = (cats || []).filter((c) => Number(c?.weight) > 0);
  const cw = list.reduce((n, c) => n + Number(c.weight), 0);
  if (!lw && !cw) return Number(examPct);
  const paperShare = Math.max(0, 100 - lw - cw);
  return Number(examPct) * paperShare / 100 + clamp(lmsPct) * lw / 100
    + list.reduce((n, c) => n + clamp(c.percent) * Number(c.weight), 0) / 100;
}

/* Pure. Same, from the two sums the SQL hands back: catWeight = sum of N, catPoints = sum of (percent x N). */
function blendWithSums(examPct, lmsPct, lmsWeight, catWeight, catPoints) {
  const w = Number(catWeight) || 0;
  return blendAll(examPct, lmsPct, lmsWeight, w > 0 ? [{ weight: w, percent: (Number(catPoints) || 0) / w }] : []);
}

/* SQL columns for a release query: cat_weight and cat_points of submission `s` in paper `a`. Each is a scalar
   subquery: use in a SELECT list, never inside an aggregate. */
function catSumsSelectSql(s = "s", a = "a") {
  return `(SELECT SUM(CAST(cw.weight AS FLOAT)) FROM e_assessment_exam_cat_marks cw WHERE cw.paper_id = ${a}.id AND cw.student_id = ${s}.student_id) AS cat_weight,
       (SELECT SUM(CAST(ISNULL(cp.cat_percent, 0) AS FLOAT) * CAST(cp.weight AS FLOAT)) FROM e_assessment_exam_cat_marks cp WHERE cp.paper_id = ${a}.id AND cp.student_id = ${s}.student_id) AS cat_points`;
}

/* ------------------------------------------------------------------------------------------------------------ */

async function loadCat(pool, id) {
  const r = await pool.request().input("id", sql.Int, id).query(`
    SELECT ea.id, ea.title, ea.subject, ea.class_id, c.name AS class_name, ea.year_of_study, ea.status, ea.teacher_id,
           ISNULL(ea.restrict_students, 0) AS restrict_students, ISNULL(ea.total_marks, 100) AS total_marks,
           ea.counts_to_exam_id, ea.counts_to_weight, me.name AS exam_name, me.status AS exam_status,
           (SELECT COUNT(*) FROM e_assessment_submissions rs WHERE rs.e_assessment_id = ea.id AND rs.status = 'released') AS released_count
    FROM e_assessments ea
    LEFT JOIN Classes c ON c.id = ea.class_id
    LEFT JOIN main_examinations me ON me.id = ea.counts_to_exam_id
    WHERE ea.id = @id`);
  const a = r.recordset && r.recordset[0];
  if (!a) return null;
  return { ...a, counts_to_weight: a.counts_to_weight == null ? 0 : Number(a.counts_to_weight) };
}

/* The exam's papers with this subject (their own e-assessment ids), never the assessment itself. */
async function papersFor(pool, examId, subject, selfId = 0) {
  if (!posInt(examId) || !String(subject || "").trim()) return [];
  const r = await pool.request().input("m", sql.Int, examId).input("subj", sql.NVarChar, String(subject).trim()).input("self", sql.Int, selfId || 0).query(`
    SELECT DISTINCT xs.e_assessment_id AS paper_id, ISNULL(pe.lms_weight, 0) AS lms_weight
    FROM exam_subject_sessions xs
    JOIN e_assessments pe ON pe.id = xs.e_assessment_id
    WHERE xs.main_examination_id = @m AND xs.e_assessment_id IS NOT NULL AND xs.e_assessment_id <> @self
      AND UPPER(LTRIM(RTRIM(COALESCE(NULLIF(xs.subject, ''), pe.subject)))) = UPPER(LTRIM(RTRIM(@subj)))`);
  return (r.recordset || []).map((x) => ({ paper_id: x.paper_id, lms_weight: Number(x.lms_weight) || 0 }));
}

/* Students the assessment was set for: the picked ones, or every active student of its class / year. */
async function setForStudents(pool, a) {
  if (Number(a.restrict_students) === 1) {
    const r = await pool.request().input("id", sql.Int, a.id)
      .query(`SELECT DISTINCT student_id FROM e_assessment_allowed_students WHERE e_assessment_id = @id`);
    return (r.recordset || []).map((x) => x.student_id);
  }
  const r = await pool.request().input("cls", sql.NVarChar, a.class_name || "").input("y", sql.Int, posInt(a.year_of_study) || 0).query(`
    SELECT id FROM Students
    WHERE ((@cls <> '' AND UPPER(LTRIM(RTRIM(studentClass))) = UPPER(LTRIM(RTRIM(@cls)))) OR (@y > 0 AND yearOfStudy = @y))
      AND (status IS NULL OR LTRIM(RTRIM(status)) = '' OR LOWER(status) = 'active')`);
  return (r.recordset || []).map((x) => x.id);
}

/* Each student's assessment % (the best marked attempt). */
async function catPercents(pool, a) {
  const r = await pool.request().input("id", sql.Int, a.id).query(`
    SELECT student_id, MAX(CAST(score AS FLOAT)) AS score
    FROM e_assessment_submissions
    WHERE e_assessment_id = @id AND score IS NOT NULL AND status IN ('marked', 'released')
    GROUP BY student_id`);
  const total = Number(a.total_marks) > 0 ? Number(a.total_marks) : 100;
  return new Map((r.recordset || []).map((x) => [x.student_id, Math.min(100, Math.max(0, round2((Number(x.score) / total) * 100)))]));
}

/* Rewrites the copied assessment marks of ONE assessment, then the released marks of every paper concerned.
   Returns { papers, students }. Never throws for a missing exam / paper: it just counts nowhere. */
async function refreshCat(pool, catId, { resync } = {}) {
  const id = posInt(catId); if (!id) return { papers: 0, students: 0 };
  const a = await loadCat(pool, id);
  const old = await pool.request().input("id", sql.Int, id)
    .query(`SELECT DISTINCT paper_id FROM e_assessment_exam_cat_marks WHERE cat_id = @id`);
  const touched = new Set((old.recordset || []).map((x) => x.paper_id));
  await pool.request().input("id", sql.Int, id).query(`DELETE FROM e_assessment_exam_cat_marks WHERE cat_id = @id`);

  let papers = [], students = [];
  if (a && String(a.status || "").toLowerCase() === "approved" && a.counts_to_weight > 0 && posInt(a.counts_to_exam_id)) {
    papers = await papersFor(pool, a.counts_to_exam_id, a.subject, a.id);
    if (papers.length) {
      students = await setForStudents(pool, a);
      const pct = await catPercents(pool, a);
      const rows = [];
      for (const p of papers) for (const sid of students) rows.push({ c: id, p: p.paper_id, s: sid, v: pct.has(sid) ? pct.get(sid) : 0, w: a.counts_to_weight });
      for (let i = 0; i < rows.length; i += 500) {
        await pool.request().input("rows", sql.NVarChar(sql.MAX), JSON.stringify(rows.slice(i, i + 500))).query(`
          INSERT INTO e_assessment_exam_cat_marks (cat_id, paper_id, student_id, cat_percent, weight)
          SELECT c, p, s, v, w FROM OPENJSON(@rows) WITH (c INT '$.c', p INT '$.p', s INT '$.s', v DECIMAL(6,2) '$.v', w DECIMAL(5,2) '$.w')`);
      }
      papers.forEach((p) => touched.add(p.paper_id));
    }
  }
  const doResync = resync || require("./lmsExamShare").resyncReleasedMarks;
  for (const pid of touched) {
    try { await doResync(pool, pid); } catch (e) { console.error("EXAM SHARE RESYNC FAILED:", e.message); }
  }
  return { papers: papers.length, students: students.length };
}

/* Every assessment counting in the given exam (optionally only those whose subject matches a paper). */
async function refreshForExam(pool, examId) {
  const m = posInt(examId); if (!m) return 0;
  const r = await pool.request().input("m", sql.Int, m)
    .query(`SELECT id FROM e_assessments WHERE counts_to_exam_id = @m AND ISNULL(counts_to_weight, 0) > 0`);
  for (const x of r.recordset || []) {
    try { await refreshCat(pool, x.id); } catch (e) { console.error("EXAM SHARE REFRESH FAILED:", e.message); }
  }
  return (r.recordset || []).length;
}

/* Before a paper's marks are released: bring in every assessment counting in it (fresh marks and students). */
async function prepareRelease(pool, submissionIds) {
  const ids = [...new Set((submissionIds || []).map(posInt).filter(Boolean))];
  if (!ids.length) return;
  try {
    const r = await pool.request().input("ids", sql.NVarChar(sql.MAX), JSON.stringify(ids)).query(`
      SELECT DISTINCT c.id
      FROM e_assessment_submissions s
      JOIN exam_subject_sessions xs ON xs.e_assessment_id = s.e_assessment_id
      JOIN e_assessments pe ON pe.id = xs.e_assessment_id
      JOIN e_assessments c ON c.counts_to_exam_id = xs.main_examination_id AND ISNULL(c.counts_to_weight, 0) > 0
        AND UPPER(LTRIM(RTRIM(c.subject))) = UPPER(LTRIM(RTRIM(COALESCE(NULLIF(xs.subject, ''), pe.subject))))
      WHERE s.id IN (SELECT CAST(value AS INT) FROM OPENJSON(@ids))`);
    for (const row of r.recordset || []) {
      try { await refreshCat(pool, row.id); } catch (e) { console.error("EXAM SHARE BEFORE RELEASE FAILED:", e.message); }
    }
  } catch (e) { console.error("EXAM SHARE PREPARE RELEASE FAILED:", e.message); }
}

/* After an assessment's marks are released: if it counts in an exam, the exam papers take the released marks. */
async function afterRelease(pool, submissionIds) {
  const ids = [...new Set((submissionIds || []).map(posInt).filter(Boolean))];
  if (!ids.length) return;
  try {
    const r = await pool.request().input("ids", sql.NVarChar(sql.MAX), JSON.stringify(ids)).query(`
      SELECT DISTINCT ea.id FROM e_assessment_submissions s JOIN e_assessments ea ON ea.id = s.e_assessment_id
      WHERE s.id IN (SELECT CAST(value AS INT) FROM OPENJSON(@ids)) AND ISNULL(ea.counts_to_weight, 0) > 0`);
    for (const row of r.recordset || []) await refreshCat(pool, row.id);
  } catch (e) { console.error("EXAM SHARE AFTER RELEASE FAILED:", e.message); }
}

/* Main examinations an assessment can count towards (not yet completed, archived or cancelled). */
async function listOpenExams(pool) {
  const r = await pool.request().query(`
    SELECT id, name, term, academic_year, status FROM main_examinations
    WHERE status IN (${OPEN_EXAM_STATUSES.map((s) => `'${s}'`).join(", ")})
    ORDER BY id DESC`);
  return (r.recordset || []).map((x) => ({ id: x.id, name: x.name, term: x.term || null, academic_year: x.academic_year || null, status: x.status }));
}

/* Checks a new setting. -> { ok: true, examId, weight } | { ok: false, status, message }.
   examId empty or weight 0 = does not count (always fine). */
async function validate(pool, { catId = 0, subject, examId, weight }) {
  const w = parseWeight(weight);
  const m = posInt(examId);
  if (!m || w === 0) return { ok: true, examId: null, weight: null };
  if (w === null) return { ok: false, status: 400, message: "The marks it counts for must be more than 0 and less than 100." };
  const ex = await pool.request().input("m", sql.Int, m).query(`SELECT id, name, status FROM main_examinations WHERE id = @m`);
  const exam = ex.recordset && ex.recordset[0];
  if (!exam) return { ok: false, status: 400, message: "That main examination was not found." };
  if (!OPEN_EXAM_STATUSES.includes(String(exam.status || "").toLowerCase())) {
    return { ok: false, status: 400, message: `"${exam.name}" is ${exam.status}. Pick an examination that has not finished.` };
  }
  const others = await pool.request().input("m", sql.Int, m).input("subj", sql.NVarChar, String(subject || "").trim()).input("self", sql.Int, posInt(catId) || 0).query(`
    SELECT ISNULL(SUM(CAST(counts_to_weight AS FLOAT)), 0) AS w FROM e_assessments
    WHERE counts_to_exam_id = @m AND id <> @self AND ISNULL(counts_to_weight, 0) > 0 AND ISNULL(status, 'pending') <> 'rejected'
      AND UPPER(LTRIM(RTRIM(subject))) = UPPER(LTRIM(RTRIM(@subj)))`);
  const otherW = Number(others.recordset && others.recordset[0] && others.recordset[0].w) || 0;
  const papers = await papersFor(pool, m, subject, posInt(catId) || 0);
  const lmsW = papers.reduce((n, p) => Math.max(n, p.lms_weight), 0);
  if (otherW + lmsW + w >= 100) {
    const parts = [otherW ? `other assessments already count for ${round2(otherW)}` : null, lmsW ? `LMS coursework counts for ${round2(lmsW)}` : null].filter(Boolean).join(" and ");
    return { ok: false, status: 400, message: `Too many marks: ${parts}, so this assessment can count for less than ${round2(100 - otherW - lmsW)} marks of ${subject} in "${exam.name}".` };
  }
  return { ok: true, examId: m, weight: w, exam_name: exam.name, papers: papers.length };
}

/* Who may change how an assessment counts: admins always; its own teacher only before approval. */
function canChange(user, a) {
  if (isAdmin(user)) return { ok: true };
  if (String(user?.role || "").toLowerCase() !== "teacher" || Number(a?.teacher_id) !== Number(user?.id)) {
    return { ok: false, message: "Only the assessment's teacher or an admin can change this." };
  }
  if (String(a?.status || "pending").toLowerCase() === "approved") {
    return { ok: false, message: "The admin has approved this assessment, so only the admin can change how it counts." };
  }
  return { ok: true };
}

/* Saves the setting (after validate). */
async function save(pool, id, { examId, weight }) {
  await pool.request().input("id", sql.Int, id).input("m", sql.Int, examId || null).input("w", sql.Decimal(5, 2), weight || null)
    .query(`UPDATE e_assessments SET counts_to_exam_id = @m, counts_to_weight = @w WHERE id = @id`);
}

module.exports = {
  ADMIN_ROLES, OPEN_EXAM_STATUSES, parseWeight, blendAll, blendWithSums, catSumsSelectSql, loadCat, papersFor, setForStudents,
  catPercents, refreshCat, refreshForExam, prepareRelease, afterRelease, listOpenExams, validate, canChange, save, isAdmin,
};
