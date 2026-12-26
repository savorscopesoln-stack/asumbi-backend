"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// The public key is deliberately shipped with the executable. The matching
// private key is a platform-only environment secret, never a school asset.
const PUBLIC_KEY = fs.readFileSync(path.join(__dirname, "public-key.txt"), "utf8").trim();
const MAGIC = Buffer.from("DORAVO-SCHOOL-LAN-CONFIG-V1\n", "ascii");
const MAX_ENVELOPE = 64 * 1024;
const TENANT = /^[a-z0-9_-]{1,50}$/;
const TOKEN = /^[a-f0-9]{32,128}$/i;

function publicKey(value = PUBLIC_KEY) {
  if (String(value).includes("-----BEGIN")) return crypto.createPublicKey(value);
  const hex = String(value || "").trim();
  if (!/^[a-f0-9]{64}$/i.test(hex)) throw new Error("Invalid Doravo school-server public key.");
  return crypto.createPublicKey({ key: Buffer.from(`302a300506032b6570032100${hex}`, "hex"), type: "spki", format: "der" });
}
function privateKey(value) {
  if (String(value || "").includes("-----BEGIN")) return crypto.createPrivateKey(value);
  const raw = String(value || "").trim();
  if (!/^[a-f0-9]{64}$/i.test(raw)) throw new Error("LAN_SIGNING_PRIVATE_KEY must be a 32-byte hexadecimal Ed25519 seed (64 hex characters).");
  return crypto.createPrivateKey({ key: Buffer.from(`302e020100300506032b657004220420${raw}`, "hex"), type: "pkcs8", format: "der" });
}
function keyId(value = PUBLIC_KEY) {
  const raw = publicKey(value).export({ type: "spki", format: "der" }).subarray(-32);
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
}
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  return JSON.stringify(value);
}
function publicFromPrivate(secret) { return crypto.createPublicKey(privateKey(secret)).export({ type: "spki", format: "der" }).subarray(-32).toString("hex"); }
function sign(payload, secret) {
  const bytes = Buffer.from(canonical(payload));
  const key = privateKey(secret);
  const signature = crypto.sign(null, bytes, key);
  return { v: 1, key_id: keyId(publicFromPrivate(secret)), payload: bytes.toString("base64url"), signature: signature.toString("base64url") };
}
function decode(value) {
  if (Buffer.isBuffer(value)) return JSON.parse(value.toString("utf8"));
  if (value && typeof value === "object") return value;
  const s = String(value || "").trim();
  if (!s) throw new Error("This executable was not downloaded from a Doravo school admin account.");
  if (s.startsWith("{")) return JSON.parse(s);
  return JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
}
function verify(value, pub = PUBLIC_KEY) {
  const e = decode(value);
  if (!e || e.v !== 1 || typeof e.payload !== "string" || typeof e.signature !== "string" || e.key_id !== keyId(pub)) throw new Error("Invalid Doravo school-server configuration signature.");
  const body = Buffer.from(e.payload, "base64url");
  const sig = Buffer.from(e.signature, "base64url");
  if (body.length > MAX_ENVELOPE || sig.length !== 64 || !crypto.verify(null, body, publicKey(pub), sig)) throw new Error("Invalid Doravo school-server configuration signature.");
  let payload;
  try { payload = JSON.parse(body.toString("utf8")); } catch { throw new Error("Invalid Doravo school-server configuration."); }
  validate(payload);
  return payload;
}
function validate(p) {
  if (!p || p.v !== 1 || !TENANT.test(String(p.tenant_key || "")) || p.school_wide !== true || !Number.isInteger(p.device_id) || p.device_id < 1 || !TOKEN.test(String(p.sync_token || "")) || String(p.operator_password || "").length < 12 || String(p.operator_password || "").length > 128 || Array.from(String(p.school_name || "")).length > 200 || !/^[a-z0-9-]{16,64}$/i.test(String(p.download_id || "")) || !Number.isFinite(Date.parse(p.issued_at))) throw new Error("Invalid Doravo school-server configuration.");
  let url;
  try { url = new URL(p.api_url); } catch { throw new Error("Invalid Doravo cloud API address in the executable."); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || !url.pathname.endsWith("/api")) throw new Error("The Doravo cloud API must be HTTPS and end in /api.");
  return p;
}
function append(template, envelope) {
  if (!Buffer.isBuffer(template) || template.length < 2 || template[0] !== 0x4d || template[1] !== 0x5a) throw new Error("The Windows server template is not a valid executable.");
  if (read(template)) throw new Error("The Windows server template is already configured for a school. Deploy only the generic template.");
  const raw = Buffer.from(typeof envelope === "string" ? envelope : JSON.stringify(envelope));
  if (raw.length > MAX_ENVELOPE) throw new Error("The school configuration is too large.");
  const len = Buffer.alloc(8); len.writeBigUInt64BE(BigInt(raw.length));
  return Buffer.concat([template, raw, len, MAGIC]);
}
function read(file) {
  if (!Buffer.isBuffer(file) || file.length < MAGIC.length + 8 || !file.subarray(file.length - MAGIC.length).equals(MAGIC)) return null;
  const n = Number(file.readBigUInt64BE(file.length - MAGIC.length - 8));
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_ENVELOPE || n > file.length - MAGIC.length - 8) throw new Error("The school configuration in this executable is damaged.");
  return file.subarray(file.length - MAGIC.length - 8 - n, file.length - MAGIC.length - 8);
}
function fromEnv(value = process.env.DORAVO_SCHOOL_CONFIG) { return value ? verify(value) : null; }
function assertSameSchool(store, value) {
  const tenant = store.binding?.tenant_key || store.state?.binding?.tenant_key;
  if (!tenant) return;
  const got = String(value || "").trim().toLowerCase();
  if (got !== tenant) throw new Error(`This executable is locked to school ${tenant}. It cannot use another school's data or configuration.`);
}
module.exports = { PUBLIC_KEY, MAGIC, MAX_ENVELOPE, TENANT, TOKEN, publicKey, privateKey, publicFromPrivate, keyId, canonical, sign, verify, validate, append, read, fromEnv, assertSameSchool };
