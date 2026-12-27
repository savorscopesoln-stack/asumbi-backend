/* Run: node --test tests/offlineExams/   (from the backend folder) */
const test = require("node:test");
const assert = require("node:assert/strict");
const nodeCrypto = require("crypto");
const https = require("https");
const tls = require("tls");

process.env.OFFLINE_EXAMS_SECRET = process.env.OFFLINE_EXAMS_SECRET || "test-secret-for-offline-exams";
const S = require("../../services/offlineExams/service");
const C = require("../../services/offlineExams/crypto");
const { createMemoryRepo } = require("./memoryRepo");

const H = 3600000;
// School wall clock is stored as "UTC-labelled" EAT. 2026-12-01 07:00 real UTC = 10:00 EAT.
const NOW = Date.UTC(2026, 11, 1, 7, 0, 0);
const wall = (h, m = 0, day = 1) => new Date(Date.UTC(2026, 11, day, h, m, 0)); // labelled EAT

function seed() {
  return {
    students: [
      { id: 1, name: "Amina Otieno", username: "amina", admissionNo: "ADM001", studentClass: "Form 3A" },
      { id: 2, name: "Brian Kiptoo", username: "brian", admissionNo: "ADM002", studentClass: "Form 3A" },
      { id: 3, name: "Carol Wanjiru", username: "carol", admissionNo: "ADM003", studentClass: "Form 2B" },
    ],
    papers: [
      { id: 10, title: "Mathematics P1", subject: "Mathematics", class_name: "Form 3A", duration_minutes: 120, total_marks: 10,
        exam_password: "Maths#2026", offline_mode: 1, status: "approved", require_seb: 1,
        available_from: wall(11), available_until: wall(13, 30), eligible: [1, 2] },
      { id: 11, title: "English P2", subject: "English", duration_minutes: 90, total_marks: 5,
        exam_password: "Eng2026xx", offline_mode: 1, status: "approved",
        available_from: wall(14), available_until: wall(16), eligible: [1, 2] },
      { id: 12, title: "Tomorrow's paper", subject: "Biology", duration_minutes: 60, total_marks: 5,
        exam_password: "Bio20266", offline_mode: 1, status: "approved",
        available_from: wall(9, 0, 2), available_until: wall(11, 0, 2), eligible: [1] },
      { id: 13, title: "Short password", subject: "History", duration_minutes: 60, total_marks: 5,
        exam_password: "abc", offline_mode: 1, status: "approved",
        available_from: wall(15), available_until: wall(17), eligible: [1] },
      { id: 14, title: "Online only", subject: "CRE", duration_minutes: 60, total_marks: 5,
        exam_password: "Online2026", offline_mode: 0, status: "approved",
        available_from: wall(15), available_until: wall(17), eligible: [1] },
    ],
    questions: {
      10: [
        { id: 101, question_text: "2 + 2 = ?", question_type: "mcq", marks: 2,
          options: [{ option_label: "A", option_text: "3" }, { option_label: "B", option_text: "4" }],
          images: [{ id: 1, image_url: "data:image/png;base64,iVBORw0KGgo=" }, { id: 2, image_url: "/uploads/other-school/question-images/x.png" }] },
        { id: 102, question_text: "Explain <b>primes</b>.", question_type: "essay", marks: 8, options: [], images: [] },
      ],
      11: [{ id: 111, question_text: "Write a letter.", question_type: "essay", marks: 5, options: [], images: [] }],
      12: [{ id: 121, question_text: "Cell?", question_type: "mcq", marks: 5, options: [{ option_label: "A", option_text: "x" }], images: [] }],
      13: [{ id: 131, question_text: "When?", question_type: "essay", marks: 5, options: [], images: [] }],
    },
  };
}

const loadImage = S.makeImageLoader({ uploadsRoot: "/nonexistent", tenant: "kisumu" });
const fresh = () => { S._caches.caCache.clear(); S._caches.packCache.clear(); return createMemoryRepo(seed()); };

