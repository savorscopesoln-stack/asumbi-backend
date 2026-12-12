/* Update 79: a teacher sets an e-assessment for a subject + class they teach, for picked students; the admin approves
   it; it can count N marks towards a Main Examination paper of the same subject (utils/catExamShare.js):
   final = paper % x (100 - N)/100 + assessment % x N/100; picked but not sat = 0; not picked = paper in full.
   Also: a teacher's Students page lists only the students they teach, with the subject(s) (routes/teacherMyStudents.js). */
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
suite("catExamShare.test.js");
const { makeMockPool, makeReq, makeRes } = require("./helpers/mockPool");
const cat = require("../utils/catExamShare");
const lms = require("../utils/lmsExamShare");
const { buildMyStudents } = require("../routes/teacherMyStudents");

const r2 = (n) => Math.round(n * 100) / 100;

test("the blend: N = 30, paper 60 %, assessment 80 % -> 66; not picked -> paper in full; picked but not sat -> 0 for that part", () => {
  assert.strictEqual(r2(cat.blendAll(60, null, 0, [{ percent: 80, weight: 30 }])), 66);
  assert.strictEqual(cat.blendAll(60, null, 0, []), 60);
  assert.strictEqual(r2(cat.blendAll(60, null, 0, [{ percent: null, weight: 30 }])), 42);
  assert.strictEqual(cat.blendAll(null, null, 0, [{ percent: 80, weight: 30 }]), null, "did not sit the paper stays absent");
  // with the paper's LMS share: 60 x 50/100 + 70 x 20/100 + 80 x 30/100 = 30 + 14 + 24 = 68
  assert.strictEqual(r2(cat.blendAll(60, 70, 20, [{ percent: 80, weight: 30 }])), 68);
  // two assessments counting in the same paper
  assert.strictEqual(r2(cat.blendAll(50, null, 0, [{ percent: 100, weight: 10 }, { percent: 0, weight: 10 }])), 50);
  // the SQL sums give the same answer
  assert.strictEqual(r2(cat.blendWithSums(60, null, 0, 30, 80 * 30)), 66);
  assert.strictEqual(cat.blendWithSums(60, null, 0, 0, 0), 60);
});

test("marks it counts for: more than 0 and less than 100 (empty = does not count)", () => {
  assert.strictEqual(cat.parseWeight(""), 0);
  assert.strictEqual(cat.parseWeight(null), 0);
  assert.strictEqual(cat.parseWeight("30"), 30);
  assert.strictEqual(cat.parseWeight(100), null);
  assert.strictEqual(cat.parseWeight(-1), null);
  assert.strictEqual(cat.parseWeight("x"), null);
});

test("every report reads the blend through effScoreSql (same units as the paper's score)", () => {
  const e = lms.effScoreSql("sub", "ea2");
  assert.ok(e.includes("FROM e_assessment_exam_cat_marks cw"));
  assert.ok(e.includes("cw.paper_id = ea2.id AND cw.student_id = sub.student_id"));
  assert.ok(e.includes("EXISTS (SELECT 1 FROM e_assessment_exam_cat_marks cx"));
  assert.ok(e.includes("ISNULL(ea2.lms_weight, 0) > 0"));
  assert.ok(/ELSE sub\.score END\)$/.test(e.trim()));
  // score units: 42/70 (60 %), N = 30, assessment 80 % -> 46.2/70 = 66 %
  const S = 42, T = 70, N = 30, C = 80;
  const eff = S * (100 - N) / 100 + C * N * T / 10000;
  assert.strictEqual(r2(eff / T * 100), 66);
  assert.ok(cat.catSumsSelectSql("s", "a").includes("AS cat_weight") && cat.catSumsSelectSql("s", "a").includes("AS cat_points"));
});

