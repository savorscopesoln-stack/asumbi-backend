/* POST /api/promote-years (utils/promoteYear.js). Bug: the dashboard promised "Move every student up one
   year of study? Final-year students will be marked as graduated." but only the graduation half ran, so
   Year 1 and Year 2 never moved up. D17: final year from School Settings; no second run within 6 months.
   In-memory fake of the mssql Transaction/Request API (no SQL Server here). */
const { suite, test, assert } = require("./helpers/tinytest");
suite("promoteYear.test.js");
const { promoteYear } = require("../utils/promoteYear");

function fakeSql(students, { failOn, settings = {} } = {}) {
  const db = { students: students.map((s) => ({ ...s })), graduations: [], settings: { ...settings }, committed: false, rolledBack: false, log: [] };
  let snapshot = null;
  class Transaction { constructor() {} async begin() { snapshot = JSON.stringify([db.students, db.graduations, db.settings]); }
    async commit() { db.committed = true; } async rollback() { [db.students, db.graduations, db.settings] = JSON.parse(snapshot); db.rolledBack = true; } }
  class Request {
    constructor(tx) { assert.ok(tx instanceof Transaction, "every statement runs inside the transaction"); this.p = {}; }
    input(n, _t, v) { this.p[n] = v; return this; }
    async query(q) {
      db.log.push(q);
      if (failOn && failOn.test(q)) throw new Error("boom");
      if (/ALTER TABLE SchoolSettings ADD finalYear/.test(q)) return {};
      if (/SELECT TOP 1 finalYear, lastPromotedAt FROM SchoolSettings/.test(q)) return { recordset: [{ ...db.settings }] };
      if (/UPDATE SchoolSettings SET lastPromotedAt/.test(q)) { db.settings.lastPromotedAt = "NOW"; return { rowsAffected: [1] }; }
      if (/SELECT id, name, admissionNo, studentClass FROM Students[\s\S]*yearOfStudy >= @finalYear/.test(q)) return { recordset: db.students.filter((s) => s.yearOfStudy >= this.p.finalYear && s.status === "active").map((s) => ({ ...s })) };
      if (/INSERT INTO Graduations/.test(q)) {
        if (!db.graduations.some((g) => g.studentId === this.p.studentId)) db.graduations.push({ studentId: this.p.studentId, graduationYear: this.p.graduationYear });
        db.students.find((s) => s.id === this.p.studentId).status = "graduated"; return { rowsAffected: [1, 1] };
      }
      if (/SET yearOfStudy = yearOfStudy \+ 1[\s\S]*yearOfStudy < @finalYear/.test(q)) { let n = 0; for (const s of db.students) if (s.status === "active" && s.yearOfStudy >= 1 && s.yearOfStudy < this.p.finalYear) { s.yearOfStudy += 1; n += 1; } return { rowsAffected: [n] }; }
      throw new Error("unexpected query " + q);
    }
  }
  return { db, sql: { Transaction, Request, Int: "Int", NVarChar: "NVarChar" } };
}
const roster = () => [
  { id: 1, name: "A", admissionNo: "1", studentClass: "A", yearOfStudy: 1, status: "active" },
  { id: 2, name: "B", admissionNo: "2", studentClass: "A", yearOfStudy: 2, status: "active" },
  { id: 3, name: "O'Brien", admissionNo: "3", studentClass: "A", yearOfStudy: 3, status: "active" },
  { id: 4, name: "D", admissionNo: "4", studentClass: "A", yearOfStudy: 3, status: "graduated" },
  { id: 5, name: "E", admissionNo: "5", studentClass: "A", yearOfStudy: 1, status: "Inactive" },
];

