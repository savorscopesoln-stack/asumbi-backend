/* update 66: a mini school's tables are copies of its host's (live: eregi), which can have extra NOT NULL columns
   with no default, e.g. Classes.yearOfStudy. The setup must fill them, or SQL Server refuses:
   "Cannot insert the value NULL into column 'yearOfStudy', table '...Classes'; column does not allow nulls." */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u66SetupRequiredColumns.test.js");
const sql = require("mssql");
const SS = require("../utils/schoolSetup");

/* A host-like school: every table has extra required columns. An INSERT that leaves one out fails like SQL Server. */
const REQUIRED = {
  Classes: [{ name: "yearOfStudy", type: "int", max_length: 4 }, { name: "isActive", type: "bit", max_length: 1 },
    { name: "classCode", type: "nvarchar", max_length: 20 }, { name: "stream", type: "nvarchar", max_length: 100 },
    { name: "createdAt", type: "datetime2", max_length: 8 }],
  Subjects: [{ name: "code", type: "varchar", max_length: 6 }, { name: "category", type: "nvarchar", max_length: 50 },
    { name: "isCompulsory", type: "bit", max_length: 1 }],
  Teachers: [{ name: "gender", type: "nvarchar", max_length: 10 }, { name: "status", type: "nvarchar", max_length: 20 }],
  Students: [{ name: "kcpeMarks", type: "int", max_length: 4 }, { name: "stream", type: "nvarchar", max_length: 50 }],
  TeacherSubjects: [{ name: "academicYear", type: "nvarchar", max_length: 10 }],
};

function hostSchool({ required = REQUIRED, classes = [], subjects = [] } = {}) {
  const db = { Classes: classes.map((name, i) => ({ id: i + 1, name })), Subjects: subjects.map((name, i) => ({ id: i + 1, name })), Teachers: [], Students: [], TeacherSubjects: [] };
  const inserts = [];
  let colReads = 0;
  const pool = {
    db, inserts, get colReads() { return colReads; },
    request() {
      const v = {};
      const r = {
        input(k, _t, val) { v[k] = val === undefined ? _t : val; return r; },
        async query(q) {
          let m;
          if (/FROM sys\.columns c/.test(q)) { colReads++; return { recordset: (required[v.tbl] || []).map((c) => ({ ...c })) }; }
          if ((m = /INSERT INTO (\w+) \(([^)]*)\)\s*(?:OUTPUT inserted\.id )?VALUES \(([^)]*)\)/.exec(q))) {
            const [, table, colList, valList] = m;
            const cols = colList.split(",").map((s) => s.trim().replace(/^\[|\]$/g, ""));
            const vals = valList.split(",").map((s) => s.trim());
            assert.strictEqual(cols.length, vals.length, `${table}: columns and values line up`);
            for (const c of required[table] || []) {
              if (!cols.includes(c.name)) throw new Error(`Cannot insert the value NULL into column '${c.name}', table 'eregi.mini_doravoacademy.${table}'; column does not allow nulls. INSERT fails.`);
            }
            const row = {};
            cols.forEach((c, i) => { const p = vals[i]; row[c] = p.startsWith("@") ? v[p.slice(1)] : p.replace(/^'|'$/g, ""); });
            if (table === "Classes" || table === "Subjects") {
              if (db[table].some((x) => x.name.toLowerCase() === String(v.n).toLowerCase())) return { recordset: [{ a: 0 }] };
            }
            row.id = db[table].length + 1;
            db[table].push(row);
            inserts.push({ table, row });
            return { recordset: [{ id: row.id, a: 1 }] };
          }
          if (/IF NOT EXISTS \(SELECT 1 FROM (Classes|Subjects) WHERE/.test(q)) return { recordset: [{ a: 0 }] };
          if ((m = /^SELECT id, name FROM (Classes|Subjects)$/.exec(q.trim()))) return { recordset: db[m[1]].map((x) => ({ id: x.id, name: x.name })) };
          if ((m = /SELECT name FROM (Subjects|Classes) WHERE id/.exec(q))) return { recordset: db[m[1]].filter((x) => x.id === v.id) };
          if (/AS n$/m.test(q)) return { recordset: [{ n: 0 }] };
          return { recordset: [] };
        },
      };
      return r;
    },
  };
  return pool;
}
const deps = { password: () => "Pw12345678" };

test("classes: the host's required columns are filled (yearOfStudy from the class name)", async () => {
  const pool = hostSchool();
  const r = await SS.addClasses(pool, sql, ["Grade 7", "Form 2 East", "PP1", "Nursery"]);
  assert.strictEqual(r.added, 4);
  const rows = pool.db.Classes;
  assert.deepStrictEqual(rows.map((c) => c.yearOfStudy), [7, 2, 1, 1], "the number in the name, else 1");
  assert.ok(rows.every((c) => c.isActive === true), "a new class is active");
  assert.strictEqual(rows[0].classCode, "GRADE7");
  assert.strictEqual(rows[1].stream, "Form 2 East");
  assert.ok(rows.every((c) => c.createdAt instanceof Date));
});

