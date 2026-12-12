/* =========================================================================
   /api/doc-shop/hooks — PUBLIC M-Pesa callback for Doravo Teacher Docs (update 40)
   Mount BEFORE the global express.json() in server.js (same as the market and live hooks):
     app.use("/api/doc-shop/hooks", require("./routes/docShopHooks")());
   URL: /api/doc-shop/hooks/stk/<token>, token = HMAC("market:docs-stk") with FEES_WEBHOOK_SECRET.
   Payments go to Doravo's own paybill (the marketplace M-Pesa account, env MPESA_*_MARKET or MPESA_*).
   Account reference: DTD<order id>. A document is unlocked only here or by Finance with a receipt.
========================================================================= */
const express = require("express");
const { hookToken, verifyHookToken, publicApiBase } = require("../services/studentFees/util");

const HOOK_TENANT = "market";
const CHANNEL = "docs-stk";
const docShopHookUrl = () => `${publicApiBase(HOOK_TENANT)}/api/doc-shop/hooks/stk/${hookToken(HOOK_TENANT, CHANNEL)}`;

function createDocShopHooksRouter(deps = {}) {
  const db = () => deps.db || require("../config/db"); // lazy: tests inject a store and never touch SQL
  const S = require("../utils/docShop/service");
  const ST = require("../utils/docShop/store");
  const mpesa = deps.mpesa || require("../services/studentFees/providers/mpesa");
  const tenant = () => String(process.env.DOCSHOP_DB_TENANT || process.env.MARKET_DB_TENANT || "default").toLowerCase();
  const getStore = deps.store ? async () => deps.store : async () => { const pool = await db().getPool(tenant()); await ST.ensureDocShopSchema(pool); return ST.sqlStore(pool); };
  const router = express.Router();
  router.use(express.json({ limit: "256kb" }));
  router.post("/stk/:token", async (req, res) => {
    if (!verifyHookToken(HOOK_TENANT, CHANNEL, req.params.token)) return res.status(404).json({ message: "Not found" });
    try {
      const parsed = mpesa.parseStkCallback(req.body || {});
      if (!parsed) return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
      // update 71: the money goes into the teacher's Doravo wallet first (a wallet that cannot be reached makes Safaricom retry)
      const wallet = "wallet" in deps ? deps.wallet : deps.store ? null : await require("../utils/wallet/service").walletStore(db());
      const r = await S.handleStkCallback(await getStore(), parsed, wallet);
      if (!r.ok) console.warn(`[doc-shop-hook] ${parsed.checkoutRequestId}: ${r.reason}`);
      return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
    } catch (e) {
      console.error("[doc-shop-hook] failed:", e.message);
      return res.status(500).json({ ResultCode: 1, ResultDesc: "Try again" });
    }
  });
  router.all("*", (req, res) => res.status(404).json({ message: "Not found" }));
  return router;
}

module.exports = createDocShopHooksRouter;
module.exports.docShopHookUrl = docShopHookUrl;
module.exports.HOOK_TENANT = HOOK_TENANT;
module.exports.CHANNEL = CHANNEL;