function refreshPool({ status = "approved", weight = 30, restrict = 1, papers = [{ paper_id: 90, lms_weight: 0 }], old = [] } = {}) {
  const st = { inserted: [], deleted: 0 };
  const { pool } = makeMockPool([
    ["LEFT JOIN main_examinations me ON me.id = ea.counts_to_exam_id", () => [{
      id: 5, title: "CAT 2", subject: "Mathematics", class_id: 3, class_name: "F2 East", year_of_study: 2, status, teacher_id: 21,
      restrict_students: restrict, total_marks: 50, counts_to_exam_id: 11, counts_to_weight: weight, exam_name: "End term", exam_status: "draft", released_count: 0 }]],
    ["SELECT DISTINCT paper_id FROM e_assessment_exam_cat_marks WHERE cat_id", () => old.map((p) => ({ paper_id: p }))],
    ["DELETE FROM e_assessment_exam_cat_marks WHERE cat_id", () => { st.deleted += 1; return []; }],
    ["FROM exam_subject_sessions xs JOIN e_assessments pe", () => papers],
    ["SELECT DISTINCT student_id FROM e_assessment_allowed_students", () => [{ student_id: 1 }, { student_id: 2 }, { student_id: 3 }]],
    ["SELECT id FROM Students WHERE", () => [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]],
    ["MAX(CAST(score AS FLOAT)) AS score", () => [{ student_id: 1, score: 40 }, { student_id: 2, score: 25 }]],
    ["INSERT INTO e_assessment_exam_cat_marks", (inp) => { st.inserted.push(...JSON.parse(inp.rows)); return []; }],
  ]);
  return { pool, st };
}

test("approved: one row per paper and PICKED student; picked but not sat = 0; the papers' released marks are rewritten", async () => {
  const { pool, st } = refreshPool({ old: [77] });
  const resynced = [];
  const out = await cat.refreshCat(pool, 5, { resync: async (_p, id) => { resynced.push(id); } });
  assert.deepStrictEqual(out, { papers: 1, students: 3 });
  assert.deepStrictEqual(st.inserted.map((r) => [r.p, r.s, r.v, r.w]), [[90, 1, 80, 30], [90, 2, 50, 30], [90, 3, 0, 30]]);
  assert.ok(!st.inserted.some((r) => r.s === 4), "a student who was not picked keeps the paper in full (no row)");
  assert.deepStrictEqual(resynced.sort(), [77, 90], "the paper it left and the paper it counts in");
});

test("open to the whole class: every active student of the class counts", async () => {
  const { pool, st } = refreshPool({ restrict: 0 });
  await cat.refreshCat(pool, 5, { resync: async () => {} });
  assert.deepStrictEqual([...new Set(st.inserted.map((r) => r.s))], [1, 2, 3, 4]);
});

test("not approved yet, rejected, or switched off: counts nowhere (old rows removed)", async () => {
  for (const opt of [{ status: "pending" }, { status: "rejected" }, { weight: 0 }]) {
    const { pool, st } = refreshPool(opt);
    const out = await cat.refreshCat(pool, 5, { resync: async () => {} });
    assert.strictEqual(st.deleted, 1);
    assert.strictEqual(st.inserted.length, 0);
    assert.deepStrictEqual(out, { papers: 0, students: 0 });
  }
});

function validatePool({ examStatus = "draft", others = 0, lmsW = 0 } = {}) {
  return makeMockPool([
    ["SELECT id, name, status FROM main_examinations WHERE id = @m", () => [{ id: 11, name: "End term", status: examStatus }]],
    ["SELECT ISNULL(SUM(CAST(counts_to_weight AS FLOAT)), 0) AS w", () => [{ w: others }]],
    ["FROM exam_subject_sessions xs JOIN e_assessments pe", () => [{ paper_id: 90, lms_weight: lmsW }]],
  ]).pool;
}

test("checks: a finished exam, more than 100 marks together with other assessments and the LMS share", async () => {
  assert.deepStrictEqual(await cat.validate(validatePool(), { subject: "Mathematics", examId: "", weight: 30 }), { ok: true, examId: null, weight: null });
  const ok = await cat.validate(validatePool(), { subject: "Mathematics", examId: 11, weight: 30 });
  assert.strictEqual(ok.ok, true); assert.strictEqual(ok.weight, 30); assert.strictEqual(ok.examId, 11);
  assert.match((await cat.validate(validatePool(), { subject: "Mathematics", examId: 11, weight: 100 })).message, /more than 0 and less than 100/);
  assert.match((await cat.validate(validatePool({ examStatus: "completed" }), { subject: "Mathematics", examId: 11, weight: 30 })).message, /has not finished/);
  const tooMuch = await cat.validate(validatePool({ others: 40, lmsW: 30 }), { subject: "Mathematics", examId: 11, weight: 30 });
  assert.strictEqual(tooMuch.ok, false);
  assert.match(tooMuch.message, /other assessments already count for 40 and LMS coursework counts for 30/);
});

