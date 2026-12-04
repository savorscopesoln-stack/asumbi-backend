/* LMS coursework share in an assessment (utils/lmsExamShare.js): final mark = paper % x (100-share)/100 + LMS % x share/100,
   missing LMS mark = 0, LMS mark = learner-view course total, snapshot rules, who may change it. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("lmsExamShare.test.js");
const { makeMockPool } = require("./helpers/mockPool");
const share = require("../utils/lmsExamShare");

const ASSESSMENT = { id: 7, title: "Chemistry Endterm", subject: "Chemistry", class_id: 3, class_name: "F3 East", year_of_study: 3, total_marks: 70, teacher_id: 21, lms_weight: null, lms_course_ids: null, lms_pulled_at: null, subject_id: 9, released_count: 0 };
const COURSES = [
  { id: 50, code: "CHEM3E", title: "Chemistry F3 East", academic_year: 2026, semester: "T3", class_name: "F3 East", status: "published" },
  { id: 51, code: "CHEM3W", title: "Chemistry F3 West", academic_year: 2026, semester: "T3", class_name: "F3 West", status: "published" },
  { id: 40, code: "CHEM3E25", title: "Chemistry F3 East 2025", academic_year: 2025, semester: "T3", class_name: "F3 East", status: "archived" },
  { id: 60, code: "CHEM4", title: "Chemistry F4", academic_year: 2026, semester: "T3", class_name: "F4", status: "published" },
];
// Course 50: two items in one category. Student 1: 16/20 (80%) + 10/10 (100%) -> 90. Student 2: 10/20 only -> 50. Student 3: nothing graded.
// Course 51: student 2: 7/10 -> 70 (so student 2 = average 60). Student 4: 9/10 -> 90.
const LMS = {
  50: { cats: [{ id: 1, weight: 100, drop_lowest: 0 }], items: [{ id: 11, category_id: 1, max_points: 20, weight: 1 }, { id: 12, category_id: 1, max_points: 10, weight: 1 }], enr: [1, 2, 3],
    grades: [{ item_id: 11, student_id: 1, points: 16 }, { item_id: 12, student_id: 1, points: 10 }, { item_id: 11, student_id: 2, points: 10 }] },
  51: { cats: [], items: [{ id: 21, category_id: null, max_points: 10, weight: 1 }], enr: [2, 4],
    grades: [{ item_id: 21, student_id: 2, points: 7 }, { item_id: 21, student_id: 4, points: 9 }] },
};

function poolFor({ assessment = ASSESSMENT, setter = 0, courses = COURSES } = {}) {
  const state = { assessment: { ...assessment }, snapshot: [], updates: [], resyncs: 0 };
  const { pool, log } = makeMockPool([
    ["INSERT INTO e_assessment_lms_marks", (inp) => { state.snapshot = JSON.parse(inp.rows).map((r) => ({ student_id: r.s, lms_percent: r.p, course_id: r.c })); return []; }],
    ["SELECT student_id, lms_percent, course_id FROM e_assessment_lms_marks", () => state.snapshot],
    ["UPDATE m SET percentage = f.pct", () => { state.resyncs += 1; return [{ n: 2 }]; }],
    ["UPDATE e_assessments SET lms_weight = @w", (inp) => { state.updates.push({ w: inp.w, ids: inp.ids }); state.assessment.lms_weight = inp.w; state.assessment.lms_course_ids = inp.ids; return []; }],
    ["UPDATE e_assessments SET lms_weight = NULL", () => { state.updates.push({ off: true }); state.assessment.lms_weight = null; state.assessment.lms_course_ids = null; state.snapshot = []; return []; }],
    ["ea.lms_weight, ea.lms_course_ids, ea.lms_pulled_at", () => [state.assessment]],
    ["FROM e_assessment_question_setters WHERE e_assessment_id = @id AND teacher_id = @t", () => [{ n: setter }]],
    ["FROM lms_courses WHERE deleted_at IS NULL AND status IN", () => courses],
    ["SELECT DISTINCT studentClass FROM Students WHERE yearOfStudy", () => [{ studentClass: "F3 East" }, { studentClass: "F3 West" }]],
    ["FROM lms_grade_categories", (inp) => (LMS[inp.c] || {}).cats || []],
    ["FROM lms_grade_items WHERE course_id", (inp) => (LMS[inp.c] || {}).items || []],
    ["FROM lms_course_enrolments", (inp) => ((LMS[inp.c] || {}).enr || []).map((s) => ({ student_id: s }))],
    ["FROM lms_grades g JOIN lms_grade_items", (inp) => ((LMS[inp.c] || {}).grades || []).map((g) => ({ excused: 0, hidden: 0, ...g }))],
    ["SELECT TOP 3000 id, name, admissionNo, studentClass FROM Students", () => [
      { id: 1, name: "Amina", admissionNo: "A1", studentClass: "F3 East" }, { id: 2, name: "Brian", admissionNo: "B2", studentClass: "F3 East" },
      { id: 3, name: "Chao", admissionNo: "C3", studentClass: "F3 East" }, { id: 4, name: "Dina", admissionNo: "D4", studentClass: "F3 West" }]],
  ]);
  return { pool, log, state };
}
const ADMIN = { id: 1, role: "admin" };
const OWNER = { id: 21, role: "teacher" };
const OTHER_TEACHER = { id: 99, role: "teacher" };

test("blend: paper 80% with LMS 60% at a 30% share = 74%; no LMS mark counts as 0; share off = paper only", () => {
  assert.strictEqual(Math.round(share.blendPercent(80, 60, 30) * 100) / 100, 74);
  assert.strictEqual(Math.round(share.blendPercent(80, null, 30) * 100) / 100, 56);
  assert.strictEqual(share.blendPercent(80, 60, 0), 80);
  assert.strictEqual(share.blendPercent(80, 60, null), 80);
  assert.strictEqual(share.blendPercent(null, 60, 30), null);
  assert.strictEqual(Math.round(share.blendPercent(50, 130, 50) * 100) / 100, 75); // LMS extra credit capped at 100
});

test("the SQL effective score gives the same final percentage as blendPercent, and leaves assessments without a share untouched", () => {
  const S = 56, T = 70, w = 30, L = 60; // what effScoreSql computes, in score units
  const eff = S * (100 - w) / 100 + L * T * w / 10000;
  assert.strictEqual(Math.round(eff / T * 100 * 100) / 100, Math.round(share.blendPercent(S / T * 100, L, w) * 100) / 100);
  const expr = share.effScoreSql("sub", "ea2");
  assert.ok(expr.includes("ISNULL(ea2.lms_weight, 0) > 0"));
  assert.ok(expr.includes("lmx.student_id = sub.student_id"));
  assert.ok(/ELSE sub\.score END\)$/.test(expr.trim()));
});

test("share must be more than 0 and less than 100 (0 / empty = off)", () => {
  assert.strictEqual(share.parseWeight(""), 0);
  assert.strictEqual(share.parseWeight(0), 0);
  assert.strictEqual(share.parseWeight("30"), 30);
  assert.strictEqual(share.parseWeight(33.333), 33.33);
  assert.strictEqual(share.parseWeight(100), null);
  assert.strictEqual(share.parseWeight(-5), null);
  assert.strictEqual(share.parseWeight("abc"), null);
});

test("auto-link picks the subject's courses for the assessment's classes from the latest year only", () => {
  const picked = share.autoPick(COURSES.map((c) => ({ ...c, suggested: ["F3 East", "F3 West"].includes(c.class_name) })));
  assert.deepStrictEqual(picked, [50, 51]);
  assert.deepStrictEqual(share.autoPick([{ id: 1, suggested: false, academic_year: 2026 }]), []);
});

test("a student in two linked courses gets the average; the course is kept only when there is one", () => {
  const rows = share.mergeCoursePercents([{ courseId: 50, map: new Map([[1, 90], [2, 50]]) }, { courseId: 51, map: new Map([[2, 70], [4, 120]]) }]);
  assert.deepStrictEqual(rows, [{ studentId: 1, percent: 90, courseId: 50 }, { studentId: 2, percent: 60, courseId: null }, { studentId: 4, percent: 100, courseId: 51 }]);
});

test("save with auto: links F3 East + F3 West 2026, copies learner-view course totals, students with nothing graded get no LMS mark", async () => {
  const { pool, state } = poolFor();
  const out = await share.saveShare(pool, ADMIN, 7, { lms_weight: 30, course_ids: "auto" });
  assert.strictEqual(out.status, 200);
  assert.deepStrictEqual(state.updates[0], { w: 30, ids: "[50,51]" });
  const by = new Map(state.snapshot.map((r) => [r.student_id, r.lms_percent]));
  assert.strictEqual(by.get(1), 90);
  assert.strictEqual(by.get(2), 60);
  assert.strictEqual(by.get(4), 90);
  assert.strictEqual(by.has(3), false); // nothing graded -> no row -> counts as 0
  assert.strictEqual(out.body.lms_weight, 30);
  assert.strictEqual(out.body.paper_weight, 70);
  assert.deepStrictEqual(out.body.summary, { students: 4, with_mark: 3 });
  assert.strictEqual(out.body.rows.find((r) => r.student_id === 3).lms_percent, null);
  assert.strictEqual(state.resyncs, 0); // nothing released yet
  assert.ok(out.body.courses.find((c) => c.id === 50).linked && !out.body.courses.find((c) => c.id === 60).linked);
});

test("save rejects a bad share, a course of another subject, and auto with no matching course (409 NO_LMS_COURSE)", async () => {
  assert.strictEqual((await share.saveShare(poolFor().pool, ADMIN, 7, { lms_weight: 100, course_ids: [50] })).status, 400);
  assert.strictEqual((await share.saveShare(poolFor().pool, ADMIN, 7, { lms_weight: 30, course_ids: [999] })).status, 400);
  const none = await share.saveShare(poolFor({ courses: [COURSES[3]] }).pool, ADMIN, 7, { lms_weight: 30, course_ids: "auto" });
  assert.strictEqual(none.status, 409);
  assert.strictEqual(none.body.code, "NO_LMS_COURSE");
  assert.strictEqual((await share.saveShare(poolFor().pool, ADMIN, 7, { lms_weight: 30, course_ids: [] })).status, 409);
});

test("who may change it: admin always; the assessment's teacher or setter before release; other teachers never; after release admins only", async () => {
  assert.strictEqual((await share.saveShare(poolFor().pool, OWNER, 7, { lms_weight: 20, course_ids: [50] })).status, 200);
  assert.strictEqual((await share.saveShare(poolFor({ setter: 1 }).pool, OTHER_TEACHER, 7, { lms_weight: 20, course_ids: [50] })).status, 200);
  assert.strictEqual((await share.saveShare(poolFor().pool, OTHER_TEACHER, 7, { lms_weight: 20, course_ids: [50] })).status, 403);
  const released = { ...ASSESSMENT, released_count: 3, lms_weight: 30, lms_course_ids: "[50]" };
  assert.strictEqual((await share.saveShare(poolFor({ assessment: released }).pool, OWNER, 7, { lms_weight: 20, course_ids: [50] })).status, 403);
  const g = await share.getShare(poolFor({ assessment: released }).pool, OWNER, 7);
  assert.strictEqual(g.body.can_edit, false);
  assert.ok(/administrator/.test(g.body.edit_note));
  assert.strictEqual((await share.saveShare(poolFor().pool, { id: 5, role: "student" }, 7, { lms_weight: 20, course_ids: [50] })).status, 403);
});

test("after release: changing the share or refreshing rewrites the released report-card marks; switching off clears the snapshot", async () => {
  const released = { ...ASSESSMENT, released_count: 3, lms_weight: 30, lms_course_ids: "[50]" };
  const a = poolFor({ assessment: released });
  const ref = await share.refreshShare(a.pool, ADMIN, 7);
  assert.strictEqual(ref.status, 200);
  assert.strictEqual(a.state.resyncs, 1);
  assert.strictEqual(ref.body.released_marks_updated, 2);
  const off = await share.saveShare(a.pool, ADMIN, 7, { lms_weight: 0 });
  assert.strictEqual(off.status, 200);
  assert.ok(a.state.updates.some((u) => u.off));
  assert.strictEqual(a.state.resyncs, 2);
  assert.strictEqual(off.body.lms_weight, 0);
  assert.strictEqual(off.body.paper_weight, 100);
  // refresh needs a share
  assert.strictEqual((await share.refreshShare(poolFor().pool, ADMIN, 7)).status, 409);
});

test("before the FIRST release the LMS marks are copied again; never throws", async () => {
  const { pool, log } = makeMockPool([
    ["NOT EXISTS (SELECT 1 FROM e_assessment_submissions r2", () => [{ id: 7 }]],
    ["ea.lms_weight, ea.lms_course_ids, ea.lms_pulled_at", () => [{ ...ASSESSMENT, lms_weight: 30, lms_course_ids: "[51]" }]],
    ["INSERT INTO e_assessment_lms_marks", () => []],
    ["FROM lms_grade_items WHERE course_id", () => LMS[51].items],
    ["FROM lms_course_enrolments", () => LMS[51].enr.map((s) => ({ student_id: s }))],
    ["FROM lms_grades g JOIN lms_grade_items", () => LMS[51].grades.map((g) => ({ excused: 0, hidden: 0, ...g }))],
  ]);
  await share.prepareRelease(pool, [100, 101]);
  const ins = log.find((l) => l.matched === "INSERT INTO e_assessment_lms_marks");
  assert.ok(ins, "snapshot taken");
  assert.deepStrictEqual(JSON.parse(ins.inputs.rows), [{ s: 2, p: 70, c: 51 }, { s: 4, p: 90, c: 51 }]);
  const broken = { request() { return { input() { return this; }, async query() { throw new Error("db down"); } }; } };
  await share.prepareRelease(broken, [1]); // must not throw
  await share.prepareRelease(pool, []); // nothing to do
});
