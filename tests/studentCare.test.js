/* Update 91: student care — discipline, counselling, sick bay.
   Decisions from the school owner: incidents by the Discipline office + class teachers (own class only);
   counselling notes ONLY for the principal and accounts with the "Counselling" page; parents see only what is
   shared (suspension, expulsion, sent home and hospital always); the sick bay is a "Sick bay" page account. */
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool } = require("./helpers/mockPool");
suite("studentCare.test.js");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const A = require("../services/care/access");
const C = require("../services/care/common");
const D = require("../services/care/discipline");
const N = require("../services/care/counselling");
const S = require("../services/care/sickbay");
const G = require("../services/care/gateCheck");

const NOW = Date.UTC(2026, 10, 30, 9, 0); // Mon 30 Nov 2026, 12:00 Nairobi
const admin = { id: 1, role: "admin" };
const office = { id: 2, role: "sub_admin", permissions: ["Discipline"] };
const nurse = { id: 3, role: "sub_admin_2", permissions: ["Sick bay"] };
const counsellor = { id: 4, role: "sub_admin", permissions: ["Counselling"] };
const modAdmin = { id: 5, role: "module_admin", permissions: ["Students"] };
const teacher = { id: 77, role: "teacher" };

function fakeDeps() {
  const calls = { users: [], office: [], sms: [] };
  return {
    calls,
    deps: {
      notifyUsers: async (pool, to, opts) => { calls.users.push({ to, opts }); },
      notifyOffice: async (pool, page, opts) => { calls.office.push({ page, opts }); },
      sendSms: async (tenant, to, text) => { calls.sms.push({ to, text }); return { sent: true }; },
      guardians: async () => ({ phones: ["0712345678", "0722000111"] }),
      school: async () => ({ name: "Kisumu Boys", phone: "0700111222" }),
    },
  };
}
const student = (over = {}) => ({ id: 9, name: "Brian Otieno", admissionNo: "ADM-9", studentClass: "Form 2 East", status: "active", ...over });

/* ---------- access ---------- */
test("access: counselling only for the principal and the Counselling page (not module admins, the discipline office or teachers)", () => {
  assert.strictEqual(A.canCounsel(admin), true);
  assert.strictEqual(A.canCounsel(counsellor), true);
  assert.strictEqual(A.canCounsel(office), false);
  assert.strictEqual(A.canCounsel(modAdmin), false);
  assert.strictEqual(A.canCounsel(teacher), false);
  assert.strictEqual(A.canCounsel({ id: 6, role: "module_admin", permissions: ["Counselling"] }), true);
  assert.strictEqual(A.canSickBay(nurse), true);
  assert.strictEqual(A.canSickBay(office), false);
});

test("access: discipline scope — office with the page sees all; a class teacher only their classes; other teachers nothing", async () => {
  const { pool } = makeMockPool([["FROM ClassTeachers", (i) => (i.t === "77" ? [{ className: " form 2 east " }] : [])]]);
  assert.deepStrictEqual(await A.disciplineScope(pool, office), { office: true, classes: [] });
  assert.deepStrictEqual(await A.disciplineScope(pool, admin), { office: true, classes: [] });
  assert.deepStrictEqual(await A.disciplineScope(pool, teacher), { office: false, classes: ["FORM 2 EAST"], invigilator: false, me: 77 });
  assert.strictEqual(await A.disciplineScope(pool, { id: 78, role: "teacher" }), null);
  assert.strictEqual(await A.disciplineScope(pool, nurse), null);
  const scope = await A.disciplineScope(pool, teacher);
  assert.strictEqual(A.scopeCovers(scope, "Form 2 East"), true);
  assert.strictEqual(A.scopeCovers(scope, "Form 3 West"), false);
  const me = await A.whatCanISee(pool, teacher);
  assert.deepStrictEqual(me, { discipline: "class", classes: ["FORM 2 EAST"], invigilator: false, counselling: false, sickbay: false, todOffice: false, tod: false });
});

