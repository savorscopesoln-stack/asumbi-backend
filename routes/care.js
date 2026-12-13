/* =========================================================================
   /api/care  (update 91) — discipline, counselling and the sick bay. Mounted with protect (server.js).
   Access (services/care/access.js):
     GET  /me                               what the signed-in person may open
     GET  /my-conduct                        a student's own conduct line for the report card
     GET  /students?search=&class=           student search, limited to what the person may see
   Discipline (office with the "Discipline" page; class teachers for their own class)
     GET  /incidents                         list (status, category, action, class, search, student_id, from, to)
     POST /incidents                         record an incident
     GET  /incidents/:id
     PUT  /incidents/:id/action              office: decide the action (may send home, SMS parents, refer)
     DELETE /incidents/:id                   principal only, when it did not send the student home
     GET  /conduct?class=&from=&to=          conduct summary per student (report-card remark)
     GET  /options                           incident types and actions
     GET  /classes                           classes for the pickers (a class teacher: their own)
     (update 92: a teacher on invigilation duty finds and records cases for any student; sees the ones they recorded)
   Counselling (principal + "Counselling" page ONLY)
     GET/POST /counselling/notes, PUT/DELETE /counselling/notes/:id
     GET  /counselling/referrals, PUT /counselling/referrals/:id/seen
   Sick bay (principal + "Sick bay" page)
     GET/POST /sickbay/visits, PUT /sickbay/visits/:id/discharge
     GET  /health?search=                    students with something on their health record
     GET/PUT /health/:studentId              health record (blood group, allergies, conditions, needs, medicine)
========================================================================= */
const express = require("express");

