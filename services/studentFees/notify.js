/**
 * Student notifications for the fees module.
 *
 *  • In-app: a row in Notifications (recipientSource 'Students') via utils/notify.js, so it shows
 *    in the student's Notifications inbox and bell.
 *  • SMS (optional, off unless "Also send SMS" is on in Fees ▸ Locks & notices): the shared sender
 *    in services/notificationChannels.js, to the student's phone and the guardian phones from
 *    admission.
 *
 * Notifications never throw: a failed SMS must not undo a confirmed payment.
 */
const sql = require("mssql");
// Loaded lazily: utils/notify pulls in config/db, which needs DB env vars at require time.
const notifyOne = (...a) => require("../../utils/notify").notifyOne(...a);
const channels = { sendSms: (...a) => require("../notificationChannels").sendSms(...a) };
const { tenantEnv, normalizeKePhone } = require("./util");
const { reserveSms, refundSms, quotaReachedMessage } = require("../../utils/smsQuota");

/* Round 8 fix. Fee notices used to guess the Notifications column names and never wrote
   recipientSource, which is NOT NULL in the schema ensureSchema creates and is what the inbox
   filters on (recipientSource = 'Students'). Every fee notice was therefore either rejected by
   the database or stored invisibly. They now go through utils/notify.js like every other module.
   SMS used to read only the AT_* environment variables; it now uses services/notificationChannels
   (Notification Settings page first, then .env; Africa's Talking or Twilio; the monthly SMS
   allowance) and also texts the parent/guardian phone recorded at admission. */

async function guardianPhones(pool, studentId) {
  try {
    const r = await pool.request().input("sid", sql.Int, studentId).query(`
      IF OBJECT_ID(N'student_admission_details', N'U') IS NOT NULL
        SELECT guardian1_phone, guardian2_phone, guardian3_phone FROM student_admission_details WHERE student_id = @sid
      ELSE SELECT TOP 0 CAST(NULL AS NVARCHAR(30)) AS guardian1_phone, CAST(NULL AS NVARCHAR(30)) AS guardian2_phone, CAST(NULL AS NVARCHAR(30)) AS guardian3_phone`);
    const row = (r.recordset || [])[0];
    return row ? [row.guardian1_phone, row.guardian2_phone, row.guardian3_phone] : [];
  } catch (e) {
    return [];
  }
}

/** Distinct valid Kenyan numbers: the student's own phone first, then the guardians'. */
function smsTargets(list) {
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const n = normalizeKePhone(raw);
    if (n && !seen.has(n)) { seen.add(n); out.push(raw); }
  }
  return out;
}

/** Legacy path kept for schools configured only with per-school AT_USERNAME_<SCHOOL> variables. */
async function legacyAtSend(tenant, phone, message, pool) {
  const username = tenantEnv(tenant, "AT_USERNAME");
  const apiKey = tenantEnv(tenant, "AT_API_KEY");
  if (!username || !apiKey) return { sent: false, reason: "SMS not configured" };
  const slot = await reserveSms(pool);
  if (!slot.ok) return { sent: false, reason: quotaReachedMessage(slot.quota) };
  const sandbox = tenantEnv(tenant, "AT_ENV", username === "sandbox" ? "sandbox" : "production") === "sandbox";
  const url = sandbox ? "https://api.sandbox.africastalking.com/version1/messaging" : "https://api.africastalking.com/version1/messaging";
  const form = { username, to: "+" + phone, message };
  const from = tenantEnv(tenant, "AT_SENDER_ID");
  if (from) form.from = from;
  try {
    const res = await fetch(url, { method: "POST", headers: { apiKey, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
    if (!res.ok) await refundSms(pool);
    return { sent: res.ok };
  } catch (e) {
    await refundSms(pool);
    return { sent: false, reason: e.message };
  }
}

async function sendSms(tenant, to, message, pool) {
  const phone = normalizeKePhone(to);
  if (!phone) return { sent: false, reason: "no valid phone" };
  try {
    // Shared sender: Notification Settings page, then .env; applies reserveSms(pool) / refundSms(pool).
    const out = await channels.sendSms({ to: "+" + phone, message }, pool);
    if (out && out.skipped) return legacyAtSend(tenant, phone, message, pool);
    if (out && !out.ok) console.warn("[fees] SMS not sent:", out.reason);
    return { sent: !!(out && out.ok), reason: out && out.reason };
  } catch (e) {
    console.warn("[fees] SMS failed:", e.message);
    return { sent: false, reason: e.message };
  }
}

function createNotifier({ pool, tenant } = {}) {
  return {
    /** student: { id, phone }  notice: { title, message, link, sms } */
    async notifyStudent(student, { title, message, link = "/student/fees", sms = false, smsText }) {
      if (!student || !student.id) return;
      if (pool) {
        await notifyOne(pool, student.id, "Students", {
          title, message, link, type: "fees", createdByName: "Fees office",
        }); // never throws
      }
      if (sms && pool) {
        const targets = smsTargets([student.phone, ...(await guardianPhones(pool, student.id))]);
        const text = smsText || `${title}. ${message}`.slice(0, 300);
        for (const to of targets) await sendSms(tenant, to, text, pool);
      }
    },
  };
}

/** For tests / scripts: a notifier that only records what it would send. */
function createMemoryNotifier() {
  const sent = [];
  return { sent, async notifyStudent(student, notice) { sent.push({ studentId: student && student.id, ...notice }); } };
}

module.exports = { createNotifier, createMemoryNotifier, sendSms, smsTargets };
