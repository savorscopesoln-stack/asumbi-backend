/* =========================================================================
   SCHOOL SETUP (update 58): what a NEW school must fill in before it is used.

   A new shared school (Finance > Schools > Mini schools, or opened online at /start-school) and, from
   update 59, every new TRIAL mini school (blank or copied from its host) is marked
   "setup required" (table school_setup, one row). Its admin is then taken to /school-setup at sign-in and
   cannot use the admin pages until the five steps are done:
     1. School details   name, phone and address (SchoolSettings), saved in the setup (a copied trial
                         starts with its host's details, so the admin must check and save them)
     2. Classes          at least one (Classes)
     3. Subjects         at least one (Subjects)
     4. Assessment mode  Online, Pen and paper or Blend (SchoolSettings.assessmentMode)
     5. A teacher        at least one (Teachers; optional teaching assignments in TeacherSubjects)
     6. A learner        at least one (Students)
   Existing schools have no row, so they are never interrupted. Nothing here deletes data except removing a
   class or subject added by mistake that nothing uses yet.
========================================================================= */
const crypto = require("crypto");
const AM = require("./assessmentMode"); // online / pen-and-paper / blend (setup step)

const str = (v, max) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
const err = (status, message) => Object.assign(new Error(message), { status });

async function ensureSetupTable(pool) {
  await pool.request().query(`IF OBJECT_ID(N'school_setup', N'U') IS NULL
    CREATE TABLE school_setup (
      id INT NOT NULL PRIMARY KEY,
      required BIT NOT NULL DEFAULT 1,
      completed_at DATETIME2 NULL,
      completed_by NVARCHAR(120) NULL,
      details_saved_at DATETIME2 NULL,
      created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME())`);
  // update 59: tables made by update 58 get the column too
  await pool.request().query("IF COL_LENGTH(N'school_setup', N'details_saved_at') IS NULL ALTER TABLE school_setup ADD details_saved_at DATETIME2 NULL");
  // assessment-mode step: when the admin picked Online / Pen and paper / Blend in the setup
  await pool.request().query("IF COL_LENGTH(N'school_setup', N'assessment_mode_saved_at') IS NULL ALTER TABLE school_setup ADD assessment_mode_saved_at DATETIME2 NULL");
}

/* The tables a blank school may be missing (a copy of an older parent): made in the school's own schema. */
async function ensureCoreTables(pool) {
  await pool.request().query(`
    IF OBJECT_ID(N'Classes', N'U') IS NULL CREATE TABLE Classes (id INT IDENTITY(1,1) PRIMARY KEY, name NVARCHAR(100) NOT NULL);
    IF OBJECT_ID(N'Subjects', N'U') IS NULL CREATE TABLE Subjects (id INT IDENTITY(1,1) PRIMARY KEY, name NVARCHAR(150) NOT NULL);
    IF OBJECT_ID(N'TeacherSubjects', N'U') IS NULL CREATE TABLE TeacherSubjects (id INT IDENTITY(1,1) PRIMARY KEY, teacher_id INT NOT NULL, subject_id INT NOT NULL, class_id INT NOT NULL);`);
}

/* ---------------------------------------------------------------------------------------------
   Update 66: a mini school's tables are copies of its HOST's tables (utils/tenancy/mini.js cloneStructure),
   and a host may have extra NOT NULL columns with no default that this setup does not know about (live:
   eregi's Classes.yearOfStudy). The setup used to insert only its own columns, so SQL Server refused
   ("Cannot insert the value NULL into column 'yearOfStudy'"). Before each insert we now read the school's own
   table (OBJECT_ID resolves in the same schema as the INSERT) and fill every such column with a sensible
   value. Read once per pool and table for a few minutes.
--------------------------------------------------------------------------------------------- */
const NUM_TYPES = new Set(["int", "bigint", "smallint", "tinyint", "decimal", "numeric", "float", "real", "money", "smallmoney"]);
const TEXT_TYPES = new Set(["nvarchar", "varchar", "nchar", "char", "ntext", "text"]);
const DATE_TYPES = new Set(["date", "datetime", "datetime2", "smalldatetime", "datetimeoffset"]);
const REQUIRED_TTL_MS = 5 * 60 * 1000;
const requiredCache = new WeakMap();