test("today: lists only today's offline papers the student is registered for", async () => {
  const { repo } = fresh();
  const t = await S.studentToday(null, repo, { studentId: 1, now: NOW });
  const ids = t.papers.map((p) => p.id);
  assert.deepEqual(ids, [10, 11, 13]); // 12 is tomorrow, 14 is not offline
  assert.equal(t.papers.find((p) => p.id === 13).ready, false, "short password is not ready");
  assert.equal(t.papers.find((p) => p.id === 10).from_label, "1 Dec 2026, 11:00");
  assert.equal(t.papers.find((p) => p.id === 10).from_ms, Date.UTC(2026, 11, 1, 8, 0)); // 11:00 EAT = 08:00 UTC
  assert.equal(t.server_time, NOW);
});

test("pack: encrypted with the exam password, no answers or marking data inside", async () => {
  const { repo, db } = fresh();
  const student = db.students[0];
  const out = await S.studentPack(null, repo, { tenant: "kisumu", student, assessmentId: 10, deviceId: "dev-a", platform: "Windows", loadImage, now: NOW });
  const raw = JSON.stringify(out.pack);
  assert.ok(!raw.includes("primes"), "pack text is not readable");
  assert.throws(() => C.decryptPack(out.pack, "wrong-password"));
  const paper = C.decryptPack(out.pack, "  Maths#2026 "); // trimmed like the online login
  assert.equal(paper.questions.length, 2);
  assert.ok(!("correct_answer" in paper.questions[0]) && !("marking_guide" in paper.questions[0]));
  assert.equal(paper.questions[0].images.length, 1, "other school's image is not embedded");
  assert.equal(out.missing_images, 1);
  assert.equal(db.downloads.length, 1);
  const ticket = C.verifyTicket(out.ticket, NOW);
  assert.equal(ticket.sid, 1); assert.equal(ticket.aid, 10); assert.equal(ticket.t, "kisumu");
  const ca = await S.ensureCa(null, repo, "kisumu");
  const pass = C.verifyPass(out.pass, ca.certPem, NOW);
  assert.equal(pass.sid, 1); assert.equal(pass.adm, "ADM001");
});

test("pack: refuses the wrong day, wrong student, missing password, closed and already submitted", async () => {
  const { repo, db } = fresh();
  const [amina, , carol] = db.students;
  const call = (student, assessmentId, now = NOW) => S.studentPack(null, repo, { tenant: "kisumu", student, assessmentId, deviceId: "d", loadImage, now });
  await assert.rejects(call(amina, 12), { code: "NOT_TODAY" });
  await assert.rejects(call(carol, 10), { code: "NOT_ELIGIBLE" });
  await assert.rejects(call(amina, 13), { code: "NO_PASSWORD" });
  await assert.rejects(call(amina, 14), { code: "NOT_OFFLINE" });
  await assert.rejects(call(amina, 10, NOW + 4 * H), { code: "CLOSED" });
  db.submissions.push({ id: 5, assessment_id: 10, student_id: 1 });
  await assert.rejects(call(amina, 10), { code: "ALREADY_SUBMITTED" });
});

test("one CA per school, created once; room certificate chains to it and serves TLS", async () => {
  const { repo, db } = fresh();
  const a = await S.ensureCa(null, repo, "kisumu");
  S._caches.caCache.clear();
  const b = await S.ensureCa(null, repo, "kisumu");
  assert.equal(a.certPem, b.certPem);
  assert.ok(db.ca.key_sealed && !db.ca.key_sealed.includes("PRIVATE KEY"), "CA key is stored sealed");

  const kp = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pubPem = kp.publicKey.export({ type: "spki", format: "pem" });
  const cert = S.issueRoomCertificate(a, { publicKeyPem: pubPem, ips: ["192.168.1.50", "8.8.8.8"], hostnames: ["lab-1"], roomName: "Lab 1" });
  assert.ok(cert.ips.includes("192.168.1.50") && !cert.ips.includes("8.8.8.8"), "public IPs are not certified");
  const x = new nodeCrypto.X509Certificate(cert.certPem);
  assert.ok(x.verify(new nodeCrypto.X509Certificate(a.certPem).publicKey));
  assert.ok(x.checkIP("192.168.1.50"));
  assert.equal(x.checkIssued(new nodeCrypto.X509Certificate(a.certPem)), true);

  const server = https.createServer({ key: kp.privateKey.export({ type: "pkcs8", format: "pem" }), cert: cert.certPem }, (q, r) => r.end("ok"));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const get = (ca) => new Promise((resolve, reject) => {
    https.get({ host: "127.0.0.1", port, path: "/", ca, servername: undefined }, (res) => { let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => resolve(d)); }).on("error", reject);
  });
  try {
    assert.equal(await get(a.certPem), "ok");
    await assert.rejects(get(tls.rootCertificates));
  } finally { server.close(); }
});

