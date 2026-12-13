/**
 * All SQL for QR + face / RFID check-in (SQL Server / mssql). The service only talks to this
 * interface, so it is unit-tested with an in-memory stand-in (test/attendanceCheckin.memoryRepo.js).
 *
 * Reads the existing Students table (id, name, admissionNo, studentClass, photoUrl, status) and,
 * to find class teachers, the ClassTeachers table from School Settings. Never writes to existing tables.
 */
const sql = require("mssql");

const parseJson = (v, fallback) => {
  if (v === null || v === undefined || v === "") return fallback;
  try { return JSON.parse(v); } catch { return fallback; }
};
const dateOnly = (v) => (v ? (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10)) : null);
const iso = (v) => (v ? new Date(v).toISOString() : null);

function settingsRow(r) {
  r = r || {};
  return {
    school_name: r.school_name || "",
    school_lat: r.school_lat === null || r.school_lat === undefined ? null : Number(r.school_lat),
    school_lng: r.school_lng === null || r.school_lng === undefined ? null : Number(r.school_lng),
    radius_m: Number(r.radius_m) || 200,
    max_accuracy_m: Number(r.max_accuracy_m) || 250,
    require_location: r.require_location === undefined ? true : !!r.require_location,
    location_check: !!r.location_check,
    qr_rotate_seconds: Number(r.qr_rotate_seconds) || 20,
    photo_retention_days: Number(r.photo_retention_days) || 7,
    default_late_minutes: r.default_late_minutes === undefined || r.default_late_minutes === null ? 15 : Number(r.default_late_minutes),
    updated_by: r.updated_by || null,
    updated_at: iso(r.updated_at),
  };
}

function sessionRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    title: r.title || "",
    session_date: dateOnly(r.session_date),
    period: r.period,
    classes: parseJson(r.classes, []),
    opens_at: iso(r.opens_at),
    closes_at: iso(r.closes_at),
    late_after_minutes: r.late_after_minutes === null || r.late_after_minutes === undefined ? null : Number(r.late_after_minutes),
    require_location: !!r.require_location,
    secret: r.secret,
    closed_at: iso(r.closed_at),
    closed_by: r.closed_by || null,
    created_by_role: r.created_by_role || null,
    created_by_id: r.created_by_id === null || r.created_by_id === undefined ? null : Number(r.created_by_id),
    created_by_name: r.created_by_name || "",
    created_at: iso(r.created_at),
    counts: r.present_count === undefined ? undefined : {
      present: Number(r.present_count) || 0,
      late: Number(r.late_count) || 0,
      excused: Number(r.excused_count) || 0,
      flagged: Number(r.flagged_count) || 0,
    },
  };
}

function checkinRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    session_id: r.session_id,
    student_id: r.student_id,
    status: r.status,
    method: r.method,
    checked_at: iso(r.checked_at),
    photo_path: r.photo_path || null,
    photo_deleted_at: iso(r.photo_deleted_at),
    had_photo: !!r.had_photo,
    lat: r.lat === null || r.lat === undefined ? null : Number(r.lat),
    lng: r.lng === null || r.lng === undefined ? null : Number(r.lng),
    accuracy_m: r.accuracy_m === null || r.accuracy_m === undefined ? null : Number(r.accuracy_m),
    distance_m: r.distance_m === null || r.distance_m === undefined ? null : Number(r.distance_m),
    device_id: r.device_id || null,
    card_uid: r.card_uid || null,
    flag: r.flag || null,
    note: r.note || null,
    recorded_by: r.recorded_by || null,
  };
}

const studentRow = (r) => (r ? {
  id: r.id, name: r.name, admissionNo: r.admissionNo, studentClass: r.studentClass,
  photoUrl: r.photoUrl || null, status: r.status || null,
} : null);

/** Adds @p0..@pn inputs and returns "@p0, @p1, ..." */
function inList(req, prefix, values, type) {
  return values.map((v, i) => { req.input(`${prefix}${i}`, type, v); return `@${prefix}${i}`; }).join(", ");
}


