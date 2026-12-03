/* node --test --test-force-exit test/attendanceCheckin.test.js */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const http = require("http");
const express = require("express");
const { createMemoryRepo, createMemoryFiles } = require("./attendanceCheckin.memoryRepo");
const { createCheckinService } = require("../../services/attendanceCheckin/service");
const { buildReportPdf } = require("../../services/attendanceCheckin/reportPdf");
const U = require("../../services/attendanceCheckin/util");

const FACE = fs.readFileSync(path.join(__dirname, "fixtures", "face.jpg"));
const SCHOOL = { lat: -0.0917, lng: 34.768 }; // Kisumu
const START = Date.parse("2026-12-03T05:00:00Z"); // 08:00 in Nairobi

const STUDENTS = [
  { id: 1, name: "Achieng Otieno", admissionNo: "ATT/2024/015", studentClass: "DTE Year 1" },
  { id: 2, name: "Brian Kiptoo", admissionNo: "ATT/2024/018", studentClass: "DTE Year 1" },
  { id: 3, name: "Faith Akinyi", admissionNo: "ATT/2024/027", studentClass: "DTE Year 1" },
  { id: 4, name: "Kevin Ouma", admissionNo: "ATT/2023/041", studentClass: "DTE Year 2" },
];
const ADMIN = { role: "admin", id: 1, name: "Office", label: "office", isAdmin: true };
const T_OWNER = { role: "teacher", id: 10, name: "Mr Otieno", label: "otieno", isAdmin: false };
const T_OTHER = { role: "teacher", id: 11, name: "Ms Wanjiru", label: "wanjiru", isAdmin: false };
const T_CLASS = { role: "teacher", id: 12, name: "Mrs Atieno", label: "atieno", isAdmin: false };

function setup() {
  let t = START;
  const repo = createMemoryRepo({ students: STUDENTS, classTeachers: { 12: ["DTE Year 1"] } });
  repo.db.clock = () => t;
  repo.db.settings.school_lat = SCHOOL.lat;
  repo.db.settings.school_lng = SCHOOL.lng;
  const files = createMemoryFiles();
  const svc = () => createCheckinService({ repo, files, now: () => t, tenant: "test" });
  return { repo, files, svc, clock: { get: () => t, set: (v) => { t = v; }, add: (ms) => { t += ms; } } };
}

async function openSession(svc, actor = T_OWNER, extra = {}) {
  return svc().createSession({
    classes: ["DTE Year 1"], session_date: "2026-12-03", period: "Morning",
    opens_at: new Date(START - 5 * 60000).toISOString(), closes_at: new Date(START + 60 * 60000).toISOString(),
    late_after_minutes: 15, ...extra,
  }, actor);
}
const here = { lat: SCHOOL.lat + 0.0003, lng: SCHOOL.lng, accuracy: 20 }; // ~33 m away

async function checkIn(env, session, studentId, opts = {}) {
  const qr = await env.svc().qrFor(session.id, T_OWNER);
  const v = await env.svc().verifyScan(studentId, { code: `https://app.school/student/attendance?c=${qr.code}`, ...here, deviceId: opts.device || `dev-${studentId}` });
  return env.svc().completeCheckin(studentId, { ticket: v.ticket, photo: FACE, deviceId: opts.device || `dev-${studentId}` });
}

/* ---------------- util ---------------- */
test("QR code rotates, accepts the previous window and rejects old or forged codes", () => {
  const s = { id: 7, secret: "abc" };
  const now = Date.parse("2026-12-03T05:00:05Z");
  const a = U.makeQrCode(s, 20, now);
  assert.ok(a.expiresIn >= 1 && a.expiresIn <= 20);
  assert.equal(U.parseQrCode(`https://x/student/attendance?c=${encodeURIComponent(a.code)}`).sessionId, 7);
  assert.equal(U.checkQrCode(U.parseQrCode(a.code), s, 20, now + 20000).ok, true, "previous window still fine");
  assert.equal(U.checkQrCode(U.parseQrCode(a.code), s, 20, now + 45000).reason, "expired");
  const forged = a.code.replace(/.$/, (c) => (c === "A" ? "B" : "A"));
  assert.equal(U.checkQrCode(U.parseQrCode(forged), s, 20, now).reason, "invalid");
  assert.equal(U.checkQrCode(U.parseQrCode(a.code), { id: 7, secret: "other" }, 20, now).ok, false);
  assert.equal(U.parseQrCode("hello"), null);
});

