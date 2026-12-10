/* =========================================================================
   TENANT MODULES (ENTITLEMENTS)  — decision D-001

   One table per tenant database, `tenant_modules`, says which separately
   licensed modules (today: "lms") a school may use and which sellable
   feature flags inside them. Written ONLY by the finance endpoints
   (routes/finance.js, financeOnly — no admin bypass) and hidden from the
   admin raw-record editor (RECORD_TABLE_BLOCKLIST in server.js), exactly
   like tenant_license.

   Unlike trialGate (which fails OPEN), the module gate fails CLOSED: if
   the table cannot be read, the module is treated as NOT licensed.
   Disabling a module only blocks access; it never deletes data.
========================================================================= */
const sql = require("mssql");

/* Registry of known modules and their flags: utils/moduleRegistry.js (LMS mirrors lms.module.manifest.json). */
const { MODULE_DEFS } = require("./moduleRegistry");
const MODULES = Object.fromEntries(Object.entries(MODULE_DEFS).map(([k, d]) => [k, { tiers: d.tiers, addons: d.addons }]));

const isKnownModule = (key) => Object.prototype.hasOwnProperty.call(MODULES, key);
const allFlags = (key) => {
  const m = MODULES[key];
  return m ? [...new Set([...Object.values(m.tiers).flat(), ...m.addons])] : [];
};

/* Turns a request ({tier, addons[]} or {flags[]}) into a clean flag list, or null if invalid. */
function expandFlags(moduleKey, { tier, addons, flags } = {}) {
  const m = MODULES[moduleKey];
  if (!m) return null;
  const valid = new Set(allFlags(moduleKey));
  if (Array.isArray(flags)) {
    const clean = [...new Set(flags.map(String))];
    return clean.every((f) => valid.has(f)) ? clean : null;
  }
  if (tier === undefined && Object.keys(m.tiers).length === 1) tier = Object.keys(m.tiers)[0]; // single-tier modules
  if (!m.tiers[tier]) return null;
  const extra = Array.isArray(addons) ? addons.map(String) : [];
  if (!extra.every((f) => m.addons.includes(f))) return null;
  return [...new Set([...m.tiers[tier], ...extra])];
}

