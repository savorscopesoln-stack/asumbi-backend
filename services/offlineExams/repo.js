/* =========================================================================
   OFFLINE EXAMS - database access (SQL Server, mssql)
   Every function takes the tenant's pool first. tests/offlineExams/
   memoryRepo.js implements the same functions in memory for the tests.
========================================================================= */
const sql = require("mssql");

/* Who may sit a paper: the same four ways as online (identify / e-assessment list):
   paper open to everyone (no class, no year), the student's class, year of study,
   or named on the paper's access list. */
const ELIGIBLE_STUDENT_SQL = `
  ((ea.class_id IS NULL AND ea.year_of_study IS NULL)
     OR st.studentClass IN (SELECT c.name FROM Classes c WHERE c.id = ea.class_id)
     OR (ea.year_of_study IS NOT NULL AND st.yearOfStudy = ea.year_of_study)
     OR EXISTS (SELECT 1 FROM e_assessment_allowed_students al0
                WHERE al0.e_assessment_id = ea.id AND al0.student_id = st.id))
  AND (st.status IS NULL OR LTRIM(RTRIM(st.status)) = '' OR LOWER(st.status) = 'active')
  AND (ISNULL(ea.restrict_students, 0) = 0
       OR EXISTS (SELECT 1 FROM e_assessment_allowed_students al
                  WHERE al.e_assessment_id = ea.id AND al.student_id = st.id))
  AND NOT EXISTS (SELECT 1 FROM e_assessment_blocked_students dz WHERE dz.student_id = st.id)`;

/* A paper is either a single e-assessment (its own open/close time) or a paper in a
   Main Examination, where the generated timetable (exam_subject_sessions) owns the
   date and time - exactly like the main-exam scheduler and examAccess.js do online.
   PAPERS_FROM gives every paper one effective window:
     win_from / win_until  timetable start/end when the paper is in a main exam, else available_from/until
     win_duration          the paper's own duration, else the timetable's
   Nothing in the existing tables is changed; this only reads them. */
const PAPERS_FROM = `(
  SELECT e.*,
    COALESCE(mx.start_time, e.available_from) AS win_from,
    COALESCE(mx.end_time, e.available_until) AS win_until,
    COALESCE(NULLIF(e.duration_minutes, 0), mx.session_duration) AS win_duration,
    mx.session_id, mx.main_examination_id, mx.main_exam_name, mx.main_exam_status, mx.session_status,
    mx.session_subject, mx.venue, mx.session_instructions
  FROM e_assessments e
  OUTER APPLY (
    SELECT TOP 1 ess.id AS session_id, ess.main_examination_id, ess.start_time, ess.end_time,
           ess.duration_minutes AS session_duration, ess.status AS session_status, ess.subject AS session_subject,
           ess.venue, ess.instructions AS session_instructions, me.name AS main_exam_name, me.status AS main_exam_status
    FROM exam_subject_sessions ess
    LEFT JOIN main_examinations me ON me.id = ess.main_examination_id
    WHERE ess.e_assessment_id = e.id
    ORDER BY CASE WHEN ess.status = 'draft' THEN 1 ELSE 0 END, ess.id DESC
  ) mx
) ea`;

/* Students only see a main-exam paper once its timetable is published (same as online). */
const TIMETABLE_PUBLISHED = `(ea.session_id IS NULL OR ea.session_status <> 'draft')`;

const PAPER_COLUMNS = `
  ea.id, ea.title, ea.subject, ea.class_id, ea.year_of_study, ea.win_duration AS duration_minutes, ea.total_marks,
  ea.win_from AS available_from, ea.win_until AS available_until, ea.status, ea.active_status,
  ea.session_id, ea.main_examination_id, ea.main_exam_name, ea.main_exam_status, ea.session_status, ea.venue,
  ISNULL(ea.offline_mode, 0) AS offline_mode, ISNULL(ea.require_seb, 0) AS require_seb,
  ISNULL(ea.music_paper, 0) AS music_paper, ISNULL(ea.art_paper, 0) AS art_paper,
  CASE WHEN ea.exam_password IS NULL OR LTRIM(RTRIM(ea.exam_password)) = '' THEN 0 ELSE LEN(LTRIM(RTRIM(ea.exam_password))) END AS password_length,
  (SELECT COUNT(*) FROM e_assessment_questions q WHERE q.e_assessment_id = ea.id) AS question_count,
  (SELECT TOP 1 c.name FROM Classes c WHERE c.id = ea.class_id) AS class_name`;

/* ---------------- certificate authority ---------------- */
async function getCa(pool) {
  const r = await pool.request().query(`SELECT TOP 1 id, cert_pem, key_sealed, created_at FROM offline_exam_ca ORDER BY id`);
  return r.recordset[0] || null;
}
async function saveCa(pool, { cert_pem, key_sealed }) {
  await pool.request()
    .input("cert", sql.NVarChar(sql.MAX), cert_pem)
    .input("key", sql.NVarChar(sql.MAX), key_sealed)
    .query(`IF NOT EXISTS (SELECT 1 FROM offline_exam_ca) INSERT INTO offline_exam_ca (cert_pem, key_sealed) VALUES (@cert, @key)`);
  return getCa(pool);
}

/* ---------------- papers ---------------- */
async function listStudentPapers(pool, studentId, { dayEnd, now }) {
  const r = await pool.request()
    .input("sid", sql.Int, studentId)
    .input("dayEnd", sql.DateTime, dayEnd)
    .input("now", sql.DateTime, now)
    .query(`
      SELECT ${PAPER_COLUMNS},
        CASE WHEN EXISTS (SELECT 1 FROM e_assessment_submissions s WHERE s.e_assessment_id = ea.id AND s.student_id = st.id) THEN 1 ELSE 0 END AS already_submitted
      FROM ${PAPERS_FROM}
      INNER JOIN Students st ON st.id = @sid
      WHERE ISNULL(ea.offline_mode, 0) = 1 AND (ea.status = 'approved' OR ea.active_status = 'Active') AND ${TIMETABLE_PUBLISHED}
        AND ea.win_from IS NOT NULL AND ea.win_until IS NOT NULL
        AND ea.win_from < @dayEnd AND ea.win_until > @now
        AND ${ELIGIBLE_STUDENT_SQL}
      ORDER BY ea.win_from, ea.id`);
  return r.recordset;
}

