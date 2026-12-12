/* =========================================================================
   /api/live/hooks — PUBLIC M-Pesa callback for paid live classes (update 35)
   Mount BEFORE the global express.json() in server.js (same as the market hooks):
     app.use("/api/live/hooks", require("./routes/liveHooks")());

   URL: /api/live/hooks/stk/<token>
     token = HMAC("market:live-stk") with FEES_WEBHOOK_SECRET (services/studentFees/util.hookToken)
   Payments go to Doravo's own paybill — the same M-Pesa account as the marketplace
   (env MPESA_*_MARKET, or the plain MPESA_* values). Account reference: DCL<order id>.

   A sale is recorded only here (or by Finance with a receipt), never from a status query.
========================================================================= */
const express = require("express");
const { hookToken, verifyHookToken, publicApiBase } = require("../services/studentFees/util");

const HOOK_TENANT = "market";
const CHANNEL = "live-stk";

function liveHookUrl() {
  return `${publicApiBase(HOOK_TENANT)}/api/live/hooks/stk/${hookToken(HOOK_TENANT, CHANNEL)}`;
}

/* After a paid order: tell the teacher (marketplace notices = the creator account inbox). Best-effort. */
async function tellTeacher(deps, result) {
  try {
    if (!result || !result.ok || result.already || !result.room || !result.room.contributor_id) return;
    const MS = deps.marketService || require("../utils/market/service");
    const mpool = deps.marketPool ? await deps.marketPool() : await MS.marketPool(deps.db || require("../config/db"));
    await MS.notice(mpool, result.room.contributor_id, `New enrolment in your live class "${result.room.title}": KSh ${result.split.net} to you (after Doravo's commission). It becomes payable after the refund window.`);
  } catch (e) { console.error("[live-hook] teacher notice failed:", e.message); }
}

function createLiveHooksRouter(deps = {}) {
  const db = deps.db || require("../config/db");
  const S = deps.service || require("../utils/live/service");
  const mpesa = deps.mpesa || require("../services/studentFees/providers/mpesa");
  const getPool = deps.livePool || (() => S.livePool(db));
  const router = express.Router();
  router.use(express.json({ limit: "256kb" }));

  router.post("/stk/:token", async (req, res) => {
    if (!verifyHookToken(HOOK_TENANT, CHANNEL, req.params.token)) return res.status(404).json({ message: "Not found" });
    try {
      const parsed = mpesa.parseStkCallback(req.body || {});
      if (!parsed) { console.warn("[live-hook] not an STK callback"); return res.json({ ResultCode: 0, ResultDesc: "Accepted" }); }
      const pool = await getPool();
      // update 71: the money goes into the learner's Doravo wallet first (a wallet that cannot be reached makes Safaricom retry)
      const wallet = "wallet" in deps ? deps.wallet : (deps.db || deps.livePool) ? null : await require("../utils/wallet/service").walletStore(db);
      const r = await S.handleStkCallback(pool, parsed, await S.getSettings(pool), wallet);
      if (!r.ok) console.warn(`[live-hook] ${parsed.checkoutRequestId}: ${r.reason}`);
      await tellTeacher({ ...deps, db }, r);
      return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
    } catch (e) {
      console.error("[live-hook] failed:", e.message);
      return res.status(500).json({ ResultCode: 1, ResultDesc: "Try again" });
    }
  });
  router.all("*", (req, res) => res.status(404).json({ message: "Not found" }));
  return router;
}

module.exports = createLiveHooksRouter;
module.exports.liveHookUrl = liveHookUrl;
module.exports.tellTeacher = tellTeacher;
module.exports.HOOK_TENANT = HOOK_TENANT;
module.exports.CHANNEL = CHANNEL;
