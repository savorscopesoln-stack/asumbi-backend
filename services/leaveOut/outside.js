/* =========================================================================
   STUDENTS OUTSIDE (update 89)

   Everyone the gate let out and has not scanned back in, for the office's live countdown
   (Leave-out and Gate pages), with what is needed to reach them:
     - a manual SMS reminder to the student, the parent/guardian or both (POST /:id/remind);
       the student also gets it as an in-app notice
     - WhatsApp numbers for the student and the parent (table student_whatsapp, set from the
       panel), used for "Chat on WhatsApp" links (https://wa.me/<number>?text=...) that open
       the WhatsApp app / WhatsApp Web so staff can text them directly. When no WhatsApp number
       is saved, the student's phone / the first guardian phone from admission is used.

   Scoping is the leave list's: administrators see every leave, sub_admin never sees long-stay,
   sub_admin_2 sees emergency only.
========================================================================= */
const sql = require("mssql");
const O = require("./overstay");

const MAX_ROWS = 500;
const REMIND_GAP_MS = 60 * 1000; // one manual reminder per leave per minute (double clicks)
const MAX_MESSAGE = 300;
const AUDIENCES = ["student", "parent", "both"];

const defaultDeps = () => ({
  notifyUsers: (...a) => require("../../utils/notify").notifyUsers(...a),
  sendSms: (...a) => require("../studentFees/notify").sendSms(...a),
});

/* Pure: SQL filter for the role (mirrors GET /api/leave-outs). */
function scopeSql(role) {
  const r = String(role || "").toLowerCase();
  if (r === "sub_admin_2") return " AND lo.leave_type = 'emergency'";
  if (r === "sub_admin") return " AND lo.leave_type <> 'long'";
  return "";
}
function canSeeType(role, leaveType) {
  const r = String(role || "").toLowerCase();
  if (r === "sub_admin_2") return leaveType === "emergency";
  if (r === "sub_admin") return leaveType !== "long";
  return true;
}

/* Pure: a number WhatsApp accepts in wa.me links (country code + number, digits only), or null.
   Kenyan forms (0712..., 712..., 254712..., +254 712...) become 2547...; other countries must be
   written with + or 00 and their country code. */
function normalizeWa(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const intl = /^(\+|00)/.test(s);
  let d = s.replace(/\D/g, "");
  if (s.startsWith("00")) d = d.slice(2);
  if (intl && d.startsWith("0")) return null; // "+07..." is neither local nor international
  const { normalizeKePhone } = require("../studentFees/util");
  const ke = normalizeKePhone(intl ? "+" + d : d);
  if (ke) return ke;
  if (intl && d.length >= 8 && d.length <= 15 && !d.startsWith("0")) return d;
  return null;
}

/* Pure: body { student_number, parent_number, parent_label } -> clean values or errors. */
function validateContacts(body) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const errors = [];
  const out = { student_number: null, parent_number: null, parent_label: null };
  for (const [key, label] of [["student_number", "Student WhatsApp number"], ["parent_number", "Parent WhatsApp number"]]) {
    const v = b[key] === undefined || b[key] === null ? "" : String(b[key]).trim();
    if (!v) continue;
    if (v.length > 30) { errors.push(`${label} is too long.`); continue; }
    const n = normalizeWa(v);
    if (!n) errors.push(`${label} is not a valid number. Use 07XX XXX XXX, or +country code for numbers outside Kenya.`);
    else out[key] = "+" + n;
  }
  const label = b.parent_label === undefined || b.parent_label === null ? "" : String(b.parent_label).replace(/[\u0000-\u001f<>]/g, "").trim();
  if (label.length > 60) errors.push("Parent name or relationship must be 60 characters or fewer.");
  else out.parent_label = label || null;
  return errors.length ? { ok: false, errors } : { ok: true, value: out };
}

/* Pure: the ready-made SMS / WhatsApp texts for one leave. */
function defaultMessages(leave, school, now = Date.now()) {
  const due = O.expectedReturn(leave);
  const late = !!(due && now >= due.getTime());
  const when = due ? O.fmtTime(due, now) : "the agreed time";
  const first = O.firstName(leave.student_name);
  const type = O.typeLabel(leave);
  const name = school && school.name ? school.name : "The school";
  const call = school && school.phone ? ` Please call the school on ${school.phone}.` : " Please contact the school.";
  return {
    student: late
      ? `${name}: Hi ${first}, your ${type} leave ended at ${when}. Please report back to school now.`
      : `${name}: Hi ${first}, your ${type} leave ends at ${when}. Please be back at the gate by then.`,
    parent: late
      ? `${name}: ${first} (${leave.admissionNo || "adm. no. not set"}) was due back from ${type} leave at ${when} and has not yet returned.${call}`
      : `${name}: ${first} (${leave.admissionNo || "adm. no. not set"}) is out on ${type} leave and is due back at ${when}.`,
  };
}

