/* =========================================================================
   /api/library-shelf  (update 99) — the library's free digital shelf for EVERY signed-in school account:
   the librarian, teachers and students (and parents, if a page ever shows it). Mounted with protect +
   moduleGate("library") + featureGate("library", "shelf") in server.js, so Finance can switch it off on
   its own. Students see only the resources open to everyone (no teacher-only or exam-centre logins).
     GET /?type=     free online resources for the school type (services/library/shelf.js); ?type= lets
                     staff look at another school type's list.
========================================================================= */
const express = require("express");

function createLibraryShelfRouter(deps = {}) {
  const router = express.Router();
  const S = () => deps.shelf || require("../services/library/shelf");
  router.get("/", async (req, res) => {
    try {
      const role = req.user && req.user.role;
      res.json(await S().freeShelf(req.pool, { type: String(role || "").toLowerCase() === "student" ? undefined : req.query.type, role }));
    } catch (err) {
      console.error("LIBRARY SHELF ERROR:", err.message);
      res.status(500).json({ success: false, message: "Could not load the free resources." });
    }
  });
  return router;
}

module.exports = createLibraryShelfRouter;
