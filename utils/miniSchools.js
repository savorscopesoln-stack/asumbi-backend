/* =========================================================================
   Update 53 — MOCK SCHOOL + MINI SCHOOLS (demo / testing only)
   Doravo Finance marks one school's database as a MOCK school (Finance ›
   Schools, typing the school key to confirm). Inside it Finance creates
   MINI SCHOOLS: a name, an institution type (Primary, Junior, Senior,
   TVET, TTC, Cambridge, IB, …) and an optional motto, and puts some of the
   EXISTING teachers, students and office accounts in each one.
   Nothing is cleared or copied: the people, their usernames and passwords stay
   exactly as they are. When a member signs in, the app (and every
   server-made report, transcript, receipt) shows the mini school's name and
   type instead of the real school's, so one database demonstrates every
   school type. Removing a mini school only ends the grouping (people stay);
   a removed mini school can be restored for 30 days.
   Classes, marks and other records are shared across the whole mock
   database: a mini school changes the name and type, not the data.

   Tables, in that school's own database:
     pf_mini_schools          id, name, institution_type, institution_options, motto, created/removed
     pf_mini_school_members   (source, person_id) -> mini_id   (one mini school per person)
   The mock flag lives in the central school list (pf_mock_schools).
========================================================================= */
const { AsyncLocalStorage } = require("async_hooks");
const IP = require("./institutionProfiles");