/* ---------- update 92: invigilators ---------- */
const examTT = (over = {}) => ({
  published: true,
  sessions: [{ id: "s1", date: "2026-12-01", start: "08:00", end: "10:00" }, { id: "s2", date: "2026-12-04", start: "08:00", end: "10:00" }],
  slots: [{ sessionId: "s1", papers: [], rooms: [{ venueId: "hall", papers: [], invigilators: ["78"] }] }],
  ...over,
});

test("invigilators: a duty in the published exam timetable counts from the day before the first sitting to 3 days after the last", () => {
  assert.strictEqual(A.onExamDuty(examTT(), "78", "2026-11-30"), true, "the day before");
  assert.strictEqual(A.onExamDuty(examTT(), 78, "2026-12-07"), true, "3 days after the last sitting");
  assert.strictEqual(A.onExamDuty(examTT(), "78", "2026-11-29"), false, "too early");
  assert.strictEqual(A.onExamDuty(examTT(), "78", "2026-12-08"), false, "exams over");
  assert.strictEqual(A.onExamDuty(examTT(), "79", "2026-12-01"), false, "no duty");
  assert.strictEqual(A.onExamDuty(examTT({ published: false }), "78", "2026-12-01"), false, "not published");
  assert.strictEqual(A.onExamDuty(null, "78", "2026-12-01"), false);
});

test("invigilators: scope — exam timetable duty or an active offline exam room; any student, never the class conduct", async () => {
  const tt = JSON.stringify(examTT());
  const { pool } = makeMockPool([
    ["FROM ClassTeachers", (i) => (i.t === "77" ? [{ className: "Form 2 East" }] : [])],
    ["FROM tt_store", () => [{ value: tt }]],
    ["FROM offline_exam_group_invigilators gi JOIN offline_exam_groups g", (i) => (i.uid === 80 ? [{ ok: 1 }] : [])],
  ]);
  const inv = { id: 78, role: "teacher" };
  const scope = await A.disciplineScope(pool, inv, NOW);
  assert.deepStrictEqual(scope, { office: false, classes: [], invigilator: true, me: 78 });
  assert.strictEqual(A.canRecordFor(scope, "Form 4 North"), true, "any student");
  assert.strictEqual(A.scopeCovers(scope, "Form 4 North"), false, "but no class records");
  assert.strictEqual(await A.invigilationDuty(pool, 80, Date.UTC(2027, 0, 20, 9)), "exam_room");
  assert.strictEqual((await A.disciplineScope(pool, { id: 80, role: "teacher" }, NOW)).invigilator, true);
  assert.strictEqual(await A.disciplineScope(pool, { id: 81, role: "teacher" }, NOW), null, "no class, no duty");
  assert.strictEqual(await A.disciplineScope(pool, inv, Date.UTC(2026, 11, 20, 9)), null, "after the exams");
  const me = await A.whatCanISee(pool, inv, NOW);
  assert.strictEqual(me.discipline, "class");
  assert.strictEqual(me.invigilator, true);
});

test("invigilators: record a case for any student; the office is told it came from an invigilator; they see what they recorded", async () => {
  const { deps, calls } = fakeDeps();
  const { pool, log } = makeMockPool([
    ["FROM Students WHERE id = @id", () => [student({ studentClass: "Form 4 North" })]],
    ["INSERT INTO discipline_incidents", () => [{ id: 56 }]],
    ["FROM discipline_incidents di", () => []],
  ]);
  const scope = { office: false, classes: [], invigilator: true, me: 78 };
  const out = await D.createIncident(pool, { id: 78, role: "teacher" }, scope, { student_id: 9, category: "exam_cheating", description: "Had notes in the exam room" }, { actor: "Ms Akinyi", now: NOW, deps });
  assert.strictEqual(out.status, 201);
  assert.ok(/invigilator/.test(calls.office[0].opts.title));
  assert.strictEqual(log.find((l) => l.matched === "INSERT INTO discipline_incidents").inputs.uid, 78);
  await D.listIncidents(pool, scope, {}, NOW);
  const q = log.filter((l) => l.matched === "FROM discipline_incidents di").pop();
  assert.ok(q.sql.includes("di.reported_by_source = 'Teachers' AND di.reported_by_id = @me"));
  assert.strictEqual(q.inputs.me, 78);
  // without the duty the same teacher (no class) is refused
  const refused = await D.createIncident(pool, { id: 78, role: "teacher" }, { office: false, classes: [], invigilator: false, me: 78 }, { student_id: 9, category: "exam_cheating", description: "Had notes in the exam room" }, { now: NOW, deps });
  assert.strictEqual(refused.status, 403);
  // the student search is open to invigilators
  assert.ok(read("routes/care.js").includes("classes: office || seen.invigilator ? null : seen.classes"));
});

