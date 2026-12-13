/* =========================================================================
   LEAVE-OUT OVERSTAY NOTICES (update 88)

   A student who went out through the gate (exit_time set) and has not been scanned back in
   (reentry_time still empty) is due back at  exit_time + duration minutes  — the same
   "expected return" the gate desk prints on the pass (routes/gate.js).

     30 minutes before that time  -> the STUDENT (in-app notice): "your leave ends at 14:30"
     at that time                 -> the ADMINISTRATORS and the leave staff who can see this
                                     kind of leave (in-app notice): "X has not come back"
     1 day after that time        -> the PARENT / GUARDIAN (SMS to the phones recorded at
                                     admission, plus e-mail when one is on file); the office
                                     is told whether the message went out

   Each notice is sent once: its own column (overstay_student_at / overstay_admin_at /
   overstay_parent_at) is claimed with "UPDATE ... WHERE col IS NULL" before anything is sent,
   so two server instances never send the same notice twice. Being scanned back in stops
   everything still waiting. A record more than STALE_MS past its return time (a re-entry the
   gate never scanned, found when this first runs) is left alone rather than texting a parent
   about an old leave.

   The background job looks at every school that has Boarding switched on, every 5 minutes
   (LEAVE_OVERSTAY_TICK_MS). Turn it off on extra server instances with LEAVE_OVERSTAY_WORKER=false.
   Nothing here throws: a failed SMS must never stop the other notices.
========================================================================= */
const sql = require("mssql");

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const WARN_BEFORE_MS = 30 * MIN; // student
const PARENT_AFTER_MS = DAY;     // parent
const STALE_MS = 3 * DAY;        // older than this past due: never notify (missed scan, old data)
const LOOKBACK_DAYS = 60;        // exits older than this are not even read
const BATCH = 300;

const STAGE_COLUMN = { student: "overstay_student_at", admin: "overstay_admin_at", parent: "overstay_parent_at" };
const TYPE_LABEL = { short_stay: "short stay", long: "long-stay", emergency: "emergency" };

/* Lazy: utils/notify pulls in config/db, which needs DB env vars at require time. */
const defaultDeps = () => ({
  notifyUsers: (...a) => require("../../utils/notify").notifyUsers(...a),
  sendSms: (...a) => require("../studentFees/notify").sendSms(...a),
  sendEmail: (...a) => require("../notificationChannels").sendEmail(...a),
});

/* Pure: when the student must be back, or null when there is no deadline to watch. */
function expectedReturn(leave) {
  if (!leave || !leave.exit_time) return null;
  const mins = Number(leave.duration);
  if (!Number.isFinite(mins) || mins <= 0) return null;
  const t = new Date(leave.exit_time).getTime();
  if (Number.isNaN(t)) return null;
  return new Date(t + mins * MIN);
}

/* Pure: which notices are due for one leave at `now` (ms). Order: student, admin, parent. */
function dueNotices(leave, now = Date.now()) {
  if (!leave || !leave.exit_time || leave.reentry_time) return [];
  if (String(leave.status || "").toLowerCase() === "returned") return [];
  const due = expectedReturn(leave);
  if (!due) return [];
  const d = due.getTime();
  if (now > d + STALE_MS) return [];
  const out = [];
  if (!leave.overstay_student_at && now >= d - WARN_BEFORE_MS) out.push("student");
  if (!leave.overstay_admin_at && now >= d) out.push("admin");
  if (!leave.overstay_parent_at && now >= d + PARENT_AFTER_MS) out.push("parent");
  return out;
}

/* Kenyan clock, as on the permit and the gate pass. */
function fmtTime(d, now = Date.now()) {
  const t = new Date(d);
  if (Number.isNaN(t.getTime())) return "";
  const tz = "Africa/Nairobi";
  const day = (x) => new Date(x).toLocaleDateString("en-GB", { timeZone: tz });
  const time = t.toLocaleTimeString("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit" });
  if (day(t) === day(now)) return time;
  return `${t.toLocaleDateString("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short" })}, ${time}`;
}

