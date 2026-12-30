const SS = require("../utils/systemSettings");
const mpesa = require("../services/studentFees/providers/mpesa");

/* =========================================================================
   SCHOOL SELF-SERVE — the school's own M-Pesa / Daraja keys, typed by the
   bursar (Fees > Banks & M-Pesa) instead of edited on the server.
   Storage is the shared encrypted store (utils/systemSettings.js) under
   this school's tenant key, so Finance's Settings & keys desk sees and can
   override exactly the same values. Secrets never leave the server: the
   desk shows set/source only and a blank secret keeps the saved one.
   Mounted in routes/studentFees.js behind requirePage("Fees"); writes also
   require a recent re-authentication (like other money actions).
========================================================================= */

async function resolvePool(req) {
  if (req.settingsPool) return req.settingsPool;
  return SS.homePool();
}
const tenantOf = (req) => SS.normTenant(req.tenant || req.user?.tenant || "default");
const who = (req) => String(req.user?.username || req.user?.name || "school admin").slice(0, 120);

async function listKeys(req) {
  const pool = await resolvePool(req);
  const tenant = tenantOf(req);
  const view = await SS.listForTenant(pool, tenant);
  const group = (view.groups || []).find((g) => g.id === "mpesa");
  return { success: true, tenant, masterReady: view.masterReady, masterName: view.masterName, fields: group ? group.fields : [] };
}

async function saveKey(req) {
  const pool = await resolvePool(req);
  const body = req.body || {};
  const key = String(body.key || "").trim().toUpperCase();
  const def = SS.DEFS.find((d) => d.key === key);
  if (!def || def.group !== "mpesa") {
    const e = new Error("This screen only holds the school's M-Pesa keys.");
    e.status = 400; throw e;
  }
  const out = await SS.saveSetting(pool, {
    tenant: tenantOf(req), key,
    value: body.value == null ? "" : String(body.value),
    clear: body.clear === true,
    by: who(req),
  }, req.settingsEnv || process.env);
  return {
    success: true, ...out,
    message: out.cleared ? `${key} cleared — the server environment value (if any) is used again.` : out.kept ? `${key} left unchanged.` : `${key} saved.`,
  };
}

async function testKeys(req) {
  const tenant = tenantOf(req);
  const pool = await resolvePool(req).catch(() => null);
  if (pool) await SS.warmTenant(pool, tenant).catch(() => {});
  if (!mpesa.isConfigured(tenant)) {
    return { success: false, message: "M-Pesa is not fully filled in yet (consumer key, secret, shortcode/passkey — and a till number when using a till)." };
  }
  try {
    const token = await mpesa.getToken(tenant);
    return { success: !!token, message: token ? `M-Pesa answered: the Daraja credentials work (environment: ${SS.resolveSync(tenant, "MPESA_ENV", "sandbox")}).` : "M-Pesa did not return a token." };
  } catch (e) {
    return { success: false, message: `M-Pesa refused the test: ${String(e.message || e).slice(0, 220)}` };
  }
}

module.exports = { listKeys, saveKey, testKeys, tenantOf };
