"use strict";
const sql = require("mssql");
const { getPool, listTenantKeys } = require("../config/db");
const schoolServer = require("../utils/lanSchoolServer");
const proof = require("../services/offlineExams/school-server/kiosk-proof");
const seb = require("../utils/sebSettings");
const hits = new Map();
const limiter = (key, max, now = Date.now()) => { if (hits.size > 10000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k); const v = hits.get(key) || { n: 0, reset: now + 600000 }; if (v.reset < now) { v.n = 0; v.reset = now + 600000; } v.n++; hits.set(key, v); return v.n > max; };
async function find(req, id) {
  const preferred = String(req.tenant || "default").toLowerCase();
  const keys = preferred !== "default" ? [preferred] : listTenantKeys();
  for (const tenant of keys) {
    try {
      const pool = tenant === preferred && req.pool ? req.pool : await getPool(tenant);
      const r = await pool.request().input("id", sql.Int, id).query(`SELECT id, title, ISNULL(require_seb,0) AS require_seb, seb_quit_password FROM e_assessments WHERE id=@id`);
      if (r.recordset?.[0]) return { ...r.recordset[0], pool, tenant };
    } catch (e) { if (tenant === preferred && preferred !== "default") throw e; }
  }
  return null;
}
async function enroll(req, res) {
  res.set("Cache-Control", "no-store");
  const id = Number(req.params.id), publicKey = String(req.body?.public_key || "");
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ success: false, message: "Invalid assessment ID." });
  try { proof.cleanPublic(publicKey); } catch { return res.status(400).json({ success: false, message: "A valid Doravo kiosk installation key is required." }); }
  const ip = String(req.clientIp || req.ip || "unknown");
  if (limiter(`ip:${ip}`, 2000) || limiter(`key:${publicKey}`, 30)) return res.status(429).json({ success: false, message: "Too many kiosk enrollments. Wait ten minutes and try again." });
  try {
    const a = await find(req, id); if (!a) return res.status(404).json({ success: false, message: "Assessment not found." });
    let secret; try { secret = schoolServer.secret(); } catch (e) { return res.status(503).json({ success: false, code: "KIOSK_UNAVAILABLE", message: "The Doravo platform signing key is not configured. Ask the platform administrator to set LAN_SIGNING_PRIVATE_KEY." }); }
    let settings = {}; try { settings = await seb.getSebSettings(a.pool, require("../services/offlineExams/repo")); } catch { /* defaults */ }
    let school = a.tenant; try { const r = await a.pool.request().query(`SELECT TOP 1 schoolName FROM SchoolSettings WHERE id=1`); school = String(r.recordset?.[0]?.schoolName || school).slice(0, 120); } catch { /* optional */ }
    const quit = seb.effectiveQuitPassword(settings, a.seb_quit_password);
    const policy = { quit_hash: quit ? proof.hash(quit) : "", block_internet: !!settings.block_internet, reload: settings.reload_button !== false, clock: settings.show_clock !== false, spellcheck: !!settings.spell_check, school };
    const token = proof.issue({ tenant: a.tenant, assessment: id, public_key: publicKey, secret, policy });
    const decoded = proof.token(token, proof.publicFromPrivate(secret));
    return res.json({ success: true, token, expires_at: decoded.expires_at, policy, school: a.tenant });
  } catch (e) { console.error("KIOSK ENROLL ERROR:", e.message); return res.status(500).json({ success: false, message: "Could not enroll this kiosk. Try again." }); }
}
module.exports = { enroll };
