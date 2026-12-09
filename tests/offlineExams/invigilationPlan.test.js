/* update 48: invigilation plan — seats per room, blocks + supervisors, the student : invigilator
   ratio, fixed / daily rotation, people left out (admins + a ticked list), reports and access.
   Run: node --test tests/offlineExams/invigilationPlan.test.js (from backend). */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

process.env.OFFLINE_EXAMS_SECRET = process.env.OFFLINE_EXAMS_SECRET || "test-secret-for-offline-exams";
const P = require("../../services/offlineExams/invigilationPlan");
const PS = require("../../services/offlineExams/planService");
const S = require("../../services/offlineExams/service");
const { createMemoryRepo } = require("./memoryRepo");

const NOW = Date.UTC(2026, 11, 2, 6, 0, 0); // 2 Dec 2026, 09:00 EAT
const day = (d) => new Date(Date.UTC(2026, 11, d, 0, 0, 0));

function seed() {
  const students = [];
  for (let i = 1; i <= 70; i++) {
    students.push({ id: i, name: `Student ${String(i).padStart(2, "0")}`, username: `s${i}`, admissionNo: `ADM${71 - i}`,
      assessmentNumber: i % 10 === 0 ? "" : `A${String(i).padStart(3, "0")}`, studentClass: ["Form 3A", "Form 3B", "Form 3C"][i % 3] });
  }
  return {
    students,
    teachers: Array.from({ length: 10 }, (_, i) => ({ id: 21 + i, name: `Teacher ${i + 1}`, username: `t${i + 1}` })),
    users: [
      { id: 1, name: "Principal (admin)", username: "admin", role: "admin" },
      { id: 2, name: "Deputy", username: "deputy", role: "sub_admin" },
      { id: 3, name: "Module admin", username: "mod", role: "module_admin" },
      { id: 4, name: "Bursar", username: "bursar", role: "staff" },
      { id: 9, name: "Master", username: "master", role: "admin", isMaster: true },
    ],
    mainExams: [{ id: 5, name: "End of Term 3", status: "published" }],
    sessions: [
      { id: 50, main_examination_id: 5, subject: "English", exam_date: day(1), start_time: new Date(Date.UTC(2026, 11, 1, 8)), status: "published" },
      { id: 51, main_examination_id: 5, subject: "Maths", exam_date: day(2), start_time: new Date(Date.UTC(2026, 11, 2, 8)), status: "published" },
      { id: 52, main_examination_id: 5, subject: "Biology", exam_date: day(3), start_time: new Date(Date.UTC(2026, 11, 3, 8)), status: "published" },
    ],
    papers: [],
  };
}
const ADMIN = { id: 1, role: "admin" };

async function setup() {
  const { repo } = createMemoryRepo(seed());
  const mk = async (name, seats) => (await S.createGroup(null, repo, { body: { name, main_examination_id: 5, seats }, userId: 1 })).group.id;
  const lab1 = await mk("Lab 1", 40);
  const lab2 = await mk("Lab 2", 20);
  const hall = await mk("Hall", 30);
  let v = await PS.createBlock(null, repo, { exam: 5, body: { name: "Science Block" } });
  v = await PS.createBlock(null, repo, { exam: 5, body: { name: "Main Block" } });
  const [sci, main] = v.blocks.map((b) => b.id);
  await PS.updateBlock(null, repo, { blockId: sci, body: { rooms: [lab1, lab2] } });
  await PS.updateBlock(null, repo, { blockId: main, body: { rooms: [hall] } });
  return { repo, lab1, lab2, hall, sci, main };
}

/* ---------------- pure rules ---------------- */
test("ratio: 1:20 and 40 students = 2 invigilators; empty room none; at least 1", () => {
  assert.equal(P.invigilatorsNeeded(40, 20), 2);
  assert.equal(P.invigilatorsNeeded(41, 20), 3);
  assert.equal(P.invigilatorsNeeded(5, 20), 1);
  assert.equal(P.invigilatorsNeeded(0, 20), 0);
});