test("card numbers match across decimal (USB reader) and hex (phone NFC) forms", () => {
  const hex = "04A21B3C";
  const dec = String(parseInt(hex, 16)).padStart(10, "0");
  assert.ok(U.uidVariants(dec).includes(hex));
  assert.ok(U.uidVariants("04:a2:1b:3c").includes(dec));
  const reversedDec = String(parseInt("3C1BA204", 16)).padStart(10, "0");
  assert.ok(U.uidVariants(hex).includes(reversedDec));
  assert.equal(U.normalizeUid(" 0x04-a2 "), "04A2");
});

test("distance is in metres", () => {
  assert.equal(U.distanceMeters(SCHOOL.lat, SCHOOL.lng, SCHOOL.lat, SCHOOL.lng), 0);
  const d = U.distanceMeters(SCHOOL.lat, SCHOOL.lng, SCHOOL.lat + 0.01, SCHOOL.lng);
  assert.ok(d > 1100 && d < 1120, String(d));
});

/* ---------------- sessions ---------------- */
test("creating a register validates input", async () => {
  const env = setup();
  await assert.rejects(env.svc().createSession({ classes: [], session_date: "2026-12-03", period: "Morning", opens_at: "x", closes_at: "y" }, T_OWNER), /at least one class/);
  await assert.rejects(openSession(env.svc, T_OWNER, { closes_at: new Date(START - 10 * 60000).toISOString() }), /after the opening/);
  await assert.rejects(openSession(env.svc, T_OWNER, { closes_at: new Date(START + 20 * 3600000).toISOString() }), /16 hours/);
  const s = await openSession(env.svc);
  assert.equal(s.state, "open");
  assert.equal(s.secret, undefined, "secret never leaves the server");
  const all = await env.svc().createSession({ classes: ["DTE Year 1", "*"], session_date: "2026-12-03", period: "Assembly", opens_at: new Date(START).toISOString(), closes_at: new Date(START + 3600000).toISOString() }, ADMIN);
  assert.deepEqual(all.classes, ["*"]);
});

test("only the opener, the class teacher or an admin can show the QR or change a register", async () => {
  const env = setup();
  const s = await openSession(env.svc);
  await assert.rejects(env.svc().qrFor(s.id, T_OTHER), (e) => e.status === 403);
  assert.ok((await env.svc().qrFor(s.id, T_CLASS)).code);
  assert.ok((await env.svc().qrFor(s.id, ADMIN)).code);
  const list = await env.svc().listSessions({ date: "2026-12-03" }, T_OTHER);
  assert.equal(list.sessions[0].canManage, false);
  assert.equal(list.sessions[0].expected, 3);
});

/* ---------------- student QR + face ---------------- */
test("student checks in with QR, location and face photo; late after the grace time", async () => {
  const env = setup();
  const s = await openSession(env.svc);
  const r = await checkIn(env, s, 1);
  assert.equal(r.checkin.status, "present");
  assert.equal(r.checkin.method, "qr_face");
  assert.equal(r.checkin.hasPhoto, true);
  assert.equal(env.files.files.size, 1);
  assert.ok(r.checkin.distance_m < 60);

  env.clock.add(25 * 60000); // past opens + 15 min
  const r2 = await checkIn(env, s, 2);
  assert.equal(r2.checkin.status, "late");

  const today = await env.svc().studentToday(1);
  assert.equal(today.sessions.length, 1);
  assert.equal(today.sessions[0].checkin.status, "present");
  assert.equal(today.locationRequired, true);
});

