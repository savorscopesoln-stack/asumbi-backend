/* =========================================================================
   Doravo wallet (update 71)
     createWalletHooksRouter()  PUBLIC M-Pesa callback for plain wallet top ups.
        Mounted BEFORE express.json() in server.js:  app.use("/api/wallet-hooks", ...)
        URL: /api/wallet-hooks/stk/<token>, token = HMAC("market:wallet-stk") with FEES_WEBHOOK_SECRET.
     mountWallet(router, opts)  the payer's own wallet endpoints, added to each area's router
        (Marketplace /api/market/shop/wallet, Subscription & payments /api/billing/wallet,
         Teacher Docs /api/doc-shop/app/wallet, Live Classes /api/live/my/wallet):
          GET  <path>               balance, smallest top up, recent movements
          POST <path>/topup         { amount, phone } → M-Pesa prompt
          GET  <path>/topups/:id    the page polls the prompt
     createWalletDeskRouter()   Doravo Finance: /api/finance/wallets (mounted inside routes/finance.js)
========================================================================= */
const express = require("express");
const { hookToken, verifyHookToken, publicApiBase } = require("../services/studentFees/util");

const HOOK_TENANT = "market";
const CHANNEL = "wallet-stk";
const walletHookUrl = () => `${publicApiBase(HOOK_TENANT)}/api/wallet-hooks/stk/${hookToken(HOOK_TENANT, CHANNEL)}`;

const sendErr = (res, e, what) => {
  const status = e.status || e.statusCode;
  if (status) return res.status(status).json({ success: false, code: e.code, shortfall: e.shortfall, message: e.message });
  console.error(`[wallet] ${what}:`, e.message);
  return res.status(500).json({ success: false, message: `Could not ${what}. Try again.` });
};

function createWalletHooksRouter(deps = {}) {
  const W = require("../utils/wallet/service");
  const mpesa = deps.mpesa || require("../services/studentFees/providers/mpesa");
  const getStore = deps.store ? async () => deps.store : () => W.walletStore(deps.db);
  const router = express.Router();
  router.use(express.json({ limit: "256kb" }));
  router.post("/stk/:token", async (req, res) => {
    if (!verifyHookToken(HOOK_TENANT, CHANNEL, req.params.token)) return res.status(404).json({ message: "Not found" });
    try {
      const parsed = mpesa.parseStkCallback(req.body || {});
      if (!parsed) return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
      const r = await W.handleTopupCallback(await getStore(), parsed);
      if (!r.ok) console.warn(`[wallet-hook] ${parsed.checkoutRequestId}: ${r.reason}`);
      return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
    } catch (e) {
      console.error("[wallet-hook] failed:", e.message);
      return res.status(500).json({ ResultCode: 1, ResultDesc: "Try again" });
    }
  });
  // update 72: Safaricom's answers about money Doravo sent out (refunds, payouts) — routes/sendMoney.js
  require("./sendMoney").mountSendMoneyHooks(router, { db: deps.db, sendoutStore: deps.sendoutStore, daraja: deps.daraja });
  router.all("*", (req, res) => res.status(404).json({ message: "Not found" }));
  return router;
}

/* opts: { path, mw: [...], ownerOf: async (req) => owner, canTopup?: (req) => bool, getStore?|store?, mpesa?, callbackUrl? } */
function mountWallet(router, opts) {
  const W = require("../utils/wallet/service");
  const getStore = opts.getStore || (opts.store ? async () => opts.store : () => W.walletStore());
  const mpesa = () => opts.mpesa || require("../services/studentFees/providers/mpesa");
  const cb = opts.callbackUrl || walletHookUrl;
  const mw = opts.mw || [];
  const canTopup = opts.canTopup || (() => true);
  const json = express.json({ limit: "16kb" });
  router.get(opts.path, ...mw, async (req, res) => {
    try {
      const store = await getStore();
      if (!store) return res.json({ success: true, balance: 0, ledger: [], unavailable: true, canTopup: false });
      res.json({ success: true, ...(await W.summary(store, await opts.ownerOf(req))), canTopup: !!canTopup(req) });
    } catch (e) { sendErr(res, e, "load the wallet"); }
  });
  router.post(`${opts.path}/topup`, ...mw, json, async (req, res) => {
    if (!canTopup(req)) return res.status(403).json({ success: false, message: "Only the school office can add money to the school's wallet." });
    try {
      let url = ""; try { url = cb(); } catch { url = ""; }
      const b = req.body || {};
      const store = await getStore();
      if (!store) return res.status(503).json({ success: false, message: "The Doravo wallet is not available right now. Try again later." });
      const out = await W.startTopup(store, await opts.ownerOf(req), { amount: b.amount, phone: b.phone, by: req.user ? `${req.user.username || req.user.name || ""} (${req.user.role || ""})` : null },
        { stkPush: (t, a) => mpesa().stkPush(t, a), callbackUrl: url });
      res.status(201).json({ success: true, ...out });
    } catch (e) { sendErr(res, e, "send the M-Pesa prompt"); }
  });
  router.get(`${opts.path}/topups/:id`, ...mw, async (req, res) => {
    try { const store = await getStore(); if (!store) return res.status(503).json({ success: false, message: "The Doravo wallet is not available right now." });
      res.json({ success: true, ...(await W.topupStatus(store, await opts.ownerOf(req), req.params.id, { stkQuery: (t, id) => mpesa().stkQuery(t, id) })) }); } catch (e) { sendErr(res, e, "check the top up"); }
  });
}

/* Doravo Finance desk (protect + financeOnly are applied by routes/finance.js) */
function createWalletDeskRouter(deps = {}) {
  const W = require("../utils/wallet/service");
  const getStore = deps.store ? async () => deps.store : () => W.walletStore(deps.db);
  const by = (req) => `${req.user?.username || "finance"} (finance)`;
  const router = express.Router();
  const json = express.json({ limit: "16kb" });
  // update 72: "Send money back" with M-Pesa (Finance > Doravo wallets) — utils/sendMoney/areas.js
  const SA = require("../utils/sendMoney/areas");
  SA.registerAll(SA.walletAreas({ getStore }));
  router.get("/", async (req, res) => { try { res.json({ success: true, ...(await W.deskList(await getStore(), req.query || {})) }); } catch (e) { sendErr(res, e, "load the wallets"); } });
  router.put("/settings", json, async (req, res) => { try { res.json({ success: true, settings: await W.deskSaveSettings(await getStore(), req.body || {}, by(req)) }); } catch (e) { sendErr(res, e, "save the wallet settings"); } });
  router.get("/:id", async (req, res) => { try { res.json({ success: true, ...(await W.deskWallet(await getStore(), req.params.id)) }); } catch (e) { sendErr(res, e, "load the wallet"); } });
  router.post("/:id/adjust", json, async (req, res) => { try { res.json({ success: true, ...(await W.deskAdjust(await getStore(), req.params.id, req.body || {}, by(req))) }); } catch (e) { sendErr(res, e, "change the wallet"); } });
  router.post("/topups/:id/confirm", json, async (req, res) => { try { res.json({ success: true, ...(await W.deskConfirmTopup(await getStore(), req.params.id, (req.body || {}).receipt, by(req))) }); } catch (e) { sendErr(res, e, "confirm the top up"); } });
  return router;
}

module.exports = { createWalletHooksRouter, mountWallet, createWalletDeskRouter, walletHookUrl, HOOK_TENANT, CHANNEL, sendErr };
