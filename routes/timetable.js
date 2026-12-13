/* =========================================================================
   TIMETABLING  (module "timetable", utils/moduleRegistry.js)
   Mounted at /api/timetable behind protect + moduleGate("timetable").

   Three parts, shown per school by Curriculum setup -> timetableMode
   (utils/curriculumOptions.js): "fixed", "registration" or "both".

   1. Class timetable generator (fixed-course schools), aSc-style
      (utils/timetableSolver.js). Office, page "Timetable":
        GET  /project                 the setup + lists to pick from
        PUT  /project                 save the setup
        GET  /assignments             teaching assignments to turn into lessons
        POST /check                   check the setup before generating
        POST /generate                { name, fromVersionId? } -> new version
        GET  /versions                list
        GET  /versions/:id            one version (setup snapshot + placements)
        PUT  /versions/:id/move       { cardId, day, slot, swap? }
        PUT  /versions/:id/lock       { cardId, locked }
        PUT  /versions/:id/unplace    { cardId }
        POST /versions/:id/publish    { published }
        DELETE /versions/:id
   2. Course bulletin and registration (multi-course institutions)
      (utils/courseRegistration.js). Office:
        GET  /bulletin                settings + offerings + clashes
        PUT  /bulletin/settings
        POST /offerings, PUT /offerings/:id, DELETE /offerings/:id
        GET  /offerings/:id/registrations
        POST /offerings/:id/registrations   { studentId, override? }
        DELETE /registrations/:id
      Student:
        GET  /student/bulletin        open courses, mine, my week
        POST /student/register        { offeringId }
        DELETE /student/register/:offeringId
   3. Paper examination timetable (multi-course) (utils/examTimetable.js):
        GET  /exams, PUT /exams/project, POST /exams/generate, POST /exams/publish
   Everyone:
        GET  /student/me              class timetable + course week + exams
        GET  /teacher/me              teaching timetable + courses + invigilation
========================================================================= */
const express = require("express");
const sql = require("mssql");
const { requirePage } = require("../middleware/authMiddleware");
const { requireFeesCleared, checkFeesCleared } = require("../middleware/feeLock");
const T = require("../utils/timetableSolver");
const CR = require("../utils/courseRegistration");
const EX = require("../utils/examTimetable");
const { loadCurriculum } = require("../utils/curriculumOptions");

const router = express.Router();
const office = requirePage("Timetable");
const role = (req) => String(req.user?.role || "").toLowerCase();
const actor = (req) => String(req.user?.name || req.user?.username || "staff").slice(0, 120);
const toInt = (v) => { const n = Number.parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };
const parse = (s, fallback) => { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } };
const noStore = (res) => res.set("Cache-Control", "no-store");
const fail = (res, tag, err, message) => { console.error(`TIMETABLE ${tag}:`, err.message); res.status(500).json({ message }); };

async function ensureTimetableSchema(pool) {
  try {
    await pool.request().query(`
      IF OBJECT_ID(N'tt_store', N'U') IS NULL
      CREATE TABLE tt_store (
        store_key NVARCHAR(40) NOT NULL PRIMARY KEY,
        value NVARCHAR(MAX) NULL,
        updated_at DATETIME NOT NULL DEFAULT GETDATE(),
        updated_by NVARCHAR(120) NULL
      );
      IF OBJECT_ID(N'tt_versions', N'U') IS NULL
      CREATE TABLE tt_versions (
        id INT IDENTITY(1,1) PRIMARY KEY,
        name NVARCHAR(120) NOT NULL,
        project NVARCHAR(MAX) NOT NULL,
        result NVARCHAR(MAX) NOT NULL,
        published BIT NOT NULL DEFAULT 0,
        created_at DATETIME NOT NULL DEFAULT GETDATE(),
        created_by NVARCHAR(120) NULL,
        updated_at DATETIME NOT NULL DEFAULT GETDATE()
      );
      IF OBJECT_ID(N'course_offerings', N'U') IS NULL
      CREATE TABLE course_offerings (
        id INT IDENTITY(1,1) PRIMARY KEY,
        code NVARCHAR(30) NOT NULL,
        title NVARCHAR(160) NOT NULL,
        credits DECIMAL(5,1) NOT NULL DEFAULT 0,
        capacity INT NULL,
        meetings NVARCHAR(MAX) NOT NULL,
        classes NVARCHAR(MAX) NULL,
        teacher_id INT NULL,
        subject_id INT NULL,
        period NVARCHAR(40) NULL,
        description NVARCHAR(600) NULL,
        active BIT NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL DEFAULT GETDATE(),
        updated_at DATETIME NOT NULL DEFAULT GETDATE()
      );
      IF OBJECT_ID(N'course_registrations', N'U') IS NULL
      CREATE TABLE course_registrations (
        id INT IDENTITY(1,1) PRIMARY KEY,
        offering_id INT NOT NULL,
        student_id INT NOT NULL,
        registered_at DATETIME NOT NULL DEFAULT GETDATE(),
        registered_by NVARCHAR(120) NULL,
        CONSTRAINT UQ_course_registration UNIQUE (offering_id, student_id)
      );
    `);
  } catch (err) {
    console.error("⚠️  Timetable schema ensure failed:", err.message);
  }
}

const ensured = new WeakSet();
router.use(async (req, _res, next) => {
  if (req.pool && !ensured.has(req.pool)) { await ensureTimetableSchema(req.pool); ensured.add(req.pool); }
  next();
});

