/* GET /e-assessments/:id/questions: a portal-logged-in student could read any paper (e.g. tomorrow's exam). */
const { suite, test, assert } = require("./helpers/tinytest");
suite("eAssessmentQuestionsGate.test.js");
const { getAssessmentQuestions } = require("../controllers/eAssessment.controller");
const mk = () => { const log = []; return { log, request() { const r = { input() { return r; }, async query(q) { log.push(q); return { recordset: [] }; } }; return r; } }; };
const res = () => { const r = { statusCode: 200 }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
test("student without an exam session for THIS paper: 403, no SQL", async () => {
  for (const user of [{ id: 1, role: "student" }, { id: 1, role: "student", examOnly: true, examAssessmentId: 8 }]) {
    const p = mk(), r = res(); await getAssessmentQuestions({ pool: p, params: { id: "9" }, user }, r);
    assert.strictEqual(r.statusCode, 403); assert.strictEqual(p.log.length, 0);
  }
});
test("exam session for this paper, and staff, still get through", async () => {
  for (const user of [{ id: 1, role: "student", examOnly: true, examAssessmentId: 9 }, { id: 2, role: "teacher" }, { id: 3, role: "admin" }]) {
    const p = mk(), r = res(); await getAssessmentQuestions({ pool: p, params: { id: "9" }, user }, r);
    assert.notStrictEqual(r.statusCode, 403, user.role); assert.ok(p.log.length > 0);
  }
});
