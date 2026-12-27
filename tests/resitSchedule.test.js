const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
const { makeRes } = require("./helpers/mockPool");
const R = require("../utils/resitSchedule");
const { hasSavedAnswers, draftToAnswerArray, finalizeExpiredAttempts } = require("../utils/examAttempts");
const C = require("../controllers/eAssessment.controller");
const B = require("../controllers/resitBulk.controller");
const Replay = require("../controllers/examReplay.controller");

suite("resitSchedule.test.js");
const H = 3600000;
const fixed = new Date("2026-12-25T08:00:00Z");
const future = () => ({ starts_at: new Date(Date.now() + H).toISOString(), expires_at: new Date(Date.now() + 3 * H).toISOString() });
const call = async (fn, pool, body = {}, extra = {}) => {
  const res = makeRes(); res.set = () => res;
  await fn({ pool, body, params: {}, query: {}, user: { id: 99, role: "admin" }, ...extra }, res);
  return res;
};
const poolFor = (responses = [], defaultRows = []) => {
  const log = [];
  const pool = { request() {
    const inputs = {};
    const request = {
      input(name, _type, value) { inputs[name] = value; return this; },
      async query(text) {
        const sql = text.replace(/\s+/g, " ").trim();
        const match = responses.find(([pattern]) => typeof pattern === "string" ? sql.includes(pattern) : pattern.test(sql));
        const out = match ? await match[1](inputs) : defaultRows;
        const result = Array.isArray(out) ? { recordset: out, rowsAffected: [1] } : out || { recordset: [], rowsAffected: [1] };
        log.push({ sql, inputs: { ...inputs }, result });
        return result;
      },
    };
    return request;
  } };
  return { pool, log };
};
const grantPool = (session = [], submission = [], extra = []) => poolFor([
  ["SELECT id, title FROM e_assessments", () => [{ id: 7, title: "Maths" }]],
  ["SELECT st.id, st.status", (i) => [{ id: i.sid, status: "active", deactivated: 0 }]],
  ["SELECT * FROM e_assessment_exam_sessions WHERE e_assessment_id", () => session],
  ["SELECT id FROM e_assessment_submissions WHERE e_assessment_id", () => submission],
  ...extra,
]);

test("bare EAT datetimes and date-only values are real UTC instants; offsets are absolute", () => {
  assert.strictEqual(R.parseDate("2026-12-25T11:00").toISOString(), "2026-12-25T08:00:00.000Z");
  assert.strictEqual(R.parseDate("2026-12-25").toISOString(), "2026-12-24T21:00:00.000Z");
  assert.strictEqual(R.parseDate("2026-12-25T11:00:00+03:00").toISOString(), "2026-12-25T08:00:00.000Z");
  assert.strictEqual(R.parseDate("2026-12-25T08:00:00Z").toISOString(), "2026-12-25T08:00:00.000Z");
  assert.strictEqual(R.parseDate("2026-02-30T11:00"), null);
  assert.strictEqual(R.parseDate("2026-02-30T11:00:00+03:00"), null);
  assert.strictEqual(R.parseDate("not-a-date"), null);
});

test("schedule aliases, 24-hour default and boundary validation", () => {
  const def = R.parseResitSchedule({}, fixed);
  assert.strictEqual(def.starts.getTime(), fixed.getTime());
  assert.strictEqual(def.expires.getTime(), fixed.getTime() + 24 * H);
  const alias = R.parseResitSchedule({ resit_starts_at: "2026-12-25T12:00", resit_expires_at: "2026-12-25T13:00" }, fixed);
  assert.strictEqual(alias.starts.toISOString(), "2026-12-25T09:00:00.000Z");
  assert.strictEqual(alias.expires.toISOString(), "2026-12-25T10:00:00.000Z");
  assert.match(R.parseResitSchedule({ starts_at: "2026-12-25T10:58" }, fixed).error, /past/);
  assert.ok(!R.parseResitSchedule({ starts_at: "2026-12-25T10:59" }, fixed).error, "one-minute tolerance");
  assert.match(R.parseResitSchedule({ starts_at: "2026-12-25T12:00", expires_at: "2026-12-25T12:00" }, fixed).error, /after/);
});

test("scheduled, open, expired and legacy states; expiry wins at the exact boundary", () => {
  const row = { resit_allowed: 1, resit_starts_at: "2026-12-25T09:00:00Z", resit_expires_at: "2026-12-25T10:00:00Z" };
  assert.strictEqual(R.resitState(row, fixed), "scheduled");
  assert.strictEqual(R.resitState(row, new Date("2026-12-25T09:00:00Z")), "open");
  assert.strictEqual(R.resitState(row, new Date("2026-12-25T10:00:00Z")), "expired");
  assert.deepStrictEqual([R.resitAccessError(row, fixed).status, R.resitAccessError(row, fixed).code], [409, "RESIT_NOT_STARTED"]);
  assert.deepStrictEqual([R.resitAccessError(row, new Date("2026-12-25T10:00:00Z")).status, R.resitAccessError(row, new Date("2026-12-25T10:00:00Z")).code], [410, "RESIT_EXPIRED"]);
  assert.strictEqual(R.resitState({ resit_allowed: 1 }, fixed), "open");
  assert.strictEqual(R.resitState({ resit_allowed: 0, resit_expired_at: fixed }, fixed), "expired");
  assert.strictEqual(R.resitState({ resit_allowed: 0 }, fixed), null);
});

