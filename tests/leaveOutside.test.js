/* Update 89: "Students outside" — live countdown list for the office, manual SMS reminders
   (student / parent / both) and WhatsApp numbers + chat links (services/leaveOut/outside.js,
   GET /api/leave-outs/outside, POST /api/leave-outs/:id/remind, PUT /api/leave-outs/contacts/:studentId). */
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool, makeReq, makeRes } = require("./helpers/mockPool");
suite("leaveOutside.test.js");

const X = require("../services/leaveOut/outside");
const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

const MIN = 60000;
const EXIT = Date.UTC(2026, 10, 30, 8, 0); // 11:00 Nairobi
const DUE = EXIT + 120 * MIN;
const SCHOOL = { name: "Kisumu Girls", phone: "0700 111 222" };
const leave = (over = {}) => ({
  id: 7, student_id: 41, leave_type: "short_stay", status: "approved", reason: "Clinic", duration: 120,
  exit_time: new Date(EXIT), reentry_time: null, overstay_student_at: null, overstay_admin_at: null, overstay_parent_at: null,
  reminder_count: null, last_reminder_at: null, last_reminder_by_name: null,
  student_name: "Achieng Otieno", admissionNo: "ADM/22/104", studentClass: "N2A", student_phone: "0712 345 678", ...over,
});

/* ---------- pure ---------- */
test("normalizeWa: Kenyan forms become 2547…; other countries need + or 00; junk is rejected", () => {
  for (const v of ["0712345678", "0712 345 678", "712345678", "254712345678", "+254 712-345-678", "00254712345678"]) {
    assert.strictEqual(X.normalizeWa(v), "254712345678", v);
  }
  assert.strictEqual(X.normalizeWa("0110 123 456"), "254110123456");
  assert.strictEqual(X.normalizeWa("+44 7911 123456"), "447911123456");
  assert.strictEqual(X.normalizeWa("0044 7911 123456"), "447911123456");
  assert.strictEqual(X.normalizeWa("447911123456"), null, "foreign without + is ambiguous");
  for (const v of [null, undefined, "", "  ", "12345", "abc", "+0123456789", "+1234567890123456"]) {
    assert.strictEqual(X.normalizeWa(v), null, String(v));
  }
});

test("validateContacts: stores +international, empty boxes clear, bad numbers and long labels are refused", () => {
  const ok = X.validateContacts({ student_number: "0712 345 678", parent_number: "+44 7911 123456", parent_label: " Mother " });
  assert.deepStrictEqual(ok, { ok: true, value: { student_number: "+254712345678", parent_number: "+447911123456", parent_label: "Mother" } });
  assert.deepStrictEqual(X.validateContacts({}), { ok: true, value: { student_number: null, parent_number: null, parent_label: null } });
  assert.deepStrictEqual(X.validateContacts(null).ok, true);
  const bad = X.validateContacts({ student_number: "12", parent_number: "x".repeat(31), parent_label: "y".repeat(61) });
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.errors.length, 3);
  assert.ok(/Student WhatsApp number is not a valid/.test(bad.errors[0]));
  assert.strictEqual(X.validateContacts({ parent_label: "<b>Dad</b>" }).value.parent_label, "bDad/b");
});

test("defaultMessages: before the time says 'be back by', after it says 'report back' and gives the school phone", () => {
  const before = X.defaultMessages(leave(), SCHOOL, DUE - 10 * MIN);
  assert.ok(before.student.startsWith("Kisumu Girls: Hi Achieng, your short stay leave ends at"), before.student);
  assert.ok(/13:00/.test(before.student), before.student);
  assert.ok(/is out on .* leave and is due back at 13:00/.test(before.parent), before.parent);
  const late = X.defaultMessages(leave(), SCHOOL, DUE + 5 * MIN);
  assert.ok(/ended at 13:00\. Please report back to school now\./.test(late.student), late.student);
  assert.ok(/ADM\/22\/104\) was due back .* has not yet returned\. Please call the school on 0700 111 222\./.test(late.parent), late.parent);
  assert.ok(X.defaultMessages(leave(), { name: "", phone: "" }, DUE + 1).parent.includes("Please contact the school."));
});

test("scopeSql / canSeeType match the leave list: sub_admin no long-stay, sub_admin_2 emergency only", () => {
  assert.strictEqual(X.scopeSql("admin"), "");
  assert.ok(X.scopeSql("sub_admin").includes("<> 'long'"));
  assert.ok(X.scopeSql("SUB_ADMIN_2").includes("= 'emergency'"));
  assert.strictEqual(X.canSeeType("sub_admin", "long"), false);
  assert.strictEqual(X.canSeeType("sub_admin", "emergency"), true);
  assert.strictEqual(X.canSeeType("sub_admin_2", "short_stay"), false);
  assert.strictEqual(X.canSeeType("admin", "long"), true);
});

