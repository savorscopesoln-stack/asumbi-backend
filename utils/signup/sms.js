/* =========================================================================
   Doravo's own SMS (update 62): demo school requests and decisions. Uses Doravo's Africa's Talking account
   from the server settings, never a school's notification settings (a school must not pay for Doravo's SMS):
     DORAVO_SMS_USERNAME   Africa's Talking username ("sandbox" for tests)
     DORAVO_SMS_API_KEY    its API key
     DORAVO_SMS_SENDER     optional sender ID (e.g. DORAVO)
     DORAVO_SMS_SANDBOX=1  use the sandbox
   Without them nothing is sent: the Finance desk still shows every request, and the result says why.
   send(to, message) never throws: -> { ok, reason }.
========================================================================= */
function platformSms(env = process.env, deps = {}) {
  const cfg = {
    atUsername: String(env.DORAVO_SMS_USERNAME || "").trim(),
    atApiKey: String(env.DORAVO_SMS_API_KEY || "").trim(),
    atSenderId: String(env.DORAVO_SMS_SENDER || "").trim() || undefined,
    atSandbox: /^(1|true|yes)$/i.test(String(env.DORAVO_SMS_SANDBOX || "")),
  };
  const configured = !!(cfg.atUsername && cfg.atApiKey);
  async function send(to, message) {
    try {
      const NC = deps.channels || require("../../services/notificationChannels");
      const phone = NC.normalizePhone(to);
      if (!phone) return { ok: false, reason: "no phone number" };
      if (!configured) return { ok: false, skipped: true, reason: "Doravo SMS is not set up (DORAVO_SMS_USERNAME / DORAVO_SMS_API_KEY)" };
      const r = await NC.atSendRaw({ to: phone, message: String(message).slice(0, 459), cfg });
      return r && r.ok ? { ok: true } : { ok: false, reason: (r && r.reason) || "not sent" };
    } catch (e) { return { ok: false, reason: e.message }; }
  }
  return { configured, send };
}

module.exports = { platformSms };
