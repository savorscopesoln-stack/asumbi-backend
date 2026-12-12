/* =========================================================================
   LMS COURSEWORK SHARE IN AN ASSESSMENT
   An e-assessment (a standalone CAT/test, or a Main Examination paper) can take
   part of its mark from the LMS, e.g. "LMS coursework 30%, this paper 70%".

   Rules (the same everywhere; all enforced here):
   - The share is set ON THE ASSESSMENT: `e_assessments.lms_weight` (more than 0 and less than 100; empty = off)
     and the linked LMS courses `e_assessments.lms_course_ids` (JSON list of lms_courses.id).
     Only published or archived courses of the SAME subject can be linked. "auto" links the
     courses of that subject for the assessment's class (or every class in its year of study),
     from the most recent academic year that has one.
   - The LMS mark of a student = the COURSE TOTAL the student can see in the LMS (released items,
     visible grades, the course's own categories and weights; utils/lmsGradeCalc.computeTotal),
     capped at 100. Enrolled in two linked courses = the average of the two.
   - The LMS marks are copied into `e_assessment_lms_marks` (a snapshot):
       * when the share is saved,
       * automatically just before the FIRST mark of the assessment is released,
       * whenever staff press "Refresh LMS marks".
     After the first release the snapshot only changes when someone refreshes it, so released
     results never move on their own. Refreshing (or changing the share) after release also
     rewrites the released report-card marks of that assessment.
   - Final percentage = paper % x (100 - share)/100 + LMS % x share/100.
     A student with NO LMS mark (not enrolled, nothing graded) gets 0 for the LMS part.
     A student who did not sit the paper stays absent (AB / 0) exactly as before.
   - Reports show the FINAL mark only. The marked script (question by question) still shows the
     paper marks.
   - Who may change it: admins, and the assessment's teacher / question setters until the first
     mark is released. After release only admins.
   Every query is parameterised.
========================================================================= */
const sql = require("mssql");
const { planRows } = require("./lmsGradebookResults");

const ADMIN_ROLES = ["admin", "sub_admin", "sub_admin_2", "module_admin"];
const STAFF_ROLES = [...ADMIN_ROLES, "teacher"];
const MAX_COURSES = 20;
const MAX_LEARNERS = 2000;
const MAX_CELLS = 100000;

const posInt = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const norm = (v) => String(v || "").replace(/\s+/g, " ").trim().toLowerCase();

/* SQL expression: the submission's score with the LMS share applied. It holds a subquery, so never put it
   straight inside AVG / SUM / MIN / MAX / COUNT (SQL Server error 130): select it in a derived table or CTE
   first and aggregate that column (tests/sqlAggregateSubquery.test.js checks this).
   The submission's score with the LMS share applied, in the SAME units as the
   score (out of the paper's total_marks), so every existing `score / total_marks * 100` formula
   gives the final percentage. `s` = e_assessment_submissions alias, `ea` = e_assessments alias. */
function effScoreSql(s = "s", ea = "ea") {
  // update 79: also a teacher's assessment that counts towards this Main Examination paper (utils/catExamShare.js):
  // its share N per student comes from e_assessment_exam_cat_marks; no row for the student = the paper counts in full.
  const catW = `ISNULL((SELECT SUM(CAST(cw.weight AS FLOAT)) FROM e_assessment_exam_cat_marks cw
                WHERE cw.paper_id = ${ea}.id AND cw.student_id = ${s}.student_id), 0)`;
  const catPts = `ISNULL((SELECT SUM(CAST(ISNULL(cp.cat_percent, 0) AS FLOAT) * CAST(cp.weight AS FLOAT)) FROM e_assessment_exam_cat_marks cp
                WHERE cp.paper_id = ${ea}.id AND cp.student_id = ${s}.student_id), 0)`;
  return `(CASE WHEN ${s}.score IS NOT NULL AND ${ea}.total_marks > 0 AND (ISNULL(${ea}.lms_weight, 0) > 0
        OR EXISTS (SELECT 1 FROM e_assessment_exam_cat_marks cx WHERE cx.paper_id = ${ea}.id AND cx.student_id = ${s}.student_id))
    THEN ROUND(CAST(${s}.score AS FLOAT) * (CASE WHEN 100.0 - ISNULL(${ea}.lms_weight, 0) - ${catW} > 0
                                             THEN 100.0 - ISNULL(${ea}.lms_weight, 0) - ${catW} ELSE 0 END) / 100.0
      + ISNULL((SELECT TOP 1 CAST(lmx.lms_percent AS FLOAT) FROM e_assessment_lms_marks lmx
                WHERE lmx.e_assessment_id = ${ea}.id AND lmx.student_id = ${s}.student_id), 0)
        * ${ea}.total_marks * ISNULL(${ea}.lms_weight, 0) / 10000.0
      + ${catPts} * ${ea}.total_marks / 10000.0, 2)
    ELSE ${s}.score END)`;
}

