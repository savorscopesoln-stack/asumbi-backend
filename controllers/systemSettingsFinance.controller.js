const SS = require("../utils/systemSettings");

/* =========================================================================
   FINANCE DESK — SETTINGS & KEYS
   Mounted in routes/finance.js (protect + financeOnly already apply).
   One place to fill in what used to be server environment variables:
   a school's M-Pesa paybill/till + Daraja secrets, LiveKit, AI marking,
   referral reward amounts and the public site address. Values are stored
   encrypted in the Finance home database (utils/systemSettings.js) and
   override the environment immediately; blank secret = keep the saved one.
========================================================================= */

async function resolvePool(req) {
  if (req.settingsPool) return req.settingsPool;
  return SS.homePool();
}
const who = (req) => String(req.user?.username || req.user?.name || req.user?.id || "finance").slice(0, 120);
const fail = (res, err, fb) => {
  const status = err.status || 500;
  if (status >= 500) console.error("[settings] failed:", err.message);
  return res.status(status).json({ success: false, message: status >= 500 ? fb : err.message });
};

async function getSettings(req, res) {
  try {
    const pool = await resolvePool(req);
    const tenant = SS.normTenant(req.query.tenant || "default");
    const [view, tenants] = await Promise.all([
      SS.listForTenant(pool, tenant),
      SS.tenantsWithSettings(pool),
    ]);
    const envTenants = new Set();
    for (const k of Object.keys(process.env)) {
      const m = k.match(/^MPESA_[A-Z]+_(.+)$/);
      if (m) envTenants.add(m[1].toLowerCase());
    }
    return res.json({
      success: true,
      ...view,
      tenantsWithSettings: [...new Set(["default", ...tenants, ...envTenants])].sort(),
    });
  } catch (err) { return fail(res, err, "Could not load the settings"); }
}

async function putSetting(req, res) {
  try {
    const pool = await resolvePool(req);
    const body = req.body || {};
    const tenant = SS.normTenant(body.tenant || "default");
    const key = String(body.key || "").trim().toUpperCase();
    const out = await SS.saveSetting(pool, {
      tenant, key,
      value: body.value == null ? "" : String(body.value),
      clear: body.clear === true,
      by: who(req),
    });
    return res.json({ success: true, ...out, message: out.cleared ? `${key} cleared — the server environment value (if any) is used again.` : out.kept ? `${key} left unchanged.` : `${key} saved.` });
  } catch (err) { return fail(res, err, "Could not save the setting"); }
}

/* Prove a group's credentials work, using the effective (saved-or-env) values. */
async function testGroup(req, res) {
  try {
    const pool = await resolvePool(req);
    const body = req.body || {};
    const tenant = SS.normTenant(body.tenant || "default");
    const group = String(body.group || "").trim().toLowerCase();
    await SS.warmTenantIfStale(tenant, 0);
    if (group === "mpesa") {
      const mpesa = require("../services/studentFees/providers/mpesa");
      await SS.warmTenant(pool, tenant).catch(() => {});
      if (!mpesa.isConfigured(tenant)) {
        return res.json({ success: false, message: `M-Pesa is not fully filled in for ${tenant} yet (consumer key, secret, shortcode/passkey${SS.resolveSync(tenant, "MPESA_TYPE", "paybill") === "till" ? " or till" : ""}).` });
      }
      const token = await mpesa.getToken(tenant);
      return res.json({ success: !!token, message: token ? `M-Pesa answered: the Daraja credentials work (environment: ${SS.resolveSync(tenant, "MPESA_ENV", "sandbox")}).` : "M-Pesa did not return a token." });
    }
    if (group === "livekit") {
      const lk = require("../utils/live/livekit");
      const cfg = lk.config(SS.mergedEnv());
      if (!cfg.configured) return res.json({ success: false, message: "LiveKit is not filled in yet (URL, API key and API secret are all needed)." });
      const rooms = await lk.roomService("ListRooms", {});
      return res.json({ success: true, message: `LiveKit answered: ${cfg.url} is reachable (${(rooms.rooms || []).length} room(s) right now).` });
    }
    if (group === "ai") {
      const cfg = require("../services/aiMarkingEngine.config").resolveConfig(SS.mergedEnv());
      const ready = !!cfg.provider && (cfg.provider === "mock" || !!cfg.apiKey);
      return res.json({
        success: ready,
        message: ready
          ? `AI marking is set up (${cfg.provider}${cfg.model ? `, model ${cfg.model}` : ""}).`
          : "AI marking needs a provider and its API key first.",
      });
    }
    return res.status(400).json({ success: false, message: "Unknown group to test." });
  } catch (err) {
    const msg = err.status === 503 ? err.message : `The test failed: ${String(err.message || err).slice(0, 220)}`;
    return res.json({ success: false, message: msg });
  }
}

module.exports = { getSettings, putSetting, testGroup };