test("people: admin accounts are left out automatically, the ticked list too, supervisors never invigilate", () => {
  const cands = [
    { kind: "staff", id: 1, role: "admin" }, { kind: "staff", id: 3, role: "module_admin" }, { kind: "staff", id: 2, role: "sub_admin" },
    { kind: "staff", id: 4, role: "staff" }, { kind: "teacher", id: 21, role: "teacher" }, { kind: "teacher", id: 22, role: "teacher" },
  ];
  const r = P.splitPeople(cands, { excluded: ["staff:4"], supervisors: ["teacher:22", "staff:2"] });
  assert.deepEqual(r.pool.map((p) => p.key), ["teacher:21"]);
  assert.deepEqual(r.supervisors.map((p) => p.key), ["teacher:22", "staff:2"]);
  assert.deepEqual(r.left_out.map((p) => `${p.key}/${p.why}`).sort(), ["staff:1/admin", "staff:3/admin", "staff:4/excluded"]);
  // an admin the office ticks as a supervisor may supervise a block (they still never invigilate rooms)
  const r2 = P.splitPeople(cands, { supervisors: ["staff:1"] });
  assert.ok(r2.supervisors.some((p) => p.key === "staff:1"));
  assert.ok(!r2.pool.some((p) => p.key === "staff:1"));
});

test("seats: orders by admission (natural), assessment number (blanks last), class, random (repeatable)", () => {
  const st = [
    { id: 1, adm: "ADM10", assessment: "", cls: "B" }, { id: 2, adm: "ADM2", assessment: "A9", cls: "A" },
    { id: 3, adm: "ADM1", assessment: "A1", cls: "B" }, { id: 4, adm: "ADM3", assessment: "A5", cls: "A" },
  ];
  assert.deepEqual(P.orderStudents(st, "adm").map((s) => s.id), [3, 2, 4, 1]);
  assert.deepEqual(P.orderStudents(st, "assessment").map((s) => s.id), [3, 4, 2, 1]);
  assert.deepEqual(P.orderStudents(st, "class").map((s) => s.id), [2, 4, 3, 1]);
  assert.deepEqual(P.orderStudents(st, "random", 42).map((s) => s.id), P.orderStudents(st, "random", 42).map((s) => s.id));
  const r = P.allocateSeats({ rooms: [{ id: 9, name: "B", seats: 2 }, { id: 8, name: "A", seats: 1 }], students: st, order: "adm" });
  assert.deepEqual(r.placements, [{ room_id: 8, student_id: 3, seat: 1 }, { room_id: 9, student_id: 2, seat: 1 }, { room_id: 9, student_id: 4, seat: 2 }]);
  assert.deepEqual(r.unseated, [1]);
});

test("rotation: every exam day, fair load, never the same room two days running when avoidable", () => {
  const cands = Array.from({ length: 8 }, (_, i) => ({ kind: "teacher", id: i + 1, role: "teacher" }));
  const rooms = [{ id: 1, name: "R1", students: 40 }, { id: 2, name: "R2", students: 20 }, { id: 3, name: "R3", students: 20 }];
  const days = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"];
  const s = P.buildSchedule({ rooms, blocks: [], candidates: cands, settings: { ratio: 20, inv_mode: "rotation" }, days });
  assert.equal(s.inv_mode, "rotation");
  assert.equal(s.days.length, 4);
  for (const d of s.days) {
    assert.equal(d.rooms.find((r) => r.id === 1).people.length, 2);
    const all = d.rooms.flatMap((r) => r.people);
    assert.equal(new Set(all).size, all.length, "nobody in two rooms on one day");
  }
  for (let i = 1; i < s.days.length; i++) {
    for (const r of s.days[i].rooms) {
      const before = s.days[i - 1].rooms.find((x) => x.id === r.id).people;
      for (const k of r.people) assert.ok(!before.includes(k), `${k} kept ${r.id} on ${s.days[i].day}`);
    }
  }
  const loads = Object.values(s.load.invigilators);
  assert.ok(Math.max(...loads) - Math.min(...loads) <= 1, `uneven ${loads}`);
  assert.deepEqual(s.warnings, []);
});

