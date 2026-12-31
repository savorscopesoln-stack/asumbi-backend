/* =========================================================================
   STAFF ROLES + DUTY ROSTER
   - Premade account templates (utils/accountTemplates.js) give standalone
     staff logins and teacher-held extra roles their suggested page limits.
   - A teacher assigned a template keeps ONE login (the teacher account);
     the extra pages/sections ride along as secondary roles on that login.
   - The duty roster assigns a small TEAM of teachers on duty for a whole
     week at a time, plus week supervisors chosen automatically from the
     senior teachers (the earliest staff records) unless names are picked.
     When the current date falls in a teacher's roster week, the TOD role
     is added to their effective roles automatically (see
     activeRolesForTeacher) — discipline then opens school-wide for them.
========================================================================= */
const sql = require("mssql");
const { PAGE_KEYS } = require("../../utils/pages");
const { getTemplate, sanitizeForTemplate, overlayPagesFor } = require("../../utils/accountTemplates");
const { dateOrNull, todayKe, dayStr } = require("../care/common");

const err = (status, message) => Object.assign(new Error(message), { status });

/* ---------------- pure date / roster helpers ---------------- */
function addDaysStr(dateStr, n) {
  const d = dateOrNull(dateStr);
  if (!d) return null;
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + Number(n || 0));
  return t.toISOString().slice(0, 10);
}
/* The Monday of the week containing dateStr (weeks run Mon–Sun). */
function mondayOf(dateStr) {
  const d = dateOrNull(dateStr);
  if (!d) return null;
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7));
  return t.toISOString().slice(0, 10);
}
const takeRotating = (list, start, count) => {
  if (!list.length || count <= 0) return { items: [], next: start || 0 };
  const s = ((start % list.length) + list.length) % list.length;
  const items = [];
  for (let i = 0; i < count; i++) items.push(list[(s + i) % list.length]);
  return { items, next: (s + count) % list.length };
};

/* Pure rotation plan. teachers: [{id,...}] in staff order (earliest first).
   Supervisors rotate through the senior pool (explicit supervisorIds, or the
   earliest fifth of the staff, at least twice the weekly need); the duty
   team rotates through everybody else. Nobody supervises and serves on the
   duty team in the same week unless the staff list is too small. */
function buildRosterPlan({ teachers = [], startMonday, weeks = 12, teamSize = 3, supervisorsPerWeek = 1, supervisorIds = null } = {}) {
  const monday = mondayOf(startMonday) || mondayOf(todayKe());
  const W = Math.min(52, Math.max(1, Math.round(Number(weeks) || 12)));
  const TS = Math.min(20, Math.max(1, Math.round(Number(teamSize) || 3)));
  const SPW = Math.min(10, Math.max(1, Math.round(Number(supervisorsPerWeek) || 1)));
  const pool = teachers.slice();
  if (!pool.length) return { startMonday: monday, weeks: [], seniorPool: [] };

  let seniorPool;
  const picked = Array.isArray(supervisorIds) ? supervisorIds.map((v) => Number(v)).filter((v) => pool.some((t) => t.id === v)) : [];
  if (picked.length) {
    seniorPool = picked.map((id) => pool.find((t) => t.id === id));
  } else {
    const size = Math.min(pool.length, Math.max(SPW * 2, Math.ceil(pool.length / 5)));
    seniorPool = pool.slice(0, size);
  }

  let supPtr = 0;
  let dutyPtr = 0;
  const out = [];
  for (let w = 0; w < W; w++) {
    const supTake = takeRotating(seniorPool, supPtr, Math.min(SPW, seniorPool.length || 1));
    supPtr = supTake.next;
    const supIds = new Set(supTake.items.map((t) => t.id));
    let candidates = pool.filter((t) => !supIds.has(t.id));
    if (candidates.length < TS) candidates = pool;
    const teamTake = takeRotating(candidates, dutyPtr, Math.min(TS, candidates.length || 1));
    dutyPtr = teamTake.next;
    const weekStart = addDaysStr(monday, w * 7);
    out.push({
      weekStart,
      weekEnd: addDaysStr(weekStart, 6),
      supervisors: supTake.items.map((t) => t.id),
      dutyTeam: teamTake.items.map((t) => t.id),
    });
  }
  return { startMonday: monday, weeks: out, seniorPool: seniorPool.map((t) => t.id) };
}

