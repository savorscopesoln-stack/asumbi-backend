/* Doravo Exam Kiosk: platform-signed enrollment plus a per-installation Ed25519 request proof.
   The platform signs only the public key; the installation's private key never leaves the computer.
   This is a software client proof, not hardware attestation. Keep invigilation enabled. */
"use strict";
const crypto = require("crypto");
const VERSION = 1;
const TOKEN_TTL = 7 * 86400 * 1000;
const SKEW = 5 * 60 * 1000;
const HEADER = { token: "x-doravo-kiosk-token", proof: "x-doravo-kiosk-proof", time: "x-doravo-kiosk-time", nonce: "x-doravo-kiosk-nonce" };
const canonical = (v) => Array.isArray(v) ? `[${v.map(canonical).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}` : JSON.stringify(v);
const hash = (v) => crypto.createHash("sha256").update(String(v || ""), "utf8").digest("hex");
const b64 = (v) => Buffer.from(v).toString("base64url");
const raw = (v) => Buffer.from(String(v || ""), "base64url");
function publicKey(value) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/i.test(value)) throw new Error("Invalid Doravo kiosk public key.");
  return crypto.createPublicKey({ key: Buffer.from(`302a300506032b6570032100${value}`, "hex"), type: "spki", format: "der" });
}
function privateKey(value) {
  if (typeof value === "string" && value.includes("-----BEGIN")) return crypto.createPrivateKey(value);
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/i.test(value)) throw new Error("Invalid Doravo kiosk signing key.");
  return crypto.createPrivateKey({ key: Buffer.from(`302e020100300506032b657004220420${value}`, "hex"), type: "pkcs8", format: "der" });
}
function publicFromPrivate(value) { return crypto.createPublicKey(privateKey(value)).export({ type: "spki", format: "der" }).subarray(-32).toString("hex"); }
function keyPair() { const pair = crypto.generateKeyPairSync("ed25519"); return { publicKey: pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex"), privateKey: pair.privateKey.export({ type: "pkcs8", format: "der" }).subarray(-32).toString("hex") }; }
function cleanPublic(value) { publicKey(value); return value.toLowerCase(); }
function issue({ tenant, assessment, public_key, secret, policy = {}, now = Date.now(), ttl = TOKEN_TTL }) {
  const p = { v: VERSION, tenant: String(tenant || "default").toLowerCase(), assessment: Number(assessment), public_key: cleanPublic(public_key), issued_at: Number(now), expires_at: Number(now) + Math.min(TOKEN_TTL, Math.max(60000, Number(ttl) || TOKEN_TTL)), policy };
  if (!/^[a-z0-9_-]{1,50}$/.test(p.tenant) || !Number.isInteger(p.assessment) || p.assessment < 1) throw new Error("Invalid Doravo kiosk enrollment scope.");
  const data = Buffer.from(canonical(p));
  return b64(JSON.stringify({ v: VERSION, payload: b64(data), signature: b64(crypto.sign(null, data, privateKey(secret))), key: publicFromPrivate(secret) }));
}
function token(value, public_key, { tenant, assessment, now = Date.now() } = {}) {
  if (typeof value !== "string" || value.length > 12000) return null;
  try {
    const e = JSON.parse(raw(value).toString("utf8")); if (e.v !== VERSION || e.key !== String(public_key || "").toLowerCase() || !/^[A-Za-z0-9_-]{80,100}$/.test(e.signature || "")) return null;
    const data = raw(e.payload); if (data.length > 8000 || !crypto.verify(null, data, publicKey(public_key), raw(e.signature))) return null;
    const p = JSON.parse(data.toString("utf8"));
    if (p.v !== VERSION || !Number.isInteger(p.assessment) || p.assessment < 1 || !Number.isFinite(p.issued_at) || !Number.isFinite(p.expires_at) || p.expires_at <= p.issued_at || p.expires_at - p.issued_at > TOKEN_TTL + 1000 || p.issued_at > now + SKEW || p.expires_at <= now || (tenant && String(tenant).toLowerCase() !== p.tenant) || (assessment && Number(assessment) !== p.assessment)) return null;
    cleanPublic(p.public_key); return p;
  } catch { return null; }
}
function message(method, url, time, nonce) { return `DORAVO-KIOSK:${VERSION}\n${String(method || "GET").toUpperCase()}\n${url}\n${time}\n${nonce}`; }
function headers({ token: t, private_key, method = "GET", url, now = Date.now(), nonce = crypto.randomUUID() }) {
  const time = String(Number(now)); const signature = crypto.sign(null, Buffer.from(message(method, url, time, nonce)), privateKey(private_key));
  return { [HEADER.token]: t, [HEADER.proof]: b64(signature), [HEADER.time]: time, [HEADER.nonce]: nonce };
}
function replayCache() { const seen = new Map(); return { used(key, now) { if (seen.size > 20000) for (const [k, v] of seen) if (v < now - SKEW) seen.delete(k); if (seen.has(key)) return true; seen.set(key, now); return false; } }; }
function verify(req, { public_key, tenant, assessment, urls = [], now = Date.now(), replay = null } = {}) {
  const get = (n) => typeof req.get === "function" ? req.get(n) : req.headers?.[n];
  const t = token(get(HEADER.token), public_key, { tenant, assessment, now }); if (!t) return false;
  const time = String(get(HEADER.time) || ""), nonce = String(get(HEADER.nonce) || ""), proof = String(get(HEADER.proof) || "");
  if (!/^\d{13}$/.test(time) || Math.abs(now - Number(time)) > SKEW || !/^[a-zA-Z0-9-]{16,64}$/.test(nonce) || !/^[A-Za-z0-9_-]{86,88}$/.test(proof)) return false;
  const sig = raw(proof); if (sig.length !== 64) return false;
  const method = req.method || "GET"; const good = urls.some((url) => crypto.verify(null, Buffer.from(message(method, url, time, nonce)), publicKey(t.public_key), sig));
  if (!good) return false;
  if (replay && replay.used(`${t.public_key}:${nonce}`, now)) return false;
  return true;
}
module.exports = { VERSION, TOKEN_TTL, HEADER, canonical, hash, publicKey, privateKey, publicFromPrivate, keyPair, cleanPublic, issue, token, message, headers, replayCache, verify };
