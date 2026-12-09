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
    // Exam rooms (groups of students) + their invigilators.
    teachers: seed.teachers || [],      // { id, name, username }
    users: seed.users || [],            // { id, name, username, role, isMaster }
    groups: [], groupInvigilators: [], groupStudents: [],
    // update 48: blocks + the invigilation plan per scope
    blocks: [], plans: {},
    // Main examinations + their generated timetable (exam_subject_sessions).
    mainExams: seed.mainExams || [],    // { id, name, status }
    sessions: seed.sessions || [],      // { id, main_examination_id, e_assessment_id, subject, start_time, end_time, duration_minutes, status, venue, instructions, class_name }
    // School switch. The tests run with offline exams on unless a test turns it off.
    settings: seed.settings || { enabled: "1" },
  };
  let ids = { room: 0, copy: 0, event: 0, sub: 1000, group: 0, block: 0 };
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
    return p.offline_mode && (p.status === "approved" || p.active_status === "Active") && (!p.session_id || p.session_status !== "draft")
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
        return { session_id: x.id, subject: x.subject, exam_date: x.exam_date || null, start_time: x.start_time || null, end_time: x.end_time || null, session_duration: x.duration_minutes || null,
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
    async listEvents(_p, { assessmentId = null, limit = 300 } = {}) {
      return db.events.filter((e) => assessmentId == null || e.assessment_id === assessmentId).slice(-limit).reverse();
    },
    async listDownloads(_p, aid) { return db.downloads.filter((d) => d.assessmentId === aid); },

    /* exam rooms */
    async listGroups() { return db.groups.map(groupOut); },
    async getGroup(_p, id) { const g = db.groups.find((x) => x.id === Number(id)); return g ? groupOut(g) : null; },
    async createGroup(_p, { name, main_examination_id = null, notes = null, createdBy = null, seats = null, block_id = null }) {
      const g = { id: ++ids.group, name, main_examination_id: main_examination_id || null, notes, is_active: true, created_by: createdBy, created_at: now(), seats: seats || null, block_id: block_id || null };
      db.groups.push(g); return groupOut(g);
    },
    async updateGroup(_p, id, f) { const g = db.groups.find((x) => x.id === id); if (g) Object.assign(g, f); },
    async deleteGroup(_p, id) {
      db.groups = db.groups.filter((g) => g.id !== id);
      db.groupStudents = db.groupStudents.filter((x) => x.group_id !== id);
      db.groupInvigilators = db.groupInvigilators.filter((x) => x.group_id !== id);
    },
    async listGroupInvigilators(_p, gid = null) {
      return db.groupInvigilators.filter((x) => gid == null || x.group_id === gid).map((x) => {
        const who = x.user_kind === "teacher" ? db.teachers.find((t) => t.id === x.user_id) : db.users.find((u) => u.id === x.user_id);
        return { ...x, name: who?.name || null, username: who?.username || null, role: x.user_kind === "teacher" ? "teacher" : who?.role || null };
      });
    },
    async setGroupInvigilators(_p, gid, list) {
      db.groupInvigilators = db.groupInvigilators.filter((x) => x.group_id !== gid);
      for (const p of list) db.groupInvigilators.push({ group_id: gid, user_kind: p.kind, user_id: p.id });
    },
    async listGroupsForInvigilator(_p, { kind, id }) {
      return db.groups.filter((g) => g.is_active && db.groupInvigilators.some((x) => x.group_id === g.id && x.user_kind === kind && x.user_id === id)).map(groupOut);
    },
    async isGroupInvigilator(_p, gid, { kind, id }) { return db.groupInvigilators.some((x) => x.group_id === gid && x.user_kind === kind && x.user_id === id); },
    async listGroupStudents(_p, gid) {
      return db.groupStudents.filter((x) => x.group_id === gid).map((x) => ({ ...db.students.find((s) => s.id === x.student_id), added_at: x.added_at, seat_no: x.seat_no ?? null }))
        .filter((s) => s.id).sort((a, b) => (a.seat_no ?? 1e9) - (b.seat_no ?? 1e9));
    },
    async addGroupStudents(_p, gid, sids, { scopeExamId = null } = {}) {
      let added = 0, moved = 0;
      for (const sid of sids) {
        const before = db.groupStudents.length;
        db.groupStudents = db.groupStudents.filter((x) => {
          if (x.student_id !== sid || x.group_id === gid) return true;
          const g = db.groups.find((y) => y.id === x.group_id);
          return !(g && g.is_active && (g.main_examination_id || null) === (scopeExamId || null));
        });
        if (db.groupStudents.length < before) moved++;
        if (!db.groupStudents.some((x) => x.group_id === gid && x.student_id === sid) && db.students.some((s) => s.id === sid)) {
          db.groupStudents.push({ group_id: gid, student_id: sid, added_at: now() }); added++;
        }
      }
      return { added, moved };
    },
    async removeGroupStudents(_p, gid, sids) {
      const before = db.groupStudents.length;
      db.groupStudents = db.groupStudents.filter((x) => !(x.group_id === gid && sids.includes(x.student_id)));
      return before - db.groupStudents.length;
    },
    async listStudentGroups(_p, sid) {
      return db.groups.filter((g) => g.is_active && db.groupStudents.some((x) => x.group_id === g.id && x.student_id === sid)).map((g) => ({ id: g.id, name: g.name, main_examination_id: g.main_examination_id }));
    },
    async listInvigilatorCandidates() {
      return [
        ...db.teachers.map((t) => ({ kind: "teacher", id: t.id, name: t.name, username: t.username, role: "teacher" })),
        ...db.users.filter((u) => !u.isMaster && ["admin", "sub_admin", "sub_admin_2", "module_admin", "staff"].includes(String(u.role || "").toLowerCase()))
          .map((u) => ({ kind: "staff", id: u.id, name: u.name, username: u.username, role: u.role })),
      ];
    },
    async searchStudents(_p, { className = null, q = null } = {}) {
      const ql = q ? String(q).toLowerCase() : null;
      return db.students.filter((s) => (!className || s.studentClass === className)
        && (!ql || [s.name, s.admissionNo, s.username].some((v) => String(v || "").toLowerCase().includes(ql))));
    },
    async listStudentClasses() { return [...new Set(db.students.map((s) => s.studentClass).filter(Boolean))].sort(); },
    /* update 48 */
    async listBlocks() { return db.blocks.slice().sort((a, b) => a.sort_order - b.sort_order || a.id - b.id).map((b) => ({ ...b })); },
    async getBlock(_p, id) { const b = db.blocks.find((x) => x.id === Number(id)); return b ? { ...b } : null; },
    async createBlock(_p, { name, main_examination_id = null, sort_order = 0 }) {
      const b = { id: ++ids.block, name, main_examination_id: main_examination_id || null, sort_order, sup_kind: null, sup_id: null, created_at: now() };
      db.blocks.push(b); return { ...b };
    },
    async updateBlock(_p, id, f) {
      const b = db.blocks.find((x) => x.id === id); if (!b) return;
      if ("name" in f) b.name = f.name;
      if ("sort_order" in f) b.sort_order = f.sort_order;
      if ("supervisor" in f) { b.sup_kind = f.supervisor ? f.supervisor.kind : null; b.sup_id = f.supervisor ? f.supervisor.id : null; }
    },
    async deleteBlock(_p, id) { for (const g of db.groups) if (g.block_id === id) g.block_id = null; db.blocks = db.blocks.filter((b) => b.id !== id); },
    async listRoomsStudents(_p, gids) {
      return db.groupStudents.filter((x) => gids.includes(x.group_id)).map((x) => {
        const st = db.students.find((s) => s.id === x.student_id) || {};
        return { group_id: x.group_id, seat_no: x.seat_no ?? null, id: st.id, name: st.name, username: st.username, admissionNo: st.admissionNo, assessmentNumber: st.assessmentNumber || null, studentClass: st.studentClass };
      }).filter((x) => x.id);
    },
    async listStudentsByIds(_p, ids2) { return db.students.filter((s) => ids2.includes(s.id)); },
    async listStudentsInClasses(_p, classes) { return db.students.filter((s) => classes.includes(s.studentClass) && (!s.status || s.status === "active")); },
    async applySeats(_p, gids, placements, { mode = "fill" } = {}) {
      if (mode === "keep") {
        for (const x of db.groupStudents) if (gids.includes(x.group_id)) x.seat_no = null;
        for (const p of placements) { const x = db.groupStudents.find((y) => y.group_id === p.room_id && y.student_id === p.student_id); if (x) x.seat_no = p.seat; }
        return;
      }
      db.groupStudents = db.groupStudents.filter((x) => !gids.includes(x.group_id));
      for (const p of placements) if (db.students.some((s) => s.id === p.student_id)) db.groupStudents.push({ group_id: p.room_id, student_id: p.student_id, seat_no: p.seat, added_at: now() });
    },
    async getPlan(_p, k) { const r = db.plans[k]; return r ? JSON.parse(JSON.stringify(r)) : null; },
    async listPlans() { return Object.entries(db.plans).filter(([, v]) => v.schedule).map(([k, v]) => ({ scope_key: k, schedule: JSON.parse(JSON.stringify(v.schedule)) })); },
    async savePlan(_p, k, f) {
      const r = db.plans[k] || (db.plans[k] = { scope_key: k, settings: null, schedule: null, generated_at: null });
      if ("settings" in f) r.settings = JSON.parse(JSON.stringify(f.settings || {}));
      if ("schedule" in f) { r.schedule = f.schedule ? JSON.parse(JSON.stringify(f.schedule)) : null; r.generated_at = f.schedule ? now() : null; }
      r.updated_at = now();
      return JSON.parse(JSON.stringify(r));
    },
    async listSubmissions(_p, aid) { return db.submissions.filter((x) => x.assessment_id === aid).map((x) => ({ id: x.id, student_id: x.student_id, submitted_at: x.submitted_at || null })); },
  };
  function groupOut(g) {
    const me = g.main_examination_id ? db.mainExams.find((m) => m.id === g.main_examination_id) : null;
    return { ...g, main_exam_name: me?.name || null,
      student_count: db.groupStudents.filter((x) => x.group_id === g.id).length,
      invigilator_count: db.groupInvigilators.filter((x) => x.group_id === g.id).length };
  }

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