/* ---------------- teachers ---------------- */
async function listTeachers(pool) {
  const r = await pool.request().query(`SELECT id, name, staffId, subject, phone, email FROM Teachers ORDER BY id ASC`);
  return r.recordset || [];
}

/* ---------------- teacher-held roles (overlays) ---------------- */
const parsePages = (json) => {
  try { const p = JSON.parse(json || "[]"); return Array.isArray(p) ? p : []; } catch { return []; }
};
const shapeAssignment = (row) => ({
  id: row.id,
  teacher_id: row.teacher_id,
  teacher_name: row.teacher_name,
  staffId: row.staffId || null,
  subject: row.subject || null,
  template_key: row.template_key,
  label: (getTemplate(row.template_key) || {}).label || row.template_key,
  pages: parsePages(row.pages_json),
  starts_on: dayStr(row.starts_on),
  ends_on: dayStr(row.ends_on),
  is_active: !!row.is_active,
  assigned_by_name: row.assigned_by_name || null,
  created_at: row.created_at ? new Date(row.created_at).toISOString() : null,
});

async function listTeacherRoles(pool) {
  const r = await pool.request().query(`
    SELECT r.id, r.teacher_id, t.name AS teacher_name, t.staffId, t.subject,
           r.template_key, r.pages_json, r.starts_on, r.ends_on, r.is_active,
           r.assigned_by_name, r.created_at, r.updated_at
    FROM teacher_account_roles r JOIN Teachers t ON t.id = r.teacher_id
    WHERE ISNULL(r.is_active, 1) = 1
    ORDER BY t.name, r.template_key`);
  return (r.recordset || []).map(shapeAssignment);
}

async function assignTeacherRole(pool, actor, input = {}) {
  const teacherId = Number.parseInt(input.teacherId ?? input.teacher_id, 10);
  const template = getTemplate(input.templateKey ?? input.template_key);
  if (!Number.isInteger(teacherId) || teacherId <= 0) throw err(400, "Select a teacher.");
  if (!template || !template.assignableOverlay) {
    throw err(400, "Choose a premade account role a teacher can hold (Kitchen, Gate, TOD Office, School Nurse or Guidance & Counselling).");
  }
  const pages = overlayPagesFor(template.key, input.pages);
  const startsOn = dateOrNull(input.startsOn ?? input.starts_on) ;
  const endsOn = dateOrNull(input.endsOn ?? input.ends_on);
  if (endsOn && startsOn && endsOn < startsOn) throw err(400, "The end date is before the start date.");

  const t = await pool.request().input("id", sql.Int, teacherId).query(`SELECT id, name FROM Teachers WHERE id = @id`);
  if (!(t.recordset || []).length) throw err(404, "Teacher not found.");

  const existing = await pool.request()
    .input("tid", sql.Int, teacherId).input("tk", sql.NVarChar(50), template.key)
    .query(`SELECT id FROM teacher_account_roles WHERE teacher_id = @tid AND template_key = @tk`);
  const pagesJson = JSON.stringify(pages);
  if ((existing.recordset || []).length) {
    await pool.request()
      .input("id", sql.Int, existing.recordset[0].id)
      .input("pages", sql.NVarChar(sql.MAX), pagesJson)
      .input("startsOn", sql.Date, startsOn ? new Date(`${startsOn}T00:00:00Z`) : null)
      .input("endsOn", sql.Date, endsOn ? new Date(`${endsOn}T00:00:00Z`) : null)
      .input("byId", sql.Int, actor && actor.id ? Number(actor.id) : null)
      .input("byName", sql.NVarChar(200), (actor && actor.name) || null)
      .query(`UPDATE teacher_account_roles SET pages_json = @pages, starts_on = @startsOn, ends_on = @endsOn,
                is_active = 1, assigned_by_id = @byId, assigned_by_name = @byName, updated_at = GETDATE() WHERE id = @id`);
  } else {
    await pool.request()
      .input("tid", sql.Int, teacherId).input("tk", sql.NVarChar(50), template.key)
      .input("pages", sql.NVarChar(sql.MAX), pagesJson)
      .input("startsOn", sql.Date, startsOn ? new Date(`${startsOn}T00:00:00Z`) : null)
      .input("endsOn", sql.Date, endsOn ? new Date(`${endsOn}T00:00:00Z`) : null)
      .input("byId", sql.Int, actor && actor.id ? Number(actor.id) : null)
      .input("byName", sql.NVarChar(200), (actor && actor.name) || null)
      .query(`INSERT INTO teacher_account_roles (teacher_id, template_key, pages_json, starts_on, ends_on, is_active, assigned_by_id, assigned_by_name)
              VALUES (@tid, @tk, @pages, @startsOn, @endsOn, 1, @byId, @byName)`);
  }
  const all = await listTeacherRoles(pool);
  return all.find((r) => r.teacher_id === teacherId && r.template_key === template.key) || null;
}

