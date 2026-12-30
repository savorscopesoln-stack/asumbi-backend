/* Exam integrity (anti-cheat reporting): the server-side tally of exam
   events, the auto-submit limit, the admin report, and the per-assessment
   threshold setting. Mocked pools only. */
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool, makeReq, makeRes } = require("./helpers/mockPool");
suite("u84ExamIntegrity.test.js");

const EI = require("../utils/examIntegrity");
const IC = require("../controllers/examIntegrity.controller");
const EA = require("../controllers/eAssessment.controller");

/* ---------------- pure rules ---------------- */
test("integrity rules: seriousness is decided by type, server-side", () => {
  for (const t of ["tab_hidden", "window_blur", "fullscreen_exit", "blocked_shortcut", "app_backgrounded", "lock_escaped", "window_minimized", "close_attempted", "threshold_reached", "auto_submitted"]) {
    assert.strictEqual(EI.isSeriousType(t), true, t);
  }
  for (const t of ["copy_attempt", "paste_attempt", "context_menu", "window_focus", "exam_started", "nonsense", "", null]) {
    assert.strictEqual(EI.isSeriousType(t), false, String(t));
  }
  assert.strictEqual(EI.labelFor("tab_hidden", ""), "Left the exam tab");
  assert.strictEqual(EI.labelFor("tab_hidden", "  custom words  "), "custom words");
  assert.strictEqual(EI.actionFor(2, 3), "record");
  assert.strictEqual(EI.actionFor(3, 3), "submit");
  assert.strictEqual(EI.actionFor(9, 0), "record");
  // The limit action is a real choice: submit OR lock, never both forced.
  assert.strictEqual(EI.actionFor(3, 3, "lock"), "lock");
  assert.strictEqual(EI.actionFor(3, 3, "submit"), "submit");
  assert.strictEqual(EI.actionFor(2, 3, "lock"), "record");
  assert.strictEqual(EI.cleanAction("lock"), "lock");
  assert.strictEqual(EI.cleanAction("SUBMIT"), "submit");
  assert.strictEqual(EI.cleanAction(null), null);
  assert.strictEqual(EI.cleanAction("explode"), "BAD");
  assert.strictEqual(EI.effectiveAction({}), "submit", "default action is submit");
  assert.strictEqual(EI.effectiveAction({ integrity_action: "lock" }), "lock");
  assert.strictEqual(EI.effectiveAction({ integrity_action: "nonsense" }), "submit");
});

test("integrity rules: threshold cleaning and effective limit", () => {
  assert.strictEqual(EI.cleanThreshold(null), null);
  assert.strictEqual(EI.cleanThreshold(undefined), null);
  assert.strictEqual(EI.cleanThreshold("3"), 3);
  assert.strictEqual(EI.cleanThreshold(0), 0);
  assert.strictEqual(EI.cleanThreshold(25), 20);
  assert.strictEqual(EI.cleanThreshold(2.5), "BAD");
  assert.strictEqual(EI.cleanThreshold(-1), "BAD");
  assert.strictEqual(EI.cleanThreshold("soon"), "BAD");

  assert.strictEqual(EI.effectiveThreshold({}), 3, "defaults (NULL values are strict)");
  assert.strictEqual(EI.effectiveThreshold(null), 3);
  assert.strictEqual(EI.effectiveThreshold({ lock_on_violations: 0, integrity_max_serious: 5 }), 0, "switch off = record only");
  assert.strictEqual(EI.effectiveThreshold({ lock_on_violations: 1, integrity_max_serious: 0 }), 0, "0 = record only");
  assert.strictEqual(EI.effectiveThreshold({ lock_on_violations: 1, integrity_max_serious: 5 }), 5);
  assert.strictEqual(EI.effectiveThreshold({ lock_on_violations: 1, integrity_max_serious: 99 }), 20, "capped");
});

