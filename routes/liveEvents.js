/* =========================================================================
   /api/live-events — live event streaming.
   Nominated teachers/students (or admins, or teachers holding the
   premade Broadcaster role) broadcast from their browser; everyone
   signed in can watch live or replay. Mounted behind protect.
========================================================================= */
const express = require("express");
const fs = require("fs");
const sql = require("mssql");
const router = express.Router();
const { authorize } = require("../middleware/authMiddleware");
const S = require("../services/live/service");

const adminOnly = authorize("admin");
const wrap = (fn) => async (req, res) => {
  try {
    const out = await fn(req, res);
    if (res.headersSent) return;
    if (out && typeof out.status === "number" && out.body) return res.status(out.status).json(out.body);
    res.json(out);
  } catch (e) {
    const status = e && e.status ? e.status : 500;
    if (status >= 500) console.log("LIVE EVENTS ERROR:", e.message);
    res.status(status).json({ message: e.message || "Could not complete that." });
  }
};
const fail = (status, message) => { const e = new Error(message); e.status = status; throw e; };

async function requireBroadcaster(req, res, next) {
  try {
    const d = await S.decisionFor(req.pool, req.user);
    if (!d.ok) return res.status(403).json({ message: "You have not been nominated to broadcast live events. Ask the school administrator to nominate you." });
    req.liveWhy = d.why;
    next();
  } catch (e) { res.status(500).json({ message: e.message }); }
}

async function hostNameFor(req) {
  const table = { Teachers: "Teachers", Students: "Students" }[req.user?.source];
  if (table) {
    try {
      const r = await req.pool.request().input("id", sql.Int, req.user.id)
        .query(`SELECT TOP 1 name FROM ${table} WHERE id = @id`);
      if (r.recordset?.[0]?.name) return r.recordset[0].name;
    } catch { /* fall through */ }
  }
  return req.user?.username || "A broadcaster";
}

async function broadcastRow(req, id) {
  const r = await req.pool.request().input("id", sql.Int, Number(id))
    .query(`SELECT * FROM live_broadcasts WHERE id = @id`);
  return r.recordset?.[0] || null;
}
function decorate(req, row) {
  return {
    ...row,
    viewers: S.viewerCount(row.id),
    mine: S.isOwner(req.user, row),
    canManage: S.isOwner(req.user, row) || S.isAdminUser(req.user),
  };
}
function guardManage(req, row) {
  if (!S.isOwner(req.user, row) && !S.isAdminUser(req.user)) fail(403, "Only the broadcaster or an administrator can do that.");
}

/* ---- list + my eligibility ---- */
router.get("/", wrap(async (req) => {
  const r = await req.pool.request().query(`
    SELECT TOP 60 id, title, host_source, host_id, host_name, status, mime, segment_count, created_at, ended_at
    FROM live_broadcasts
    ORDER BY CASE WHEN status = 'live' THEN 0 ELSE 1 END, id DESC`);
  return { broadcasts: (r.recordset || []).map((row) => decorate(req, row)) };
}));
router.get("/me", wrap(async (req) => {
  const d = await S.decisionFor(req.pool, req.user);
  return { canBroadcast: d.ok, why: d.why };
}));

/* ---- nominations (administrator) ---- */
router.get("/nominations", adminOnly, wrap(async (req) => {
  const r = await req.pool.request().query(`SELECT * FROM live_nominations ORDER BY is_active DESC, id DESC`);
  return { nominations: r.recordset || [] };
}));
router.get("/people", adminOnly, wrap(async (req) => {
  const source = String(req.query.source || "Students");
  const q = `%${String(req.query.q || "").slice(0, 60)}%`;
  if (source === "Teachers") {
    const r = await req.pool.request().input("q", sql.NVarChar(80), q)
      .query(`SELECT TOP 20 id, name, staffId, subject FROM Teachers WHERE name LIKE @q ORDER BY name`);
    return { people: (r.recordset || []).map((p) => ({ ...p, source: "Teachers" })) };
  }
  const r = await req.pool.request().input("q", sql.NVarChar(80), q)
    .query(`SELECT TOP 20 id, name, admissionNo, studentClass FROM Students WHERE name LIKE @q OR admissionNo LIKE @q ORDER BY name`);
  return { people: (r.recordset || []).map((p) => ({ ...p, source: "Students" })) };
}));
router.post("/nominations", adminOnly, wrap(async (req) => {
  const source = String(req.body?.source || "");
  const userId = Number(req.body?.user_id);
  if (!["Teachers", "Students"].includes(source) || !Number.isInteger(userId)) fail(400, "Pick a teacher or student first.");
  const table = source; // validated above
  const found = await req.pool.request().input("id", sql.Int, userId)
    .query(`SELECT TOP 1 name FROM ${table} WHERE id = @id`);
  const name = found.recordset?.[0]?.name;
  if (!name) fail(404, "That person was not found.");
  let byName = req.user?.username || "Admin";
  try {
    const a = await require("../services/care/access").actorName(req.pool, req.user);
    if (a) byName = a;
  } catch { /* keep username */ }
  const r = await req.pool.request()
    .input("src", sql.NVarChar(20), source)
    .input("uid", sql.Int, userId)
    .input("name", sql.NVarChar(200), name)
    .input("by", sql.NVarChar(200), byName)
    .query(`
      IF EXISTS (SELECT 1 FROM live_nominations WHERE user_source = @src AND user_id = @uid)
        UPDATE live_nominations SET is_active = 1, user_name = @name, nominated_by_name = @by WHERE user_source = @src AND user_id = @uid
      ELSE
        INSERT INTO live_nominations (user_source, user_id, user_name, is_active, nominated_by_name) VALUES (@src, @uid, @name, 1, @by);
      SELECT TOP 1 * FROM live_nominations WHERE user_source = @src AND user_id = @uid;`);
  return { status: 201, body: { message: `${name} can now broadcast live events.`, nomination: r.recordset?.[0] || null } };
}));
router.delete("/nominations/:id", adminOnly, wrap(async (req) => {
  await req.pool.request().input("id", sql.Int, Number(req.params.id))
    .query(`UPDATE live_nominations SET is_active = 0 WHERE id = @id`);
  return { message: "Nomination removed." };
}));