test("shortage is reported, never hidden; rotation without days falls back to fixed with a warning", () => {
  const s = P.buildSchedule({ rooms: [{ id: 1, name: "R", students: 100 }], blocks: [], candidates: [{ kind: "teacher", id: 1, role: "teacher" }], settings: { ratio: 20, inv_mode: "rotation" }, days: [] });
  assert.equal(s.inv_mode, "fixed");
  assert.ok(s.warnings.some((w) => w.code === "NO_DAYS"));
  assert.ok(s.warnings.some((w) => w.code === "SHORT_INVIGILATORS"));
  assert.equal(s.days[0].rooms[0].short, 4);
});

/* ---------------- service ---------------- */
test("plan: exam days come from the timetable; blocks hold rooms; seats; needs by ratio", async () => {
  const { repo, lab1, sci } = await setup();
  const v = await PS.planView(null, repo, { exam: 5, now: NOW });
  assert.deepEqual(v.days.detected, ["2026-12-01", "2026-12-02", "2026-12-03"]);
  assert.equal(v.rooms.find((r) => r.id === lab1).seats, 40);
  assert.equal(v.rooms.find((r) => r.id === lab1).block_id, sci);
  assert.equal(v.blocks.find((b) => b.id === sci).rooms.length, 2);
  const admin = v.people.find((p) => p.key === "staff:1");
  assert.equal(admin.status, "admin");
  assert.ok(!v.people.some((p) => p.key === "staff:9"), "the master account is never listed");
  await assert.rejects(PS.setRoomLayout(null, repo, { groupId: lab1, body: { seats: -3 } }), /whole number/);
  await assert.rejects(PS.createBlock(null, repo, { exam: 5, body: { name: "science block" } }), /already exists/);
});

test("seat allocation: whole classes fill rooms by seats in block order; refuses when seats run out (nothing changed)", async () => {
  const { repo, lab1, lab2, hall } = await setup();
  await PS.setRoomLayout(null, repo, { groupId: hall, body: { seats: 5 } });
  await assert.rejects(PS.allocate(null, repo, { exam: 5, body: { order: "adm", source: "classes", classes: ["Form 3A", "Form 3B", "Form 3C"] } }), /only 65 seats: 5 would have no seat/);
  assert.equal((await PS.planView(null, repo, { exam: 5 })).totals.students, 0, "nothing changed");
  // 70 students fit 90 seats
  await PS.setRoomLayout(null, repo, { groupId: hall, body: { seats: 30 } });
  const v = await PS.allocate(null, repo, { exam: 5, body: { order: "adm", source: "classes", classes: ["Form 3A", "Form 3B", "Form 3C"] } });
  assert.equal(v.seated, 70);
  const counts = Object.fromEntries(v.rooms.map((r) => [r.name, r.students]));
  assert.deepEqual(counts, { "Lab 1": 40, "Lab 2": 20, Hall: 10 });
  const lab1Students = (await S.staffGroup(null, repo, { groupId: lab1 })).students;
  assert.equal(lab1Students[0].seat, 1);
  assert.equal(lab1Students[0].adm, "ADM1", "admission order, seat 1 = ADM1");
  // keep: students stay; seats renumbered by assessment number
  const v2 = await PS.allocate(null, repo, { exam: 5, body: { order: "assessment", source: "keep" } });
  assert.equal(v2.rooms.find((r) => r.id === lab2).students, 20);
  assert.equal(v2.settings.seat_order, "assessment");
});

