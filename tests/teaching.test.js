/* Update 80: Staff & Users → Who teaches what (TeacherSubjects) and one class teacher per class (ClassTeachers),
   set by the admin in one place and read by the timetable, marks entry, e-assessments and the teacher's pages. */
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
suite("teaching.test.js");
const { makeMockPool: rawPool } = require("./helpers/mockPool");
const makeMockPool = (responses) => { const { pool, log } = rawPool(responses); pool.log = log; return pool; };
const T = require("../utils/teaching");

test("cell: exactly the teachers picked teach that subject in that class; duplicates go", () => {
  assert.deepStrictEqual(T.diffCell([{ id: 1, teacher_id: 5 }, { id: 2, teacher_id: 6 }, { id: 3, teacher_id: 5 }], [5, 7]), { add: [7], remove: [2, 3] });
  assert.deepStrictEqual(T.diffCell([{ id: 1, teacher_id: 5 }], []), { add: [], remove: [1] }, "an empty list clears it");
  assert.deepStrictEqual(T.diffCell([], ["4", 4, "x", -1]), { add: [4], remove: [] }, "only real ids, once");
  assert.deepStrictEqual(T.diffCell([{ id: 1, teacher_id: 5 }], [5]), { add: [], remove: [] });
});

test("class teacher: one per class; the first row is kept (stamp stays), extras go, none = removed", () => {
  const rows = [{ id: 9, teacherId: 4, sortOrder: 1 }, { id: 3, teacherId: 2, sortOrder: 0 }];
  assert.deepStrictEqual(T.classTeacherPlan(rows, 4), { action: "update", keepId: 3, teacherId: 4, previousTeacherId: 2, deleteIds: [9] });
  assert.deepStrictEqual(T.classTeacherPlan([{ id: 3, teacherId: 4, sortOrder: 0 }], "4"), { action: "same", keepId: 3, teacherId: 4, previousTeacherId: 4, deleteIds: [] });
  assert.deepStrictEqual(T.classTeacherPlan([], 4), { action: "insert", teacherId: 4, deleteIds: [] });
  assert.deepStrictEqual(T.classTeacherPlan(rows, null), { action: "remove", deleteIds: [3, 9] });
  assert.deepStrictEqual(T.classTeacherPlan([], ""), { action: "none", deleteIds: [] });
  assert.strictEqual(T.pairsLine([{ subject: "Mathematics", class_name: "Form 2 East" }, { subject: "Chemistry", class_name: "Form 2 East" }]), "Mathematics in Form 2 East, Chemistry in Form 2 East");
  assert.strictEqual(T.pairsLine([1, 2, 3, 4, 5, 6].map((i) => ({ subject: `S${i}`, class_name: "C" })), 4), "S1 in C, S2 in C, S3 in C, S4 in C and 2 more");
});

test("setCell: removes with undo history (e-assessment marking left alone, update 83), adds only real teachers, tells each teacher", async () => {
  const pool = makeMockPool([
    ["SELECT id, teacher_id FROM TeacherSubjects WHERE class_id = @c AND subject_id = @s", () => [{ id: 11, teacher_id: 5 }, { id: 12, teacher_id: 6 }]],
    ["DELETE FROM TeacherSubjects OUTPUT deleted.id", () => [{ id: 12, teacher_id: 6, subject_id: 2, class_id: 3 }]],
    ["INSERT INTO TeacherSubjects (teacher_id, subject_id, class_id) OUTPUT inserted.id", () => [{ id: 20, teacher_id: 7, subject_id: 2, class_id: 3 }]],
    ["INSERT INTO e_assessment_assignment_batches", () => [{ id: 1 }]],
    ["SELECT id, name FROM Subjects WHERE id IN", () => [{ id: 2, name: "Mathematics" }]],
    ["SELECT id, name FROM Classes WHERE id IN", () => [{ id: 3, name: "Form 2 East" }]],
  ]);
  const r = await T.setCell(pool, { classId: 3, subjectId: 2, teacherIds: [5, 7] }, 1);
  assert.deepStrictEqual(r, { ok: true, added: 1, removed: 1 });
  const sqls = pool.log.map((l) => l.sql);
  assert.ok(sqls.some((q) => /DELETE FROM TeacherSubjects OUTPUT .* WHERE id IN \(12\)/.test(q)), "only teacher 6's entry is removed");
  assert.ok(sqls.some((q) => q.includes("FROM Teachers t CROSS JOIN Subjects s CROSS JOIN Classes c WHERE t.id IN (7) AND s.id IN (2) AND c.id IN (3)")), "teacher 7 added, only if the ids exist");
  assert.ok(sqls.some((q) => /e_assessment_assignment_batches/i.test(q)), "kept in the undo history");
  assert.ok(!sqls.some((q) => /DELETE aa OUTPUT|DELETE ax OUTPUT|e_assessment_markers/.test(q)), "Who teaches what never takes e-assessment marking back (update 83)");
  assert.ok(sqls.some((q) => /You no longer teach Mathematics in Form 2 East|Notifications/i.test(q)), "the teacher is told");
  const bad = await T.setCell(pool, { classId: "x", subjectId: 2, teacherIds: [] }, 1);
  assert.strictEqual(bad.ok, false);
});

