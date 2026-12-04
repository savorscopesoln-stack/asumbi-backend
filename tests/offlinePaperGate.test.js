/* Offline papers are never sat online (utils/examAccess.js isOfflinePaper +
   checkStudentAccess, and the wiring in eAssessment.controller.js / TakeEAssessment.jsx).
   Bug: a paper switched to offline still opened and ran on /take-assessment/:id. */
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
suite("offlinePaperGate.test.js");

const ea = require("../utils/examAccess");

// Minimal pool: answers the access query and the offline query from `state`.
function fakePool(state) {
  return {
    request() {
      const r = {
        input() { return r; },
        async query(text) {
          if (/offline_exam_settings/.test(text)) {
            if (state.notMigrated) { const e = new Error("Invalid column name 'offline_mode'"); e.number = 207; throw e; }
            return { recordset: [{ offline_mode: state.offline ? 1 : 0, offline_enabled: state.enabled === undefined ? "1" : state.enabled }] };
          }
          return { recordset: [{ restrict_students: 0, available_from: null, available_until: null, student_status: state.status || "active", is_allowed: 0, is_deactivated: 0 }] };
        },
      };
      return r;
    },
  };
}
const licensed = { isModuleActive: async () => true };
const unlicensed = { isModuleActive: async () => false };

test("offline paper, school switch on, add-on licensed: refused online with OFFLINE_PAPER", async () => {
  const r = await ea.checkStudentAccess(fakePool({ offline: true }), 1, 2, { deps: licensed });
  assert.strictEqual(r.allowed, false);
  assert.strictEqual(r.code, "OFFLINE_PAPER");
  assert.ok(/offline exams/i.test(r.message) && /Safe Exam Browser/.test(r.message));
});
test("online paper is unaffected", async () => {
  assert.strictEqual((await ea.checkStudentAccess(fakePool({ offline: false }), 1, 2, { deps: licensed })).allowed, true);
});
test("school switched offline exams off: the paper runs online again", async () => {
  assert.strictEqual((await ea.checkStudentAccess(fakePool({ offline: true, enabled: "0" }), 1, 2, { deps: licensed })).allowed, true);
  assert.strictEqual((await ea.checkStudentAccess(fakePool({ offline: true, enabled: null }), 1, 2, { deps: licensed })).allowed, true);
});
test("add-on not in the plan: the paper runs online (nobody is locked out)", async () => {
  assert.strictEqual((await ea.checkStudentAccess(fakePool({ offline: true }), 1, 2, { deps: unlicensed })).allowed, true);
});
test("offline exams never set up (missing column): not offline", async () => {
  assert.strictEqual(await ea.isOfflinePaper(fakePool({ notMigrated: true }), 1, "default", licensed), false);
});
test("allowOffline (session already running online / granted replay) skips the rule", async () => {
  assert.strictEqual((await ea.checkStudentAccess(fakePool({ offline: true }), 1, 2, { allowOffline: true, deps: licensed })).allowed, true);
});
test("an inactive account still gets its own reason first", async () => {
  assert.strictEqual((await ea.checkStudentAccess(fakePool({ offline: true, status: "suspended" }), 1, 2, { deps: licensed })).code, "STUDENT_INACTIVE");
});

const ctl = fs.readFileSync(path.join(__dirname, "../controllers/eAssessment.controller.js"), "utf8");
test("controller: exam-login (both branches), start, activation and the picker pass tenant to the access check", () => {
  const calls = ctl.match(/checkStudentAccess\([^)]*\)/g) || [];
  assert.strictEqual(calls.length, 6); // + the offline branch of exam-login + offline-launch
  for (const c of calls) assert.ok(/tenant/.test(c) && /allowOffline/.test(c), c);
});
test("controller: seb-info reports offline and seb-config serves the offline exams file", () => {
  assert.ok(/offline\s*\}\);/.test(ctl) && /custom_config: !offline/.test(ctl));
  assert.ok(/X-Seb-Source": "offline"/.test(ctl) && /\/offline-exams\/index\.html\?api=/.test(ctl));
  // the offline branch comes before the uploaded-file branch
  assert.ok(ctl.indexOf('"X-Seb-Source": "offline"') < ctl.indexOf('"X-Seb-Source": "uploaded"'));
});

