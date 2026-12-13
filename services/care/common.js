/* =========================================================================
   STUDENT CARE — shared helpers (update 91): text cleaning, Nairobi dates, student lookup/search,
   a leave the school creates itself (suspension, expulsion, sent home sick, hospital) and the SMS to parents.
========================================================================= */
const sql = require("mssql");

const clean = (v, max) => String(v === undefined || v === null ? "" : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f<>]/g, " ").replace(/[ \t]+/g, " ").trim().slice(0, max);
const oneLine = (v, max) => clean(v, max).replace(/\s+/g, " ");

const NAIROBI_MS = 3 * 3600 * 1000;
/* Pure: today's date in Nairobi, 'YYYY-MM-DD'. */
const todayKe = (now = Date.now()) => new Date(now + NAIROBI_MS).toISOString().slice(0, 10);
/* Pure: a valid 'YYYY-MM-DD' or null. */
function dateOrNull(v) {
  const s = String(v || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const t = Date.parse(`${s}T00:00:00Z`);
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== s) return null;
  return s;
}
/* Pure: whole days from a to b (both 'YYYY-MM-DD'). */
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
/* Pure: the instant 08:00 Nairobi on day 'YYYY-MM-DD'. */
const morningOf = (day) => new Date(Date.parse(`${day}T08:00:00Z`) - NAIROBI_MS);
/* Pure: 'Mon 30 Nov 2026'. */
function fmtDay(day) {
  const d = dateOrNull(day);
  if (!d) return "";
  const t = new Date(`${d}T12:00:00Z`);
  const W = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], M = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${W[t.getUTCDay()]} ${t.getUTCDate()} ${M[t.getUTCMonth()]} ${t.getUTCFullYear()}`;
}
const iso = (d) => (d ? new Date(d).toISOString() : null);
const dayStr = (d) => {
  if (!d) return null;
  if (typeof d === "string") return d.slice(0, 10);
  const t = new Date(d);
  return Number.isNaN(t.getTime()) ? null : t.toISOString().slice(0, 10);
};
const firstName = (n) => String(n || "").trim().split(/\s+/)[0] || "Your child";

const GONE = ["graduated", "alumni", "left", "transferred", "expelled", "withdrawn", "inactive", "deleted"];
const isCurrent = (status) => !GONE.includes(String(status || "active").trim().toLowerCase());

async function getStudent(pool, id) {
  const sid = Number.parseInt(id, 10);
  if (!Number.isInteger(sid) || sid <= 0) return null;
  const r = await pool.request().input("id", sql.Int, sid)
    .query(`SELECT TOP 1 id, name, admissionNo, studentClass, status, photoUrl FROM Students WHERE id = @id`);
  return (r.recordset || [])[0] || null;
}

/* Current students by name / admission no., limited to `classes` (upper-case) when given. */
async function searchStudents(pool, { search = "", className = "", classes = null, limit = 20 } = {}) {
  const q = oneLine(search, 60);
  const req = pool.request();
  const where = ["1 = 1"];
  if (q) { req.input("q", sql.NVarChar(80), `%${q}%`); where.push("(s.name LIKE @q OR s.admissionNo LIKE @q)"); }
  if (className) { req.input("cls", sql.NVarChar(100), oneLine(className, 100).toUpperCase()); where.push("UPPER(LTRIM(RTRIM(s.studentClass))) = @cls"); }
  if (Array.isArray(classes)) {
    if (!classes.length) return [];
    where.push(`UPPER(LTRIM(RTRIM(s.studentClass))) IN (${classes.slice(0, 50).map((c, i) => { req.input(`c${i}`, sql.NVarChar(100), c); return `@c${i}`; }).join(", ")})`);
  }
  const r = await req.query(`SELECT TOP 300 s.id, s.name, s.admissionNo, s.studentClass, s.status FROM Students s WHERE ${where.join(" AND ")} ORDER BY s.name`);
  return (r.recordset || []).filter((s) => isCurrent(s.status)).slice(0, Math.min(Math.max(limit, 1), 300))
    .map((s) => ({ id: s.id, name: s.name, admissionNo: s.admissionNo || null, studentClass: s.studentClass || null }));
}

/* A school-made leave, approved at once, with its gate code. The student is scanned out at the gate as usual
   (the pick-up check applies), and returnNotBefore makes the gate warn on an early return.
   minutes 0 = no return deadline (no overdue notices), e.g. expulsion or hospital until discharged. */
async function createSchoolLeave(pool, { studentId, type, reason, minutes, returnNotBefore = null, origin, originId, actor }) {
  const r = await pool.request()
    .input("sid", sql.Int, studentId)
    .input("reason", sql.NVarChar(500), oneLine(reason, 500))
    .input("d", sql.Date, new Date())
    .input("dur", sql.Int, Math.max(0, Math.round(Number(minutes) || 0)))
    .input("type", sql.NVarChar(20), type)
    .input("by", sql.NVarChar(200), actor || "School")
    .input("origin", sql.NVarChar(20), origin)
    .input("oid", sql.Int, originId || null)
    .input("rnb", sql.Date, returnNotBefore ? new Date(`${returnNotBefore}T00:00:00Z`) : null)
    // the parent portal shows end_date ("until"); not for an expulsion (no return date)
    .input("end", sql.DateTime, returnNotBefore && returnNotBefore < "2099-01-01" ? morningOf(returnNotBefore) : null)
    .query(`
      INSERT INTO leave_outs
        (student_id, reason, request_date, duration, end_date, status, leave_type,
         is_admin_granted, granted_by_source, granted_by_name, granted_at, approved_at,
         code_verified, code_verified_by_name, code_verified_at, origin, origin_id, return_not_before)
      OUTPUT INSERTED.id
      VALUES
        (@sid, @reason, @d, @dur, @end, 'admin_granted', @type,
         1, 'Users', @by, GETDATE(), GETDATE(),
         1, @by, GETDATE(), @origin, @oid, @rnb)`);
  const id = r.recordset && r.recordset[0] && r.recordset[0].id;
  if (!id) return { id: null, code: null };
  let code = null;
  for (let attempt = 0; attempt < 8 && !code; attempt++) {
    const c = String(Math.floor(100000 + Math.random() * 900000));
    const clash = await pool.request().input("code", sql.NVarChar, c).query(`SELECT id FROM leave_outs WHERE gate_code = @code AND reentry_time IS NULL`);
    if (!(clash.recordset || []).length) {
      await pool.request().input("id", sql.Int, id).input("code", sql.NVarChar, c).query(`UPDATE leave_outs SET gate_code = @code, gate_status = 'not_out' WHERE id = @id`);
      code = c;
    }
  }
  return { id, code };
}

/* Lazy: utils/notify pulls in config/db, which needs DB env vars at require time. */
const defaultDeps = () => ({
  notifyUsers: (...a) => require("../../utils/notify").notifyUsers(...a),
  notifyOffice: (...a) => require("../../utils/notify").notifyOffice(...a),
  sendSms: (...a) => require("../studentFees/notify").sendSms(...a),
  guardians: (...a) => require("../leaveOut/overstay").guardianContacts(...a),
  school: (...a) => require("../leaveOut/overstay").schoolContact(...a),
});

/* SMS every guardian phone on the admission record. Returns how many were sent and how many numbers exist. */
async function smsParents(pool, studentId, makeText, { tenant = "default", deps = defaultDeps() } = {}) {
  const [g, school] = await Promise.all([deps.guardians(pool, studentId), deps.school(pool)]);
  const text = String(makeText(school) || "").slice(0, 320);
  let sent = 0;
  for (const p of g.phones || []) {
    try { const r = await deps.sendSms(tenant, p, text, pool); if (r && r.sent) sent += 1; } catch { /* next number */ }
  }
  return { sent, phones: (g.phones || []).length, text };
}

module.exports = {
  clean, oneLine, todayKe, dateOrNull, daysBetween, morningOf, fmtDay, iso, dayStr, firstName, isCurrent,
  getStudent, searchStudents, createSchoolLeave, defaultDeps, smsParents,
};
