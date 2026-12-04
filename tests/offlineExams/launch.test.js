/* One-click start: exam password on the student site -> launch code -> the offline
   page swaps it for the paper (POST /offline-exams/launch). Run: node --test tests/offlineExams/ */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

process.env.OFFLINE_EXAMS_SECRET = process.env.OFFLINE_EXAMS_SECRET || "test-secret-for-offline-exams";
process.env.JWT_SECRET = process.env.JWT_SECRET || "0123456789abcdef0123456789abcdef0123";
const S = require("../../services/offlineExams/service");
const C = require("../../services/offlineExams/crypto");
const { createMemoryRepo } = require("./memoryRepo");

const NOW = Date.UTC(2026, 11, 1, 7, 0, 0); // 10:00 EAT
const wall = (h, m = 0, day = 1) => new Date(Date.UTC(2026, 11, day, h, m, 0));
const seed = () => ({
  students: [
    { id: 1, name: "Amina Otieno", username: "amina", admissionNo: "ADM001", studentClass: "Form 3A" },
    { id: 2, name: "Brian Kiptoo", username: "brian", admissionNo: "ADM002", studentClass: "Form 3A" },
  ],
  papers: [
    { id: 10, title: "Mathematics P1", subject: "Mathematics", duration_minutes: 120, total_marks: 2,
      exam_password: "Maths#2026", offline_mode: 1, status: "approved", require_seb: 1,
      available_from: wall(9, 30), available_until: wall(12), eligible: [1] },
    { id: 11, title: "Started by hand, not approved", subject: "English", duration_minutes: 60, total_marks: 2,
      exam_password: "Eng2026xx", offline_mode: 1, status: "pending", active_status: "Active",
      available_from: wall(9, 30), available_until: wall(12), eligible: [1] },
    { id: 12, title: "Pending, not started", subject: "CRE", duration_minutes: 60, total_marks: 2,
      exam_password: "Cre2026xx", offline_mode: 1, status: "pending", active_status: "Inactive",
      available_from: wall(9, 30), available_until: wall(12), eligible: [1] },
  ],
  questions: {
    10: [{ id: 101, question_text: "2 + 2 = ?", question_type: "mcq", marks: 2, options: [{ option_label: "A", option_text: "4" }], images: [] }],
    11: [{ id: 111, question_text: "Write.", question_type: "essay", marks: 2, options: [], images: [] }],
    12: [{ id: 121, question_text: "Why?", question_type: "essay", marks: 2, options: [], images: [] }],
  },
});
const loadImage = S.makeImageLoader({ uploadsRoot: "/nonexistent", tenant: "default" });
const fresh = () => { S._caches.caCache.clear(); S._caches.packCache.clear(); return createMemoryRepo(seed()); };

test("launch code: signed for one student + paper, swapped for the paper and ticket, never the exam password", async () => {
  const { repo } = fresh();
  const k = S.signLaunch({ tenant: "default", studentId: 1, assessmentId: 10 });
  const claims = S.verifyLaunch(k, "dev-1");
  assert.equal(claims.sid, 1); assert.equal(claims.aid, 10);
  const out = await S.redeemLaunch(null, repo, { tenant: "default", claims, deviceId: "dev-1", platform: "Win32", loadImage, now: NOW });
  assert.equal(out.meta.id, 10);
  assert.equal(out.exam_password, undefined);
  assert.ok(!JSON.stringify(out).includes("Maths#2026"), "the exam password never leaves the server");
  assert.equal(out.student.id, 1); assert.equal(out.student.username, "amina");
  assert.ok(out.pack && out.pack.ct && out.ticket && out.pass);
  const t = C.verifyTicket(out.ticket, NOW);
  assert.equal(Number(t.sid), 1); assert.equal(Number(t.aid), 10);
  assert.ok(out.mode && "sync_after" in out.mode);
});