test("shapeRow: due time, overdue flag, notices, reminders; WhatsApp falls back to the phones on record", () => {
  const g = { guardian1_name: "Mary Otieno", guardian1_phone: "0722 000 111", guardian2_phone: "0722000111" };
  const row = X.shapeRow(leave({ reminder_count: 2, last_reminder_by_name: "Mr Ouma", overstay_admin_at: new Date() }), g, null, SCHOOL, DUE + MIN);
  assert.strictEqual(row.due_at, new Date(DUE).toISOString());
  assert.strictEqual(row.overdue, true);
  assert.deepStrictEqual(row.notices, { student: false, admin: true, parent: false });
  assert.strictEqual(row.reminders.count, 2);
  assert.strictEqual(row.reminders.last_by, "Mr Ouma");
  assert.deepStrictEqual(row.contacts.guardian_phones, ["0722 000 111"], "duplicate guardian phone dropped");
  assert.deepStrictEqual(row.contacts.wa, { student: "254712345678", parent: "254722000111" });
  assert.ok(row.messages.parent.includes("has not yet returned"));

  const saved = X.shapeRow(leave(), g, { student_number: "+254799000000", parent_number: "+447911123456", parent_label: "Aunt" }, SCHOOL, DUE - MIN);
  assert.strictEqual(saved.overdue, false);
  assert.deepStrictEqual(saved.contacts.wa, { student: "254799000000", parent: "447911123456" });
  assert.strictEqual(saved.contacts.whatsapp.parent_label, "Aunt");

  const none = X.shapeRow(leave({ student_phone: "n/a", duration: null }), null, null, SCHOOL, DUE);
  assert.deepStrictEqual(none.contacts.wa, { student: null, parent: null });
  assert.strictEqual(none.due_at, null);
  assert.strictEqual(none.overdue, false);
});

/* ---------- listOutside ---------- */
const outsidePool = (rows, extra = []) => makeMockPool([
  ...extra,
  ["FROM leave_outs lo LEFT JOIN Students s ON s.id = lo.student_id WHERE lo.exit_time IS NOT NULL", () => rows],
  ["FROM student_admission_details WHERE student_id IN", () => [{ student_id: 41, guardian1_name: "Mary", guardian1_phone: "0722000111" }]],
  ["FROM student_whatsapp WHERE student_id IN", () => [{ student_id: 42, student_number: "+254700000042", parent_number: null, parent_label: null }]],
  ["FROM SchoolSettings", () => [{ schoolName: "Kisumu Girls", phone: "0700111222" }]],
]);

test("listOutside: only students out and not back, scoped by role, soonest due first, server time included", async () => {
  const rows = [
    leave({ id: 1, student_id: 41, duration: 600 }),
    leave({ id: 2, student_id: 42, duration: 30, student_name: "Brian" }),
    leave({ id: 3, student_id: 43, duration: null }),
  ];
  const { pool, log } = outsidePool(rows);
  const out = await X.listOutside(pool, { role: "sub_admin", now: EXIT + 60 * MIN });
  const q = log.find((l) => l.matched && l.matched.startsWith("FROM leave_outs")).sql;
  assert.ok(q.includes("lo.reentry_time IS NULL"));
  assert.ok(q.includes("<> 'long'"));
  assert.strictEqual(out.server_now, new Date(EXIT + 60 * MIN).toISOString());
  assert.deepStrictEqual(out.rows.map((r) => r.id), [2, 1, 3]);
  assert.strictEqual(out.rows[0].overdue, true);
  assert.strictEqual(out.rows[0].contacts.wa.student, "254700000042");
  assert.strictEqual(out.rows[1].contacts.wa.parent, "254722000111");
});

test("listOutside: still works before the student_whatsapp table exists", async () => {
  const { pool } = makeMockPool([
    ["FROM leave_outs lo LEFT JOIN Students s ON s.id = lo.student_id WHERE lo.exit_time IS NOT NULL", () => [leave()]],
  ]);
  const realReq = pool.request.bind(pool);
  pool.request = () => {
    const r = realReq();
    const q = r.query.bind(r);
    r.query = async (t) => { if (t.includes("student_whatsapp")) throw new Error("Invalid object name 'student_whatsapp'"); return q(t); };
    return r;
  };
  const out = await X.listOutside(pool, { role: "admin", now: EXIT });
  assert.strictEqual(out.rows.length, 1);
  assert.strictEqual(out.rows[0].contacts.wa.student, "254712345678");
});

