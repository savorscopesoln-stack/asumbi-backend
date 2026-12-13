const db = require("../config/db");
const financeController = require("./finance.controller");
const { logFinanceAudit } = require("../utils/financeAuditLog");
const M = require("../utils/tenantModules");
const { MODULE_DEFS, PLANS, findFeature, featurePages, featureStates } = require("../utils/moduleRegistry");
const P = require("../utils/tenantPageAccess");
const { smsUsage, cleanQuota } = require("../utils/smsQuota");

/* What the Finance "Modules & plan" panel needs to draw itself (labels come from utils/moduleRegistry.js). */
const registryForUi = () => Object.fromEntries(Object.entries(M.MODULES).map(([k, v]) => [k, {
  tiers: Object.keys(v.tiers), addons: v.addons,
  label: MODULE_DEFS[k].label, desc: MODULE_DEFS[k].desc, always: !!MODULE_DEFS[k].always,
  defaultOn: !!MODULE_DEFS[k].defaultOn, addonLabels: MODULE_DEFS[k].addonLabels || {},
  // update 13: the features inside the module that can be switched off one by one
  features: (MODULE_DEFS[k].features || []).map((f) => ({ key: f.key, label: f.label, desc: f.desc, offNote: f.offNote || null,
    pages: featurePages(f), blocksApi: !!(f.api && f.api.length) })),
}]));

/* Feature states for one school: { moduleKey: { featureKey: "on"|"off"|"partly" } } (from Finance's page switches). */
async function readFeatureStates(pool, tenantKey) {
  await P.ensureTenantPageAccessSchema(pool);
  P.invalidatePageAccessCache(tenantKey);
  return featureStates(await P.getDisabledPages(pool, tenantKey));
}
const plansForUi = () => Object.fromEntries(Object.entries(PLANS).map(([k, p]) => [k, { label: p.label, desc: p.desc, modules: Object.keys(p.modules), smsMonthlyQuota: p.smsMonthlyQuota }]));

/* The core row carries the plan name and the SMS allowance. Any single-module change makes the plan "custom". */
async function readCoreLimits(pool, tenantKey) {
  M.invalidateModuleCache(tenantKey); // always read the stored row, never a 30-second-old copy
  const all = await M.listModules(pool, tenantKey);
  return (all.core && all.core.limits) || {};
}
async function saveCore(pool, limits, actorId) {
  const clean = { plan: limits.plan || null, smsMonthlyQuota: cleanQuota(limits.smsMonthlyQuota) };
  await M.saveModule(pool, { moduleKey: "core", enabled: true, flags: [], limits: clean, note: null, actorId });
  return clean;
}

/* update 95 — STAND-ALONE. Pure: the licence rows for a school that buys only some modules (often just one, e.g.
   ID cards or the Library). Core (students, staff, settings) is always on; the chosen modules get their top tier with
   every add-on; every other module is switched off, so the menus show nothing else. Returns null for an unknown or
   empty choice. */
function standaloneRows(chosen) {
  const want = [...new Set((Array.isArray(chosen) ? chosen : []).map(String))];
  if (!want.length || !want.every((k) => MODULE_DEFS[k] && !MODULE_DEFS[k].always && M.MODULES[k])) return null;
  const rows = [];
  for (const key of Object.keys(M.MODULES)) {
    if (MODULE_DEFS[key].always) continue;
    if (!want.includes(key)) { rows.push({ moduleKey: key, enabled: false, flags: [] }); continue; }
    const tiers = Object.keys(M.MODULES[key].tiers);
    const flags = M.expandFlags(key, { tier: tiers[tiers.length - 1], addons: M.MODULES[key].addons || [] });
    if (flags === null) return null;
    rows.push({ moduleKey: key, enabled: true, flags });
  }
  return rows;
}

/* FINANCE — MODULE LICENCES. Same shape as financeTrial.controller.js: the
   institution comes from :tenantKey, its own pool is opened directly, routes are
   protect + financeOnly. */
const fail = (res, err, fallback) =>
  res.status(err.statusCode || 500).json({ success: false, message: err.statusCode ? err.message : fallback });

/* Handlers are built from their dependencies so tests can pass a mock database without touching the
   module cache (tinytest runs every test at once). The exported handlers use the real ones. */
