/* =========================================================================
   UPDATE 80: WHO TEACHES WHAT — /api/teaching (Staff & Users → Who teaches what, and Ranks → Class teachers)
   GET    /                  -> { classes, subjects, teachers, assignments[{id, teacher_id, subject_id, class_id}],
                                  class_teachers[{class_id, class_name, teacher_id, name}] }
   PUT    /cell              { class_id, subject_id, teacher_ids[] }   exactly these teachers teach it ([] clears it)
   POST   /add               { teacher_ids[], subject_ids[], class_ids[] } every combination not set yet
   DELETE /                  { ids[] }                                 remove entries
   PUT    /class-teacher     { class_id, teacher_id | null }          one class teacher per class
   Needs the Teachers page (admins always). The logic lives in utils/teaching.js.
========================================================================= */
const express = require("express");
const T = require("../utils/teaching");

function teachingRouter(deps = {}) {
  const router = express.Router();
  const { protect, requirePage } = deps.auth || require("../middleware/authMiddleware");
  const guard = [protect, requirePage("Teachers")];
  const send = (res, r, okMessage) => (r.ok ? res.json({ success: true, ...r, ok: undefined, message: okMessage(r) }) : res.status(r.status || 400).json({ success: false, message: r.message }));
  const wrap = (label, fn) => async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    try { await fn(req, res); } catch (err) { console.error(`TEACHING ${label} ERROR:`, err); res.status(500).json({ success: false, message: "Could not save. Try again." }); }
  };
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  router.get("/", ...guard, wrap("LOAD", async (req, res) => res.json({ success: true, ...(await T.overview(req.pool)) })));

  router.put("/cell", ...guard, wrap("CELL", async (req, res) => {
    const b = req.body || {};
    const r = await T.setCell(req.pool, { classId: b.class_id, subjectId: b.subject_id, teacherIds: b.teacher_ids }, req.user?.id);
    send(res, r, (x) => (x.added || x.removed ? "Saved." : "No change."));
  }));

  router.post("/add", ...guard, wrap("ADD", async (req, res) => {
    const b = req.body || {};
    const r = await T.addAssignments(req.pool, { teacherIds: b.teacher_ids, subjectIds: b.subject_ids, classIds: b.class_ids }, req.user?.id);
    send(res, r, (x) => (x.added ? `${plural(x.added, "entry", "entries")} added${x.skipped ? `, ${x.skipped} already set` : ""}.` : "All of those were already set."));
  }));

  router.delete("/", ...guard, wrap("REMOVE", async (req, res) => {
    const r = await T.removeAssignments(req.pool, (req.body || {}).ids, req.user?.id);
    send(res, r, (x) => `${plural(x.removed, "entry", "entries")} removed.`);
  }));

  router.put("/class-teacher", ...guard, wrap("CLASS TEACHER", async (req, res) => {
    const b = req.body || {};
    const r = await T.setClassTeacher(req.pool, { classId: b.class_id, teacherId: b.teacher_id });
    send(res, r, (x) => (x.teacher_name ? `${x.teacher_name} is the class teacher of ${x.class_name}.` : `${x.class_name} has no class teacher now.`));
  }));

  return router;
}

module.exports = teachingRouter;
