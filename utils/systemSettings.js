const sql = require("mssql");
const secretBox = require("./tenancy/secret");

/* =========================================================================
   SYSTEM SETTINGS & KEYS — filled in at Finance > "Settings & keys",
   instead of editing server environment variables one school at a time.

   Why: the keys Doravo needs day to day — a school's M-Pesa paybill/till and
   Daraja secrets, LiveKit, the AI marking provider, referral reward amounts —
   used to live only in the server's environment (MPESA_SHORTCODE_ERIGI and
   friends). Adding a school meant SSH/Render edits + a restart. Now Finance
   (the one login that already acts on every institution) types them into a
   desk; the values are stored ENCRYPTED (AES-256-GCM, the same box as the
   tenant database passwords in utils/tenancy/secret.js) in the Finance home
   database table `doravo_settings`, keyed by tenant.

   Resolution order (a saved value always wins over the server environment):
     1. saved here for that school     (tenant:<key>)
     2. server env, school-suffixed    (<KEY>_<TENANT>)
     3. saved here for the platform    (default:<key>)
     4. server env, plain              (<KEY>)
     5. the registry default
   So existing deployments keep working untouched, and anything typed into
   the desk overrides the environment immediately (the in-memory overlay is
   refreshed on save and at boot; money-moving calls also re-warm first).

   Secrets never leave the server: the desk sees set/not-set and a blank box
   keeps the saved secret (the update-96 notification-settings pattern).
   Encryption master key, first long-enough value wins:
     SETTINGS_ENCRYPTION_KEY -> TENANT_SECRET_KEY -> JWT_SECRET
   (the well-known development JWT fallback is refused). Without a master
   key, secrets cannot be saved — the desk says so plainly. The bootstrap
   keys that must stay on the server (database logins, JWT secret, the
   master key itself, the webhook secret, the Finance login) are shown
   read-only with their status so an operator can see what is missing.

   Everything is best-effort at boot: if the home database is unreachable the
   overlay simply stays empty and the environment values are used.
========================================================================= */

const clean = (v, max = 2000) => String(v == null ? "" : v).trim().slice(0, max);
const normTenant = (t) => String(t || "default").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 80) || "default";

const GROUPS = [
  { id: "mpesa", title: "M-Pesa — the school's paybill or till", scope: "tenant",
    desc: "Per school: choose the school above, then fill in its own Daraja app. Saving here replaces the MPESA_*_<SCHOOL> server variables — no restart, no server access." },
  { id: "livekit", title: "Live Classes video (LiveKit)", scope: "platform",
    desc: "Doravo's video relay for live lessons. Cloud: the wss:// URL of your LiveKit Cloud project. Own server: your LiveKit server's wss:// address." },
  { id: "ai", title: "AI marking", scope: "platform",
    desc: "The marking provider for AI-marked exam questions. Leave the provider blank to switch AI marking off." },
  { id: "platform", title: "Rewards, site and general", scope: "platform",
    desc: "Referral rewards are created (never paid automatically) at these amounts; the site address is used in sign-up and payment links." },
];