const firstName = (name) => String(name || "").trim().split(/\s+/)[0] || "Your child";
const who = (l) => [l.student_name || `Student ${l.student_id}`, l.admissionNo, l.studentClass].filter(Boolean).join(", ");
const typeLabel = (l) => TYPE_LABEL[l.leave_type] || "leave";
const parsePerms = (v) => { try { const a = JSON.parse(v || "[]"); return Array.isArray(a) ? a : []; } catch { return []; } };

/* Pure: may this office account see (and so be told about) this kind of leave? Mirrors GET /api/leave-outs:
   administrators see everything, sub_admin never sees long-stay, sub_admin_2 sees emergency only. Sub-admins
   must also have the Leave-out page. */
function officeCanSee(user, leaveType) {
  const role = String(user.role || "").toLowerCase();
  if (role === "admin") return true;
  const hasPage = parsePerms(user.permissions).includes("Leave-out");
  if (role === "module_admin") return hasPage;
  if (role === "sub_admin") return hasPage && leaveType !== "long";
  if (role === "sub_admin_2") return hasPage && leaveType === "emergency";
  return false;
}

async function officeFor(pool, leaveType) {
  try {
    const r = await pool.request().query(`SELECT id, role, permissions FROM Users WHERE ISNULL(isMaster, 0) = 0 AND LOWER(role) IN ('admin','module_admin','sub_admin','sub_admin_2')`);
    return (r.recordset || []).filter((u) => officeCanSee(u, leaveType)).map((u) => ({ id: u.id, source: "Users" }));
  } catch (e) {
    console.warn("[leave] office lookup failed:", e.message);
    return [];
  }
}

async function guardianContacts(pool, studentId) {
  try {
    const r = await pool.request().input("sid", sql.Int, studentId).query(`
      IF OBJECT_ID(N'student_admission_details', N'U') IS NOT NULL
        SELECT guardian1_name, guardian1_phone, guardian2_phone, guardian3_phone, guardian1_email FROM student_admission_details WHERE student_id = @sid
      ELSE SELECT TOP 0 CAST(NULL AS NVARCHAR(150)) AS guardian1_name, CAST(NULL AS NVARCHAR(30)) AS guardian1_phone,
                        CAST(NULL AS NVARCHAR(30)) AS guardian2_phone, CAST(NULL AS NVARCHAR(30)) AS guardian3_phone, CAST(NULL AS NVARCHAR(150)) AS guardian1_email`);
    const row = (r.recordset || [])[0] || {};
    const { normalizeKePhone } = require("../studentFees/util");
    const seen = new Set();
    const phones = [row.guardian1_phone, row.guardian2_phone, row.guardian3_phone].filter((p) => {
      const n = normalizeKePhone(p);
      if (!n || seen.has(n)) return false;
      seen.add(n);
      return true;
    });
    return { name: row.guardian1_name || null, phones, email: row.guardian1_email || null };
  } catch (e) {
    return { name: null, phones: [], email: null };
  }
}

async function schoolContact(pool) {
  try {
    const r = await pool.request().query(`SELECT TOP 1 schoolName, phone FROM SchoolSettings WHERE id = 1`);
    const s = (r.recordset || [])[0] || {};
    return { name: s.schoolName || "the school", phone: s.phone || "" };
  } catch {
    return { name: "the school", phone: "" };
  }
}

/* Claim one notice; true only for the one caller that got it. */
async function claim(pool, leaveId, stage, now) {
  const col = STAGE_COLUMN[stage];
  if (!col) return false;
  const r = await pool.request()
    .input("id", sql.Int, leaveId)
    .input("now", sql.DateTime, new Date(now))
    .query(`UPDATE leave_outs SET ${col} = @now OUTPUT INSERTED.id WHERE id = @id AND ${col} IS NULL AND reentry_time IS NULL`);
  return !!(r.recordset && r.recordset.length);
}