async function getStore(pool, key, fallback) {
  const r = await pool.request().input("k", sql.NVarChar(40), key).query(`SELECT value, updated_at FROM tt_store WHERE store_key = @k`);
  return r.recordset[0] ? parse(r.recordset[0].value, fallback) : fallback;
}
async function setStore(pool, key, value, by) {
  await pool.request().input("k", sql.NVarChar(40), key).input("v", sql.NVarChar(sql.MAX), JSON.stringify(value)).input("b", sql.NVarChar(120), by)
    .query(`IF EXISTS (SELECT 1 FROM tt_store WHERE store_key = @k)
              UPDATE tt_store SET value = @v, updated_at = GETDATE(), updated_by = @b WHERE store_key = @k
            ELSE INSERT INTO tt_store (store_key, value, updated_by) VALUES (@k, @v, @b)`);
}

/* update 86: remove a stored value (used to delete the exam timetable or its setup). */
async function delStore(pool, key) {
  await pool.request().input("k", sql.NVarChar(40), key).query(`DELETE FROM tt_store WHERE store_key = @k`);
}

/* A starting week: Monday to Friday, eight 40-minute lessons with two breaks and lunch. */
function defaultProject() {
  const P = (label, start, end, kind = "lesson") => ({ label, start, end, kind });
  return {
    days: T.DAY_NAMES.slice(0, 5),
    periods: [
      P("1", "08:00", "08:40"), P("2", "08:40", "09:20"), P("Break", "09:20", "09:30", "break"),
      P("3", "09:30", "10:10"), P("4", "10:10", "10:50"), P("Break", "10:50", "11:20", "break"),
      P("5", "11:20", "12:00"), P("6", "12:00", "12:40"), P("Lunch", "12:40", "14:00", "lunch"),
      P("7", "14:00", "14:40"), P("8", "14:40", "15:20"),
    ],
    rooms: [], classes: [], teachers: [], subjects: [], lessons: [],
    options: {},
  };
}

/* Lists to pick from: the school's classes, teachers and subjects. */
async function catalog(pool) {
  const safe = async (q) => { try { return (await pool.request().query(q)).recordset; } catch { return []; } };
  const classes = await safe(`SELECT id, name FROM Classes ORDER BY name`);
  const studentClasses = await safe(`SELECT DISTINCT studentClass AS name FROM Students WHERE studentClass IS NOT NULL AND studentClass <> ''`);
  const known = new Set(classes.map((c) => String(c.name).trim().toLowerCase()));
  for (const c of studentClasses) if (!known.has(String(c.name).trim().toLowerCase())) classes.push({ id: `n:${c.name}`, name: c.name });
  const teachers = await safe(`SELECT id, name FROM Teachers ORDER BY name`);
  // Subject initials are set in the Subjects table (Subjects.initials); the timetable only reads them.
  let subjects = await safe(`SELECT id, name, initials FROM Subjects ORDER BY name`);
  if (!subjects.length) subjects = await safe(`SELECT id, name FROM Subjects ORDER BY name`);
  return {
    classes: classes.map((c) => ({ id: String(c.id), name: c.name })),
    teachers: teachers.map((t) => ({ id: String(t.id), name: t.name })),
    subjects: subjects.map((s) => ({ id: String(s.id), name: s.name, short: String(s.initials || "").trim().slice(0, 8) })),
  };
}

/* What the timetable takes from the rest of the system (pure; see schoolLinks for the queries):
   - every school subject's initials come from the Subjects table, and from nowhere else (a subject
     the timetable added itself, not in the Subjects table, keeps what was typed for it);
   - a teacher with no classes and no subjects set gets the ones in their teaching assignments
     (TeacherSubjects), limited to the classes and subjects in the setup. Teachers with either list
     set keep theirs: once the office edits them by hand, the timetable uses those. */
function applySchoolLinks(project, links) {
  if (!project || !links) return { project, filled: [] };
  const initials = links.initials || new Map();
  const classIds = new Set((project.classes || []).map((c) => String(c.id)));
  const subjectIds = new Set((project.subjects || []).map((x) => String(x.id)));
  const filled = [];
  const subjects = (project.subjects || []).map((x) => (initials.has(String(x.id)) ? { ...x, short: initials.get(String(x.id)) } : x));
  const teachers = (project.teachers || []).map((t) => {
    if ((t.classIds || []).length || (t.subjectIds || []).length) return t;
    const rows = (links.assignments || []).filter((a) => a.teacherId === String(t.id));
    const cls = [...new Set(rows.map((a) => a.classId).filter((id) => classIds.has(id)))];
    const sub = [...new Set(rows.map((a) => a.subjectId).filter((id) => subjectIds.has(id)))];
    if (!cls.length && !sub.length) return t;
    filled.push(String(t.id));
    return { ...t, classIds: cls, subjectIds: sub };
  });
  return { project: { ...project, subjects, teachers }, filled };
}
async function schoolLinks(pool) {
  const safe = async (q) => { try { return (await pool.request().query(q)).recordset; } catch { return null; } };
  const subj = await safe(`SELECT id, initials FROM Subjects`);
  const ts = await safe(`SELECT teacher_id, subject_id, class_id FROM TeacherSubjects`);
  return {
    initials: new Map((subj || []).map((x) => [String(x.id), String(x.initials || "").trim().slice(0, 8)])),
    assignments: (ts || []).map((a) => ({ teacherId: String(a.teacher_id), subjectId: String(a.subject_id), classId: String(a.class_id) })),
  };
}

/* The setup without teacher/class constraints (what teachers and students may see). */
const publicProject = (p) => ({
  days: p.days, periods: p.periods,
  rooms: p.rooms.map((r) => ({ id: r.id, name: r.name })),
  classes: p.classes.map((c) => ({ id: c.id, name: c.name })),
  teachers: p.teachers.map((t) => ({ id: t.id, name: t.name, code: t.code || "" })),
  subjects: p.subjects.map((s) => ({ id: s.id, name: s.name, short: s.short })),
  lessons: p.lessons.map((l) => ({ id: l.id, subjectId: l.subjectId, classIds: l.classIds, teacherIds: l.teacherIds, roomId: l.roomId, perWeek: l.perWeek, doubles: l.doubles, pattern: l.pattern || "", group: l.group || "", together: l.together || "" })),
});

