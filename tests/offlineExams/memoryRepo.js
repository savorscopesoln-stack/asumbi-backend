/* In-memory stand-in for services/offlineExams/repo.js (same function names
   and return shapes) so the service rules can be tested without SQL Server. */
function createMemoryRepo(seed = {}) {
  const db = {
    ca: null,
    papers: seed.papers || [],          // { id, title, subject, class_name, ..., exam_password, offline_mode, status, available_from, available_until, eligible:[sid] }
    questions: seed.questions || {},    // aid -> [{ id, question_text, question_type, marks, options, images:[{id,image_url}] }]
    students: seed.students || [],
    submissions: seed.submissions || [],// { id, assessment_id, student_id, answers }
    downloads: [], rooms: [], copies: [], events: [],
    // Main examinations + their generated timetable (exam_subject_sessions).
    mainExams: seed.mainExams || [],    // { id, name, status }
    sessions: seed.sessions || [],      // { id, main_examination_id, e_assessment_id, subject, start_time, end_time, duration_minutes, status, venue, instructions, class_name }
    // School switch. The tests run with offline exams on unless a test turns it off.
    settings: seed.settings || { enabled: "1" },
  };
  let ids = { room: 0, copy: 0, event: 0, sub: 1000 };
  const now = () => new Date();
  const pw = (p) => (p.exam_password ? String(p.exam_password).trim().length : 0);
  // Same rule as PAPERS_FROM in repo.js: a paper in a main exam takes the timetable's time.
  const sessionOf = (aid) => db.sessions.filter((x) => x.e_assessment_id === aid).sort((a, b) => (a.status === "draft") - (b.status === "draft") || b.id - a.id)[0] || null;
  const withCols = (p) => {
    const ss = sessionOf(p.id);
    const me = ss ? db.mainExams.find((m) => m.id === ss.main_examination_id) : null;
    return {
      ...p, password_length: pw(p), question_count: (db.questions[p.id] || []).length,
      available_from: ss?.start_time ?? p.available_from, available_until: ss?.end_time ?? p.available_until,
      duration_minutes: Number(p.duration_minutes) || ss?.duration_minutes || null,
      session_id: ss?.id || null, main_examination_id: ss?.main_examination_id || null, main_exam_name: me?.name || null,
      main_exam_status: me?.status || null, session_status: ss?.status || null, venue: ss?.venue || null, session_instructions: ss?.instructions || null,
    };
  };
  const inDay = (raw, dayEnd, n) => {
    const p = withCols(raw);
    return p.offline_mode && p.status === "approved" && (!p.session_id || p.session_status !== "draft")
      && p.available_from && p.available_until && new Date(p.available_from) < dayEnd && new Date(p.available_until) > n;
  };
  const subOf = (aid, sid) => db.submissions.find((s) => s.assessment_id === aid && s.student_id === sid);

  const repo = {
    async getCa() { return db.ca; },
    async saveCa(_p, row) { if (!db.ca) db.ca = { id: 1, ...row, created_at: now() }; return db.ca; },

    async listStudentPapers(_p, sid, { dayEnd, now: n }) {
      return db.papers.filter((p) => inDay(p, dayEnd, n) && (p.eligible || []).includes(sid))
        .map((p) => ({ ...withCols(p), already_submitted: subOf(p.id, sid) ? 1 : 0 }));
    },
    async isStudentEligible(_p, aid, sid) { return !!db.papers.find((p) => p.id === aid && (p.eligible || []).includes(sid)); },
    async listRoomPapers(_p, { dayEnd, now: n }) { return db.papers.filter((p) => inDay(p, dayEnd, n)).map(withCols); },
    async listEligibleStudents(_p, aid) {
      const p = db.papers.find((x) => x.id === aid);
      return db.students.filter((s) => (p?.eligible || []).includes(s.id));
    },
    async getPaper(_p, aid) { const p = db.papers.find((x) => x.id === Number(aid)); return p ? withCols(p) : null; },
    async getQuestions(_p, aid) { return JSON.parse(JSON.stringify(db.questions[aid] || [])); },
    async getStudent(_p, sid) { return db.students.find((s) => s.id === sid) || null; },
    async hasSubmission(_p, aid, sid) { return subOf(aid, sid)?.id || null; },
    async recordDownload(_p, d) {
      const row = db.downloads.find((x) => x.assessmentId === d.assessmentId && x.studentId === d.studentId && x.deviceId === d.deviceId);
      if (row) row.at = now(); else db.downloads.push({ ...d, at: now() });
    },
    async listStaffPapers() {
      return db.papers.map((p) => ({
        ...withCols(p),
        downloaded: new Set(db.downloads.filter((d) => d.assessmentId === p.id).map((d) => d.studentId)).size,
        submitted: db.copies.filter((c) => c.assessment_id === p.id && c.status === "submitted").length,
        room_pending: db.copies.filter((c) => c.assessment_id === p.id && c.source === "room" && c.status === "pending").length,
      }));
    },
    async listMainExams() {
      return db.mainExams.filter((m) => m.status !== "archived").map((m) => {
        const ss = db.sessions.filter((x) => x.main_examination_id === m.id);
        return { ...m, session_count: ss.length, paper_count: ss.filter((x) => x.e_assessment_id).length,
          offline_count: ss.filter((x) => db.papers.find((p) => p.id === x.e_assessment_id)?.offline_mode).length,
          first_paper: ss.map((x) => x.start_time).filter(Boolean).sort((a, b) => a - b)[0] || null,
          last_paper: ss.map((x) => x.end_time).filter(Boolean).sort((a, b) => b - a)[0] || null };
      });
    },
    async getMainExam(_p, id) { return db.mainExams.find((m) => m.id === id) || null; },
    async listMainExamSessions(_p, id) {
      return db.sessions.filter((x) => x.main_examination_id === id).map((x) => {
        const p = db.papers.find((y) => y.id === x.e_assessment_id);
        return { session_id: x.id, subject: x.subject, start_time: x.start_time || null, end_time: x.end_time || null, session_duration: x.duration_minutes || null,
          venue: x.venue || null, session_status: x.status, e_assessment_id: x.e_assessment_id || null, session_class: x.class_name || null,
          title: p?.title, status: p?.status, offline_mode: p?.offline_mode ? 1 : 0, require_seb: p?.require_seb ? 1 : 0, music_paper: 0, art_paper: 0,
          password_length: p ? pw(p) : 0, question_count: p ? (db.questions[p.id] || []).length : 0,
          downloaded: p ? new Set(db.downloads.filter((d) => d.assessmentId === p.id).map((d) => d.studentId)).size : 0,
          submitted: p ? db.copies.filter((c) => c.assessment_id === p.id && c.status === "submitted").length : 0 };
      });
    },
    async getSettings() { return { ...db.settings }; },
    async setSetting(_p, k, v) { db.settings[k] = v == null ? null : String(v); },
    async setOfflineMode(_p, aid, on) { const p = db.papers.find((x) => x.id === aid); if (p) p.offline_mode = on ? 1 : 0; },

    async createRoom(_p, { name, tokenHash, createdBy }) {
      const r = { id: ++ids.room, name, token_hash: tokenHash, created_by: createdBy, is_active: true, created_at: now(), last_seen_at: null, address: null, address_at: null, ips: null, cert_issued_at: null };
      db.rooms.push(r); return { ...r };
    },
    async listRooms() { return db.rooms.map((r) => ({ ...r })); },
    async getRoomByTokenHash(_p, h) { const r = db.rooms.find((x) => x.token_hash === h); return r ? { id: r.id, name: r.name, is_active: r.is_active } : null; },
    async getRoom(_p, id) { const r = db.rooms.find((x) => x.id === id); return r ? { ...r } : null; },
    async updateRoom(_p, id, f) {
      const r = db.rooms.find((x) => x.id === id); if (!r) return;
      if ("is_active" in f) r.is_active = !!f.is_active;
      if ("token_hash" in f) r.token_hash = f.token_hash;
      if ("address" in f) { r.address = f.address; r.address_at = now(); }
      if ("ips" in f) r.ips = f.ips;
      if ("name" in f) r.name = f.name;
      if (f.cert_issued) r.cert_issued_at = now();
      if (f.seen) r.last_seen_at = now();
    },

    async getCopy(_p, aid, sid, src) { const c = db.copies.find((x) => x.assessment_id === aid && x.student_id === sid && x.source === src); return c ? { ...c } : null; },
    async upsertCopy(_p, c) {
      let row = db.copies.find((x) => x.assessment_id === c.assessment_id && x.student_id === c.student_id && x.source === c.source);
      const fields = {
        room_id: c.room_id || null, device_id: c.device_id || null, seq: c.seq || 0, answers_json: JSON.stringify(c.answers || {}),
        answered: c.answered || 0, started_at: c.started_at ? new Date(c.started_at) : null, submitted_at: c.submitted_at ? new Date(c.submitted_at) : null,
        is_final: !!c.is_final, stopped: !!c.stopped, extra_minutes: c.extra_minutes || 0, received_at: c.received_at || now(),
      };
      if (!row) { row = { id: ++ids.copy, assessment_id: c.assessment_id, student_id: c.student_id, source: c.source, status: "pending", submission_id: null, note: null, ...fields }; db.copies.push(row); }
      else if (row.status === "pending" && row.seq <= (c.seq || 0)) Object.assign(row, fields);
      return { ...row };
    },
    async setCopyStatus(_p, id, { status, submission_id = null, note = null }) {
      const c = db.copies.find((x) => x.id === id); if (!c) return;
      c.status = status; if (submission_id != null) c.submission_id = submission_id; if (note != null) c.note = note;
    },
    async listCopies(_p, { assessmentId = null, status = null, source = null, receivedBefore = null } = {}) {
      return db.copies.filter((c) => (assessmentId == null || c.assessment_id === assessmentId) && (status == null || c.status === status)
        && (source == null || c.source === source) && (receivedBefore == null || c.received_at < receivedBefore)).map((c) => ({ ...c }));
    },
    async getCopyById(_p, id) { const c = db.copies.find((x) => x.id === Number(id)); return c ? { ...c } : null; },

    async insertEvents(_p, events) {
      let n = 0;
      for (const e of events) {
        if (e.dedupe_key && db.events.some((x) => x.dedupe_key === e.dedupe_key)) continue;
        db.events.push({ id: ++ids.event, ...e, received_at: now() }); n++;
      }
      return n;
    },
    async listEvents(_p, { limit = 300 } = {}) { return db.events.slice(-limit).reverse(); },
    async listDownloads(_p, aid) { return db.downloads.filter((d) => d.assessmentId === aid); },
  };

  // Stand-in for utils/examAttempts.persistAttempt (same return shape).
  const persist = async (assessmentId, studentId, answers) => {
    const existing = subOf(assessmentId, studentId);
    if (existing) return { ok: false, reason: "duplicate", submissionId: existing.id };
    const row = { id: ++ids.sub, assessment_id: assessmentId, student_id: studentId, answers };
    db.submissions.push(row);
    return { ok: true, submissionId: row.id };
  };

  return { repo, persist, db };
}

module.exports = { createMemoryRepo };
