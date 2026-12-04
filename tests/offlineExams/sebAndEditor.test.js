/* School Safe Exam Browser settings + the offline page's rich-text essay answers.
   Run: node --test tests/offlineExams/sebAndEditor.test.js */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

process.env.OFFLINE_EXAMS_SECRET = process.env.OFFLINE_EXAMS_SECRET || "test-secret-for-offline-exams";
process.env.JWT_SECRET = process.env.JWT_SECRET || "0123456789abcdef0123456789abcdef0123";
const SEB = require("../../utils/sebSettings");
const S = require("../../services/offlineExams/service");
const C = require("../../services/offlineExams/crypto");
const { buildOfflineSebPlist } = require("../../services/offlineExams/seb");
const { createMemoryRepo } = require("./memoryRepo");

const NOW = Date.UTC(2026, 11, 1, 7, 0, 0);
const wall = (h, m = 0) => new Date(Date.UTC(2026, 11, 1, h, m, 0));
const seed = () => ({
  students: [{ id: 1, name: "Amina Otieno", username: "amina", admissionNo: "ADM001", studentClass: "Form 3A" }],
  papers: [{ id: 10, title: "English P1", subject: "English", duration_minutes: 60, total_marks: 10, exam_password: "Eng#20266",
    offline_mode: 1, status: "approved", auto_capitalize: 0, available_from: wall(9, 30), available_until: wall(12), eligible: [1] }],
  questions: { 10: [
    { id: 101, question_text: "Pick", question_type: "mcq", marks: 2, options: [{ option_label: "A", option_text: "x" }, { option_label: "B", option_text: "y" }], images: [] },
    { id: 102, question_text: "Write", question_type: "essay", marks: 8, options: [], images: [] },
  ] },
});
const loadImage = S.makeImageLoader({ uploadsRoot: "/nonexistent", tenant: "default" });
const CA = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----";

test("seb settings: defaults, validation and storage as seb_* keys", async () => {
  const { repo, db } = createMemoryRepo(seed());
  const s0 = await SEB.getSebSettings(null, repo);
  assert.deepEqual({ ...s0 }, { ...SEB.DEFAULTS });
  await assert.rejects(SEB.setSebSettings(null, repo, {}, 1), /Nothing to change/);
  await assert.rejects(SEB.setSebSettings(null, repo, { block_internet: "yes" }, 1), /true or false/);
  await assert.rejects(SEB.setSebSettings(null, repo, { quit_password: "ab" }, 1), /at least 4/);
  await assert.rejects(SEB.setSebSettings(null, repo, { allowed_sites: "not a site!" }, 1), /not a website/);
  const out = await SEB.setSebSettings(null, repo, { block_internet: true, show_clock: false, quit_password: " Quit2026 ", allowed_sites: "https://calc.school.ac.ke/, maps.example.com" }, 1);
  assert.equal(out.block_internet, true);
  assert.equal(out.show_clock, false);
  assert.equal(out.quit_password, "Quit2026");
  assert.deepEqual(out.allowed_sites_list, ["calc.school.ac.ke", "maps.example.com"]);
  assert.equal(db.settings.seb_block_internet, "1");
  assert.equal(db.settings.seb_show_clock, "0");
  // offline exams school settings now report the internet block to the page
  const school = await S.getSchoolSettings(null, repo);
  assert.equal(school.internet_lock, true);
});

test("offline .seb: internet block turns on SEB's URL filter with only the school allowed", () => {
  const settings = { ...SEB.DEFAULTS, block_internet: true, allowed_sites: "calc.school.ac.ke", show_clock: false, wifi_control: true };
  const plist = buildOfflineSebPlist({ startURL: "https://www.school.co.ke/offline-exams/index.html?api=x", quitURL: "https://www.school.co.ke/offline-exams/quit", caCertPem: CA, quitPassword: "Quit2026", settings, allowUrls: ["https://api.school.co.ke/api"] });
  assert.match(plist, /<key>URLFilterEnable<\/key><true\/>/);
  assert.match(plist, /<key>URLFilterEnableContentFilter<\/key><true\/>/);
  for (const host of ["www.school.co.ke", "api.school.co.ke", "calc.school.ac.ke", "192.168.*", "172.16.*"]) {
    assert.ok(plist.includes(`<string>${host}</string>`), `allows ${host}`);
  }
  assert.ok(!plist.includes("gstatic"), "the internet probe address is not allowed");
  assert.match(plist, /<key>showTime<\/key><false\/>/);
  assert.match(plist, /<key>allowWlan<\/key><true\/>/);
  assert.match(plist, /<key>hashedQuitPassword<\/key><string>[0-9a-f]{64}<\/string>/);
  // every key appears once
  for (const k of ["URLFilterEnable", "allowWlan", "showTime", "allowSpellCheck", "showReloadButton"]) {
    assert.equal(plist.split(`<key>${k}</key>`).length - 1, 1, `${k} once`);
  }
  const off = buildOfflineSebPlist({ startURL: "https://a.b/x", quitURL: "https://a.b/q", caCertPem: CA });
  assert.match(off, /<key>URLFilterEnable<\/key><false\/>/);
  assert.ok(!off.includes("URLFilterRules"));
});

