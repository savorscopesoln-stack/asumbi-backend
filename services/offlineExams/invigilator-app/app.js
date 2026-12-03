#!/usr/bin/env node
/* =========================================================================
   INVIGILATOR APP  (offline exams room server)  -  Node 18+, no packages
   ---------------------------------------------------------------------------
   Dashboard (this laptop only) : http://127.0.0.1:8090
   Student laptops (room Wi-Fi) : https://<this laptop's address>:8443

   Morning, with internet:  paste the room key once, press "Download today's
     papers". The app downloads the encrypted papers, the class lists and a
     certificate for this laptop's Wi-Fi addresses (signed by the school CA).
   Exam, no internet:  student laptops send their progress every few
     seconds. The dashboard shows who is connected, progress, time left and
     any laptop that can reach the internet. Stop / add time / allow reopen
     are sent back to the laptop with its next update.
   After the exam, with internet:  "Upload to school" sends every copy and
     event. It also runs on its own every minute while there is internet.

   Data is kept in ./data. Answers are stored encrypted (AES-256-GCM, key
   derived from the room key).
========================================================================= */
"use strict";
const http = require("http");
const https = require("https");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");

const VERSION = "1.0.0";
const DASH_PORT = Number(process.env.INVIGILATOR_DASH_PORT || 8090);
const ROOM_PORT = Number(process.env.INVIGILATOR_ROOM_PORT || 8443);
const DIR = __dirname;
const DATA = process.env.INVIGILATOR_DATA_DIR || path.join(DIR, "data");
const ONLINE_MS = 15000;
const MAX_BODY = 8 * 1024 * 1024;

fs.mkdirSync(DATA, { recursive: true });

/* ---------------- small helpers ---------------- */
const b64u = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64u = (s) => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; } };
function writeAtomic(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}
const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);
const keyOf = (aid, sid) => `${Number(aid)}:${Number(sid)}`;

/* ---------------- configuration (room key) ---------------- */
const CONFIG_FILE = path.join(DATA, "room.json");
let config = readJson(CONFIG_FILE, null);

function parseRoomKey(text) {
  const raw = String(text || "").trim();
  let obj = null;
  try { obj = JSON.parse(fromB64u(raw).toString("utf8")); } catch { obj = null; }
  if (!obj || !obj.api || !obj.token || !/^https?:\/\//.test(obj.api)) throw new Error("That is not a room key. Copy it again from the Invigilation page.");
  return { api: obj.api.replace(/\/+$/, ""), tenant: obj.tenant || "default", room: obj.room || "Exam room", token: obj.token };
}

/* ---------------- encrypted state ---------------- */
const STATE_FILE = path.join(DATA, "state.bin");
const emptyState = () => ({
  today: null,            // { fetched_at, server_time, papers:[...], ca_cert_pem }
  copies: {},             // "aid:sid" -> { assessment_id, student_id, device_id, seq, answers, answered, total, started_at, submitted_at, final, stopped, extra_minutes, updated_at }
  uploaded: {},           // "aid:sid" -> seq last accepted by the school
  controls: {},           // "aid:sid" -> { stopped, extra_minutes, reopen }
  devices: {},            // "aid:sid" -> { device_id, last_seen, internet, time_left_ms, link, platform, clock_diff_ms }
  events: [],             // waiting to be uploaded
  seen_event_ids: {},
  room_secret: b64u(crypto.randomBytes(32)),
  last_upload: null,
  last_upload_error: null,
});
const stateKey = () => crypto.createHash("sha256").update(`invigilator-state.${config ? config.token : "none"}`).digest();
function loadState() {
  try {
    const raw = fs.readFileSync(STATE_FILE);
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(raw.length - 16);
    const d = crypto.createDecipheriv("aes-256-gcm", stateKey(), iv);
    d.setAuthTag(tag);
    const json = Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString("utf8");
    return { ...emptyState(), ...JSON.parse(json) };
  } catch (err) {
    if (fs.existsSync(STATE_FILE)) {
      const keep = `${STATE_FILE}.unreadable-${Date.now()}`;
      fs.renameSync(STATE_FILE, keep);
      log(`Saved data could not be opened (room key changed?). Kept it as ${path.basename(keep)}.`);
    }
    return emptyState();
  }
}
let state = loadState();
let saveTimer = null;
function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", stateKey(), iv);
  const body = Buffer.concat([c.update(Buffer.from(JSON.stringify(state), "utf8")), c.final()]);
  writeAtomic(STATE_FILE, Buffer.concat([iv, body, c.getAuthTag()]));
}
const save = () => { if (!saveTimer) saveTimer = setTimeout(saveNow, 800); };

