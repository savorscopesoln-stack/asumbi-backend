const sql = require("mssql");

/* =========================================================================
   SMS QUOTA  (decision M9: SMS stays in Core with a per-school monthly allowance)

   The allowance lives on the school's "core" licence row: tenant_modules.limits_json.smsMonthlyQuota
   (set by a plan or by Finance; missing / 0 / not a number = no limit, which is today's behaviour).
   Usage is counted per calendar month (East Africa Time) in sms_usage, one row per month.

   reserveSms() counts one message BEFORE it is sent, atomically (two broadcasts at once cannot both take the
   last message); refundSms() gives it back when the provider refused it. Every read/write problem lets the
   SMS through: a counting glitch must never stop a school's messages. Only a known, reached allowance blocks.
========================================================================= */
const EAT_OFFSET_MS = 3 * 3600 * 1000;
const periodOf = (now = Date.now()) => new Date(now + EAT_OFFSET_MS).toISOString().slice(0, 7); // "2026-11"

function cleanQuota(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

async function readQuota(pool) {
  try {
    const r = await pool.request().query(`
      IF OBJECT_ID('tenant_modules', 'U') IS NULL SELECT CAST(NULL AS NVARCHAR(MAX)) AS limits_json
      ELSE SELECT TOP 1 limits_json FROM tenant_modules WHERE module_key = 'core'`);
    const txt = r.recordset && r.recordset[0] && r.recordset[0].limits_json;
    if (!txt) return null;
    const limits = JSON.parse(txt);
    return cleanQuota(limits && limits.smsMonthlyQuota);
  } catch { return null; }
}

const ENSURE = `
  IF OBJECT_ID('sms_usage', 'U') IS NULL
    CREATE TABLE sms_usage (period CHAR(7) NOT NULL PRIMARY KEY, sent INT NOT NULL DEFAULT 0, updatedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME());`;

/* -> { ok: true, quota, used } or { ok: false, quota, used } when this month's allowance is used up. */
async function reserveSms(pool, { now = Date.now() } = {}) {
  if (!pool || typeof pool.request !== "function") return { ok: true, quota: null, used: null };
  const quota = await readQuota(pool);
  const period = periodOf(now);
  try {
    const r = await pool.request()
      .input("p", sql.Char(7), period)
      .input("q", sql.Int, quota)
      .query(`${ENSURE}
        IF NOT EXISTS (SELECT 1 FROM sms_usage WITH (UPDLOCK, HOLDLOCK) WHERE period = @p)
          INSERT INTO sms_usage (period, sent) VALUES (@p, 0);
        UPDATE sms_usage SET sent = sent + 1, updatedAt = SYSUTCDATETIME()
          OUTPUT INSERTED.sent AS used
          WHERE period = @p AND (@q IS NULL OR sent < @q);`);
    const row = r.recordset && r.recordset[0];
    if (row) return { ok: true, quota, used: Number(row.used) };
    return { ok: false, quota, used: quota };
  } catch (err) {
    console.error("SMS QUOTA (letting the message through):", err.message);
    return { ok: true, quota, used: null };
  }
}

async function refundSms(pool, { now = Date.now() } = {}) {
  if (!pool || typeof pool.request !== "function") return;
  try {
    await pool.request().input("p", sql.Char(7), periodOf(now))
      .query(`IF OBJECT_ID('sms_usage', 'U') IS NOT NULL UPDATE sms_usage SET sent = sent - 1 WHERE period = @p AND sent > 0`);
  } catch { /* best effort */ }
}

/* For screens: this month's usage and the allowance (null = no limit). */
async function smsUsage(pool, { now = Date.now() } = {}) {
  const period = periodOf(now);
  const quota = await readQuota(pool);
  let used = 0;
  try {
    const r = await pool.request().input("p", sql.Char(7), period)
      .query(`IF OBJECT_ID('sms_usage', 'U') IS NULL SELECT 0 AS sent ELSE SELECT ISNULL((SELECT sent FROM sms_usage WHERE period = @p), 0) AS sent`);
    used = Number(r.recordset && r.recordset[0] && r.recordset[0].sent) || 0;
  } catch { used = 0; }
  return { period, used, quota, remaining: quota == null ? null : Math.max(0, quota - used) };
}

const quotaReachedMessage = (quota) =>
  `This month's SMS allowance (${quota} messages) is used up. Contact Doravo to add more.`;

module.exports = { reserveSms, refundSms, smsUsage, periodOf, cleanQuota, quotaReachedMessage };