/* ---------------- recording ---------------- */
function integrityPool(state) {
  return makeMockPool([
    ["CREATE TABLE exam_integrity_events", () => []],
    ["FROM e_assessment_exam_sessions WHERE token = @token", () => (state.session ? [state.session] : [])],
    ["SELECT lock_on_violations, integrity_max_serious, integrity_action FROM e_assessments", () => [state.security]],
    ["INSERT INTO exam_integrity_events", () => [{ id: 42 }]],
    ["SELECT COUNT(*) AS n FROM exam_integrity_events", () => [{ n: state.tally }]],
    ["UPDATE exam_integrity_events SET submit_now = 1", () => []],
  ]);
}
const liveSession = { id: 99, e_assessment_id: 5, student_id: 7, status: "active" };

test("record: a serious event is stored and tallied; below the limit nothing submits", async () => {
  const state = { session: { ...liveSession }, security: { lock_on_violations: 1, integrity_max_serious: null }, tally: 2 };
  const { pool, log } = integrityPool(state);
  const req = makeReq({ pool, body: { token: "ABC123", type: "tab_hidden", label: "Left the exam tab" }, user: { id: 7, name: "Amina Otieno" } });
  const res = makeRes();
  await IC.recordIntegrityEvent(req, res);
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(
    { recorded: res.body.recorded, serious: res.body.serious, seriousCount: res.body.seriousCount, threshold: res.body.threshold, action: res.body.action },
    { recorded: true, serious: true, seriousCount: 2, threshold: 3, action: "record" });
  const ins = log.find((l) => l.matched === "INSERT INTO exam_integrity_events");
  assert.ok(ins && ins.inputs.type === "tab_hidden" && ins.inputs.sid === 7 && ins.inputs.sname === "Amina Otieno" && ins.inputs.serious === 1, "event stored against the session's student");
  assert.ok(!log.some((l) => l.matched === "UPDATE exam_integrity_events SET submit_now = 1"), "no submit flag below the limit");
});

test("record: reaching the limit flags submit_now and answers action submit", async () => {
  const state = { session: { ...liveSession }, security: { lock_on_violations: 1, integrity_max_serious: 3 }, tally: 3 };
  const { pool, log } = integrityPool(state);
  const req = makeReq({ pool, body: { token: "ABC123", type: "window_blur" }, user: { id: 7, name: "Amina" } });
  const res = makeRes();
  await IC.recordIntegrityEvent(req, res);
  assert.strictEqual(res.body.action, "submit");
  assert.strictEqual(res.body.threshold, 3);
  assert.ok(log.some((l) => l.matched === "UPDATE exam_integrity_events SET submit_now = 1" && l.inputs.id === 42), "the triggering event is marked submit_now");
});

test("record: with the lock action chosen, the limit answers lock (not submit) and flags the event", async () => {
  const state = { session: { ...liveSession }, security: { lock_on_violations: 1, integrity_max_serious: 3, integrity_action: "lock" }, tally: 3 };
  const { pool, log } = integrityPool(state);
  const res = makeRes();
  await IC.recordIntegrityEvent(makeReq({ pool, body: { token: "ABC123", type: "tab_hidden" }, user: { id: 7, name: "Amina" } }), res);
  assert.strictEqual(res.body.action, "lock");
  assert.strictEqual(res.body.threshold, 3);
  assert.ok(log.some((l) => l.matched === "UPDATE exam_integrity_events SET submit_now = 1"), "the limit event is still marked");
});

