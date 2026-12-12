/* =========================================================================
   /api/billing — the school's own Subscription & payments (update 68, utils/billing)
     GET  /status            any signed-in person: the stage (the banner and lock screen read it)
     GET  /                  school admin: plan, open invoices, history, what can be bought
     POST /pay               school admin: M-Pesa prompt for one open invoice   { invoiceId, phone, payAmount?, useWallet? }
     POST /buy               school admin: exam credits / AI-marking money / SMS bundle   { kind, quantity|amount|bundle, phone, payAmount?, useWallet? }
     GET  /wallet, POST /wallet/topup, GET /wallet/topups/:id   update 71: the school's Doravo wallet (routes/wallet.hooks.js)
     GET  /payments/:id      the page polls the prompt
     GET  /invoices/:id/pdf, /receipts/:id/pdf
   /api/billing/hooks — PUBLIC M-Pesa callback, mounted BEFORE express.json() in server.js:
     POST /api/billing/hooks/stk/<tenant>/<token>   token = HMAC("<tenant>:billing-stk") with FEES_WEBHOOK_SECRET
   Always open, even when the school is read-only or paused (middleware/authMiddleware.js billingGate).
========================================================================= */
const express = require("express");
const { protect } = require("../middleware/authMiddleware");

const payers = ["admin", "module_admin"];
const isPayer = (req) => payers.includes(String(req.user?.role || "").toLowerCase()) || !!req.user?.isMaster;
const who = (req) => `${req.user?.username || "admin"} (${req.user?.role || ""})`;

function createBillingRouter(deps = {}) {
  const B = () => deps.billing || require("../utils/billing/service").billing();
  const router = express.Router();
  router.use(protect);
  const tenantOf = (req) => String(req.user?.tenant || req.tenant || "default").toLowerCase();
  const fail = (res, e, what) => {
    if (e.status || e.statusCode) return res.status(e.status || e.statusCode).json({ success: false, code: e.code, message: e.message });
    console.error(`BILLING ${what}:`, e.message);
    return res.status(500).json({ success: false, message: `Could not ${what}. Try again.` });
  };
  const adminOnly = (req, res, next) => (isPayer(req) ? next() : res.status(403).json({ success: false, message: "Only the school admin can open Subscription & payments." }));

  router.get("/status", async (req, res) => {
    try {
      const st = await B().stateOf(tenantOf(req), req.pool);
      res.json({ success: true, stage: st.stage, due: st.due, amount: st.amount, daysOver: st.daysOver, daysToDue: st.daysToDue, readonlyFrom: st.readonlyFrom, blockFrom: st.blockFrom, payer: isPayer(req) });
    } catch (e) { res.json({ success: true, stage: "none" }); }
  });
  router.get("/", adminOnly, async (req, res) => {
    try { res.json({ success: true, ...(await B().schoolView(tenantOf(req))) }); } catch (e) { fail(res, e, "load Subscription & payments"); }
  });
  router.post("/pay", adminOnly, async (req, res) => {
    const b = req.body || {};
    try { res.json({ success: true, ...(await B().startPayment(tenantOf(req), { invoiceId: b.invoiceId, phone: b.phone, by: who(req), amount: b.payAmount, useWallet: !!b.useWallet })) }); } catch (e) { fail(res, e, "send the M-Pesa prompt"); }
  });
  router.post("/buy", adminOnly, async (req, res) => {
    const b = req.body || {};
    try { res.json({ success: true, ...(await B().buy(tenantOf(req), { kind: b.kind, quantity: b.quantity, amount: b.amount, bundle: b.bundle, phone: b.phone, by: who(req), payAmount: b.payAmount, useWallet: !!b.useWallet })) }); } catch (e) { fail(res, e, "send the M-Pesa prompt"); }
  });
  // update 71: the school's Doravo wallet (the same one the Marketplace uses)
  require("./wallet.hooks").mountWallet(router, { path: "/wallet", mw: [adminOnly], getStore: deps.wallet !== undefined ? async () => deps.wallet : async () => (B().walletOf ? B().walletOf() : null),
    ownerOf: async (req) => require("../utils/wallet/rules").owner("school", tenantOf(req)) });
  router.get("/payments/:id", adminOnly, async (req, res) => {
    try { res.json({ success: true, payment: await B().paymentStatus(tenantOf(req), req.params.id) }); } catch (e) { fail(res, e, "check the payment"); }
  });
  router.get("/invoices/:id/pdf", adminOnly, async (req, res) => {
    try {
      const invoicing = require("../services/invoicing.service");
      const { buildInvoicePdf, getIssuerProfile } = require("../utils/financeDocuments");
      const id = Number(req.params.id);
      const invoice = Number.isInteger(id) && id > 0 ? await invoicing.getInvoice(req.pool, id) : null;
      if (!invoice) return res.status(404).json({ success: false, message: "Invoice not found" });
      const pdf = await buildInvoicePdf(invoice, { issuer: getIssuerProfile(), paidWith: null });
      require("../controllers/financeInvoice.controller").sendPdf(res, pdf, `${invoice.invoice_number || `invoice-${invoice.id}`}.pdf`);
    } catch (e) { fail(res, e, "make the invoice PDF"); }
  });
  router.get("/receipts/:id/pdf", adminOnly, async (req, res) => {
    try {
      const invoicing = require("../services/invoicing.service");
      const C = require("../controllers/financeInvoice.controller");
      const id = Number(req.params.id);
      const receipt = Number.isInteger(id) && id > 0 ? await invoicing.getReceipt(req.pool, id) : null;
      if (!receipt) return res.status(404).json({ success: false, message: "Receipt not found" });
      C.sendPdf(res, await C.renderReceipt(req.pool, receipt), `${receipt.receipt_number || `receipt-${receipt.id}`}.pdf`);
    } catch (e) { fail(res, e, "make the receipt PDF"); }
  });
  return router;
}

/* PUBLIC: Safaricom calls this. The token in the URL is the proof (it names the school). */
function createBillingHooksRouter(deps = {}) {
  const B = () => deps.billing || require("../utils/billing/service").billing();
  const { CHANNEL } = require("../utils/billing/service");
  const { verifyHookToken } = require("../services/studentFees/util");
  const mpesa = () => deps.mpesa || require("../services/studentFees/providers/mpesa");
  const known = deps.hasTenant || ((t) => { const db = require("../config/db"); return db.listTenantKeys().includes(t); });
  const router = express.Router();
  router.use(express.json({ limit: "256kb" }));
  router.post("/stk/:tenant/:token", async (req, res) => {
    const tenant = String(req.params.tenant || "").toLowerCase();
    if (!verifyHookToken(tenant, CHANNEL, req.params.token) || !known(tenant)) return res.status(404).json({ message: "Not found" });
    try {
      const parsed = mpesa().parseStkCallback(req.body || {});
      if (!parsed) return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
      const r = await B().handleCallback(tenant, parsed);
      if (!r.ok) console.warn(`[billing-hook] ${tenant} ${parsed.checkoutRequestId}: ${r.reason}`);
      return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
    } catch (e) {
      console.error("[billing-hook] failed:", e.message);
      return res.status(500).json({ ResultCode: 1, ResultDesc: "Try again" });
    }
  });
  router.all("*", (req, res) => res.status(404).json({ message: "Not found" }));
  return router;
}

module.exports = createBillingRouter;
module.exports.createBillingHooksRouter = createBillingHooksRouter;