const DEFS = [
  { key: "MPESA_ENV", group: "mpesa", label: "M-Pesa environment", type: "select", options: ["sandbox", "production"], def: "sandbox",
    help: "Sandbox while testing with Safaricom; production for live payments." },
  { key: "MPESA_TYPE", group: "mpesa", label: "Paybill or till", type: "select", options: ["paybill", "till"], def: "paybill",
    help: "Choose till when the school collects through a Buy Goods till instead of a paybill." },
  { key: "MPESA_SHORTCODE", group: "mpesa", label: "Paybill / shortcode", help: "The school's M-Pesa paybill number (for a till: the store/HO number)." },
  { key: "MPESA_TILL", group: "mpesa", label: "Till number", help: "Only when Paybill or till is set to till." },
  { key: "MPESA_CONSUMER_KEY", group: "mpesa", label: "Daraja consumer key", secret: true, help: "From the school's Daraja app (safaricom developers portal)." },
  { key: "MPESA_CONSUMER_SECRET", group: "mpesa", label: "Daraja consumer secret", secret: true },
  { key: "MPESA_PASSKEY", group: "mpesa", label: "Lipa na M-Pesa passkey", secret: true, help: "The passkey of the school's Lipa na M-Pesa Online (STK push) product." },

  { key: "LIVEKIT_URL", group: "livekit", label: "LiveKit server URL", help: "Example: wss://your-project.livekit.cloud" },
  { key: "LIVEKIT_API_KEY", group: "livekit", label: "LiveKit API key", secret: true },
  { key: "LIVEKIT_API_SECRET", group: "livekit", label: "LiveKit API secret", secret: true },

  { key: "AI_MARKING_PROVIDER", group: "ai", label: "AI provider", type: "select", options: ["", "anthropic", "gemini", "mock"], def: "",
    help: "Blank switches AI marking off. Mock is for testing and is refused in production." },
  { key: "AI_MARKING_API_KEY", group: "ai", label: "AI API key", secret: true, help: "Anthropic or Gemini key, matching the provider above." },
  { key: "AI_MARKING_MODEL", group: "ai", label: "AI model (optional)", help: "Leave blank to use the provider's default model." },

  { key: "REFERRAL_SCHOOL_REWARD_KES", group: "platform", label: "Referral reward when a school pays (KES)", type: "number", def: "1000" },
  { key: "REFERRAL_TEACHER_REWARD_KES", group: "platform", label: "Referral reward when a teacher first buys (KES)", type: "number", def: "100" },
  { key: "PUBLIC_SITE_URL", group: "platform", label: "Public site address", help: "Example: doravocore.co.ke (no https:// needed)." },
];
const DEF_BY_KEY = Object.fromEntries(DEFS.map((d) => [d.key, d]));

const SERVER_ONLY = [
  { id: "db", label: "Database logins (DB_SERVER, DB_NAME, DB_USER, DB_PASSWORD)", envs: ["DB_SERVER", "DB_NAME", "DB_USER", "DB_PASSWORD"],
    help: "These stay on the server: Doravo cannot reach its own database without them." },
  { id: "jwt", label: "Sign-in token secret (JWT_SECRET)", envs: ["JWT_SECRET"],
    help: "Changing it signs everyone out everywhere, so it is never edited from a desk." },
  { id: "master", label: "Settings encryption master key (SETTINGS_ENCRYPTION_KEY)", envs: ["SETTINGS_ENCRYPTION_KEY", "TENANT_SECRET_KEY", "JWT_SECRET"],
    help: "Encrypts every secret saved on this page. Falls back to TENANT_SECRET_KEY, then JWT_SECRET. Set SETTINGS_ENCRYPTION_KEY (16+ characters) on the server to rotate independently." },
  { id: "webhook", label: "Payment webhook secret (FEES_WEBHOOK_SECRET)", envs: ["FEES_WEBHOOK_SECRET"],
    help: "Payment callbacks carry tokens made with this secret; rotating it orphans in-flight callbacks." },
  { id: "finance", label: "Finance login (FINANCE_USERNAME + FINANCE_PASSWORD_HASH)", envs: ["FINANCE_PASSWORD_HASH", "FINANCE_PASSWORD"],
    help: "The Finance login itself is controlled only by the server environment, by design." },
];

const SCHEMA_SQL = `
  IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='doravo_settings' AND xtype='U')
  CREATE TABLE doravo_settings (
    tenant_key NVARCHAR(80) NOT NULL,
    setting_key NVARCHAR(80) NOT NULL,
    value_enc NVARCHAR(MAX) NULL,
    is_secret BIT NOT NULL CONSTRAINT DF_doravo_settings_secret DEFAULT 0,
    updated_by NVARCHAR(120) NULL,
    updated_at DATETIME2 NOT NULL CONSTRAINT DF_doravo_settings_upd DEFAULT SYSUTCDATETIME(),
    CONSTRAINT PK_doravo_settings PRIMARY KEY (tenant_key, setting_key));
  IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='doravo_settings_audit' AND xtype='U')
  CREATE TABLE doravo_settings_audit (
    id INT IDENTITY(1,1) PRIMARY KEY,
    tenant_key NVARCHAR(80) NOT NULL,
    setting_key NVARCHAR(80) NOT NULL,
    action NVARCHAR(20) NOT NULL,
    changed_by NVARCHAR(120) NULL,
    created_at DATETIME2 NOT NULL CONSTRAINT DF_doravo_settings_audit_at DEFAULT SYSUTCDATETIME());`;

async function ensureSettingsSchema(pool) {
  await pool.request().query(SCHEMA_SQL);
}