async function isStudentEligible(pool, assessmentId, studentId) {
  const r = await pool.request()
    .input("aid", sql.Int, assessmentId)
    .input("sid", sql.Int, studentId)
    .query(`SELECT 1 AS ok FROM e_assessments ea INNER JOIN Students st ON st.id = @sid WHERE ea.id = @aid AND ${ELIGIBLE_STUDENT_SQL}`);
  return r.recordset.length > 0;
}

async function listRoomPapers(pool, { dayEnd, now }) {
  const r = await pool.request()
    .input("dayEnd", sql.DateTime, dayEnd)
    .input("now", sql.DateTime, now)
    .query(`
      SELECT ${PAPER_COLUMNS} FROM ${PAPERS_FROM}
      WHERE ISNULL(ea.offline_mode, 0) = 1 AND (ea.status = 'approved' OR ea.active_status = 'Active') AND ${TIMETABLE_PUBLISHED}
        AND ea.win_from IS NOT NULL AND ea.win_until IS NOT NULL
        AND ea.win_from < @dayEnd AND ea.win_until > @now
      ORDER BY ea.win_from, ea.id`);
  return r.recordset;
}

async function listEligibleStudents(pool, assessmentId) {
  const r = await pool.request().input("aid", sql.Int, assessmentId).query(`
    SELECT st.id, st.name, st.username, st.admissionNo, st.studentClass
    FROM e_assessments ea INNER JOIN Students st ON ${ELIGIBLE_STUDENT_SQL}
    WHERE ea.id = @aid ORDER BY st.name`);
  return r.recordset;
}

async function getPaper(pool, assessmentId) {
  const r = await pool.request().input("aid", sql.Int, assessmentId).query(`
    SELECT ${PAPER_COLUMNS}, ea.instructions, ea.session_instructions, ea.exam_password, ea.cover_page_url,
           ea.auto_capitalize, ea.auto_fullstop
    FROM ${PAPERS_FROM} WHERE ea.id = @aid`);
  return r.recordset[0] || null;
}

async function getQuestions(pool, assessmentId) {
  const q = await pool.request().input("aid", sql.Int, assessmentId).query(`
    SELECT id, question_text, question_type, marks FROM e_assessment_questions
    WHERE e_assessment_id = @aid ORDER BY id`);
  const ids = q.recordset.map((r) => r.id);
  let options = [];
  let images = [];
  if (ids.length) {
    const o = await pool.request().input("aid", sql.Int, assessmentId).query(`
      SELECT o.question_id, o.option_label, o.option_text FROM e_assessment_options o
      INNER JOIN e_assessment_questions q ON q.id = o.question_id
      WHERE q.e_assessment_id = @aid ORDER BY o.question_id, o.option_label`);
    options = o.recordset;
    const i = await pool.request().input("aid", sql.Int, assessmentId).query(`
      SELECT qi.question_id, qi.id, qi.image_url FROM e_assessment_question_images qi
      INNER JOIN e_assessment_questions q ON q.id = qi.question_id
      WHERE q.e_assessment_id = @aid ORDER BY qi.question_id, qi.sort_order, qi.id`);
    images = i.recordset;
  }
  return q.recordset.map((row) => ({
    id: row.id,
    question_text: row.question_text,
    question_type: row.question_type || "mcq",
    marks: row.marks,
    options: options.filter((o) => o.question_id === row.id).map((o) => ({ option_label: o.option_label, option_text: o.option_text })),
    images: images.filter((im) => im.question_id === row.id).map((im) => ({ id: im.id, image_url: im.image_url })),
  }));
}

async function getStudent(pool, studentId) {
  const r = await pool.request().input("sid", sql.Int, studentId)
    .query(`SELECT id, name, username, admissionNo, studentClass FROM Students WHERE id = @sid`);
  return r.recordset[0] || null;
}

async function hasSubmission(pool, assessmentId, studentId) {
  const r = await pool.request().input("aid", sql.Int, assessmentId).input("sid", sql.Int, studentId)
    .query(`SELECT TOP 1 id FROM e_assessment_submissions WHERE e_assessment_id = @aid AND student_id = @sid`);
  return r.recordset[0]?.id || null;
}

async function recordDownload(pool, { assessmentId, studentId, deviceId, platform }) {
  await pool.request()
    .input("aid", sql.Int, assessmentId).input("sid", sql.Int, studentId)
    .input("dev", sql.NVarChar(100), String(deviceId || "unknown").slice(0, 100))
    .input("plat", sql.NVarChar(120), platform ? String(platform).slice(0, 120) : null)
    .query(`
      UPDATE offline_exam_downloads SET downloaded_at = SYSUTCDATETIME(), platform = ISNULL(@plat, platform)
      WHERE assessment_id = @aid AND student_id = @sid AND device_id = @dev;
      IF @@ROWCOUNT = 0
        INSERT INTO offline_exam_downloads (assessment_id, student_id, device_id, platform) VALUES (@aid, @sid, @dev, @plat);`);
}

/* ---------------- staff: papers + switch ---------------- */
async function listStaffPapers(pool, { from, to }) {
  const r = await pool.request()
    .input("from", sql.DateTime, from).input("to", sql.DateTime, to)
    .query(`
      SELECT ${PAPER_COLUMNS},
        (SELECT COUNT(DISTINCT d.student_id) FROM offline_exam_downloads d WHERE d.assessment_id = ea.id) AS downloaded,
        (SELECT COUNT(*) FROM offline_exam_copies c WHERE c.assessment_id = ea.id AND c.status = 'submitted') AS submitted,
        (SELECT COUNT(*) FROM offline_exam_copies c WHERE c.assessment_id = ea.id AND c.source = 'room' AND c.status = 'pending') AS room_pending
      FROM ${PAPERS_FROM}
      WHERE (ISNULL(ea.offline_mode, 0) = 1 AND (ea.win_from IS NULL OR ea.win_until >= @from))
         OR (ea.win_from IS NOT NULL AND ea.win_from >= @from AND ea.win_from < @to)
      ORDER BY CASE WHEN ea.win_from IS NULL THEN 1 ELSE 0 END, ea.win_from DESC, ea.id DESC`);
  return r.recordset;
}