const LEAVE_COLUMNS = `lo.id, lo.student_id, lo.leave_type, lo.status, lo.reason, lo.duration, lo.exit_time, lo.reentry_time,
  lo.overstay_student_at, lo.overstay_admin_at, lo.overstay_parent_at, lo.reminder_count, lo.last_reminder_at, lo.last_reminder_by_name,
  s.name AS student_name, s.admissionNo, s.studentClass, s.phone AS student_phone`;

async function guardiansFor(pool, ids) {
  const map = new Map();
  if (!ids.length) return map;
  try {
    const req = pool.request();
    const ps = ids.map((id, i) => { req.input(`s${i}`, sql.Int, id); return `@s${i}`; });
    const r = await req.query(`
      IF OBJECT_ID(N'student_admission_details', N'U') IS NOT NULL
        SELECT student_id, guardian1_name, guardian1_phone, guardian2_phone, guardian3_phone FROM student_admission_details WHERE student_id IN (${ps.join(", ")})
      ELSE SELECT TOP 0 CAST(NULL AS INT) AS student_id, CAST(NULL AS NVARCHAR(150)) AS guardian1_name, CAST(NULL AS NVARCHAR(30)) AS guardian1_phone, CAST(NULL AS NVARCHAR(30)) AS guardian2_phone, CAST(NULL AS NVARCHAR(30)) AS guardian3_phone`);
    for (const g of r.recordset || []) map.set(Number(g.student_id), g);
  } catch { /* contacts are a convenience; the list still shows */ }
  return map;
}

async function whatsappFor(pool, ids) {
  const map = new Map();
  if (!ids.length) return map;
  try {
    const req = pool.request();
    const ps = ids.map((id, i) => { req.input(`w${i}`, sql.Int, id); return `@w${i}`; });
    const r = await req.query(`SELECT student_id, student_number, parent_number, parent_label FROM student_whatsapp WHERE student_id IN (${ps.join(", ")})`);
    for (const w of r.recordset || []) map.set(Number(w.student_id), w);
  } catch { /* table not created yet */ }
  return map;
}

/* Pure: phones -> distinct valid Kenyan numbers, as written. */
function validPhones(list) {
  const { normalizeKePhone } = require("../studentFees/util");
  const seen = new Set();
  return list.filter((p) => { const n = normalizeKePhone(p); if (!n || seen.has(n)) return false; seen.add(n); return true; });
}

/* Pure: one row for the panel. */
function shapeRow(leave, g, w, school, now) {
  const due = O.expectedReturn(leave);
  const guardianPhones = validPhones([g && g.guardian1_phone, g && g.guardian2_phone, g && g.guardian3_phone]);
  const studentPhone = validPhones([leave.student_phone])[0] || null;
  const waStudent = normalizeWa(w && w.student_number) || normalizeWa(studentPhone);
  const waParent = normalizeWa(w && w.parent_number) || normalizeWa(guardianPhones[0]);
  return {
    id: leave.id,
    student_id: leave.student_id,
    student_name: leave.student_name || `Student ${leave.student_id}`,
    admissionNo: leave.admissionNo || null,
    studentClass: leave.studentClass || null,
    leave_type: leave.leave_type,
    status: leave.status,
    reason: leave.reason || null,
    duration: leave.duration,
    exit_time: leave.exit_time ? new Date(leave.exit_time).toISOString() : null,
    due_at: due ? due.toISOString() : null,
    overdue: !!(due && now >= due.getTime()),
    notices: { student: !!leave.overstay_student_at, admin: !!leave.overstay_admin_at, parent: !!leave.overstay_parent_at },
    reminders: {
      count: Number(leave.reminder_count) || 0,
      last_at: leave.last_reminder_at ? new Date(leave.last_reminder_at).toISOString() : null,
      last_by: leave.last_reminder_by_name || null,
    },
    contacts: {
      student_phone: studentPhone,
      guardian_name: (g && g.guardian1_name) || null,
      guardian_phones: guardianPhones,
      whatsapp: {
        student_number: (w && w.student_number) || null,
        parent_number: (w && w.parent_number) || null,
        parent_label: (w && w.parent_label) || null,
      },
      wa: { student: waStudent, parent: waParent },
    },
    messages: defaultMessages(leave, school, now),
  };
}