test("scan is refused for the wrong class, a closed or future register, an expired code, or twice", async () => {
  const env = setup();
  const s = await openSession(env.svc);
  const qr = await env.svc().qrFor(s.id, T_OWNER);
  await assert.rejects(env.svc().verifyScan(4, { code: qr.code, ...here }), (e) => e.code === "WRONG_CLASS");
  await assert.rejects(env.svc().verifyScan(1, { code: "A1.zz.notarealsignatu", ...here }), (e) => e.code === "QR_INVALID");
  env.clock.add(70000);
  await assert.rejects(env.svc().verifyScan(1, { code: qr.code, ...here }), (e) => e.code === "QR_EXPIRED");
  await checkIn(env, s, 1);
  await assert.rejects(checkIn(env, s, 1), (e) => e.code === "ALREADY" && e.checkin.status === "present");
  await env.svc().closeSession(s.id, T_OWNER);
  await assert.rejects(env.svc().qrFor(s.id, T_OWNER).then((q) => { if (!q.code) throw Object.assign(new Error("closed"), { code: "SESSION_CLOSED" }); }), (e) => e.code === "SESSION_CLOSED");
  const later = await openSession(env.svc, T_OWNER, { opens_at: new Date(START + 3 * 3600000).toISOString(), closes_at: new Date(START + 4 * 3600000).toISOString() });
  assert.equal((await env.svc().qrFor(later.id, T_OWNER)).state, "scheduled");
});

test("location: required, too rough, off school grounds; not checked when no school location is set", async () => {
  const env = setup();
  const s = await openSession(env.svc);
  const { code } = await env.svc().qrFor(s.id, T_OWNER);
  await assert.rejects(env.svc().verifyScan(1, { code }), (e) => e.code === "LOCATION_REQUIRED" && e.status === 428);
  await assert.rejects(env.svc().verifyScan(1, { code, lat: here.lat, lng: here.lng, accuracy: 900 }), (e) => e.code === "LOCATION_IMPRECISE");
  await assert.rejects(env.svc().verifyScan(1, { code, lat: SCHOOL.lat + 0.02, lng: SCHOOL.lng, accuracy: 15 }), (e) => e.code === "OUTSIDE_SCHOOL" && e.distance > 2000);
  const ok = await env.svc().verifyScan(1, { code, lat: here.lat, lng: here.lng, accuracy: 140 });
  assert.ok(ok.ticket);

  env.repo.db.settings.school_lat = null;
  env.repo.db.settings.school_lng = null;
  const env2svc = () => createCheckinService({ repo: env.repo, files: env.files, now: env.clock.get, tenant: "test" });
  assert.ok((await env2svc().verifyScan(2, { code })).ticket, "no school point set → no location check");
});

test("face photo is required and must be a JPEG; tickets expire and belong to one student", async () => {
  const env = setup();
  const s = await openSession(env.svc);
  const { code } = await env.svc().qrFor(s.id, T_OWNER);
  const v = await env.svc().verifyScan(1, { code, ...here });
  await assert.rejects(env.svc().completeCheckin(1, { ticket: v.ticket }), (e) => e.code === "PHOTO_REQUIRED");
  await assert.rejects(env.svc().completeCheckin(1, { ticket: v.ticket, photo: Buffer.from("not a jpeg".repeat(40)) }), /could not be read/);
  await assert.rejects(env.svc().completeCheckin(2, { ticket: v.ticket, photo: FACE }), (e) => e.code === "TICKET_EXPIRED");
  env.clock.add((U.TICKET_SECONDS + 5) * 1000);
  await assert.rejects(env.svc().completeCheckin(1, { ticket: v.ticket, photo: FACE }), (e) => e.code === "TICKET_EXPIRED");
  assert.equal(env.files.files.size, 0);
});

test("the same phone checking in two students is flagged for the teacher", async () => {
  const env = setup();
  const s = await openSession(env.svc);
  await checkIn(env, s, 1, { device: "phone-A" });
  const r = await checkIn(env, s, 2, { device: "phone-A" });
  assert.match(r.checkin.flag, /Same phone as Achieng Otieno/);
  const d = await env.svc().sessionDetail(s.id, T_OWNER);
  assert.equal(d.summary.flagged, 1);
  assert.equal(d.summary.missing, 1);
});

/* ---------------- manual marking ---------------- */
test("staff mark by hand with a note; removing a scan deletes its photo", async () => {
  const env = setup();
  const s = await openSession(env.svc);
  await assert.rejects(env.svc().markStudent(s.id, 3, { status: "present" }, T_OWNER), /short note/);
  const m = await env.svc().markStudent(s.id, 3, { status: "excused", note: "Clinic" }, T_OWNER);
  assert.equal(m.checkin.method, "manual");
  await checkIn(env, s, 1);
  await assert.rejects(env.svc().markStudent(s.id, 1, { status: "late" }, T_OWNER), /reason/);
  await assert.rejects(env.svc().markStudent(s.id, 1, { status: "absent" }, T_OWNER), /reason/);
  await env.svc().markStudent(s.id, 1, { status: "absent", note: "Scanned for a friend" }, T_OWNER);
  assert.equal(env.files.files.size, 0);
  await assert.rejects(env.svc().markStudent(s.id, 4, { status: "present", note: "x" }, T_OWNER), /not in this register/);
  await assert.rejects(env.svc().markStudent(s.id, 2, { status: "present", note: "x" }, T_OTHER), (e) => e.status === 403);
});