/* ---- broadcasting ---- */
router.post("/broadcasts", requireBroadcaster, wrap(async (req) => {
  const mime = String(req.body?.mime || "");
  if (!/^video\/(webm|mp4)/.test(mime)) fail(400, "This browser cannot record live video. Please use a recent Chrome, Edge or Firefox.");
  const hostName = await hostNameFor(req);
  const title = String(req.body?.title || "").trim().slice(0, 200) || `${hostName} — live event`;
  const r = await req.pool.request()
    .input("title", sql.NVarChar(200), title)
    .input("src", sql.NVarChar(20), String(req.user.source || "Users"))
    .input("hid", sql.Int, Number(req.user.id))
    .input("hname", sql.NVarChar(200), hostName)
    .input("mime", sql.NVarChar(120), mime)
    .query(`INSERT INTO live_broadcasts (title, host_source, host_id, host_name, mime)
            OUTPUT INSERTED.id VALUES (@title, @src, @hid, @hname, @mime)`);
  const id = r.recordset?.[0]?.id;
  fs.mkdirSync(S.segmentDir(req, id), { recursive: true });
  return { status: 201, body: { id, title, message: "You are live." } };
}));

router.post("/broadcasts/:id/segments", requireBroadcaster, express.raw({ type: () => true, limit: "25mb" }), wrap(async (req) => {
  const row = await broadcastRow(req, req.params.id);
  if (!row) fail(404, "Broadcast not found.");
  guardManage(req, row);
  if (row.status !== "live") fail(409, "This broadcast has already ended.");
  const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from([]);
  if (!buf.length) fail(400, "Empty segment.");
  const n = Number(row.segment_count || 0) + 1;
  fs.mkdirSync(S.segmentDir(req, row.id), { recursive: true });
  await fs.promises.writeFile(S.segmentPath(req, row.id, n, row.mime), buf);
  await req.pool.request().input("n", sql.Int, n).input("id", sql.Int, row.id)
    .query(`UPDATE live_broadcasts SET segment_count = @n WHERE id = @id`);
  return { segment: n };
}));

router.post("/broadcasts/:id/end", requireBroadcaster, wrap(async (req) => {
  const row = await broadcastRow(req, req.params.id);
  if (!row) fail(404, "Broadcast not found.");
  guardManage(req, row);
  await req.pool.request().input("id", sql.Int, row.id)
    .query(`UPDATE live_broadcasts SET status = 'ended', ended_at = GETDATE() WHERE id = @id AND status = 'live'`);
  return { message: "Broadcast ended. The recording stays available for replay." };
}));

router.delete("/broadcasts/:id", wrap(async (req) => {
  const row = await broadcastRow(req, req.params.id);
  if (!row) fail(404, "Broadcast not found.");
  guardManage(req, row);
  try { fs.rmSync(S.segmentDir(req, row.id), { recursive: true, force: true }); } catch { /* files may already be gone */ }
  await req.pool.request().input("id", sql.Int, row.id).query(`DELETE FROM live_broadcasts WHERE id = @id`);
  return { message: "Broadcast and its recording deleted." };
}));

/* ---- watching ---- */
router.get("/broadcasts/:id", wrap(async (req) => {
  const row = await broadcastRow(req, req.params.id);
  if (!row) fail(404, "Broadcast not found.");
  return { broadcast: decorate(req, row) };
}));
router.get("/broadcasts/:id/segments", wrap(async (req) => {
  const row = await broadcastRow(req, req.params.id);
  if (!row) fail(404, "Broadcast not found.");
  const after = Math.max(0, Number(req.query.after || 0));
  const total = Number(row.segment_count || 0);
  const segments = [];
  for (let n = after + 1; n <= total; n++) segments.push(n);
  return { status: row.status, mime: row.mime, total, segments };
}));
router.get("/broadcasts/:id/segment/:n", wrap(async (req, res) => {
  const row = await broadcastRow(req, req.params.id);
  if (!row) fail(404, "Broadcast not found.");
  const n = Number(req.params.n);
  if (!Number.isInteger(n) || n < 1 || n > Number(row.segment_count || 0)) fail(404, "Segment not found.");
  const file = S.segmentPath(req, row.id, n, row.mime);
  if (!fs.existsSync(file)) fail(404, "Segment not found.");
  res.set("Cache-Control", "no-store");
  return res.sendFile(file);
}));
router.post("/broadcasts/:id/view", wrap(async (req) => {
  const viewersNow = S.beat(req.params.id, req.body?.viewerKey || "");
  return { viewers: viewersNow };
}));

module.exports = router;
