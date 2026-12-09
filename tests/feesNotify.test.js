/* Round 8: fee notices must reach the student's inbox (Notifications.recipientSource = 'Students')
   and fee SMS must use the shared sender (Notification Settings) and the guardian phones.
   Run: node --test tests/feesNotify.test.js  (DB_* env vars set, as for npm test) */
const test = require("node:test");
const assert = require("node:assert/strict");
const { makeMockPool } = require("./helpers/mockPool");
const { createNotifier, smsTargets } = require("../services/studentFees/notify");

test("in-app fee notice is written with recipientSource 'Students' (what the inbox reads)", async () => {
  const { pool, log } = makeMockPool([]);
  await createNotifier({ pool, tenant: "default" }).notifyStudent({ id: 42, phone: null }, { title: "Fee payment received", message: "KES 5,000 received." });
  const ins = log.find((l) => l.sql.startsWith("INSERT INTO Notifications"));
  assert.ok(ins, "an INSERT INTO Notifications was issued");
  assert.match(ins.sql, /\(recipientId, recipientSource, title, message, type, isRead/);
  assert.equal(ins.inputs.recipientId0, 42);
  assert.equal(ins.inputs.recipientSource0, "Students");
  assert.equal(ins.inputs.type, "fees");
  assert.equal(ins.inputs.link, "/student/fees");
});

test("inbox query and fee notice agree on the source value", () => {
  const fs = require("node:fs");
  const inbox = fs.readFileSync(require.resolve("../routes/notifications.js"), "utf8");
  assert.match(inbox, /recipientSource = @source/);
  const login = fs.readFileSync(require.resolve("../routes/auth.js"), "utf8");
  // update 49: the lookup lives in utils/loginLookup.js; the table name it returns becomes the session source
  const LL = require("../utils/loginLookup");
  assert.match(LL.LOOKUP_SQL, /N'Students' AS src[\s\S]*FROM Students/, "student logins carry source 'Students'");
  assert.match(login, /source = chosen\.source;/);
});

test("SMS targets: student phone and guardian phones, valid Kenyan numbers only, no duplicates", () => {
  assert.deepEqual(smsTargets(["0712 345 678", "+254712345678", "0722111222", "abc", null, ""]), ["0712 345 678", "0722111222"]);
});

test("SMS goes through the shared sender to the student and both guardians", async () => {
  const channels = require("../services/notificationChannels");
  const orig = channels.sendSms;
  const sent = [];
  channels.sendSms = async ({ to, message }) => { sent.push({ to, message }); return { ok: true }; };
  try {
    const { pool } = makeMockPool([
      ["FROM student_admission_details WHERE student_id = @sid", () => [{ guardian1_phone: "0722 111 222", guardian2_phone: "0712345678" }]],
    ]);
    await createNotifier({ pool, tenant: "default" }).notifyStudent({ id: 7, phone: "0712345678" }, { title: "T", message: "M", sms: true, smsText: "School: KES 100 received" });
    assert.deepEqual(sent.map((x) => x.to), ["+254712345678", "+254722111222"]);
    assert.ok(sent.every((x) => x.message === "School: KES 100 received"));
  } finally { channels.sendSms = orig; }
});

test("no SMS when 'Also send SMS' is off", async () => {
  const channels = require("../services/notificationChannels");
  const orig = channels.sendSms;
  let calls = 0;
  channels.sendSms = async () => { calls++; return { ok: true }; };
  try {
    const { pool } = makeMockPool([]);
    await createNotifier({ pool, tenant: "default" }).notifyStudent({ id: 7, phone: "0712345678" }, { title: "T", message: "M", sms: false });
    assert.equal(calls, 0);
  } finally { channels.sendSms = orig; }
});

test("student admitted without an admission number: pays with the login ID, matched automatically", async () => {
  const { createFeesService, _directoryCache } = require("../services/studentFees/service");
  const { createMemoryRepo } = require("./studentFees.memoryRepo");
  const { createMemoryNotifier } = require("../services/studentFees/notify");
  _directoryCache.clear();
  const repo = createMemoryRepo({ students: [
    { id: 1, name: "Achieng Otieno", admissionNo: "ATT/2024/015", username: "ATT/2024/015", studentClass: "Year 1", phone: "0712345678" },
    { id: 2, name: "Faith Atieno", admissionNo: null, username: "S26K7Q4MP", studentClass: "Form 1", phone: "" },
    { id: 3, name: "Felix Ouma", admissionNo: "PENDING-S26ZZ88AB", username: "S26ZZ88AB", studentClass: "Form 1", phone: "" },
  ] });
  const svc = createFeesService({ repo, tenant: "default", notifier: createMemoryNotifier() });
  assert.equal((await svc.matchStudent({ accountRef: "S26K7Q4MP" })).student.id, 2);
  assert.equal((await svc.matchStudent({ accountRef: "s26zz88ab" })).student.id, 3);
  assert.equal((await svc.matchStudent({ accountRef: "ATT/2024/015" })).student.id, 1);
  const view = await svc.studentSummary(2);
  assert.equal(view.student.admissionNo, null);
  assert.equal(view.student.payRef, "S26K7Q4MP");
  const v3 = await svc.studentSummary(3);
  assert.equal(v3.student.admissionNo, null, "the PENDING- placeholder is never shown as an admission number");
  assert.equal(v3.student.payRef, "S26ZZ88AB");
});
