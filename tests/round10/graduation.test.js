/* Graduation eligibility rules (services/graduation/rules.js) and the ceremony route on a mock pool. */
const test = require("node:test");
const assert = require("node:assert");
const { cleanRules, summariseMarks, evaluateCandidate, isIncluded, cleanDecision } = require("../../services/graduation/rules");

const base = {
  yearOfStudy: 3, status: "active", finalYear: 3, balance: 0, feesKnown: true,
  marks: { mean: 64, subjects: [{ subject: "Maths", pct: 70 }, { subject: "English", pct: 58 }], failed: [], missing: [] },
  clear_library: true, clear_property: true, clear_deposit: false, hold: false,
};

test("defaults: everything on except the gown-deposit clearance", () => {
  const r = cleanRules(null);
  assert.strictEqual(r.final_year.enabled, true);
  assert.strictEqual(r.fees_cleared.max_balance, 0);
  assert.strictEqual(r.clearance.deposit, false);
  assert.strictEqual(r.marks_complete.min_average, null);
});

test("cleanRules accepts stored JSON and clamps numbers", () => {
  const r = cleanRules(JSON.stringify({ fees_cleared: { enabled: "1", max_balance: -50 }, marks_complete: { min_average: 140 }, no_hold: { enabled: false } }));
  assert.strictEqual(r.fees_cleared.enabled, true);
  assert.strictEqual(r.fees_cleared.max_balance, 0);
  assert.strictEqual(r.marks_complete.min_average, 100);
  assert.strictEqual(r.no_hold.enabled, false);
  assert.deepStrictEqual(cleanRules("not json"), cleanRules({}));
});

test("a clean final-year student is eligible", () => {
  const ev = evaluateCandidate(base, {});
  assert.strictEqual(ev.eligible, true, JSON.stringify(ev.checks));
  assert.deepStrictEqual(ev.failing, []);
});

test("fee balance blocks unless within the allowed amount", () => {
  assert.deepStrictEqual(evaluateCandidate({ ...base, balance: 1500 }, {}).failing, ["fees_cleared"]);
  assert.strictEqual(evaluateCandidate({ ...base, balance: 1500 }, { fees_cleared: { enabled: true, max_balance: 2000 } }).eligible, true);
  assert.strictEqual(evaluateCandidate({ ...base, balance: 1500 }, { fees_cleared: { enabled: false } }).eligible, true);
  const off = evaluateCandidate({ ...base, balance: 9999, feesKnown: false }, {});
  assert.strictEqual(off.eligible, true, "fees module not in use: check skipped");
  assert.strictEqual(off.checks.find((c) => c.key === "fees_cleared").skipped, true);
});

test("marks: missing, failed and minimum mean", () => {
  assert.deepStrictEqual(evaluateCandidate({ ...base, marks: null }, {}).failing, ["marks_complete"]);
  const failed = { ...base, marks: { ...base.marks, failed: ["English"] } };
  assert.deepStrictEqual(evaluateCandidate(failed, {}).failing, ["marks_complete"]);
  assert.strictEqual(evaluateCandidate(failed, { marks_complete: { enabled: true, require_all_passed: false } }).eligible, true);
  assert.deepStrictEqual(evaluateCandidate(base, { marks_complete: { enabled: true, min_average: 70 } }).failing, ["marks_complete"]);
  const missing = evaluateCandidate({ ...base, marks: { ...base.marks, missing: ["Biology"] } }, {});
  assert.match(missing.checks.find((c) => c.key === "marks_complete").detail, /No mark: Biology/);
});

test("clearance items, hold, year and status", () => {
  assert.deepStrictEqual(evaluateCandidate({ ...base, clear_library: false }, {}).failing, ["clearance"]);
  assert.deepStrictEqual(evaluateCandidate(base, { clearance: { enabled: true, library: true, property: true, deposit: true } }).failing, ["clearance"]);
  assert.deepStrictEqual(evaluateCandidate({ ...base, hold: true, hold_reason: "Discipline case" }, {}).failing, ["no_hold"]);
  assert.deepStrictEqual(evaluateCandidate({ ...base, yearOfStudy: 2 }, {}).failing, ["final_year"]);
  assert.deepStrictEqual(evaluateCandidate({ ...base, status: "suspended" }, {}).failing, ["active_status"]);
  const all = evaluateCandidate({ ...base, yearOfStudy: 1, status: "inactive", balance: 10, hold: true, clear_library: false, marks: null }, {});
  assert.strictEqual(all.failing.length, 6);
});

test("the admin's decision wins over the automatic check", () => {
  assert.strictEqual(isIncluded("auto", true), true);
  assert.strictEqual(isIncluded("auto", false), false);
  assert.strictEqual(isIncluded("include", false), true);
  assert.strictEqual(isIncluded("exclude", true), false);
  assert.strictEqual(cleanDecision("INCLUDE"), "include");
  assert.strictEqual(cleanDecision("whatever"), "auto");
});