test("record: minor events never submit, and a locked session only records", async () => {
  const state = { session: { ...liveSession, status: "locked" }, security: { lock_on_violations: 1, integrity_max_serious: 2 }, tally: 5 };
  const { pool, log } = integrityPool(state);
  const res1 = makeRes();
  await IC.recordIntegrityEvent(makeReq({ pool, body: { token: "ABC123", type: "copy_attempt" }, user: { id: 7, name: "Amina" } }), res1);
  assert.strictEqual(res1.body.serious, false);
  assert.strictEqual(res1.body.action, "record");
  assert.ok(!log.some((l) => l.matched.startsWith("SELECT COUNT")), "minor events are not tallied");

  const res2 = makeRes();
  await IC.recordIntegrityEvent(makeReq({ pool, body: { token: "ABC123", type: "tab_hidden" }, user: { id: 7, name: "Amina" } }), res2);
  assert.strictEqual(res2.body.recorded, true, "still recorded while locked");
  assert.strictEqual(res2.body.action, "record", "but never submits from a locked session");
});

test("record: unknown token 404s, another student's session is refused, ended sessions are ignored", async () => {
  const state = { session: null, security: { lock_on_violations: 1, integrity_max_serious: 3 }, tally: 0 };
  const { pool } = integrityPool(state);
  const res404 = makeRes();
  await IC.recordIntegrityEvent(makeReq({ pool, body: { token: "ZZZ999", type: "tab_hidden" }, user: { id: 7 } }), res404);
  assert.strictEqual(res404.statusCode, 404);

  state.session = { ...liveSession, student_id: 8 };
  const res403 = makeRes();
  await IC.recordIntegrityEvent(makeReq({ pool, body: { token: "ABC123", type: "tab_hidden" }, user: { id: 7 } }), res403);
  assert.strictEqual(res403.statusCode, 403);

  state.session = { ...liveSession, status: "ended" };
  const resEnded = makeRes();
  await IC.recordIntegrityEvent(makeReq({ pool, body: { token: "ABC123", type: "tab_hidden" }, user: { id: 7 } }), resEnded);
  assert.strictEqual(resEnded.body.recorded, false);
  assert.strictEqual(resEnded.body.ended, true);
});

/* ---------------- admin report ---------------- */
test("report: per-student tallies, effective threshold/action and submitted-vs-locked marking", async () => {
  const { pool } = makeMockPool([
    ["CREATE TABLE exam_integrity_events", () => []],
    ["SELECT lock_on_violations, integrity_max_serious, integrity_action FROM e_assessments", () => [{ lock_on_violations: 1, integrity_max_serious: 4, integrity_action: "lock" }]],
    ["GROUP BY e.student_id, e.student_name", () => [
      { student_id: 7, student_name: "Amina Otieno", serious: 4, minor: 1, events: 5, last_at: "2026-12-25T10:00:00", system_submitted: 0, limit_reached: 1 },
      { student_id: 9, student_name: "Brian Mwangi", serious: 1, minor: 0, events: 1, last_at: "2026-12-25T09:00:00", system_submitted: 1, limit_reached: 1 },
    ]],
    ["FROM exam_integrity_events", () => [{ id: 5, student_id: 7, event_type: "tab_hidden", serious: 1 }]],
  ]);
  const res = makeRes();
  await IC.getIntegrityReport(makeReq({ pool, params: { id: "5" } }), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.threshold, 4);
  assert.strictEqual(res.body.action, "lock");
  assert.strictEqual(res.body.students.length, 2);
  assert.strictEqual(res.body.students[0].system_submitted, false);
  assert.strictEqual(res.body.students[0].limit_reached, true, "reached the limit -> locked at the limit");
  assert.strictEqual(res.body.students[1].system_submitted, true);
  assert.strictEqual(res.body.events[0].event_type, "tab_hidden");
});

test("recent: flagged-student and serious totals for the panel strip", async () => {
  const { pool } = makeMockPool([
    ["CREATE TABLE exam_integrity_events", () => []],
    ["DATEADD(hour, -@h, SYSUTCDATETIME())", () => [
      { e_assessment_id: 5, student_id: 7, serious: 3, minor: 0 },
      { e_assessment_id: 5, student_id: 9, serious: 1, minor: 2 },
      { e_assessment_id: 6, student_id: 7, serious: 0, minor: 1 },
    ]],
  ]);
  const res = makeRes();
  await IC.getRecentIntegrity(makeReq({ pool, query: { hours: "24" } }), res);
  assert.strictEqual(res.body.hours, 24);
  assert.strictEqual(res.body.flaggedStudents, 2);
  assert.strictEqual(res.body.seriousEvents, 4);
  assert.strictEqual(res.body.students[0].student_name, "Student #7", "name falls back when the row has none");
});