async function setOfflineMode(pool, assessmentId, enabled) {
  await pool.request().input("aid", sql.Int, assessmentId).input("on", sql.Bit, enabled ? 1 : 0)
    .query(`UPDATE e_assessments SET offline_mode = @on WHERE id = @aid`);
}

/* ---------------- main examinations (generated timetable) ---------------- */
async function listMainExams(pool) {
  const r = await pool.request().query(`
    SELECT me.id, me.name, me.status, me.term, me.academic_year, me.start_date, me.end_date,
      (SELECT COUNT(*) FROM exam_subject_sessions s WHERE s.main_examination_id = me.id) AS session_count,
      (SELECT COUNT(*) FROM exam_subject_sessions s WHERE s.main_examination_id = me.id AND s.e_assessment_id IS NOT NULL) AS paper_count,
      (SELECT COUNT(*) FROM exam_subject_sessions s INNER JOIN e_assessments e ON e.id = s.e_assessment_id
        WHERE s.main_examination_id = me.id AND ISNULL(e.offline_mode, 0) = 1) AS offline_count,
      (SELECT MIN(s.start_time) FROM exam_subject_sessions s WHERE s.main_examination_id = me.id) AS first_paper,
      (SELECT MAX(s.end_time) FROM exam_subject_sessions s WHERE s.main_examination_id = me.id) AS last_paper
    FROM main_examinations me
    WHERE ISNULL(me.status, '') <> 'archived'
    ORDER BY CASE WHEN me.status = 'published' THEN 0 ELSE 1 END, me.id DESC`);
  return r.recordset;
}

async function getMainExam(pool, mainExamId) {
  const r = await pool.request().input("id", sql.Int, mainExamId)
    .query(`SELECT id, name, status, term, academic_year, start_date, end_date FROM main_examinations WHERE id = @id`);
  return r.recordset[0] || null;
}

/* The generated timetable with each attached paper's offline facts. */
async function listMainExamSessions(pool, mainExamId) {
  const r = await pool.request().input("id", sql.Int, mainExamId).query(`
    SELECT s.id AS session_id, s.subject, s.exam_date, s.start_time, s.end_time, s.duration_minutes AS session_duration,
           s.venue, s.status AS session_status, s.e_assessment_id,
           (SELECT TOP 1 c.name FROM Classes c WHERE c.id = s.class_id) AS session_class,
           e.title, e.status, ISNULL(e.offline_mode, 0) AS offline_mode, ISNULL(e.require_seb, 0) AS require_seb,
           ISNULL(e.music_paper, 0) AS music_paper, ISNULL(e.art_paper, 0) AS art_paper,
           CASE WHEN e.exam_password IS NULL OR LTRIM(RTRIM(e.exam_password)) = '' THEN 0 ELSE LEN(LTRIM(RTRIM(e.exam_password))) END AS password_length,
           (SELECT COUNT(*) FROM e_assessment_questions q WHERE q.e_assessment_id = e.id) AS question_count,
           (SELECT COUNT(DISTINCT d.student_id) FROM offline_exam_downloads d WHERE d.assessment_id = e.id) AS downloaded,
           (SELECT COUNT(*) FROM offline_exam_copies c WHERE c.assessment_id = e.id AND c.status = 'submitted') AS submitted
    FROM exam_subject_sessions s
    LEFT JOIN e_assessments e ON e.id = s.e_assessment_id
    WHERE s.main_examination_id = @id
    ORDER BY CASE WHEN s.start_time IS NULL THEN 1 ELSE 0 END, s.start_time, s.id`);
  return r.recordset;
}

/* ---------------- school setting: offline exams on/off ---------------- */
async function getSettings(pool) {
  const r = await pool.request().query(`SELECT k, v, updated_at FROM offline_exam_settings`);
  const out = {};
  for (const row of r.recordset) out[row.k] = row.v;
  return out;
}
async function setSetting(pool, key, value, userId) {
  await pool.request()
    .input("k", sql.NVarChar(60), key).input("v", sql.NVarChar(400), value == null ? null : String(value))
    .input("by", sql.Int, userId || null)
    .query(`
      UPDATE offline_exam_settings SET v = @v, updated_at = SYSUTCDATETIME(), updated_by = @by WHERE k = @k;
      IF @@ROWCOUNT = 0 INSERT INTO offline_exam_settings (k, v, updated_by) VALUES (@k, @v, @by);`);
}