async function loadVersion(pool, id) {
  const r = await pool.request().input("id", sql.Int, id).query(`SELECT * FROM tt_versions WHERE id = @id`);
  const v = r.recordset[0];
  if (!v) return null;
  return { id: v.id, name: v.name, published: !!v.published, created_at: v.created_at, created_by: v.created_by, updated_at: v.updated_at, project: parse(v.project, null), result: parse(v.result, null) };
}
/* A result as sent to the browser: the stored "before reshuffle" copy stays on the server. */
function clientResult(result) {
  if (!result || !result.previous) return result;
  const { previous, ...rest } = result;
  return { ...rest, canUndoReshuffle: true };
}
async function saveVersionResult(pool, id, result) {
  await pool.request().input("id", sql.Int, id).input("r", sql.NVarChar(sql.MAX), JSON.stringify(result))
    .query(`UPDATE tt_versions SET result = @r, updated_at = GETDATE() WHERE id = @id`);
}
async function publishedVersion(pool) {
  const r = await pool.request().query(`SELECT TOP 1 id FROM tt_versions WHERE published = 1 ORDER BY updated_at DESC`);
  return r.recordset[0] ? loadVersion(pool, r.recordset[0].id) : null;
}

/* ============================ 1. CLASS TIMETABLE ============================ */

router.get("/project", office, async (req, res) => {
  try {
    noStore(res);
    const stored = await getStore(req.pool, "project", null);
    const { project, filled } = applySchoolLinks(stored || defaultProject(), await schoolLinks(req.pool));
    res.json({ project, saved: !!stored, filledFromAssignments: filled, catalog: await catalog(req.pool), limits: T.LIMITS, setup: (await loadCurriculum(req.pool)).options });
  } catch (err) { fail(res, "PROJECT", err, "Could not load the timetable setup"); }
});

router.put("/project", office, async (req, res) => {
  const v = T.normaliseProject(req.body && req.body.project);
  if (!v.ok) return res.status(400).json({ message: v.message });
  try {
    await setStore(req.pool, "project", v.value, actor(req));
    res.json({ ok: true, project: v.value, problems: T.checkInput(v.value) });
  } catch (err) { fail(res, "PROJECT SAVE", err, "Could not save the timetable setup"); }
});

router.get("/assignments", office, async (req, res) => {
  try {
    noStore(res);
    const r = await req.pool.request().query(`
      SELECT ts.teacher_id, ts.subject_id, ts.class_id, t.name AS teacher, s.name AS subject, c.name AS className
      FROM TeacherSubjects ts
      JOIN Teachers t ON t.id = ts.teacher_id
      JOIN Subjects s ON s.id = ts.subject_id
      JOIN Classes c ON c.id = ts.class_id`);
    res.json({ assignments: r.recordset.map((x) => ({ teacherId: String(x.teacher_id), subjectId: String(x.subject_id), classId: String(x.class_id), teacher: x.teacher, subject: x.subject, className: x.className })) });
  } catch (err) {
    if (/Invalid object name/i.test(String(err.message))) return res.json({ assignments: [] });
    fail(res, "ASSIGNMENTS", err, "Could not load the teaching assignments");
  }
});

router.post("/check", office, async (req, res) => {
  const raw = req.body && req.body.project ? req.body.project : await getStore(req.pool, "project", defaultProject());
  const v = T.normaliseProject(applySchoolLinks(raw, await schoolLinks(req.pool)).project);
  if (!v.ok) return res.status(400).json({ message: v.message });
  res.json({ problems: T.checkInput(v.value), cards: T.buildCards(v.value).length });
});

