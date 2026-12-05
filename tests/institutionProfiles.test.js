/* Institution types (TTC / Junior School / Senior School / TVET / TTI):
   profile data, grading presets, rubric templates, the Finance endpoints. */
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool, makeReq, makeRes } = require("./helpers/mockPool");
const P = require("../utils/institutionProfiles");
const { cleanGradingPayload } = require("../utils/gradingSave");
const { getGradeForScore, getOverallResultWithFails } = require("../utils/grading");
const L = require("../utils/lmsRubrics");

suite("institutionProfiles.test.js");

test("frontend copy of the profile data is identical to the backend copy", () => {
  const fe = path.join(__dirname, "../../frontend/src/config/institutionProfiles.json");
  if (!fs.existsSync(fe)) return; // backend-only checkout
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(fe, "utf8")), P.DATA);
});

test("every type is complete and TTC stays the default", () => {
  assert.strictEqual(P.DEFAULT_TYPE, "ttc");
  assert.deepStrictEqual(P.TYPE_KEYS.slice(0, 1), ["ttc"]);
  ["junior", "senior", "tvet", "tti"].forEach((k) => assert.ok(P.TYPE_KEYS.includes(k), k));
  for (const k of P.TYPE_KEYS) {
    const t = P.DATA.types[k];
    for (const f of ["learner", "learners", "teacher", "subject", "subjects", "className", "reportTitle", "idLabel"]) assert.ok(t.terms[f], `${k}.terms.${f}`);
    assert.ok(P.DATA.gradingPresets[t.defaultGrading], `${k} default grading exists`);
    assert.ok(t.gradingPresets.includes(t.defaultGrading), `${k} default grading is offered`);
    t.rubricTemplates.forEach((r) => assert.ok(P.DATA.rubricTemplates[r], `${k} rubric ${r} exists`));
  }
  assert.strictEqual(P.normaliseType(null), "ttc");
  assert.strictEqual(P.normaliseType("nonsense"), "ttc");
  assert.strictEqual(P.normaliseType("junior"), "junior");
});

test("TTC keeps the original KNEC scale and positions", () => {
  const ttc = P.getType("ttc");
  assert.strictEqual(ttc.report.positions, true);
  assert.strictEqual(ttc.report.layout, "knec_legacy");
  const { DEFAULT_GRADING_SYSTEM } = require("../utils/grading");
  const preset = P.gradingPreset("knec_college");
  assert.deepStrictEqual(preset.gradeBands, DEFAULT_GRADING_SYSTEM.gradeBands);
  assert.deepStrictEqual(preset.overallBands, DEFAULT_GRADING_SYSTEM.overallBands);
});

test("CBE junior/senior and CBET do not rank learners", () => {
  for (const k of ["junior", "senior", "tvet"]) assert.strictEqual(P.parseOptions(k, null).showPositions, false, k);
  assert.strictEqual(P.parseOptions("junior", JSON.stringify({ showPositions: true })).showPositions, true, "Finance may override");
  assert.strictEqual(P.parseOptions("junior", "{bad json").showPositions, false);
});

test("every grading preset passes the same validation as the admin Grading System form", () => {
  for (const k of Object.keys(P.DATA.gradingPresets)) {
    const g = cleanGradingPayload(P.gradingPreset(k));
    assert.ok(g.ok, `${k}: ${g.message}`);
    const mins = g.value.gradeBands.map((b) => b.minScore);
    assert.strictEqual(Math.min(...mins), 0, `${k} covers 0%`);
  }
});

test("KJSEA 8-level cut-offs and points (KNEC)", () => {
  const gs = cleanGradingPayload(P.gradingPreset("cbe_8level")).value;
  const at = (s) => { const g = getGradeForScore(s, gs); return `${g.grade}:${g.points}`; };
  assert.strictEqual(at(100), "EE1:8"); assert.strictEqual(at(90), "EE1:8"); assert.strictEqual(at(89), "EE2:7");
  assert.strictEqual(at(75), "EE2:7"); assert.strictEqual(at(74), "ME1:6"); assert.strictEqual(at(58), "ME1:6");
  assert.strictEqual(at(57), "ME2:5"); assert.strictEqual(at(41), "ME2:5"); assert.strictEqual(at(40), "AE1:4");
  assert.strictEqual(at(31), "AE1:4"); assert.strictEqual(at(30), "AE2:3"); assert.strictEqual(at(21), "AE2:3");
  assert.strictEqual(at(20), "BE1:2"); assert.strictEqual(at(11), "BE1:2"); assert.strictEqual(at(10), "BE2:1"); assert.strictEqual(at(0), "BE2:1");
});