test("sync: student upload becomes a real submission with the online answer format", async () => {
  const { repo, db, persist } = fresh();
  const out = await S.studentPack(null, repo, { tenant: "kisumu", student: db.students[0], assessmentId: 10, deviceId: "d1", loadImage, now: NOW });
  const res = await S.syncFromStudent(null, repo, {
    tenant: "kisumu", persist, now: NOW + 3 * H,
    body: { device_id: "d1", papers: [{ assessment_id: 10, ticket: out.ticket, seq: 7, answers: { 101: "B", 102: "Line one\nLine <two>\n\nPara two", 999: "x" }, events: [{ id: "e1", type: "internet_on", at: NOW }, { id: "e2", type: "hack" }] }] },
  });
  assert.equal(res.results[0].status, "submitted");
  const sub = db.submissions.find((s) => s.assessment_id === 10 && s.student_id === 1);
  assert.deepEqual(sub.answers, [
    { question_id: 101, selected_option: "B" },
    { question_id: 102, essay_answer: "<p>Line one<br>Line &lt;two&gt;</p><p>Para two</p>" },
  ]);
  assert.equal(db.events.length, 1, "unknown event types are dropped");
  // retry of the same upload is harmless
  const again = await S.syncFromStudent(null, repo, { tenant: "kisumu", persist, now: NOW + 3 * H, body: { device_id: "d1", papers: [{ assessment_id: 10, ticket: out.ticket, seq: 7, answers: { 101: "A" }, events: [{ id: "e1", type: "internet_on" }] }] } });
  assert.equal(again.results[0].status, "already_received");
  assert.equal(db.submissions.length, 1);
  assert.equal(db.events.length, 1, "events are de-duplicated");
});

test("sync: forged, other-school or mismatched tickets are rejected", async () => {
  const { repo, db, persist } = fresh();
  const out = await S.studentPack(null, repo, { tenant: "kisumu", student: db.students[0], assessmentId: 10, deviceId: "d1", loadImage, now: NOW });
  const body = (ticket, aid = 10) => ({ device_id: "d1", papers: [{ assessment_id: aid, ticket, seq: 1, answers: { 101: "B" } }] });
  const r1 = await S.syncFromStudent(null, repo, { tenant: "other", persist, body: body(out.ticket), now: NOW });
  const r2 = await S.syncFromStudent(null, repo, { tenant: "kisumu", persist, body: body(out.ticket, 11), now: NOW });
  const r3 = await S.syncFromStudent(null, repo, { tenant: "kisumu", persist, body: body(out.ticket.slice(0, -2) + "xx"), now: NOW });
  for (const r of [r1, r2, r3]) assert.equal(r.results[0].status, "rejected");
  assert.equal(db.submissions.length, 0);
});

