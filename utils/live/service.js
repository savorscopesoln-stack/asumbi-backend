/* =========================================================================
   LIVE CLASSES — database work (update 35)
   Every function takes the LIVE pool (see livePool) and plain values, so the
   routes stay thin and the tests run the real SQL text against tests/helpers/mockPool.

   Money rules (decided by the owner):
     • schools that bought the Live Classes module teach their own students free;
     • a teacher selling a public class sets the price; Doravo keeps 20 %
       (commissionPct in settings), the teacher gets 80 %;
     • a sale is recorded ONLY from the M-Pesa callback or a Finance confirmation
       with an M-Pesa receipt, never from a status query;
     • the teacher's share is held for holdDays (refund window), then paid in the
       monthly payout once the balance is at least minPayout (KSh 500).
========================================================================= */
const sql = require("mssql");
const bcrypt = require("bcryptjs");
const R = require("./rules");
const { ensureLiveSchema } = require("./schema");

const liveTenant = () => String(process.env.LIVE_DB_TENANT || process.env.MARKET_DB_TENANT || "default").toLowerCase();
async function livePool(db) {
  const pool = await db.getPool(liveTenant());
  await ensureLiveSchema(pool);
  return pool;
}

const parse = (s, d) => { try { const v = JSON.parse(s); return v == null ? d : v; } catch { return d; } };
const err = R.err;
const iso = (d) => (d ? new Date(d).toISOString() : null);
const RECEIPT_RE = /^[A-Z0-9]{8,12}$/;

/* ---------------- settings / audit / notices ---------------- */
async function getSettings(pool) {
  const r = await pool.request().query(`SELECT TOP 1 settings_json FROM live_settings WHERE id = 1`);
  return R.mergeSettings(parse(r.recordset?.[0]?.settings_json, {}));
}
async function saveSettings(pool, body, by) {
  const s = R.mergeSettings(body);
  await pool.request().input("j", sql.NVarChar(sql.MAX), JSON.stringify(s)).input("by", sql.NVarChar(120), by || null)
    .query(`IF EXISTS (SELECT 1 FROM live_settings WHERE id = 1) UPDATE live_settings SET settings_json = @j, updated_by = @by, updated_at = SYSUTCDATETIME() WHERE id = 1
            ELSE INSERT INTO live_settings (id, settings_json, updated_by) VALUES (1, @j, @by)`);
  await audit(pool, by, "settings.saved", "settings", 1, s);
  return s;
}
async function audit(pool, actor, action, entity, entityId, detail) {
  try {
    await pool.request().input("a", sql.NVarChar(160), String(actor || "system").slice(0, 160)).input("ac", sql.NVarChar(60), action)
      .input("e", sql.NVarChar(30), entity || null).input("id", sql.Int, entityId || null)
      .input("d", sql.NVarChar(2000), detail == null ? null : (typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 2000))
      .query(`INSERT INTO live_audit (actor, action, entity, entity_id, detail) VALUES (@a, @ac, @e, @id, @d)`);
  } catch (e) { console.error("[live] audit failed:", e.message); }
}
async function notice(pool, memberKey, text, link = null) {
  if (!memberKey) return;
  try {
    await pool.request().input("m", sql.NVarChar(80), memberKey).input("t", sql.NVarChar(600), String(text).slice(0, 600)).input("l", sql.NVarChar(300), link)
      .query(`INSERT INTO live_notices (member_key, text, link) VALUES (@m, @t, @l)`);
  } catch (e) { console.error("[live] notice failed:", e.message); }
}
async function notices(pool, memberKey) {
  const r = await pool.request().input("m", sql.NVarChar(80), memberKey).query(`SELECT TOP 60 id, text, link, read_at, created_at FROM live_notices WHERE member_key = @m ORDER BY id DESC`);
  return (r.recordset || []).map((n) => ({ id: n.id, text: n.text, link: n.link || "", read: !!n.read_at, at: iso(n.created_at) }));
}
async function readNotices(pool, memberKey) {
  await pool.request().input("m", sql.NVarChar(80), memberKey).query(`UPDATE live_notices SET read_at = SYSUTCDATETIME() WHERE member_key = @m AND read_at IS NULL`);
}

/* ---------------- rooms ---------------- */
function hydrateRoom(row) {
  if (!row) return null;
  const lms = {
    courseId: Number.isInteger(row.lms_course_id) && row.lms_course_id > 0 ? row.lms_course_id : null,
    lessonId: Number.isInteger(row.lms_lesson_id) && row.lms_lesson_id > 0 ? row.lms_lesson_id : null,
    courseTitle: row.lms_course_title || "", lessonTitle: row.lms_lesson_title || "",
  };
  return { ...row, audience: R.cleanAudience(parse(row.audience_json, {})), cohosts: (parse(row.cohosts_json, []) || []).filter(Number.isInteger), settings: R.cleanRoomSettings(parse(row.settings_json, {})), lms };
}
function roomView(row, { host = false, seatsTaken = null } = {}) {
  const r = row.audience ? row : hydrateRoom(row);
  const out = {
    id: r.id, scope: r.scope, title: r.title, subject: r.subject || "", level: r.level || "", curriculum: r.curriculum || "", description: r.description || "",
    color: r.color || R.COLORS[0], ownerName: r.owner_name || "", schoolName: r.school_name || "", price: Number(r.price || 0), billing: r.billing,
    priceText: R.priceText(r), maxSeats: r.max_seats, trialFree: !!r.trial_free, status: r.status, code: r.code,
    rating: r.rating_count ? Math.round((r.rating_sum / r.rating_count) * 10) / 10 : null, ratingCount: r.rating_count || 0,
    settings: r.settings, lms: r.lms || { courseId: null, lessonId: null, courseTitle: "", lessonTitle: "" }, createdAt: iso(r.created_at),
  };
  if (seatsTaken != null) { out.seatsTaken = seatsTaken; out.seatsLeft = Math.max(0, r.max_seats - seatsTaken); }
  if (host) { out.audience = r.audience; out.cohosts = r.cohosts; out.statusNote = r.status_note || ""; out.tenant = r.tenant || null; out.teacherId = r.teacher_id || null; out.contributorId = r.contributor_id || null; }
  return out;
}
async function roomRow(pool, id) {
  const r = await pool.request().input("id", sql.Int, id).query(`SELECT TOP 1 * FROM live_rooms WHERE id = @id`);
  return hydrateRoom(r.recordset?.[0] || null);
}
async function roomByCode(pool, code) {
  const r = await pool.request().input("c", sql.NVarChar(12), String(code || "").toUpperCase().slice(0, 12)).query(`SELECT TOP 1 * FROM live_rooms WHERE code = @c`);
  return hydrateRoom(r.recordset?.[0] || null);
}
/* owner: { kind: "teacher", tenant, id, name, schoolName, contributorId? } | { kind: "contributor", id, name, contributorId } */
function isHost(room, owner) {
  if (!room || !owner) return false;
  if (room.scope === "school") return owner.kind === "teacher" && R.tenantKey(owner.tenant) === R.tenantKey(room.tenant) && (owner.id === room.teacher_id || (room.cohosts || []).includes(owner.id));
  return !!owner.contributorId && owner.contributorId === room.contributor_id;
}
async function ownRoom(pool, owner, id) {
  const room = await roomRow(pool, id);
  if (!room || !isHost(room, owner)) throw err(404, "Classroom not found.");
  return room;
}
async function createRoom(pool, owner, body, settings) {
  const scope = body && body.scope === "public" ? "public" : "school";
  if (scope === "school" && owner.kind !== "teacher") throw err(403, "Only a school teacher can create a school classroom.");
  if (scope === "public" && !owner.contributorId) throw err(403, "To sell public classes, first get a verified Doravo creator account (Marketplace → Sell).");
  if (scope === "public" && owner.contributorStatus !== "verified") throw err(403, "Doravo has not verified your creator account yet. You can sell public classes once it is verified.");
  const { room, problems } = R.cleanRoom(body, { scope, settings });
  if (problems.length) throw err(400, problems[0], { problems });
  const status = body.publish ? "open" : "draft";
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const q = pool.request().input("sc", sql.NVarChar(10), scope)
        .input("t", sql.NVarChar(64), scope === "school" ? R.tenantKey(owner.tenant) : (owner.tenant ? R.tenantKey(owner.tenant) : null))
        .input("tid", sql.Int, scope === "school" ? owner.id : null).input("cid", sql.Int, scope === "public" ? owner.contributorId : null)
        .input("on", sql.NVarChar(120), owner.name || null).input("sn", sql.NVarChar(200), owner.schoolName || null)
        .input("ti", sql.NVarChar(120), room.title).input("su", sql.NVarChar(80), room.subject).input("lv", sql.NVarChar(40), room.level).input("cu", sql.NVarChar(40), room.curriculum || null)
        .input("de", sql.NVarChar(3000), room.description || null).input("co", sql.NVarChar(16), room.color)
        .input("au", sql.NVarChar(sql.MAX), JSON.stringify(room.audience)).input("se", sql.NVarChar(2000), JSON.stringify(room.settings))
        .input("pr", sql.Decimal(10, 2), room.price).input("bi", sql.NVarChar(10), room.billing).input("ms", sql.Int, room.maxSeats).input("tf", sql.Bit, room.trialFree ? 1 : 0)
        .input("lc", sql.Int, room.lms.courseId).input("ll", sql.Int, room.lms.lessonId).input("lct", sql.NVarChar(200), room.lms.courseTitle || null).input("llt", sql.NVarChar(200), room.lms.lessonTitle || null)
        .input("st", sql.NVarChar(12), status).input("code", sql.NVarChar(12), R.joinCode());
      const r = await q.query(`INSERT INTO live_rooms (scope, tenant, teacher_id, contributor_id, owner_name, school_name, title, subject, level, curriculum, description, color, audience_json, settings_json, price, billing, max_seats, trial_free, lms_course_id, lms_lesson_id, lms_course_title, lms_lesson_title, status, code)
        OUTPUT INSERTED.id VALUES (@sc, @t, @tid, @cid, @on, @sn, @ti, @su, @lv, @cu, @de, @co, @au, @se, @pr, @bi, @ms, @tf, @lc, @ll, @lct, @llt, @st, @code)`);
      const id = r.recordset?.[0]?.id;
      await audit(pool, actorOf(owner), "room.created", "room", id, { scope, title: room.title, price: room.price });
      return roomView(await roomRow(pool, id), { host: true });
    } catch (e) {
      if (/UX_live_rooms_code|duplicate key/i.test(e.message || "") && attempt < 3) continue;
      throw e;
    }
  }
  throw err(500, "Could not create the classroom. Try again.");
}
async function updateRoom(pool, owner, id, body, settings) {
  const cur = await ownRoom(pool, owner, id);
  if (cur.status === "suspended") throw err(409, "Doravo suspended this classroom. Contact Doravo.");
  const { room, problems } = R.cleanRoom({ ...body }, { scope: cur.scope, settings });
  if (problems.length) throw err(400, problems[0], { problems });
  if (cur.scope === "public" && Number(room.price) !== Number(cur.price)) {
    // price changes apply to new enrolments only (existing access rows are untouched)
  }
  const cohosts = cur.scope === "school" && Array.isArray(body.cohosts) ? [...new Set(body.cohosts.map(Number).filter((n) => Number.isInteger(n) && n > 0 && n !== cur.teacher_id))].slice(0, 6) : cur.cohosts;
  await pool.request().input("id", sql.Int, cur.id).input("ti", sql.NVarChar(120), room.title).input("su", sql.NVarChar(80), room.subject).input("lv", sql.NVarChar(40), room.level)
    .input("cu", sql.NVarChar(40), room.curriculum || null).input("de", sql.NVarChar(3000), room.description || null).input("co", sql.NVarChar(16), room.color)
    .input("au", sql.NVarChar(sql.MAX), JSON.stringify(room.audience)).input("se", sql.NVarChar(2000), JSON.stringify(room.settings)).input("ch", sql.NVarChar(1000), JSON.stringify(cohosts))
    .input("pr", sql.Decimal(10, 2), room.price).input("bi", sql.NVarChar(10), room.billing).input("ms", sql.Int, room.maxSeats).input("tf", sql.Bit, room.trialFree ? 1 : 0)
    .input("lc", sql.Int, room.lms.courseId).input("ll", sql.Int, room.lms.lessonId).input("lct", sql.NVarChar(200), room.lms.courseTitle || null).input("llt", sql.NVarChar(200), room.lms.lessonTitle || null)
    .query(`UPDATE live_rooms SET title = @ti, subject = @su, level = @lv, curriculum = @cu, description = @de, color = @co, audience_json = @au, settings_json = @se, cohosts_json = @ch,
            price = @pr, billing = @bi, max_seats = @ms, trial_free = @tf, lms_course_id = @lc, lms_lesson_id = @ll, lms_course_title = @lct, lms_lesson_title = @llt, updated_at = SYSUTCDATETIME() WHERE id = @id`);
  await audit(pool, actorOf(owner), "room.updated", "room", cur.id, { title: room.title, price: room.price, billing: room.billing });
  return roomView(await roomRow(pool, cur.id), { host: true });
}
async function setRoomStatus(pool, owner, id, status) {
  const cur = await ownRoom(pool, owner, id);
  if (!["draft", "open", "closed"].includes(status)) throw err(400, "Unknown status.");
  if (cur.status === "suspended") throw err(409, "Doravo suspended this classroom. Contact Doravo.");
  await pool.request().input("id", sql.Int, cur.id).input("s", sql.NVarChar(12), status).query(`UPDATE live_rooms SET status = @s, updated_at = SYSUTCDATETIME() WHERE id = @id`);
  await audit(pool, actorOf(owner), `room.${status}`, "room", cur.id, null);
  return roomView(await roomRow(pool, cur.id), { host: true });
}
async function deleteRoom(pool, owner, id) {
  const cur = await ownRoom(pool, owner, id);
  const paid = await pool.request().input("id", sql.Int, cur.id).query(`SELECT COUNT(1) AS n FROM live_orders WHERE room_id = @id AND status = 'paid'`);
  if ((paid.recordset?.[0]?.n || 0) > 0) throw err(409, "Learners have paid for this class, so it cannot be deleted. Close it instead.");
  await pool.request().input("id", sql.Int, cur.id).query(`DELETE FROM live_notes WHERE room_id = @id; DELETE FROM live_attendance WHERE room_id = @id; DELETE FROM live_access WHERE room_id = @id;
    DELETE FROM live_removals WHERE room_id = @id; DELETE FROM live_sessions WHERE room_id = @id; DELETE FROM live_rooms WHERE id = @id`);
  await audit(pool, actorOf(owner), "room.deleted", "room", cur.id, cur.title);
}
const actorOf = (o) => (o ? (o.kind === "teacher" ? `teacher:${o.tenant}:${o.id}` : o.kind === "contributor" ? `contributor:${o.id}` : String(o)) : "system");

