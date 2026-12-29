const express = require("express");
const router = express.Router();
const REF = require("../utils/referrals");
const { myReferrals } = require("../controllers/referralsFinance.controller");
const { protect } = require("../middleware/authMiddleware");

/* =========================================================================
   /api/referrals — the owner's own referral page (school side).
   Finance reads/approves everything under /api/finance/referrals/*;
   Teacher Docs teachers read theirs at GET /api/doc-shop/app/me/referral.
   POST /resolve lets a sign-up form show "referred by <name>" for a code.
========================================================================= */

router.post("/resolve", async (req, res) => {
  try {
    const pool = await REF.homePool();
    await REF.ensureReferralSchema(pool);
    const row = await REF.codeRow(pool, (req.body || {}).code);
    if (!row || !row.active) return res.json({ valid: false });
    return res.json({ valid: true, ownerLabel: row.owner_label || "", targetPath: row.target_path || "/" });
  } catch {
    return res.json({ valid: false });
  }
});

router.get("/mine/school", protect, async (req, res) => {
  try {
    const tenant = String((req.user && req.user.tenant) || req.tenant || "default").toLowerCase();
    const pool = await REF.homePool();
    const data = await myReferrals(pool, {
      ownerType: "school", ownerId: tenant,
      ownerLabel: tenant, ownerContact: undefined,
    });
    if (!data) return res.status(500).json({ success: false, message: "Could not load your referral code" });
    return res.json({ success: true, ...data });
  } catch (err) {
    console.error("[referrals] mine/school failed:", err.message);
    return res.status(500).json({ success: false, message: "Could not load your referral code" });
  }
});

module.exports = router;
