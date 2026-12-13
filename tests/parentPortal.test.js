/* Update 90: THE PARENT PORTAL.
   - Sign-in: phone (any Kenyan format, last 9 digits) + 6-digit code shown in the CHILD'S student account (app + web
     portal), not SMS; limits; never says whether a number is on record; single-use code; parent token typ "parent".
   - Leave decisions need a second code sent by SMS to the parent's own phone. Guardian 3 phones count as parents.
   - protect refuses parent tokens; protectParent / requireChild; portal switched off.
   - Settings; attendance summary; results grouping; leave countdown; the parent's say on long-stay leave.
   - Messages (office / class teacher), staff scope, SMS only to parents away from the portal; notices.
   - Wiring: server mounts, socket guard, page key, schema, leave routes. */
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool, makeRes } = require("./helpers/mockPool");
suite("parentPortal.test.js");

process.env.JWT_SECRET = process.env.JWT_SECRET || "abcdefghijklmnopqrstuvwxyz0123456789";
const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const I = require("../services/parents/identity");
const S = require("../services/parents/settings");
const P = require("../services/parents/portal");
const A = require("../middleware/parentAuth");

const MIN = 60000, HOUR = 3600000, DAY = 86400000;
const NOW = Date.UTC(2026, 10, 30, 12, 0);
const KID = { id: 7, name: "Achieng Otieno", admissionNo: "A7", studentClass: "Form 2 East", parent_name: "Mary Otieno", relation: "Mother" };
const childRow = (o = {}) => ({ id: 7, name: "Achieng Otieno", admissionNo: "A7", studentClass: "Form 2 East", status: "active", guardian1_name: "Mary Otieno", guardian1_relationship: "Mother", guardian2_name: "John", guardian2_relationship: "Father", which: 1, ...o });

/* ---------- phone numbers and codes ---------- */
test("phone9: every Kenyan way of writing a mobile is the same parent; landlines and junk are refused", () => {
  for (const p of ["0712345678", "+254712345678", "254712345678", "0712 345 678", "254-712-345-678", "712345678", "(0712) 345678"]) assert.strictEqual(I.phone9(p), "712345678", p);
  assert.strictEqual(I.phone9("0110123456"), "110123456");
  for (const p of ["", null, "12345", "0202345678", "1712345678", "441712345678", "07123456789", "abc"]) assert.strictEqual(I.phone9(p), null, String(p));
  assert.strictEqual(I.display("712345678"), "0712 345 678");
  assert.ok(!I.masked("712345678").includes("345"));
});

test("codes: 6 digits, hashed with the number (the same code for another number does not match)", () => {
  assert.strictEqual(I.makeCode(() => 42), "000042");
  assert.strictEqual(I.hashCode("712345678", "123456"), I.hashCode("712345678", " 123456 "));
  assert.notStrictEqual(I.hashCode("712345678", "123456"), I.hashCode("722000111", "123456"));
  assert.strictEqual(I.hashCode("712345678", "123456").length, 64);
});

test("childrenOfPhone: matches guardian 1, its other number and guardian 2 on the last 9 digits; leavers are dropped", async () => {
  const m = makeMockPool([["FROM student_admission_details d JOIN Students s", () => [
    childRow(), childRow({ id: 8, name: "Baraka", which: 2, studentClass: "Form 4" }), childRow({ id: 9, name: "Old", status: "Graduated" }),
  ]]]);
  const kids = await I.childrenOfPhone(m.pool, "712345678");
  assert.deepStrictEqual(kids.map((k) => k.id), [7, 8]);
  assert.strictEqual(kids[0].relation, "Mother");
  assert.strictEqual(kids[1].parent_name, "John");
  const q = m.log[0].sql;
  for (const col of ["d.guardian1_phone", "d.guardian1_alt_phone", "d.guardian2_phone", "d.guardian3_phone"]) assert.ok(q.includes(col), col);
  assert.strictEqual(m.log[0].inputs.p, "712345678");
  assert.deepStrictEqual(await I.childrenOfPhone(m.pool, null), []);
});

/* ---------- request a code ---------- */
function school(tenant, { kids = [childRow()], last = null, hourN = 0, portal = true, failInsert = false } = {}) {
  const m = makeMockPool([
    ["FROM student_admission_details d JOIN Students s", () => kids],
    ["SELECT MAX(sent_at) AS last_at", () => [{ last_at: last, hour_n: hourN }]],
    ["INSERT INTO parent_login_codes", () => (failInsert ? (() => { throw new Error("db down"); })() : [{ id: tenant === "a" ? 41 : 42 }])],
    ["INSERT INTO parent_code_students", () => []],
    ["FROM SchoolSettings", () => [{ schoolName: tenant === "a" ? "Asumbi Girls" : "Other School" }]],
  ]);
  return { tenant, m, portal };
}
const depsFor = (schools, sms = [], notes = []) => ({
  keys: async () => schools.map((s) => s.tenant),
  getPool: async (k) => schools.find((s) => s.tenant === k).m.pool,
  portalOn: async (pool) => schools.find((s) => s.m.pool === pool).portal,
  sendSms: async (tenant, to, text) => { sms.push({ tenant, to, text }); return { sent: true }; },
  notifyUsers: async (pool, to, o) => { notes.push({ to, o }); },
});

