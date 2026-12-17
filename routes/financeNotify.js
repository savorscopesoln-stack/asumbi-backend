/* =========================================================================
   FINANCE > NOTIFICATION SETTINGS (update 96) — mounted inside routes/finance.js at /notify-settings,
   so protect + financeOnly already apply.

   GET  /            -> { settings (secrets shown only as saved / not saved), totals, updatedBy, updatedAt }
   PUT  /            { ...fields } -> { settings }   blank secret box = keep the saved one; clear_<secret>: true removes it
   POST /test        { channel: "sms"|"email", to } -> { ok, message }  (a test SMS is logged as a Doravo cost)
   GET  /ledger      ?payer=doravo|school&limit= -> { rows }   every password-reset code, who paid, what it cost
   See services/passwordReset/platform.js.
========================================================================= */
const express = require("express");
const P = require("../services/passwordReset/platform");
const R = require("../services/passwordReset/rules");

function createFinanceNotifyRouter(deps = {}) {
  const getStore = P.platformStore(deps);
  const NC = () => deps.channels || require("../services/notificationChannels");
  const router = express.Router();
  const json = express.json({ limit: "32kb" });
  const wrap = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (e) {
      console.error("FINANCE NOTIFY SETTINGS ERROR:", e.message);
      res.status(500).json({ message: "Could not reach Doravo's database. Try again." });
    }
  };
  const by = (req) => String((req.user && (req.user.username || req.user.name)) || "finance").slice(0, 120);

  router.get("/", wrap(async (req, res) => {
    const st = await getStore();
    const s = (await st.get()) || {};
    let totals = [];
    try { totals = await st.totals(); } catch { totals = []; }
    res.json({ settings: P.view(s), totals, updatedBy: s._updatedBy || null, updatedAt: s._updatedAt || null });
  }));

  router.put("/", json, wrap(async (req, res) => {
    const st = await getStore();
    const cur = (await st.get()) || {};
    const { value, problems } = P.clean(req.body || {}, cur);
    if (problems.length) return res.status(400).json({ message: problems[0], problems });
    await st.save(value, by(req));
    res.json({ settings: P.view(value), message: "Notification settings saved." });
  }));

  router.post("/test", json, wrap(async (req, res) => {
    const st = await getStore();
    const s = (await st.get()) || {};
    const channel = (req.body || {}).channel === "email" ? "email" : "sms";
    const to = String((req.body || {}).to || "").trim();
    const cfg = P.toCfg(s)[channel];
    if (channel === "sms" && !R.phone9(to)) return res.status(400).json({ message: "Type the phone number to send the test SMS to." });
    if (channel === "email" && !R.cleanEmail(to)) return res.status(400).json({ message: "Type the email address to send the test to." });
    if (!cfg) return res.status(400).json({ message: channel === "sms" ? (s.smsCredentialSource === "server" ? "Server SMS selected: set DORAVO_SMS_USERNAME and DORAVO_SMS_API_KEY on the backend and restart it." : "Save the SMS gateway details first.") : "Save the email (SMTP) details first." });
    const text = `${s.brand || "Doravo"}: this is a test from Doravo Finance. Password reset codes will be sent like this.`;
    const r = channel === "sms"
      ? await NC().sendSmsWith({ to, message: text, cfg })
      : await NC().sendEmailWith({ to: R.cleanEmail(to), subject: "Doravo test message", message: text, cfg });
    const ok = !!(r && r.ok);
    try {
      await st.log({ portal: "test", channel, toMasked: channel === "sms" ? R.maskPhone(to) : R.maskEmail(to), payer: "doravo", ok,
        cost: ok && channel === "sms" ? Number(s.smsCost ?? P.DEFAULTS.smsCost) || 0 : 0, reason: ok ? "test message" : (r && r.reason) || "not sent" });
    } catch { /* the test result still counts */ }
    if (!ok) return res.status(502).json({ ok: false, message: `Not sent: ${(r && r.reason) || "the gateway refused it"}.` });
    res.json({ ok: true, message: channel === "sms" ? `Test SMS sent to ${R.maskPhone(to)}.` : `Test email sent to ${R.maskEmail(to)}.` });
  }));

  router.get("/ledger", wrap(async (req, res) => {
    const st = await getStore();
    const payer = ["doravo", "school"].includes(req.query.payer) ? req.query.payer : null;
    res.json({ rows: await st.ledger({ limit: req.query.limit, payer }) });
  }));

  return router;
}

module.exports = { createFinanceNotifyRouter };
