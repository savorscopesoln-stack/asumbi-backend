/* Round 7: full student admission (utils/admissions.js, routes/admissions.js) — admission number auto / manual /
   later, login ID when the number is left for later, hostel bed allocation rules, validation, access + licence. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("admissions.test.js");
const http = require("http");
const express = require("express");
const { makeMockPool } = require("./helpers/mockPool");
const adm = require("../utils/admissions");

const SETTINGS = { default_mode: "auto", prefix: "ADM", separator: "/", include_year: 1, digits: 4, start_number: 1 };
const BODY = {
  name: "Jane Wanjiku", gender: "Female", studentClass: "Form 1 East", yearOfStudy: "1",
  guardian1_name: "Mary Wanjiku", guardian1_phone: "0712345678", date_of_birth: "2012-04-01", birth_cert_no: "BC123",
};

function poolFor({ used = 41, counter = 42, taken = [], usernames = [], nullable = 1, hostel = null, rooms = [], occ = [] } = {}) {
  const state = { students: [], details: [], allocations: [], vacated: 0, counterFloor: null };
  const { pool, log } = makeMockPool([
    ["SELECT TOP 1 * FROM dbo.admission_settings", () => [SETTINGS]],
    ["SELECT MAX(TRY_CAST", () => [{ n: used }]],
    ["INSERT INTO dbo.admission_counters", (inp) => { state.counterFloor = inp.f; return [{ n: Math.max(counter, inp.f + 1) }]; }],
    ["SELECT last_number FROM dbo.admission_counters", () => [{ last_number: counter - 1 }]],
    ["SELECT TOP 1 id FROM Students WHERE admissionNo = @a", (inp) => (taken.includes(inp.a) ? [{ id: 5 }] : [])],
    ["SELECT (SELECT COUNT(*) FROM Students WHERE username = @u", (inp) => [{ n: usernames.includes(inp.u) ? 1 : 0 }]],
    ["COLUMNPROPERTY", () => [{ n: nullable }]],
    ["INSERT INTO Students", (inp) => { state.students.push({ ...inp }); return [{ id: 77 }]; }],
    ["INSERT INTO dbo.student_admission_details", (inp) => { state.details.push({ ...inp }); return []; }],
    ["SELECT id, name, gender, active FROM dbo.hostels WHERE id = @h", () => (hostel ? [hostel] : [])],
    ["FROM dbo.hostel_rooms r WHERE r.hostel_id = @h AND r.active = 1", () => rooms],
    ["FROM dbo.hostel_allocations WITH (UPDLOCK, HOLDLOCK)", () => occ],
    ["UPDATE dbo.hostel_allocations SET status = N'vacated'", () => { state.vacated += 1; return []; }],
    ["INSERT INTO dbo.hostel_allocations", (inp) => { state.allocations.push({ ...inp }); return []; }],
  ]);
  return { pool, log, state };
}
const hash = async (p) => `hashed:${p}`;

test("number pattern: base, padding, plain numbers", () => {
  const s = adm.settingsRow(SETTINGS);
  assert.strictEqual(adm.formatAdmissionNo(s, 2026, 42), "ADM/2026/0042");
  assert.strictEqual(adm.numberBase(s, 2026), "ADM/2026/");
  const plain = adm.settingsRow({ prefix: "", include_year: 0, digits: 0, separator: "/" });
  assert.strictEqual(adm.formatAdmissionNo(plain, 2026, 4521), "4521");
  assert.strictEqual(adm.numberBase(plain, 2026), "");
  const dash = adm.settingsRow({ prefix: "SCH", include_year: 0, digits: 5, separator: "-" });
  assert.strictEqual(adm.formatAdmissionNo(dash, 2026, 7), "SCH-00007");
  assert.strictEqual(adm.settingsRow({ prefix: "A B<script>", separator: "|" }).prefix, "ABscript", "prefix sanitised");
  assert.strictEqual(adm.settingsRow({ separator: "|" }).separator, "/", "unknown separator falls back");
  assert.ok(/^S26[A-HJ-NP-Z2-9]{6}$/.test(adm.newLoginId(2026)));
});

test("parseAdmission: required fields, phone/email/date checks, number modes", () => {
  const p = adm.parseAdmission({ ...BODY, residence: "boarder", hostel_id: "3", bed_no: "2" });
  assert.strictEqual(p.student.yearOfStudy, 1);
  assert.strictEqual(p.numberMode, "auto");
  assert.deepStrictEqual(p.hostel, { hostelId: 3, roomId: null, bedNo: 2 });
  assert.strictEqual(adm.parseAdmission({ ...BODY, hostel_id: "3" }).hostel, null, "day scholars get no bed");
  assert.throws(() => adm.parseAdmission({ ...BODY, name: "" }), /full name/);
  assert.throws(() => adm.parseAdmission({ ...BODY, guardian1_phone: "12345" }), /parent \/ guardian phone/);
  assert.throws(() => adm.parseAdmission({ ...BODY, email: "nope" }), /valid student email/);
  assert.throws(() => adm.parseAdmission({ ...BODY, date_of_birth: "2999-01-01" }), /in the past/);
  assert.throws(() => adm.parseAdmission({ ...BODY, number_mode: "manual" }), /Type the admission number/);
  assert.throws(() => adm.parseAdmission({ ...BODY, number_mode: "manual", admissionNo: "A 1;DROP" }), /letters, digits/);
  assert.strictEqual(adm.parseAdmission({ ...BODY, number_mode: "later" }).numberMode, "later");
  assert.strictEqual(adm.parseAdmission({ ...BODY, blood_group: "Z" }).details.blood_group, null);
});

test("admit: auto number continues after the highest existing one; admission no. is the login", async () => {
  const { pool, state } = poolFor({ used: 41, counter: 1 });
  const out = await adm.admitStudent(pool, adm.parseAdmission(BODY), { photoUrl: "/uploads/p.jpg", by: "admin", hashPassword: hash, year: 2026 });
  assert.strictEqual(state.counterFloor, 41, "floor = highest number already in Students");
  assert.strictEqual(out.admissionNo, "ADM/2026/0042");
  assert.strictEqual(out.username, "ADM/2026/0042");
  assert.strictEqual(out.pending, false);
  assert.strictEqual(state.students[0].adm, "ADM/2026/0042");
  assert.strictEqual(state.students[0].pw, `hashed:${out.password}`);
  assert.strictEqual(state.details[0].sid, 77);
  assert.strictEqual(state.details[0].birth_cert_no, "BC123");
  assert.strictEqual(state.details[0].pend, 0);
});

test("admit: auto skips a number someone typed in by hand", async () => {
  adm.resetCaches();
  const { pool } = poolFor({ used: 0, counter: 5, taken: ["ADM/2026/0005"] });
  const out = await adm.admitStudent(pool, adm.parseAdmission(BODY), { photoUrl: "/p", hashPassword: hash, year: 2026 });
  assert.strictEqual(out.admissionNo, "ADM/2026/0006");
});

test("admit: manual number must be unused", async () => {
  adm.resetCaches();
  const ok = poolFor();
  const out = await adm.admitStudent(ok.pool, adm.parseAdmission({ ...BODY, number_mode: "manual", admissionNo: "4521" }), { photoUrl: "/p", hashPassword: hash });
  assert.strictEqual(out.admissionNo, "4521");
  const dup = poolFor({ taken: ["4521"] });
  await assert.rejects(adm.admitStudent(dup.pool, adm.parseAdmission({ ...BODY, number_mode: "manual", admissionNo: "4521" }), { photoUrl: "/p", hashPassword: hash }), /already in use/);
  const login = poolFor({ usernames: ["4522"] });
  await assert.rejects(adm.admitStudent(login.pool, adm.parseAdmission({ ...BODY, number_mode: "manual", admissionNo: "4522" }), { photoUrl: "/p", hashPassword: hash }), /login name 4522/);
});

test("admit: number left for later -> NULL admission no. + generated login ID (placeholder when the column is NOT NULL)", async () => {
  adm.resetCaches();
  const a = poolFor({ nullable: 1 });
  const out = await adm.admitStudent(a.pool, adm.parseAdmission({ ...BODY, number_mode: "later" }), { photoUrl: "/p", hashPassword: hash, year: 2026 });
  assert.strictEqual(out.admissionNo, null);
  assert.strictEqual(out.pending, true);
  assert.ok(/^S26/.test(out.username));
  assert.strictEqual(a.state.students[0].adm, null);
  assert.strictEqual(a.state.details[0].pend, 1);
  assert.strictEqual(a.state.details[0].tu, out.username, "generated login remembered so it can switch later");
  adm.resetCaches();
  const b = poolFor({ nullable: 0 });
  const out2 = await adm.admitStudent(b.pool, adm.parseAdmission({ ...BODY, number_mode: "later" }), { photoUrl: "/p", hashPassword: hash, year: 2026 });
  assert.strictEqual(b.state.students[0].adm, `PENDING-${out2.username}`);
  adm.resetCaches();
});

test("admit with hostel: first free bed, chosen bed, gender rule, full hostel", async () => {
  const hostel = { id: 3, name: "Nyayo", gender: "female", active: 1 };
  const rooms = [{ id: 10, name: "Room 1", beds: 2 }, { id: 11, name: "Room 2", beds: 4 }];
  const occ = [{ room_id: 10, bed_no: 1 }, { room_id: 10, bed_no: 2 }, { room_id: 11, bed_no: 1 }];
  let t = poolFor({ hostel, rooms, occ });
  let out = await adm.admitStudent(t.pool, adm.parseAdmission({ ...BODY, residence: "boarder", hostel_id: 3 }), { photoUrl: "/p", hashPassword: hash });
  assert.deepStrictEqual(out.allocation, { hostel_id: 3, hostel: "Nyayo", room_id: 11, room: "Room 2", bed_no: 2 });
  assert.strictEqual(t.state.allocations[0].b, 2);

  t = poolFor({ hostel, rooms, occ });
  out = await adm.admitStudent(t.pool, adm.parseAdmission({ ...BODY, residence: "boarder", hostel_id: 3, room_id: 11, bed_no: 4 }), { photoUrl: "/p", hashPassword: hash });
  assert.strictEqual(out.allocation.bed_no, 4);

  t = poolFor({ hostel, rooms, occ });
  await assert.rejects(adm.admitStudent(t.pool, adm.parseAdmission({ ...BODY, residence: "boarder", hostel_id: 3, room_id: 10, bed_no: 1 }), { photoUrl: "/p", hashPassword: hash }), /already taken/);
  t = poolFor({ hostel, rooms, occ });
  await assert.rejects(adm.admitStudent(t.pool, adm.parseAdmission({ ...BODY, residence: "boarder", hostel_id: 3, room_id: 11, bed_no: 9 }), { photoUrl: "/p", hashPassword: hash }), /beds 1 to 4/);
  t = poolFor({ hostel, rooms, occ });
  await assert.rejects(adm.admitStudent(t.pool, adm.parseAdmission({ ...BODY, gender: "Male", residence: "boarder", hostel_id: 3 }), { photoUrl: "/p", hashPassword: hash }), /girls' hostel/);
  t = poolFor({ hostel, rooms: [rooms[0]], occ });
  await assert.rejects(adm.admitStudent(t.pool, adm.parseAdmission({ ...BODY, residence: "boarder", hostel_id: 3 }), { photoUrl: "/p", hashPassword: hash }), /no free beds/);
  t = poolFor({ hostel, rooms, occ });
  out = await adm.admitStudent(t.pool, adm.parseAdmission({ ...BODY, residence: "boarder", hostel_id: 3 }), { photoUrl: "/p", hashPassword: hash, hostelsAllowed: false });
  assert.strictEqual(out.allocation, null, "no Boarding module: no allocation");
  assert.ok(adm.genderFits("mixed", "Male") && adm.genderFits("male", "Male") && !adm.genderFits("male", "Female"));
});

test("assign a number later: auto, switches the generated login to the admission no.", async () => {
  const { pool, log } = makeMockPool([
    ["FROM Students s LEFT JOIN dbo.student_admission_details d ON d.student_id = s.id WHERE s.id = @id", () => [{ id: 77, username: "S26ABCDEF", admissionNo: null, admission_no_pending: 1, temp_username: "S26ABCDEF" }]],
    ["SELECT TOP 1 * FROM dbo.admission_settings", () => [SETTINGS]],
    ["SELECT MAX(TRY_CAST", () => [{ n: 9 }]],
    ["INSERT INTO dbo.admission_counters", (inp) => [{ n: inp.f + 1 }]],
    ["SELECT TOP 1 id FROM Students WHERE admissionNo = @a", () => []],
    ["SELECT (SELECT COUNT(*) FROM Students WHERE username = @u", () => [{ n: 0 }]],
    ["UPDATE Students SET admissionNo = @a, username = @u", () => []],
  ]);
  const out = await adm.assignAdmissionNumber(pool, 77, { mode: "auto" }, "admin", 2026);
  assert.deepStrictEqual(out, { id: 77, admissionNo: "ADM/2026/0010", username: "ADM/2026/0010", usernameChanged: true });
  assert.ok(log.some((l) => l.matched === "UPDATE Students SET admissionNo = @a, username = @u" && l.inputs.u === "ADM/2026/0010"));

  const done = makeMockPool([["FROM Students s LEFT JOIN dbo.student_admission_details d ON d.student_id = s.id WHERE s.id = @id", () => [{ id: 5, username: "A1", admissionNo: "A1", admission_no_pending: 0 }]]]);
  await assert.rejects(adm.assignAdmissionNumber(done.pool, 5, { mode: "auto" }, "admin"), /already has an admission number/);
});

/* ---------------- routes ---------------- */
function listen(app) {
  return new Promise((resolve) => { const srv = http.createServer(app).listen(0, "127.0.0.1", () => resolve({ srv, base: `http://127.0.0.1:${srv.address().port}` })); });
}
function appWith({ boarding = true, lib = {} } = {}) {
  const calls = [];
  const fakeAuth = {
    protect: (req, res, next) => { const [role, id] = String(req.headers["x-test-user"] || "").split(":"); if (!role) return res.status(401).json({}); req.user = { role, id: Number(id), username: role }; next(); },
    requirePage: (page) => (req, res, next) => (req.user.role === "admin" && page === "Registration" ? next() : res.status(403).json({ message: "forbidden" })),
  };
  const photos = {
    runPhotoUpload: async (req) => { if (req.headers["x-photo"]) req.file = { filename: "p.jpg" }; req.body = JSON.parse(req.headers["x-body"] || "{}"); },
    photoUrlFor: (f) => `/uploads/photos/${f}`,
    deletePhotoByUrl: (u) => calls.push(["deletePhoto", u]),
  };
  const fakeLib = {
    ...adm,
    previewNextNumber: async () => ({ next: "ADM/2026/0042", settings: adm.settingsRow(SETTINGS) }),
    hostelsWithRooms: async () => [{ id: 3, name: "Nyayo" }],
    admitStudent: async (pool, parsed, opts) => { calls.push(["admit", parsed, opts]); return { id: 77, admissionNo: "ADM/2026/0042", pending: false, username: "ADM/2026/0042", password: "pw123456", allocation: null }; },
    ...lib,
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.pool = {}; req.tenant = "t"; next(); });
  app.use("/api/admissions", require("../routes/admissions")({ auth: fakeAuth, photos, boardingOn: async () => boarding, classes: async () => [{ id: 1, name: "Form 1 East" }], hashPassword: hash, lib: fakeLib }));
  return { app, calls };
}