test("room copy with more saved changes wins over a student copy that lost answers", async () => {
  const { repo, db, persist } = fresh();
  const room = await repo.createRoom(null, { name: "Hall", tokenHash: "h" });
  await S.roomUpload(null, repo, { room, body: { copies: [{ assessment_id: 10, student_id: 2, seq: 20, answers: { 101: "B", 102: "full essay" }, final: true }] } });
  assert.equal(db.submissions.length, 0, "a room copy alone waits for the student's upload");
  const out = await S.studentPack(null, repo, { tenant: "kisumu", student: db.students[1], assessmentId: 10, deviceId: "d2", loadImage, now: NOW });
  const res = await S.syncFromStudent(null, repo, { tenant: "kisumu", persist, now: NOW, body: { device_id: "d2", papers: [{ assessment_id: 10, ticket: out.ticket, seq: 3, answers: { 101: "A" } }] } });
  assert.equal(res.results[0].status, "submitted");
  const sub = db.submissions[0];
  assert.equal(sub.answers.length, 2, "room copy (seq 20) used");
  const studentCopy = db.copies.find((c) => c.source === "student");
  assert.equal(studentCopy.status, "superseded");
});

test("room copy arriving after the student's submission is flagged when it has more changes", async () => {
  const { repo, db, persist } = fresh();
  const room = await repo.createRoom(null, { name: "Hall", tokenHash: "h" });
  const out = await S.studentPack(null, repo, { tenant: "kisumu", student: db.students[0], assessmentId: 10, deviceId: "d", loadImage, now: NOW });
  await S.syncFromStudent(null, repo, { tenant: "kisumu", persist, now: NOW, body: { device_id: "d", papers: [{ assessment_id: 10, ticket: out.ticket, seq: 2, answers: { 101: "A" } }] } });
  await S.roomUpload(null, repo, { room, body: { copies: [{ assessment_id: 10, student_id: 1, seq: 9, answers: { 101: "B" } }] } });
  const overview = await S.staffOverview(null, repo, { date: "2026-12-01" });
  assert.equal(overview.flagged_copies.length, 1);
  assert.equal(overview.pending_room_copies.length, 0);
});

test("room upload ignores students who are not registered and non-offline papers", async () => {
  const { repo } = fresh();
  const room = await repo.createRoom(null, { name: "Hall", tokenHash: "h" });
  const r = await S.roomUpload(null, repo, { room, body: { copies: [
    { assessment_id: 10, student_id: 3, seq: 1, answers: {} },
    { assessment_id: 14, student_id: 1, seq: 1, answers: {} },
    { assessment_id: 10, student_id: 1, seq: 1, answers: { 101: "B" } },
  ], events: [{ id: "x1", type: "internet_on", assessment_id: 10, student_id: 1, device_id: "lap" }] } });
  assert.equal(r.stored, 1);
  assert.equal(r.skipped.length, 2);
  assert.equal(r.events, 1);
});

test("staff can submit a pending room copy; old room copies auto-submit after 48h", async () => {
  const { repo, db, persist } = fresh();
  const room = await repo.createRoom(null, { name: "Hall", tokenHash: "h" });
  await S.roomUpload(null, repo, { room, body: { copies: [
    { assessment_id: 10, student_id: 1, seq: 4, answers: { 101: "B" } },
    { assessment_id: 11, student_id: 2, seq: 4, answers: { 111: "Dear Sir" } },
  ] } });
  const c1 = db.copies.find((c) => c.student_id === 1);
  const r = await S.submitRoomCopy(null, repo, { copyId: c1.id, persist });
  assert.equal(r.status, "submitted");
  await assert.rejects(S.submitRoomCopy(null, repo, { copyId: c1.id, persist }), { code: "NOT_PENDING" });
  assert.equal(await S.autoSubmitOldRoomCopies(null, repo, { persist, now: Date.now() + 10 * H }), 0);
  assert.equal(await S.autoSubmitOldRoomCopies(null, repo, { persist, now: Date.now() + 49 * H }), 1);
  assert.equal(db.submissions.length, 2);
});

