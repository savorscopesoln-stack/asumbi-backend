/* update 70: continuous-assessment marks (POST /api/marks/save) — the bugs from the marks review. */
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool, makeReq, makeRes } = require("./helpers/mockPool");
const sql = require("mssql");
const C = require("../utils/caMarks");
suite("caMarks.test.js");

const save = C.saveHandler(sql);
const admin = { id: 1, role: "admin", name: "Office" };
function pool({ a = { id: 5, name: "CAT 1", totalMarks: 30, status: "Active", startDate: null, endDate: "2020-01-01", sourceSystem: "manual" }, subjects = [{ subjectId: 9 }], students = [{ studentId: 101 }, { studentId: 102 }, { studentId: 103 }], existing = [] } = {}) {
  return makeMockPool([
    ["SELECT * FROM Assessments WHERE id = @assessmentId", () => (a ? [a] : [])],
    ["SELECT subjectId FROM AssessmentSubjects", () => subjects],
    ["SELECT studentId FROM AssessmentStudents", () => students],
    ["DELETE FROM Marks WHERE studentId = @studentId", (i) => [{ removed: existing.includes(i.studentId) ? 1 : 0 }]],
    ["IF EXISTS (SELECT 1 FROM Marks WITH (UPDLOCK, HOLDLOCK)", (i) => (existing.includes(i.studentId) ? [] : [{ inserted: 1 }])],
    ["SELECT name FROM Subjects", () => [{ name: "Maths" }]],
  ]);
}
const post = async (p, data, extra = {}) => { const res = makeRes(); await save(makeReq({ pool: p, user: admin, body: { assessmentId: 5, subjectId: 9, data, ...extra } }), res); return res; };
const writes = (log) => log.filter((l) => /INSERT INTO Marks|UPDATE Marks/.test(l.sql));

test("a blank mark is not saved as 0: nothing is written for it (and an old mark is removed); no notice for it", async () => {
  const { pool: p, log } = pool({ existing: [102] });
  const res = await post(p, [{ studentId: 101, rawScore: 20 }, { studentId: 102, rawScore: "" }, { studentId: 103, rawScore: null }]);
  assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepStrictEqual([res.body.saved, res.body.cleared, res.body.blank], [1, 1, 1]);
  assert.strictEqual(writes(log).length, 1);
  assert.strictEqual(writes(log)[0].inputs.studentId, 101);
  const n = log.find((l) => /INSERT INTO Notifications/i.test(l.sql));
  assert.ok(n && n.inputs.recipientId0 === 101 && n.inputs.recipientId1 === undefined, "only the student with a new mark is told");
});

test("a real 0 is saved as 0 (Fail), decimals are kept, percentage uses the assessment's total", async () => {
  const { pool: p, log } = pool();
  const res = await post(p, [{ studentId: 101, rawScore: 0 }, { studentId: 102, rawScore: "22.5" }]);
  assert.strictEqual(res.statusCode, 200);
  const [w0, w1] = writes(log);
  assert.deepStrictEqual([w0.inputs.score, w0.inputs.grade], [0, "Fail"]);
  assert.deepStrictEqual([w1.inputs.score, w1.inputs.percentage, w1.inputs.grade], [22.5, 75, "Distinction"]);
});

test("out-of-range, text and students not on the list are refused with a list; nothing is saved", async () => {
  const { pool: p, log } = pool();
  const res = await post(p, [{ studentId: 101, rawScore: 31 }, { studentId: 102, rawScore: "abc" }, { studentId: 103, rawScore: -1 }, { studentId: 999, rawScore: 5 }]);
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(res.body.errors.length, 4);
  assert.strictEqual(writes(log).length, 0);
});

test("only a Closed (not Active) assessment locks; the end date does not; exam records are refused", async () => {
  assert.strictEqual((await post(pool().pool, [{ studentId: 101, rawScore: 5 }])).statusCode, 200, "past end date still saves");
  const closed = await post(pool({ a: { id: 5, totalMarks: 30, status: "Closed" } }).pool, [{ studentId: 101, rawScore: 5 }]);
  assert.strictEqual(closed.statusCode, 409);
  const exam = await post(pool({ a: { id: 5, totalMarks: 30, status: "Active", sourceSystem: "e_assessment" } }).pool, [{ studentId: 101, rawScore: 5 }]);
  assert.strictEqual(exam.statusCode, 409);
  assert.ok(/exam/.test(exam.body.message));
  assert.strictEqual((await post(pool({ a: null }).pool, [{ studentId: 101, rawScore: 5 }])).statusCode, 404);
  const future = await post(pool({ a: { id: 5, totalMarks: 30, status: "Active", startDate: "2999-01-01" } }).pool, [{ studentId: 101, rawScore: 5 }]);
  assert.strictEqual(future.statusCode, 409);
});

test("a subject outside the assessment is refused; the same student twice counts once", async () => {
  assert.strictEqual((await post(pool().pool, [{ studentId: 101, rawScore: 5 }], { subjectId: 4 })).statusCode, 400);
  const { pool: p, log } = pool();
  const res = await post(p, [{ studentId: 101, rawScore: 5 }, { studentId: 101, rawScore: 9 }]);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(writes(log).length, 1);
  assert.strictEqual(writes(log)[0].inputs.score, 5);
});

test("the save runs in one transaction when the pool has one, and rolls back on a failure", async () => {
  const events = [];
  const fake = {
    transaction() {
      return {
        async begin() { events.push("begin"); }, async commit() { events.push("commit"); }, async rollback() { events.push("rollback"); },
        request() { const r = { input() { return r; }, async query(q) { if (/INSERT INTO Marks/.test(q)) throw new Error("boom"); return { recordset: [] }; } }; return r; },
      };
    },
  };
  await assert.rejects(C.saveRows(fake, sql, { assessmentId: 5, subjectId: 9, max: 30, rows: [{ studentId: 1, score: 4 }] }));
  assert.deepStrictEqual(events, ["begin", "rollback"]);
});

test("the old route is gone and the save is for the office only (Marks page)", async () => {
  const fs = require("fs"), path = require("path");
  assert.ok(!fs.existsSync(path.join(__dirname, "../routes/marks.js")), "dead routes/marks.js removed");
  const srv = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  assert.ok(srv.includes(`app.post("/api/marks/save", protect, requirePage("Marks"),`));
  assert.ok(!/Number\(m\.rawScore \|\| 0\)/.test(srv), "no blank-as-zero");
});
