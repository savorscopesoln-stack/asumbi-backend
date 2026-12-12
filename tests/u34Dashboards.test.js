/* Update 34 — dashboards with charts (Student / Teacher / Admin), the new notification helpers,
   the prof-docs notices and stand-alone lesson plans.
   Mocked pool only: SQL syntax is NOT verified on a real SQL Server. */
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool } = require("./helpers/mockPool");
suite("u34Dashboards.test.js");
const D = require("../utils/dashboardStats");
const createRouter = require("../routes/dashboards");
const N = require("../utils/notify");

const NOW = new Date("2026-11-30T09:00:00Z"); // Monday, 12:00 EAT
const mkRes = () => { const r = { statusCode: 200, body: undefined, headers: {} }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.set = (k, v) => { r.headers[k] = v; return r; }; return r; };
const router = createRouter({ protect: (req, res, next) => next(), feesCleared: async (a) => (a.studentId === 99 ? { message: "Clear fees first." } : null), now: () => NOW });
const handler = (path) => { const l = router.stack.find((x) => x.route && x.route.path === path); return l.route.stack[l.route.stack.length - 1].handle; };
const call = async (path, user, pool) => { const res = mkRes(); await handler(path)({ user, pool, tenant: "t1", query: {} }, res); return res; };

/* ---------------- pure helpers ---------------- */
test("stats: bands, weeks, days and months in EAT", () => {
  assert.deepStrictEqual(D.bandCounts([10, 39.9, 40, 55, 69.99, 70, 80, 100, "x"]).map((b) => b.count), [2, 1, 1, 1, 1, 2]);
  assert.strictEqual(D.weekStart("2026-12-03"), "2026-11-30");
  assert.strictEqual(D.eatDate(new Date("2026-11-30T22:30:00Z")), "2026-12-01");
  assert.deepStrictEqual(D.lastDays(3, NOW), ["2026-11-28", "2026-11-29", "2026-11-30"]);
  assert.deepStrictEqual(D.lastMonths(3, NOW), ["2026-09", "2026-10", "2026-11"]);
  assert.deepStrictEqual(D.dailySeries([{ day: "2026-11-29", amount: "1500.5" }, { day: "2026-11-29", amount: 500 }], ["2026-11-29", "2026-11-30"]), [{ date: "2026-11-29", amount: 2000.5 }, { date: "2026-11-30", amount: 0 }]);
});

test("stats: a student's attendance counts absences only for closed sessions of their class", () => {
  const S = [
    { id: 1, session_date: "2026-11-23", classes: '["Form 2 East"]', closes_at: "2026-11-23T06:00:00Z", closed_at: null },
    { id: 2, session_date: "2026-11-24", classes: '["*"]', closes_at: "2026-11-24T06:00:00Z", closed_at: null },
    { id: 3, session_date: "2026-11-25", classes: '["Form 3 West"]', closes_at: "2026-11-25T06:00:00Z", closed_at: null }, // not my class
    { id: 4, session_date: "2026-11-30", classes: '["form 2 east"]', closes_at: "2026-11-30T12:00:00Z", closed_at: null }, // still open
    { id: 5, session_date: "2026-11-26", classes: '["Form 2 East"]', closes_at: "2026-11-26T06:00:00Z", closed_at: null }, // missed
  ];
  const a = D.studentAttendance(S, [{ session_id: 1, status: "present" }, { session_id: 2, status: "late" }], "Form 2 East", NOW);
  assert.deepStrictEqual([a.present, a.late, a.absent, a.excused], [1, 1, 1, 0]);
  assert.strictEqual(a.rate, 66.7);
  assert.strictEqual(a.weekly.length, 1);
  assert.strictEqual(a.weekly[0].week, "2026-11-23");
});