test("blank drafts, empty HTML and blank tables preserve marks; text, drawing and numeric choices count", () => {
  assert.strictEqual(hasSavedAnswers({}), false);
  assert.strictEqual(hasSavedAnswers({ 1: "", 2: "<p><br></p>", 3: "<table><tr><td>&nbsp;</td></tr></table>" }), false);
  assert.strictEqual(hasSavedAnswers({ 1: "<p>Answer</p>" }), true);
  assert.strictEqual(hasSavedAnswers({ 1: '<img src="data:image/png;base64,x">' }), true);
  assert.strictEqual(hasSavedAnswers({ 1: 0 }), true);
  assert.deepStrictEqual(draftToAnswerArray({ 1: "A", 2: "<p>Essay</p>" }, { 1: "mcq", 2: "essay" }), [{ question_id: 1, selected_option: "A" }, { question_id: 2, essay_answer: "<p>Essay</p>" }]);
});

test("a never-sat student gets attempt 1; an expired unused grant can be reissued without increment", async () => {
  const first = grantPool();
  const r = await call(C.grantResit, first.pool, { assessment_id: 7, student_id: 12, ...future() });
  assert.strictEqual(r.statusCode, 200); assert.strictEqual(r.body.attempt_no, 1);
  assert.ok(first.log.some((x) => x.sql.includes("INSERT INTO e_assessment_exam_sessions") && x.inputs.attempt === 1 && x.inputs.starts instanceof Date && x.inputs.expires instanceof Date));
  const expired = grantPool([{ id: 20, status: "ended", resit_allowed: 0, attempt_no: 1, activated_at: null, resit_expired_at: new Date(Date.now() - H) }]);
  const again = await call(C.grantResit, expired.pool, { assessment_id: 7, student_id: 12, ...future() });
  assert.strictEqual(again.statusCode, 200); assert.strictEqual(again.body.attempt_no, 1);
  assert.ok(expired.log.some((x) => x.sql.includes("UPDATE e_assessment_exam_sessions") && x.inputs.attempt === 1));
});

test("a pending resit or active ordinary sitting cannot be overwritten; a completed legacy resit can", async () => {
  const pending = grantPool([{ id: 20, status: "issued", resit_allowed: 1, attempt_no: 2 }]);
  assert.strictEqual((await call(C.grantResit, pending.pool, { assessment_id: 7, student_id: 12, ...future() })).statusCode, 409);
  const active = grantPool([{ id: 20, status: "active", resit_allowed: 0, attempt_no: 1, activated_at: fixed }]);
  assert.strictEqual((await call(C.grantResit, active.pool, { assessment_id: 7, student_id: 12, ...future() })).statusCode, 409);
  const done = grantPool([{ id: 20, status: "ended", resit_allowed: 1, attempt_no: 2 }], [{ id: 5 }]);
  const again = await call(C.grantResit, done.pool, { assessment_id: 7, student_id: 12, ...future() });
  assert.strictEqual(again.statusCode, 200); assert.strictEqual(again.body.attempt_no, 3);
});

test("group grants resolve class/school on the server and batch notifications; legacy checkbox items stay supported", async () => {
  const base = [
    ["SELECT id, title FROM e_assessments", () => [{ id: 7, title: "Maths" }]],
    ["SELECT id FROM Classes", () => [{ id: 3 }]],
    ["SELECT st.id, st.name, st.status", () => [{ id: 11, name: "A", status: "active" }, { id: 12, name: "B", status: "active" }]],
    ["SELECT * FROM e_assessment_exam_sessions", () => []],
    ["SELECT id FROM e_assessment_submissions", () => []],
  ];
  for (const scope of ["class", "school"]) {
    const m = poolFor(base);
    const r = await call(B.grantResitBulk, m.pool, { assessment_id: 7, scope, class_id: 3, ...future() });
    assert.strictEqual(r.statusCode, 200); assert.strictEqual(r.body.granted, 2);
    assert.ok(m.log.some((x) => x.sql.includes("INSERT INTO Notifications") && x.inputs.recipientId0 && x.inputs.recipientId1));
    assert.ok(m.log.filter((x) => x.sql.includes("INSERT INTO Notifications")).length === 1);
    if (scope === "class") assert.ok(m.log.some((x) => x.sql.includes("INNER JOIN Classes") && x.inputs.classId === 3));
  }
  const legacy = grantPool();
  const r = await call(B.grantResitBulk, legacy.pool, { items: [{ assessment_id: 7, student_id: 12 }, { assessment_id: 7, student_id: 12 }], ...future() });
  assert.strictEqual(r.body.granted, 1); assert.strictEqual(r.body.scope, null);
});