/* "Grade 7" -> 7, "Form 2 East" -> 2, "PP1" -> 1, "Year 13" -> 13; no number (or out of 1..13) -> 1 */
function yearFromClass(name) {
  const m = String(name || "").match(/(\d{1,2})/);
  const n = m ? parseInt(m[1], 10) : 1;
  return n >= 1 && n <= 13 ? n : 1;
}

async function requiredColumns(pool, sql, table) {
  let byTable = requiredCache.get(pool);
  if (!byTable) { byTable = new Map(); requiredCache.set(pool, byTable); }
  const hit = byTable.get(table);
  if (hit && Date.now() - hit.at < REQUIRED_TTL_MS) return hit.cols;
  let cols = [];
  try {
    const r = await pool.request().input("tbl", sql.NVarChar(128), table).query(`SELECT c.name, TYPE_NAME(c.system_type_id) AS type, c.max_length
      FROM sys.columns c
      LEFT JOIN sys.default_constraints d ON d.object_id = c.default_object_id
      WHERE c.object_id = OBJECT_ID(@tbl) AND c.is_nullable = 0 AND c.is_identity = 0 AND c.is_computed = 0
        AND (c.default_object_id = 0 OR d.name LIKE 'DF[_]dv[_]%') AND c.system_type_id <> 189`);
    // update 68: a "safe default" Doravo added to a copied school (utils/tenancy/mini.js, DF_dv_*) is only a
    // last resort; the setup still gives the real value (a class's year of study is not always 1).
    cols = ((r && r.recordset) || []).filter((c) => c && c.name && c.type);
  } catch (e) {
    console.error("[school-setup] could not read the columns of", table, e.message);
  }
  byTable.set(table, { at: Date.now(), cols });
  return cols;
}

/* A value for one required column we were not given; undefined = leave it (SQL Server will say why). */
function fillValue(c, ctx = {}) {
  const n = String(c.name).toLowerCase();
  const t = String(c.type).toLowerCase();
  const calendarYear = /year/.test(n) && /academic|session|calendar|intake|school|current/.test(n); // academicYear -> 2026
  const yearLike = !calendarYear && /year|level|grade|form/.test(n);
  const year = calendarYear ? new Date().getFullYear() : ctx.yearOfStudy || yearFromClass(ctx.className || ctx.name);
  if (NUM_TYPES.has(t)) return yearLike || calendarYear ? year : 0;
  if (t === "bit") return /active|enabled|visible|show|current|open|allow/.test(n) ? true : false;
  if (DATE_TYPES.has(t)) return new Date();
  if (t === "uniqueidentifier") return crypto.randomUUID();
  if (TEXT_TYPES.has(t)) {
    let v = "";
    if (yearLike || calendarYear) v = String(year);
    else if (/status/.test(n)) v = "Active";
    else if (/code|short|abbr/.test(n)) v = String(ctx.name || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 10);
    else if (/class|stream/.test(n) && ctx.className) v = ctx.className;
    else if (/name|title|label|display|desc/.test(n)) v = String(ctx.name || "");
    const chars = c.max_length > 0 ? (/^n/.test(t) ? c.max_length / 2 : c.max_length) : 0;
    return chars ? v.slice(0, chars) : v;
  }
  return undefined;
}

const qName = (s) => `[${String(s).replace(/]/g, "]]")}]`;

/* Extra required columns for an INSERT: binds @x0.. on `req`; returns the SQL to append to the column and
   VALUES lists (both "" when there is nothing extra). `given` = the columns the INSERT already sets. */
