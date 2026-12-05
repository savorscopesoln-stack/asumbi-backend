/* =========================================================================
   CBE CORE COMPETENCIES AND VALUES (KICD)
   Every term the class teacher (or the office) rates each learner on the
   seven core competencies and the eight national values, on the four
   levels EE / ME / AE / BE, and may add a co-curricular note and a class
   teacher's remark. They print on the learner's report card.

   Mounted at /api/competencies (server.js):
     GET  /catalog                        items + levels (any signed-in user)
     GET  /classes                        classes this user may rate
     GET  /?className=&year=&term=        the class list with its ratings
     PUT  /                               save changes for one class + period
   and GET /api/student/competencies (server.js, students see only their own).

   Who may rate (the school's choice, School Settings -> Curriculum setup,
   utils/curriculumOptions.js competencyRaters): always the admin and a
   sub-admin with the "Reports" page; then either nobody else ("office_only"),
   the class teacher of that class (School Settings -> Class Teachers, the
   default), or also every teacher assigned to teach the class (TeacherSubjects).
   KICD Pertinent and Contemporary Issues (PCIs) follow pciMode: "off", "note"
   (one free-text line on the report card) or "rated" (EE/ME/AE/BE per PCI).
   Who rated and when is stamped on the server. Levels and item codes are
   validated against utils/institutionProfiles.data.json ("cbe").
========================================================================= */
const express = require("express");
const { requireRecentAuth, MARKS_WINDOW_S } = require("../utils/sessionToken"); // update 8: confirm it's you before saving marks
const sql = require("mssql");
const { protect } = require("../middleware/authMiddleware");
const { DATA } = require("../utils/institutionProfiles");
const { loadCurriculum } = require("../utils/curriculumOptions");

const router = express.Router();

const CBE = DATA.cbe;
const LEVELS = new Set(CBE.levels.map(([code]) => code));
const RATED_ITEMS = [...CBE.competencies, ...CBE.values].map(([code]) => code);
const PCI_ITEMS = (CBE.pcis || []).map(([code]) => code);
const NOTE_ITEMS = ["co_curricular", "teacher_remark", "pci_note"];
const ALL_ITEMS = new Set([...RATED_ITEMS, ...PCI_ITEMS, ...NOTE_ITEMS]);
const TERM_RE = /^[A-Za-z0-9 ]{1,20}$/;
const NOTE_MAX = 400;

const role = (req) => String(req.user?.role || "").toLowerCase();
const actor = (req) => String(req.user?.name || req.user?.username || "staff").slice(0, 120);
const isOffice = (req) => {
  const r = role(req);
  if (r === "admin") return true;
  const perms = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
  return ["sub_admin", "sub_admin_2", "module_admin"].includes(r) && perms.includes("Reports");
};

async function ensureCompetencySchema(pool) {
  try {
    await pool.request().query(`
      IF OBJECT_ID(N'learner_competency_ratings', N'U') IS NULL
      CREATE TABLE learner_competency_ratings (
        id INT IDENTITY(1,1) PRIMARY KEY,
        student_id INT NOT NULL,
        academic_year INT NOT NULL,
        term NVARCHAR(20) NOT NULL,
        item_code NVARCHAR(20) NOT NULL,
        level NVARCHAR(4) NULL,
        note NVARCHAR(400) NULL,
        rated_by NVARCHAR(120) NULL,
        updated_at DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT UQ_learner_competency UNIQUE (student_id, academic_year, term, item_code)
      )
    `);
  } catch (err) {
    console.error("⚠️  Competency schema ensure failed:", err.message);
  }
}

/* Pure: validate one PUT body. -> { ok, value | message } */
function validateSave(body) {
  const b = body && typeof body === "object" ? body : {};
  const className = String(b.className || "").trim();
  const year = Number.parseInt(b.year, 10);
  const term = String(b.term || "").trim();
  if (!className) return { ok: false, message: "Choose a class." };
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return { ok: false, message: "Choose a valid year." };
  if (!TERM_RE.test(term)) return { ok: false, message: "Choose a valid term." };
  const changes = Array.isArray(b.changes) ? b.changes : [];
  if (!changes.length) return { ok: false, message: "Nothing to save." };
  if (changes.length > 5000) return { ok: false, message: "Too many changes at once." };
  const clean = [];
  for (const c of changes) {
    const studentId = Number.parseInt(c && c.studentId, 10);
    const itemCode = String((c && c.itemCode) || "");
    if (!Number.isInteger(studentId) || studentId <= 0) return { ok: false, message: "Unknown learner in the list." };
    if (!ALL_ITEMS.has(itemCode)) return { ok: false, message: `Unknown item "${itemCode}".` };
    if (NOTE_ITEMS.includes(itemCode)) {
      clean.push({ studentId, itemCode, level: null, note: String(c.note ?? "").trim().slice(0, NOTE_MAX) || null });
    } else {
      const level = c.level == null || c.level === "" ? null : String(c.level).toUpperCase();
      if (level !== null && !LEVELS.has(level)) return { ok: false, message: `"${c.level}" is not a valid level.` };
      clean.push({ studentId, itemCode, level, note: null });
    }
  }
  return { ok: true, value: { className, year, term, changes: clean } };
}