/* ---------------- rooms (invigilator laptops) ---------------- */
async function createRoom(pool, { name, tokenHash, createdBy }) {
  const r = await pool.request()
    .input("name", sql.NVarChar(120), name).input("hash", sql.NVarChar(128), tokenHash)
    .input("by", sql.Int, createdBy || null)
    .query(`INSERT INTO offline_exam_rooms (name, token_hash, created_by) OUTPUT INSERTED.* VALUES (@name, @hash, @by)`);
  return r.recordset[0];
}
async function listRooms(pool) {
  const r = await pool.request().query(`SELECT id, name, is_active, created_at, last_seen_at, address, address_at, ips, cert_issued_at FROM offline_exam_rooms ORDER BY is_active DESC, name`);
  return r.recordset;
}
async function getRoomByTokenHash(pool, tokenHash) {
  const r = await pool.request().input("hash", sql.NVarChar(128), tokenHash)
    .query(`SELECT id, name, is_active FROM offline_exam_rooms WHERE token_hash = @hash`);
  return r.recordset[0] || null;
}
async function getRoom(pool, id) {
  const r = await pool.request().input("id", sql.Int, id).query(`SELECT * FROM offline_exam_rooms WHERE id = @id`);
  return r.recordset[0] || null;
}
async function updateRoom(pool, id, fields) {
  const sets = [];
  const req = pool.request().input("id", sql.Int, id);
  if ("is_active" in fields) { sets.push("is_active = @active"); req.input("active", sql.Bit, fields.is_active ? 1 : 0); }
  if ("token_hash" in fields) { sets.push("token_hash = @hash"); req.input("hash", sql.NVarChar(128), fields.token_hash); }
  if ("address" in fields) { sets.push("address = @address, address_at = SYSUTCDATETIME()"); req.input("address", sql.NVarChar(200), fields.address); }
  if ("ips" in fields) { sets.push("ips = @ips"); req.input("ips", sql.NVarChar(400), fields.ips); }
  if (fields.cert_issued) sets.push("cert_issued_at = SYSUTCDATETIME()");
  if (fields.seen) sets.push("last_seen_at = SYSUTCDATETIME()");
  if ("name" in fields) { sets.push("name = @name"); req.input("name", sql.NVarChar(120), fields.name); }
  if (!sets.length) return;
  await req.query(`UPDATE offline_exam_rooms SET ${sets.join(", ")} WHERE id = @id`);
}

/* update 86: delete an exam room (invigilator laptop). Uploaded copies and events keep their data; only the room link is cleared. */
async function deleteRoom(pool, id) {
  await pool.request().input("id", sql.Int, id).query(`
    UPDATE offline_exam_copies SET room_id = NULL WHERE room_id = @id;
    UPDATE offline_exam_events SET room_id = NULL WHERE room_id = @id;
    DELETE FROM offline_exam_rooms WHERE id = @id;`);
}

/* ---------------- uploaded copies ---------------- */
async function getCopy(pool, assessmentId, studentId, source) {
  const r = await pool.request().input("aid", sql.Int, assessmentId).input("sid", sql.Int, studentId)
    .input("src", sql.NVarChar(10), source)
    .query(`SELECT * FROM offline_exam_copies WHERE assessment_id = @aid AND student_id = @sid AND source = @src`);
  return r.recordset[0] || null;
}

async function upsertCopy(pool, c) {
  const req = pool.request()
    .input("aid", sql.Int, c.assessment_id).input("sid", sql.Int, c.student_id)
    .input("src", sql.NVarChar(10), c.source).input("room", sql.Int, c.room_id || null)
    .input("dev", sql.NVarChar(100), c.device_id ? String(c.device_id).slice(0, 100) : null)
    .input("seq", sql.Int, c.seq || 0)
    .input("json", sql.NVarChar(sql.MAX), JSON.stringify(c.answers || {}))
    .input("answered", sql.Int, c.answered || 0)
    .input("started", sql.DateTime2, c.started_at ? new Date(c.started_at) : null)
    .input("submitted", sql.DateTime2, c.submitted_at ? new Date(c.submitted_at) : null)
    .input("final", sql.Bit, c.is_final ? 1 : 0)
    .input("stopped", sql.Bit, c.stopped ? 1 : 0)
    .input("extra", sql.Int, c.extra_minutes || 0);
  const r = await req.query(`
    UPDATE offline_exam_copies
    SET room_id = @room, device_id = @dev, seq = @seq, answers_json = @json, answered = @answered,
        started_at = @started, submitted_at = @submitted, is_final = @final, stopped = @stopped,
        extra_minutes = @extra, received_at = SYSUTCDATETIME()
    WHERE assessment_id = @aid AND student_id = @sid AND source = @src AND seq <= @seq AND status = 'pending';
    IF @@ROWCOUNT = 0 AND NOT EXISTS (SELECT 1 FROM offline_exam_copies WHERE assessment_id = @aid AND student_id = @sid AND source = @src)
      INSERT INTO offline_exam_copies (assessment_id, student_id, source, room_id, device_id, seq, answers_json, answered, started_at, submitted_at, is_final, stopped, extra_minutes)
      VALUES (@aid, @sid, @src, @room, @dev, @seq, @json, @answered, @started, @submitted, @final, @stopped, @extra);
    SELECT * FROM offline_exam_copies WHERE assessment_id = @aid AND student_id = @sid AND source = @src;`);
  return r.recordset[0];
}

async function setCopyStatus(pool, id, { status, submission_id = null, note = null }) {
  await pool.request().input("id", sql.Int, id).input("status", sql.NVarChar(20), status)
    .input("sub", sql.Int, submission_id).input("note", sql.NVarChar(400), note ? String(note).slice(0, 400) : null)
    .query(`UPDATE offline_exam_copies SET status = @status, submission_id = ISNULL(@sub, submission_id), note = ISNULL(@note, note) WHERE id = @id`);
}

async function listCopies(pool, { assessmentId = null, status = null, source = null, receivedBefore = null } = {}) {
  const r = await pool.request()
    .input("aid", sql.Int, assessmentId).input("status", sql.NVarChar(20), status)
    .input("src", sql.NVarChar(10), source).input("before", sql.DateTime2, receivedBefore)
    .query(`
      SELECT c.id, c.assessment_id, c.student_id, c.source, c.room_id, c.device_id, c.seq, c.answered,
             c.started_at, c.submitted_at, c.is_final, c.stopped, c.extra_minutes, c.received_at,
             c.status, c.submission_id, c.note,
             st.name AS student_name, st.admissionNo AS admission_no, ea.title AS paper_title, r.name AS room_name
      FROM offline_exam_copies c
      LEFT JOIN Students st ON st.id = c.student_id
      LEFT JOIN e_assessments ea ON ea.id = c.assessment_id
      LEFT JOIN offline_exam_rooms r ON r.id = c.room_id
      WHERE (@aid IS NULL OR c.assessment_id = @aid)
        AND (@status IS NULL OR c.status = @status)
        AND (@src IS NULL OR c.source = @src)
        AND (@before IS NULL OR c.received_at < @before)
      ORDER BY c.received_at DESC`);
  return r.recordset;
}