test("requestCode: NO SMS; the code goes to each child's student account (app + portal) in every school, with a notification", async () => {
  const a = school("a"), b = school("b", { kids: [childRow({ id: 9, name: "Otieno Jr", which: 3, guardian3_name: "Aunt Rose", guardian3_relationship: "Aunt" })] });
  const sms = [], notes = [];
  const r = await I.requestCode({ phone: "0712 345 678", now: NOW, deps: depsFor([a, b], sms, notes), rand: () => 123456 });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.message, I.GENERIC);
  assert.ok(/child's Doravo account/.test(I.GENERIC) && !/SMS/.test(I.GENERIC.split(".")[0]));
  assert.strictEqual(sms.length, 0, "sign-in codes are never sent by SMS");
  for (const s of [a, b]) {
    const ins = s.m.log.find((l) => l.matched === "INSERT INTO parent_login_codes");
    assert.ok(ins, s.tenant);
    assert.strictEqual(ins.inputs.h, I.hashCode("712345678", "123456"));
    assert.strictEqual(ins.inputs.c, "123456", "kept readable only so the child's account can show it; cleared on use");
    assert.ok(ins.sql.includes("OUTPUT INSERTED.id") && !ins.sql.includes("purpose"));
    const link = s.m.log.find((l) => l.matched === "INSERT INTO parent_code_students");
    assert.strictEqual(link.inputs.cid, s.tenant === "a" ? 41 : 42);
  }
  const la = a.m.log.find((l) => l.matched === "INSERT INTO parent_code_students");
  assert.strictEqual(la.inputs.sid, 7);
  assert.ok(la.inputs.l.startsWith("Mary Otieno (Mother) ·") && la.inputs.l.endsWith("678") && !la.inputs.l.includes("345"));
  const lb = b.m.log.find((l) => l.matched === "INSERT INTO parent_code_students");
  assert.ok(lb.inputs.l.startsWith("Aunt Rose (Aunt)"), "guardian 3 is named to the child");
  assert.strictEqual(notes.length, 2);
  assert.deepStrictEqual(notes[0].to, [{ id: 7, source: "Students" }]);
  assert.strictEqual(notes[0].o.type, "parent_code");
  assert.ok(notes[0].o.message.includes("123456") && notes[0].o.message.includes("10 minutes"));
});

test("requestCode: a failing notification does not stop the code (the card still shows it); nothing stored = 503", async () => {
  const d = depsFor([school("a")]); d.notifyUsers = async () => { throw new Error("push down"); };
  assert.strictEqual((await I.requestCode({ phone: "0712345678", now: NOW, deps: d })).status, 200);
  assert.strictEqual((await I.requestCode({ phone: "0712345678", now: NOW, deps: depsFor([school("a", { failInsert: true })]) })).status, 503);
});

test("studentCodes: only live, unused sign-in codes for THIS student; newest per number; hide is limited to the student", async () => {
  const m = makeMockPool([
    ["FROM parent_code_students pcs JOIN parent_login_codes c", () => [{ id: 3, parent_label: "Mary Otieno (Mother) · 07·· ··· 678", code_plain: "123456", sent_at: new Date(NOW - 2 * MIN) }]],
    ["UPDATE parent_code_students SET hidden_at", () => [{ id: 3 }]],
  ]);
  const list = await I.studentCodes(m.pool, 7, NOW);
  assert.deepStrictEqual(list, [{ id: 3, code: "123456", parent: "Mary Otieno (Mother) · 07·· ··· 678", expires_at: new Date(NOW + 8 * MIN).toISOString() }]);
  const q = m.log[0];
  assert.strictEqual(q.inputs.sid, 7);
  assert.strictEqual(+q.inputs.since, NOW - 10 * MIN);
  for (const bit of ["c.used_at IS NULL", "c.purpose IS NULL", "pcs.hidden_at IS NULL", "MAX(x.id)"]) assert.ok(q.sql.includes(bit), bit);
  assert.deepStrictEqual(await I.studentCodes(m.pool, "x", NOW), []);
  assert.strictEqual(await I.hideStudentCode(m.pool, 7, 3), true);
  assert.ok(m.log.at(-1).sql.includes("student_id = @sid"));
});

test("requestCode: an unknown number gets the same answer and nothing is stored; a school with the portal off is skipped", async () => {
  const a = school("a", { kids: [] }), b = school("b", { portal: false }), sms = [];
  const r = await I.requestCode({ phone: "0799 000 111", now: NOW, deps: depsFor([a, b], sms) });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.message, I.GENERIC);
  assert.strictEqual(sms.length, 0);
  assert.ok(!a.m.log.some((l) => l.matched === "INSERT INTO parent_login_codes"));
  assert.ok(!b.m.log.length, "portal off: the school is not even searched");
  const bad = await I.requestCode({ phone: "12", now: NOW, deps: depsFor([a]) });
  assert.strictEqual(bad.status, 400);
});

test("requestCode: 60 s between codes and 5 an hour (sign-in codes only: leave codes have their own limit)", async () => {
  const sms = [];
  const a = school("a", { last: new Date(NOW - 30000) });
  const soon = await I.requestCode({ phone: "0712345678", now: NOW, deps: depsFor([a], sms) });
  assert.strictEqual(soon.status, 429);
  assert.ok(a.m.log.find((l) => l.matched === "SELECT MAX(sent_at) AS last_at").sql.includes("purpose IS NULL"));
  const many = await I.requestCode({ phone: "0712345678", now: NOW, deps: depsFor([school("a", { last: new Date(NOW - 5 * MIN), hourN: 5 })], sms) });
  assert.strictEqual(many.status, 429);
  assert.strictEqual(sms.length, 0);
});

/* ---------- verify ---------- */
function verifySchool(tenant, row, { kids = [childRow()], claimed = true } = {}) {
  return { tenant, portal: true, m: makeMockPool([
    ["SELECT TOP 1 id, code_hash, sent_at, tries, used_at FROM parent_login_codes", () => (row ? [row] : [])],
    ["UPDATE parent_login_codes SET used_at", () => (claimed ? [{ id: row.id }] : [])],
    ["UPDATE parent_login_codes SET tries", () => []],
    ["FROM student_admission_details d JOIN Students s", () => kids],
    ["UPDATE parent_accounts SET last_seen_at = @t", () => [{ id: 31, name: "Mary Otieno" }]],
    ["FROM SchoolSettings", () => [{ schoolName: "Asumbi Girls", logoUrl: "/l.png" }]],
  ]) };
}
const codeRow = (o = {}) => ({ id: 5, code_hash: I.hashCode("712345678", "123456"), sent_at: new Date(NOW - 2 * MIN), tries: 0, used_at: null, ...o });

