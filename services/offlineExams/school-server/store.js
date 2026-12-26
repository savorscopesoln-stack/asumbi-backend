/* Encrypted, crash-safe disk store. No npm packages or SQL Server are needed on the LAN. */
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { uuid } = require("./contract");
const MAGIC = Buffer.from("DORAVO1\n");
const empty = () => ({ version: 1, config: {}, papers: {}, sessions: {}, outbox: {}, evidenceOutbox: {}, deviceAccess: {}, admin: null, sync: { last: null, error: null } });
function atomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${uuid()}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try { fs.writeFileSync(fd, value); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  try { const d = fs.openSync(path.dirname(file), "r"); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch { /* Windows */ }
}
function passwordHash(password, salt = crypto.randomBytes(16).toString("hex")) { return { salt, hash: crypto.scryptSync(String(password), salt, 64).toString("hex") }; }
function passwordMatches(password, value) { if (!value?.salt || !value?.hash) return false; const got = crypto.scryptSync(String(password || ""), value.salt, 64); const want = Buffer.from(value.hash, "hex"); return got.length === want.length && crypto.timingSafeEqual(got, want); }
class Store {
  constructor(dir, { adminPassword = "", now = Date.now, binding = null } = {}) {
    this.dir = path.resolve(dir); fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.now = now; this.cache = { papers: new Map(), sessions: new Map() };
    const keyFile = path.join(this.dir, "master.key");
    if (!fs.existsSync(keyFile)) atomic(keyFile, crypto.randomBytes(32));
    try { fs.chmodSync(keyFile, 0o600); } catch { /* Windows */ }
    this.key = fs.readFileSync(keyFile); if (this.key.length !== 32) throw new Error("The school server master key is invalid. Restore it from your secure backup; do not delete it.");
    this.state = this.read("state.enc", empty());
    const stored = this.state.binding || null;
    if (stored && binding && stored.tenant_key !== binding.tenant_key) throw new Error(`This data directory belongs to school ${stored.tenant_key}, not ${binding.tenant_key}. Choose a separate SCHOOL_DATA_DIR; no data was changed.`);
    if (binding && !stored && (Object.keys(this.state.papers || {}).length || Object.keys(this.state.sessions || {}).length)) throw new Error("This data directory contains an unbound school server. Use a separate SCHOOL_DATA_DIR for the configured executable; no data was changed.");
    this.binding = binding ? { tenant_key: binding.tenant_key, school_name: binding.school_name || binding.tenant_key, api_url: binding.api_url, school_wide: true, device_id: binding.device_id } : stored;
    if (binding && (!stored || JSON.stringify(stored) !== JSON.stringify(this.binding))) { this.state.binding = this.binding; this.saveState(); }
    this.generatedPassword = null;
    if (adminPassword) { if (String(adminPassword).length < 12) throw new Error("SCHOOL_ADMIN_PASSWORD must contain at least 12 characters."); if (!this.state.admin || process.env.SCHOOL_RESET_ADMIN_PASSWORD === "1") { this.state.admin = passwordHash(adminPassword); this.generatedPassword = binding ? adminPassword : null; this.saveState(); } }
    else if (!this.state.admin) { this.generatedPassword = crypto.randomBytes(15).toString("base64url"); this.state.admin = passwordHash(this.generatedPassword); this.saveState(); }
  }
  seal(value) { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv("aes-256-gcm", this.key, iv); const body = Buffer.concat([c.update(Buffer.from(JSON.stringify(value), "utf8")), c.final()]); return Buffer.concat([MAGIC, iv, c.getAuthTag(), body]); }
  open(buf) { if (!Buffer.isBuffer(buf) || !buf.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("Unrecognised encrypted data"); const iv = buf.subarray(MAGIC.length, MAGIC.length + 12); const tag = buf.subarray(MAGIC.length + 12, MAGIC.length + 28); const d = crypto.createDecipheriv("aes-256-gcm", this.key, iv); d.setAuthTag(tag); return JSON.parse(Buffer.concat([d.update(buf.subarray(MAGIC.length + 28)), d.final()]).toString("utf8")); }
  file(name) { return path.join(this.dir, name); }
  read(name, fallback = null) { const f = this.file(name); if (!fs.existsSync(f)) return fallback; try { return this.open(fs.readFileSync(f)); } catch (e) { throw new Error(`Cannot decrypt ${name}. Restore the matching master.key and data backup; no data was overwritten. (${e.message})`); } }
  write(name, value) { atomic(this.file(name), this.seal(value)); }
  saveState() { this.write("state.enc", this.state); }
  checkAdmin(password) { return passwordMatches(password, this.state.admin); }
  setAdmin(password) { if (String(password || "").length < 12) throw new Error("Use at least 12 characters for the operator password."); this.state.admin = passwordHash(password); this.saveState(); }
  paper(id) { const k = String(id); if (!this.cache.papers.has(k)) { const p = this.read(`papers/${k}.enc`); if (p) this.cache.papers.set(k, p); } return this.cache.papers.get(k) || null; }
  savePaper(p) { const k = String(p.assessment.id); this.write(`papers/${k}.enc`, p); this.cache.papers.set(k, p); const old = this.state.papers[k] || {}; this.state.papers[k] = { id: p.assessment.id, title: p.assessment.title || "", subject: p.assessment.subject || "", imported_at: p.imported_at || this.now(), questions: (p.questions || []).length, roster: (p.roster || []).length, missing_images: p.missing_images || 0, local_active: old.local_active, local_started_at: old.local_started_at, local_seb_keys: old.local_seb_keys || "", local_seb_config: old.local_seb_config || null }; this.saveState(); }
  paperState(id) { return this.state.papers[String(id)] || null; }
  sessionKey(aid, sid) { return `${Number(aid)}:${Number(sid)}`; }
  session(aid, sid) { const k = this.sessionKey(aid, sid); if (!this.cache.sessions.has(k)) { const s = this.read(`sessions/${k}.enc`); if (s) this.cache.sessions.set(k, s); } return this.cache.sessions.get(k) || null; }
  saveSession(s) { const k = this.sessionKey(s.assessment_id, s.student_id); this.write(`sessions/${k}.enc`, s); this.cache.sessions.set(k, s); if (!this.state.sessions[k]) { this.state.sessions[k] = { assessment_id: s.assessment_id, student_id: s.student_id }; this.saveState(); } }
  sessions() { return Object.values(this.state.sessions).map((v) => this.session(v.assessment_id, v.student_id)).filter(Boolean); }
  evidence(id) { return this.read(`evidence/${String(id).replace(/[^a-f0-9]/gi, "")}.enc`); }
  saveEvidence(id, value) { if (!/^[a-f0-9]{40,64}$/i.test(String(id))) throw new Error("Invalid evidence ID"); this.write(`evidence/${id}.enc`, value); }
  event(s, type, detail = null) { s.events = s.events || []; const ev = { id: uuid(), type, detail: detail == null ? null : String(detail).slice(0, 400), at: this.now() }; s.events.push(ev); if (s.events.length > 2000) s.events = s.events.slice(-2000); return ev; }
}
module.exports = { Store, passwordHash, passwordMatches, atomic };