test("add: limits and messages", async () => {
  const pool = makeMockPool([]);
  assert.strictEqual((await T.addAssignments(pool, { teacherIds: [], subjectIds: [1], classIds: [1] })).status, 400);
  const many = Array.from({ length: 30 }, (_, i) => i + 1);
  const r = await T.addAssignments(pool, { teacherIds: many, subjectIds: many, classIds: many });
  assert.strictEqual(r.ok, false); assert.match(r.message, /at most 20000/);
  assert.strictEqual(pool.log.length, 0, "nothing written");
});

test("setClassTeacher: inserts, replaces (signature goes, stamp stays), removes, and checks the ids", async () => {
  const mk = (rows) => makeMockPool([
    ["SELECT id, name FROM Classes WHERE id = @c", () => [{ id: 3, name: "Form 2 East" }]],
    ["SELECT id, name FROM Teachers WHERE id = @t", (i) => (i.t === 99 ? [] : [{ id: i.t, name: "Peter Ouma" }])],
    ["SELECT id, teacherId, sortOrder FROM ClassTeachers WHERE UPPER(LTRIM(RTRIM(className))) = @n", (i) => { assert.strictEqual(i.n, "FORM 2 EAST"); return rows; }],
  ]);
  let pool = mk([]);
  let r = await T.setClassTeacher(pool, { classId: 3, teacherId: 4 });
  assert.strictEqual(r.action, "insert"); assert.strictEqual(r.teacher_name, "Peter Ouma");
  assert.ok(pool.log.some((l) => l.sql.startsWith("INSERT INTO ClassTeachers (className, name, teacherId, sortOrder) VALUES (@n, NULL, @t, 0)")));
  pool = mk([{ id: 3, teacherId: 2, sortOrder: 0 }, { id: 9, teacherId: 8, sortOrder: 1 }]);
  r = await T.setClassTeacher(pool, { classId: 3, teacherId: 4 });
  assert.strictEqual(r.action, "update");
  assert.ok(pool.log.some((l) => l.sql.includes("DELETE FROM ClassTeachers WHERE id = @id") && l.inputs.id === 9));
  assert.ok(pool.log.some((l) => l.sql.includes("UPDATE ClassTeachers SET teacherId = @t, name = NULL, signatureUrl = NULL") && !l.sql.includes("stampUrl")));
  pool = mk([{ id: 3, teacherId: 2, sortOrder: 0 }]);
  r = await T.setClassTeacher(pool, { classId: 3, teacherId: null });
  assert.strictEqual(r.action, "remove"); assert.strictEqual(r.teacher_name, null);
  assert.strictEqual((await T.setClassTeacher(mk([]), { classId: 3, teacherId: 99 })).status, 404);
  assert.strictEqual((await T.setClassTeacher(mk([]), { classId: 0, teacherId: 4 })).status, 400);
});

test("wiring: /api/teaching needs the Teachers page; School Settings keeps one class teacher per class", () => {
  const server = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  assert.ok(server.includes('app.use("/api/teaching", require("./routes/teaching")());'));
  const route = fs.readFileSync(path.join(__dirname, "../routes/teaching.js"), "utf8");
  assert.ok(route.includes('const guard = [protect, requirePage("Teachers")];'));
  for (const r of ['router.get("/", ...guard', 'router.put("/cell", ...guard', 'router.post("/add", ...guard', 'router.delete("/", ...guard', 'router.put("/class-teacher", ...guard']) assert.ok(route.includes(r), r);
  const ss = fs.readFileSync(path.join(__dirname, "../routes/schoolSettings.js"), "utf8");
  assert.ok(ss.includes("one class teacher per class: adding one for a class that has one replaces it"));
  assert.ok(ss.includes('return res.json({ success: true, replaced: true, classTeacher: upd.recordset[0] });'));
});
