/* Update 88: leave-outs.
   Bug: a leave whose student went out and was scanned back in at the gate still showed as an active
   permit (the gate wrote reentry_time but left status 'approved').
   New: overstay notices (services/leaveOut/overstay.js): student 30 min before the return time,
   the office at it, the parent (SMS) a day after; each once. */
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool, makeReq, makeRes } = require("./helpers/mockPool");
suite("leaveOverstay.test.js");

const O = require("../services/leaveOut/overstay");
const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

const MIN = 60000, DAY = 86400000;
const EXIT = Date.UTC(2026, 10, 30, 8, 0); // 11:00 Nairobi
const leave = (over = {}) => ({ id: 7, student_id: 41, leave_type: "short_stay", status: "approved", duration: 120, exit_time: new Date(EXIT), reentry_time: null,
  overstay_student_at: null, overstay_admin_at: null, overstay_parent_at: null, student_name: "Achieng Otieno", admissionNo: "ADM/22/104", studentClass: "N2A", ...over });
const DUE = EXIT + 120 * MIN;

/* ---------- timing (pure) ---------- */
test("expectedReturn = exit_time + duration minutes; none without an exit or a duration", () => {
  assert.strictEqual(O.expectedReturn(leave()).getTime(), DUE);
  assert.strictEqual(O.expectedReturn(leave({ exit_time: null })), null);
  assert.strictEqual(O.expectedReturn(leave({ duration: 0 })), null);
  assert.strictEqual(O.expectedReturn(leave({ duration: null })), null);
});

test("dueNotices: student 30 min before, office at the time, parent one day after", () => {
  assert.deepStrictEqual(O.dueNotices(leave(), DUE - 31 * MIN), []);
  assert.deepStrictEqual(O.dueNotices(leave(), DUE - 30 * MIN), ["student"]);
  assert.deepStrictEqual(O.dueNotices(leave(), DUE - 1), ["student"]);
  assert.deepStrictEqual(O.dueNotices(leave(), DUE), ["student", "admin"]);
  assert.deepStrictEqual(O.dueNotices(leave(), DUE + DAY - 1), ["student", "admin"]);
  assert.deepStrictEqual(O.dueNotices(leave(), DUE + DAY), ["student", "admin", "parent"]);
});

test("dueNotices: each notice only once; nothing after re-entry, for 'returned', or for a stale record", () => {
  const sent = new Date(DUE);
  assert.deepStrictEqual(O.dueNotices(leave({ overstay_student_at: sent }), DUE), ["admin"]);
  assert.deepStrictEqual(O.dueNotices(leave({ overstay_student_at: sent, overstay_admin_at: sent }), DUE + DAY), ["parent"]);
  assert.deepStrictEqual(O.dueNotices(leave({ overstay_student_at: sent, overstay_admin_at: sent, overstay_parent_at: sent }), DUE + DAY), []);
  assert.deepStrictEqual(O.dueNotices(leave({ reentry_time: new Date(DUE - MIN) }), DUE + DAY), []);
  assert.deepStrictEqual(O.dueNotices(leave({ status: "returned" }), DUE + DAY), []);
  assert.deepStrictEqual(O.dueNotices(leave(), DUE + O.STALE_MS + 1), [], "an old unscanned leave never texts a parent");
  assert.deepStrictEqual(O.dueNotices(leave({ exit_time: null }), DUE + DAY), [], "never went out: not overstaying");
});

test("officeCanSee mirrors the leave list scoping (admin all; sub_admin no long-stay; sub_admin_2 emergency only)", () => {
  const perms = JSON.stringify(["Leave-out"]);
  assert.strictEqual(O.officeCanSee({ role: "admin" }, "long"), true);
  assert.strictEqual(O.officeCanSee({ role: "sub_admin", permissions: perms }, "short_stay"), true);
  assert.strictEqual(O.officeCanSee({ role: "sub_admin", permissions: perms }, "long"), false);
  assert.strictEqual(O.officeCanSee({ role: "sub_admin", permissions: "[]" }, "short_stay"), false);
  assert.strictEqual(O.officeCanSee({ role: "sub_admin_2", permissions: perms }, "emergency"), true);
  assert.strictEqual(O.officeCanSee({ role: "sub_admin_2", permissions: perms }, "short_stay"), false);
});

