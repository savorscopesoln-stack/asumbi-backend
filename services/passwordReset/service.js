/* =========================================================================
   FORGOT PASSWORD WITH A ONE-TIME CODE (update 96) — the two steps.

   1. request({ portal, username, school }, ip)
        update 97: only the sign-in name is typed. The code goes ONLY to the phone (or email) saved on the
        account, and the answer shows it masked. One username in several schools -> 409 CHOOSE_SCHOOL with
        { schools: [{ key, name }] }; the person picks one and asks again with school = key.
        finds the account (accounts.js), picks SMS or email (rules.chooseChannel), picks the gateway,
        charges the right party, stores a hashed code and sends it.
          school accounts: gateway = the school's own Notification Settings, else Doravo Finance's
            (Finance > Notification settings, when "use for schools" is on), else the server settings.
            An SMS ALWAYS costs the school one SMS from its monthly allowance / bundles (utils/smsQuota),
            whichever gateway sends it. Used up -> no code; ask the school admin. Email costs nothing.
          Doravo's portals: Finance's settings (else DORAVO_SMS_* / EMAIL_*); Doravo pays. Every code is
            written to pf_otp_ledger with the cost of one SMS from Finance's settings.
        -> { status, body } body = { requestId, channel, sentTo, minutes, message }
        No account -> 404 NO_ACCOUNT with a plain message (limits per account and per device still apply).
   2. complete({ requestId, code, password })
        checks the code (10 minutes, 5 tries, one use), saves the new password (accounts.js apply).
========================================================================= */
const R = require("./rules");
const P = require("./platform");

/* update 97: an honest answer when no account matches (the code only ever goes to the number on record) */
const NOT_FOUND = {
  school: "We couldn't find an account with that username. Type it exactly as you sign in (parents: the phone number on the admission form).",
  tdocs: "We couldn't find a Teacher Docs account with that phone number.",
  market: "We couldn't find a contributor account with that email.",
  live: "We couldn't find a learner account with that phone number.",
};