async function requiredExtras(pool, sql, req, table, given, ctx) {
  const have = new Set(given.map((g) => g.toLowerCase()));
  const extras = [];
  for (const c of await requiredColumns(pool, sql, table)) {
    if (have.has(String(c.name).toLowerCase())) continue;
    const value = fillValue(c, ctx);
    if (value !== undefined) extras.push({ col: c.name, value });
  }
  extras.forEach((e, i) => req.input(`x${i}`, e.value));
  return { cols: extras.map((e) => `, ${qName(e.col)}`).join(""), vals: extras.map((e, i) => `, @x${i}`).join("") };
}

async function markRequired(pool) {
  await ensureSetupTable(pool);
  // update 59: a trial copied from its host may bring the host's row along: start the setup afresh either way
  await pool.request().query(`IF EXISTS (SELECT 1 FROM school_setup WHERE id = 1)
      UPDATE school_setup SET required = 1, completed_at = NULL, completed_by = NULL, details_saved_at = NULL, assessment_mode_saved_at = NULL WHERE id = 1
    ELSE INSERT INTO school_setup (id, required) VALUES (1, 1)`);
}

/* true while the school still has to finish its setup (no table or no row = an existing school = false) */
async function isRequired(pool) {
  const r = await pool.request().query(`IF OBJECT_ID(N'school_setup', N'U') IS NULL SELECT CAST(0 AS BIT) AS req
    ELSE SELECT CAST(CASE WHEN EXISTS (SELECT 1 FROM school_setup WHERE id = 1 AND required = 1 AND completed_at IS NULL) THEN 1 ELSE 0 END AS BIT) AS req`);
  return !!(r.recordset && r.recordset[0] && r.recordset[0].req);
}

const safeRows = async (pool, q) => { try { return (await pool.request().query(q)).recordset || []; } catch { return []; } };

async function status(pool) {
  const required = await isRequired(pool);
  const [settings] = await safeRows(pool, "SELECT TOP 1 * FROM SchoolSettings WHERE id = 1");
  const classes = await safeRows(pool, "SELECT id, name FROM Classes ORDER BY id");
  const subjects = await safeRows(pool, "SELECT id, name FROM Subjects ORDER BY name");
  const teachers = await safeRows(pool, "SELECT TOP 50 id, name, staffId, username, phone, subject FROM Teachers ORDER BY id DESC");
  const learners = await safeRows(pool, "SELECT TOP 50 id, name, admissionNo, username, studentClass, gender, yearOfStudy FROM Students ORDER BY id DESC");
  const [counts] = await safeRows(pool, `SELECT (SELECT COUNT(*) FROM Teachers) AS teachers, (SELECT COUNT(*) FROM Students) AS learners`);
  const s = settings || {};
  const details = {
    schoolName: s.schoolName || "", shortName: s.shortName || "", motto: s.motto || "", address: s.address || "",
    phone: s.phone || "", email: s.email || "", website: s.website || "", institutionType: s.institutionType || "",
  };
  /* update 59: a trial mini school starts with its host's details (copied), so "filled in" is not enough —
     while the setup is required, the details count only once the admin has saved them in the setup. */
  let detailsSaved = true;
  let assessmentModeSaved = true;
  if (required) {
    await ensureSetupTable(pool);
    const [row] = await safeRows(pool, "SELECT TOP 1 details_saved_at AS saved, assessment_mode_saved_at AS amSaved FROM school_setup WHERE id = 1");
    detailsSaved = !!(row && row.saved);
    assessmentModeSaved = !!(row && row.amSaved);
  }
  const assessmentModeStored = AM.normalizeMode(s.assessmentMode);
  const done = {
    details: detailsSaved && !!(str(details.schoolName, 200) && str(details.phone, 40) && str(details.address, 300)),
    classes: classes.length > 0,
    subjects: subjects.length > 0,
    /* Like the details step, a copied trial school inherits its host's picked mode, so while
       the setup is required the step counts only once THIS school's admin saved it here. */
    assessmentMode: required ? !!(assessmentModeSaved && assessmentModeStored) : true,
    teacher: Number((counts || {}).teachers || 0) > 0,
    learner: Number((counts || {}).learners || 0) > 0,
  };
  return { required, done, complete: Object.values(done).every(Boolean), details, classes, subjects, teachers, learners,
    assessmentMode: { stored: assessmentModeStored, mode: AM.effectiveMode(assessmentModeStored), explicit: !!assessmentModeStored, saved: assessmentModeSaved },
    counts: { classes: classes.length, subjects: subjects.length, teachers: Number((counts || {}).teachers || 0), learners: Number((counts || {}).learners || 0) } };
}

