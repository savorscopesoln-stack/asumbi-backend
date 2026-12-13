/* =========================================================================
   DISCIPLINE (update 91) — table discipline_incidents.
   Record: the office (Discipline page) or the class teacher of the student's class.
   Decide the action (office only): none / warning / punishment / suspension / expulsion, who handled it,
   optional SMS to the parents, "share with parent" (suspension and expulsion are always shared), and
   "refer to the counsellor". A suspension or expulsion can send the student home: a school-made leave with a
   gate code; the gate warns when a suspended student comes back before the return date.
   Conduct summary: counts and one sentence per student for the report-card remark (never counselling).
========================================================================= */
const sql = require("mssql");
const C = require("./common");

const CATEGORIES = [
  ["lateness", "Lateness"], ["out_of_bounds", "Out of bounds / missing lessons"], ["bullying", "Bullying"], ["fighting", "Fighting"],
  ["theft", "Theft"], ["exam_cheating", "Exam cheating"], ["disrespect", "Disrespect / rudeness"], ["drugs", "Drugs, alcohol or smoking"],
  ["forbidden_item", "Phone or forbidden item"], ["uniform", "Uniform / grooming"], ["damage", "Damage to property"], ["other", "Other"],
];
const CATEGORY_LABEL = Object.fromEntries(CATEGORIES);
const ACTIONS = [
  ["none", "No action (talked to)"], ["warning", "Warning"], ["punishment", "Punishment"], ["suspension", "Suspension"], ["expulsion", "Expulsion"],
];
const ACTION_LABEL = Object.fromEntries(ACTIONS);
const ALWAYS_SHARED = ["suspension", "expulsion"];
const MAX_SUSPENSION_DAYS = 60;

const bool = (v) => v === true || v === 1 || v === "1" || v === "true" || v === "on";

/* Pure */
function validateIncident(body, now = Date.now()) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const today = C.todayKe(now);
  const v = {
    student_id: Number.parseInt(b.student_id, 10),
    incident_date: C.dateOrNull(b.incident_date) || today,
    category: CATEGORY_LABEL[b.category] ? b.category : "",
    description: C.clean(b.description, 1000),
    place: C.oneLine(b.place, 100),
    witnesses: C.oneLine(b.witnesses, 300),
    refer_counsellor: bool(b.refer_counsellor),
  };
  const errors = [];
  if (!Number.isInteger(v.student_id) || v.student_id <= 0) errors.push("the student");
  if (!v.category) errors.push("what happened (the type)");
  if (v.description.length < 10) errors.push("a short description (at least 10 letters)");
  if (v.incident_date > today) errors.push("a date that is not in the future");
  else if (C.daysBetween(v.incident_date, today) > 365) errors.push("a date within the last year");
  return errors.length ? { ok: false, message: `Fill in ${errors.join(", ")}.` } : { ok: true, value: v };
}

/* Pure */
function validateAction(body, now = Date.now()) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const today = C.todayKe(now);
  const action = ACTION_LABEL[b.action] ? b.action : "";
  const v = {
    action,
    action_detail: C.clean(b.action_detail, 500),
    handled_by: C.oneLine(b.handled_by, 200),
    suspend_from: null,
    return_on: null,
    send_home: action === "suspension" || action === "expulsion" ? b.send_home === undefined ? true : bool(b.send_home) : false,
    share_parent: ALWAYS_SHARED.includes(action) ? true : bool(b.share_parent),
    parent_text: C.clean(b.parent_text, 500),
    sms_parent: bool(b.sms_parent),
    refer_counsellor: bool(b.refer_counsellor),
  };
  if (!action) return { ok: false, message: "Choose the action taken." };
  if (action === "punishment" && !v.action_detail) return { ok: false, message: "Say what the punishment is (for example: 3 days of manual work)." };
  if (action === "suspension") {
    v.suspend_from = C.dateOrNull(b.suspend_from) || today;
    v.return_on = C.dateOrNull(b.return_on);
    if (!v.return_on) return { ok: false, message: "Choose the date the student may come back." };
    if (C.daysBetween(today, v.suspend_from) < -7) return { ok: false, message: "The suspension cannot start more than a week ago." };
    const days = C.daysBetween(v.suspend_from, v.return_on);
    if (days < 1) return { ok: false, message: "The return date must be after the first day of the suspension." };
    if (days > MAX_SUSPENSION_DAYS) return { ok: false, message: `A suspension can be at most ${MAX_SUSPENSION_DAYS} days.` };
  }
  return { ok: true, value: v };
}