test("quit password: paper's own first, then the school's, then the server setting", () => {
  const prev = process.env.OFFLINE_EXAMS_SEB_QUIT_PASSWORD;
  process.env.OFFLINE_EXAMS_SEB_QUIT_PASSWORD = "FromEnv1";
  assert.equal(SEB.effectiveQuitPassword({ quit_password: "School1" }, "Paper1"), "Paper1");
  assert.equal(SEB.effectiveQuitPassword({ quit_password: "School1" }, ""), "School1");
  assert.equal(SEB.effectiveQuitPassword({ quit_password: "" }, null), "FromEnv1");
  if (prev === undefined) delete process.env.OFFLINE_EXAMS_SEB_QUIT_PASSWORD; else process.env.OFFLINE_EXAMS_SEB_QUIT_PASSWORD = prev;
});

test("pack carries the paper's typing-help switches", async () => {
  const { repo, db } = createMemoryRepo(seed());
  const out = await S.studentPack(null, repo, { tenant: "default", student: db.students[0], assessmentId: 10, deviceId: "d1", loadImage, now: NOW });
  const content = C.decryptPack(out.pack, "Eng#20266");
  assert.equal(content.auto_capitalize, false, "switched off on this paper");
  assert.equal(content.auto_fullstop, true, "not set = on, as online");
});

test("essay answers: HTML from the ruled box is kept (cleaned); plain text still works; empty boxes are not answers", async () => {
  const qs = seed().questions[10];
  const html = '<p><b>Primes</b> have two factors.</p><div>New line</div><p><strike>old</strike></p><table><tbody><tr><td>2</td><td>3</td></tr></tbody></table><p><img src=x onerror=alert(1)><script>alert(1)</script></p>';
  const clean = S.cleanAnswers({ 101: "B", 102: html }, qs);
  const arr = S.toSubmitArray(clean, qs);
  const essay = arr.find((a) => a.question_id === 102).essay_answer;
  assert.ok(essay.includes("<b>Primes</b>"));
  assert.ok(essay.includes("<p>New line</p>"), "div lines become paragraphs");
  assert.ok(essay.includes("<s>old</s>"));
  assert.ok(essay.includes("<td>2</td>"));
  assert.ok(!/script|onerror|<img/i.test(essay), "unsafe markup removed");
  assert.equal(S.essayHtml("a < b\n\nc"), "<p>a &lt; b</p><p>c</p>");
  // first line typed straight into the box is loose text before the first <p>
  const loose = S.essayHtml("My school is big.<p>We have a library.</p>");
  assert.ok(!loose.includes("&lt;p&gt;"), "not escaped as plain text");
  assert.ok(loose.includes("<p>We have a library.</p>"));
  assert.equal(S.essayHtml("x <y> z"), "<p>x &lt;y&gt; z</p>", "unknown tags in plain text stay text");
  const empty = S.cleanAnswers({ 102: "<p><br></p><p>&nbsp;</p>" }, qs);
  assert.ok(!(102 in empty), "an empty ruled box is not an answer");
  const tableOnly = S.cleanAnswers({ 102: "<table><tbody><tr><td><br></td></tr></tbody></table>" }, qs);
  assert.ok(102 in tableOnly);
});

test("offline page: online exam layout, ruled box and typing help are in the page (and the backup copy is identical)", () => {
  const page = fs.readFileSync(path.join(__dirname, "../../../frontend/public/offline-exams/index.html"), "utf8");
  const copy = fs.readFileSync(path.join(__dirname, "../../services/offlineExams/invigilator-app/exam.html"), "utf8");
  assert.equal(page, copy);
  for (const s of ["te-body", "te-qnav", "te-side", "Submit assessment", "Go to the last question to submit.", "Yes, submit", "ruled-paper", "essay-content",
    "function rtEnter", "function rtBeforeInput", "function makeEditor", "Press Enter at the end of a sentence and the full stop is added for you.",
    "function lockOn", "Internet is blocked. Enter the exam password.", "Internet is off. Enter the exam password."]) {
    assert.ok(page.includes(s), `page has ${s}`);
  }
  assert.ok(!page.includes('class: "answer"'), "the old plain text box is gone");
});
