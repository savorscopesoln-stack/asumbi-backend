/* =========================================================================
   CBET UNIT MARK SHEET (TVET CDACC)
   The trainer records, per trainee and unit of competency and term:
   formative theory, formative practical, summative theory, summative
   practical (each 0-100), and the unit's theory share (10 / 30 / 40 / 50 %).
   The server computes theory, practical and overall marks and the
   competence decision with utils/cbetMarks.js, so the sheet, the report
   card and any export agree.

   Mounted at /api/cbet-marks (server.js), staff only:
     GET /?className=&subjectId=&year=&term=   class list with marks + results
     PUT /                                     save marks for one class + unit + term
   and GET /api/student/cbet-units (server.js): one trainee's units for a term
   (students see only their own) for the report card.

   Who may write: the admin, a sub-admin with the "Reports" page, or a teacher
   (trainers enter marks for their units, exactly like Marks entry).
========================================================================= */
const express = require("express");
const { requireRecentAuth, MARKS_WINDOW_S } = require("../utils/sessionToken"); // update 8: confirm it's you before saving marks
const sql = require("mssql");
const { protect } = require("../middleware/authMiddleware");
const C = require("../utils/cbetMarks");
const { loadCurriculum } = require("../utils/curriculumOptions");
const { loadGradingSystem, getGradeForScore } = require("../utils/grading");

const router = express.Router();
const TERM_RE = /^[A-Za-z0-9 ]{1,20}$/;
const FIELDS = [["formativeTheory", "formative_theory"], ["formativePractical", "formative_practical"], ["summativeTheory", "summative_theory"], ["summativePractical", "summative_practical"]];

const role = (req) => String(req.user?.role || "").toLowerCase();
const actor = (req) => String(req.user?.name || req.user?.username || "staff").slice(0, 120);
const canWrite = (req) => {
  const r = role(req);
  if (r === "admin" || r === "teacher") return true;
  const perms = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
  return ["sub_admin", "sub_admin_2", "module_admin"].includes(r) && perms.includes("Reports");
};

async function ensureCbetSchema(pool) {
  try {
    await pool.request().query(`
      IF OBJECT_ID(N'cbet_unit_marks', N'U') IS NULL
      CREATE TABLE cbet_unit_marks (
        id INT IDENTITY(1,1) PRIMARY KEY,
        student_id INT NOT NULL,
        subject_id INT NOT NULL,
        academic_year INT NOT NULL,
        term NVARCHAR(20) NOT NULL,
        formative_theory DECIMAL(5,2) NULL,
        formative_practical DECIMAL(5,2) NULL,
        summative_theory DECIMAL(5,2) NULL,
        summative_practical DECIMAL(5,2) NULL,
        theory_weight INT NOT NULL DEFAULT 30,
        updated_by NVARCHAR(120) NULL,
        updated_at DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT UQ_cbet_unit_marks UNIQUE (student_id, subject_id, academic_year, term)
      )
    `);
  } catch (err) {
    console.error("⚠️  CBET marks schema ensure failed:", err.message);
  }
}

/* Pure: validate one PUT body. -> { ok, value | message } */
function validateSave(body) {
  const b = body && typeof body === "object" ? body : {};
  const className = String(b.className || "").trim();
  const subjectId = Number.parseInt(b.subjectId, 10);
  const year = Number.parseInt(b.year, 10);
  const term = String(b.term || "").trim();
  if (!className) return { ok: false, message: "Choose a class." };
  if (!Number.isInteger(subjectId) || subjectId <= 0) return { ok: false, message: "Choose a unit." };
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return { ok: false, message: "Choose a valid year." };
  if (!TERM_RE.test(term)) return { ok: false, message: "Choose a valid term." };
  const theoryWeight = C.cleanTheoryWeight(b.theoryWeight);
  const marks = Array.isArray(b.marks) ? b.marks : [];
  if (!marks.length) return { ok: false, message: "Nothing to save." };
  if (marks.length > 2000) return { ok: false, message: "Too many rows at once." };
  const clean = [];
  for (const m of marks) {
    const studentId = Number.parseInt(m && m.studentId, 10);
    if (!Number.isInteger(studentId) || studentId <= 0) return { ok: false, message: "Unknown trainee in the list." };
    const row = { studentId };
    for (const [k] of FIELDS) {
      const v = C.cleanMark(m[k]);
      if (Number.isNaN(v)) return { ok: false, message: "Marks must be between 0 and 100." };
      row[k] = v;
    }
    clean.push(row);
  }
  return { ok: true, value: { className, subjectId, year, term, theoryWeight, marks: clean } };
}

