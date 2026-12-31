/* =========================================================================
   LIVE EVENTS — who may broadcast, segment storage, viewer presence.
   A broadcast is recorded by the broadcaster's browser in short chunks
   (MediaRecorder, ~2s each) and uploaded one by one; viewers play the
   growing segment list through MediaSource. Chosen deliberately over
   WebRTC: one upload serves the whole school (LAN-friendly), needs no
   extra server, and the recording keeps every segment for replay.
   Broadcasters: administrators, teachers holding the premade
   "broadcaster" role on their login, and students/teachers the
   administrator has nominated (live_nominations).
========================================================================= */
const path = require("path");
const sql = require("mssql");
const { uploadDir } = require("../../utils/uploadPaths");

const ADMIN_ROLES = ["admin", "module_admin"];

/* Pure eligibility decision (unit-tested). nominated = an active row in
   live_nominations for this user. */
function broadcastDecision(user, nominated) {
  const role = String(user?.role || "").toLowerCase();
  if (ADMIN_ROLES.includes(role)) return { ok: true, why: "admin" };
  const secondary = Array.isArray(user?.secondaryRoles) ? user.secondaryRoles.map((r) => String(r).toLowerCase()) : [];
  if (secondary.includes("broadcaster")) return { ok: true, why: "broadcaster_role" };
  if (nominated) return { ok: true, why: "nominated" };
  return { ok: false, why: null };
}

const isAdminUser = (user) => ADMIN_ROLES.includes(String(user?.role || "").toLowerCase());
const isOwner = (user, row) =>
  !!user && !!row && String(row.host_source) === String(user.source || "") && Number(row.host_id) === Number(user.id);

async function isNominated(pool, source, userId) {
  try {
    if (!pool || !source || !Number.isInteger(Number(userId))) return false;
    const r = await pool.request()
      .input("src", sql.NVarChar(20), String(source))
      .input("uid", sql.Int, Number(userId))
      .query(`IF OBJECT_ID(N'live_nominations', N'U') IS NULL SELECT 0 AS ok
              ELSE SELECT TOP 1 1 AS ok FROM live_nominations WHERE user_source = @src AND user_id = @uid AND is_active = 1`);
    return (r.recordset || []).some((x) => x.ok === 1 || x.ok === true);
  } catch { return false; }
}

async function decisionFor(pool, user) {
  return broadcastDecision(user, await isNominated(pool, user?.source, user?.id));
}

/* ---- segments on disk: uploads/<tenant>/livestreams/<broadcast id>/ ---- */
const extForMime = (mime) => (String(mime || "").includes("mp4") ? "mp4" : "webm");
const segmentDir = (req, broadcastId) => path.join(uploadDir("livestreams", req), String(Number(broadcastId)));
const segmentName = (n, mime) => `seg-${String(Number(n)).padStart(6, "0")}.${extForMime(mime)}`;
const segmentPath = (req, broadcastId, n, mime) => path.join(segmentDir(req, broadcastId), segmentName(n, mime));

/* ---- viewer presence (in-memory; pruned on every beat/count) ---- */
const viewers = new Map(); // broadcastId -> Map(viewerKey -> timestamp)
const VIEWER_TTL_MS = 30000;
function prune(map, now) {
  for (const [k, ts] of map) if (now - ts > VIEWER_TTL_MS) map.delete(k);
}
function beat(broadcastId, viewerKey) {
  const id = Number(broadcastId);
  if (!Number.isInteger(id) || !viewerKey) return viewerCount(id);
  if (!viewers.has(id)) viewers.set(id, new Map());
  viewers.get(id).set(String(viewerKey).slice(0, 64), Date.now());
  return viewerCount(id);
}
function viewerCount(broadcastId) {
  const map = viewers.get(Number(broadcastId));
  if (!map) return 0;
  prune(map, Date.now());
  if (!map.size) { viewers.delete(Number(broadcastId)); return 0; }
  return map.size;
}

module.exports = {
  broadcastDecision, decisionFor, isAdminUser, isOwner, isNominated,
  extForMime, segmentDir, segmentName, segmentPath, beat, viewerCount,
};