/* ---------- discipline: validation ---------- */
test("discipline: validateIncident needs the student, a type, a description; no future date", () => {
  assert.strictEqual(D.validateIncident({}, NOW).ok, false);
  assert.strictEqual(D.validateIncident({ student_id: 9, category: "fighting", description: "short" }, NOW).ok, false);
  assert.strictEqual(D.validateIncident({ student_id: 9, category: "fighting", description: "Fought in the dining hall", incident_date: "2026-12-01" }, NOW).ok, false);
  assert.strictEqual(D.validateIncident({ student_id: 9, category: "dancing", description: "Fought in the dining hall" }, NOW).ok, false);
  const ok = D.validateIncident({ student_id: "9", category: "fighting", description: "Fought in the dining hall <b>", refer_counsellor: "true" }, NOW);
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.value.incident_date, "2026-11-30");
  assert.strictEqual(ok.value.description.includes("<"), false);
  assert.strictEqual(ok.value.refer_counsellor, true);
});

test("discipline: validateAction — punishment needs detail; suspension dates (1-60 days); suspension/expulsion always shared and send home by default", () => {
  assert.strictEqual(D.validateAction({}, NOW).ok, false);
  assert.strictEqual(D.validateAction({ action: "punishment" }, NOW).ok, false);
  assert.strictEqual(D.validateAction({ action: "suspension" }, NOW).ok, false);
  assert.strictEqual(D.validateAction({ action: "suspension", suspend_from: "2026-11-30", return_on: "2026-11-30" }, NOW).ok, false);
  assert.strictEqual(D.validateAction({ action: "suspension", suspend_from: "2026-11-30", return_on: "2027-03-01" }, NOW).ok, false);
  assert.strictEqual(D.validateAction({ action: "suspension", suspend_from: "2026-11-01", return_on: "2026-11-30" }, NOW).ok, false);
  const s = D.validateAction({ action: "suspension", return_on: "2026-12-07", share_parent: false }, NOW);
  assert.strictEqual(s.ok, true);
  assert.strictEqual(s.value.suspend_from, "2026-11-30");
  assert.strictEqual(s.value.share_parent, true);
  assert.strictEqual(s.value.send_home, true);
  const w = D.validateAction({ action: "warning" }, NOW);
  assert.strictEqual(w.value.share_parent, false);
  assert.strictEqual(w.value.send_home, false);
  assert.strictEqual(D.validateAction({ action: "expulsion", send_home: false }, NOW).value.send_home, false);
});

test("discipline: parent message names the action and the return date, and how to reach the school", () => {
  const t = D.parentMessage({ student_name: "Brian Otieno", admissionNo: "ADM-9", category: "fighting", incident_date: "2026-11-30", action: "suspension", suspend_from: "2026-11-30", return_on: "2026-12-07" }, { name: "Kisumu Boys", phone: "0700111222" });
  assert.ok(t.startsWith("Kisumu Boys: Brian (ADM-9)"), t);
  assert.ok(t.includes("Fighting on Mon 30 Nov 2026"), t);
  assert.ok(t.includes("Action: Suspension."), t);
  assert.ok(t.includes("may come back on Mon 7 Dec 2026"), t);
  assert.ok(t.includes("0700111222"), t);
  assert.ok(t.length <= 320);
});

