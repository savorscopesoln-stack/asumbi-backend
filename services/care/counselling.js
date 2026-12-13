/* =========================================================================
   COUNSELLING (update 91) — table counselling_notes. PRIVATE.
   Only the principal (admin) and office accounts given the "Counselling" page reach these functions
   (routes/care.js checks access.canCounsel first). Teachers, the discipline office and parents never see a note.
   A note can be edited or deleted only by the person who wrote it, or by the principal.
   Referrals: discipline incidents ticked "refer to the counsellor" (only the type, date and class are shown here,
   the counsellor opens the case with the student).
========================================================================= */
const sql = require("mssql");
const C = require("./common");

const TOPICS = [
  ["academic", "Academic"], ["behaviour", "Behaviour"], ["family", "Family / home"], ["health", "Health / wellbeing"],
  ["peers", "Friends / relationships"], ["career", "Career guidance"], ["grief", "Loss / grief"], ["other", "Other"],
];
const TOPIC_LABEL = Object.fromEntries(TOPICS);

/* Pure */
function validateNote(body, now = Date.now()) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const today = C.todayKe(now);
  const v = {
    student_id: Number.parseInt(b.student_id, 10),
    session_date: C.dateOrNull(b.session_date) || today,
    topic: TOPIC_LABEL[b.topic] ? b.topic : "",
    notes: C.clean(b.notes, 4000),
    follow_up: C.dateOrNull(b.follow_up),
    incident_id: Number.parseInt(b.incident_id, 10) > 0 ? Number.parseInt(b.incident_id, 10) : null,
  };
  const errors = [];
  if (!Number.isInteger(v.student_id) || v.student_id <= 0) errors.push("the student");
  if (!v.topic) errors.push("the topic");
  if (v.notes.length < 5) errors.push("the notes");
  if (v.session_date > today) errors.push("a session date that is not in the future");
  if (v.follow_up && v.follow_up < v.session_date) errors.push("a follow-up date after the session");
  return errors.length ? { ok: false, message: `Fill in ${errors.join(", ")}.` } : { ok: true, value: v };
}

const shape = (r, user) => ({
  id: r.id, student_id: r.student_id, student_name: r.student_name || null, admissionNo: r.admissionNo || null, class_name: r.studentClass || null,
  session_date: C.dayStr(r.session_date), topic: r.topic, topic_label: TOPIC_LABEL[r.topic] || r.topic, notes: r.notes,
  follow_up: C.dayStr(r.follow_up), incident_id: r.incident_id || null, author: r.author_name || null,
  mine: !!user && Number(r.author_id) === Number(user.id), created_at: C.iso(r.created_at), updated_at: C.iso(r.updated_at),
});

const SELECT = `SELECT cn.*, s.name AS student_name, s.admissionNo, s.studentClass FROM counselling_notes cn LEFT JOIN Students s ON s.id = cn.student_id`;

async function listNotes(pool, user, q = {}, now = Date.now()) {
  const req = pool.request();
  const where = ["1 = 1"];
  const sid = Number.parseInt(q.student_id, 10);
  if (Number.isInteger(sid) && sid > 0) { req.input("sid", sql.Int, sid); where.push("cn.student_id = @sid"); }
  if (TOPIC_LABEL[q.topic]) { req.input("tp", sql.NVarChar(40), q.topic); where.push("cn.topic = @tp"); }
  const search = C.oneLine(q.search, 60);
  if (search) { req.input("q", sql.NVarChar(80), `%${search}%`); where.push("(s.name LIKE @q OR s.admissionNo LIKE @q)"); }
  const r = await req.query(`${SELECT} WHERE ${where.join(" AND ")} ORDER BY cn.session_date DESC, cn.id DESC`);
  const rows = (r.recordset || []).slice(0, 500).map((x) => shape(x, user));
  const today = C.todayKe(now);
  const in7 = C.todayKe(now + 7 * 86400000);
  return {
    rows,
    counts: {
      sessions_30d: rows.filter((x) => x.session_date && C.daysBetween(x.session_date, today) <= 30).length,
      students: new Set(rows.map((x) => x.student_id)).size,
      follow_ups_due: rows.filter((x) => x.follow_up && x.follow_up >= today && x.follow_up <= in7).length,
    },
  };
}

