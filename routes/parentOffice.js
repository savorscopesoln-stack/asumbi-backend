/* =========================================================================
   /api/parent-office — the school's side of the parent portal (update 90). Mounted behind `protect`.
   Who:
     office   admins and module admins; sub-admins with the "Parents" page — every conversation, notices
     teacher  class teachers — conversations sent to the class teacher of their classes (School Settings ▸
              Class Teachers)
   Settings can only be changed by admins / module admins.
     GET  /stats                     parents signed up, active, students with a parent phone, open messages
     GET  /settings   PUT /settings
     GET  /threads?status&search     GET /threads/:id     POST /threads/:id/reply     PUT /threads/:id/status
     GET  /notices    POST /notices  DELETE /notices/:id  GET /classes
     GET  /parent-account?phone=     who has this number, sign-in state (default 1234 / own password / locked)
     POST /parent-account/reset { phone }   back to 1234 (office)
========================================================================= */
const express = require("express");

function createParentOfficeRouter() {
  const router = express.Router();
  const P = () => require("../services/parents/portal");
  const S = () => require("../services/parents/settings");
  // The name a parent sees on a reply: a teacher's name from Teachers, everyone else from Users.
  const actorName = async (pool, user) => {
    const teacher = String((user && user.role) || "").toLowerCase() === "teacher";
    try {
      const r = await pool.request().input("id", require("mssql").Int, Number(user.id))
        .query(teacher ? `SELECT name, username FROM Teachers WHERE id = @id` : `SELECT name, username FROM Users WHERE id = @id`);
      const row = (r.recordset || [])[0];
      return (row && (row.name || row.username)) || (user && user.username) || (teacher ? "Class teacher" : "School office");
    } catch {
      return (user && user.username) || "School office";
    }
  };
  const wrap = (fn) => async (req, res) => {
    try {
      const out = await fn(req, res);
      if (out && out.status && out.body !== undefined && !res.headersSent) return res.status(out.status).json(out.body);
      if (out !== undefined && !res.headersSent) res.json(out);
    } catch (e) {
      console.log("PARENT OFFICE ERROR:", req.method, req.originalUrl, e.message);
      if (!res.headersSent) res.status(500).json({ message: "Something went wrong. Please try again." });
    }
  };
  // req.scope = { all, classes } or 403
  const scoped = async (req, res, next) => {
    const scope = await P().staffScope(req.pool, req.user);
    if (!scope) return res.status(403).json({ message: "Forbidden: parent messages are for the office and class teachers." });
    req.scope = scope;
    return next();
  };
  const office = (req, res, next) => (req.scope && req.scope.all ? next() : res.status(403).json({ message: "Forbidden: for the school office." }));
  const adminOnly = (req, res, next) => (["admin", "module_admin"].includes(String(req.user && req.user.role).toLowerCase())
    ? next() : res.status(403).json({ message: "Only an administrator can change the parent portal settings." }));

  router.get("/stats", scoped, office, wrap((req) => P().portalStats(req.pool)));
  router.get("/settings", scoped, wrap((req) => S().getParentSettings(req.pool)));
  router.put("/settings", scoped, adminOnly, wrap(async (req) => S().saveParentSettings(req.pool, req.body, await actorName(req.pool, req.user))));

  router.get("/threads", scoped, wrap(async (req) => ({
    rows: await P().threadsForStaff(req.pool, req.scope, { status: String(req.query.status || "open"), search: String(req.query.search || "") }),
    scope: { all: req.scope.all, classes: req.scope.classes },
  })));
  router.get("/threads/:id", scoped, wrap(async (req) => {
    const t = await P().threadForStaff(req.pool, req.scope, req.params.id);
    if (!t) return { status: 404, body: { message: "Conversation not found" } };
    const { raw, ...rest } = t; // eslint-disable-line no-unused-vars
    return rest;
  }));
  router.post("/threads/:id/reply", scoped, wrap(async (req) => P().replyAsStaff(req.pool, {
    scope: req.scope, threadId: req.params.id, body: req.body, actorName: await actorName(req.pool, req.user), tenant: req.tenant || "default",
  })));
  router.put("/threads/:id/status", scoped, wrap((req) => P().setThreadStatus(req.pool, req.scope, req.params.id, req.body && req.body.status)));

  router.get("/notices", scoped, office, wrap(async (req) => ({ rows: await P().listNoticesStaff(req.pool) })));
  router.post("/notices", scoped, office, wrap(async (req) => P().postNotice(req.pool, { body: req.body, actorName: await actorName(req.pool, req.user), tenant: req.tenant || "default" })));
  router.delete("/notices/:id", scoped, office, wrap((req) => P().deleteNotice(req.pool, req.params.id)));
  /* update 92: parent sign-in (phone + password, 1234 the first time). The office looks up a number and can put
     the parent back to 1234 (they must choose a new password again; signed out everywhere). */
  const PW = () => require("../services/parents/password");
  router.get("/parent-account", scoped, office, wrap((req) => PW().accountStatus(req.pool, req.query.phone)));
  router.post("/parent-account/reset", scoped, office, wrap(async (req) => {
    const out = await PW().resetToDefault(req.pool, req.body && req.body.phone);
    if (out.status === 200) console.log("PARENT PASSWORD RESET by", await actorName(req.pool, req.user));
    return out;
  }));

  router.get("/classes", scoped, office, wrap(async (req) => {
    const r = await req.pool.request().query(`SELECT DISTINCT LTRIM(RTRIM(studentClass)) AS c FROM Students WHERE studentClass IS NOT NULL AND LTRIM(RTRIM(studentClass)) <> N'' ORDER BY c`);
    return { classes: (r.recordset || []).map((x) => x.c) };
  }));

  return router;
}

module.exports = createParentOfficeRouter;