test("discipline: conduct sentence for the report card", () => {
  assert.strictEqual(D.conductText([]), "Good conduct. No discipline cases this term.");
  assert.strictEqual(D.conductText([{ action: "warning", category: "lateness" }]), "1 warning this term (lateness). Keep improving.");
  assert.strictEqual(D.conductText([{ action: "suspension", category: "fighting" }, { action: "warning", category: "lateness" }]),
    "Suspended once, 1 warning this term (fighting, lateness). Behaviour must improve.");
  assert.strictEqual(D.conductText([{ action: "expulsion", category: "drugs" }]), "Expelled this term (drugs, alcohol or smoking).");
  assert.strictEqual(D.conductText([{ action: null, category: "uniform" }]), "1 discipline case this term (uniform / grooming). Keep improving.");
});

/* ---------- discipline: recording ---------- */
test("discipline: a class teacher records for their own class only; the office is told", async () => {
  const { deps, calls } = fakeDeps();
  const { pool, log } = makeMockPool([
    ["FROM Students WHERE id = @id", (i) => [student({ studentClass: i.id === 10 ? "Form 3 West" : "Form 2 East" })]],
    ["INSERT INTO discipline_incidents", () => [{ id: 55 }]],
  ]);
  const scope = { office: false, classes: ["FORM 2 EAST"] };
  const body = { student_id: 9, category: "bullying", description: "Took a form one's shopping", refer_counsellor: true };
  const out = await D.createIncident(pool, teacher, scope, body, { actor: "Mr Onyango", now: NOW, deps });
  assert.strictEqual(out.status, 201);
  assert.strictEqual(out.body.id, 55);
  const ins = log.find((l) => l.matched === "INSERT INTO discipline_incidents");
  assert.strictEqual(ins.inputs.src, "Teachers");
  assert.strictEqual(ins.inputs.cls, "Form 2 East");
  assert.deepStrictEqual(calls.office.map((c) => c.page), ["Discipline", "Counselling"]);
  const other = await D.createIncident(pool, teacher, scope, { ...body, student_id: 10 }, { now: NOW, deps });
  assert.strictEqual(other.status, 403);
});

test("discipline: only the office decides; a suspension sends the student home (leave + gate code), tells the student and SMSes the parents", async () => {
  const { deps, calls } = fakeDeps();
  const row = { id: 55, student_id: 9, student_name: "Brian Otieno", admissionNo: "ADM-9", studentClass: "Form 2 East", category: "fighting", incident_date: "2026-11-30", status: "open", refer_counsellor: 0, leave_out_id: null };
  const { pool, log } = makeMockPool([
    ["FROM discipline_incidents di LEFT JOIN Students s ON s.id = di.student_id WHERE di.id = @id", () => [row]],
    ["UPDATE discipline_incidents SET action = @act", (i) => [{ ...row, action: i.act, suspend_from: "2026-11-30", return_on: "2026-12-07", status: "closed", share_parent: i.share }]],
    ["INSERT INTO leave_outs", () => [{ id: 900 }]],
    ["SELECT id FROM leave_outs WHERE gate_code", () => []],
  ]);
  const body = { action: "suspension", return_on: "2026-12-07", sms_parent: true };
  const denied = await D.decideAction(pool, teacher, { office: false, classes: ["FORM 2 EAST"] }, 55, body, { now: NOW, deps });
  assert.strictEqual(denied.status, 403);
  const out = await D.decideAction(pool, office, { office: true, classes: [] }, 55, body, { actor: "Deputy", now: NOW, deps });
  assert.strictEqual(out.status, 200, JSON.stringify(out.body));
  const leave = log.find((l) => l.matched === "INSERT INTO leave_outs");
  assert.strictEqual(leave.inputs.origin, "suspension");
  assert.strictEqual(leave.inputs.type, "long");
  assert.strictEqual(leave.inputs.rnb.toISOString().slice(0, 10), "2026-12-07");
  assert.ok(leave.inputs.dur > 6 * 1440 && leave.inputs.dur < 8 * 1440, String(leave.inputs.dur));
  assert.ok(log.some((l) => l.sql.includes("UPDATE discipline_incidents SET leave_out_id = @lid") && l.inputs.lid === 900));
  assert.ok(log.some((l) => l.sql.includes("UPDATE leave_outs SET gate_code")));
  assert.strictEqual(calls.users.length, 1);
  assert.ok(/suspended until Mon 7 Dec 2026/.test(calls.users[0].opts.message));
  assert.ok(/Gate code: \d{6}/.test(calls.users[0].opts.message));
  assert.strictEqual(calls.sms.length, 2);
  assert.ok(calls.sms[0].text.includes("may come back on Mon 7 Dec 2026"));
  assert.ok(/SMS sent to 2 parent numbers/.test(out.body.message), out.body.message);
  assert.ok(/^\d{6}$/.test(out.body.gate_code));
});