test("routes: Registration page required; meta reports the boarding licence; photo required; admit returns credentials once", async () => {
  const { app, calls } = appWith({ boarding: false });
  const { srv, base } = await listen(app);
  try {
    const call = (p, u, o = {}) => fetch(base + p, { ...o, headers: { "Content-Type": "application/json", "x-test-user": u, ...(o.headers || {}) } });
    assert.strictEqual((await call("/api/admissions/meta", "teacher:1")).status, 403);
    const meta = await (await call("/api/admissions/meta", "admin:1")).json();
    assert.strictEqual(meta.boarding, false);
    assert.deepStrictEqual(meta.hostels, [], "no hostels listed without the module");
    assert.strictEqual(meta.nextNumber, "ADM/2026/0042");
    assert.strictEqual((await call("/api/admissions/hostels/list", "admin:1")).status, 403, "hostel admin needs Boarding");

    let r = await call("/api/admissions", "admin:1", { method: "POST", headers: { "x-body": JSON.stringify(BODY) } });
    assert.strictEqual(r.status, 400);
    assert.match((await r.json()).message, /passport photo/);

    r = await call("/api/admissions", "admin:1", { method: "POST", headers: { "x-photo": "1", "x-body": JSON.stringify({ ...BODY, name: "" }) } });
    assert.strictEqual(r.status, 400);
    assert.ok(calls.some((c) => c[0] === "deletePhoto"), "the uploaded photo is removed when admission fails");

    r = await call("/api/admissions", "admin:1", { method: "POST", headers: { "x-photo": "1", "x-body": JSON.stringify({ ...BODY, residence: "boarder", hostel_id: 3 }) } });
    assert.strictEqual(r.status, 403, "hostel chosen but Boarding not licensed");

    r = await call("/api/admissions", "admin:1", { method: "POST", headers: { "x-photo": "1", "x-body": JSON.stringify(BODY) } });
    assert.strictEqual(r.status, 201);
    const body = await r.json();
    assert.deepStrictEqual(body.credentials, { username: "ADM/2026/0042", password: "pw123456" });
    const admit = calls.find((c) => c[0] === "admit");
    assert.strictEqual(admit[2].photoUrl, "/uploads/photos/p.jpg");
    assert.strictEqual(admit[2].by, "admin");
    assert.strictEqual((await call("/api/admissions/abc", "admin:1")).status, 400, "non-numeric id");
  } finally { srv.close(); }
});

test("routes: duplicate key from SQL Server becomes a clear 409", async () => {
  const { app } = appWith({ lib: { admitStudent: async () => { throw Object.assign(new Error("Violation of UNIQUE KEY"), { number: 2627 }); } } });
  const { srv, base } = await listen(app);
  try {
    const r = await fetch(base + "/api/admissions", { method: "POST", headers: { "x-test-user": "admin:1", "x-photo": "1", "x-body": JSON.stringify(BODY) } });
    assert.strictEqual(r.status, 409);
    assert.match((await r.json()).message, /already exists/);
  } finally { srv.close(); }
});
