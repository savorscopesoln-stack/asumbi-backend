/* =========================================================================
   /api/staff-roles — premade account templates, teacher-held extra roles,
   standalone account access editing, and the duty roster.
   Mounted behind protect in server.js. Management of templates/teacher
   roles/account access is for the school administrator (adminOnly, which
   also admits module_admin exactly like account creation does). The duty
   roster itself is page-gated ("Duty Roster") so the TOD Office account —
   and a teacher whose TOD week is running — can open it too.
========================================================================= */
const express = require("express");
const router = express.Router();
const { authorize, requirePage } = require("../middleware/authMiddleware");
const { TEMPLATES } = require("../utils/accountTemplates");
const S = require("../services/staffRoles/service");

const adminOnly = authorize("admin");
const wrap = (fn) => async (req, res) => {
  try {
    const out = await fn(req, res);
    if (res.headersSent) return;
    if (out && typeof out.status === "number" && out.body) return res.status(out.status).json(out.body);
    res.json(out);
  } catch (e) {
    const status = e && e.status ? e.status : 500;
    if (status >= 500) console.log("STAFF ROLES ERROR:", e.message);
    res.status(status).json({ message: e.message || "Could not complete that." });
  }
};
const actorOf = async (req) => {
  try { return await require("../services/care/access").actorName(req.pool, req.user); }
  catch { return req.user?.username || "Admin"; }
};
/* Teachers list for pickers: administrator, or anyone whose pages include
   Registration / Duty Roster (the screens that pick teachers). */
const canPickTeachers = (req, res, next) => {
  const role = String(req.user?.role || "").toLowerCase();
  const perms = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
  if (role === "admin" || role === "module_admin" || perms.includes("Registration") || perms.includes("Duty Roster")) return next();
  return res.status(403).json({ message: "You do not have access to staff accounts." });
};

/* Premade templates (suggested pages + hard limits) for the pickers. */
router.get("/templates", (req, res) => res.json({ templates: TEMPLATES }));

/* Teachers for the pickers. */
router.get("/teachers", canPickTeachers, wrap(async (req) => ({ teachers: await S.listTeachers(req.pool) })));

/* ---- teacher-held extra roles (no separate login) ---- */
router.get("/teacher-roles", adminOnly, wrap(async (req) => ({ roles: await S.listTeacherRoles(req.pool) })));
router.post("/teacher-roles", adminOnly, wrap(async (req) => {
  const actor = { id: req.user.id, name: await actorOf(req) };
  const role = await S.assignTeacherRole(req.pool, actor, req.body || {});
  return { status: 201, body: { message: "Role added to the teacher's account.", role } };
}));
router.delete("/teacher-roles/:id", adminOnly, wrap(async (req) => {
  await S.deactivateTeacherRole(req.pool, req.params.id);
  return { message: "Role removed." };
}));

/* ---- standalone staff account page access (redo after creation) ---- */
router.put("/users/:id/access", adminOnly, wrap(async (req) => {
  const user = await S.setUserAccess(req.pool, req.params.id, req.body || {});
  return { message: "Page access updated.", user };
}));

/* ---- the teacher's own effective roles + duty dashboard data ---- */
router.get("/me", wrap(async (req) => {
  if (String(req.user?.role || "").toLowerCase() !== "teacher" || req.user?.source !== "Teachers") {
    return { status: 403, body: { message: "For teacher accounts only." } };
  }
  return await S.meForTeacher(req.pool, req.user.id);
}));

/* ---- duty roster ---- */
router.get("/duty-roster", requirePage("Duty Roster"), wrap(async (req) =>
  ({ weeks: await S.listRoster(req.pool, req.query.from, req.query.to) })));
router.post("/duty-roster/generate", requirePage("Duty Roster"), wrap(async (req) => {
  const actor = { id: req.user.id, name: await actorOf(req) };
  const out = await S.generateRoster(req.pool, actor, req.body || {});
  return { status: 201, body: { message: `Roster generated for ${out.weeksCreated} week(s).`, ...out } };
}));
router.delete("/duty-roster/:id", requirePage("Duty Roster"), wrap(async (req) => {
  await S.deleteRosterWeek(req.pool, req.params.id);
  return { message: "Roster week deleted." };
}));

module.exports = router;