/* Pure: the text parents get (SMS) and see in the portal. */
function parentMessage(row, school = {}) {
  const parts = [];
  if (school.name) parts.push(`${school.name}:`);
  parts.push(`${C.firstName(row.student_name)}${row.admissionNo ? ` (${row.admissionNo})` : ""} – ${CATEGORY_LABEL[row.category] || "a discipline matter"} on ${C.fmtDay(C.dayStr(row.incident_date))}.`);
  if (row.action && row.action !== "none") parts.push(`Action: ${ACTION_LABEL[row.action]}${row.action_detail && row.action !== "suspension" ? ` (${C.oneLine(row.action_detail, 120)})` : ""}.`);
  if (row.action === "suspension" && row.return_on) parts.push(`Suspended from ${C.fmtDay(C.dayStr(row.suspend_from))}; may come back on ${C.fmtDay(C.dayStr(row.return_on))}.`);
  if (row.action === "expulsion") parts.push("The student has been expelled.");
  if (row.parent_text) parts.push(C.oneLine(row.parent_text, 200));
  if (school.name) parts.push(school.phone ? `Please call the school on ${school.phone}.` : "Please contact the school.");
  return parts.join(" ");
}

const shape = (r) => ({
  id: r.id, student_id: r.student_id, student_name: r.student_name || null, admissionNo: r.admissionNo || null,
  class_name: r.studentClass || r.class_name || null,
  incident_date: C.dayStr(r.incident_date), category: r.category, category_label: CATEGORY_LABEL[r.category] || r.category,
  description: r.description, place: r.place || null, witnesses: r.witnesses || null,
  reported_by: r.reported_by_name || null, reported_by_teacher: r.reported_by_source === "Teachers",
  status: r.status, action: r.action || null, action_label: r.action ? ACTION_LABEL[r.action] || r.action : null,
  action_detail: r.action_detail || null, suspend_from: C.dayStr(r.suspend_from), return_on: C.dayStr(r.return_on),
  handled_by: r.handled_by_name || null, handled_at: C.iso(r.handled_at), leave_out_id: r.leave_out_id || null,
  share_parent: !!r.share_parent, parent_text: r.parent_text || null, parent_sms_at: C.iso(r.parent_sms_at), parent_sms_count: r.parent_sms_count || 0,
  refer_counsellor: !!r.refer_counsellor, referral_seen_at: C.iso(r.referral_seen_at), created_at: C.iso(r.created_at),
});

const SELECT = `SELECT TOP 500 di.*, s.name AS student_name, s.admissionNo, s.studentClass FROM discipline_incidents di LEFT JOIN Students s ON s.id = di.student_id`;

/* office: everything. A teacher: their class(es), plus the cases they recorded themselves (invigilators, update 92). */
function scopeSql(req, scope) {
  if (scope.office) return "1 = 1";
  const parts = [];
  if (scope.classes.length) parts.push(`UPPER(LTRIM(RTRIM(s.studentClass))) IN (${scope.classes.map((c, i) => { req.input(`sc${i}`, sql.NVarChar(100), c); return `@sc${i}`; }).join(", ")})`);
  const me = Number.parseInt(scope.me, 10);
  if (Number.isInteger(me)) { req.input("me", sql.Int, me); parts.push("(di.reported_by_source = 'Teachers' AND di.reported_by_id = @me)"); }
  return parts.length ? `(${parts.join(" OR ")})` : "1 = 0";
}

