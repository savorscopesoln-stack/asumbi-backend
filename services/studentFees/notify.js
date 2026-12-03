/**
 * Student notifications for the fees module.
 *
 *  • In-app: a row in the existing Notifications table, so it shows in the student's
 *    Notifications inbox. The table's column names are read once per school from
 *    INFORMATION_SCHEMA, so this works with the table your ensureSchema already creates.
 *  • SMS (optional, off unless "Also send SMS" is on in Fees ▸ Locks & notices):
 *    Africa's Talking — AT_USERNAME, AT_API_KEY, AT_SENDER_ID (optional), AT_ENV=sandbox|production.
 *    To reuse the SMS sender you already have, replace sendSms() below with a call to it.
 *
 * Notifications never throw: a failed SMS must not undo a confirmed payment.
 */
const sql = require("mssql");
const { tenantEnv, normalizeKePhone } = require("./util");

const columnCache = new Map(); // tenant → column map | null

const CANDIDATES = {
  recipient: ["userId", "user_id", "recipientId", "recipient_id", "targetUserId", "target_user_id", "studentId", "student_id"],
  role: ["userRole", "user_role", "recipientRole", "recipient_role", "recipientType", "recipient_type", "targetRole", "target_role", "role", "audience"],
  title: ["title", "subject", "heading"],
  message: ["message", "body", "content", "text"],
  link: ["link", "url", "href", "actionUrl", "action_url"],
  type: ["type", "category", "kind"],
  createdByName: ["createdByName", "created_by_name", "senderName", "sender_name"],
};

async function notificationColumns(pool, tenant) {
  if (columnCache.has(tenant)) return columnCache.get(tenant);
  let map = null;
  try {
    const r = await pool.request().query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'Notifications'`
    );
    const have = new Map(r.recordset.map((x) => [x.COLUMN_NAME.toLowerCase(), x.COLUMN_NAME]));
    const find = (list) => list.map((n) => have.get(n.toLowerCase())).find(Boolean) || null;
    map = Object.fromEntries(Object.entries(CANDIDATES).map(([k, list]) => [k, find(list)]));
    if (!map.recipient || !map.message) {
      console.warn(`[fees] Notifications table in "${tenant}" has no recognisable recipient/message column — in-app fee notices are off. Edit services/studentFees/notify.js to match it.`);
      map = null;
    }
  } catch (e) {
    console.warn(`[fees] could not read Notifications columns for "${tenant}":`, e.message);
    map = null;
  }
  columnCache.set(tenant, map);
  return map;
}

async function sendSms(tenant, to, message) {
  const username = tenantEnv(tenant, "AT_USERNAME");
  const apiKey = tenantEnv(tenant, "AT_API_KEY");
  const phone = normalizeKePhone(to);
  if (!username || !apiKey || !phone) return { sent: false, reason: !phone ? "no valid phone" : "SMS not configured" };
  const sandbox = tenantEnv(tenant, "AT_ENV", username === "sandbox" ? "sandbox" : "production") === "sandbox";
  const url = sandbox ? "https://api.sandbox.africastalking.com/version1/messaging" : "https://api.africastalking.com/version1/messaging";
  const form = { username, to: "+" + phone, message };
  const from = tenantEnv(tenant, "AT_SENDER_ID");
  if (from) form.from = from;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { apiKey, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    });
    return { sent: res.ok };
  } catch (e) {
    console.warn("[fees] SMS failed:", e.message);
    return { sent: false, reason: e.message };
  }
}

function createNotifier({ pool, tenant, io } = {}) {
  return {
    /** student: { id, phone }  notice: { title, message, link, sms } */
    async notifyStudent(student, { title, message, link = "/student/fees", sms = false, smsText }) {
      if (!student || !student.id) return;
      try {
        const cols = pool ? await notificationColumns(pool, tenant) : null;
        if (cols) {
          const req = pool.request();
          const names = [];
          const vals = [];
          const add = (col, type, value) => {
            if (!col) return;
            const p = `p${names.length}`;
            names.push(`[${col}]`);
            vals.push(`@${p}`);
            req.input(p, type, value);
          };
          add(cols.recipient, sql.Int, student.id);
          add(cols.role, sql.NVarChar(40), "student");
          add(cols.title, sql.NVarChar(200), title);
          add(cols.message, sql.NVarChar(sql.MAX), message);
          add(cols.link, sql.NVarChar(300), link);
          add(cols.type, sql.NVarChar(40), "fees");
          add(cols.createdByName, sql.NVarChar(100), "Fees office");
          await req.query(`INSERT INTO Notifications (${names.join(", ")}) VALUES (${vals.join(", ")})`);
        }
        // No socket push: server.js only has whole-school rooms (tenant:<key>), and a fee notice
        // broadcast there would reach every signed-in user. The inbox and the Fees page poll.
        void io;
      } catch (e) {
        console.warn("[fees] in-app notice failed:", e.message);
      }
      if (sms && student.phone) await sendSms(tenant, student.phone, smsText || `${title}. ${message}`.slice(0, 300));
    },
  };
}

/** For tests / scripts: a notifier that only records what it would send. */
function createMemoryNotifier() {
  const sent = [];
  return { sent, async notifyStudent(student, notice) { sent.push({ studentId: student && student.id, ...notice }); } };
}

module.exports = { createNotifier, createMemoryNotifier, sendSms, _columnCache: columnCache };
