const sql = require("mssql");
const { createRepo } = require("../services/studentFees/repo");
const { createFeesService } = require("../services/studentFees/service");
const channels = require("../services/notificationChannels");
const quota = require("../utils/smsQuota");
const { tenantEnv } = require("../services/studentFees/util");

/* =========================================================================
   PARENT MESSAGING CENTRE — Fees > Message parents.
   Sends are personal: siblings are merged into ONE message per parent
   phone ("Dear parent, Amina and Baraka … KES 12,500"), fee reminders carry
   the real balance from the fees engine, and absence messages go only to
   parents of learners marked Absent today. Every send is quota-checked
   (the school's monthly SMS allowance / bought bundles, utils/smsQuota)
   and written to parent_msg_log. Channels: sms (Africa's Talking/Twilio as
   configured for the school) and whatsapp (Twilio WhatsApp, when the
   school has it configured). Mounted in routes/studentFees.js behind
   requirePage("Fees").
========================================================================= */

const MAX_PARENTS = 1500;
const money = (n) => Number(n || 0).toLocaleString("en-KE", { maximumFractionDigits: 0 });
const phoneKey = (p) => String(p || "").replace(/\D/g, "").slice(-9);
const maskPhone = (p) => { const d = String(p || "").replace(/\D/g, ""); return d ? `•••${d.slice(-3)}` : ""; };
const firstName = (n) => String(n || "").trim().split(/\s+/)[0] || "";

const TEMPLATES = [
  { code: "fee_reminder", label: "Fee balance reminder", desc: "Only to parents who owe fees, with each learner's real balance. Siblings are combined into one message." },
  { code: "absence_today", label: "Absent today", desc: "Only to parents of learners marked Absent in today's register." },
  { code: "results_ready", label: "Results are ready", desc: "To all parents (or one class): results have been released." },
  { code: "meeting", label: "Parents' meeting", desc: "Announce a meeting — type the date and purpose in the extra text box." },
  { code: "custom", label: "Own message", desc: "Your own words. You may use {learner}, {class}, {balance} and {school} — they are replaced per parent." },
];
const TEMPLATE_CODES = new Set(TEMPLATES.map((t) => t.code));

function renderTemplate(code, ctx, extra = {}) {
  const { school = "", learners = [], paybillNote = "" } = ctx || {};
  const names = learners.map((l) => firstName(l.name)).filter(Boolean).join(", ");
  const classes = [...new Set(learners.map((l) => l.cls).filter(Boolean))].join(", ");
  const totalBalance = learners.reduce((s, l) => s + Number(l.balance || 0), 0);
  const head = learners.length > 1 ? `Dear parent, ${names} (${classes})` : `Dear parent, ${names}${classes ? ` (${classes})` : ""}`;
  switch (code) {
    case "fee_reminder":
      return `${head} ${learners.length > 1 ? "have" : "has"} a fee balance of KES ${money(totalBalance)}.${paybillNote ? ` Please pay ${paybillNote} using the admission number as the account number.` : ""} Thank you. — ${school}`;
    case "absence_today":
      return `${head} ${learners.length > 1 ? "were" : "was"} marked absent today. If there is a reason, please inform the class teacher. — ${school}`;
    case "results_ready":
      return `Dear parent, the results for ${names}${classes ? ` (${classes})` : ""} are now ready. Please log in to the parent portal or visit the school office to view them. — ${school}`;
    case "meeting":
      return `Dear parent, ${String(extra.text || "").trim()} Pupil(s): ${names}${classes ? ` (${classes})` : ""}. — ${school}`;
    case "custom": {
      const text = String(extra.text || "").trim();
      return text
        .replaceAll("{learner}", names || "your child")
        .replaceAll("{class}", classes || "")
        .replaceAll("{balance}", money(totalBalance))
        .replaceAll("{school}", school);
    }
    default:
      return "";
  }
}