/* Classes this user may rate: everything for the office; for a teacher it depends on the school's
   competencyRaters choice (see the header). */
async function classesFor(req, raters) {
  const pool = req.pool;
  if (isOffice(req)) {
    const r = await pool.request().query(`SELECT DISTINCT studentClass AS name FROM Students WHERE studentClass IS NOT NULL AND studentClass <> '' ORDER BY studentClass`);
    return r.recordset.map((x) => x.name);
  }
  if (role(req) !== "teacher" || raters === "office_only") return [];
  const out = new Set();
  const tryQuery = async (q) => {
    try {
      const r = await pool.request().input("t", sql.NVarChar(50), String(req.user.id)).query(q);
      r.recordset.forEach((x) => x.className && out.add(x.className));
    } catch (err) {
      if (!/Invalid object name/i.test(String(err.message))) throw err;
    }
  };
  await tryQuery(`SELECT DISTINCT className FROM ClassTeachers WHERE CAST(teacherId AS NVARCHAR(50)) = @t AND className IS NOT NULL ORDER BY className`);
  if (raters === "class_and_subject_teachers") {
    await tryQuery(`SELECT DISTINCT c.name AS className FROM TeacherSubjects ts JOIN Classes c ON c.id = ts.class_id
                    WHERE CAST(ts.teacher_id AS NVARCHAR(50)) = @t`);
  }
  return [...out].sort();
}

/* Pure: the lines a learner's rating sheet / report card shows, for this school's pciMode. */
function catalogFor(pciMode) {
  const base = catalog();
  if (pciMode === "rated") base.pcis = (CBE.pcis || []).map(([code, label]) => ({ code, label }));
  else base.pcis = [];
  if (pciMode === "note") base.notes = [...base.notes, { code: "pci_note", label: "Pertinent and contemporary issues" }];
  base.pciMode = pciMode || "off";
  return base;
}
const loadSetup = async (req) => (await loadCurriculum(req.pool)).options;

/* Ratings rows -> { [studentId]: { [itemCode]: level } } and notes -> { [studentId]: { co_curricular, teacher_remark } } */
function groupRows(rows) {
  const ratings = {};
  const notes = {};
  (rows || []).forEach((r) => {
    const sid = String(r.student_id);
    if (NOTE_ITEMS.includes(r.item_code)) {
      if (r.note) (notes[sid] = notes[sid] || {})[r.item_code] = r.note;
    } else if (r.level) {
      (ratings[sid] = ratings[sid] || {})[r.item_code] = r.level;
    }
  });
  return { ratings, notes };
}

const catalog = () => ({
  levels: CBE.levels.map(([code, label]) => ({ code, label })),
  competencies: CBE.competencies.map(([code, label]) => ({ code, label })),
  values: CBE.values.map(([code, label]) => ({ code, label })),
  notes: [{ code: "co_curricular", label: "Co-curricular activities" }, { code: "teacher_remark", label: "Class teacher's remark" }],
});

const deniedMessage = (raters) => (raters === "office_only"
  ? "This school has the office rate competencies and values."
  : raters === "class_and_subject_teachers"
    ? "Only teachers of this class or the office can rate it."
    : "Only the class teacher or the office can rate this class.");

router.use(protect);

router.get("/catalog", async (req, res) => res.json(catalogFor((await loadSetup(req)).pciMode)));

router.get("/classes", async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    const setup = await loadSetup(req);
    res.json({ classes: await classesFor(req, setup.competencyRaters), office: isOffice(req), raters: setup.competencyRaters });
  } catch (err) {
    console.error("COMPETENCY CLASSES:", err.message);
    res.status(500).json({ message: "Could not load your classes" });
  }
});

router.get("/", async (req, res) => {
  const className = String(req.query.className || "").trim();
  const year = Number.parseInt(req.query.year, 10);
  const term = String(req.query.term || "").trim();
  if (!className || !Number.isInteger(year) || !TERM_RE.test(term)) return res.status(400).json({ message: "Choose a class, year and term." });
  try {
    const setup = await loadSetup(req);
    const allowed = await classesFor(req, setup.competencyRaters);
    if (!allowed.includes(className)) return res.status(403).json({ message: deniedMessage(setup.competencyRaters) });
    await ensureCompetencySchema(req.pool);
    const students = (await req.pool.request().input("c", sql.NVarChar, className)
      .query(`SELECT id, name, admissionNo FROM Students WHERE studentClass = @c AND (status IS NULL OR status <> 'graduated') ORDER BY name`)).recordset;
    const ids = students.map((s) => Number(s.id)).filter(Number.isInteger);
    let rows = [];
    if (ids.length) {
      rows = (await req.pool.request().input("y", sql.Int, year).input("t", sql.NVarChar(20), term)
        .query(`SELECT student_id, item_code, level, note FROM learner_competency_ratings
                WHERE academic_year = @y AND term = @t AND student_id IN (${ids.join(",")})`)).recordset; // integers only
    }
    res.set("Cache-Control", "no-store");
    res.json({ students, ...groupRows(rows), catalog: catalogFor(setup.pciMode) });
  } catch (err) {
    console.error("COMPETENCY LIST:", err.message);
    res.status(500).json({ message: "Could not load the ratings" });
  }
});

