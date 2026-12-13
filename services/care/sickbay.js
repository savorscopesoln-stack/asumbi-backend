/* =========================================================================
   SICK BAY (update 91) — table clinic_visits + the health fields of student_admission_details.
   Run by the principal and office accounts given the "Sick bay" page.
   A visit ends one of four ways:
     back_to_class   treated and back to class
     rest            stays in the sick bay; "Discharge" later (back to class, sent home or hospital)
     sent_home       an emergency leave for N days (the parent collects at the gate) + SMS to the parents
     hospital        an emergency leave (until discharged, or N days) + SMS to the parents
   Sent home and hospital are always shared with the parent in the parent portal; others when ticked.
   Health record: blood group, allergies, medical conditions, special needs, regular medicine.
   Kitchen: every current student with allergies (and the warning on the meal scan).
========================================================================= */
const sql = require("mssql");
const C = require("./common");

const OUTCOMES = [["back_to_class", "Back to class"], ["rest", "Resting in the sick bay"], ["sent_home", "Sent home"], ["hospital", "Taken to hospital"]];
const OUTCOME_LABEL = Object.fromEntries(OUTCOMES);
const AWAY = ["sent_home", "hospital"];
const HEALTH_FIELDS = [["blood_group", 5], ["allergies", 300], ["medical_conditions", 500], ["special_needs", 300], ["regular_medication", 300]];
const BLOOD = ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"];

const bool = (v) => v === true || v === 1 || v === "1" || v === "true" || v === "on";

/* Pure */
function validateVisit(body) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const outcome = OUTCOME_LABEL[b.outcome] ? b.outcome : "";
  const t = b.temperature === "" || b.temperature === undefined || b.temperature === null ? null : Number(b.temperature);
  const daysRaw = b.days_away === "" || b.days_away === undefined || b.days_away === null ? null : Number(b.days_away);
  const v = {
    student_id: Number.parseInt(b.student_id, 10),
    complaint: C.oneLine(b.complaint, 300),
    temperature: t === null ? null : Math.round(t * 10) / 10,
    findings: C.oneLine(b.findings, 300),
    treatment: C.clean(b.treatment, 500),
    outcome,
    hospital: C.oneLine(b.hospital, 150),
    days_away: outcome === "sent_home" ? (daysRaw === null ? 2 : daysRaw) : outcome === "hospital" ? (daysRaw === null ? 0 : daysRaw) : null,
    share_parent: AWAY.includes(outcome) ? true : bool(b.share_parent),
    sms_parent: AWAY.includes(outcome) ? true : bool(b.sms_parent),
  };
  const errors = [];
  if (!Number.isInteger(v.student_id) || v.student_id <= 0) errors.push("the student");
  if (v.complaint.length < 3) errors.push("what the student complains of");
  if (!outcome) errors.push("what happened next (the outcome)");
  if (v.temperature !== null && (!Number.isFinite(v.temperature) || v.temperature < 30 || v.temperature > 45)) errors.push("a temperature between 30 and 45 °C (or leave it empty)");
  if (outcome === "hospital" && !v.hospital) errors.push("the hospital or clinic");
  if (v.days_away !== null && (!Number.isInteger(v.days_away) || v.days_away < (outcome === "sent_home" ? 1 : 0) || v.days_away > 30)) errors.push(outcome === "sent_home" ? "the days at home (1 to 30)" : "the days away (0 to 30; 0 = until discharged)");
  return errors.length ? { ok: false, message: `Fill in ${errors.join(", ")}.` } : { ok: true, value: v };
}

/* Pure: SMS + parent portal text. */
function parentMessage(v, school = {}) {
  const who = `${C.firstName(v.student_name)}${v.admissionNo ? ` (${v.admissionNo})` : ""}`;
  const head = school.name ? `${school.name}: ` : "";
  let body;
  if (v.outcome === "hospital") body = `${who} was taken to ${v.hospital || "hospital"} from the school sick bay (${v.complaint}).`;
  else if (v.outcome === "sent_home") body = `${who} is unwell (${v.complaint}) and is being sent home for ${v.days_away || 1} day${(v.days_away || 1) === 1 ? "" : "s"}. Please collect them at the gate.`;
  else body = `${who} was seen at the school sick bay today (${v.complaint})${v.treatment ? `; treatment: ${C.oneLine(v.treatment, 100)}` : ""}.`;
  const tail = school.name ? (school.phone ? ` Please call the school on ${school.phone}.` : " Please contact the school.") : "";
  return `${head}${body}${tail}`;
}

