const sql = require("mssql");
const REF = require("../utils/referrals");

/* =========================================================================
   FINANCE DESK — REFERRALS (codes, events, rewards)
   Mounted in routes/finance.js (protect + financeOnly already apply).
   Rewards flow: pending (created by a conversion) -> approved -> paid.
   Paying a TEACHER reward can also credit their Doravo wallet (the money
   they spend in Teacher Docs); paying a school/partner reward records the
   M-Pesa payout reference Finance typed in. A school reward can instead be
   turned into exam credits with the desk's "Give credits" button, which
   calls the existing POST /finance/institutions/:tenantKey/credits/issue.
========================================================================= */

const num = (v) => Number(v || 0);
async function resolvePool(req) {
  if (req.referralsPool) return req.referralsPool;
  return REF.homePool();
}

async function getOverview(req, res) {
  try {
    const pool = await resolvePool(req);
    await REF.ensureReferralSchema(pool);
    const [codesR, rewardsR, eventsR, totalsR] = await Promise.all([
      pool.request().query(`SELECT * FROM referral_codes ORDER BY conversions DESC, signups DESC, clicks DESC, id DESC`),
      pool.request().query(`SELECT TOP 300 * FROM referral_rewards ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, id DESC`),
      pool.request().query(`SELECT TOP 150 * FROM referral_events ORDER BY id DESC`),
      pool.request().query(`
        SELECT
          (SELECT COUNT(*) FROM referral_codes) AS codes,
          (SELECT COUNT(*) FROM referral_rewards WHERE status = 'pending') AS pending,
          (SELECT COUNT(*) FROM referral_rewards WHERE status = 'approved') AS approved,
          (SELECT COALESCE(SUM(amount_kes),0) FROM referral_rewards WHERE status IN ('pending','approved')) AS dueKes,
          (SELECT COALESCE(SUM(amount_kes),0) FROM referral_rewards WHERE status = 'paid') AS paidKes`),
    ]);
    const t = totalsR.recordset[0] || {};
    return res.json({
      success: true,
      amounts: REF.rewardAmounts(),
      totals: { codes: num(t.codes), pending: num(t.pending), approved: num(t.approved), dueKes: num(t.dueKes), paidKes: num(t.paidKes) },
      codes: (codesR.recordset || []).map(REF.codeView),
      rewards: (rewardsR.recordset || []).map(REF.rewardView),
      events: (eventsR.recordset || []).map(REF.eventView),
    });
  } catch (err) {
    console.error("[referrals] overview failed:", err.message);
    return res.status(500).json({ success: false, message: "Could not load referrals" });
  }
}

async function createCode(req, res) {
  try {
    const pool = await resolvePool(req);
    const row = await REF.createPartnerCode(pool, {
      label: (req.body || {}).label, contact: (req.body || {}).contact, targetPath: (req.body || {}).targetPath,
    });
    if (!row) return res.status(400).json({ success: false, message: "Give the partner a name for their code." });
    return res.json({ success: true, code: REF.codeView(row) });
  } catch (err) {
    console.error("[referrals] create code failed:", err.message);
    return res.status(500).json({ success: false, message: "Could not create the code" });
  }
}

async function toggleCode(req, res) {
  try {
    const pool = await resolvePool(req);
    await REF.ensureReferralSchema(pool);
    const id = parseInt(req.params.id, 10);
    const active = (req.body || {}).active !== false;
    const r = await pool.request().input("id", sql.Int, id).input("a", sql.Bit, active ? 1 : 0)
      .query(`UPDATE referral_codes SET active = @a, updated_at = SYSUTCDATETIME() OUTPUT INSERTED.* WHERE id = @id`);
    if (!r.recordset[0]) return res.status(404).json({ success: false, message: "Code not found" });
    return res.json({ success: true, code: REF.codeView(r.recordset[0]) });
  } catch (err) {
    console.error("[referrals] toggle failed:", err.message);
    return res.status(500).json({ success: false, message: "Could not update the code" });
  }
}

async function decideReward(req, res, status, payoutRef) {
  const pool = await resolvePool(req);
  await REF.ensureReferralSchema(pool);
  const id = parseInt(req.params.id, 10);
  const by = String((req.user && (req.user.username || req.user.id)) || "finance").slice(0, 120);
  const r = await pool.request()
    .input("id", sql.Int, id)
    .input("st", sql.NVarChar, status)
    .input("ref", sql.NVarChar, payoutRef ? String(payoutRef).slice(0, 80) : null)
    .input("by", sql.NVarChar, by)
    .query(`UPDATE referral_rewards
            SET status = @st, payout_ref = COALESCE(@ref, payout_ref), decided_by = @by, decided_at = SYSUTCDATETIME()
            OUTPUT INSERTED.* WHERE id = @id`);
  return r.recordset[0] || null;
}

/* Teacher reward -> Doravo wallet credit (best-effort; the payout record is
   kept either way so Finance can follow up). idem makes a double press safe:
   store.move answers already:true when the ref was used. */
