/* Update 86: "I can create things but can't delete them". Every record a user creates now has a way to delete it.
   New delete routes: attendance registers, offline exam rooms, hostels, elections, the exam timetable (and its setup).
   Screens that had a route but no visible / confirmed button: timetable versions, professional documents list.
   Backend handlers run against the mock pool / in-memory repo; the screens are checked for the call and a danger confirm. */
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool } = require("./helpers/mockPool");
suite("u86Deletes.test.js");

const FE = path.join(__dirname, "..", "..", "frontend", "src");
const read = (rel) => fs.readFileSync(path.join(FE, rel), "utf8");
const handlerOf = (router, method, p) => {
  const l = router.stack.find((x) => x.route && x.route.path === p && x.route.methods[method]);
  assert.ok(l, `${method.toUpperCase()} ${p} is registered`);
  return l.route.stack[l.route.stack.length - 1].handle;
};
const res = () => {
  const r = { statusCode: 200, body: undefined };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  r.set = () => r; r.setHeader = () => r;
  return r;
};

/* ---------------- attendance registers ---------------- */
const { createMemoryRepo, createMemoryFiles } = require("./attendanceCheckin/attendanceCheckin.memoryRepo");
const { createCheckinService } = require("../services/attendanceCheckin/service");

test("attendance: the opener (or admin) deletes a register with its check-ins and photos; another teacher cannot", async () => {
  const t = Date.parse("2026-12-03T05:00:00Z");
  const repo = createMemoryRepo({ students: [{ id: 1, name: "Achieng", admissionNo: "A1", studentClass: "DTE Year 1" }], classTeachers: {} });
  repo.db.clock = () => t;
  const files = createMemoryFiles();
  const svc = createCheckinService({ repo, files, now: () => t, tenant: "test" });
  const OWNER = { role: "teacher", id: 10, name: "Mr Otieno", label: "otieno", isAdmin: false };
  const OTHER = { role: "teacher", id: 11, name: "Ms Wanjiru", label: "wanjiru", isAdmin: false };
  const ADMIN = { role: "admin", id: 1, name: "Office", label: "office", isAdmin: true };
  const mk = () => svc.createSession({ classes: ["DTE Year 1"], session_date: "2026-12-03", period: "Morning",
    opens_at: new Date(t - 300000).toISOString(), closes_at: new Date(t + 3600000).toISOString(), late_after_minutes: 15 }, OWNER);
  const a = await mk();
  await svc.markStudent(a.id, 1, { status: "present", note: "Seen in class, phone battery dead." }, OWNER);
  repo.db.checkins[0].photo_path = "2026-12/x.jpg";
  await files.write("2026-12/x.jpg", Buffer.from("jpg"));
  await assert.rejects(svc.deleteSession(a.id, OTHER), /Only the teacher who opened/);
  const out = await svc.deleteSession(a.id, OWNER);
  assert.equal(out.ok, true);
  assert.equal(out.removedPhotos, 1);
  assert.equal(repo.db.sessions.length, 0);
  assert.equal(repo.db.checkins.length, 0);
  assert.equal(files.files.size, 0);
  const b = await mk();
  assert.equal((await svc.deleteSession(b.id, ADMIN)).ok, true);
  await assert.rejects(svc.deleteSession(b.id, ADMIN), /no longer exists/);
});