test("stats: group attendance per day uses class sizes and the teacher's classes only", () => {
  const sizes = new Map([["FORM 2 EAST", 40], ["FORM 3 WEST", 30]]);
  const S = [{ id: 1, session_date: "2026-11-30", classes: '["*"]', closes_at: "2026-11-30T06:00:00Z" }];
  const C = [...Array(30)].map(() => ({ session_id: 1, status: "present", studentClass: "Form 2 East" })).concat([{ session_id: 1, status: "late", studentClass: "Form 3 West" }]);
  const all = D.groupAttendanceByDay(S, C, sizes, ["2026-11-30"], { now: NOW });
  assert.deepStrictEqual([all[0].expected, all[0].present, all[0].late, all[0].rate], [70, 30, 1, 44.3]);
  const mine = D.groupAttendanceByDay(S, C, sizes, ["2026-11-30"], { onlyClasses: new Set(["FORM 2 EAST"]), now: NOW });
  assert.deepStrictEqual([mine[0].expected, mine[0].rate], [40, 75]);
});

test("stats: subjects sorted by code with the latest change, activity newest first, page rule", () => {
  const s = D.subjectSummary([
    { subjectName: "English", code: "101", percentage: 60, at: "2026-10-01" }, { subjectName: "English", code: "101", percentage: 72, at: "2026-11-01" },
    { subjectName: "Mathematics", code: "121", percentage: 48, at: "2026-11-01" },
  ]);
  assert.deepStrictEqual(s.map((x) => [x.subject, x.avg, x.last, x.change]), [["English", 66, 72, 12], ["Mathematics", 48, 48, null]]);
  const f = D.mergeActivity([[{ at: "2026-11-01", t: 1 }], [{ at: "2026-11-03", t: 2 }, { at: null }]]);
  assert.deepStrictEqual(f.map((x) => x.t), [2, 1]);
  assert.strictEqual(D.hasPage({ role: "admin" }, "Fees"), true);
  assert.strictEqual(D.hasPage({ role: "sub_admin", permissions: ["Fees"] }, "Fees"), true);
  assert.strictEqual(D.hasPage({ role: "sub_admin", permissions: ["Meals"] }, "Fees"), false);
  assert.strictEqual(D.hasPage({ role: "teacher" }, "Fees"), false);
});

/* ---------------- routes ---------------- */
test("student dashboard: trend vs class average, subjects, attendance, fees; roles enforced", async () => {
  const { pool } = makeMockPool([
    ["SELECT TOP 1 id, name, studentClass FROM Students", () => [{ id: 7, name: "Achieng Otieno", studentClass: "Form 2 East" }]],
    ["FROM Marks m JOIN Subjects s ON s.id = m.subjectId LEFT JOIN Assessments a", () => [
      { assessmentId: 1, percentage: 50, at: "2026-09-10", subjectName: "English", subjectCode: "101", assessmentName: "CAT 1", term: 3, year: 2026, startDate: "2026-09-10" },
      { assessmentId: 1, percentage: 70, at: "2026-09-10", subjectName: "Mathematics", subjectCode: "121", assessmentName: "CAT 1", term: 3, year: 2026, startDate: "2026-09-10" },
      { assessmentId: 2, percentage: 80, at: "2026-11-10", subjectName: "English", subjectCode: "101", assessmentName: "End term", term: 3, year: 2026, startDate: "2026-11-10" },
    ]],
    ["AVG(CAST(m.percentage AS FLOAT)) AS avg FROM Marks m JOIN Students st", (i) => { assert.strictEqual(i.c, "FORM 2 EAST"); return [{ assessmentId: 1, avg: 55 }, { assessmentId: 2, avg: 61.25 }]; }],
    ["FROM att_sessions WHERE session_date", () => [{ id: 1, session_date: "2026-11-23", classes: '["*"]', closes_at: "2026-11-23T06:00:00Z" }, { id: 2, session_date: "2026-11-24", classes: '["Form 2 East"]', closes_at: "2026-11-24T06:00:00Z" }]],
    ["SELECT c.session_id, c.status FROM att_checkins c", () => [{ session_id: 1, status: "present" }]],
    ["FROM fee_charges WHERE student_id = @s", () => [{ charged: 30000, paid: 18000 }]],
    ["CONVERT(char(7), paid_at, 126) AS month", () => [{ month: "2026-11", amount: 8000 }]],
    ["FROM e_assessment_submissions WHERE student_id = @s", () => [{ status: "released", n: 3 }, { status: "submitted", n: 1 }]],
  ]);
  const res = await call("/student", { id: 7, role: "student" }, pool);
  assert.strictEqual(res.statusCode, 200);
  const b = res.body;
  assert.deepStrictEqual(b.marks.trend.map((x) => [x.name, x.avg, x.classAvg]), [["CAT 1", 60, 55], ["End term", 80, 61.3]]);
  assert.strictEqual(b.marks.change, 20);
  assert.strictEqual(b.marks.best.subject, "Mathematics"); // 70 vs English (50 + 80) / 2 = 65
  assert.strictEqual(b.marks.weakest.subject, "English");
  assert.deepStrictEqual([b.attendance.present, b.attendance.absent, b.attendance.rate], [1, 1, 50]);
  assert.deepStrictEqual([b.fees.balance, b.fees.percentPaid, b.fees.months.length, b.fees.months[5].amount], [12000, 60, 6, 8000]);
  assert.deepStrictEqual(b.exams, { done: 4, released: 3, awaiting: 1 });
  assert.strictEqual((await call("/student", { id: 3, role: "teacher" }, pool)).statusCode, 403);
});