async function seatsTaken(pool, roomId, now = new Date()) {
  const r = await pool.request().input("id", sql.Int, roomId).input("now", sql.DateTime2, now)
    .query(`SELECT COUNT(DISTINCT member_key) AS n FROM live_access WHERE room_id = @id AND status = 'active' AND session_id IS NULL AND source <> 'trial' AND (expires_at IS NULL OR expires_at > @now)`);
  return r.recordset?.[0]?.n || 0;
}

/* Teacher's classrooms with counts and the next lesson. */
async function hostRooms(pool, owner) {
  const req = pool.request();
  const where = [];
  if (owner.kind === "teacher") {
    req.input("t", sql.NVarChar(64), R.tenantKey(owner.tenant)).input("tid", sql.Int, owner.id).input("like", sql.NVarChar(40), `%${owner.id}%`);
    where.push(`(scope = 'school' AND tenant = @t AND (teacher_id = @tid OR cohosts_json LIKE @like))`);
  }
  if (owner.contributorId) { req.input("cid", sql.Int, owner.contributorId); where.push(`(scope = 'public' AND contributor_id = @cid)`); }
  if (!where.length) return [];
  const r = await req.query(`SELECT r.*, n.next_at, n.next_id, n.next_status,
      (SELECT COUNT(1) FROM live_sessions s WHERE s.room_id = r.id AND s.status = 'ended') AS done_count,
      (SELECT COUNT(DISTINCT a.member_key) FROM live_access a WHERE a.room_id = r.id AND a.status = 'active') AS member_count
    FROM live_rooms r
    OUTER APPLY (SELECT TOP 1 s.starts_at AS next_at, s.id AS next_id, s.status AS next_status FROM live_sessions s WHERE s.room_id = r.id AND s.status IN ('scheduled','live') ORDER BY CASE WHEN s.status = 'live' THEN 0 ELSE 1 END, s.starts_at) n
    WHERE ${where.join(" OR ")} ORDER BY r.updated_at DESC`);
  return (r.recordset || []).map((row) => {
    const h = hydrateRoom(row);
    if (!isHost(h, owner)) return null;
    return { ...roomView(h, { host: true }), next: row.next_id ? { id: row.next_id, startsAt: iso(row.next_at), status: row.next_status } : null, lessonsDone: row.done_count || 0, members: row.member_count || 0 };
  }).filter(Boolean);
}