/* The three notices. Each returns a short outcome for the log. */
async function sendStudentNotice(pool, leave, due, now, deps) {
  const late = now >= due.getTime();
  await deps.notifyUsers(pool, [{ id: leave.student_id, source: "Students" }], {
    title: late ? "Your leave has ended" : "Your leave ends in 30 minutes",
    message: late
      ? `Your ${typeLabel(leave)} leave ended at ${fmtTime(due, now)}. Report back to the institution now and have your code scanned at the gate.`
      : `Your ${typeLabel(leave)} leave ends at ${fmtTime(due, now)}. Be back at the gate by then and have your code scanned.`,
    type: "leave_urgent",
    createdByName: "Leave-out",
    link: "/student/leave",
  });
  return "student told";
}

async function sendAdminNotice(pool, leave, due, now, deps) {
  const office = await officeFor(pool, leave.leave_type);
  await deps.notifyUsers(pool, office, {
    title: "Student overdue from leave",
    message: `${who(leave)} has not come back from ${typeLabel(leave)} leave. They were due back at ${fmtTime(due, now)} (out since ${fmtTime(leave.exit_time, now)}). If they do not return within a day, the parent will be sent an SMS.`,
    type: "leave_overdue",
    createdByName: "Leave-out",
    link: "/leave-out",
  });
  return `office told (${office.length})`;
}

async function sendParentNotice(pool, leave, due, now, deps, tenant) {
  const [g, school] = await Promise.all([guardianContacts(pool, leave.student_id), schoolContact(pool)]);
  const text = `${school.name}: ${firstName(leave.student_name)} (${leave.admissionNo || "adm. no. not set"}) went out on ${typeLabel(leave)} leave and was due back ${fmtTime(due, now)}, but has not yet returned.${school.phone ? ` Please call the school on ${school.phone}.` : " Please contact the school."}`.slice(0, 320);
  let sms = 0;
  for (const p of g.phones) {
    try { const r = await deps.sendSms(tenant, p, text, pool); if (r && r.sent) sms += 1; } catch { /* next number */ }
  }
  let email = false;
  if (g.email) {
    try { const r = await deps.sendEmail({ to: g.email, subject: `${firstName(leave.student_name)} has not returned from leave`, message: text }, pool); email = !!(r && r.ok); } catch { /* best effort */ }
  }
  const reached = sms > 0 || email;
  const how = [sms ? `an SMS to ${sms} number${sms === 1 ? "" : "s"}` : "", email ? "an e-mail" : ""].filter(Boolean).join(" and ");
  const office = await officeFor(pool, leave.leave_type);
  await deps.notifyUsers(pool, office, {
    title: reached ? "Parent told: student still on leave" : "Parent not reached: student still on leave",
    message: reached
      ? `${who(leave)} is now a day overdue (due back ${fmtTime(due, now)}). The parent was sent ${how}.`
      : `${who(leave)} is now a day overdue (due back ${fmtTime(due, now)}), but the parent could not be messaged (${g.phones.length ? "SMS is not set up or failed" : "no guardian phone recorded at admission"}). Please call the family.`,
    type: "leave_overdue",
    createdByName: "Leave-out",
    link: "/leave-out",
  });
  return reached ? `parent told (${how})` : "parent not reached";
}