test("verifyCode: the right code gives a parent session per school, with the children; token is typ parent", async () => {
  const a = verifySchool("a", codeRow());
  const r = await I.verifyCode({ phone: "+254712345678", code: "123 456", now: NOW, deps: depsFor([a]) });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.sessions.length, 1);
  const s = r.body.sessions[0];
  assert.strictEqual(s.tenant, "a");
  assert.strictEqual(s.school.name, "Asumbi Girls");
  assert.strictEqual(s.parent.id, 31);
  assert.deepStrictEqual(s.children.map((c) => c.id), [7]);
  const d = I.verifyParentToken(s.token);
  assert.strictEqual(d.typ, "parent"); assert.strictEqual(d.pid, 31); assert.strictEqual(d.p9, "712345678"); assert.strictEqual(d.tenant, "a");
  assert.ok(d.exp - d.iat === 30 * 86400);
  assert.ok(a.m.log.some((l) => l.matched === "UPDATE parent_login_codes SET used_at"), "marked used");
});

test("verifyCode: wrong code counts a try; expired, locked, used and no code each say so", async () => {
  const w = verifySchool("a", codeRow());
  const wrong = await I.verifyCode({ phone: "0712345678", code: "000000", now: NOW, deps: depsFor([w]) });
  assert.strictEqual(wrong.status, 400);
  assert.ok(/not right/.test(wrong.body.message));
  assert.ok(w.m.log.some((l) => l.matched === "UPDATE parent_login_codes SET tries"));
  const exp = await I.verifyCode({ phone: "0712345678", code: "123456", now: NOW, deps: depsFor([verifySchool("a", codeRow({ sent_at: new Date(NOW - 11 * MIN) }))]) });
  assert.ok(/expired/.test(exp.body.message));
  const locked = await I.verifyCode({ phone: "0712345678", code: "123456", now: NOW, deps: depsFor([verifySchool("a", codeRow({ tries: 5 }))]) });
  assert.strictEqual(locked.status, 429);
  const used = await I.verifyCode({ phone: "0712345678", code: "123456", now: NOW, deps: depsFor([verifySchool("a", codeRow({ used_at: new Date(NOW - MIN) }))]) });
  assert.ok(/Ask for a code/.test(used.body.message));
  const race = await I.verifyCode({ phone: "0712345678", code: "123456", now: NOW, deps: depsFor([verifySchool("a", codeRow(), { claimed: false })]) });
  assert.ok(/already been used/.test(race.body.message), "only the request that claims the code wins");
  assert.strictEqual((await I.verifyCode({ phone: "0712345678", code: "12", now: NOW, deps: depsFor([w]) })).status, 400);
});

test("verifyParentToken refuses a staff or student login token", () => {
  assert.throws(() => I.verifyParentToken(jwt.sign({ id: 1, role: "admin", tenant: "a" }, process.env.JWT_SECRET)));
  assert.throws(() => I.verifyParentToken("nonsense"));
});

/* ---------- guards ---------- */
test("protect (staff/student routes) refuses a parent token", () => {
  const { protect } = require("../middleware/authMiddleware");
  const res = makeRes(); let nexted = false;
  protect({ headers: { authorization: `Bearer ${I.signParentToken({ pid: 1, p9: "712345678", tenant: "default" })}` }, originalUrl: "/api/students", method: "GET" }, res, () => { nexted = true; });
  assert.ok(!nexted);
  assert.strictEqual(res.statusCode, 401);
});

const guardPool = ({ acc = { id: 31, phone9: "712345678", name: "Mary", revoked_at: null, last_seen_at: new Date() }, kids = [childRow()] } = {}) => makeMockPool([
  ["FROM parent_accounts WHERE id = @id AND phone9 = @p", () => (acc ? [acc] : [])],
  ["FROM student_admission_details d JOIN Students s", () => kids],
]);
async function runGuard({ token, tenant = "a", pool, settings = { portal_on: true, messages_on: true } }) {
  const g = A.protectParent({ getSettings: async () => settings });
  const req = { headers: token ? { authorization: `Bearer ${token}` } : {}, tenant, pool: pool.pool, params: {} };
  const res = makeRes(); let nexted = false;
  await g(req, res, () => { nexted = true; });
  return { req, res, nexted };
}

test("protectParent: a valid token sets req.parent with the children, looked up again each time", async () => {
  const token = I.signParentToken({ pid: 31, p9: "712345678", tenant: "a" });
  const ok = await runGuard({ token, pool: guardPool() });
  assert.ok(ok.nexted);
  assert.strictEqual(ok.req.parent.id, 31);
  assert.deepStrictEqual(ok.req.parent.children.map((c) => c.id), [7]);
  // requireChild: own child ok, anyone else 404
  ok.req.params.sid = "7"; let n = false; A.requireChild(ok.req, makeRes(), () => { n = true; });
  assert.ok(n); assert.strictEqual(ok.req.child.id, 7);
  ok.req.params.sid = "8"; const r404 = makeRes(); n = false; A.requireChild(ok.req, r404, () => { n = true; });
  assert.ok(!n); assert.strictEqual(r404.statusCode, 404);
});

test("protectParent: no token, another school's token, a revoked sign-in, a removed number -> 401; portal off -> 403", async () => {
  const token = I.signParentToken({ pid: 31, p9: "712345678", tenant: "a" });
  assert.strictEqual((await runGuard({ pool: guardPool() })).res.statusCode, 401);
  assert.strictEqual((await runGuard({ token, tenant: "b", pool: guardPool() })).res.statusCode, 401);
  const staff = jwt.sign({ id: 1, role: "admin", tenant: "a" }, process.env.JWT_SECRET);
  assert.strictEqual((await runGuard({ token: staff, pool: guardPool() })).res.body.code, "PARENT_SIGNIN");
  const revoked = await runGuard({ token, pool: guardPool({ acc: { id: 31, phone9: "712345678", revoked_at: new Date(Date.now() + 60000) } }) });
  assert.strictEqual(revoked.res.statusCode, 401);
  assert.strictEqual((await runGuard({ token, pool: guardPool({ acc: null }) })).res.statusCode, 401);
  assert.strictEqual((await runGuard({ token, pool: guardPool({ kids: [] }) })).res.statusCode, 401);
  const off = await runGuard({ token, pool: guardPool(), settings: { portal_on: false } });
  assert.strictEqual(off.res.statusCode, 403);
  assert.strictEqual(off.res.body.code, "PARENT_PORTAL_OFF");
});

