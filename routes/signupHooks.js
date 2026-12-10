/* =========================================================================
   /api/signup/hooks — PUBLIC M-Pesa callback for schools opened online (update 58)
   Mount BEFORE the global express.json() in server.js (same as the doc-shop and market hooks):
     app.use("/api/signup/hooks", require("./routes/signupHooks")());
   URL: /api/signup/hooks/stk/<token>, token = HMAC("market:signup-stk") with FEES_WEBHOOK_SECRET.
   Payments go to Doravo's own paybill (env MPESA_*_MARKET). Account reference: DSU<sign-up id>.
   A school is made only here, from Safaricom's status answer, or by Finance with a receipt.
========================================================================= */
const express = require("express");
const { hookToken, verifyHookToken, publicApiBase } = require("../services/studentFees/util");

const HOOK_TENANT = "market";
const CHANNEL = "signup-stk";
const signupHookUrl = () => `${publicApiBase(HOOK_TENANT)}/api/signup/hooks/stk/${hookToken(HOOK_TENANT, CHANNEL)}`;

function createSignupHooksRouter(deps = {}) {
  const db = () => deps.db || require("../config/db");
  const reg = () => deps.registry || require("../utils/tenancy/registry").registry();
  const S = require("../utils/signup/service");
  const ST = require("../utils/signup/store");
  const mpesa = deps.mpesa || require("../services/studentFees/providers/mpesa");
  const tenant = () => String(process.env.CATALOG_DB_TENANT || process.env.FESTIVE_DB_TENANT || process.env.DOCSHOP_DB_TENANT || "default").toLowerCase();
  const getStore = deps.store ? async () => deps.store : async () => { const pool = await db().getPool(tenant()); await ST.ensureSignupSchema(pool); return ST.sqlStore(pool); };
  const ctx = deps.ctx || require("./signup").registryCtx(reg, db);
  const router = express.Router();
  router.use(express.json({ limit: "256kb" }));
  router.post("/stk/:token", async (req, res) => {
    if (!verifyHookToken(HOOK_TENANT, CHANNEL, req.params.token)) return res.status(404).json({ message: "Not found" });
    try {
      const parsed = mpesa.parseStkCallback(req.body || {});
      if (!parsed) return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
      const r = await S.handleStkCallback(await getStore(), parsed, ctx);
      if (!r.ok) console.warn(`[signup-hook] ${parsed.checkoutRequestId}: ${r.reason}`);
      return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
    } catch (e) {
      console.error("[signup-hook] failed:", e.message);
      return res.status(500).json({ ResultCode: 1, ResultDesc: "Try again" });
    }
  });
  router.all("*", (req, res) => res.status(404).json({ message: "Not found" }));
  return router;
}

module.exports = createSignupHooksRouter;
module.exports.signupHookUrl = signupHookUrl;
module.exports.CHANNEL = CHANNEL;
