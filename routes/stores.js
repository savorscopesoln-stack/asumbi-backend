/* =========================================================================
   /api/stores  (update 93) — stores, the kitchen's food cost and the asset register. Mounted with protect.
   Access: the principal (admin) and office accounts given the "Stores" page (the storekeeper).
     GET  /summary                        counts, stock value, low items, kitchen issue today, asset value
     GET  /options                        categories, units, meals, departments, student issue kinds, asset conditions
     GET  /items?category=&all=1          POST /items   PUT /items/:id
     POST /deliveries { date, supplier, ref_no, lines:[{item_id, qty, unit_cost}] }
     POST /issues     { date, issued_to (Kitchen | department), meal, lines:[{item_id, qty}] }
     POST /counts     { date, lines:[{item_id, counted}] }
     GET  /moves?item_id=&kind=&from=&to=
     GET  /meal-cost?from=&to=            food issued to the Kitchen ÷ students served (meal check log)
     GET/POST /student-issues             uniform / textbook / equipment to a student (record only, no fees)
     GET/POST /assets   PUT/DELETE /assets/:id
========================================================================= */
const express = require("express");

function createStoresRouter(deps = {}) {
  const router = express.Router();
  const A = () => require("../services/care/access");
  const S = () => require("../services/stores/stores");

  const wrap = (label, fn) => async (req, res) => {
    try {
      const out = await fn(req, res);
      if (res.headersSent) return;
      if (out && typeof out.status === "number" && out.body) return res.status(out.status).json(out.body);
      res.json(out);
    } catch (e) {
      console.log(`STORES ${label} ERROR:`, e.message);
      if (!res.headersSent) res.status(500).json({ message: `Could not ${label}. Try again.` });
    }
  };
  const storekeeper = (req, res, next) => (A().officeHasPage(req.user, "Stores") ? next() : res.status(403).json({ message: "Stores are for the storekeeper (an account with the Stores page) and the principal." }));
  const actor = (req) => (deps.actorName ? deps.actorName(req.pool, req.user) : A().actorName(req.pool, req.user));
  const notifyOffice = deps.notifyOffice || ((...a) => require("../utils/notify").notifyOffice(...a));

  router.use((req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
  router.use(storekeeper);

  router.get("/summary", wrap("load the stores", (req) => S().summary(req.pool)));
  router.get("/options", wrap("load the options", async (req) => ({
    categories: S().CATEGORIES, units: S().UNITS, meals: S().MEALS, kitchen: S().KITCHEN, departments: await S().departments(req.pool),
    student_kinds: S().STUDENT_KINDS, asset_conditions: S().ASSET_CONDITIONS, max_lines: S().MAX_LINES,
  })));

  router.get("/items", wrap("load the items", (req) => S().listItems(req.pool, req.query)));
  router.post("/items", wrap("add the item", (req) => S().createItem(req.pool, req.body)));
  router.put("/items/:id", wrap("save the item", (req) => S().updateItem(req.pool, req.params.id, req.body)));

  for (const [path, kind, label] of [["/deliveries", "delivery", "record the delivery"], ["/issues", "issue", "record the issue"], ["/counts", "count", "save the stock count"]]) {
    router.post(path, wrap(label, async (req) => S().recordBatch(req.pool, kind, req.body, await actor(req), { notifyOffice })));
  }
  router.get("/moves", wrap("load the stock moves", (req) => S().listMoves(req.pool, req.query)));
  router.get("/meal-cost", wrap("work out the meal cost", (req) => S().mealCost(req.pool, req.query)));

  router.get("/student-issues", wrap("load the student issues", (req) => S().listStudentIssues(req.pool, req.query)));
  router.post("/student-issues", wrap("record the student issue", async (req) => S().createStudentIssue(req.pool, req.body, await actor(req))));
  router.get("/students", wrap("search students", async (req) => ({ rows: await require("../services/care/common").searchStudents(req.pool, { search: req.query.search, limit: 20 }) })));

  router.get("/assets", wrap("load the assets", (req) => S().listAssets(req.pool, req.query)));
  router.post("/assets", wrap("add the asset", async (req) => S().saveAsset(req.pool, null, req.body, await actor(req))));
  router.put("/assets/:id", wrap("save the asset", async (req) => S().saveAsset(req.pool, req.params.id, req.body, await actor(req))));
  router.delete("/assets/:id", wrap("remove the asset", (req) => S().deleteAsset(req.pool, req.params.id)));

  return router;
}

module.exports = createStoresRouter;