/* ---------- runOverstayChecks with a mocked pool ---------- */
function harness({ rows, claimed = () => true, guardians = [{ guardian1_name: "Mary", guardian1_phone: "0712 345 678", guardian2_phone: "+254712345678", guardian1_email: null }], smsOk = true }) {
  const claims = [];
  const { pool, log } = makeMockPool([
    ["FROM leave_outs lo LEFT JOIN Students s ON s.id = lo.student_id WHERE lo.exit_time IS NOT NULL", () => rows],
    ["UPDATE leave_outs SET overstay_", (inp) => { claims.push(inp.id); return claimed(inp) ? [{ id: inp.id }] : []; }],
    ["FROM Users WHERE", () => [{ id: 1, role: "admin" }, { id: 2, role: "sub_admin", permissions: '["Leave-out"]' }, { id: 3, role: "sub_admin_2", permissions: '["Leave-out"]' }]],
    ["student_admission_details", () => guardians],
    ["FROM SchoolSettings", () => [{ schoolName: "Kisumu College", phone: "0700 111 222" }]],
  ]);
  const notices = [], sms = [];
  const deps = {
    notifyUsers: async (_p, recipients, opts) => { notices.push({ recipients, ...opts }); },
    sendSms: async (_t, to, text) => { sms.push({ to, text }); return { sent: smsOk }; },
    sendEmail: async () => ({ ok: false, skipped: true }),
  };
  return { pool, log, notices, sms, claims, deps };
}

test("30 min before: only the student is told, in-app, with the return time", async () => {
  const h = harness({ rows: [leave()] });
  const done = await O.runOverstayChecks(h.pool, { now: DUE - 20 * MIN, deps: h.deps });
  assert.deepStrictEqual(done.map((d) => d.stage), ["student"]);
  assert.strictEqual(h.notices.length, 1);
  assert.deepStrictEqual(h.notices[0].recipients, [{ id: 41, source: "Students" }]);
  assert.match(h.notices[0].title, /30 minutes/);
  assert.match(h.notices[0].message, /13:00/, "return time in Nairobi time");
  assert.strictEqual(h.sms.length, 0);
  assert.ok(h.log.some((l) => /SET overstay_student_at = @now OUTPUT INSERTED.id WHERE id = @id AND overstay_student_at IS NULL AND reentry_time IS NULL/.test(l.sql)));
});

test("at the return time: the office who can see the leave is told (sub_admin_2 not, for a short stay)", async () => {
  const h = harness({ rows: [leave({ overstay_student_at: new Date(DUE - 30 * MIN) })] });
  const done = await O.runOverstayChecks(h.pool, { now: DUE + MIN, deps: h.deps });
  assert.deepStrictEqual(done.map((d) => d.stage), ["admin"]);
  assert.deepStrictEqual(h.notices[0].recipients.map((r) => r.id), [1, 2]);
  assert.strictEqual(h.notices[0].title, "Student overdue from leave");
  assert.match(h.notices[0].message, /Achieng Otieno, ADM\/22\/104, N2A/);
  assert.strictEqual(h.notices[0].link, "/leave-out");
});

test("one day after: the parent gets an SMS (duplicate numbers once) and the office hears it went out", async () => {
  const sent = new Date(DUE);
  const h = harness({ rows: [leave({ overstay_student_at: sent, overstay_admin_at: sent })] });
  const done = await O.runOverstayChecks(h.pool, { now: DUE + DAY + MIN, deps: h.deps, tenant: "kisumu" });
  assert.deepStrictEqual(done.map((d) => d.stage), ["parent"]);
  assert.strictEqual(h.sms.length, 1, "0712 345 678 and +254712345678 are the same phone");
  assert.match(h.sms[0].text, /^Kisumu College: Achieng \(ADM\/22\/104\).*not yet returned\. Please call the school on 0700 111 222\.$/);
  assert.strictEqual(h.notices.length, 1);
  assert.strictEqual(h.notices[0].title, "Parent told: student still on leave");
});

