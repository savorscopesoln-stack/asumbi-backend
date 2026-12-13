/* =========================================================================
   /api/id-cards  (update 95) — student and staff ID cards. Mounted with protect + moduleGate("idcards") (server.js).
   Access: the principal (admin) and office accounts given the "ID Cards" page.
     GET  /summary                         counts, settings, school details, classes
     GET/PUT /settings                     default designs, expiry dates, back text, signatory, signature
     GET  /people?type=student|staff&search=&class=   who can get a card (+ their active card)
     GET  /photo/:kind/:id                 a student's / teacher's / office account's photo (kind student|teacher|user)
     GET  /logo                            the school logo (School settings → logo; ?v= the logo address, so a new logo shows)
     GET  /stamp                           the school stamp (School settings → stamp), printed over the signature (update 98)
     GET  /background                      the card background picture uploaded in the ID card settings (update 98)
     POST /issue { holders:[{key, override?} | {manual:{...}}], templateId?, expiresOn? }   cards + QR codes
     GET  /cards?status=active|replaced|revoked|all&search=&type=     the register
     GET  /cards/:id                       one card (reprint)
     POST /cards/:id/revoke { reason }     cancel a lost card (its QR then answers "revoked")
   The cards are drawn in the browser (pages/idcards/*); the QR verification is the document registry.
========================================================================= */
const express = require("express");
const fs = require("fs");

const MIME = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif" };

function createIdCardsRouter(deps = {}) {
  const router = express.Router();
  const A = () => require("../services/care/access");
  const S = () => deps.service || require("../services/idcards/idcards");
  const registry = () => require("../utils/docKit/registry");

  const wrap = (label, fn) => async (req, res) => {
    try {
      const out = await fn(req, res);
      if (res.headersSent) return;
      if (out && typeof out.status === "number" && out.body) return res.status(out.status).json(out.body);
      res.json(out);
    } catch (e) {
      console.log(`ID CARDS ${label} ERROR:`, e.message);
      if (!res.headersSent) res.status(500).json({ message: `Could not ${label}. Try again.` });
    }
  };
  const office = (req, res, next) => (A().officeHasPage(req.user, "ID Cards") ? next()
    : res.status(403).json({ message: "ID cards are made by the office (an account with the ID Cards page) and the principal." }));
  const actor = (req) => (deps.actorName ? deps.actorName(req.pool, req.user) : A().actorName(req.pool, req.user));
  const register = (req) => (deps.register ? (spec) => deps.register(req, spec) : (spec) => registry().issueForRequest(req, spec));
  const revokeCode = (req) => (deps.revokeCode ? (code, why) => deps.revokeCode(req, code, why)
    : async (code, why) => registry().sqlRepo(req.pool).revoke(code, why, { id: req.user && req.user.id, name: await actor(req) }));

  /* update 97 fix: the picture used to be STREAMED while wrap() went on and ended the reply at once, so the
     browser got "200 image/jpeg" with 0 bytes and every card drew the grey silhouette (and no logo). The
     file is now read first and sent whole, so the reply is complete before wrap() looks at it. */
  const sendImage = async (res, disk) => {
    if (!disk) return { status: 404, body: { message: "No picture." } };
    let buf;
    try { buf = await fs.promises.readFile(disk); } catch { return { status: 404, body: { message: "No picture." } }; }
    if (!buf.length) return { status: 404, body: { message: "No picture." } };
    const ext = require("path").extname(disk).toLowerCase();
    res.setHeader("Content-Type", MIME[ext] || "application/octet-stream");
    res.setHeader("Cache-Control", "private, max-age=600");
    res.setHeader("Content-Length", String(buf.length));
    res.end(buf);
    return undefined;
  };

  router.use((req, res, next) => { if (!/^\/(photo|logo|stamp|background)/.test(req.path)) res.setHeader("Cache-Control", "no-store"); next(); });
  router.use(office);

  router.get("/summary", wrap("load ID cards", (req) => S().summary(req.pool)));
  router.get("/settings", wrap("load the settings", (req) => S().getSettings(req.pool)));
  router.put("/settings", wrap("save the settings", async (req) => S().saveSettings(req.pool, req.body, await actor(req))));
  router.get("/people", wrap("load the list", (req) => S().listPeople(req.pool, { type: req.query.type, search: req.query.search, className: req.query.class, limit: req.query.limit })));

  router.get("/photo/:kind/:id", wrap("load the photo", async (req, res) => sendImage(res, await S().photoPath(req.pool, req.params.kind, req.params.id))));
  router.get("/logo", wrap("load the logo", async (req, res) => {
    const sch = await S().school(req.pool);
    return sendImage(res, sch.logoUrl ? S().diskPathOf(sch.logoUrl) : null);
  }));
  router.get("/stamp", wrap("load the stamp", async (req, res) => {
    const sch = await S().school(req.pool);
    return sendImage(res, sch.stampUrl ? S().diskPathOf(sch.stampUrl) : null);
  }));
  router.get("/background", wrap("load the background", async (req, res) => {
    const bg = await S().backgroundImage(req.pool);
    if (!bg) return { status: 404, body: { message: "No background picture." } };
    res.setHeader("Content-Type", bg.mime);
    res.setHeader("Cache-Control", "private, max-age=600");
    res.setHeader("Content-Length", String(bg.buf.length));
    res.end(bg.buf);
    return undefined;
  }));

  router.post("/issue", wrap("make the cards", async (req) => S().issueCards(req.pool, req.body, { actorName: await actor(req), register: register(req), revokeCode: revokeCode(req) })));
  router.get("/cards", wrap("load the register", (req) => S().listCards(req.pool, { status: req.query.status, search: req.query.search, type: req.query.type, limit: req.query.limit })));
  router.get("/cards/:id", wrap("load the card", async (req) => {
    const card = await S().getCard(req.pool, req.params.id);
    return card ? { card } : { status: 404, body: { message: "Card not found." } };
  }));
  router.post("/cards/:id/revoke", wrap("cancel the card", async (req) => S().revokeCard(req.pool, req.params.id, req.body, { actorName: await actor(req), revokeCode: revokeCode(req) })));

  return router;
}

module.exports = createIdCardsRouter;