function createRepo(pool) {
  const q = () => pool.request();

  return {
    /* ---------------- settings ---------------- */
    async getSettings() {
      const r = await q().query(`SELECT TOP 1 * FROM att_settings WHERE id = 1`);
      return settingsRow(r.recordset[0]);
    },
    async saveSettings(s, by) {
      await q()
        .input("school_name", sql.NVarChar(200), s.school_name || null)
        .input("lat", sql.Float, s.school_lat)
        .input("lng", sql.Float, s.school_lng)
        .input("radius", sql.Int, s.radius_m)
        .input("acc", sql.Int, s.max_accuracy_m)
        .input("reqloc", sql.Bit, s.require_location ? 1 : 0)
        .input("locchk", sql.Bit, s.location_check ? 1 : 0)
        .input("rotate", sql.Int, s.qr_rotate_seconds)
        .input("retention", sql.Int, s.photo_retention_days)
        .input("late", sql.Int, s.default_late_minutes)
        .input("by", sql.NVarChar(100), by || null)
        .query(`UPDATE att_settings SET school_name = @school_name, school_lat = @lat, school_lng = @lng,
                  radius_m = @radius, max_accuracy_m = @acc, require_location = @reqloc, location_check = @locchk, qr_rotate_seconds = @rotate,
                  photo_retention_days = @retention, default_late_minutes = @late, updated_by = @by, updated_at = SYSUTCDATETIME()
                WHERE id = 1`);
    },

    /* ---------------- students ---------------- */
    async getStudent(id) {
      const r = await q().input("id", sql.Int, id)
        .query(`SELECT id, name, admissionNo, studentClass, photoUrl, status FROM Students WHERE id = @id`);
      return studentRow(r.recordset[0]);
    },
    async listClasses() {
      const r = await q().query(`SELECT DISTINCT studentClass FROM Students
        WHERE studentClass IS NOT NULL AND LTRIM(RTRIM(studentClass)) <> '' AND ISNULL(status, '') <> 'graduated' ORDER BY studentClass`);
      return r.recordset.map((x) => x.studentClass);
    },
    /** classes: array of class names, or ["*"] for the whole school. */
    async studentsInClasses(classes) {
      const req = q();
      let where = `ISNULL(s.status, '') <> 'graduated'`;
      if (!classes.includes("*")) {
        if (!classes.length) return [];
        where += ` AND UPPER(LTRIM(RTRIM(s.studentClass))) IN (${inList(req, "c", classes.map((c) => String(c).trim().toUpperCase()), sql.NVarChar(100))})`;
      }
      const r = await req.query(`SELECT s.id, s.name, s.admissionNo, s.studentClass, s.photoUrl, s.status FROM Students s WHERE ${where} ORDER BY s.studentClass, s.name`);
      return r.recordset.map(studentRow);
    },
    async searchStudents({ search = "", cls = "", limit = 30 } = {}) {
      const req = q().input("n", sql.Int, Math.min(Math.max(limit, 1), 100));
      const parts = [`ISNULL(s.status, '') <> 'graduated'`];
      if (search) { req.input("s", sql.NVarChar(120), `%${search}%`); parts.push(`(s.name LIKE @s OR s.admissionNo LIKE @s)`); }
      if (cls) { req.input("cls", sql.NVarChar(100), cls); parts.push(`s.studentClass = @cls`); }
      const r = await req.query(`
        SELECT TOP (@n) s.id, s.name, s.admissionNo, s.studentClass, s.photoUrl, s.status,
               (SELECT COUNT(*) FROM att_cards c WHERE c.student_id = s.id AND c.active = 1) AS card_count
        FROM Students s WHERE ${parts.join(" AND ")} ORDER BY s.name`);
      return r.recordset.map((x) => ({ ...studentRow(x), cardCount: Number(x.card_count) || 0 }));
    },

    /* ---------------- sessions ---------------- */
    async createSession(s) {
      const r = await q()
        .input("title", sql.NVarChar(150), s.title || null)
        .input("date", sql.Date, s.session_date)
        .input("period", sql.NVarChar(60), s.period)
        .input("classes", sql.NVarChar(sql.MAX), JSON.stringify(s.classes))
        .input("opens", sql.DateTime2, new Date(s.opens_at))
        .input("closes", sql.DateTime2, new Date(s.closes_at))
        .input("late", sql.Int, s.late_after_minutes)
        .input("reqloc", sql.Bit, s.require_location ? 1 : 0)
        .input("secret", sql.NVarChar(64), s.secret)
        .input("role", sql.NVarChar(30), s.created_by_role || null)
        .input("uid", sql.Int, s.created_by_id || null)
        .input("uname", sql.NVarChar(150), s.created_by_name || null)
        .query(`INSERT INTO att_sessions (title, session_date, period, classes, opens_at, closes_at, late_after_minutes, require_location, secret, created_by_role, created_by_id, created_by_name)
                OUTPUT INSERTED.id VALUES (@title, @date, @period, @classes, @opens, @closes, @late, @reqloc, @secret, @role, @uid, @uname)`);
      return r.recordset[0].id;
    },
    async getSession(id) {
      const r = await q().input("id", sql.Int, id).query(`SELECT * FROM att_sessions WHERE id = @id`);
      return sessionRow(r.recordset[0]);
    },
    async listSessions({ from, to }) {
      const r = await q().input("from", sql.Date, from).input("to", sql.Date, to).query(`
        SELECT s.*,
          (SELECT COUNT(*) FROM att_checkins c WHERE c.session_id = s.id AND c.status = 'present') AS present_count,
          (SELECT COUNT(*) FROM att_checkins c WHERE c.session_id = s.id AND c.status = 'late') AS late_count,
          (SELECT COUNT(*) FROM att_checkins c WHERE c.session_id = s.id AND c.status = 'excused') AS excused_count,
          (SELECT COUNT(*) FROM att_checkins c WHERE c.session_id = s.id AND c.flag IS NOT NULL) AS flagged_count
        FROM att_sessions s WHERE s.session_date BETWEEN @from AND @to ORDER BY s.session_date DESC, s.opens_at DESC`);
      return r.recordset.map(sessionRow);
    },
    async updateSessionWindow(id, { closes_at, closed_at, closed_by }) {
      await q().input("id", sql.Int, id)
        .input("closes", sql.DateTime2, closes_at ? new Date(closes_at) : null)
        .input("closed", sql.DateTime2, closed_at ? new Date(closed_at) : null)
        .input("by", sql.NVarChar(100), closed_by || null)
        .query(`UPDATE att_sessions SET closes_at = ISNULL(@closes, closes_at), closed_at = @closed, closed_by = @by WHERE id = @id`);
    },

    /* ---------------- check-ins ---------------- */
    async getCheckin(sessionId, studentId) {
      const r = await q().input("s", sql.Int, sessionId).input("st", sql.Int, studentId)
        .query(`SELECT * FROM att_checkins WHERE session_id = @s AND student_id = @st`);
      return checkinRow(r.recordset[0]);
    },
    async getCheckinById(id) {
      const r = await q().input("id", sql.Int, id).query(`SELECT * FROM att_checkins WHERE id = @id`);
      return checkinRow(r.recordset[0]);
    },
    /** Throws { duplicate: true } when the student already has a row for the session. */
    async insertCheckin(c) {
      try {
        const r = await q()
          .input("s", sql.Int, c.session_id)
          .input("st", sql.Int, c.student_id)
          .input("status", sql.NVarChar(16), c.status)
          .input("method", sql.NVarChar(16), c.method)
          .input("photo", sql.NVarChar(400), c.photo_path || null)
          .input("had", sql.Bit, c.photo_path ? 1 : 0)
          .input("lat", sql.Float, c.lat ?? null)
          .input("lng", sql.Float, c.lng ?? null)
          .input("acc", sql.Int, c.accuracy_m ?? null)
          .input("dist", sql.Int, c.distance_m ?? null)
          .input("dev", sql.NVarChar(64), c.device_id || null)
          .input("card", sql.NVarChar(40), c.card_uid || null)
          .input("flag", sql.NVarChar(200), c.flag || null)
          .input("note", sql.NVarChar(300), c.note || null)
          .input("by", sql.NVarChar(100), c.recorded_by || null)
          .query(`INSERT INTO att_checkins (session_id, student_id, status, method, photo_path, had_photo, lat, lng, accuracy_m, distance_m, device_id, card_uid, flag, note, recorded_by)
                  OUTPUT INSERTED.* VALUES (@s, @st, @status, @method, @photo, @had, @lat, @lng, @acc, @dist, @dev, @card, @flag, @note, @by)`);
        return checkinRow(r.recordset[0]);
      } catch (e) {
        if (e && (e.number === 2627 || e.number === 2601)) throw Object.assign(new Error("duplicate"), { duplicate: true });
        throw e;
      }
    },
    async updateCheckin(id, { status, method, note, recorded_by, flag }) {
      await q().input("id", sql.Int, id)
        .input("status", sql.NVarChar(16), status)
        .input("method", sql.NVarChar(16), method)
        .input("note", sql.NVarChar(300), note || null)
        .input("by", sql.NVarChar(100), recorded_by || null)
        .input("flag", sql.NVarChar(200), flag || null)
        .query(`UPDATE att_checkins SET status = @status, method = @method, note = @note, recorded_by = @by, flag = @flag, updated_at = SYSUTCDATETIME() WHERE id = @id`);
      return this.getCheckinById(id);
    },
    async deleteCheckin(id) {
      await q().input("id", sql.Int, id).query(`DELETE FROM att_checkins WHERE id = @id`);
    },
    /* update 86: delete a register and every check-in on it; returns the photo paths so the caller can remove the files. */
    async deleteSession(id) {
      const r = await q().input("id", sql.Int, id).query(`
        SELECT photo_path FROM att_checkins WHERE session_id = @id AND photo_path IS NOT NULL;
        DELETE FROM att_checkins WHERE session_id = @id;
        DELETE FROM att_sessions WHERE id = @id;`);
      return (r.recordset || []).map((x) => x.photo_path).filter(Boolean);
    },
    async checkinsForSessions(ids) {
      if (!ids.length) return [];
      const out = [];
      for (let i = 0; i < ids.length; i += 500) {
        const req = q();
        const r = await req.query(`SELECT * FROM att_checkins WHERE session_id IN (${inList(req, "s", ids.slice(i, i + 500), sql.Int)})`);
        out.push(...r.recordset.map(checkinRow));
      }
      return out;
    },
    async deviceUsedByOther(sessionId, deviceId, studentId) {
      if (!deviceId) return null;
      const r = await q().input("s", sql.Int, sessionId).input("d", sql.NVarChar(64), deviceId).input("st", sql.Int, studentId)
        .query(`SELECT TOP 1 c.student_id, st.name FROM att_checkins c LEFT JOIN Students st ON st.id = c.student_id
                WHERE c.session_id = @s AND c.device_id = @d AND c.student_id <> @st`);
      return r.recordset[0] ? { studentId: r.recordset[0].student_id, name: r.recordset[0].name } : null;
    },
    async studentHistory(studentId, limit = 60) {
      const r = await q().input("st", sql.Int, studentId).input("n", sql.Int, limit).query(`
        SELECT TOP (@n) c.id, c.status, c.method, c.checked_at, c.flag, s.id AS session_id, s.title, s.period, s.session_date
        FROM att_checkins c JOIN att_sessions s ON s.id = c.session_id
        WHERE c.student_id = @st ORDER BY c.checked_at DESC`);
      return r.recordset.map((x) => ({
        id: x.id, status: x.status, method: x.method, checked_at: iso(x.checked_at), flag: x.flag || null,
        session: { id: x.session_id, title: x.title || "", period: x.period, session_date: dateOnly(x.session_date) },
      }));
    },

    /* ---------------- RFID cards ---------------- */
    async findCardByUids(uids) {
      if (!uids.length) return null;
      const req = q();
      const r = await req.query(`SELECT TOP 1 * FROM att_cards WHERE uid IN (${inList(req, "u", uids, sql.NVarChar(40))}) ORDER BY active DESC, id DESC`);
      const c = r.recordset[0];
      return c ? { id: c.id, uid: c.uid, student_id: c.student_id, label: c.label || "", active: !!c.active, last_seen_at: iso(c.last_seen_at) } : null;
    },
    async listCards({ search = "", limit = 300 } = {}) {
      const req = q().input("n", sql.Int, limit);
      let where = "1 = 1";
      if (search) { req.input("s", sql.NVarChar(120), `%${search}%`); where = `(c.uid LIKE @s OR st.name LIKE @s OR st.admissionNo LIKE @s OR c.label LIKE @s)`; }
      const r = await req.query(`
        SELECT TOP (@n) c.*, st.name, st.admissionNo, st.studentClass, st.photoUrl
        FROM att_cards c LEFT JOIN Students st ON st.id = c.student_id WHERE ${where} ORDER BY c.active DESC, c.id DESC`);
      return r.recordset.map((c) => ({
        id: c.id, uid: c.uid, label: c.label || "", active: !!c.active, last_seen_at: iso(c.last_seen_at), created_at: iso(c.created_at), created_by: c.created_by || null,
        student: { id: c.student_id, name: c.name || "Unknown student", admissionNo: c.admissionNo || "", studentClass: c.studentClass || "", photoUrl: c.photoUrl || null },
      }));
    },
    async createCard({ uid, student_id, label, created_by }) {
      try {
        const r = await q().input("uid", sql.NVarChar(40), uid).input("st", sql.Int, student_id)
          .input("label", sql.NVarChar(60), label || null).input("by", sql.NVarChar(100), created_by || null)
          .query(`INSERT INTO att_cards (uid, student_id, label, created_by) OUTPUT INSERTED.id VALUES (@uid, @st, @label, @by)`);
        return r.recordset[0].id;
      } catch (e) {
        if (e && (e.number === 2627 || e.number === 2601)) throw Object.assign(new Error("duplicate"), { duplicate: true });
        throw e;
      }
    },
    async getCard(id) {
      const r = await q().input("id", sql.Int, id).query(`SELECT * FROM att_cards WHERE id = @id`);
      const c = r.recordset[0];
      return c ? { id: c.id, uid: c.uid, student_id: c.student_id, label: c.label || "", active: !!c.active } : null;
    },
    async setCardActive(id, active) {
      await q().input("id", sql.Int, id).input("a", sql.Bit, active ? 1 : 0).query(`UPDATE att_cards SET active = @a WHERE id = @id`);
    },
    async deleteCard(id) {
      await q().input("id", sql.Int, id).query(`DELETE FROM att_cards WHERE id = @id`);
    },
    async touchCard(id) {
      await q().input("id", sql.Int, id).query(`UPDATE att_cards SET last_seen_at = SYSUTCDATETIME() WHERE id = @id`);
    },

    /* ---------------- photo retention ---------------- */
    async expiredPhotos(days, limit = 500) {
      const r = await q().input("d", sql.Int, days).input("n", sql.Int, limit).query(`
        SELECT TOP (@n) id, photo_path FROM att_checkins
        WHERE photo_path IS NOT NULL AND checked_at < DATEADD(DAY, -@d, SYSUTCDATETIME()) ORDER BY checked_at`);
      return r.recordset;
    },
    async markPhotoDeleted(id) {
      await q().input("id", sql.Int, id).query(`UPDATE att_checkins SET photo_path = NULL, photo_deleted_at = SYSUTCDATETIME() WHERE id = @id`);
    },

    /* ---------------- class teachers ----------------
       School Settings ▸ Class Teachers: ClassTeachers(className, teacherId → Teachers.id), created by
       utils/ensureSchema.js. ATTENDANCE_CLASS_TEACHER_TABLE overrides the table name if ever needed. */
    async classTeacherClasses(teacherId, override) {
      if (!teacherId) return [];
      const table = override || "[ClassTeachers]";
      if (!table) return [];
      const safe = /^\[?[A-Za-z0-9_]+\]?(\.\[?[A-Za-z0-9_]+\]?)?$/.test(table) ? table : null;
      if (!safe) return [];
      // teacherId may be stored as INT or text depending on the install; compare as text.
      try {
        const r = await q().input("t", sql.NVarChar(50), String(teacherId))
          .query(`SELECT DISTINCT className FROM ${safe} WHERE CAST(teacherId AS NVARCHAR(50)) = @t AND className IS NOT NULL`);
        return r.recordset.map((x) => x.className);
      } catch (e) {
        if (/Invalid object name/i.test(String(e && e.message))) return []; // table not created yet
        throw e;
      }
    },
  };
}

module.exports = { createRepo, settingsRow, sessionRow, checkinRow };
