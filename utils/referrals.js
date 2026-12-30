const sql = require("mssql");
const crypto = require("crypto");

/* =========================================================================
   REFERRALS (schools, Teacher Docs teachers, and Finance partner codes)
   One engine for every "share your Doravo link" surface:
     - every school gets a code (REF-<TENANT>) shown in its Billing page;
     - every Teacher Docs teacher gets a code (REF-T<id>) in My account;
     - Finance can mint partner/campaign codes in the Referrals desk.
   The shared link is <site>/?ref=CODE (or /start-school?ref=CODE,
   /schemes?ref=CODE). The browser tracker remembers the code (first touch,
   30 days) and sends it with page views, the school sign-up and the
   Teacher Docs sign-up; the SERVER records the events, so they cannot be
   spoofed from the client:
     click     -> a page view / link click carrying the code (linkAudit beacon)
     signup    -> a Teacher Docs account created, or a school sign-up started
     conversion-> the school paid (or demo converted), or the teacher's first
                  paid document. A conversion creates a PENDING reward.
   Rewards are never paid automatically: Finance approves them in the desk,
   then either pays by M-Pesa (records the code) or, for a teacher, credits
   the Doravo wallet. Amounts (KES, env-tunable):
     REFERRAL_SCHOOL_REWARD_KES   default 1000 (per converted school)
     REFERRAL_TEACHER_REWARD_KES  default 100  (per converted teacher)
   Everything lives in the Finance HOME tenant database (the same pool as
   doravo_link_audit) and every write is best-effort: a referral hiccup
   never blocks a sign-up or a payment.
========================================================================= */

const clean = (v, max = 200) => String(v == null ? "" : v).trim().slice(0, max);
const cleanCode = (v) => clean(v, 60).toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 60);
const money = (v) => Math.round(Number(v || 0) * 100) / 100;

function rewardAmounts() {
  // Finance > Settings & keys values win over the environment (systemSettings).
  const SS = require("./systemSettings");
  const school = Number(SS.resolveSync("default", "REFERRAL_SCHOOL_REWARD_KES", "1000"));
  const teacher = Number(SS.resolveSync("default", "REFERRAL_TEACHER_REWARD_KES", "100"));
  return {
    school: Number.isFinite(school) && school >= 0 ? money(school) : 1000,
    teacher: Number.isFinite(teacher) && teacher >= 0 ? money(teacher) : 100,
  };
}
const rewardFor = (referredType) => (referredType === "school" ? rewardAmounts().school : rewardAmounts().teacher);

const rand = (n) => crypto.randomBytes(Math.ceil(n / 2)).toString("hex").slice(0, n).toUpperCase();
function slugOf(label, fallback = "PARTNER") {
  const s = clean(label, 40).toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24);
  return s || fallback;
}
function codeForOwner(ownerType, ownerId, label) {
  const id = clean(ownerId, 80);
  if (ownerType === "school") return `REF-${id.toUpperCase().replace(/[^A-Z0-9_-]/g, "")}`.slice(0, 60);
  if (ownerType === "teacher") {
    const digits = id.replace(/\D/g, "");
    return digits ? `REF-T${digits}` : `REF-T-${rand(4)}`;
  }
  return `REF-${slugOf(label)}-${rand(4)}`;
}