/* Pure. Final percentage from the paper percentage, the LMS percentage (null = none) and the share. */
function blendPercent(examPct, lmsPct, weight) {
  if (examPct === null || examPct === undefined || Number.isNaN(Number(examPct))) return null;
  const w = Number(weight) || 0;
  if (!(w > 0 && w < 100)) return Number(examPct);
  const l = lmsPct === null || lmsPct === undefined || Number.isNaN(Number(lmsPct)) ? 0 : Math.min(100, Math.max(0, Number(lmsPct)));
  return Number(examPct) * (100 - w) / 100 + l * w / 100;
}

/* Pure. -> 0 (off) | a share between 0 and 100 | null (invalid). */
function parseWeight(v) {
  if (v === null || v === undefined || v === "" || v === 0 || v === "0") return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n >= 100) return null;
  return round2(n);
}

function parseCourseIds(raw) {
  if (Array.isArray(raw)) return [...new Set(raw.map(posInt).filter(Boolean))];
  if (!raw) return [];
  try { const j = JSON.parse(raw); return Array.isArray(j) ? [...new Set(j.map(posInt).filter(Boolean))] : []; } catch { return []; }
}

async function loadAssessment(pool, eid) {
  const r = await pool.request().input("id", sql.Int, eid).query(`
    SELECT ea.id, ea.title, ea.subject, ea.class_id, c.name AS class_name, ea.year_of_study, ea.total_marks, ea.teacher_id,
           ea.lms_weight, ea.lms_course_ids, ea.lms_pulled_at,
           (SELECT TOP 1 id FROM Subjects WHERE name = ea.subject) AS subject_id,
           (SELECT COUNT(*) FROM e_assessment_submissions sx WHERE sx.e_assessment_id = ea.id AND sx.status = 'released') AS released_count
    FROM e_assessments ea
    LEFT JOIN Classes c ON c.id = ea.class_id
    WHERE ea.id = @id`);
  const a = r.recordset && r.recordset[0];
  if (!a) return null;
  return { ...a, lms_weight: a.lms_weight == null ? 0 : Number(a.lms_weight), course_ids: parseCourseIds(a.lms_course_ids), released_count: Number(a.released_count) || 0 };
}

/* -> { ok } | { ok:false, status, message } */
async function checkCanManage(pool, user, a) {
  const role = user && user.role;
  if (ADMIN_ROLES.includes(role)) return { ok: true };
  if (role !== "teacher") return { ok: false, status: 403, message: "Not allowed." };
  const tid = posInt(user.id);
  let mine = a.teacher_id != null && Number(a.teacher_id) === tid;
  if (!mine && tid) {
    const r = await pool.request().input("id", sql.Int, a.id).input("t", sql.Int, tid)
      .query(`SELECT COUNT(*) AS n FROM e_assessment_question_setters WHERE e_assessment_id = @id AND teacher_id = @t`);
    mine = Number(r.recordset && r.recordset[0] && r.recordset[0].n) > 0;
  }
  if (!mine) return { ok: false, status: 403, message: "Only the assessment's teacher or an administrator can change this." };
  if (a.released_count > 0) return { ok: false, status: 403, message: "Marks of this assessment have already been released. Ask an administrator to change the LMS share." };
  return { ok: true };
}

/* Class names this assessment is for: its class, plus every class of its year of study. */
async function audienceClassNames(pool, a) {
  const names = new Set();
  if (a.class_name) names.add(norm(a.class_name));
  if (posInt(a.year_of_study)) {
    const r = await pool.request().input("y", sql.Int, a.year_of_study)
      .query(`SELECT DISTINCT studentClass FROM Students WHERE yearOfStudy = @y AND studentClass IS NOT NULL`);
    for (const x of r.recordset || []) names.add(norm(x.studentClass));
  }
  return names;
}

