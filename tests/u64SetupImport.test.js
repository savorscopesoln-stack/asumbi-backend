/* update 64: the Excel template in the first-sign-in school setup (utils/schoolSetup.js importBatch,
   POST /api/school-setup/import). The browser reads the filled template and sends batches. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u64SetupImport.test.js");
const fs = require("fs");
const path = require("path");
const sql = require("mssql");
const SS = require("../utils/schoolSetup");
const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");

/* A small in-memory school: Classes, Subjects, Teachers, Students, TeacherSubjects. */
function memorySchool(init = {}) {
  const db = {
    Classes: (init.classes || []).map((name, i) => ({ id: i + 1, name })),
    Subjects: (init.subjects || []).map((name, i) => ({ id: i + 1, name })),
    Teachers: (init.teachers || []).map((t, i) => ({ id: i + 1, ...t })),
    Students: (init.students || []).map((s, i) => ({ id: i + 1, ...s })),
    TeacherSubjects: [],
  };
  const next = (t) => (db[t].reduce((m, r) => Math.max(m, r.id), 0) + 1);
  const seen = [];
  const pool = {
    db, seen,
    request() {
      const v = {};
      const r = {
        input(k, _t, val) { v[k] = val === undefined ? _t : val; return r; },
        async query(q) {
          seen.push({ q, v: { ...v } });
          let m;
          if (/IF OBJECT_ID\(N'Classes'/.test(q)) return { recordset: [] };
          if ((m = /IF NOT EXISTS \(SELECT 1 FROM (Classes|Subjects) WHERE/.exec(q))) {
            const t = m[1];
            if (db[t].some((x) => x.name.trim().toLowerCase() === String(v.n).toLowerCase())) return { recordset: [{ a: 0 }] };
            db[t].push({ id: next(t), name: v.n });
            return { recordset: [{ a: 1 }] };
          }
          if ((m = /^SELECT id, name FROM (Classes|Subjects)$/.exec(q.trim()))) return { recordset: db[m[1]].map((x) => ({ ...x })) };
          if (/SELECT TOP 1 id FROM Teachers WHERE staffId/.test(q)) return { recordset: db.Teachers.filter((x) => x.staffId === v.s) };
          if (/SELECT TOP 1 id FROM Students WHERE admissionNo/.test(q)) return { recordset: db.Students.filter((x) => x.admissionNo === v.a) };
          if (/AS n$/m.test(q)) return { recordset: [{ n: db.Students.filter((x) => x.username === v.u).length + db.Teachers.filter((x) => x.username === v.u).length }] };
          if (/INSERT INTO Teachers/.test(q)) {
            const id = next("Teachers");
            db.Teachers.push({ id, name: v.name, staffId: v.staffId, username: v.staffId, subject: v.subject, phone: v.phone, password: v.password });
            return { recordset: [{ id }] };
          }
          if (/INSERT INTO Students/.test(q)) {
            const id = next("Students");
            db.Students.push({ id, name: v.name, admissionNo: v.a, username: v.a, studentClass: v.c, gender: v.g, yearOfStudy: v.y, password: v.p });
            return { recordset: [{ id }] };
          }
          if (/INSERT INTO TeacherSubjects/.test(q)) {
            db.TeacherSubjects.push({ teacher_id: v.t, subject_id: v.s, class_id: v.c });
            return { recordset: [{ a: 1 }] };
          }
          if ((m = /SELECT name FROM (Subjects|Classes) WHERE id/.exec(q))) return { recordset: db[m[1]].filter((x) => x.id === v.id) };
          return { recordset: [] };
        },
      };
      return r;
    },
  };
  return pool;
}
let pw = 0;
const deps = { password: () => `Pw${String(++pw).padStart(8, "0")}` };

test("import: classes and subjects named anywhere are added once; people get one-time passwords", async () => {
  const pool = memorySchool({ classes: ["Grade 7"], subjects: ["Mathematics"] });
  const r = await SS.importBatch(pool, sql, {
    classes: ["Grade 7", "grade 8"],
    subjects: ["English", "mathematics"],
    teachers: [{ row: 2, name: "Dominic Otieno", staffId: "TSC/1001", phone: "0712345678", email: "", subject: "Kiswahili", classes: ["Grade 7", "Grade 9"] }],
    learners: [{ row: 2, name: "Achieng Mary", admissionNo: "ADM/1", className: "Grade 9", gender: "Female", yearOfStudy: 9 },
      { row: 3, name: "Brian Kiprop", admissionNo: "ADM/2", className: "grade 8", gender: "Male", yearOfStudy: 8 }],
  }, deps);
  assert.deepStrictEqual(pool.db.Classes.map((c) => c.name), ["Grade 7", "grade 8", "Grade 9"], "Grade 9 came from a learner and a teacher");
  assert.deepStrictEqual(pool.db.Subjects.map((c) => c.name).sort(), ["English", "Kiswahili", "Mathematics"], "the teacher's subject is added too");
  assert.strictEqual(r.classesAdded, 2);
  assert.strictEqual(r.subjectsAdded, 2);
  assert.strictEqual(r.teachers.length, 1);
  assert.ok(r.teachers[0].ok && r.teachers[0].username === "TSC/1001" && /^Pw\d{8}$/.test(r.teachers[0].password));
  assert.strictEqual(r.teachers[0].assigned, 2, "teaches Kiswahili in Grade 7 and Grade 9");
  assert.strictEqual(pool.db.TeacherSubjects.length, 2);
  assert.ok(r.learners.every((l) => l.ok));
  assert.deepStrictEqual(r.learners.map((l) => l.className), ["Grade 9", "grade 8"], "the class keeps the school's own spelling");
  const t = pool.db.Teachers[0];
  assert.ok(/^\$2[aby]\$/.test(t.password) && t.password !== r.teachers[0].password, "only the hash is stored");
  const ins = pool.seen.find((x) => /INSERT INTO Students/.test(x.q));
  assert.ok(/'student', 1\)/.test(ins.q), "learners must change the password at the first sign-in");
});

test("import: one bad row never stops the others; each comes back with its row number and the reason", async () => {
  const pool = memorySchool({ classes: ["Grade 4"], subjects: ["English"], teachers: [{ name: "Old", staffId: "T1", username: "T1" }] });
  const r = await SS.importBatch(pool, sql, {
    teachers: [
      { row: 2, name: "Jane Akinyi", staffId: "T1", phone: "0712345678", subject: "English" },
      { row: 3, name: "Peter Mwangi", staffId: "T2", phone: "12345", subject: "English" },
      { row: 4, name: "Grace Wanjiru", staffId: "T3", phone: "0722000111", subject: "English" },
    ],
    learners: [
      { row: 2, name: "Otieno Brian", admissionNo: "A1", className: "Grade 4", gender: "boy", yearOfStudy: 4 },
      { row: 3, name: "Kamau John", admissionNo: "A2", className: "", gender: "Male", yearOfStudy: 4 },
      { row: 4, name: "Wafula Ann", admissionNo: "A3", className: "Grade 4", gender: "Female", yearOfStudy: 4 },
    ],
  }, deps);
  assert.deepStrictEqual(r.teachers.map((x) => [x.row, x.ok]), [[2, false], [3, false], [4, true]]);
  assert.ok(/already used/.test(r.teachers[0].error));
  assert.ok(/phone/.test(r.teachers[1].error));
  assert.deepStrictEqual(r.learners.map((x) => [x.row, x.ok]), [[2, false], [3, false], [4, true]]);
  assert.ok(/Male or Female/.test(r.learners[0].error));
  assert.ok(/class/.test(r.learners[1].error));
  assert.ok(!r.teachers[0].password && !r.learners[0].password, "no password for a row that was not added");
});

test("import: a database error on one row is reported plainly and the rest continue", async () => {
  const pool = memorySchool({ classes: ["Grade 4"] });
  const real = pool.request.bind(pool);
  let n = 0;
  pool.request = () => {
    const r = real();
    const q = r.query;
    r.query = async (text) => { if (/INSERT INTO Students/.test(text) && ++n === 1) throw new Error("deadlock"); return q(text); };
    return r;
  };
  const quiet = console.error; console.error = () => {};
  try {
    const r = await SS.importBatch(pool, sql, { learners: [
      { row: 2, name: "Otieno Brian", admissionNo: "A1", className: "Grade 4", gender: "Male", yearOfStudy: 4 },
      { row: 3, name: "Wafula Ann", admissionNo: "A2", className: "Grade 4", gender: "Female", yearOfStudy: 4 },
    ] }, deps);
    assert.deepStrictEqual(r.learners.map((x) => x.ok), [false, true]);
    assert.strictEqual(r.learners[0].error, "Could not save this row. Try again.", "no database text reaches the screen");
  } finally { console.error = quiet; }
});

test("import: limits — at most 50 people per call, and an empty file is refused", async () => {
  const pool = memorySchool();
  const many = Array.from({ length: SS.IMPORT_MAX_PEOPLE + 1 }, (_, i) => ({ row: i + 2, name: "Learner Name", admissionNo: `A${i}`, className: "G1", gender: "Male", yearOfStudy: 1 }));
  await assert.rejects(SS.importBatch(pool, sql, { learners: many }, deps), /at most 50/);
  await assert.rejects(SS.importBatch(pool, sql, {}, deps), /nothing to add/);
  await assert.rejects(SS.importBatch(pool, sql, { teachers: "x", learners: null, classes: [" "], subjects: [] }, deps), /nothing to add/);
  assert.strictEqual(SS.IMPORT_MAX_PEOPLE, 50);
});

test("import: more than 60 class or subject names in one file are all added (the form's limit is 60)", async () => {
  const pool = memorySchool();
  const names = Array.from({ length: 80 }, (_, i) => `Stream ${i + 1}`);
  const r = await SS.importBatch(pool, sql, { classes: names }, deps);
  assert.strictEqual(r.classesAdded, 80);
  await assert.rejects(SS.addClasses(memorySchool(), sql, []), /at least one class/);
});

test("wiring: POST /import is on the admin-only setup router and the frontend uses it in batches", () => {
  const route = read("routes/schoolSetup.js");
  assert.ok(route.includes('router.post("/import", wrap(async (req, res) => {') && route.includes("S.importBatch(req.pool, sql, req.body)"));
  assert.ok(route.indexOf("router.use(protect, adminOnly)") < route.indexOf('router.post("/import"'), "behind protect + adminOnly");
  const fe = fs.readFileSync(path.join(__dirname, "..", "..", "frontend", "src", "components", "setup", "SetupExcelImport.jsx"), "utf8");
  assert.ok(fe.includes('API.post("/school-setup/import"'));
});