/* ---------- saveContacts ---------- */
test("saveContacts: validates, needs a real student, upserts with who saved it", async () => {
  const { pool, log } = makeMockPool([
    ["FROM Students WHERE id = @id", (i) => (i.id === 41 ? [{ id: 41 }] : [])],
  ]);
  assert.strictEqual((await X.saveContacts(pool, "abc", {}, "x")).status, 400);
  assert.strictEqual((await X.saveContacts(pool, 41, { student_number: "123" }, "x")).status, 400);
  assert.strictEqual((await X.saveContacts(pool, 99, { student_number: "0712345678" }, "x")).status, 404);
  const ok = await X.saveContacts(pool, "41", { student_number: "0712345678", parent_number: "", parent_label: "Mother" }, "Mr Ouma");
  assert.strictEqual(ok.status, 200);
  const up = log.find((l) => l.sql.includes("UPDATE student_whatsapp"));
  assert.ok(up && up.sql.includes("INSERT INTO student_whatsapp"));
  assert.deepStrictEqual([up.inputs.id, up.inputs.s, up.inputs.p, up.inputs.l, up.inputs.by], [41, "+254712345678", null, "Mother", "Mr Ouma"]);
});

/* ---------- sendReminder ---------- */
const remindPool = (l, guardians = [{ guardian1_name: "Mary", guardian1_phone: "0722000111", guardian2_phone: "0733000222" }]) => makeMockPool([
  ["FROM leave_outs lo LEFT JOIN Students s ON s.id = lo.student_id WHERE lo.id = @id", () => (l ? [l] : [])],
  ["FROM student_admission_details WHERE student_id = @sid", () => guardians],
  ["FROM SchoolSettings", () => [{ schoolName: "Kisumu Girls", phone: "0700111222" }]],
]);
const fakeDeps = (smsOk = true) => {
  const calls = { notify: [], sms: [] };
  return {
    calls,
    deps: {
      notifyUsers: async (_p, to, n) => { calls.notify.push({ to, n }); },
      sendSms: async (tenant, to, msg) => { calls.sms.push({ tenant, to, msg }); return smsOk ? { sent: true } : { sent: false, reason: "SMS is not set up" }; },
    },
  };
};

test("sendReminder 'both': in-app notice + SMS to the student, SMS to each guardian phone, counter bumped", async () => {
  const { pool, log } = remindPool(leave());
  const { calls, deps } = fakeDeps();
  const out = await X.sendReminder(pool, { leaveId: "7", to: "both", role: "admin", actorName: "Mr Ouma", actorId: 3, tenant: "kgs", now: DUE + 10 * MIN, deps });
  assert.strictEqual(out.status, 200);
  assert.strictEqual(out.body.sms, 3);
  assert.strictEqual(out.body.inApp, true);
  assert.strictEqual(calls.notify.length, 1);
  assert.deepStrictEqual(calls.notify[0].to, [{ id: 41, source: "Students" }]);
  assert.strictEqual(calls.notify[0].n.type, "leave_urgent");
  assert.strictEqual(calls.notify[0].n.link, "/student/leave");
  assert.deepStrictEqual(calls.sms.map((s) => s.to), ["0712 345 678", "0722000111", "0733000222"]);
  assert.ok(calls.sms.every((s) => s.tenant === "kgs"));
  assert.ok(/report back to school now/.test(calls.sms[0].msg));
  assert.ok(/has not yet returned/.test(calls.sms[1].msg));
  assert.ok(out.body.results.every((r) => !r.phone || r.phone.includes("···")), "phones are masked in the reply");
  const bump = log.find((l) => l.sql.includes("reminder_count = ISNULL(reminder_count, 0) + 1"));
  assert.ok(bump);
  assert.strictEqual(bump.inputs.by, "Mr Ouma");
});

test("sendReminder: a typed message replaces the ready-made one; parent only does not notify the student", async () => {
  const { pool } = remindPool(leave());
  const { calls, deps } = fakeDeps();
  const out = await X.sendReminder(pool, { leaveId: 7, to: "parent", message: "  Please call the deputy.  ", role: "admin", now: DUE, deps });
  assert.strictEqual(out.status, 200);
  assert.strictEqual(calls.notify.length, 0);
  assert.deepStrictEqual(calls.sms.map((s) => s.msg), ["Please call the deputy.", "Please call the deputy."]);
});

test("sendReminder: bad input, hidden leave types, students not outside and repeat clicks are refused", async () => {
  const { deps, calls } = fakeDeps();
  const go = (l, args) => X.sendReminder(remindPool(l).pool, { leaveId: 7, to: "student", role: "admin", now: DUE, deps, ...args });
  assert.strictEqual((await go(leave(), { leaveId: "x" })).status, 400);
  assert.strictEqual((await go(leave(), { to: "teacher" })).status, 400);
  assert.strictEqual((await go(leave(), { message: "m".repeat(301) })).status, 400);
  assert.strictEqual((await go(null, {})).status, 404);
  assert.strictEqual((await go(leave({ leave_type: "long" }), { role: "sub_admin" })).status, 404);
  assert.strictEqual((await go(leave({ leave_type: "short_stay" }), { role: "sub_admin_2" })).status, 404);
  assert.strictEqual((await go(leave({ exit_time: null }), {})).status, 409);
  assert.strictEqual((await go(leave({ reentry_time: new Date(DUE) }), {})).status, 409);
  assert.strictEqual((await go(leave({ last_reminder_at: new Date(DUE - 30 * 1000) }), {})).status, 429);
  assert.strictEqual((await go(leave({ last_reminder_at: new Date(DUE - X.REMIND_GAP_MS) }), {})).status, 200);
  assert.strictEqual(calls.sms.length, 1, "only the last (allowed) call sent anything");
});