test("KCSE 12-point and CDACC ratings", () => {
  const k = cleanGradingPayload(P.gradingPreset("kcse_12point")).value;
  assert.strictEqual(getGradeForScore(80, k).grade, "A"); assert.strictEqual(getGradeForScore(79, k).grade, "A-");
  assert.strictEqual(getGradeForScore(44, k).grade, "D+"); assert.strictEqual(getGradeForScore(29, k).points, 1);
  const c = cleanGradingPayload(P.gradingPreset("cdacc_cbet")).value;
  assert.strictEqual(getGradeForScore(85, c).label, "Attained Mastery");
  assert.strictEqual(getGradeForScore(65, c).label, "Proficient");
  assert.strictEqual(getGradeForScore(50, c).label, "Competent");
  assert.strictEqual(getGradeForScore(49, c).grade, "NYC");
  // one unit not yet competent -> overall not yet competent, whatever the average
  assert.strictEqual(getOverallResultWithFails(90, 1, c), "NOT YET COMPETENT");
  assert.strictEqual(getOverallResultWithFails(90, 0, c), "COMPETENT (ATTAINED MASTERY)");
  // KNEC modular: 3 failed units fail the module, 1-2 do not
  const m = cleanGradingPayload(P.gradingPreset("knec_modular")).value;
  assert.strictEqual(getOverallResultWithFails(55, 3, m), "FAIL");
  assert.strictEqual(getOverallResultWithFails(55, 2, m), "PASS");
});

test("bands without points are stored exactly as before", () => {
  const g = cleanGradingPayload({ gradeBands: [{ minScore: 0, grade: "7", label: "Fail", remark: "" }], overallBands: [{ minScore: 0, label: "X" }] });
  assert.deepStrictEqual(Object.keys(g.value.gradeBands[0]).sort(), ["grade", "label", "minScore", "remark"]);
  assert.strictEqual(getGradeForScore(10, g.value).points, null);
  const bad = cleanGradingPayload({ gradeBands: [{ minScore: 0, label: "A", points: "abc" }], overallBands: [{ minScore: 0, label: "X" }] });
  assert.strictEqual(bad.value.gradeBands[0].points, undefined);
});

test("every rubric template is a valid LMS rubric", () => {
  for (const k of Object.keys(P.DATA.rubricTemplates)) {
    const v = L.validate(P.rubricTemplate(k));
    assert.ok(v.ok, `${k}: ${(v.errors || []).join("; ")}`);
  }
});

test("Finance body validation", () => {
  assert.strictEqual(P.validateFinanceBody({ type: "college" }).ok, false);
  assert.strictEqual(P.validateFinanceBody(null).ok, false);
  const a = P.validateFinanceBody({ type: "junior", applyGrading: true });
  assert.ok(a.ok); assert.strictEqual(a.value.preset, "cbe_8level"); assert.strictEqual(a.value.options.showPositions, false);
  assert.strictEqual(P.validateFinanceBody({ type: "junior", applyGrading: true, gradingPreset: "kcse_12point" }).ok, false, "KCSE is not offered to junior school");
  const b = P.validateFinanceBody({ type: "senior", applyGrading: true, gradingPreset: "kcse_12point", showPositions: true });
  assert.ok(b.ok); assert.strictEqual(b.value.options.showPositions, true);
  assert.strictEqual(P.validateFinanceBody({ type: "ttc" }).value.applyGrading, false);
});

