"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const license = require("../services/offlineExams/school-server/license");

const DEFAULT_TEMPLATE = path.join(__dirname, "../services/offlineExams/school-server/windows/Doravo-School-Server-template.exe");
const KNOWN_ORIGINS = new Set([
  "https://www.doravo.co.ke", "https://doravo.co.ke",
  "https://www.doravocore.co.ke", "https://doravocore.co.ke",
  "https://asumbi.vercel.app",
]);
class DownloadError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
const unavailable = (message) => new DownloadError(503, "LAN_DOWNLOAD_UNAVAILABLE", message);
function cleanUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  let u;
  try { u = new URL(raw); } catch { throw unavailable("The configured Doravo cloud API URL is invalid. Set LAN_PUBLIC_API_URL to a full HTTPS address ending in /api."); }
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) throw unavailable("The Doravo cloud API URL must use HTTPS with no credentials, query or fragment.");
  return u.href.replace(/\/+$/, "");
}
function apiBase(value) { const u = cleanUrl(value); if (!u) return ""; const parsed = new URL(u); if (parsed.pathname === "/api") return u; const i = parsed.pathname.indexOf("/api/"); if (i >= 0) return `${parsed.origin}${parsed.pathname.slice(0, i + 4)}`; return `${u}/api`; }
function originOf(value) { try { const u = new URL(value); return u.protocol === "https:" && !u.username && !u.password ? u.origin : ""; } catch { return ""; } }
function apiUrl(req, env = process.env) {
  if (env.LAN_PUBLIC_API_URL) return apiBase(env.LAN_PUBLIC_API_URL);
  if (env.OFFLINE_EXAMS_API_URL) return apiBase(env.OFFLINE_EXAMS_API_URL);
  if (env.PUBLIC_API_ORIGIN) return apiBase(env.PUBLIC_API_ORIGIN);
  const configured = [env.FRONTEND_URL, env.WEBSITE_URL].filter(Boolean).flatMap((x) => String(x).split(",")).map((x) => originOf(x.trim())).filter(Boolean);
  const mapped = String(env.DB_TENANT_ORIGIN_MAP || "").split(",").map((v) => { const i = v.lastIndexOf(":"); return originOf(i >= 0 ? v.slice(0, i).trim() : ""); }).filter(Boolean);
  const origin = originOf(req?.get?.("origin") || req?.headers?.origin || "");
  if (origin && (KNOWN_ORIGINS.has(origin) || configured.includes(origin) || mapped.includes(origin))) return `${origin}/api`;
  const host = String(req?.get?.("x-forwarded-host") || req?.get?.("host") || req?.headers?.host || "").split(",")[0].trim();
  const hostOrigin = originOf(`https://${host}`);
  if (hostOrigin && (KNOWN_ORIGINS.has(hostOrigin) || configured.includes(hostOrigin) || mapped.includes(hostOrigin))) return `${hostOrigin}/api`;
  if (configured.length) return `${configured[0]}/api`;
  throw unavailable("The Doravo platform must set LAN_PUBLIC_API_URL to its public HTTPS API address ending in /api.");
}
function secret(env = process.env) {
  let value = String(env.LAN_SIGNING_PRIVATE_KEY || "").trim();
  if (!value && env.LAN_SIGNING_PRIVATE_KEY_FILE) { try { value = fs.readFileSync(env.LAN_SIGNING_PRIVATE_KEY_FILE, "utf8").trim(); } catch { throw unavailable("The Doravo Windows download signing key file is unavailable."); } }
  if (!value) throw unavailable("The Doravo Windows download signing key is not configured. Set LAN_SIGNING_PRIVATE_KEY on the backend.");
  try { if (license.publicFromPrivate(value) !== license.PUBLIC_KEY) throw new Error("mismatch"); } catch { throw unavailable("The Doravo Windows download signing key does not match the executable template. Use the matching platform secret."); }
  return value;
}
function template(file = process.env.LAN_EXE_PATH || DEFAULT_TEMPLATE) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size < 1024) throw new Error("missing");
    const fd = fs.openSync(file, "r");
    try {
      const head = Buffer.alloc(64); fs.readSync(fd, head, 0, head.length, 0);
      if (head[0] !== 0x4d || head[1] !== 0x5a || head.readUInt32LE(60) + 4 > stat.size) throw new Error("not PE");
      const pe = Buffer.alloc(4); fs.readSync(fd, pe, 0, 4, head.readUInt32LE(60));
      if (pe.toString("hex") !== "50450000") throw new Error("not PE");
      const size = Math.min(stat.size, license.MAX_ENVELOPE + license.MAGIC.length + 8);
      const tail = Buffer.alloc(size); fs.readSync(fd, tail, 0, size, stat.size - size);
      if (license.read(tail)) throw new Error("personalized");
    } finally { fs.closeSync(fd); }
    return { file, size: stat.size };
  } catch (e) {
    if (e.message === "personalized") throw unavailable("Deploy only the generic Windows server template. A school-personalized executable must not be used as the template.");
    throw unavailable("The Doravo Windows server template is missing or invalid. Deploy Doravo-School-Server-template.exe or set LAN_EXE_PATH.");
  }
}
function filename(tenant) { return `Doravo-School-Server-${String(tenant).replace(/[^a-z0-9_-]/gi, "_")}.exe`; }
function password() { return crypto.randomBytes(18).toString("base64url"); }
function token() { return crypto.randomBytes(24).toString("hex"); }
function payload({ tenant, school, api, token, password, deviceId, now = new Date() }) {
  return { v: 1, tenant_key: tenant, school_name: Array.from(String(school || tenant)).slice(0, 200).join(""), api_url: api, sync_token: token, operator_password: password, school_wide: true, device_id: deviceId, download_id: crypto.randomUUID(), issued_at: now.toISOString(), template_version: "1.0.0" };
}
function envelope(value, key) { license.validate(value); return license.sign(value, key); }
function tailBytes(envelope) { const raw = Buffer.from(JSON.stringify(envelope)); const len = Buffer.alloc(8); len.writeBigUInt64BE(BigInt(raw.length)); return Buffer.concat([raw, len, license.MAGIC]); }
module.exports = { DEFAULT_TEMPLATE, DownloadError, unavailable, cleanUrl, apiBase, originOf, apiUrl, secret, template, filename, password, token, payload, envelope, tailBytes };