test("sendReminder: nothing reachable -> 422 with the reasons, counter not bumped", async () => {
  const { pool, log } = remindPool(leave({ student_phone: null }), []);
  const { deps } = fakeDeps(false);
  const out = await X.sendReminder(pool, { leaveId: 7, to: "parent", role: "admin", now: DUE, deps });
  assert.strictEqual(out.status, 422);
  assert.ok(/no guardian phone recorded at admission/.test(out.body.message), out.body.message);
  assert.ok(!log.some((l) => l.sql.includes("reminder_count = ISNULL")));

  const { pool: p2 } = remindPool(leave());
  const r2 = await X.sendReminder(p2, { leaveId: 7, to: "both", role: "admin", now: DUE, deps });
  assert.strictEqual(r2.status, 200, "the in-app notice still reached the student");
  assert.strictEqual(r2.body.sms, 0);
  assert.ok(/SMS is not set up/.test(r2.body.message));
});

/* ---------- routes ---------- */
const handlerOf = (method, p) => {
  const router = require("../routes/leaveOutRoutes")(Promise.resolve({}), require("mssql"));
  const layer = router.stack.find((l) => l.route && l.route.path === p && l.route.methods[method]);
  assert.ok(layer, `${method.toUpperCase()} ${p} exists`);
  const st = layer.route.stack;
  return { handle: st[st.length - 1].handle, guards: st.length };
};

test("routes: GET /outside, POST /:id/remind and PUT /contacts/:studentId exist behind the staff role check", async () => {
  for (const [m, p] of [["get", "/outside"], ["post", "/:id/remind"], ["put", "/contacts/:studentId"]]) {
    assert.strictEqual(handlerOf(m, p).guards, 2, `${p} has authorize() before the handler`);
  }
  const src = read("routes/leaveOutRoutes.js");
  for (const p of ['router.get("/outside", authorize(...LEAVE_STAFF_ROLES)', 'router.post("/:id/remind", authorize(...LEAVE_STAFF_ROLES)', 'router.put("/contacts/:studentId", authorize(...LEAVE_STAFF_ROLES)']) {
    assert.ok(src.includes(p), p);
  }
});

test("route GET /outside answers the list (no-store); PUT contacts and POST remind pass errors through", async () => {
  const { pool } = outsidePool([leave()]);
  const res = makeRes();
  const headers = {};
  res.setHeader = (k, v) => { headers[k] = v; };
  await handlerOf("get", "/outside").handle(makeReq({ pool, user: { id: 3, role: "admin" } }), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.rows.length, 1);
  assert.strictEqual(headers["Cache-Control"], "no-store");

  const r2 = makeRes();
  await handlerOf("put", "/contacts/:studentId").handle(makeReq({ pool: makeMockPool([]).pool, params: { studentId: "41" }, body: { student_number: "1" }, user: { id: 3, role: "admin" } }), r2);
  assert.strictEqual(r2.statusCode, 400);

  const r3 = makeRes();
  await handlerOf("post", "/:id/remind").handle(makeReq({ pool: remindPool(leave({ reentry_time: new Date() })).pool, params: { id: "7" }, body: { to: "student" }, user: { id: 3, role: "admin" } }), r3);
  assert.strictEqual(r3.statusCode, 409);

  const r4 = makeRes();
  const broken = { request() { throw new Error("db down"); } };
  await handlerOf("get", "/outside").handle(makeReq({ pool: broken, user: { id: 3, role: "admin" } }), r4);
  assert.strictEqual(r4.statusCode, 500);
});

test("schema: reminder columns and the student_whatsapp table are created if missing", () => {
  const src = read("utils/ensureSchema.js");
  for (const c of ['["reminder_count", "INT NULL"]', '["last_reminder_at", "DATETIME NULL"]', '["last_reminder_by_name", "NVARCHAR(200) NULL"]']) assert.ok(src.includes(c), c);
  assert.ok(/IF NOT EXISTS[^\n]*'student_whatsapp'[\s\S]{0,80}CREATE TABLE student_whatsapp/.test(src));
  assert.ok(!/dbo\.student_whatsapp/.test(src));
});