async function listIncidents(pool, scope, q = {}, now = Date.now()) {
  const req = pool.request();
  const where = [scopeSql(req, scope)];
  if (q.status === "open" || q.status === "closed") { req.input("st", sql.NVarChar(20), q.status); where.push("di.status = @st"); }
  if (CATEGORY_LABEL[q.category]) { req.input("cat", sql.NVarChar(40), q.category); where.push("di.category = @cat"); }
  if (ACTION_LABEL[q.action]) { req.input("act", sql.NVarChar(20), q.action); where.push("di.action = @act"); }
  if (q.class) { req.input("cls", sql.NVarChar(100), C.oneLine(q.class, 100).toUpperCase()); where.push("UPPER(LTRIM(RTRIM(s.studentClass))) = @cls"); }
  const sid = Number.parseInt(q.student_id, 10);
  if (Number.isInteger(sid) && sid > 0) { req.input("sid", sql.Int, sid); where.push("di.student_id = @sid"); }
  const search = C.oneLine(q.search, 60);
  if (search) { req.input("q", sql.NVarChar(80), `%${search}%`); where.push("(s.name LIKE @q OR s.admissionNo LIKE @q OR di.description LIKE @q)"); }
  const from = C.dateOrNull(q.from), to = C.dateOrNull(q.to);
  if (from) { req.input("from", sql.Date, new Date(`${from}T00:00:00Z`)); where.push("di.incident_date >= @from"); }
  if (to) { req.input("to", sql.Date, new Date(`${to}T00:00:00Z`)); where.push("di.incident_date <= @to"); }
  const r = await req.query(`${SELECT} WHERE ${where.join(" AND ")} ORDER BY CASE WHEN di.status = 'open' THEN 0 ELSE 1 END, di.incident_date DESC, di.id DESC`);
  const rows = (r.recordset || []).slice(0, 500).map(shape);
  const today = C.todayKe(now);
  const month = today.slice(0, 7);
  return {
    rows,
    counts: {
      open: rows.filter((x) => x.status === "open").length,
      this_month: rows.filter((x) => (x.incident_date || "").slice(0, 7) === month).length,
      suspended_now: rows.filter((x) => x.action === "suspension" && x.suspend_from && x.return_on && x.suspend_from <= today && today < x.return_on).length,
    },
  };
}

async function getIncident(pool, scope, id) {
  const iid = Number.parseInt(id, 10);
  if (!Number.isInteger(iid) || iid <= 0) return { status: 400, body: { message: "Invalid incident" } };
  const req = pool.request().input("id", sql.Int, iid);
  const r = await req.query(`${SELECT} WHERE di.id = @id AND ${scopeSql(req, scope)}`);
  const row = (r.recordset || [])[0];
  return row ? { status: 200, body: { incident: shape(row) }, row } : { status: 404, body: { message: "Incident not found" } };
}

async function createIncident(pool, user, scope, body, { actor, now = Date.now(), deps = C.defaultDeps() } = {}) {
  const v = validateIncident(body, now);
  if (!v.ok) return { status: 400, body: { message: v.message } };
  const x = v.value;
  const st = await C.getStudent(pool, x.student_id);
  if (!st || !C.isCurrent(st.status)) return { status: 404, body: { message: "Student not found" } };
  if (!require("./access").canRecordFor(scope, st.studentClass)) return { status: 403, body: { message: "You can only record incidents for students in your own class." } };
  const ownClass = require("./access").scopeCovers(scope, st.studentClass);
  const teacher = require("./access").roleOf(user) === "teacher";
  const r = await pool.request()
    .input("sid", sql.Int, st.id).input("cls", sql.NVarChar(100), st.studentClass || null)
    .input("d", sql.Date, new Date(`${x.incident_date}T00:00:00Z`)).input("cat", sql.NVarChar(40), x.category)
    .input("desc", sql.NVarChar(1000), x.description).input("place", sql.NVarChar(100), x.place || null).input("wit", sql.NVarChar(300), x.witnesses || null)
    .input("src", sql.NVarChar(20), teacher ? "Teachers" : "Users").input("uid", sql.Int, user.id).input("by", sql.NVarChar(200), actor || null)
    .input("ref", sql.Bit, x.refer_counsellor ? 1 : 0).input("t", sql.DateTime, new Date(now))
    .query(`INSERT INTO discipline_incidents (student_id, class_name, incident_date, category, description, place, witnesses,
              reported_by_source, reported_by_id, reported_by_name, status, refer_counsellor, created_at)
            OUTPUT INSERTED.id
            VALUES (@sid, @cls, @d, @cat, @desc, @place, @wit, @src, @uid, @by, 'open', @ref, @t)`);
  const id = r.recordset && r.recordset[0] && r.recordset[0].id;
  const who = `${st.name}${st.studentClass ? ` (${st.studentClass})` : ""}`;
  if (teacher) {
    await deps.notifyOffice(pool, "Discipline", {
      title: ownClass ? "New discipline case from a class teacher" : "New discipline case from an invigilator",
      message: `${actor || (ownClass ? "A class teacher" : "An invigilator")} reported ${CATEGORY_LABEL[x.category].toLowerCase()} by ${who}. Open Discipline to decide the action.`,
      type: "discipline", createdByName: actor || (ownClass ? "Class teacher" : "Invigilator"), link: "/discipline",
    });
  }
  if (x.refer_counsellor) await tellCounsellors(pool, who, deps);
  return { status: 201, body: { message: `Incident recorded for ${st.name}.`, id } };
}