async function getCopyById(pool, id) {
  const r = await pool.request().input("id", sql.Int, id).query(`SELECT * FROM offline_exam_copies WHERE id = @id`);
  return r.recordset[0] || null;
}

/* ---------------- events ---------------- */
async function insertEvents(pool, events) {
  let n = 0;
  for (const e of events) {
    const r = await pool.request()
      .input("aid", sql.Int, e.assessment_id || null).input("sid", sql.Int, e.student_id || null)
      .input("room", sql.Int, e.room_id || null)
      .input("dev", sql.NVarChar(100), e.device_id ? String(e.device_id).slice(0, 100) : null)
      .input("type", sql.NVarChar(40), String(e.type).slice(0, 40))
      .input("detail", sql.NVarChar(400), e.detail ? String(e.detail).slice(0, 400) : null)
      .input("at", sql.DateTime2, e.at ? new Date(e.at) : null)
      .input("key", sql.NVarChar(200), e.dedupe_key ? String(e.dedupe_key).slice(0, 200) : null)
      .query(`
        IF @key IS NULL OR NOT EXISTS (SELECT 1 FROM offline_exam_events WHERE dedupe_key = @key)
        BEGIN
          INSERT INTO offline_exam_events (assessment_id, student_id, room_id, device_id, type, detail, at, dedupe_key)
          VALUES (@aid, @sid, @room, @dev, @type, @detail, @at, @key);
          SELECT 1 AS inserted;
        END
        ELSE SELECT 0 AS inserted;`);
    if (r.recordset[0]?.inserted) n++;
  }
  return n;
}

async function listEvents(pool, { assessmentId = null, since = null, limit = 300 } = {}) {
  const r = await pool.request()
    .input("aid", sql.Int, assessmentId).input("since", sql.DateTime2, since).input("limit", sql.Int, limit)
    .query(`
      SELECT TOP (@limit) e.id, e.assessment_id, e.student_id, e.room_id, e.device_id, e.type, e.detail, e.at, e.received_at,
             st.name AS student_name, st.admissionNo AS admission_no, ea.title AS paper_title, r.name AS room_name
      FROM offline_exam_events e
      LEFT JOIN Students st ON st.id = e.student_id
      LEFT JOIN e_assessments ea ON ea.id = e.assessment_id
      LEFT JOIN offline_exam_rooms r ON r.id = e.room_id
      WHERE (@aid IS NULL OR e.assessment_id = @aid) AND (@since IS NULL OR e.received_at >= @since)
      ORDER BY e.received_at DESC, e.id DESC`);
  return r.recordset;
}

async function listDownloads(pool, assessmentId) {
  const r = await pool.request().input("aid", sql.Int, assessmentId).query(`
    SELECT d.student_id, d.device_id, d.platform, d.downloaded_at, st.name AS student_name, st.admissionNo AS admission_no
    FROM offline_exam_downloads d LEFT JOIN Students st ON st.id = d.student_id
    WHERE d.assessment_id = @aid ORDER BY d.downloaded_at DESC`);
  return r.recordset;
}


/* ---------------- exam rooms (groups of students + their invigilators) ---------------- */
async function listGroups(pool) {
  const r = await pool.request().query(`
    SELECT g.id, g.name, g.main_examination_id, g.notes, g.is_active, g.created_at, g.seats, g.block_id,
      (SELECT TOP 1 me.name FROM main_examinations me WHERE me.id = g.main_examination_id) AS main_exam_name,
      (SELECT COUNT(*) FROM offline_exam_group_students gs WHERE gs.group_id = g.id) AS student_count,
      (SELECT COUNT(*) FROM offline_exam_group_invigilators gi WHERE gi.group_id = g.id) AS invigilator_count
    FROM offline_exam_groups g
    ORDER BY g.is_active DESC, g.name, g.id`);
  return r.recordset;
}
async function getGroup(pool, id) {
  const r = await pool.request().input("id", sql.Int, id).query(`
    SELECT g.id, g.name, g.main_examination_id, g.notes, g.is_active, g.created_at, g.seats, g.block_id,
      (SELECT TOP 1 me.name FROM main_examinations me WHERE me.id = g.main_examination_id) AS main_exam_name
    FROM offline_exam_groups g WHERE g.id = @id`);
  return r.recordset[0] || null;
}
async function createGroup(pool, { name, main_examination_id = null, notes = null, createdBy = null, seats = null, block_id = null }) {
  const r = await pool.request()
    .input("name", sql.NVarChar(120), name).input("me", sql.Int, main_examination_id || null)
    .input("notes", sql.NVarChar(400), notes || null).input("by", sql.Int, createdBy || null)
    .input("seats", sql.Int, seats || null).input("block", sql.Int, block_id || null)
    .query(`INSERT INTO offline_exam_groups (name, main_examination_id, notes, created_by, seats, block_id) OUTPUT INSERTED.id VALUES (@name, @me, @notes, @by, @seats, @block)`);
  return getGroup(pool, r.recordset[0].id);
}
async function updateGroup(pool, id, fields) {
  const sets = [];
  const req = pool.request().input("id", sql.Int, id);
  if ("name" in fields) { sets.push("name = @name"); req.input("name", sql.NVarChar(120), fields.name); }
  if ("main_examination_id" in fields) { sets.push("main_examination_id = @me"); req.input("me", sql.Int, fields.main_examination_id || null); }
  if ("notes" in fields) { sets.push("notes = @notes"); req.input("notes", sql.NVarChar(400), fields.notes || null); }
  if ("is_active" in fields) { sets.push("is_active = @active"); req.input("active", sql.Bit, fields.is_active ? 1 : 0); }
  if ("seats" in fields) { sets.push("seats = @seats"); req.input("seats", sql.Int, fields.seats || null); }
  if ("block_id" in fields) { sets.push("block_id = @block"); req.input("block", sql.Int, fields.block_id || null); }
  if (!sets.length) return;
  await req.query(`UPDATE offline_exam_groups SET ${sets.join(", ")} WHERE id = @id`);
}
async function deleteGroup(pool, id) {
  await pool.request().input("id", sql.Int, id).query(`
    DELETE FROM offline_exam_group_students WHERE group_id = @id;
    DELETE FROM offline_exam_group_invigilators WHERE group_id = @id;
    DELETE FROM offline_exam_groups WHERE id = @id;`);
}