/* ---------- settings ---------- */
test("settings: defaults (portal and messages on, parent leave approval off, app first on); save validates", async () => {
  assert.deepStrictEqual({ ...S.DEFAULTS }, { portal_on: true, messages_on: true, leave_approval: false, app_first: true });
  const s = S.shape({ portal_on: false, messages_on: true, leave_approval: true, app_first: false, updated_by_name: "Head" });
  assert.strictEqual(s.portal_on, false); assert.strictEqual(s.leave_approval, true); assert.strictEqual(s.app_first, false);
  const m = makeMockPool([["UPDATE parent_settings", () => []], ["FROM parent_settings", () => [{ portal_on: 1, messages_on: 0, leave_approval: 1, app_first: 1 }]]]);
  const r = await S.saveParentSettings(m.pool, { portal_on: true, messages_on: false, leave_approval: true, app_first: true }, "Head");
  assert.strictEqual(r.status, 200);
  const up = m.log.find((l) => l.matched === "UPDATE parent_settings");
  assert.strictEqual(up.inputs.la, 1); assert.strictEqual(up.inputs.mo, 0); assert.strictEqual(up.inputs.by, "Head");
});

/* ---------- attendance, results, leave ---------- */
test("summariseAttendance: closed registers for the child's class count; late counts as there; open ones wait", () => {
  const sessions = [
    { id: 1, session_date: "2026-11-23", classes: "[\"Form 2 East\"]", closed_at: "2026-11-23T08:00:00Z" },
    { id: 2, session_date: "2026-11-24", classes: "[\"Form 2 East\"]", closes_at: new Date(NOW - HOUR) },
    { id: 3, session_date: "2026-11-25", classes: "[\"Form 2 East\"]", closes_at: new Date(NOW - HOUR) },
    { id: 4, session_date: "2026-11-26", classes: "[\"Form 3\"]", closed_at: "2026-11-26T08:00:00Z" },
    { id: 5, session_date: "2026-11-30", classes: "[\"Form 2 East\"]", closes_at: new Date(NOW + HOUR) },
  ];
  const s = P.summariseAttendance(sessions, [{ session_id: 1, status: "present" }, { session_id: 2, status: "late" }], "Form 2 East", NOW);
  assert.strictEqual(s.total, 3); assert.strictEqual(s.present, 1); assert.strictEqual(s.late, 1); assert.strictEqual(s.absent, 1);
  assert.strictEqual(s.rate, 67);
  assert.strictEqual(s.rows[0].session_id, 3);
  assert.strictEqual(P.summariseAttendance([], [], "X", NOW).rate, null);
});

test("groupMarks: one entry per exam, newest first, with percentages and the mean", () => {
  const ex = P.groupMarks([
    { subjectName: "Maths", score: 40, totalMarks: 50, assessmentId: 1, assessmentName: "CAT 1", createdAt: "2026-10-01" },
    { subjectName: "English", score: 30, percentage: 60, totalMarks: 50, assessmentId: 1, assessmentName: "CAT 1", createdAt: "2026-10-02" },
    { subjectName: "Maths", score: 70, percentage: 70, mainExamId: 9, mainExamName: "End Term 3", assessmentId: 5, createdAt: "2026-11-20" },
  ]);
  assert.strictEqual(ex.length, 2);
  assert.strictEqual(ex[0].name, "End Term 3");
  assert.strictEqual(ex[1].subjects[0].percentage, 80);
  assert.strictEqual(ex[1].mean, 70);
});

test("shapeLeave: countdown from exit time + duration; overdue; waiting for the parent; collector", () => {
  const out = P.shapeLeave({ id: 1, status: "approved", leave_type: "long", duration: 2880, exit_time: new Date(NOW - 3 * DAY), collected_by_name: "Mary", collected_by_relation: "Mother" }, NOW);
  assert.ok(out.out_now && out.overdue);
  assert.strictEqual(out.duration_text, "2 days");
  assert.strictEqual(out.collected_by, "Mary (Mother)");
  const back = P.shapeLeave({ id: 2, status: "approved", duration: 120, exit_time: new Date(NOW - HOUR), reentry_time: new Date(NOW - 10 * MIN) }, NOW);
  assert.ok(!back.out_now && !back.overdue);
  assert.ok(P.shapeLeave({ id: 3, status: "pending_parent", duration: 1440 }, NOW).needs_parent);
  assert.strictEqual(P.durationText(90), "1 h 30 min");
  assert.strictEqual(P.durationText(45), "45 minutes");
});

/* the SMS code row for leave 3, as stored */
const leaveCode = (o = {}) => ({ id: 60, code_hash: I.hashCode("712345678", "654321"), sent_at: new Date(Date.now() - 2 * MIN), tries: 0, used_at: null, ...o });
const LC = { p9: "712345678", code: "654321" };
const codeRules = (row = leaveCode()) => [
  ["FROM parent_login_codes WHERE phone9 = @p AND purpose = @pu", () => (row ? [row] : [])],
  ["UPDATE parent_login_codes SET used_at", () => [{ id: 60 }]],
  ["UPDATE parent_login_codes SET tries", () => []],
];