test("room today: encrypted papers and class lists, papers without password flagged", async () => {
  const { repo } = fresh();
  const room = await repo.createRoom(null, { name: "Hall", tokenHash: "h" });
  const t = await S.roomToday(null, repo, { tenant: "kisumu", room, loadImage, now: NOW });
  const p10 = t.papers.find((p) => p.id === 10);
  assert.equal(p10.ready, true);
  assert.deepEqual(p10.students.map((s) => s.adm), ["ADM001", "ADM002"]);
  assert.equal(C.decryptPack(p10.pack, "Maths#2026").title, "Mathematics P1");
  assert.equal(t.papers.find((p) => p.id === 13).ready, false);
  assert.ok(t.ca_cert_pem.includes("BEGIN CERTIFICATE"));
});

test("offline switch needs a password and a schedule", async () => {
  const { repo, db } = fresh();
  db.papers.push({ id: 20, title: "No time", exam_password: "Good2026!", status: "approved" });
  await assert.rejects(S.setOffline(null, repo, { assessmentId: 13, enabled: true }), { code: "NO_PASSWORD" });
  await assert.rejects(S.setOffline(null, repo, { assessmentId: 20, enabled: true }), { code: "NO_WINDOW" });
  const ok = await S.setOffline(null, repo, { assessmentId: 11, enabled: true });
  assert.equal(ok.offline_mode, true);
  assert.ok(ok.warnings.some((w) => /Safe Exam Browser/.test(w)));
  const off = await S.setOffline(null, repo, { assessmentId: 13, enabled: false });
  assert.equal(off.offline_mode, false);
});

test("text answers become escaped paragraph HTML", () => {
  assert.equal(S.textToHtml("a & b\r\nc\n\n\nd"), "<p>a &amp; b<br>c</p><p>d</p>");
});

test("sync: answers encrypted with the exam password are opened by the server; a changed password is reported", async () => {
  const { repo, db, persist } = fresh();
  const out = await S.studentPack(null, repo, { tenant: "kisumu", student: db.students[0], assessmentId: 10, deviceId: "d", loadImage, now: NOW });
  const enc = C.encryptPack({ 101: "B", 102: "Typed offline" }, "Maths#2026", { iterations: 1000 });
  const ok = await S.syncFromStudent(null, repo, { tenant: "kisumu", persist, now: NOW, body: { device_id: "d", papers: [{ assessment_id: 10, ticket: out.ticket, seq: 2, enc }] } });
  assert.equal(ok.results[0].status, "submitted");
  assert.equal(db.submissions[0].answers.length, 2);
  const out2 = await S.studentPack(null, repo, { tenant: "kisumu", student: db.students[1], assessmentId: 10, deviceId: "d2", loadImage, now: NOW });
  const bad = await S.syncFromStudent(null, repo, { tenant: "kisumu", persist, now: NOW, body: { device_id: "d2", papers: [{ assessment_id: 10, ticket: out2.ticket, seq: 2, enc: C.encryptPack({ 101: "A" }, "old-password", { iterations: 1000 }) }] } });
  assert.equal(bad.results[0].status, "rejected");
  assert.match(bad.results[0].message, /exam password was changed/);
});

test("offline page: the invigilator app copy (exam.html) is identical to frontend/public/offline-exams/index.html", () => {
  const fs = require("fs"), path = require("path");
  const fe = path.join(__dirname, "..", "..", "..", "frontend", "public", "offline-exams", "index.html");
  const app = path.join(__dirname, "..", "..", "services", "offlineExams", "invigilator-app", "exam.html");
  if (!fs.existsSync(fe)) return; // backend checked out alone
  assert.equal(fs.readFileSync(app, "utf8"), fs.readFileSync(fe, "utf8"), "copy frontend/public/offline-exams/index.html to invigilator-app/exam.html");
});