/* ---------------- sessions ---------------- */
function sessionView(s, { recap = false } = {}) {
  if (!s) return null;
  const out = { id: s.id, roomId: s.room_id, title: s.title || "", startsAt: iso(s.starts_at), durationMin: s.duration_min, status: s.status, locked: !!s.locked,
    startedAt: iso(s.started_at), endedAt: iso(s.ended_at), peak: s.peak || 0, hasRecap: !!s.has_recap || !!s.recap_json };
  if (recap) out.recap = parse(s.recap_json, null);
  return out;
}
async function sessionRow(pool, id) {
  const r = await pool.request().input("id", sql.Int, id).query(`SELECT TOP 1 * FROM live_sessions WHERE id = @id`);
  return r.recordset?.[0] || null;
}
async function listSessions(pool, roomId, { upcomingOnly = false } = {}) {
  const r = await pool.request().input("id", sql.Int, roomId)
    .query(`SELECT TOP 300 id, room_id, title, starts_at, duration_min, status, locked, started_at, ended_at, peak, CASE WHEN recap_json IS NULL THEN 0 ELSE 1 END AS has_recap
      FROM live_sessions WHERE room_id = @id ${upcomingOnly ? "AND status IN ('scheduled','live')" : ""} ORDER BY starts_at`);
  return (r.recordset || []).map((s) => sessionView(s));
}
async function createSessions(pool, owner, roomId, body, now = new Date()) {
  const room = await ownRoom(pool, owner, roomId);
  if (room.status === "suspended") throw err(409, "Doravo suspended this classroom.");
  const { session, problems } = R.cleanSession(body, { now });
  if (problems.length) throw err(400, problems[0], { problems });
  const count = await pool.request().input("id", sql.Int, room.id).query(`SELECT COUNT(1) AS n FROM live_sessions WHERE room_id = @id`);
  const dates = R.repeatWeekly(session.startsAt, body.repeatWeeks);
  if ((count.recordset?.[0]?.n || 0) + dates.length > R.LIMITS.sessionsPerRoom) throw err(409, `A classroom can have at most ${R.LIMITS.sessionsPerRoom} lessons.`);
  const ids = [];
  for (const [i, d] of dates.entries()) {
    const title = session.title ? (dates.length > 1 ? `${session.title} (${i + 1})` : session.title) : "";
    const r = await pool.request().input("r", sql.Int, room.id).input("t", sql.NVarChar(120), title || null).input("s", sql.DateTime2, d).input("d", sql.Int, session.durationMin)
      .query(`INSERT INTO live_sessions (room_id, title, starts_at, duration_min) OUTPUT INSERTED.id VALUES (@r, @t, @s, @d)`);
    ids.push(r.recordset?.[0]?.id);
  }
  await audit(pool, actorOf(owner), "sessions.created", "room", room.id, { count: ids.length, first: iso(dates[0]) });
  return { room, ids, sessions: await listSessions(pool, room.id) };
}
async function ownSession(pool, owner, sessionId) {
  const s = await sessionRow(pool, sessionId);
  if (!s) throw err(404, "Lesson not found.");
  const room = await ownRoom(pool, owner, s.room_id);
  return { s, room };
}
async function updateSession(pool, owner, sessionId, body, now = new Date()) {
  const { s, room } = await ownSession(pool, owner, sessionId);
  if (s.status !== "scheduled") throw err(409, "Only a lesson that has not started can be changed.");
  const { session, problems } = R.cleanSession({ title: body.title, startsAt: body.startsAt, durationMin: body.durationMin }, { now });
  if (problems.length) throw err(400, problems[0], { problems });
  await pool.request().input("id", sql.Int, s.id).input("t", sql.NVarChar(120), session.title || null).input("s", sql.DateTime2, session.startsAt).input("d", sql.Int, session.durationMin)
    .query(`UPDATE live_sessions SET title = @t, starts_at = @s, duration_min = @d, reminder_sent = 0 WHERE id = @id AND status = 'scheduled'`);
  return { room, session: sessionView(await sessionRow(pool, s.id)), moved: new Date(s.starts_at).getTime() !== session.startsAt.getTime() };
}
async function cancelSession(pool, owner, sessionId) {
  const { s, room } = await ownSession(pool, owner, sessionId);
  if (!["scheduled", "live"].includes(s.status)) throw err(409, "This lesson is already over.");
  await pool.request().input("id", sql.Int, s.id).query(`UPDATE live_sessions SET status = 'cancelled', ended_at = SYSUTCDATETIME() WHERE id = @id`);
  await audit(pool, actorOf(owner), "session.cancelled", "session", s.id, null);
  return { room, session: sessionView(await sessionRow(pool, s.id)) };
}
/* "Start now": a lesson that starts this minute (or the given scheduled one) goes live. */
async function startSession(pool, owner, sessionId) {
  const { s, room } = await ownSession(pool, owner, sessionId);
  if (room.status === "suspended") throw err(409, "Doravo suspended this classroom.");
  if (s.status === "live") return { room, session: sessionView(s), already: true };
  if (s.status !== "scheduled") throw err(409, "This lesson is over. Schedule a new one.");
  // only one live lesson per classroom at a time
  await pool.request().input("r", sql.Int, room.id).input("id", sql.Int, s.id)
    .query(`UPDATE live_sessions SET status = 'ended', ended_at = SYSUTCDATETIME() WHERE room_id = @r AND status = 'live' AND id <> @id`);
  await pool.request().input("id", sql.Int, s.id).query(`UPDATE live_sessions SET status = 'live', started_at = SYSUTCDATETIME(), locked = 0 WHERE id = @id AND status = 'scheduled'`);
  await audit(pool, actorOf(owner), "session.started", "session", s.id, null);
  return { room, session: sessionView(await sessionRow(pool, s.id)), already: false };
}
async function instantSession(pool, owner, roomId, { title, durationMin } = {}) {
  const { ids, room } = await createSessions(pool, owner, roomId, { title: title || "Live lesson", startsAt: new Date().toISOString(), durationMin: durationMin || 60 });
  return startSession(pool, owner, ids[0]).then((r) => ({ ...r, room }));
}
async function endSession(pool, owner, sessionId, recapBody) {
  const { s, room } = await ownSession(pool, owner, sessionId);
  if (s.status === "ended") return { room, session: sessionView(s), already: true };
  if (s.status !== "live") throw err(409, "This lesson is not live.");
  const recap = recapBody ? R.cleanRecap(recapBody) : null;
  await pool.request().input("id", sql.Int, s.id).input("rc", sql.NVarChar(sql.MAX), recap ? JSON.stringify(recap) : null)
    .query(`UPDATE live_sessions SET status = 'ended', ended_at = SYSUTCDATETIME(), recap_json = COALESCE(@rc, recap_json) WHERE id = @id`);
  await audit(pool, actorOf(owner), "session.ended", "session", s.id, null);
  return { room, session: sessionView(await sessionRow(pool, s.id)), already: false };
}
async function setLocked(pool, owner, sessionId, locked) {
  const { s } = await ownSession(pool, owner, sessionId);
  await pool.request().input("id", sql.Int, s.id).input("l", sql.Bit, locked ? 1 : 0).query(`UPDATE live_sessions SET locked = @l WHERE id = @id`);
  return { locked: !!locked };
}

