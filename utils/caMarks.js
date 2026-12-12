/* =========================================================================
   CONTINUOUS-ASSESSMENT MARKS (POST /api/marks/save) — update 70
   Since update 70 only the office (admin, or a sub-admin with the Marks page) types these marks;
   teachers enter marks only for paper-and-pen exams the office asks for (routes/paperMarks.js).

   Rules (each fixes a bug found in the review):
     • A blank mark means "no mark": nothing is written, and a mark saved before is removed.
       (Before, a blank box was saved as 0, so absent students got 0 / Fail and a "marks posted"
       notice, and the zeros pulled every average down.)
     • A mark must be a number from 0 to the assessment's total (2 decimals at most). Anything
       else is refused with a list of the rows to correct, and nothing is saved.
     • Only students on the assessment's list, only the assessment's subjects (when it has a
       subject list), only Active assessments that have started, and never an exam's own record
       (sourceSystem 'e_assessment': those marks come from exam marking and release).
     • One transaction for the whole class, with a range lock on each row, so two saves at the
       same moment cannot write the same mark twice and a failure saves nothing.
========================================================================= */

const gradeFor = (p) => (p >= 75 ? "Distinction" : p >= 60 ? "Credit" : p >= 40 ? "Pass" : "Fail");
const blank = (v) => v === undefined || v === null || String(v).trim() === "";
const toInt = (v) => { const n = parseInt(v, 10); return Number.isNaN(n) ? null : n; };

/** Turns the browser's rows into { studentId, score|null } and a list of errors. */
function cleanRows(data, { max, roster = null }) {
  const rows = [];
  const errors = [];
  const seen = new Set();
  for (const m of Array.isArray(data) ? data : []) {
    const studentId = toInt(m && m.studentId);
    if (!studentId) { errors.push({ studentId: null, message: "no student" }); continue; }
    if (roster && !roster.has(studentId)) { errors.push({ studentId, message: "not on this assessment's list" }); continue; }
    if (seen.has(studentId)) continue; // the same student twice: the first row counts
    seen.add(studentId);
    const raw = m.rawScore;
    if (blank(raw)) { rows.push({ studentId, score: null }); continue; }
    const n = Number(String(raw).trim());
    if (!Number.isFinite(n) || n < 0 || n > max) { errors.push({ studentId, message: `must be from 0 to ${max}` }); continue; }
    rows.push({ studentId, score: Math.round(n * 100) / 100 });
  }
  return { rows, errors };
}

/** Why an assessment cannot take marks right now ("" when it can). */
function lockReason(a, now = new Date()) {
  if (!a) return "Assessment not found";
  if (String(a.sourceSystem || "").toLowerCase() === "e_assessment") return "These marks come from the exam's marking and release. Change them there.";
  if (String(a.status || "") !== "Active") return "This assessment is closed. Set it to Active to change its marks.";
  if (a.startDate && new Date(a.startDate).getTime() > now.getTime()) return "This assessment has not opened yet.";
  return "";
}

/** Runs fn(request) inside one transaction when the pool supports it (the live database does). */
async function withTransaction(pool, fn) {
  if (typeof pool.transaction !== "function") return fn(() => pool.request());
  const tx = pool.transaction();
  await tx.begin();
  try {
    const out = await fn(() => tx.request());
    await tx.commit();
    return out;
  } catch (err) {
    try { await tx.rollback(); } catch { /* already rolled back */ }
    throw err;
  }
}

/** Writes the cleaned rows. Returns { saved, cleared, newlyMarked: [studentId] }. */
async function saveRows(pool, sql, { assessmentId, subjectId, max, rows }) {
  return withTransaction(pool, async (request) => {
    let saved = 0, cleared = 0;
    const newlyMarked = [];
    for (const { studentId, score } of rows) {
      const r = request()
        .input("studentId", sql.Int, studentId)
        .input("assessmentId", sql.Int, assessmentId)
        .input("subjectId", sql.Int, subjectId);
      if (score === null) {
        const d = await r.query(`
          DELETE FROM Marks WHERE studentId = @studentId AND assessmentId = @assessmentId AND subjectId = @subjectId;
          SELECT @@ROWCOUNT AS removed;`);
        if (d.recordset && d.recordset[0] && Number(d.recordset[0].removed) > 0) cleared++;
        continue;
      }
      const percentage = max ? Math.round((score / max) * 10000) / 100 : 0;
      const q = await r
        .input("score", sql.Float, score)
        .input("percentage", sql.Float, percentage)
        .input("grade", sql.NVarChar, gradeFor(percentage))
        .query(`
          IF EXISTS (SELECT 1 FROM Marks WITH (UPDLOCK, HOLDLOCK)
                     WHERE studentId = @studentId AND assessmentId = @assessmentId AND subjectId = @subjectId)
            UPDATE Marks SET score = @score, percentage = @percentage, grade = @grade
            WHERE studentId = @studentId AND assessmentId = @assessmentId AND subjectId = @subjectId
          ELSE
          BEGIN
            INSERT INTO Marks (studentId, assessmentId, subjectId, score, percentage, grade)
            VALUES (@studentId, @assessmentId, @subjectId, @score, @percentage, @grade);
            SELECT 1 AS inserted;
          END`);
      if (q && q.recordset && q.recordset[0] && q.recordset[0].inserted) newlyMarked.push(studentId);
      saved++;
    }
    return { saved, cleared, newlyMarked };
  });
}