const shape = (r) => ({
  id: r.id, student_id: r.student_id, student_name: r.student_name || null, admissionNo: r.admissionNo || null, class_name: r.studentClass || r.class_name || null,
  visit_time: C.iso(r.visit_time), complaint: r.complaint, temperature: r.temperature === null || r.temperature === undefined ? null : Number(r.temperature),
  findings: r.findings || null, treatment: r.treatment || null, outcome: r.outcome, outcome_label: OUTCOME_LABEL[r.outcome] || r.outcome,
  hospital: r.hospital || null, days_away: r.days_away === null || r.days_away === undefined ? null : r.days_away,
  left_at: C.iso(r.left_at), resting: r.outcome === "rest" && !r.left_at, leave_out_id: r.leave_out_id || null,
  share_parent: !!r.share_parent, parent_sms_at: C.iso(r.parent_sms_at), parent_sms_count: r.parent_sms_count || 0,
  recorded_by: r.recorded_by_name || null, discharged_by: r.discharged_by_name || null,
});

const SELECT = `SELECT cv.*, s.name AS student_name, s.admissionNo, s.studentClass FROM clinic_visits cv LEFT JOIN Students s ON s.id = cv.student_id`;
const dayRange = (day) => { const from = new Date(Date.parse(`${day}T00:00:00Z`) - 3 * 3600 * 1000); return { from, to: new Date(from.getTime() + 86400000) }; };

async function listVisits(pool, q = {}, now = Date.now()) {
  const sid = Number.parseInt(q.student_id, 10);
  if (Number.isInteger(sid) && sid > 0) {
    const r = await pool.request().input("sid", sql.Int, sid).query(`${SELECT} WHERE cv.student_id = @sid ORDER BY cv.visit_time DESC`);
    return { date: null, rows: (r.recordset || []).slice(0, 100).map(shape), counts: null };
  }
  const day = C.dateOrNull(q.date) || C.todayKe(now);
  const { from, to } = dayRange(day);
  const r = await pool.request().input("from", sql.DateTime, from).input("to", sql.DateTime, to).query(`
    ${SELECT} WHERE (cv.visit_time >= @from AND cv.visit_time < @to) OR (cv.outcome = 'rest' AND cv.left_at IS NULL AND cv.visit_time < @to)
    ORDER BY CASE WHEN cv.outcome = 'rest' AND cv.left_at IS NULL THEN 0 ELSE 1 END, cv.visit_time DESC`);
  const rows = (r.recordset || []).slice(0, 500).map(shape);
  const inDay = rows.filter((x) => x.visit_time && C.todayKe(Date.parse(x.visit_time)) === day);
  return {
    date: day,
    rows,
    counts: {
      visits: inDay.length,
      resting: rows.filter((x) => x.resting).length,
      sent_home: inDay.filter((x) => x.outcome === "sent_home").length,
      hospital: inDay.filter((x) => x.outcome === "hospital").length,
    },
  };
}

/* The emergency leave and the SMS for sent home / hospital. Returns notes for the message. */
async function sendAway(pool, visit, st, { actor, tenant, now, deps }) {
  const notes = [];
  const days = Number(visit.days_away) || 0;
  const leave = await C.createSchoolLeave(pool, {
    studentId: st.id, type: "emergency",
    reason: visit.outcome === "hospital" ? `Taken to hospital: ${visit.hospital} (${visit.complaint})` : `Sent home sick (${visit.complaint})`,
    minutes: days * 1440, origin: visit.outcome === "hospital" ? "hospital" : "sick", originId: visit.id, actor,
  });
  if (leave.id) {
    await pool.request().input("id", sql.Int, visit.id).input("lid", sql.Int, leave.id).query(`UPDATE clinic_visits SET leave_out_id = @lid WHERE id = @id`);
    notes.push(`Emergency leave created (gate code ${leave.code || "not set"}).`);
  }
  await deps.notifyOffice(pool, "Leave-out", {
    title: visit.outcome === "hospital" ? "Student taken to hospital" : "Student sent home sick",
    message: `${st.name}${st.studentClass ? ` (${st.studentClass})` : ""}: ${visit.outcome === "hospital" ? `taken to ${visit.hospital}` : `sent home for ${days || 1} day${days === 1 ? "" : "s"}`} (${visit.complaint}). Gate code ${leave.code || "not set"}.`,
    type: "leave_admin_granted", createdByName: actor || "Sick bay", link: "/leave-out",
  });
  return { notes, leave };
}