/* ---------- offline exams are an option (school switch, default off) ---------- */
test("school switch off: students see nothing new, downloads and rooms refused, uploads still accepted", async () => {
  S._caches.caCache.clear(); S._caches.packCache.clear();
  const mem = createMemoryRepo({ ...seed(), settings: {} }); // a school that never turned it on
  const { repo, db, persist } = mem;
  const t = await S.studentToday(null, repo, { studentId: 1, now: NOW });
  assert.equal(t.enabled, false);
  assert.deepEqual(t.papers, []);
  await assert.rejects(S.studentPack(null, repo, { tenant: "kisumu", student: db.students[0], assessmentId: 10, deviceId: "d1", loadImage, now: NOW }), { code: "OFF" });
  await assert.rejects(S.roomToday(null, repo, { tenant: "kisumu", room: { id: 1, name: "Hall" }, loadImage, now: NOW }), { code: "OFF" });
  await assert.rejects(S.setOffline(null, repo, { assessmentId: 11, enabled: true }), { code: "OFF" });
  // turning a paper off is always allowed
  assert.equal((await S.setOffline(null, repo, { assessmentId: 10, enabled: false })).offline_mode, false);

  // turned on: works; turned off again after papers were written: answers still upload
  assert.equal((await S.setSchoolEnabled(null, repo, { enabled: true, userId: 9 })).enabled, true);
  await S.setOffline(null, repo, { assessmentId: 10, enabled: true });
  const out = await S.studentPack(null, repo, { tenant: "kisumu", student: db.students[0], assessmentId: 10, deviceId: "d1", loadImage, now: NOW });
  await S.setSchoolEnabled(null, repo, { enabled: false });
  const res = await S.syncFromStudent(null, repo, { tenant: "kisumu", persist, now: NOW + 3 * H, body: { device_id: "d1", papers: [{ assessment_id: 10, ticket: out.ticket, seq: 1, answers: { 101: "B" } }] } });
  assert.equal(res.results[0].status, "submitted");
});

/* ---------- papers in a main examination (generated timetable) ---------- */
function mainExamSeed() {
  const s = seed();
  // Paper 20/21 have NO time of their own; the timetable owns it (like the main-exam scheduler).
  s.papers.push(
    { id: 20, title: "KCSE Mock Chemistry P1", subject: "Chemistry", duration_minutes: 0, total_marks: 40, exam_password: "Chem#2026", offline_mode: 0, status: "approved", require_seb: 1, eligible: [1, 2], instructions: "Answer all questions." },
    { id: 21, title: "KCSE Mock Physics P1", subject: "Physics", duration_minutes: 120, total_marks: 40, exam_password: "", offline_mode: 0, status: "approved", eligible: [1, 2] },
    { id: 22, title: "Draft timetable paper", subject: "Geography", duration_minutes: 60, total_marks: 40, exam_password: "Geog#2026", offline_mode: 1, status: "approved", eligible: [1] },
  );
  s.questions[20] = [{ id: 201, question_text: "Define an atom.", question_type: "essay", marks: 4, options: [], images: [] }];
  s.questions[21] = [{ id: 211, question_text: "Define force.", question_type: "essay", marks: 4, options: [], images: [] }];
  s.questions[22] = [{ id: 221, question_text: "Map?", question_type: "essay", marks: 4, options: [], images: [] }];
  s.mainExams = [{ id: 5, name: "Form 3 Mock 2026", status: "published" }, { id: 6, name: "Form 2 End Term", status: "draft" }];
  s.sessions = [
    { id: 50, main_examination_id: 5, e_assessment_id: 20, subject: "Chemistry", start_time: wall(8, 0), end_time: wall(10, 0), duration_minutes: 120, status: "scheduled", venue: "Main Hall", instructions: "Candidates must write their index number." },
    { id: 51, main_examination_id: 5, e_assessment_id: 21, subject: "Physics", start_time: wall(11, 0), end_time: wall(13, 0), duration_minutes: 120, status: "scheduled", venue: "Lab 1" },
    { id: 52, main_examination_id: 5, e_assessment_id: null, subject: "Biology", start_time: wall(14, 0), end_time: wall(16, 0), status: "draft" },
    { id: 60, main_examination_id: 6, e_assessment_id: 22, subject: "Geography", start_time: wall(9, 0), end_time: wall(11, 0), duration_minutes: 60, status: "draft" },
  ];
  return s;
}

