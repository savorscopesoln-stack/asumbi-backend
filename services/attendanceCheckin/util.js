/**
 * Shared helpers for QR + face check-in.
 */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

/** Per-school env value: KEY_<TENANT> wins over KEY (same convention as the fees module). */
function tenantEnv(tenant, key, fallback = "") {
  const t = String(tenant || "default").toUpperCase().replace(/[^A-Z0-9]/g, "_");
  if (t !== "DEFAULT") {
    const v = process.env[`${key}_${t}`];
    if (v !== undefined && v !== "") return v;
  }
  const v = process.env[key];
  return v !== undefined && v !== "" ? v : fallback;
}

const httpError = (status, message, extra) => Object.assign(new Error(message), { status }, extra || {});

const b64u = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64u = (s) => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");
const hmac = (secret, text) => crypto.createHmac("sha256", String(secret)).update(String(text)).digest();
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const newSecret = () => crypto.randomBytes(24).toString("hex");

/* ---------------- rotating QR codes ----------------
   The code on the classroom screen is  A<sessionId>.<window>.<sig>  where window = floor(now / rotate).
   It changes every `rotate` seconds; the current and previous window are accepted (plus one ahead
   for clock skew), so a photo forwarded to a friend stops working within ~2 rotations. */
const windowOf = (now, rotate) => Math.floor(now / 1000 / rotate);
const codeSig = (secret, sessionId, w) => b64u(hmac(secret, `qr:${sessionId}:${w}`)).slice(0, 14);

function makeQrCode(session, rotate, now = Date.now()) {
  const w = windowOf(now, rotate);
  const nextAt = (w + 1) * rotate * 1000;
  return { code: `A${session.id}.${w.toString(36)}.${codeSig(session.secret, session.id, w)}`, expiresIn: Math.max(1, Math.round((nextAt - now) / 1000)), rotate };
}

/** Returns the session id inside a scanned code (or URL containing ?c=), without checking it. */
function parseQrCode(raw) {
  let s = String(raw || "").trim();
  const m = s.match(/[?&]c=([^&#\s]+)/);
  if (m) s = decodeURIComponent(m[1]);
  const p = s.match(/^A(\d{1,9})\.([0-9a-z]{1,12})\.([A-Za-z0-9_-]{14})$/);
  if (!p) return null;
  return { sessionId: Number(p[1]), window: parseInt(p[2], 36), sig: p[3] };
}

function checkQrCode(parsed, session, rotate, now = Date.now()) {
  if (!parsed || !session || parsed.sessionId !== session.id) return { ok: false, reason: "invalid" };
  const cur = windowOf(now, rotate);
  if (parsed.window > cur + 1) return { ok: false, reason: "invalid" };
  if (!safeEqual(parsed.sig, codeSig(session.secret, session.id, parsed.window))) return { ok: false, reason: "invalid" };
  if (parsed.window < cur - 1) return { ok: false, reason: "expired" };
  return { ok: true };
}

/* ---------------- 4-digit passcode ----------------
   When the location check is off, the classroom screen shows a 4-digit passcode under the QR.
   It is derived from the same window as the QR, so it changes together with the code. */
function passcodeFor(session, w) {
  return String(hmac(session.secret, `pin:${session.id}:${w}`).readUInt32BE(0) % 10000).padStart(4, "0");
}

/* ---------------- check-in tickets ----------------
   After a valid scan (and passcode or location check) the student gets a short-lived ticket; the
   face photo must be sent with it. Signed with the session secret so it is useless for another session.
   kind "p" = a pending scan that still needs the passcode or the phone's location. The signature
   covers the kind, so a pending token can never be used as a check-in ticket. */
const TICKET_SECONDS = 180;
const PENDING_SECONDS = 120;

function makeTicket(session, payload, now = Date.now(), kind = "t", seconds = TICKET_SECONDS) {
  const body = b64u(JSON.stringify({ ...payload, s: session.id, exp: Math.floor(now / 1000) + seconds }));
  return `${body}.${b64u(hmac(session.secret, `${kind}:${body}`)).slice(0, 22)}`;
}

function readTicketUnverified(ticket) {
  const [body] = String(ticket || "").split(".");
  try { return JSON.parse(fromB64u(body).toString("utf8")); } catch { return null; }
}

function verifyTicket(ticket, session, now = Date.now(), kind = "t") {
  const [body, sig] = String(ticket || "").split(".");
  if (!body || !sig || !session) return null;
  if (!safeEqual(sig, b64u(hmac(session.secret, `${kind}:${body}`)).slice(0, 22))) return null;
  const p = readTicketUnverified(ticket);
  if (!p || p.s !== session.id || !(p.exp * 1000 > now)) return null;
  return p;
}

/* ---------------- location ---------------- */
function distanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(a))));
}
const isLat = (v) => Number.isFinite(v) && v >= -90 && v <= 90;
const isLng = (v) => Number.isFinite(v) && v >= -180 && v <= 180;

