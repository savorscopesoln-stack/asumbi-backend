/* =========================================================================
   DAILY SUMMARY TO THE PRINCIPAL (update 90)
   Once a day at the hour set in Welfare settings (Africa/Nairobi), administrators get an in-app
   notice and, when phones are set, an SMS copy:
     "Kisumu Girls, Tue 2 Dec: 3 students out (1 overdue), 5 left and 4 returned today; 12 visitors;
      fees KES 145,000 today; attendance 812 present, 9 late."
   Each part is best effort: a module that is not in use simply drops out of the text.
   Sent once a day: summary_last_date is claimed with UPDATE ... WHERE <> today before sending.
========================================================================= */
const sql = require("mssql");
const { getSettings } = require("./settings");

const NAIROBI_MS = 3 * 3600 * 1000;
const nairobiDay = (now) => new Date(now + NAIROBI_MS).toISOString().slice(0, 10);
const nairobiHour = (now) => new Date(now + NAIROBI_MS).getUTCHours();
const dayStartUtc = (now) => new Date(Date.parse(`${nairobiDay(now)}T00:00:00Z`) - NAIROBI_MS);

/* Pure: is it time to send? */
function isDue(settings, now = Date.now()) {
  if (!settings || !settings.summary_on) return false;
  if (nairobiHour(now) < settings.summary_hour) return false;
  return settings.summary_last_date !== nairobiDay(now);
}

async function one(pool, query, inputs = {}) {
  try {
    const req = pool.request();
    for (const [k, [type, v]] of Object.entries(inputs)) req.input(k, type, v);
    return ((await req.query(query)).recordset || [])[0] || null;
  } catch {
    return null; // that part of the school is not set up
  }
}

async function buildSummary(pool, now = Date.now()) {
  const from = dayStartUtc(now);
  const nowD = new Date(now);
  const leave = await one(pool, `
    SELECT
      SUM(CASE WHEN exit_time IS NOT NULL AND reentry_time IS NULL THEN 1 ELSE 0 END) AS out_now,
      SUM(CASE WHEN exit_time IS NOT NULL AND reentry_time IS NULL AND duration > 0 AND DATEADD(MINUTE, duration, exit_time) < @now THEN 1 ELSE 0 END) AS overdue,
      SUM(CASE WHEN exit_time >= @from THEN 1 ELSE 0 END) AS left_today,
      SUM(CASE WHEN reentry_time >= @from THEN 1 ELSE 0 END) AS returned_today,
      SUM(CASE WHEN status LIKE 'pending%' THEN 1 ELSE 0 END) AS pending
    FROM leave_outs`, { from: [sql.DateTime, from], now: [sql.DateTime, nowD] });
  const visitors = await one(pool, `SELECT COUNT(*) AS n FROM gate_visitors WHERE time_in >= @from`, { from: [sql.DateTime, from] });
  const fees = await one(pool, `SELECT COUNT(*) AS n, ISNULL(SUM(amount), 0) AS amount FROM fee_payments WHERE status = N'confirmed' AND paid_at >= @from`, { from: [sql.DateTime2, from] });
  const att = await one(pool, `
    SELECT COUNT(DISTINCT s.id) AS sessions,
           SUM(CASE WHEN c.status = 'present' THEN 1 ELSE 0 END) AS present,
           SUM(CASE WHEN c.status = 'late' THEN 1 ELSE 0 END) AS late
    FROM att_sessions s LEFT JOIN att_checkins c ON c.session_id = s.id
    WHERE s.session_date = @d`, { d: [sql.Date, nairobiDay(now)] });
  const n = (v) => Number(v) || 0;
  return {
    date: nairobiDay(now),
    leave: leave ? { out_now: n(leave.out_now), overdue: n(leave.overdue), left_today: n(leave.left_today), returned_today: n(leave.returned_today), pending: n(leave.pending) } : null,
    visitors: visitors ? n(visitors.n) : null,
    fees: fees ? { count: n(fees.n), amount: n(fees.amount) } : null,
    attendance: att && n(att.sessions) ? { sessions: n(att.sessions), present: n(att.present), late: n(att.late) } : null,
  };
}