async function smsFor(pool, visit, st, { tenant, now, deps }) {
  const out = await C.smsParents(pool, st.id, (school) => parentMessage({ ...visit, student_name: st.name, admissionNo: st.admissionNo }, school), { tenant, deps });
  await pool.request().input("id", sql.Int, visit.id).input("t", sql.DateTime, new Date(now)).input("n", sql.Int, out.sent)
    .query(`UPDATE clinic_visits SET parent_sms_at = @t, parent_sms_count = ISNULL(parent_sms_count, 0) + @n WHERE id = @id`);
  return out.sent ? `SMS sent to ${out.sent} parent number${out.sent === 1 ? "" : "s"}.` : out.phones ? "The SMS could not be sent (check SMS settings)." : "No guardian phone on the admission record, so no SMS was sent.";
}

async function createVisit(pool, user, body, { actor, tenant = "default", now = Date.now(), deps = C.defaultDeps() } = {}) {
  const v = validateVisit(body);
  if (!v.ok) return { status: 400, body: { message: v.message } };
  const x = v.value;
  const st = await C.getStudent(pool, x.student_id);
  if (!st || !C.isCurrent(st.status)) return { status: 404, body: { message: "Student not found" } };
  const r = await pool.request()
    .input("sid", sql.Int, st.id).input("cls", sql.NVarChar(100), st.studentClass || null).input("t", sql.DateTime, new Date(now))
    .input("c", sql.NVarChar(300), x.complaint).input("temp", sql.Decimal(4, 1), x.temperature).input("f", sql.NVarChar(300), x.findings || null)
    .input("tr", sql.NVarChar(500), x.treatment || null).input("o", sql.NVarChar(20), x.outcome).input("h", sql.NVarChar(150), x.hospital || null)
    .input("days", sql.Int, x.days_away).input("left", sql.DateTime, x.outcome === "rest" ? null : new Date(now))
    .input("share", sql.Bit, x.share_parent ? 1 : 0).input("uid", sql.Int, user.id).input("by", sql.NVarChar(200), actor || null)
    .query(`INSERT INTO clinic_visits (student_id, class_name, visit_time, complaint, temperature, findings, treatment, outcome, hospital, days_away,
              left_at, share_parent, recorded_by_id, recorded_by_name, created_at)
            OUTPUT INSERTED.id
            VALUES (@sid, @cls, @t, @c, @temp, @f, @tr, @o, @h, @days, @left, @share, @uid, @by, @t)`);
  const id = r.recordset && r.recordset[0] && r.recordset[0].id;
  const visit = { ...x, id };
  const notes = [];
  let gate = null;
  if (AWAY.includes(x.outcome)) {
    const away = await sendAway(pool, visit, st, { actor, tenant, now, deps });
    notes.push(...away.notes);
    gate = away.leave.code;
  }
  if (x.sms_parent) notes.push(await smsFor(pool, visit, st, { tenant, now, deps }));
  return { status: 201, body: { message: [`Visit saved for ${st.name}: ${OUTCOME_LABEL[x.outcome].toLowerCase()}.`, ...notes].join(" "), id, gate_code: gate } };
}