/* ---------------- RFID card numbers ----------------
   USB desk readers type the card number like a keyboard, usually as a 10-digit decimal; phones
   (Web NFC) report hex bytes "04:a2:1b:...". The same card can look different on two readers,
   so every lookup tries the common forms of the same number. */
function normalizeUid(raw) {
  return String(raw || "").trim().toUpperCase().replace(/[\s:\-]/g, "").replace(/^0X/, "").slice(0, 40);
}
function uidVariants(raw) {
  const u = normalizeUid(raw);
  if (!u) return [];
  const out = new Set([u]);
  const reverseBytes = (hex) => (hex.match(/../g) || []).reverse().join("");
  if (/^\d{6,10}$/.test(u)) {
    const n = Number(u);
    if (n > 0 && n <= 0xffffffff) {
      const hex = n.toString(16).toUpperCase().padStart(8, "0");
      out.add(hex);
      out.add(reverseBytes(hex));
      out.add(String(n).padStart(10, "0"));
      out.add(String(n));
    }
  }
  if (/^[0-9A-F]{8}$/.test(u)) {
    out.add(String(parseInt(u, 16)).padStart(10, "0"));
    out.add(String(parseInt(reverseBytes(u), 16)).padStart(10, "0"));
    out.add(reverseBytes(u));
  }
  return [...out].filter(Boolean).slice(0, 8);
}

/* ---------------- classes ---------------- */
const normClass = (c) => String(c || "").trim().toUpperCase().replace(/\s+/g, " ");
const ALL_CLASSES = "*";
const sessionHasClass = (classes, studentClass) =>
  (classes || []).some((c) => c === ALL_CLASSES || normClass(c) === normClass(studentClass));

/* ---------------- photos on disk ----------------
   Never served as public static files — only through the authenticated photo route. */
// Default: <backend>/uploads/.attendance/<school> — the same uploads folder (Render disk) as every
// other upload (utils/uploadPaths.js). Dot-folders are never served by the /uploads static route.
let UPLOADS_ROOT;
try { ({ UPLOADS_ROOT } = require("../../utils/uploadPaths")); } catch { UPLOADS_ROOT = path.join(process.cwd(), "uploads"); }
/* Face photos go on the Render persistent disk, so they survive deploys and restarts:
     <disk>/.attendance/<school>/<yyyy-mm>/<file>.jpg
   <disk> = UPLOADS_DISK_DIR, default /opt/render/project/src/uploads (where the school's disk is mounted).
   Off Render (local development) that folder does not exist, so backend/uploads is used instead.
   ATTENDANCE_STORAGE_DIR still overrides everything. The dot-folder is never served publicly
   (server.js 404s any /uploads path with a dot segment); photos are streamed only to signed-in staff. */
const RENDER_DISK_UPLOADS = "/opt/render/project/src/uploads";
function diskUploadsDir() {
  const dir = process.env.UPLOADS_DISK_DIR || RENDER_DISK_UPLOADS;
  try { return fs.statSync(dir).isDirectory() ? dir : null; } catch { return null; }
}
function photoBase(tenant) {
  const env = tenantEnv(tenant, "ATTENDANCE_STORAGE_DIR");
  if (env) return { dir: env, source: "ATTENDANCE_STORAGE_DIR" };
  const disk = diskUploadsDir();
  if (disk) return { dir: path.join(disk, ".attendance"), source: "Render disk" };
  return { dir: path.join(UPLOADS_ROOT, ".attendance"), source: "local backend/uploads (no Render disk found)" };
}
function storageRoot(tenant) {
  return path.join(photoBase(tenant).dir, String(tenant || "default").replace(/[^A-Za-z0-9_-]/g, "_"));
}
function isJpeg(buf) {
  return Buffer.isBuffer(buf) && buf.length > 200 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

/* ---------------- dates ---------------- */
const tz = (tenant) => tenantEnv(tenant, "ATTENDANCE_TZ", "Africa/Nairobi");
const isIsoDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || "")) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
function fmtTime(d, tenant) {
  if (!d) return "";
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz(tenant), hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(d));
}
function fmtDate(d, tenant, opts = { day: "2-digit", month: "short", year: "numeric" }) {
  if (!d) return "";
  const date = typeof d === "string" && isIsoDate(d) ? new Date(`${d}T12:00:00Z`) : new Date(d);
  return new Intl.DateTimeFormat("en-GB", { timeZone: typeof d === "string" && isIsoDate(d) ? "UTC" : tz(tenant), ...opts }).format(date);
}

module.exports = {
  tenantEnv, httpError, newSecret, b64u, hmac, safeEqual,
  makeQrCode, parseQrCode, checkQrCode, windowOf,
  makeTicket, verifyTicket, readTicketUnverified, TICKET_SECONDS, PENDING_SECONDS, passcodeFor,
  distanceMeters, isLat, isLng,
  normalizeUid, uidVariants,
  normClass, ALL_CLASSES, sessionHasClass,
  storageRoot, photoBase, diskUploadsDir, RENDER_DISK_UPLOADS, isJpeg, tz, isIsoDate, fmtTime, fmtDate,
};