async function creditTeacherWallet(reward) {
  try {
    const ownerId = String(reward.owner_id || "").replace(/\D/g, "");
    if (!ownerId || reward.owner_type !== "teacher" || !(Number(reward.amount_kes) > 0)) return null;
    const db = require("../config/db");
    const wallet = await require("../utils/wallet/service").walletStore(db);
    const store = wallet.store || wallet;
    const owner = require("../utils/wallet/rules").owner("docs", ownerId, reward.owner_label || "Teacher");
    const r = await store.move(owner, {
      delta: Number(reward.amount_kes), kind: "adjust", area: "finance",
      ref: `REFERRAL-${reward.id}`, receipt: `REFERRAL-${reward.id}`,
      note: `Referral reward for ${reward.code || "Doravo"}`, actor: "finance",
      idem: `referral:${reward.id}`,
    });
    return r;
  } catch (e) {
    console.error("[referrals] wallet credit failed:", e.message);
    return null;
  }
}

async function approveReward(req, res) {
  try {
    const pool = await resolvePool(req);
    await REF.ensureReferralSchema(pool);
    const cur = await pool.request().input("id", sql.Int, parseInt(req.params.id, 10)).query(`SELECT * FROM referral_rewards WHERE id = @id`);
    if (!cur.recordset[0]) return res.status(404).json({ success: false, message: "Reward not found" });
    if (cur.recordset[0].status !== "pending") return res.status(409).json({ success: false, message: `This reward is already ${cur.recordset[0].status}.` });
    const row = await decideReward(req, res, "approved", null);
    return res.json({ success: true, reward: REF.rewardView(row) });
  } catch (err) {
    console.error("[referrals] approve failed:", err.message);
    return res.status(500).json({ success: false, message: "Could not approve the reward" });
  }
}

async function rejectReward(req, res) {
  try {
    const pool = await resolvePool(req);
    await REF.ensureReferralSchema(pool);
    const cur = await pool.request().input("id", sql.Int, parseInt(req.params.id, 10)).query(`SELECT * FROM referral_rewards WHERE id = @id`);
    if (!cur.recordset[0]) return res.status(404).json({ success: false, message: "Reward not found" });
    if (["paid", "rejected"].includes(cur.recordset[0].status)) return res.status(409).json({ success: false, message: `This reward is already ${cur.recordset[0].status}.` });
    const row = await decideReward(req, res, "rejected", (req.body || {}).reason || null);
    return res.json({ success: true, reward: REF.rewardView(row) });
  } catch (err) {
    console.error("[referrals] reject failed:", err.message);
    return res.status(500).json({ success: false, message: "Could not reject the reward" });
  }
}

async function payReward(req, res) {
  try {
    const pool = await resolvePool(req);
    await REF.ensureReferralSchema(pool);
    const cur = await pool.request().input("id", sql.Int, parseInt(req.params.id, 10)).query(`SELECT * FROM referral_rewards WHERE id = @id`);
    const reward0 = cur.recordset[0];
    if (!reward0) return res.status(404).json({ success: false, message: "Reward not found" });
    if (reward0.status === "paid") return res.status(409).json({ success: false, message: "This reward is already paid." });
    if (reward0.status === "rejected") return res.status(409).json({ success: false, message: "This reward was rejected." });
    const body = req.body || {};
    const payoutRef = String(body.payoutRef || body.receipt || "").trim().slice(0, 80) || null;
    let walletNote = null;
    if (body.creditWallet && reward0.owner_type === "teacher") {
      const r = await creditTeacherWallet(reward0);
      walletNote = r ? (r.already ? "Wallet already credited." : `Wallet credited. New balance KSh ${Number(r.balance || 0).toLocaleString("en-KE")}.`) : "Wallet credit failed — record the payout by hand.";
    }
    const row = await decideReward(req, res, "paid", payoutRef || (body.creditWallet ? `WALLET-${reward0.id}` : null));
    return res.json({ success: true, reward: REF.rewardView(row), walletNote });
  } catch (err) {
    console.error("[referrals] pay failed:", err.message);
    return res.status(500).json({ success: false, message: "Could not record the payout" });
  }
}

/* Owner's own referral page data (school side; Teacher Docs has its own
   customer-authenticated twin in routes/docShop.js). */
async function myReferrals(pool, { ownerType, ownerId, ownerLabel, ownerContact }) {
  await REF.ensureReferralSchema(pool);
  const row = await REF.ensureOwnerCode(pool, { ownerType, ownerId, ownerLabel, ownerContact, targetPath: ownerType === "school" ? "/start-school" : "/schemes" });
  if (!row) return null;
  const [rewardsR, eventsR] = await Promise.all([
    pool.request().input("cid", sql.Int, row.id).query(`SELECT TOP 50 * FROM referral_rewards WHERE code_id = @cid ORDER BY id DESC`),
    pool.request().input("cid", sql.Int, row.id).query(`SELECT TOP 50 * FROM referral_events WHERE code_id = @cid ORDER BY id DESC`),
  ]);
  const rewards = (rewardsR.recordset || []).map(REF.rewardView);
  return {
    code: REF.codeView(row),
    amounts: REF.rewardAmounts(),
    pendingKes: Math.round(rewards.filter((r) => r.status === "pending" || r.status === "approved").reduce((a, r) => a + r.amount, 0) * 100) / 100,
    paidKes: Math.round(rewards.filter((r) => r.status === "paid").reduce((a, r) => a + r.amount, 0) * 100) / 100,
    rewards,
    events: (eventsR.recordset || []).map(REF.eventView),
  };
}

module.exports = { getOverview, createCode, toggleCode, approveReward, rejectReward, payReward, myReferrals, creditTeacherWallet };
