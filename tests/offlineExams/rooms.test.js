/* Exam rooms (students grouped by the exams office), invigilator access and the
   no-room-Wi-Fi settings. Run: node --test tests/offlineExams/rooms.test.js (from backend). */
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.OFFLINE_EXAMS_SECRET = process.env.OFFLINE_EXAMS_SECRET || "test-secret-for-offline-exams";
const S = require("../../services/offlineExams/service");
const { createMemoryRepo } = require("./memoryRepo");

const NOW = Date.UTC(2026, 11, 1, 7, 0, 0); // 10:00 EAT
const wall = (h, m = 0, day = 1) => new Date(Date.UTC(2026, 11, day, h, m, 0));

function seed() {
  return {
    students: [
      { id: 1, name: "Amina Otieno", username: "amina", admissionNo: "ADM001", studentClass: "Form 3A" },
      { id: 2, name: "Brian Kiptoo", username: "brian", admissionNo: "ADM002", studentClass: "Form 3A" },
      { id: 3, name: "Carol Wanjiru", username: "carol", admissionNo: "ADM003", studentClass: "Form 2B" },
    ],
    teachers: [{ id: 21, name: "Mr. Paul Otieno", username: "t1" }, { id: 22, name: "Mrs. Grace Wekesa", username: "t2" }],
    users: [
      { id: 1, name: "School Admin", username: "admin", role: "admin" },
      { id: 2, name: "Deputy", username: "deputy", role: "sub_admin" },
      { id: 9, name: "Master", username: "master", role: "admin", isMaster: true },
    ],
    mainExams: [{ id: 5, name: "End of Term 3", status: "published" }],
    sessions: [{ id: 50, main_examination_id: 5, e_assessment_id: 11, subject: "English", start_time: wall(14), end_time: wall(16), duration_minutes: 90, status: "published" }],
    papers: [
      { id: 10, title: "Mathematics P1", subject: "Mathematics", duration_minutes: 120, total_marks: 10, exam_password: "Maths#2026",
        offline_mode: 1, status: "approved", available_from: wall(9), available_until: wall(9, 30), eligible: [1, 2] },
      { id: 11, title: "English P2", subject: "English", duration_minutes: 90, total_marks: 5, exam_password: "Eng2026xx",
        offline_mode: 1, status: "approved", eligible: [1, 2, 3] },
      { id: 12, title: "Online only", subject: "CRE", duration_minutes: 60, total_marks: 5, exam_password: "Online2026",
        offline_mode: 0, status: "approved", available_from: wall(11), available_until: wall(12), eligible: [1] },
    ],
    questions: { 10: [{ id: 101, question_text: "2+2", question_type: "mcq", marks: 2, options: [], images: [] }], 11: [{ id: 111, question_text: "Letter", question_type: "essay", marks: 5, options: [], images: [] }] },
  };
}
const fresh = () => createMemoryRepo(seed());
const ADMIN = { id: 1, role: "admin" };
const OFFICE = { id: 2, role: "sub_admin", permissions: ["Invigilator"] };
const DEPUTY_NO_PAGE = { id: 2, role: "sub_admin", permissions: [] };
const T1 = { id: 21, role: "teacher" };
const T2 = { id: 22, role: "teacher" };
const STUDENT = { id: 1, role: "student" };

test("who counts as invigilator / exams office", () => {
  assert.deepEqual(S.invigilatorOf(T1), { kind: "teacher", id: 21, role: "teacher" });
  assert.equal(S.invigilatorOf(DEPUTY_NO_PAGE).kind, "staff");
  assert.equal(S.invigilatorOf(STUDENT), null);
  assert.equal(S.invigilatorOf({ id: null, role: "finance" }), null);
  assert.equal(S.isExamOffice(ADMIN), true);
  assert.equal(S.isExamOffice(OFFICE), true);
  assert.equal(S.isExamOffice(DEPUTY_NO_PAGE), false);
  assert.equal(S.isExamOffice(T1), false);
});