test("launch code: the same code works again on the same computer, not on another one", () => {
  const k = S.signLaunch({ tenant: "default", studentId: 1, assessmentId: 10 });
  S.verifyLaunch(k, "dev-A");
  assert.doesNotThrow(() => S.verifyLaunch(k, "dev-A"));
  assert.throws(() => S.verifyLaunch(k, "dev-B"), (e) => e.code === "LAUNCH_USED");
});

test("launch code: tampered, wrong type or expired codes are refused", () => {
  const jwt = require("jsonwebtoken");
  assert.throws(() => S.verifyLaunch("not-a-code", "d"), (e) => e.code === "LAUNCH_EXPIRED");
  const other = jwt.sign({ typ: "something-else", sid: 1, aid: 10 }, process.env.JWT_SECRET);
  assert.throws(() => S.verifyLaunch(other, "d"), (e) => e.code === "LAUNCH_INVALID");
  const old = jwt.sign({ typ: "oe-launch", t: "default", sid: 1, aid: 10 }, process.env.JWT_SECRET, { expiresIn: -10 });
  assert.throws(() => S.verifyLaunch(old, "d"), (e) => e.code === "LAUNCH_EXPIRED" && /expired/.test(e.message));
});

test("launch code: another school's code is refused", async () => {
  const { repo } = fresh();
  const claims = S.verifyLaunch(S.signLaunch({ tenant: "kisumu", studentId: 1, assessmentId: 10 }), "d1");
  await assert.rejects(S.redeemLaunch(null, repo, { tenant: "default", claims, deviceId: "d1", loadImage, now: NOW }), (e) => e.code === "LAUNCH_INVALID");
});

test("downloadable: a student not registered for the paper is refused", async () => {
  const { repo } = fresh();
  await assert.rejects(S.assertDownloadable(null, repo, { assessmentId: 10, studentId: 2, now: NOW }), (e) => e.code === "NOT_ELIGIBLE");
});

test("downloadable: started by hand counts like online; pending and not started is refused", async () => {
  const { repo } = fresh();
  const p = await S.assertDownloadable(null, repo, { assessmentId: 11, studentId: 1, now: NOW });
  assert.equal(p.id, 11);
  await assert.rejects(S.assertDownloadable(null, repo, { assessmentId: 12, studentId: 1, now: NOW }), (e) => e.code === "NOT_APPROVED");
});

test("downloadable: offline exams switched off for the school", async () => {
  const { repo, db } = fresh();
  db.settings.enabled = "0";
  await assert.rejects(S.assertDownloadable(null, repo, { assessmentId: 10, studentId: 1, now: NOW }), (e) => e.code === "OFF");
});

test("eligibility SQL matches online: open to all, class, year, access list", () => {
  const src = fs.readFileSync(path.join(__dirname, "../../services/offlineExams/repo.js"), "utf8");
  const m = src.match(/const ELIGIBLE_STUDENT_SQL = `([\s\S]*?)`;/);
  assert.ok(m);
  assert.match(m[1], /ea\.class_id IS NULL AND ea\.year_of_study IS NULL/);
  assert.match(m[1], /e_assessment_allowed_students al0/);
  assert.match(src, /\(ea\.status = 'approved' OR ea\.active_status = 'Active'\)/);
});

test("offline page: launch flow present (download, turn internet off, exam password, internet on after submit)", () => {
  const html = fs.readFileSync(path.join(__dirname, "../../../frontend/public/offline-exams/index.html"), "utf8");
  assert.match(html, /\/offline-exams\/launch/);
  assert.match(html, /Paper downloaded\. Now turn off the internet\./);
  assert.match(html, /function startLaunched/);
  assert.match(html, /Internet is off\. Enter the exam password\./);
  assert.doesNotMatch(html, /exam_password/); // the page never receives the password
  assert.match(html, /Turn the internet back on to send your answers/);
  assert.match(html, /S\.launchedKey && pendingUploads\(\)/);
  assert.match(html, /searchParams\.delete\("k"\)/); // the code leaves the address bar
});
