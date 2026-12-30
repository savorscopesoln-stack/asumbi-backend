/* =========================================================================
   /api/school-setup (update 58): the first-sign-in setup of a NEW school (utils/schoolSetup.js).
   School admins only (role admin). These calls work even while Finance has a page switched off, because
   a school cannot be used at all without classes, subjects, a teacher and a learner.
     GET  /status                 { required, done, complete, details, classes, subjects, teachers, learners, counts }
     GET  /status?brief=1         { required }   (the admin menu checks this once per session)
     PUT  /details                { schoolName, shortName, motto, address, phone, email, website }
     PUT  /assessment-mode        { assessmentMode: "online" | "paper" | "blend" }
     POST /classes                { names: [..] }        DELETE /classes/:id   (only when nothing uses it)
     POST /subjects               { names: [..] }        DELETE /subjects/:id
     POST /teacher                { name, staffId, phone, email, subject, teaches: [{ subjectId, classId }] }
     POST /learner                { name, admissionNo, classId, gender, yearOfStudy }
     POST /import                 { classes, subjects, teachers: [{ row, name, staffId, phone, email, subject, classes }],
                                    learners: [{ row, name, admissionNo, className, gender, yearOfStudy }] }  (update 64,
                                    the Excel template; at most 50 people per call) -> per-row results with one-time passwords
     POST /finish                 marks the setup done (only when all five steps are done)
   Teacher and learner passwords are shown once and must be changed at their first sign-in.
========================================================================= */
const express = require("express");

function createSchoolSetupRouter(deps = {}) {
  const sql = deps.sql || require("mssql");
  const S = deps.setup || require("../utils/schoolSetup");
  const protect = deps.protect || require("../middleware/authMiddleware").protect;
  const router = express.Router();
  const adminOnly = (req, res, next) => (String((req.user || {}).role || "").toLowerCase() === "admin"
    ? next() : res.status(403).json({ message: "Only the school admin can do the school setup." }));
  const wrap = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (e) {
      if (e.status) return res.status(e.status).json({ message: e.message });
      console.error("[school-setup]", e.message);
      return res.status(500).json({ message: "Could not save. Try again." });
    }
  };
  const changed = (req) => { try { require("../utils/responseCache").invalidateTenant(req.tenant); } catch { /* not loaded */ } };
  const id = (req) => parseInt(req.params.id, 10) || 0;

  router.use(protect, adminOnly);
  router.get("/status", wrap(async (req, res) => {
    if (req.query.brief) return res.json({ required: await S.isRequired(req.pool) });
    res.json(await S.status(req.pool));
  }));
  router.put("/details", wrap(async (req, res) => {
    const v = await S.saveDetails(req.pool, sql, req.tenant, req.body, Number.isInteger(req.user.id) ? req.user.id : null);
    changed(req);
    res.json({ details: v, message: "School details saved." });
  }));
  router.put("/assessment-mode", wrap(async (req, res) => {
    const v = await S.saveAssessmentMode(req.pool, sql, req.tenant, req.body, Number.isInteger(req.user.id) ? req.user.id : null);
    changed(req);
    res.json({ ...v, message: "How exams are run saved. New examinations will start that way (each one can still be changed)." });
  }));
  router.post("/classes", wrap(async (req, res) => {
    const r = await S.addClasses(req.pool, sql, (req.body || {}).names);
    changed(req);
    res.json({ ...r, message: r.added ? `${r.added} class(es) added.` : "Those classes are already there." });
  }));
  router.delete("/classes/:id", wrap(async (req, res) => { await S.removeClass(req.pool, sql, id(req)); changed(req); res.json({ message: "Class removed." }); }));
  router.post("/subjects", wrap(async (req, res) => {
    const r = await S.addSubjects(req.pool, sql, (req.body || {}).names);
    changed(req);
    res.json({ ...r, message: r.added ? `${r.added} subject(s) added.` : "Those subjects are already there." });
  }));
  router.delete("/subjects/:id", wrap(async (req, res) => { await S.removeSubject(req.pool, sql, id(req)); changed(req); res.json({ message: "Subject removed." }); }));
  router.post("/teacher", wrap(async (req, res) => {
    const r = await S.addTeacher(req.pool, sql, req.body);
    changed(req);
    res.status(201).json({ ...r, message: `${r.name} added. Give them the username and password below; they set their own password at the first sign-in.` });
  }));
  router.post("/learner", wrap(async (req, res) => {
    const r = await S.addLearner(req.pool, sql, req.body);
    changed(req);
    res.status(201).json({ ...r, message: `${r.name} added to ${r.className}. Give them the username and password below.` });
  }));
  router.post("/import", wrap(async (req, res) => {
    const r = await S.importBatch(req.pool, sql, req.body);
    changed(req);
    const ok = (list) => list.filter((x) => x.ok).length;
    res.json({ ...r, message: `Added ${ok(r.teachers)} teacher(s) and ${ok(r.learners)} learner(s).` });
  }));
  router.post("/finish", wrap(async (req, res) => {
    const st = await S.finish(req.pool, sql, req.user.username);
    changed(req);
    res.json({ ...st, message: "Your school is ready." });
  }));
  return router;
}

module.exports = createSchoolSetupRouter;