async function listOutside(pool, { role, now = Date.now() } = {}) {
  const r = await pool.request().query(`
    SELECT TOP ${MAX_ROWS} ${LEAVE_COLUMNS}
    FROM leave_outs lo LEFT JOIN Students s ON s.id = lo.student_id
    WHERE lo.exit_time IS NOT NULL AND lo.reentry_time IS NULL${scopeSql(role)}
    ORDER BY lo.exit_time ASC`);
  const leaves = r.recordset || [];
  const ids = [...new Set(leaves.map((l) => Number(l.student_id)).filter(Boolean))];
  const [g, w, school] = await Promise.all([guardiansFor(pool, ids), whatsappFor(pool, ids), O.schoolContact(pool)]);
  const rows = leaves.map((l) => shapeRow(l, g.get(Number(l.student_id)), w.get(Number(l.student_id)), school, now));
  // overdue first (longest overdue on top), then the soonest due; no deadline last
  rows.sort((a, b) => (a.due_at ? Date.parse(a.due_at) : Infinity) - (b.due_at ? Date.parse(b.due_at) : Infinity));
  return { server_now: new Date(now).toISOString(), rows };
}

async function saveContacts(pool, studentId, body, actorName) {
  const sid = Number.parseInt(studentId, 10);
  if (!Number.isInteger(sid) || sid <= 0) return { status: 400, body: { message: "Invalid student" } };
  const v = validateContacts(body);
  if (!v.ok) return { status: 400, body: { message: v.errors.join(" "), errors: v.errors } };
  const st = await pool.request().input("id", sql.Int, sid).query(`SELECT TOP 1 id FROM Students WHERE id = @id`);
  if (!(st.recordset && st.recordset[0])) return { status: 404, body: { message: "Student not found" } };
  await pool.request()
    .input("id", sql.Int, sid)
    .input("s", sql.NVarChar(30), v.value.student_number)
    .input("p", sql.NVarChar(30), v.value.parent_number)
    .input("l", sql.NVarChar(60), v.value.parent_label)
    .input("by", sql.NVarChar(200), actorName || null)
    .query(`
      UPDATE student_whatsapp SET student_number = @s, parent_number = @p, parent_label = @l, updated_at = GETDATE(), updated_by_name = @by WHERE student_id = @id;
      IF @@ROWCOUNT = 0
        INSERT INTO student_whatsapp (student_id, student_number, parent_number, parent_label, updated_at, updated_by_name)
        VALUES (@id, @s, @p, @l, GETDATE(), @by);`);
  return { status: 200, body: { message: "WhatsApp numbers saved", whatsapp: v.value } };
}

const maskPhone = (p) => { const d = String(p || "").replace(/\D/g, ""); return d.length > 6 ? `${d.slice(0, d.length - 6)}···${d.slice(-3)}` : d; };