const SCHEMA_SQL = `
  IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='parent_msg_log' AND xtype='U')
  CREATE TABLE parent_msg_log (
    id INT IDENTITY(1,1) PRIMARY KEY,
    template NVARCHAR(40) NOT NULL,
    channel NVARCHAR(20) NOT NULL,
    phone_masked NVARCHAR(30) NULL,
    learners NVARCHAR(MAX) NULL,
    status NVARCHAR(20) NOT NULL,
    reason NVARCHAR(300) NULL,
    sent_by NVARCHAR(120) NULL,
    created_at DATETIME2 NOT NULL CONSTRAINT DF_parent_msg_log_at DEFAULT SYSUTCDATETIME());`;

async function ensureLogSchema(pool) {
  await pool.request().query(SCHEMA_SQL);
}

async function schoolNameOf(pool, tenant) {
  try {
    const r = await pool.request().query(`SELECT TOP 1 schoolName FROM SchoolSettings WHERE id = 1`);
    const n = String((r.recordset && r.recordset[0] && r.recordset[0].schoolName) || "").trim();
    if (n) return n;
  } catch { /* fall through */ }
  return String(tenant || "The school");
}

function paybillNoteOf(tenant) {
  const type = String(tenantEnv(tenant, "MPESA_TYPE", "paybill")).toLowerCase();
  if (type === "till") {
    const till = tenantEnv(tenant, "MPESA_TILL", "") || tenantEnv(tenant, "MPESA_SHORTCODE", "");
    return till ? `through the school till ${till}` : "";
  }
  const code = tenantEnv(tenant, "MPESA_SHORTCODE", "");
  return code ? `through paybill ${code}` : "";
}

/* Resolve the audience into one entry per parent phone:
   { phone, learners: [{ id, name, cls, balance }] } */
async function resolveRecipients(pool, tenant, { template, studentClass } = {}) {
  const svc = createFeesService({ repo: createRepo(pool), tenant });
  let rows = await svc.balances({
    studentClass: studentClass || undefined,
    filter: template === "fee_reminder" ? "owing" : "all",
  });
  if (template === "absence_today") {
    let absentIds = [];
    try {
      const r = await pool.request().query(`
        SELECT DISTINCT studentId FROM Attendance
        WHERE attendanceDate = CAST(GETDATE() AS DATE) AND status = 'Absent'`);
      absentIds = (r.recordset || []).map((x) => Number(x.studentId));
    } catch { absentIds = []; }
    rows = rows.filter((x) => absentIds.includes(Number(x.id)));
  }
  const byPhone = new Map();
  for (const row of rows || []) {
    const key = phoneKey(row.phone);
    if (!key) continue;
    if (!byPhone.has(key)) byPhone.set(key, { phone: String(row.phone), learners: [] });
    byPhone.get(key).learners.push({
      id: row.id, name: row.name, cls: row.studentClass || "", balance: Number(row.balance || 0),
    });
  }
  return [...byPhone.values()];
}

async function quotaInfo(pool) {
  try { return await quota.smsUsage(pool); }
  catch { return { period: null, used: 0, quota: null, remaining: null, bundle: 0 }; }
}

async function preview(pool, tenant, body = {}, deps = {}) {
  const template = String(body.template || "");
  if (!TEMPLATE_CODES.has(template)) { const e = new Error("Choose a message type first."); e.status = 400; throw e; }
  const school = await schoolNameOf(pool, tenant);
  const resolve = deps.resolveRecipients || resolveRecipients;
  const recipients = await resolve(pool, tenant, { template, studentClass: body.studentClass });
  const ctx = { school, paybillNote: paybillNoteOf(tenant) };
  const samples = recipients.slice(0, 3).map((r) => ({
    to: maskPhone(r.phone),
    message: renderTemplate(template, { ...ctx, learners: r.learners }, body),
  }));
  return {
    success: true, template,
    parents: recipients.length,
    learners: recipients.reduce((s, r) => s + r.learners.length, 0),
    samples,
    quota: await quotaInfo(pool),
  };
}

