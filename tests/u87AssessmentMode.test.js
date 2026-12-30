/* Assessment mode: how a school runs its exams — Online, Pen and paper, or Blend.
   Picked during the school setup (utils/schoolSetup.js) and changeable in School
   Settings (routes/schoolSettings.js). A default, never a lock; unset = blend.
   Mocked pools only. */
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool } = require("./helpers/mockPool");
const sql = require("mssql");
suite("u87AssessmentMode.test.js");

const AM = require("../utils/assessmentMode");
const SS = require("../utils/schoolSetup");

/* ---------------- pure rules ---------------- */
test("assessment mode: names normalise (aliases included), junk does not", () => {
  assert.strictEqual(AM.normalizeMode("online"), "online");
  assert.strictEqual(AM.normalizeMode(" ONLINE "), "online");
  assert.strictEqual(AM.normalizeMode("Pen and paper"), "paper");
  assert.strictEqual(AM.normalizeMode("paper-and-pen"), "paper");
  assert.strictEqual(AM.normalizeMode("offline"), "paper");
  assert.strictEqual(AM.normalizeMode("Blend"), "blend");
  assert.strictEqual(AM.normalizeMode("mix"), "blend");
  assert.strictEqual(AM.normalizeMode("hybrid"), "blend");
  assert.strictEqual(AM.normalizeMode(""), null);
  assert.strictEqual(AM.normalizeMode(null), null);
  assert.strictEqual(AM.normalizeMode(undefined), null);
  assert.strictEqual(AM.normalizeMode("carrier-pigeon"), null);
});

test("assessment mode: unset behaves as blend (today's behaviour), picks stick", () => {
  assert.strictEqual(AM.effectiveMode(null), "blend");
  assert.strictEqual(AM.effectiveMode("nonsense"), "blend");
  assert.strictEqual(AM.effectiveMode("paper"), "paper");
  assert.strictEqual(AM.isExplicit(null), false);
  assert.strictEqual(AM.isExplicit("online"), true);
  assert.strictEqual(AM.defaultDelivery("paper"), "paper");
  assert.strictEqual(AM.defaultDelivery("online"), "online");
  assert.strictEqual(AM.defaultDelivery("blend"), "online", "blend starts online, as exams did before");
  assert.strictEqual(AM.defaultDelivery(null), "online");
  assert.strictEqual(AM.info("paper").label, "Pen and paper");
  assert.strictEqual(AM.info(null).explicit, false);
});

test("assessment mode: the warning explains a different choice, never blocks it", () => {
  assert.strictEqual(AM.deliveryWarning("online", "online"), null);
  assert.strictEqual(AM.deliveryWarning("paper", "paper"), null);
  assert.strictEqual(AM.deliveryWarning("blend", "paper"), null, "blend allows both");
  assert.strictEqual(AM.deliveryWarning(null, "paper"), null, "unpicked schools are not warned");
  assert.match(AM.deliveryWarning("online", "paper"), /chose Online/);
  assert.match(AM.deliveryWarning("online", "paper"), /still run this one on paper/);
  assert.match(AM.deliveryWarning("paper", "online"), /chose Pen and paper/);
  assert.match(AM.deliveryWarning("paper", "online"), /still run this one online/);
});

test("assessment mode: cleaning rejects a missing or unknown pick with a 400", () => {
  assert.strictEqual(AM.cleanModeOrThrow("Pen and paper"), "paper");
  assert.strictEqual(AM.cleanModeOrThrow("BLEND"), "blend");
  for (const bad of ["", null, undefined, "sometimes", 3]) {
    let thrown = null;
    try { AM.cleanModeOrThrow(bad); } catch (e) { thrown = e; }
    assert.ok(thrown, `expected a throw for ${String(bad)}`);
    assert.strictEqual(thrown.status, 400);
    assert.match(thrown.message, /Online, Pen and paper, or Blend/);
  }
});

/* ---------------- storage ---------------- */
test("assessment mode: saving writes the cleaned mode to SchoolSettings", async () => {
  const { pool, log } = makeMockPool([
    ["UPDATE SchoolSettings SET assessmentMode", () => []],
    ["INSERT INTO SchoolSettings", () => []],
  ]);
  const mode = await AM.saveAssessmentMode(pool, sql, "Pen and paper", 7);
  assert.strictEqual(mode, "paper");
  const upd = log.find((e) => e.matched === "UPDATE SchoolSettings SET assessmentMode");
  assert.ok(upd, "the UPDATE ran");
  assert.strictEqual(upd.inputs.m, "paper");
  assert.strictEqual(upd.inputs.u, 7);
});

