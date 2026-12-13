/* =========================================================================
   STUDENT CARE ACCESS (update 91) — who may do what. Decided with the school owner:
     Discipline   office accounts with the "Discipline" page (and the principal = admin) record incidents and
                  decide the action; CLASS TEACHERS record and see incidents for their OWN class only.
                  update 92: TEACHERS ON INVIGILATION DUTY record cases for ANY student while the exams are on:
                  a duty in the published exam timetable (from the day before the first sitting to 3 days after
                  the last) or an active offline exam room (Invigilation page). They see the cases they recorded
                  (plus their own class's if they are a class teacher); never the class conduct summaries.
     Counselling  ONLY the principal (admin) and office accounts given the "Counselling" page read or write
                  counselling notes. Teachers, module admins without the page and the Discipline office never do.
     Sick bay     the principal and office accounts given the "Sick bay" page.
========================================================================= */
const sql = require("mssql");

const OFFICE_ROLES = ["admin", "module_admin", "sub_admin", "sub_admin_2"];
const PAGES = { discipline: "Discipline", counselling: "Counselling", sickbay: "Sick bay" };

const roleOf = (user) => String((user && user.role) || "").toLowerCase().trim();
const permsOf = (user) => (Array.isArray(user && user.permissions) ? user.permissions : []);

/* Pure: an office account that can open `page` (admin always; module/sub-admins only with the page granted). */
function officeHasPage(user, page) {
  const role = roleOf(user);
  if (role === "admin") return true;
  return OFFICE_ROLES.includes(role) && permsOf(user).includes(page);
}

const canCounsel = (user) => officeHasPage(user, PAGES.counselling);
const canSickBay = (user) => officeHasPage(user, PAGES.sickbay);

/* Classes this teacher is class teacher of (upper-case, trimmed). */
async function classTeacherClasses(pool, teacherId) {
  try {
    const r = await pool.request().input("t", sql.NVarChar(50), String(teacherId))
      .query(`SELECT DISTINCT className FROM ClassTeachers WHERE CAST(teacherId AS NVARCHAR(50)) = @t AND className IS NOT NULL`);
    return [...new Set((r.recordset || []).map((x) => String(x.className || "").trim().toUpperCase()).filter(Boolean))];
  } catch {
    return [];
  }
}

const EXAM_DAYS_BEFORE = 1;
const EXAM_DAYS_AFTER = 3;
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/* Pure: does this published exam timetable give teacher `tid` an invigilation duty, with today inside the exam
   period (the day before the first sitting to EXAM_DAYS_AFTER days after the last)? */
function onExamDuty(ex, tid, today) {
  if (!ex || !ex.published || !tid || !/^\d{4}-\d{2}-\d{2}$/.test(String(today || ""))) return false;
  const t = String(tid);
  const hasDuty = (ex.slots || []).some((slot) => (slot.rooms || []).some((r) => (r.invigilators || []).map(String).includes(t)));
  if (!hasDuty) return false;
  const dates = (ex.sessions || []).map((x) => String((x && x.date) || "").slice(0, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  if (!dates.length) return false;
  return addDays(dates[0], -EXAM_DAYS_BEFORE) <= today && today <= addDays(dates[dates.length - 1], EXAM_DAYS_AFTER);
}

/* "timetable" | "exam_room" | null: is this teacher invigilating now? */
async function invigilationDuty(pool, teacherId, now = Date.now()) {
  const today = require("./common").todayKe(now);
  try {
    const r = await pool.request().input("k", sql.NVarChar(40), "exam_result")
      .query(`IF OBJECT_ID(N'tt_store', N'U') IS NOT NULL SELECT value FROM tt_store WHERE store_key = @k`);
    const raw = r.recordset && r.recordset[0] && r.recordset[0].value;
    if (raw && onExamDuty(JSON.parse(raw), teacherId, today)) return "timetable";
  } catch { /* no timetable */ }
  try {
    const uid = Number.parseInt(teacherId, 10);
    if (Number.isInteger(uid)) {
      const r = await pool.request().input("uid", sql.Int, uid).query(`
        IF OBJECT_ID(N'offline_exam_group_invigilators', N'U') IS NOT NULL AND OBJECT_ID(N'offline_exam_groups', N'U') IS NOT NULL
          SELECT TOP 1 1 AS ok FROM offline_exam_group_invigilators gi JOIN offline_exam_groups g ON g.id = gi.group_id
          WHERE gi.user_kind = 'teacher' AND gi.user_id = @uid AND g.is_active = 1`);
      if (r.recordset && r.recordset.length) return "exam_room";
    }
  } catch { /* no offline exams */ }
  return null;
}

/* Discipline scope: { office: true } | { office: false, classes: [...], invigilator, me } | null (no access).
   classes = their own class(es) as class teacher; invigilator = on invigilation duty now (any student). */
async function disciplineScope(pool, user, now = Date.now()) {
  if (officeHasPage(user, PAGES.discipline)) return { office: true, classes: [] };
  if (roleOf(user) === "teacher") {
    const [classes, duty] = await Promise.all([classTeacherClasses(pool, user.id), invigilationDuty(pool, user.id, now)]);
    return classes.length || duty ? { office: false, classes, invigilator: !!duty, me: user.id } : null;
  }
  return null;
}

/* Pure: may this scope see a student of `className`? (class records: conduct summaries, the class list) */
function scopeCovers(scope, className) {
  if (!scope) return false;
  if (scope.office) return true;
  return scope.classes.includes(String(className || "").trim().toUpperCase());
}

/* Pure: may this scope RECORD a case for a student of `className`? Invigilators: any student. */
const canRecordFor = (scope, className) => scopeCovers(scope, className) || !!(scope && scope.invigilator);

/* What the signed-in person may open (drives the menus and buttons). */
async function whatCanISee(pool, user, now = Date.now()) {
  const d = await disciplineScope(pool, user, now);
  return {
    discipline: d ? (d.office ? "office" : "class") : null,
    classes: d && !d.office ? d.classes : [],
    invigilator: !!(d && d.invigilator),
    counselling: canCounsel(user),
    sickbay: canSickBay(user),
  };
}

/* Display name of the signed-in staff member (Users or Teachers). */
async function actorName(pool, user) {
  const table = roleOf(user) === "teacher" ? "Teachers" : "Users";
  try {
    const r = await pool.request().input("id", sql.Int, user.id).query(`SELECT TOP 1 * FROM ${table} WHERE id = @id`);
    const row = (r.recordset || [])[0] || {};
    return String(row.name || row.fullName || row.username || user.name || user.username || `${table === "Teachers" ? "Teacher" : "User"} ${user.id}`).slice(0, 200);
  } catch {
    return String(user.name || user.username || "Staff").slice(0, 200);
  }
}

module.exports = {
  OFFICE_ROLES, PAGES, EXAM_DAYS_BEFORE, EXAM_DAYS_AFTER, roleOf, officeHasPage, canCounsel, canSickBay, classTeacherClasses,
  onExamDuty, invigilationDuty, disciplineScope, scopeCovers, canRecordFor, whatCanISee, actorName,
};