test("one day after with no guardian phone: the office is asked to call the family", async () => {
  const sent = new Date(DUE);
  const h = harness({ rows: [leave({ overstay_student_at: sent, overstay_admin_at: sent })], guardians: [] });
  await O.runOverstayChecks(h.pool, { now: DUE + DAY + MIN, deps: h.deps });
  assert.strictEqual(h.sms.length, 0);
  assert.strictEqual(h.notices[0].title, "Parent not reached: student still on leave");
  assert.match(h.notices[0].message, /no guardian phone recorded at admission/);
});

test("a notice another server already claimed is not sent again", async () => {
  const h = harness({ rows: [leave()], claimed: () => false });
  const done = await O.runOverstayChecks(h.pool, { now: DUE + DAY + MIN, deps: h.deps });
  assert.deepStrictEqual(done, []);
  assert.strictEqual(h.claims.length, 3);
  assert.strictEqual(h.notices.length, 0);
  assert.strictEqual(h.sms.length, 0);
});

test("server was down past the time: the student notice says the leave has ended", async () => {
  const h = harness({ rows: [leave()] });
  await O.runOverstayChecks(h.pool, { now: DUE + 10 * MIN, deps: h.deps });
  assert.strictEqual(h.notices[0].title, "Your leave has ended");
  assert.strictEqual(h.notices[1].title, "Student overdue from leave");
});

test("tellParentReturned: SMS only when the parent had been told", async () => {
  const mk = () => harness({ rows: [] });
  const h1 = mk();
  const { pool: p1 } = makeMockPool([
    ["FROM leave_outs lo LEFT JOIN Students s ON s.id = lo.student_id WHERE lo.id = @id", () => [{ student_id: 41, overstay_parent_at: null, student_name: "Achieng Otieno" }]],
  ]);
  assert.strictEqual(await O.tellParentReturned(p1, 7, { deps: h1.deps }), 0);
  assert.strictEqual(h1.sms.length, 0);
  const h2 = mk();
  const { pool: p2 } = makeMockPool([
    ["FROM leave_outs lo LEFT JOIN Students s ON s.id = lo.student_id WHERE lo.id = @id", () => [{ student_id: 41, overstay_parent_at: new Date(DUE + DAY), student_name: "Achieng Otieno", admissionNo: "ADM/22/104" }]],
    ["student_admission_details", () => [{ guardian1_phone: "0712345678" }]],
    ["FROM SchoolSettings", () => [{ schoolName: "Kisumu College" }]],
  ]);
  assert.strictEqual(await O.tellParentReturned(p2, 7, { deps: h2.deps }), 1);
  assert.match(h2.sms[0].text, /Achieng \(ADM\/22\/104\) has now returned to school/);
});

/* ---------- the gate closes the leave ---------- */
function gateVerify() {
  const router = require("../routes/gate");
  const layer = router.stack.find((l) => l.route && l.route.path === "/verify" && l.route.methods.post);
  const st = layer.route.stack;
  return st[st.length - 1].handle; // skip authorize()
}
const gateRow = (over) => [{ id: 7, student_id: 41, leave_type: "short_stay", status: "approved", reason: "Clinic", duration: 120, exit_time: null, reentry_time: null, student_name: "Achieng Otieno", ...over }];

test("gate re-entry marks the leave 'returned' (no longer an active permit)", async () => {
  const { pool, log } = makeMockPool([
    ["WHERE lo.gate_code = @code", () => gateRow({ exit_time: new Date(EXIT) })],
    ["FROM Users WHERE id=@id", () => [{ name: "Gate Desk" }]],
  ]);
  const res = makeRes();
  await gateVerify()(makeReq({ pool, body: { code: "AB12CD" }, user: { id: 9, role: "admin" } }), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.action, "reentry");
  const upd = log.find((l) => /SET reentry_time = @reentryTime/.test(l.sql));
  assert.ok(upd, "re-entry update ran");
  assert.match(upd.sql, /status = CASE WHEN status IN \('approved','admin_granted','expired'\) THEN 'returned' ELSE status END/);
});

