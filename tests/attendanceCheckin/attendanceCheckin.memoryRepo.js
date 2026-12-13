/**
 * In-memory stand-in for services/attendanceCheckin/repo.js — same interface, used by the tests.
 */
function createMemoryRepo({ students = [], classTeachers = {} } = {}) {
  const db = {
    settings: {
      school_name: "", school_lat: null, school_lng: null, radius_m: 200, max_accuracy_m: 250, require_location: true, location_check: false,
      qr_rotate_seconds: 20, photo_retention_days: 7, default_late_minutes: 15, updated_by: null, updated_at: null,
    },
    students: students.map((s) => ({ photoUrl: null, status: "active", ...s })),
    sessions: [], checkins: [], cards: [], seq: { s: 0, c: 0, k: 0 },
    clock: () => Date.now(),
  };
  const clone = (o) => (o ? JSON.parse(JSON.stringify(o)) : o);
  const norm = (c) => String(c || "").trim().toUpperCase();

  return {
    db,
    async getSettings() { return clone(db.settings); },
    async saveSettings(s, by) { Object.assign(db.settings, s, { updated_by: by, updated_at: new Date().toISOString() }); },

    async getStudent(id) { return clone(db.students.find((s) => s.id === Number(id))) || null; },
    async listClasses() { return [...new Set(db.students.filter((s) => s.status !== "graduated").map((s) => s.studentClass))].sort(); },
    async studentsInClasses(classes) {
      const all = classes.includes("*");
      return clone(db.students.filter((s) => s.status !== "graduated" && (all || classes.map(norm).includes(norm(s.studentClass)))));
    },
    async searchStudents({ search = "" } = {}) {
      const q = search.toLowerCase();
      return clone(db.students.filter((s) => !q || s.name.toLowerCase().includes(q) || s.admissionNo.toLowerCase().includes(q)))
        .map((s) => ({ ...s, cardCount: db.cards.filter((c) => c.student_id === s.id && c.active).length }));
    },

    async createSession(s) {
      const id = ++db.seq.s;
      db.sessions.push({ ...clone(s), id, closed_at: null, closed_by: null, created_at: new Date().toISOString() });
      return id;
    },
    async getSession(id) { return clone(db.sessions.find((s) => s.id === Number(id))) || null; },
    async listSessions({ from, to }) {
      return clone(db.sessions.filter((s) => s.session_date >= from && s.session_date <= to)).map((s) => ({
        ...s,
        counts: {
          present: db.checkins.filter((c) => c.session_id === s.id && c.status === "present").length,
          late: db.checkins.filter((c) => c.session_id === s.id && c.status === "late").length,
          excused: db.checkins.filter((c) => c.session_id === s.id && c.status === "excused").length,
          flagged: db.checkins.filter((c) => c.session_id === s.id && c.flag).length,
        },
      }));
    },
    async deleteSession(id) {
      const photos = db.checkins.filter((c) => c.session_id === Number(id) && c.photo_path).map((c) => c.photo_path);
      db.checkins = db.checkins.filter((c) => c.session_id !== Number(id));
      db.sessions = db.sessions.filter((s) => s.id !== Number(id));
      return photos;
    },
    async updateSessionWindow(id, { closes_at, closed_at, closed_by }) {
      const s = db.sessions.find((x) => x.id === id);
      if (closes_at) s.closes_at = closes_at;
      s.closed_at = closed_at || null;
      s.closed_by = closed_by || null;
    },

    async getCheckin(sessionId, studentId) { return clone(db.checkins.find((c) => c.session_id === sessionId && c.student_id === studentId)) || null; },
    async getCheckinById(id) { return clone(db.checkins.find((c) => c.id === id)) || null; },
    async insertCheckin(c) {
      if (db.checkins.some((x) => x.session_id === c.session_id && x.student_id === c.student_id)) throw Object.assign(new Error("duplicate"), { duplicate: true });
      const row = {
        id: ++db.seq.c, checked_at: new Date(db.clock()).toISOString(), photo_deleted_at: null, had_photo: !!c.photo_path,
        lat: null, lng: null, accuracy_m: null, distance_m: null, device_id: null, card_uid: null, flag: null, note: null, recorded_by: null, photo_path: null,
        ...clone(c),
      };
      row.had_photo = !!row.photo_path;
      db.checkins.push(row);
      return clone(row);
    },
    async updateCheckin(id, f) {
      const c = db.checkins.find((x) => x.id === id);
      Object.assign(c, { status: f.status, method: f.method, note: f.note || null, recorded_by: f.recorded_by || null, flag: f.flag || null });
      return clone(c);
    },
    async deleteCheckin(id) { db.checkins = db.checkins.filter((c) => c.id !== id); },
    async checkinsForSessions(ids) { return clone(db.checkins.filter((c) => ids.includes(c.session_id))); },
    async deviceUsedByOther(sessionId, deviceId, studentId) {
      if (!deviceId) return null;
      const c = db.checkins.find((x) => x.session_id === sessionId && x.device_id === deviceId && x.student_id !== studentId);
      if (!c) return null;
      const st = db.students.find((s) => s.id === c.student_id);
      return { studentId: c.student_id, name: st && st.name };
    },
    async studentHistory(studentId) {
      return db.checkins.filter((c) => c.student_id === studentId).map((c) => {
        const s = db.sessions.find((x) => x.id === c.session_id);
        return { id: c.id, status: c.status, method: c.method, checked_at: c.checked_at, flag: c.flag, session: { id: s.id, title: s.title, period: s.period, session_date: s.session_date } };
      });
    },

    async findCardByUids(uids) {
      const c = db.cards.filter((x) => uids.includes(x.uid)).sort((a, b) => Number(b.active) - Number(a.active))[0];
      return clone(c) || null;
    },
    async listCards() { return clone(db.cards); },
    async createCard({ uid, student_id, label, created_by }) {
      if (db.cards.some((c) => c.uid === uid)) throw Object.assign(new Error("duplicate"), { duplicate: true });
      const id = ++db.seq.k;
      db.cards.push({ id, uid, student_id, label, created_by, active: true, last_seen_at: null });
      return id;
    },
    async getCard(id) { return clone(db.cards.find((c) => c.id === id)) || null; },
    async setCardActive(id, a) { db.cards.find((c) => c.id === id).active = !!a; },
    async deleteCard(id) { db.cards = db.cards.filter((c) => c.id !== id); },
    async touchCard(id) { db.cards.find((c) => c.id === id).last_seen_at = new Date().toISOString(); },

    async expiredPhotos(days, limit) {
      const cutoff = db.clock() - days * 86400000;
      return db.checkins.filter((c) => c.photo_path && Date.parse(c.checked_at) < cutoff).slice(0, limit).map((c) => ({ id: c.id, photo_path: c.photo_path }));
    },
    async markPhotoDeleted(id) {
      const c = db.checkins.find((x) => x.id === id);
      c.photo_path = null;
      c.photo_deleted_at = new Date(db.clock()).toISOString();
    },
    async classTeacherClasses(teacherId) { return classTeachers[teacherId] || []; },
  };
}

/** In-memory replacement for the photo folder. */
function createMemoryFiles() {
  const files = new Map();
  return {
    files,
    async write(rel, buf) { files.set(rel, Buffer.from(buf)); },
    async read(rel) { return files.get(rel) || null; },
    async remove(rel) { files.delete(rel); return true; },
  };
}

module.exports = { createMemoryRepo, createMemoryFiles };