async function createNote(pool, user, body, { actor, now = Date.now() } = {}) {
  const v = validateNote(body, now);
  if (!v.ok) return { status: 400, body: { message: v.message } };
  const x = v.value;
  const st = await C.getStudent(pool, x.student_id);
  if (!st) return { status: 404, body: { message: "Student not found" } };
  const r = await pool.request()
    .input("sid", sql.Int, st.id).input("d", sql.Date, new Date(`${x.session_date}T00:00:00Z`)).input("tp", sql.NVarChar(40), x.topic)
    .input("n", sql.NVarChar(4000), x.notes).input("fu", sql.Date, x.follow_up ? new Date(`${x.follow_up}T00:00:00Z`) : null)
    .input("inc", sql.Int, x.incident_id).input("uid", sql.Int, user.id).input("by", sql.NVarChar(200), actor || null).input("t", sql.DateTime, new Date(now))
    .query(`INSERT INTO counselling_notes (student_id, session_date, topic, notes, follow_up, incident_id, author_id, author_name, created_at)
            OUTPUT INSERTED.id VALUES (@sid, @d, @tp, @n, @fu, @inc, @uid, @by, @t)`);
  if (x.incident_id) await markReferralSeen(pool, x.incident_id, actor, now);
  return { status: 201, body: { message: `Note saved for ${st.name}.`, id: r.recordset && r.recordset[0] && r.recordset[0].id } };
}

async function ownNote(pool, user, id) {
  const nid = Number.parseInt(id, 10);
  if (!Number.isInteger(nid) || nid <= 0) return { status: 400, body: { message: "Invalid note" } };
  const r = await pool.request().input("id", sql.Int, nid).query(`SELECT TOP 1 id, author_id FROM counselling_notes WHERE id = @id`);
  const row = (r.recordset || [])[0];
  if (!row) return { status: 404, body: { message: "Note not found" } };
  const admin = require("./access").roleOf(user) === "admin";
  if (!admin && Number(row.author_id) !== Number(user.id)) return { status: 403, body: { message: "Only the person who wrote this note (or the principal) can change it." } };
  return { status: 200, row };
}

async function updateNote(pool, user, id, body, { now = Date.now() } = {}) {
  const own = await ownNote(pool, user, id);
  if (own.status !== 200) return own;
  const v = validateNote({ ...body, student_id: body && body.student_id ? body.student_id : 1 }, now);
  if (!v.ok) return { status: 400, body: { message: v.message } };
  const x = v.value;
  await pool.request().input("id", sql.Int, own.row.id).input("d", sql.Date, new Date(`${x.session_date}T00:00:00Z`)).input("tp", sql.NVarChar(40), x.topic)
    .input("n", sql.NVarChar(4000), x.notes).input("fu", sql.Date, x.follow_up ? new Date(`${x.follow_up}T00:00:00Z`) : null).input("t", sql.DateTime, new Date(now))
    .query(`UPDATE counselling_notes SET session_date = @d, topic = @tp, notes = @n, follow_up = @fu, updated_at = @t WHERE id = @id`);
  return { status: 200, body: { message: "Note updated." } };
}

async function deleteNote(pool, user, id) {
  const own = await ownNote(pool, user, id);
  if (own.status !== 200) return own;
  await pool.request().input("id", sql.Int, own.row.id).query(`DELETE FROM counselling_notes WHERE id = @id`);
  return { status: 200, body: { message: "Note deleted." } };
}

async function listReferrals(pool) {
  const r = await pool.request().query(`
    SELECT TOP 300 di.id, di.student_id, di.incident_date, di.category, di.action, di.referral_seen_at, di.referral_seen_by,
           s.name AS student_name, s.admissionNo, s.studentClass
    FROM discipline_incidents di LEFT JOIN Students s ON s.id = di.student_id
    WHERE di.refer_counsellor = 1
    ORDER BY CASE WHEN di.referral_seen_at IS NULL THEN 0 ELSE 1 END, di.incident_date DESC`);
  const D = require("./discipline");
  const rows = (r.recordset || []).map((x) => ({
    id: x.id, student_id: x.student_id, student_name: x.student_name || null, admissionNo: x.admissionNo || null, class_name: x.studentClass || null,
    incident_date: C.dayStr(x.incident_date), category: D.CATEGORY_LABEL[x.category] || x.category, action: x.action ? D.ACTION_LABEL[x.action] : null,
    seen_at: C.iso(x.referral_seen_at), seen_by: x.referral_seen_by || null,
  }));
  return { rows, waiting: rows.filter((x) => !x.seen_at).length };
}

async function markReferralSeen(pool, incidentId, actor, now = Date.now()) {
  const iid = Number.parseInt(incidentId, 10);
  if (!Number.isInteger(iid) || iid <= 0) return { status: 400, body: { message: "Invalid referral" } };
  const r = await pool.request().input("id", sql.Int, iid).input("t", sql.DateTime, new Date(now)).input("by", sql.NVarChar(200), actor || null)
    .query(`UPDATE discipline_incidents SET referral_seen_at = @t, referral_seen_by = @by OUTPUT INSERTED.id WHERE id = @id AND refer_counsellor = 1 AND referral_seen_at IS NULL`);
  return (r.recordset || []).length ? { status: 200, body: { message: "Marked as seen." } } : { status: 404, body: { message: "Referral not found or already seen" } };
}

module.exports = { TOPICS, TOPIC_LABEL, validateNote, shape, listNotes, createNote, updateNote, deleteNote, listReferrals, markReferralSeen };