async function deactivateTeacherRole(pool, id) {
  const rid = Number.parseInt(id, 10);
  if (!Number.isInteger(rid) || rid <= 0) throw err(400, "Invalid role assignment.");
  await pool.request().input("id", sql.Int, rid)
    .query(`UPDATE teacher_account_roles SET is_active = 0, updated_at = GETDATE() WHERE id = @id`);
  return { id: rid };
}

/* ---------------- standalone account access editing ---------------- */
async function setUserAccess(pool, userId, input = {}) {
  const id = Number.parseInt(userId, 10);
  if (!Number.isInteger(id) || id <= 0) throw err(400, "Invalid account.");
  const r = await pool.request().input("id", sql.Int, id)
    .query(`SELECT id, username, role, permissions, ISNULL(isMaster, 0) AS isMaster FROM Users WHERE id = @id`);
  const user = (r.recordset || [])[0];
  if (!user) throw err(404, "Account not found.");
  if (user.isMaster) throw err(403, "The protected system account cannot be changed.");
  const role = String(user.role || "").toLowerCase();
  if (role === "admin") throw err(400, "A full administrator already has every page.");
  const template = getTemplate(input.templateKey ?? input.account_template) || getTemplate("custom");
  let pages = sanitizeForTemplate(template.key, input.pages);
  if (!pages.length) pages = sanitizeForTemplate(template.key, template.suggestedPages);
  if (!pages.length) throw err(400, "Select at least one page this account can access.");
  await pool.request()
    .input("id", sql.Int, id)
    .input("tpl", sql.NVarChar(50), template.key)
    .input("pages", sql.NVarChar(sql.MAX), JSON.stringify(pages))
    .query(`UPDATE Users SET account_template = @tpl, permissions = @pages WHERE id = @id`);
  return { id, username: user.username, role: user.role, account_template: template.key, permissions: pages };
}

/* ---------------- duty roster ---------------- */
const shapeWeek = (w, assignments) => ({
  id: w.id,
  week_start: dayStr(w.week_start),
  week_end: dayStr(w.week_end),
  created_by_name: w.created_by_name || null,
  created_at: w.created_at ? new Date(w.created_at).toISOString() : null,
  supervisors: assignments.filter((a) => a.role_type === "supervisor"),
  duty_team: assignments.filter((a) => a.role_type === "duty"),
});

