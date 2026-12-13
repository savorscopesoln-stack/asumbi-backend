/* =========================================================================
   /api/offline-exams  -  offline e-assessment (Safe Exam Browser) + invigilation
   ---------------------------------------------------------------------------
   Student (logged in, role student)
     GET  /me/today                  today's offline papers + invigilator addresses
     GET  /me/pack/:id               encrypted paper (exam password) + upload ticket + pass
   Student upload after the last paper (no login needed: each paper has a signed ticket)
     POST /sync                      { device_id, papers:[{ assessment_id, ticket, seq, answers, events, ... }] }
   Public
     GET  /seb-config                the offline .seb file (macOS / iPad trust the school CA from it)
     GET  /ca.crt                    the school CA certificate (Windows: install-certificate.cmd)
     POST /launch                    { k, device } one-click start: launch code -> paper + ticket + exam password
     GET  /time                      server clock
   Invigilator laptop (header X-Room-Token, from the room key)
     GET  /room/today                papers, class lists, CA
     POST /room/cert                 { public_key_pem, ips, hostnames } -> certificate for the laptop
     POST /room/heartbeat            { address, ips }
     POST /room/upload               { copies, events }
   Staff (page permission "Invigilator")
     GET  /admin/overview?date=      papers, rooms, room copies waiting, flagged, events
     PUT  /admin/papers/:id/offline  { enabled }
     GET  /admin/papers/:id/copies   uploaded copies + downloads + events
     POST /admin/rooms               { name } -> room key (shown once)
     PUT  /admin/rooms/:id           { name?, is_active?, new_key? }
     POST /admin/copies/:id/submit   submit a room copy now
     GET  /admin/install-kit         invigilator app files (zip)
     PUT  /admin/settings            { enabled?, room_laptops?, sync_after?: "last" | "each" }
     GET  /admin/groups              exam rooms (students grouped by the exams office) + invigilators
     POST /admin/groups              { name, main_examination_id?, notes? }
     GET  /admin/groups/:id          room + its students
     PUT  /admin/groups/:id          { name?, main_examination_id?, notes?, is_active? }
     DELETE /admin/groups/:id
     PUT  /admin/groups/:id/invigilators   { invigilators: [{ kind: "teacher" | "staff", id }] }
     POST /admin/groups/:id/students       { student_ids }   (moves them out of other rooms of the same exam)
     POST /admin/groups/:id/students/remove { student_ids }
     GET  /admin/invigilator-candidates    teachers + staff accounts
     GET  /admin/student-picker?class=&q=  classes + matching students
   Invigilation plan (update 48; ?exam=<main exam id> | all)
     GET  /admin/plan                 blocks, rooms (seats, students, invigilators needed), people, schedule
     PUT  /admin/plan/settings        { ratio?, inv_mode?, sup_mode?: fixed|rotation, seat_order?, days?, excluded?, supervisors? }
     POST /admin/plan/blocks          { name }
     PUT  /admin/plan/blocks/:id      { name?, supervisor?: "teacher:12" | null, rooms?: [room ids] }
     DELETE /admin/plan/blocks/:id
     PUT  /admin/plan/rooms/:id       { seats?, block_id? }
     POST /admin/plan/seats           { order: adm|assessment|class|random, source: keep|rooms|classes, classes? }
     POST /admin/plan/schedule        make the invigilation schedule   DELETE  clear it
     GET  /admin/plan/report/seats    seat allocation PDF (one page per room)
     GET  /admin/plan/report/schedule invigilation schedule PDF (one page per day)
   Invigilator (any staff or teacher account; sees only the rooms they are assigned to — by hand,
   or by the invigilation schedule for that day, or as supervisor of the room's block —
   the exams office sees all)
     GET  /invigilate/rooms
     GET  /invigilate/rooms/:id?date=  students x offline papers: downloaded / received / flags
========================================================================= */
const express = require("express");
const { protect, authorize, requirePage } = require("../middleware/authMiddleware");
const repo = require("../services/offlineExams/repo");
const S = require("../services/offlineExams/service");
const C = require("../services/offlineExams/crypto");
const { buildOfflineSebPlist } = require("../services/offlineExams/seb");
const SEB = require("../utils/sebSettings");
const { buildSebFile } = require("../utils/sebConfigFile");
const { persistAttempt } = require("../utils/examAttempts");