router.put("/", requireRecentAuth("marks", { within: MARKS_WINDOW_S }), async (req, res) => {
  const v = validateSave(req.body);
  if (!v.ok) return res.status(400).json({ message: v.message });
  const { className, year, term, changes } = v.value;
  try {
    const setup = await loadSetup(req);
    const allowed = await classesFor(req, setup.competencyRaters);
    if (!allowed.includes(className)) return res.status(403).json({ message: deniedMessage(setup.competencyRaters) });
    await ensureCompetencySchema(req.pool);
    const members = new Set((await req.pool.request().input("c", sql.NVarChar, className)
      .query(`SELECT id FROM Students WHERE studentClass = @c`)).recordset.map((s) => Number(s.id)));
    if (changes.some((c) => !members.has(c.studentId))) return res.status(400).json({ message: "A learner in the list is not in this class." });
    const by = actor(req);
    for (const c of changes) {
      const rq = req.pool.request()
        .input("s", sql.Int, c.studentId).input("y", sql.Int, year).input("t", sql.NVarChar(20), term)
        .input("i", sql.NVarChar(20), c.itemCode).input("l", sql.NVarChar(4), c.level).input("n", sql.NVarChar(NOTE_MAX), c.note).input("b", sql.NVarChar(120), by);
      if (c.level === null && c.note === null) {
        await rq.query(`DELETE FROM learner_competency_ratings WHERE student_id = @s AND academic_year = @y AND term = @t AND item_code = @i`);
      } else {
        await rq.query(`
          IF EXISTS (SELECT 1 FROM learner_competency_ratings WHERE student_id = @s AND academic_year = @y AND term = @t AND item_code = @i)
            UPDATE learner_competency_ratings SET level = @l, note = @n, rated_by = @b, updated_at = GETDATE()
            WHERE student_id = @s AND academic_year = @y AND term = @t AND item_code = @i
          ELSE
            INSERT INTO learner_competency_ratings (student_id, academic_year, term, item_code, level, note, rated_by)
            VALUES (@s, @y, @t, @i, @l, @n, @b)`);
      }
    }
    res.json({ ok: true, saved: changes.length, rated_by: by, updated_at: new Date().toISOString() });
  } catch (err) {
    console.error("COMPETENCY SAVE:", err.message);
    res.status(500).json({ message: "Could not save the ratings" });
  }
});

/* GET /api/student/competencies?studentId=&year=&term=  (server.js mounts it with ownStudentIdForStudents)
   Without year/term: the most recently rated period. -> { period, ratings, notes, catalog } */
async function studentCompetencies(req, res) {
  const studentId = Number.parseInt(req.query.studentId, 10);
  if (!Number.isInteger(studentId) || studentId <= 0) return res.status(400).json({ message: "studentId required" });
  try {
    await ensureCompetencySchema(req.pool);
    let year = Number.parseInt(req.query.year, 10);
    let term = String(req.query.term || "").trim();
    if (!Number.isInteger(year) || !TERM_RE.test(term)) {
      const last = (await req.pool.request().input("s", sql.Int, studentId)
        .query(`SELECT TOP 1 academic_year, term FROM learner_competency_ratings WHERE student_id = @s ORDER BY academic_year DESC, updated_at DESC`)).recordset[0];
      if (!last) return res.json({ period: null, ratings: {}, notes: {}, catalog: catalogFor((await loadSetup(req)).pciMode) });
      year = last.academic_year; term = last.term;
    }
    const rows = (await req.pool.request().input("s", sql.Int, studentId).input("y", sql.Int, year).input("t", sql.NVarChar(20), term)
      .query(`SELECT student_id, item_code, level, note FROM learner_competency_ratings WHERE student_id = @s AND academic_year = @y AND term = @t`)).recordset;
    const g = groupRows(rows);
    res.set("Cache-Control", "no-store");
    res.json({ period: { year, term }, ratings: g.ratings[String(studentId)] || {}, notes: g.notes[String(studentId)] || {}, catalog: catalogFor((await loadSetup(req)).pciMode) });
  } catch (err) {
    console.error("STUDENT COMPETENCIES:", err.message);
    res.status(500).json({ message: "Could not load the ratings" });
  }
}

module.exports = router;
module.exports.ensureCompetencySchema = ensureCompetencySchema;
module.exports.studentCompetencies = studentCompetencies;
module.exports.validateSave = validateSave;
module.exports.groupRows = groupRows;
module.exports.catalog = catalog;
module.exports.catalogFor = catalogFor;
module.exports.classesFor = classesFor;