test("settings: room laptops follow active rooms until set; sync_after validated", async () => {
  const { repo } = fresh();
  let s = await S.getSchoolSettings(repo, repo);
  assert.equal(s.room_laptops, false, "no laptop yet -> direct download");
  assert.equal(s.sync_after, "last");
  await repo.createRoom({}, { name: "Lab", tokenHash: "x" });
  s = await S.getSchoolSettings({}, repo);
  assert.equal(s.room_laptops, true, "an active laptop keeps the old behaviour");
  s = await S.setSchoolSettings({}, repo, { room_laptops: false, sync_after: "each" }, 1);
  assert.equal(s.room_laptops, false);
  assert.equal(s.room_laptops_set, true);
  assert.equal(s.sync_after, "each");
  await assert.rejects(S.setSchoolSettings({}, repo, { sync_after: "never" }, 1), /sync_after/);
  await assert.rejects(S.setSchoolSettings({}, repo, {}, 1), /Nothing to change/);
});

test("student today: no laptop addresses when room laptops are off; shows the exam room", async () => {
  const { repo } = fresh();
  const room = await repo.createRoom({}, { name: "Lab", tokenHash: "x" });
  await repo.updateRoom({}, room.id, { address: "https://192.168.137.1:8443" });
  const g = await repo.createGroup({}, { name: "Computer Lab 1" });
  await repo.addGroupStudents({}, g.id, [1]);
  let t = await S.studentToday({}, repo, { studentId: 1, now: NOW });
  assert.equal(t.rooms.length, 1);
  assert.equal(t.room_laptops, true);
  assert.deepEqual(t.exam_rooms, ["Computer Lab 1"]);
  await S.setSchoolSettings({}, repo, { room_laptops: false }, 1);
  t = await S.studentToday({}, repo, { studentId: 1, now: NOW });
  assert.equal(t.rooms.length, 0);
  assert.equal(t.room_laptops, false);
  assert.equal(t.sync_after, "last");
});

test("groups: create, invigilators only from real accounts, students move between rooms of the same scope", async () => {
  const { repo } = fresh();
  await assert.rejects(S.createGroup({}, repo, { body: { name: "  " } }), /name/);
  await assert.rejects(S.createGroup({}, repo, { body: { name: "Hall", main_examination_id: 99 } }), /not found/);
  const a = (await S.createGroup({}, repo, { body: { name: "Lab 1" }, userId: 1 })).group;
  const b = (await S.createGroup({}, repo, { body: { name: "Lab 2" }, userId: 1 })).group;
  const c = (await S.createGroup({}, repo, { body: { name: "Hall (term 3)", main_examination_id: 5 }, userId: 1 })).group;
  assert.equal(c.main_exam.name, "End of Term 3");

  const inv = await S.setGroupInvigilators({}, repo, { groupId: a.id, list: [
    { kind: "teacher", id: 21 }, { kind: "teacher", id: 21 }, { kind: "staff", id: 2 }, { kind: "staff", id: 9 }, { kind: "teacher", id: 404 }, { kind: "x", id: 1 },
  ] });
  assert.deepEqual(inv.group.invigilators.map((i) => `${i.kind}:${i.id}`).sort(), ["staff:2", "teacher:21"], "dupes, the master account and unknown ids are dropped");

  let r = await S.addGroupStudents({}, repo, { groupId: a.id, studentIds: [1, 2, "2", 0, -1, 404] });
  assert.equal(r.added, 2);
  assert.equal(r.students.length, 2);
  r = await S.addGroupStudents({}, repo, { groupId: b.id, studentIds: [2] });
  assert.equal(r.moved, 1, "Brian moved from Lab 1 to Lab 2");
  assert.deepEqual((await S.staffGroup({}, repo, { groupId: a.id })).students.map((s) => s.id), [1]);
  r = await S.addGroupStudents({}, repo, { groupId: c.id, studentIds: [2] });
  assert.equal(r.moved, 0, "a room for a main exam is a different scope");
  assert.deepEqual((await S.staffGroup({}, repo, { groupId: b.id })).students.map((s) => s.id), [2]);
  await assert.rejects(S.addGroupStudents({}, repo, { groupId: a.id, studentIds: [] }), /at least one/);

  r = await S.removeGroupStudents({}, repo, { groupId: b.id, studentIds: [2] });
  assert.equal(r.removed, 1);
  const list = await S.staffGroups({}, repo);
  assert.equal(list.groups.length, 3);
  assert.equal(list.groups.find((g) => g.id === a.id).invigilators.length, 2);

  await S.updateGroup({}, repo, { groupId: b.id, body: { is_active: false, name: "Lab 2 (closed)" } });
  assert.equal((await S.staffGroup({}, repo, { groupId: b.id })).group.is_active, false);
  await S.deleteGroup({}, repo, { groupId: b.id });
  await assert.rejects(S.staffGroup({}, repo, { groupId: b.id }), /not found/);
});