const router = express.Router();

const toInt = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : null; };
const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof S.OfflineError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    if (err && err.code === "QUEUE_BUSY") return res.status(503).json({ success: false, code: "QUEUE_BUSY", message: "The server is busy saving other papers. Your answers are safe on this computer. Try again in a minute." });
    console.error(`OFFLINE EXAMS ${req.method} ${req.originalUrl}:`, err);
    return res.status(500).json({ success: false, message: "Something went wrong on the server. Try again." });
  }
};
const persistFor = (pool) => (assessmentId, studentId, answers) => persistAttempt(pool, { assessmentId, studentId, answers });
const loaderFor = (req) => S.makeImageLoader({ tenant: req.tenant });
const looksLikeSeb = (req) => /\bSEB\/\d/i.test(String(req.get("user-agent") || ""));

/* ---------------- public ---------------- */
router.get("/time", (req, res) => res.json({ server_time: Date.now() }));

router.get("/ca.crt", wrap(async (req, res) => {
  const ca = await S.ensureCa(req.pool, repo, req.tenant);
  res.set({ "Content-Type": "application/x-x509-ca-cert", "Content-Disposition": 'attachment; filename="school-exams-ca.crt"', "Cache-Control": "no-store" });
  res.send(ca.certPem);
}));

// ?origin=<student site>         the day's file: opens the offline exams page on the school site
// ?room=<id>                      backup file: opens the same page on that invigilator laptop
//                                 (used only if Safe Exam Browser was closed while offline)
router.get("/seb-config", wrap(async (req, res) => {
  const ca = await S.ensureCa(req.pool, repo, req.tenant);
  const sebSettings = await SEB.getSebSettings(req.pool, repo);
  const quitPassword = SEB.effectiveQuitPassword(sebSettings);
  let startURL;
  let quitURL;
  let filename = "offline-exams.seb";
  const roomId = toInt(req.query.room);
  if (roomId) {
    const room = await repo.getRoom(req.pool, roomId);
    if (!room || !room.is_active || !room.address) return res.status(404).json({ message: "That invigilator laptop has not reported its address yet. Start the invigilator app with internet first." });
    startURL = `${room.address}/`;
    quitURL = `${room.address}/quit`;
    filename = `offline-exams-backup-${String(room.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || room.id}.seb`;
  } else {
    const origin = S.pickOrigin(req.query.origin);
    startURL = `${origin}/offline-exams/index.html?api=${encodeURIComponent(publicApiBase(req))}`;
    quitURL = `${origin}/offline-exams/quit`;
  }
  const plist = buildOfflineSebPlist({ startURL, quitURL, caCertPem: ca.certPem, quitPassword, settings: sebSettings, allowUrls: [publicApiBase(req)] });
  res.set({ "Content-Type": "application/seb", "Content-Disposition": `attachment; filename="${filename}"`, "Cache-Control": "no-store", "X-Seb-Start-Url": startURL });
  res.send(buildSebFile(plist));
}));

// The API address the offline page should call (it is a static page, so it cannot read VITE_API_URL).
function publicApiBase(req) {
  const fixed = String(process.env.OFFLINE_EXAMS_API_URL || "").trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(fixed)) return fixed;
  const proto = String(req.get("x-forwarded-proto") || req.protocol || "https").split(",")[0].trim();
  const host = String(req.get("x-forwarded-host") || req.get("host") || "").split(",")[0].trim();
  return `${proto}://${host}/api`;
}