function createCareRouter() {
  const router = express.Router();
  const A = () => require("../services/care/access");
  const C = () => require("../services/care/common");
  const D = () => require("../services/care/discipline");
  const N = () => require("../services/care/counselling");
  const S = () => require("../services/care/sickbay");

  const wrap = (label, fn) => async (req, res) => {
    try {
      const out = await fn(req, res);
      if (res.headersSent) return;
      if (out && typeof out.status === "number" && out.body) return res.status(out.status).json(out.body);
      res.json(out);
    } catch (e) {
      console.log(`CARE ${label} ERROR:`, e.message);
      if (!res.headersSent) res.status(500).json({ message: `Could not ${label}. Try again.` });
    }
  };
  const nocache = (req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); };
  const ctx = async (req) => ({ actor: await A().actorName(req.pool, req.user), tenant: req.tenant || "default" });

  const discipline = async (req, res, next) => {
    try {
      const scope = await A().disciplineScope(req.pool, req.user);
      if (!scope) return res.status(403).json({ message: "You do not have access to discipline records." });
      req.careScope = scope;
      next();
    } catch (e) {
      res.status(500).json({ message: "Authorization error" });
    }
  };
  const counsellor = (req, res, next) => (A().canCounsel(req.user) ? next() : res.status(403).json({ message: "Counselling notes are private to the counsellor and the principal." }));
  const sickbay = (req, res, next) => (A().canSickBay(req.user) ? next() : res.status(403).json({ message: "You do not have access to the sick bay." }));

  router.use(nocache);

  router.get("/me", wrap("load your access", (req) => A().whatCanISee(req.pool, req.user)));

  // The student's own conduct line for their report card (only their own; text null when the school does not use Discipline).
  router.get("/my-conduct", wrap("load the conduct", (req) => {
    if (A().roleOf(req.user) !== "student") return { status: 403, body: { message: "For students only." } };
    return D().conductForStudent(req.pool, req.user.id);
  }));

  router.get("/students", wrap("search students", async (req) => {
    const seen = await A().whatCanISee(req.pool, req.user);
    const office = seen.discipline === "office" || seen.counselling || seen.sickbay;
    if (!office && !seen.discipline) return { status: 403, body: { message: "You do not have access to student care records." } };
    const rows = await C().searchStudents(req.pool, { search: req.query.search, className: req.query.class, classes: office || seen.invigilator ? null : seen.classes, limit: 20 });
    return { rows };
  }));

  router.get("/classes", discipline, wrap("load the classes", async (req) => {
    if (!req.careScope.office) return { rows: req.careScope.classes };
    const r = await req.pool.request().query(`SELECT DISTINCT UPPER(LTRIM(RTRIM(studentClass))) AS c FROM Students WHERE studentClass IS NOT NULL AND LEN(LTRIM(RTRIM(studentClass))) > 0 AND LOWER(ISNULL(status, 'active')) = 'active'`);
    return { rows: (r.recordset || []).map((x) => x.c).filter(Boolean).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })) };
  }));

  /* ---------- discipline ---------- */
  router.get("/options", wrap("load the options", () => ({ categories: D().CATEGORIES, actions: D().ACTIONS, counselling_topics: N().TOPICS, outcomes: S().OUTCOMES, max_suspension_days: D().MAX_SUSPENSION_DAYS })));
  router.get("/incidents", discipline, wrap("load the incidents", (req) => D().listIncidents(req.pool, req.careScope, req.query)));
  router.post("/incidents", discipline, wrap("record the incident", async (req) => D().createIncident(req.pool, req.user, req.careScope, req.body, await ctx(req))));
  router.get("/incidents/:id", discipline, wrap("load the incident", async (req) => {
    const out = await D().getIncident(req.pool, req.careScope, req.params.id);
    return { status: out.status, body: out.body };
  }));
  router.put("/incidents/:id/action", discipline, wrap("save the action", async (req) => D().decideAction(req.pool, req.user, req.careScope, req.params.id, req.body, await ctx(req))));
  router.delete("/incidents/:id", discipline, wrap("delete the incident", (req) => D().deleteIncident(req.pool, req.user, req.params.id)));
  router.get("/conduct", discipline, wrap("load the conduct summary", (req) => D().conductForClass(req.pool, req.careScope, req.query.class, { from: req.query.from, to: req.query.to })));

  /* ---------- counselling ---------- */
  router.get("/counselling/notes", counsellor, wrap("load the notes", (req) => N().listNotes(req.pool, req.user, req.query)));
  router.post("/counselling/notes", counsellor, wrap("save the note", async (req) => N().createNote(req.pool, req.user, req.body, await ctx(req))));
  router.put("/counselling/notes/:id", counsellor, wrap("update the note", (req) => N().updateNote(req.pool, req.user, req.params.id, req.body)));
  router.delete("/counselling/notes/:id", counsellor, wrap("delete the note", (req) => N().deleteNote(req.pool, req.user, req.params.id)));
  router.get("/counselling/referrals", counsellor, wrap("load the referrals", (req) => N().listReferrals(req.pool)));
  router.put("/counselling/referrals/:id/seen", counsellor, wrap("mark the referral", async (req) => N().markReferralSeen(req.pool, req.params.id, (await ctx(req)).actor)));

  /* ---------- sick bay ---------- */
  router.get("/sickbay/visits", sickbay, wrap("load the visits", (req) => S().listVisits(req.pool, req.query)));
  router.post("/sickbay/visits", sickbay, wrap("save the visit", async (req) => S().createVisit(req.pool, req.user, req.body, await ctx(req))));
  router.put("/sickbay/visits/:id/discharge", sickbay, wrap("discharge the student", async (req) => S().discharge(req.pool, req.user, req.params.id, req.body, await ctx(req))));
  router.get("/health", sickbay, wrap("load the health records", async (req) => ({ rows: await S().healthList(req.pool, { search: req.query.search }) })));
  router.get("/health/:studentId", sickbay, wrap("load the health record", (req) => S().getHealth(req.pool, req.params.studentId)));
  router.put("/health/:studentId", sickbay, wrap("save the health record", async (req) => S().saveHealth(req.pool, req.params.studentId, req.body, await ctx(req))));

  return router;
}

module.exports = createCareRouter;