const SCHEMA_SQL = `
  IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='referral_codes' AND xtype='U')
  CREATE TABLE referral_codes (
    id INT IDENTITY(1,1) PRIMARY KEY,
    code NVARCHAR(60) NOT NULL,
    owner_type NVARCHAR(20) NOT NULL,
    owner_id NVARCHAR(120) NULL,
    owner_label NVARCHAR(200) NULL,
    owner_contact NVARCHAR(160) NULL,
    target_path NVARCHAR(120) NOT NULL DEFAULT '/',
    active BIT NOT NULL DEFAULT 1,
    clicks INT NOT NULL DEFAULT 0,
    signups INT NOT NULL DEFAULT 0,
    conversions INT NOT NULL DEFAULT 0,
    created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
  );
  IF NOT EXISTS (SELECT * FROM sysindexes WHERE id=OBJECT_ID(N'referral_codes') AND name=N'UX_referral_codes_code')
    CREATE UNIQUE INDEX UX_referral_codes_code ON referral_codes(code);
  IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='referral_events' AND xtype='U')
  CREATE TABLE referral_events (
    id INT IDENTITY(1,1) PRIMARY KEY,
    code_id INT NULL,
    code NVARCHAR(60) NULL,
    event_type NVARCHAR(20) NOT NULL,
    visitor_id NVARCHAR(90) NULL,
    referred_type NVARCHAR(20) NULL,
    referred_key NVARCHAR(160) NULL,
    referred_label NVARCHAR(200) NULL,
    detail NVARCHAR(MAX) NULL,
    created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
  );
  IF NOT EXISTS (SELECT * FROM sysindexes WHERE id=OBJECT_ID(N'referral_events') AND name=N'UX_referral_events_once')
    CREATE UNIQUE INDEX UX_referral_events_once ON referral_events(code_id, event_type, referred_key) WHERE code_id IS NOT NULL AND referred_key IS NOT NULL;
  IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='referral_rewards' AND xtype='U')
  CREATE TABLE referral_rewards (
    id INT IDENTITY(1,1) PRIMARY KEY,
    code_id INT NULL,
    code NVARCHAR(60) NULL,
    owner_type NVARCHAR(20) NULL,
    owner_id NVARCHAR(120) NULL,
    owner_label NVARCHAR(200) NULL,
    owner_contact NVARCHAR(160) NULL,
    amount_kes DECIMAL(18,2) NOT NULL DEFAULT 0,
    referred_type NVARCHAR(20) NULL,
    referred_key NVARCHAR(160) NULL,
    referred_label NVARCHAR(200) NULL,
    status NVARCHAR(20) NOT NULL DEFAULT 'pending',
    payout_ref NVARCHAR(80) NULL,
    decided_by NVARCHAR(120) NULL,
    decided_at DATETIME2 NULL,
    detail NVARCHAR(MAX) NULL,
    created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
  );
  IF NOT EXISTS (SELECT * FROM sysindexes WHERE id=OBJECT_ID(N'referral_rewards') AND name=N'UX_referral_rewards_once')
    CREATE UNIQUE INDEX UX_referral_rewards_once ON referral_rewards(code_id, referred_type, referred_key) WHERE code_id IS NOT NULL AND referred_key IS NOT NULL;
`;

const ensured = new WeakSet();
async function ensureReferralSchema(pool) {
  if (!pool || ensured.has(pool)) return;
  await pool.request().query(SCHEMA_SQL);
  ensured.add(pool);
}

async function codeRow(pool, code) {
  const c = cleanCode(code);
  if (!c) return null;
  const r = await pool.request().input("c", sql.NVarChar, c).query(`SELECT TOP 1 * FROM referral_codes WHERE code = @c`);
  return r.recordset[0] || null;
}

async function ensureOwnerCode(pool, { ownerType, ownerId, ownerLabel, ownerContact, targetPath } = {}) {
  await ensureReferralSchema(pool);
  const type = clean(ownerType, 20);
  const oid = clean(ownerId, 120);
  if (!["school", "teacher", "partner"].includes(type) || !oid) return null;
  const existing = await pool.request()
    .input("t", sql.NVarChar, type).input("o", sql.NVarChar, oid)
    .query(`SELECT TOP 1 * FROM referral_codes WHERE owner_type = @t AND owner_id = @o ORDER BY id ASC`);
  if (existing.recordset[0]) return existing.recordset[0];
  const code = codeForOwner(type, oid, ownerLabel) || `REF-${rand(6)}`;
  const clash = await codeRow(pool, code);
  const finalCode = clash ? `${code}-${rand(4)}`.slice(0, 60) : code;
  await pool.request()
    .input("code", sql.NVarChar, finalCode)
    .input("t", sql.NVarChar, type)
    .input("o", sql.NVarChar, oid)
    .input("label", sql.NVarChar, clean(ownerLabel, 200) || null)
    .input("contact", sql.NVarChar, clean(ownerContact, 160) || null)
    .input("path", sql.NVarChar, clean(targetPath, 120).startsWith("/") ? clean(targetPath, 120) : "/")
    .query(`INSERT INTO referral_codes (code, owner_type, owner_id, owner_label, owner_contact, target_path) VALUES (@code, @t, @o, @label, @contact, @path)`);
  return codeRow(pool, finalCode);
}