async function ensureTenantModulesSchema(pool) {
  try {
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='tenant_modules' AND xtype='U')
      CREATE TABLE tenant_modules (
        module_key NVARCHAR(50) NOT NULL PRIMARY KEY,
        enabled BIT NOT NULL DEFAULT 0,
        flags_json NVARCHAR(MAX) NULL,
        limits_json NVARCHAR(MAX) NULL,
        note NVARCHAR(300) NULL,
        set_by INT NULL,
        updatedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
      )
    `);
  } catch (err) {
    console.error("⚠️  tenant_modules schema failed:", err.message);
  }
}

const safeJson = (txt, fallback) => { try { const v = JSON.parse(txt); return v ?? fallback; } catch { return fallback; } };

/* Pure: a stored row -> what the gate and the UI need. */
function toStatus(row) {
  if (!row) return { enabled: false, flags: [], limits: {}, note: null, updatedAt: null };
  const flags = safeJson(row.flags_json, []);
  const limits = safeJson(row.limits_json, {});
  return {
    enabled: !!row.enabled,
    flags: Array.isArray(flags) ? flags : [],
    limits: limits && typeof limits === "object" && !Array.isArray(limits) ? limits : {},
    note: row.note || null,
    updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
  };
}

/* ---- per-tenant cache (never shared across tenants: key = tenantKey) ---- */
const CACHE_MS = 30000;
const cache = new Map(); // tenantKey -> { at, rows: { moduleKey: status } }

async function loadAll(pool, tenantKey, now = Date.now()) {
  const hit = cache.get(tenantKey);
  if (hit && now - hit.at < CACHE_MS) return hit.rows;
  const r = await pool.request().query(`SELECT module_key, enabled, flags_json, limits_json, note, updatedAt FROM tenant_modules`);
  const rows = {};
  for (const row of r.recordset || []) rows[row.module_key] = toStatus(row);
  cache.set(tenantKey, { at: now, rows });
  return rows;
}
const invalidateModuleCache = (tenantKey) => {
  if (tenantKey) cache.delete(tenantKey); else cache.clear();
  try { require("./jobScope").changed(tenantKey); } catch { /* jobs not started */ } // update 57: jobs re-read it
};

/* Pure: a module's status once the registry defaults are applied (see utils/moduleRegistry.js).
   core: always on. defaultOn modules: no row (or an unreadable table) = ON with every flag (M5).
   LMS (defaultOn false): no row / read error = not licensed (fails CLOSED, unchanged). */
function withDefaults(moduleKey, status) {
  const def = MODULE_DEFS[moduleKey];
  if (!def) return status || toStatus(null);
  if (def.always) return { ...(status || toStatus(null)), enabled: true, isDefault: !status };
  if (status) return { ...status, isDefault: false };
  if (def.defaultOn) return { ...toStatus(null), enabled: true, flags: allFlags(moduleKey), isDefault: true };
  return { ...toStatus(null), isDefault: true };
}

async function getModuleStatus(pool, tenantKey, moduleKey) {
  try {
    const rows = await loadAll(pool, tenantKey || "default");
    return withDefaults(moduleKey, rows[moduleKey]);
  } catch (err) {
    console.error(`MODULE GATE READ ERROR (${moduleKey}):`, err.message);
    return withDefaults(moduleKey, null);
  }
}
/* Every known module with defaults applied (plus any stored row for an unknown key, untouched). */
async function listModules(pool, tenantKey) {
  let rows = {};
  try { rows = await loadAll(pool, tenantKey || "default"); } catch { rows = {}; }
  const out = { ...rows };
  for (const key of Object.keys(MODULES)) out[key] = withDefaults(key, rows[key]);
  return out;
}

const isAllowed = (status, flag) => !!status.enabled && (!flag || status.flags.includes(flag));

/* Express middleware. Mount AFTER `protect` so req.user / req.pool / req.tenant exist.
   requireModule("lms")                 -> module licensed
   requireModule("lms", "lms_quizzes")  -> module licensed AND that feature flag sold */
function requireModule(moduleKey, flag = null) {
  return async (req, res, next) => {
    if (!req.user) return res.status(401).json({ success: false, message: "Not authenticated" });
    if (!req.pool) return res.status(500).json({ success: false, message: "Database not available" });
    const status = await getModuleStatus(req.pool, req.tenant || req.user.tenant, moduleKey);
    if (!isAllowed(status, flag)) {
      return res.status(403).json({
        success: false,
        code: "MODULE_NOT_LICENSED",
        module: moduleKey,
        flag,
        message: "This feature is not included in your institution's licence. Please contact Doravo to enable it.",
      });
    }
    next();
  };
}

/* For background jobs: throws-free check by pool. */
async function isModuleActive(pool, tenantKey, moduleKey, flag = null) {
  return isAllowed(await getModuleStatus(pool, tenantKey, moduleKey), flag);
}

async function saveModule(pool, { moduleKey, enabled, flags, limits, note, actorId }) {
  await pool.request()
    .input("k", sql.NVarChar(50), moduleKey)
    .input("en", sql.Bit, enabled ? 1 : 0)
    .input("fl", sql.NVarChar(sql.MAX), JSON.stringify(flags || []))
    .input("li", sql.NVarChar(sql.MAX), JSON.stringify(limits || {}))
    .input("note", sql.NVarChar(300), note || null)
    .input("by", sql.Int, actorId || null)
    .query(`
      MERGE tenant_modules AS t USING (SELECT @k AS module_key) AS s ON t.module_key = s.module_key
      WHEN MATCHED THEN UPDATE SET enabled=@en, flags_json=@fl, limits_json=@li, note=@note, set_by=@by, updatedAt=SYSUTCDATETIME()
      WHEN NOT MATCHED THEN INSERT (module_key, enabled, flags_json, limits_json, note, set_by) VALUES (@k, @en, @fl, @li, @note, @by);
    `);
}

module.exports = {
  MODULES, isKnownModule, allFlags, expandFlags, ensureTenantModulesSchema, toStatus, withDefaults,
  getModuleStatus, listModules, isAllowed, requireModule, isModuleActive, invalidateModuleCache, saveModule,
};
