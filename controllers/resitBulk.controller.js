/* POST /admin/resit/bulk
   Existing checkbox API: { items:[{assessment_id,student_id}], score_policy, starts_at, expires_at }
   Scope API: { assessment_id, scope:'students'|'class'|'school', student_ids:[], class_id,
                score_policy, starts_at, expires_at }
   Class/school recipients are resolved on the server, independently of the
   assessment's original class or restriction list. Active students only. */
const sql = require("mssql");
const { parseResitSchedule, formatEAT } = require("../utils/resitSchedule");
const { notifyUsers } = require("../utils/notify");
const MAX_LEGACY_BULK = 500;
const CONCURRENCY = 6;

const toInt = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const uniq = (values) => [...new Set(values.map(toInt).filter(Boolean))];

async function callController(fn, req, body, extra = {}) {
  const out = { status: 200, body: null };
  const res = { status(c) { out.status = c; return res; }, json(b) { out.body = b; return res; } };
  await fn({ pool: req.pool, user: req.user, body, ...extra }, res);
  return out;
}

async function scopedStudents(pool, scope, classId) {
  const request = pool.request();
  if (scope === "class") request.input("classId", sql.Int, classId);
  const result = await request.query(`
    SELECT st.id, st.name, st.status, 0 AS deactivated
    FROM Students st
    ${scope === "class" ? "INNER JOIN Classes c ON UPPER(LTRIM(RTRIM(st.studentClass))) = UPPER(LTRIM(RTRIM(c.name)))" : ""}
    WHERE (st.status IS NULL OR LTRIM(RTRIM(st.status)) = '' OR LOWER(LTRIM(RTRIM(st.status))) = 'active')
      ${scope === "class" ? "AND c.id = @classId" : ""}
      AND NOT EXISTS (SELECT 1 FROM e_assessment_blocked_students bz WHERE bz.student_id = st.id)
    ORDER BY st.name`);
  return result.recordset || [];
}

const grantResitBulk = async (req, res) => {
  try {
    const body = req.body || {};
    const schedule = parseResitSchedule(body);
    if (schedule.error) return res.status(400).json({ success: false, message: schedule.error });
    const window = { starts_at: schedule.starts.toISOString(), expires_at: schedule.expires.toISOString() };
    const score_policy = body.score_policy === "keep_best" ? "keep_best" : "replace";
    const scopeRaw = String(body.scope || "").toLowerCase();
    const scope = scopeRaw === "student" || scopeRaw === "single" || scopeRaw === "multiple" ? "students"
      : scopeRaw === "all" || scopeRaw === "whole_school" ? "school" : scopeRaw;
    const scoped = !!scope;
    let items = [];
    let assessment = null;
    const studentInfo = new Map();

    if (scoped) {
      if (!["students", "class", "school"].includes(scope)) return res.status(400).json({ success: false, message: "Choose students, a class or the entire school." });
      const aid = toInt(body.assessment_id);
      if (!aid) return res.status(400).json({ success: false, message: "Choose an assessment." });
      const ar = await req.pool.request().input("aid", sql.Int, aid).query(`SELECT id, title FROM e_assessments WHERE id = @aid`);
      assessment = ar.recordset[0];
      if (!assessment) return res.status(404).json({ success: false, message: "Assessment not found." });
      let ids = [];
      if (scope === "students") {
        ids = uniq(Array.isArray(body.student_ids) ? body.student_ids : []);
        if (!ids.length) return res.status(400).json({ success: false, message: "Select at least one student." });
      } else {
        const classId = toInt(body.class_id);
        if (scope === "class" && !classId) return res.status(400).json({ success: false, message: "Choose a class." });
        if (scope === "class") {
          const cr = await req.pool.request().input("classId", sql.Int, classId).query(`SELECT id FROM Classes WHERE id = @classId`);
          if (!cr.recordset.length) return res.status(404).json({ success: false, message: "Class not found." });
        }
        const students = await scopedStudents(req.pool, scope, classId);
        students.forEach((s) => studentInfo.set(s.id, s));
        ids = students.map((s) => s.id).filter(Boolean);
        if (!ids.length) return res.status(409).json({ success: false, message: scope === "class" ? "This class has no active students with e-assessment access." : "There are no active students with e-assessment access." });
      }
      items = ids.map((student_id) => ({ assessment_id: aid, student_id }));
    } else {
      const raw = Array.isArray(body.items) ? body.items : [];
      const seen = new Set();
      for (const it of raw) {
        const aid = toInt(it?.assessment_id), sid = toInt(it?.student_id);
        if (!aid || !sid) continue;
        const key = `${aid}:${sid}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({ assessment_id: aid, student_id: sid });
      }
      if (!items.length) return res.status(400).json({ success: false, message: "Select at least one student." });
      if (items.length > MAX_LEGACY_BULK) return res.status(400).json({ success: false, message: `Too many at once (max ${MAX_LEGACY_BULK}). Select fewer and repeat.` });
    }

    const { grantResit } = require("./eAssessment.controller");
    const grantedIds = [];
    const failed = [];
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (cursor < items.length) {
        const it = items[cursor++];
        try {
          const extra = { resitSchedule: schedule };
          if (scoped) Object.assign(extra, { skipResitNotification: true, resitContext: { assessment, student: studentInfo.get(it.student_id) } });
          const out = await callController(grantResit, req, { ...it, score_policy, ...window }, extra);
          if (out.status < 300 && out.body?.success) grantedIds.push(it.student_id);
          else failed.push({ ...it, student_name: studentInfo.get(it.student_id)?.name, message: out.body?.message || "Could not grant" });
        } catch (e) { failed.push({ ...it, student_name: studentInfo.get(it.student_id)?.name, message: e.message || "Could not grant" }); }
      }
    }));

    if (scoped && grantedIds.length) {
      const when = schedule.starts.getTime() <= Date.now() + 1000 ? "now" : `on ${formatEAT(schedule.starts)}`;
      try {
        await notifyUsers(req.pool, grantedIds.map((id) => ({ id, source: "Students" })), {
          title: "Resit Opportunity",
          message: `You have been given another attempt at "${assessment.title || "an assessment"}". It opens ${when} and expires on ${formatEAT(schedule.expires)}. Sign in to the exam during that window.`,
          type: "exam",
        });
      } catch (e) { console.error("BULK RESIT NOTIFY ERROR:", e.message); }
    }

    const granted = grantedIds.length;
    res.json({ success: granted > 0, granted, failed, scope: scoped ? scope : null, ...window,
      message: granted ? `Resit granted to ${granted} student${granted === 1 ? "" : "s"}${failed.length ? ` — ${failed.length} could not be granted` : ""}.`
        : (failed[0]?.message || "Nothing was granted.") });
  } catch (err) {
    console.error("BULK RESIT ERROR:", err);
    res.status(500).json({ success: false, message: "Server error granting resits" });
  }
};

module.exports = { grantResitBulk };