/* ---------------- one-click start (no sign-in: the launch code proves the exam password) ---------------- */
// Body { k, device, platform }. The code comes from POST /e-assessments/exam-login (see service.js).
router.post("/launch", wrap(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const claims = S.verifyLaunch(req.body && req.body.k, req.body && req.body.device);
  const { getPool } = require("../config/db");
  const tenant = String(claims.t || "default");
  let pool;
  try { pool = tenant === String(req.tenant || "default") ? req.pool : await getPool(tenant); }
  catch { throw new S.OfflineError(503, "NO_SCHOOL", "This school's database is not available. Try again in a minute."); }
  res.json(await S.redeemLaunch(pool, repo, {
    tenant, claims,
    deviceId: String((req.body && req.body.device) || "").slice(0, 64),
    platform: String((req.body && req.body.platform) || "").slice(0, 60),
    loadImage: S.makeImageLoader({ tenant }),
  }));
}));

/* ---------------- student ---------------- */
const studentOnly = (req, res, next) =>
  req.user?.role === "student" ? next() : res.status(403).json({ success: false, message: "Only students download offline papers." });

router.get("/me/today", protect, authorize("student"), studentOnly, wrap(async (req, res) => {
  res.json(await S.studentToday(req.pool, repo, { studentId: req.user.id }));
}));

router.get("/me/pack/:id", protect, authorize("student"), studentOnly, wrap(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: "Invalid paper" });
  const paper = await repo.getPaper(req.pool, id);
  if (paper && paper.require_seb && !looksLikeSeb(req)) {
    return res.status(403).json({ success: false, code: "SEB_REQUIRED", message: "Open Safe Exam Browser with the offline exams file and download your papers there." });
  }
  const student = await repo.getStudent(req.pool, req.user.id);
  if (!student) return res.status(404).json({ message: "Student not found" });
  const out = await S.studentPack(req.pool, repo, {
    tenant: req.tenant, student, assessmentId: id,
    deviceId: String(req.query.device || "").slice(0, 100) || "unknown",
    platform: String(req.get("user-agent") || "").slice(0, 120),
    loadImage: loaderFor(req),
  });
  res.set("Cache-Control", "no-store");
  res.json(out);
}));

router.post("/sync", wrap(async (req, res) => {
  res.json(await S.syncFromStudent(req.pool, repo, { tenant: req.tenant, body: req.body, persist: persistFor(req.pool) }));
}));

/* ---------------- invigilator laptop ---------------- */
async function roomAuth(req, res, next) {
  try {
    const raw = String(req.get("x-room-token") || "");
    if (raw.length < 20) return res.status(401).json({ message: "Room key missing" });
    const room = await repo.getRoomByTokenHash(req.pool, C.hashToken(raw));
    if (!room) return res.status(401).json({ message: "This room key is not valid for this school. Make a new one on the Invigilation page." });
    if (!room.is_active) return res.status(403).json({ message: "This room has been switched off on the Invigilation page." });
    req.room = room;
    next();
  } catch (err) {
    console.error("OFFLINE EXAMS ROOM AUTH:", err.message);
    res.status(500).json({ message: "Could not check the room key" });
  }
}

router.get("/room/today", roomAuth, wrap(async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(await S.roomToday(req.pool, repo, { tenant: req.tenant, room: req.room, loadImage: loaderFor(req) }));
}));

router.post("/room/cert", roomAuth, wrap(async (req, res) => {
  const ca = await S.ensureCa(req.pool, repo, req.tenant);
  const out = S.issueRoomCertificate(ca, {
    publicKeyPem: String(req.body?.public_key_pem || ""),
    ips: Array.isArray(req.body?.ips) ? req.body.ips.map(String) : [],
    hostnames: Array.isArray(req.body?.hostnames) ? req.body.hostnames.map(String) : [],
    roomName: req.room.name,
  });
  await repo.updateRoom(req.pool, req.room.id, { cert_issued: true, ips: out.ips.join(", ").slice(0, 400), seen: true });
  res.json({ cert_pem: out.certPem, ca_cert_pem: ca.certPem, ips: out.ips, dns: out.dns });
}));

