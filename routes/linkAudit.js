const express = require("express");
const router = express.Router();
const LA = require("../utils/linkAudit");
const REF = require("../utils/referrals"); // a beacon carrying ?ref=CODE also counts as a referral click

/* =========================================================================
   POST /api/link-audit — the public click/page-view beacon.
   The site sends { eventType: "page.view" | "link.click", ... } when a
   visitor opens the Doravo link or clicks a link on a public page.
   Login events are NOT accepted here (they are written by
   routes/auth.js itself, so the Finance stats cannot be spoofed).
   Best-effort by design: always answers ok, rate-limited per address.
========================================================================= */

const hits = new Map(); // ip -> [timestamps]
const WINDOW_MS = 60 * 1000;
const MAX_PER_MIN = 240;
function tooMany(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  if (list.length >= MAX_PER_MIN) { hits.set(ip, list); return true; }
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 20000) hits.clear();
  return false;
}

router.post("/", async (req, res) => {
  try {
    const ip = req.clientIp || req.ip || "unknown";
    if (tooMany(ip)) return res.status(202).json({ ok: true, recorded: 0 });
    const body = req.body || {};
    const events = Array.isArray(body.events) ? body.events.slice(0, 5) : [body];
    let recorded = 0;
    for (const e of events) {
      if (!e || typeof e !== "object") continue;
      const ev = LA.normaliseEvent(e, req, { server: false });
      if (!ev) continue;
      if (await LA.recordLinkAuditHome(ev, req, { server: true })) recorded += 1;
      if (ev.refCode) REF.recordClickHome({ code: ev.refCode, visitorId: ev.visitorId }).catch(() => {});
    }
    return res.status(202).json({ ok: true, recorded });
  } catch {
    return res.status(202).json({ ok: true, recorded: 0 });
  }
});

router._hits = hits; // tests only
module.exports = router;