async function saveDetails(pool, sql, tenant, body, userId) {
  const b = body || {};
  const v = {
    schoolName: str(b.schoolName, 200), shortName: str(b.shortName, 40), motto: str(b.motto, 300), address: str(b.address, 300),
    phone: str(b.phone, 40), email: str(b.email, 160), website: str(b.website, 200),
  };
  if (v.schoolName.length < 3) throw err(400, "Type the school's full name.");
  if (!/^[+0-9][0-9 ()-]{6,}$/.test(v.phone)) throw err(400, "Type the school's phone number, e.g. 0712 345 678.");
  if (v.address.length < 3) throw err(400, "Type where the school is (town, county or postal address).");
  if (v.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email)) throw err(400, "That email address does not look right.");
  await require("../routes/schoolSettings").ensureSchoolSettingsStorage(pool, sql, tenant);
  await pool.request()
    .input("n", sql.NVarChar(200), v.schoolName).input("sn", sql.NVarChar(40), v.shortName).input("m", sql.NVarChar(300), v.motto || null)
    .input("a", sql.NVarChar(300), v.address).input("p", sql.NVarChar(40), v.phone).input("e", sql.NVarChar(160), v.email || null)
    .input("w", sql.NVarChar(200), v.website || null).input("u", sql.Int, Number.isInteger(userId) ? userId : null)
    .query(`UPDATE SchoolSettings SET schoolName = @n, shortName = @sn, motto = @m, address = @a, phone = @p, email = @e, website = @w,
        updatedAt = GETDATE(), updatedBy = @u WHERE id = 1`);
  await ensureSetupTable(pool); // update 59: the setup's details step is now done
  await pool.request().query("UPDATE school_setup SET details_saved_at = SYSUTCDATETIME() WHERE id = 1");
  return v;
}

/* The assessment-mode step: how this school runs its exams — Online, Pen and paper, or Blend.
   Saved to SchoolSettings.assessmentMode (the same place School Settings edits) and stamped
   on the setup row so a copied trial school still has to pick for itself. */
async function saveAssessmentMode(pool, sql, tenant, body, userId) {
  const b = body || {};
  const mode = AM.cleanModeOrThrow(b.assessmentMode !== undefined ? b.assessmentMode : b.mode);
  await require("../routes/schoolSettings").ensureSchoolSettingsStorage(pool, sql, tenant);
  await AM.saveAssessmentMode(pool, sql, mode, userId);
  await ensureSetupTable(pool);
  await pool.request().query("UPDATE school_setup SET assessment_mode_saved_at = SYSUTCDATETIME() WHERE id = 1");
  return { assessmentMode: mode, mode };
}

const cleanNames = (list, max, limit = 60) => [...new Set((Array.isArray(list) ? list : [list]).map((x) => str(x, max)).filter((x) => x.length >= 1))].slice(0, limit);

