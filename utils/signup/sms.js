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
  async function settingsConfig() {
    const settings = (await deps.getSettings()) || {};
    const on = !(deps.category === "demo" && settings.demoSmsOn === false) && !(deps.category === "billing" && settings.billingSmsOn === false);
    // In automatic mode preserve the original signup/billing account; an explicit selection
    // opts these flows into the shared Finance source.
    const effective = !settings.smsCredentialSource || settings.smsCredentialSource === "auto" ? cfg : require("../../services/passwordReset/platform").toCfg(settings, env).sms;
    return { on, effective };
  }
  const readyCfg = x => !!(x && ((x.atUsername && x.atApiKey) || (x.twilioAccountSid && x.twilioAuthToken && x.twilioSmsFrom)));
  async function ready() {
    if (!deps.getSettings) return configured;
    try { const v = await settingsConfig(); return v.on && readyCfg(v.effective); } catch { return false; }
  }
  async function send(to, message) {
    try {
      const NC = deps.channels || require("../../services/notificationChannels");
      const phone = NC.normalizePhone(to);
      if (!phone) return { ok: false, reason: "no phone number" };
      let effective = cfg;
      if (deps.getSettings) {
        let selection;
        try { selection = await settingsConfig(); }
        catch { return { ok: false, skipped: true, reason: "Finance notification settings unavailable; SMS not sent" }; }
        if (!selection.on) return { ok: false, skipped: true, reason: `${deps.category === "billing" ? "Billing" : "Demo"} SMS switched off in Finance` };
        effective = selection.effective;
      }
      if (!readyCfg(effective)) return { ok: false, skipped: true, reason: "Doravo SMS is not set up in Finance or its selected server environment" };
      const body = String(message).slice(0, 459);
      const r = deps.getSettings && NC.sendSmsWith ? await NC.sendSmsWith({ to: phone, message: body, cfg: effective }) : await NC.atSendRaw({ to: phone, message: body, cfg: effective });
      return r && r.ok ? { ok: true } : { ok: false, reason: (r && r.reason) || "not sent" };
    } catch (e) { return { ok: false, reason: e.message }; }
  }
  return { configured, ready, send };
}

module.exports = { platformSms };
