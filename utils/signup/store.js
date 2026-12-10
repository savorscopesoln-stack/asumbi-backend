/* =========================================================================
   ONLINE SIGN-UP + FEATURE REQUESTS storage (update 58). Platform database (CATALOG_DB_TENANT, default
   "default"), next to the school list:
     pf_signup_settings   one row: prices per school type, the default package, host schools, contact text
     pf_signups           one row per school opened online (paid with M-Pesa to Doravo's paybill)
                          update 60: demo = a 7-day demo school (landing page "Create a demo school"); expires_at /
                          ended_at: the reconcile job suspends it when the days are over
                          update 62: a FREE demo waits for Finance (status approval -> paid / declined); when its days
                          are over the school is locked until its admin or Finance decides: outcome converted (the admin
                          pays the balance with M-Pesa, convert_*) or deleted (status removed; a paid demo gets 50% back:
                          refund_*)
     pf_feature_requests  a school's request for more modules; Finance approves (switches them on) or declines
   memoryStore() is the same thing in memory, for tests.
========================================================================= */
const sql = require("mssql");

const SCHEMA = [
  `IF OBJECT_ID(N'pf_signup_settings', N'U') IS NULL
  CREATE TABLE pf_signup_settings (
    id INT NOT NULL PRIMARY KEY,
    settings_json NVARCHAR(MAX) NULL,
    updated_by NVARCHAR(120) NULL,
    updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME())`,
  `IF OBJECT_ID(N'pf_signups', N'U') IS NULL
  CREATE TABLE pf_signups (
    id INT IDENTITY(1,1) PRIMARY KEY,
    token NVARCHAR(64) NOT NULL,
    school_name NVARCHAR(160) NOT NULL,
    school_type NVARCHAR(30) NOT NULL,
    tenant_key NVARCHAR(40) NOT NULL,
    motto NVARCHAR(200) NULL,
    contact_name NVARCHAR(120) NOT NULL,
    phone NVARCHAR(20) NOT NULL,
    email NVARCHAR(160) NULL,
    amount DECIMAL(12,2) NOT NULL,
    status NVARCHAR(16) NOT NULL DEFAULT N'pending',
    manual BIT NOT NULL DEFAULT 0,
    checkout_request_id NVARCHAR(80) NULL,
    merchant_request_id NVARCHAR(80) NULL,
    mpesa_receipt NVARCHAR(40) NULL,
    paid_amount DECIMAL(12,2) NULL,
    paid_at DATETIME2 NULL,
    confirmed_by NVARCHAR(120) NULL,
    failure_reason NVARCHAR(400) NULL,
    host_key NVARCHAR(40) NULL,
    admin_hash NVARCHAR(100) NULL,
    ready_at DATETIME2 NULL,
    created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME())`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'pf_signups') AND name = N'UX_pf_signups_token')
    CREATE UNIQUE INDEX UX_pf_signups_token ON pf_signups (token)`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'pf_signups') AND name = N'UX_pf_signups_receipt')
    CREATE UNIQUE INDEX UX_pf_signups_receipt ON pf_signups (mpesa_receipt) WHERE mpesa_receipt IS NOT NULL`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'pf_signups') AND name = N'IX_pf_signups_checkout')
    CREATE INDEX IX_pf_signups_checkout ON pf_signups (checkout_request_id)`,
  // update 60: demo schools (older tables get the columns here)
  `IF COL_LENGTH(N'pf_signups', N'demo') IS NULL ALTER TABLE pf_signups ADD demo BIT NOT NULL CONSTRAINT DF_pf_signups_demo DEFAULT 0`,
  `IF COL_LENGTH(N'pf_signups', N'expires_at') IS NULL ALTER TABLE pf_signups ADD expires_at DATETIME2 NULL`,
  `IF COL_LENGTH(N'pf_signups', N'ended_at') IS NULL ALTER TABLE pf_signups ADD ended_at DATETIME2 NULL`,
  // update 62: approval of free demos, the decision when a demo ends (convert / delete), refunds, SMS results
  ...[["approved_by", "NVARCHAR(120)"], ["approved_at", "DATETIME2"], ["outcome", "NVARCHAR(16)"], ["outcome_at", "DATETIME2"], ["outcome_by", "NVARCHAR(120)"],
    ["convert_amount", "DECIMAL(12,2)"], ["convert_status", "NVARCHAR(16)"], ["convert_checkout_id", "NVARCHAR(80)"], ["convert_receipt", "NVARCHAR(40)"],
    ["convert_started_at", "DATETIME2"], ["convert_note", "NVARCHAR(300)"], ["refund_amount", "DECIMAL(12,2)"], ["refund_status", "NVARCHAR(16)"],
    ["refund_receipt", "NVARCHAR(40)"], ["refunded_at", "DATETIME2"], ["refund_by", "NVARCHAR(120)"], ["sms_note", "NVARCHAR(300)"]]
    .map(([c, t]) => `IF COL_LENGTH(N'pf_signups', N'${c}') IS NULL ALTER TABLE pf_signups ADD ${c} ${t} NULL`),
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'pf_signups') AND name = N'IX_pf_signups_convert')
    CREATE INDEX IX_pf_signups_convert ON pf_signups (convert_checkout_id)`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'pf_signups') AND name = N'UX_pf_signups_convert_receipt')
    CREATE UNIQUE INDEX UX_pf_signups_convert_receipt ON pf_signups (convert_receipt) WHERE convert_receipt IS NOT NULL`,
  `IF OBJECT_ID(N'pf_feature_requests', N'U') IS NULL
  CREATE TABLE pf_feature_requests (
    id INT IDENTITY(1,1) PRIMARY KEY,
    tenant_key NVARCHAR(40) NOT NULL,
    school_name NVARCHAR(160) NULL,
    modules_json NVARCHAR(1000) NOT NULL,
    note NVARCHAR(1000) NULL,
    requested_by NVARCHAR(120) NULL,
    status NVARCHAR(16) NOT NULL DEFAULT N'open',
    finance_note NVARCHAR(600) NULL,
    decided_by NVARCHAR(120) NULL,
    created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME())`,
];

async function ensureSignupSchema(pool) {
  for (const q of SCHEMA) await pool.request().query(q);
}

const SIGNUP_FIELDS = {
  token: sql.NVarChar(64), school_name: sql.NVarChar(160), school_type: sql.NVarChar(30), tenant_key: sql.NVarChar(40), motto: sql.NVarChar(200),
  contact_name: sql.NVarChar(120), phone: sql.NVarChar(20), email: sql.NVarChar(160), amount: sql.Decimal(12, 2), status: sql.NVarChar(16),
  manual: sql.Bit, checkout_request_id: sql.NVarChar(80), merchant_request_id: sql.NVarChar(80), mpesa_receipt: sql.NVarChar(40),
  paid_amount: sql.Decimal(12, 2), paid_at: sql.DateTime2, confirmed_by: sql.NVarChar(120), failure_reason: sql.NVarChar(400),
  host_key: sql.NVarChar(40), admin_hash: sql.NVarChar(100), ready_at: sql.DateTime2,
  demo: sql.Bit, expires_at: sql.DateTime2, ended_at: sql.DateTime2,
  approved_by: sql.NVarChar(120), approved_at: sql.DateTime2, outcome: sql.NVarChar(16), outcome_at: sql.DateTime2, outcome_by: sql.NVarChar(120),
  convert_amount: sql.Decimal(12, 2), convert_status: sql.NVarChar(16), convert_checkout_id: sql.NVarChar(80), convert_receipt: sql.NVarChar(40),
  convert_started_at: sql.DateTime2, convert_note: sql.NVarChar(300), refund_amount: sql.Decimal(12, 2), refund_status: sql.NVarChar(16),
  refund_receipt: sql.NVarChar(40), refunded_at: sql.DateTime2, refund_by: sql.NVarChar(120), sms_note: sql.NVarChar(300),
};
const REQUEST_FIELDS = {
  tenant_key: sql.NVarChar(40), school_name: sql.NVarChar(160), modules_json: sql.NVarChar(1000), note: sql.NVarChar(1000),
  requested_by: sql.NVarChar(120), status: sql.NVarChar(16), finance_note: sql.NVarChar(600), decided_by: sql.NVarChar(120),
};
const num = (v) => (v == null ? null : Number(v));
const signupOut = (r) => r && ({ ...r, amount: num(r.amount), paid_amount: num(r.paid_amount), convert_amount: num(r.convert_amount), refund_amount: num(r.refund_amount), manual: !!r.manual, demo: !!r.demo });
const requestOut = (r) => r && ({ ...r, modules: (() => { try { const v = JSON.parse(r.modules_json || "[]"); return Array.isArray(v) ? v : []; } catch { return []; } })() });
const pick = (obj, fields) => Object.keys(obj).filter((k) => Object.prototype.hasOwnProperty.call(fields, k));

function sqlStore(pool) {
  const bind = (req, obj, fields) => { for (const k of pick(obj, fields)) req.input(k, fields[k], obj[k] === undefined ? null : obj[k]); return req; };
  return {
    async getSettings() {
      const r = await pool.request().query("SELECT settings_json FROM pf_signup_settings WHERE id = 1");
      try { return r.recordset[0] ? JSON.parse(r.recordset[0].settings_json || "{}") : {}; } catch { return {}; }
    },
    async saveSettings(value, by) {
      await pool.request().input("j", sql.NVarChar(sql.MAX), JSON.stringify(value)).input("b", sql.NVarChar(120), by || null)
        .query(`IF EXISTS (SELECT 1 FROM pf_signup_settings WHERE id = 1) UPDATE pf_signup_settings SET settings_json=@j, updated_by=@b, updated_at=SYSUTCDATETIME() WHERE id = 1
          ELSE INSERT INTO pf_signup_settings (id, settings_json, updated_by) VALUES (1, @j, @b)`);
    },
    async insertSignup(row) {
      const keys = pick(row, SIGNUP_FIELDS);
      const r = await bind(pool.request(), row, SIGNUP_FIELDS)
        .query(`INSERT INTO pf_signups (${keys.join(", ")}) OUTPUT inserted.id VALUES (${keys.map((k) => `@${k}`).join(", ")})`);
      return r.recordset[0].id;
    },
    /* onlyFrom: change only while the status is one of these (no double processing) -> true when changed */
    async updateSignup(id, patch, onlyFrom = null) {
      const keys = pick(patch, SIGNUP_FIELDS);
      if (!keys.length) return false;
      const req = bind(pool.request(), patch, SIGNUP_FIELDS).input("id", sql.Int, id);
      const from = (onlyFrom || []).map((s, i) => { req.input(`f${i}`, sql.NVarChar(16), s); return `@f${i}`; });
      try {
        const r = await req.query(`UPDATE pf_signups SET ${keys.map((k) => `${k}=@${k}`).join(", ")}, updated_at=SYSUTCDATETIME()
          WHERE id=@id${from.length ? ` AND status IN (${from.join(", ")})` : ""}`);
        return (r.rowsAffected || [0])[0] > 0;
      } catch (e) {
        if (/UX_pf_signups_receipt|UX_pf_signups_convert_receipt|duplicate key/i.test(String(e.message))) throw Object.assign(new Error("receipt already used"), { code: "DUP" });
        throw e;
      }
    },
    async getSignup(id) { return signupOut((await pool.request().input("id", sql.Int, id).query("SELECT * FROM pf_signups WHERE id=@id")).recordset[0]); },
    async signupByToken(t) { return signupOut((await pool.request().input("t", sql.NVarChar(64), t).query("SELECT * FROM pf_signups WHERE token=@t")).recordset[0]); },
    async signupByCheckout(c) { return signupOut((await pool.request().input("c", sql.NVarChar(80), c).query("SELECT TOP 1 * FROM pf_signups WHERE checkout_request_id=@c")).recordset[0]); },
    // update 62: the M-Pesa prompt for turning a demo into a real school
    async signupByConvertCheckout(c) { return signupOut((await pool.request().input("c", sql.NVarChar(80), c).query("SELECT TOP 1 * FROM pf_signups WHERE convert_checkout_id=@c")).recordset[0]); },
    async convertPrompts(newest, oldest) {
      const r = await pool.request().input("a", sql.DateTime2, newest).input("b", sql.DateTime2, oldest)
        .query("SELECT * FROM pf_signups WHERE convert_status = N'pending' AND convert_checkout_id IS NOT NULL AND convert_started_at <= @a AND convert_started_at >= @b");
      return r.recordset.map(signupOut);
    },
    async listSignups({ status, limit = 300 } = {}) {
      const req = pool.request().input("n", sql.Int, Math.min(1000, limit));
      if (status) req.input("s", sql.NVarChar(16), status);
      const r = await req.query(`SELECT TOP (@n) * FROM pf_signups ${status ? "WHERE status=@s" : ""} ORDER BY id DESC`);
      return r.recordset.map(signupOut);
    },
    /* keys and hosts held by sign-ups still going on (paid or waiting for payment in the last 30 minutes) */
    async activeSignups(since) {
      const r = await pool.request().input("d", sql.DateTime2, since)
        .query("SELECT id, tenant_key, host_key, status FROM pf_signups WHERE status IN (N'paid', N'creating', N'approval') OR (status = N'pending' AND (manual = 1 OR created_at >= @d))");
      return r.recordset;
    },
    async pendingPrompts(newest, oldest) {
      const r = await pool.request().input("a", sql.DateTime2, newest).input("b", sql.DateTime2, oldest)
        .query("SELECT * FROM pf_signups WHERE status = N'pending' AND manual = 0 AND checkout_request_id IS NOT NULL AND created_at <= @a AND created_at >= @b");
      return r.recordset.map(signupOut);
    },
    /* update 60: demo schools whose days are over and that are not suspended yet */
    async demosDue(at) {
      const r = await pool.request().input("a", sql.DateTime2, at)
        .query("SELECT * FROM pf_signups WHERE demo = 1 AND status = N'ready' AND ended_at IS NULL AND expires_at IS NOT NULL AND expires_at <= @a");
      return r.recordset.map(signupOut);
    },
    /* update 60: one demo school per phone number (a demo that did not go through does not count) */
    async demoByPhone(phone, since) {
      const r = await pool.request().input("p", sql.NVarChar(20), phone).input("d", sql.DateTime2, since)
        .query("SELECT TOP 1 * FROM pf_signups WHERE demo = 1 AND phone = @p AND status NOT IN (N'failed', N'cancelled', N'declined') AND created_at >= @d ORDER BY id DESC");
      return signupOut(r.recordset[0]);
    },
    async signupByTenant(key) {
      const r = await pool.request().input("k", sql.NVarChar(40), key)
        .query("SELECT TOP 1 * FROM pf_signups WHERE tenant_key = @k AND status IN (N'creating', N'ready') ORDER BY id DESC");
      return signupOut(r.recordset[0]);
    },
    async insertRequest(row) {
      const keys = pick(row, REQUEST_FIELDS);
      const r = await bind(pool.request(), row, REQUEST_FIELDS)
        .query(`INSERT INTO pf_feature_requests (${keys.join(", ")}) OUTPUT inserted.id VALUES (${keys.map((k) => `@${k}`).join(", ")})`);
      return r.recordset[0].id;
    },
    async updateRequest(id, patch) {
      const keys = pick(patch, REQUEST_FIELDS);
      if (!keys.length) return;
      await bind(pool.request(), patch, REQUEST_FIELDS).input("id", sql.Int, id)
        .query(`UPDATE pf_feature_requests SET ${keys.map((k) => `${k}=@${k}`).join(", ")}, updated_at=SYSUTCDATETIME() WHERE id=@id`);
    },
    async getRequest(id) { return requestOut((await pool.request().input("id", sql.Int, id).query("SELECT * FROM pf_feature_requests WHERE id=@id")).recordset[0]); },
    async listRequests({ tenant, status, limit = 300 } = {}) {
      const req = pool.request().input("n", sql.Int, Math.min(1000, limit));
      const where = [];
      if (tenant) { req.input("t", sql.NVarChar(40), tenant); where.push("tenant_key=@t"); }
      if (status) { req.input("s", sql.NVarChar(16), status); where.push("status=@s"); }
      const r = await req.query(`SELECT TOP (@n) * FROM pf_feature_requests ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC`);
      return r.recordset.map(requestOut);
    },
  };
}

function memoryStore() {
  let settings = {};
  const signups = [];
  const requests = [];
  let sid = 0; let rid = 0;
  const copy = (x) => (x ? JSON.parse(JSON.stringify(x)) : x);
  const DATES = ["paid_at", "created_at", "ready_at", "expires_at", "ended_at", "approved_at", "outcome_at", "convert_started_at", "refunded_at"];
  const out = (r) => { if (!r) return r; const o = { ...copy(r), demo: !!r.demo }; for (const d of DATES) o[d] = r[d] || null; return o; };
  return {
    async getSettings() { return copy(settings); },
    async saveSettings(v) { settings = copy(v); },
    async insertSignup(row) { sid += 1; signups.push({ id: sid, status: "pending", manual: false, created_at: new Date(), ...row }); return sid; },
    async updateSignup(id, patch, onlyFrom = null) {
      const r = signups.find((x) => x.id === id);
      if (!r || (onlyFrom && !onlyFrom.includes(r.status))) return false;
      if (patch.mpesa_receipt && signups.some((x) => x.id !== id && x.mpesa_receipt === patch.mpesa_receipt)) throw Object.assign(new Error("receipt already used"), { code: "DUP" });
      if (patch.convert_receipt && signups.some((x) => x.id !== id && x.convert_receipt === patch.convert_receipt)) throw Object.assign(new Error("receipt already used"), { code: "DUP" });
      Object.assign(r, patch, { updated_at: new Date() });
      return true;
    },
    async getSignup(id) { return out(signups.find((x) => x.id === id)); },
    async signupByToken(t) { return out(signups.find((x) => x.token === t)); },
    async signupByCheckout(c) { return out(signups.find((x) => x.checkout_request_id === c)); },
    async signupByConvertCheckout(c) { return out(signups.find((x) => x.convert_checkout_id === c)); },
    async convertPrompts(newest, oldest) {
      return signups.filter((x) => x.convert_status === "pending" && x.convert_checkout_id && new Date(x.convert_started_at) <= newest && new Date(x.convert_started_at) >= oldest).map(out);
    },
    async listSignups({ status } = {}) { return signups.filter((x) => !status || x.status === status).slice().reverse().map(out); },
    async activeSignups(since) {
      return signups.filter((x) => ["paid", "creating", "approval"].includes(x.status) || (x.status === "pending" && (x.manual || new Date(x.created_at) >= since)))
        .map((x) => ({ id: x.id, tenant_key: x.tenant_key, host_key: x.host_key, status: x.status }));
    },
    async pendingPrompts(newest, oldest) {
      return signups.filter((x) => x.status === "pending" && !x.manual && x.checkout_request_id && new Date(x.created_at) <= newest && new Date(x.created_at) >= oldest).map(out);
    },
    async demosDue(at) { return signups.filter((x) => x.demo && x.status === "ready" && !x.ended_at && x.expires_at && new Date(x.expires_at) <= at).map(out); },
    async demoByPhone(phone, since) { return out(signups.slice().reverse().find((x) => x.demo && x.phone === phone && !["failed", "cancelled", "declined"].includes(x.status) && new Date(x.created_at) >= since)); },
    async signupByTenant(key) { return out(signups.slice().reverse().find((x) => x.tenant_key === key && ["creating", "ready"].includes(x.status))); },
    async insertRequest(row) { rid += 1; requests.push({ id: rid, status: "open", created_at: new Date(), ...row }); return rid; },
    async updateRequest(id, patch) { const r = requests.find((x) => x.id === id); if (r) Object.assign(r, patch, { updated_at: new Date() }); },
    async getRequest(id) { return requestOut(copy(requests.find((x) => x.id === id))); },
    async listRequests({ tenant, status } = {}) { return requests.filter((x) => (!tenant || x.tenant_key === tenant) && (!status || x.status === status)).slice().reverse().map((x) => requestOut(copy(x))); },
    _signups: signups,
  };
}

module.exports = { SCHEMA, ensureSignupSchema, sqlStore, memoryStore };