test("invigilator sees only assigned rooms; the exams office sees all", async () => {
  const { repo } = fresh();
  const a = (await S.createGroup({}, repo, { body: { name: "Lab 1" } })).group;
  const b = (await S.createGroup({}, repo, { body: { name: "Lab 2" } })).group;
  await S.setGroupInvigilators({}, repo, { groupId: a.id, list: [{ kind: "teacher", id: 21 }] });
  await S.addGroupStudents({}, repo, { groupId: a.id, studentIds: [1] });
  await S.addGroupStudents({}, repo, { groupId: b.id, studentIds: [2, 3] });

  assert.deepEqual((await S.invigilatorRooms({}, repo, { user: T1 })).rooms.map((r) => r.name), ["Lab 1"]);
  assert.deepEqual((await S.invigilatorRooms({}, repo, { user: T2 })).rooms, []);
  assert.equal((await S.invigilatorRooms({}, repo, { user: ADMIN })).rooms.length, 2);
  assert.equal((await S.invigilatorRooms({}, repo, { user: OFFICE })).office, true);
  assert.deepEqual((await S.invigilatorRooms({}, repo, { user: DEPUTY_NO_PAGE })).rooms, [], "a staff account without the page is an invigilator like any other");
  await assert.rejects(S.invigilatorRooms({}, repo, { user: STUDENT }), /Only staff/);

  await assert.rejects(S.invigilatorRoom({}, repo, { user: T1, groupId: b.id, now: NOW }), /not an invigilator/);
  await assert.rejects(S.invigilatorRoom({}, repo, { user: T2, groupId: a.id, now: NOW }), /not an invigilator/);
  const mine = await S.invigilatorRoom({}, repo, { user: T1, groupId: a.id, now: NOW });
  assert.deepEqual(mine.students.map((s) => s.id), [1], "only the students of the room");
  // a closed room disappears for its invigilator
  await S.updateGroup({}, repo, { groupId: a.id, body: { is_active: false } });
  await assert.rejects(S.invigilatorRoom({}, repo, { user: T1, groupId: a.id, now: NOW }), /not an invigilator/);
  assert.equal((await S.invigilatorRoom({}, repo, { user: ADMIN, groupId: a.id, now: NOW })).students.length, 1);
});