/* Invigilators of one group (or of every group when groupId is null), with their names. */
async function listGroupInvigilators(pool, groupId = null) {
  const r = await pool.request().input("gid", sql.Int, groupId).query(`
    SELECT gi.group_id, gi.user_kind, gi.user_id,
      CASE WHEN gi.user_kind = 'teacher' THEN t.name ELSE u.name END AS name,
      CASE WHEN gi.user_kind = 'teacher' THEN t.username ELSE u.username END AS username,
      CASE WHEN gi.user_kind = 'teacher' THEN 'teacher' ELSE u.role END AS role
    FROM offline_exam_group_invigilators gi
    LEFT JOIN Teachers t ON gi.user_kind = 'teacher' AND t.id = gi.user_id
    LEFT JOIN Users u ON gi.user_kind = 'staff' AND u.id = gi.user_id
    WHERE (@gid IS NULL OR gi.group_id = @gid)
    ORDER BY gi.group_id, CASE WHEN gi.user_kind = 'teacher' THEN t.name ELSE u.name END`);
  return r.recordset;
}
/* Replace the invigilators of a group with `list` ([{ kind, id }]). */
async function setGroupInvigilators(pool, groupId, list) {
  await pool.request().input("gid", sql.Int, groupId).query(`DELETE FROM offline_exam_group_invigilators WHERE group_id = @gid`);
  for (const p of list) {
    await pool.request().input("gid", sql.Int, groupId).input("kind", sql.NVarChar(10), p.kind).input("uid", sql.Int, p.id)
      .query(`IF NOT EXISTS (SELECT 1 FROM offline_exam_group_invigilators WHERE group_id = @gid AND user_kind = @kind AND user_id = @uid)
              INSERT INTO offline_exam_group_invigilators (group_id, user_kind, user_id) VALUES (@gid, @kind, @uid)`);
  }
}
async function listGroupsForInvigilator(pool, { kind, id }) {
  const r = await pool.request().input("kind", sql.NVarChar(10), kind).input("uid", sql.Int, id).query(`
    SELECT g.id, g.name, g.main_examination_id, g.notes, g.is_active, g.created_at, g.seats, g.block_id,
      (SELECT TOP 1 me.name FROM main_examinations me WHERE me.id = g.main_examination_id) AS main_exam_name,
      (SELECT COUNT(*) FROM offline_exam_group_students gs WHERE gs.group_id = g.id) AS student_count,
      (SELECT COUNT(*) FROM offline_exam_group_invigilators gi2 WHERE gi2.group_id = g.id) AS invigilator_count
    FROM offline_exam_groups g
    WHERE g.is_active = 1 AND EXISTS (SELECT 1 FROM offline_exam_group_invigilators gi
      WHERE gi.group_id = g.id AND gi.user_kind = @kind AND gi.user_id = @uid)
    ORDER BY g.name, g.id`);
  return r.recordset;
}
async function isGroupInvigilator(pool, groupId, { kind, id }) {
  const r = await pool.request().input("gid", sql.Int, groupId).input("kind", sql.NVarChar(10), kind).input("uid", sql.Int, id)
    .query(`SELECT 1 AS ok FROM offline_exam_group_invigilators WHERE group_id = @gid AND user_kind = @kind AND user_id = @uid`);
  return r.recordset.length > 0;
}

async function listGroupStudents(pool, groupId) {
  const r = await pool.request().input("gid", sql.Int, groupId).query(`
    SELECT st.id, st.name, st.username, st.admissionNo, st.assessmentNumber, st.studentClass, gs.added_at, gs.seat_no
    FROM offline_exam_group_students gs INNER JOIN Students st ON st.id = gs.student_id
    WHERE gs.group_id = @gid ORDER BY CASE WHEN gs.seat_no IS NULL THEN 1 ELSE 0 END, gs.seat_no, st.studentClass, st.name`);
  return r.recordset;
}
/* Put students in a group. A student sits in ONE active room per scope (the same main examination,
   or "all offline papers"), so they are taken out of the other rooms of that scope first. */
async function addGroupStudents(pool, groupId, studentIds, { scopeExamId = null } = {}) {
  let added = 0;
  let moved = 0;
  for (const sid of studentIds) {
    const r = await pool.request().input("gid", sql.Int, groupId).input("sid", sql.Int, sid).input("me", sql.Int, scopeExamId || null).query(`
      DELETE gs FROM offline_exam_group_students gs INNER JOIN offline_exam_groups g ON g.id = gs.group_id
      WHERE gs.student_id = @sid AND gs.group_id <> @gid AND g.is_active = 1
        AND ((@me IS NULL AND g.main_examination_id IS NULL) OR g.main_examination_id = @me);
      DECLARE @moved INT = @@ROWCOUNT;
      DECLARE @added INT = 0;
      IF NOT EXISTS (SELECT 1 FROM offline_exam_group_students WHERE group_id = @gid AND student_id = @sid)
         AND EXISTS (SELECT 1 FROM Students WHERE id = @sid)
      BEGIN
        INSERT INTO offline_exam_group_students (group_id, student_id) VALUES (@gid, @sid);
        SET @added = 1;
      END
      SELECT @moved AS moved, @added AS added;`);
    const row = r.recordset[0] || {};
    added += Number(row.added) || 0;
    moved += Number(row.moved) > 0 ? 1 : 0;
  }
  return { added, moved };
}
async function removeGroupStudents(pool, groupId, studentIds) {
  let n = 0;
  for (const sid of studentIds) {
    const r = await pool.request().input("gid", sql.Int, groupId).input("sid", sql.Int, sid)
      .query(`DELETE FROM offline_exam_group_students WHERE group_id = @gid AND student_id = @sid`);
    n += r.rowsAffected?.[0] || 0;
  }
  return n;
}
/* Names of the active exam rooms a student sits in (shown on the student's offline page). */
async function listStudentGroups(pool, studentId) {
  const r = await pool.request().input("sid", sql.Int, studentId).query(`
    SELECT g.id, g.name, g.main_examination_id FROM offline_exam_group_students gs
    INNER JOIN offline_exam_groups g ON g.id = gs.group_id
    WHERE gs.student_id = @sid AND g.is_active = 1 ORDER BY g.name`);
  return r.recordset;
}

