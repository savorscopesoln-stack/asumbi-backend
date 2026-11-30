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

module.exports = function mountIssuerRoutes(router, ...guards) {
  router.get("/issuer-profile", ...guards, issuer.getProfile);
  router.put("/issuer-profile", ...guards, json, issuer.updateProfile);
  router.post("/issuer-profile/preview/:type", ...guards, json, issuer.previewPdf);
  router.get("/issuer-profile/:kind", ...guards, kindOk, issuer.getImage);
  router.post("/issuer-profile/:kind", ...guards, kindOk, rawImage, issuer.uploadImage);
  router.delete("/issuer-profile/:kind", ...guards, kindOk, issuer.deleteImage);
  return router;
};
