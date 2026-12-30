const express = require("express");
const router = express.Router();
const { protect } = require("../middleware/authMiddleware");
const { financeOnly } = require("../middleware/financeAuth");
const { getInstitutionType, setInstitutionType } = require("../controllers/financeInstitutionType.controller");
const {
  listInstitutions,
  getInstitutionWallet,
  listLedger,
  listPayments,
  listIssuances,
  listAuditLog,
  verifyPayment,
  issueCredits,
  reverseCredits,
} = require("../controllers/finance.controller");
const {
  createInvoice,
  listInvoices,
  downloadInvoicePdf,
  voidInvoice,
  listReceipts,
  downloadReceiptPdf,
  downloadPaymentReceipt,
} = require("../controllers/financeInvoice.controller");
const {
  getAiMarkingOverview,
  listAiMarkingLedger,
  listAiMarkingPricing,
  setAiMarkingPricing,
  topUpAiMarkingWallet,
  reverseAiMarkingEntry,
} = require("../controllers/aiMarkingFinance.controller");
const { getTrial, setTrial, clearTrial } = require("../controllers/financeTrial.controller");
const billingCtl = require("../controllers/financeBilling.controller"); // update 68: automatic billing
const { getModules, setModule, applyPlan, applyStandalone, setFeature } = require("../controllers/financeModules.controller");
const { getPages, setPages } = require("../controllers/financePageAccess.controller");
const analytics = require("../controllers/aiMarkingAnalytics.controller");
const { getLinkAudit } = require("../controllers/linkAuditFinance.controller"); // link clicks & logins audit (platform-wide, finance only)
const referralsCtl = require("../controllers/referralsFinance.controller"); // referral codes, events & rewards (finance only)
const sysSettingsCtl = require("../controllers/systemSettingsFinance.controller"); // Settings & keys filled in at the desk (no server env edits)
const healthCtl = require("../controllers/healthFinance.controller"); // tenant DB pings, stuck M-Pesa intents, settings change history
const { finance: aiFinanceLimit } = require("../middleware/aiMarkingRateLimit");

/* =========================================================================
   Every route below is protect + financeOnly — financeOnly is a
   strict role check with NO admin/module_admin bypass (see
   middleware/financeAuth.js). This is the one router in the app where
   that distinction actually matters: every other financeOnly-adjacent
   check elsewhere in the codebase (authorize("admin"), requirePage)
   deliberately lets admin/module_admin through everything, which is
   correct for ordinary tenant capabilities but must never apply to
   credit issuance.

   The finance ACCOUNT itself (username, password, authenticator secret)
   is defined in the server environment, not in a database — see
   utils/financeAccount.js. There are no enrollment/reset routes.
   Institution-data routes below are the ones that actually cross
   tenant boundaries — see finance.controller.js's header comment.
========================================================================= */

router.use(protect, financeOnly);

router.get("/institutions", listInstitutions);
router.get("/link-audit", getLinkAudit); // who opened/clicked the Doravo link, and who logged in (platform-wide)
router.get("/referrals/overview", referralsCtl.getOverview);
router.post("/referrals/codes", referralsCtl.createCode);
router.post("/referrals/codes/:id/toggle", referralsCtl.toggleCode);
router.post("/referrals/rewards/:id/approve", referralsCtl.approveReward);
router.post("/referrals/rewards/:id/reject", referralsCtl.rejectReward);
router.post("/referrals/rewards/:id/pay", referralsCtl.payReward);
router.get("/settings", sysSettingsCtl.getSettings); // Settings & keys: env values typed at the desk, per school or platform-wide
router.post("/settings", sysSettingsCtl.putSetting);
router.post("/settings/test", sysSettingsCtl.testGroup);
router.get("/health/overview", healthCtl.getOverview); // are tenants up, are M-Pesa prompts completing, who changed a key
router.post("/health/stk-retry", healthCtl.retryStk); // re-ask Safaricom about one stuck STK intent
router.get("/institutions/:tenantKey/wallet", getInstitutionWallet);
router.get("/institutions/:tenantKey/ledger", listLedger);
router.get("/institutions/:tenantKey/payments", listPayments);
router.get("/institutions/:tenantKey/issuances", listIssuances);
router.get("/institutions/:tenantKey/audit-log", listAuditLog);

router.get("/institutions/:tenantKey/invoices", listInvoices);
router.get("/institutions/:tenantKey/invoices/:invoiceId/pdf", downloadInvoicePdf);
router.get("/institutions/:tenantKey/receipts", listReceipts);
router.get("/institutions/:tenantKey/receipts/:receiptId/pdf", downloadReceiptPdf);
router.get("/institutions/:tenantKey/payments/:paymentId/receipt", downloadPaymentReceipt);