async function createPartnerCode(pool, { label, contact, targetPath } = {}) {
  await ensureReferralSchema(pool);
  const code = codeForOwner("partner", rand(6), label);
  await pool.request()
    .input("code", sql.NVarChar, code)
    .input("label", sql.NVarChar, clean(label, 200) || "Partner")
    .input("contact", sql.NVarChar, clean(contact, 160) || null)
    .input("path", sql.NVarChar, clean(targetPath, 120).startsWith("/") ? clean(targetPath, 120) : "/start-school")
    .query(`INSERT INTO referral_codes (code, owner_type, owner_id, owner_label, owner_contact, target_path) VALUES (@code, 'partner', NULL, @label, @contact, @path)`);
  return codeRow(pool, code);
}

/* Self-referral guard: the owner cannot earn from themselves. */
function isSelfReferral(row, { referredType, referredKey, guardContact } = {}) {
  if (!row) return true;
  const key = clean(referredKey, 160).toLowerCase();
  if (row.owner_type === "teacher" && referredType === "teacher") {
    const digits = String(row.owner_id || "").replace(/\D/g, "");
    if (digits && key.includes(digits)) return true;
  }
  if (row.owner_type === "school" && referredType === "school") {
    const tenant = clean(row.owner_id, 120).toLowerCase();
    if (tenant && key === tenant) return true;
    if (tenant && key.includes(`:${tenant}`)) return true;
  }
  const contact = clean(row.owner_contact, 160).toLowerCase().replace(/[\s-]/g, "");
  const guard = clean(guardContact, 160).toLowerCase().replace(/[\s-]/g, "");
  if (contact && guard && (contact === guard || (contact.length >= 9 && guard.slice(-9) === contact.slice(-9) && /\d/.test(contact)))) return true;
  return false;
}

async function insertEvent(pool, { row, eventType, visitorId, referredType, referredKey, referredLabel, detail }) {
  try {
    await pool.request()
      .input("cid", sql.Int, row ? row.id : null)
      .input("code", sql.NVarChar, row ? row.code : null)
      .input("et", sql.NVarChar, eventType)
      .input("vid", sql.NVarChar, clean(visitorId, 90) || null)
      .input("rt", sql.NVarChar, clean(referredType, 20) || null)
      .input("rk", sql.NVarChar, clean(referredKey, 160) || null)
      .input("rl", sql.NVarChar, clean(referredLabel, 200) || null)
      .input("d", sql.NVarChar, detail ? JSON.stringify(detail).slice(0, 2000) : null)
      .query(`INSERT INTO referral_events (code_id, code, event_type, visitor_id, referred_type, referred_key, referred_label, detail)
              VALUES (@cid, @code, @et, @vid, @rt, @rk, @rl, @d)`);
    return true;
  } catch (e) {
    if (/UX_referral_events_once|duplicate|unique/i.test(String(e.message || ""))) return false;
    throw e;
  }
}

async function bump(pool, codeId, column) {
  if (!codeId || !["clicks", "signups", "conversions"].includes(column)) return;
  await pool.request().input("id", sql.Int, codeId)
    .query(`UPDATE referral_codes SET ${column} = ${column} + 1, updated_at = SYSUTCDATETIME() WHERE id = @id`);
}

async function recordClick(pool, { code, visitorId } = {}) {
  try {
    await ensureReferralSchema(pool);
    const row = await codeRow(pool, code);
    if (!row || !row.active) return null;
    await insertEvent(pool, { row, eventType: "click", visitorId });
    await bump(pool, row.id, "clicks");
    return row;
  } catch (e) { console.error("[referrals] click failed:", e.message); return null; }
}

async function attribute(pool, { code, visitorId, referredType, referredKey, referredLabel, guardContact, detail } = {}) {
  try {
    await ensureReferralSchema(pool);
    const row = await codeRow(pool, code);
    if (!row || !row.active) return null;
    if (isSelfReferral(row, { referredType, referredKey, guardContact })) return null;
    const fresh = await insertEvent(pool, { row, eventType: "signup", visitorId, referredType, referredKey, referredLabel, detail });
    if (fresh) await bump(pool, row.id, "signups");
    return { row, fresh };
  } catch (e) { console.error("[referrals] signup failed:", e.message); return null; }
}

/* Conversion: the referred school paid / converted, or the teacher paid for
   their first document. `code` may be omitted when the signup event already
   recorded it — the code is then read back from that event. */
