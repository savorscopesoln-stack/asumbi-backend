const { sql } = require("../config/db");

/* =========================================================
   NOTIFY
   Central place every controller uses to write rows into the
   Notifications table, so "an action happened that affects a
   student/teacher" reliably shows up in their in-system inbox
   without every route re-implementing the insert.

   recipients: [{ id, source }]   source is 'Students' | 'Teachers' | 'Users'
   opts: { title, message, type, createdBy, createdBySource, createdByName, link }

   Never throws — a notification failing to write should never break
   the action that triggered it (marks still save, exam still
   approves, etc. even if this insert has a problem).
========================================================= */
// Chunk size kept well under SQL Server's ~2100 parameter limit
// (9 params per recipient row here).
const NOTIFY_CHUNK_SIZE = 200;

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

async function notifyUsers(pool, recipients, opts = {}) {
  if (!pool || !recipients || !recipients.length) return;
  const {
    title, message, type = "general",
    createdBy = null, createdBySource = null, createdByName = null, link = null,
  } = opts;
  if (!message) return;

  const valid = recipients.filter((r) => r && r.id && r.source);
  if (!valid.length) return;

  // One (or a handful of) multi-row INSERT(s) instead of one round trip per
  // recipient — a deploy/auto-assign notifying dozens of teachers and
  // students was previously doing that many sequential DB calls just for
  // notifications, on top of the assignment inserts themselves.
  for (const batch of chunk(valid, NOTIFY_CHUNK_SIZE)) {
    try {
      const request = pool.request();
      const valuesSql = batch
        .map((r, i) => {
          request.input(`recipientId${i}`, sql.Int, r.id);
          request.input(`recipientSource${i}`, sql.NVarChar, r.source);
          return `(@recipientId${i}, @recipientSource${i}, @title, @message, @type, 0, @createdBy, @createdBySource, @createdByName, @link, GETDATE())`;
        })
        .join(",\n          ");

      request.input("title", sql.NVarChar, title || "Notification");
      request.input("message", sql.NVarChar, message);
      request.input("type", sql.NVarChar, type);
      request.input("createdBy", sql.Int, createdBy);
      request.input("createdBySource", sql.NVarChar, createdBySource);
      request.input("createdByName", sql.NVarChar, createdByName);
      request.input("link", sql.NVarChar, link);

      await request.query(`
        INSERT INTO Notifications
          (recipientId, recipientSource, title, message, type, isRead, createdBy, createdBySource, createdByName, link, createdAt)
        VALUES
          ${valuesSql};
      `);
    } catch (err) {
      console.log("NOTIFY ERROR:", err.message);
    }
  }
}

/* convenience wrapper for a single recipient */
async function notifyOne(pool, id, source, opts) {
  return notifyUsers(pool, [{ id, source }], opts);
}

/* ---------------------------------------------------------------------------
   update 34: group helpers, so every route can reach the right people in one line.
   All of them are best-effort like notifyUsers: they never throw.
--------------------------------------------------------------------------- */
const OFFICE_ROLES = ["admin", "module_admin", "sub_admin", "sub_admin_2"];
const parsePerms = (v) => { try { const a = JSON.parse(v || "[]"); return Array.isArray(a) ? a : []; } catch { return []; } };

/** Office accounts that can open `page` (administrators always; sub-admins with that page). page=null: administrators only. */
async function officeRecipients(pool, page = null) {
  try {
    const r = await pool.request().query(`SELECT id, role, permissions FROM Users WHERE ISNULL(isMaster, 0) = 0 AND LOWER(role) IN ('admin','module_admin','sub_admin','sub_admin_2')`);
    return (r.recordset || []).filter((u) => {
      const role = String(u.role || "").toLowerCase();
      if (role === "admin") return true;
      if (!page || !OFFICE_ROLES.includes(role)) return false;
      return parsePerms(u.permissions).includes(page);
    }).map((u) => ({ id: u.id, source: "Users" }));
  } catch (err) {
    console.log("NOTIFY OFFICE LOOKUP ERROR:", err.message);
    return [];
  }
}
async function notifyOffice(pool, page, opts) {
  if (!pool) return;
  return notifyUsers(pool, await officeRecipients(pool, page), opts);
}

/** Active students of the named classes (case-insensitive). ["*"] = every active student. */
async function studentsOfClasses(pool, classNames) {
  try {
    const names = (Array.isArray(classNames) ? classNames : [classNames]).map((c) => String(c || "").trim()).filter(Boolean);
    if (!names.length) return [];
    const req = pool.request();
    let where = "LOWER(ISNULL(status, 'active')) = 'active'";
    if (!names.includes("*")) {
      const ps = names.slice(0, 300).map((n, i) => { req.input(`c${i}`, sql.NVarChar(120), n.toUpperCase()); return `@c${i}`; });
      where += ` AND UPPER(LTRIM(RTRIM(studentClass))) IN (${ps.join(", ")})`;
    }
    const r = await req.query(`SELECT id FROM Students WHERE ${where}`);
    return (r.recordset || []).map((x) => ({ id: x.id, source: "Students" }));
  } catch (err) {
    console.log("NOTIFY CLASS LOOKUP ERROR:", err.message);
    return [];
  }
}
async function notifyClasses(pool, classNames, opts) {
  if (!pool) return;
  return notifyUsers(pool, await studentsOfClasses(pool, classNames), opts);
}

async function allTeachers(pool) {
  try { return ((await pool.request().query(`SELECT id FROM Teachers`)).recordset || []).map((x) => ({ id: x.id, source: "Teachers" })); }
  catch (err) { console.log("NOTIFY TEACHERS LOOKUP ERROR:", err.message); return []; }
}
async function notifyAllTeachers(pool, opts) {
  if (!pool) return;
  return notifyUsers(pool, await allTeachers(pool), opts);
}

module.exports = {
  notifyUsers, notifyOne,
  officeRecipients, notifyOffice, studentsOfClasses, notifyClasses, allTeachers, notifyAllTeachers,
};