test("requestLeaveCode: SMS to the parent's own phone (never the child's account); hash only, purpose leave:<id>; limits", async () => {
  const sms = [];
  const deps = { sendSms: async (t, to, text) => { sms.push({ to, text }); return { sent: true }; }, notifyUsers: async () => {} };
  const m = makeMockPool([
    ["FROM leave_outs WHERE id = @id AND student_id = @sid AND status = 'pending_parent'", () => [{ id: 3, duration: 2880 }]],
    ["SELECT MAX(sent_at) AS last_at", () => [{ last_at: null, hour_n: 0 }]],
    ["INSERT INTO parent_login_codes", () => []],
    ["FROM SchoolSettings", () => [{ schoolName: "Asumbi Girls" }]],
  ]);
  const r = await P.requestLeaveCode(m.pool, { child: KID, leaveId: 3, p9: "712345678", now: NOW, rand: () => 654321, deps });
  assert.strictEqual(r.status, 200);
  assert.ok(r.body.message.includes("678") && !r.body.message.includes("345"));
  assert.strictEqual(sms.length, 1);
  assert.strictEqual(sms[0].to, "254712345678");
  assert.ok(sms[0].text.includes("654321") && sms[0].text.includes("Achieng") && sms[0].text.includes("2 days"));
  const ins = m.log.find((l) => l.matched === "INSERT INTO parent_login_codes");
  assert.strictEqual(ins.inputs.pu, "leave:3");
  assert.strictEqual(ins.inputs.h, I.hashCode("712345678", "654321"));
  assert.ok(!ins.sql.includes("code_plain"), "leave codes are never readable");
  const busy = makeMockPool([
    ["FROM leave_outs WHERE id = @id", () => [{ id: 3, duration: 2880 }]],
    ["SELECT MAX(sent_at) AS last_at", () => [{ last_at: new Date(NOW - 20000), hour_n: 1 }]],
  ]);
  assert.strictEqual((await P.requestLeaveCode(busy.pool, { child: KID, leaveId: 3, p9: "712345678", now: NOW, deps })).status, 429);
  assert.ok(busy.log[1].sql.includes("purpose LIKE N'leave:%'"));
  assert.strictEqual((await P.requestLeaveCode(makeMockPool([]).pool, { child: KID, leaveId: 3, p9: "712345678", now: NOW, deps })).status, 409);
  const failed = makeMockPool([
    ["FROM leave_outs WHERE id = @id", () => [{ id: 3, duration: 2880 }]], ["SELECT MAX(sent_at) AS last_at", () => [{}]],
    ["INSERT INTO parent_login_codes", () => []], ["FROM SchoolSettings", () => [{ schoolName: "X" }]],
  ]);
  assert.strictEqual((await P.requestLeaveCode(failed.pool, { child: KID, leaveId: 3, p9: "712345678", now: NOW, deps: { sendSms: async () => ({ sent: false }) } })).status, 503);
});

test("decideLeave: no SMS code, a wrong code or an old code = no decision (the child cannot approve their own leave)", async () => {
  const deps = { notifyUsers: async () => {} };
  const base = { child: KID, leaveId: 3, decision: "approve", deps };
  const none = makeMockPool([["UPDATE leave_outs SET status = @st", () => [{ id: 3 }]], ...codeRules()]);
  assert.strictEqual((await P.decideLeave(none.pool, { ...base, p9: "712345678" })).status, 400);
  assert.strictEqual((await P.decideLeave(none.pool, { ...base, code: "654321" })).status, 401);
  const wrong = await P.decideLeave(none.pool, { ...base, p9: "712345678", code: "111111" });
  assert.strictEqual(wrong.status, 400); assert.strictEqual(wrong.body.code, "LEAVE_CODE");
  assert.ok(none.log.some((l) => l.matched === "UPDATE parent_login_codes SET tries"));
  assert.ok(!none.log.some((l) => l.matched === "UPDATE leave_outs SET status = @st"), "nothing decided");
  const lookup = none.log.find((l) => l.matched.startsWith("FROM parent_login_codes WHERE phone9"));
  assert.strictEqual(lookup.inputs.pu, "leave:3");
  const old = makeMockPool(codeRules(leaveCode({ sent_at: new Date(Date.now() - 11 * MIN) })));
  assert.strictEqual((await P.decideLeave(old.pool, { ...base, ...LC })).status, 400);
  const used = makeMockPool(codeRules(leaveCode({ used_at: new Date() })));
  assert.strictEqual((await P.decideLeave(used.pool, { ...base, ...LC })).status, 400);
  const tired = makeMockPool(codeRules(leaveCode({ tries: 5 })));
  assert.strictEqual((await P.decideLeave(tired.pool, { ...base, ...LC })).status, 429);
});

test("decideLeave: decline needs a reason; approve moves it to the school and tells the admins and the child", async () => {
  const notes = [];
  const deps = { notifyUsers: async (pool, to, o) => notes.push({ to, o }), sendSms: async () => ({ sent: true }) };
  const noReason = await P.decideLeave(makeMockPool([]).pool, { child: KID, leaveId: 3, decision: "decline", note: "", deps, ...LC });
  assert.strictEqual(noReason.status, 400);
  const m = makeMockPool([
    ["UPDATE leave_outs SET status = @st", () => [{ id: 3, leave_type: "long", duration: 2880 }]],
    ["FROM Users WHERE ISNULL(isMaster, 0) = 0", () => [{ id: 1 }, { id: 2 }]],
    ...codeRules(),
  ]);
  const ok = await P.decideLeave(m.pool, { child: KID, leaveId: 3, decision: "approve", parentName: "Mary Otieno", deps, ...LC });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.body.status, "pending_admin");
  const up = m.log.find((l) => l.matched === "UPDATE leave_outs SET status = @st");
  assert.ok(up.sql.includes("status = 'pending_parent'") && up.sql.includes("student_id = @sid"));
  assert.strictEqual(up.inputs.sid, 7); assert.strictEqual(up.inputs.d, "approved");
  assert.strictEqual(notes[0].o.type, "leave_long_new");
  assert.strictEqual(notes[0].to.length, 2);
  assert.strictEqual(notes[1].to[0].source, "Students");
  const gone = await P.decideLeave(makeMockPool(codeRules()).pool, { child: KID, leaveId: 3, decision: "approve", deps, ...LC });
  assert.strictEqual(gone.status, 409);
});

test("decideLeave: a decline rejects at the parent stage with the reason", async () => {
  const m = makeMockPool([["UPDATE leave_outs SET status = @st", () => [{ id: 3, duration: 1440 }]], ...codeRules()]);
  const r = await P.decideLeave(m.pool, { child: KID, leaveId: 3, decision: "decline", note: "Exams next week", parentName: "Mary", deps: { notifyUsers: async () => {} }, ...LC });
  assert.strictEqual(r.body.status, "rejected");
  const up = m.log.find((l) => l.matched === "UPDATE leave_outs SET status = @st");
  assert.ok(up.sql.includes("reject_stage = N'parent'") && up.sql.includes("deny_reason = @note"));
  assert.strictEqual(up.inputs.note, "Exams next week");
});