/* ---------------- this laptop's addresses ---------------- */
function localIps() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i && i.family === "IPv4" && !i.internal) out.push(i.address);
  }
  return [...new Set(out)];
}
const isPrivate = (ip) => {
  const p = String(ip).split(".").map(Number);
  return p.length === 4 && (p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168));
};

/* ---------------- TLS key + certificate ---------------- */
const KEY_FILE = path.join(DATA, "tls-key.pem");
const CERT_FILE = path.join(DATA, "tls-cert.pem");
function tlsKey() {
  if (!fs.existsSync(KEY_FILE)) {
    const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    writeAtomic(KEY_FILE, privateKey.export({ type: "pkcs8", format: "pem" }));
  }
  return fs.readFileSync(KEY_FILE, "utf8");
}
function certInfo() {
  if (!fs.existsSync(CERT_FILE)) return null;
  try {
    const x = new crypto.X509Certificate(fs.readFileSync(CERT_FILE, "utf8"));
    const ips = (x.subjectAltName || "").split(",").map((s) => s.trim()).filter((s) => s.startsWith("IP Address:")).map((s) => s.slice(11));
    return { ips, valid_to: x.validTo, expired: new Date(x.validTo).getTime() < Date.now() };
  } catch { return null; }
}

/* ---------------- talking to the school ---------------- */
async function cloud(pathname, { method = "GET", body } = {}) {
  if (!config) throw new Error("Paste the room key first.");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  let res;
  try {
    res = await fetch(config.api + pathname, {
      method,
      signal: ctrl.signal,
      headers: { "Content-Type": "application/json", "X-Room-Token": config.token, "X-Db-Tenant": config.tenant, "User-Agent": `InvigilatorApp/${VERSION}` },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new Error(err.name === "AbortError" ? "The school server took too long to answer." : "No internet connection to the school server.");
  } finally { clearTimeout(timer); }
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  if (!res.ok) throw new Error((data && data.message) || `School server answered ${res.status}.`);
  return data;
}

async function hasInternet() {
  const probe = (url) => new Promise((resolve) => {
    const req = https.get(url, { timeout: 4000 }, (r) => { r.resume(); resolve(true); });
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.on("error", () => resolve(false));
  });
  const targets = ["https://www.google.com/generate_204", "https://1.1.1.1/"];
  if (config) targets.unshift(config.api.replace(/\/api\/.*$/, "") + "/");
  for (const t of targets) if (await probe(t)) return true;
  return false;
}
let internet = { ok: false, checked_at: null };
async function refreshInternet() {
  internet = { ok: await hasInternet(), checked_at: Date.now() };
  return internet.ok;
}

async function downloadToday() {
  const today = await cloud("/room/today");
  state.today = { fetched_at: Date.now(), server_time: today.server_time, room: today.room, papers: today.papers, ca_cert_pem: today.ca_cert_pem };
  fs.writeFileSync(path.join(DATA, "school-exams-ca.crt"), today.ca_cert_pem);
  saveNow();
  await ensureCertificate();
  await heartbeat().catch(() => {});
  return state.today;
}

async function ensureCertificate(force = false) {
  const wanted = [...new Set([...localIps().filter(isPrivate), ...(config.fixed_ip ? [config.fixed_ip] : [])])];
  const info = certInfo();
  const missing = !info || info.expired || wanted.some((ip) => !info.ips.includes(ip));
  if (!missing && !force) return info;
  const pub = crypto.createPublicKey(tlsKey()).export({ type: "spki", format: "pem" });
  const out = await cloud("/room/cert", { method: "POST", body: { public_key_pem: pub, ips: wanted, hostnames: [os.hostname()] } });
  writeAtomic(CERT_FILE, out.cert_pem);
  startRoomServer(true);
  log(`Certificate issued for ${out.ips.join(", ")}`);
  return certInfo();
}

function roomAddress() {
  const info = certInfo();
  const ips = localIps().filter(isPrivate);
  const pick = (config && config.fixed_ip && ips.includes(config.fixed_ip) && config.fixed_ip)
    || ips.find((ip) => ip === "192.168.137.1" || ip === "192.168.2.1")
    || ips.find((ip) => info && info.ips.includes(ip))
    || ips[0];
  return pick ? `https://${pick}:${ROOM_PORT}` : null;
}

async function heartbeat() {
  const address = roomAddress();
  await cloud("/room/heartbeat", { method: "POST", body: { address, ips: localIps() } });
}

let uploading = false;
async function uploadToSchool() {
  if (uploading) return { skipped: true };
  uploading = true;
  try {
    const copies = Object.entries(state.copies)
      .filter(([k, c]) => (state.uploaded[k] ?? -1) < c.seq || (c.final && state.uploaded[`${k}:final`] !== true))
      .map(([, c]) => ({
        assessment_id: c.assessment_id, student_id: c.student_id, device_id: c.device_id, seq: c.seq, answers: c.answers || undefined, enc: c.enc || undefined,
        started_at: c.started_at, submitted_at: c.submitted_at, final: !!c.final, stopped: !!c.stopped, extra_minutes: c.extra_minutes || 0,
      }));
    const events = state.events.slice(0, 2000);
    if (!copies.length && !events.length) { state.last_upload = Date.now(); state.last_upload_error = null; return { stored: 0, events: 0 }; }
    // Send in batches so one big hall does not hit the size limit.
    let stored = 0;
    let skipped = [];
    for (let i = 0; i < Math.max(copies.length, 1); i += 40) {
      const batch = copies.slice(i, i + 40);
      const res = await cloud("/room/upload", { method: "POST", body: { copies: batch, events: i === 0 ? events : [] } });
      stored += res.stored || 0;
      skipped = skipped.concat(res.skipped || []);
      for (const c of batch) {
        const k = keyOf(c.assessment_id, c.student_id);
        state.uploaded[k] = c.seq;
        if (c.final) state.uploaded[`${k}:final`] = true;
      }
      if (i === 0) state.events = state.events.slice(events.length);
    }
    state.last_upload = Date.now();
    state.last_upload_error = skipped.length ? `${skipped.length} cop${skipped.length === 1 ? "y was" : "ies were"} refused (student not registered or paper not offline).` : null;
    saveNow();
    log(`Uploaded ${stored} copies`);
    return { stored, skipped: skipped.length };
  } catch (err) {
    state.last_upload_error = err.message;
    throw err;
  } finally { uploading = false; }
}

/* ---------------- identity of a student laptop ---------------- */
function verifyPass(token) {
  if (!state.today || !state.today.ca_cert_pem) return null;
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig) return null;
  try {
    const key = new crypto.X509Certificate(state.today.ca_cert_pem).publicKey;
    if (!crypto.verify("sha256", Buffer.from("offline-pass." + body), key, fromB64u(sig))) return null;
    const p = JSON.parse(fromB64u(body).toString("utf8"));
    if (p.exp && Date.now() > p.exp) return null;
    if (config && p.t && String(p.t) !== String(config.tenant)) return null;
    return p;
  } catch { return null; }
}
function signRoomPass(payload) {
  const body = b64u(JSON.stringify(payload));
  return `${body}.${b64u(crypto.createHmac("sha256", state.room_secret).update("room-pass." + body).digest())}`;
}
function verifyRoomPass(token) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig) return null;
  const want = b64u(crypto.createHmac("sha256", state.room_secret).update("room-pass." + body).digest());
  if (want.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return null;
  try { const p = JSON.parse(fromB64u(body).toString("utf8")); return p.exp && Date.now() > p.exp ? null : p; } catch { return null; }
}
const paperById = (aid) => (state.today?.papers || []).find((p) => Number(p.id) === Number(aid));
const studentOf = (paper, sid) => (paper?.students || []).find((s) => Number(s.id) === Number(sid));

