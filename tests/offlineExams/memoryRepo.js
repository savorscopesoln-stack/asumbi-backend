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
  };
  let ids = { room: 0, copy: 0, event: 0, sub: 1000 };
  const now = () => new Date();
  const pw = (p) => (p.exam_password ? String(p.exam_password).trim().length : 0);
  const withCols = (p) => ({ ...p, password_length: pw(p), question_count: (db.questions[p.id] || []).length });
  const inDay = (p, dayEnd, n) => p.offline_mode && p.status === "approved" && p.available_from && p.available_until && new Date(p.available_from) < dayEnd && new Date(p.available_until) > n;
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