router.post("/room/heartbeat", roomAuth, wrap(async (req, res) => {
  const address = String(req.body?.address || "");
  const ok = /^https:\/\/(\d{1,3}(\.\d{1,3}){3}|[a-z0-9.-]+):\d{2,5}$/i.test(address) && S.isPrivateIPv4(new URL(address).hostname.replace(/^localhost$/, "127.0.0.1"));
  await repo.updateRoom(req.pool, req.room.id, { seen: true, ...(ok ? { address } : {}) });
  res.json({ ok: true, server_time: Date.now() });
}));

router.post("/room/upload", roomAuth, wrap(async (req, res) => {
  res.json(await S.roomUpload(req.pool, repo, { room: req.room, body: req.body }));
}));

/* ---------------- staff ---------------- */
const staff = [protect, requirePage("Invigilator")];

router.get("/admin/overview", ...staff, wrap(async (req, res) => {
  res.json(await S.staffOverview(req.pool, repo, { date: req.query.date }));
}));

// School switch: offline exams are an option, off until turned on here.
router.get("/admin/settings", ...staff, wrap(async (req, res) => {
  res.json(await S.getSchoolSettings(req.pool, repo));
}));
router.put("/admin/settings", ...staff, wrap(async (req, res) => {
  const b = req.body || {};
  if (b.enabled !== undefined && typeof b.enabled !== "boolean") return res.status(400).json({ message: "enabled must be true or false" });
  if (b.room_laptops !== undefined && typeof b.room_laptops !== "boolean") return res.status(400).json({ message: "room_laptops must be true or false" });
  res.json(await S.setSchoolSettings(req.pool, repo, b, req.user?.id));
}));

// Main examinations: papers come from the generated timetable (date, time, venue).
router.get("/admin/main-exams", ...staff, wrap(async (req, res) => {
  res.json(await S.staffMainExams(req.pool, repo));
}));
router.get("/admin/main-exams/:id", ...staff, wrap(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: "Invalid main examination" });
  res.json(await S.staffMainExam(req.pool, repo, { mainExamId: id }));
}));
router.put("/admin/main-exams/:id/offline", ...staff, wrap(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: "Invalid main examination" });
  res.json(await S.setMainExamOffline(req.pool, repo, { mainExamId: id, enabled: !!req.body?.enabled }));
}));

router.put("/admin/papers/:id/offline", ...staff, wrap(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: "Invalid paper" });
  res.json(await S.setOffline(req.pool, repo, { assessmentId: id, enabled: !!req.body?.enabled }));
}));

router.get("/admin/papers/:id/copies", ...staff, wrap(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: "Invalid paper" });
  const [copies, downloads, events] = await Promise.all([
    repo.listCopies(req.pool, { assessmentId: id }),
    repo.listDownloads(req.pool, id),
    repo.listEvents(req.pool, { assessmentId: id, limit: 500 }),
  ]);
  res.json({ copies, downloads, events });
}));

router.post("/admin/rooms", ...staff, wrap(async (req, res) => {
  const name = String(req.body?.name || "").trim().slice(0, 120);
  if (!name) return res.status(400).json({ message: "Give the room a name, e.g. Main Hall or Computer Lab 1." });
  const token = C.randomToken(32);
  const room = await repo.createRoom(req.pool, { name, tokenHash: C.hashToken(token), createdBy: req.user?.id });
  res.json({ room: { id: room.id, name: room.name }, room_key: roomKey(req, token, room) });
}));

router.put("/admin/rooms/:id", ...staff, wrap(async (req, res) => {
  const id = toInt(req.params.id);
  const room = id && (await repo.getRoom(req.pool, id));
  if (!room) return res.status(404).json({ message: "Room not found" });
  const fields = {};
  if (typeof req.body?.name === "string" && req.body.name.trim()) fields.name = req.body.name.trim().slice(0, 120);
  if (typeof req.body?.is_active === "boolean") fields.is_active = req.body.is_active;
  let key = null;
  if (req.body?.new_key) {
    const token = C.randomToken(32);
    fields.token_hash = C.hashToken(token);
    key = roomKey(req, token, { ...room, ...fields });
  }
  await repo.updateRoom(req.pool, id, fields);
  res.json({ ok: true, room_key: key });
}));