/* Accounts that can be made invigilators: teachers and staff accounts (not students, not the master account). */
async function listInvigilatorCandidates(pool) {
  const t = await pool.request().query(`SELECT id, name, username FROM Teachers ORDER BY name`);
  const u = await pool.request().query(`
    SELECT id, name, username, role FROM Users
    WHERE ISNULL(isMaster, 0) = 0 AND LOWER(ISNULL(role, '')) IN ('admin', 'sub_admin', 'sub_admin_2', 'module_admin', 'staff')
    ORDER BY name`);
  return [
    ...t.recordset.map((r) => ({ kind: "teacher", id: r.id, name: r.name || r.username, username: r.username, role: "teacher" })),
    ...u.recordset.map((r) => ({ kind: "staff", id: r.id, name: r.name || r.username, username: r.username, role: r.role })),
  ];
}
/* Students for the room picker: by class and / or a name, admission number or username search. */
async function searchStudents(pool, { className = null, q = null, limit = 500 } = {}) {
  const like = q ? `%${String(q).replace(/[%_[\]]/g, (m) => `[${m}]`)}%` : null;
  const r = await pool.request()
    .input("cls", sql.NVarChar(120), className || null).input("q", sql.NVarChar(130), like).input("limit", sql.Int, limit)
    .query(`
      SELECT TOP (@limit) id, name, username, admissionNo, studentClass FROM Students
      WHERE (status IS NULL OR LTRIM(RTRIM(status)) = '' OR LOWER(status) = 'active')
        AND (@cls IS NULL OR studentClass = @cls)
        AND (@q IS NULL OR name LIKE @q OR admissionNo LIKE @q OR username LIKE @q)
      ORDER BY studentClass, name`);
  return r.recordset;
}
async function listStudentClasses(pool) {
  const r = await pool.request().query(`
    SELECT DISTINCT studentClass FROM Students
    WHERE studentClass IS NOT NULL AND LTRIM(RTRIM(studentClass)) <> ''
      AND (status IS NULL OR LTRIM(RTRIM(status)) = '' OR LOWER(status) = 'active')
    ORDER BY studentClass`);
  return r.recordset.map((x) => x.studentClass);
}
/* student_id -> submission id for one paper. */
async function listSubmissions(pool, assessmentId) {
  const r = await pool.request().input("aid", sql.Int, assessmentId)
    .query(`SELECT id, student_id, submitted_at FROM e_assessment_submissions WHERE e_assessment_id = @aid`);
  return r.recordset;
}

/* ---------------- update 48: blocks, seats, invigilation plan ---------------- */
async function listBlocks(pool) {
  const r = await pool.request().query(`
    SELECT b.id, b.name, b.main_examination_id, b.sort_order, b.sup_kind, b.sup_id, b.created_at
    FROM offline_exam_blocks b ORDER BY b.sort_order, b.name, b.id`);
  return r.recordset;
}
async function getBlock(pool, id) {
  const r = await pool.request().input("id", sql.Int, id).query(`SELECT id, name, main_examination_id, sort_order, sup_kind, sup_id FROM offline_exam_blocks WHERE id = @id`);
  return r.recordset[0] || null;
}
async function createBlock(pool, { name, main_examination_id = null, sort_order = 0 }) {
  const r = await pool.request().input("name", sql.NVarChar(120), name).input("me", sql.Int, main_examination_id || null).input("so", sql.Int, sort_order || 0)
    .query(`INSERT INTO offline_exam_blocks (name, main_examination_id, sort_order) OUTPUT INSERTED.id VALUES (@name, @me, @so)`);
  return getBlock(pool, r.recordset[0].id);
}
async function updateBlock(pool, id, f) {
  const sets = [];
  const req = pool.request().input("id", sql.Int, id);
  if ("name" in f) { sets.push("name = @name"); req.input("name", sql.NVarChar(120), f.name); }
  if ("main_examination_id" in f) { sets.push("main_examination_id = @me"); req.input("me", sql.Int, f.main_examination_id || null); }
  if ("sort_order" in f) { sets.push("sort_order = @so"); req.input("so", sql.Int, f.sort_order || 0); }
  if ("supervisor" in f) {
    sets.push("sup_kind = @sk", "sup_id = @sid");
    req.input("sk", sql.NVarChar(10), f.supervisor ? f.supervisor.kind : null).input("sid", sql.Int, f.supervisor ? f.supervisor.id : null);
  }
  if (!sets.length) return;
  await req.query(`UPDATE offline_exam_blocks SET ${sets.join(", ")} WHERE id = @id`);
}
async function deleteBlock(pool, id) {
  await pool.request().input("id", sql.Int, id).query(`
    UPDATE offline_exam_groups SET block_id = NULL WHERE block_id = @id;
    DELETE FROM offline_exam_blocks WHERE id = @id;`);
}
/* Every student in the given rooms (with seat numbers) — for seating and the reports. */
async function listRoomsStudents(pool, groupIds) {
  if (!groupIds.length) return [];
  const r = await pool.request().input("ids", sql.NVarChar(sql.MAX), JSON.stringify(groupIds)).query(`
    SELECT gs.group_id, gs.seat_no, st.id, st.name, st.username, st.admissionNo, st.assessmentNumber, st.studentClass
    FROM offline_exam_group_students gs INNER JOIN Students st ON st.id = gs.student_id
    WHERE gs.group_id IN (SELECT CAST([value] AS INT) FROM OPENJSON(@ids))`);
  return r.recordset;
}
/* Active students by id (seat allocation over a chosen set of classes / students). */
async function listStudentsByIds(pool, ids) {
  if (!ids.length) return [];
  const r = await pool.request().input("ids", sql.NVarChar(sql.MAX), JSON.stringify(ids)).query(`
    SELECT id, name, username, admissionNo, assessmentNumber, studentClass FROM Students
    WHERE id IN (SELECT CAST([value] AS INT) FROM OPENJSON(@ids))`);
  return r.recordset;
}
/* Active students of the given classes (seat allocation "by class list"). */
async function listStudentsInClasses(pool, classes) {
  if (!classes.length) return [];
  const r = await pool.request().input("c", sql.NVarChar(sql.MAX), JSON.stringify(classes)).query(`
    SELECT id, name, username, admissionNo, assessmentNumber, studentClass FROM Students
    WHERE studentClass IN (SELECT CAST([value] AS NVARCHAR(120)) FROM OPENJSON(@c))
      AND (status IS NULL OR LTRIM(RTRIM(status)) = '' OR LOWER(status) = 'active')`);
  return r.recordset;
}
/* Seat allocation. mode "fill": the rooms are emptied and refilled with placements;
   mode "keep": students stay where they are and only seat_no changes. One transaction. */
