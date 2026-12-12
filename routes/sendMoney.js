/* =========================================================================
   SEND MONEY OUT WITH M-PESA (update 72)
     createSendMoneyRouter()  Doravo Finance: /api/finance/send-money (mounted inside routes/finance.js,
                              so protect + financeOnly already apply)
        GET  /status          is B2C / B2B set up? (names of missing settings only)
        GET  /                payments (?status, ?area, ?refs=1,2,3)
        POST /quote           { area, ref }            what would be sent, to whom, and what was sent before
        POST /send            { area, ref, password, to: "mpesa" | "wallet", destType: phone|till|paybill,
                                phone | till | paybill+account, amount (wallet money only), reason }
        GET  /:id             one payment (the dialog polls it)
        POST /:id/check       ask M-Pesa what happened
        POST /:id/record      { receipt, password }  found on the paybill statement
        POST /:id/failed      { note, password }     checked: it did not go
     hookHandlers()           PUBLIC Safaricom answers, mounted in routes/wallet.hooks.js:
        POST /api/wallet-hooks/out/<token>/result   and   /out/<token>/timeout
        token = HMAC("market:send-out") — Daraja refuses callback URLs with "mpesa" in them.
========================================================================= */
const express = require("express");
const { hookToken, verifyHookToken, publicApiBase } = require("../services/studentFees/util");

const HOOK_TENANT = "market";
const CHANNEL = "send-out";
const resultUrl = () => `${publicApiBase(HOOK_TENANT)}/api/wallet-hooks/out/${hookToken(HOOK_TENANT, CHANNEL)}/result`;
const timeoutUrl = () => `${publicApiBase(HOOK_TENANT)}/api/wallet-hooks/out/${hookToken(HOOK_TENANT, CHANNEL)}/timeout`;

const sendErr = (res, e, what) => {
  const status = e.status || e.statusCode;
  if (status) return res.status(status).json({ success: false, message: e.message });
  console.error(`[send-money] ${what}:`, e.message);
  return res.status(500).json({ success: false, message: `Could not ${what}. Try again.` });
};

function depsOf(deps) {
  return {
    daraja: deps.daraja || require("../utils/sendMoney/daraja"),
    resultUrl: deps.resultUrl || resultUrl,
    timeoutUrl: deps.timeoutUrl || timeoutUrl,
  };
}

function createSendMoneyRouter(deps = {}) {
  const SM = require("../utils/sendMoney/service");
  const getStore = deps.store ? async () => deps.store : () => SM.sendoutStore(deps.db);
  const d = depsOf(deps);
  const checkPassword = deps.checkPassword || (async (pw) => { const FA = require("../utils/financeAccount"); return FA.checkPassword(FA.financeConfig().username, pw); });
  const by = (req) => (req.user && (req.user.name || req.user.username)) || "finance";
  const router = express.Router();
  router.use(express.json({ limit: "32kb" }));

  // wrong passwords: at most 8 in 15 minutes
  const misses = [];
  async function passwordOk(req, res) {
    const now = Date.now();
    while (misses.length && now - misses[0] > 15 * 60000) misses.shift();
    if (misses.length >= 8) { res.status(429).json({ success: false, message: "Too many wrong passwords. Wait 15 minutes and try again." }); return false; }
    const pw = String((req.body || {}).password || "");
    if (!pw) { res.status(400).json({ success: false, message: "Type your Finance password to send money." }); return false; }
    if (!(await checkPassword(pw))) { misses.push(now); res.status(401).json({ success: false, code: "BAD_PASSWORD", message: "That is not the Finance password." }); return false; }
    return true;
  }

  router.get("/status", (req, res) => {
    const R = require("../utils/sendMoney/rules");
    const r = d.daraja.readiness(SM.TENANT);
    res.json({ success: true, ...r, hookBase: !!publicApiBase(HOOK_TENANT), areas: Object.fromEntries(Object.entries(R.AREAS).map(([k, v]) => [k, v.label])), destTypes: R.DEST_TYPES, min: R.MIN_SEND, max: R.MAX_SEND });
  });
  router.get("/", async (req, res) => { try { res.json({ success: true, sendouts: await SM.list(await getStore(), req.query || {}) }); } catch (e) { sendErr(res, e, "load the payments"); } });
  router.post("/quote", async (req, res) => {
    try { const b = req.body || {}; res.json({ success: true, ...(await SM.quote(await getStore(), { area: b.area, ref: b.ref, body: b })) }); } catch (e) { sendErr(res, e, "get the payment ready"); }
  });
  router.post("/send", async (req, res) => {
    try {
      if (!(await passwordOk(req, res))) return;
      const b = req.body || {};
      if (!publicApiBase(HOOK_TENANT) && !deps.resultUrl && b.to !== "wallet") return res.status(503).json({ success: false, message: "PUBLIC_API_URL is not set on the server, so M-Pesa cannot send its answer back. Set it first." });
      res.status(201).json({ success: true, ...(await SM.send(await getStore(), d, { area: b.area, ref: b.ref, body: b, by: by(req) })) });
    } catch (e) { sendErr(res, e, "send the money"); }
  });
  router.get("/:id(\\d+)", async (req, res) => { try { res.json({ success: true, sendout: await SM.one(await getStore(), req.params.id) }); } catch (e) { sendErr(res, e, "load the payment"); } });
  router.post("/:id(\\d+)/check", async (req, res) => { try { res.json({ success: true, ...(await SM.checkStatus(await getStore(), d, req.params.id, by(req))) }); } catch (e) { sendErr(res, e, "ask M-Pesa"); } });
  router.post("/:id(\\d+)/record", async (req, res) => {
    try { if (!(await passwordOk(req, res))) return; res.json({ success: true, ...(await SM.recordByHand(await getStore(), req.params.id, (req.body || {}).receipt, by(req))) }); } catch (e) { sendErr(res, e, "record the payment"); }
  });
  router.post("/:id(\\d+)/failed", async (req, res) => {
    try { if (!(await passwordOk(req, res))) return; res.json({ success: true, ...(await SM.giveUp(await getStore(), req.params.id, (req.body || {}).note, by(req))) }); } catch (e) { sendErr(res, e, "mark the payment"); }
  });
  router.all("*", (req, res) => res.status(404).json({ success: false, message: "Not found" }));
  return router;
}

/** Safaricom's answers. Added to the public /api/wallet-hooks router (its JSON parser is already in place). */
function mountSendMoneyHooks(router, deps = {}) {
  const SM = require("../utils/sendMoney/service");
  const getStore = deps.sendoutStore ? async () => deps.sendoutStore : () => SM.sendoutStore(deps.db);
  const d = depsOf(deps);
  const ack = (res) => res.json({ ResultCode: 0, ResultDesc: "Accepted" });
  router.post("/out/:token/:kind(result|timeout)", async (req, res) => {
    if (!verifyHookToken(HOOK_TENANT, CHANNEL, req.params.token)) return res.status(404).json({ message: "Not found" });
    try {
      const store = await getStore();
      const r = req.params.kind === "result" ? await SM.handleResult(store, d, req.body || {}) : await SM.handleTimeout(store, d, req.body || {});
      if (!r.ok) console.warn(`[send-money hook] ${req.params.kind}: ${r.reason || "ignored"}`);
      return ack(res);
    } catch (e) {
      console.error("[send-money hook] failed:", e.message);
      return res.status(500).json({ ResultCode: 1, ResultDesc: "Try again" });
    }
  });
}

module.exports = { createSendMoneyRouter, mountSendMoneyHooks, resultUrl, timeoutUrl, HOOK_TENANT, CHANNEL };