/* A resting student leaves the sick bay: back to class, sent home or hospital. */
async function discharge(pool, user, id, body, { actor, tenant = "default", now = Date.now(), deps = C.defaultDeps() } = {}) {
  const vid = Number.parseInt(id, 10);
  if (!Number.isInteger(vid) || vid <= 0) return { status: 400, body: { message: "Invalid visit" } };
  const r0 = await pool.request().input("id", sql.Int, vid).query(`${SELECT} WHERE cv.id = @id`);
  const row = (r0.recordset || [])[0];
  if (!row) return { status: 404, body: { message: "Visit not found" } };
  if (row.outcome !== "rest" || row.left_at) return { status: 409, body: { message: `${row.student_name || "The student"} is not in the sick bay.` } };
  const b = body && typeof body === "object" ? body : {};
  const to = ["back_to_class", "sent_home", "hospital"].includes(b.to) ? b.to : "back_to_class";
  const v = validateVisit({ student_id: row.student_id, complaint: row.complaint, outcome: to, hospital: b.hospital, days_away: b.days_away, share_parent: row.share_parent, sms_parent: false });
  if (!v.ok) return { status: 400, body: { message: v.message } };
  const x = v.value;
  const treatment = C.clean([row.treatment, C.clean(b.note, 300)].filter(Boolean).join(" · "), 500);
  const upd = await pool.request().input("id", sql.Int, vid).input("t", sql.DateTime, new Date(now)).input("by", sql.NVarChar(200), actor || null)
    .input("o", sql.NVarChar(20), to).input("h", sql.NVarChar(150), x.hospital || null).input("days", sql.Int, x.days_away)
    .input("tr", sql.NVarChar(500), treatment || null).input("share", sql.Bit, x.share_parent ? 1 : 0)
    .query(`UPDATE clinic_visits SET left_at = @t, discharged_by_name = @by, outcome = @o, hospital = @h, days_away = @days, treatment = @tr, share_parent = @share
            OUTPUT INSERTED.id WHERE id = @id AND left_at IS NULL`);
  if (!(upd.recordset || []).length) return { status: 409, body: { message: "Someone else just discharged this student." } };
  const st = { id: row.student_id, name: row.student_name, admissionNo: row.admissionNo, studentClass: row.studentClass };
  const notes = [];
  let gate = null;
  if (AWAY.includes(to)) {
    const visit = { ...x, id: vid, complaint: row.complaint, treatment };
    const away = await sendAway(pool, visit, st, { actor, tenant, now, deps });
    notes.push(...away.notes);
    gate = away.leave.code;
    notes.push(await smsFor(pool, visit, st, { tenant, now, deps }));
  }
  return { status: 200, body: { message: [`${row.student_name || "The student"}: ${OUTCOME_LABEL[to].toLowerCase()}.`, ...notes].join(" "), gate_code: gate } };
}

/* ---------------- health record ---------------- */
const shapeHealth = (row) => Object.fromEntries(HEALTH_FIELDS.map(([k]) => [k, (row && row[k]) || null]));

async function getHealth(pool, studentId) {
  const st = await C.getStudent(pool, studentId);
  if (!st) return { status: 404, body: { message: "Student not found" } };
  let row = null;
  try {
    row = ((await pool.request().input("sid", sql.Int, st.id)
      .query(`SELECT TOP 1 * FROM student_admission_details WHERE student_id = @sid`)).recordset || [])[0] || null;
  } catch { row = null; }
  const recent = await pool.request().input("sid", sql.Int, st.id).query(`SELECT TOP 5 cv.* FROM clinic_visits cv WHERE cv.student_id = @sid ORDER BY cv.visit_time DESC`).catch(() => ({ recordset: [] }));
  return { status: 200, body: { student: { id: st.id, name: st.name, admissionNo: st.admissionNo || null, studentClass: st.studentClass || null }, health: shapeHealth(row), recent: (recent.recordset || []).map(shape) } };
}

/* Pure */
function validateHealth(body) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const out = {};
  for (const [k, max] of HEALTH_FIELDS) {
    if (b[k] === undefined) continue;
    const val = k === "blood_group" ? String(b[k] || "").trim().toUpperCase() : C.clean(b[k], max);
    if (k === "blood_group" && val && !BLOOD.includes(val)) return { ok: false, message: "Choose a blood group like O+ (or leave it empty)." };
    out[k] = val || null;
  }
  if (!Object.keys(out).length) return { ok: false, message: "Nothing to save." };
  return { ok: true, value: out };
}

