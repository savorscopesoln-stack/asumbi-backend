/* =========================================================================
   /api/visitors  (update 95) — the visitor book on its own page (Visitors), so a school can use it without
   Boarding & Welfare (it is its own licensed module, "visitors"). Mounted with protect + moduleGate("visitors").
   Same data and rules as the Gate page's visitor book (services/gate/visitors.js, table gate_visitors).
   Access: the principal (admin) and office accounts given the "Visitors" or the "Gate" page.
     GET  /?date=YYYY-MM-DD   that day's visitors + everyone still on site
     POST /                   sign a visitor in
     PUT  /:id/out            sign them out
========================================================================= */
const express = require("express");

const OFFICE_ROLES = ["admin", "module_admin", "sub_admin", "sub_admin_2"];

/* Pure: may this account use the visitor book? */
function canUseVisitors(user) {
  const role = String((user && user.role) || "").toLowerCase().trim();
  if (role === "admin") return true;
  const perms = Array.isArray(user && user.permissions) ? user.permissions : [];
  return OFFICE_ROLES.includes(role) && (perms.includes("Visitors") || perms.includes("Gate"));
}

function createVisitorsRouter(deps = {}) {
  const router = express.Router();
  const V = () => deps.visitors || require("../services/gate/visitors");
  const actor = async (req) => {
    if (deps.actorName) return deps.actorName(req.pool, req.user);
    try { return await require("../services/care/access").actorName(req.pool, req.user); } catch { return (req.user && req.user.username) || "Office"; }
  };
  router.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    if (!canUseVisitors(req.user)) return res.status(403).json({ message: "The visitor book is for the reception and the gate (an account with the Visitors or Gate page)." });
    return next();
  });
  router.get("/", async (req, res) => {
    try { res.json(await V().listVisitors(req.pool, { date: req.query.date })); } catch (e) {
      console.error("VISITORS LIST ERROR:", e.message);
      res.status(500).json({ message: "Could not load the visitors", rows: [] });
    }
  });
  router.post("/", async (req, res) => {
    try { const out = await V().signIn(req.pool, req.body, await actor(req)); res.status(out.status).json(out.body); } catch (e) {
      console.error("VISITOR IN ERROR:", e.message);
      res.status(500).json({ message: "The visitor could not be signed in" });
    }
  });
  router.put("/:id/out", async (req, res) => {
    try { const out = await V().signOut(req.pool, req.params.id, await actor(req)); res.status(out.status).json(out.body); } catch (e) {
      console.error("VISITOR OUT ERROR:", e.message);
      res.status(500).json({ message: "The visitor could not be signed out" });
    }
  });
  return router;
}

module.exports = createVisitorsRouter;
module.exports.canUseVisitors = canUseVisitors;