async function addNames(pool, sql, table, names, max, limit = 60) {
  await ensureCoreTables(pool);
  const list = cleanNames(names, max, limit);
  if (!list.length) throw err(400, table === "Classes" ? "Type at least one class name." : "Type at least one subject.");
  let added = 0;
  for (const n of list) {
    const req = pool.request().input("n", sql.NVarChar(max), n);
    const x = await requiredExtras(pool, sql, req, table, ["name"], table === "Classes" ? { name: n, className: n } : { name: n }); // update 66
    const r = await req
      .query(`IF NOT EXISTS (SELECT 1 FROM ${table} WHERE LOWER(LTRIM(RTRIM(name))) = LOWER(@n)) BEGIN INSERT INTO ${table} (name${x.cols}) VALUES (@n${x.vals}); SELECT 1 AS a; END ELSE SELECT 0 AS a;`);
    if (r.recordset && r.recordset[0] && r.recordset[0].a) added += 1;
  }
  return { added, skipped: list.length - added };
}
const addClasses = (pool, sql, names) => addNames(pool, sql, "Classes", names, 100);
const addSubjects = (pool, sql, names) => addNames(pool, sql, "Subjects", names, 150);

async function removeClass(pool, sql, id) {
  const r = await pool.request().input("id", sql.Int, id).query(`SELECT c.name,
      (SELECT COUNT(*) FROM Students s WHERE s.studentClass = c.name) AS learners,
      (SELECT COUNT(*) FROM TeacherSubjects t WHERE t.class_id = c.id) AS teaching
    FROM Classes c WHERE c.id = @id`);
  const c = r.recordset && r.recordset[0];
  if (!c) throw err(404, "No such class.");
  if (c.learners || c.teaching) throw err(409, `${c.name} already has learners or teachers. Keep it, or move them first.`);
  await pool.request().input("id", sql.Int, id).query("DELETE FROM Classes WHERE id = @id");
}
async function removeSubject(pool, sql, id) {
  const r = await pool.request().input("id", sql.Int, id).query(`SELECT s.name, (SELECT COUNT(*) FROM TeacherSubjects t WHERE t.subject_id = s.id) AS teaching FROM Subjects s WHERE s.id = @id`);
  const s = r.recordset && r.recordset[0];
  if (!s) throw err(404, "No such subject.");
  if (s.teaching) throw err(409, `${s.name} is already given to a teacher. Keep it.`);
  // marks or exams that point at it keep it too
  const used = await safeRows(pool, `SELECT TOP 1 1 AS x FROM Marks WHERE subjectId = ${Number(id) | 0}`);
  if (used.length) throw err(409, `${s.name} already has marks. Keep it.`);
  await pool.request().input("id", sql.Int, id).query("DELETE FROM Subjects WHERE id = @id");
}

/* A one-time password the admin hands over; the person must change it at the first sign-in. */
const oneTimePassword = () => {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  const b = crypto.randomBytes(10);
  return Array.from(b, (x) => A[x % A.length]).join("");
};

async function usernameTaken(pool, sql, username) {
  const r = await pool.request().input("u", sql.NVarChar(100), username).query(`SELECT
    (SELECT COUNT(*) FROM Students WHERE username = @u) + (SELECT COUNT(*) FROM Teachers WHERE username = @u) + (SELECT COUNT(*) FROM Users WHERE username = @u) AS n`);
  return Number(r.recordset[0].n) > 0;
}