test("main exam: timetable time, duration, venue and instructions are used; unpublished timetables are hidden", async () => {
  S._caches.caCache.clear(); S._caches.packCache.clear();
  const { repo, db } = createMemoryRepo(mainExamSeed());
  const NOW7 = Date.UTC(2026, 11, 1, 4, 0); // 07:00 EAT
  // the whole main exam turned offline in one go; the paper without a password is skipped with the reason
  const bulk = await S.setMainExamOffline(null, repo, { mainExamId: 5, enabled: true });
  assert.equal(bulk.changed, 1);
  assert.deepEqual(bulk.results.filter((r) => !r.ok).map((r) => [r.subject, r.message.slice(0, 20)]), [["Physics", "Set an exam password"], ["Biology", "No paper attached"]]);
  assert.equal(db.papers.find((p) => p.id === 20).offline_mode, 1);

  const t = await S.studentToday(null, repo, { studentId: 1, now: NOW7 });
  const chem = t.papers.find((p) => p.id === 20);
  assert.ok(chem, "main exam paper is listed");
  assert.equal(chem.from_label, "1 Dec 2026, 08:00", "time comes from the timetable");
  assert.equal(chem.duration_minutes, 120, "duration from the timetable when the paper has none");
  assert.deepEqual(chem.main_exam, { id: 5, name: "Form 3 Mock 2026", session_id: 50 });
  assert.equal(chem.venue, "Main Hall");
  assert.ok(!t.papers.find((p) => p.id === 22), "draft timetable not shown to students");
  await assert.rejects(S.studentPack(null, repo, { tenant: "kisumu", student: db.students[0], assessmentId: 22, deviceId: "d1", loadImage, now: NOW7 }), { code: "NOT_PUBLISHED" });

  const out = await S.studentPack(null, repo, { tenant: "kisumu", student: db.students[0], assessmentId: 20, deviceId: "d1", loadImage, now: NOW7 });
  const content = C.decryptPack(out.pack, "Chem#2026");
  assert.match(content.instructions, /index number[\s\S]*Answer all questions/, "timetable instructions first, then the paper's");
  const ticketExpiry = Date.UTC(2026, 11, 1, 7, 0) + 14 * 86400000;
  assert.equal(C.verifyTicket(out.ticket, NOW7).exp, ticketExpiry, "ticket follows the timetable end");
  assert.equal(C.verifyTicket(out.ticket, ticketExpiry).exp, ticketExpiry, "ticket is valid at its expiry boundary");
  assert.equal(C.verifyTicket(out.ticket, ticketExpiry + 1), null, "ticket is rejected after expiry");

  // the staff timetable view
  const v = await S.staffMainExam(null, repo, { mainExamId: 5 });
  assert.equal(v.published, true);
  assert.deepEqual(v.sessions.map((s) => [s.subject, s.paper?.offline_mode ?? null, s.problems]), [
    ["Chemistry", true, []], ["Physics", false, ["No exam password"]], ["Biology", null, ["No paper attached"]],
  ]);
  const list = await S.staffMainExams(null, repo);
  assert.deepEqual(list.main_exams.map((m) => [m.name, m.paper_count, m.offline_count]), [["Form 3 Mock 2026", 2, 1], ["Form 2 End Term", 1, 1]]);
  // and back off for the whole exam
  const off = await S.setMainExamOffline(null, repo, { mainExamId: 5, enabled: false });
  assert.equal(off.changed, 1);
  assert.equal(db.papers.find((p) => p.id === 20).offline_mode, 0);
});

test("offline mode leaves the paper's online settings untouched", async () => {
  const { repo, db } = fresh();
  const before = JSON.stringify({ ...db.papers.find((p) => p.id === 11), offline_mode: undefined });
  await S.setOffline(null, repo, { assessmentId: 11, enabled: false });
  await S.setOffline(null, repo, { assessmentId: 11, enabled: true });
  assert.equal(JSON.stringify({ ...db.papers.find((p) => p.id === 11), offline_mode: undefined }), before, "only offline_mode changes");
});