async function tellCounsellors(pool, who, deps) {
  await deps.notifyOffice(pool, "Counselling", {
    title: "Student referred to the counsellor",
    message: `${who} was referred to the counsellor from a discipline case.`,
    type: "counselling", createdByName: "Discipline", link: "/counselling",
  });
}

async function decideAction(pool, user, scope, id, body, { actor, tenant = "default", now = Date.now(), deps = C.defaultDeps() } = {}) {
  if (!scope || !scope.office) return { status: 403, body: { message: "Only the discipline office decides the action." } };
  const got = await getIncident(pool, scope, id);
  if (got.status !== 200) return got;
  const v = validateAction(body, now);
  if (!v.ok) return { status: 400, body: { message: v.message } };
  const x = v.value;
  const row = got.row;
  const handler = x.handled_by || actor || null;
  const upd = await pool.request()
    .input("id", sql.Int, row.id).input("act", sql.NVarChar(20), x.action).input("det", sql.NVarChar(500), x.action_detail || null)
    .input("from", sql.Date, x.suspend_from ? new Date(`${x.suspend_from}T00:00:00Z`) : null)
    .input("ret", sql.Date, x.return_on ? new Date(`${x.return_on}T00:00:00Z`) : null)
    .input("by", sql.NVarChar(200), handler).input("t", sql.DateTime, new Date(now))
    .input("share", sql.Bit, x.share_parent ? 1 : 0).input("ptext", sql.NVarChar(500), x.parent_text || null)
    .input("ref", sql.Bit, x.refer_counsellor || row.refer_counsellor ? 1 : 0)
    .query(`UPDATE discipline_incidents SET action = @act, action_detail = @det, suspend_from = @from, return_on = @ret,
              handled_by_name = @by, handled_at = @t, status = 'closed', share_parent = @share, parent_text = @ptext,
              refer_counsellor = @ref, updated_at = @t
            OUTPUT INSERTED.* WHERE id = @id`);
  const saved = { ...row, ...((upd.recordset || [])[0] || {}), student_name: row.student_name, admissionNo: row.admissionNo, studentClass: row.studentClass };
  const notes = [];

  // Send the student home: one school-made leave per incident.
  let leave = null;
  if (x.send_home && !row.leave_out_id) {
    const suspension = x.action === "suspension";
    const minutes = suspension ? Math.max(60, Math.round((C.morningOf(x.return_on).getTime() - now) / 60000)) : 0;
    leave = await C.createSchoolLeave(pool, {
      studentId: row.student_id, type: "long",
      reason: suspension ? `Sent home: suspended until ${C.fmtDay(x.return_on)} (${CATEGORY_LABEL[row.category]})` : `Sent home: expelled (${CATEGORY_LABEL[row.category]})`,
      minutes, returnNotBefore: suspension ? x.return_on : "2099-12-31", origin: x.action, originId: row.id, actor: handler,
    });
    if (leave.id) {
      await pool.request().input("id", sql.Int, row.id).input("lid", sql.Int, leave.id).query(`UPDATE discipline_incidents SET leave_out_id = @lid WHERE id = @id`);
      saved.leave_out_id = leave.id;
      await deps.notifyUsers(pool, [{ id: row.student_id, source: "Students" }], {
        title: suspension ? "You have been suspended" : "You have been expelled",
        message: suspension
          ? `You are suspended until ${C.fmtDay(x.return_on)}. Go home with your parent or guardian. Gate code: ${leave.code || "ask the office"}.`
          : `You have been expelled. Go home with your parent or guardian. Gate code: ${leave.code || "ask the office"}.`,
        type: "leave_admin_granted", createdByName: handler || "Discipline", link: "/student/leave",
      });
      notes.push(`Leave created (gate code ${leave.code || "not set"}).`);
    }
  }

  if (x.sms_parent) {
    const out = await C.smsParents(pool, row.student_id, (school) => parentMessage(saved, school), { tenant, deps });
    await pool.request().input("id", sql.Int, row.id).input("t", sql.DateTime, new Date(now)).input("n", sql.Int, out.sent)
      .query(`UPDATE discipline_incidents SET parent_sms_at = @t, parent_sms_count = ISNULL(parent_sms_count, 0) + @n WHERE id = @id`);
    notes.push(out.sent ? `SMS sent to ${out.sent} parent number${out.sent === 1 ? "" : "s"}.` : out.phones ? "The SMS could not be sent (check SMS settings)." : "No guardian phone on the admission record, so no SMS was sent.");
  }
  if (x.refer_counsellor && !row.refer_counsellor) await tellCounsellors(pool, `${row.student_name}${row.studentClass ? ` (${row.studentClass})` : ""}`, deps);

  return { status: 200, body: { message: [`Action saved: ${ACTION_LABEL[x.action]}.`, ...notes].join(" "), incident: shape(saved), gate_code: leave ? leave.code : null } };
}

