/* =========================================================================
   FORGOT PASSWORD (update 96) — mounted at /api/auth/forgot (server.js). Public, no sign-in.
   /api/auth is never closed by the billing gate, so a school whose bill is overdue can still reset passwords.

   POST /request   { portal: "school"|"tdocs"|"market"|"live", username, school? }  (update 97: no typed phone; the code goes to the number on record)
                   -> { requestId, channel: "sms"|"email", sentTo, minutes, message }
   POST /complete  { requestId, code, password } -> { ok, message }

   Limits (per server process, like the sign-in limits): 8 code requests and 30 code checks per address in 15 minutes,
   plus the per-account limits in services/passwordReset/rules.js (60 s between codes, 5 a day, 5 tries a code).
   The service: services/passwordReset/service.js.
========================================================================= */
const express = require("express");

const WINDOW_MS = 15 * 60 * 1000;

function createPasswordResetRouter(deps = {}) {
  const svc = deps.service || require("../services/passwordReset/service").createPasswordReset(deps);
  const router = express.Router();
  const json = express.json({ limit: "8kb" });
  const hits = new Map();
  const ipOf = (req) => req.clientIp || String((req.headers && req.headers["x-forwarded-for"]) || req.ip || "?").split(",")[0].trim().slice(0, 64) || "?";
  const limiter = (name, max) => (req, res, next) => {
    const t = Date.now();
    if (hits.size > 50000) hits.clear();
    const k = `${name}:${ipOf(req)}`;
    const list = (hits.get(k) || []).filter((x) => t - x < WINDOW_MS);
    if (list.length >= max) return res.status(429).json({ message: "Too many tries from this device. Wait 15 minutes and try again." });
    list.push(t);
    hits.set(k, list);
    next();
  };
  const wrap = (fn) => async (req, res) => {
    try {
      const out = await fn(req);
      res.status(out.status).json(out.body);
    } catch (e) {
      console.error("FORGOT PASSWORD ERROR:", e.message);
      res.status(500).json({ message: "Something went wrong. Try again in a few minutes." });
    }
  };

  router.post("/request", json, limiter("req", deps.requestMax || 8), wrap((req) => svc.request(req.body || {}, ipOf(req))));
  router.post("/complete", json, limiter("done", deps.completeMax || 30), wrap((req) => svc.complete(req.body || {})));
  router._hits = hits; // tests only
  return router;
}

module.exports = { createPasswordResetRouter };