test("who may change how it counts: its teacher until approval, then only admins", () => {
  assert.strictEqual(cat.canChange({ role: "teacher", id: 21 }, { teacher_id: 21, status: "pending" }).ok, true);
  assert.strictEqual(cat.canChange({ role: "teacher", id: 21 }, { teacher_id: 21, status: "rejected" }).ok, true);
  assert.match(cat.canChange({ role: "teacher", id: 21 }, { teacher_id: 21, status: "approved" }).message, /only the admin/);
  assert.strictEqual(cat.canChange({ role: "teacher", id: 22 }, { teacher_id: 21, status: "pending" }).ok, false);
  assert.strictEqual(cat.canChange({ role: "admin", id: 1 }, { teacher_id: 21, status: "approved" }).ok, true);
});

/* ---- the controller ---- */
const ctrl = require("../controllers/eAssessment.controller");
const BODY = { title: "CAT 2", subject: "Mathematics", class_id: 3, total_marks: 50, student_ids: [1, 2], counts_to_exam_id: 11, counts_to_weight: 30 };

function createPool({ n = 2, hit = 1 } = {}) {
  const st = { inserted: 0, picked: [], counts: null };
  const { pool } = makeMockPool([
    ["FROM e_assessment_markers ts JOIN Subjects s ON s.id = ts.subject_id WHERE ts.teacher_id = @t", () => [{ n, hit }]],
    ["SELECT id, name, status FROM main_examinations WHERE id = @m", () => [{ id: 11, name: "End term", status: "draft" }]],
    ["SELECT ISNULL(SUM(CAST(counts_to_weight AS FLOAT)), 0) AS w", () => [{ w: 0 }]],
    ["FROM exam_subject_sessions xs JOIN e_assessments pe", () => [{ paper_id: 90, lms_weight: 0 }]],
    ["INSERT INTO e_assessments", () => { st.inserted += 1; return [{ id: 5 }]; }],
    ["SELECT st.id FROM Students st JOIN Classes c", () => [{ id: 1 }, { id: 2 }, { id: 3 }]],
    ["INSERT INTO e_assessment_allowed_students (e_assessment_id, student_id) SELECT", (inp) => { st.picked = JSON.parse(inp.ids); return []; }],
    ["UPDATE e_assessments SET counts_to_exam_id = @m", (inp) => { st.counts = { m: inp.m, w: inp.w }; return []; }],
  ]);
  return { pool, st };
}

test("a teacher with no subjects assigned cannot create: 'Ask the admin to assign you your subjects and classes.'", async () => {
  const { pool, st } = createPool({ n: 0, hit: 0 });
  const res = makeRes();
  await ctrl.createEAssessment(makeReq({ pool, body: BODY, user: { id: 21, role: "teacher" } }), res);
  assert.strictEqual(res.statusCode, 403);
  assert.strictEqual(res.body.message, "Ask the admin to assign you your subjects and classes.");
  assert.strictEqual(res.body.code, "NO_SUBJECTS");
  assert.strictEqual(st.inserted, 0);
});

test("a teacher cannot set an assessment for a subject or class they don't teach", async () => {
  const { pool, st } = createPool({ n: 2, hit: 0 });
  const res = makeRes();
  await ctrl.createEAssessment(makeReq({ pool, body: BODY, user: { id: 21, role: "teacher" } }), res);
  assert.strictEqual(res.statusCode, 403);
  assert.match(res.body.message, /only set assessments for the subjects and classes you teach/);
  assert.strictEqual(st.inserted, 0);
});

test("a teacher's assessment: waits for approval, only the picked students of that class, counts N marks", async () => {
  const { pool, st } = createPool();
  const res = makeRes();
  await ctrl.createEAssessment(makeReq({ pool, body: { ...BODY, student_ids: [1, 2, 99] }, user: { id: 21, role: "teacher" } }), res);
  assert.strictEqual(res.statusCode, 201, JSON.stringify(res.body));
  assert.strictEqual(st.inserted, 1);
  assert.deepStrictEqual(st.picked, [1, 2], "a student from another class is dropped");
  assert.deepStrictEqual(st.counts, { m: 11, w: 30 });
  assert.strictEqual(res.body.picked_count, 2);
  const src = fs.readFileSync(path.join(__dirname, "../controllers/eAssessment.controller.js"), "utf8");
  assert.ok(src.includes("'pending', 'Inactive'"), "created as pending (admin approval) and inactive");
});