test("room status: not downloaded -> downloaded -> received, late and flags, main-exam scope", async () => {
  const { repo, db, persist } = fresh();
  const all = (await S.createGroup({}, repo, { body: { name: "Lab 1" } })).group;
  await S.addGroupStudents({}, repo, { groupId: all.id, studentIds: [1, 2, 3] });
  await S.setGroupInvigilators({}, repo, { groupId: all.id, list: [{ kind: "teacher", id: 21 }] });

  // Amina downloaded both, Brian only English, Carol nothing. Amina's maths was received.
  await repo.recordDownload({}, { assessmentId: 10, studentId: 1, deviceId: "dev-amina-1" });
  await repo.recordDownload({}, { assessmentId: 11, studentId: 1, deviceId: "dev-amina-1" });
  await repo.recordDownload({}, { assessmentId: 11, studentId: 2, deviceId: "dev-brian-1" });
  await repo.recordDownload({}, { assessmentId: 10, studentId: 2, deviceId: "dev-brian-1" });
  await repo.upsertCopy({}, { assessment_id: 10, student_id: 1, source: "student", seq: 3, answers: { 101: "B" }, answered: 1, is_final: true });
  await persist(10, 1, [{ question_id: 101, answer: "B" }]);
  await repo.insertEvents({}, [{ assessment_id: 10, student_id: 2, type: "internet_on", detail: null }, { assessment_id: 10, student_id: 3, type: "internet_on" }]);

  const r = await S.invigilatorRoom({}, repo, { user: T1, groupId: all.id, now: NOW });
  assert.equal(r.date, "2026-12-01");
  assert.deepEqual(r.papers.map((p) => p.id), [10, 11], "offline papers of the day only (online paper left out)");
  const cell = (sid, aid) => r.students.find((s) => s.id === sid).cells[aid];
  assert.equal(cell(1, 10).state, "received");
  assert.equal(cell(1, 10).answered, 1);
  assert.equal(cell(2, 10).state, "downloaded");
  assert.equal(cell(2, 10).late, true, "maths ended at 09:30, answers not received yet");
  assert.equal(cell(2, 10).flags, 1);
  assert.equal(cell(3, 10).state, "not_registered", "Carol does not sit maths");
  assert.equal(cell(3, 11).state, "not_downloaded");
  assert.equal(cell(2, 11).late, false);
  const maths = r.papers.find((p) => p.id === 10);
  assert.deepEqual(maths.summary, { expected: 2, downloaded: 2, received: 1, flagged: 1 });
  assert.equal(maths.status, "ended");
  assert.equal(r.papers.find((p) => p.id === 11).status, "upcoming");
  assert.equal(r.events.length, 2, "events of students in the room");
  // Carol leaves the room: her event is no longer shown to this room's invigilator.
  await S.removeGroupStudents({}, repo, { groupId: all.id, studentIds: [3] });
  const r2 = await S.invigilatorRoom({}, repo, { user: T1, groupId: all.id, now: NOW });
  assert.deepEqual(r2.events.map((e) => e.student_id), [2]);
  assert.equal(db.events.length, 2);
  await S.addGroupStudents({}, repo, { groupId: all.id, studentIds: [3] });

  // A room for the main examination shows only its papers.
  const hall = (await S.createGroup({}, repo, { body: { name: "Hall", main_examination_id: 5 } })).group;
  await S.addGroupStudents({}, repo, { groupId: hall.id, studentIds: [3] });
  const h = await S.invigilatorRoom({}, repo, { user: ADMIN, groupId: hall.id, now: NOW });
  assert.deepEqual(h.papers.map((p) => p.id), [11]);
  // another day
  const other = await S.invigilatorRoom({}, repo, { user: ADMIN, groupId: all.id, date: "2026-12-02", now: NOW });
  assert.equal(other.papers.length, 0);
});

test("student picker and invigilator candidates", async () => {
  const { repo } = fresh();
  const p = await S.studentPicker({}, repo, { className: "Form 3A" });
  assert.deepEqual(p.classes, ["Form 2B", "Form 3A"]);
  assert.deepEqual(p.students.map((s) => s.id), [1, 2]);
  assert.deepEqual((await S.studentPicker({}, repo, { q: "carol" })).students.map((s) => s.id), [3]);
  assert.deepEqual((await S.studentPicker({}, repo, {})).students, [], "nothing until a class or search is given");
  const c = await S.invigilatorCandidates({}, repo);
  assert.deepEqual(c.people.map((x) => `${x.kind}:${x.id}`), ["teacher:21", "teacher:22", "staff:1", "staff:2"]);
});