const EVENT_TYPES = new Set(["internet_on", "internet_off", "clock_changed", "paper_started", "paper_reopened", "paper_submitted", "time_up",
  "stopped_by_invigilator", "time_added", "reopen_allowed", "room_link_lost", "room_link_ok", "left_window", "storage_lost", "started_twice", "note"]);
function addEvent(e) {
  if (!EVENT_TYPES.has(e.type)) return;
  const id = e.id ? `${e.student_id || ""}:${e.assessment_id || ""}:${String(e.id).slice(0, 80)}` : `room:${b64u(crypto.randomBytes(9))}`;
  if (state.seen_event_ids[id]) return;
  state.seen_event_ids[id] = Date.now();
  state.events.push({ id, type: e.type, detail: e.detail ? String(e.detail).slice(0, 400) : null, at: Number(e.at) || Date.now(),
    assessment_id: e.assessment_id || null, student_id: e.student_id || null, device_id: e.device_id || null });
  if (state.events.length > 20000) state.events = state.events.slice(-20000);
}

/* ---------------- HTTP plumbing ---------------- */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error("Too large"), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); } catch { reject(Object.assign(new Error("Bad JSON"), { status: 400 })); } });
    req.on("error", reject);
  });
}
function send(res, status, obj, extra = {}) {
  const body = typeof obj === "string" ? obj : JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": typeof obj === "string" ? "text/html; charset=utf-8" : "application/json", "Cache-Control": "no-store", ...extra });
  res.end(body);
}