test("a teacher must pick at least one student", async () => {
  const { pool, st } = createPool();
  const res = makeRes();
  await ctrl.createEAssessment(makeReq({ pool, body: { ...BODY, student_ids: [] }, user: { id: 21, role: "teacher" } }), res);
  assert.strictEqual(res.statusCode, 400);
  assert.match(res.body.message, /Pick at least one student/);
  assert.strictEqual(st.inserted, 0);
});

test("release: the paper's final mark takes the assessments counting in it; approval, picked students and released marks refresh it", () => {
  const src = fs.readFileSync(path.join(__dirname, "../controllers/eAssessment.controller.js"), "utf8");
  assert.strictEqual((src.match(/catShare\.blendWithSums\(\(sub\.score \/ sub\.total_marks\) \* 100, sub\.lms_percent, sub\.lms_weight, sub\.cat_weight, sub\.cat_points\)/g) || []).length, 2);
  assert.strictEqual((src.match(/\$\{catShare\.catSumsSelectSql\("s", "a"\)\}/g) || []).length, 2);
  assert.strictEqual((src.match(/await catShare\.prepareRelease\(pool, /g) || []).length, 2);
  assert.ok(src.includes("await catShare.afterRelease(pool, [submission_id]);"));
  assert.ok(src.includes("if (released) await catShare.afterRelease(pool, submissionIds);"));
  const review = src.slice(src.indexOf("const reviewAssessment"), src.indexOf("const getActivityLog"));
  assert.ok(review.includes("catShare.refreshCat(pool, assessmentId)"));
  const access = src.slice(src.indexOf("const setAccessSettings"), src.indexOf("const setAccessSettings") + 6000);
  assert.ok(access.includes("catShare.refreshCat(pool, id)"));
  const ess = fs.readFileSync(path.join(__dirname, "../controllers/examSubjectSession.controller.js"), "utf8");
  assert.strictEqual((ess.match(/catShare\.refreshForExam\(pool, mainExamId\)/g) || []).length, 4, "a paper added, attached, removed or sent back to paper refreshes them");
});

test("routes: the teacher routes sit above /:id; admins can change how it counts any time", () => {
  const r = fs.readFileSync(path.join(__dirname, "../routes/eAssessments.js"), "utf8");
  const at = (s) => r.indexOf(s);
  for (const s of ['router.get("/teacher/setup"', 'router.get("/teacher/class-students"', 'router.get("/teacher/:id/students"', 'router.put("/teacher/:id/students"', 'router.get("/counts-options"']) {
    assert.ok(at(s) > 0 && at(s) < at('router.get("/:id", protect'), s);
  }
  assert.ok(r.includes('router.put("/admin/:id/counts-to-exam", protect, requirePage("E-Assessments"), setCountsToExam);'));
  const server = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  assert.ok(server.includes('app.use("/api/teacher", require("./routes/teacherMyStudents")());'));
});

test("Students page: only the classes the teacher teaches (with the subjects) and their class as class teacher", () => {
  const students = [
    { id: 1, name: "Amina", studentClass: "F2 East" },
    { id: 2, name: "Brian", studentClass: " f2 east " },
    { id: 3, name: "Cate", studentClass: "F3 West" },
    { id: 4, name: "Dan", studentClass: "F1 North" },
    { id: 5, name: "Eve", studentClass: "F4" },
  ];
  const pairs = [{ class_name: "F2 East", subject: "Mathematics" }, { class_name: "F2 East", subject: "Chemistry" }, { class_name: "F3 West", subject: "Mathematics" }];
  const out = buildMyStudents(students, pairs, ["F1 North", "F3 West"]);
  assert.deepStrictEqual(out.map((s) => s.id).sort(), [1, 2, 3, 4], "F4 is not theirs");
  const by = Object.fromEntries(out.map((s) => [s.id, s]));
  assert.deepStrictEqual(by[1].subjects, ["Chemistry", "Mathematics"]);
  assert.deepStrictEqual(by[2].subjects, ["Chemistry", "Mathematics"], "class names match trimmed, any case");
  assert.strictEqual(by[1].class_teacher, false);
  assert.deepStrictEqual(by[4].subjects, []); assert.strictEqual(by[4].class_teacher, true);
  assert.deepStrictEqual(by[3].subjects, ["Mathematics"]); assert.strictEqual(by[3].class_teacher, true);
  assert.deepStrictEqual(buildMyStudents(students, [], []), []);
});