test("discipline: a second decision never makes a second leave; a warning sends nobody home", async () => {
  const { deps } = fakeDeps();
  const row = { id: 56, student_id: 9, student_name: "Brian", category: "lateness", incident_date: "2026-11-30", status: "closed", leave_out_id: 900 };
  const { pool, log } = makeMockPool([
    ["WHERE di.id = @id", () => [row]],
    ["UPDATE discipline_incidents SET action = @act", () => [row]],
  ]);
  await D.decideAction(pool, admin, { office: true, classes: [] }, 56, { action: "suspension", return_on: "2026-12-03" }, { now: NOW, deps });
  await D.decideAction(pool, admin, { office: true, classes: [] }, 56, { action: "warning" }, { now: NOW, deps });
  assert.strictEqual(log.filter((l) => l.sql.includes("INSERT INTO leave_outs")).length, 0);
});

test("discipline: delete — principal only, and not when the incident sent the student home", async () => {
  const { pool } = makeMockPool([["SELECT TOP 1 id, leave_out_id FROM discipline_incidents", (i) => [{ id: i.id, leave_out_id: i.id === 1 ? 900 : null }]]]);
  assert.strictEqual((await D.deleteIncident(pool, office, 2)).status, 403);
  assert.strictEqual((await D.deleteIncident(pool, admin, 1)).status, 409);
  assert.strictEqual((await D.deleteIncident(pool, admin, 2)).status, 200);
});

test("discipline: conduct per class — class teacher of that class or the office; counts and text per student", async () => {
  const { pool, log } = makeMockPool([["FROM discipline_incidents di INNER JOIN Students s", () => [
    { student_id: 9, category: "lateness", action: "warning" }, { student_id: 9, category: "fighting", action: "suspension" }, { student_id: 12, category: "uniform", action: "warning" },
  ]]]);
  const no = await D.conductForClass(pool, { office: false, classes: ["FORM 2 EAST"] }, "Form 3 West", { now: NOW });
  assert.strictEqual(no.status, 403);
  const out = await D.conductForClass(pool, { office: false, classes: ["FORM 2 EAST"] }, "form 2 east", { now: NOW });
  assert.strictEqual(out.status, 200);
  assert.strictEqual(out.body.from, "2026-09-01");
  assert.strictEqual(out.body.rows[9].suspensions, 1);
  assert.strictEqual(out.body.rows[9].warnings, 1);
  assert.strictEqual(out.body.rows[12].text, "1 warning this term (uniform / grooming). Keep improving.");
  assert.ok(!log.some((l) => /counselling/i.test(l.sql)), "conduct never reads counselling notes");
});

test("discipline: the parent sees only shared cases (suspension/expulsion always), never descriptions or counselling", async () => {
  const { pool, log } = makeMockPool([["WHERE di.student_id = @sid AND di.status = 'closed'", () => [
    { id: 1, incident_date: "2026-11-30", category: "fighting", action: "suspension", suspend_from: "2026-11-30", return_on: "2026-12-07", description: "secret", parent_text: "Come with him on 7th." },
  ]]]);
  const rows = await D.sharedForParent(pool, 9);
  assert.ok(log[0].sql.includes("di.share_parent = 1 OR di.action IN ('suspension','expulsion')"));
  assert.strictEqual(rows[0].action, "Suspension");
  assert.strictEqual(rows[0].note, "Come with him on 7th.");
  assert.strictEqual(JSON.stringify(rows).includes("secret"), false);
});