/* ---------------- student laptops (HTTPS, room Wi-Fi) ---------------- */
function corsHeaders(req) {
  const origin = req.headers.origin;
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Private-Network": "true", // Chrome / SEB: public site -> private address
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

async function roomHandler(req, res) {
  const cors = corsHeaders(req);
  if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
  const url = new URL(req.url, "https://room");
  try {
    // The offline exams page itself (backup start page if Safe Exam Browser was closed while offline).
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      const file = path.join(DIR, "exam.html");
      if (!fs.existsSync(file)) return send(res, 404, { message: "exam.html is missing from the invigilator app folder." });
      return send(res, 200, fs.readFileSync(file, "utf8"), { "X-Content-Type-Options": "nosniff" });
    }
    if (req.method === "GET" && url.pathname === "/quit") return send(res, 200, "<!doctype html><title>Done</title>");
    if (req.method === "GET" && url.pathname === "/ping") {
      return send(res, 200, { ok: true, app: "invigilator", version: VERSION, room: config?.room || null, time: Date.now(),
        papers: (state.today?.papers || []).filter((p) => p.ready).map((p) => ({ id: p.id, title: p.title })) }, cors);
    }
    if (req.method === "GET" && url.pathname === "/papers") {
      return send(res, 200, { time: Date.now(), papers: (state.today?.papers || []).filter((p) => p.ready).map(({ pack, students, ...meta }) => meta) }, cors);
    }
    if (req.method === "POST" && url.pathname === "/restore") {
      // The laptop lost its downloaded paper (SEB restarted / storage cleared).
      const body = await readBody(req);
      const paper = paperById(body.assessment_id);
      if (!paper || !paper.ready) return send(res, 404, { message: "This paper is not on the invigilator laptop." }, cors);
      const who = String(body.username || "").trim().toLowerCase();
      const st = (paper.students || []).find((s) => who && (String(s.username).toLowerCase() === who || String(s.adm).toLowerCase() === who));
      if (!st) return send(res, 404, { message: "That username or admission number is not on this paper's list." }, cors);
      const { pack, students, ...meta } = paper;
      const rpass = signRoomPass({ sid: st.id, aid: paper.id, name: st.name, adm: st.adm, exp: Date.now() + 2 * 86400000 });
      addEvent({ type: "storage_lost", assessment_id: paper.id, student_id: st.id, device_id: body.device_id, detail: "Paper given again by the invigilator laptop" });
      save();
      return send(res, 200, { meta, pack, rpass, student: { id: st.id, name: st.name, adm: st.adm, username: st.username } }, cors);
    }
    if (req.method === "POST" && url.pathname === "/status") {
      const body = await readBody(req);
      const aid = Number(body.assessment_id);
      const paper = paperById(aid);
      if (!paper) return send(res, 404, { message: "This paper is not on the invigilator laptop. Ask the invigilator to download today's papers." }, cors);
      let sid = null;
      const pass = body.pass ? verifyPass(body.pass) : null;
      if (pass) sid = Number(pass.sid);
      else if (body.rpass) { const rp = verifyRoomPass(body.rpass); if (rp && Number(rp.aid) === aid) sid = Number(rp.sid); }
      if (!sid || !studentOf(paper, sid)) return send(res, 403, { message: "Not recognised for this paper." }, cors);
      const k = keyOf(aid, sid);
      const seq = Math.max(0, Math.floor(Number(body.seq) || 0));
      const prev = state.copies[k];
      const hasAnswers = (body.enc && typeof body.enc === "object") || (body.answers && typeof body.answers === "object");
      if (hasAnswers && (!prev || seq >= prev.seq)) {
        state.copies[k] = {
          assessment_id: aid, student_id: sid, device_id: String(body.device_id || "").slice(0, 100), seq,
          // Normally encrypted with the exam password by the laptop; this laptop never sees plain answers.
          enc: body.enc && typeof body.enc === "object" ? body.enc : null,
          answers: body.enc ? null : body.answers, answered: Number(body.answered) || 0, total: Number(body.total) || 0,
          started_at: Number(body.started_at) || null, submitted_at: Number(body.submitted_at) || null,
          final: !!body.final, stopped: !!body.stopped, extra_minutes: Number(body.extra_minutes) || 0, updated_at: Date.now(),
        };
      }
      const prevDev = state.devices[k];
      const internetNow = !!body.internet;
      if (prevDev && prevDev.internet !== internetNow) addEvent({ type: internetNow ? "internet_on" : "internet_off", assessment_id: aid, student_id: sid, device_id: body.device_id, detail: "Seen by the invigilator laptop" });
      if (prevDev && prevDev.device_id && body.device_id && prevDev.device_id !== String(body.device_id) && Date.now() - prevDev.last_seen < 60000) {
        addEvent({ type: "started_twice", assessment_id: aid, student_id: sid, device_id: body.device_id, detail: `Also open on another laptop (${prevDev.device_id.slice(0, 8)})` });
      }
      state.devices[k] = {
        device_id: String(body.device_id || "").slice(0, 100), last_seen: Date.now(), internet: internetNow,
        time_left_ms: Number(body.time_left_ms) || 0, phase: String(body.phase || "").slice(0, 20), platform: String(body.platform || "").slice(0, 60),
        clock_diff_ms: Number(body.client_time) ? Number(body.client_time) - Date.now() : 0, ip: (req.socket.remoteAddress || "").replace(/^::ffff:/, ""),
      };
      for (const e of (Array.isArray(body.events) ? body.events : []).slice(0, 200)) addEvent({ ...e, assessment_id: aid, student_id: sid, device_id: body.device_id });
      save();
      const control = state.controls[k] || { stopped: false, extra_minutes: 0, reopen: 0 };
      return send(res, 200, { ok: true, time: Date.now(), control }, cors);
    }
    return send(res, 404, { message: "Not found" }, cors);
  } catch (err) {
    return send(res, err.status || 500, { message: err.status ? err.message : "Invigilator laptop error" }, cors);
  }
}