function createPasswordReset(deps = {}) {
  const now = deps.now || (() => Date.now());
  const randomInt = deps.randomInt;
  const A = require("./accounts");
  const accountsFor = deps.accounts || ((portal) => (portal === "school" ? A.schoolAccounts(deps) : A.platformAccounts(portal, deps)));
  const cache = {};
  const adapter = (portal) => (cache[portal] = cache[portal] || accountsFor(portal));
  const codesFor = deps.codesFor || ((pool) => require("./codes").sqlCodes(pool));
  const getPlatform = P.platformStore(deps);
  const platformPool = deps.platformPool || (async () => (deps.db || require("../../config/db")).getPool(P.catalogTenant()));
  const NC = () => deps.channels || require("../notificationChannels");
  const quota = () => deps.smsQuota || require("../../utils/smsQuota");
  const schoolRaw = deps.schoolSettings || ((pool) => require("../../utils/notificationSettingsStore").getRawSettings(pool));
  const schoolName = deps.schoolName || (async (pool) => (await require("../parents/identity").schoolInfo(pool)).name);

  async function financeSettings() {
    try { return (await (await getPlatform()).get()) || {}; } catch (e) { console.error("FORGOT PASSWORD: Finance settings unreadable:", e.message); return {}; }
  }
  async function log(entry) {
    try { await (await getPlatform()).log(entry); } catch (e) { console.error("FORGOT PASSWORD: ledger write failed:", e.message); }
  }

  /* the school's own settings first, then Finance's, then the server's */
  async function schoolGateway(pool, finance) {
    let raw = {};
    try { raw = (await schoolRaw(pool)) || {}; } catch { raw = {}; }
    const own = { ...raw, smsProvider: raw.smsProvider || (raw.atUsername ? "africastalking" : raw.twilioAccountSid ? "twilio" : null) };
    const fin = finance.schoolFallback === false ? { sms: null, email: null } : P.toCfg(finance, finance.smsCredentialSource === "server" ? process.env : {});
    const env = NC().envOnlyConfig();
    const sms = NC().smsConfigured(own) ? { ...own, from: "school" } : fin.sms ? { ...fin.sms, from: "finance" } : NC().smsConfigured(env) ? { ...env, from: "server" } : null;
    const email = NC().emailReady(own) ? { ...own, from: "school" } : fin.email ? { ...fin.email, from: "finance" } : NC().emailReady(env) ? { ...env, from: "server" } : null;
    return { sms, email };
  }

  async function send(channel, to, text, cfg) {
    try {
      const r = channel === "sms"
        ? await NC().sendSmsWith({ to, message: text, cfg })
        : await NC().sendEmailWith({ to, subject: "Your password reset code", message: text, cfg });
      return r && r.ok ? { ok: true } : { ok: false, reason: (r && r.reason) || "not sent" };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  }

  function notFound(portal) {
    return { status: 404, body: { code: "NO_ACCOUNT", message: NOT_FOUND[portal] || NOT_FOUND.school } };
  }

  async function request(input = {}, ip = null) {
    const portal = String(input.portal || "school").toLowerCase();
    if (!R.PORTALS.includes(portal)) return { status: 400, body: { message: "Unknown sign-in page." } };
    const username = String(input.username || "").trim();
    if (!username || username.length > 200) {
      return { status: 400, body: { message: portal === "school" ? "Enter your username (parents: your phone number)." : "Enter the phone number or email you sign in with." } };
    }
    const ad = adapter(portal);
    const school = String(input.school || "").trim().toLowerCase().slice(0, 64);
    const found = await ad.find({ username, school });
    if (found.status === "refuse") return { status: 409, body: { message: found.message } };
    if (found.status === "choose") {
      const schools = [];
      for (const t of found.tenants || []) {
        let name = "";
        try { const pool = await ad.poolOf(t); name = pool ? await schoolName(pool) : ""; } catch { name = ""; }
        schools.push({ key: t, name: String(name || t).slice(0, 80) });
      }
      return { status: 409, body: { code: "CHOOSE_SCHOOL", message: "This username is used in more than one school. Choose your school.", schools } };
    }
    if (found.status !== "ok") return notFound(portal);
    const acct = found.account;
    const finance = await financeSettings();
    if (portal !== "school" && finance.platformOn === false) {
      return { status: 503, body: { message: "Password reset by code is switched off for now. Contact Doravo support." } };
    }

    /* where the codes for this account are kept */
    const isSchool = portal === "school";
    const schoolPools = isSchool
      ? (acct.schools && acct.schools.length ? acct.schools : [{ tenant: acct.tenant, pool: await ad.poolOf(acct.tenant) }]).filter((s) => s.pool)
      : [];
    if (isSchool && !schoolPools.length) return notFound(portal);
    const codePool = isSchool ? schoolPools[0].pool : await platformPool();
    const codeTenant = isSchool ? schoolPools[0].tenant : null;
    const codes = codesFor(codePool);
    const who = { portal, source: acct.source, ref: acct.ref };
    const limit = R.sendLimit(await codes.recent(who), now());
    if (!limit.ok) return { status: limit.status, body: { message: limit.message } };

    /* channel + gateway */
    const gw = isSchool ? await schoolGateway(codePool, finance) : P.toCfg(finance);
    let ch = R.chooseChannel(acct);
    if (!ch) return { status: 409, body: { message: isSchool ? A.NO_CONTACT_SCHOOL : A.NO_CONTACT_PLATFORM } };
    if (ch.channel === "sms" && !gw.sms && !acct.phoneOnly && R.cleanEmail(acct.email) && gw.email) {
      ch = { channel: "email", to: R.cleanEmail(acct.email), masked: R.maskEmail(acct.email) };
    }
    const cfg = ch.channel === "sms" ? gw.sms : gw.email;
    if (!cfg) {
      return { status: 503, body: { message: isSchool
        ? "Codes can't be sent right now because SMS / email is not set up. Ask the school admin to reset your password."
        : "Codes can't be sent right now. Contact Doravo support." } };
    }

    /* who pays */
    let charged = null; // the school pool one SMS was taken from
    if (isSchool && ch.channel === "sms") {
      for (const s of schoolPools) {
        let r;
        try { r = await quota().reserveSms(s.pool); } catch { r = { ok: true }; }
        if (r && r.ok) { charged = s; break; }
      }
      if (!charged) {
        await log({ portal, tenant: codeTenant, account: acct.label, channel: "sms", toMasked: ch.masked, payer: "school", ok: false, cost: 0, reason: "SMS allowance used up" });
        return { status: 402, body: { code: "SMS_QUOTA_REACHED", message: "Your school has used up its SMS for this month, so a code can't be sent. Ask the school admin to reset your password." } };
      }
    }

    const key = R.makeKey();
    const code = R.makeCode(randomInt);
    const place = isSchool
      ? String((await schoolName(charged ? charged.pool : codePool).catch(() => "")) || "Doravo").slice(0, 30)
      : String(finance.brand || "Doravo").slice(0, 30);
    await codes.add(who, { keyHash: R.keyHash(key), codeHash: R.codeHash(key, code), channel: ch.channel, toMasked: ch.masked,
      expiresAt: new Date(now() + R.CODE_MINUTES * 60000), createdAt: new Date(now()), ip: ip ? String(ip).slice(0, 64) : null });
    const sent = await send(ch.channel, ch.to, R.message(code, { place }), cfg);
    const cost = !isSchool && ch.channel === "sms" ? Number(finance.smsCost ?? P.DEFAULTS.smsCost) || 0 : 0;
    await log({ portal, tenant: codeTenant, account: acct.label, channel: ch.channel, toMasked: ch.masked, payer: isSchool ? "school" : "doravo",
      ok: sent.ok, cost: sent.ok ? cost : 0, reason: sent.ok ? `via ${cfg.from || (cfg.fromServer ? "server" : "finance")}` : sent.reason });
    if (!sent.ok) {
      if (charged) { try { await quota().refundSms(charged.pool); } catch { /* best effort */ } }
      try { await codes.drop(R.keyHash(key)); } catch { /* best effort */ }
      console.error("FORGOT PASSWORD: code not sent:", portal, ch.channel, sent.reason);
      return { status: 502, body: { message: "The code could not be sent. Try again in a few minutes." } };
    }
    return { status: 200, body: { requestId: R.requestId(portal, codeTenant, key), channel: ch.channel, sentTo: ch.masked, minutes: R.CODE_MINUTES,
      message: ch.channel === "sms" ? `We sent a code by SMS to ${ch.masked}.` : `We sent a code by email to ${ch.masked}.` } };
  }

  async function complete(input = {}) {
    const id = R.parseRequestId(input.requestId);
    const BAD = { status: 400, body: { message: "That code is not right, or it has expired. Check the code or ask for a new one." } };
    const code = String(input.code || "").replace(/\D/g, "");
    if (!id) return BAD;
    if (code.length !== R.CODE_LENGTH) return { status: 400, body: { message: `Enter the ${R.CODE_LENGTH}-digit code.` } };
    const ad = adapter(id.portal);
    let pool = null;
    if (id.portal === "school") pool = id.tenant ? await ad.poolOf(id.tenant) : null;
    else pool = await platformPool();
    if (!pool) return BAD;
    const codes = codesFor(pool);
    const row = await codes.byKey(R.keyHash(id.key));
    if (!row || row.portal !== id.portal) return BAD;
    const state = R.codeState(row, now());
    if (!state.ok) return { status: 400, body: { message: state.message } };
    const account = await ad.fromCode(row, id.tenant);
    const problem = ad.passwordProblem(account, input.password);
    if (problem) return { status: 400, body: { message: problem } };
    if (!R.sameHash(row.code_hash, R.codeHash(id.key, code))) {
      await codes.wrongTry(row.id);
      const left = R.MAX_TRIES - (Number(row.attempts || 0) + 1);
      return { status: 400, body: { message: left > 0 ? `That code is not right. ${left} ${left === 1 ? "try" : "tries"} left.` : "Too many wrong codes. Ask for a new code." } };
    }
    if (!(await codes.use(row.id))) return { status: 400, body: { message: "This code was already used. Ask for a new code if you need one." } };
    const ok = await ad.apply(account, String(input.password));
    if (!ok) return { status: 409, body: { message: "The account could not be found any more. Ask for help." } };
    return { status: 200, body: { ok: true, message: "Password changed. Sign in with your new password." } };
  }

  return { request, complete, schoolGateway };
}

module.exports = { createPasswordReset, NOT_FOUND };