/* POST /:id/remind  { to: student|parent|both, message? } */
async function sendReminder(pool, { leaveId, to, message, role, actorName, actorId, tenant = "default", now = Date.now(), deps = defaultDeps() }) {
  const id = Number.parseInt(leaveId, 10);
  if (!Number.isInteger(id) || id <= 0) return { status: 400, body: { message: "Invalid leave" } };
  const audience = String(to || "").toLowerCase();
  if (!AUDIENCES.includes(audience)) return { status: 400, body: { message: "Choose who gets the reminder: student, parent or both." } };
  const custom = message === undefined || message === null ? "" : String(message).replace(/[\u0000-\u0008\u000b-\u001f]/g, "").trim();
  if (custom.length > MAX_MESSAGE) return { status: 400, body: { message: `The message must be ${MAX_MESSAGE} characters or fewer.` } };

  const r = await pool.request().input("id", sql.Int, id).query(`
    SELECT ${LEAVE_COLUMNS} FROM leave_outs lo LEFT JOIN Students s ON s.id = lo.student_id WHERE lo.id = @id`);
  const leave = (r.recordset || [])[0];
  if (!leave || !canSeeType(role, leave.leave_type)) return { status: 404, body: { message: "Leave not found" } };
  if (!leave.exit_time || leave.reentry_time) return { status: 409, body: { message: "This student is not outside: reminders are for students who went out and are not back yet." } };
  if (leave.last_reminder_at && now - new Date(leave.last_reminder_at).getTime() < REMIND_GAP_MS) {
    return { status: 429, body: { message: "A reminder was sent less than a minute ago. Wait a moment before sending another." } };
  }

  const school = await O.schoolContact(pool);
  const texts = defaultMessages(leave, school, now);
  const results = [];
  let inApp = false;

  if (audience === "student" || audience === "both") {
    const text = custom || texts.student;
    await deps.notifyUsers(pool, [{ id: leave.student_id, source: "Students" }], {
      title: "Reminder from the office", message: text, type: "leave_urgent",
      createdBy: actorId || null, createdBySource: actorId ? "Users" : null, createdByName: actorName || "Leave-out", link: "/student/leave",
    });
    inApp = true;
    const phone = validPhones([leave.student_phone])[0];
    if (phone) {
      let out; try { out = await deps.sendSms(tenant, phone, text, pool); } catch (e) { out = { sent: false, reason: e.message }; }
      results.push({ audience: "student", phone: maskPhone(phone), sent: !!(out && out.sent), reason: out && !out.sent ? out.reason || "not sent" : null });
    } else {
      results.push({ audience: "student", phone: null, sent: false, reason: "no phone number on the student's record" });
    }
  }
  if (audience === "parent" || audience === "both") {
    const text = custom || texts.parent;
    const g = await O.guardianContacts(pool, leave.student_id);
    if (!g.phones.length) results.push({ audience: "parent", phone: null, sent: false, reason: "no guardian phone recorded at admission" });
    for (const p of g.phones) {
      let out; try { out = await deps.sendSms(tenant, p, text, pool); } catch (e) { out = { sent: false, reason: e.message }; }
      results.push({ audience: "parent", phone: maskPhone(p), sent: !!(out && out.sent), reason: out && !out.sent ? out.reason || "not sent" : null });
    }
  }

  const sms = results.filter((x) => x.sent).length;
  if (sms || inApp) {
    await pool.request()
      .input("id", sql.Int, id)
      .input("now", sql.DateTime, new Date(now))
      .input("by", sql.NVarChar(200), actorName || null)
      .query(`UPDATE leave_outs SET reminder_count = ISNULL(reminder_count, 0) + 1, last_reminder_at = @now, last_reminder_by_name = @by WHERE id = @id`);
  }
  const failed = results.filter((x) => !x.sent);
  const parts = [];
  if (sms) parts.push(`SMS sent to ${sms} number${sms === 1 ? "" : "s"}`);
  if (inApp) parts.push("the student was notified in the app");
  if (failed.length) parts.push(`not sent: ${[...new Set(failed.map((f) => `${f.audience} (${f.reason})`))].join("; ")}`);
  return {
    status: sms || inApp ? 200 : 422,
    body: { ok: sms > 0 || inApp, sms, inApp, results, message: parts.length ? parts.join(". ").replace(/^./, (c) => c.toUpperCase()) + "." : "Nothing was sent." },
  };
}

/* POST /outside/remind-overdue { to } (update 90): the same reminder to every overdue student the role can see.
   Students reminded less than a minute ago are skipped (the per-leave gap still holds). */
async function remindAllOverdue(pool, { to, role, actorName, actorId, tenant = "default", now = Date.now(), deps = defaultDeps() }) {
  const audience = String(to || "").toLowerCase();
  if (!AUDIENCES.includes(audience)) return { status: 400, body: { message: "Choose who gets the reminder: student, parent or both." } };
  const r = await pool.request().query(`
    SELECT TOP ${MAX_ROWS} lo.id, lo.duration, lo.exit_time, lo.last_reminder_at FROM leave_outs lo
    WHERE lo.exit_time IS NOT NULL AND lo.reentry_time IS NULL AND lo.duration > 0${scopeSql(role)}`);
  const overdue = (r.recordset || []).filter((l) => { const due = O.expectedReturn(l); return due && now >= due.getTime(); });
  if (!overdue.length) return { status: 200, body: { message: "Nobody is overdue right now.", done: 0, skipped: 0, failed: 0, sms: 0 } };
  let done = 0, skipped = 0, failed = 0, sms = 0;
  for (const l of overdue) {
    if (l.last_reminder_at && now - new Date(l.last_reminder_at).getTime() < REMIND_GAP_MS) { skipped += 1; continue; }
    const out = await sendReminder(pool, { leaveId: l.id, to: audience, role, actorName, actorId, tenant, now, deps });
    if (out.status === 200) { done += 1; sms += out.body.sms || 0; } else if (out.status === 429) skipped += 1; else failed += 1;
  }
  const parts = [`Reminded ${done} of ${overdue.length} overdue student${overdue.length === 1 ? "" : "s"}`];
  if (sms) parts.push(`${sms} SMS sent`);
  if (skipped) parts.push(`${skipped} skipped (reminded in the last minute)`);
  if (failed) parts.push(`${failed} could not be reached`);
  return { status: 200, body: { message: parts.join(". ") + ".", done, skipped, failed, sms, overdue: overdue.length } };
}

module.exports = { remindAllOverdue, normalizeWa, validateContacts, defaultMessages, scopeSql, canSeeType, shapeRow, listOutside, saveContacts, sendReminder, REMIND_GAP_MS };
