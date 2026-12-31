/* More premade account templates + live event streaming.
   - Eight more templates (accountant, librarian, storekeeper, receptionist,
     examinations officer, timetabler, boarding master, broadcaster) join the
     first five, each with a suggested preset inside a hard page limit.
   - Live events: nominated teachers/students (or admins, or teachers holding
     the Broadcaster role) stream from the browser; everyone signed in watches
     live or replays. Eligibility is decided in one pure function. */
process.env.DB_USER ||= "x"; process.env.DB_PASSWORD ||= "x";
process.env.DB_SERVER ||= "localhost"; process.env.DB_NAME ||= "x";
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
suite("u102LiveEvents.test.js");

const readBack = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const readFront = (rel) => fs.readFileSync(path.join(__dirname, "..", "..", "frontend/src", rel), "utf8");

const T = require("../utils/accountTemplates");
const L = require("../services/live/service");

test("templates: eight more premade accounts join the registry", () => {
  const keys = T.TEMPLATES.map((t) => t.key);
  for (const k of ["accountant", "librarian", "storekeeper", "receptionist", "exam_officer", "timetabler", "boarding_master", "broadcaster"]) {
    assert(keys.includes(k), `template ${k} exists`);
  }
  assert.deepStrictEqual(T.getTemplate("librarian").suggestedPages, ["Library"]);
  assert.deepStrictEqual(T.getTemplate("boarding_master").suggestedPages, ["Leave-out", "Meals"]);
  assert.strictEqual(T.getTemplate("broadcaster").standalone, false, "broadcaster rides on a teacher login / nomination, never its own password");
  assert.strictEqual(T.getTemplate("broadcaster").assignableOverlay, true, "broadcaster can be given to a teacher");
  assert.strictEqual(T.getTemplate("librarian").assignableOverlay, true, "teacher-librarian is a thing");
});

test("template limits hold for the new accounts too", () => {
  const acc = T.sanitizeForTemplate("accountant", ["Fees", "Sick bay", "Wallet"]);
  assert.deepStrictEqual([...acc].sort(), ["Fees", "Wallet"], "accountant: fees+wallet only, sick bay refused");
  assert.deepStrictEqual(T.sanitizeForTemplate("broadcaster", ["Live Events", "Fees", "Counselling"]), ["Live Events"]);
  assert.deepStrictEqual(T.sanitizeForTemplate("receptionist", ["Visitors", "Users"]), ["Visitors"], "receptionist cannot be handed Users");
  assert.deepStrictEqual(T.overlayPagesFor("broadcaster", []), ["Live Events"], "empty broadcaster assignment falls back to preset");
});

test("broadcast eligibility: admin, broadcaster role, or nomination", () => {
  assert.strictEqual(L.broadcastDecision({ role: "admin" }, false).ok, true);
  assert.strictEqual(L.broadcastDecision({ role: "module_admin" }, false).ok, true);
  assert.strictEqual(L.broadcastDecision({ role: "teacher", secondaryRoles: ["broadcaster"] }, false).ok, true);
  assert.strictEqual(L.broadcastDecision({ role: "teacher", secondaryRoles: ["nurse"] }, false).ok, false, "another overlay does not broadcast");
  assert.strictEqual(L.broadcastDecision({ role: "teacher" }, true).ok, true, "nominated teacher");
  assert.strictEqual(L.broadcastDecision({ role: "student" }, true).ok, true, "nominated student");
  assert.strictEqual(L.broadcastDecision({ role: "student" }, false).ok, false, "plain student only watches");
  assert.strictEqual(L.broadcastDecision({ role: "sub_admin", permissions: ["Live Events"] }, false).ok, false, "a page grant alone does not broadcast — nomination/role does");
});

test("segments: naming and format follow the recorded mime", () => {
  assert.strictEqual(L.extForMime("video/webm;codecs=vp9,opus"), "webm");
  assert.strictEqual(L.extForMime("video/mp4"), "mp4");
  assert.strictEqual(L.segmentName(7, "video/webm"), "seg-000007.webm");
  assert.strictEqual(L.segmentName(123456, "video/mp4"), "seg-123456.mp4");
});

test("wiring: tables, routes, mount, studio + player + nominations, nav in all portals", () => {
  const schema = readBack("utils/ensureSchema.js");
  for (const needle of ["live_broadcasts", "live_nominations"]) assert(schema.includes(needle), `schema has ${needle}`);
  assert(readBack("utils/pages.js").includes('"Live Events"'), "Live Events page key registered");
  const routes = readBack("routes/liveEvents.js");
  for (const needle of ["/nominations", "/people", "/broadcasts", "/broadcasts/:id/segments", "/broadcasts/:id/end", "/broadcasts/:id/view", "requireBroadcaster", "express.raw"]) {
    assert(routes.includes(needle), `live route ${needle}`);
  }
  assert(readBack("server.js").includes('app.use("/api/live-events", protect'), "live-events mounted behind protect");

  const studio = readFront("pages/LiveBroadcast.jsx");
  assert(studio.includes("MediaRecorder") && studio.includes("getDisplayMedia") && studio.includes("ondataavailable"), "studio records camera/screen in chunks");
  const watch = readFront("pages/LiveWatch.jsx");
  assert(watch.includes("MediaSource") && watch.includes("appendBuffer"), "watcher plays segments via MediaSource");
  const list = readFront("pages/LiveEvents.jsx");
  assert(list.includes("/live-events/nominations") && list.includes("Go live"), "list page carries nominations + Go live");
  const app = readFront("App.jsx");
  const watchRoutes = (app.match(/live-events\/watch\/:id/g) || []).length;
  assert(watchRoutes >= 3, "watch routes exist for admin, teacher and student portals");
  const hubs = readFront("moduleHubs.js");
  assert(hubs.includes("s-live-events") && hubs.includes("t-live-events") && hubs.includes('page: "Live Events"'), "nav tabs in all three portals");
  const perms = readFront("permissions.js");
  assert(perms.includes('key: "broadcaster"') && perms.includes('key: "accountant"') && perms.includes('key: "Live Events"'), "frontend mirrors templates + page key");
});