/* ---------- counselling ---------- */
test("counselling: validateNote; only the author or the principal edits or deletes", async () => {
  assert.strictEqual(N.validateNote({ student_id: 9, topic: "family", notes: "ok" }, NOW).ok, false);
  assert.strictEqual(N.validateNote({ student_id: 9, topic: "family", notes: "Talked about home", follow_up: "2026-11-01" }, NOW).ok, false);
  assert.strictEqual(N.validateNote({ student_id: 9, topic: "family", notes: "Talked about home", follow_up: "2026-12-07" }, NOW).ok, true);
  const { pool } = makeMockPool([["SELECT TOP 1 id, author_id FROM counselling_notes", () => [{ id: 3, author_id: 4 }]]]);
  const body = { topic: "family", notes: "Updated notes here" };
  assert.strictEqual((await N.updateNote(pool, { id: 8, role: "sub_admin", permissions: ["Counselling"] }, 3, body, { now: NOW })).status, 403);
  assert.strictEqual((await N.updateNote(pool, counsellor, 3, body, { now: NOW })).status, 200);
  assert.strictEqual((await N.deleteNote(pool, admin, 3)).status, 200);
});

test("counselling: a note from a referral marks the referral seen", async () => {
  const { pool, log } = makeMockPool([
    ["FROM Students WHERE id = @id", () => [student()]],
    ["INSERT INTO counselling_notes", () => [{ id: 12 }]],
    ["UPDATE discipline_incidents SET referral_seen_at", () => [{ id: 55 }]],
  ]);
  const out = await N.createNote(pool, counsellor, { student_id: 9, topic: "behaviour", notes: "First session after the fight", incident_id: 55 }, { actor: "Mrs Achieng", now: NOW });
  assert.strictEqual(out.status, 201);
  assert.ok(log.some((l) => l.matched === "UPDATE discipline_incidents SET referral_seen_at" && l.inputs.by === "Mrs Achieng"));
});