async function addTeacher(pool, sql, body, deps = {}) {
  const b = body || {};
  const v = { name: str(b.name, 150), staffId: str(b.staffId, 50), phone: str(b.phone, 20).replace(/[\s-]/g, ""), email: str(b.email, 160), subject: str(b.subject, 150) };
  if (v.name.length < 3) throw err(400, "Type the teacher's full name.");
  if (!/^[A-Za-z0-9/_.-]{2,50}$/.test(v.staffId)) throw err(400, "Type a staff number (letters, numbers, / . _ -). It becomes the teacher's username.");
  if (!/^(\+254|0)[17]\d{8}$/.test(v.phone)) throw err(400, "Type the teacher's phone number, e.g. 0712 345 678.");
  if (v.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email)) throw err(400, "That email address does not look right.");
  await ensureCoreTables(pool);
  const dup = await pool.request().input("s", sql.NVarChar(50), v.staffId).query("SELECT TOP 1 id FROM Teachers WHERE staffId = @s");
  if (dup.recordset.length || (await usernameTaken(pool, sql, v.staffId))) throw err(409, `Staff number ${v.staffId} is already used in this school.`);
  const teaches = (Array.isArray(b.teaches) ? b.teaches : []).slice(0, 40)
    .map((t) => ({ subjectId: parseInt(t && t.subjectId, 10), classId: parseInt(t && t.classId, 10) }))
    .filter((t) => t.subjectId > 0 && t.classId > 0);
  let subject = v.subject;
  if (!subject && teaches.length) {
    const s = await pool.request().input("id", sql.Int, teaches[0].subjectId).query("SELECT name FROM Subjects WHERE id = @id");
    subject = (s.recordset[0] && s.recordset[0].name) || "";
  }
  if (!subject) throw err(400, "Pick the subject this teacher teaches.");
  const password = (deps.password || oneTimePassword)();
  const hash = await require("bcryptjs").hash(password, 10);
  const treq = pool.request()
    .input("name", sql.NVarChar(150), v.name).input("subject", sql.NVarChar(150), subject).input("phone", sql.NVarChar(20), v.phone)
    .input("staffId", sql.NVarChar(50), v.staffId).input("email", sql.NVarChar(160), v.email || null).input("password", sql.NVarChar(200), hash);
  const tx = await requiredExtras(pool, sql, treq, "Teachers", ["name", "subject", "phone", "staffId", "email", "username", "password", "role", "mustChangePassword"], { name: v.name }); // update 66
  const ins = await treq
    .query(`INSERT INTO Teachers (name, subject, phone, staffId, email, username, password, role, mustChangePassword${tx.cols})
      OUTPUT inserted.id VALUES (@name, @subject, @phone, @staffId, @email, @staffId, @password, 'teacher', 1${tx.vals})`);
  const teacherId = ins.recordset[0].id;
  let assigned = 0;
  for (const t of teaches) {
    const areq = pool.request().input("t", sql.Int, teacherId).input("s", sql.Int, t.subjectId).input("c", sql.Int, t.classId);
    const ax = await requiredExtras(pool, sql, areq, "TeacherSubjects", ["teacher_id", "subject_id", "class_id"], {}); // update 66
    const r = await areq
      .query(`IF EXISTS (SELECT 1 FROM Subjects WHERE id = @s) AND EXISTS (SELECT 1 FROM Classes WHERE id = @c)
        AND NOT EXISTS (SELECT 1 FROM TeacherSubjects WHERE teacher_id = @t AND subject_id = @s AND class_id = @c)
        BEGIN INSERT INTO TeacherSubjects (teacher_id, subject_id, class_id${ax.cols}) VALUES (@t, @s, @c${ax.vals}); SELECT 1 AS a; END ELSE SELECT 0 AS a;`);
    if (r.recordset && r.recordset[0] && r.recordset[0].a) assigned += 1;
  }
  return { id: teacherId, name: v.name, assigned, credentials: { username: v.staffId, password } };
}

