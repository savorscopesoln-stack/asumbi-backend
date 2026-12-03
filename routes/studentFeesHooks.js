/**
 * /api/student-fees/hooks — PUBLIC callbacks from M-Pesa, banks and Pesapal.
 *
 * Mount BEFORE the global express.json() in server.js (the KCB / generic adapters verify a
 * signature over the raw body, which the global parser would throw away):
 *
 *   app.use("/api/student-fees/hooks", require("./routes/studentFeesHooks")());
 *
 * URL shape: /hooks/<school>/<channel>/<token>
 *   channel = stk | c2b-validate | c2b-confirm | pesapal | bank-<bankKey>
 *   token   = HMAC of school + channel with FEES_WEBHOOK_SECRET (see util.hookToken)
 * The exact URLs for each school are shown in Fees ▸ Banks & channels.
 *
 * Every payment write is idempotent (unique provider + reference), so providers may retry
 * safely; we answer non-2xx on internal errors so that banks DO retry.
 */
const express = require("express");
const { createRepo } = require("../services/studentFees/repo");
const { createFeesService } = require("../services/studentFees/service");
const { createNotifier } = require("../services/studentFees/notify");
const { verifyHookToken } = require("../services/studentFees/util");
const { getBank } = require("../services/studentFees/banks");

function createStudentFeesHooksRouter(deps = {}) {
  const db = deps.db || require("../config/db");
  const makeRepo = deps.makeRepo || ((pool) => createRepo(pool));
  const makeNotifier = deps.makeNotifier || ((pool, tenant, req) => createNotifier({ pool, tenant, io: req.app.get("io") }));
  const router = express.Router();

  router.use(express.json({ limit: "1mb", verify: (req, res, buf) => { req.rawBody = buf; } }));
  router.use(express.urlencoded({ extended: false, limit: "1mb", verify: (req, res, buf) => { req.rawBody = buf; } }));

  const KNOWN = /^(stk|c2b-validate|c2b-confirm|pesapal|bank-[a-z0-9]+)$/;

  router.all("/:tenant/:channel/:token", async (req, res) => {
    const tenant = String(req.params.tenant || "").toLowerCase();
    const channel = String(req.params.channel || "").toLowerCase();
    if (!KNOWN.test(channel) || !verifyHookToken(tenant, channel, req.params.token)) {
      return res.status(404).json({ message: "Not found" }); // uniform 404: don't reveal which part was wrong
    }
    if (tenant !== "default" && typeof db.hasTenant === "function" && !db.hasTenant(tenant)) {
      return res.status(404).json({ message: "Not found" });
    }
    let pool;
    try {
      pool = await db.getPool(tenant);
    } catch (e) {
      console.error(`[fees-hook] DB unavailable for ${tenant}:`, e.message);
      return res.status(503).json({ message: "Try again" });
    }
    const svc = createFeesService({ repo: makeRepo(pool), tenant, notifier: makeNotifier(pool, tenant, req) });

    try {
      if (channel === "stk") {
        const r = await svc.handleStkCallback(req.body || {});
        if (!r.ok) console.warn(`[fees-hook] ${tenant} stk: ${r.reason}`);
        return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
      }
      if (channel === "c2b-validate") {
        return res.json(svc.c2bValidation(req.body || {}));
      }
      if (channel === "c2b-confirm") {
        await svc.handleC2BConfirmation(req.body || {});
        return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
      }
      if (channel === "pesapal") {
        const q = { ...(req.query || {}), ...(req.body || {}) };
        const trackingId = q.OrderTrackingId || q.orderTrackingId;
        const merchantRef = q.OrderMerchantReference || q.orderMerchantReference || "";
        const type = q.OrderNotificationType || q.orderNotificationType || "IPNCHANGE";
        if (!trackingId) return res.status(400).json({ status: 500 });
        await svc.syncPesapal(String(trackingId));
        return res.json({ orderNotificationType: type, orderTrackingId: trackingId, orderMerchantReference: merchantRef, status: 200 });
      }
      if (channel.startsWith("bank-")) {
        const bankKey = channel.slice(5);
        if (!getBank(bankKey)) return res.status(404).json({ message: "Not found" });
        const r = await svc.handleBankIpn(bankKey, req);
        if (r.ignored) console.log(`[fees-hook] ${tenant} ${bankKey}: ignored (${r.ignored})`);
        return res.status(r.ack.status).json(r.ack.body);
      }
      return res.status(404).json({ message: "Not found" });
    } catch (e) {
      const status = e.status && e.status >= 400 && e.status < 500 ? e.status : 500;
      console.error(`[fees-hook] ${tenant} ${channel} failed:`, e.message);
      return res.status(status).json({ message: status === 500 ? "Error" : e.message });
    }
  });

  return router;
}

module.exports = createStudentFeesHooksRouter;