/* Published/archived LMS courses of the assessment's subject, `suggested` = for its classes. */
async function listCourses(pool, a) {
  if (!posInt(a.subject_id)) return [];
  const [r, audience] = await Promise.all([
    pool.request().input("sid", sql.Int, a.subject_id).query(`
      SELECT TOP 200 id, code, title, academic_year, semester, class_name, status
      FROM lms_courses
      WHERE deleted_at IS NULL AND status IN ('published', 'archived') AND subject_id = @sid
      ORDER BY academic_year DESC, class_name, title, id`),
    audienceClassNames(pool, a),
  ]);
  return (r.recordset || []).map((c) => ({
    id: c.id, code: c.code, title: c.title, academic_year: c.academic_year, semester: c.semester || null,
    class_name: c.class_name || null, status: c.status, suggested: !!c.class_name && audience.has(norm(c.class_name)),
  }));
}

/* Pure. The courses "auto" links: the suggested ones from the most recent academic year among them. */
function autoPick(courses) {
  const s = courses.filter((c) => c.suggested);
  if (!s.length) return [];
  const yr = Math.max(...s.map((c) => Number(c.academic_year) || 0));
  return s.filter((c) => (Number(c.academic_year) || 0) === yr).slice(0, MAX_COURSES).map((c) => c.id);
}

/* Map(studentId -> course total percent) for one course (learner view, active enrolments only). */
async function coursePercents(pool, courseId) {
  const c = () => pool.request().input("c", sql.Int, courseId);
  const [cats, its, lr] = await Promise.all([
    c().query(`SELECT TOP 30 id, weight, drop_lowest FROM lms_grade_categories WHERE course_id = @c AND deleted_at IS NULL ORDER BY position, id`),
    c().query(`SELECT TOP 200 id, category_id, max_points, weight FROM lms_grade_items WHERE course_id = @c AND deleted_at IS NULL AND released = 1 ORDER BY position, id`),
    c().query(`SELECT TOP ${MAX_LEARNERS} student_id FROM lms_course_enrolments WHERE course_id = @c AND status = 'active' ORDER BY student_id`),
  ]);
  const ids = (lr.recordset || []).map((r) => r.student_id);
  const items = (its.recordset || []).map((i) => ({ id: i.id, categoryId: i.category_id ?? null, maxPoints: Number(i.max_points), weight: Number(i.weight) }));
  const out = new Map();
  if (!ids.length || !items.length) return out;
  const categories = (cats.recordset || []).map((k) => ({ id: k.id, weight: Number(k.weight), dropLowest: Number(k.drop_lowest) }));
  const grades = new Map();
  const g = await c().input("ids", sql.NVarChar(sql.MAX), JSON.stringify(ids)).query(`SELECT TOP ${MAX_CELLS} g.item_id, g.student_id, g.points, g.excused, g.hidden
    FROM lms_grades g JOIN lms_grade_items i ON i.id = g.item_id AND i.course_id = g.course_id AND i.deleted_at IS NULL AND i.released = 1
    WHERE g.course_id = @c AND g.student_id IN (SELECT CAST(value AS INT) FROM OPENJSON(@ids))`);
  for (const r of g.recordset || []) {
    if (!grades.has(r.student_id)) grades.set(r.student_id, []);
    grades.get(r.student_id).push({ itemId: r.item_id, points: r.points == null ? null : Number(r.points), excused: !!r.excused, hidden: !!r.hidden });
  }
  for (const row of planRows({ categories, items, learnerIds: ids, grades }).rows) out.set(row.studentId, row.percentage);
  return out;
}

/* Pure. [Map(studentId -> percent) per course] -> [{ studentId, percent, courseId }] (average when in several). */
function mergeCoursePercents(perCourse) {
  const acc = new Map();
  for (const { courseId, map } of perCourse) {
    for (const [sid, p] of map) {
      if (p === null || p === undefined) continue;
      const cur = acc.get(sid) || { sum: 0, n: 0, courseId };
      cur.sum += Math.min(100, Math.max(0, Number(p))); cur.n += 1; if (cur.n > 1) cur.courseId = null;
      acc.set(sid, cur);
    }
  }
  return [...acc.entries()].sort((a, b) => a[0] - b[0]).map(([studentId, v]) => ({ studentId, percent: round2(v.sum / v.n), courseId: v.courseId }));
}