/* One school, one pass. Returns [{ id, stage, result }]. */
async function runOverstayChecks(pool, { now = Date.now(), tenant = "default", deps = defaultDeps() } = {}) {
  const r = await pool.request()
    .input("since", sql.DateTime, new Date(now - LOOKBACK_DAYS * DAY))
    .query(`
      SELECT TOP ${BATCH} lo.id, lo.student_id, lo.leave_type, lo.status, lo.duration, lo.exit_time, lo.reentry_time,
             lo.overstay_student_at, lo.overstay_admin_at, lo.overstay_parent_at,
             s.name AS student_name, s.admissionNo, s.studentClass
      FROM leave_outs lo
      LEFT JOIN Students s ON s.id = lo.student_id
      WHERE lo.exit_time IS NOT NULL AND lo.reentry_time IS NULL AND lo.exit_time >= @since
        AND (lo.overstay_student_at IS NULL OR lo.overstay_admin_at IS NULL OR lo.overstay_parent_at IS NULL)
      ORDER BY lo.exit_time ASC`);
  const done = [];
  for (const leave of r.recordset || []) {
    const stages = dueNotices(leave, now);
    if (!stages.length) continue;
    const due = expectedReturn(leave);
    for (const stage of stages) {
      try {
        if (!(await claim(pool, leave.id, stage, now))) continue;
        const result = stage === "student" ? await sendStudentNotice(pool, leave, due, now, deps)
          : stage === "admin" ? await sendAdminNotice(pool, leave, due, now, deps)
          : await sendParentNotice(pool, leave, due, now, deps, tenant);
        done.push({ id: leave.id, stage, result });
      } catch (e) {
        console.warn(`[leave] overstay ${stage} notice for leave #${leave.id} failed:`, e.message);
      }
    }
  }
  return done;
}

/* Gate re-entry after the parent was told: let them know the student is back. Best effort. */
async function tellParentReturned(pool, leaveId, { now = Date.now(), tenant = "default", deps = defaultDeps() } = {}) {
  try {
    const r = await pool.request().input("id", sql.Int, leaveId).query(`
      SELECT lo.student_id, lo.overstay_parent_at, s.name AS student_name, s.admissionNo
      FROM leave_outs lo LEFT JOIN Students s ON s.id = lo.student_id WHERE lo.id = @id`);
    const l = (r.recordset || [])[0];
    if (!l || !l.overstay_parent_at) return 0;
    const [g, school] = await Promise.all([guardianContacts(pool, l.student_id), schoolContact(pool)]);
    const text = `${school.name}: ${firstName(l.student_name)} (${l.admissionNo || "adm. no. not set"}) has now returned to school (${fmtTime(now, now)}).`;
    let sent = 0;
    for (const p of g.phones) {
      try { const x = await deps.sendSms(tenant, p, text, pool); if (x && x.sent) sent += 1; } catch { /* next */ }
    }
    return sent;
  } catch (e) {
    console.warn("[leave] return SMS failed:", e.message);
    return 0;
  }
}

function startLeaveOverstayScheduler(getPool, listTenantKeys) {
  if (String(process.env.LEAVE_OVERSTAY_WORKER || "true").toLowerCase() === "false") return null;
  const every = Math.max(60 * 1000, parseInt(process.env.LEAVE_OVERSTAY_TICK_MS || "", 10) || 5 * MIN);
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (const tenant of listTenantKeys()) {
        try {
          const pool = await getPool(tenant);
          const done = await runOverstayChecks(pool, { tenant });
          if (done.length) console.log(`[leave] overstay notices for ${tenant}: ${done.map((d) => `#${d.id} ${d.result}`).join("; ")}`);
        } catch (e) {
          if (!/Invalid (object|column) name/i.test(e.message)) console.warn(`[leave] overstay check skipped for ${tenant}:`, e.message);
        }
      }
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, every);
  timer.unref?.();
  setTimeout(tick, 90 * 1000).unref?.();
  return { stop: () => clearInterval(timer), tick };
}

module.exports = {
  WARN_BEFORE_MS, PARENT_AFTER_MS, STALE_MS, STAGE_COLUMN,
  expectedReturn, dueNotices, officeCanSee, fmtTime,
  firstName, typeLabel, guardianContacts, schoolContact, // update 89: shared with services/leaveOut/outside.js
  runOverstayChecks, tellParentReturned, startLeaveOverstayScheduler,
};