async function deleteIncident(pool, user, id) {
  if (require("./access").roleOf(user) !== "admin") return { status: 403, body: { message: "Only the principal (administrator) can delete an incident." } };
  const iid = Number.parseInt(id, 10);
  if (!Number.isInteger(iid) || iid <= 0) return { status: 400, body: { message: "Invalid incident" } };
  const r = await pool.request().input("id", sql.Int, iid).query(`SELECT TOP 1 id, leave_out_id FROM discipline_incidents WHERE id = @id`);
  const row = (r.recordset || [])[0];
  if (!row) return { status: 404, body: { message: "Incident not found" } };
  if (row.leave_out_id) return { status: 409, body: { message: "This incident sent the student home. Revoke that leave on the Leave-out page first, then delete." } };
  await pool.request().input("id", sql.Int, iid).query(`DELETE FROM discipline_incidents WHERE id = @id`);
  return { status: 200, body: { message: "Incident deleted." } };
}

/* Pure: one student's conduct sentence for the report card from their incidents in the period. */
function conductText(list) {
  const items = Array.isArray(list) ? list : [];
  if (!items.length) return "Good conduct. No discipline cases this term.";
  const n = (a) => items.filter((i) => i.action === a).length;
  const exp = n("expulsion"), sus = n("suspension"), pun = n("punishment"), warn = n("warning");
  const parts = [];
  if (sus) parts.push(`suspended ${sus === 1 ? "once" : `${sus} times`}`);
  if (pun) parts.push(`${pun} punishment${pun === 1 ? "" : "s"}`);
  if (warn) parts.push(`${warn} warning${warn === 1 ? "" : "s"}`);
  const cats = [...new Set(items.map((i) => (CATEGORY_LABEL[i.category] || "").toLowerCase()).filter(Boolean))].slice(0, 3);
  const what = cats.length ? ` (${cats.join(", ")})` : "";
  if (exp) return `Expelled this term${what}.`;
  if (!parts.length) return `${items.length} discipline case${items.length === 1 ? "" : "s"} this term${what}. Keep improving.`;
  const lead = parts.join(", ");
  return `${lead[0].toUpperCase()}${lead.slice(1)} this term${what}. ${sus ? "Behaviour must improve." : "Keep improving."}`;
}