/* ---------------- notes ---------------- */
async function listNotes(pool, roomId) {
  const r = await pool.request().input("id", sql.Int, roomId).query(`SELECT id, room_id, name, mime, kind, size, downloadable, created_at FROM live_notes WHERE room_id = @id ORDER BY id`);
  return (r.recordset || []).map((n) => ({ id: n.id, name: n.name, mime: n.mime, kind: n.kind, size: n.size, downloadable: !!n.downloadable, at: iso(n.created_at) }));
}
async function addNote(pool, owner, roomId, file) {
  const room = await ownRoom(pool, owner, roomId);
  const kind = R.NOTE_TYPES[file && file.mimetype];
  if (!kind) throw err(400, "Notes can be PDF, images (PNG, JPG, WEBP, GIF), Word, PowerPoint, Excel or text files.");
  if (!file.buffer || !file.buffer.length) throw err(400, "The file is empty.");
  if (file.buffer.length > R.LIMITS.noteBytes) throw err(413, "A note can be at most 15 MB.");
  const tot = await pool.request().input("id", sql.Int, room.id).query(`SELECT COUNT(1) AS n, ISNULL(SUM(CAST(size AS BIGINT)), 0) AS bytes FROM live_notes WHERE room_id = @id`);
  const t = tot.recordset?.[0] || {};
  if ((t.n || 0) >= R.LIMITS.notesPerRoom) throw err(409, `A classroom can hold ${R.LIMITS.notesPerRoom} notes. Delete old ones first.`);
  if (Number(t.bytes || 0) + file.buffer.length > R.LIMITS.roomNoteBytes) throw err(409, "This classroom's notes are full (80 MB). Delete old notes first.");
  const name = R.str(file.originalname || "notes", 200).replace(/[\\/:*?"<>|]/g, "_");
  const r = await pool.request().input("r", sql.Int, room.id).input("n", sql.NVarChar(200), name).input("m", sql.NVarChar(120), file.mimetype).input("k", sql.NVarChar(10), kind)
    .input("s", sql.Int, file.buffer.length).input("d", sql.VarBinary(sql.MAX), file.buffer)
    .query(`INSERT INTO live_notes (room_id, name, mime, kind, size, data) OUTPUT INSERTED.id VALUES (@r, @n, @m, @k, @s, @d)`);
  return { id: r.recordset?.[0]?.id, name, mime: file.mimetype, kind, size: file.buffer.length, downloadable: true };
}
async function noteMeta(pool, noteId) {
  const r = await pool.request().input("id", sql.Int, noteId).query(`SELECT TOP 1 id, room_id, name, mime, kind, size, downloadable FROM live_notes WHERE id = @id`);
  return r.recordset?.[0] || null;
}
async function noteData(pool, noteId) {
  const r = await pool.request().input("id", sql.Int, noteId).query(`SELECT TOP 1 id, room_id, name, mime, kind, size, downloadable, data FROM live_notes WHERE id = @id`);
  return r.recordset?.[0] || null;
}
async function updateNote(pool, owner, noteId, { downloadable }) {
  const n = await noteMeta(pool, noteId);
  if (!n) throw err(404, "Note not found.");
  await ownRoom(pool, owner, n.room_id);
  await pool.request().input("id", sql.Int, n.id).input("d", sql.Bit, downloadable ? 1 : 0).query(`UPDATE live_notes SET downloadable = @d WHERE id = @id`);
  return { id: n.id, downloadable: !!downloadable };
}
async function deleteNote(pool, owner, noteId) {
  const n = await noteMeta(pool, noteId);
  if (!n) throw err(404, "Note not found.");
  await ownRoom(pool, owner, n.room_id);
  await pool.request().input("id", sql.Int, n.id).query(`DELETE FROM live_notes WHERE id = @id`);
}

/* ---------------- public learners ---------------- */
const learnerView = (l) => (l ? { id: l.id, phone: l.phone, name: l.name, email: l.email || "", guardianName: l.guardian_name || "", level: l.level || "", status: l.status, createdAt: iso(l.created_at) } : null);
async function learnerById(pool, id) {
  const r = await pool.request().input("id", sql.Int, id).query(`SELECT TOP 1 * FROM live_learners WHERE id = @id`);
  return r.recordset?.[0] || null;
}
async function signupLearner(pool, body) {
  const b = body || {};
  const phone = R.msisdn(b.phone);
  const name = R.str(b.name, 120);
  const email = R.str(b.email, 254).toLowerCase();
  const pw = String(b.password || "");
  if (name.length < 3) throw err(400, "Enter the learner's full name.");
  if (!phone) throw err(400, "Enter a Safaricom or Airtel number, e.g. 0712 345 678.");
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw err(400, "That email address does not look right.");
  if (pw.length < 8 || !/[A-Za-z]/.test(pw) || !/\d/.test(pw)) throw err(400, "Use a password of at least 8 characters with letters and numbers.");
  if (!b.terms) throw err(400, "Accept the terms to continue.");
  const hash = await bcrypt.hash(pw, 10);
  try {
    const r = await pool.request().input("p", sql.NVarChar(16), phone).input("n", sql.NVarChar(120), name).input("e", sql.NVarChar(254), email || null)
      .input("g", sql.NVarChar(120), R.str(b.guardianName, 120) || null).input("l", sql.NVarChar(40), R.str(b.level, 40) || null).input("h", sql.NVarChar(200), hash)
      .query(`INSERT INTO live_learners (phone, name, email, guardian_name, level, password_hash) OUTPUT INSERTED.* VALUES (@p, @n, @e, @g, @l, @h)`);
    return r.recordset?.[0];
  } catch (e) {
    if (/UX_live_learners_phone|duplicate key/i.test(e.message || "")) throw err(409, "This phone number already has an account. Sign in instead.");
    throw e;
  }
}
async function loginLearner(pool, phoneIn, password, now = new Date()) {
  const phone = R.msisdn(phoneIn);
  if (!phone || !password) throw err(400, "Enter your phone number and password.");
  const r = await pool.request().input("p", sql.NVarChar(16), phone).query(`SELECT TOP 1 * FROM live_learners WHERE phone = @p`);
  const l = r.recordset?.[0];
  if (!l) throw err(401, "Wrong phone number or password.");
  if (l.status !== "active") throw err(403, "This account is suspended. Contact Doravo.");
  if (l.locked_until && new Date(l.locked_until) > now) throw err(429, "Too many wrong passwords. Try again in 15 minutes.");
  const ok = await bcrypt.compare(String(password), l.password_hash || "");
  if (!ok) {
    const fails = (l.failed_logins || 0) + 1;
    await pool.request().input("id", sql.Int, l.id).input("f", sql.Int, fails >= 5 ? 0 : fails).input("lu", sql.DateTime2, fails >= 5 ? new Date(now.getTime() + 15 * 60000) : null)
      .query(`UPDATE live_learners SET failed_logins = @f, locked_until = @lu WHERE id = @id`);
    throw err(401, "Wrong phone number or password.");
  }
  await pool.request().input("id", sql.Int, l.id).query(`UPDATE live_learners SET failed_logins = 0, locked_until = NULL, last_login_at = SYSUTCDATETIME() WHERE id = @id`);
  return l;
}
async function updateLearner(pool, id, body) {
  const name = R.str(body.name, 120);
  if (name.length < 3) throw err(400, "Enter the learner's full name.");
  await pool.request().input("id", sql.Int, id).input("n", sql.NVarChar(120), name).input("g", sql.NVarChar(120), R.str(body.guardianName, 120) || null)
    .input("l", sql.NVarChar(40), R.str(body.level, 40) || null).input("e", sql.NVarChar(254), R.str(body.email, 254).toLowerCase() || null)
    .query(`UPDATE live_learners SET name = @n, guardian_name = @g, level = @l, email = @e WHERE id = @id`);
  return learnerView(await learnerById(pool, id));
}

/* ---------------- catalog (public classes) ---------------- */
async function catalog(pool, q = {}, now = new Date()) {
  const req = pool.request().input("now", sql.DateTime2, now);
  const where = ["r.scope = 'public'", "r.status = 'open'"];
  if (q.q) { req.input("q", sql.NVarChar(120), `%${R.str(q.q, 100)}%`); where.push("(r.title LIKE @q OR r.subject LIKE @q OR r.owner_name LIKE @q OR r.description LIKE @q)"); }
  if (q.subject) { req.input("su", sql.NVarChar(80), R.str(q.subject, 80)); where.push("r.subject = @su"); }
  if (q.level) { req.input("lv", sql.NVarChar(40), R.str(q.level, 40)); where.push("r.level = @lv"); }
  if (q.free === "1") where.push("r.price = 0");
  const order = q.sort === "price" ? "r.price ASC" : q.sort === "rating" ? "CASE WHEN r.rating_count = 0 THEN 0 ELSE CAST(r.rating_sum AS FLOAT) / r.rating_count END DESC" : "CASE WHEN n.next_at IS NULL THEN 1 ELSE 0 END, n.next_at";
  const r = await req.query(`SELECT TOP 120 r.*, n.next_at, n.next_status,
      (SELECT COUNT(DISTINCT a.member_key) FROM live_access a WHERE a.room_id = r.id AND a.status = 'active' AND a.session_id IS NULL AND a.source <> 'trial' AND (a.expires_at IS NULL OR a.expires_at > @now)) AS seats_taken
    FROM live_rooms r
    OUTER APPLY (SELECT TOP 1 s.starts_at AS next_at, s.status AS next_status FROM live_sessions s WHERE s.room_id = r.id AND s.status IN ('scheduled','live') ORDER BY s.starts_at) n
    WHERE ${where.join(" AND ")} ORDER BY ${order}`);
  return (r.recordset || []).map((row) => ({ ...roomView(row, { seatsTaken: row.seats_taken || 0 }), nextAt: iso(row.next_at), liveNow: row.next_status === "live" }));
}
async function publicRoom(pool, idOrCode, member = null, now = new Date()) {
  const room = /^\d+$/.test(String(idOrCode)) ? await roomRow(pool, Number(idOrCode)) : await roomByCode(pool, idOrCode);
  if (!room || room.scope !== "public" || !["open", "closed"].includes(room.status)) throw err(404, "Class not found.");
  const [sessions, notes, ratings, taken] = await Promise.all([
    listSessions(pool, room.id), listNotes(pool, room.id),
    pool.request().input("id", sql.Int, room.id).query(`SELECT TOP 30 stars, comment, member_name, created_at FROM live_ratings WHERE room_id = @id AND hidden = 0 ORDER BY id DESC`),
    seatsTaken(pool, room.id, now),
  ]);
  const out = { room: roomView(room, { seatsTaken: taken }), sessions: sessions.filter((s) => s.status !== "cancelled").slice(-40),
    notes: notes.map((n) => ({ id: n.id, name: n.name, kind: n.kind, size: n.size })),
    ratings: (ratings.recordset || []).map((x) => ({ stars: x.stars, comment: x.comment || "", name: firstName(x.member_name), at: iso(x.created_at) })) };
  if (member) out.me = await memberState(pool, room, member, now);
  return out;
}
const firstName = (n) => String(n || "Learner").trim().split(/\s+/)[0];

async function accessRows(pool, roomId, memberKey) {
  const r = await pool.request().input("r", sql.Int, roomId).input("m", sql.NVarChar(80), memberKey)
    .query(`SELECT id, room_id, session_id, member_key, source, expires_at, status, order_id, created_at FROM live_access WHERE room_id = @r AND member_key = @m`);
  return r.recordset || [];
}
async function memberState(pool, room, member, now = new Date()) {
  const key = R.memberKey(member);
  const rows = await accessRows(pool, room.id, key);
  const live = rows.filter((a) => R.accessLive(a, now));
  const whole = live.find((a) => a.session_id == null);
  const rated = await pool.request().input("r", sql.Int, room.id).input("m", sql.NVarChar(80), key).query(`SELECT TOP 1 stars, comment FROM live_ratings WHERE room_id = @r AND member_key = @m`);
  return {
    enrolled: !!whole, source: whole ? whole.source : null, expiresAt: whole ? iso(whole.expires_at) : null,
    sessionIds: live.filter((a) => a.session_id != null).map((a) => a.session_id),
    usedTrial: rows.some((a) => a.source === "trial"),
    myRating: rated.recordset?.[0] ? { stars: rated.recordset[0].stars, comment: rated.recordset[0].comment || "" } : null,
  };
}

async function grantAccess(pool, { room, member, memberName, phone, source, orderId = null, sessionId = null, expiresAt = null }) {
  const key = R.memberKey(member);
  if (sessionId == null) {
    const upd = await pool.request().input("r", sql.Int, room.id).input("m", sql.NVarChar(80), key).input("s", sql.NVarChar(10), source).input("o", sql.Int, orderId).input("e", sql.DateTime2, expiresAt)
      .query(`UPDATE live_access SET status = 'active', source = @s, order_id = COALESCE(@o, order_id), expires_at = @e, updated_at = SYSUTCDATETIME()
              OUTPUT INSERTED.id WHERE room_id = @r AND member_key = @m AND session_id IS NULL`);
    if (upd.recordset?.length) return upd.recordset[0].id;
  }
  const r = await pool.request().input("r", sql.Int, room.id).input("se", sql.Int, sessionId).input("m", sql.NVarChar(80), key).input("n", sql.NVarChar(120), memberName || null)
    .input("p", sql.NVarChar(16), phone || null).input("s", sql.NVarChar(10), source).input("o", sql.Int, orderId).input("e", sql.DateTime2, expiresAt)
    .query(`INSERT INTO live_access (room_id, session_id, member_key, member_name, member_phone, source, order_id, expires_at) OUTPUT INSERTED.id VALUES (@r, @se, @m, @n, @p, @s, @o, @e)`);
  return r.recordset?.[0]?.id;
}
async function enrolFree(pool, roomId, member, now = new Date()) {
  const room = await roomRow(pool, roomId);
  if (!room || room.scope !== "public" || room.status !== "open") throw err(404, "This class is not open for enrolment.");
  if (Number(room.price) > 0) throw err(409, "This class is paid. Pay with M-Pesa to enrol.");
  const key = R.memberKey(member);
  const rows = await accessRows(pool, room.id, key);
  if (rows.some((a) => R.accessLive(a, now) && a.session_id == null)) return { already: true };
  if (await seatsTaken(pool, room.id, now) >= room.max_seats) throw err(409, "This class is full.");
  await grantAccess(pool, { room, member, memberName: member.name, phone: member.phone, source: "free" });
  await audit(pool, key, "enrol.free", "room", room.id, null);
  return { already: false, room };
}
async function leaveClass(pool, roomId, member) {
  const key = R.memberKey(member);
  await pool.request().input("r", sql.Int, roomId).input("m", sql.NVarChar(80), key)
    .query(`UPDATE live_access SET status = 'revoked', updated_at = SYSUTCDATETIME() WHERE room_id = @r AND member_key = @m AND source = 'free'`);
}
async function claimTrial(pool, roomId, sessionId, member, now = new Date()) {
  const room = await roomRow(pool, roomId);
  const session = sessionId ? await sessionRow(pool, sessionId) : null;
  const key = R.memberKey(member);
  const rows = await accessRows(pool, roomId, key);
  const p = R.trialProblem({ room, session, access: rows, everTrial: rows.some((a) => a.source === "trial"), now });
  if (p) throw err(409, p);
  await grantAccess(pool, { room, member, memberName: member.name, phone: member.phone, source: "trial", sessionId: session.id });
  await audit(pool, key, "enrol.trial", "session", session.id, null);
  return { room, session: sessionView(session) };
}

/* ---------------- orders (M-Pesa) ---------------- */
/* deps: { stkPush, callbackUrl, wallet?, settings? }. update 71: with a wallet the learner types the amount
   (at least price − wallet) or pays from the wallet. */
async function startOrder(pool, { roomId, sessionId = null, member, phone, amount = null, useWallet = false }, deps, now = new Date()) {
  const W = deps.wallet ? require("../wallet/service") : null;
  const room = await roomRow(pool, roomId);
  const session = sessionId ? await sessionRow(pool, sessionId) : null;
  const key = R.memberKey(member);
  const rows = room ? await accessRows(pool, room.id, key) : [];
  const p = R.purchaseProblem({ room, session, access: rows, seatsTaken: room ? await seatsTaken(pool, room.id, now) : 0, now });
  if (p) throw err(409, p);
  const price = R.money(room.price);
  const owner = W ? require("../wallet/rules").owner("live", key, member.name || null) : null;
  const plan = W ? await W.planFor(deps.wallet, owner, { price: Math.ceil(price), amount, useWallet }) : { mode: "mpesa", amount: Math.ceil(price) };
  const msisdn = plan.mode === "mpesa" ? R.msisdn(phone) : null;
  if (plan.mode === "mpesa" && !msisdn) throw err(400, "Enter the M-Pesa number that will pay (e.g. 0712 345 678).");
  const ins = await pool.request().input("r", sql.Int, room.id).input("se", sql.Int, room.billing === "session" ? session.id : null).input("m", sql.NVarChar(80), key)
    .input("n", sql.NVarChar(120), member.name || null).input("ph", sql.NVarChar(16), msisdn || "").input("a", sql.Decimal(10, 2), price).input("pa", sql.Decimal(10, 2), plan.mode === "mpesa" ? plan.amount : 0)
    .query(`INSERT INTO live_orders (room_id, session_id, member_key, member_name, phone, amount, pay_amount, status) OUTPUT INSERTED.id VALUES (@r, @se, @m, @n, @ph, @a, @pa, 'pending')`);
  const orderId = ins.recordset?.[0]?.id;
  if (plan.mode === "wallet") {
    const settings = deps.settings || await getSettings(pool);
    const r = await W.payFromWallet({ wallet: deps.wallet, owner, area: "live", ref: `order:${orderId}`, price: Math.ceil(price), actor: key, label: room.title,
      complete: (amt) => completePayment(pool, orderId, { amount: amt, confirmedBy: "wallet" }, settings) });
    await audit(pool, key, "order.wallet", "order", orderId, { room: room.id, amount: price });
    return { orderId, status: "paid", amount: price, paidFrom: "wallet", balance: r.balance, message: `Paid from your Doravo wallet. You are enrolled in "${room.title}".` };
  }
  try {
    const out = await deps.stkPush("market", { phone: msisdn, amount: plan.amount, accountRef: `DCL${orderId}`, description: `Doravo class ${room.id}`.slice(0, 13), callbackUrl: deps.callbackUrl });
    await pool.request().input("id", sql.Int, orderId).input("co", sql.NVarChar(80), out.checkoutRequestId || null).input("me", sql.NVarChar(80), out.merchantRequestId || null)
      .query(`UPDATE live_orders SET checkout_request_id = @co, merchant_request_id = @me, updated_at = SYSUTCDATETIME() WHERE id = @id`);
    await audit(pool, key, "order.started", "order", orderId, { room: room.id, amount: price, prompt: plan.amount });
    return { orderId, status: "pending", amount: price, payAmount: plan.amount, message: out.customerMessage || "Check your phone and enter your M-Pesa PIN." };
  } catch (e) {
    await pool.request().input("id", sql.Int, orderId).input("f", sql.NVarChar(300), String(e.message || "M-Pesa error").slice(0, 300))
      .query(`UPDATE live_orders SET status = 'failed', failure_reason = @f, updated_at = SYSUTCDATETIME() WHERE id = @id`);
    throw err(e.status === 503 ? 503 : 502, e.status === 503 ? "M-Pesa payments are not set up yet. Ask Doravo." : `M-Pesa could not send the prompt: ${e.message}`);
  }
}
async function orderById(pool, id) {
  const r = await pool.request().input("id", sql.Int, id).query(`SELECT TOP 1 * FROM live_orders WHERE id = @id`);
  return r.recordset?.[0] || null;
}
/* Record a payment (from the STK callback or a Finance confirmation). Idempotent.
   update 71: with { wallet } the M-Pesa money goes into the learner's wallet and the price is taken from it. */
async function completePayment(pool, orderId, { receipt, amount, paidAt, confirmedBy, wallet }, settings) {
  if (wallet) {
    const o = await orderById(pool, orderId);
    if (!o) return { ok: false, reason: "order not found" };
    if (o.status === "paid") return { ok: true, already: true, orderId: o.id };
    const W = require("../wallet/service");
    const owner = require("../wallet/rules").owner("live", o.member_key, o.member_name || null);
    const paid = amount == null ? Number(o.pay_amount != null && Number(o.pay_amount) > 0 ? o.pay_amount : o.amount) : Number(amount);
    return W.settle({ wallet, owner, area: "live", ref: `order:${o.id}`, price: Math.ceil(Number(o.amount)), paid, receipt, actor: confirmedBy || "mpesa", label: `live class order DCL${o.id}`,
      complete: (amt) => completePayment(pool, o.id, { receipt, amount: amt, paidAt, confirmedBy }, settings),
      fail: (msg) => pool.request().input("id", sql.Int, o.id).input("f", sql.NVarChar(300), msg.slice(0, 300))
        .query(`UPDATE live_orders SET status = 'failed', failure_reason = @f, updated_at = SYSUTCDATETIME() WHERE id = @id AND status <> 'paid'`) });
  }
  const o = await orderById(pool, orderId);
  if (!o) return { ok: false, reason: "order not found" };
  if (o.status === "paid") return { ok: true, already: true, orderId: o.id };
  if (o.status === "refunded") return { ok: false, reason: "order was refunded" };
  const room = await roomRow(pool, o.room_id);
  if (!room) return { ok: false, reason: "class missing" };
  const paid = amount == null ? Number(o.amount) : Number(amount);
  if (paid + 0.001 < Math.ceil(Number(o.amount))) {
    await pool.request().input("id", sql.Int, o.id).input("f", sql.NVarChar(300), `Paid KSh ${paid}, expected KSh ${o.amount}. Doravo Finance will check.`)
      .query(`UPDATE live_orders SET status = 'failed', failure_reason = @f, updated_at = SYSUTCDATETIME() WHERE id = @id AND status <> 'paid'`);
    await audit(pool, confirmedBy || "mpesa", "order.underpaid", "order", o.id, { paid, expected: Number(o.amount), receipt });
    return { ok: false, reason: "underpaid" };
  }
  const at = paidAt ? new Date(paidAt) : new Date();
  const s = R.split(o.amount, settings.commissionPct);
  try {
    const r = await pool.request().input("id", sql.Int, o.id).input("rc", sql.NVarChar(40), receipt ? String(receipt).slice(0, 40) : null).input("pa", sql.Decimal(10, 2), paid)
      .input("at", sql.DateTime2, at).input("by", sql.NVarChar(120), confirmedBy || null)
      .query(`UPDATE live_orders SET status = 'paid', mpesa_receipt = @rc, paid_amount = @pa, paid_at = @at, confirmed_by = @by, failure_reason = NULL, updated_at = SYSUTCDATETIME()
              OUTPUT INSERTED.id WHERE id = @id AND status IN ('pending','failed','cancelled')`);
    if (!r.recordset?.length) return { ok: true, already: true, orderId: o.id };
  } catch (e) {
    if (/UX_live_orders_receipt|duplicate key/i.test(e.message || "")) return { ok: false, reason: "receipt already used on another order" };
    throw e;
  }
  // access: extend from the current expiry for monthly classes
  const member = R.parseKey(o.member_key);
  const rows = await accessRows(pool, room.id, o.member_key);
  const whole = rows.find((a) => a.session_id == null && a.status === "active" && a.source !== "trial");
  const g = R.grantFor(room, { sessionId: o.session_id, currentExpiry: whole ? whole.expires_at : null, paidAt: at });
  await grantAccess(pool, { room, member, memberName: o.member_name, phone: o.phone, source: "paid", orderId: o.id, sessionId: g.sessionId, expiresAt: g.expiresAt });
  if (room.contributor_id) {
    try {
      await pool.request().input("o", sql.Int, o.id).input("c", sql.Int, room.contributor_id).input("r", sql.Int, room.id).input("g", sql.Decimal(10, 2), s.gross)
        .input("cm", sql.Decimal(10, 2), s.commission).input("n", sql.Decimal(10, 2), s.net).input("pct", sql.Decimal(5, 2), settings.commissionPct).input("av", sql.DateTime2, R.addDays(at, settings.holdDays))
        .query(`INSERT INTO live_earnings (order_id, contributor_id, room_id, gross, commission, net, commission_pct, status, available_at) VALUES (@o, @c, @r, @g, @cm, @n, @pct, 'held', @av)`);
    } catch (e) { if (!/UX_live_earnings_order|duplicate key/i.test(e.message || "")) throw e; }
  }
  await audit(pool, confirmedBy || "mpesa", "order.paid", "order", o.id, { receipt, amount: paid });
  await notice(pool, o.member_key, `Payment received (KSh ${paid}). You are enrolled in "${room.title}".`, `/learn/class/${room.id}`);
  return { ok: true, already: false, orderId: o.id, room, order: o, split: s };
}
async function handleStkCallback(pool, parsed, settings, wallet = null) {
  if (!parsed || !parsed.checkoutRequestId) return { ok: false, reason: "not an STK callback" };
  const r = await pool.request().input("co", sql.NVarChar(80), parsed.checkoutRequestId).query(`SELECT TOP 1 id, status FROM live_orders WHERE checkout_request_id = @co`);
  const o = r.recordset?.[0];
  if (!o) return { ok: false, reason: "unknown checkout id" };
  if (parsed.state !== "success") {
    await pool.request().input("id", sql.Int, o.id).input("st", sql.NVarChar(12), parsed.state === "cancelled" ? "cancelled" : "failed").input("f", sql.NVarChar(300), String(parsed.resultDesc || "").slice(0, 300))
      .query(`UPDATE live_orders SET status = @st, failure_reason = @f, updated_at = SYSUTCDATETIME() WHERE id = @id AND status = 'pending'`);
    return { ok: true, state: parsed.state, orderId: o.id };
  }
  return completePayment(pool, o.id, { receipt: parsed.receipt, amount: parsed.amount, paidAt: parsed.paidAt, confirmedBy: null, wallet }, settings);
}
/* The payer's view of one order. A status query may mark a pending order failed/cancelled, never paid. */
async function orderStatus(pool, memberKey, id, deps = {}, now = new Date()) {
  let o = await orderById(pool, id);
  if (!o || o.member_key !== memberKey) throw err(404, "Payment not found.");
  if (o.status === "pending" && o.checkout_request_id && deps.stkQuery && now - new Date(o.created_at) > 25000) {
    try {
      const q = await deps.stkQuery("market", o.checkout_request_id);
      if (q && (q.state === "failed" || q.state === "cancelled")) {
        await pool.request().input("id", sql.Int, o.id).input("st", sql.NVarChar(12), q.state).input("f", sql.NVarChar(300), String(q.resultDesc || "").slice(0, 300))
          .query(`UPDATE live_orders SET status = @st, failure_reason = @f, updated_at = SYSUTCDATETIME() WHERE id = @id AND status = 'pending'`);
        o = await orderById(pool, id);
      }
    } catch { /* the query is only a hint */ }
  }
  if (o.status === "pending" && now - new Date(o.created_at) > 10 * 60000) {
    await pool.request().input("id", sql.Int, o.id).query(`UPDATE live_orders SET status = 'failed', failure_reason = 'No answer from M-Pesa. If money left your phone, send the M-Pesa message to Doravo.', updated_at = SYSUTCDATETIME() WHERE id = @id AND status = 'pending'`);
    o = await orderById(pool, id);
  }
  return { id: o.id, status: o.status, amount: Number(o.amount), receipt: o.mpesa_receipt || "", failureReason: o.failure_reason || "", roomId: o.room_id };
}
async function memberOrders(pool, memberKey) {
  const r = await pool.request().input("m", sql.NVarChar(80), memberKey).query(`SELECT TOP 200 o.id, o.room_id, o.session_id, o.amount, o.status, o.mpesa_receipt, o.phone, o.paid_at, o.created_at, r.title
    FROM live_orders o LEFT JOIN live_rooms r ON r.id = o.room_id WHERE o.member_key = @m ORDER BY o.id DESC`);
  return (r.recordset || []).map((o) => ({ id: o.id, roomId: o.room_id, title: o.title || "", amount: Number(o.amount), status: o.status, receipt: o.mpesa_receipt || "", phone: o.phone, paidAt: iso(o.paid_at), at: iso(o.created_at) }));
}

/* Classes a learner / student can enter (public access rows) with their next lesson. */
async function myPublicClasses(pool, memberKey, now = new Date()) {
  const r = await pool.request().input("m", sql.NVarChar(80), memberKey).input("now", sql.DateTime2, now)
    .query(`SELECT r.*, a.session_id AS a_session, a.source AS a_source, a.expires_at AS a_expires, n.next_at, n.next_id, n.next_status
      FROM live_access a JOIN live_rooms r ON r.id = a.room_id
      OUTER APPLY (SELECT TOP 1 s.starts_at AS next_at, s.id AS next_id, s.status AS next_status FROM live_sessions s
                   WHERE s.room_id = r.id AND s.status IN ('scheduled','live') AND (a.session_id IS NULL OR s.id = a.session_id)
                   ORDER BY CASE WHEN s.status = 'live' THEN 0 ELSE 1 END, s.starts_at) n
      WHERE a.member_key = @m AND a.status = 'active' AND (a.expires_at IS NULL OR a.expires_at > @now) AND r.status IN ('open','closed')
      ORDER BY CASE WHEN n.next_status = 'live' THEN 0 ELSE 1 END, n.next_at`);
  const seen = new Map();
  for (const row of r.recordset || []) {
    const cur = seen.get(row.id);
    const item = { ...roomView(row), access: { source: row.a_source, sessionId: row.a_session, expiresAt: iso(row.a_expires) },
      next: row.next_id ? { id: row.next_id, startsAt: iso(row.next_at), status: row.next_status } : null };
    if (!cur || (item.next && (!cur.next || item.next.status === "live"))) seen.set(row.id, item);
  }
  return [...seen.values()];
}

/* School classrooms a student may enter (audience = their class or them). */
async function schoolRoomsForStudent(pool, tenant, student, now = new Date()) {
  const r = await pool.request().input("t", sql.NVarChar(64), R.tenantKey(tenant)).query(`SELECT r.*, n.next_at, n.next_id, n.next_status
      FROM live_rooms r
      OUTER APPLY (SELECT TOP 1 s.starts_at AS next_at, s.id AS next_id, s.status AS next_status FROM live_sessions s WHERE s.room_id = r.id AND s.status IN ('scheduled','live')
                   ORDER BY CASE WHEN s.status = 'live' THEN 0 ELSE 1 END, s.starts_at) n
      WHERE r.scope = 'school' AND r.tenant = @t AND r.status = 'open'`);
  return (r.recordset || []).map((row) => ({ row: hydrateRoom(row), next: row.next_id ? { id: row.next_id, startsAt: iso(row.next_at), status: row.next_status } : null }))
    .filter(({ row }) => R.roleInRoom(row, { kind: "student", tenant, id: student.id, className: student.className }, [], null, now) === "member")
    .map(({ row, next }) => ({ ...roomView(row), next }))
    .sort((a, b) => (a.next?.status === "live" ? -1 : 0) - (b.next?.status === "live" ? -1 : 0) || String(a.next?.startsAt || "9").localeCompare(String(b.next?.startsAt || "9")));
}

/* ---------------- attendance ---------------- */
async function heartbeat(pool, { session, memberKey, name, role }, now = new Date()) {
  const cur = await pool.request().input("s", sql.Int, session.id).input("m", sql.NVarChar(80), memberKey)
    .query(`SELECT TOP 1 id, last_seen, seconds, joins FROM live_attendance WHERE session_id = @s AND member_key = @m`);
  const row = cur.recordset?.[0];
  if (!row) {
    try {
      await pool.request().input("s", sql.Int, session.id).input("r", sql.Int, session.room_id).input("m", sql.NVarChar(80), memberKey).input("n", sql.NVarChar(120), name || null)
        .input("ro", sql.NVarChar(10), role || "member").input("now", sql.DateTime2, now)
        .query(`INSERT INTO live_attendance (session_id, room_id, member_key, member_name, role, first_join, last_seen) VALUES (@s, @r, @m, @n, @ro, @now, @now)`);
    } catch (e) { if (!/UX_live_attendance|duplicate key/i.test(e.message || "")) throw e; }
    return { seconds: 0, credited: 0, firstTime: true };
  }
  const add = R.heartbeatSeconds(row.last_seen, now);
  await pool.request().input("id", sql.Int, row.id).input("a", sql.Int, add).input("j", sql.Int, add === 0 ? 1 : 0).input("now", sql.DateTime2, now)
    .query(`UPDATE live_attendance SET seconds = seconds + @a, joins = joins + @j, last_seen = @now WHERE id = @id`);
  return { seconds: (row.seconds || 0) + add, credited: add, firstTime: false };
}
async function wasInSession(pool, sessionId, memberKey) {
  const r = await pool.request().input("s", sql.Int, sessionId).input("m", sql.NVarChar(80), memberKey).query(`SELECT TOP 1 id FROM live_attendance WHERE session_id = @s AND member_key = @m`);
  return !!r.recordset?.length;
}
async function updatePeak(pool, sessionId, count) {
  await pool.request().input("id", sql.Int, sessionId).input("c", sql.Int, count).query(`UPDATE live_sessions SET peak = @c WHERE id = @id AND peak < @c`);
}
async function attendance(pool, sessionId) {
  const s = await sessionRow(pool, sessionId);
  if (!s) throw err(404, "Lesson not found.");
  const r = await pool.request().input("s", sql.Int, s.id).query(`SELECT member_key, member_name, role, first_join, last_seen, seconds, joins FROM live_attendance WHERE session_id = @s`);
  const sum = R.attendanceSummary(r.recordset || [], s.duration_min);
  return { session: sessionView(s), ...sum, rows: sum.rows.map((x) => ({ ...x, firstJoin: iso(x.firstJoin), lastSeen: iso(x.lastSeen) })) };
}
/* ---------------- suspensions (teacher removed a student from this lesson) ---------------- */
async function suspendMember(pool, { sessionId, roomId, memberKey, memberName = null, reason = null, by = null }) {
  await pool.request().input("s", sql.Int, sessionId).input("r", sql.Int, roomId).input("m", sql.NVarChar(80), memberKey)
    .input("n", sql.NVarChar(120), memberName || null).input("re", sql.NVarChar(300), reason || "Removed by the teacher").input("by", sql.NVarChar(120), by || null)
    .query(`IF EXISTS (SELECT 1 FROM live_removals WHERE session_id = @s AND member_key = @m)
              UPDATE live_removals SET member_name = COALESCE(@n, member_name), reason = @re, removed_by = @by, created_at = SYSUTCDATETIME() WHERE session_id = @s AND member_key = @m
            ELSE
              INSERT INTO live_removals (session_id, room_id, member_key, member_name, reason, removed_by) VALUES (@s, @r, @m, @n, @re, @by)`);
  return removalFor(pool, sessionId, memberKey);
}
async function removalFor(pool, sessionId, memberKey) {
  try {
    const r = await pool.request().input("s", sql.Int, sessionId).input("m", sql.NVarChar(80), memberKey)
      .query(`SELECT TOP 1 session_id, room_id, member_key, member_name, reason, removed_by, created_at FROM live_removals WHERE session_id = @s AND member_key = @m`);
    const row = r.recordset?.[0];
    return row ? { sessionId: row.session_id, roomId: row.room_id, memberKey: row.member_key, name: row.member_name || "", reason: row.reason || "", by: row.removed_by || "", at: iso(row.created_at) } : null;
  } catch { return null; }
}
async function listRemovals(pool, sessionId) {
  try {
    const r = await pool.request().input("s", sql.Int, sessionId)
      .query(`SELECT member_key, member_name, reason, removed_by, created_at FROM live_removals WHERE session_id = @s ORDER BY id DESC`);
    return (r.recordset || []).map((x) => ({ memberKey: x.member_key, name: x.member_name || x.member_key, reason: x.reason || "", by: x.removed_by || "", at: iso(x.created_at) }));
  } catch { return []; }
}
async function clearRemoval(pool, sessionId, memberKey) {
  await pool.request().input("s", sql.Int, sessionId).input("m", sql.NVarChar(80), memberKey)
    .query(`DELETE FROM live_removals WHERE session_id = @s AND member_key = @m`);
}

async function roomMembers(pool, roomId, now = new Date()) {
  const r = await pool.request().input("r", sql.Int, roomId).query(`SELECT member_key, member_name, member_phone, source, session_id, expires_at, status, created_at FROM live_access WHERE room_id = @r ORDER BY id DESC`);
  return (r.recordset || []).map((a) => ({ memberKey: a.member_key, name: a.member_name || "", phone: a.member_phone ? `${String(a.member_phone).slice(0, 6)}***${String(a.member_phone).slice(-2)}` : "",
    source: a.source, sessionId: a.session_id, expiresAt: iso(a.expires_at), active: R.accessLive(a, now), at: iso(a.created_at) }));
}
async function memberKeysOfRoom(pool, roomId, { sessionId = null } = {}, now = new Date()) {
  const r = await pool.request().input("r", sql.Int, roomId).query(`SELECT member_key, session_id, expires_at, status FROM live_access WHERE room_id = @r AND status = 'active'`);
  return [...new Set((r.recordset || []).filter((a) => R.accessLive(a, now) && (a.session_id == null || a.session_id === sessionId)).map((a) => a.member_key))];
}

/* ---------------- ratings ---------------- */
async function rateRoom(pool, roomId, member, body) {
  const key = R.memberKey(member);
  const stars = R.int(body && body.stars, 1, 5, 0);
  if (!stars) throw err(400, "Choose 1 to 5 stars.");
  const attended = await pool.request().input("r", sql.Int, roomId).input("m", sql.NVarChar(80), key).query(`SELECT TOP 1 id FROM live_attendance WHERE room_id = @r AND member_key = @m`);
  if (!attended.recordset?.length) throw err(403, "You can rate a class after attending a lesson.");
  const comment = R.text(body.comment, 1000) || null;
  const prev = await pool.request().input("r", sql.Int, roomId).input("m", sql.NVarChar(80), key).query(`SELECT TOP 1 id, stars FROM live_ratings WHERE room_id = @r AND member_key = @m`);
  if (prev.recordset?.length) {
    const old = prev.recordset[0];
    await pool.request().input("id", sql.Int, old.id).input("s", sql.Int, stars).input("c", sql.NVarChar(1000), comment).query(`UPDATE live_ratings SET stars = @s, comment = @c WHERE id = @id`);
    await pool.request().input("r", sql.Int, roomId).input("d", sql.Int, stars - old.stars).query(`UPDATE live_rooms SET rating_sum = rating_sum + @d WHERE id = @r`);
  } else {
    await pool.request().input("r", sql.Int, roomId).input("m", sql.NVarChar(80), key).input("n", sql.NVarChar(120), member.name || null).input("s", sql.Int, stars).input("c", sql.NVarChar(1000), comment)
      .query(`INSERT INTO live_ratings (room_id, member_key, member_name, stars, comment) VALUES (@r, @m, @n, @s, @c)`);
    await pool.request().input("r", sql.Int, roomId).input("s", sql.Int, stars).query(`UPDATE live_rooms SET rating_sum = rating_sum + @s, rating_count = rating_count + 1 WHERE id = @r`);
  }
  return { stars, comment: comment || "" };
}

/* ---------------- teacher earnings ---------------- */
async function earnings(pool, contributorId, now = new Date()) {
  const e = await pool.request().input("c", sql.Int, contributorId).query(`SELECT TOP 500 e.id, e.order_id, e.room_id, e.gross, e.commission, e.net, e.status, e.available_at, e.payout_id, e.created_at, r.title
    FROM live_earnings e LEFT JOIN live_rooms r ON r.id = e.room_id WHERE e.contributor_id = @c ORDER BY e.id DESC`);
  const p = await pool.request().input("c", sql.Int, contributorId).query(`SELECT id, month, amount, sales, phone, status, receipt, paid_at FROM live_payouts WHERE contributor_id = @c ORDER BY id DESC`);
  const rows = e.recordset || [];
  return {
    balances: R.balances(rows, now),
    sales: rows.map((r) => ({ id: r.id, roomId: r.room_id, title: r.title || "", gross: Number(r.gross), commission: Number(r.commission), net: Number(r.net),
      status: r.status === "held" && new Date(r.available_at) <= now ? (r.payout_id ? "in_payout" : "available") : r.status, availableAt: iso(r.available_at), at: iso(r.created_at) })),
    payouts: (p.recordset || []).map((x) => ({ id: x.id, month: x.month, amount: Number(x.amount), sales: x.sales, phone: x.phone, status: x.status, receipt: x.receipt || "", paidAt: iso(x.paid_at) })),
  };
}

/* ---------------- school office ---------------- */
async function schoolOverview(pool, tenant, now = new Date()) {
  const t = R.tenantKey(tenant);
  const rooms = await pool.request().input("t", sql.NVarChar(64), t).query(`SELECT r.*,
      (SELECT COUNT(1) FROM live_sessions s WHERE s.room_id = r.id AND s.status = 'ended') AS done_count,
      (SELECT COUNT(1) FROM live_sessions s WHERE s.room_id = r.id AND s.status IN ('scheduled','live')) AS upcoming_count
    FROM live_rooms r WHERE r.scope = 'school' AND r.tenant = @t ORDER BY r.updated_at DESC`);
  const sessions = await pool.request().input("t", sql.NVarChar(64), t).input("from", sql.DateTime2, R.addDays(now, -60))
    .query(`SELECT TOP 400 s.id, s.room_id, s.title, s.starts_at, s.duration_min, s.status, s.started_at, s.ended_at, s.peak, r.title AS room_title, r.owner_name, r.subject,
      (SELECT COUNT(1) FROM live_attendance a WHERE a.session_id = s.id AND a.role <> 'host') AS attendees,
      (SELECT ISNULL(SUM(a.seconds), 0) FROM live_attendance a WHERE a.session_id = s.id AND a.role <> 'host') AS seconds
      FROM live_sessions s JOIN live_rooms r ON r.id = s.room_id
      WHERE r.scope = 'school' AND r.tenant = @t AND s.starts_at >= @from ORDER BY s.starts_at DESC`);
  const list = sessions.recordset || [];
  const ended = list.filter((s) => s.status === "ended");
  return {
    rooms: (rooms.recordset || []).map((row) => ({ ...roomView(row, { host: true }), lessonsDone: row.done_count || 0, upcoming: row.upcoming_count || 0 })),
    sessions: list.map((s) => ({ id: s.id, roomId: s.room_id, roomTitle: s.room_title, teacher: s.owner_name || "", subject: s.subject || "", title: s.title || "", startsAt: iso(s.starts_at),
      durationMin: s.duration_min, status: s.status, peak: s.peak || 0, attendees: s.attendees || 0, minutes: Math.round(Number(s.seconds || 0) / 60) })),
    totals: { rooms: (rooms.recordset || []).length, lessons60d: ended.length, liveNow: list.filter((s) => s.status === "live").length,
      upcoming: list.filter((s) => s.status === "scheduled" && new Date(s.starts_at) > now).length,
      learnerHours: Math.round(list.reduce((n, s) => n + Number(s.seconds || 0), 0) / 360) / 10,
      avgAttendees: ended.length ? Math.round(ended.reduce((n, s) => n + (s.attendees || 0), 0) / ended.length) : 0 },
  };
}

/* ---------------- Doravo desk ---------------- */
async function deskOverview(pool, now = new Date()) {
  const m = await pool.request().input("from", sql.DateTime2, new Date(now.getFullYear(), now.getMonth(), 1)).query(`SELECT
      (SELECT COUNT(1) FROM live_rooms WHERE scope = 'public' AND status = 'open') AS public_open,
      (SELECT COUNT(1) FROM live_rooms WHERE scope = 'school') AS school_rooms,
      (SELECT COUNT(DISTINCT tenant) FROM live_rooms WHERE scope = 'school') AS schools,
      (SELECT COUNT(1) FROM live_learners) AS learners,
      (SELECT COUNT(1) FROM live_sessions WHERE status = 'live') AS live_now,
      (SELECT ISNULL(SUM(amount), 0) FROM live_orders WHERE status = 'paid' AND paid_at >= @from) AS month_gross,
      (SELECT ISNULL(SUM(commission), 0) FROM live_earnings WHERE created_at >= @from AND status <> 'reversed') AS month_commission,
      (SELECT ISNULL(SUM(net), 0) FROM live_earnings WHERE status = 'held') AS owed,
      (SELECT COUNT(1) FROM live_orders WHERE status = 'pending') AS pending_orders`);
  const x = m.recordset?.[0] || {};
  return { publicOpen: x.public_open || 0, schoolRooms: x.school_rooms || 0, schools: x.schools || 0, learners: x.learners || 0, liveNow: x.live_now || 0,
    monthGross: Number(x.month_gross || 0), monthCommission: Number(x.month_commission || 0), owed: Number(x.owed || 0), pendingOrders: x.pending_orders || 0 };
}
async function deskRooms(pool, { scope, status, q } = {}) {
  const req = pool.request(); const where = [];
  if (scope) { req.input("sc", sql.NVarChar(10), scope); where.push("scope = @sc"); }
  if (status) { req.input("st", sql.NVarChar(12), status); where.push("status = @st"); }
  if (q) { req.input("q", sql.NVarChar(120), `%${R.str(q, 100)}%`); where.push("(title LIKE @q OR owner_name LIKE @q OR school_name LIKE @q OR tenant LIKE @q)"); }
  const r = await req.query(`SELECT TOP 500 * FROM live_rooms ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC`);
  return (r.recordset || []).map((row) => roomView(row, { host: true }));
}
async function suspendRoom(pool, id, suspended, note, by) {
  const room = await roomRow(pool, id);
  if (!room) throw err(404, "Classroom not found.");
  await pool.request().input("id", sql.Int, room.id).input("s", sql.NVarChar(12), suspended ? "suspended" : "closed").input("n", sql.NVarChar(500), R.str(note, 500) || null)
    .query(`UPDATE live_rooms SET status = @s, status_note = @n, updated_at = SYSUTCDATETIME() WHERE id = @id`);
  if (suspended) await pool.request().input("id", sql.Int, room.id).query(`UPDATE live_sessions SET status = 'ended', ended_at = SYSUTCDATETIME() WHERE room_id = @id AND status = 'live'`);
  await audit(pool, by, suspended ? "room.suspended" : "room.unsuspended", "room", room.id, note);
  return roomView(await roomRow(pool, room.id), { host: true });
}
async function deskOrders(pool, { status, q } = {}) {
  const req = pool.request(); const where = [];
  if (status) { req.input("s", sql.NVarChar(12), status); where.push("o.status = @s"); }
  if (q) { req.input("q", sql.NVarChar(120), `%${R.str(q, 100)}%`); where.push("(o.member_name LIKE @q OR o.phone LIKE @q OR o.mpesa_receipt LIKE @q OR r.title LIKE @q)"); }
  const r = await req.query(`SELECT TOP 1000 o.*, r.title, r.owner_name FROM live_orders o LEFT JOIN live_rooms r ON r.id = o.room_id ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY o.id DESC`);
  return (r.recordset || []).map((o) => ({ id: o.id, roomId: o.room_id, title: o.title || "", teacher: o.owner_name || "", member: o.member_name || "", phone: o.phone, amount: Number(o.amount),
    status: o.status, receipt: o.mpesa_receipt || "", failureReason: o.failure_reason || "", refundReason: o.refund_reason || "", paidAt: iso(o.paid_at), at: iso(o.created_at) }));
}
async function confirmOrder(pool, id, receipt, by, settings, wallet = null) {
  const rc = String(receipt || "").trim().toUpperCase();
  if (!RECEIPT_RE.test(rc)) throw err(400, "Enter the M-Pesa receipt code from the payment message (e.g. SKL4ABCD12).");
  const r = await completePayment(pool, id, { receipt: rc, amount: null, paidAt: new Date(), confirmedBy: by, wallet }, settings);
  if (!r.ok) throw err(409, `Could not confirm: ${r.reason}.`);
  return r;
}
async function refundOrder(pool, id, reason, by) {
  const o = await orderById(pool, id);
  if (!o || o.status !== "paid") throw err(409, "Only a paid order can be refunded.");
  const e = await pool.request().input("o", sql.Int, o.id).query(`SELECT TOP 1 id, status, payout_id FROM live_earnings WHERE order_id = @o`);
  const earn = e.recordset?.[0];
  if (earn && (earn.status === "paid" || earn.payout_id)) throw err(409, "The teacher has already been paid (or is in a payout) for this sale. Cancel the payout first or recover it from the next one.");
  await pool.request().input("id", sql.Int, o.id).input("r", sql.NVarChar(500), R.str(reason, 500) || null)
    .query(`UPDATE live_orders SET status = 'refunded', refund_reason = @r, updated_at = SYSUTCDATETIME() WHERE id = @id;
            UPDATE live_access SET status = 'revoked', updated_at = SYSUTCDATETIME() WHERE order_id = @id;
            UPDATE live_earnings SET status = 'reversed' WHERE order_id = @id AND status = 'held'`);
  await audit(pool, by, "order.refunded", "order", o.id, reason);
  await notice(pool, o.member_key, `Your payment of KSh ${Number(o.amount)} was refunded. ${R.str(reason, 200)}`.trim());
}
async function payoutCandidates(pool) {
  const e = await pool.request().query(`SELECT id, contributor_id, net, status, available_at, payout_id FROM live_earnings WHERE status = 'held' AND payout_id IS NULL`);
  const ids = [...new Set((e.recordset || []).map((r) => r.contributor_id))];
  const contributors = new Map();
  if (ids.length) {
    const q = pool.request(); ids.forEach((id, i) => q.input(`c${i}`, sql.Int, id));
    const c = await q.query(`SELECT id, display_name, full_name, status, payout_phone, kind, tsc_no FROM mkt_contributors WHERE id IN (${ids.map((_, i) => `@c${i}`).join(", ")})`);
    for (const x of c.recordset || []) contributors.set(x.id, x);
  }
  return { rows: e.recordset || [], contributors };
}
async function payoutPreview(pool, month, settings) {
  const { rows, contributors } = await payoutCandidates(pool);
  const plan = R.payoutPlan(rows, contributors, { month, minPayout: settings.minPayout });
  const name = (id) => { const c = contributors.get(id) || {}; return { name: c.display_name || "", fullName: c.full_name || "", kind: c.kind || "" }; };
  return { month, minPayout: settings.minPayout, pay: plan.pay.map((p) => ({ ...p, ...name(p.contributorId), earningIds: undefined })), carry: plan.carry.map((p) => ({ ...p, ...name(p.contributorId), earningIds: undefined })),
    total: R.money(plan.pay.reduce((s, p) => s + p.amount, 0)) };
}
async function runPayouts(pool, month, by, settings) {
  if (!R.monthEnd(month)) throw err(400, "Choose the month (e.g. 2026-11).");
  const { rows, contributors } = await payoutCandidates(pool);
  const plan = R.payoutPlan(rows, contributors, { month, minPayout: settings.minPayout });
  const created = [];
  for (const p of plan.pay) {
    const q = pool.request().input("c", sql.Int, p.contributorId).input("m", sql.Char(7), month).input("a", sql.Decimal(12, 2), p.amount).input("s", sql.Int, p.sales)
      .input("ph", sql.NVarChar(16), p.phone).input("by", sql.NVarChar(120), by);
    p.earningIds.forEach((id, i) => q.input(`e${i}`, sql.Int, id));
    const r = await q.query(`SET XACT_ABORT ON; BEGIN TRAN;
      DECLARE @pid INT;
      INSERT INTO live_payouts (contributor_id, month, amount, sales, phone, status, created_by) VALUES (@c, @m, @a, @s, @ph, 'pending', @by);
      SET @pid = SCOPE_IDENTITY();
      UPDATE live_earnings SET payout_id = @pid WHERE status = 'held' AND payout_id IS NULL AND id IN (${p.earningIds.map((_, i) => `@e${i}`).join(", ")});
      IF @@ROWCOUNT <> ${p.earningIds.length} BEGIN ROLLBACK; SELECT CAST(NULL AS INT) AS id; RETURN; END
      COMMIT; SELECT @pid AS id;`);
    const id = r.recordset?.[0]?.id;
    if (id) created.push({ id, contributorId: p.contributorId, amount: p.amount });
  }
  await audit(pool, by, "payouts.run", "payout", null, { month, count: created.length });
  return { month, created, carried: plan.carry.length };
}
async function listPayouts(pool, { month, status } = {}) {
  const req = pool.request(); const where = [];
  if (month) { req.input("m", sql.Char(7), month); where.push("p.month = @m"); }
  if (status) { req.input("s", sql.NVarChar(16), status); where.push("p.status = @s"); }
  const r = await req.query(`SELECT TOP 1000 p.*, c.display_name, c.full_name FROM live_payouts p LEFT JOIN mkt_contributors c ON c.id = p.contributor_id
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY p.month DESC, p.id DESC`);
  return (r.recordset || []).map((p) => ({ id: p.id, contributorId: p.contributor_id, name: p.display_name || "", fullName: p.full_name || "", month: p.month, amount: Number(p.amount), sales: p.sales,
    phone: p.phone || "", status: p.status, receipt: p.receipt || "", note: p.note || "", paidAt: iso(p.paid_at), at: iso(p.created_at) }));
}
async function markPayoutPaid(pool, id, receipt, by) {
  const rc = String(receipt || "").trim().toUpperCase();
  if (!RECEIPT_RE.test(rc)) throw err(400, "Enter the M-Pesa receipt code of the payment you sent.");
  const r = await pool.request().input("id", sql.Int, id).input("rc", sql.NVarChar(40), rc).input("by", sql.NVarChar(120), by)
    .query(`SET XACT_ABORT ON; BEGIN TRAN;
      UPDATE live_payouts SET status = 'paid', receipt = @rc, paid_by = @by, paid_at = SYSUTCDATETIME() WHERE id = @id AND status = 'pending';
      IF @@ROWCOUNT = 1 BEGIN UPDATE live_earnings SET status = 'paid' WHERE payout_id = @id AND status = 'held'; SELECT 1 AS done; END ELSE SELECT 0 AS done;
      COMMIT;`);
  if (r.recordset?.[0]?.done !== 1) throw err(409, "This payout is not pending.");
  await audit(pool, by, "payout.paid", "payout", id, rc);
}
async function cancelPayout(pool, id, note, by) {
  const r = await pool.request().input("id", sql.Int, id).input("n", sql.NVarChar(500), R.str(note, 500) || null)
    .query(`SET XACT_ABORT ON; BEGIN TRAN;
      UPDATE live_payouts SET status = 'cancelled', note = @n WHERE id = @id AND status = 'pending';
      IF @@ROWCOUNT = 1 BEGIN UPDATE live_earnings SET payout_id = NULL WHERE payout_id = @id AND status = 'held'; SELECT 1 AS done; END ELSE SELECT 0 AS done;
      COMMIT;`);
  if (r.recordset?.[0]?.done !== 1) throw err(409, "This payout is not pending.");
  await audit(pool, by, "payout.cancelled", "payout", id, note);
}
async function auditLog(pool) {
  const r = await pool.request().query(`SELECT TOP 300 id, actor, action, entity, entity_id, detail, created_at FROM live_audit ORDER BY id DESC`);
  return (r.recordset || []).map((a) => ({ id: a.id, actor: a.actor, action: a.action, entity: a.entity || "", entityId: a.entity_id, detail: a.detail || "", at: iso(a.created_at) }));
}

/* ---------------- reminders ---------------- */
async function claimReminders(pool, now = new Date(), minutes = 15) {
  const r = await pool.request().input("now", sql.DateTime2, now).input("to", sql.DateTime2, new Date(now.getTime() + minutes * 60000))
    .query(`UPDATE live_sessions SET reminder_sent = 1 OUTPUT INSERTED.id, INSERTED.room_id, INSERTED.title, INSERTED.starts_at, INSERTED.duration_min
            WHERE status = 'scheduled' AND reminder_sent = 0 AND starts_at > @now AND starts_at <= @to`);
  return r.recordset || [];
}

module.exports = {
  livePool, liveTenant, getSettings, saveSettings, audit, notice, notices, readNotices,
  hydrateRoom, roomView, roomRow, roomByCode, isHost, ownRoom, createRoom, updateRoom, setRoomStatus, deleteRoom, seatsTaken, hostRooms,
  sessionView, sessionRow, listSessions, createSessions, ownSession, updateSession, cancelSession, startSession, instantSession, endSession, setLocked,
  listNotes, addNote, noteMeta, noteData, updateNote, deleteNote,
  learnerView, learnerById, signupLearner, loginLearner, updateLearner,
  catalog, publicRoom, accessRows, memberState, grantAccess, enrolFree, leaveClass, claimTrial,
  startOrder, orderById, completePayment, handleStkCallback, orderStatus, memberOrders, myPublicClasses, schoolRoomsForStudent,
  heartbeat, wasInSession, updatePeak, attendance, suspendMember, removalFor, listRemovals, clearRemoval, roomMembers, memberKeysOfRoom, rateRoom, earnings, schoolOverview,
  deskOverview, deskRooms, suspendRoom, deskOrders, confirmOrder, refundOrder, payoutPreview, runPayouts, listPayouts, markPayoutPaid, cancelPayout, auditLog,
  claimReminders, RECEIPT_RE,
};
