/* =========================================================================
   PARENT PORTAL DATA (update 90)
   Everything a signed-in parent sees for one of their children, plus notices and messages. The child has
   already been checked against the parent's phone (middleware/parentAuth.js requireChild).
     attendanceFor   registers (att_sessions) for the child's class in the last 60 days vs the child's
                     check-ins: present / late / absent, rate
     marksFor        the same marks the student's Marks page shows
     leavesFor       leave history with the return time and whether the child is out now
     decideLeave     approve / decline a long-stay request waiting for the parent (pending_parent)
     notices         school notices for all parents or a child's class; unread since last visit
     threads         messages with the office or the class teacher
========================================================================= */
const sql = require("mssql");

const DAY = 86400000;
const clean = (v, max) => String(v === undefined || v === null ? "" : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f<>]/g, "").trim().slice(0, max);
const iso = (d) => (d ? new Date(d).toISOString() : null);
const firstName = (n) => String(n || "").trim().split(/\s+/)[0] || "your child";

/* Pure: "2 days", "5 hours", "45 minutes". */
function durationText(mins) {
  const m = Number(mins) || 0;
  if (m >= 1440 && m % 1440 === 0) return `${m / 1440} day${m === 1440 ? "" : "s"}`;
  if (m >= 60 && m % 60 === 0) return `${m / 60} hour${m === 60 ? "" : "s"}`;
  if (m >= 60) return `${Math.floor(m / 60)} h ${m % 60} min`;
  return `${m} minute${m === 1 ? "" : "s"}`;
}

