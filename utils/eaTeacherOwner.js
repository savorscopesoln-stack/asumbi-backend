/* =========================================================================
   UPDATE 81: A TEACHER RUNS THEIR OWN E-ASSESSMENT LIKE THE ADMIN DOES
   The per-assessment controls of the admin's E-Assessments card (who can sit and when, Start / Stop,
   desktop only, Safe Exam Browser, exam security, quick stats, the attendance PDF, delete) are also open
   to the teacher who SET the assessment (e_assessments.teacher_id). The one thing kept for the admin is
   approval: a teacher can only Start an assessment the admin approved.

   ownTeacherOr(pageKey, opts) replaces requirePage(pageKey) on those routes:
     - admins and sub-admins with the page pass exactly as before;
     - a teacher passes only for assessments they own (req.params.id, or every id in req.body.ids);
     - opts.start:     turning it ON (toggle-active while Inactive) needs status = 'approved';
     - opts.delete:    refused once a student has handed in a script (only the admin deletes it then);
     - opts.classOnly: student_ids in the body are kept to students of the assessment's class.
   Pure helpers (ownerDecision) are tested in tests/eaTeacherOwner.test.js.
========================================================================= */
const sql = require("mssql");
const { requirePage } = require("../middleware/authMiddleware");

const toInt = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : null; };
const roleOf = (user) => String((user && user.role) || "").toLowerCase().trim();

const MSG = {
  notYours: "Only the teacher who set this assessment, or the admin, can do this.",
  notApproved: "The admin has not approved this assessment yet. You can start it once it is approved.",
  hasScripts: "Students have already handed in this assessment, so only the admin can delete it.",
  noIds: "No assessments selected",
};

/* rows: [{ id, teacher_id, status, active_status, submitted }] -> { ok, status?, message? } */
function ownerDecision(userId, rows, ids, opts = {}) {
  if (!ids.length) return { ok: false, status: 400, message: MSG.noIds };
  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  for (const id of ids) {
    const r = byId.get(Number(id));
    if (!r) return { ok: false, status: 404, message: "Assessment not found" };
    if (r.teacher_id == null || Number(r.teacher_id) !== Number(userId)) return { ok: false, status: 403, message: MSG.notYours };
    if (opts.start && r.active_status !== "Active" && String(r.status || "").toLowerCase() !== "approved") {
      return { ok: false, status: 403, message: MSG.notApproved };
    }
    if (opts.delete && Number(r.submitted) > 0) return { ok: false, status: 409, message: MSG.hasScripts };
  }
  return { ok: true };
}

async function loadRows(pool, ids) {
  const r = await pool.request().input("ids", sql.NVarChar(sql.MAX), JSON.stringify(ids)).query(`
    SELECT ea.id, ea.teacher_id, ea.status, ea.active_status, ea.class_id,
           (SELECT COUNT(*) FROM e_assessment_submissions s
             WHERE s.e_assessment_id = ea.id AND s.submitted_at IS NOT NULL) AS submitted
    FROM e_assessments ea
    WHERE ea.id IN (SELECT CAST(value AS INT) FROM OPENJSON(@ids))`);
  return r.recordset || [];
}

async function classStudentIds(pool, classId) {
  const r = await pool.request().input("c", sql.Int, toInt(classId) || 0).query(`
    SELECT st.id FROM Students st JOIN Classes c ON UPPER(LTRIM(RTRIM(st.studentClass))) = UPPER(LTRIM(RTRIM(c.name)))
    WHERE c.id = @c AND (st.status IS NULL OR LTRIM(RTRIM(st.status)) = '' OR LOWER(st.status) = 'active')`);
  return new Set((r.recordset || []).map((x) => x.id));
}

function ownTeacherOr(pageKey, opts = {}) {
  const pageGate = requirePage(pageKey);
  return async (req, res, next) => {
    if (roleOf(req.user) !== "teacher") return pageGate(req, res, next);
    try {
      const ids = opts.delete
        ? [...new Set((Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(toInt).filter(Boolean))]
        : [toInt(req.params.id)].filter(Boolean);
      const rows = ids.length ? await loadRows(req.pool, ids) : [];
      const d = ownerDecision(req.user.id, rows, ids, opts);
      if (!d.ok) return res.status(d.status).json({ success: false, message: d.message });
      if (opts.classOnly && req.body && Array.isArray(req.body.student_ids) && rows[0]) {
        const inClass = await classStudentIds(req.pool, rows[0].class_id);
        req.body.student_ids = req.body.student_ids.map(toInt).filter((x) => x && inClass.has(x));
      }
      req.eaTeacherOwner = true;
      return next();
    } catch (err) {
      console.error("E-ASSESSMENT OWNER CHECK ERROR:", err.message);
      return res.status(500).json({ success: false, message: "Could not check this assessment. Try again." });
    }
  };
}

/* Colleagues a teacher can add as question setters: names only (no phone or email). */
async function listColleagues(pool, selfId) {
  const r = await pool.request().input("me", sql.Int, toInt(selfId) || 0).query(`
    SELECT id, name, staffId FROM Teachers
    WHERE id <> @me
    ORDER BY name ASC`);
  return r.recordset || [];
}

module.exports = { ownTeacherOr, ownerDecision, listColleagues, MSG };