test("assessment mode: loading reads the pick, and falls back to blend when unset", async () => {
  const picked = makeMockPool([
    ["SELECT TOP 1 assessmentMode FROM SchoolSettings", () => [{ assessmentMode: "BLEND" }]],
  ]);
  assert.deepStrictEqual(await AM.loadAssessmentMode(picked.pool, sql), { stored: "blend", mode: "blend", explicit: true });

  const unset = makeMockPool([
    ["SELECT TOP 1 assessmentMode FROM SchoolSettings", () => [{ assessmentMode: null }]],
  ]);
  assert.deepStrictEqual(await AM.loadAssessmentMode(unset.pool, sql), { stored: null, mode: "blend", explicit: false });

  const junk = makeMockPool([
    ["SELECT TOP 1 assessmentMode FROM SchoolSettings", () => [{ assessmentMode: "pigeon-post" }]],
  ]);
  assert.deepStrictEqual(await AM.loadAssessmentMode(junk.pool, sql), { stored: null, mode: "blend", explicit: false });
});

/* ---------------- school setup step ---------------- */
test("setup: saving the assessment mode stamps the setup row as done", async () => {
  const { pool, log } = makeMockPool([
    ["UPDATE SchoolSettings SET assessmentMode", () => []],
    ["INSERT INTO SchoolSettings", () => []],
  ]);
  const r = await SS.saveAssessmentMode(pool, sql, "u87-tenant-a", { assessmentMode: "mix" }, 3);
  assert.strictEqual(r.assessmentMode, "blend");
  assert.ok(log.some((e) => e.sql.includes("assessment_mode_saved_at = SYSUTCDATETIME()")), "setup row stamped");
  assert.ok(log.some((e) => e.matched === "UPDATE SchoolSettings SET assessmentMode" && e.inputs.m === "blend"), "mode written cleaned");
});

test("setup: a missing or unknown mode is a 400 and writes nothing", async () => {
  const { pool, log } = makeMockPool([]);
  let thrown = null;
  try { await SS.saveAssessmentMode(pool, sql, "u87-tenant-b", { assessmentMode: "sometimes" }, 3); }
  catch (e) { thrown = e; }
  assert.ok(thrown && thrown.status === 400, "400 thrown");
  assert.ok(!log.some((e) => e.sql.includes("assessmentMode = @m")), "nothing written");
});

function statusPool(state) {
  return makeMockPool([
    ["assessment_mode_saved_at AS amSaved", () => [state.row]],
    ["SELECT CAST(CASE WHEN EXISTS", () => [{ req: 1 }]],
    ["SELECT TOP 1 * FROM SchoolSettings", () => [state.settings]],
    ["SELECT (SELECT COUNT(*) FROM Teachers)", () => [{ teachers: 0, learners: 0 }]],
  ]);
}

test("setup status: the step is done only after THIS school saved it (like the details step)", async () => {
  // A copied trial school inherits its host's pick (stored = paper) but has not saved it here.
  const copied = statusPool({ row: { saved: null, amSaved: null }, settings: { schoolName: "Host", assessmentMode: "paper" } });
  const st1 = await SS.status(copied.pool);
  assert.strictEqual(st1.assessmentMode.stored, "paper", "inherited pick is shown");
  assert.strictEqual(st1.done.assessmentMode, false, "but the step is not done until saved here");
  assert.strictEqual(st1.complete, false);

  const saved = statusPool({ row: { saved: "2026-01-01", amSaved: "2026-01-02" }, settings: { schoolName: "Host", assessmentMode: "paper" } });
  const st2 = await SS.status(saved.pool);
  assert.strictEqual(st2.done.assessmentMode, true);
  assert.deepStrictEqual(st2.assessmentMode, { stored: "paper", mode: "paper", explicit: true, saved: true });
});

test("setup status: an existing school (not required) is never blocked by this step", async () => {
  const { pool } = makeMockPool([
    ["SELECT TOP 1 * FROM SchoolSettings", () => [{ schoolName: "Old School", phone: "0712345678", address: "Town", assessmentMode: null }]],
    ["SELECT (SELECT COUNT(*) FROM Teachers)", () => [{ teachers: 1, learners: 1 }]],
    ["FROM Classes ORDER BY id", () => [{ id: 1, name: "Grade 1" }]],
    ["FROM Subjects ORDER BY name", () => [{ id: 1, name: "Mathematics" }]],
  ]);
  // no "required" matcher: isRequired's query returns [] -> req undefined -> not required
  const st = await SS.status(pool);
  assert.strictEqual(st.required, false);
  assert.strictEqual(st.done.assessmentMode, true);
  assert.strictEqual(st.assessmentMode.mode, "blend", "unset behaves as blend");
  assert.strictEqual(st.complete, true);
});