test("reopen extends the closing time", async () => {
  const env = setup();
  const s = await openSession(env.svc);
  await env.svc().closeSession(s.id, T_OWNER);
  env.clock.add(2 * 3600000);
  const r = await env.svc().reopenSession(s.id, 20, T_OWNER);
  assert.equal(r.state, "open");
  assert.ok(Date.parse(r.closes_at) >= env.clock.get() + 19 * 60000);
});

/* ---------------- RFID ---------------- */
test("RFID: assign cards, scan in any number format, refuse unknown / switched-off / wrong class", async () => {
  const env = setup();
  const s = await openSession(env.svc, ADMIN);
  const dec = String(parseInt("04A21B3C", 16)).padStart(10, "0");
  await env.svc().assignCard({ uid: dec, student_id: 1 }, ADMIN);
  await assert.rejects(env.svc().assignCard({ uid: "04:A2:1B:3C", student_id: 2 }, ADMIN), (e) => e.code === "CARD_TAKEN");
  await assert.rejects(env.svc().assignCard({ uid: "zz", student_id: 2 }, ADMIN), /Scan the card/);

  const r = await env.svc().rfidScan({ session_id: s.id, uid: "04:a2:1b:3c" }, ADMIN);
  assert.equal(r.already, false);
  assert.equal(r.student.name, "Achieng Otieno");
  assert.equal(r.checkin.method, "rfid");
  assert.equal(r.checkin.hasPhoto, false);
  assert.equal((await env.svc().rfidScan({ session_id: s.id, uid: dec }, ADMIN)).already, true);

  await assert.rejects(env.svc().rfidScan({ session_id: s.id, uid: "DEADBEEF" }, ADMIN), (e) => e.code === "CARD_UNKNOWN" && e.uid === "DEADBEEF");
  const k = await env.svc().assignCard({ uid: "11223344", student_id: 4 }, ADMIN);
  await assert.rejects(env.svc().rfidScan({ session_id: s.id, uid: "11223344" }, ADMIN), (e) => e.code === "WRONG_CLASS");
  await env.svc().setCardActive(k.id, false);
  await assert.rejects(env.svc().rfidScan({ session_id: s.id, uid: "11223344" }, ADMIN), (e) => e.code === "CARD_INACTIVE");

  const c2 = await env.svc().assignCard({ uid: "55667788", student_id: 2 }, ADMIN);
  const withPhoto = await env.svc().rfidScan({ session_id: s.id, uid: "55667788", photo: FACE }, ADMIN);
  assert.equal(withPhoto.checkin.hasPhoto, true, "desk camera photo is optional but kept");
  assert.ok(c2.id);
});