async function listRoster(pool, from, to) {
  const f = dateOrNull(from) || addDaysStr(todayKe(), -30);
  const t = dateOrNull(to) || addDaysStr(todayKe(), 180);
  const r = await pool.request()
    .input("from", sql.Date, new Date(`${f}T00:00:00Z`))
    .input("to", sql.Date, new Date(`${t}T00:00:00Z`))
    .query(`
      SELECT w.id, w.week_start, w.week_end, w.created_by_name, w.created_at,
             a.teacher_id, a.teacher_name, a.staff_id, a.subject, a.role_type, a.sort_order
      FROM duty_roster_weeks w LEFT JOIN duty_roster_assignments a ON a.week_id = w.id
      WHERE w.week_end >= @from AND w.week_start <= @to
      ORDER BY w.week_start, a.role_type, a.sort_order, a.teacher_name`);
  const weeks = new Map();
  for (const row of r.recordset || []) {
    if (!weeks.has(row.id)) weeks.set(row.id, { week: row, assignments: [] });
    if (row.teacher_id != null) {
      weeks.get(row.id).assignments.push({
        teacher_id: row.teacher_id, teacher_name: row.teacher_name, staffId: row.staff_id || null,
        subject: row.subject || null, role_type: row.role_type, sort_order: row.sort_order,
      });
    }
  }
  return [...weeks.values()].map(({ week, assignments }) => shapeWeek(week, assignments));
}

async function generateRoster(pool, actor, input = {}) {
  const teachers = await listTeachers(pool);
  if (!teachers.length) throw err(400, "There are no teachers to roster yet.");
  const plan = buildRosterPlan({
    teachers,
    startMonday: input.startMonday ?? input.start_date ?? input.startDate,
    weeks: input.weeks,
    teamSize: input.teamSize ?? input.team_size,
    supervisorsPerWeek: input.supervisorsPerWeek ?? input.supervisors_per_week,
    supervisorIds: input.supervisorIds ?? input.supervisor_ids,
  });
  const byId = new Map(teachers.map((t) => [t.id, t]));
  const created = [];
  for (const w of plan.weeks) {
    const existing = await pool.request().input("ws", sql.Date, new Date(`${w.weekStart}T00:00:00Z`))
      .query(`SELECT id FROM duty_roster_weeks WHERE week_start = @ws`);
    if ((existing.recordset || []).length) {
      const oldId = existing.recordset[0].id;
      await pool.request().input("wid", sql.Int, oldId).query(`DELETE FROM duty_roster_assignments WHERE week_id = @wid`);
      await pool.request().input("wid", sql.Int, oldId).query(`DELETE FROM duty_roster_weeks WHERE id = @wid`);
    }
    const ins = await pool.request()
      .input("ws", sql.Date, new Date(`${w.weekStart}T00:00:00Z`))
      .input("we", sql.Date, new Date(`${w.weekEnd}T00:00:00Z`))
      .input("byId", sql.Int, actor && actor.id ? Number(actor.id) : null)
      .input("byName", sql.NVarChar(200), (actor && actor.name) || null)
      .query(`INSERT INTO duty_roster_weeks (week_start, week_end, created_by_id, created_by_name)
              OUTPUT INSERTED.id VALUES (@ws, @we, @byId, @byName)`);
    const weekId = ins.recordset[0].id;
    const put = async (ids, roleType) => {
      for (let i = 0; i < ids.length; i++) {
        const t = byId.get(ids[i]);
        if (!t) continue;
        await pool.request()
          .input("wid", sql.Int, weekId).input("tid", sql.Int, t.id)
          .input("name", sql.NVarChar(200), t.name || null).input("staffId", sql.NVarChar(50), t.staffId || null)
          .input("subject", sql.NVarChar(200), t.subject || null).input("role", sql.NVarChar(20), roleType)
          .input("ord", sql.Int, i + 1)
          .query(`INSERT INTO duty_roster_assignments (week_id, teacher_id, teacher_name, staff_id, subject, role_type, sort_order)
                  VALUES (@wid, @tid, @name, @staffId, @subject, @role, @ord)`);
      }
    };
    await put(w.supervisors, "supervisor");
    await put(w.dutyTeam, "duty");
    created.push({
      id: weekId, week_start: w.weekStart, week_end: w.weekEnd, created_by_name: (actor && actor.name) || null,
      supervisors: w.supervisors.map((id) => byId.get(id)).filter(Boolean).map((t) => ({ teacher_id: t.id, teacher_name: t.name, staffId: t.staffId || null, subject: t.subject || null, role_type: "supervisor" })),
      duty_team: w.dutyTeam.map((id) => byId.get(id)).filter(Boolean).map((t) => ({ teacher_id: t.id, teacher_name: t.name, staffId: t.staffId || null, subject: t.subject || null, role_type: "duty" })),
    });
  }
  return { weeksCreated: created.length, seniorPool: plan.seniorPool, weeks: created };
}