router.delete("/admin/rooms/:id", ...staff, wrap(async (req, res) => {
  const id = toInt(req.params.id);
  const room = id && (await repo.getRoom(req.pool, id));
  if (!room) return res.status(404).json({ message: "Room not found" });
  await repo.deleteRoom(req.pool, id);
  res.json({ ok: true, id });
}));

router.post("/admin/copies/:id/submit", ...staff, wrap(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: "Invalid copy" });
  res.json(await S.submitRoomCopy(req.pool, repo, { copyId: id, persist: persistFor(req.pool) }));
}));

router.get("/admin/install-kit", ...staff, wrap(async (req, res) => {
  const { buildInstallKit } = require("../services/offlineExams/installKit");
  const ca = await S.ensureCa(req.pool, repo, req.tenant);
  const zip = buildInstallKit({ caCertPem: ca.certPem });
  res.set({ "Content-Type": "application/zip", "Content-Disposition": 'attachment; filename="invigilator-app.zip"', "Cache-Control": "no-store" });
  res.send(zip);
}));

/* ---------------- exam rooms (exams office) ---------------- */
router.get("/admin/groups", ...staff, wrap(async (req, res) => {
  res.json(await S.staffGroups(req.pool, repo));
}));
router.post("/admin/groups", ...staff, wrap(async (req, res) => {
  res.json(await S.createGroup(req.pool, repo, { body: req.body, userId: req.user?.id }));
}));
router.get("/admin/groups/:id", ...staff, wrap(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: "Invalid exam room" });
  res.json(await S.staffGroup(req.pool, repo, { groupId: id }));
}));
router.put("/admin/groups/:id", ...staff, wrap(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: "Invalid exam room" });
  res.json(await S.updateGroup(req.pool, repo, { groupId: id, body: req.body }));
}));
router.delete("/admin/groups/:id", ...staff, wrap(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: "Invalid exam room" });
  res.json(await S.deleteGroup(req.pool, repo, { groupId: id }));
}));
router.put("/admin/groups/:id/invigilators", ...staff, wrap(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: "Invalid exam room" });
  res.json(await S.setGroupInvigilators(req.pool, repo, { groupId: id, list: req.body?.invigilators }));
}));
router.post("/admin/groups/:id/students", ...staff, wrap(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: "Invalid exam room" });
  res.json(await S.addGroupStudents(req.pool, repo, { groupId: id, studentIds: req.body?.student_ids }));
}));
router.post("/admin/groups/:id/students/remove", ...staff, wrap(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: "Invalid exam room" });
  res.json(await S.removeGroupStudents(req.pool, repo, { groupId: id, studentIds: req.body?.student_ids }));
}));
router.get("/admin/invigilator-candidates", ...staff, wrap(async (req, res) => {
  res.json(await S.invigilatorCandidates(req.pool, repo));
}));
router.get("/admin/student-picker", ...staff, wrap(async (req, res) => {
  res.json(await S.studentPicker(req.pool, repo, { className: req.query.class, q: req.query.q }));
}));