test("subjects: required text is cut to the column size; other flags off", async () => {
  const pool = hostSchool();
  await SS.addSubjects(pool, sql, ["Mathematics", "Christian Religious Education"]);
  assert.deepStrictEqual(pool.db.Subjects.map((s) => s.code), ["MATHEM", "CHRIST"], "varchar(6)");
  assert.deepStrictEqual(pool.db.Subjects.map((s) => s.category), ["", ""]);
  assert.deepStrictEqual(pool.db.Subjects.map((s) => s.isCompulsory), [false, false]);
});

test("teacher, teaching assignment and learner inserts fill the host's required columns too", async () => {
  const pool = hostSchool({ classes: [], subjects: [] });
  await SS.addClasses(pool, sql, ["Grade 8"]);
  await SS.addSubjects(pool, sql, ["English"]);
  const t = await SS.addTeacher(pool, sql, { name: "Dominic Otieno", staffId: "TSC1", phone: "0712345678", subject: "English", teaches: [{ subjectId: 1, classId: 1 }] }, deps);
  assert.strictEqual(t.assigned, 1);
  assert.strictEqual(pool.db.Teachers[0].status, "Active");
  assert.strictEqual(pool.db.Teachers[0].gender, "");
  assert.strictEqual(pool.db.TeacherSubjects[0].academicYear, String(new Date().getFullYear()), "an academic year is this year");
  const l = await SS.addLearner(pool, sql, { name: "Achieng Mary", admissionNo: "A1", classId: 1, gender: "Female", yearOfStudy: 8 }, deps);
  assert.strictEqual(l.className, "Grade 8");
  assert.strictEqual(pool.db.Students[0].kcpeMarks, 0);
  assert.strictEqual(pool.db.Students[0].stream, "Grade 8");
});

test("the Excel import works on a host-like school (the live failure)", async () => {
  const pool = hostSchool();
  const r = await SS.importBatch(pool, sql, {
    classes: ["Grade 7"], subjects: ["English"],
    teachers: [{ row: 2, name: "Ruth Akinyi", staffId: "T9", phone: "0722000000", subject: "Kiswahili", classes: ["Grade 7"] }],
    learners: [{ row: 2, name: "Brian Kiprop", admissionNo: "B2", className: "Grade 9", gender: "Male", yearOfStudy: 9 }],
  }, deps);
  assert.ok(r.teachers[0].ok, JSON.stringify(r.teachers[0]));
  assert.ok(r.learners[0].ok, JSON.stringify(r.learners[0]));
  assert.deepStrictEqual(pool.db.Classes.map((c) => [c.name, c.yearOfStudy]), [["Grade 7", 7], ["Grade 9", 9]]);
});

test("a plain school (no extra required columns) inserts exactly as before; columns are read once per table", async () => {
  const pool = hostSchool({ required: {} });
  await SS.addClasses(pool, sql, ["Grade 1", "Grade 2", "Grade 3"]);
  assert.deepStrictEqual(Object.keys(pool.db.Classes[0]).sort(), ["id", "name"]);
  assert.strictEqual(pool.colReads, 1, "cached for the pool");
});

test("fillValue: types and names", () => {
  const f = (name, type, max_length = 100, ctx = { name: "Grade 10 West", className: "Grade 10 West" }) => SS.fillValue({ name, type, max_length }, ctx);
  assert.strictEqual(f("yearOfStudy", "int"), 10);
  assert.strictEqual(f("level", "nvarchar"), "10");
  assert.strictEqual(f("capacity", "int"), 0);
  assert.strictEqual(f("enabled", "bit"), true);
  assert.strictEqual(f("isDeleted", "bit"), false);
  assert.strictEqual(f("status", "varchar"), "Active");
  assert.strictEqual(f("displayName", "nvarchar", 10), "Grade");
  assert.strictEqual(f("notes", "nvarchar", -1), "");
  assert.strictEqual(f("academicYear", "int"), new Date().getFullYear());
  assert.strictEqual(f("remarks", "nvarchar"), "", "an unknown text column gets an empty value, not NULL");
  assert.ok(/^[0-9a-f-]{36}$/.test(f("rowGuid", "uniqueidentifier")));
  assert.strictEqual(f("photo", "varbinary"), undefined, "unknown types are left alone");
  assert.strictEqual(SS.yearFromClass("Year 13"), 13);
  assert.strictEqual(SS.yearFromClass("Class 45"), 1);
});