test("parentGateForNewLeave / tellParentsOfNewLeave: waits only when the setting is on and a guardian phone exists; SMS to each", async () => {
  const pool = (settings, phones) => makeMockPool([
    ["FROM parent_settings", () => [settings]],
    ["SELECT guardian1_name, guardian1_phone, guardian2_phone", () => [{ guardian1_phone: phones[0] || null, guardian2_phone: phones[1] || null }]],
    ["FROM SchoolSettings", () => [{ schoolName: "Asumbi Girls" }]],
  ]).pool;
  assert.strictEqual((await P.parentGateForNewLeave(pool({ portal_on: 1, leave_approval: 0 }, ["0712345678"]), 7)).wait, false);
  assert.strictEqual((await P.parentGateForNewLeave(pool({ portal_on: 1, leave_approval: 1 }, []), 7)).wait, false);
  assert.strictEqual((await P.parentGateForNewLeave(pool({ portal_on: 0, leave_approval: 1 }, ["0712345678"]), 7)).wait, false);
  const g = await P.parentGateForNewLeave(pool({ portal_on: 1, leave_approval: 1 }, ["0712345678", "0722000111"]), 7);
  assert.ok(g.wait); assert.strictEqual(g.phones.length, 2);
  const sms = [];
  const n = await P.tellParentsOfNewLeave(pool({}, []), { tenant: "a", studentName: "Achieng Otieno", duration: 2880, reason: "Hospital visit", phones: g.phones, deps: { sendSms: async (t, to, text) => { sms.push(text); return { sent: true }; } } });
  assert.strictEqual(n, 2);
  assert.ok(sms[0].startsWith("Asumbi Girls: Achieng asked for long-stay leave (2 days)"));
  assert.ok(sms[0].includes("Approve or decline in the parent portal"));
});

/* ---------- messages ---------- */
const PARENT = { id: 31, name: "Mary Otieno", p9: "712345678", children: [KID], settings: { messages_on: true, app_first: true } };

test("startThread: to the class teacher (Teachers notified) or the office (admins); other children and switched-off messages refused", async () => {
  const notes = [];
  const deps = { notifyUsers: async (pool, to, o) => notes.push({ to, o }) };
  const mk = (teachers) => makeMockPool([
    ["INSERT INTO parent_threads", () => [{ id: 50, topic: "class_teacher", class_name: "Form 2 East" }]],
    ["FROM ClassTeachers WHERE UPPER", () => teachers],
    ["FROM Users WHERE ISNULL(isMaster, 0) = 0", () => [{ id: 1 }]],
  ]);
  const m = mk([{ teacherId: 12 }]);
  const r = await P.startThread(m.pool, PARENT, { student_id: 7, topic: "class_teacher", body: "Is Achieng doing her homework?" }, deps);
  assert.strictEqual(r.status, 201);
  assert.deepStrictEqual(notes[0].to, [{ id: 12, source: "Teachers" }]);
  assert.strictEqual(notes[0].o.link, "/teacher/parent-messages");
  assert.ok(m.log.some((l) => l.sql.includes("INSERT INTO parent_thread_messages") && l.inputs.b === "Is Achieng doing her homework?"));
  // no class teacher set: goes to the office
  notes.length = 0;
  await P.startThread(mk([]).pool, PARENT, { student_id: 7, topic: "class_teacher", body: "Hello" }, deps);
  assert.strictEqual(notes[0].to[0].source, "Users");
  assert.strictEqual((await P.startThread(mk([]).pool, PARENT, { student_id: 99, topic: "office", body: "Hello" }, deps)).status, 400);
  assert.strictEqual((await P.startThread(mk([]).pool, PARENT, { student_id: 7, topic: "x", body: "Hello" }, deps)).status, 400);
  assert.strictEqual((await P.startThread(mk([]).pool, { ...PARENT, settings: { messages_on: false } }, { student_id: 7, topic: "office", body: "Hello" }, deps)).status, 403);
});

test("staffScope: admins and sub-admins with Parents see all; teachers see their classes; others nothing", async () => {
  const m = makeMockPool([["FROM ClassTeachers WHERE CAST(teacherId", () => [{ className: "Form 2 East " }]]]);
  assert.deepStrictEqual(await P.staffScope(m.pool, { role: "admin" }), { all: true, classes: [] });
  assert.deepStrictEqual(await P.staffScope(m.pool, { role: "sub_admin", permissions: ["Parents"] }), { all: true, classes: [] });
  assert.strictEqual(await P.staffScope(m.pool, { role: "sub_admin", permissions: ["Fees"] }), null);
  assert.deepStrictEqual(await P.staffScope(m.pool, { role: "teacher", id: 12 }), { all: false, classes: ["FORM 2 EAST"] });
  assert.strictEqual(await P.staffScope(m.pool, { role: "student", id: 7 }), null);
  assert.strictEqual(await P.staffScope(m.pool, { role: "finance" }), null);
});

test("threadsForStaff: a teacher's list is limited to class-teacher messages of their classes", async () => {
  const m = makeMockPool([["FROM parent_threads t", () => []]]);
  await P.threadsForStaff(m.pool, { all: false, classes: ["FORM 2 EAST"] }, { status: "open" });
  assert.ok(m.log[0].sql.includes("t.topic = 'class_teacher' AND UPPER(LTRIM(RTRIM(t.class_name))) IN (@sc0)"));
  assert.strictEqual(m.log[0].inputs.sc0, "FORM 2 EAST");
  await P.threadsForStaff(m.pool, { all: false, classes: [] }, {});
  assert.ok(m.log[1].sql.includes("1 = 0"));
});

test("smsNeeded: app first -> SMS only if away 3+ days or never signed in; app first off -> always", () => {
  const on = { app_first: true };
  assert.strictEqual(P.smsNeeded(on, null, NOW), true);
  assert.strictEqual(P.smsNeeded(on, new Date(NOW - DAY), NOW), false);
  assert.strictEqual(P.smsNeeded(on, new Date(NOW - 4 * DAY), NOW), true);
  assert.strictEqual(P.smsNeeded({ app_first: false }, new Date(NOW - MIN), NOW), true);
});