/* Copies the current LMS course totals into the snapshot. -> number of students with an LMS mark. */
async function pullLmsMarks(pool, a) {
  const perCourse = [];
  for (const courseId of a.course_ids.slice(0, MAX_COURSES)) perCourse.push({ courseId, map: await coursePercents(pool, courseId) });
  const rows = mergeCoursePercents(perCourse);
  await pool.request()
    .input("e", sql.Int, a.id)
    .input("rows", sql.NVarChar(sql.MAX), JSON.stringify(rows.map((r) => ({ s: r.studentId, p: r.percent, c: r.courseId }))))
    .query(`SET XACT_ABORT ON; BEGIN TRAN;
      DELETE FROM e_assessment_lms_marks WHERE e_assessment_id = @e;
      INSERT INTO e_assessment_lms_marks (e_assessment_id, student_id, course_id, lms_percent, pulled_at)
        SELECT @e, s, c, p, SYSUTCDATETIME() FROM OPENJSON(@rows) WITH (s INT '$.s', p DECIMAL(6,2) '$.p', c INT '$.c');
      UPDATE e_assessments SET lms_pulled_at = SYSUTCDATETIME() WHERE id = @e;
      COMMIT;`);
  return rows.length;
}

/* Rewrites the released report-card marks (Marks rows) of this assessment with the current share. */
async function resyncReleasedMarks(pool, eid) {
  const r = await pool.request().input("e", sql.Int, eid).query(`
    ;WITH r AS (
      -- per-row percentage first: SQL Server can't aggregate an expression holding a subquery (error 130)
      SELECT s.student_id, CAST(${effScoreSql("s", "ea")} AS FLOAT) * 100.0 / ea.total_marks AS p
      FROM e_assessment_submissions s
      JOIN e_assessments ea ON ea.id = s.e_assessment_id
      WHERE s.e_assessment_id = @e AND s.status = 'released' AND s.score IS NOT NULL AND ea.total_marks > 0
    ), f AS (
      SELECT student_id, MAX(p) AS pct FROM r GROUP BY student_id
    )
    UPDATE m SET percentage = f.pct, score = CAST(ROUND(f.pct * ISNULL(NULLIF(x.totalMarks, 0), 100) / 100.0, 0) AS INT)
    FROM Marks m
    JOIN Assessments x ON x.id = m.assessmentId AND x.sourceSystem = 'e_assessment' AND x.sourceRefId = @e
    JOIN f ON f.student_id = m.studentId;
    SELECT @@ROWCOUNT AS n;`);
  return Number(r.recordset && r.recordset[0] && r.recordset[0].n) || 0;
}

/* GET: the share settings, the course choices and every student's LMS mark. */
async function getShare(pool, user, eid) {
  const id = posInt(eid); if (!id) return { status: 400, body: { success: false, message: "Invalid assessment." } };
  const a = await loadAssessment(pool, id); if (!a) return { status: 404, body: { success: false, message: "Assessment not found." } };
  const [courses, perm, students, snap] = await Promise.all([
    listCourses(pool, a),
    checkCanManage(pool, user, a),
    pool.request().input("cls", sql.NVarChar, a.class_name || "").input("y", sql.Int, posInt(a.year_of_study) || 0).query(`
      SELECT TOP 3000 id, name, admissionNo, studentClass FROM Students
      WHERE (@cls <> '' AND studentClass = @cls) OR (@y > 0 AND yearOfStudy = @y)
      ORDER BY studentClass, name`),
    pool.request().input("e", sql.Int, id).query(`SELECT student_id, lms_percent, course_id FROM e_assessment_lms_marks WHERE e_assessment_id = @e`),
  ]);
  const snapBy = new Map((snap.recordset || []).map((r) => [r.student_id, r]));
  const rows = (students.recordset || []).map((s) => {
    const m = snapBy.get(s.id);
    return { student_id: s.id, name: s.name, admission_no: s.admissionNo, student_class: s.studentClass, lms_percent: m && m.lms_percent != null ? Number(m.lms_percent) : null };
  });
  const linked = new Set(a.course_ids);
  return {
    status: 200,
    body: {
      success: true,
      assessment: { id: a.id, title: a.title, subject: a.subject, class_name: a.class_name, year_of_study: a.year_of_study, total_marks: a.total_marks },
      lms_weight: a.lms_weight || 0,
      paper_weight: a.lms_weight > 0 ? round2(100 - a.lms_weight) : 100,
      course_ids: a.course_ids,
      courses: courses.map((c) => ({ ...c, linked: linked.has(c.id) })),
      pulled_at: a.lms_pulled_at || null,
      released_count: a.released_count,
      can_edit: perm.ok,
      edit_note: perm.ok ? null : perm.message,
      rows,
      summary: { students: rows.length, with_mark: rows.filter((r) => r.lms_percent != null).length },
    },
  };
}