router.post("/institutions/:tenantKey/invoices", createInvoice);
router.post("/institutions/:tenantKey/invoices/:invoiceId/void", voidInvoice);
router.post("/institutions/:tenantKey/payments/verify", verifyPayment);
router.post("/institutions/:tenantKey/credits/issue", issueCredits);
router.post("/institutions/:tenantKey/credits/reverse", reverseCredits);

/* AI-assisted marking wallet & pricing — a SEPARATE credit system from the
   exam credits above (see controllers/aiMarkingFinance.controller.js). Same
   protect + financeOnly gate as everything in this router. */
router.get("/institutions/:tenantKey/ai-marking", getAiMarkingOverview);
router.get("/institutions/:tenantKey/ai-marking/ledger", listAiMarkingLedger);
// Phase 10 — AI marking analytics incl. provider cost and margin (finance only; read-only).
// Fixed path "/ai-marking/analytics" cannot collide with the ":tenantKey" routes.
router.get("/ai-marking/analytics", aiFinanceLimit, analytics.financePlatform);
router.get("/institutions/:tenantKey/ai-marking/analytics", aiFinanceLimit, analytics.financeInstitution);
router.get("/institutions/:tenantKey/ai-marking/pricing", listAiMarkingPricing);
router.post("/institutions/:tenantKey/ai-marking/pricing", setAiMarkingPricing);
router.post("/institutions/:tenantKey/ai-marking/topup", topUpAiMarkingWallet);
router.post("/institutions/:tenantKey/ai-marking/ledger/:ledgerId/reverse", reverseAiMarkingEntry);

/* update 68: automatic billing — plans, renewal invoices, reminders, staged lock, prices for in-app M-Pesa (utils/billing). */
router.get("/billing/prices", billingCtl.getPrices);
router.put("/billing/prices", billingCtl.setPrices);
router.get("/billing/overview", billingCtl.overview);
router.get("/institutions/:tenantKey/billing", billingCtl.getSchool);
router.put("/institutions/:tenantKey/billing", billingCtl.setSchool);
router.post("/institutions/:tenantKey/billing/invoice-now", billingCtl.invoiceNow);
router.post("/institutions/:tenantKey/billing/skip", billingCtl.skip);

/* Trial period — shows as a live countdown on the institution's own side. */
router.get("/institutions/:tenantKey/trial", getTrial);
router.post("/institutions/:tenantKey/trial", setTrial);
router.delete("/institutions/:tenantKey/trial", clearTrial);

/* Separately licensed modules (LMS ...) — see utils/tenantModules.js. */
router.get("/institutions/:tenantKey/modules", getModules);
router.put("/institutions/:tenantKey/modules/:moduleKey", setModule);
router.put("/institutions/:tenantKey/modules/:moduleKey/features/:featureKey", setFeature); // update 13: one feature of a module
router.put("/institutions/:tenantKey/plan", applyPlan); // M10: Basic / Standard / Premium
router.put("/institutions/:tenantKey/standalone", applyStandalone); // update 95: only the chosen module(s) + core basics

/* Institution type (TTC, Junior School, Senior School, TVET, TTI): report wording, layout, grading presets
   and rubric templates for that kind of institution — utils/institutionProfiles.js. */
router.get("/institutions/:tenantKey/institution-type", getInstitutionType);
router.put("/institutions/:tenantKey/institution-type", setInstitutionType);

/* Which pages each portal (admin / student / teacher) shows this institution (Finance switches them on/off) — utils/tenantPageAccess.js. */
router.get("/institutions/:tenantKey/pages", getPages);
router.put("/institutions/:tenantKey/pages", setPages);

/* Invoice & receipt details (issuer profile: logo, company, KRA PIN, M-Pesa,
   bank, signature, wording) — platform-wide, no :tenantKey. Edited from the
   Finance dashboard's "Invoice & receipt details" page and printed on every
   invoice / receipt PDF. protect + financeOnly already apply through the
   router.use() above, so no extra guards are passed here.
   See routes/financeIssuer.routes.js. */
require("./financeIssuer.routes")(router);

/* update 71: Doravo wallets (schools, Teacher Docs teachers, Live Classes learners) — balances, movements,
   money added or sent back by hand with the M-Pesa code, the smallest top up. See routes/wallet.hooks.js. */
router.use("/wallets", require("./wallet.hooks").createWalletDeskRouter());

/* update 72: send refunds and creator payouts with M-Pesa (B2C to a phone, B2B to a till or paybill).
   Finance presses "Send by M-Pesa" and types the Finance password again. See routes/sendMoney.js. */
router.use("/send-money", require("./sendMoney").createSendMoneyRouter());

/* update 96: Doravo's own SMS gateway and email for password-reset codes (Doravo's portals, and schools without their
   own settings), plus the log of every code sent. See routes/financeNotify.js. */
router.use("/notify-settings", require("./financeNotify").createFinanceNotifyRouter());


module.exports = router;