const toRow = (r) => ({
  formativeTheory: r.formative_theory == null ? null : Number(r.formative_theory),
  formativePractical: r.formative_practical == null ? null : Number(r.formative_practical),
  summativeTheory: r.summative_theory == null ? null : Number(r.summative_theory),
  summativePractical: r.summative_practical == null ? null : Number(r.summative_practical),
  theoryWeight: r.theory_weight,
});

function withResult(row, gradingSystem) {
  const result = C.computeUnit(row);
  return { ...row, ...result, rating: C.ratingFor(result, (n) => getGradeForScore(n, gradingSystem)) };
}

router.use(protect);
router.use((req, res, next) => (canWrite(req) ? next() : res.status(403).json({ message: "Not available." })));

router.get("/", async (req, res) => {
  const className = String(req.query.className || "").trim();
  const subjectId = Number.parseInt(req.query.subjectId, 10);
  const year = Number.parseInt(req.query.year, 10);
  const term = String(req.query.term || "").trim();
  if (!className || !Number.isInteger(subjectId) || !Number.isInteger(year) || !TERM_RE.test(term)) {
    return res.status(400).json({ message: "Choose a class, unit, year and term." });
  }
  try {
    await ensureCbetSchema(req.pool);
    const students = (await req.pool.request().input("c", sql.NVarChar, className)
      .query(`SELECT id, name, admissionNo FROM Students WHERE studentClass = @c AND (status IS NULL OR status <> 'graduated') ORDER BY name`)).recordset;
    const ids = students.map((s) => Number(s.id)).filter(Number.isInteger);
    const rows = ids.length ? (await req.pool.request().input("u", sql.Int, subjectId).input("y", sql.Int, year).input("t", sql.NVarChar(20), term)
      .query(`SELECT * FROM cbet_unit_marks WHERE subject_id = @u AND academic_year = @y AND term = @t AND student_id IN (${ids.join(",")})`)).recordset : []; // integers only
    const gradingSystem = await loadGradingSystem(req.pool);
    const byStudent = {};
    rows.forEach((r) => { byStudent[String(r.student_id)] = withResult(toRow(r), gradingSystem); });
    // A unit that has no marks yet starts at the school's own default share (Curriculum setup).
    const schoolDefault = (await loadCurriculum(req.pool)).options.cbetTheoryWeight;
    const theoryWeight = rows.length ? rows[0].theory_weight : schoolDefault;
    res.set("Cache-Control", "no-store");
    res.json({ students, marks: byStudent, theoryWeight, config: { ...C.CFG, defaultTheoryWeight: schoolDefault } });
  } catch (err) {
    console.error("CBET MARKS LIST:", err.message);
    res.status(500).json({ message: "Could not load the mark sheet" });
  }
});