test("replyAsStaff: stored, parent marked unread; SMS only to a parent away from the portal", async () => {
  const mk = (lastSeen) => makeMockPool([
    ["FROM parent_threads t", () => [{ id: 50, parent_id: 31, student_id: 7, student_name: "Achieng Otieno", topic: "office", status: "open" }]],
    ["UPDATE parent_threads SET staff_unread = 0", () => []],
    ["FROM parent_thread_messages WHERE thread_id", () => []],
    ["INSERT INTO parent_thread_messages", () => []],
    ["FROM parent_settings", () => [{ portal_on: 1, app_first: 1 }]],
    ["SELECT TOP 1 phone9, last_seen_at FROM parent_accounts", () => [{ phone9: "712345678", last_seen_at: lastSeen }]],
    ["FROM SchoolSettings", () => [{ schoolName: "Asumbi Girls" }]],
  ]);
  const sms = [];
  const deps = { sendSms: async (t, to, text) => { sms.push({ to, text }); return { sent: true }; } };
  const away = mk(new Date(NOW - 5 * DAY));
  const r = await P.replyAsStaff(away.pool, { scope: { all: true, classes: [] }, threadId: 50, body: { body: "She is doing well." }, actorName: "Mr Okoth", now: NOW, deps });
  assert.strictEqual(r.status, 201); assert.strictEqual(r.body.sms, true);
  assert.strictEqual(sms[0].to, "254712345678");
  assert.ok(sms[0].text.includes("Mr Okoth replied about Achieng"));
  assert.ok(away.log.some((l) => l.sql.includes("parent_unread = 1")));
  const here = mk(new Date(NOW - HOUR));
  const r2 = await P.replyAsStaff(here.pool, { scope: { all: true, classes: [] }, threadId: 50, body: { body: "OK" }, actorName: "Mr Okoth", now: NOW, deps });
  assert.strictEqual(r2.body.sms, false); assert.strictEqual(sms.length, 1);
  const empty = await P.replyAsStaff(here.pool, { scope: { all: true, classes: [] }, threadId: 50, body: { body: "" }, now: NOW, deps });
  assert.strictEqual(empty.status, 400);
});

/* ---------- notices ---------- */
test("notices: validation; SMS goes to current parents of the audience, skipping ones active in the portal", async () => {
  assert.ok(!P.validateNotice({ title: "x", body: "" }).ok);
  assert.ok(!P.validateNotice({ title: "Closing day", body: "Friday", audience: "class" }).ok);
  assert.strictEqual(P.validateNotice({ title: "Closing day", body: "Friday 4 Dec", audience: "class", class_name: "Form 2 East", sms: true }).value.class_name, "Form 2 East");
  const m = makeMockPool([
    ["INSERT INTO parent_notices", () => [{ id: 9 }]],
    ["FROM parent_settings", () => [{ portal_on: 1, app_first: 1 }]],
    ["SELECT s.status, d.guardian1_phone, d.guardian2_phone", () => [
      { status: "active", guardian1_phone: "0712345678", guardian2_phone: "0722000111" },
      { status: "active", guardian1_phone: "+254712345678", guardian2_phone: null },
      { status: "graduated", guardian1_phone: "0733000222" },
    ]],
    ["SELECT phone9, last_seen_at FROM parent_accounts", () => [{ phone9: "722000111", last_seen_at: new Date(NOW - HOUR) }]],
    ["FROM SchoolSettings", () => [{ schoolName: "Asumbi Girls" }]],
    ["UPDATE parent_notices SET sms_sent", () => []],
  ]);
  const sent = [];
  const r = await P.postNotice(m.pool, { body: { title: "Closing day", body: "School closes on Friday 4 Dec at noon.", audience: "class", class_name: "Form 2 East", sms: true }, actorName: "Principal", now: NOW, background: false, deps: { sendSms: async (t, to) => { sent.push(to); return { sent: true }; } } });
  assert.strictEqual(r.status, 201);
  assert.deepStrictEqual(sent, ["254712345678"], "one SMS per number; the active parent and the leaver skipped");
  const aud = m.log.find((l) => l.matched === "SELECT s.status, d.guardian1_phone, d.guardian2_phone");
  assert.strictEqual(aud.inputs.c, "FORM 2 EAST");
});

/* ---------- routers ---------- */
test("parent router: sign-in routes are public; everything else behind the parent guard", () => {
  const router = require("../routes/parentPortal")({ guard: (req, res, next) => next() });
  const routes = router.stack.filter((l) => l.route).map((l) => `${Object.keys(l.route.methods)[0]} ${l.route.path} ${l.route.stack.length}`);
  assert.ok(routes.includes("post /auth/request-code 1"));
  assert.ok(routes.includes("post /auth/verify 1"));
  for (const p of ["get /me", "get /notices", "get /messages", "post /messages"]) assert.ok(routes.some((r) => r.startsWith(`${p} `) && Number(r.split(" ")[2]) >= 2), p);
  for (const p of ["/children/:sid/results", "/children/:sid/attendance", "/children/:sid/leave", "/children/:sid/exams"]) {
    const l = router.stack.find((x) => x.route && x.route.path === p);
    assert.ok(l && l.route.stack.length >= 3, p);
  }
});

test("parent router: /me returns the children and the sections switched on", async () => {
  const router = require("../routes/parentPortal")({ guard: (req, res, next) => next(), moduleOn: async (req, key) => key !== "boarding" });
  const layer = router.stack.find((l) => l.route && l.route.path === "/me");
  const h = layer.route.stack[layer.route.stack.length - 1].handle;
  const m = makeMockPool([["FROM SchoolSettings", () => [{ schoolName: "Asumbi Girls" }]], ["FROM parent_notices", () => []], ["COUNT(*) AS n FROM parent_threads", () => [{ n: 2 }]]]);
  const res = makeRes();
  await h({ pool: m.pool, tenant: "a", parent: { ...PARENT, tenant: "a", settings: { messages_on: true, leave_approval: false } } }, res);
  assert.strictEqual(res.body.school.name, "Asumbi Girls");
  assert.strictEqual(res.body.parent.phone, "0712 345 678");
  assert.strictEqual(res.body.children[0].id, 7);
  assert.strictEqual(res.body.sections.leave, false);
  assert.strictEqual(res.body.sections.fees, true);
  assert.strictEqual(res.body.unread.messages, 2);
});

