const sql = require("mssql");
const crypto = require("crypto");
const { hashToken } = require("../middleware/syncDeviceAuth");
const fs = require("fs");
const path = require("path");
const { resolveUploadFile } = require("../utils/uploadPaths");
const schoolServer = require("../utils/lanSchoolServer");
const schoolWide = (d) => d?.school_server === true || d?.school_server === 1 || d?.school_server === "1";

// A scoped sync device is trusted to hold the package, but students must never
// see its answer key. Inline same-school assets so a LAN pull is truly offline.
function inlineAsset(value, kind, tenant) {
  if (typeof value !== "string" || !value || value.startsWith("data:")) return value;
  let pathname = value;
  if (/^https?:\/\//i.test(value)) { try { pathname = new URL(value).pathname; } catch { return value; } }
  if (!pathname.startsWith("/uploads/")) return value;
  const f = resolveUploadFile(pathname, kind, { tenant });
  if (!f || !fs.existsSync(f)) return value;
  try { const b = fs.readFileSync(f); if (b.length > (kind === "cover-pages" ? 20 : 8) * 1024 * 1024) return value; const types = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".pdf": "application/pdf" }; const type = types[path.extname(f).toLowerCase()]; return type ? `data:${type};base64,${b.toString("base64")}` : value; } catch { return value; }
}

async function optional(pool, query, aid) { try { return (await pool.request().input("aid", sql.Int, aid).query(query)).recordset || []; } catch (e) { if (e.number === 207 || e.number === 208) return []; throw e; } }

// Records a pull/push attempt — success OR failure — so "Recent sync
// activity" actually reflects reality. Previously only successful pulls
// and successful/duplicate pushes were ever logged, so a device that was
// unauthorized, mistyped an assessment id, or hit a server error left no
// trace at all: the admin panel just looked idle. Best-effort — a logging
// failure should never mask the real error being reported to the caller.
async function logSyncAttempt(pool, { deviceId, assessmentId, direction, status, recordCount = 0, message = null }) {
  try {
    await pool.request()
      .input("device_id", sql.Int, deviceId)
      .input("assessment_id", sql.Int, assessmentId ?? null)
      .input("direction", sql.NVarChar(10), direction)
      .input("record_count", sql.Int, recordCount)
      .input("status", sql.NVarChar(20), status)
      .input("message", sql.NVarChar(500), message)
      .query(`
        INSERT INTO e_assessment_sync_logs (device_id, e_assessment_id, direction, record_count, status, message)
        VALUES (@device_id, @assessment_id, @direction, @record_count, @status, @message)
      `);
  } catch (logErr) {
    console.error("SYNC LOG WRITE FAILED:", logErr);
  }
}

/* =========================================================================
   ADMIN — DEVICE MANAGEMENT
========================================================================= */