test("routes: every counselling route is behind the counsellor check; sick bay behind the Sick bay check", () => {
  const src = read("routes/care.js");
  const lines = src.split("\n").filter((l) => /router\.(get|post|put|delete)\("\/counselling/.test(l));
  assert.ok(lines.length >= 6);
  for (const l of lines) assert.ok(l.includes(", counsellor,"), l);
  const sb = src.split("\n").filter((l) => /router\.(get|post|put|delete)\("\/(sickbay|health)/.test(l));
  assert.ok(sb.length >= 5);
  for (const l of sb) assert.ok(l.includes(", sickbay,"), l);
  assert.ok(read("server.js").includes('app.use("/api/care", protect, moduleGate("care"), require("./routes/care")())')); // update 95: licensed module
});

/* ---------- sick bay ---------- */
test("sick bay: validateVisit — hospital needs a name; sent home 2 days by default; away outcomes always shared + SMS", () => {
  assert.strictEqual(S.validateVisit({ student_id: 9, complaint: "Fever", outcome: "hospital" }).ok, false);
  assert.strictEqual(S.validateVisit({ student_id: 9, complaint: "Fever", outcome: "rest", temperature: 50 }).ok, false);
  assert.strictEqual(S.validateVisit({ student_id: 9, complaint: "Fever", outcome: "sent_home", days_away: 0 }).ok, false);
  const home = S.validateVisit({ student_id: 9, complaint: "Fever", outcome: "sent_home", temperature: "38.46", share_parent: false });
  assert.strictEqual(home.ok, true);
  assert.strictEqual(home.value.days_away, 2);
  assert.strictEqual(home.value.temperature, 38.5);
  assert.strictEqual(home.value.share_parent, true);
  assert.strictEqual(home.value.sms_parent, true);
  const back = S.validateVisit({ student_id: 9, complaint: "Headache", outcome: "back_to_class" });
  assert.strictEqual(back.value.sms_parent, false);
  assert.strictEqual(back.value.days_away, null);
});

test("sick bay: hospital — emergency leave (no deadline by default), the Leave-out office told, parents SMSed", async () => {
  const { deps, calls } = fakeDeps();
  const { pool, log } = makeMockPool([
    ["FROM Students WHERE id = @id", () => [student()]],
    ["INSERT INTO clinic_visits", () => [{ id: 31 }]],
    ["INSERT INTO leave_outs", () => [{ id: 901 }]],
  ]);
  const out = await S.createVisit(pool, nurse, { student_id: 9, complaint: "Severe stomach pain", outcome: "hospital", hospital: "JOOTRH" }, { actor: "Nurse Awino", now: NOW, deps });
  assert.strictEqual(out.status, 201, JSON.stringify(out.body));
  const leave = log.find((l) => l.matched === "INSERT INTO leave_outs");
  assert.strictEqual(leave.inputs.type, "emergency");
  assert.strictEqual(leave.inputs.origin, "hospital");
  assert.strictEqual(leave.inputs.dur, 0);
  assert.strictEqual(leave.inputs.rnb, null);
  assert.ok(log.some((l) => l.sql.includes("UPDATE clinic_visits SET leave_out_id") && l.inputs.lid === 901));
  assert.strictEqual(calls.office[0].page, "Leave-out");
  assert.strictEqual(calls.sms.length, 2);
  assert.ok(calls.sms[0].text.includes("was taken to JOOTRH"), calls.sms[0].text);
  const visitIns = log.find((l) => l.matched === "INSERT INTO clinic_visits");
  assert.strictEqual(visitIns.inputs.share, 1);
});

test("sick bay: resting students are discharged once; back to class makes no leave", async () => {
  const { deps } = fakeDeps();
  const rest = { id: 31, student_id: 9, student_name: "Brian", complaint: "Fever", outcome: "rest", left_at: null, share_parent: 0 };
  const { pool, log } = makeMockPool([
    ["WHERE cv.id = @id", (i) => [i.id === 32 ? { ...rest, id: 32, outcome: "back_to_class", left_at: new Date() } : rest]],
    ["UPDATE clinic_visits SET left_at", () => [{ id: 31 }]],
  ]);
  assert.strictEqual((await S.discharge(pool, nurse, 32, {}, { now: NOW, deps })).status, 409);
  const ok = await S.discharge(pool, nurse, 31, { to: "back_to_class" }, { now: NOW, deps });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(log.filter((l) => l.sql.includes("INSERT INTO leave_outs")).length, 0);
});

test("sick bay: health record — blood group checked; only sent fields saved (insert when no admission row)", async () => {
  assert.strictEqual(S.validateHealth({ blood_group: "Z+" }).ok, false);
  assert.strictEqual(S.validateHealth({}).ok, false);
  const v = S.validateHealth({ blood_group: "o+", allergies: "Peanuts", regular_medication: "Inhaler (asthma)" });
  assert.deepStrictEqual(v.value, { blood_group: "O+", allergies: "Peanuts", regular_medication: "Inhaler (asthma)" });
  const { pool, log } = makeMockPool([["FROM Students WHERE id = @id", () => [student()]]]);
  const out = await S.saveHealth(pool, 9, { allergies: "Peanuts" }, { actor: "Nurse" });
  assert.strictEqual(out.status, 200);
  const q = log[log.length - 1].sql;
  assert.ok(q.includes("UPDATE student_admission_details SET allergies = @allergies"));
  assert.ok(q.includes("INSERT INTO student_admission_details (student_id, admitted_by, allergies)"));
});

test("kitchen: the meal scan shows allergies and there is an allergy list", () => {
  const src = read("routes/kitchen.js");
  assert.ok(src.includes('require("../services/care/sickbay").allergiesOf(pool, row.student_id)'));
  assert.ok(src.includes('router.get("/allergies", requirePage("Kitchen")'), "kitchen desk is page-gated so premade/teacher Kitchen roles work");
});

/* ---------- gate ---------- */
test("gate: a suspended student coming back early must be confirmed; on the return date they walk in", () => {
  const leave = { student_name: "Brian Otieno", origin: "suspension", return_not_before: "2026-12-07" };
  const early = G.earlyReturn(leave, NOW);
  assert.ok(early && early.message.includes("may only come back on Mon 7 Dec 2026"), JSON.stringify(early));
  assert.strictEqual(G.earlyReturn(leave, Date.UTC(2026, 11, 6, 21, 30)), null); // 00:30 on 7 Dec, Nairobi
  assert.strictEqual(G.earlyReturn({ student_name: "X" }, NOW), null);
  assert.ok(G.earlyReturn({ student_name: "X", origin: "expulsion", return_not_before: "2099-12-31" }, NOW).message.includes("expelled"));
  const src = read("routes/gate.js");
  assert.ok(src.includes('code: "EARLY_RETURN"') && src.includes("req.body.confirm_early"));
  assert.ok(src.includes("lo.origin, lo.return_not_before"));
});

/* ---------- schema, pages, parent portal ---------- */
test("schema: the care tables follow the schema rules; page keys exist; leave_outs gains origin columns", () => {
  const { SCHEMA } = require("../services/care/schema");
  const all = SCHEMA.join("\n");
  for (const t of ["discipline_incidents", "counselling_notes", "clinic_visits"]) assert.ok(all.includes(`CREATE TABLE ${t}`), t);
  for (const c of ["origin", "origin_id", "return_not_before"]) assert.ok(all.includes(`ADD ${c} `), c);
  assert.ok(!/dbo\.|SCHEMA_ID\(|SCHEMA_NAME\(/.test(all));
  assert.ok(!/FROM sys\.indexes WHERE name/.test(all));
  for (const q of SCHEMA) assert.ok(/IF NOT EXISTS|IF OBJECT_ID|IF EXISTS/.test(q), q.slice(0, 80));
  assert.ok(read("utils/ensureSchema.js").includes('require("../services/care/schema").ensureCareSchema(pool)'));
  const { PAGE_KEYS } = require("../utils/pages");
  for (const k of ["Discipline", "Counselling", "Sick bay"]) assert.ok(PAGE_KEYS.includes(k), k);
  assert.ok(require("../utils/admissions").DETAIL_COLS.includes("regular_medication"));
});

test("parent portal: a Conduct & health section with shared incidents, visits and the health record", () => {
  const src = read("routes/parentPortal.js");
  assert.ok(src.includes('router.get("/children/:sid/care", ...kid'));
  assert.ok(src.includes("care: true"));
  assert.ok(!/counselling/i.test(src.slice(src.indexOf('"/children/:sid/care"'), src.indexOf('"/children/:sid/leave"'))) || src.includes("counselling notes never are"));
});

test("common: Nairobi dates and the school-made leave", async () => {
  assert.strictEqual(C.todayKe(Date.UTC(2026, 10, 30, 21, 30)), "2026-12-01");
  assert.strictEqual(C.dateOrNull("2026-02-30"), null);
  assert.strictEqual(C.daysBetween("2026-11-30", "2026-12-07"), 7);
  assert.strictEqual(C.morningOf("2026-12-07").toISOString(), "2026-12-07T05:00:00.000Z");
  const { pool, log } = makeMockPool([["INSERT INTO leave_outs", () => [{ id: 5 }]], ["SELECT id FROM leave_outs WHERE gate_code", (i, n) => (n === 1 ? [{ id: 1 }] : [])]]);
  const out = await C.createSchoolLeave(pool, { studentId: 9, type: "emergency", reason: "x", minutes: 0, origin: "sick", originId: 3, actor: "Nurse" });
  assert.strictEqual(out.id, 5);
  assert.ok(/^\d{6}$/.test(out.code));
  assert.ok(log.find((l) => l.matched === "INSERT INTO leave_outs").sql.includes("'admin_granted'"));
  assert.strictEqual(log.filter((l) => l.matched === "SELECT id FROM leave_outs WHERE gate_code").length, 2, "retries on a clash");
});
