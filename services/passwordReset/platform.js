/* =========================================================================
   DORAVO FINANCE — NOTIFICATION SETTINGS FOR PASSWORD RESETS (update 96)

   Doravo's own SMS gateway and email (SMTP) account, typed in Finance > Notification settings. Used for:
     - forgot-password codes on Doravo's own portals (Teacher Docs, Marketplace contributors, Live Classes learners);
       Doravo pays — every code is written to pf_otp_ledger with its cost;
     - forgot-password codes for school accounts when the school has no SMS / email settings of its own
       (the SMS still comes out of the school's SMS allowance, see service.js).
   Stored in Doravo's own database (the catalog tenant), one row. Secrets never leave the server: the
   desk sees "saved" / "not saved" and sends a blank box to keep a secret unchanged.
   Fallback when Finance has not filled something in: DORAVO_SMS_* (update 62) and EMAIL_* in the server settings.
========================================================================= */
const sql = require("mssql");

const SECRETS = ["atApiKey", "twilioAuthToken", "emailPassword"];
const TEXT = {
  smsProvider: 20, atUsername: 120, atApiKey: 300, atSenderId: 20,
  twilioAccountSid: 80, twilioAuthToken: 120, twilioSmsFrom: 30,
  emailHost: 160, emailUser: 160, emailPassword: 300, emailFrom: 200, brand: 30,
};

const SCHEMA = `IF OBJECT_ID('pf_notify_settings', 'U') IS NULL
  CREATE TABLE pf_notify_settings (id INT NOT NULL PRIMARY KEY CONSTRAINT CK_pf_notify_settings_one CHECK (id = 1), json NVARCHAR(MAX) NOT NULL,
    updated_by NVARCHAR(120) NULL, updatedAt DATETIME2 NOT NULL CONSTRAINT DF_pf_notify_settings_upd DEFAULT SYSUTCDATETIME());
IF OBJECT_ID('pf_otp_ledger', 'U') IS NULL
  CREATE TABLE pf_otp_ledger (id INT IDENTITY(1,1) PRIMARY KEY, at DATETIME2 NOT NULL CONSTRAINT DF_pf_otp_ledger_at DEFAULT SYSUTCDATETIME(),
    portal NVARCHAR(20) NOT NULL, tenant NVARCHAR(80) NULL, account NVARCHAR(160) NULL, channel NVARCHAR(10) NOT NULL,
    to_masked NVARCHAR(80) NULL, payer NVARCHAR(10) NOT NULL, ok BIT NOT NULL, cost DECIMAL(10,2) NOT NULL CONSTRAINT DF_pf_otp_ledger_cost DEFAULT 0,
    reason NVARCHAR(300) NULL);`;

const catalogTenant = () => String(process.env.CATALOG_DB_TENANT || process.env.FESTIVE_DB_TENANT || process.env.DOCSHOP_DB_TENANT || "default").toLowerCase();

const DEFAULTS = Object.freeze({
  smsCredentialSource: "auto", demoSmsOn: true, billingSmsOn: true,
  smsProvider: "", atUsername: "", atApiKey: "", atSenderId: "", atSandbox: false,
  twilioAccountSid: "", twilioAuthToken: "", twilioSmsFrom: "",
  emailHost: "", emailPort: 587, emailSecure: false, emailUser: "", emailPassword: "", emailFrom: "",
  brand: "Doravo", smsCost: 1, platformOn: true, schoolFallback: true,
});