/* ---------------- encryption ---------------- */
function masterSecret(env = process.env) {
  for (const k of ["SETTINGS_ENCRYPTION_KEY", "TENANT_SECRET_KEY", "JWT_SECRET"]) {
    const v = String(env[k] || "").trim();
    if (v.length >= 16 && v !== "doravo_core_secret") return v;
  }
  return "";
}
const masterReady = (env = process.env) => !!masterSecret(env);
const masterName = (env = process.env) =>
  String(env.SETTINGS_ENCRYPTION_KEY || "").trim().length >= 16 ? "SETTINGS_ENCRYPTION_KEY"
  : String(env.TENANT_SECRET_KEY || "").trim().length >= 16 ? "TENANT_SECRET_KEY"
  : String(env.JWT_SECRET || "").trim().length >= 16 && String(env.JWT_SECRET).trim() !== "doravo_core_secret" ? "JWT_SECRET" : "";

function encodeValue(value, isSecret, env = process.env) {
  if (!isSecret) return `p1:${value}`;
  const m = masterSecret(env);
  if (!m) {
    const e = new Error("No encryption master key is set on the server (SETTINGS_ENCRYPTION_KEY, TENANT_SECRET_KEY or JWT_SECRET, at least 16 characters), so this secret cannot be saved safely yet.");
    e.status = 503;
    throw e;
  }
  return secretBox.encrypt(String(value), m);
}
function decodeValue(blob, env = process.env) {
  if (blob == null || blob === "") return { value: null, unreadable: false };
  const s = String(blob);
  if (s.startsWith("p1:")) return { value: s.slice(3), unreadable: false };
  const m = masterSecret(env);
  if (!m) return { value: null, unreadable: true };
  try { return { value: secretBox.decrypt(s, m), unreadable: false }; }
  catch { return { value: null, unreadable: true }; }
}

/* ---------------- resolution ---------------- */
const envTenantKey = (tenant) => String(tenant || "default").toUpperCase().replace(/[^A-Z0-9]/g, "_");
function envValue(tenant, key, env = process.env) {
  const t = envTenantKey(tenant);
  if (t !== "DEFAULT") {
    const v = env[`${key}_${t}`];
    if (v !== undefined && String(v) !== "") return String(v);
  }
  const v = env[key];
  return v !== undefined && String(v) !== "" ? String(v) : "";
}

/* In-memory overlay of saved values, so the synchronous readers
   (tenantEnv, LiveKit config, AI config, referral amounts) see desk values
   without becoming async. Warmed at boot, after every save, and on demand
   before money moves. */
const overlay = new Map(); // `${tenant}:${key}` -> plain value
let warmedAt = 0;
let warmInFlight = null;
const overlayId = (tenant, key) => `${normTenant(tenant)}:${key}`;

function overlayValue(tenant, key) {
  return overlay.get(overlayId(tenant, key));
}
function mergedEnv(env = process.env) {
  const out = { ...env };
  for (const [id, v] of overlay.entries()) {
    const [t, k] = id.split(":");
    if (t === "default" && DEF_BY_KEY[k]) out[k] = v;
  }
  return out;
}
/* The one sync resolver used by existing code paths: saved-for-this-school >
   school env > saved platform > plain env > caller fallback. */
function resolveSync(tenant, key, fallback = "", env = process.env) {
  const saved = overlayValue(tenant, key);
  if (saved !== undefined && saved !== "") return saved;
  const t = envTenantKey(tenant);
  if (t !== "DEFAULT") {
    const v = env[`${key}_${t}`];
    if (v !== undefined && String(v) !== "") return String(v);
  }
  if (normTenant(tenant) !== "default") {
    const platform = overlayValue("default", key);
    if (platform !== undefined && platform !== "") return platform;
  }
  const plain = env[key];
  return plain !== undefined && String(plain) !== "" ? String(plain) : fallback;
}

async function loadRows(pool, tenant) {
  await ensureSettingsSchema(pool);
  const r = await pool.request().input("t", sql.NVarChar(80), normTenant(tenant))
    .query(`SELECT setting_key, value_enc, is_secret, updated_by, updated_at FROM doravo_settings WHERE tenant_key = @t`);
  const rows = {};
  for (const row of r.recordset || []) rows[row.setting_key] = row;
  return rows;
}