/* ---- Finance endpoints against a mock tenant pool ---- */
const dbModule = require("../config/db");
const realGetPool = dbModule.getPool, realList = dbModule.listTenantKeys;
let state;
const resetState = () => { state = { type: null, options: null, grading: null }; };
resetState();
const { pool } = makeMockPool([
  ["SELECT TOP 1 institutionType, institutionOptions FROM SchoolSettings", () => [{ institutionType: state.type, institutionOptions: state.options }]],
  ["UPDATE SchoolSettings SET institutionType", (i) => { state.type = i.t; state.options = i.o; return []; }],
  ["IF EXISTS (SELECT * FROM GradingSystem WHERE id = 1)", (i) => { state.grading = { systemName: i.systemName, gradeBandsJson: i.gradeBandsJson, overallBandsJson: i.overallBandsJson, passMark: i.passMark }; return []; }],
  ["SELECT TOP 1 * FROM GradingSystem", () => (state.grading ? [state.grading] : [])],
]);
dbModule.getPool = async () => pool;
dbModule.listTenantKeys = () => ["tenantA"];
for (const f of ["../controllers/finance.controller", "../controllers/financeInstitutionType.controller", "../routes/finance"]) delete require.cache[require.resolve(f)];
const C = require("../controllers/financeInstitutionType.controller");
const financeRouter = require("../routes/finance");
dbModule.getPool = realGetPool; dbModule.listTenantKeys = realList;

const call = async (h, { params = { tenantKey: "tenantA" }, body = {} } = {}) => {
  const res = makeRes();
  await h(makeReq({ pool: null, params, body, user: { id: 7, role: "finance" } }), res);
  return res;
};
const bodyOf = (res) => res.body ?? res.jsonBody ?? res._json ?? res.data;

test("routes are behind protect + financeOnly", () => {
  const { financeOnly } = require("../middleware/financeAuth");
  const stack = financeRouter.stack;
  const first = stack.findIndex((l) => l.route);
  assert.ok(stack.slice(0, first).some((l) => l.handle === financeOnly));
  const r = stack.filter((l) => l.route && l.route.path === "/institutions/:tenantKey/institution-type").map((l) => Object.keys(l.route.methods)[0]).sort();
  assert.deepStrictEqual(r, ["get", "put"]);
});

/* tinytest starts every test at once, so the stateful endpoint checks run as ONE test, step by step. */
test("Finance endpoints: GET default, PUT validation, type switch, grading preset", async () => {
  // GET: an institution that never chose is a TTC
  {
    resetState();
    const res = await call(C.getInstitutionType);
    const b = bodyOf(res);
    assert.strictEqual(b.type, "ttc"); assert.strictEqual(b.explicit, false); assert.strictEqual(b.options.showPositions, true);
    assert.ok(b.catalog.types.junior.gradingPresets.length >= 2);
  }
  // PUT: unknown tenant 404, bad type 400
  {
    resetState();
    const r1 = await call(C.setInstitutionType, { params: { tenantKey: "nope" }, body: { type: "junior" } });
    assert.strictEqual(r1.statusCode, 404);
    const r2 = await call(C.setInstitutionType, { body: { type: "university" } });
    assert.strictEqual(r2.statusCode, 400);
    assert.strictEqual(state.type, null);
  }
  // PUT: switching type keeps the institution's grading unless asked
  {
    resetState();
    const r = await call(C.setInstitutionType, { body: { type: "junior" } });
    const b = bodyOf(r);
    assert.strictEqual(state.type, "junior"); assert.strictEqual(state.grading, null); assert.strictEqual(b.gradingApplied, null);
    assert.strictEqual(b.options.showPositions, false);
  }
  // PUT: apply the grading scale writes the CBE preset with points
  {
    resetState();
    const r = await call(C.setInstitutionType, { body: { type: "junior", applyGrading: true } });
    assert.strictEqual(bodyOf(r).gradingApplied, P.DATA.gradingPresets.cbe_8level.name);
    const bands = JSON.parse(state.grading.gradeBandsJson);
    assert.strictEqual(bands[0].grade, "EE1"); assert.strictEqual(bands[0].points, 8); assert.strictEqual(state.grading.passMark, 41);
    // back to TTC with its scale
    await call(C.setInstitutionType, { body: { type: "ttc", applyGrading: true } });
    assert.strictEqual(JSON.parse(state.grading.gradeBandsJson)[0].grade, "1");
    assert.strictEqual(state.type, "ttc");
  }
});