/* PUT { lms_weight, course_ids: [ids] | "auto" }. Saves, takes a fresh snapshot and updates released marks. */
async function saveShare(pool, user, eid, body) {
  const id = posInt(eid); if (!id) return { status: 400, body: { success: false, message: "Invalid assessment." } };
  const b = body && typeof body === "object" ? body : {};
  const weight = parseWeight(b.lms_weight);
  if (weight === null) return { status: 400, body: { success: false, message: "The LMS share must be more than 0% and less than 100% (or 0 to switch it off)." } };
  const a = await loadAssessment(pool, id); if (!a) return { status: 404, body: { success: false, message: "Assessment not found." } };
  const perm = await checkCanManage(pool, user, a); if (!perm.ok) return { status: perm.status, body: { success: false, message: perm.message } };

  if (weight === 0) {
    await pool.request().input("e", sql.Int, id).query(`SET XACT_ABORT ON; BEGIN TRAN;
      UPDATE e_assessments SET lms_weight = NULL, lms_course_ids = NULL, lms_pulled_at = NULL WHERE id = @e;
      DELETE FROM e_assessment_lms_marks WHERE e_assessment_id = @e;
      COMMIT;`);
    const updated = a.released_count ? await resyncReleasedMarks(pool, id) : 0;
    const out = await getShare(pool, user, id);
    return { status: 200, body: { ...out.body, message: "LMS share switched off.", released_marks_updated: updated } };
  }

  // update 79: together with teachers' assessments counting in this paper (utils/catExamShare.js) it must stay under 100
  try {
    const cw = await pool.request().input("e", sql.Int, id).query(`
      SELECT ISNULL(MAX(t.w), 0) AS w FROM (SELECT student_id, SUM(CAST(weight AS FLOAT)) AS w FROM e_assessment_exam_cat_marks WHERE paper_id = @e GROUP BY student_id) t`);
    const catW = Number(cw.recordset && cw.recordset[0] && cw.recordset[0].w) || 0;
    if (catW > 0 && weight + catW >= 100) {
      return { status: 400, body: { success: false, message: `Teachers' assessments already count for ${round2(catW)} marks of this paper, so the LMS share must be less than ${round2(100 - catW)}%.` } };
    }
  } catch (e) { console.error("LMS SHARE CAT CHECK FAILED:", e.message); }

  const courses = await listCourses(pool, a);
  const allowed = new Set(courses.map((c) => c.id));
  let ids;
  if (b.course_ids === "auto") ids = autoPick(courses);
  else {
    ids = parseCourseIds(b.course_ids);
    if (ids.some((x) => !allowed.has(x))) return { status: 400, body: { success: false, message: `Only published LMS courses of ${a.subject} can be linked.` } };
  }
  if (ids.length > MAX_COURSES) return { status: 400, body: { success: false, message: `Link at most ${MAX_COURSES} courses.` } };
  if (!ids.length) {
    return { status: 409, body: { success: false, code: "NO_LMS_COURSE",
      message: b.course_ids === "auto"
        ? `No published LMS course of ${a.subject} was found for ${a.class_name || "this class"}. Link one under Edit.`
        : "Pick at least one LMS course." } };
  }

  await pool.request().input("e", sql.Int, id).input("w", sql.Decimal(5, 2), weight).input("ids", sql.NVarChar(1000), JSON.stringify(ids))
    .query(`UPDATE e_assessments SET lms_weight = @w, lms_course_ids = @ids WHERE id = @e`);
  const fresh = { ...a, lms_weight: weight, course_ids: ids };
  const withMark = await pullLmsMarks(pool, fresh);
  const updated = a.released_count ? await resyncReleasedMarks(pool, id) : 0;
  const out = await getShare(pool, user, id);
  return { status: 200, body: { ...out.body, message: `Saved. ${withMark} student(s) have an LMS mark.`, released_marks_updated: updated } };
}