test("manual submission at expiry is refused; auto expiry with blank saved work closes without touching previous marks", async () => {
  const expired = { id: 20, e_assessment_id: 7, student_id: 12, token: "ABC123", status: "active", activated_at: fixed, resit_allowed: 1, resit_expires_at: new Date(Date.now() - H) };
  const m = poolFor([
    ["SELECT * FROM e_assessment_exam_sessions WHERE token", () => [expired]],
    ["SELECT answers_json FROM e_assessment_drafts", () => [{ answers_json: JSON.stringify({ 1: "<p><br></p>" }) }]],
  ]);
  const req = { user: { id: 12, role: "student" } };
  const body = { assessment_id: 7, token: "ABC123", device_id: "dev", answers: [{ question_id: 1, selected_option: "A" }] };
  const manual = await call(C.submitEAssessment, m.pool, body, req);
  assert.strictEqual(manual.statusCode, 410); assert.strictEqual(manual.body.code, "RESIT_EXPIRED");
  const auto = await call(C.submitEAssessment, m.pool, { ...body, auto: true }, req);
  assert.strictEqual(auto.statusCode, 200); assert.strictEqual(auto.body.expired, true); assert.strictEqual(auto.body.submission_id, null);
  assert.ok(m.log.some((x) => x.sql.includes("resit_expired_at = GETUTCDATE()")));
  assert.ok(!m.log.some((x) => x.sql.includes("e_assessment_attempt_history") || x.sql.includes("INSERT INTO e_assessment_submissions")));
});

test("unused resit sweep closes grants; active blank work does not submit a zero over prior marks", async () => {
  const m = poolFor([
    ["SELECT es.id AS session_id", () => [{ session_id: 20, session_status: "active", e_assessment_id: 7, student_id: 12, resit_allowed: 1, resit_expires_at: new Date(Date.now() - H), answers_json: JSON.stringify({ 1: "<p><br></p>" }) }]],
  ]);
  assert.strictEqual(await finalizeExpiredAttempts(m.pool), 0);
  assert.ok(m.log.some((x) => x.sql.includes("WHERE status = 'issued' AND activated_at IS NULL")));
  assert.ok(m.log.some((x) => x.sql.includes("WHERE id = @id AND status IN ('active','locked','issued')")));
});

test("main-exam replay validates a window and grants absent students a scheduled first sitting", async () => {
  const m = poolFor([
    ["FROM exam_subject_sessions WHERE id", () => [{ id: 4, subject: "Maths", paper_label: "1", status: "ended", e_assessment_id: 7 }]],
    ["FROM e_assessments ea INNER JOIN Students st", () => [{ id: 12, name: "A", username: "A", studentClass: "Form 1" }]],
    ["SELECT es.student_id FROM e_assessment_exam_sessions", () => []],
    ["UPDATE e_assessment_exam_sessions", () => ({ recordset: [], rowsAffected: [0] })],
  ]);
  const invalid = await call(Replay.grantReplay, m.pool, { student_ids: [12], starts_at: "invalid" }, { params: { mainExamId: "1", id: "4" } });
  assert.strictEqual(invalid.statusCode, 400);
  const dates = future();
  const ok = await call(Replay.grantReplay, m.pool, { student_ids: [12], ...dates }, { params: { mainExamId: "1", id: "4" } });
  assert.strictEqual(ok.statusCode, 200); assert.strictEqual(ok.body.granted, 1); assert.strictEqual(ok.body.starts_at, dates.starts_at);
  const insert = m.log.find((x) => x.sql.includes("INSERT INTO e_assessment_exam_sessions"));
  assert.ok(insert && insert.inputs.starts instanceof Date && insert.inputs.expires instanceof Date);
  assert.ok(m.log.some((x) => x.sql.includes("INSERT INTO exam_audit_log") && x.inputs.details.includes(dates.expires_at)));
});

test("schema and SQL use UTC, a filtered expiry index and hard cutoff guards", () => {
  const schema = fs.readFileSync(path.join(__dirname, "../utils/ensureSchema.js"), "utf8");
  assert.ok(schema.includes('"resit_starts_at", "DATETIME2(3) NULL"'));
  assert.ok(schema.includes('"resit_expires_at", "DATETIME2(3) NULL"'));
  assert.ok(schema.includes("WHERE resit_allowed = 1 AND resit_expires_at IS NOT NULL"));
  assert.ok(R.resitNotExpiredSql().includes("GETUTCDATE()"));
  assert.ok(R.resitListedSql().includes("resit_expired_at IS NOT NULL"));
});
