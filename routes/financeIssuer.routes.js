const express = require("express");
const issuer = require("../controllers/financeIssuer.controller");

/* =========================================================================
   Issuer-profile routes (invoice & receipt details).

   Mount from routes/finance.js with the SAME guards the other finance
   routes use — one line, after `router` is created:

     require("./financeIssuer.routes")(router, protect, financeOnly);

   Images are uploaded as the raw file body (Content-Type image/png or
   image/jpeg), so no multer / multipart dependency is needed.
========================================================================= */

const rawImage = express.raw({ type: ["image/png", "image/jpeg", "image/jpg"], limit: "2mb" });
const json = express.json({ limit: "200kb" });
const kindOk = (req, res, next) =>
  (["logo", "signature"].includes(req.params.kind) ? next() : res.status(404).json({ success: false, message: "Not found" }));

function mountIssuerRoutes(router, ...guards) {
  if (!router || typeof router.get !== "function") {
    throw new Error("financeIssuer.routes: pass the finance router, e.g. require('./financeIssuer.routes')(router, protect, financeOnly)");
  }
  if (guards.some((g) => typeof g !== "function")) {
    throw new Error("financeIssuer.routes: protect / financeOnly must be middleware functions — check the names used in routes/finance.js");
  }
  router.get("/issuer-profile", ...guards, issuer.getProfile);
  router.put("/issuer-profile", ...guards, json, issuer.updateProfile);
  router.post("/issuer-profile/preview/:type", ...guards, json, issuer.previewPdf);
  // fixed path — must stay ABOVE the "/issuer-profile/:kind" routes
  router.get("/issuer-profile/letterhead", ...guards, issuer.downloadLetterhead);
  router.get("/issuer-profile/:kind", ...guards, kindOk, issuer.getImage);
  router.post("/issuer-profile/:kind", ...guards, kindOk, rawImage, issuer.uploadImage);
  router.delete("/issuer-profile/:kind", ...guards, kindOk, issuer.deleteImage);
  const { STORAGE_DIR } = require("../services/issuerProfile.service");
  console.log(`[finance] invoice & receipt details routes mounted (/issuer-profile) — storage: ${STORAGE_DIR}`);
  if (process.env.RENDER && !process.env.FINANCE_STORAGE_DIR) {
    console.warn("[finance] FINANCE_STORAGE_DIR is not set — invoice details, logo and signature will be lost on the next deploy. Point it at the persistent disk, e.g. /opt/render/project/src/uploads/.finance");
  }
  return router;
}

/* Alternative — mount from server.js instead of routes/finance.js:
     const issuerRoutes = require("./routes/financeIssuer.routes");
     app.use("/api/finance", issuerRoutes.router(protect, financeOnly));
   Use the same "/api/finance" prefix your existing finance router is mounted on. */
mountIssuerRoutes.router = (...guards) => mountIssuerRoutes(express.Router(), ...guards);

module.exports = mountIssuerRoutes;