async function attributeConversion(pool, { code, visitorId, referredType, referredKey, referredLabel, guardContact, detail } = {}) {
  try {
    await ensureReferralSchema(pool);
    let row = code ? await codeRow(pool, code) : null;
    if (!row && referredKey) {
      const r = await pool.request().input("rk", sql.NVarChar, clean(referredKey, 160))
        .query(`SELECT TOP 1 c.* FROM referral_events e JOIN referral_codes c ON c.id = e.code_id
                WHERE e.event_type = 'signup' AND e.referred_key = @rk ORDER BY e.id ASC`);
      row = r.recordset[0] || null;
    }
    if (!row || !row.active) return null;
    if (isSelfReferral(row, { referredType, referredKey, guardContact })) return null;
    const fresh = await insertEvent(pool, { row, eventType: "conversion", visitorId, referredType, referredKey, referredLabel, detail });
    if (!fresh) return { row, fresh: false, reward: null };
    await bump(pool, row.id, "conversions");
    const amount = rewardFor(referredType);
    let reward = null;
    if (amount > 0) {
      await pool.request()
        .input("cid", sql.Int, row.id)
        .input("code", sql.NVarChar, row.code)
        .input("ot", sql.NVarChar, row.owner_type)
        .input("oid", sql.NVarChar, row.owner_id || null)
        .input("ol", sql.NVarChar, row.owner_label || null)
        .input("oc", sql.NVarChar, row.owner_contact || null)
        .input("amt", sql.Decimal(18, 2), amount)
        .input("rt", sql.NVarChar, clean(referredType, 20))
        .input("rk", sql.NVarChar, clean(referredKey, 160))
        .input("rl", sql.NVarChar, clean(referredLabel, 200) || null)
        .query(`INSERT INTO referral_rewards (code_id, code, owner_type, owner_id, owner_label, owner_contact, amount_kes, referred_type, referred_key, referred_label)
                VALUES (@cid, @code, @ot, @oid, @ol, @oc, @amt, @rt, @rk, @rl)`);
      const r = await pool.request().input("cid", sql.Int, row.id).input("rk", sql.NVarChar, clean(referredKey, 160))
        .query(`SELECT TOP 1 * FROM referral_rewards WHERE code_id = @cid AND referred_key = @rk ORDER BY id DESC`);
      reward = r.recordset[0] || null;
    }
    return { row, fresh: true, reward };
  } catch (e) { console.error("[referrals] conversion failed:", e.message); return null; }
}

async function homePool() {
  const LA = require("./linkAudit");
  return LA.homePool();
}
const withHome = (fn) => async (args) => {
  try { return await fn(await homePool(), args || {}); }
  catch (e) { console.error("[referrals] home pool failed:", e.message); return null; }
};

const codeView = (r) => r && ({
  id: r.id, code: r.code, ownerType: r.owner_type, ownerId: r.owner_id || "", ownerLabel: r.owner_label || "",
  ownerContact: r.owner_contact || "", targetPath: r.target_path || "/", active: !!r.active,
  clicks: Number(r.clicks || 0), signups: Number(r.signups || 0), conversions: Number(r.conversions || 0),
  createdAt: r.created_at, updatedAt: r.updated_at,
});
const rewardView = (r) => r && ({
  id: r.id, code: r.code, ownerType: r.owner_type, ownerId: r.owner_id || "", ownerLabel: r.owner_label || "",
  ownerContact: r.owner_contact || "", amount: Number(r.amount_kes || 0),
  referredType: r.referred_type || "", referredKey: r.referred_key || "", referredLabel: r.referred_label || "",
  status: r.status, payoutRef: r.payout_ref || "", decidedBy: r.decided_by || "", decidedAt: r.decided_at || null,
  createdAt: r.created_at,
});
const eventView = (r) => r && ({
  id: r.id, code: r.code || "", eventType: r.event_type, visitorId: r.visitor_id || "",
  referredType: r.referred_type || "", referredKey: r.referred_key || "", referredLabel: r.referred_label || "",
  createdAt: r.created_at,
});

module.exports = {
  SCHEMA_SQL, rewardAmounts, rewardFor, codeForOwner, slugOf, cleanCode, isSelfReferral,
  ensureReferralSchema, codeRow, ensureOwnerCode, createPartnerCode,
  recordClick, attribute, attributeConversion,
  recordClickHome: withHome(recordClick),
  attributeHome: withHome(attribute),
  attributeConversionHome: withHome(attributeConversion),
  ensureOwnerCodeHome: withHome(ensureOwnerCode),
  homePool, codeView, rewardView, eventView,
};