test("attendance: DELETE /sessions/:id is wired to the service; the SQL repo removes check-ins before the register", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "routes", "attendanceCheckin.js"), "utf8");
  assert.match(src, /router\.delete\("\/sessions\/:id", \.\.\.staff, wrap\(\(req\) => svc\(req\)\.deleteSession\(/);
  const repoSrc = fs.readFileSync(path.join(__dirname, "..", "services", "attendanceCheckin", "repo.js"), "utf8");
  const i = repoSrc.indexOf("DELETE FROM att_checkins WHERE session_id = @id");
  const j = repoSrc.indexOf("DELETE FROM att_sessions WHERE id = @id");
  assert.ok(i > 0 && j > i, "check-ins first, then the register");
});

/* ---------------- offline exam rooms ---------------- */
test("offline exams: deleting a room keeps uploaded copies and events (room link cleared) and removes the room", async () => {
  const repo = require("../services/offlineExams/repo");
  const { pool, log } = makeMockPool([]);
  await repo.deleteRoom(pool, 7);
  const q = log[0].sql;
  assert.equal(log[0].inputs.id, 7);
  assert.ok(q.indexOf("UPDATE offline_exam_copies SET room_id = NULL WHERE room_id = @id") >= 0);
  assert.ok(q.indexOf("UPDATE offline_exam_events SET room_id = NULL WHERE room_id = @id") >= 0);
  assert.ok(q.indexOf("DELETE FROM offline_exam_rooms WHERE id = @id") > q.indexOf("offline_exam_events"));
  const route = fs.readFileSync(path.join(__dirname, "..", "routes", "offlineExams.js"), "utf8");
  assert.match(route, /router\.delete\("\/admin\/rooms\/:id", \.\.\.staff,/);
});

/* ---------------- hostels ---------------- */
test("hostels: refused while students live there, closed when it has history, deleted (with rooms) when unused", async () => {
  const adm = require("../utils/admissions");
  const mk = (active, history, exists = true) => makeMockPool([
    ["SELECT id FROM hostels WHERE id = @h", () => (exists ? [{ id: 3 }] : [])],
    ["hostel_id = @h AND status = N'active'", () => [{ n: active }]],
    ["SELECT COUNT(*) AS n FROM hostel_allocations WHERE hostel_id = @h", () => [{ n: history }]],
  ]);
  await assert.rejects(adm.deleteHostel(mk(0, 0, false).pool, 3), /Hostel not found/);
  await assert.rejects(adm.deleteHostel(mk(2, 5).pool, 3), /2 students are allocated/);
  const closed = mk(0, 4);
  assert.deepEqual(await adm.deleteHostel(closed.pool, 3), { closed: true });
  assert.ok(closed.log.some((l) => /UPDATE hostels SET active = 0 WHERE id = @h/.test(l.sql)));
  assert.ok(!closed.log.some((l) => /DELETE FROM hostels/.test(l.sql)));
  const gone = mk(0, 0);
  assert.deepEqual(await adm.deleteHostel(gone.pool, 3), { deleted: true });
  assert.ok(gone.log.some((l) => /DELETE FROM hostel_rooms WHERE hostel_id = @h; DELETE FROM hostels WHERE id = @h;/.test(l.sql)));
  const route = fs.readFileSync(path.join(__dirname, "..", "routes", "admissions.js"), "utf8");
  assert.match(route, /router\.delete\("\/hostels\/:hid", \.\.\.staff, wrap\(async \(req\) => \{ await needBoarding\(req\); return lib\.deleteHostel\(/);
});

/* ---------------- elections ---------------- */
test("elections: delete is refused while voting is open; otherwise every part of the election goes, children first", async () => {
  const P = require.resolve("../routes/studentCouncil");
  const shared = require.cache[P]; delete require.cache[P];
  const router = require("../routes/studentCouncil");
  if (shared) require.cache[P] = shared;
  const del = handlerOf(router, "delete", "/elections/:id");
  let status = "VOTING_OPEN";
  const { pool, log } = makeMockPool([["SELECT * FROM election_elections WHERE id = @id", () => [{ id: 5, status, title: "2026" }]]]);
  let r = res(); await del({ pool, params: { id: "5" }, user: { id: 1 } }, r);
  assert.equal(r.statusCode, 409);
  assert.match(r.body.message, /Close voting/);
  assert.ok(!log.some((l) => /DELETE FROM election_elections/.test(l.sql)));
  status = "RESULTS";
  r = res(); await del({ pool, params: { id: "5" }, user: { id: 1 } }, r);
  assert.equal(r.statusCode, 200);
  const q = log.find((l) => /DELETE FROM election_elections/.test(l.sql)).sql;
  const order = ["election_vote_items", "election_votes WHERE", "election_ballots", "election_running_mates", "election_candidates WHERE", "election_applications", "election_parties", "election_posts", "election_blacklist", "DELETE FROM election_elections"];
  let at = -1;
  for (const k of order) { const i = q.indexOf(k, at + 1); assert.ok(i > at, `${k} in order`); at = i; }
  const { pool: none } = makeMockPool([]);
  r = res(); await del({ pool: none, params: { id: "9" }, user: { id: 1 } }, r);
  assert.equal(r.statusCode, 404);
});

/* ---------------- exam timetable ---------------- */
test("exam timetable: delete the generated timetable (not while published) and clear the setup", async () => {
  const P = require.resolve("../routes/timetable");
  const shared = require.cache[P]; delete require.cache[P];
  const router = require("../routes/timetable");
  if (shared) require.cache[P] = shared;
  const delResult = handlerOf(router, "delete", "/exams/result");
  const delProject = handlerOf(router, "delete", "/exams/project");
  let stored = { published: true, slots: [] };
  const { pool, log } = makeMockPool([
    ["SELECT value, updated_at FROM tt_store", () => (stored ? [{ value: JSON.stringify(stored) }] : [])],
  ]);
  let r = res(); await delResult({ pool, user: { id: 1 } }, r);
  assert.equal(r.statusCode, 409);
  r = res(); await delProject({ pool, user: { id: 1 } }, r);
  assert.equal(r.statusCode, 409, "setup is locked while the timetable is published");
  stored = { published: false, slots: [] };
  r = res(); await delResult({ pool, user: { id: 1 } }, r);
  assert.equal(r.statusCode, 200);
  assert.ok(log.some((l) => /DELETE FROM tt_store WHERE store_key = @k/.test(l.sql) && l.inputs.k === "exam_result"));
  r = res(); await delProject({ pool, user: { id: 1 } }, r);
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body.project.sessions, []);
  assert.ok(log.some((l) => l.inputs.k === "exam_project" && /DELETE FROM tt_store/.test(l.sql)));
  stored = null;
  r = res(); await delResult({ pool, user: { id: 1 } }, r);
  assert.equal(r.statusCode, 404);
});

/* ---------------- professional documents ---------------- */
test("professional documents: /meta says whether the user is the admin (the list shows Delete for any document)", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "routes", "profDocs.js"), "utf8");
  assert.match(src, /isAdmin: role\(req\) === "admin"/);
});

/* ---------------- screens: a visible Delete with a danger confirm ---------------- */
const SCREENS = [
  ["pages/timetable/TimetableGenerator.jsx", /API\.delete\(`\/timetable\/versions\/\$\{v\.id\}`\)/],
  ["pages/timetable/ExamTimetable.jsx", /API\.delete\("\/timetable\/exams\/result"\)/],
  ["pages/timetable/ExamTimetable.jsx", /API\.delete\("\/timetable\/exams\/project"\)/],
  ["components/profDocs/ProfDocsWorkspace.jsx", /removeDoc\(d\)/],
  ["pages/attendanceCheckin/AttSessions.jsx", /API\.delete\(`\$\{ATT_BASE\}\/sessions\/\$\{s\.id\}`\)/],
  ["pages/attendanceCheckin/AttSessionDetail.jsx", /API\.delete\(`\$\{ATT_BASE\}\/sessions\/\$\{reg\.id\}`\)/],
  ["pages/Invigilation.jsx", /API\.delete\(`\$\{BASE\}\/admin\/rooms\/\$\{room\.id\}`\)/],
  ["pages/admissions/AdmissionsHostels.jsx", /deleteHostel\(h\.id\)/],
  ["pages/StudentCouncil.jsx", /API\.delete\(`\/student-council\/elections\/\$\{e\.id\}`\)/],
];
test("every new delete is on screen and asks first (danger confirm labelled Delete)", () => {
  for (const [file, call] of SCREENS) {
    const src = read(file);
    assert.match(src, call, `${file}: delete call`);
    assert.match(src, /\{ confirmLabel: "Delete", danger: true \}/, `${file}: danger confirm`);
    assert.match(src, /Icon=\{Trash2\}/, `${file}: bin icon`);
  }
  assert.match(read("components/admissions/admissionsApi.js"), /export const deleteHostel = \(hid\) => API\.delete\(`\$\{ADM_BASE\}\/hostels\/\$\{hid\}`\)/);
});

test("pages whose confirm needs a provider have one (useConfirm without it silently refuses)", () => {
  for (const f of ["pages/timetable/TimetableGenerator.jsx", "pages/timetable/ExamTimetable.jsx"]) assert.match(read(f), /<ConfirmProvider>/, f);
  for (const f of ["pages/AttendanceCheckin.jsx", "pages/Invigilation.jsx", "pages/Admissions.jsx", "pages/StudentCouncil.jsx", "components/profDocs/ProfDocsWorkspace.jsx"]) assert.match(read(f), /<ConfirmProvider/, f);
});

test("timetable versions: Delete is labelled (not an icon-only button) and works from inside an open timetable too", () => {
  const src = read("pages/timetable/TimetableGenerator.jsx");
  assert.match(src, /onClick=\{\(\) => deleteVersion\(v\)\}>Delete<\/Button>/);
  assert.match(src, /deleteVersion\(version, \(\) => \{ setVersion\(null\); setSelected\(""\); \}\)\}>Delete<\/Button>/);
});
