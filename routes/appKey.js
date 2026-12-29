/* =========================================================================
   /api/auth/app-key — fingerprint / face sign-in in the Android app (update 77, app 1.6.0).
   How it works and why: utils/appKey.js. Who may sign in: utils/loginSession.js (the same
   rules as the password login). Rows live in UserPasskeys (routes/passkey.js).

     POST /register/options   (signed in)  challenge to turn it on for this phone
     POST /register/verify    (signed in)  { keyId, publicKey, signature, challengeToken, label }
     POST /login/options                    challenge
     POST /login/verify                     { keyId, signature, challengeToken } -> { token, user }
     POST /reauth/options     (signed in)  "Confirm it's you" with a scan
     POST /reauth/verify      (signed in)  { keyId, signature, challengeToken } -> { token, authTime }
========================================================================= */
const express = require("express");
const jwt = require("jsonwebtoken");
const { sql, getPool, listTenantKeys } = require("../config/db");
const { protect } = require("../middleware/authMiddleware");
const { signSession } = require("../utils/sessionToken");
const AK = require("../utils/appKey");
const { buildLogin } = require("../utils/loginSession");
const { ensureTable } = require("./passkey");
const LA = require("../utils/linkAudit"); // Finance link-click + login audit (best-effort)

const router = express.Router();
const SECRET = () => process.env.JWT_SECRET || "doravo_core_secret";
const TABLES = { Users: "Users", Students: "Students", Teachers: "Teachers" };
const sign = (payload) => jwt.sign(payload, SECRET(), { expiresIn: "5m" });
const read = (t, purpose) => { try { const d = jwt.verify(String(t || ""), SECRET()); return d && d.purpose === purpose ? d : null; } catch { return null; } };
const tn = (u) => u.tenant || "default";
const sameAccount = (ch, u) => ch.sid === u.id && ch.src === u.source && ch.tn === tn(u);