/* ---------------- threshold setting ---------------- */
function securityPool() {
  const log = [];
  const pool = {
    request() {
      const inputs = {};
      const rq = {
        input(n, _t, v) { inputs[n] = v; return rq; },
        async query(sqlText) {
          const q = sqlText.replace(/\s+/g, " ").trim();
          log.push({ q, inputs: { ...inputs } });
          if (q.includes("CREATE TABLE exam_integrity_events")) return { recordset: [], recordsets: [[]] };
          if (q.includes("UPDATE e_assessments SET")) {
            return {
              recordset: [],
              recordsets: [
                [{ n: 1 }],
                [{ require_camera: 1, require_screen_share: 1, require_fullscreen: 1, lock_on_violations: 1, integrity_max_serious: inputs.integrity_max_serious ?? null, integrity_action: inputs.integrity_action ?? null }],
              ],
            };
          }
          return { recordset: [], recordsets: [[]] };
        },
      };
      return rq;
    },
  };
  return { pool, log };
}

test("security settings: the threshold validates and round-trips; bad values are rejected before any write", async () => {
  const { pool, log } = securityPool();
  const bad = makeRes();
  await EA.setSecuritySettings(makeReq({ pool, params: { id: "5" }, body: { integrity_max_serious: "whenever" } }), bad);
  assert.strictEqual(bad.statusCode, 400);
  assert.ok(!log.some((l) => l.q.includes("UPDATE e_assessments")), "nothing written for a bad threshold");

  const ok = makeRes();
  await EA.setSecuritySettings(makeReq({ pool, params: { id: "5" }, body: { integrity_max_serious: 5 } }), ok);
  assert.strictEqual(ok.statusCode, 200);
  assert.strictEqual(ok.body.security.integrity_max_serious, 5);
  const upd = log.find((l) => l.q.includes("UPDATE e_assessments SET"));
  assert.ok(upd.q.includes("integrity_max_serious = @integrity_max_serious"), "threshold in the UPDATE");
  assert.strictEqual(upd.inputs.integrity_max_serious, 5);

  const boolOnly = makeRes();
  await EA.setSecuritySettings(makeReq({ pool, params: { id: "5" }, body: { require_camera: false } }), boolOnly);
  assert.strictEqual(boolOnly.statusCode, 200, "boolean-only updates still work");
  assert.strictEqual(boolOnly.body.security.integrity_max_serious, 3, "NULL stored threshold reads back as the default 3");
  assert.strictEqual(boolOnly.body.security.integrity_action, "submit", "NULL stored action reads back as the default submit");

  const badAction = makeRes();
  const writesBefore = log.filter((l) => l.q.includes("UPDATE e_assessments")).length;
  await EA.setSecuritySettings(makeReq({ pool, params: { id: "5" }, body: { integrity_action: "explode" } }), badAction);
  assert.strictEqual(badAction.statusCode, 400);
  assert.strictEqual(log.filter((l) => l.q.includes("UPDATE e_assessments")).length, writesBefore, "nothing written for a bad action");

  const lockRes = makeRes();
  await EA.setSecuritySettings(makeReq({ pool, params: { id: "5" }, body: { integrity_action: "lock" } }), lockRes);
  assert.strictEqual(lockRes.statusCode, 200);
  assert.strictEqual(lockRes.body.security.integrity_action, "lock");
  const upd2 = log[log.length - 1];
  assert.ok(upd2.q.includes("integrity_action = @integrity_action") && upd2.inputs.integrity_action === "lock", "action in the UPDATE");
});