test("parent results: the fee lock applies like the student's own results page", () => {
  const src = read("routes/parentPortal.js");
  const i = src.indexOf('"/children/:sid/results"');
  assert.ok(i > 0 && src.slice(i, i + 500).includes('feature: "results"') && src.slice(i, i + 500).includes("status: 402"));
  const j = src.indexOf('"/children/:sid/report-link"');
  assert.ok(src.slice(j, j + 900).includes("checkDownload") && src.slice(j, j + 900).includes("signReportLink"));
});

test("staff router: settings changes for admins only; notices and stats for the office", () => {
  const router = require("../routes/parentOffice")();
  const find = (method, p) => router.stack.find((l) => l.route && l.route.path === p && l.route.methods[method]);
  assert.strictEqual(find("put", "/settings").route.stack.length, 3);
  assert.strictEqual(find("post", "/notices").route.stack.length, 3);
  assert.strictEqual(find("get", "/stats").route.stack.length, 3);
  assert.strictEqual(find("post", "/threads/:id/reply").route.stack.length, 2);
});

test("fees: parent routes in /api/student-fees use the parent guard and the child from the token", () => {
  const src = read("routes/studentFees.js");
  for (const p of ['"/parent/:sid"', '"/parent/:sid/pay/mpesa"', '"/parent/:sid/statement.pdf"', '"/parent/:sid/payments/:id/receipt.pdf"', '"/parent/:sid/intents/:id"']) {
    const i = src.indexOf(p);
    assert.ok(i > 0, p);
    assert.ok(src.slice(i, i + 160).includes("...parentGuards"), p);
  }
  assert.ok(src.includes("p.student_id !== req.child.id"));
});

/* ---------- wiring ---------- */
test("wiring: mounts, socket guard, page key, leave routes", () => {
  const server = read("server.js");
  assert.ok(server.includes('app.use("/api/parent", require("./routes/parentPortal")())'));
  assert.ok(server.includes('app.use("/api/parent-office", protect, require("./routes/parentOffice")())'));
  assert.ok(server.includes('if (decoded?.typ === "parent") return;'), "parent tokens get no school realtime room");
  assert.ok(require("../utils/pages").PAGE_KEYS.includes("Parents"));
  assert.ok(read("middleware/authMiddleware.js").includes('decoded?.typ === "parent"'));
  const lo = read("routes/leaveOutRoutes.js");
  assert.ok(lo.includes('type === "long" ? (parentGate.wait ? "pending_parent" : "pending_admin")'));
  assert.ok(lo.includes('long: { pending_parent: ["admin", "module_admin"], pending_admin: ["admin", "module_admin"] }'));
  assert.ok(lo.includes('"pending", "pending_parent", "pending_subadmin2"'));
  const router = require("../routes/leaveOutRoutes")(Promise.resolve({}), require("mssql"));
  const sk = router.stack.find((l) => l.route && l.route.path === "/:id/skip-parent");
  assert.ok(sk && sk.route.methods.post && sk.route.stack.length === 2);
});

test("schema: the parent tables, the unique phone index and the leave columns", () => {
  const src = read("utils/ensureSchema.js");
  for (const t of ["parent_settings", "parent_accounts", "parent_login_codes", "parent_notices", "parent_threads", "parent_thread_messages"]) {
    assert.ok(new RegExp(`name='${t}'[\\s\\S]{0,80}CREATE TABLE ${t} \\(`).test(src), t);
  }
  assert.ok(src.includes("CREATE UNIQUE INDEX UX_parent_accounts_phone9 ON parent_accounts (phone9)"));
  for (const c of ["parent_decision", "parent_decided_at", "parent_decision_by", "parent_note"]) assert.ok(src.includes(`["${c}", `), c);
  assert.ok(!/dbo\.parent_/.test(src));
  // every column the services write exists in the tables
  for (const c of ["app_first", "notices_seen_at", "revoked_at", "code_hash", "used_at", "sms_sent", "deleted_at", "staff_unread", "parent_unread", "sender_name"]) assert.ok(src.includes(`${c} `), c);
});

test("update 90b: routes — leave SMS code, decision carries the code, student-only code list; schema for in-app codes", async () => {
  const router = require("../routes/parentPortal")({ guard: (req, res, next) => next(), studentGuard: [(req, res, next) => { req.user = { id: 7, role: "student" }; next(); }] });
  const route = (p, m) => router.stack.find((l) => l.route && l.route.path === p && l.route.methods[m]);
  assert.ok(route("/children/:sid/leave/:leaveId/code", "post"));
  assert.ok(route("/children/:sid/leave/:leaveId/decision", "post"));
  assert.ok(route("/student-codes", "get") && route("/student-codes/:id/hide", "post"));
  const src = read("routes/parentPortal.js");
  assert.ok(src.includes("code: req.body && req.body.code, p9: req.parent.p9"));
  assert.ok(src.includes('String(req.user && req.user.role).toLowerCase() === "student"'), "only students read codes");
  const s = read("utils/ensureSchema.js");
  assert.ok(/name='parent_code_students'[\s\S]{0,80}CREATE TABLE parent_code_students \(/.test(s));
  for (const c of ["purpose NVARCHAR(40) NULL", "code_plain NVARCHAR(6) NULL", "parent_label ", "hidden_at "]) assert.ok(s.includes(c), c);
  // the readable copy is cleared the moment the code is used
  assert.ok(read("services/parents/identity.js").includes("SET used_at = @t, code_plain = NULL"));
});

test("update 90b: every place that collects guardian phones includes guardian 3", () => {
  for (const f of ["services/parents/identity.js", "services/parents/portal.js", "services/leaveOut/overstay.js", "services/leaveOut/outside.js",
    "services/studentFees/notify.js", "services/welfare/contacts.js", "services/feeStructures/repo.js", "services/feeStructures/service.js"]) {
    assert.ok(read(f).includes("guardian3_phone"), f);
  }
  assert.ok(read("services/gate/pickup.js").includes("guardian3_id_no"));
});
