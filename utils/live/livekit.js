/* =========================================================================
   LIVE CLASSES — LiveKit (the video relay)                      update 35

   Doravo never stores or re-sends video itself. The teacher's browser sends
   ONE stream to a LiveKit server (an SFU = "selective forwarding unit"), and
   LiveKit forwards it to every student, picking the quality each student's
   network can take. Nothing is recorded unless someone adds recording later.

   Two ways to run it, same code (only the env vars change):
     LiveKit Cloud  LIVEKIT_URL=wss://<project>.livekit.cloud   (pay as you go)
     Own server     LIVEKIT_URL=wss://live.doravocore.co.ke     (VPS with UDP
                    ports open; Render cannot run it — see README-UPDATE-35.md)
   plus LIVEKIT_API_KEY and LIVEKIT_API_SECRET.

   This file makes the access tokens (signed JWTs — no LiveKit SDK needed) and
   calls the LiveKit RoomService API for teacher controls (mute, remove,
   invite to speak). Everything is injectable for tests.
========================================================================= */
const jwt = require("jsonwebtoken");

function config(env) {
  // Default source: server environment overlaid with the values typed into
  // Finance > Settings & keys (utils/systemSettings.js). Tests pass env in.
  const e = env || require("../systemSettings").mergedEnv();
  const url = String(e.LIVEKIT_URL || "").trim().replace(/\/+$/, "");
  const apiKey = String(e.LIVEKIT_API_KEY || "").trim();
  const apiSecret = String(e.LIVEKIT_API_SECRET || "").trim();
  const httpUrl = url.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:");
  return { url, httpUrl, apiKey, apiSecret, configured: !!(url && /^wss?:\/\//i.test(url) && apiKey && apiSecret) };
}
const isConfigured = (env) => config(env).configured;

/* Sources a participant may publish. Students start with none (watch + chat)
   until the teacher invites them to speak. */
const SOURCES_HOST = ["camera", "microphone", "screen_share", "screen_share_audio"];
const SOURCES_SPEAKER = ["camera", "microphone"];
const SOURCES_SPEAKER_AUDIO = ["microphone"];
const SOURCES_CAMERA = ["camera"];

function accessToken({ identity, name, room, metadata, canPublish = false, sources = [], canPublishData = true, roomAdmin = false, hidden = false, ttlSec = 6 * 3600 }, env) {
  const c = config(env);
  if (!c.configured) throw Object.assign(new Error("Live video is not set up yet (LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET)."), { status: 503 });
  const video = { room, roomJoin: true, canSubscribe: true, canPublish: !!canPublish, canPublishData: !!canPublishData, canUpdateOwnMetadata: false };
  if (canPublish && sources.length) video.canPublishSources = sources;
  if (roomAdmin) video.roomAdmin = true;
  if (hidden) video.hidden = true;
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign({ video, name: String(name || identity).slice(0, 80), metadata: metadata ? (typeof metadata === "string" ? metadata : JSON.stringify(metadata)).slice(0, 1500) : undefined },
    c.apiSecret, { algorithm: "HS256", issuer: c.apiKey, subject: String(identity), notBefore: 0, expiresIn: ttlSec, jwtid: `${identity}-${now}` });
}

function adminToken(room, env) {
  const c = config(env);
  return jwt.sign({ video: { room, roomAdmin: true, roomList: true, roomCreate: true } }, c.apiSecret, { algorithm: "HS256", issuer: c.apiKey, expiresIn: 600 });
}

/* POST {httpUrl}/twirp/livekit.RoomService/<method> */
async function roomService(method, body, { env, fetchImpl } = {}) {
  const c = config(env);
  if (!c.configured) throw Object.assign(new Error("Live video is not set up yet."), { status: 503 });
  const f = fetchImpl || globalThis.fetch;
  const res = await f(`${c.httpUrl}/twirp/livekit.RoomService/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken(body.room, env)}` },
    body: JSON.stringify(body),
  });
  const txt = await res.text();
  let data = {}; try { data = txt ? JSON.parse(txt) : {}; } catch { data = { raw: txt }; }
  if (!res.ok) throw Object.assign(new Error(data.msg || `LiveKit ${method} failed (${res.status})`), { status: res.status === 404 ? 404 : 502 });
  return data;
}

const listParticipants = (room, o) => roomService("ListParticipants", { room }, o).then((d) => d.participants || []);
const removeParticipant = (room, identity, o) => roomService("RemoveParticipant", { room, identity }, o);
const mutePublishedTrack = (room, identity, trackSid, muted, o) => roomService("MutePublishedTrack", { room, identity, track_sid: trackSid, muted: !!muted }, o);
const setPermission = (room, identity, { canPublish, sources = [] }, o) => roomService("UpdateParticipant", {
  room, identity,
  permission: { can_subscribe: true, can_publish: !!canPublish, can_publish_data: true, can_publish_sources: canPublish ? sources.map((s) => s.toUpperCase()) : [] },
}, o);
const deleteRoom = (room, o) => roomService("DeleteRoom", { room }, o);

/* Mute every microphone in the room except the hosts'. */
async function muteAll(room, hostIdentities = [], o) {
  const parts = await listParticipants(room, o);
  let muted = 0;
  for (const p of parts) {
    if (hostIdentities.includes(p.identity)) continue;
    for (const t of p.tracks || []) {
      const isMic = t.source === "MICROPHONE" || t.source === 2 || (t.type === "AUDIO" || t.type === 0) && t.source !== "SCREEN_SHARE_AUDIO";
      if (isMic && !t.muted) { try { await mutePublishedTrack(room, p.identity, t.sid, true, o); muted += 1; } catch { /* one failure must not stop the rest */ } }
    }
  }
  return muted;
}

module.exports = { config, isConfigured, accessToken, adminToken, roomService, listParticipants, removeParticipant, mutePublishedTrack, setPermission, deleteRoom, muteAll,
  SOURCES_HOST, SOURCES_SPEAKER, SOURCES_SPEAKER_AUDIO, SOURCES_CAMERA };