test("schedule fixed: hand-picked invigilators kept; admins / excluded never appear; supervisors get blocks", async () => {
  const { repo, lab1, hall, sci, main } = await setup();
  await PS.setRoomLayout(null, repo, { groupId: hall, body: { seats: 30 } });
  await PS.allocate(null, repo, { exam: 5, body: { order: "class", source: "classes", classes: ["Form 3A", "Form 3B", "Form 3C"] } });
  // the office had put the admin + Teacher 1 in Lab 1 by hand
  await S.setGroupInvigilators(null, repo, { groupId: lab1, list: [{ kind: "staff", id: 1 }, { kind: "teacher", id: 21 }] });
  await PS.saveSettings(null, repo, { exam: 5, body: { ratio: 20, excluded: ["staff:4"], supervisors: ["teacher:30", "staff:2"] } });
  await PS.updateBlock(null, repo, { blockId: sci, body: { supervisor: "teacher:30" } });
  await assert.rejects(PS.updateBlock(null, repo, { blockId: main, body: { supervisor: "teacher:22" } }), /supervisor first/);
  const v = await PS.generate(null, repo, { exam: 5, now: NOW });
  assert.equal(v.schedule.inv_mode, "fixed");
  assert.equal(v.schedule.days.length, 1);
  const d = v.schedule.days[0];
  const sciRow = d.blocks.find((b) => b.id === sci);
  assert.equal(sciRow.supervisor.key, "teacher:30");
  assert.equal(d.blocks.find((b) => b.id === main).supervisor.key, "staff:2");
  const l1 = sciRow.rooms.find((r) => r.id === lab1);
  assert.equal(l1.invigilators.length, 2);
  assert.ok(l1.invigilators.some((p) => p.key === "teacher:21"), "hand-picked teacher kept");
  const names = JSON.stringify(v.schedule);
  for (const k of ["staff:1", "staff:3", "staff:4"]) assert.ok(!names.includes(`"${k}"`), `${k} must not appear`);
  for (const r of d.blocks.flatMap((b) => b.rooms)) for (const p of r.invigilators) assert.ok(!["teacher:30", "staff:2"].includes(p.key), "supervisors never invigilate");
  // the rooms' own lists now match the schedule (existing room access keeps working)
  const g = await S.staffGroup(null, repo, { groupId: lab1 });
  assert.deepEqual(g.group.invigilators.map((i) => `${i.kind}:${i.id}`).sort(), l1.invigilators.map((p) => p.key).sort());
  assert.equal(v.stale, false);
  await PS.setRoomLayout(null, repo, { groupId: lab1, body: { block_id: null } });
  assert.equal((await PS.planView(null, repo, { exam: 5, now: NOW })).stale, true, "changing rooms marks the schedule out of date");
});

test("schedule rotation: one arrangement per exam day; access follows the day; supervisors see their block", async () => {
  const { repo, lab1, lab2, hall, sci } = await setup();
  await PS.setRoomLayout(null, repo, { groupId: hall, body: { seats: 30 } });
  await PS.allocate(null, repo, { exam: 5, body: { order: "random", source: "classes", classes: ["Form 3A", "Form 3B", "Form 3C"] } });
  await PS.saveSettings(null, repo, { exam: 5, body: { ratio: 20, inv_mode: "rotation", sup_mode: "rotation", supervisors: ["teacher:29", "teacher:30"] } });
  const v = await PS.generate(null, repo, { exam: 5, now: NOW });
  assert.equal(v.schedule.inv_mode, "rotation");
  assert.deepEqual(v.schedule.days.map((d) => d.day), ["2026-12-01", "2026-12-02", "2026-12-03"]);
  assert.equal((await S.staffGroup(null, repo, { groupId: lab1 })).group.invigilators.length, 0, "hand lists cleared under rotation");
  const sup1 = v.schedule.days[0].blocks.find((b) => b.id === sci).supervisor.key;
  const sup2 = v.schedule.days[1].blocks.find((b) => b.id === sci).supervisor.key;
  assert.notEqual(sup1, sup2, "supervisors rotate over blocks daily");

  // 2 Dec: whoever is in Lab 1 today sees it; someone not on duty today cannot open it
  const today = v.schedule.days.find((d) => d.day === "2026-12-02");
  const lab1Today = today.blocks.flatMap((b) => b.rooms).find((r) => r.id === lab1).invigilators[0].key;
  const asUser = (k) => { const [kind, id] = k.split(":"); return kind === "teacher" ? { id: Number(id), role: "teacher" } : { id: Number(id), role: "staff" }; };
  const mine = await S.invigilatorRooms(null, repo, { user: asUser(lab1Today), now: NOW });
  assert.ok(mine.rooms.some((r) => r.id === lab1));
  assert.ok(mine.duties.some((d) => d.day === "2026-12-02" && d.duty === "Invigilator"));
  const onDuty = new Set(today.blocks.flatMap((b) => b.rooms).flatMap((r) => r.invigilators.map((p) => p.key)));
  const offDuty = ["teacher:21", "teacher:22", "teacher:23", "teacher:24", "teacher:25", "teacher:26", "teacher:27", "teacher:28"].find((k) => !onDuty.has(k));
  if (offDuty) {
    await assert.rejects(S.invigilatorRoom(null, repo, { user: asUser(offDuty), groupId: lab1, date: "2026-12-02", now: NOW }), /not an invigilator/);
  }
  // the block supervisor of the day sees every room of the block
  const supToday = today.blocks.find((b) => b.id === sci).supervisor.key;
  const supRooms = await S.invigilatorRooms(null, repo, { user: asUser(supToday), now: NOW });
  assert.ok([lab1, lab2].every((id) => supRooms.rooms.some((r) => r.id === id)));
  assert.ok(!supRooms.rooms.some((r) => r.id === hall));
  // the admin is never on the schedule, but still sees all rooms as the exams office
  assert.ok(!JSON.stringify(v.schedule).includes('"staff:1"'));
  assert.equal((await S.invigilatorRooms(null, repo, { user: ADMIN, now: NOW })).rooms.length, 3);
});