async function warmTenant(pool, tenant) {
  const rows = await loadRows(pool, tenant);
  const t = normTenant(tenant);
  for (const [k, row] of Object.entries(rows)) {
    const d = decodeValue(row.value_enc);
    if (d.value != null) overlay.set(overlayId(t, k), d.value);
  }
  warmedAt = Date.now();
  return rows;
}
async function warmAll(pool) {
  if (warmInFlight) return warmInFlight;
  warmInFlight = (async () => {
    try {
      const p = pool || (await homePool());
      await ensureSettingsSchema(p);
      const r = await p.request().query(`SELECT tenant_key, setting_key, value_enc FROM doravo_settings`);
      overlay.clear();
      for (const row of r.recordset || []) {
        const d = decodeValue(row.value_enc);
        if (d.value != null) overlay.set(overlayId(row.tenant_key, row.setting_key), d.value);
      }
      warmedAt = Date.now();
    } catch (e) {
      console.error("[settings] warm failed:", e.message);
    } finally {
      warmInFlight = null;
    }
  })();
  return warmInFlight;
}
/* Re-warm when stale (before a payment), but never block money on a slow DB. */
async function warmTenantIfStale(tenant, ttlMs = 30000) {
  if (Date.now() - warmedAt < ttlMs && overlay.size) return;
  try { await Promise.race([warmAll(), new Promise((res) => setTimeout(res, 1500))]); }
  catch { /* environment values remain in force */ }
}

async function homePool() {
  const LA = require("./linkAudit");
  return LA.homePool();
}

/* ---------------- validation ---------------- */
function validateValue(def, raw) {
  let v = clean(raw);
  if (v === "") return v;
  if (def.type === "select" && !(def.options || []).includes(v)) {
    const e = new Error(`${def.label}: choose one of ${(def.options || []).filter(Boolean).join(", ") || "the listed values"}.`);
    e.status = 400; throw e;
  }
  if (def.type === "number") {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 100000000) {
      const e = new Error(`${def.label} must be a number of shillings, 0 or more.`);
      e.status = 400; throw e;
    }
    v = String(Math.round(n * 100) / 100);
  }
  if (def.key === "MPESA_SHORTCODE" || def.key === "MPESA_TILL") {
    v = v.replace(/[\s-]/g, "");
    if (!/^\d{3,12}$/.test(v)) {
      const e = new Error(`${def.label} must be the number only (digits, no spaces).`);
      e.status = 400; throw e;
    }
  }
  if (def.key === "LIVEKIT_URL" && !/^wss?:\/\/\S+$/i.test(v)) {
    const e = new Error("The LiveKit URL must start with wss:// (example: wss://your-project.livekit.cloud).");
    e.status = 400; throw e;
  }
  if (def.key === "PUBLIC_SITE_URL") v = v.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  if (def.key === "AI_MARKING_PROVIDER") v = v.toLowerCase();
  return v;
}

/* ---------------- save / clear ---------------- */
async function saveSetting(pool, { tenant, key, value, clear = false, by = "" }, env = process.env) {
  const t = normTenant(tenant);
  const def = DEF_BY_KEY[key];
  if (!def) { const e = new Error(`Unknown setting ${key}.`); e.status = 400; throw e; }
  const group = GROUPS.find((g) => g.id === def.group);
  if (group.scope === "platform" && t !== "default") {
    const e = new Error(`${def.label} is a platform-wide setting — choose “Doravo platform” at the top, not a school.`);
    e.status = 400; throw e;
  }
  await ensureSettingsSchema(pool);
  const isClear = clear === true || (value === "" && !def.secret);
  if (def.secret && value === "" && !clear) return { kept: true, key, tenant: t };
  if (isClear) {
    await pool.request().input("t", sql.NVarChar(80), t).input("k", sql.NVarChar(80), key)
      .query(`DELETE FROM doravo_settings WHERE tenant_key = @t AND setting_key = @k`);
    await pool.request().input("t", sql.NVarChar(80), t).input("k", sql.NVarChar(80), key)
      .input("a", sql.NVarChar(20), "clear").input("b", sql.NVarChar(120), clean(by, 120) || null)
      .query(`INSERT INTO doravo_settings_audit (tenant_key, setting_key, action, changed_by) VALUES (@t, @k, @a, @b)`);
    overlay.delete(overlayId(t, key));
    warmedAt = Date.now();
    return { cleared: true, key, tenant: t };
  }
  const v = validateValue(def, value);
  if (v === "") return { kept: true, key, tenant: t };
  const encoded = encodeValue(v, !!def.secret, env);
  await pool.request().input("t", sql.NVarChar(80), t).input("k", sql.NVarChar(80), key)
    .input("v", sql.NVarChar(sql.MAX), encoded).input("s", sql.Bit, !!def.secret)
    .input("b", sql.NVarChar(120), clean(by, 120) || null)
    .query(`MERGE doravo_settings AS tgt USING (SELECT @t AS tenant_key, @k AS setting_key) AS src
      ON tgt.tenant_key = src.tenant_key AND tgt.setting_key = src.setting_key
      WHEN MATCHED THEN UPDATE SET value_enc = @v, is_secret = @s, updated_by = @b, updated_at = SYSUTCDATETIME()
      WHEN NOT MATCHED THEN INSERT (tenant_key, setting_key, value_enc, is_secret, updated_by) VALUES (@t, @k, @v, @s, @b)`);
  await pool.request().input("t", sql.NVarChar(80), t).input("k", sql.NVarChar(80), key)
    .input("a", sql.NVarChar(20), "set").input("b", sql.NVarChar(120), clean(by, 120) || null)
    .query(`INSERT INTO doravo_settings_audit (tenant_key, setting_key, action, changed_by) VALUES (@t, @k, @a, @b)`);
  overlay.set(overlayId(t, key), v);
  warmedAt = Date.now();
  return { saved: true, key, tenant: t };
}