router.post("/generate", office, async (req, res) => {
  try {
    const stored = await getStore(req.pool, "project", null);
    const v = T.normaliseProject(stored ? applySchoolLinks(stored, await schoolLinks(req.pool)).project : stored);
    if (!stored || !v.ok) return res.status(400).json({ message: v.ok ? "Save the setup first." : v.message });
    if (!v.value.lessons.length) return res.status(400).json({ message: "Add lessons before generating." });
    const name = String((req.body && req.body.name) || "").trim().slice(0, 120) || `Timetable ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;
    let locks = [];
    const from = toInt(req.body && req.body.fromVersionId);
    if (from) {
      const prev = await loadVersion(req.pool, from);
      if (prev && prev.result) locks = prev.result.placements.filter((p) => p.locked).map((p) => ({ cardId: p.cardId, day: p.day, slot: p.slot }));
    }
    const seed = Number.isInteger(req.body && req.body.seed) ? req.body.seed : Math.floor(Math.random() * 1e9);
    const result = T.generate(v.value, { locks, seed });
    result.seed = seed;
    const r = await req.pool.request()
      .input("n", sql.NVarChar(120), name).input("p", sql.NVarChar(sql.MAX), JSON.stringify(v.value))
      .input("r", sql.NVarChar(sql.MAX), JSON.stringify(result)).input("b", sql.NVarChar(120), actor(req))
      .query(`INSERT INTO tt_versions (name, project, result, created_by) OUTPUT INSERTED.id VALUES (@n, @p, @r, @b)`);
    res.json({ ok: true, id: r.recordset[0].id, name, stats: result.stats, unplaced: result.unplaced.length, relaxed: result.relaxed });
  } catch (err) { fail(res, "GENERATE", err, "Could not generate the timetable"); }
});

router.get("/versions", office, async (req, res) => {
  try {
    noStore(res);
    const r = await req.pool.request().query(`SELECT id, name, published, created_at, created_by, updated_at, result FROM tt_versions ORDER BY id DESC`);
    res.json({ versions: r.recordset.map((v) => {
      const result = parse(v.result, {});
      return { id: v.id, name: v.name, published: !!v.published, created_at: v.created_at, created_by: v.created_by, updated_at: v.updated_at, stats: result.stats || null, unplaced: (result.unplaced || []).length };
    }) });
  } catch (err) { fail(res, "VERSIONS", err, "Could not load the timetables"); }
});

router.get("/versions/:id", office, async (req, res) => {
  try {
    noStore(res);
    const v = await loadVersion(req.pool, toInt(req.params.id));
    if (!v) return res.status(404).json({ message: "Timetable not found." });
    v.result = clientResult(v.result);
    res.json({ version: v });
  } catch (err) { fail(res, "VERSION", err, "Could not load the timetable"); }
});

/* Load a version for an edit; -> version | sends the error. */
async function editable(req, res) {
  const v = await loadVersion(req.pool, toInt(req.params.id));
  if (!v) { res.status(404).json({ message: "Timetable not found." }); return null; }
  const p = T.normaliseProject(v.project);
  if (!p.ok) { res.status(400).json({ message: p.message }); return null; }
  v.project = p.value;
  return v;
}

/* Reshuffle: the same lessons placed again in a new arrangement (a fresh random seed). Locked cards stay put.
   The arrangement before is kept, so { undo: true } brings it back (one step). */
router.post("/versions/:id/reshuffle", office, async (req, res) => {
  try {
    const v = await editable(req, res);
    if (!v) return;
    const cur = v.result || {};
    if (req.body && req.body.undo) {
      if (!cur.previous) return res.status(400).json({ message: "There is no earlier arrangement to go back to." });
      const back = { ...cur.previous, previous: { ...cur, previous: undefined } };
      await saveVersionResult(req.pool, v.id, back);
      return res.json({ ok: true, undone: true, stats: back.stats, unplaced: (back.unplaced || []).length });
    }
    const locks = (cur.placements || []).filter((p) => p.locked).map((p) => ({ cardId: p.cardId, day: p.day, slot: p.slot }));
    let seed = Math.floor(Math.random() * 1e9);
    if (seed === cur.seed) seed += 1;
    const result = T.generate(v.project, { locks, seed, avoid: cur.placements || [] }); // same lessons, different periods
    result.seed = seed;
    const { previous, ...before } = cur; // keep one step back only
    result.previous = before;
    await saveVersionResult(req.pool, v.id, result);
    res.json({ ok: true, stats: result.stats, unplaced: result.unplaced.length, relaxed: result.relaxed, locked: locks.length });
  } catch (err) { fail(res, "RESHUFFLE", err, "Could not reshuffle the timetable"); }
});

router.put("/versions/:id/move", office, async (req, res) => {
  try {
    const v = await editable(req, res);
    if (!v) return;
    const cardId = String((req.body && req.body.cardId) || "");
    const day = Number.parseInt(req.body && req.body.day, 10), slot = Number.parseInt(req.body && req.body.slot, 10);
    if (!Number.isInteger(day) || !Number.isInteger(slot)) return res.status(400).json({ message: "Choose a day and a period." });
    const moved = T.moveCard(v.project, v.result.placements, cardId, day, slot, { swap: !!(req.body && req.body.swap) });
    if (!moved.ok) return res.status(409).json({ message: moved.message, conflicts: moved.conflicts || [] });
    v.result.placements = moved.placements;
    const movedIds = new Set(moved.movedCardIds || [cardId]);
    v.result.unplaced = (v.result.unplaced || []).filter((u) => !movedIds.has(u.cardId));
    await saveVersionResult(req.pool, v.id, v.result);
    res.json({ ok: true, result: clientResult(v.result), swappedWith: moved.swappedWith || null });
  } catch (err) { fail(res, "MOVE", err, "Could not move the card"); }
});

router.put("/versions/:id/lock", office, async (req, res) => {
  try {
    const v = await editable(req, res);
    if (!v) return;
    const cardId = String((req.body && req.body.cardId) || "");
    const p = v.result.placements.find((x) => x.cardId === cardId);
    if (!p) return res.status(404).json({ message: "That card is not placed." });
    const block = new Set(T.unitCardIds(v.project, cardId).concat(cardId)); // a "run together" block locks as one
    v.result.placements.forEach((x) => { if (block.has(x.cardId)) x.locked = !!(req.body && req.body.locked); });
    await saveVersionResult(req.pool, v.id, v.result);
    res.json({ ok: true, result: clientResult(v.result) });
  } catch (err) { fail(res, "LOCK", err, "Could not lock the card"); }
});

router.put("/versions/:id/unplace", office, async (req, res) => {
  try {
    const v = await editable(req, res);
    if (!v) return;
    const cardId = String((req.body && req.body.cardId) || "");
    const p = v.result.placements.find((x) => x.cardId === cardId);
    if (!p) return res.status(404).json({ message: "That card is not placed." });
    if (p.locked) return res.status(409).json({ message: "Unlock the card first." });
    const block = new Set(T.unitCardIds(v.project, cardId).concat(cardId)); // a "run together" block comes off as one
    const off = v.result.placements.filter((x) => block.has(x.cardId));
    v.result.placements = v.result.placements.filter((x) => !block.has(x.cardId));
    v.result.unplaced = [...(v.result.unplaced || []).filter((u) => !block.has(u.cardId)), ...off.map((x) => ({ cardId: x.cardId, lessonId: x.lessonId, len: x.len, reason: "taken off by hand" }))];
    await saveVersionResult(req.pool, v.id, v.result);
    res.json({ ok: true, result: clientResult(v.result) });
  } catch (err) { fail(res, "UNPLACE", err, "Could not take the card off"); }
});

/* update 34: in-app notices when a timetable goes live (best-effort, never blocks the publish) */
async function announce(req, title, message, { students = false, teachers = false } = {}) {
  try {
    const N = require("../utils/notify");
    const by = { type: "timetable", createdBy: toInt(req.user && req.user.id) || null, createdBySource: (req.user && req.user.source) || null, createdByName: actor(req) };
    if (students) await N.notifyClasses(req.pool, ["*"], { ...by, title, message, link: "/student/my-timetable" });
    if (teachers) await N.notifyAllTeachers(req.pool, { ...by, title, message, link: "/teacher/timetable" });
  } catch (e) { console.log("TIMETABLE NOTIFY:", e.message); }
}

router.post("/versions/:id/publish", office, async (req, res) => {
  try {
    const id = toInt(req.params.id);
    const on = !(req.body && req.body.published === false);
    if (on) await req.pool.request().query(`UPDATE tt_versions SET published = 0 WHERE published = 1`);
    const r = await req.pool.request().input("id", sql.Int, id).input("p", sql.Bit, on ? 1 : 0)
      .query(`UPDATE tt_versions SET published = @p, updated_at = GETDATE() WHERE id = @id; SELECT @@ROWCOUNT AS n`);
    if (!(r.recordset[0] && r.recordset[0].n)) return res.status(404).json({ message: "Timetable not found." });
    if (on) await announce(req, "New timetable published", "A new class timetable has been published. Open My timetable to see your lessons.", { students: true, teachers: true });
    res.json({ ok: true, published: on });
  } catch (err) { fail(res, "PUBLISH", err, "Could not publish the timetable"); }
});

router.delete("/versions/:id", office, async (req, res) => {
  try {
    const v = await loadVersion(req.pool, toInt(req.params.id));
    if (!v) return res.status(404).json({ message: "Timetable not found." });
    if (v.published) return res.status(409).json({ message: "Unpublish this timetable before deleting it." });
    await req.pool.request().input("id", sql.Int, v.id).query(`DELETE FROM tt_versions WHERE id = @id`);
    res.json({ ok: true });
  } catch (err) { fail(res, "DELETE", err, "Could not delete the timetable"); }
});

/* ============================ 2. COURSE BULLETIN ============================ */

const offeringFromRow = (r) => ({
  id: r.id, code: r.code, title: r.title, credits: Number(r.credits) || 0, capacity: r.capacity,
  meetings: parse(r.meetings, []), classes: parse(r.classes, []), teacherId: r.teacher_id, subjectId: r.subject_id,
  period: r.period || "", description: r.description || "", active: !!r.active,
  registered: r.registered != null ? Number(r.registered) : undefined, teacherName: r.teacherName || null,
});

async function loadOfferings(pool, { activeOnly = false } = {}) {
  const r = await pool.request().query(`
    SELECT o.*, (SELECT COUNT(*) FROM course_registrations cr WHERE cr.offering_id = o.id) AS registered
    FROM course_offerings o ${activeOnly ? "WHERE o.active = 1" : ""} ORDER BY o.code`);
  const list = r.recordset.map(offeringFromRow);
  try {
    const t = await pool.request().query(`SELECT id, name FROM Teachers`);
    const names = new Map(t.recordset.map((x) => [Number(x.id), x.name]));
    list.forEach((o) => { o.teacherName = o.teacherId ? names.get(Number(o.teacherId)) || null : null; });
  } catch { /* no Teachers table: names stay empty */ }
  return list;
}
async function registrationsOf(pool, studentId) {
  const r = await pool.request().input("s", sql.Int, studentId).query(`SELECT offering_id FROM course_registrations WHERE student_id = @s`);
  return new Set(r.recordset.map((x) => Number(x.offering_id)));
}
const bulletinSettings = async (pool) => CR.cleanBulletinSettings(await getStore(pool, "bulletin", {}));

router.get("/bulletin", office, async (req, res) => {
  try {
    noStore(res);
    const offerings = await loadOfferings(req.pool);
    const regs = (await req.pool.request().query(`SELECT offering_id, student_id FROM course_registrations`)).recordset;
    const by = new Map();
    regs.forEach((x) => { const k = Number(x.offering_id); if (!by.has(k)) by.set(k, new Set()); by.get(k).add(Number(x.student_id)); });
    const shared = (a, b) => { const A = by.get(Number(a)) || new Set(), B = by.get(Number(b)) || new Set(); let n = 0; A.forEach((x) => { if (B.has(x)) n++; }); return n; };
    res.json({ settings: await bulletinSettings(req.pool), offerings, clashes: CR.bulletinClashes(offerings.filter((o) => o.active), shared), catalog: await catalog(req.pool) });
  } catch (err) { fail(res, "BULLETIN", err, "Could not load the course bulletin"); }
});

router.put("/bulletin/settings", office, async (req, res) => {
  try {
    const s = CR.cleanBulletinSettings(req.body);
    await setStore(req.pool, "bulletin", s, actor(req));
    res.json({ ok: true, settings: s });
  } catch (err) { fail(res, "BULLETIN SETTINGS", err, "Could not save the registration settings"); }
});

async function writeOffering(req, res, id) {
  const v = CR.validateOffering(req.body);
  if (!v.ok) return res.status(400).json({ message: v.message });
  const o = v.value;
  try {
    const dup = await req.pool.request().input("c", sql.NVarChar(30), o.code).input("p", sql.NVarChar(40), o.period).input("id", sql.Int, id || 0)
      .query(`SELECT TOP 1 id FROM course_offerings WHERE code = @c AND ISNULL(period, '') = @p AND id <> @id`);
    if (dup.recordset.length) return res.status(409).json({ message: `${o.code} is already in the bulletin for this period.` });
    const rq = req.pool.request()
      .input("code", sql.NVarChar(30), o.code).input("title", sql.NVarChar(160), o.title).input("credits", sql.Decimal(5, 1), o.credits)
      .input("cap", sql.Int, o.capacity).input("m", sql.NVarChar(sql.MAX), JSON.stringify(o.meetings)).input("cl", sql.NVarChar(sql.MAX), JSON.stringify(o.classes))
      .input("t", sql.Int, o.teacherId).input("s", sql.Int, o.subjectId).input("p", sql.NVarChar(40), o.period)
      .input("d", sql.NVarChar(600), o.description).input("a", sql.Bit, o.active ? 1 : 0);
    if (id) {
      if (o.capacity) {
        const n = (await req.pool.request().input("id", sql.Int, id).query(`SELECT COUNT(*) AS n FROM course_registrations WHERE offering_id = @id`)).recordset[0].n;
        if (n > o.capacity) return res.status(409).json({ message: `${n} students are already registered; capacity cannot be below that.` });
      }
      const r = await rq.input("id", sql.Int, id).query(`UPDATE course_offerings SET code=@code, title=@title, credits=@credits, capacity=@cap, meetings=@m, classes=@cl,
        teacher_id=@t, subject_id=@s, period=@p, description=@d, active=@a, updated_at=GETDATE() WHERE id=@id; SELECT @@ROWCOUNT AS n`);
      if (!(r.recordset[0] && r.recordset[0].n)) return res.status(404).json({ message: "Course not found." });
      return res.json({ ok: true, id });
    }
    const r = await rq.query(`INSERT INTO course_offerings (code, title, credits, capacity, meetings, classes, teacher_id, subject_id, period, description, active)
      OUTPUT INSERTED.id VALUES (@code, @title, @credits, @cap, @m, @cl, @t, @s, @p, @d, @a)`);
    res.json({ ok: true, id: r.recordset[0].id });
  } catch (err) { fail(res, "OFFERING SAVE", err, "Could not save the course"); }
}
router.post("/offerings", office, (req, res) => writeOffering(req, res, null));
router.put("/offerings/:id", office, (req, res) => { const id = toInt(req.params.id); if (!id) return res.status(400).json({ message: "Unknown course." }); return writeOffering(req, res, id); });

router.delete("/offerings/:id", office, async (req, res) => {
  try {
    const id = toInt(req.params.id);
    const n = (await req.pool.request().input("id", sql.Int, id).query(`SELECT COUNT(*) AS n FROM course_registrations WHERE offering_id = @id`)).recordset[0].n;
    if (n && req.query.withRegistrations !== "1") return res.status(409).json({ message: `${n} students are registered. Remove them first, or close the course instead.`, registered: n });
    await req.pool.request().input("id", sql.Int, id).query(`DELETE FROM course_registrations WHERE offering_id = @id; DELETE FROM course_offerings WHERE id = @id`);
    res.json({ ok: true });
  } catch (err) { fail(res, "OFFERING DELETE", err, "Could not delete the course"); }
});

router.get("/offerings/:id/registrations", office, async (req, res) => {
  try {
    noStore(res);
    const r = await req.pool.request().input("id", sql.Int, toInt(req.params.id)).query(`
      SELECT cr.id, cr.student_id, cr.registered_at, cr.registered_by, s.name, s.admissionNo, s.studentClass
      FROM course_registrations cr LEFT JOIN Students s ON s.id = cr.student_id
      WHERE cr.offering_id = @id ORDER BY s.name`);
    res.json({ registrations: r.recordset });
  } catch (err) { fail(res, "REGISTRATIONS", err, "Could not load the registrations"); }
});

/* Shared by the student and the office: check and register. -> { status, body } */
async function register(pool, { offeringId, studentId, by, asOffice = false, override = false }) {
  const offerings = await loadOfferings(pool);
  const offering = offerings.find((o) => o.id === offeringId);
  if (!offering) return { status: 404, body: { message: "Course not found." } };
  const student = (await pool.request().input("s", sql.Int, studentId).query(`SELECT id, studentClass FROM Students WHERE id = @s`)).recordset[0];
  if (!student) return { status: 404, body: { message: "Student not found." } };
  const mine = await registrationsOf(pool, studentId);
  const taken = offerings.filter((o) => mine.has(o.id));
  const settings = await bulletinSettings(pool);
  const check = CR.canRegister({
    offering: asOffice ? { ...offering, active: true } : offering,
    taken, studentClass: student.studentClass, registeredCount: offering.registered || 0,
    settings: asOffice ? { ...settings, registrationOpen: true, opensOn: null, closesOn: null } : settings,
  });
  if (!check.ok && !(asOffice && override && !/already registered/.test(check.message))) return { status: 409, body: check };
  await pool.request().input("o", sql.Int, offeringId).input("s", sql.Int, studentId).input("b", sql.NVarChar(120), by)
    .query(`IF NOT EXISTS (SELECT 1 FROM course_registrations WHERE offering_id = @o AND student_id = @s)
            INSERT INTO course_registrations (offering_id, student_id, registered_by) VALUES (@o, @s, @b)`);
  return { status: 200, body: { ok: true, overridden: !check.ok ? check.message : null } };
}

router.post("/offerings/:id/registrations", office, async (req, res) => {
  try {
    const studentId = toInt(req.body && req.body.studentId);
    if (!studentId) return res.status(400).json({ message: "Choose a student." });
    const out = await register(req.pool, { offeringId: toInt(req.params.id), studentId, by: actor(req), asOffice: true, override: !!(req.body && req.body.override) });
    res.status(out.status).json(out.body);
  } catch (err) { fail(res, "REGISTER (OFFICE)", err, "Could not register the student"); }
});

router.delete("/registrations/:id", office, async (req, res) => {
  try {
    await req.pool.request().input("id", sql.Int, toInt(req.params.id)).query(`DELETE FROM course_registrations WHERE id = @id`);
    res.json({ ok: true });
  } catch (err) { fail(res, "UNREGISTER (OFFICE)", err, "Could not remove the registration"); }
});

/* ---- student side ---- */
const studentOnly = (req, res, next) => (role(req) === "student" ? next() : res.status(403).json({ message: "Students only." }));

router.get("/student/bulletin", studentOnly, async (req, res) => {
  try {
    noStore(res);
    const sid = toInt(req.user.id);
    const student = (await req.pool.request().input("s", sql.Int, sid).query(`SELECT studentClass FROM Students WHERE id = @s`)).recordset[0] || {};
    const cls = String(student.studentClass || "").trim().toLowerCase();
    const mine = await registrationsOf(req.pool, sid);
    const all = await loadOfferings(req.pool);
    const offerings = all.filter((o) => mine.has(o.id) || (o.active && (!o.classes.length || o.classes.some((c) => c.toLowerCase() === cls))));
    const taken = all.filter((o) => mine.has(o.id));
    const feeLock = await checkFeesCleared({ pool: req.pool, tenant: req.tenant, studentId: sid, feature: "registration" });
    res.json({ settings: await bulletinSettings(req.pool), offerings, mine: [...mine], timetable: CR.personalTimetable(taken), feeLock });
  } catch (err) { fail(res, "STUDENT BULLETIN", err, "Could not load the course bulletin"); }
});

// Fees ▸ Locks: "Course registration" pauses new registrations (or opens them at a set % paid).
router.post("/student/register", studentOnly, requireFeesCleared("registration"), async (req, res) => {
  try {
    const offeringId = toInt(req.body && req.body.offeringId);
    if (!offeringId) return res.status(400).json({ message: "Choose a course." });
    const out = await register(req.pool, { offeringId, studentId: toInt(req.user.id), by: "self" });
    res.status(out.status).json(out.body);
  } catch (err) { fail(res, "REGISTER", err, "Could not register you for the course"); }
});

router.delete("/student/register/:offeringId", studentOnly, async (req, res) => {
  try {
    const s = await bulletinSettings(req.pool);
    if (!s.registrationOpen || !s.allowDrop) return res.status(409).json({ message: "Courses cannot be dropped now. Ask the office." });
    await req.pool.request().input("o", sql.Int, toInt(req.params.offeringId)).input("s", sql.Int, toInt(req.user.id))
      .query(`DELETE FROM course_registrations WHERE offering_id = @o AND student_id = @s`);
    res.json({ ok: true });
  } catch (err) { fail(res, "DROP", err, "Could not drop the course"); }
});

/* ============================ 3. PAPER EXAM TIMETABLE ============================ */

const examDefaults = () => ({ sessions: [], venues: [], invigilators: [], papers: [], options: {} });

/* Papers for the scheduler from the chosen offerings and their registrations. */
async function buildPapers(pool, project) {
  const offerings = await loadOfferings(pool);
  const regs = (await pool.request().query(`SELECT offering_id, student_id FROM course_registrations`)).recordset;
  const students = new Map();
  regs.forEach((r) => { const k = Number(r.offering_id); if (!students.has(k)) students.set(k, []); students.get(k).push(Number(r.student_id)); });
  const chosen = new Map(project.papers.map((p) => [p.offeringId, p]));
  return offerings
    .filter((o) => (chosen.has(o.id) ? chosen.get(o.id).include : o.active) && (students.get(o.id) || []).length)
    .map((o) => ({ id: o.id, code: o.code, title: o.title, students: students.get(o.id) || [], duration: (chosen.get(o.id) || {}).duration || 120, teacherIds: o.teacherId ? [String(o.teacherId)] : [] }));
}

router.get("/exams", office, async (req, res) => {
  try {
    noStore(res);
    const project = await getStore(req.pool, "exam_project", examDefaults());
    const result = await getStore(req.pool, "exam_result", null);
    res.json({ project, result, offerings: await loadOfferings(req.pool), catalog: await catalog(req.pool) });
  } catch (err) { fail(res, "EXAMS", err, "Could not load the exam timetable"); }
});

router.put("/exams/project", office, async (req, res) => {
  const v = EX.normaliseExamProject(req.body && req.body.project);
  if (!v.ok) return res.status(400).json({ message: v.message });
  try {
    await setStore(req.pool, "exam_project", v.value, actor(req));
    res.json({ ok: true, project: v.value });
  } catch (err) { fail(res, "EXAMS SAVE", err, "Could not save the exam setup"); }
});

router.post("/exams/generate", office, async (req, res) => {
  try {
    const v = EX.normaliseExamProject(await getStore(req.pool, "exam_project", examDefaults()));
    if (!v.ok) return res.status(400).json({ message: v.message });
    if (!v.value.sessions.length) return res.status(400).json({ message: "Add the exam sittings first." });
    if (!v.value.venues.length) return res.status(400).json({ message: "Add at least one venue." });
    const papers = await buildPapers(req.pool, v.value);
    if (!papers.length) return res.status(400).json({ message: "No course has registered students yet." });
    const result = EX.scheduleExams(v.value, papers);
    const saved = { ...result, sessions: v.value.sessions, venues: v.value.venues, invigilators: v.value.invigilators.map((x) => ({ id: x.id, name: x.name })), papers, generatedAt: new Date().toISOString(), published: false };
    await setStore(req.pool, "exam_result", saved, actor(req));
    res.json({ ok: true, result: saved });
  } catch (err) { fail(res, "EXAMS GENERATE", err, "Could not generate the exam timetable"); }
});

router.post("/exams/publish", office, async (req, res) => {
  try {
    const result = await getStore(req.pool, "exam_result", null);
    if (!result) return res.status(400).json({ message: "Generate the exam timetable first." });
    result.published = !(req.body && req.body.published === false);
    await setStore(req.pool, "exam_result", result, actor(req));
    if (result.published) await announce(req, "Exam timetable published", "The examination timetable has been published. Check your papers, dates and venues (teachers: your invigilation duties).", { students: true, teachers: true });
    res.json({ ok: true, published: result.published });
  } catch (err) { fail(res, "EXAMS PUBLISH", err, "Could not publish the exam timetable"); }
});

/* update 86: delete the generated exam timetable (unpublish it first). */
router.delete("/exams/result", office, async (req, res) => {
  try {
    const result = await getStore(req.pool, "exam_result", null);
    if (!result) return res.status(404).json({ message: "There is no exam timetable to delete." });
    if (result.published) return res.status(409).json({ message: "Unpublish the exam timetable before deleting it." });
    await delStore(req.pool, "exam_result");
    res.json({ ok: true });
  } catch (err) { fail(res, "EXAMS DELETE", err, "Could not delete the exam timetable"); }
});

/* update 86: clear the exam setup (sittings, venues, invigilators, paper choices) to start again. */
router.delete("/exams/project", office, async (req, res) => {
  try {
    const result = await getStore(req.pool, "exam_result", null);
    if (result && result.published) return res.status(409).json({ message: "Unpublish the exam timetable before clearing the setup." });
    await delStore(req.pool, "exam_project");
    res.json({ ok: true, project: examDefaults() });
  } catch (err) { fail(res, "EXAMS CLEAR", err, "Could not clear the exam setup"); }
});

/* ============================ PERSONAL VIEWS ============================ */

router.get("/student/me", studentOnly, async (req, res) => {
  try {
    noStore(res);
    const sid = toInt(req.user.id);
    const student = (await req.pool.request().input("s", sql.Int, sid).query(`SELECT id, name, studentClass FROM Students WHERE id = @s`)).recordset[0] || {};
    const { options } = await loadCurriculum(req.pool);
    let classTimetable = null;
    const v = await publishedVersion(req.pool);
    if (v && v.project) {
      const cls = String(student.studentClass || "").trim().toLowerCase();
      const c = (v.project.classes || []).find((x) => String(x.name).trim().toLowerCase() === cls);
      if (c) classTimetable = { name: v.name, classId: c.id, project: publicProject(v.project), placements: v.result.placements };
    }
    const mine = await registrationsOf(req.pool, sid);
    const courses = CR.personalTimetable((await loadOfferings(req.pool)).filter((o) => mine.has(o.id)));
    let exams = [];
    const ex = await getStore(req.pool, "exam_result", null);
    if (ex && ex.published) {
      const papers = new Map((ex.papers || []).map((p) => [String(p.id), p]));
      const venues = new Map((ex.venues || []).map((x) => [x.id, x.name]));
      exams = EX.studentExams(ex, ex.sessions || [], papers, sid).map((e) => ({ ...e, venue: venues.get(e.venueId) || "" }));
    }
    res.json({ mode: options.timetableMode, className: student.studentClass || "", classTimetable, courses, exams });
  } catch (err) { fail(res, "STUDENT ME", err, "Could not load your timetable"); }
});

router.get("/teacher/me", async (req, res) => {
  if (role(req) !== "teacher") return res.status(403).json({ message: "Teachers only." });
  try {
    noStore(res);
    const tid = String(req.user.id);
    const { options } = await loadCurriculum(req.pool);
    let teaching = null;
    const v = await publishedVersion(req.pool);
    if (v && v.project && (v.project.teachers || []).some((t) => t.id === tid)) {
      teaching = { name: v.name, teacherId: tid, project: publicProject(v.project), placements: v.result.placements };
    }
    const offerings = (await loadOfferings(req.pool)).filter((o) => String(o.teacherId) === tid && o.active);
    const courses = CR.personalTimetable(offerings);
    let duties = [];
    const ex = await getStore(req.pool, "exam_result", null);
    if (ex && ex.published) {
      const papers = new Map((ex.papers || []).map((p) => [String(p.id), p]));
      const venues = new Map((ex.venues || []).map((x) => [x.id, x.name]));
      const sessions = new Map((ex.sessions || []).map((s) => [s.id, s]));
      for (const slot of ex.slots || []) for (const r of slot.rooms) {
        if (!r.invigilators.includes(tid)) continue;
        const s = sessions.get(slot.sessionId) || {};
        duties.push({ sessionId: slot.sessionId, date: s.date, start: s.start, end: s.end, venue: venues.get(r.venueId) || r.venueId, papers: r.papers.map((p) => `${(papers.get(String(p.paperId)) || {}).code || p.paperId} (${p.seats})`).join(", ") });
      }
    }
    res.json({ mode: options.timetableMode, teaching, courses, duties });
  } catch (err) { fail(res, "TEACHER ME", err, "Could not load your timetable"); }
});

module.exports = router;
module.exports.ensureTimetableSchema = ensureTimetableSchema;
module.exports.defaultProject = defaultProject;
module.exports.publicProject = publicProject;
module.exports.applySchoolLinks = applySchoolLinks;
