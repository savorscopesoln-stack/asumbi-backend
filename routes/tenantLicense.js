const express = require("express");
const router = express.Router();
const { protect } = require("../middleware/authMiddleware");
const { getTrialStatus } = require("../utils/tenantLicense");
const { listModules } = require("../utils/tenantModules");
const { getPageLocks } = require("../utils/tenantPageAccess");

/* Tenant side: what the trial countdown banner reads. Any signed-in user of
   the tenant may read it (read-only); it only ever reports THEIR OWN tenant,
   because req.pool is the tenant the token was issued for. Nothing here can
   change the trial — that is finance-only (routes/finance.js). */
router.get("/license", protect, async (req, res) => {
  try {
    const trial = await getTrialStatus(req.pool);
    res.set("Cache-Control", "no-store");
    res.json({ success: true, trial, serverTime: new Date().toISOString() });
  } catch (err) {
    // an unreadable license must never break the app: report "no trial"
    console.error("TENANT LICENSE READ ERROR:", err.message);
    res.json({ success: true, trial: { hasTrial: false, active: false, expired: false }, serverTime: new Date().toISOString() });
  }
});

/* Which licensed modules/flags THIS tenant has (drives menus + upgrade prompts).
   Read-only; only reports the caller's own tenant. If the table can't be read,
   modules fall back to their defaults (Core and the default-on modules on, LMS off). */
router.get("/modules", protect, async (req, res) => {
  const modules = await listModules(req.pool, req.tenant || req.user.tenant);
  res.set("Cache-Control", "no-store");
  res.json({ success: true, modules });
});

/* Pages Finance has switched off for THIS tenant, per portal (admin keys / student + teacher routes).
   Read-only, any signed-in user; fails open (nothing hidden) if unreadable. */
router.get("/pages", protect, async (req, res) => {
  // disabled = Finance switches + pages of modules not in the plan; unlicensed = only the latter ("Not in your plan").
  const { disabled, unlicensed } = await getPageLocks(req.pool, req.tenant || req.user.tenant);
  res.set("Cache-Control", "no-store");
  res.json({ success: true, disabled, unlicensed });
});

/* This month's SMS usage and allowance (M9), for the screens that send SMS. Staff who can send only. */
router.get("/sms-usage", protect, async (req, res) => {
  const role = String(req.user?.role || "").toLowerCase();
  if (!["admin", "module_admin", "sub_admin", "sub_admin_2"].includes(role)) return res.status(403).json({ success: false, message: "Not allowed" });
  const { smsUsage } = require("../utils/smsQuota");
  res.set("Cache-Control", "no-store");
  res.json({ success: true, sms: await smsUsage(req.pool) });
});

module.exports = router;
