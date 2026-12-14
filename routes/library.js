/* =========================================================================
   /api/library  (update 93) — the school library. Mounted with protect (server.js).
   Access: the principal (admin) and office accounts given the "Library" page (the librarian).
     GET  /summary                      counts + settings
     GET/PUT /settings                  loan days, books per student
     GET  /options                      categories, conditions
     GET  /lookup?code=                 what a scanned / typed code is (copy, ISBN title, nothing)
     GET  /titles?search=&category=     catalogue      POST /titles (with N copies)
     GET  /titles/:id                   book + copies + loan history     PUT /titles/:id
     POST /titles/:id/copies            add copies     PUT /copies/:id (shelf / damaged / withdrawn)
     GET  /stickers.pdf?ids=|title_id=|from=&to=&skip=   QR sticker sheet (A4, 3 x 8)
     GET  /loans?status=open|overdue|closed|all&search=&class=&student_id=
     POST /lend { code, student_id | staff_name, due_date? }
     POST /return { code | loan_id, condition?, note? }
     POST /loans/:id/lost { kind: lost|damaged, amount, note, confirm: true }  → fees (studentFees addCharges)
     GET  /students?search=             student search    GET /students/:id  books out + history
     GET  /clearance                    graduation candidates + books out     POST /clearance
   update 99 (services/library/shelf.js):
     (the free online resources for everyone are at /api/library-shelf, routes/libraryShelf.js)
     GET  /suggested?type=              suggested books for the school type (+ which are already in the catalogue)
     POST /suggested { items: [{ id, copies, shelf? }] }   add the picked ones to the catalogue
========================================================================= */
const express = require("express");

function createLibraryRouter(deps = {}) {
  const router = express.Router();
  const A = () => require("../services/care/access");
  const C = () => require("../services/care/common");
  const L = () => require("../services/library/library");
  const S = () => require("../services/library/shelf");

  const wrap = (label, fn) => async (req, res) => {
    try {
      const out = await fn(req, res);
      if (res.headersSent) return;
      if (out && typeof out.status === "number" && out.body) return res.status(out.status).json(out.body);
      res.json(out);
    } catch (e) {
      console.log(`LIBRARY ${label} ERROR:`, e.message);
      if (!res.headersSent) res.status(500).json({ message: `Could not ${label}. Try again.` });
    }
  };
  const librarian = (req, res, next) => (A().officeHasPage(req.user, "Library") ? next() : res.status(403).json({ message: "The library is for the librarian (an account with the Library page) and the principal." }));
  const actor = (req) => (deps.actorName ? deps.actorName(req.pool, req.user) : A().actorName(req.pool, req.user));

  // The fees charge for a lost / damaged book: the same service as the Fees page (category "Library").
  const chargeFees = (req) => deps.chargeFees ? (x) => deps.chargeFees(req, x) : async ({ studentId, description, amount }) => {
    const { createRepo } = require("../services/studentFees/repo");
    const { createFeesService } = require("../services/studentFees/service");
    const { createNotifier } = require("../services/studentFees/notify");
    const tenant = req.tenant || "default";
    const svc = createFeesService({ repo: createRepo(req.pool), tenant, notifier: createNotifier({ pool: req.pool, tenant, io: req.app && req.app.get ? req.app.get("io") : null }) });
    const by = (req.user && (req.user.username || `${req.user.role}:${req.user.id}`)) || "library";
    return svc.addCharges({ studentIds: [studentId], items: [{ description, category: "Library", amount }] }, by);
  };
  const schoolName = async (req) => {
    try { return ((await (deps.school || require("../services/leaveOut/overstay").schoolContact)(req.pool)) || {}).name || ""; } catch { return ""; }
  };

  router.use((req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
  router.use(librarian);

  router.get("/suggested", wrap("load the suggested books", (req) => S().suggested(req.pool, { type: req.query.type })));
  router.post("/suggested", wrap("add the books", async (req) => S().addSuggested(req.pool, req.body, await actor(req))));

  router.get("/summary", wrap("load the library", (req) => L().summary(req.pool)));
  router.get("/settings", wrap("load the settings", (req) => L().getSettings(req.pool)));
  router.put("/settings", wrap("save the settings", async (req) => L().saveSettings(req.pool, req.body, await actor(req))));
  router.get("/options", wrap("load the options", () => ({ categories: L().CATEGORIES, conditions: L().CONDITIONS, statuses: L().COPY_STATUS })));
  router.get("/lookup", wrap("look up the book", (req) => L().lookup(req.pool, req.query.code)));

  router.get("/titles", wrap("load the catalogue", (req) => L().listTitles(req.pool, req.query)));
  router.post("/titles", wrap("add the book", async (req) => L().createTitle(req.pool, req.body, await actor(req))));
  router.get("/titles/:id", wrap("load the book", (req) => L().getTitle(req.pool, req.params.id)));
  router.put("/titles/:id", wrap("save the book", (req) => L().updateTitle(req.pool, req.params.id, req.body)));
  router.post("/titles/:id/copies", wrap("add the copies", (req) => L().addCopiesTo(req.pool, req.params.id, req.body)));
  router.put("/copies/:id", wrap("save the copy", (req) => L().updateCopy(req.pool, req.params.id, req.body)));

  router.get("/stickers.pdf", wrap("make the stickers", async (req, res) => {
    const copies = await L().stickerCopies(req.pool, req.query);
    if (!copies.length) return { status: 400, body: { message: "Pick the copies to print (none matched)." } };
    const pdf = await require("../services/library/stickers").buildStickerPdf(copies, { school: await schoolName(req), skip: req.query.skip });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="library-stickers-${copies[0].accession_no}.pdf"`);
    res.end(pdf);
    return undefined;
  }));

  router.get("/loans", wrap("load the loans", (req) => L().listLoans(req.pool, req.query)));
  router.post("/lend", wrap("lend the book", async (req) => L().lend(req.pool, req.body, await actor(req))));
  router.post("/return", wrap("return the book", async (req) => L().giveBack(req.pool, req.body, await actor(req))));
  router.post("/loans/:id/lost", wrap("mark the book", async (req) => L().lostOrDamaged(req.pool, req.params.id, req.body, await actor(req), { chargeFees: chargeFees(req) })));

  router.get("/students", wrap("search students", async (req) => ({ rows: await C().searchStudents(req.pool, { search: req.query.search, className: req.query.class, limit: 20 }) })));
  router.get("/students/:id", wrap("load the student's books", (req) => L().studentBooks(req.pool, req.params.id)));

  router.get("/clearance", wrap("load the clearance list", (req) => L().clearanceList(req.pool)));
  router.post("/clearance", wrap("save the clearance", async (req) => L().setClearance(req.pool, req.body, await actor(req))));

  return router;
}

module.exports = createLibraryRouter;