// POST /api/local-sync/devices  { device_name, assessment_ids: [1,2,3] }
// Returns the raw token ONCE — it is never retrievable again, only its
// hash is stored. If it's lost, revoke the device and register a new one.
const createSyncDevice = async (req, res) => {
  try {
    const pool = req.pool;
    const { device_name, assessment_ids } = req.body;
    if (!device_name || !Array.isArray(assessment_ids) || !assessment_ids.length) {
      return res.status(400).json({ success: false, message: "device_name and at least one assessment_id are required" });
    }

    const rawToken = crypto.randomBytes(24).toString("hex"); // shown once to the admin
    const created_by = req.user?.id || null;
    // req.tenant is set by server.js's DB middleware from the ADMIN's own
    // JWT — this is the one place we reliably know which tenant this
    // device belongs to, since the local exam server's later pull/push
    // calls carry no JWT at all. Stamp it now so authenticateSyncDevice
    // can look the device up in the right tenant DB later (see
    // middleware/syncDeviceAuth.js).
    const tenantKey = String(req.tenant || "default").toLowerCase();

    const result = await pool.request()
      .input("device_name", sql.NVarChar(200), device_name)
      .input("token_hash", sql.NVarChar(128), hashToken(rawToken))
      .input("tenant_key", sql.NVarChar(50), tenantKey)
      .input("created_by", sql.Int, created_by)
      .query(`
        INSERT INTO e_assessment_sync_devices (device_name, token_hash, tenant_key, created_by)
        OUTPUT INSERTED.id
        VALUES (@device_name, @token_hash, @tenant_key, @created_by)
      `);
    const deviceId = result.recordset[0].id;

    for (const aid of assessment_ids) {
      await pool.request()
        .input("device_id", sql.Int, deviceId)
        .input("assessment_id", sql.Int, aid)
        .query(`
          INSERT INTO e_assessment_sync_device_assessments (device_id, e_assessment_id)
          VALUES (@device_id, @assessment_id)
        `);
    }

    res.status(201).json({
      success: true,
      device: { id: deviceId, device_name },
      token: rawToken, // display this to the admin once, then never again
      // Also shown once: the local exam server needs BOTH of these — the
      // token as SYNC_TOKEN and this as SYNC_TENANT_KEY (or applied
      // together via the admin page's "apply reissued token" flow) — or
      // every pull/push will 401 against the wrong tenant DB.
      tenant_key: tenantKey,
    });
  } catch (err) {
    console.error("CREATE SYNC DEVICE ERROR:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// GET /api/local-sync/devices
const getSyncDevices = async (req, res) => {
  try {
    const pool = req.pool;
    const devices = await pool.request().query(`
      SELECT d.*
      FROM e_assessment_sync_devices d
      ORDER BY d.createdAt DESC
    `);

    const assignments = await pool.request().query(`
      SELECT da.device_id, da.e_assessment_id, a.title
      FROM e_assessment_sync_device_assessments da
      JOIN e_assessments a ON a.id = da.e_assessment_id
    `);

    const byDevice = {};
    assignments.recordset.forEach((row) => {
      (byDevice[row.device_id] ||= []).push({ id: row.e_assessment_id, title: row.title });
    });

    res.json({
      success: true,
      devices: devices.recordset.map((d) => ({ id: d.id, device_name: d.device_name, tenant_key: d.tenant_key, is_active: d.is_active, last_pull_at: d.last_pull_at, last_push_at: d.last_push_at, createdAt: d.createdAt, school_server: schoolWide(d), assessments: byDevice[d.id] || [] })), 
    });
  } catch (err) {
    console.error("GET SYNC DEVICES ERROR:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// The platform signs a school-specific envelope. Native apps append it to their bundled generic PE.
async function prepareSchoolServer(req, { template = false } = {}) {
  const tenant = String(req.user?.tenant || req.tenant || "default").toLowerCase();
  const problem = (status, code, message) => { throw new schoolServer.DownloadError(status, code, message); };
  if (!/^[a-z0-9_-]{1,50}$/.test(tenant) || (req.tenant && String(req.tenant).toLowerCase() !== tenant)) problem(403, "WRONG_SCHOOL", "The school account and database do not match.");
  const key = schoolServer.secret(), api = schoolServer.apiUrl(req), file = template ? schoolServer.template() : null, pool = req.pool;
  let schoolName = tenant;
  try { const row = await pool.request().query(`SELECT TOP 1 schoolName FROM SchoolSettings WHERE id=1`); schoolName = Array.from(String(row.recordset?.[0]?.schoolName || tenant)).slice(0, 200).join(""); } catch (e) { if (e.number !== 207 && e.number !== 208) throw e; }
  const rawToken = schoolServer.token(), operatorPassword = schoolServer.password(), requested = Number(req.body?.device_id || 0);
  if (requested && (!Number.isInteger(requested) || requested < 1)) problem(400, "BAD_DEVICE", "Invalid device ID.");
  let deviceId;
  if (requested) {
    const existing = await pool.request().input("id", sql.Int, requested).query(`SELECT id, device_name, tenant_key, school_server FROM e_assessment_sync_devices WHERE id=@id`);
    const row = existing.recordset?.[0];
    if (!row) problem(404, "NOT_FOUND", "School server device not found.");
    if (!schoolWide(row) || String(row.tenant_key || "").toLowerCase() !== tenant) problem(403, "WRONG_SCHOOL", "This device does not belong to your school.");
    await pool.request().input("id", sql.Int, requested).input("token_hash", sql.NVarChar(128), hashToken(rawToken)).input("tenant_key", sql.NVarChar(50), tenant).query(`UPDATE e_assessment_sync_devices SET token_hash=@token_hash, tenant_key=@tenant_key, is_active=1 WHERE id=@id`);
    deviceId = requested;
  } else {
    const name = String(req.body?.device_name || "Windows school server").trim().slice(0, 120) || "Windows school server";
    const inserted = await pool.request().input("device_name", sql.NVarChar(200), name).input("token_hash", sql.NVarChar(128), hashToken(rawToken)).input("tenant_key", sql.NVarChar(50), tenant).input("created_by", sql.Int, req.user?.id || null).query(`INSERT INTO e_assessment_sync_devices (device_name,token_hash,tenant_key,created_by,school_server) OUTPUT INSERTED.id VALUES (@device_name,@token_hash,@tenant_key,@created_by,1)`);
    deviceId = Number(inserted.recordset?.[0]?.id);
    if (!Number.isInteger(deviceId) || deviceId < 1) throw new Error("Device registration did not return an ID.");
  }
  const config = schoolServer.payload({ tenant, school: schoolName, api, token: rawToken, password: operatorPassword, deviceId });
  return { tenant, file, config, envelope: schoolServer.envelope(config, key), operatorPassword, deviceId };
}
function schoolServerError(e, res) {
  if (e instanceof schoolServer.DownloadError) return res.status(e.status).json({ success: false, code: e.code, message: e.message });
  if (e.number === 207 || e.number === 208) return res.status(503).json({ success: false, code: "LAN_DOWNLOAD_UNAVAILABLE", message: "Apply the Doravo LAN sync migration before downloading the Windows server." });
  console.error("LAN EXE DOWNLOAD ERROR:", e.message);
  if (!res.headersSent) return res.status(500).json({ success: false, message: "Could not prepare the Windows school server. Try again." });
  if (!res.destroyed) res.destroy();
}
const downloadSchoolServer = async (req, res) => {
  try {
    const p = await prepareSchoolServer(req, { template: true }), tail = schoolServer.tailBytes(p.envelope);
    res.set({ "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename="${schoolServer.filename(p.tenant)}"`, "Content-Length": String(p.file.size + tail.length), "Cache-Control": "private, no-store, max-age=0", "Pragma": "no-cache", "X-Content-Type-Options": "nosniff", "X-Accel-Buffering": "no", "X-Doravo-Operator-Password": p.operatorPassword, "X-Doravo-School-Key": p.tenant, "X-Doravo-Device-Id": String(p.deviceId), "X-Doravo-Download-Id": p.config.download_id });
    const stream = fs.createReadStream(p.file.file);
    stream.on("error", (e) => { console.error("LAN EXE STREAM ERROR:", e.message); if (!res.destroyed) res.destroy(e); });
    stream.on("end", () => { if (!res.destroyed) res.end(tail); });
    stream.pipe(res, { end: false });
  } catch (e) { return schoolServerError(e, res); }
};
const configureSchoolServer = async (req, res) => {
  res.set({ "Cache-Control": "private, no-store, max-age=0", "Pragma": "no-cache" });
  try { const p = await prepareSchoolServer(req); return res.json({ success: true, envelope: JSON.stringify(p.envelope), filename: schoolServer.filename(p.tenant), operator_password: p.operatorPassword, school_key: p.tenant, device_id: p.deviceId, download_id: p.config.download_id }); }
  catch (e) { return schoolServerError(e, res); }
};

// PUT /api/local-sync/devices/:id/revoke
const revokeSyncDevice = async (req, res) => {
  try {
    const pool = req.pool;
    await pool.request()
      .input("id", sql.Int, req.params.id)
      .query(`UPDATE e_assessment_sync_devices SET is_active = 0 WHERE id = @id`);
    res.json({ success: true });
  } catch (err) {
    console.error("REVOKE SYNC DEVICE ERROR:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// PUT /api/local-sync/devices/:id/reissue
// Rotates a device's token and re-activates it. This is the resync path:
// a lab machine that was revoked (or whose token leaked/was lost) keeps
// its identity, assessment assignments, and history — it just gets a new
// token to authenticate with. The old token stops working immediately
// (we overwrite token_hash), so this doubles as a safe "kick and replace"
// even for a device that was never revoked.
const reissueSyncDevice = async (req, res) => {
  try {
    const pool = req.pool;

    const existing = await pool.request()
      .input("id", sql.Int, req.params.id)
      .query(`SELECT id, device_name, tenant_key FROM e_assessment_sync_devices WHERE id = @id`);
    const device = existing.recordset[0];
    if (!device) {
      return res.status(404).json({ success: false, message: "Device not found" });
    }

    const rawToken = crypto.randomBytes(24).toString("hex"); // shown once to the admin
    // Re-stamp tenant_key from THIS request's own tenant too (not just
    // carry the old value forward) — reissue is also the recovery path
    // for a device whose tenant_key predates this fix and was only
    // backfilled to a guess by the migration.
    const tenantKey = String(req.tenant || device.tenant_key || "default").toLowerCase();

    await pool.request()
      .input("id", sql.Int, req.params.id)
      .input("token_hash", sql.NVarChar(128), hashToken(rawToken))
      .input("tenant_key", sql.NVarChar(50), tenantKey)
      .query(`
        UPDATE e_assessment_sync_devices
        SET token_hash = @token_hash, tenant_key = @tenant_key, is_active = 1
        WHERE id = @id
      `);

    res.json({
      success: true,
      device: { id: device.id, device_name: device.device_name },
      token: rawToken, // display this to the admin once, then never again
      tenant_key: tenantKey, // give this to the local server too — see createSyncDevice's note
    });
  } catch (err) {
    console.error("REISSUE SYNC DEVICE ERROR:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

// GET /api/local-sync/logs?device_id=&assessment_id=
const getSyncLogs = async (req, res) => {
  try {
    const pool = req.pool;
    const result = await pool.request()
      .input("device_id", sql.Int, req.query.device_id || null)
      .query(`
        SELECT l.*, d.device_name
        FROM e_assessment_sync_logs l
        JOIN e_assessment_sync_devices d ON d.id = l.device_id
        WHERE (@device_id IS NULL OR l.device_id = @device_id)
        ORDER BY l.createdAt DESC
      `);
    res.json({ success: true, logs: result.recordset });
  } catch (err) {
    console.error("GET SYNC LOGS ERROR:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/* =========================================================================
   ADMIN — DELETE SYNC LOGS
   DELETE /api/local-sync/logs?scope=all|failed[&device_id=]   clear many
   DELETE /api/local-sync/logs/:id                              clear one
   Only removes rows from the activity history. Push idempotency is
   tracked on e_assessment_submissions.sync_batch_id (not on this
   table), so clearing logs can never cause a batch to be re-applied,
   and devices, tokens and pulled/pushed data are untouched.
========================================================================= */
const deleteSyncLogs = async (req, res) => {
  try {
    const pool = req.pool;
    const scope = req.query.scope === "failed" ? "failed" : "all";
    const result = await pool.request()
      .input("device_id", sql.Int, req.query.device_id ? parseInt(req.query.device_id, 10) : null)
      .query(`
        DELETE FROM e_assessment_sync_logs
        WHERE (@device_id IS NULL OR device_id = @device_id)
          ${scope === "failed" ? "AND status = 'error'" : ""}
      `);
    res.json({ success: true, deleted: result.rowsAffected?.[0] ?? 0 });
  } catch (err) {
    console.error("DELETE SYNC LOGS ERROR:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

const deleteSyncLog = async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ success: false, message: "Invalid log id" });
    const result = await req.pool.request()
      .input("id", sql.Int, id)
      .query(`DELETE FROM e_assessment_sync_logs WHERE id = @id`);
    res.json({ success: true, deleted: result.rowsAffected?.[0] ?? 0 });
  } catch (err) {
    console.error("DELETE SYNC LOG ERROR:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/* =========================================================================
   DEVICE-AUTHENTICATED — PULL PACKAGE
   GET /api/local-sync/pull/:assessmentId   (header: X-Sync-Token)
========================================================================= */
// Builds the same flat {assessment, questions, options, images, roster}
// package pullPackage always returned for a single e_assessment — pulled
// out into its own helper so pullExamPackage (whole-Main-Examination
// bundle, see below) can build one of these per subject without
// duplicating the question/option/image/roster queries.
async function buildAssessmentPackage(pool, assessmentId, tenant = "default") {
  const aRes = await pool.request()
    .input("id", sql.Int, assessmentId)
    .query(`SELECT * FROM e_assessments WHERE id = @id`);
  if (!aRes.recordset.length) return null;
  const row = aRes.recordset[0];
  const assessment = {};
  for (const k of ["id", "title", "subject", "class_id", "year_of_study", "duration_minutes", "total_marks", "instructions", "exam_password", "cover_page_url", "status", "active_status", "available_from", "available_until", "started_at", "schedule_opened_at", "schedule_closed_at", "restrict_students", "desktop_only", "require_seb", "seb_keys", "seb_quit_password", "require_camera", "require_screen_share", "require_fullscreen", "lock_on_violations", "music_paper", "art_paper", "auto_capitalize", "auto_fullstop", "use_device_cache", "offline_mode"]) if (row[k] !== undefined) assessment[k] = row[k];
  const classRows = await optional(pool, `SELECT name FROM Classes WHERE id = (SELECT class_id FROM e_assessments WHERE id=@aid)`, assessmentId); if (classRows.length) assessment.class_name = classRows[0].name;
  const linked = await optional(pool, `SELECT TOP 1 ess.id, ess.main_examination_id, ess.start_time, ess.end_time, ess.duration_minutes, ess.venue, ess.instructions, ess.status, me.name AS main_exam_name FROM exam_subject_sessions ess LEFT JOIN main_examinations me ON me.id = ess.main_examination_id WHERE ess.e_assessment_id = @aid ORDER BY CASE WHEN ess.status = 'draft' THEN 1 ELSE 0 END, ess.id DESC`, assessmentId);
  const session = linked[0] || null;
  if (session) Object.assign(assessment, { main_examination_id: session.main_examination_id, main_exam_name: session.main_exam_name, session_id: session.id, session_status: session.status, venue: session.venue });
  assessment.cover_page_url = inlineAsset(assessment.cover_page_url, "cover-pages", tenant);
  const configRows = await optional(pool, `SELECT file_name, data FROM e_assessment_seb_configs WHERE assessment_id = @aid`, assessmentId);
  if (configRows.length) { assessment.seb_config_name = configRows[0].file_name; if (Buffer.isBuffer(configRows[0].data)) assessment.seb_config_data = configRows[0].data.toString("base64"); }

  const qRes = await pool.request()
    .input("aid", sql.Int, assessmentId)
    .query(`
      SELECT id, question_text, question_type, marks, time_limit, correct_answer, marking_guide
      FROM e_assessment_questions WHERE e_assessment_id = @aid ORDER BY id
    `);
  const questions = qRes.recordset;

  const qIds = questions.map((q) => q.id);
  let options = [], images = [];
  if (qIds.length) {
    const idList = qIds.join(",");
    const oRes = await pool.request().query(`
      SELECT question_id, option_label, option_text
      FROM e_assessment_options WHERE question_id IN (${idList})
    `);
    options = oRes.recordset;
    const iRes = await pool.request().query(`
      SELECT id, question_id, image_url, sort_order
      FROM e_assessment_question_images WHERE question_id IN (${idList}) ORDER BY sort_order
    `);
    images = iRes.recordset.map((i) => ({ ...i, src: inlineAsset(i.image_url, "question-images", tenant) }));
  }

  // Roster: preserve class/year targeting plus the same active/restricted/
  // deactivated rules as examAccess.js. No portal password hashes are needed.
  const rosterRes = await pool.request()
    .input("class_id", sql.Int, assessment.class_id ?? null)
    .input("year_of_study", sql.Int, assessment.year_of_study ?? null)
    .input("aid", sql.Int, assessmentId)
    .query(`
      SELECT DISTINCT st.id, st.username, st.name, st.status
      FROM Students st
      WHERE (@class_id IS NULL AND @year_of_study IS NULL)
         OR st.studentClass = (SELECT name FROM Classes WHERE id = @class_id)
         OR (@year_of_study IS NOT NULL AND st.yearOfStudy = @year_of_study)
         OR EXISTS (SELECT 1 FROM e_assessment_allowed_students al
                    WHERE al.e_assessment_id = @aid AND al.student_id = st.id)
    `);
  const allowed = await optional(pool, `SELECT student_id FROM e_assessment_allowed_students WHERE e_assessment_id = @aid`, assessmentId);
  const blocked = await optional(pool, `SELECT student_id FROM e_assessment_blocked_students`, assessmentId);
  const submissions = await optional(pool, `SELECT student_id FROM e_assessment_submissions WHERE e_assessment_id = @aid`, assessmentId);
  const sessions = await optional(pool, `SELECT student_id, resit_allowed, attempt_no, resit_policy, status FROM e_assessment_exam_sessions WHERE e_assessment_id = @aid`, assessmentId);
  const access = new Set(allowed.map((x) => Number(x.student_id))); const denied = new Set(blocked.map((x) => Number(x.student_id))); const done = new Set(submissions.map((x) => Number(x.student_id))); const bySession = new Map(sessions.map((x) => [Number(x.student_id), x]));
  const roster = rosterRes.recordset.map((s) => { const ss = bySession.get(Number(s.id)) || {}; return { ...s, is_allowed: access.has(Number(s.id)), is_deactivated: denied.has(Number(s.id)), has_submission: done.has(Number(s.id)), resit_allowed: !!ss.resit_allowed, attempt_no: ss.attempt_no || 1, resit_policy: ss.resit_policy || null, session_status: ss.status || null }; });
  return { assessment, questions, options, images, roster, session };
}

const pullPackage = async (req, res) => {
  try {
    const pool = req.pool;
    const deviceId = req.syncDevice.id;
    const assessmentId = parseInt(req.params.assessmentId);

    // Scope check: this device must be explicitly authorized for this
    // assessment (the "modular — only what it needs" boundary).
    const scope = schoolWide(req.syncDevice) ? { recordset: [{ x: 1 }] } : await pool.request()
      .input("device_id", sql.Int, deviceId)
      .input("assessment_id", sql.Int, assessmentId)
      .query(`
        SELECT 1 FROM e_assessment_sync_device_assessments
        WHERE device_id = @device_id AND e_assessment_id = @assessment_id
      `);
    if (!scope.recordset.length) {
      await logSyncAttempt(pool, {
        deviceId, assessmentId, direction: "pull", status: "error",
        message: "This device is not authorized for that assessment",
      });
      return res.status(403).json({ success: false, message: "This device is not authorized for that assessment" });
    }

    const built = await buildAssessmentPackage(pool, assessmentId, req.tenant);
    if (!built) {
      await logSyncAttempt(pool, {
        deviceId, assessmentId, direction: "pull", status: "error",
        message: "Assessment not found",
      });
      return res.status(404).json({ success: false, message: "Assessment not found" });
    }
    const { assessment, questions, options, images, roster, session } = built;

    // Attach options/images to their question client-side (keeps the
    // package simple and flat — the local server can nest them itself).
    const packageOut = {
      package_format: 1,
      tenant_key: String(req.tenant || "default").toLowerCase(),
      exported_at: new Date().toISOString(),
      assessment,
      questions,
      options,
      images,
      roster,
      ...(session ? { session } : {}),
    };

    await logSyncAttempt(pool, {
      deviceId, assessmentId, direction: "pull", status: "ok",
      recordCount: questions.length,
      message: `${questions.length} question(s), ${roster.length} student(s)`,
    });
    await pool.request()
      .input("id", sql.Int, deviceId)
      .query(`UPDATE e_assessment_sync_devices SET last_pull_at = GETDATE() WHERE id = @id`);

    res.json({ success: true, package: packageOut });
  } catch (err) {
    console.error("PULL PACKAGE ERROR:", err);
    await logSyncAttempt(req.pool, {
      deviceId: req.syncDevice?.id, assessmentId: parseInt(req.params.assessmentId),
      direction: "pull", status: "error", message: "Server error while building package",
    });
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/* =========================================================================
   DEVICE-AUTHENTICATED — PULL WHOLE MAIN EXAMINATION BY EXAM CODE
   GET /api/local-sync/pull-exam/:examCode   (header: X-Sync-Token[, X-Tenant-Key])

   The single-assessment pullPackage above needs every subject
   individually authorized in e_assessment_sync_device_assessments
   first. For a whole Main Examination that's a lot of manual per-
   subject setup for what's really one event — instead, the exam_code
   itself (see generateExamCode() in mainExam.controller.js) IS the
   authorization: any device with a valid sync token for this tenant
   that also knows the exam code may pull the whole bundle. That code
   is meant to be treated like the existing per-assessment exam_password
   — shared only with whoever is actually running the local server for
   that sitting.

   Returns the timetable (§5-§6, all exam_subject_sessions rows) plus
   one buildAssessmentPackage() bundle per subject that has an
   e_assessment_id attached — so the local server's "pull whole exam"
   button downloads everything it needs (every subject's questions,
   options, images and roster, plus the schedule to run them by) in a
   single call, offline-ready after that.
========================================================================= */
const pullExamPackage = async (req, res) => {
  const pool = req.pool;
  const deviceId = req.syncDevice?.id;
  const examCode = String(req.params.examCode || "").trim().toUpperCase();
  try {
    if (!examCode) {
      return res.status(400).json({ success: false, message: "Missing exam code" });
    }

    const examRes = await pool.request()
      .input("code", sql.NVarChar(20), examCode)
      .query(`SELECT id, name, academic_year, term FROM main_examinations WHERE exam_code = @code`);
    const examination = examRes.recordset[0];
    if (!examination) {
      await logSyncAttempt(pool, {
        deviceId, direction: "pull", status: "error",
        message: `Unknown exam code "${examCode}"`,
      });
      return res.status(404).json({ success: false, message: "No examination found for that exam code" });
    }

    const sessionsRes = await pool.request()
      .input("mainExaminationId", sql.Int, examination.id)
      .query(`
        SELECT id, subject, class_id, e_assessment_id, exam_date, start_time, end_time,
               duration_minutes, venue, max_marks, instructions, status
        FROM exam_subject_sessions
        WHERE main_examination_id = @mainExaminationId
        ORDER BY start_time ASC, exam_date ASC, id ASC
      `);
    const sessions = sessionsRes.recordset;

    // Timetable is returned as its own flat list — exactly the rows
    // getTimetable() already serves the admin dashboard — so the local
    // server can show/print a schedule even for subjects it has no
    // assessment content for yet (e.g. a paper-based subject sitting
    // inside the same Main Examination).
    const timetable = sessions.map((s) => ({
      id: s.id, subject: s.subject, class_id: s.class_id, exam_date: s.exam_date,
      start_time: s.start_time, end_time: s.end_time, duration_minutes: s.duration_minutes,
      venue: s.venue, instructions: s.instructions, status: s.status,
    }));

    const subjects = [];
    let totalQuestions = 0;
    for (const s of sessions) {
      if (!s.e_assessment_id) {
        subjects.push({ session_id: s.id, subject: s.subject, e_assessment_id: null, package: null });
        continue;
      }
      const built = await buildAssessmentPackage(pool, s.e_assessment_id, req.tenant);
      if (!built) {
        subjects.push({ session_id: s.id, subject: s.subject, e_assessment_id: s.e_assessment_id, package: null });
        continue;
      }
      totalQuestions += built.questions.length;
      subjects.push({
        session_id: s.id, subject: s.subject, e_assessment_id: s.e_assessment_id,
        package: {
          package_format: 1,
          tenant_key: String(req.tenant || "default").toLowerCase(),
          assessment: { ...built.assessment, main_examination_id: examination.id, main_exam_name: examination.name, session_id: s.id, session_status: s.status, venue: s.venue },
          questions: built.questions,
          options: built.options,
          images: built.images,
          roster: built.roster,
          session: { ...built.session, ...s },
        },
      });

      // BUGFIX ("can pull the whole exam but can't push it back"): the
      // per-assessment pullPackage() above only ever runs for an
      // assessment the admin explicitly authorized in
      // e_assessment_sync_device_assessments first, and pushResults()
      // checks that SAME table before accepting results. This
      // whole-exam pull skips that per-assessment authorization step
      // entirely (see the big comment on this function) — so without
      // this insert, a device that only ever pulled via an exam code
      // was never in that table for any of these subjects, and every
      // single push it tried afterwards would be rejected with "This
      // device is not authorized for that assessment". Knowing the
      // exam code was already treated as sufficient authorization to
      // pull; this makes it sufficient to push back, too, by recording
      // it in the same table pushResults()/pullPackage() already trust
      // — INSERT only if the pairing doesn't already exist, so this is
      // safe to run again on every re-pull.
      if (deviceId && !schoolWide(req.syncDevice)) {
        await pool.request()
          .input("device_id", sql.Int, deviceId)
          .input("assessment_id", sql.Int, s.e_assessment_id)
          .query(`
            IF NOT EXISTS (
              SELECT 1 FROM e_assessment_sync_device_assessments
              WHERE device_id = @device_id AND e_assessment_id = @assessment_id
            )
            INSERT INTO e_assessment_sync_device_assessments (device_id, e_assessment_id)
            VALUES (@device_id, @assessment_id)
          `);
      }
    }

    await logSyncAttempt(pool, {
      deviceId, direction: "pull", status: "ok",
      recordCount: totalQuestions,
      message: `Whole-exam pull "${examination.name}": ${sessions.length} subject(s), ${totalQuestions} question(s) total`,
    });
    if (deviceId) {
      await pool.request()
        .input("id", sql.Int, deviceId)
        .query(`UPDATE e_assessment_sync_devices SET last_pull_at = GETDATE() WHERE id = @id`);
    }

    res.json({
      success: true,
      package: {
        package_format: 1,
        tenant_key: String(req.tenant || "default").toLowerCase(),
        exported_at: new Date().toISOString(),
        examination: { id: examination.id, name: examination.name, academic_year: examination.academic_year, term: examination.term, exam_code: examCode },
        timetable,
        subjects,
      },
    });
  } catch (err) {
    console.error("PULL EXAM PACKAGE ERROR:", err);
    await logSyncAttempt(pool, {
      deviceId, direction: "pull", status: "error", message: "Server error while building whole-exam package",
    });
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/* =========================================================================
   DEVICE-AUTHENTICATED — PUSH RESULTS
   POST /api/local-sync/push   (header: X-Sync-Token)
   body: { assessment_id, batch_id, submissions: [{ student_id, submitted_at, answers: [...] }] }
========================================================================= */
const pushResultsLegacy = async (req, res) => {
  const pool = req.pool;
  const transaction = new sql.Transaction(pool);
  try {
    const deviceId = req.syncDevice.id;
    const { assessment_id, batch_id, submissions } = req.body;

    if (!assessment_id || !batch_id || !Array.isArray(submissions)) {
      await logSyncAttempt(pool, {
        deviceId, assessmentId: assessment_id, direction: "push", status: "error",
        message: "assessment_id, batch_id and submissions[] are required",
      });
      return res.status(400).json({ success: false, message: "assessment_id, batch_id and submissions[] are required" });
    }

    const scope = await pool.request()
      .input("device_id", sql.Int, deviceId)
      .input("assessment_id", sql.Int, assessment_id)
      .query(`
        SELECT 1 FROM e_assessment_sync_device_assessments
        WHERE device_id = @device_id AND e_assessment_id = @assessment_id
      `);
    if (!scope.recordset.length) {
      await logSyncAttempt(pool, {
        deviceId, assessmentId: assessment_id, direction: "push", status: "error",
        message: "This device is not authorized for that assessment",
      });
      return res.status(403).json({ success: false, message: "This device is not authorized for that assessment" });
    }

    // Idempotency: if this exact batch was already pushed (e.g. the
    // connection dropped after the DB commit but before the local
    // server saw the 200), don't insert it twice.
    const dupe = await pool.request()
      .input("sync_batch_id", sql.NVarChar(64), batch_id)
      .query(`SELECT TOP 1 id FROM e_assessment_submissions WHERE sync_batch_id = @sync_batch_id`);
    if (dupe.recordset.length) {
      await pool.request()
        .input("device_id", sql.Int, deviceId)
        .input("assessment_id", sql.Int, assessment_id)
        .input("batch_id", sql.NVarChar(64), batch_id)
        .query(`
          INSERT INTO e_assessment_sync_logs (device_id, e_assessment_id, direction, batch_id, record_count, status, message)
          VALUES (@device_id, @assessment_id, 'push', @batch_id, 0, 'duplicate', 'Batch already applied')
        `);
      return res.json({ success: true, duplicate: true, message: "Batch already applied — no changes made" });
    }

    const qRes = await pool.request()
      .input("aid", sql.Int, assessment_id)
      .query(`SELECT id, correct_answer, marks, question_type FROM e_assessment_questions WHERE e_assessment_id = @aid`);
    const questionMap = {};
    qRes.recordset.forEach((q) => (questionMap[q.id] = q));
    const hasEssay = qRes.recordset.some((q) => q.question_type === "essay");

    await transaction.begin();
    let inserted = 0;

    for (const sub of submissions) {
      if (!sub.student_id) continue;

      const existing = await new sql.Request(transaction)
        .input("aid", sql.Int, assessment_id)
        .input("sid", sql.Int, sub.student_id)
        .query(`SELECT id FROM e_assessment_submissions WHERE e_assessment_id = @aid AND student_id = @sid`);
      if (existing.recordset.length) continue; // already have this student's submission — skip, don't duplicate

      const subRes = await new sql.Request(transaction)
        .input("aid", sql.Int, assessment_id)
        .input("sid", sql.Int, sub.student_id)
        .input("submitted_at", sql.DateTime, sub.submitted_at ? new Date(sub.submitted_at) : new Date())
        .input("batch_id", sql.NVarChar(64), batch_id)
        .query(`
          INSERT INTO e_assessment_submissions (e_assessment_id, student_id, submitted_at, status, sync_batch_id)
          OUTPUT INSERTED.id
          VALUES (@aid, @sid, @submitted_at, 'submitted', @batch_id)
        `);
      const submissionId = subRes.recordset[0].id;

      for (const ans of sub.answers || []) {
        if (!ans.question_id) continue;
        const q = questionMap[ans.question_id];
        const isEssay = typeof ans.essay_answer !== "undefined" && ans.essay_answer !== null;
        let isCorrect = null, marksAwarded = null;
        if (!isEssay && q) {
          isCorrect = q.correct_answer != null && ans.selected_answer === q.correct_answer;
          marksAwarded = isCorrect ? q.marks : 0;
        }
        await new sql.Request(transaction)
          .input("submission_id", sql.Int, submissionId)
          .input("question_id", sql.Int, ans.question_id)
          .input("selected_answer", sql.NVarChar(sql.MAX), ans.selected_answer || null)
          .input("essay_answer", sql.NVarChar(sql.MAX), ans.essay_answer || null)
          .input("is_correct", sql.Bit, isCorrect)
          .input("marks_awarded", sql.Int, marksAwarded)
          .query(`
            INSERT INTO e_assessment_answers (submission_id, question_id, selected_answer, essay_answer, is_correct, marks_awarded)
            VALUES (@submission_id, @question_id, @selected_answer, @essay_answer, @is_correct, @marks_awarded)
          `);
      }

      if (!hasEssay) {
        const totalRes = await new sql.Request(transaction)
          .input("submission_id", sql.Int, submissionId)
          .query(`SELECT ISNULL(SUM(marks_awarded), 0) AS total FROM e_assessment_answers WHERE submission_id = @submission_id`);
        await new sql.Request(transaction)
          .input("submission_id", sql.Int, submissionId)
          .input("score", sql.Int, totalRes.recordset[0].total)
          .query(`UPDATE e_assessment_submissions SET status = 'graded', score = @score WHERE id = @submission_id`);
      }

      inserted++;
    }

    await transaction.commit();
    // update 83: a teacher's approved assessment -> the synced scripts go to the teacher who set it (never throws)
    if (inserted) await require("../utils/eaSetterMarking").allocateToSetter(pool, { assessmentId: assessment_id });

    await pool.request()
      .input("device_id", sql.Int, deviceId)
      .input("assessment_id", sql.Int, assessment_id)
      .input("batch_id", sql.NVarChar(64), batch_id)
      .input("record_count", sql.Int, inserted)
      .query(`
        INSERT INTO e_assessment_sync_logs (device_id, e_assessment_id, direction, batch_id, record_count, status)
        VALUES (@device_id, @assessment_id, 'push', @batch_id, @record_count, 'ok')
      `);
    await pool.request()
      .input("id", sql.Int, deviceId)
      .query(`UPDATE e_assessment_sync_devices SET last_push_at = GETDATE() WHERE id = @id`);

    res.json({ success: true, inserted, skipped: submissions.length - inserted });
  } catch (err) {
    try { await transaction.rollback(); } catch (_) {}
    console.error("PUSH RESULTS ERROR:", err);
    await logSyncAttempt(req.pool, {
      deviceId: req.syncDevice?.id, assessmentId: req.body?.assessment_id,
      direction: "push", status: "error", message: "Server error while applying submissions (rolled back)",
    });
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/* =========================================================================
   DEVICE-AUTHENTICATED — SELF DISCOVERY
   GET /api/local-sync/my-assessments   (header: X-Sync-Token)
   Lets a local server ask "what am I authorized to sync?" instead of an
   admin having to type assessment IDs into it — this is what makes the
   pull/push connection automatic rather than manual.
========================================================================= */
const getMyAssessments = async (req, res) => {
  try {
    const pool = req.pool;
    const result = schoolWide(req.syncDevice)
      ? await pool.request().query(`SELECT id, title, active_status, status FROM e_assessments ORDER BY id DESC`)
      : await pool.request().input("device_id", sql.Int, req.syncDevice.id).query(`
        SELECT a.id, a.title, a.active_status, a.status
        FROM e_assessment_sync_device_assessments da
        JOIN e_assessments a ON a.id = da.e_assessment_id
        WHERE da.device_id = @device_id
      `);
    res.json({ success: true, tenant_key: String(req.tenant || "default").toLowerCase(), school_wide: schoolWide(req.syncDevice), assessments: result.recordset });
  } catch (err) {
    console.error("GET MY ASSESSMENTS ERROR:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

const pushResults = (req, res) => require("../utils/lanSyncPush").pushResults(req, res, { logSyncAttempt });

module.exports = {
  createSyncDevice, getSyncDevices, revokeSyncDevice, reissueSyncDevice, getSyncLogs, deleteSyncLogs, deleteSyncLog,
  pullPackage, pullExamPackage, pushResults, getMyAssessments, downloadSchoolServer, configureSchoolServer,
};