const ksh = (v) => `KES ${Math.round(v).toLocaleString("en-KE")}`;
const plural = (k, one, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;

/* Pure: summary -> { title, text } (text is short enough for 2 SMS pages). */
function formatSummary(sum, schoolName = "School") {
  const d = new Date(`${sum.date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  const parts = [];
  if (sum.leave) {
    const l = sum.leave;
    parts.push(`${plural(l.out_now, "student")} out${l.overdue ? ` (${l.overdue} overdue)` : ""}, ${l.left_today} left and ${l.returned_today} returned today${l.pending ? `, ${l.pending} leave request${l.pending === 1 ? "" : "s"} waiting` : ""}`);
  }
  if (sum.visitors !== null && sum.visitors !== undefined) parts.push(plural(sum.visitors, "visitor"));
  if (sum.fees) parts.push(`fees ${ksh(sum.fees.amount)} today (${plural(sum.fees.count, "payment")})`);
  if (sum.attendance) parts.push(`attendance ${sum.attendance.present} present, ${sum.attendance.late} late`);
  const text = `${schoolName}, ${d}: ${parts.length ? parts.join("; ") : "no activity recorded today"}.`;
  return { title: `Daily summary, ${d}`, text };
}

const defaultDeps = () => ({
  notifyUsers: (...a) => require("../../utils/notify").notifyUsers(...a),
  sendSms: (...a) => require("../studentFees/notify").sendSms(...a),
});

async function admins(pool) {
  try {
    const r = await pool.request().query(`SELECT id FROM Users WHERE ISNULL(isMaster, 0) = 0 AND LOWER(role) IN ('admin','module_admin')`);
    return (r.recordset || []).map((u) => ({ id: u.id, source: "Users" }));
  } catch {
    return [];
  }
}

/* Builds and sends the summary. force = "Send now" from settings (does not touch the once-a-day claim). */
async function sendSummary(pool, { tenant = "default", now = Date.now(), deps = defaultDeps(), settings } = {}) {
  const s = settings || await getSettings(pool);
  const school = await require("../leaveOut/overstay").schoolContact(pool);
  const sum = await buildSummary(pool, now);
  const msg = formatSummary(sum, school.name);
  const to = await admins(pool);
  if (to.length) {
    try {
      await deps.notifyUsers(pool, to, { title: msg.title, message: msg.text, type: "daily_summary", createdByName: "Doravo", link: "/dashboard" });
    } catch { /* in-app is best effort */ }
  }
  let sms = 0;
  for (const p of s.summary_phones || []) {
    try { const r = await deps.sendSms(tenant, p, msg.text, pool); if (r && r.sent) sms += 1; } catch { /* next */ }
  }
  return { summary: sum, text: msg.text, title: msg.title, inApp: to.length, sms };
}

async function runDailySummary(pool, { tenant = "default", now = Date.now(), deps } = {}) {
  let settings;
  try {
    const r = await pool.request().query(`SELECT TOP 1 * FROM welfare_settings WHERE id = 1`);
    const row = (r.recordset || [])[0];
    if (!row) return null;
    settings = { ...require("./settings").shape(row), summary_last_date: row.summary_last_date || null };
  } catch {
    return null;
  }
  if (!isDue(settings, now)) return null;
  const today = nairobiDay(now);
  const claim = await pool.request().input("d", sql.NVarChar(10), today)
    .query(`UPDATE welfare_settings SET summary_last_date = @d OUTPUT INSERTED.id WHERE id = 1 AND (summary_last_date IS NULL OR summary_last_date <> @d)`);
  if (!(claim.recordset && claim.recordset.length)) return null; // another server sent it
  return sendSummary(pool, { tenant, now, deps, settings });
}

function startDailySummaryScheduler(getPool, listTenantKeys) {
  if (String(process.env.DAILY_SUMMARY_WORKER || "true").toLowerCase() === "false") return null;
  const every = Math.max(60 * 1000, parseInt(process.env.DAILY_SUMMARY_TICK_MS || "", 10) || 10 * 60 * 1000);
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (const tenant of listTenantKeys()) {
        try {
          const pool = await getPool(tenant);
          const done = await runDailySummary(pool, { tenant });
          if (done) console.log(`[welfare] daily summary sent for ${tenant} (in-app ${done.inApp}, sms ${done.sms})`);
        } catch (e) {
          if (!/Invalid (object|column) name/i.test(e.message)) console.warn(`[welfare] daily summary skipped for ${tenant}:`, e.message);
        }
      }
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, every);
  timer.unref?.();
  setTimeout(tick, 2 * 60 * 1000).unref?.();
  return { stop: () => clearInterval(timer), tick };
}

module.exports = { nairobiDay, nairobiHour, isDue, buildSummary, formatSummary, sendSummary, runDailySummary, startDailySummaryScheduler };