test("promote year: Year 1 -> 2, Year 2 -> 3, active Year 3 graduated (once); graduated/inactive untouched; committed", async () => {
  const { db, sql } = fakeSql(roster());
  const r = await promoteYear({}, sql);
  assert.deepStrictEqual(r, { promoted: 2, graduated: 1, finalYear: 3 });
  const by = Object.fromEntries(db.students.map((s) => [s.id, [s.yearOfStudy, s.status]]));
  assert.deepStrictEqual(by, { 1: [2, "active"], 2: [3, "active"], 3: [3, "graduated"], 4: [3, "graduated"], 5: [1, "Inactive"] });
  assert.deepStrictEqual(db.graduations.map((g) => g.studentId), [3]);
  assert.ok(db.committed && !db.rolledBack);
  assert.strictEqual(db.settings.lastPromotedAt, "NOW", "promotion date stored");
  const gradSel = db.log.find((q) => /FROM Students WITH/.test(q));
  assert.ok(gradSel.includes("status = 'active'"), "earlier graduates are not re-selected");
  assert.ok(db.log.indexOf(db.log.find((q) => /INSERT INTO Graduations/.test(q))) < db.log.indexOf(db.log.find((q) => /yearOfStudy \+ 1/.test(q))), "graduate the final year BEFORE moving the year below up");
  assert.ok(!db.log.some((q) => q.includes("O'Brien")), "names are parameters, never in the SQL text");
});

test("promote year: a failure part-way rolls everything back and rethrows", async () => {
  const { db, sql } = fakeSql(roster(), { failOn: /yearOfStudy \+ 1/ });
  let err = null; try { await promoteYear({}, sql); } catch (e) { err = e; }
  assert.ok(err && db.rolledBack && !db.committed);
  assert.deepStrictEqual(db.students.map((s) => s.status), roster().map((s) => s.status), "graduation undone too");
  assert.strictEqual(db.graduations.length, 0);
  assert.ok(!db.settings.lastPromotedAt, "promotion date not stored either");
});

test("D17: final year comes from School Settings (2-year and 4-year programmes)", async () => {
  const two = fakeSql(roster(), { settings: { finalYear: 2 } });
  const r2 = await promoteYear({}, two.sql);
  assert.deepStrictEqual([r2.promoted, r2.graduated, r2.finalYear], [1, 2, 2]);
  assert.deepStrictEqual(two.db.students.filter((s) => s.status === "graduated").map((s) => s.id).sort(), [2, 3, 4]);
  const four = fakeSql(roster(), { settings: { finalYear: 4 } });
  const r4 = await promoteYear({}, four.sql);
  assert.deepStrictEqual([r4.promoted, r4.graduated], [3, 0]);
  assert.strictEqual(four.db.students.find((s) => s.id === 3).yearOfStudy, 4);
  const junk = fakeSql(roster(), { settings: { finalYear: 99 } });
  assert.strictEqual((await promoteYear({}, junk.sql)).finalYear, 3, "out-of-range value falls back to 3");
});

test("D17: a second promotion within 6 months is refused and changes nothing; after 6 months it runs", async () => {
  const now = new Date("2026-12-01T10:00:00Z");
  const soon = fakeSql(roster(), { settings: { lastPromotedAt: "2026-09-01T10:00:00Z" } });
  let err = null; try { await promoteYear({}, soon.sql, { now }); } catch (e) { err = e; }
  assert.strictEqual(err && err.code, "TOO_SOON"); assert.ok(err.nextAllowedAt instanceof Date);
  assert.ok(soon.db.rolledBack && !soon.db.committed);
  assert.deepStrictEqual(soon.db.students, roster());
  const later = fakeSql(roster(), { settings: { lastPromotedAt: "2026-01-15T10:00:00Z" } });
  assert.strictEqual((await promoteYear({}, later.sql, { now })).promoted, 2);
});

test("server.js route delegates to utils/promoteYear and turns TOO_SOON into a clear 409", () => {
  const src = require("fs").readFileSync(require("path").join(__dirname, "..", "server.js"), "utf8");
  const i = src.indexOf('app.post("/api/promote-years"'); const body = src.slice(i, src.indexOf("\n});", i));
  assert.ok(i > 0 && /require\("\.\/utils\/promoteYear"\)\.promoteYear\(req\.pool, sql\)/.test(body) && !/SELECT \* FROM Students WHERE yearOfStudy = 3/.test(body));
  assert.ok(/TOO_SOON/.test(body) && /409/.test(body));
});