// the house rounding rule (NEXT_SESSION: "ROUNDING RULE CHANGED") is the nearest whole number, as on the report cards
test("summariseMarks averages per subject and rounds like the report cards", () => {
  const m = summariseMarks([
    { subject: "Maths", pct: 80 }, { subject: "maths", pct: 61 }, { subject: "English", pct: 39.4 }, { subject: "History", pct: null },
  ], 40);
  assert.deepStrictEqual(m.subjects.map((s) => [s.subject, s.pct]), [["English", 39], ["History", null], ["Maths", 71]]);
  assert.strictEqual(m.mean, 55);
  assert.deepStrictEqual(m.failed, ["English"]);
  assert.deepStrictEqual(m.missing, ["History"]);
});

/* ---- route on a scripted pool ---- */
process.env.DB_USER = process.env.DB_USER || "x"; process.env.DB_PASSWORD = process.env.DB_PASSWORD || "x";
process.env.DB_SERVER = process.env.DB_SERVER || "x"; process.env.DB_NAME = process.env.DB_NAME || "x";
const { buildCeremonyView } = require("../../routes/graduation");

function scriptedPool(handlers) {
  const log = [];
  const request = () => {
    const params = {};
    const rq = {
      input(n, t, v) { params[n] = arguments.length === 2 ? t : v; return rq; },
      async query(q) {
        log.push(q);
        for (const [re, fn] of handlers) if (re.test(q)) { const rows = fn(params, q) || []; return { recordset: rows, recordsets: [rows], rowsAffected: [rows.length] }; }
        return { recordset: [], recordsets: [[]], rowsAffected: [0] };
      },
    };
    return rq;
  };
  return { pool: { request }, log };
}

test("ceremony view: pool sync, fees, marks and checks come together", async () => {
  const { pool, log } = scriptedPool([
    [/SchoolSettings/, () => [{ finalYear: 3 }]],
    [/FROM GradingSystem/, () => []],
    [/INSERT INTO grad_candidates/, () => []],
    [/FROM grad_candidates g JOIN Students s/, () => [
      { student_id: 1, name: "Faith", admissionNo: "A1", studentClass: "F4", yearOfStudy: 3, studentStatus: "active", decision: "auto", clear_library: 1, clear_property: 1, clear_deposit: 0, hold: 0 },
      { student_id: 2, name: "Brian", admissionNo: "A2", studentClass: "F4", yearOfStudy: 3, studentStatus: "active", decision: "include", decision_reason: "Board approved", clear_library: 1, clear_property: 1, clear_deposit: 0, hold: 0 },
      { student_id: 3, name: "Cate", admissionNo: "A3", studentClass: "F4", yearOfStudy: 3, studentStatus: "active", decision: "auto", clear_library: 0, clear_property: 1, clear_deposit: 0, hold: 0, gown_issued_at: new Date() },
    ]],
    [/OBJECT_ID\(N'fee_charges'/, () => [{ ok: 1 }]],
    [/SUM\(amount\) AS charged/, () => [{ student_id: 1, charged: 1000, paid: 1000 }, { student_id: 2, charged: 5000, paid: 1000 }, { student_id: 3, charged: 0, paid: 0 }]],
    [/FROM Marks m/, () => [
      { studentId: 1, subject: "Maths", score: 70, percentage: 70, totalMarks: 100 },
      { studentId: 2, subject: "Maths", score: 30, percentage: 30, totalMarks: 100 },
      { studentId: 3, subject: "Maths", score: 66, percentage: null, totalMarks: 100 },
    ]],
  ]);
  const v = await buildCeremonyView(pool, { id: 9, status: "draft", rules: cleanRules({}), marks_exam_id: null });
  assert.ok(log.some((q) => /INSERT INTO grad_candidates/.test(q)), "final-year students joined the pool");
  const by = Object.fromEntries(v.candidates.map((c) => [c.name, c]));
  assert.strictEqual(by.Faith.eligible, true);
  assert.strictEqual(by.Faith.marks.grade, "3", "70% is grade 3 on the default grading system");
  assert.deepStrictEqual(by.Brian.failing.sort(), ["fees_cleared", "marks_complete"]);
  assert.strictEqual(by.Brian.included, true, "included by hand despite failing checks");
  assert.strictEqual(by.Brian.balance, 4000);
  assert.deepStrictEqual(by.Cate.failing, ["clearance"]);
  assert.strictEqual(by.Cate.gown.state, "issued");
  assert.strictEqual(v.counts.included, 2);
  assert.strictEqual(v.counts.by_check.fees_cleared, 1);
});

test("a published final list stops the pool changing", async () => {
  const { pool, log } = scriptedPool([[/FROM grad_candidates g JOIN Students s/, () => []]]);
  await buildCeremonyView(pool, { id: 9, status: "final", rules: cleanRules({}), marks_exam_id: null });
  assert.ok(!log.some((q) => /INSERT INTO grad_candidates/.test(q)));
});