test("reports: seat allocation one page per room; schedule per day with supervisors and duty counts", async () => {
  const { repo, hall } = await setup();
  await PS.setRoomLayout(null, repo, { groupId: hall, body: { seats: 30 } });
  await PS.allocate(null, repo, { exam: 5, body: { order: "adm", source: "classes", classes: ["Form 3A", "Form 3B", "Form 3C"] } });
  const seats = await PS.seatReport(null, repo, { exam: 5 });
  assert.equal(seats.sections.length, 3);
  assert.match(seats.sections[0].heading, /Lab 1 · Science Block/);
  assert.equal(seats.sections[0].rows[0].seat, "1");
  assert.equal(seats.sections[1].pageBreakBefore, true);
  await assert.rejects(PS.scheduleReport(null, repo, { exam: 5 }), /schedule first/);
  await PS.saveSettings(null, repo, { exam: 5, body: { inv_mode: "rotation", supervisors: ["teacher:30"] } });
  await PS.generate(null, repo, { exam: 5, now: NOW });
  const sch = await PS.scheduleReport(null, repo, { exam: 5 });
  assert.equal(sch.sections.filter((s) => s.columns && s.columns[0].key === "block").length, 3, "one section per exam day");
  assert.match(sch.sections[0].heading, /Tuesday 1 December 2026/);
  assert.ok(sch.sections.some((s) => s.heading === "Duties per person"));
  assert.ok(!JSON.stringify(sch.sections).includes("Principal (admin)"), "admin names never appear");
  assert.match(sch.subtitle, /rotate daily/);
});

test("wiring: routes, schema, repo, page", () => {
  const root = path.join(__dirname, "..", "..");
  const routes = fs.readFileSync(path.join(root, "routes", "offlineExams.js"), "utf8");
  for (const r of ['"/admin/plan"', '"/admin/plan/settings"', '"/admin/plan/blocks"', '"/admin/plan/rooms/:id"', '"/admin/plan/seats"', '"/admin/plan/schedule"', '"/admin/plan/report/:kind"']) assert.ok(routes.includes(r), r);
  const schema = fs.readFileSync(path.join(root, "services", "offlineExams", "schema.js"), "utf8");
  for (const t of ["offline_exam_blocks", "offline_exam_plans", "ADD seats", "ADD block_id", "ADD seat_no"]) assert.ok(schema.includes(t), t);
  const repoSrc = require("../../services/offlineExams/repo");
  for (const f of ["listBlocks", "createBlock", "updateBlock", "deleteBlock", "applySeats", "getPlan", "savePlan", "listPlans", "listRoomsStudents", "listStudentsInClasses"]) assert.equal(typeof repoSrc[f], "function", f);
  const pages = path.join(root, "..", "frontend", "src", "pages");
  if (fs.existsSync(path.join(pages, "Invigilation.jsx"))) {
    const tab = fs.readFileSync(path.join(pages, "Invigilation.jsx"), "utf8");
    assert.ok(tab.includes('key: "plan"') && tab.includes("SeatsAndDuties"), "the Seats & duties tab is on the page");
    const src = fs.readFileSync(path.join(pages, "invigilation", "SeatsAndDuties.jsx"), "utf8");
    for (const s of ["/offline-exams/admin/plan", "/report/", "/schedule", "/seats", "/blocks", "/settings", "actions="]) assert.ok(src.includes(s), s);
  }
});