test("gate: a student who is out can come back in even if the leave was expired or revoked meanwhile", async () => {
  for (const status of ["expired", "revoked"]) {
    const { pool, log } = makeMockPool([
      ["WHERE lo.gate_code = @code", () => gateRow({ status, exit_time: new Date(EXIT) })],
      ["FROM Users WHERE id=@id", () => [{ name: "Gate Desk" }]],
    ]);
    const res = makeRes();
    await gateVerify()(makeReq({ pool, body: { code: "AB12CD" }, user: { id: 9, role: "admin" } }), res);
    assert.strictEqual(res.statusCode, 200, status);
    assert.strictEqual(res.body.action, "reentry", status);
    assert.ok(log.some((l) => /SET reentry_time/.test(l.sql)), status);
  }
});

test("gate: going OUT still needs an approved leave; a used code is still refused", async () => {
  for (const [status, re] of [["pending", /not been approved yet/], ["expired", /This leave is expired, so the code can't be used to go out/], ["returned", /already fully used/]]) {
    const { pool, log } = makeMockPool([
      ["WHERE lo.gate_code = @code", () => gateRow({ status, ...(status === "returned" ? { exit_time: new Date(EXIT), reentry_time: new Date(DUE) } : {}) })],
    ]);
    const res = makeRes();
    await gateVerify()(makeReq({ pool, body: { code: "AB12CD" }, user: { id: 9, role: "admin" } }), res);
    assert.ok(res.statusCode >= 400, status);
    assert.match(res.body.message, re);
    assert.ok(!log.some((l) => /UPDATE leave_outs/.test(l.sql)), `${status}: nothing written`);
  }
});

/* ---------- wiring ---------- */
test("schema: notice columns added with IF NOT EXISTS, and old returned leaves are closed", () => {
  const s = read("utils/ensureSchema.js");
  for (const c of ["overstay_student_at", "overstay_admin_at", "overstay_parent_at"]) assert.ok(s.includes(`["${c}", "DATETIME NULL"]`), c);
  assert.match(s, /UPDATE leave_outs SET status = 'returned', gate_status = 'returned'\s+WHERE reentry_time IS NOT NULL AND status IN \('approved','admin_granted','expired'\)/);
});

test("routes: returned leaves stay in the approved report; cannot be expired or revoked; no permit", () => {
  const s = read("routes/leaveOutRoutes.js");
  assert.ok(s.includes(`"WHERE lo.status IN ('approved','admin_granted','returned')"`));
  assert.ok(s.includes("SUM(CASE WHEN status='returned' THEN 1 ELSE 0 END) AS returnedLeaves"));
  assert.ok((s.match(/This leave is finished: the student has returned\./g) || []).length === 2, "expire + revoke");
  assert.ok(s.includes("SET status='expired'\n          WHERE id=@id AND status <> 'returned'"));
  assert.match(s, /=== "returned"\) return res\.status\(409\)\.json\(\{ message: "This leave is finished \(the student has returned\)/);
});

test("scheduler is started for schools with Boarding on", () => {
  assert.match(read("server.js"), /require\("\.\/services\/leaveOut\/overstay"\)\.startLeaveOverstayScheduler\(getPool, jobScope\.keysFor\("leaveOverstay"\)\)/);
  const { JOBS } = require("../utils/jobScope");
  assert.strictEqual(JOBS.leaveOverstay({ mods: { boarding: { enabled: false, flags: [] } } }), false);
  assert.strictEqual(JOBS.leaveOverstay({ mods: { boarding: { enabled: true, flags: [] } } }), true);
});

test("frontend: a returned leave is not an active permit anywhere", () => {
  const fe = (rel) => fs.readFileSync(path.join(__dirname, "..", "..", "frontend", "src", rel), "utf8");
  assert.ok(fe("pages/Student/StudentLeaveOut.jsx").includes(`const active = leaves.filter((l) => (l.status === "approved" || l.status === "admin_granted") && !l.reentry_time);`));
  assert.ok(fe("pages/Student/StudentDashboard.jsx").includes(`(l.status === "approved" || l.status === "admin_granted") && !l.reentry_time`));
  assert.ok(fe("components/home/StudentToday.jsx").includes(`&& !l.reentry_time)`));
  const lo = fe("pages/LeaveOut.jsx");
  assert.ok(lo.includes(`returned: "Returned"`));
  assert.ok(lo.includes(`"expired", "returned"].includes(l.status)) return false;`), "no Revoke on a returned leave");
  assert.ok(lo.includes(`<Badge tone="danger">Overdue</Badge>`));
});