/* ---------------- report + retention ---------------- */
test("class report: totals, photo list, class-teacher scope", async () => {
  const env = setup();
  const s1 = await openSession(env.svc);
  await checkIn(env, s1, 1);
  env.clock.add(20 * 60000);
  await checkIn(env, s1, 2);
  await env.svc().closeSession(s1.id, T_OWNER);

  env.clock.add(5 * 3600000);
  const s2 = await env.svc().createSession({
    classes: ["DTE Year 1"], session_date: "2026-12-03", period: "Afternoon",
    opens_at: new Date(env.clock.get() - 60000).toISOString(), closes_at: new Date(env.clock.get() + 3600000).toISOString(),
  }, T_OTHER);
  await checkIn({ ...env, svc: env.svc }, s2, 1).catch(async () => {
    const qr = await env.svc().qrFor(s2.id, T_OTHER);
    const v = await env.svc().verifyScan(1, { code: qr.code, ...here });
    return env.svc().completeCheckin(1, { ticket: v.ticket, photo: FACE });
  });

  const rep = await env.svc().report({ cls: "DTE Year 1", from: "2026-12-03", to: "2026-12-03" }, T_CLASS);
  assert.equal(rep.scope, "class");
  assert.equal(rep.sessions.length, 2);
  assert.equal(rep.summary.students, 3);
  const a = rep.rows.find((r) => r.student.id === 1);
  assert.equal(a.totals.present, 2);
  assert.equal(a.totals.rate, 100);
  const f = rep.rows.find((r) => r.student.id === 3);
  assert.equal(f.cells[s1.id].status, "absent");
  assert.equal(f.cells[s2.id].status, "open", "register still open → not counted yet");
  assert.equal(f.totals.rate, 0);
  assert.equal(rep.photos.length, 3);

  const own = await env.svc().report({ cls: "DTE Year 1", from: "2026-12-03" }, T_OTHER);
  assert.equal(own.scope, "own");
  assert.equal(own.sessions.length, 1);
  await assert.rejects(env.svc().report({ cls: "DTE Year 2", from: "2026-12-03" }, T_OTHER), (e) => e.code === "NOT_CLASS_TEACHER");
  await assert.rejects(env.svc().report({ cls: "DTE Year 1", from: "2026-01-01", to: "2026-12-03" }, ADMIN), /at most/);

  // photo permissions
  const photoId = rep.photos[0].checkinId;
  assert.ok((await env.svc().photoFor(photoId, T_CLASS)).length > 100);
  await assert.rejects(env.svc().photoFor(rep.photos.find((p) => p.sessionId === s1.id).checkinId, T_OTHER), (e) => e.status === 403);
});

test("photos are deleted after 7 days; attendance records stay", async () => {
  const env = setup();
  const s = await openSession(env.svc);
  await checkIn(env, s, 1);
  await checkIn(env, s, 2);
  assert.equal(env.files.files.size, 2);
  env.clock.add(6 * 86400000);
  assert.equal((await env.svc().purgePhotos()).removed, 0);
  env.clock.add(1.2 * 86400000);
  assert.equal((await env.svc().purgePhotos()).removed, 2);
  assert.equal(env.files.files.size, 0);
  assert.equal(env.repo.db.checkins.length, 2, "rows kept");
  const rep = await env.svc().report({ cls: "DTE Year 1", from: "2026-12-03" }, ADMIN);
  assert.equal(rep.summary.present, 2);
  assert.equal(rep.summary.photosRemoved, 2);
  assert.equal(rep.summary.photosAvailable, 0);
  await assert.rejects(env.svc().photoFor(rep.photos[0].checkinId, ADMIN), (e) => e.status === 410);
});

test("settings validation", async () => {
  const env = setup();
  await assert.rejects(env.svc().saveSettings({ school_lat: 1, school_lng: null }, ADMIN), /both/);
  await assert.rejects(env.svc().saveSettings({ radius_m: 5 }, ADMIN), /between 30 and 5000/);
  await assert.rejects(env.svc().saveSettings({ photo_retention_days: 90 }, ADMIN), /between 1 and 30/);
  const s = await env.svc().saveSettings({ radius_m: 350, qr_rotate_seconds: 30, school_name: "Asumbi TTC" }, ADMIN);
  assert.equal(s.radius_m, 350);
  assert.equal(s.locationReady, true);
});

/* ---------------- PDF ---------------- */
test("report PDF builds with photos for one session and for a range", async () => {
  const env = setup();
  const s1 = await openSession(env.svc);
  await checkIn(env, s1, 1);
  await checkIn(env, s1, 2);
  await env.svc().markStudent(s1.id, 3, { status: "excused", note: "Clinic" }, T_OWNER);
  const one = await env.svc().report({ cls: "DTE Year 1", from: "2026-12-03" }, ADMIN);
  const pdf1 = await buildReportPdf(one, { schoolName: "Asumbi Teachers College", tenant: "test", photo: (id) => env.svc().photoBytes(id) });
  assert.equal(pdf1.slice(0, 5).toString(), "%PDF-");
  assert.ok(pdf1.length > 3000);

  for (let d = 1; d <= 9; d++) {
    const day = `2026-12-${String(3 + d).padStart(2, "0")}`;
    const open = START + d * 86400000;
    env.clock.set(open);
    const s = await env.svc().createSession({ classes: ["DTE Year 1"], session_date: day, period: d % 2 ? "Morning" : "Afternoon", opens_at: new Date(open - 60000).toISOString(), closes_at: new Date(open + 3600000).toISOString() }, T_OWNER);
    if (d % 3) await checkIn(env, s, 1);
    env.clock.add(2 * 3600000);
  }
  const range = await env.svc().report({ cls: "DTE Year 1", from: "2026-12-03", to: "2026-12-12" }, ADMIN);
  assert.equal(range.sessions.length, 10);
  const pdf2 = await buildReportPdf(range, { schoolName: "Asumbi Teachers College", tenant: "test", photo: (id) => env.svc().photoBytes(id) });
  assert.equal(pdf2.slice(0, 5).toString(), "%PDF-");
  if (process.env.WRITE_PDF) {
    fs.writeFileSync(path.join(process.env.WRITE_PDF, "report-one.pdf"), pdf1);
    fs.writeFileSync(path.join(process.env.WRITE_PDF, "report-range.pdf"), pdf2);
  }
});