async function deleteRosterWeek(pool, id) {
  const wid = Number.parseInt(id, 10);
  if (!Number.isInteger(wid) || wid <= 0) throw err(400, "Invalid roster week.");
  await pool.request().input("wid", sql.Int, wid).query(`DELETE FROM duty_roster_assignments WHERE week_id = @wid`);
  const r = await pool.request().input("wid", sql.Int, wid).query(`DELETE FROM duty_roster_weeks WHERE id = @wid`);
  if (!r.rowsAffected || !r.rowsAffected[0]) throw err(404, "Roster week not found.");
  return { id: wid };
}

/* Is this teacher on the week's duty team (or supervising it) on `dateStr`? */
async function activeDutyForTeacher(pool, teacherId, dateStr = todayKe()) {
  const tid = Number.parseInt(teacherId, 10);
  const day = dateOrNull(dateStr) || todayKe();
  if (!Number.isInteger(tid) || tid <= 0) return null;
  const r = await pool.request()
    .input("tid", sql.Int, tid).input("day", sql.Date, new Date(`${day}T00:00:00Z`))
    .query(`
      IF OBJECT_ID(N'duty_roster_assignments', N'U') IS NOT NULL
      SELECT w.id AS week_id, w.week_start, w.week_end, a.teacher_id, a.teacher_name, a.staff_id, a.subject, a.role_type, a.sort_order
      FROM duty_roster_assignments a JOIN duty_roster_weeks w ON w.id = a.week_id
      WHERE a.teacher_id = @tid AND @day BETWEEN w.week_start AND w.week_end
      ORDER BY a.role_type, a.sort_order`);
  const mine = r.recordset || [];
  if (!mine.length) return null;
  const weekId = mine[0].week_id;
  const mates = await pool.request().input("wid", sql.Int, weekId)
    .query(`SELECT teacher_id, teacher_name, staff_id, subject, role_type, sort_order FROM duty_roster_assignments WHERE week_id = @wid ORDER BY role_type, sort_order, teacher_name`);
  const shape = (a) => ({ teacher_id: a.teacher_id, teacher_name: a.teacher_name, staffId: a.staff_id || null, subject: a.subject || null, role_type: a.role_type, sort_order: a.sort_order });
  const all = (mates.recordset || []).map(shape);
  return {
    week: { id: weekId, week_start: dayStr(mine[0].week_start), week_end: dayStr(mine[0].week_end) },
    isDuty: mine.some((a) => a.role_type === "duty"),
    isSupervisor: mine.some((a) => a.role_type === "supervisor"),
    supervisors: all.filter((a) => a.role_type === "supervisor"),
    dutyTeam: all.filter((a) => a.role_type === "duty"),
  };
}

