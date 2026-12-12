/* =========================================================================
   /api/market/hooks — PUBLIC M-Pesa callback for marketplace purchases (update 33)
   Mount BEFORE the global express.json() in server.js (same as the student-fees hooks):
     app.use("/api/market/hooks", require("./routes/marketHooks")());

   URL: /api/market/hooks/<channel>/<token>
     channel = stk
     token   = HMAC("market:market-stk") with FEES_WEBHOOK_SECRET (services/studentFees/util.hookToken)
   The path deliberately contains neither "mpesa" nor "safaricom" (Daraja refuses such
   callback URLs). Payments go to Doravo's own paybill: env MPESA_*_MARKET (or the plain
   MPESA_* values) — see README-UPDATE-33.md.

   A sale is recorded only here (or by Finance with a receipt), never from a status query.
   We always answer ResultCode 0 so Safaricom does not retry a callback we have logged.
========================================================================= */
const express = require("express");
const { hookToken, verifyHookToken, publicApiBase } = require("../services/studentFees/util");

const HOOK_TENANT = "market";
const CHANNEL = "market-stk";

function marketHookUrl() {
  return `${publicApiBase(HOOK_TENANT)}/api/market/hooks/stk/${hookToken(HOOK_TENANT, CHANNEL)}`;
}

function createMarketHooksRouter(deps = {}) {
  const db = deps.db || require("../config/db");
  const S = deps.service || require("../utils/market/service");
  const mpesa = deps.mpesa || require("../services/studentFees/providers/mpesa");
  const getPool = deps.marketPool || (() => S.marketPool(db));
  const router = express.Router();
  router.use(express.json({ limit: "256kb" }));

  router.post("/stk/:token", async (req, res) => {
    if (!verifyHookToken(HOOK_TENANT, CHANNEL, req.params.token)) return res.status(404).json({ message: "Not found" });
    try {
      const parsed = mpesa.parseStkCallback(req.body || {});
      if (!parsed) { console.warn("[market-hook] not an STK callback"); return res.json({ ResultCode: 0, ResultDesc: "Accepted" }); }
      const pool = await getPool();
      // update 71: the money goes into the school's Doravo wallet first (a wallet that cannot be reached makes Safaricom retry)
      const wallet = "wallet" in deps ? deps.wallet : (deps.db || deps.marketPool) ? null : await require("../utils/wallet/service").walletStore(db);
      const r = await S.handleStkCallback(pool, parsed, await S.getSettings(pool), wallet);
      if (!r.ok) console.warn(`[market-hook] ${parsed.checkoutRequestId}: ${r.reason}`);
      return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
    } catch (e) {
      console.error("[market-hook] failed:", e.message);
      return res.status(500).json({ ResultCode: 1, ResultDesc: "Try again" }); // let Safaricom retry when OUR side failed
    }
  });
  router.all("*", (req, res) => res.status(404).json({ message: "Not found" }));
  return router;
}

module.exports = createMarketHooksRouter;
module.exports.marketHookUrl = marketHookUrl;
module.exports.HOOK_TENANT = HOOK_TENANT;
module.exports.CHANNEL = CHANNEL;