/* pure: tidy what the desk sent, keeping saved secrets when the box is left blank */
function clean(patch, current = {}) {
  const src = patch && typeof patch === "object" ? patch : {};
  const out = { ...DEFAULTS, ...current };
  const problems = [];
  for (const [k, max] of Object.entries(TEXT)) {
    if (!(k in src)) continue;
    const v = String(src[k] == null ? "" : src[k]).trim();
    if (SECRETS.includes(k) && !v) continue; // blank = keep
    if (v.length > max) { problems.push(`${k} is too long.`); continue; }
    out[k] = v;
  }
  for (const k of SECRETS) if (src[`clear_${k}`] === true) out[k] = "";
  if ("smsCredentialSource" in src) {
    if (!["auto", "server", "finance"].includes(src.smsCredentialSource)) problems.push("Choose a valid SMS credential source.");
    else out.smsCredentialSource = src.smsCredentialSource;
  }
  for (const k of ["atSandbox", "emailSecure", "platformOn", "schoolFallback", "demoSmsOn", "billingSmsOn"]) if (k in src) out[k] = src[k] === true || src[k] === "true";
  if ("emailPort" in src) {
    const n = Number(src.emailPort);
    if (!Number.isInteger(n) || n < 1 || n > 65535) problems.push("The email port must be a number from 1 to 65535.");
    else out.emailPort = n;
  }
  if ("smsCost" in src) {
    const n = Number(src.smsCost);
    if (!Number.isFinite(n) || n < 0 || n > 100) problems.push("The cost of one SMS must be from 0 to 100 shillings.");
    else out.smsCost = Math.round(n * 100) / 100;
  }
  if (out.smsProvider && !["africastalking", "twilio"].includes(out.smsProvider)) problems.push("Choose Africa's Talking or Twilio.");
  if (!out.brand) out.brand = "Doravo";
  if (/[^\w .&'-]/.test(out.brand)) problems.push("The name at the start of the message may use letters, numbers and spaces only.");
  return { value: out, problems };
}

/* pure: what the desk may see */
function view(s) {
  const v = { ...DEFAULTS, ...(s || {}) };
  const out = {};
  for (const [k, d] of Object.entries(DEFAULTS)) if (!SECRETS.includes(k)) out[k] = v[k] ?? d;
  for (const k of SECRETS) out[`${k}Set`] = !!v[k];
  const effective = toCfg(v).sms;
  out.smsReady = !!effective;
  out.smsSource = effective ? (effective.fromServer ? "server" : "finance") : "none";
  out.smsProviderEffective = effective ? effective.smsProvider : "";
  out.smsSandboxEffective = effective && effective.smsProvider === "africastalking" ? !!effective.atSandbox : null;
  out.serverAtReady = !!(String(process.env.DORAVO_SMS_USERNAME || "").trim() && String(process.env.DORAVO_SMS_API_KEY || "").trim());
  out.emailReady = !!toCfg(v).email;
  return out;
}

/* pure: Finance settings -> channel configurations. { sms: cfg|null, email: cfg|null } (falls back to the server settings) */
function toCfg(s, env = process.env) {
  const v = { ...DEFAULTS, ...(s || {}) };
  let sms = null;
  const at = { smsProvider: "africastalking", atUsername: v.atUsername, atApiKey: v.atApiKey, atSenderId: v.atSenderId || undefined, atSandbox: !!v.atSandbox };
  const tw = { smsProvider: "twilio", twilioAccountSid: v.twilioAccountSid, twilioAuthToken: v.twilioAuthToken, twilioSmsFrom: v.twilioSmsFrom };
  const atOk = !!(v.atUsername && v.atApiKey);
  const twOk = !!(v.twilioAccountSid && v.twilioAuthToken && v.twilioSmsFrom);
  const serverUsername = String(env.DORAVO_SMS_USERNAME || "").trim();
  const serverKey = String(env.DORAVO_SMS_API_KEY || "").trim();
  const serverAt = serverUsername && serverKey ? { smsProvider: "africastalking", atUsername: serverUsername, atApiKey: serverKey,
    atSenderId: String(env.DORAVO_SMS_SENDER || "").trim() || undefined, atSandbox: /^(1|true|yes)$/i.test(String(env.DORAVO_SMS_SANDBOX || "")), fromServer: true } : null;
  // Explicit server selection is atomic and fail-closed: never mix with stale Finance credentials.
  if (v.smsCredentialSource === "server") sms = serverAt;
  else if (v.smsProvider === "twilio" && twOk) sms = tw;
  else if (v.smsProvider === "africastalking" && atOk) sms = at;
  else if (atOk) sms = at;
  else if (twOk) sms = tw;
  else if (v.smsCredentialSource !== "finance") sms = serverAt;
  let email = null;
  if (v.emailHost && v.emailUser && v.emailPassword) {
    email = { emailHost: v.emailHost, emailPort: v.emailPort || 587, emailSecure: !!v.emailSecure, emailUser: v.emailUser, emailPassword: v.emailPassword, emailFrom: v.emailFrom || v.emailUser };
  } else if (env.EMAIL_HOST && env.EMAIL_USER && env.EMAIL_PASSWORD) {
    email = { emailHost: env.EMAIL_HOST, emailPort: Number(env.EMAIL_PORT) || 587, emailSecure: String(env.EMAIL_SECURE || "false") === "true",
      emailUser: env.EMAIL_USER, emailPassword: env.EMAIL_PASSWORD, emailFrom: env.EMAIL_FROM || env.EMAIL_USER, fromServer: true };
  }
  return { sms, email };
}

function sqlStore(pool) {
  let ready = null;
  const ensure = () => (ready = ready || pool.request().batch(SCHEMA).catch((e) => { ready = null; throw e; }));
  return {
    async get() {
      await ensure();
      const r = await pool.request().query(`SELECT json, updated_by, updatedAt FROM pf_notify_settings WHERE id = 1`);
      const row = r.recordset[0];
      if (!row) return null;
      try { return { ...JSON.parse(row.json), _updatedBy: row.updated_by || null, _updatedAt: row.updatedAt || null }; } catch { return null; }
    },
    async save(value, by) {
      await ensure();
      const keep = {};
      for (const k of Object.keys(DEFAULTS)) keep[k] = value[k];
      await pool.request().input("j", sql.NVarChar(sql.MAX), JSON.stringify(keep)).input("b", sql.NVarChar(120), by ? String(by).slice(0, 120) : null)
        .query(`MERGE pf_notify_settings AS t USING (SELECT 1 AS id) AS s ON t.id = s.id
          WHEN MATCHED THEN UPDATE SET json = @j, updated_by = @b, updatedAt = SYSUTCDATETIME()
          WHEN NOT MATCHED THEN INSERT (id, json, updated_by) VALUES (1, @j, @b);`);
    },
    async log(e) {
      await ensure();
      await pool.request()
        .input("portal", sql.NVarChar(20), String(e.portal || "").slice(0, 20))
        .input("tenant", sql.NVarChar(80), e.tenant ? String(e.tenant).slice(0, 80) : null)
        .input("account", sql.NVarChar(160), e.account ? String(e.account).slice(0, 160) : null)
        .input("channel", sql.NVarChar(10), String(e.channel || "sms").slice(0, 10))
        .input("to", sql.NVarChar(80), e.toMasked ? String(e.toMasked).slice(0, 80) : null)
        .input("payer", sql.NVarChar(10), e.payer === "school" ? "school" : "doravo")
        .input("ok", sql.Bit, e.ok ? 1 : 0)
        .input("cost", sql.Decimal(10, 2), Number(e.cost) || 0)
        .input("reason", sql.NVarChar(300), e.reason ? String(e.reason).slice(0, 300) : null)
        .query(`INSERT INTO pf_otp_ledger (portal, tenant, account, channel, to_masked, payer, ok, cost, reason) VALUES (@portal, @tenant, @account, @channel, @to, @payer, @ok, @cost, @reason)`);
    },
    async ledger({ limit = 200, payer = null } = {}) {
      await ensure();
      const req = pool.request().input("n", sql.Int, Math.max(1, Math.min(1000, Number(limit) || 200)));
      if (payer) req.input("payer", sql.NVarChar(10), payer);
      const r = await req.query(`SELECT TOP (@n) id, at, portal, tenant, account, channel, to_masked, payer, ok, cost, reason FROM pf_otp_ledger
        ${payer ? "WHERE payer = @payer" : ""} ORDER BY id DESC`);
      return r.recordset;
    },
    async totals() {
      await ensure();
      const r = await pool.request().query(`SELECT payer, channel,
          SUM(CASE WHEN at >= DATEADD(day, 1 - DAY(SYSUTCDATETIME()), CAST(CAST(SYSUTCDATETIME() AS DATE) AS DATETIME2)) THEN 1 ELSE 0 END) AS month_count,
          SUM(CASE WHEN at >= DATEADD(day, 1 - DAY(SYSUTCDATETIME()), CAST(CAST(SYSUTCDATETIME() AS DATE) AS DATETIME2)) THEN cost ELSE 0 END) AS month_cost,
          COUNT(*) AS all_count, SUM(cost) AS all_cost
        FROM pf_otp_ledger WHERE ok = 1 GROUP BY payer, channel`);
      return r.recordset;
    },
  };
}

/* in-memory twin for tests */
function memoryStore(initial = null) {
  let saved = initial ? { ...initial } : null;
  const rows = [];
  return {
    rows,
    async get() { return saved ? { ...saved } : null; },
    async save(value, by) { saved = { ...value, _updatedBy: by || null, _updatedAt: new Date() }; },
    async log(e) { rows.unshift({ id: rows.length + 1, at: new Date(), ...e, payer: e.payer === "school" ? "school" : "doravo", ok: !!e.ok, cost: Number(e.cost) || 0 }); },
    async ledger({ limit = 200, payer = null } = {}) { return rows.filter((r) => !payer || r.payer === payer).slice(0, limit); },
    async totals() {
      const m = {};
      for (const r of rows.filter((x) => x.ok)) {
        const k = `${r.payer}|${r.channel}`;
        m[k] = m[k] || { payer: r.payer, channel: r.channel, month_count: 0, month_cost: 0, all_count: 0, all_cost: 0 };
        m[k].month_count++; m[k].all_count++; m[k].month_cost += r.cost; m[k].all_cost += r.cost;
      }
      return Object.values(m);
    },
  };
}

/* the live store, cached for a short time so every code does not reread the settings */
let cached = null;
function platformStore(deps = {}) {
  if (deps.store) return async () => deps.store;
  return async () => {
    if (cached) return cached;
    const db = deps.db || require("../../config/db");
    const pool = await db.getPool(catalogTenant());
    cached = sqlStore(pool);
    return cached;
  };
}
const resetCache = () => { cached = null; };

module.exports = { SECRETS, DEFAULTS, SCHEMA, catalogTenant, clean, view, toCfg, sqlStore, memoryStore, platformStore, resetCache };