test("student dashboard: results paused by a fee lock hide marks but keep the rest; missing tables -> null", async () => {
  const { pool } = makeMockPool([["SELECT TOP 1 id, name, studentClass FROM Students", () => [{ id: 99, name: "B", studentClass: "Form 1" }]]]);
  const throwing = { request: () => { const r = pool.request(); const q = r.query; r.query = async (t) => { if (/att_|fee_|e_assessment_submissions/.test(t)) throw new Error("Invalid object name 'dbo.att_sessions'."); return q(t); }; return r; } };
  const res = await call("/student", { id: 99, role: "student" }, throwing);
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(res.body.marks, { locked: true, message: "Clear fees first." });
  assert.strictEqual(res.body.attendance, null);
  assert.strictEqual(res.body.fees, null);
});

test("teacher dashboard: classes with averages, trend, learners to support and to-do counts", async () => {
  const { pool } = makeMockPool([
    ["SELECT ts.subject_id, s.name AS subject, s.code, ts.class_id", () => [{ subject_id: 3, subject: "Mathematics", code: "121", class_id: 7, className: "Form 2 East" }]],
    ["COUNT(*) AS n FROM Students WHERE LOWER(ISNULL(status, 'active')) = 'active' GROUP BY", () => [{ k: "FORM 2 EAST", n: 42 }]],
    ["COUNT(DISTINCT m.assessmentId) AS assessments", () => [{ subject_id: 3, class_id: 7, avg: 56.44, n: 84, assessments: 2 }]],
    ["SELECT TOP 10 a.id, a.name", () => [{ id: 9, name: "End term", term: 3, year: 2026, at: "2026-11-10", avg: 58, n: 42 }, { id: 8, name: "CAT 1", term: 3, year: 2026, at: "2026-09-10", avg: 54.9, n: 42 }]],
    ["SELECT TOP 5000 m.percentage", () => [{ percentage: 35 }, { percentage: 75 }]],
    ["SELECT st.id, st.name, st.studentClass", () => [{ id: 1, name: "A", studentClass: "Form 2 East", avg: 81, n: 2 }, { id: 2, name: "B", studentClass: "Form 2 East", avg: 31, n: 2 }, { id: 3, name: "C", studentClass: "Form 2 East", avg: 49, n: 2 }]],
    ["FROM e_assessments WHERE teacher_id = @t", () => [{ status: "approved", n: 4 }, { status: "draft", n: 1 }]],
    ["WHERE ea.teacher_id = @t AND s.status = 'submitted'", () => [{ n: 17 }]],
    ["FROM prof_docs WHERE teacher_id = @t", () => [{ kind: "scheme", status: "approved", n: 1 }, { kind: "lesson_plan", status: "returned", n: 2 }]],
  ]);
  const res = await call("/teacher", { id: 11, role: "teacher" }, pool);
  assert.strictEqual(res.statusCode, 200);
  const b = res.body;
  assert.deepStrictEqual(b.classes, [{ subjectId: 3, subject: "Mathematics", code: "121", classId: 7, className: "Form 2 East", students: 42, avg: 56.4, marks: 84, assessments: 2 }]);
  assert.deepStrictEqual(b.trend.map((x) => x.name), ["CAT 1", "End term"]);
  assert.deepStrictEqual(b.learners.support.map((x) => x.name), ["B", "C"]);
  assert.strictEqual(b.learners.top[0].name, "A");
  assert.strictEqual(b.todo.toMark, 17);
  assert.strictEqual(b.todo.docsReturned, 2);
  assert.strictEqual(b.todo.docs.lesson_plan.returned, 2);
  assert.strictEqual(b.attendance, null); // no register in use
  assert.strictEqual((await call("/teacher", { id: 7, role: "student" }, pool)).statusCode, 403);
});

