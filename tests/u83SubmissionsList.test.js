/* Update 83: GET /api/e-assessments/submissions/:id timed out at 45 s ("GET SUBMISSIONS ERROR: Timeout").
   The photo and returned-answer counts were correlated subqueries run once per submission, and the
   teacher filter searched every assessment's allocations. Now each count is aggregated once for the
   assessment, the teacher filter is limited to this assessment, and the missing indexes are created. */
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
suite("u83SubmissionsList.test.js");
const { makeMockPool, makeReq, makeRes } = require("./helpers/mockPool");
const ctrl = require("../controllers/eAssessment.controller");

const rows = [{ id: 7, e_assessment_id: 5114, student_id: 3, photo_count: 2, returned_pending: 0 }];
const listSql = (log) => log.find((l) => l.sql.includes("AS photo_count")).sql;

test("admin list: counts aggregated once, no per-row subquery", async () => {
  const { pool, log } = makeMockPool([["FROM e_assessment_submissions s", () => rows]]);
  const res = makeRes();
  await ctrl.getAssessmentSubmissions(makeReq({ pool, params: { assessmentId: "5114" }, user: { id: 1, role: "admin" } }), res);
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(res.body.submissions, rows);
  const q = listSql(log);
  assert.ok(!/\(SELECT COUNT\(\*\) FROM e_assessment_violation_photos vp\s+WHERE vp\.e_assessment_id = s\./.test(q), "no correlated photo count");
  assert.ok(/FROM e_assessment_violation_photos\s+WHERE e_assessment_id = @assessmentId GROUP BY student_id/.test(q), "photos counted once for this assessment");
  assert.ok(/WHERE ra\.return_status = 'pending'\s+GROUP BY ra\.submission_id/.test(q), "returned answers counted once");
  assert.ok(!/@teacherId/.test(q), "the admin is not filtered by teacher");
});

test("teacher list: own allocations only, looked up for this assessment", async () => {
  const { pool, log } = makeMockPool([["FROM e_assessment_submissions s", () => rows]]);
  const res = makeRes();
  await ctrl.getAssessmentSubmissions(makeReq({ pool, params: { assessmentId: "5114" }, user: { id: 9, role: "teacher" } }), res);
  assert.strictEqual(res.statusCode, 200);
  const q = listSql(log);
  assert.ok(/s\.id IN \(SELECT aa\.submission_id FROM e_assessment_submission_assignments aa WHERE aa\.teacher_id = @teacherId\)/.test(q));
  assert.ok(/ax0\.teacher_id = @teacherId AND ax0\.e_assessment_id = @assessmentId/.test(q), "answer allocations of this assessment only");
  assert.ok(/ra\.returned_to = @teacherId/.test(q), "only answers returned to this teacher");
});

test("the indexes the list needs are created at start-up", () => {
  const src = fs.readFileSync(path.join(__dirname, "../utils/ensureSchema.js"), "utf8");
  for (const name of ["IX_ea_violation_photos_assess_student", "IX_ea_submissions_assessment", "IX_ea_answers_return_status", "IX_ea_sub_assign_submission"]) {
    assert.ok(src.includes(`["${name}"`), name);
  }
  assert.ok(/\["IX_ea_violation_photos_assess_student", "e_assessment_violation_photos", "\(e_assessment_id, student_id\)"\]/.test(src));
});

/* ───────── Update 83: the teacher who set an approved e-assessment marks it ───────── */
const S = require("../utils/eaSetterMarking");
const M = require("../utils/eaMarkers");
const engine = require("../utils/assignmentEngine");
const norm = (q) => q.replace(/\s+/g, " ");

test("setter marking: only a teacher's approved online assessment, each script once, never someone else's", () => {
  const a = norm(S.ALLOCATE_SQL);
  assert.ok(a.includes("INSERT INTO e_assessment_submission_assignments (submission_id, teacher_id, assigned_at)"));
  assert.ok(a.includes("SELECT s.id, ea.teacher_id, GETDATE()"), "the setter gets it");
  assert.ok(a.includes("ea.created_by_role = 'teacher' AND ea.status = 'approved'"), "teacher-made and approved only");
  assert.ok(a.includes("ISNULL(ea.delivery, 'online') <> 'paper'"), "paper-and-pen records are left alone");
  assert.ok(a.includes("s.setter_assigned_at IS NULL"), "handed over once (a retrieve is not undone)");
  assert.ok(a.includes("NOT EXISTS (SELECT 1 FROM e_assessment_submission_assignments x WHERE x.submission_id = s.id)"), "an allocated script stays put");
  assert.ok(a.includes("EXISTS (SELECT 1 FROM Teachers t WHERE t.id = ea.teacher_id)"));
  assert.ok(norm(S.MARK_SQL).includes("UPDATE s SET setter_assigned_at = GETDATE()"));
  assert.strictEqual(S.roleOfCreator({ role: "Teacher" }), "teacher");
  assert.strictEqual(S.roleOfCreator({ role: "sub_admin" }), "sub_admin");
  assert.strictEqual(S.roleOfCreator(null), "admin");
});

test("setter marking: scoped by assessment / teacher / script, and a database error never breaks the caller", async () => {
  const { pool, log } = makeMockPool([["INSERT INTO e_assessment_submission_assignments", () => [{ submission_id: 1, teacher_id: 5 }, { submission_id: 2, teacher_id: 5 }]]]);
  const r = await S.allocateToSetter(pool, { assessmentId: 9 });
  assert.strictEqual(r.allocated, 2);
  assert.strictEqual(log.length, 2, "allocate, then mark as handed over");
  assert.strictEqual(log[0].inputs.aid, 9); assert.strictEqual(log[0].inputs.tid, null); assert.strictEqual(log[0].inputs.sid, null);
  const broken = { request() { const q = { input() { return q; }, async query() { throw new Error("Invalid column name 'created_by_role'"); } }; return q; } };
  const old = console.error; console.error = () => {};
  try { assert.deepStrictEqual(await S.allocateToSetter(broken, { submissionId: 3 }), { allocated: 0 }); } finally { console.error = old; }
});

test("approval hands the scripts to the setter; rejection does not", async () => {
  for (const status of ["approved", "rejected"]) {
    const { pool, log } = makeMockPool([["SELECT teacher_id, title FROM e_assessments", () => [{ teacher_id: 5, title: "CAT 1" }]]]);
    const res = makeRes();
    await ctrl.reviewAssessment(makeReq({ pool, params: { id: "12" }, body: { status }, user: { id: 1, role: "admin" } }), res);
    assert.strictEqual(res.statusCode, 200);
    const ran = log.some((l) => l.sql.includes("INSERT INTO e_assessment_submission_assignments"));
    assert.strictEqual(ran, status === "approved", status);
    if (status === "approved") assert.ok(log.some((l) => /You mark it/.test(JSON.stringify(l.inputs))), "the teacher is told they mark it");
  }
});

test("wiring: created_by_role saved on create; new scripts (online, sync) and the lists catch up", () => {
  const c = fs.readFileSync(path.join(__dirname, "../controllers/eAssessment.controller.js"), "utf8");
  assert.ok(c.includes("UPDATE e_assessments SET created_by_role = @r WHERE id = @id"));
  assert.ok(/getAllSubmissions = async[\s\S]{0,120}setterMarking\.allocateToSetter\(pool\)/.test(c), "admin list");
  assert.ok(c.includes("setterMarking.allocateToSetter(pool, { teacherId: toInt(req.user.id) })"), "teacher's assessment list");
  assert.ok(c.includes("setterMarking.allocateToSetter(pool, { assessmentId: e_assessmentId })"), "marking list");
  assert.ok(fs.readFileSync(path.join(__dirname, "../utils/examAttempts.js"), "utf8").includes('allocateToSetter(pool, { submissionId })'));
  assert.ok(fs.readFileSync(path.join(__dirname, "../controllers/syncController.js"), "utf8").includes("allocateToSetter(pool, { assessmentId: assessment_id })"));
  const sch = fs.readFileSync(path.join(__dirname, "../utils/ensureSchema.js"), "utf8");
  assert.ok(sch.indexOf('require("./eaSetterMarking").ensureColumns') > sch.indexOf("Name = N'delivery'"), "columns added after e_assessments.delivery exists");
  assert.ok(sch.includes('require("./eaMarkers").ensureTable'));
});

/* ───────── Update 83: e-assessment markers are their own list ───────── */
test("E-Assessments 'Assign teacher' saves to e_assessment_markers, never to Who teaches what", () => {
  const c = fs.readFileSync(path.join(__dirname, "../controllers/eAssessment.controller.js"), "utf8");
  assert.ok(!/TeacherSubjects/.test(c.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")), "the e-assessment controller no longer reads or writes TeacherSubjects");
  assert.ok(c.includes("INSERT INTO e_assessment_markers (teacher_id, subject_id, class_id, created_by)"));
  assert.ok(c.includes("DELETE FROM e_assessment_markers WHERE id = @id"));
  assert.ok(c.includes("FROM e_assessment_markers ts JOIN Subjects s ON s.id = ts.subject_id"), "what a teacher may set comes from the e-assessment list");
  assert.ok(c.includes('kind: "em_removed"') && c.includes('kind: "em_added"'));
  const e = fs.readFileSync(path.join(__dirname, "../utils/assignmentEngine.js"), "utf8");
  assert.ok(e.includes("FROM e_assessment_markers ts LEFT JOIN Classes c"), "removal checks the e-assessment list");
  assert.ok(e.includes("keepOwn: true"), "a removal leaves the teacher's own assessment with them");
});

test("timetable, paper marks, class lists, ranking and reports never read the e-assessment list", () => {
  const files = ["routes/timetable.js", "routes/paperMarks.js", "utils/paperExam.js", "routes/teacherMyStudents.js", "routes/dashboards.js",
    "routes/competencies.js", "routes/profDocs.js", "utils/teaching.js", "utils/schoolSetup.js"];
  for (const f of files) {
    const p = path.join(__dirname, "..", f);
    if (!fs.existsSync(p)) continue;
    const src = fs.readFileSync(p, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.ok(!src.includes("e_assessment_markers") && !src.includes("eaMarkers"), f);
  }
  assert.ok(!/unassignAfterRemoval/.test(fs.readFileSync(path.join(__dirname, "../utils/teaching.js"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")), "Who teaches what no longer recalls marking");
});

test("Copy from Who teaches what: only missing rows, kept in the undo history", async () => {
  const { pool, log } = makeMockPool([
    ["INSERT INTO e_assessment_markers (teacher_id, subject_id, class_id) OUTPUT", () => [{ id: 70, teacher_id: 5, subject_id: 2, class_id: 3 }]],
    ["INSERT INTO e_assessment_assignment_batches", () => [{ id: 4 }]],
  ]);
  const res = makeRes();
  await ctrl.copyMarkersFromTeaching(makeReq({ pool, body: {}, user: { id: 1, role: "admin" } }), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.created, 1);
  const ins = log.find((l) => l.sql.startsWith("INSERT INTO e_assessment_markers")).sql;
  assert.ok(ins.includes("FROM TeacherSubjects ts") && ins.includes("NOT EXISTS (SELECT 1 FROM e_assessment_markers m"));
  assert.ok(log.some((l) => /e_assessment_assignment_changes|em_added/.test(l.sql + JSON.stringify(l.inputs))), "recorded for Undo");
  const only = await M.copyFromTeaching(makeMockPool([]).pool, { teacherIds: [5, "x", 7] });
  assert.deepStrictEqual(only, []);
});

test("Undo puts e-assessment markers rows back / takes them away", async () => {
  const { pool, log } = makeMockPool([
    ["FROM e_assessment_assignment_batches WHERE id = @id", () => [{ id: 3, undone_at: null }]],
    ["FROM e_assessment_assignment_changes", () => [
      { kind: "em_added", target_id: 70 }, { kind: "em_removed", teacher_id: 5, subject_id: 2, class_id: 3 }]],
    ["DELETE FROM e_assessment_markers OUTPUT deleted.id", () => [{ id: 70 }]],
    ["INSERT INTO e_assessment_markers (teacher_id, subject_id, class_id) OUTPUT inserted.id", () => [{ id: 71 }]],
  ]);
  const r = await engine.undoBatch(pool, 3, 1);
  assert.strictEqual(r.status, 200, JSON.stringify(r));
  assert.strictEqual(r.restored, 2);
  assert.ok(log.some((l) => l.sql.includes("DELETE FROM e_assessment_markers OUTPUT deleted.id WHERE id IN (70)")));
  assert.ok(!log.some((l) => /TeacherSubjects/.test(l.sql)), "Who teaches what is not touched");
});