let roomServer = null;
function startRoomServer(restart = false) {
  if (!fs.existsSync(CERT_FILE)) return;
  if (roomServer && !restart) return;
  const opts = { key: tlsKey(), cert: fs.readFileSync(CERT_FILE, "utf8") };
  if (state.today?.ca_cert_pem) opts.cert += "\n" + state.today.ca_cert_pem; // send the chain
  if (roomServer) { roomServer.setSecureContext(opts); return; }
  roomServer = https.createServer(opts, roomHandler);
  roomServer.on("error", (err) => log(`Room server error: ${err.message}${err.code === "EADDRINUSE" ? " (is the app already open?)" : ""}`));
  roomServer.listen(ROOM_PORT, "0.0.0.0", () => log(`Student laptops connect to ${roomAddress() || `https://<this laptop>:${ROOM_PORT}`}`));
}

/* ---------------- dashboard (this laptop only) ---------------- */
function dashboardState() {
  const now = Date.now();
  const papers = (state.today?.papers || []).map((p) => {
    const students = (p.students || []).map((s) => {
      const k = keyOf(p.id, s.id);
      const c = state.copies[k];
      const d = state.devices[k];
      const ctl = state.controls[k] || {};
      return {
        id: s.id, name: s.name, adm: s.adm, cls: s.cls,
        connected: !!(d && now - d.last_seen < ONLINE_MS), last_seen: d?.last_seen || null, internet: !!d?.internet, ip: d?.ip || null,
        clock_diff_ms: d?.clock_diff_ms || 0, phase: d?.phase || (c ? (c.final ? "submitted" : "writing") : "not_started"),
        answered: c?.answered || 0, total: c?.total || p.question_count || 0, time_left_ms: d?.time_left_ms || 0,
        final: !!c?.final, stopped: !!ctl.stopped, extra_minutes: ctl.extra_minutes || 0, reopen: ctl.reopen || 0,
        uploaded: c ? (state.uploaded[k] ?? -1) >= c.seq : false,
      };
    });
    const { pack, students: _s, ...meta } = p;
    return { ...meta, students };
  });
  const info = certInfo();
  const ips = localIps();
  return {
    version: VERSION, configured: !!config, room: config?.room || null, api: config?.api || null, fixed_ip: config?.fixed_ip || "",
    internet, address: roomAddress(), ips, cert: info,
    cert_covers_now: !!(info && ips.filter(isPrivate).some((ip) => info.ips.includes(ip))),
    room_server: !!roomServer, today_fetched_at: state.today?.fetched_at || null, papers,
    waiting_upload: Object.entries(state.copies).filter(([k, c]) => (state.uploaded[k] ?? -1) < c.seq).length,
    waiting_events: state.events.length, last_upload: state.last_upload, last_upload_error: state.last_upload_error,
    time: now,
  };
}

const DASH_HTML = () => fs.readFileSync(path.join(DIR, "dashboard.html"), "utf8");
const CA_FILE = () => [path.join(DIR, "school-exams-ca.crt"), path.join(DATA, "school-exams-ca.crt")].find((f) => fs.existsSync(f));

async function dashHandler(req, res) {
  // Only this laptop, only by its own address (stops other web pages from driving the dashboard).
  const host = String(req.headers.host || "");
  if (!new RegExp(`^(127\\.0\\.0\\.1|localhost):${DASH_PORT}$`).test(host)) return send(res, 403, { message: "Open http://127.0.0.1:" + DASH_PORT });
  const url = new URL(req.url, "http://dash");
  if (req.method === "POST" && req.headers["x-dashboard"] !== "1") return send(res, 403, { message: "Forbidden" });
  try {
    if (req.method === "GET" && url.pathname === "/") return send(res, 200, DASH_HTML());
    if (req.method === "GET" && url.pathname === "/api/state") return send(res, 200, dashboardState());
    if (req.method === "GET" && url.pathname === "/school-exams-ca.crt") {
      const f = CA_FILE();
      if (!f) return send(res, 404, { message: "Download today's papers first." });
      res.writeHead(200, { "Content-Type": "application/x-x509-ca-cert", "Content-Disposition": 'attachment; filename="school-exams-ca.crt"' });
      return res.end(fs.readFileSync(f));
    }
    if (req.method === "POST" && url.pathname === "/api/setup") {
      const body = await readBody(req);
      const fixed = String(body.fixed_ip || "").trim();
      if (fixed && !isPrivate(fixed)) return send(res, 400, { message: "The fixed address must be a private Wi-Fi address such as 192.168.137.1." });
      if (body.room_key) {
        const parsed = parseRoomKey(body.room_key);
        const changedToken = !config || config.token !== parsed.token;
        config = { ...parsed, fixed_ip: fixed || config?.fixed_ip || "" };
        writeAtomic(CONFIG_FILE, JSON.stringify(config, null, 2));
        if (changedToken) { state = loadState(); }
      } else if (config) {
        config.fixed_ip = fixed;
        writeAtomic(CONFIG_FILE, JSON.stringify(config, null, 2));
      } else {
        return send(res, 400, { message: "Paste the room key from the Invigilation page." });
      }
      saveNow();
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/api/download") {
      await downloadToday();
      return send(res, 200, { ok: true, papers: state.today.papers.length });
    }
    if (req.method === "POST" && url.pathname === "/api/certificate") {
      await ensureCertificate(true);
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/api/upload") {
      return send(res, 200, await uploadToSchool());
    }
    if (req.method === "POST" && url.pathname === "/api/internet") {
      await refreshInternet();
      return send(res, 200, internet);
    }
    if (req.method === "POST" && url.pathname === "/api/control") {
      const body = await readBody(req);
      const aid = Number(body.assessment_id);
      const sid = Number(body.student_id);
      if (!paperById(aid) || !studentOf(paperById(aid), sid)) return send(res, 404, { message: "Student not on this paper" });
      const k = keyOf(aid, sid);
      const ctl = state.controls[k] || { stopped: false, extra_minutes: 0, reopen: 0 };
      const st = studentOf(paperById(aid), sid);
      if (body.action === "stop") { ctl.stopped = true; addEvent({ type: "stopped_by_invigilator", assessment_id: aid, student_id: sid, detail: body.reason || null }); }
      else if (body.action === "resume") { ctl.stopped = false; addEvent({ type: "note", assessment_id: aid, student_id: sid, detail: "Stop withdrawn by the invigilator" }); }
      else if (body.action === "add_time") {
        const m = Math.max(1, Math.min(120, Math.floor(Number(body.minutes) || 0)));
        ctl.extra_minutes = (ctl.extra_minutes || 0) + m;
        addEvent({ type: "time_added", assessment_id: aid, student_id: sid, detail: `${m} min added (total ${ctl.extra_minutes} min)` });
      } else if (body.action === "reopen") {
        ctl.reopen = (ctl.reopen || 0) + 1;
        ctl.stopped = false; // a reopened paper must not be stopped again at once
        addEvent({ type: "reopen_allowed", assessment_id: aid, student_id: sid, detail: `Reopen #${ctl.reopen}` });
      } else return send(res, 400, { message: "Unknown action" });
      state.controls[k] = ctl;
      saveNow();
      log(`${body.action} for ${st.name} (${st.adm})`);
      return send(res, 200, { ok: true, control: ctl });
    }
    return send(res, 404, { message: "Not found" });
  } catch (err) {
    return send(res, err.status || 400, { message: err.message || "Error" });
  }
}

/* ---------------- start ---------------- */
function start() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 18) { console.error("Node.js 18 or newer is needed. Install the LTS version from https://nodejs.org"); process.exit(1); }
  http.createServer(dashHandler).listen(DASH_PORT, "127.0.0.1", () => {
    const url = `http://127.0.0.1:${DASH_PORT}`;
    log(`Invigilator app ${VERSION}. Dashboard: ${url}`);
    if (!process.env.INVIGILATOR_NO_BROWSER) {
      const cmd = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
      execFile(cmd[0], cmd[1], () => {});
    }
  }).on("error", (err) => {
    console.error(err.code === "EADDRINUSE" ? `The invigilator app is already open. Use http://127.0.0.1:${DASH_PORT}` : err.message);
    process.exit(1);
  });
  startRoomServer();
  refreshInternet().catch(() => {});
  // Internet watch + automatic upload when there is internet.
  setInterval(async () => {
    try {
      const was = internet.ok;
      const ok = await refreshInternet();
      if (ok !== was) log(ok ? "This laptop is ONLINE" : "This laptop is offline");
      if (ok && config) {
        await heartbeat().catch(() => {});
        const pending = state.events.length || Object.entries(state.copies).some(([k, c]) => (state.uploaded[k] ?? -1) < c.seq);
        if (pending) await uploadToSchool().catch((err) => log(`Upload failed: ${err.message}`));
      }
    } catch { /* keep going */ }
  }, 60000);
  process.on("SIGINT", () => { saveNow(); process.exit(0); });
  process.on("SIGTERM", () => { saveNow(); process.exit(0); });
}

if (require.main === module) start();
module.exports = { parseRoomKey, verifyPass, roomHandler, dashHandler, dashboardState, _state: () => state, _setConfig: (c) => { config = c; state = loadState(); } };