function createHandlers({ getPool, assertValidTenant }) {
  const getModules = async (req, res) => {
    try {
      const { tenantKey } = req.params;
      assertValidTenant(tenantKey);
      const pool = await getPool(tenantKey);
      await M.ensureTenantModulesSchema(pool);
      M.invalidateModuleCache(tenantKey);
      res.json({ success: true, tenantKey, modules: await M.listModules(pool, tenantKey),
        registry: registryForUi(), plans: plansForUi(), sms: await smsUsage(pool), features: await readFeatureStates(pool, tenantKey) });
    } catch (err) { fail(res, err, "Server error loading modules"); }
  };

  /* body: { enabled: boolean, tier?: "base"|"standard", addons?: string[], flags?: string[], limits?: object, note? } */
  const setModule = async (req, res) => {
    try {
      const { tenantKey, moduleKey } = req.params;
      assertValidTenant(tenantKey);
      if (!M.isKnownModule(moduleKey)) return res.status(404).json({ success: false, message: "Unknown module" });
      if (moduleKey === "core") {
        // Core is always on; only its SMS allowance can be changed here (M9).
        const pool = await getPool(tenantKey);
        await M.ensureTenantModulesSchema(pool);
        const cur = await readCoreLimits(pool, tenantKey);
        const raw = req.body?.limits?.smsMonthlyQuota;
        if (raw !== null && raw !== "" && raw !== undefined && cleanQuota(raw) === null) return res.status(400).json({ success: false, message: "The SMS allowance must be a whole number above 0, or empty for no limit." });
        const limits = await saveCore(pool, { ...cur, smsMonthlyQuota: raw }, Number(req.user?.id) || null);
        await logFinanceAudit(pool, { action: "sms_quota_set", actorId: Number(req.user?.id) || null, actorRole: "finance", details: { limits } });
        M.invalidateModuleCache(tenantKey);
        return res.json({ success: true, tenantKey, modules: await M.listModules(pool, tenantKey), sms: await smsUsage(pool) });
      }
      const enabled = req.body?.enabled === true;
      let flags = [];
      if (enabled) {
        flags = M.expandFlags(moduleKey, req.body || {});
        if (!flags) return res.status(400).json({ success: false, message: "Invalid tier, addons or flags" });
      } else if (Array.isArray(req.body?.flags) || req.body?.tier) {
        flags = M.expandFlags(moduleKey, req.body) || []; // keep what was sold while switched off
      }
      const limits = req.body?.limits && typeof req.body.limits === "object" && !Array.isArray(req.body.limits) ? req.body.limits : {};
      const note = String(req.body?.note || "").trim().slice(0, 300) || null;
      const pool = await getPool(tenantKey);
      await M.ensureTenantModulesSchema(pool);
      await M.saveModule(pool, { moduleKey, enabled, flags, limits, note, actorId: Number(req.user?.id) || null });
      const core = await readCoreLimits(pool, tenantKey);
      if (core.plan && core.plan !== "custom") await saveCore(pool, { ...core, plan: "custom" }, Number(req.user?.id) || null);
      await logFinanceAudit(pool, {
        action: enabled ? "module_enabled" : "module_disabled",
        actorId: Number(req.user?.id) || null, actorRole: "finance",
        details: { moduleKey, flags, limits, note },
      });
      M.invalidateModuleCache(tenantKey);
      res.json({ success: true, tenantKey, modules: await M.listModules(pool, tenantKey) });
    } catch (err) {
      console.error("FINANCE SET MODULE ERROR:", err);
      fail(res, err, "Server error saving module");
    }
  };

  /* body: { plan: "basic"|"standard"|"premium", smsMonthlyQuota?: number|null (default: the plan's) }
     Writes every module row in one go (M10). Modules outside the plan are switched OFF (data is kept). */
  const applyPlan = async (req, res) => {
    try {
      const { tenantKey } = req.params;
      assertValidTenant(tenantKey);
      const planKey = String(req.body?.plan || "");
      const plan = PLANS[planKey];
      if (!plan) return res.status(400).json({ success: false, message: "Unknown plan" });
      const rawQuota = req.body && Object.prototype.hasOwnProperty.call(req.body, "smsMonthlyQuota") ? req.body.smsMonthlyQuota : plan.smsMonthlyQuota;
      if (rawQuota !== null && rawQuota !== "" && cleanQuota(rawQuota) === null) return res.status(400).json({ success: false, message: "The SMS allowance must be a whole number above 0, or empty for no limit." });
      const rows = [];
      for (const key of Object.keys(M.MODULES)) {
        if (MODULE_DEFS[key].always) continue;
        const want = plan.modules[key];
        const flags = want ? M.expandFlags(key, { tier: want.tier, addons: want.addons || [] }) : [];
        if (flags === null) return res.status(500).json({ success: false, message: `Plan ${planKey} is misconfigured for ${key}` });
        rows.push({ moduleKey: key, enabled: !!want, flags });
      }
      const actorId = Number(req.user?.id) || null;
      const pool = await getPool(tenantKey);
      await M.ensureTenantModulesSchema(pool);
      for (const r of rows) await M.saveModule(pool, { ...r, limits: {}, note: `Plan: ${plan.label}`, actorId });
      const core = await saveCore(pool, { plan: planKey, smsMonthlyQuota: rawQuota }, actorId);
      await logFinanceAudit(pool, { action: "plan_applied", actorId, actorRole: "finance", details: { plan: planKey, smsMonthlyQuota: core.smsMonthlyQuota, modules: rows } });
      M.invalidateModuleCache(tenantKey);
      res.json({ success: true, tenantKey, plan: planKey, modules: await M.listModules(pool, tenantKey), sms: await smsUsage(pool) });
    } catch (err) {
      console.error("FINANCE APPLY PLAN ERROR:", err);
      fail(res, err, "Server error applying the plan");
    }
  };

  /* update 95 — stand-alone: body { modules: ["idcards", ...], smsMonthlyQuota? }. Like applyPlan, but only the
     chosen modules are on. The plan is saved as "standalone" (the SMS allowance stays as it was unless sent). */
  const applyStandalone = async (req, res) => {
    try {
      const { tenantKey } = req.params;
      assertValidTenant(tenantKey);
      const rows = standaloneRows(req.body?.modules);
      if (!rows) return res.status(400).json({ success: false, message: "Pick at least one module to sell on its own." });
      const pool = await getPool(tenantKey);
      await M.ensureTenantModulesSchema(pool);
      const hasQuota = req.body && Object.prototype.hasOwnProperty.call(req.body, "smsMonthlyQuota");
      const rawQuota = hasQuota ? req.body.smsMonthlyQuota : (await readCoreLimits(pool, tenantKey)).smsMonthlyQuota;
      if (hasQuota && rawQuota !== null && rawQuota !== "" && cleanQuota(rawQuota) === null) return res.status(400).json({ success: false, message: "The SMS allowance must be a whole number above 0, or empty for no limit." });
      const actorId = Number(req.user?.id) || null;
      const names = rows.filter((r) => r.enabled).map((r) => MODULE_DEFS[r.moduleKey].label).join(", ");
      for (const r of rows) await M.saveModule(pool, { ...r, limits: {}, note: `Stand-alone: ${names}`.slice(0, 300), actorId });
      const core = await saveCore(pool, { plan: "standalone", smsMonthlyQuota: rawQuota }, actorId);
      await logFinanceAudit(pool, { action: "standalone_applied", actorId, actorRole: "finance", details: { modules: rows.filter((r) => r.enabled).map((r) => r.moduleKey), smsMonthlyQuota: core.smsMonthlyQuota } });
      M.invalidateModuleCache(tenantKey);
      res.json({ success: true, tenantKey, plan: "standalone", modules: await M.listModules(pool, tenantKey), sms: await smsUsage(pool) });
    } catch (err) {
      console.error("FINANCE STANDALONE ERROR:", err);
      fail(res, err, "Server error applying the stand-alone licence");
    }
  };

  /* update 13 — one feature of a module on or off for this school. body: { enabled: boolean }
     Writes every page of the feature to tenant_page_access (the same switches as Finance -> Page access), so
     menus, links, Portal pages and the feature's own API (middleware/featureGate.js) all follow. Data is kept. */
  const setFeature = async (req, res) => {
    try {
      const { tenantKey, moduleKey, featureKey } = req.params;
      assertValidTenant(tenantKey);
      const feature = findFeature(moduleKey, featureKey);
      if (!feature) return res.status(404).json({ success: false, message: "Unknown feature" });
      if (typeof req.body?.enabled !== "boolean") return res.status(400).json({ success: false, message: "Send enabled: true or false" });
      const enabled = req.body.enabled;
      const pages = featurePages(feature).filter((pg) => !(enabled === false && P.isLocked(pg.portal, pg.key)));
      const pool = await getPool(tenantKey);
      await P.ensureTenantPageAccessSchema(pool);
      const actorId = Number(req.user?.id) || null;
      for (const pg of pages) await P.setPageAccess(pool, { portal: pg.portal, pageKey: pg.key, enabled, actorId });
      await logFinanceAudit(pool, {
        action: enabled ? "feature_enabled" : "feature_disabled", actorId, actorRole: "finance",
        details: { moduleKey, featureKey, pages: pages.map((pg) => `${pg.portal}:${pg.key}`) },
      });
      P.invalidatePageAccessCache(tenantKey);
      res.json({ success: true, tenantKey, features: await readFeatureStates(pool, tenantKey) });
    } catch (err) {
      console.error("FINANCE SET FEATURE ERROR:", err);
      fail(res, err, "Server error saving the feature");
    }
  };

  return { getModules, setModule, applyPlan, applyStandalone, setFeature };
}

const handlers = createHandlers({
  getPool: (...a) => db.getPool(...a),
  assertValidTenant: (...a) => financeController.assertValidTenant(...a),
});
module.exports = { ...handlers, createHandlers, standaloneRows };