/* POST refresh: new snapshot of the LMS marks (+ released marks updated). */
async function refreshShare(pool, user, eid) {
  const id = posInt(eid); if (!id) return { status: 400, body: { success: false, message: "Invalid assessment." } };
  const a = await loadAssessment(pool, id); if (!a) return { status: 404, body: { success: false, message: "Assessment not found." } };
  const perm = await checkCanManage(pool, user, a); if (!perm.ok) return { status: perm.status, body: { success: false, message: perm.message } };
  if (!(a.lms_weight > 0)) return { status: 409, body: { success: false, message: "This assessment does not take marks from the LMS." } };
  const withMark = await pullLmsMarks(pool, a);
  const updated = a.released_count ? await resyncReleasedMarks(pool, id) : 0;
  const out = await getShare(pool, user, id);
  return { status: 200, body: { ...out.body, message: `LMS marks refreshed. ${withMark} student(s) have an LMS mark.`, released_marks_updated: updated } };
}

/* GET courses for the CREATE form preview: ?subject=&class_id=&year_of_study= */
async function previewCourses(pool, q) {
  const subject = String((q && q.subject) || "").trim();
  if (!subject) return { status: 200, body: { success: true, courses: [] } };
  const sid = await pool.request().input("n", sql.NVarChar, subject).query(`SELECT TOP 1 id FROM Subjects WHERE name = @n`);
  const classId = posInt(q.class_id);
  let className = null;
  if (classId) { const c = await pool.request().input("c", sql.Int, classId).query(`SELECT TOP 1 name FROM Classes WHERE id = @c`); className = c.recordset && c.recordset[0] ? c.recordset[0].name : null; }
  const a = { subject, subject_id: sid.recordset && sid.recordset[0] ? sid.recordset[0].id : null, class_name: className, year_of_study: posInt(q.year_of_study) };
  const courses = await listCourses(pool, a);
  const auto = new Set(autoPick(courses));
  return { status: 200, body: { success: true, courses: courses.map((c) => ({ ...c, auto: auto.has(c.id) })) } };
}

/* Called by the release paths BEFORE marks are released: an assessment with an LMS share whose
   marks have never been released gets a fresh snapshot now. Never throws (a failed refresh keeps
   the previous snapshot). */
async function prepareRelease(pool, submissionIds) {
  const ids = [...new Set((submissionIds || []).map(posInt).filter(Boolean))];
  if (!ids.length) return;
  try {
    const r = await pool.request().input("ids", sql.NVarChar(sql.MAX), JSON.stringify(ids)).query(`
      SELECT DISTINCT ea.id
      FROM e_assessment_submissions s
      JOIN e_assessments ea ON ea.id = s.e_assessment_id
      WHERE s.id IN (SELECT CAST(value AS INT) FROM OPENJSON(@ids))
        AND ISNULL(ea.lms_weight, 0) > 0
        AND NOT EXISTS (SELECT 1 FROM e_assessment_submissions r2 WHERE r2.e_assessment_id = ea.id AND r2.status = 'released')`);
    for (const row of r.recordset || []) {
      try { const a = await loadAssessment(pool, row.id); if (a && a.lms_weight > 0 && a.course_ids.length) await pullLmsMarks(pool, a); }
      catch (e) { console.error("LMS SHARE REFRESH BEFORE RELEASE FAILED:", e.message); }
    }
  } catch (e) { console.error("LMS SHARE PREPARE RELEASE FAILED:", e.message); }
}

module.exports = {
  STAFF_ROLES, effScoreSql, blendPercent, parseWeight, parseCourseIds, autoPick, mergeCoursePercents,
  loadAssessment, listCourses, pullLmsMarks, resyncReleasedMarks, getShare, saveShare, refreshShare, previewCourses, prepareRelease,
};