async function saveHealth(pool, studentId, body, { actor } = {}) {
  const st = await C.getStudent(pool, studentId);
  if (!st) return { status: 404, body: { message: "Student not found" } };
  const v = validateHealth(body);
  if (!v.ok) return { status: 400, body: { message: v.message } };
  const keys = Object.keys(v.value);
  const req = pool.request().input("sid", sql.Int, st.id).input("by", sql.NVarChar(100), String(actor || "Sick bay").slice(0, 100));
  for (const k of keys) req.input(k, sql.NVarChar(500), v.value[k]);
  await req.query(`
    IF EXISTS (SELECT 1 FROM student_admission_details WHERE student_id = @sid)
      UPDATE student_admission_details SET ${keys.map((k) => `${k} = @${k}`).join(", ")}, updated_by = @by, updated_at = SYSUTCDATETIME() WHERE student_id = @sid
    ELSE
      INSERT INTO student_admission_details (student_id, admitted_by, ${keys.join(", ")}) VALUES (@sid, @by, ${keys.map((k) => `@${k}`).join(", ")})`);
  return { status: 200, body: { message: `Health record saved for ${st.name}.` } };
}

/* Current students with anything on their health record (allergies only for the kitchen). */
async function healthList(pool, { search = "", allergiesOnly = false } = {}) {
  const req = pool.request();
  const where = allergiesOnly
    ? ["LEN(LTRIM(RTRIM(ISNULL(d.allergies, '')))) > 0"]
    : ["(LEN(LTRIM(RTRIM(ISNULL(d.allergies, '')))) > 0 OR LEN(LTRIM(RTRIM(ISNULL(d.medical_conditions, '')))) > 0 OR LEN(LTRIM(RTRIM(ISNULL(d.regular_medication, '')))) > 0 OR LEN(LTRIM(RTRIM(ISNULL(d.special_needs, '')))) > 0)"];
  const q = C.oneLine(search, 60);
  if (q) { req.input("q", sql.NVarChar(80), `%${q}%`); where.push("(s.name LIKE @q OR s.admissionNo LIKE @q)"); }
  let rows = [];
  try {
    const r = await req.query(`
      SELECT TOP 2000 s.id, s.name, s.admissionNo, s.studentClass, s.status, d.allergies, d.medical_conditions, d.regular_medication, d.special_needs, d.blood_group
      FROM student_admission_details d INNER JOIN Students s ON s.id = d.student_id
      WHERE ${where.join(" AND ")} ORDER BY s.studentClass, s.name`);
    rows = r.recordset || [];
  } catch { rows = []; }
  return rows.filter((s) => C.isCurrent(s.status)).map((s) => ({
    id: s.id, name: s.name, admissionNo: s.admissionNo || null, studentClass: s.studentClass || null,
    allergies: s.allergies || null, ...(allergiesOnly ? {} : { medical_conditions: s.medical_conditions || null, regular_medication: s.regular_medication || null, special_needs: s.special_needs || null, blood_group: s.blood_group || null }),
  }));
}

/* One student's allergies (the kitchen meal scan). */
async function allergiesOf(pool, studentId) {
  try {
    const r = await pool.request().input("sid", sql.Int, studentId).query(`SELECT TOP 1 allergies FROM student_admission_details WHERE student_id = @sid`);
    const a = (((r.recordset || [])[0] || {}).allergies || "").trim();
    return a || null;
  } catch {
    return null;
  }
}

/* For the parent portal. */
async function sharedForParent(pool, studentId) {
  const r = await pool.request().input("sid", sql.Int, studentId)
    .query(`SELECT TOP 50 cv.* FROM clinic_visits cv WHERE cv.student_id = @sid AND (cv.share_parent = 1 OR cv.outcome IN ('sent_home','hospital')) ORDER BY cv.visit_time DESC`);
  return (r.recordset || []).map((x) => ({
    id: x.id, time: C.iso(x.visit_time), complaint: x.complaint, treatment: x.treatment || null,
    outcome: OUTCOME_LABEL[x.outcome] || x.outcome, hospital: x.hospital || null, days_away: x.days_away === null || x.days_away === undefined ? null : x.days_away,
  }));
}

module.exports = {
  OUTCOMES, OUTCOME_LABEL, HEALTH_FIELDS, BLOOD, validateVisit, parentMessage, shape, listVisits, createVisit, discharge,
  getHealth, validateHealth, saveHealth, healthList, allergiesOf, sharedForParent,
};
