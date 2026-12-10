/* =========================================================================
   Finance approves a feature request (update 58): switch the module on (with the add-on asked for) and
   every page of it Finance had switched off, or just the one page asked for. Same tables as Finance >
   Modules and Finance > Page access (tenant_modules, tenant_page_access) in the school's own database.
========================================================================= */
const T = require("../tenantModules");
const PA = require("../tenantPageAccess");
const { MODULE_DEFS, moduleForPage } = require("../moduleRegistry");

async function enableFeature(pool, tenant, item = {}) {
  await T.ensureTenantModulesSchema(pool);
  await PA.ensureTenantPageAccessSchema(pool);
  const done = { module: null, pages: [] };
  const mod = item.module && MODULE_DEFS[item.module] && !MODULE_DEFS[item.module].always ? item.module : null;
  if (mod) {
    const cur = await T.getModuleStatus(pool, tenant, mod);
    let flags = cur.enabled ? [...cur.flags] : [];
    if (!flags.length) flags = T.expandFlags(mod, { tier: Object.keys(MODULE_DEFS[mod].tiers || { base: [] })[0], addons: [] }) || [];
    if (item.flag && T.allFlags(mod).includes(item.flag) && !flags.includes(item.flag)) flags.push(item.flag);
    await T.saveModule(pool, { moduleKey: mod, enabled: true, flags, limits: cur.limits || {}, note: "Switched on from a school's feature request", actorId: null });
    done.module = mod;
    PA.invalidatePageAccessCache(tenant); // read the list fresh
    const off = await PA.getDisabledPages(pool, tenant);
    for (const portal of Object.keys(off)) {
      for (const pageKey of off[portal]) {
        if (moduleForPage(portal, pageKey) === mod) { await PA.setPageAccess(pool, { portal, pageKey, enabled: true, actorId: null }); done.pages.push(`${portal}:${pageKey}`); }
      }
    }
  }
  if (item.portal && item.page && PA.isValidPageKey && PA.isValidPageKey(item.portal, item.page)) {
    await PA.setPageAccess(pool, { portal: item.portal, pageKey: item.page, enabled: true, actorId: null });
    if (!done.pages.includes(`${item.portal}:${item.page}`)) done.pages.push(`${item.portal}:${item.page}`);
  }
  T.invalidateModuleCache(tenant);
  PA.invalidatePageAccessCache(tenant);
  try { require("../responseCache").invalidateTenant(tenant); } catch { /* not loaded */ }
  return done;
}

module.exports = { enableFeature };