/* ---------------- the desk's view ---------------- */
function serverOnlyView(env = process.env) {
  return SERVER_ONLY.map((s) => ({
    id: s.id, label: s.label, help: s.help,
    set: s.envs.some((k) => String(env[k] || "").trim() !== ""),
  }));
}

async function listForTenant(pool, tenant, env = process.env) {
  const t = normTenant(tenant);
  const rows = await loadRows(pool, t);
  const fieldsFor = (groupId) => DEFS.filter((d) => d.group === groupId).map((def) => {
    const row = rows[def.key];
    const decoded = row ? decodeValue(row.value_enc, env) : { value: null, unreadable: false };
    const fromEnv = envValue(t, def.key, env);
    const fromPlatformEnv = t === "default" ? "" : String(env[def.key] || "").trim();
    let source = "none";
    let value = "";
    if (row && decoded.value != null && decoded.value !== "") { source = "settings"; value = decoded.value; }
    else if (fromEnv !== "") { source = "env"; value = fromEnv; }
    else if (fromPlatformEnv !== "") { source = "env"; value = fromPlatformEnv; }
    else if (def.def) { source = "default"; value = def.def; }
    const f = {
      key: def.key, label: def.label, group: def.group, type: def.type || "text",
      secret: !!def.secret, options: def.options || null, help: def.help || "",
      source, set: !!value || !!row,
      updatedBy: row?.updated_by || null, updatedAt: row?.updated_at || null,
      unreadable: !!row && decoded.unreadable,
    };
    if (!def.secret) f.value = value;
    return f;
  });
  return {
    tenant: t,
    masterReady: masterReady(env),
    masterName: masterName(env),
    groups: GROUPS
      .filter((g) => g.scope === "platform" || t !== "default" || g.id === "mpesa")
      .map((g) => ({ id: g.id, title: g.title, scope: g.scope, desc: g.desc, fields: fieldsFor(g.id) })),
    serverOnly: serverOnlyView(env),
  };
}

async function tenantsWithSettings(pool) {
  await ensureSettingsSchema(pool);
  const r = await pool.request().query(`SELECT DISTINCT tenant_key FROM doravo_settings ORDER BY tenant_key`);
  return (r.recordset || []).map((x) => x.tenant_key);
}

module.exports = {
  GROUPS, DEFS, SERVER_ONLY, SCHEMA_SQL,
  normTenant, masterSecret, masterReady, masterName, encodeValue, decodeValue,
  envValue, overlayValue, mergedEnv, resolveSync,
  ensureSettingsSchema, loadRows, warmTenant, warmAll, warmTenantIfStale, homePool,
  validateValue, saveSetting, listForTenant, tenantsWithSettings, serverOnlyView,
  __clearOverlayForTest: () => { overlay.clear(); warmedAt = 0; },
  __setOverlayForTest: (tenant, key, value) => {
    if (value == null) overlay.delete(overlayId(tenant, key));
    else overlay.set(overlayId(tenant, key), value);
  },
};