test("admin dashboard: blocks follow page access; approvals and activity merged", async () => {
  const { pool } = makeMockPool([
    ["MAX(LTRIM(RTRIM(studentClass))) AS name, COUNT(*) AS n FROM Students", () => [{ k: "FORM 1", name: "Form 1", n: 40 }, { k: "FORM 2", name: "Form 2", n: 38 }]],
    ["ISNULL(gender, '')))) AS g", () => [{ g: "male", n: 41 }, { g: "f", n: 37 }]],
    ["SELECT LOWER(ISNULL(status, 'active')) AS s", () => [{ s: "active", n: 78 }, { s: "graduated", n: 120 }]],
    ["FROM fee_charges WHERE status = N'active') AS charged", () => [{ charged: 1000000, paid: 640000, unmatched: 2 }]],
    ["CONVERT(char(10), DATEADD(hour, 3, paid_at), 126) AS day", () => [{ day: "2026-11-30", amount: 25000 }]],
    ["LOWER(channel) AS channel", () => [{ channel: "mpesa", amount: 500000 }, { channel: "bank", amount: 140000 }]],
    ["FROM leave_outs WHERE status = 'pending'", () => [{ n: 3 }]],
    ["FROM student_profile_change_requests WHERE status = 'pending'", () => [{ n: 1 }]],
    ["FROM fee_payments WHERE status = N'unmatched'", () => [{ n: 2 }]],
    ["SELECT TOP 6 p.amount, p.paid_at AS at", () => [{ amount: 25000, at: "2026-11-30T07:00:00Z", channel: "mpesa", name: "Achieng" }]],
    ["SELECT TOP 6 l.status, l.createdAt AS at", () => [{ status: "pending", at: "2026-11-30T08:00:00Z", leave_type: "short_stay", name: "Brian" }]],
  ]);
  const admin = await call("/admin", { id: 1, role: "admin" }, pool);
  assert.strictEqual(admin.statusCode, 200);
  const b = admin.body;
  assert.deepStrictEqual(b.people.gender, { male: 41, female: 37, other: 0 });
  assert.deepStrictEqual(b.people.byClass.map((x) => x.className), ["Form 1", "Form 2"]);
  assert.deepStrictEqual([b.fees.rate, b.fees.balance, b.fees.daily.length, b.fees.daily[29].amount, b.fees.last30], [64, 360000, 30, 25000, 25000]);
  assert.ok(b.approvals.some((a) => a.label === "Leave requests" && a.count === 3));
  assert.strictEqual(b.activity[0].kind, "leave");
  assert.strictEqual(b.activity[1].kind, "payment");
  // a bursar (Fees only) sees fees but not people, leave or profile changes
  const bursar = await call("/admin", { id: 5, role: "sub_admin", permissions: ["Fees"] }, pool);
  assert.strictEqual(bursar.body.people, null);
  assert.ok(bursar.body.fees);
  assert.deepStrictEqual(bursar.body.approvals.map((a) => a.label), ["Unmatched payments"]);
  assert.ok(bursar.body.activity.every((a) => a.kind === "payment"));
  assert.strictEqual((await call("/admin", { id: 11, role: "teacher" }, pool)).statusCode, 403);
  assert.strictEqual((await call("/admin", { id: 7, role: "student" }, pool)).statusCode, 403);
});