/* The portal address for SMS links: PUBLIC_APP_URL / FRONTEND_URL (first non-localhost), else none. */
function portalUrl() {
  const pick = (v) => String(v || "").split(",").map((x) => x.trim().replace(/\/+$/, "")).filter((x) => /^https?:\/\//.test(x));
  const list = [...pick(process.env.PUBLIC_APP_URL), ...pick(process.env.FRONTEND_URL)];
  const base = list.find((x) => !/localhost|127\.0\.0\.1/.test(x));
  return base ? `${base}/parent` : null;
}

/* ---------------- attendance ---------------- */
/* Pure: sessions + the child's check-ins -> summary. A register counts once it has closed. */
function summariseAttendance(sessions, checkins, studentClass, now = Date.now()) {
  const { sessionHasClass } = require("../attendanceCheckin/util");
  const parse = (c) => { if (Array.isArray(c)) return c; try { const v = JSON.parse(c || "[]"); return Array.isArray(v) ? v : []; } catch { return []; } };
  const byS = new Map((checkins || []).map((c) => [c.session_id, c]));
  const rows = [];
  for (const s of sessions || []) {
    if (!sessionHasClass(parse(s.classes), studentClass) && !byS.has(s.id)) continue;
    const ended = s.closed_at || (s.closes_at && new Date(s.closes_at).getTime() <= now);
    const c = byS.get(s.id);
    if (!ended && !c) continue; // still open and not checked in yet: not counted
    rows.push({
      session_id: s.id, title: s.title || "Register", date: s.session_date ? new Date(s.session_date).toISOString().slice(0, 10) : null,
      period: s.period || null, status: c ? (c.status === "late" ? "late" : "present") : "absent", checked_at: c ? iso(c.checked_at) : null,
    });
  }
  rows.sort((a, b) => String(b.date).localeCompare(String(a.date)) || b.session_id - a.session_id);
  const n = rows.length;
  const present = rows.filter((r) => r.status === "present").length;
  const late = rows.filter((r) => r.status === "late").length;
  const absent = n - present - late;
  return { total: n, present, late, absent, rate: n ? Math.round(((present + late) / n) * 100) : null, rows: rows.slice(0, 60) };
}

async function attendanceFor(pool, child, now = Date.now()) {
  const from = new Date(now - 60 * DAY);
  try {
    const sessions = (await pool.request().input("f", sql.Date, from).query(`
      SELECT TOP 400 id, title, period, session_date, classes, closes_at, closed_at FROM att_sessions
      WHERE session_date >= @f ORDER BY session_date DESC, id DESC`)).recordset || [];
    const checkins = (await pool.request().input("st", sql.Int, child.id).input("f", sql.Date, from).query(`
      SELECT c.session_id, c.status, c.checked_at FROM att_checkins c JOIN att_sessions s ON s.id = c.session_id
      WHERE c.student_id = @st AND s.session_date >= @f`)).recordset || [];
    return { from: from.toISOString().slice(0, 10), ...summariseAttendance(sessions, checkins, child.studentClass, now) };
  } catch {
    return { from: from.toISOString().slice(0, 10), total: 0, present: 0, late: 0, absent: 0, rate: null, rows: [], notSetUp: true };
  }
}

/* ---------------- marks ---------------- */
async function marksFor(pool, studentId) {
  const r = await pool.request().input("studentId", sql.Int, studentId).query(`
    SELECT s.name AS subjectName, m.score, m.percentage, m.grade, m.subjectId, s.code AS subjectCode, m.assessmentId, m.createdAt,
           a.name AS assessmentName, a.term, a.year, a.totalMarks, me.id AS mainExamId, me.name AS mainExamName
    FROM Marks m
    JOIN Subjects s ON s.id = m.subjectId
    LEFT JOIN Assessments a ON a.id = m.assessmentId
    OUTER APPLY (SELECT TOP 1 mx.id, mx.name FROM exam_subject_sessions ess JOIN main_examinations mx ON mx.id = ess.main_examination_id
                 WHERE a.sourceSystem = 'e_assessment' AND ess.e_assessment_id = a.sourceRefId) me
    WHERE m.studentId = @studentId
    ORDER BY m.createdAt ASC, m.id ASC`);
  return r.recordset || [];
}

/* Pure: marks -> one entry per exam (newest first) with subject rows and the mean percentage. */
function groupMarks(rows) {
  const exams = new Map();
  for (const m of rows || []) {
    const key = m.mainExamId ? `me:${m.mainExamId}` : `a:${m.assessmentId || "x"}`;
    const name = m.mainExamName || m.assessmentName || "Assessment";
    if (!exams.has(key)) exams.set(key, { key, name, term: m.term || null, year: m.year || null, last: m.createdAt, subjects: [] });
    const e = exams.get(key);
    if (m.createdAt && (!e.last || new Date(m.createdAt) > new Date(e.last))) e.last = m.createdAt;
    const pct = m.percentage !== null && m.percentage !== undefined ? Number(m.percentage)
      : (m.totalMarks ? Math.round((Number(m.score) / Number(m.totalMarks)) * 1000) / 10 : null);
    e.subjects.push({ subject: m.subjectName, code: m.subjectCode || null, score: m.score === null ? null : Number(m.score), out_of: m.totalMarks || null, percentage: pct, grade: m.grade || null });
  }
  return [...exams.values()].map((e) => {
    const p = e.subjects.map((s) => s.percentage).filter((x) => Number.isFinite(x));
    return { ...e, last: iso(e.last), mean: p.length ? Math.round((p.reduce((a, b) => a + b, 0) / p.length) * 10) / 10 : null };
  }).sort((a, b) => String(b.last).localeCompare(String(a.last)));
}

/* ---------------- leave ---------------- */
const LEAVE_COLS = `id, leave_type, status, reason, request_date, duration, exit_time, reentry_time, createdAt AS created_at, approved_at, end_date,
  deny_reason, rejected_by_name, reject_stage, parent_decision, parent_decided_at, parent_note, collected_by_name, collected_by_relation, pickup_method`;

function shapeLeave(l, now = Date.now()) {
  const due = l.exit_time && Number(l.duration) > 0 ? new Date(new Date(l.exit_time).getTime() + Number(l.duration) * 60000) : null;
  const out = !!l.exit_time && !l.reentry_time;
  return {
    id: l.id, leave_type: l.leave_type, status: l.status, reason: l.reason || "", request_date: iso(l.request_date), duration: l.duration,
    duration_text: durationText(l.duration), exit_time: iso(l.exit_time), reentry_time: iso(l.reentry_time), created_at: iso(l.created_at), end_date: iso(l.end_date),
    due_at: iso(due), out_now: out, overdue: !!(out && due && now > due.getTime()),
    needs_parent: l.status === "pending_parent",
    parent_decision: l.parent_decision || null, parent_decided_at: iso(l.parent_decided_at), parent_note: l.parent_note || null,
    rejected_by: l.rejected_by_name || null, deny_reason: l.deny_reason || null,
    collected_by: l.collected_by_name ? `${l.collected_by_name}${l.collected_by_relation ? ` (${l.collected_by_relation})` : ""}` : (l.pickup_method === "code" ? "Parent's SMS code" : null),
  };
}

async function leavesFor(pool, studentId, now = Date.now()) {
  const r = await pool.request().input("sid", sql.Int, studentId).query(`SELECT TOP 50 ${LEAVE_COLS} FROM leave_outs WHERE student_id = @sid ORDER BY id DESC`);
  return { server_now: new Date(now).toISOString(), rows: (r.recordset || []).map((l) => shapeLeave(l, now)) };
}

const defaultNotifyDeps = () => ({
  notifyUsers: (...a) => require("../../utils/notify").notifyUsers(...a),
  sendSms: (...a) => require("../studentFees/notify").sendSms(...a),
});

async function adminRecipients(pool) {
  try {
    const r = await pool.request().query(`SELECT id FROM Users WHERE ISNULL(isMaster, 0) = 0 AND LOWER(role) IN ('admin','module_admin')`);
    return (r.recordset || []).map((u) => ({ id: u.id, source: "Users" }));
  } catch { return []; }
}

/* ---------------- the SMS code for a leave decision ----------------
   A child may know the parent's password (update 92: phone + password sign-in), so a child could sign in as the parent. Approving or
   declining leave therefore needs a second code that goes by SMS to the parent's phone on record (the number
   they signed in with). One code per leave; 10 minutes; 5 wrong tries; 60 s between codes; 5 an hour. */
const LEAVE_CODE_TTL = 10 * 60 * 1000;
const leavePurpose = (leaveId) => `leave:${leaveId}`;

async function requestLeaveCode(pool, { child, leaveId, p9, tenant = "default", now = Date.now(), rand, deps = defaultNotifyDeps() }) {
  const I = require("./identity");
  const id = Number.parseInt(leaveId, 10);
  if (!Number.isInteger(id) || id <= 0) return { status: 400, body: { message: "Invalid leave" } };
  if (!p9) return { status: 401, body: { code: "PARENT_SIGNIN", message: "Please sign in again." } };
  const leave = (await pool.request().input("id", sql.Int, id).input("sid", sql.Int, child.id)
    .query(`SELECT id, duration FROM leave_outs WHERE id = @id AND student_id = @sid AND status = 'pending_parent'`)).recordset?.[0];
  if (!leave) return { status: 409, body: { message: "This request is no longer waiting for you. Refresh to see where it is." } };
  const lim = (await pool.request().input("p", sql.NVarChar(9), p9).input("h", sql.DateTime, new Date(now - 3600000)).query(`
    SELECT MAX(sent_at) AS last_at, SUM(CASE WHEN sent_at >= @h THEN 1 ELSE 0 END) AS hour_n
    FROM parent_login_codes WHERE phone9 = @p AND purpose LIKE N'leave:%'`)).recordset?.[0] || {};
  if (lim.last_at && now - new Date(lim.last_at).getTime() < I.RESEND_GAP_MS) {
    return { status: 429, body: { message: "A code was sent less than a minute ago. Check your SMS, or wait a moment and try again." } };
  }
  if (Number(lim.hour_n) >= I.MAX_PER_HOUR) return { status: 429, body: { message: "Too many codes in the last hour. Try again later." } };
  const code = I.makeCode(rand);
  await pool.request().input("p", sql.NVarChar(9), p9).input("h", sql.NVarChar(64), I.hashCode(p9, code)).input("t", sql.DateTime, new Date(now))
    .input("pu", sql.NVarChar(40), leavePurpose(id))
    .query(`INSERT INTO parent_login_codes (phone9, code_hash, sent_at, tries, purpose) VALUES (@p, @h, @t, 0, @pu)`);
  const school = await require("../leaveOut/overstay").schoolContact(pool);
  const text = `${school.name}: ${code} is your code to approve or decline ${firstName(child.name)}'s leave (${durationText(leave.duration)}). Valid 10 minutes. Do not share it, not even with your child.`;
  let sent = false;
  try { const r = await deps.sendSms(tenant, `254${p9}`, text, pool); sent = !!(r && r.sent); } catch { sent = false; }
  if (!sent) return { status: 503, body: { message: "The SMS could not be sent right now. Try again in a few minutes. The school can also move the request on without you." } };
  return { status: 200, body: { message: `Code sent by SMS to ${I.masked(p9)}.`, sent_to: I.masked(p9) } };
}

async function checkLeaveCode(pool, { p9, leaveId, code, now = Date.now() }) {
  const I = require("./identity");
  const c = String(code || "").replace(/\D/g, "");
  if (c.length !== 6) return { ok: false, status: 400, message: "Enter the 6-digit code we sent to your phone by SMS." };
  const row = (await pool.request().input("p", sql.NVarChar(9), p9).input("pu", sql.NVarChar(40), leavePurpose(leaveId))
    .query(`SELECT TOP 1 id, code_hash, sent_at, tries, used_at FROM parent_login_codes WHERE phone9 = @p AND purpose = @pu ORDER BY id DESC`)).recordset?.[0];
  if (!row || row.used_at) return { ok: false, status: 400, message: "Ask for a code first." };
  if (now - new Date(row.sent_at).getTime() > LEAVE_CODE_TTL) return { ok: false, status: 400, message: "That code has expired. Ask for a new one." };
  if ((Number(row.tries) || 0) >= I.MAX_TRIES) return { ok: false, status: 429, message: "Too many wrong codes. Ask for a new one." };
  if (row.code_hash !== I.hashCode(p9, c)) {
    await pool.request().input("id", sql.Int, row.id).query(`UPDATE parent_login_codes SET tries = ISNULL(tries, 0) + 1 WHERE id = @id`);
    return { ok: false, status: 400, message: "That code is not right. Check the SMS and try again." };
  }
  const claim = await pool.request().input("id", sql.Int, row.id).input("t", sql.DateTime, new Date(now))
    .query(`UPDATE parent_login_codes SET used_at = @t OUTPUT INSERTED.id WHERE id = @id AND used_at IS NULL`);
  if (!(claim.recordset && claim.recordset.length)) return { ok: false, status: 400, message: "That code has already been used. Ask for a new one." };
  return { ok: true };
}

async function decideLeave(pool, { child, leaveId, decision, note, parentName, p9, code, now = Date.now(), deps = defaultNotifyDeps() }) {
  const id = Number.parseInt(leaveId, 10);
  if (!Number.isInteger(id) || id <= 0) return { status: 400, body: { message: "Invalid leave" } };
  if (!["approve", "decline"].includes(decision)) return { status: 400, body: { message: "Choose approve or decline." } };
  const text = clean(note, 300);
  if (decision === "decline" && text.length < 3) return { status: 400, body: { message: "Say briefly why you decline, so the school and your child know." } };
  if (!p9) return { status: 401, body: { code: "PARENT_SIGNIN", message: "Please sign in again." } };
  const check = await checkLeaveCode(pool, { p9, leaveId: id, code, now });
  if (!check.ok) return { status: check.status, body: { code: "LEAVE_CODE", message: check.message } };
  const who = clean(parentName || "Parent", 120) || "Parent";
  const next = decision === "approve" ? "pending_admin" : "rejected";
  const r = await pool.request().input("id", sql.Int, id).input("sid", sql.Int, child.id).input("st", sql.NVarChar(30), next)
    .input("d", sql.NVarChar(10), decision === "approve" ? "approved" : "declined").input("by", sql.NVarChar(150), who).input("note", sql.NVarChar(300), text || null)
    .query(`
      UPDATE leave_outs SET status = @st, parent_decision = @d, parent_decided_at = GETDATE(), parent_decision_by = @by, parent_note = @note
        ${decision === "decline" ? ", deny_reason = @note, rejected_by_name = CONCAT(N'Parent: ', @by), rejected_at = GETDATE(), reject_stage = N'parent'" : ""}
      OUTPUT INSERTED.id, INSERTED.leave_type, INSERTED.duration, INSERTED.reason
      WHERE id = @id AND student_id = @sid AND status = 'pending_parent'`);
  const row = (r.recordset || [])[0];
  if (!row) return { status: 409, body: { message: "This request is no longer waiting for you. Refresh to see where it is." } };
  try {
    if (decision === "approve") {
      const to = await adminRecipients(pool);
      if (to.length) await deps.notifyUsers(pool, to, {
        title: "Long-Stay Leave: parent approved", type: "leave_long_new", createdByName: who, link: "/leave-out",
        message: `${who} approved ${child.name}'s long-stay leave request (${durationText(row.duration)}). It now needs your approval.`,
      });
      await deps.notifyUsers(pool, [{ id: child.id, source: "Students" }], {
        title: "Your parent approved your leave", type: "leave", createdByName: who, link: "/student/leave",
        message: "Your parent approved your long-stay leave request. It now goes to the school for approval.",
      });
    } else {
      await deps.notifyUsers(pool, [{ id: child.id, source: "Students" }], {
        title: "Your parent declined your leave", type: "leave", createdByName: who, link: "/student/leave",
        message: `Your parent declined your long-stay leave request: ${text}`,
      });
    }
  } catch { /* notices are best effort */ }
  return { status: 200, body: { message: decision === "approve" ? "Approved. The school will now decide." : "Declined. Your child has been told.", status: next } };
}

/* Called when a student asks for long-stay leave: does it wait for the parent first? */
async function parentGateForNewLeave(pool, studentId, tenant) {
  const S = require("./settings");
  const s = tenant ? await S.licensedParentSettings(pool, tenant) : await S.getParentSettings(pool); // update 95: licence too
  if (!s.portal_on || !s.leave_approval) return { wait: false, phones: [] };
  const g = await require("../leaveOut/overstay").guardianContacts(pool, studentId);
  return { wait: g.phones.length > 0, phones: g.phones };
}

async function tellParentsOfNewLeave(pool, { tenant, studentName, duration, reason, phones, deps = defaultNotifyDeps() }) {
  const school = await require("../leaveOut/overstay").schoolContact(pool);
  const url = portalUrl();
  const why = clean(reason, 80);
  const text = `${school.name}: ${firstName(studentName)} asked for long-stay leave (${durationText(duration)})${why ? `: "${why}"` : ""}. Approve or decline in the parent portal${url ? `: ${url}` : ""}.`;
  let sent = 0;
  for (const p of phones || []) {
    try { const r = await deps.sendSms(tenant, p, text, pool); if (r && r.sent) sent += 1; } catch { /* next */ }
  }
  return sent;
}

/* ---------------- notices ---------------- */
async function noticesFor(pool, parent, { markSeen = true } = {}) {
  const classes = [...new Set(parent.children.map((c) => String(c.studentClass || "").trim().toUpperCase()).filter(Boolean))];
  const req = pool.request().input("pid", sql.Int, parent.id);
  const inC = classes.map((c, i) => { req.input(`c${i}`, sql.NVarChar(100), c); return `@c${i}`; });
  let rows = [];
  try {
    rows = (await req.query(`
      SELECT TOP 50 n.id, n.title, n.body, n.audience, n.class_name, n.created_at, n.created_by_name,
             CASE WHEN a.notices_seen_at IS NULL OR n.created_at > a.notices_seen_at THEN 1 ELSE 0 END AS unread
      FROM parent_notices n CROSS JOIN (SELECT notices_seen_at FROM parent_accounts WHERE id = @pid) a
      WHERE n.deleted_at IS NULL AND (n.audience = 'all'${inC.length ? ` OR (n.audience = 'class' AND UPPER(LTRIM(RTRIM(n.class_name))) IN (${inC.join(",")}))` : ""})
      ORDER BY n.created_at DESC`)).recordset || [];
  } catch { rows = []; }
  if (markSeen) {
    pool.request().input("pid", sql.Int, parent.id).query(`UPDATE parent_accounts SET notices_seen_at = GETDATE() WHERE id = @pid`).catch(() => {});
  }
  return rows.map((n) => ({ id: n.id, title: n.title, body: n.body, audience: n.audience, class_name: n.class_name || null, created_at: iso(n.created_at), by: n.created_by_name || null, unread: !!n.unread }));
}

async function unreadCounts(pool, parent) {
  const notices = (await noticesFor(pool, parent, { markSeen: false })).filter((n) => n.unread).length;
  let messages = 0;
  try {
    messages = Number((await pool.request().input("pid", sql.Int, parent.id)
      .query(`SELECT COUNT(*) AS n FROM parent_threads WHERE parent_id = @pid AND parent_unread = 1`)).recordset?.[0]?.n) || 0;
  } catch { messages = 0; }
  return { notices, messages };
}

/* ---------------- messages ---------------- */
const TOPICS = ["office", "class_teacher"];

function validateMessage(body, { needsTopic = true } = {}) {
  const b = body && typeof body === "object" ? body : {};
  const text = clean(b.body, 2000);
  const errors = [];
  if (text.length < 2) errors.push("Write your message.");
  let topic = null, subject = null;
  if (needsTopic) {
    topic = TOPICS.includes(b.topic) ? b.topic : null;
    if (!topic) errors.push("Choose who the message is for: the office or the class teacher.");
    subject = clean(b.subject, 150) || null;
  }
  return errors.length ? { ok: false, message: errors.join(" ") } : { ok: true, value: { body: text, topic, subject } };
}

const shapeThread = (t) => ({
  id: t.id, student_id: t.student_id, student_name: t.student_name || null, studentClass: t.class_name || null, topic: t.topic,
  subject: t.subject || null, status: t.status, created_at: iso(t.created_at), last_at: iso(t.last_at),
  parent_name: t.parent_name || null, parent_phone: t.phone9 ? require("./identity").display(t.phone9) : null,
  unread: undefined, last_preview: t.last_body ? String(t.last_body).slice(0, 140) : null, last_sender: t.last_sender || null,
});

const THREAD_SELECT = `
  SELECT t.*, s.name AS student_name, p.name AS parent_name, p.phone9, lm.body AS last_body, lm.sender AS last_sender
  FROM parent_threads t
  LEFT JOIN Students s ON s.id = t.student_id
  LEFT JOIN parent_accounts p ON p.id = t.parent_id
  OUTER APPLY (SELECT TOP 1 body, sender FROM parent_thread_messages m WHERE m.thread_id = t.id ORDER BY m.id DESC) lm`;

async function threadsForParent(pool, parent) {
  const r = await pool.request().input("pid", sql.Int, parent.id).query(`${THREAD_SELECT} WHERE t.parent_id = @pid ORDER BY t.last_at DESC`);
  return (r.recordset || []).map((t) => ({ ...shapeThread(t), unread: !!t.parent_unread }));
}

async function messagesOf(pool, threadId) {
  const r = await pool.request().input("id", sql.Int, threadId)
    .query(`SELECT id, sender, sender_name, body, created_at FROM parent_thread_messages WHERE thread_id = @id ORDER BY id ASC`);
  return (r.recordset || []).map((m) => ({ id: m.id, sender: m.sender, sender_name: m.sender_name || null, body: m.body, created_at: iso(m.created_at) }));
}

async function threadForParent(pool, parent, threadId) {
  const id = Number.parseInt(threadId, 10);
  if (!Number.isInteger(id) || id <= 0) return null;
  const t = (await pool.request().input("id", sql.Int, id).input("pid", sql.Int, parent.id)
    .query(`${THREAD_SELECT} WHERE t.id = @id AND t.parent_id = @pid`)).recordset?.[0];
  if (!t) return null;
  await pool.request().input("id", sql.Int, id).query(`UPDATE parent_threads SET parent_unread = 0 WHERE id = @id`);
  return { ...shapeThread(t), unread: false, messages: await messagesOf(pool, id) };
}

async function classTeachersOf(pool, className) {
  if (!className) return [];
  try {
    const r = await pool.request().input("c", sql.NVarChar(100), String(className).trim().toUpperCase())
      .query(`SELECT DISTINCT teacherId FROM ClassTeachers WHERE UPPER(LTRIM(RTRIM(className))) = @c AND teacherId IS NOT NULL`);
    return (r.recordset || []).map((x) => Number(x.teacherId)).filter((n) => Number.isInteger(n) && n > 0).map((id) => ({ id, source: "Teachers" }));
  } catch { return []; }
}

async function tellStaff(pool, thread, parentLabel, childName, preview, deps) {
  let to = thread.topic === "class_teacher" ? await classTeachersOf(pool, thread.class_name) : [];
  const link = to.length ? "/teacher/parent-messages" : "/parents";
  if (!to.length) to = await adminRecipients(pool);
  if (!to.length) return;
  try {
    await deps.notifyUsers(pool, to, {
      title: `Message from ${parentLabel}`, type: "parent_message", createdByName: parentLabel, link,
      message: `${parentLabel} (${childName}): ${String(preview).slice(0, 160)}`,
    });
  } catch { /* best effort */ }
}

async function startThread(pool, parent, body, deps = defaultNotifyDeps()) {
  if (!parent.settings.messages_on) return { status: 403, body: { message: "The school has switched parent messages off for now." } };
  const sid = Number.parseInt(body && body.student_id, 10);
  const child = parent.children.find((c) => c.id === sid);
  if (!child) return { status: 400, body: { message: "Choose which child the message is about." } };
  const v = validateMessage(body);
  if (!v.ok) return { status: 400, body: { message: v.message } };
  const label = parent.name || "A parent";
  const t = (await pool.request()
    .input("pid", sql.Int, parent.id).input("sid", sql.Int, child.id).input("topic", sql.NVarChar(20), v.value.topic)
    .input("cls", sql.NVarChar(100), child.studentClass || null).input("subj", sql.NVarChar(150), v.value.subject)
    .query(`INSERT INTO parent_threads (parent_id, student_id, topic, class_name, subject, status, created_at, last_at, staff_unread, parent_unread)
            OUTPUT INSERTED.* VALUES (@pid, @sid, @topic, @cls, @subj, 'open', GETDATE(), GETDATE(), 1, 0)`)).recordset[0];
  await pool.request().input("t", sql.Int, t.id).input("n", sql.NVarChar(150), label).input("b", sql.NVarChar(sql.MAX), v.value.body)
    .query(`INSERT INTO parent_thread_messages (thread_id, sender, sender_name, body, created_at) VALUES (@t, 'parent', @n, @b, GETDATE())`);
  await tellStaff(pool, t, label, child.name, v.value.body, deps);
  return { status: 201, body: { message: "Message sent.", thread_id: t.id } };
}

async function replyAsParent(pool, parent, threadId, body, deps = defaultNotifyDeps()) {
  if (!parent.settings.messages_on) return { status: 403, body: { message: "The school has switched parent messages off for now." } };
  const v = validateMessage(body, { needsTopic: false });
  if (!v.ok) return { status: 400, body: { message: v.message } };
  const id = Number.parseInt(threadId, 10);
  const t = Number.isInteger(id) ? (await pool.request().input("id", sql.Int, id).input("pid", sql.Int, parent.id)
    .query(`SELECT TOP 1 * FROM parent_threads WHERE id = @id AND parent_id = @pid`)).recordset?.[0] : null;
  if (!t) return { status: 404, body: { message: "Conversation not found" } };
  const label = parent.name || "A parent";
  await pool.request().input("t", sql.Int, t.id).input("n", sql.NVarChar(150), label).input("b", sql.NVarChar(sql.MAX), v.value.body).query(`
    INSERT INTO parent_thread_messages (thread_id, sender, sender_name, body, created_at) VALUES (@t, 'parent', @n, @b, GETDATE());
    UPDATE parent_threads SET last_at = GETDATE(), staff_unread = 1, status = 'open' WHERE id = @t;`);
  const child = parent.children.find((c) => c.id === t.student_id);
  await tellStaff(pool, t, label, child ? child.name : "their child", v.value.body, deps);
  return { status: 201, body: { message: "Reply sent." } };
}

/* ---------------- staff side ---------------- */
const STAFF_OFFICE_ROLES = ["admin", "module_admin", "sub_admin", "sub_admin_2"];

/* Which conversations a staff member may open: the office (admins, sub-admins with the Parents page) sees all;
   a teacher sees class-teacher conversations for the classes they are class teacher of. */
async function staffScope(pool, user) {
  const role = String((user && user.role) || "").toLowerCase();
  if (role === "admin" || role === "module_admin") return { all: true, classes: [] };
  if (STAFF_OFFICE_ROLES.includes(role)) {
    const perms = Array.isArray(user.permissions) ? user.permissions : [];
    return perms.includes("Parents") ? { all: true, classes: [] } : null;
  }
  if (role === "teacher") {
    let classes = [];
    try {
      classes = ((await pool.request().input("t", sql.NVarChar(50), String(user.id))
        .query(`SELECT DISTINCT className FROM ClassTeachers WHERE CAST(teacherId AS NVARCHAR(50)) = @t AND className IS NOT NULL`)).recordset || [])
        .map((r) => String(r.className).trim().toUpperCase());
    } catch { classes = []; }
    return { all: false, classes };
  }
  return null;
}

function scopeWhere(req, scope) {
  if (scope.all) return "1 = 1";
  if (!scope.classes.length) return "1 = 0";
  return `t.topic = 'class_teacher' AND UPPER(LTRIM(RTRIM(t.class_name))) IN (${scope.classes.map((c, i) => { req.input(`sc${i}`, sql.NVarChar(100), c); return `@sc${i}`; }).join(",")})`;
}

async function threadsForStaff(pool, scope, { status = "open", search = "" } = {}) {
  const req = pool.request();
  let where = scopeWhere(req, scope);
  if (["open", "closed"].includes(status)) { req.input("st", sql.NVarChar(10), status); where += " AND t.status = @st"; }
  const q = clean(search, 80);
  if (q) { req.input("q", sql.NVarChar(90), `%${q}%`); where += " AND (s.name LIKE @q OR p.name LIKE @q OR t.subject LIKE @q OR s.admissionNo LIKE @q)"; }
  const r = await req.query(`${THREAD_SELECT} WHERE ${where} ORDER BY t.staff_unread DESC, t.last_at DESC OFFSET 0 ROWS FETCH NEXT 200 ROWS ONLY`);
  return (r.recordset || []).map((t) => ({ ...shapeThread(t), unread: !!t.staff_unread }));
}

async function threadForStaff(pool, scope, threadId) {
  const id = Number.parseInt(threadId, 10);
  if (!Number.isInteger(id) || id <= 0) return null;
  const req = pool.request().input("id", sql.Int, id);
  const t = (await req.query(`${THREAD_SELECT} WHERE t.id = @id AND ${scopeWhere(req, scope)}`)).recordset?.[0];
  if (!t) return null;
  await pool.request().input("id", sql.Int, id).query(`UPDATE parent_threads SET staff_unread = 0 WHERE id = @id`);
  return { ...shapeThread(t), unread: false, raw: t, messages: await messagesOf(pool, id) };
}

/* Pure: does this parent get an SMS copy? "App first" (default): only when they have not opened the portal
   in the last 3 days (or never). App first switched off: always. */
const SMS_IF_AWAY_MS = 3 * DAY;
const smsNeeded = (settings, lastSeenAt, now = Date.now()) =>
  !(settings && settings.app_first !== false) || !lastSeenAt || now - new Date(lastSeenAt).getTime() > SMS_IF_AWAY_MS;

async function replyAsStaff(pool, { scope, threadId, body, actorName, tenant = "default", now = Date.now(), deps = defaultNotifyDeps() }) {
  const t = await threadForStaff(pool, scope, threadId);
  if (!t) return { status: 404, body: { message: "Conversation not found" } };
  const v = validateMessage(body, { needsTopic: false });
  if (!v.ok) return { status: 400, body: { message: v.message } };
  const name = clean(actorName || "School", 150);
  await pool.request().input("t", sql.Int, t.id).input("n", sql.NVarChar(150), name).input("b", sql.NVarChar(sql.MAX), v.value.body).query(`
    INSERT INTO parent_thread_messages (thread_id, sender, sender_name, body, created_at) VALUES (@t, 'staff', @n, @b, GETDATE());
    UPDATE parent_threads SET last_at = GETDATE(), parent_unread = 1, staff_unread = 0 WHERE id = @t;`);
  let sms = false;
  const settings = await require("./settings").getParentSettings(pool);
  const acc = (await pool.request().input("id", sql.Int, t.raw.parent_id).query(`SELECT TOP 1 phone9, last_seen_at FROM parent_accounts WHERE id = @id`)).recordset?.[0];
  if (acc && smsNeeded(settings, acc.last_seen_at, now)) {
    const school = await require("../leaveOut/overstay").schoolContact(pool);
    const url = portalUrl();
    const text = `${school.name}: ${name} replied about ${firstName(t.student_name)}: "${v.value.body.slice(0, 120)}${v.value.body.length > 120 ? "…" : ""}" Read and reply in the parent portal${url ? `: ${url}` : ""}.`;
    try { const r = await deps.sendSms(tenant, `254${acc.phone9}`, text, pool); sms = !!(r && r.sent); } catch { sms = false; }
  }
  return { status: 201, body: { message: sms ? "Reply sent. The parent also got it by SMS (they have not opened the portal lately)." : "Reply sent.", sms } };
}

async function setThreadStatus(pool, scope, threadId, status) {
  if (!["open", "closed"].includes(status)) return { status: 400, body: { message: "Invalid status" } };
  const t = await threadForStaff(pool, scope, threadId);
  if (!t) return { status: 404, body: { message: "Conversation not found" } };
  await pool.request().input("id", sql.Int, t.id).input("st", sql.NVarChar(10), status).query(`UPDATE parent_threads SET status = @st WHERE id = @id`);
  return { status: 200, body: { message: status === "closed" ? "Conversation closed." : "Conversation reopened." } };
}

/* ---- notices (staff) ---- */
function validateNotice(body) {
  const b = body && typeof body === "object" ? body : {};
  const title = clean(b.title, 150), text = clean(b.body, 3000);
  const audience = b.audience === "class" ? "class" : "all";
  const className = audience === "class" ? clean(b.class_name, 100) : null;
  const errors = [];
  if (title.length < 3) errors.push("Give the notice a title.");
  if (text.length < 3) errors.push("Write the notice.");
  if (audience === "class" && !className) errors.push("Choose the class.");
  return errors.length ? { ok: false, message: errors.join(" ") } : { ok: true, value: { title, body: text, audience, class_name: className, sms: b.sms === true } };
}

/* The parents' numbers for an audience (guardian phones of current students), with when each last opened the portal. */
async function audiencePhones(pool, audience, className) {
  const I = require("./identity");
  const req = pool.request();
  let where = "1 = 1";
  if (audience === "class") { req.input("c", sql.NVarChar(100), String(className).trim().toUpperCase()); where = "UPPER(LTRIM(RTRIM(s.studentClass))) = @c"; }
  const rows = (await req.query(`
    SELECT s.status, d.guardian1_phone, d.guardian2_phone, d.guardian3_phone FROM student_admission_details d JOIN Students s ON s.id = d.student_id WHERE ${where}`)).recordset || [];
  const set = new Set();
  for (const r of rows) {
    if (["graduated", "alumni", "left", "transferred", "expelled", "withdrawn", "inactive", "deleted"].includes(String(r.status || "").trim().toLowerCase())) continue;
    for (const p of [r.guardian1_phone, r.guardian2_phone, r.guardian3_phone]) { const n = I.phone9(p); if (n) set.add(n); }
  }
  let seen = new Map();
  try {
    seen = new Map(((await pool.request().query(`SELECT phone9, last_seen_at FROM parent_accounts`)).recordset || []).map((a) => [a.phone9, a.last_seen_at]));
  } catch { seen = new Map(); }
  return [...set].map((p9) => ({ p9, last_seen_at: seen.get(p9) || null }));
}

async function postNotice(pool, { body, actorName, tenant = "default", now = Date.now(), deps = defaultNotifyDeps(), background = true }) {
  const v = validateNotice(body);
  if (!v.ok) return { status: 400, body: { message: v.message } };
  const n = v.value;
  const row = (await pool.request().input("t", sql.NVarChar(150), n.title).input("b", sql.NVarChar(sql.MAX), n.body)
    .input("a", sql.NVarChar(10), n.audience).input("c", sql.NVarChar(100), n.class_name).input("by", sql.NVarChar(150), clean(actorName, 150) || null)
    .query(`INSERT INTO parent_notices (title, body, audience, class_name, created_at, created_by_name, sms_sent)
            OUTPUT INSERTED.id VALUES (@t, @b, @a, @c, GETDATE(), @by, 0)`)).recordset[0];
  if (!n.sms) return { status: 201, body: { message: "Notice posted in the parent portal.", id: row.id, sms_queued: 0 } };
  const settings = await require("./settings").getParentSettings(pool);
  const all = await audiencePhones(pool, n.audience, n.class_name);
  const targets = all.filter((x) => smsNeeded(settings, x.last_seen_at, now));
  const school = await require("../leaveOut/overstay").schoolContact(pool);
  const url = portalUrl();
  const text = `${school.name}: ${n.title}. ${n.body}`.slice(0, 260) + (url ? ` More: ${url}` : "");
  const run = async () => {
    let sent = 0;
    for (const x of targets) {
      try { const r = await deps.sendSms(tenant, `254${x.p9}`, text, pool); if (r && r.sent) sent += 1; } catch { /* next */ }
    }
    try { await pool.request().input("id", sql.Int, row.id).input("n", sql.Int, sent).query(`UPDATE parent_notices SET sms_sent = @n WHERE id = @id`); } catch { /* ignore */ }
    return sent;
  };
  if (background) { setImmediate(() => { run().catch(() => {}); }); } else { await run(); }
  const skipped = all.length - targets.length;
  return { status: 201, body: {
    message: `Notice posted. SMS going to ${targets.length} parent number${targets.length === 1 ? "" : "s"}${skipped ? ` (${skipped} who opened the portal in the last 3 days see it there)` : ""}.`,
    id: row.id, sms_queued: targets.length, skipped,
  } };
}

async function listNoticesStaff(pool) {
  try {
    const r = await pool.request().query(`SELECT TOP 100 id, title, body, audience, class_name, created_at, created_by_name, sms_sent FROM parent_notices WHERE deleted_at IS NULL ORDER BY created_at DESC`);
    return (r.recordset || []).map((n) => ({ id: n.id, title: n.title, body: n.body, audience: n.audience, class_name: n.class_name || null, created_at: iso(n.created_at), by: n.created_by_name || null, sms_sent: n.sms_sent || 0 }));
  } catch { return []; }
}

async function deleteNotice(pool, id) {
  const nid = Number.parseInt(id, 10);
  if (!Number.isInteger(nid) || nid <= 0) return { status: 400, body: { message: "Invalid notice" } };
  const r = await pool.request().input("id", sql.Int, nid).query(`UPDATE parent_notices SET deleted_at = GETDATE() OUTPUT INSERTED.id WHERE id = @id AND deleted_at IS NULL`);
  return r.recordset && r.recordset.length ? { status: 200, body: { message: "Notice removed from the parent portal." } } : { status: 404, body: { message: "Notice not found" } };
}

async function portalStats(pool, now = Date.now()) {
  const out = { parents: 0, active_30d: 0, students: 0, students_with_phone: 0, open_threads: 0, unread_threads: 0 };
  try {
    const a = (await pool.request().input("f", sql.DateTime, new Date(now - 30 * DAY)).query(`
      SELECT COUNT(*) AS n, SUM(CASE WHEN last_seen_at >= @f THEN 1 ELSE 0 END) AS active FROM parent_accounts`)).recordset?.[0] || {};
    out.parents = Number(a.n) || 0; out.active_30d = Number(a.active) || 0;
  } catch { /* none yet */ }
  try {
    const I = require("./identity");
    const s = (await pool.request().query(`
      SELECT COUNT(*) AS n, SUM(CASE WHEN LEN(${I.last9("d.guardian1_phone")}) = 9 OR LEN(${I.last9("d.guardian2_phone")}) = 9 OR LEN(${I.last9("d.guardian3_phone")}) = 9 THEN 1 ELSE 0 END) AS with_phone
      FROM Students s LEFT JOIN student_admission_details d ON d.student_id = s.id
      WHERE LOWER(ISNULL(s.status, N'active')) NOT IN ('graduated','alumni','left','transferred','expelled','withdrawn','inactive','deleted')`)).recordset?.[0] || {};
    out.students = Number(s.n) || 0; out.students_with_phone = Number(s.with_phone) || 0;
  } catch { /* none */ }
  try {
    const t = (await pool.request().query(`SELECT SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS o, SUM(CASE WHEN staff_unread = 1 THEN 1 ELSE 0 END) AS u FROM parent_threads`)).recordset?.[0] || {};
    out.open_threads = Number(t.o) || 0; out.unread_threads = Number(t.u) || 0;
  } catch { /* none */ }
  return out;
}

module.exports = {
  requestLeaveCode, checkLeaveCode, LEAVE_CODE_TTL,
  TOPICS, SMS_IF_AWAY_MS, durationText, portalUrl, summariseAttendance, attendanceFor, marksFor, groupMarks,
  shapeLeave, leavesFor, decideLeave, parentGateForNewLeave, tellParentsOfNewLeave,
  noticesFor, unreadCounts, validateMessage, threadsForParent, threadForParent, startThread, replyAsParent,
  staffScope, threadsForStaff, threadForStaff, smsNeeded, replyAsStaff, setThreadStatus,
  validateNotice, audiencePhones, postNotice, listNoticesStaff, deleteNotice, portalStats, classTeachersOf,
};