const fe = (p) => {
  try { return fs.readFileSync(path.join(__dirname, "../../frontend/src", p), "utf8"); } catch { return null; }
};
test("exam page: checks offline even inside SEB and handles OFFLINE_PAPER", () => {
  const src = fe("pages/Student/TakeEAssessment.jsx");
  if (src === null) return; // backend-only checkout
  assert.ok(/useState\("checking"\); \/\/ checking \| needed \| offline \| ok/.test(src));
  assert.ok(/if \(r\.data\?\.offline\)/.test(src) && /sebGate === "offline"/.test(src));
  assert.ok((src.match(/code === "OFFLINE_PAPER"/g) || []).length >= 3);
});
test("picker: an offline paper shows Go to offline exams (no exam password box), not Start assessment", () => {
  const src = fe("pages/Student/TakeAssessmentPicker.jsx");
  if (src === null) return;
  assert.ok(/assessment\.offline \?/.test(src) && /Go to offline exams/.test(src));
  assert.ok(!/offlinePw|tp-off-pw/.test(src), "the exam password is typed on the offline page, not here");
});

test("exam-login: an offline paper answers with a launch code, before the Start/Stop and SEB checks", () => {
  const i = ctl.indexOf("const examLogin = async");
  const body = ctl.slice(i, ctl.indexOf("\n};", i));
  const off = body.indexOf("launch_code: OS.signLaunch(");
  assert.ok(off > 0, "launch code issued");
  assert.ok(off < body.indexOf('assessment.active_status !== "Active"'), "before the Start/Stop check");
  assert.ok(off < body.indexOf("checkSeb("), "before the SEB check");
  assert.ok(body.indexOf("examPassword") < off, "after the exam password check");
  assert.ok(/OS\.assertDownloadable\(/.test(body));
});
test("seb-config: the launch code is passed to the offline page (and only a well-formed one)", () => {
  assert.ok(/\[A-Za-z0-9\._-\]\{20,2000\}/.test(ctl) && /&k=\$\{encodeURIComponent\(k\)\}/.test(ctl));
});
test("student site: picker and exam page start the offline paper without the exam password", () => {
  const util = fe("utils/offlineLaunch.js");
  if (util === null) return;
  assert.ok(/\/e-assessments\/public\/offline-launch/.test(util) && /launch_code/.test(util) && /sebs:/.test(util));
  assert.ok(!/examPassword/.test(util) && !/exam-login/.test(util));
  assert.ok(!/offlinePw/.test(fe("pages/Student/TakeEAssessment.jsx")));
  assert.ok(/startOfflinePaper\(/.test(fe("pages/Student/TakeAssessmentPicker.jsx")));
  assert.ok(/startOfflinePaper\(/.test(fe("pages/Student/TakeEAssessment.jsx")));
});

test("offline-launch: no exam password and no SEB / Desktop-only check; route has no exam-client guard", () => {
  const i = ctl.indexOf("const offlineLaunch = async");
  assert.ok(i > 0);
  const body = ctl.slice(i, ctl.indexOf("\n};", i));
  assert.ok(!/checkSeb\(|checkDesktopOnly\(|exam_password/.test(body));
  assert.ok(/isOfflinePaper\(/.test(body) && /OS\.assertDownloadable\(/.test(body) && /launch_code: OS\.signLaunch\(/.test(body));
  const routes = fs.readFileSync(path.join(__dirname, "../routes/eAssessments.js"), "utf8");
  assert.ok(/router\.post\("\/public\/offline-launch", identifyLimiter, offlineLaunch\);/.test(routes));
});