/* ---------------- update 48: invigilation plan (blocks, seats, ratio, rotation, reports) ---------------- */
const PS = require("../services/offlineExams/planService");
router.get("/admin/plan", ...staff, wrap(async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(await PS.planView(req.pool, repo, { exam: req.query.exam }));
}));
router.put("/admin/plan/settings", ...staff, wrap(async (req, res) => {
  res.json(await PS.saveSettings(req.pool, repo, { exam: req.query.exam, body: req.body }));
}));
router.post("/admin/plan/blocks", ...staff, wrap(async (req, res) => {
  res.json(await PS.createBlock(req.pool, repo, { exam: req.query.exam, body: req.body }));
}));
router.put("/admin/plan/blocks/:id", ...staff, wrap(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: "Invalid block" });
  res.json(await PS.updateBlock(req.pool, repo, { blockId: id, body: req.body }));
}));
router.delete("/admin/plan/blocks/:id", ...staff, wrap(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: "Invalid block" });
  res.json(await PS.deleteBlock(req.pool, repo, { blockId: id }));
}));
router.put("/admin/plan/rooms/:id", ...staff, wrap(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: "Invalid exam room" });
  res.json(await PS.setRoomLayout(req.pool, repo, { groupId: id, body: req.body }));
}));
router.post("/admin/plan/seats", ...staff, wrap(async (req, res) => {
  res.json(await PS.allocate(req.pool, repo, { exam: req.query.exam, body: req.body }));
}));
router.post("/admin/plan/schedule", ...staff, wrap(async (req, res) => {
  res.json(await PS.generate(req.pool, repo, { exam: req.query.exam }));
}));
router.delete("/admin/plan/schedule", ...staff, wrap(async (req, res) => {
  res.json(await PS.clearSchedule(req.pool, repo, { exam: req.query.exam }));
}));
router.get("/admin/plan/report/:kind", ...staff, wrap(async (req, res) => {
  const kind = req.params.kind === "schedule" ? "schedule" : req.params.kind === "seats" ? "seats" : null;
  if (!kind) return res.status(404).json({ message: "Unknown report" });
  const rep = kind === "seats" ? await PS.seatReport(req.pool, repo, { exam: req.query.exam }) : await PS.scheduleReport(req.pool, repo, { exam: req.query.exam });
  const { buildReportPdf, getInstitutionHeader } = require("../utils/reportExport");
  const institution = await getInstitutionHeader(req.pool);
  const examName = rep.view.scope.exam_name || "Offline papers";
  const pdf = await buildReportPdf({
    institution, reportTitle: rep.title, examinationName: examName, subtitle: rep.subtitle || null,
    landscape: kind === "schedule", sections: rep.sections, plain: true,
  });
  const safe = `${rep.title}-${examName}`.replace(/[^\w.-]+/g, "_").slice(0, 80);
  res.set({ "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${safe}.pdf"`, "Cache-Control": "private, no-store" });
  res.send(pdf);
}));

/* ---------------- invigilator: my exam rooms ---------------- */
const invigilator = [protect, (req, res, next) => (S.invigilatorOf(req.user)
  ? next()
  : res.status(403).json({ success: false, message: "Only staff and teachers can open exam rooms." }))];

router.get("/invigilate/rooms", ...invigilator, wrap(async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(await S.invigilatorRooms(req.pool, repo, { user: req.user }));
}));
router.get("/invigilate/rooms/:id", ...invigilator, wrap(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: "Invalid exam room" });
  res.set("Cache-Control", "no-store");
  res.json(await S.invigilatorRoom(req.pool, repo, { user: req.user, groupId: id, date: req.query.date }));
}));

// What the invigilator app needs to reach this school's API. Shown once.
function roomKey(req, token, room) {
  const payload = { v: 1, api: `${publicApiBase(req)}/offline-exams`, tenant: req.tenant, room: room.name, token };
  return Buffer.from(JSON.stringify(payload)).toString("base64url");
}

/* Room copies that were never matched by a student upload are submitted after 48 h.
   Runs per school database on a timer started from server.js. */
async function sweepRoomCopies(pool) {
  try {
    const n = await S.autoSubmitOldRoomCopies(pool, repo, { persist: persistFor(pool) });
    if (n) console.log(`[offline-exams] submitted ${n} room cop${n === 1 ? "y" : "ies"} that waited ${S.ROOM_COPY_AUTO_SUBMIT_HOURS}h`);
  } catch (err) {
    if (!(err && (err.number === 208 || err.number === 207))) console.error("[offline-exams] sweep failed:", err.message);
  }
}

module.exports = router;
module.exports.sweepRoomCopies = sweepRoomCopies;