test("admin dashboard (update 69): recent payments with every status and pending M-Pesa prompts", async () => {
  const { pool } = makeMockPool([
    ["SELECT TOP 10 p.id, p.amount, p.paid_at AS at", () => [
      { id: 4, amount: "2500.00", at: "2026-11-30T07:00:00Z", channel: "MPESA", status: "confirmed", ref: "QK12AB", name: "Achieng" },
      { id: 3, amount: 900, at: "2026-11-29T07:00:00Z", channel: "mpesa", status: "unmatched", ref: "QK11ZZ", name: null },
    ]],
    ["SELECT TOP 6 i.id, i.amount, i.created_at AS at", () => [{ id: 9, amount: 1200, at: "2026-11-30T08:30:00Z", channel: "mpesa", status: "pending", name: "Brian" }]],
    ["FROM e_assessments WHERE LOWER(ISNULL(active_status, '')) = 'active') AS live", () => [{ live: 2, week: 40, toMark: 7 }]],
  ]);
  const b = (await call("/admin", { id: 1, role: "admin" }, pool)).body;
  assert.deepStrictEqual(b.payments.map((p) => [p.status, p.amount, p.channel]), [["pending", 1200, "mpesa"], ["paid", 2500, "mpesa"], ["unmatched", 900, "mpesa"]]);
  assert.strictEqual(b.payments[1].ref, "QK12AB");
  assert.strictEqual(b.exams.toMark, 7);
  const clerk = (await call("/admin", { id: 6, role: "sub_admin", permissions: ["Meals"] }, pool)).body;
  assert.strictEqual(clerk.payments, null);
});

/* ---------------- notify helpers ---------------- */
test("notify: office recipients follow page access; classes and teachers in one insert", async () => {
  const { pool, log } = makeMockPool([
    ["SELECT id, role, permissions FROM Users", () => [
      { id: 1, role: "admin", permissions: null }, { id: 5, role: "sub_admin", permissions: '["Profile Change Requests"]' }, { id: 6, role: "sub_admin", permissions: '["Fees"]' },
    ]],
    ["SELECT id FROM Students WHERE", (i) => { assert.deepStrictEqual([i.c0, i.c1], ["FORM 2 EAST", "FORM 3"]); return [{ id: 7 }, { id: 8 }]; }],
    ["SELECT id FROM Teachers", () => [{ id: 11 }]],
  ]);
  assert.deepStrictEqual(await N.officeRecipients(pool, "Profile Change Requests"), [{ id: 1, source: "Users" }, { id: 5, source: "Users" }]);
  assert.deepStrictEqual(await N.officeRecipients(pool), [{ id: 1, source: "Users" }]);
  await N.notifyClasses(pool, [" Form 2 East", "Form 3"], { title: "T", message: "M" });
  await N.notifyAllTeachers(pool, { title: "T", message: "M" });
  const inserts = log.filter((l) => /INSERT INTO Notifications/.test(l.sql));
  assert.strictEqual(inserts.length, 2);
  assert.deepStrictEqual([inserts[0].inputs.recipientId0, inserts[0].inputs.recipientSource1, inserts[1].inputs.recipientSource0], [7, "Students", "Teachers"]);
  // never throws on a broken pool
  assert.deepStrictEqual(await N.officeRecipients({ request() { throw new Error("down"); } }, "Fees"), []);
});