/* A few failed tries per address, like the password login: 30 failures in 10 minutes stop new tries. */
const fails = new Map();
const ipOf = (req) => req.clientIp || String(req.headers?.["x-forwarded-for"] || req.ip || "?").split(",")[0].trim().slice(0, 64);
const guard = (req, res, next) => {
  const now = Date.now(), ip = ipOf(req);
  if (fails.size > 50000) fails.clear();
  const list = (fails.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  if (list.length >= 30) return res.status(429).json({ message: "Too many tries. Wait 10 minutes, or sign in with your password." });
  res.on("finish", () => { if (res.statusCode === 401) fails.set(ip, [...list, Date.now()]); });
  next();
};

/* ---------- turn it on for this phone ---------- */
router.post("/register/options", protect, async (req, res) => {
  const u = req.user || {};
  if (u.examOnly) return res.status(403).json({ message: "Not available during an exam session." });
  if (!TABLES[u.source] || String(u.role).toLowerCase() === "finance") return res.status(400).json({ message: "Fingerprint / face sign-in isn't available for this account." });
  const ch = AK.newChallenge();
  res.json({ challenge: ch, message: AK.message("register", ch), challengeToken: sign({ purpose: "appreg", ch, sid: u.id, src: u.source, tn: tn(u) }) });
});

router.post("/register/verify", protect, async (req, res) => {
  const fail = (code, message) => res.status(code).json({ message });
  try {
    const u = req.user || {};
    const ch = read(req.body?.challengeToken, "appreg");
    if (!ch || !sameAccount(ch, u)) return fail(400, "That took too long. Please try again.");
    const { keyId, publicKey, signature } = req.body || {};
    if (!AK.validKeyId(keyId) || !AK.readPublicKey(publicKey)) return fail(400, "Invalid request.");
    if (!AK.verifySignature(publicKey, "register", ch.ch, signature)) return fail(400, "Could not check this phone's key. Please try again.");
    if (!AK.useChallengeOnce(ch.ch)) return fail(400, "That took too long. Please try again.");
    await ensureTable(req.pool, u.tenant);
    const label = String(req.body?.label || "Android phone (app)").replace(/[^\w ()./'-]/g, "").slice(0, 100) || "Android phone (app)";
    const cid = AK.credentialIdOf(keyId);
    // the same phone turned on again (or for another account on this phone): the old row goes
    await req.pool.request().input("cid", sql.NVarChar(400), cid).query("DELETE FROM UserPasskeys WHERE credentialId=@cid");
    await req.pool.request()
      .input("s", sql.NVarChar(20), u.source).input("a", sql.Int, u.id).input("cid", sql.NVarChar(400), cid)
      .input("pk", sql.NVarChar(sql.MAX), String(publicKey)).input("tr", sql.NVarChar(200), AK.TRANSPORT).input("l", sql.NVarChar(100), label)
      .query("INSERT INTO UserPasskeys (source, accountId, credentialId, publicKey, counter, transports, label) VALUES (@s, @a, @cid, @pk, 0, @tr, @l)");
    res.json({ ok: true });
  } catch (err) {
    console.error("APP KEY REGISTER ERROR:", err);
    res.status(500).json({ message: "Could not turn on fingerprint / face sign-in. Please try again." });
  }
});

/* ---------- sign in ---------- */
router.post("/login/options", guard, (req, res) => {
  const ch = AK.newChallenge();
  res.json({ challenge: ch, message: AK.message("login", ch), challengeToken: sign({ purpose: "applogin", ch }) });
});

/** Finds the app key in whichever school's database has it. deps (tests): { getPool, listTenantKeys } */
async function findKey(keyId, deps = {}) {
  const keys = (deps.listTenantKeys || listTenantKeys)();
  const pools = deps.getPool || getPool;
  for (const tenant of keys) {
    try {
      const pool = await pools(tenant);
      await ensureTable(pool, tenant);
      const r = await pool.request().input("cid", sql.NVarChar(400), AK.credentialIdOf(keyId)).query("SELECT * FROM UserPasskeys WHERE credentialId=@cid");
      if (r.recordset[0]) return { pool, tenant, row: r.recordset[0] };
    } catch { /* the next school */ }
  }
  return null;
}

router.post("/login/verify", guard, async (req, res) => {
  const fail = (code, message, extra = {}) => res.status(code).json({ message, ...extra });
  try {
    const ch = read(req.body?.challengeToken, "applogin");
    if (!ch) return fail(400, "That took too long. Please try again.");
    const { keyId, signature } = req.body || {};
    if (!AK.validKeyId(keyId)) return fail(400, "Invalid request.");
    const found = await findKey(keyId);
    // KEY_UNKNOWN: the app forgets its key and shows the password form (removed from the profile, or a password reset)
    if (!found) return fail(401, "Fingerprint / face sign-in is off for this phone. Sign in with your password, then turn it on again.", { code: "KEY_UNKNOWN" });
    const { pool, tenant, row } = found;
    if (!AK.verifySignature(row.publicKey, "login", ch.ch, signature)) return fail(401, "Could not verify you. Try again or use your password.");
    if (!AK.useChallengeOnce(ch.ch)) return fail(400, "That took too long. Please try again.");
    const table = TABLES[row.source];
    if (!table) return fail(401, "Account not found.");
    const ur = await pool.request().input("id", sql.Int, row.accountId).query(`SELECT * FROM ${table} WHERE id=@id`);
    const out = await buildLogin({ tenant, source: row.source, user: ur.recordset[0] });
    try {
      const u = (out.body && out.body.user) || {};
      const b = req.body || {};
      const acc = ur.recordset[0] || {};
      LA.recordLinkAuditHome({
        eventType: out.status === 200 ? "login.success" : out.status === 401 ? "login.failed" : "login.denied",
        visitorId: b.visitorId, sessionId: b.sessionId, path: "/login",
        attribution: b.attribution || undefined,
        username: u.username || acc.username, name: u.name || acc.name, role: u.role,
        source: row.source, tenant, actorKey: `${row.source}:${u.id || row.accountId}`,
        detail: { via: "app_key" },
      }, req, { server: true }).catch(() => {});
    } catch { /* audit is best-effort */ }
    if (out.status === 200) {
      await pool.request().input("id", sql.Int, row.id).query("UPDATE UserPasskeys SET lastUsedAt=GETDATE() WHERE id=@id");
    }
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error("APP KEY LOGIN ERROR:", err);
    res.status(500).json({ message: "Could not sign you in. Try again or use your password." });
  }
});

/* ---------- confirm it's you (already signed in) ---------- */
router.post("/reauth/options", protect, (req, res) => {
  const u = req.user || {};
  if (u.examOnly) return res.status(403).json({ message: "Not available during an exam session." });
  const ch = AK.newChallenge();
  res.json({ challenge: ch, message: AK.message("reauth", ch), challengeToken: sign({ purpose: "appreauth", ch, sid: u.id, src: u.source, tn: tn(u) }) });
});

router.post("/reauth/verify", protect, async (req, res) => {
  const fail = (code, message, extra = {}) => res.status(code).json({ message, ...extra });
  try {
    const u = req.user || {};
    const ch = read(req.body?.challengeToken, "appreauth");
    if (!ch || !sameAccount(ch, u)) return fail(400, "That check expired. Please try again.");
    const { keyId, signature } = req.body || {};
    if (!AK.validKeyId(keyId)) return fail(400, "Invalid request.");
    await ensureTable(req.pool, u.tenant);
    const r = await req.pool.request()
      .input("cid", sql.NVarChar(400), AK.credentialIdOf(keyId)).input("s", sql.NVarChar(20), u.source).input("a", sql.Int, u.id)
      .query("SELECT * FROM UserPasskeys WHERE credentialId=@cid AND source=@s AND accountId=@a");
    const row = r.recordset[0];
    if (!row) return fail(400, "Fingerprint / face isn't turned on for your account on this phone. Use your password.", { code: "KEY_UNKNOWN" });
    if (!AK.verifySignature(row.publicKey, "reauth", ch.ch, signature) || !AK.useChallengeOnce(ch.ch)) return fail(400, "Could not verify you. Try again or use your password.");
    await req.pool.request().input("id", sql.Int, row.id).query("UPDATE UserPasskeys SET lastUsedAt=GETDATE() WHERE id=@id");
    const token = signSession({
      id: u.id, username: u.username, role: u.role, permissions: u.permissions, source: u.source,
      tenant: u.tenant, mustChangePassword: u.mustChangePassword, profileIncomplete: u.profileIncomplete, isMaster: !!u.isMaster, pwv: u.pwv,
    });
    res.json({ token, authTime: Math.floor(Date.now() / 1000) });
  } catch (err) {
    console.error("APP KEY REAUTH ERROR:", err);
    res.status(400).json({ message: "Could not verify you. Try again or use your password." });
  }
});

module.exports = router;
module.exports.findKey = findKey;