async function applySeats(pool, groupIds, placements, { mode = "fill" } = {}) {
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const ids = JSON.stringify(groupIds);
    const rows = JSON.stringify(placements.map((p) => ({ g: p.room_id, s: p.student_id, n: p.seat })));
    if (mode === "keep") {
      await new sql.Request(tx).input("ids", sql.NVarChar(sql.MAX), ids).input("rows", sql.NVarChar(sql.MAX), rows).query(`
        UPDATE offline_exam_group_students SET seat_no = NULL WHERE group_id IN (SELECT CAST([value] AS INT) FROM OPENJSON(@ids));
        UPDATE gs SET gs.seat_no = j.n
        FROM offline_exam_group_students gs
        INNER JOIN OPENJSON(@rows) WITH (g INT '$.g', s INT '$.s', n INT '$.n') j ON j.g = gs.group_id AND j.s = gs.student_id;`);
    } else {
      await new sql.Request(tx).input("ids", sql.NVarChar(sql.MAX), ids).input("rows", sql.NVarChar(sql.MAX), rows).query(`
        DELETE FROM offline_exam_group_students WHERE group_id IN (SELECT CAST([value] AS INT) FROM OPENJSON(@ids));
        INSERT INTO offline_exam_group_students (group_id, student_id, seat_no)
        SELECT j.g, j.s, j.n FROM OPENJSON(@rows) WITH (g INT '$.g', s INT '$.s', n INT '$.n') j
        WHERE EXISTS (SELECT 1 FROM Students st WHERE st.id = j.s);`);
    }
    await tx.commit();
  } catch (e) {
    try { await tx.rollback(); } catch { /* already rolled back */ }
    throw e;
  }
}
async function getPlan(pool, scopeKey) {
  const r = await pool.request().input("k", sql.NVarChar(20), scopeKey).query(`SELECT scope_key, settings, schedule, generated_at, updated_at FROM offline_exam_plans WHERE scope_key = @k`);
  const row = r.recordset[0];
  if (!row) return null;
  const parse = (v) => { try { return v ? JSON.parse(v) : null; } catch { return null; } };
  return { scope_key: row.scope_key, settings: parse(row.settings), schedule: parse(row.schedule), generated_at: row.generated_at, updated_at: row.updated_at };
}
async function listPlans(pool) {
  const r = await pool.request().query(`SELECT scope_key, schedule FROM offline_exam_plans WHERE schedule IS NOT NULL`);
  return r.recordset.map((row) => { try { return { scope_key: row.scope_key, schedule: JSON.parse(row.schedule) }; } catch { return null; } }).filter(Boolean);
}
/* fields: { settings?, schedule? (null clears it) } */
async function savePlan(pool, scopeKey, fields) {
  const req = pool.request().input("k", sql.NVarChar(20), scopeKey);
  const sets = ["updated_at = SYSUTCDATETIME()"];
  if ("settings" in fields) { sets.push("settings = @st"); req.input("st", sql.NVarChar(sql.MAX), JSON.stringify(fields.settings || {})); }
  if ("schedule" in fields) {
    sets.push("schedule = @sc", "generated_at = CASE WHEN @sc IS NULL THEN NULL ELSE SYSUTCDATETIME() END");
    req.input("sc", sql.NVarChar(sql.MAX), fields.schedule ? JSON.stringify(fields.schedule) : null);
  }
  await req.query(`
    IF NOT EXISTS (SELECT 1 FROM offline_exam_plans WHERE scope_key = @k) INSERT INTO offline_exam_plans (scope_key) VALUES (@k);
    UPDATE offline_exam_plans SET ${sets.join(", ")} WHERE scope_key = @k;`);
  return getPlan(pool, scopeKey);
}

module.exports = {
  getCa, saveCa,
  listStudentPapers, isStudentEligible, listRoomPapers, listEligibleStudents, getPaper, getQuestions,
  getStudent, hasSubmission, recordDownload,
  listStaffPapers, setOfflineMode,
  listMainExams, getMainExam, listMainExamSessions, getSettings, setSetting,
  createRoom, listRooms, getRoomByTokenHash, getRoom, updateRoom, deleteRoom,
  getCopy, upsertCopy, setCopyStatus, listCopies, getCopyById,
  insertEvents, listEvents, listDownloads,
  listGroups, getGroup, createGroup, updateGroup, deleteGroup,
  listGroupInvigilators, setGroupInvigilators, listGroupsForInvigilator, isGroupInvigilator,
  listGroupStudents, addGroupStudents, removeGroupStudents, listStudentGroups,
  listInvigilatorCandidates, searchStudents, listStudentClasses, listSubmissions,
  listBlocks, getBlock, createBlock, updateBlock, deleteBlock, listRoomsStudents, listStudentsByIds, listStudentsInClasses, applySeats, getPlan, listPlans, savePlan,
};