const SOURCES = ["Users", "Students", "Teachers"];
const KEEP_REMOVED_DAYS = 30;
const SCHEMA = [
  `IF OBJECT_ID(N'pf_mini_schools', N'U') IS NULL
  CREATE TABLE pf_mini_schools (
    id INT IDENTITY(1,1) PRIMARY KEY,
    name NVARCHAR(160) NOT NULL,
    institution_type NVARCHAR(30) NOT NULL,
    institution_options NVARCHAR(400) NULL,
    motto NVARCHAR(200) NULL,
    created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    created_by NVARCHAR(120) NULL,
    removed_at DATETIME2 NULL)`,
  `IF OBJECT_ID(N'pf_mini_school_members', N'U') IS NULL
  CREATE TABLE pf_mini_school_members (
    source NVARCHAR(16) NOT NULL,
    person_id INT NOT NULL,
    mini_id INT NOT NULL,
    added_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    CONSTRAINT PK_pf_mini_school_members PRIMARY KEY (source, person_id))`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_pf_mini_school_members_mini' AND object_id = OBJECT_ID(N'pf_mini_school_members'))
  CREATE INDEX IX_pf_mini_school_members_mini ON pf_mini_school_members (mini_id)`,
];

/* ---------------- the request's mini school (set by server.js) ---------------- */
const store = new AsyncLocalStorage();
const runWithMini = (mini, fn) => (mini ? store.run(mini, fn) : fn());
const currentMini = () => store.getStore() || null;

/* A SchoolSettings row as the current mini school's member sees it (unchanged for everyone else). */
function overlaySettings(row, mini = currentMini()) {
  if (!mini) return row;
  const out = { ...(row || {}) };
  out.institutionType = mini.institutionType;
  out.institutionOptions = mini.institutionOptions || null;
  out.curriculumOptions = null; // the type's defaults
  out.schoolName = mini.name;
  if (mini.motto) out.motto = mini.motto;
  out.miniSchool = { id: mini.id, name: mini.name, type: mini.institutionType };
  return out;
}

/* ---------------- membership cache (per school, short-lived) ---------------- */
const cache = new Map(); // tenant -> { at, byPerson: Map("Students:12" -> mini) }
const TTL = () => (process.env.MINI_SCHOOL_CACHE_MS ? parseInt(process.env.MINI_SCHOOL_CACHE_MS, 10) : 30000);
const ensured = new WeakSet();
async function ensureSchema(pool) {
  if (ensured.has(pool)) return;
  for (const q of SCHEMA) await pool.request().query(q);
  ensured.add(pool);
}

const miniOut = (r) => ({
  id: r.id, name: r.name, institutionType: IP.normaliseType(r.institution_type),
  institutionOptions: r.institution_options || null, motto: r.motto || null,
  createdAt: r.created_at, createdBy: r.created_by || null, removedAt: r.removed_at || null,
});

async function loadMap(pool) {
  const r = await pool.request().query(`SELECT m.source, m.person_id, s.id, s.name, s.institution_type, s.institution_options, s.motto, s.created_at, s.created_by, s.removed_at
    FROM pf_mini_school_members m JOIN pf_mini_schools s ON s.id = m.mini_id WHERE s.removed_at IS NULL`);
  const byPerson = new Map();
  for (const row of r.recordset || []) byPerson.set(`${row.source}:${row.person_id}`, miniOut(row));
  return byPerson;
}

/* -> the mini school of this signed-in person, or null. Never throws (null on any problem). */
async function membershipFor({ tenant, pool, source, id, now = Date.now() }) {
  if (!SOURCES.includes(source) || !Number.isInteger(Number(id)) || id === null) return null;
  try {
    let c = cache.get(tenant);
    if (!c || now - c.at > TTL()) {
      await ensureSchema(pool);
      c = { at: now, byPerson: await loadMap(pool) };
      cache.set(tenant, c);
    }
    return c.byPerson.get(`${source}:${Number(id)}`) || null;
  } catch {
    return null;
  }
}
const invalidate = (tenant) => cache.delete(tenant);

/* ---------------- Finance desk operations (one school's pool) ---------------- */
function repo(pool, sql = require("mssql")) {
  const cleanType = (t) => (IP.isKnownType(t) ? t : null);
  return {
    async list() {
      await ensureSchema(pool);
      const r = await pool.request().query(`SELECT s.*, (SELECT COUNT(*) FROM pf_mini_school_members m WHERE m.mini_id = s.id) AS members,
          (SELECT COUNT(*) FROM pf_mini_school_members m WHERE m.mini_id = s.id AND m.source = N'Students') AS students,
          (SELECT COUNT(*) FROM pf_mini_school_members m WHERE m.mini_id = s.id AND m.source = N'Teachers') AS teachers
        FROM pf_mini_schools s
        WHERE s.removed_at IS NULL OR s.removed_at > DATEADD(day, -${KEEP_REMOVED_DAYS}, SYSUTCDATETIME())
        ORDER BY CASE WHEN s.removed_at IS NULL THEN 0 ELSE 1 END, s.name`);
      return r.recordset.map((x) => ({ ...miniOut(x), members: x.members, students: x.students, teachers: x.teachers }));
    },
    async create({ name, type, motto, by }) {
      await ensureSchema(pool);
      if (!cleanType(type)) throw Object.assign(new Error("Pick a school type."), { status: 400 });
      const r = await pool.request().input("n", sql.NVarChar(160), name).input("t", sql.NVarChar(30), type)
        .input("o", sql.NVarChar(400), JSON.stringify(IP.cleanOptions(type, null))).input("m", sql.NVarChar(200), motto || null).input("b", sql.NVarChar(120), by || null)
        .query(`INSERT INTO pf_mini_schools (name, institution_type, institution_options, motto, created_by) OUTPUT INSERTED.* VALUES (@n, @t, @o, @m, @b)`);
      return miniOut(r.recordset[0]);
    },
    async update(id, { name, type, motto }) {
      await ensureSchema(pool);
      if (!cleanType(type)) throw Object.assign(new Error("Pick a school type."), { status: 400 });
      const r = await pool.request().input("id", sql.Int, id).input("n", sql.NVarChar(160), name).input("t", sql.NVarChar(30), type)
        .input("o", sql.NVarChar(400), JSON.stringify(IP.cleanOptions(type, null))).input("m", sql.NVarChar(200), motto || null)
        .query(`UPDATE pf_mini_schools SET name=@n, institution_type=@t, institution_options=@o, motto=@m OUTPUT INSERTED.* WHERE id=@id AND removed_at IS NULL`);
      return r.recordset[0] ? miniOut(r.recordset[0]) : null;
    },
    /* remove = end the grouping; the members are remembered so Restore brings them back */
    async remove(id) {
      await ensureSchema(pool);
      const r = await pool.request().input("id", sql.Int, id).query(`UPDATE pf_mini_schools SET removed_at = SYSUTCDATETIME() WHERE id=@id AND removed_at IS NULL; SELECT @@ROWCOUNT AS n;`);
      return r.recordset[0].n > 0;
    },
    async restore(id) {
      await ensureSchema(pool);
      const r = await pool.request().input("id", sql.Int, id)
        .query(`UPDATE pf_mini_schools SET removed_at = NULL WHERE id=@id AND removed_at > DATEADD(day, -${KEEP_REMOVED_DAYS}, SYSUTCDATETIME()); SELECT @@ROWCOUNT AS n;`);
      return r.recordset[0].n > 0;
    },
    /* removed more than 30 days ago: gone for good (members first) */
    async purgeOld() {
      await ensureSchema(pool);
      await pool.request().query(`DELETE m FROM pf_mini_school_members m JOIN pf_mini_schools s ON s.id = m.mini_id WHERE s.removed_at <= DATEADD(day, -${KEEP_REMOVED_DAYS}, SYSUTCDATETIME());
        DELETE FROM pf_mini_schools WHERE removed_at <= DATEADD(day, -${KEEP_REMOVED_DAYS}, SYSUTCDATETIME());`);
    },
    async members(id) {
      await ensureSchema(pool);
      const r = await pool.request().input("id", sql.Int, id).query(`
        SELECT m.source, m.person_id AS id, COALESCE(s.name, t.name, u.username) AS name, COALESCE(s.username, t.username, u.username) AS username,
               COALESCE(s.studentClass, t.subject, u.role) AS detail, COALESCE(s.admissionNo, t.staffId) AS number
        FROM pf_mini_school_members m
        LEFT JOIN Students s ON m.source = N'Students' AND s.id = m.person_id
        LEFT JOIN Teachers t ON m.source = N'Teachers' AND t.id = m.person_id
        LEFT JOIN Users u ON m.source = N'Users' AND u.id = m.person_id
        WHERE m.mini_id = @id ORDER BY m.source, name`);
      return r.recordset;
    },
    /* put people in a mini school (moving them out of any other one). people: [{source, id}] */
    async addMembers(id, people) {
      await ensureSchema(pool);
      const list = (people || []).filter((p) => SOURCES.includes(p.source) && Number.isInteger(Number(p.id))).slice(0, 5000)
        .map((p) => ({ s: p.source, i: Number(p.id) }));
      if (!list.length) return { added: 0 };
      const r = await pool.request().input("id", sql.Int, id).input("j", sql.NVarChar(sql.MAX), JSON.stringify(list)).query(`
        SET NOCOUNT ON;
        IF NOT EXISTS (SELECT 1 FROM pf_mini_schools WHERE id=@id AND removed_at IS NULL) BEGIN SELECT -1 AS added; RETURN; END
        DECLARE @p TABLE (source NVARCHAR(16) NOT NULL, person_id INT NOT NULL, PRIMARY KEY (source, person_id));
        INSERT INTO @p SELECT DISTINCT x.s, x.i FROM OPENJSON(@j) WITH (s NVARCHAR(16) '$.s', i INT '$.i') x
          WHERE (x.s = N'Students' AND EXISTS (SELECT 1 FROM Students WHERE id = x.i))
             OR (x.s = N'Teachers' AND EXISTS (SELECT 1 FROM Teachers WHERE id = x.i))
             OR (x.s = N'Users' AND EXISTS (SELECT 1 FROM Users WHERE id = x.i));
        DELETE m FROM pf_mini_school_members m JOIN @p p ON p.source = m.source AND p.person_id = m.person_id;
        INSERT INTO pf_mini_school_members (source, person_id, mini_id) SELECT source, person_id, @id FROM @p;
        SELECT @@ROWCOUNT AS added;`);
      const added = r.recordset[0].added;
      if (added < 0) throw Object.assign(new Error("That mini school was removed."), { status: 404 });
      return { added };
    },
    async removeMembers(id, people) {
      await ensureSchema(pool);
      let removed = 0;
      for (const p of (people || []).slice(0, 5000)) {
        if (!SOURCES.includes(p.source)) continue;
        const r = await pool.request().input("id", sql.Int, id).input("s", sql.NVarChar(16), p.source).input("p", sql.Int, Number(p.id))
          .query("DELETE FROM pf_mini_school_members WHERE mini_id=@id AND source=@s AND person_id=@p; SELECT @@ROWCOUNT AS n;");
        removed += r.recordset[0].n;
      }
      return { removed };
    },
    /* find people in this school to add (never passwords) */
    async people({ q = "", source = "Students", className = "", limit = 200 }) {
      await ensureSchema(pool);
      const like = `%${String(q).replace(/[%_[\]]/g, (c) => `[${c}]`)}%`;
      const req = pool.request().input("q", sql.NVarChar(210), like).input("c", sql.NVarChar(120), className || null).input("n", sql.Int, Math.min(500, limit));
      const sqlBy = {
        Students: `SELECT TOP (@n) N'Students' AS source, s.id, s.name, s.username, s.studentClass AS detail, s.admissionNo AS number, m.mini_id
          FROM Students s LEFT JOIN pf_mini_school_members m ON m.source = N'Students' AND m.person_id = s.id
          WHERE (@c IS NULL OR s.studentClass = @c) AND (s.name LIKE @q OR s.username LIKE @q OR s.admissionNo LIKE @q) ORDER BY s.studentClass, s.name`,
        Teachers: `SELECT TOP (@n) N'Teachers' AS source, t.id, t.name, t.username, t.subject AS detail, t.staffId AS number, m.mini_id
          FROM Teachers t LEFT JOIN pf_mini_school_members m ON m.source = N'Teachers' AND m.person_id = t.id
          WHERE (t.name LIKE @q OR t.username LIKE @q OR t.staffId LIKE @q) ORDER BY t.name`,
        Users: `SELECT TOP (@n) N'Users' AS source, u.id, u.username AS name, u.username, u.role AS detail, NULL AS number, m.mini_id
          FROM Users u LEFT JOIN pf_mini_school_members m ON m.source = N'Users' AND m.person_id = u.id
          WHERE u.username LIKE @q ORDER BY u.username`,
      };
      const r = await req.query(sqlBy[SOURCES.includes(source) ? source : "Students"]);
      return r.recordset;
    },
    async classes() {
      const r = await pool.request().query("SELECT studentClass AS name, COUNT(*) AS n FROM Students WHERE studentClass IS NOT NULL AND studentClass <> N'' GROUP BY studentClass ORDER BY studentClass");
      return r.recordset;
    },
  };
}

module.exports = { SCHEMA, SOURCES, KEEP_REMOVED_DAYS, ensureSchema, runWithMini, currentMini, overlaySettings, membershipFor, invalidate, repo, _cache: cache };
