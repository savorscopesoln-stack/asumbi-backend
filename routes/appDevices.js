/* =========================================================================
   /api/app-devices  (update 31, apps 1.4.0): notifications on the phone / computer.
   POST   /api/app-devices        signed in (Bearer): register this app, answer { token, pollSeconds }
   GET    /api/app-devices/feed   Authorization: Device <token>; ?after=<id>  answer { unread, latestId, items }
   DELETE /api/app-devices        Authorization: Device <token>  revoke (signing out); always 204
   The feed and revoke are public in the sense that they need no sign-in: the device token is the
   credential and can only read that person's unread count and newest unread titles.
   Every feed failure (bad school, bad / revoked / expired token, DB error) answers the same 404, which
   tells the app to forget the token. Rate limit as the calendar feed: per token and a ceiling.
========================================================================= */
const express = require("express");
const router = express.Router();
const D = require("../utils/appDevices");

const deps = {
  protect: (...a) => require("../middleware/authMiddleware").protect(...a),
  hasTenant: (t) => require("../config/db").hasTenant(t),
  getPool: (t) => require("../config/db").getPool(t),
};
const WINDOW_MS = 60000, MAX_HITS = 20, MAX_KEYS = 20000, GLOBAL_MAX = 6000;
const hits = new Map();
let all = { start: 0, n: 0 };
function limited(key, now = Date.now()) {
  if (now - all.start > WINDOW_MS) all = { start: now, n: 0 };
  all.n += 1; if (all.n > GLOBAL_MAX) return true;
  const h = hits.get(key);
  if (!h || now - h.start > WINDOW_MS) { if (hits.size >= MAX_KEYS) hits.clear(); hits.set(key, { start: now, n: 1 }); return false; }
  h.n += 1; return h.n > MAX_HITS;
}
const deviceToken = (req) => { const a = String((req.headers && req.headers.authorization) || ""); return a.startsWith("Device ") ? D.parseDeviceToken(a.slice(7)) : null; };
const gone = (res) => res.status(404).set("Cache-Control", "no-store").json({ ok: false });

router.post("/", (req, res, next) => deps.protect(req, res, next), async (req, res) => {
  try {
    const r = await D.registerDevice(req.pool, req.user, req.tenant || req.user?.tenant, req.body || {});
    if (!r.ok) return res.status(r.status || 400).json({ ok: false, message: r.message });
    res.set("Cache-Control", "no-store").json(r);
  } catch (e) { console.error("APP DEVICE REGISTER ERROR:", e.message); res.status(500).json({ ok: false, message: "Could not turn on notifications for this app. Try again later." }); }
});

router.get("/feed", async (req, res) => {
  try {
    const t = deviceToken(req);
    if (!t || !deps.hasTenant(t.tenant)) return gone(res);
    if (limited(D.hashOf(t.secret))) return res.status(429).set("Retry-After", "60").json({ ok: false });
    const pool = await deps.getPool(t.tenant);
    const r = await D.deviceFeed(pool, t.secret, req.query && req.query.after);
    if (!r.ok) return gone(res);
    res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }).json({ unread: r.unread, latestId: r.latestId, items: r.items });
  } catch (e) { console.error("APP DEVICE FEED ERROR:", e.message); gone(res); }
});

router.delete("/", async (req, res) => {
  try {
    const t = deviceToken(req);
    if (t && deps.hasTenant(t.tenant)) await D.revokeDevice(await deps.getPool(t.tenant), t.secret);
  } catch (e) { console.error("APP DEVICE REVOKE ERROR:", e.message); }
  res.status(204).end();
});

router._deps = deps; router._limited = limited; router._reset = () => { hits.clear(); all = { start: 0, n: 0 }; }; // tests only
module.exports = router;