/* Conduct for every student of a class over a period (default: the last 90 days). Counselling is never read. */
async function conductForClass(pool, scope, className, { from, to, now = Date.now() } = {}) {
  const cls = C.oneLine(className, 100).toUpperCase();
  if (!cls) return { status: 400, body: { message: "Choose a class" } };
  if (!require("./access").scopeCovers(scope, cls)) return { status: 403, body: { message: "You can only see conduct for your own class." } };
  const today = C.todayKe(now);
  const f = C.dateOrNull(from) || C.todayKe(now - 90 * 86400000);
  const t = C.dateOrNull(to) || today;
  const r = await pool.request().input("cls", sql.NVarChar(100), cls)
    .input("from", sql.Date, new Date(`${f}T00:00:00Z`)).input("to", sql.Date, new Date(`${t}T00:00:00Z`))
    .query(`SELECT di.student_id, di.category, di.action FROM discipline_incidents di INNER JOIN Students s ON s.id = di.student_id
            WHERE UPPER(LTRIM(RTRIM(s.studentClass))) = @cls AND di.status = 'closed' AND di.incident_date >= @from AND di.incident_date <= @to`);
  const by = {};
  for (const x of r.recordset || []) (by[x.student_id] = by[x.student_id] || []).push(x);
  const rows = {};
  for (const [sid, list] of Object.entries(by)) {
    rows[sid] = { cases: list.length, warnings: list.filter((i) => i.action === "warning").length, punishments: list.filter((i) => i.action === "punishment").length,
      suspensions: list.filter((i) => i.action === "suspension").length, expulsions: list.filter((i) => i.action === "expulsion").length, text: conductText(list) };
  }
  return { status: 200, body: { class: cls, from: f, to: t, rows, none_text: conductText([]) } };
}

/* The student's own report card (update 91). Only decided cases of the last 90 days count. A school that has never
   recorded an incident gets text null (no "Good conduct" line on every report just because nothing is recorded). */
async function conductForStudent(pool, studentId, { now = Date.now() } = {}) {
  const sid = Number.parseInt(studentId, 10);
  if (!Number.isInteger(sid) || sid <= 0) return { text: null };
  const used = await pool.request().query("SELECT TOP 1 id FROM discipline_incidents");
  if (!(used.recordset || []).length) return { text: null };
  const f = C.todayKe(now - 90 * 86400000);
  const r = await pool.request().input("sid", sql.Int, sid).input("from", sql.Date, new Date(`${f}T00:00:00Z`))
    .query("SELECT di.category, di.action FROM discipline_incidents di WHERE di.student_id = @sid AND di.status = 'closed' AND di.incident_date >= @from");
  return { text: conductText(r.recordset || []), from: f };
}

/* For the parent portal: what the school shared (or always shares). */
async function sharedForParent(pool, studentId) {
  const r = await pool.request().input("sid", sql.Int, studentId)
    .query(`${SELECT} WHERE di.student_id = @sid AND di.status = 'closed' AND (di.share_parent = 1 OR di.action IN ('suspension','expulsion')) ORDER BY di.incident_date DESC, di.id DESC`);
  return (r.recordset || []).slice(0, 50).map((x) => ({
    id: x.id, date: C.dayStr(x.incident_date), category: CATEGORY_LABEL[x.category] || x.category,
    action: x.action ? ACTION_LABEL[x.action] : null, action_detail: x.action === "punishment" || x.action === "warning" ? x.action_detail || null : null,
    suspend_from: C.dayStr(x.suspend_from), return_on: C.dayStr(x.return_on), note: x.parent_text || null,
  }));
}

module.exports = {
  CATEGORIES, CATEGORY_LABEL, ACTIONS, ACTION_LABEL, ALWAYS_SHARED, MAX_SUSPENSION_DAYS,
  validateIncident, validateAction, parentMessage, shape, listIncidents, getIncident, createIncident, decideAction,
  deleteIncident, conductText, conductForClass, conductForStudent, sharedForParent,
};