router.put("/", requireRecentAuth("marks", { within: MARKS_WINDOW_S }), async (req, res) => {
  const v = validateSave(req.body);
  if (!v.ok) return res.status(400).json({ message: v.message });
  const { className, subjectId, year, term, theoryWeight, marks } = v.value;
  try {
    await ensureCbetSchema(req.pool);
    const members = new Set((await req.pool.request().input("c", sql.NVarChar, className)
      .query(`SELECT id FROM Students WHERE studentClass = @c`)).recordset.map((s) => Number(s.id)));
    if (marks.some((m) => !members.has(m.studentId))) return res.status(400).json({ message: "A trainee in the list is not in this class." });
    const by = actor(req);
    for (const m of marks) {
      const rq = req.pool.request()
        .input("s", sql.Int, m.studentId).input("u", sql.Int, subjectId).input("y", sql.Int, year).input("t", sql.NVarChar(20), term)
        .input("w", sql.Int, theoryWeight).input("b", sql.NVarChar(120), by);
      FIELDS.forEach(([k], i) => rq.input(`m${i}`, sql.Decimal(5, 2), m[k]));
      const empty = FIELDS.every(([k]) => m[k] == null);
      if (empty) {
        await rq.query(`DELETE FROM cbet_unit_marks WHERE student_id = @s AND subject_id = @u AND academic_year = @y AND term = @t`);
        continue;
      }
      await rq.query(`
        IF EXISTS (SELECT 1 FROM cbet_unit_marks WHERE student_id = @s AND subject_id = @u AND academic_year = @y AND term = @t)
          UPDATE cbet_unit_marks SET formative_theory = @m0, formative_practical = @m1, summative_theory = @m2, summative_practical = @m3,
                 theory_weight = @w, updated_by = @b, updated_at = GETDATE()
          WHERE student_id = @s AND subject_id = @u AND academic_year = @y AND term = @t
        ELSE
          INSERT INTO cbet_unit_marks (student_id, subject_id, academic_year, term, formative_theory, formative_practical, summative_theory, summative_practical, theory_weight, updated_by)
          VALUES (@s, @u, @y, @t, @m0, @m1, @m2, @m3, @w, @b)`);
    }
    // One theory share per unit and term: keep every row of the unit on the same weight.
    await req.pool.request().input("u", sql.Int, subjectId).input("y", sql.Int, year).input("t", sql.NVarChar(20), term).input("w", sql.Int, theoryWeight)
      .query(`UPDATE cbet_unit_marks SET theory_weight = @w WHERE subject_id = @u AND academic_year = @y AND term = @t`);
    res.json({ ok: true, saved: marks.length, updated_by: by, updated_at: new Date().toISOString() });
  } catch (err) {
    console.error("CBET MARKS SAVE:", err.message);
    res.status(500).json({ message: "Could not save the mark sheet" });
  }
});

/* GET /api/student/cbet-units?studentId=&year=&term=   Without year/term: the latest term with marks. */
async function studentCbetUnits(req, res) {
  const studentId = Number.parseInt(req.query.studentId, 10);
  if (!Number.isInteger(studentId) || studentId <= 0) return res.status(400).json({ message: "studentId required" });
  try {
    await ensureCbetSchema(req.pool);
    let year = Number.parseInt(req.query.year, 10);
    let term = String(req.query.term || "").trim();
    if (!Number.isInteger(year) || !TERM_RE.test(term)) {
      const last = (await req.pool.request().input("s", sql.Int, studentId)
        .query(`SELECT TOP 1 academic_year, term FROM cbet_unit_marks WHERE student_id = @s ORDER BY academic_year DESC, updated_at DESC`)).recordset[0];
      if (!last) return res.json({ period: null, units: [], config: C.CFG });
      year = last.academic_year; term = last.term;
    }
    const rows = (await req.pool.request().input("s", sql.Int, studentId).input("y", sql.Int, year).input("t", sql.NVarChar(20), term)
      .query(`SELECT m.*, s.name AS subjectName, s.code AS subjectCode FROM cbet_unit_marks m LEFT JOIN Subjects s ON s.id = m.subject_id
              WHERE m.student_id = @s AND m.academic_year = @y AND m.term = @t`)).recordset;
    const gradingSystem = await loadGradingSystem(req.pool);
    const units = rows.map((r) => ({ subjectId: r.subject_id, subjectName: r.subjectName || "Unit", subjectCode: r.subjectCode || null, ...withResult(toRow(r), gradingSystem) }))
      .sort((a, b) => String(a.subjectName).localeCompare(String(b.subjectName)));
    res.set("Cache-Control", "no-store");
    res.json({ period: { year, term }, units, config: C.CFG });
  } catch (err) {
    console.error("STUDENT CBET UNITS:", err.message);
    res.status(500).json({ message: "Could not load the unit marks" });
  }
}

module.exports = router;
module.exports.ensureCbetSchema = ensureCbetSchema;
module.exports.studentCbetUnits = studentCbetUnits;
module.exports.validateSave = validateSave;
module.exports.withResult = withResult;