/* ---------------- the POST /api/marks/save handler ----------------
   body { assessmentId, subjectId, data: [{ studentId, rawScore }] }. rawScore blank = no mark. */
function saveHandler(sql) {
  return async function saveCaMarks(req, res) {
    try {
      const pool = req.pool;
      const { assessmentId, data } = req.body || {};
      const aId = toInt(assessmentId);
      const subjectId = toInt(req.body && req.body.subjectId);
      if (!aId || !Array.isArray(data)) return res.status(400).json({ message: "Invalid payload" });
      if (!subjectId) return res.status(400).json({ message: "subjectId is required" });

      const a = (await pool.request().input("assessmentId", sql.Int, aId)
        .query(`SELECT * FROM Assessments WHERE id = @assessmentId`)).recordset?.[0];
      if (!a) return res.status(404).json({ message: "Assessment not found" });
      const why = lockReason(a);
      if (why) return res.status(409).json({ message: why });
      const max = Number(a.totalMarks) > 0 ? Number(a.totalMarks) : 100;

      const subjects = (await pool.request().input("assessmentId", sql.Int, aId)
        .query(`SELECT subjectId FROM AssessmentSubjects WHERE assessmentId = @assessmentId`)).recordset || [];
      if (subjects.length && !subjects.some((s) => Number(s.subjectId) === subjectId)) {
        return res.status(400).json({ message: "This subject is not part of the assessment." });
      }
      const listed = (await pool.request().input("assessmentId", sql.Int, aId)
        .query(`SELECT studentId FROM AssessmentStudents WHERE assessmentId = @assessmentId`)).recordset || [];
      const roster = listed.length ? new Set(listed.map((x) => Number(x.studentId))) : null;

      const { rows, errors } = cleanRows(data, { max, roster });
      if (errors.length) {
        return res.status(400).json({
          message: `${errors.length} mark${errors.length === 1 ? " needs" : "s need"} correcting. Nothing was saved.`,
          errors,
        });
      }
      const { saved, cleared, newlyMarked } = await saveRows(pool, sql, { assessmentId: aId, subjectId, max, rows });

      // update 34: students whose mark is new get an in-app notice (re-saves and blanks stay quiet)
      if (newlyMarked.length) {
        try {
          let subjectName = "";
          try { subjectName = (await pool.request().input("s", sql.Int, subjectId).query(`SELECT name FROM Subjects WHERE id = @s`)).recordset?.[0]?.name || ""; } catch { /* name is optional */ }
          await require("./notify").notifyUsers(pool, [...new Set(newlyMarked)].map((id) => ({ id, source: "Students" })), {
            title: "New marks posted",
            message: `Your ${subjectName ? `${subjectName} ` : ""}marks for "${a.name || "an assessment"}" are now available.`,
            type: "marks", link: "/student/marks",
            createdBy: toInt(req.user?.id) || null, createdBySource: req.user?.source || null, createdByName: req.user?.name || req.user?.username || null,
          });
        } catch (err) { console.error("MARKS NOTIFY:", err.message); }
      }
      const skipped = rows.length - saved - cleared;
      res.json({
        message: `Marks saved: ${saved}${cleared ? `, ${cleared} cleared` : ""}${skipped ? `, ${skipped} left blank` : ""}.`,
        saved, cleared, blank: skipped,
      });
    } catch (err) {
      console.error("MARKS SAVE ERROR:", err);
      res.status(500).json({ message: "Marks save failed" });
    }
  };
}

module.exports = { gradeFor, cleanRows, lockReason, withTransaction, saveRows, saveHandler };