/* ---------------- routes ---------------- */
test("routes: role gates, multipart check-in and photo streaming", async () => {
  const env = setup();
  const fakeAuth = {
    protect: (req, res, next) => {
      const h = req.get("x-test-user");
      if (!h) return res.status(401).json({ message: "no token" });
      req.user = JSON.parse(h);
      next();
    },
    authorize: (...roles) => (req, res, next) => (roles.includes(req.user.role) ? next() : res.status(403).json({ message: "role" })),
    requirePage: () => (req, res, next) => (req.user.role === "admin" ? next() : res.status(403).json({ message: "page" })),
  };
  const createRouter = require("../../routes/attendanceCheckin");
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.tenant = "test"; next(); });
  app.use("/api/attendance-checkin", createRouter({ auth: fakeAuth, makeRepo: () => env.repo, makeFiles: () => env.files }));
  // the routes build their own service with the real clock; move the test data to "now"
  const now = Date.now();
  env.repo.db.clock = () => Date.now();
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/attendance-checkin`;
  const as = (u) => ({ "x-test-user": JSON.stringify(u), "content-type": "application/json" });
  const teacher = { role: "teacher", id: 10, username: "otieno", name: "Mr Otieno" };
  const stu = { role: "student", id: 1, username: "ATT/2024/015" };
  try {
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Nairobi" }).format(new Date(now));
    let r = await fetch(`${base}/sessions`, { method: "POST", headers: as(teacher), body: JSON.stringify({ classes: ["DTE Year 1"], session_date: today, period: "Morning", opens_at: new Date(now - 60000).toISOString(), closes_at: new Date(now + 3600000).toISOString() }) });
    assert.equal(r.status, 200);
    const s = await r.json();
    r = await fetch(`${base}/sessions`, { headers: as(stu) });
    assert.equal(r.status, 403, "students can't list registers");
    r = await fetch(`${base}/cards`, { headers: as(teacher) });
    assert.equal(r.status, 403, "teachers can't manage cards");
    r = await fetch(`${base}/sessions/${s.id}/qr`, { headers: as(teacher) });
    const qr = await r.json();
    r = await fetch(`${base}/me/verify`, { method: "POST", headers: { ...as(stu), "x-device-id": "dev-1" }, body: JSON.stringify({ code: qr.code, ...here }) });
    assert.equal(r.status, 200);
    const v = await r.json();
    const fd = new FormData();
    fd.append("ticket", v.ticket);
    fd.append("photo", new Blob([FACE], { type: "image/jpeg" }), "face.jpg");
    r = await fetch(`${base}/me/checkin`, { method: "POST", headers: { "x-test-user": JSON.stringify(stu), "x-device-id": "dev-1" }, body: fd });
    const done = await r.json();
    assert.equal(r.status, 200, JSON.stringify(done));
    assert.equal(done.checkin.status, "present");
    r = await fetch(`${base}/me/verify`, { method: "POST", headers: as(stu), body: JSON.stringify({ code: qr.code, ...here }) });
    const again = await r.json();
    assert.equal(r.status, 409);
    assert.equal(again.code, "ALREADY", "error code reaches the client");
    r = await fetch(`${base}/photos/${done.checkin.id}`, { headers: as(teacher) });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "image/jpeg");
    r = await fetch(`${base}/report.pdf?class=DTE%20Year%201&from=${today}&school=Asumbi`, { headers: as({ role: "admin", id: 1, username: "office" }) });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "application/pdf");
  } finally {
    server.close();
  }
});