async function addLearner(pool, sql, body, deps = {}) {
  const b = body || {};
  const v = { name: str(b.name, 150), admissionNo: str(b.admissionNo, 50), gender: str(b.gender, 10), yearOfStudy: parseInt(b.yearOfStudy, 10) };
  if (v.name.length < 3) throw err(400, "Type the learner's full name.");
  if (!/^[A-Za-z0-9/_.-]{1,50}$/.test(v.admissionNo)) throw err(400, "Type the admission number (letters, numbers, / . _ -). It becomes the learner's username.");
  if (!["Male", "Female"].includes(v.gender)) throw err(400, "Pick Male or Female.");
  if (!(v.yearOfStudy >= 1 && v.yearOfStudy <= 13)) throw err(400, "Type the year of study (1 to 13).");
  await ensureCoreTables(pool);
  const c = await pool.request().input("id", sql.Int, parseInt(b.classId, 10) || 0).query("SELECT name FROM Classes WHERE id = @id");
  const className = c.recordset[0] && c.recordset[0].name;
  if (!className) throw err(400, "Pick the learner's class. Add classes first.");
  const dup = await pool.request().input("a", sql.NVarChar(50), v.admissionNo).query("SELECT TOP 1 id FROM Students WHERE admissionNo = @a");
  if (dup.recordset.length || (await usernameTaken(pool, sql, v.admissionNo))) throw err(409, `Admission number ${v.admissionNo} is already used in this school.`);
  const password = (deps.password || oneTimePassword)();
  const hash = await require("bcryptjs").hash(password, 10);
  const sreq = pool.request()
    .input("name", sql.NVarChar(150), v.name).input("a", sql.NVarChar(50), v.admissionNo).input("c", sql.NVarChar(100), className)
    .input("g", sql.NVarChar(10), v.gender).input("y", sql.Int, v.yearOfStudy).input("p", sql.NVarChar(200), hash);
  const sx = await requiredExtras(pool, sql, sreq, "Students", ["name", "admissionNo", "studentClass", "gender", "yearOfStudy", "status", "username", "password", "role", "mustChangePassword"], { name: v.name, className, yearOfStudy: v.yearOfStudy }); // update 66
  const ins = await sreq
    .query(`INSERT INTO Students (name, admissionNo, studentClass, gender, yearOfStudy, status, username, password, role, mustChangePassword${sx.cols})
      OUTPUT inserted.id VALUES (@name, @a, @c, @g, @y, 'active', @a, @p, 'student', 1${sx.vals})`);
  return { id: ins.recordset[0].id, name: v.name, className, credentials: { username: v.admissionNo, password } };
}

/* ---------------------------------------------------------------------------------------------
   Update 64: the Excel template in the setup. The browser reads the filled template and sends it
   here in batches (at most IMPORT_MAX_PEOPLE teachers + learners per call, so no call runs long).
   Classes and subjects named anywhere in the batch are added first (a learner's class, a teacher's
   subject and classes), then every person goes through addTeacher / addLearner, the same checks as
   the form. One bad row never stops the others: each row comes back ok (with the one-time password)
   or with the reason it was not added.
--------------------------------------------------------------------------------------------- */
const IMPORT_MAX_PEOPLE = 50;
const IMPORT_MAX_NAMES = 300;
const nameKey = (v) => str(v, 200).toLowerCase();
const uniqueNames = (list, max) => {
  const seen = new Set();
  const out = [];
  for (const x of list) {
    const n = str(x, max);
    if (!n || seen.has(n.toLowerCase())) continue;
    seen.add(n.toLowerCase());
    out.push(n);
  }
  return out.slice(0, IMPORT_MAX_NAMES);
};
async function nameMap(pool, table) {
  const m = new Map();
  for (const r of await safeRows(pool, `SELECT id, name FROM ${table}`)) if (r && r.name) m.set(nameKey(r.name), { id: r.id, name: r.name });
  return m;
}
const rowError = (e) => (e && e.status ? e.message : "Could not save this row. Try again.");

