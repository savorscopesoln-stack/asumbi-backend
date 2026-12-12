/* =========================================================================
   FINANCE — AUTOMATIC BILLING (update 68, utils/billing)
   Same shape as financeTrial.controller.js: the school comes from :tenantKey and its own pool is opened
   directly. Routes are protect + financeOnly (routes/finance.js).
     GET  /billing/prices                         the price list for every school (exam credits, AI top-up, SMS bundles, terms, default plan)
     PUT  /billing/prices
     GET  /billing/overview                       every school with a plan: stage, due date, amount
     GET  /institutions/:tenantKey/billing        one school's plan, learners, stage, recent invoices / payments / events
     PUT  /institutions/:tenantKey/billing        save the plan (5 kinds; per learner per year is the default)
     POST /institutions/:tenantKey/billing/invoice-now   make the renewal invoice now
     POST /institutions/:tenantKey/billing/skip   do not charge the period that is due (reason required)
========================================================================= */
const { assertValidTenant } = require("./finance.controller");
const { logFinanceAudit } = require("../utils/financeAuditLog");
const P = require("../utils/billing/plans");

function createHandlers(deps = {}) {
  const B = () => deps.billing || require("../utils/billing/service").billing();
  const check = deps.assertValidTenant || assertValidTenant;
  const getPool = deps.getPool || ((t) => require("../config/db").getPool(t));
  const audit = deps.audit || (async (tenantKey, req, action, details) => {
    try { await logFinanceAudit(await getPool(tenantKey), { action, actorId: req.user?.id || null, actorRole: req.user?.role, details }); } catch { /* best effort */ }
  });
  const by = (req) => req.user?.username || "finance";
  const fail = (res, e, what) => {
    const status = e.status || e.statusCode;
    if (status) return res.status(status).json({ success: false, message: e.message });
    console.error(`FINANCE BILLING ${what}:`, e.message);
    return res.status(500).json({ success: false, message: `Server error: could not ${what}` });
  };
  const meta = { planTypes: P.PLAN_KEYS.map((k) => ({ key: k, ...P.PLAN_TYPES[k] })), defaults: P.DEFAULTS };

  return {
    getPrices: async (req, res) => {
      try { res.json({ success: true, prices: await B().prices(), ...meta }); } catch (e) { fail(res, e, "load the price list"); }
    },
    setPrices: async (req, res) => {
      try { res.json({ success: true, prices: await B().savePrices(req.body || {}, by(req)), ...meta }); } catch (e) { fail(res, e, "save the price list"); }
    },
    overview: async (req, res) => {
      try { res.json({ success: true, schools: await B().overview() }); } catch (e) { fail(res, e, "load the overview"); }
    },
    getSchool: async (req, res) => {
      try {
        const { tenantKey } = req.params; check(tenantKey);
        res.json({ success: true, tenantKey, ...(await B().getSchool(tenantKey)), ...meta });
      } catch (e) { fail(res, e, "load the billing plan"); }
    },
    setSchool: async (req, res) => {
      try {
        const { tenantKey } = req.params; check(tenantKey);
        const out = await B().saveSchool(tenantKey, req.body || {}, by(req));
        await audit(tenantKey, req, "billing_plan_set", { ...out.settings, updatedAt: undefined });
        res.json({ success: true, tenantKey, ...out, ...meta });
      } catch (e) { fail(res, e, "save the billing plan"); }
    },
    invoiceNow: async (req, res) => {
      try {
        const { tenantKey } = req.params; check(tenantKey);
        const out = await B().invoiceNow(tenantKey, by(req));
        await audit(tenantKey, req, "billing_invoice_now", { nextDue: out.settings.nextDue });
        res.json({ success: true, tenantKey, ...out, ...meta });
      } catch (e) { fail(res, e, "make the invoice"); }
    },
    skip: async (req, res) => {
      try {
        const { tenantKey } = req.params; check(tenantKey);
        const reason = String((req.body || {}).reason || "").trim().slice(0, 250);
        const out = await B().skipPeriod(tenantKey, reason, by(req));
        await audit(tenantKey, req, "billing_period_skipped", { reason, nextDue: out.settings.nextDue });
        res.json({ success: true, tenantKey, ...out, ...meta });
      } catch (e) { fail(res, e, "skip the period"); }
    },
  };
}

module.exports = { createHandlers, ...createHandlers() };