/* ---------------- effective roles for a teacher login ---------------- */
async function activeRolesForTeacher(pool, teacherId, dateStr = todayKe()) {
  const tid = Number.parseInt(teacherId, 10);
  const day = dateOrNull(dateStr) || todayKe();
  const roles = new Map();
  const merge = (role) => {
    if (!role || !role.key) return;
    const cur = roles.get(role.key);
    if (cur) cur.pages = PAGE_KEYS.filter((p) => new Set([...cur.pages, ...(role.pages || [])]).has(p));
    else roles.set(role.key, { ...role, pages: [...(role.pages || [])] });
  };
  if (Number.isInteger(tid) && tid > 0) {
    try {
      const r = await pool.request()
        .input("tid", sql.Int, tid).input("day", sql.Date, new Date(`${day}T00:00:00Z`))
        .query(`
          IF OBJECT_ID(N'teacher_account_roles', N'U') IS NOT NULL
          SELECT template_key, pages_json, starts_on, ends_on FROM teacher_account_roles
          WHERE teacher_id = @tid AND ISNULL(is_active, 1) = 1
            AND (starts_on IS NULL OR starts_on <= @day) AND (ends_on IS NULL OR ends_on >= @day)`);
      for (const row of r.recordset || []) {
        const t = getTemplate(row.template_key);
        if (!t) continue;
        const pages = sanitizeForTemplate(t.key, parsePages(row.pages_json));
        merge({ key: t.key, label: t.label, pages, source: "assigned", startsOn: dayStr(row.starts_on), endsOn: dayStr(row.ends_on) });
      }
    } catch { /* table may not exist yet on an old database — teacher login still works */ }
    try {
      const duty = await activeDutyForTeacher(pool, tid, day);
      if (duty && (duty.isDuty || duty.isSupervisor)) {
        const t = getTemplate("tod");
        merge({
          key: "tod", label: t ? t.label : "Teacher on Duty",
          pages: sanitizeForTemplate("tod", t ? t.suggestedPages : []),
          source: "duty_roster", week: duty.week,
        });
        const list = [...roles.values()];
        return {
          roles: list,
          pages: PAGE_KEYS.filter((p) => list.some((x) => x.pages.includes(p))),
          duty,
        };
      }
      const list = [...roles.values()];
      return { roles: list, pages: PAGE_KEYS.filter((p) => list.some((x) => x.pages.includes(p))), duty };
    } catch { /* fall through */ }
  }
  const list = [...roles.values()];
  return { roles: list, pages: PAGE_KEYS.filter((p) => list.some((x) => x.pages.includes(p))), duty: null };
}

/* Everything the teacher's own Added-roles section needs in one call. */
async function meForTeacher(pool, teacherId, dateStr = todayKe()) {
  const eff = await activeRolesForTeacher(pool, teacherId, dateStr);
  let outside = [];
  let pendingEmergency = 0;
  try {
    const r = await pool.request().query(`
      SELECT lo.id, lo.student_id, lo.reason, lo.leave_type, lo.exit_time, lo.request_date, lo.duration,
             s.name AS student_name, s.admissionNo, s.studentClass
      FROM leave_outs lo LEFT JOIN Students s ON s.id = lo.student_id
      WHERE lo.status IN ('approved', 'admin_granted') AND lo.exit_time IS NOT NULL AND lo.reentry_time IS NULL
      ORDER BY lo.exit_time ASC`);
    outside = (r.recordset || []).map((x) => ({
      id: x.id, student_id: x.student_id, student_name: x.student_name || `Student ${x.student_id}`,
      admissionNo: x.admissionNo || null, studentClass: x.studentClass || null,
      leave_type: x.leave_type, reason: x.reason || null,
      exit_time: x.exit_time ? new Date(x.exit_time).toISOString() : null,
    }));
  } catch { /* leave table shape differs — dashboard still works */ }
  try {
    const r = await pool.request().query(`SELECT COUNT(*) AS c FROM leave_outs WHERE leave_type = 'emergency' AND status IN ('pending_subadmin2', 'pending_final')`);
    pendingEmergency = Number((r.recordset || [])[0]?.c || 0);
  } catch { /* ignore */ }
  return {
    roles: eff.roles,
    secondaryRoles: eff.roles.map((x) => x.key),
    pages: eff.pages,
    duty: eff.duty,
    outside,
    counts: { outside: outside.length, pendingEmergency },
  };
}

module.exports = {
  // pure
  addDaysStr, mondayOf, buildRosterPlan,
  // db
  listTeachers, listTeacherRoles, assignTeacherRole, deactivateTeacherRole, setUserAccess,
  listRoster, generateRoster, deleteRosterWeek, activeDutyForTeacher, activeRolesForTeacher, meForTeacher,
};