async function importBatch(pool, sql, body, deps = {}) {
  const b = body || {};
  const teachers = (Array.isArray(b.teachers) ? b.teachers : []).filter((x) => x && typeof x === "object");
  const learners = (Array.isArray(b.learners) ? b.learners : []).filter((x) => x && typeof x === "object");
  if (teachers.length + learners.length > IMPORT_MAX_PEOPLE) throw err(400, `Send at most ${IMPORT_MAX_PEOPLE} teachers and learners at a time.`);
  const list = (v) => (Array.isArray(v) ? v : []);
  const classNames = uniqueNames([...list(b.classes), ...learners.map((l) => l.className), ...teachers.flatMap((t) => list(t.classes))], 100);
  const subjectNames = uniqueNames([...list(b.subjects), ...teachers.map((t) => t.subject)], 150);
  if (!classNames.length && !subjectNames.length && !teachers.length && !learners.length) throw err(400, "The file has nothing to add.");
  await ensureCoreTables(pool);
  const classesAdded = classNames.length ? (await addNames(pool, sql, "Classes", classNames, 100, IMPORT_MAX_NAMES)).added : 0;
  const subjectsAdded = subjectNames.length ? (await addNames(pool, sql, "Subjects", subjectNames, 150, IMPORT_MAX_NAMES)).added : 0;
  const classes = await nameMap(pool, "Classes");
  const subjects = await nameMap(pool, "Subjects");

  const teacherRows = [];
  for (const t of teachers) {
    const row = parseInt(t.row, 10) || null;
    try {
      const subj = subjects.get(nameKey(t.subject));
      const teaches = subj ? list(t.classes).map((c) => classes.get(nameKey(c))).filter(Boolean).map((c) => ({ subjectId: subj.id, classId: c.id })) : [];
      const r = await addTeacher(pool, sql, { name: t.name, staffId: t.staffId, phone: t.phone, email: t.email, subject: subj ? subj.name : t.subject, teaches }, deps);
      teacherRows.push({ row, ok: true, name: r.name, username: r.credentials.username, password: r.credentials.password, assigned: r.assigned });
    } catch (e) {
      if (!e.status) console.error("[school-setup import] teacher row", row, e.message);
      teacherRows.push({ row, ok: false, name: str(t.name, 150), error: rowError(e) });
    }
  }
  const learnerRows = [];
  for (const l of learners) {
    const row = parseInt(l.row, 10) || null;
    try {
      const c = classes.get(nameKey(l.className));
      if (!c) throw err(400, "Type the learner's class.");
      const r = await addLearner(pool, sql, { name: l.name, admissionNo: l.admissionNo, classId: c.id, gender: l.gender, yearOfStudy: l.yearOfStudy }, deps);
      learnerRows.push({ row, ok: true, name: r.name, className: r.className, username: r.credentials.username, password: r.credentials.password });
    } catch (e) {
      if (!e.status) console.error("[school-setup import] learner row", row, e.message);
      learnerRows.push({ row, ok: false, name: str(l.name, 150), error: rowError(e) });
    }
  }
  return { classesAdded, subjectsAdded, teachers: teacherRows, learners: learnerRows };
}

async function finish(pool, sql, by) {
  const st = await status(pool);
  const missing = Object.entries(st.done).filter(([, ok]) => !ok).map(([k]) => ({ details: "school details", classes: "a class", subjects: "a subject", assessmentMode: "how exams are run (Online, Pen and paper or Blend)", teacher: "a teacher", learner: "a learner" })[k]);
  if (missing.length) throw err(409, `Still needed: ${missing.join(", ")}.`);
  await ensureSetupTable(pool);
  await pool.request().input("b", sql.NVarChar(120), str(by, 120) || null)
    .query("UPDATE school_setup SET completed_at = SYSUTCDATETIME(), completed_by = @b WHERE id = 1 AND completed_at IS NULL");
  return { ...st, required: false };
}

module.exports = {
  ensureSetupTable, ensureCoreTables, markRequired, isRequired, status, saveDetails, saveAssessmentMode, addClasses, addSubjects,
  removeClass, removeSubject, addTeacher, addLearner, finish, oneTimePassword, importBatch, IMPORT_MAX_PEOPLE,
  yearFromClass, fillValue, requiredColumns, // update 66
};