async function send(pool, tenant, body = {}, actor = "", deps = {}) {
  const template = String(body.template || "");
  if (!TEMPLATE_CODES.has(template)) { const e = new Error("Choose a message type first."); e.status = 400; throw e; }
  const channel = String(body.channel || "sms").toLowerCase() === "whatsapp" ? "whatsapp" : "sms";
  if ((template === "meeting" || template === "custom") && !String(body.text || "").trim()) {
    const e = new Error("Type the message text first — then preview, then send.");
    e.status = 400; throw e;
  }
  const sendSms = deps.sendSms || ((args) => channels.sendSms(args, pool));
  const sendWhatsapp = deps.sendWhatsapp || ((args) => channels.sendWhatsapp(args, pool));
  const school = await schoolNameOf(pool, tenant);
  const resolve = deps.resolveRecipients || resolveRecipients;
  const recipients = await resolve(pool, tenant, { template, studentClass: body.studentClass });
  if (recipients.length > MAX_PARENTS) {
    const e = new Error(`That audience is ${recipients.length} parents — narrow it to one class at a time (maximum ${MAX_PARENTS}).`);
    e.status = 400; throw e;
  }
  await ensureLogSchema(pool);
  const ctx = { school, paybillNote: paybillNoteOf(tenant) };
  const summary = { parents: recipients.length, sent: 0, failed: 0, skipped: 0, quotaStopped: false, errors: [] };
  for (const rec of recipients) {
    const message = renderTemplate(template, { ...ctx, learners: rec.learners }, body);
    let result;
    if (channel === "sms") {
      const reserved = await quota.reserveSms(pool);
      if (!reserved.ok) { summary.quotaStopped = true; break; }
      result = await sendSms({ to: rec.phone, message });
      if (!result.ok) await quota.refundSms(pool);
    } else {
      result = await sendWhatsapp({ to: rec.phone, message });
    }
    const status = result.ok ? "sent" : result.skipped ? "skipped" : "failed";
    if (status === "sent") summary.sent += 1;
    else if (status === "skipped") summary.skipped += 1;
    else { summary.failed += 1; if (summary.errors.length < 5) summary.errors.push(`${maskPhone(rec.phone)}: ${result.reason || "failed"}`); }
    await pool.request()
      .input("t", sql.NVarChar(40), template)
      .input("c", sql.NVarChar(20), channel)
      .input("p", sql.NVarChar(30), maskPhone(rec.phone))
      .input("l", sql.NVarChar(sql.MAX), rec.learners.map((x) => x.name).join(", ").slice(0, 900))
      .input("s", sql.NVarChar(20), status)
      .input("r", sql.NVarChar(300), String(result.reason || "").slice(0, 300) || null)
      .input("b", sql.NVarChar(120), String(actor || "").slice(0, 120) || null)
      .query(`INSERT INTO parent_msg_log (template, channel, phone_masked, learners, status, reason, sent_by)
              VALUES (@t, @c, @p, @l, @s, @r, @b)`);
  }
  return { success: true, template, channel, ...summary, quota: await quotaInfo(pool) };
}

async function listLog(pool, limit = 100) {
  await ensureLogSchema(pool);
  const n = Math.max(1, Math.min(500, Number(limit) || 100));
  const r = await pool.request().input("n", sql.Int, n)
    .query(`SELECT TOP (@n) id, template, channel, phone_masked, learners, status, reason, sent_by, created_at
            FROM parent_msg_log ORDER BY id DESC`);
  return { success: true, rows: r.recordset || [] };
}

module.exports = {
  TEMPLATES, TEMPLATE_CODES, MAX_PARENTS,
  renderTemplate, resolveRecipients, preview, send, listLog, quotaInfo,
  phoneKey, maskPhone, ensureLogSchema,
};
