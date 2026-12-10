/* =========================================================================
   SHARED SCHOOLS (update 57): what a new shared school starts with.

   A SHARED school is a real, permanent school made like a mini school (its own key, its own SQL schema
   mini_<key> and database user inside a host school's database), for small schools that do not need a
   database of their own. Finance picks every page it gets when making it: everything starts OFF.

   setup = {
     modules: { exams: { on: true, addons: ["exams_ai"] }, fees: { on: true }, ... }   every non-core module
     pagesOff: { admin: [page keys], student: [routes], teacher: [routes] }            pages switched off
   }
   It is written with the same storage Finance > Modules & plan and Page access use (tenant_modules,
   tenant_page_access), so Finance can change any of it later on those screens. Nothing here deletes data.
   A module switched off also hides its pages and stops its background work (utils/jobScope.js).
========================================================================= */
const { MODULE_DEFS } = require("../moduleRegistry");

const SWITCHABLE = Object.keys(MODULE_DEFS).filter((k) => !MODULE_DEFS[k].always);
const PORTALS = ["admin", "student", "teacher"];
const MAX_PAGES = 500;

/* -> { ok: true, value } | { ok: false, error } */
function cleanSetup(input) {
  const P = require("../tenantPageAccess");
  const T = require("../tenantModules");
  const src = input && typeof input === "object" ? input : {};
  const mods = src.modules && typeof src.modules === "object" ? src.modules : {};
  for (const k of Object.keys(mods)) if (!SWITCHABLE.includes(k)) return { ok: false, error: `Unknown module "${String(k).slice(0, 40)}".` };
  const modules = {};
  for (const k of SWITCHABLE) {
    const w = mods[k] && typeof mods[k] === "object" ? mods[k] : {};
    const on = w.on === true;
    const addons = on && Array.isArray(w.addons) ? [...new Set(w.addons.map(String))] : [];
    const def = MODULE_DEFS[k];
    if (!addons.every((a) => (def.addons || []).includes(a))) return { ok: false, error: `Unknown add-on for ${def.label}.` };
    const tier = Object.keys(def.tiers || { base: [] })[0];
    if (on && !T.expandFlags(k, { tier, addons })) return { ok: false, error: `Could not set ${def.label}.` };
    modules[k] = { on, addons };
  }
  const pagesOff = { admin: [], student: [], teacher: [] };
  const raw = src.pagesOff && typeof src.pagesOff === "object" ? src.pagesOff : {};
  let n = 0;
  for (const p of PORTALS) {
    const list = Array.isArray(raw[p]) ? [...new Set(raw[p].map(String))] : [];
    for (const key of list) {
      if (!P.isValidPageKey(p, key)) return { ok: false, error: `Unknown page "${key.slice(0, 60)}".` };
      if (P.isLocked(p, key)) continue; // landing pages always stay on
      pagesOff[p].push(key);
      if (++n > MAX_PAGES) return { ok: false, error: "Too many pages." };
    }
  }
  return { ok: true, value: { modules, pagesOff } };
}

/* Runs on the shared school's own connection. Safe to run again (rows are upserted). */
async function applySetup(pool, key, setup) {
  const T = require("../tenantModules");
  const P = require("../tenantPageAccess");
  await T.ensureTenantModulesSchema(pool);
  await P.ensureTenantPageAccessSchema(pool);
  for (const k of SWITCHABLE) {
    const w = (setup.modules || {})[k] || { on: false, addons: [] };
    const tier = Object.keys(MODULE_DEFS[k].tiers || { base: [] })[0];
    const flags = w.on ? T.expandFlags(k, { tier, addons: w.addons || [] }) || [] : [];
    await T.saveModule(pool, { moduleKey: k, enabled: !!w.on, flags, limits: {}, note: "Shared school: picked when it was made", actorId: null });
  }
  for (const p of PORTALS) {
    for (const pageKey of (setup.pagesOff || {})[p] || []) await P.setPageAccess(pool, { portal: p, pageKey, enabled: false, actorId: null });
  }
  T.invalidateModuleCache(key);
  P.invalidatePageAccessCache(key);
}

/* Short summary for the Finance card: "Examinations, Fees & Finance · 12 pages off". */
function summary(setup) {
  if (!setup) return null;
  const on = SWITCHABLE.filter((k) => setup.modules && setup.modules[k] && setup.modules[k].on).map((k) => MODULE_DEFS[k].label);
  const off = PORTALS.reduce((s, p) => s + (((setup.pagesOff || {})[p]) || []).length, 0);
  return { modules: on, pagesOff: off };
}

module.exports = { SWITCHABLE, cleanSetup, applySetup, summary };
