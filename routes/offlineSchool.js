/* =========================================================================
   OFFLINE SCHOOL (update 10) — /api/offline-school
   Rules: utils/offlineSchool.js. Tables are created on first use.

   Admin (admin / module_admin):
     GET    /admin                         switch, computers, number of clashes waiting
     POST   /admin/enable {on}             "Make school offline-ready" on / off
     POST   /admin/computers {name}        add a computer -> its one-time key (shown once)
     POST   /admin/computers/:id/new-key   new key (the old key and the computer's copy stop working)
     POST   /admin/computers/:id/revoke    cut one computer off (lost / stolen); others keep working
     GET    /admin/clashes?status=         clashes (pending by default)
     POST   /admin/clashes/:id/keep-online       keep the online version; the offline change is dropped
     POST   /admin/clashes/:id/keep-offline      -> { op } the admin's browser sends the offline change
     POST   /admin/clashes/:id/applied {ok, message}   result of that send
   Computer owner (signed in):
     POST   /activate {key}                key -> { computerId, secret }; the copy can now be made
   Approved computer (header X-Offline-Computer: <id>.<secret>):
     GET    /computer/me?pending=n         still approved? school still offline-ready?
     POST   /computer/check {ops}          which queued changes clash
     POST   /computer/clashes {ops}        hand clashing changes to the admin
     GET    /computer/clashes              this computer's clashes and what the admin chose
========================================================================= */
const express = require("express");
const router = express.Router();
const { sql } = require("../config/db");
const { protect, authorize } = require("../middleware/authMiddleware");
const OS = require("../utils/offlineSchool");

const ready = new WeakSet();
async function ensureTables(pool) {
  if (ready.has(pool)) return;
  await pool.request().query(`
    IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='offline_school_state' AND xtype='U')
    CREATE TABLE offline_school_state (
      id INT NOT NULL PRIMARY KEY,
      enabled BIT NOT NULL DEFAULT 0,
      changed_at DATETIME2 NULL,
      changed_by_name NVARCHAR(150) NULL
    );
    IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='offline_computers' AND xtype='U')
    CREATE TABLE offline_computers (
      id INT IDENTITY(1,1) PRIMARY KEY,
      name NVARCHAR(120) NOT NULL,
      key_hash CHAR(64) NULL,
      key_hint NVARCHAR(8) NULL,
      secret_hash CHAR(64) NULL,
      status NVARCHAR(20) NOT NULL DEFAULT 'waiting',
      created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
      created_by_name NVARCHAR(150) NULL,
      activated_at DATETIME2 NULL,
      activated_by_name NVARCHAR(150) NULL,
      last_seen_at DATETIME2 NULL,
      pending_count INT NOT NULL DEFAULT 0,
      revoked_at DATETIME2 NULL,
      revoked_by_name NVARCHAR(150) NULL
    );
    IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='offline_write_log' AND xtype='U')
    CREATE TABLE offline_write_log (
      id BIGINT IDENTITY(1,1) PRIMARY KEY,
      path_key NVARCHAR(300) NOT NULL,
      at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
      computer_id INT NULL,
      user_id INT NULL,
      user_name NVARCHAR(150) NULL
    );
    IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_offline_write_log_key')
    CREATE INDEX IX_offline_write_log_key ON offline_write_log (path_key, at);
    IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='offline_applied_ops' AND xtype='U')
    CREATE TABLE offline_applied_ops (
      op_id NVARCHAR(64) NOT NULL PRIMARY KEY,
      at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
      status INT NULL
    );
    IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='offline_clashes' AND xtype='U')
    CREATE TABLE offline_clashes (
      id INT IDENTITY(1,1) PRIMARY KEY,
      computer_id INT NOT NULL,
      op_id NVARCHAR(64) NOT NULL,
      method NVARCHAR(10) NOT NULL,
      url NVARCHAR(500) NOT NULL,
      body NVARCHAR(MAX) NULL,
      summary NVARCHAR(300) NULL,
      author_id INT NULL,
      author_name NVARCHAR(150) NULL,
      recorded_at DATETIME2 NULL,
      base_at DATETIME2 NULL,
      server_changed_at DATETIME2 NULL,
      server_changed_by NVARCHAR(150) NULL,
      status NVARCHAR(20) NOT NULL DEFAULT 'pending',
      result_message NVARCHAR(400) NULL,
      resolved_at DATETIME2 NULL,
      resolved_by_name NVARCHAR(150) NULL,
      created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
    );
  `);
  ready.add(pool);
}

const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) {
    console.error("OFFLINE SCHOOL ERROR:", err);
    res.status(500).json({ message: "Offline mode could not be read or saved. Try again." });
  }
};
const nameOf = (req) => String(req.user?.name || req.user?.username || "").slice(0, 150) || null;
const asDate = (v) => { const d = v ? new Date(v) : null; return d && !Number.isNaN(d.getTime()) ? d : null; };

async function isEnabled(pool) {
  const r = await pool.request().query(`SELECT TOP 1 enabled FROM offline_school_state WHERE id = 1`);
  return !!r.recordset?.[0]?.enabled;
}

/* ───────────── admin ───────────── */
const admin = [protect, authorize("admin")];

router.get("/admin", admin, wrap(async (req, res) => {
  await ensureTables(req.pool);
  const s = await req.pool.request().query(`SELECT TOP 1 enabled, changed_at, changed_by_name FROM offline_school_state WHERE id = 1`);
  const c = await req.pool.request().query(`
    SELECT id, name, key_hint, status, created_at, created_by_name, activated_at, activated_by_name,
           last_seen_at, pending_count, revoked_at, revoked_by_name
    FROM offline_computers ORDER BY CASE status WHEN 'revoked' THEN 1 ELSE 0 END, name`);
  const k = await req.pool.request().query(`SELECT COUNT(*) AS n FROM offline_clashes WHERE status = 'pending'`);
  const st = s.recordset?.[0] || {};
  res.json({
    enabled: !!st.enabled, changedAt: st.changed_at || null, changedBy: st.changed_by_name || null,
    computers: c.recordset || [], pendingClashes: k.recordset?.[0]?.n || 0,
  });
}));

router.post("/admin/enable", admin, wrap(async (req, res) => {
  await ensureTables(req.pool);
  const on = req.body?.on === true;
  await req.pool.request()
    .input("on", sql.Bit, on ? 1 : 0)
    .input("by", sql.NVarChar(150), nameOf(req))
    .query(`
      IF EXISTS (SELECT 1 FROM offline_school_state WHERE id = 1)
        UPDATE offline_school_state SET enabled = @on, changed_at = SYSUTCDATETIME(), changed_by_name = @by WHERE id = 1
      ELSE
        INSERT INTO offline_school_state (id, enabled, changed_at, changed_by_name) VALUES (1, @on, SYSUTCDATETIME(), @by)`);
  require("../middleware/offlineSchool").forgetEnabled(req.tenant);
  res.json({ enabled: on, message: on ? "The school is offline-ready. Add a key for each computer that may keep a copy." : "Offline mode is off. Computers stop using their copy and send what they still hold the next time they are online." });
}));

router.post("/admin/computers", admin, wrap(async (req, res) => {
  await ensureTables(req.pool);
  const name = String(req.body?.name || "").trim().slice(0, 120);
  if (!name) return res.status(400).json({ message: "Give the computer a name, for example \"Bursar's office PC\"." });
  const key = OS.newComputerKey();
  const r = await req.pool.request()
    .input("name", sql.NVarChar(120), name)
    .input("hash", sql.Char(64), OS.hashKey(key))
    .input("hint", sql.NVarChar(8), key.slice(-4))
    .input("by", sql.NVarChar(150), nameOf(req))
    .query(`INSERT INTO offline_computers (name, key_hash, key_hint, status, created_by_name) OUTPUT INSERTED.id VALUES (@name, @hash, @hint, 'waiting', @by)`);
  res.status(201).json({ id: r.recordset?.[0]?.id || null, name, key, message: "Write this key down now. It is shown only once." });
}));

router.post("/admin/computers/:id/new-key", admin, wrap(async (req, res) => {
  await ensureTables(req.pool);
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: "Unknown computer." });
  const key = OS.newComputerKey();
  const r = await req.pool.request()
    .input("id", sql.Int, id)
    .input("hash", sql.Char(64), OS.hashKey(key))
    .input("hint", sql.NVarChar(8), key.slice(-4))
    .query(`UPDATE offline_computers SET key_hash = @hash, key_hint = @hint, secret_hash = NULL, status = 'waiting', revoked_at = NULL, revoked_by_name = NULL
            OUTPUT INSERTED.name WHERE id = @id`);
  if (!r.recordset?.length) return res.status(404).json({ message: "Unknown computer." });
  require("../middleware/offlineSchool").forgetComputer(req.tenant, id);
  res.json({ id, name: r.recordset[0].name, key, message: "New key made. The computer must enter it again; its old copy stopped working." });
}));

router.post("/admin/computers/:id/revoke", admin, wrap(async (req, res) => {
  await ensureTables(req.pool);
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: "Unknown computer." });
  await req.pool.request()
    .input("id", sql.Int, id)
    .input("by", sql.NVarChar(150), nameOf(req))
    .query(`UPDATE offline_computers SET status = 'revoked', secret_hash = NULL, key_hash = NULL, revoked_at = SYSUTCDATETIME(), revoked_by_name = @by WHERE id = @id`);
  require("../middleware/offlineSchool").forgetComputer(req.tenant, id);
  res.json({ message: "Computer cut off. Its copy is deleted the next time it goes online, and its key no longer works." });
}));

router.get("/admin/clashes", admin, wrap(async (req, res) => {
  await ensureTables(req.pool);
  const status = ["pending", "kept_online", "kept_offline", "applying", "all"].includes(req.query.status) ? req.query.status : "pending";
  const r = await req.pool.request()
    .input("status", sql.NVarChar(20), status)
    .query(`
      SELECT TOP 500 k.id, k.computer_id, c.name AS computer_name, k.method, k.url, k.body, k.summary, k.author_name, k.recorded_at,
             k.base_at, k.server_changed_at, k.server_changed_by, k.status, k.result_message, k.resolved_at, k.resolved_by_name
      FROM offline_clashes k LEFT JOIN offline_computers c ON c.id = k.computer_id
      WHERE (@status = 'all' OR k.status = @status)
      ORDER BY k.recorded_at, k.id`);
  res.json({ clashes: (r.recordset || []).map((k) => ({ ...k, body: safeJson(k.body) })) });
}));

const safeJson = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };

router.post("/admin/clashes/:id/keep-online", admin, wrap(async (req, res) => {
  await ensureTables(req.pool);
  const id = parseInt(req.params.id, 10);
  const r = await req.pool.request().input("id", sql.Int, id).input("by", sql.NVarChar(150), nameOf(req))
    .query(`UPDATE offline_clashes SET status = 'kept_online', resolved_at = SYSUTCDATETIME(), resolved_by_name = @by, result_message = NULL
            OUTPUT INSERTED.id WHERE id = @id AND status IN ('pending', 'applying')`);
  if (!r.recordset?.length) return res.status(409).json({ message: "This clash was already decided." });
  res.json({ message: "Kept the online version. The offline change was dropped." });
}));

router.post("/admin/clashes/:id/keep-offline", admin, wrap(async (req, res) => {
  await ensureTables(req.pool);
  const id = parseInt(req.params.id, 10);
  const r = await req.pool.request().input("id", sql.Int, id)
    .query(`UPDATE offline_clashes SET status = 'applying' OUTPUT INSERTED.op_id, INSERTED.method, INSERTED.url, INSERTED.body
            WHERE id = @id AND status IN ('pending', 'applying')`);
  const k = r.recordset?.[0];
  if (!k) return res.status(409).json({ message: "This clash was already decided." });
  res.json({ op: { id: k.op_id, method: k.method, url: k.url, body: safeJson(k.body) } });
}));

router.post("/admin/clashes/:id/applied", admin, wrap(async (req, res) => {
  await ensureTables(req.pool);
  const id = parseInt(req.params.id, 10);
  const ok = req.body?.ok === true;
  const msg = String(req.body?.message || "").slice(0, 400) || null;
  await req.pool.request().input("id", sql.Int, id).input("by", sql.NVarChar(150), nameOf(req)).input("msg", sql.NVarChar(400), msg)
    .input("st", sql.NVarChar(20), ok ? "kept_offline" : "pending")
    .query(`UPDATE offline_clashes SET status = @st, result_message = @msg,
              resolved_at = CASE WHEN @st = 'kept_offline' THEN SYSUTCDATETIME() ELSE NULL END,
              resolved_by_name = CASE WHEN @st = 'kept_offline' THEN @by ELSE NULL END
            WHERE id = @id AND status = 'applying'`);
  res.json({ message: ok ? "Kept the offline version." : "The offline version could not be saved, so the clash is still waiting." });
}));

/* ───────────── computer owner: enter the key ───────────── */
router.post("/activate", protect, wrap(async (req, res) => {
  const role = String(req.user?.role || "").toLowerCase();
  if (!["admin", "module_admin", "sub_admin", "sub_admin_2"].includes(role) || req.user?.examOnly) return res.status(403).json({ message: "Sign in with an office account (admin or sub-admin) to enter this computer's key." });
  await ensureTables(req.pool);
  if (!(await isEnabled(req.pool))) return res.status(409).json({ code: "OFFLINE_OFF", message: "The admin has not made the school offline-ready yet." });
  const key = OS.normalizeKey(req.body?.key);
  if (key.length !== 16) return res.status(400).json({ message: "Type the 16-character key exactly as the admin gave it." });
  const secret = OS.newSecret();
  const r = await req.pool.request()
    .input("hash", sql.Char(64), OS.hashKey(key))
    .input("secret", sql.Char(64), OS.hashSecret(secret))
    .input("by", sql.NVarChar(150), nameOf(req))
    .query(`UPDATE offline_computers SET status = 'active', secret_hash = @secret, key_hash = NULL, activated_at = SYSUTCDATETIME(), activated_by_name = @by, last_seen_at = SYSUTCDATETIME()
            OUTPUT INSERTED.id, INSERTED.name WHERE key_hash = @hash AND status = 'waiting'`);
  const c = r.recordset?.[0];
  if (!c) return res.status(400).json({ code: "BAD_KEY", message: "That key is wrong, already used, or was cancelled. Ask the admin for a new one." });
  res.json({ computerId: c.id, name: c.name, secret, tenant: req.tenant || "default", message: `This computer is now "${c.name}". Making the offline copy…` });
}));

/* ───────────── approved computer ───────────── */
const computerAuth = require("../middleware/offlineSchool").requireComputer;

router.get("/computer/me", computerAuth, wrap(async (req, res) => {
  const pending = Math.max(0, Math.min(100000, parseInt(req.query.pending, 10) || 0));
  await req.pool.request().input("id", sql.Int, req.offlineComputer.id).input("p", sql.Int, pending)
    .query(`UPDATE offline_computers SET last_seen_at = SYSUTCDATETIME(), pending_count = @p WHERE id = @id`);
  res.json({ ok: true, computerId: req.offlineComputer.id, name: req.offlineComputer.name, enabled: await isEnabled(req.pool), serverTime: new Date().toISOString() });
}));

router.post("/computer/check", computerAuth, wrap(async (req, res) => {
  const ops = OS.cleanOps(req.body?.ops);
  const keys = [...new Set(ops.map((o) => (o.multipart ? null : OS.writeKey(o.method, o.url, o.body))).filter(Boolean))];
  let log = [];
  if (keys.length) {
    const bases = ops.map((o) => asDate(o.baseAt)).filter(Boolean).map((d) => d.getTime());
    const since = new Date(bases.length ? Math.min(...bases) : 0);
    const q = req.pool.request().input("since", sql.DateTime2, since);
    keys.forEach((k, i) => q.input(`k${i}`, sql.NVarChar(300), k));
    const r = await q.query(`SELECT TOP 5000 path_key, at, computer_id, user_name FROM offline_write_log WHERE at > @since AND path_key IN (${keys.map((_, i) => `@k${i}`).join(", ")})`);
    log = r.recordset || [];
  }
  res.json({ results: OS.classifyOps(ops, log, req.offlineComputer.id) });
}));

router.post("/computer/clashes", computerAuth, wrap(async (req, res) => {
  const ops = OS.cleanOps(req.body?.ops);
  let saved = 0;
  for (const o of ops) {
    const r = await req.pool.request()
      .input("cid", sql.Int, req.offlineComputer.id)
      .input("op", sql.NVarChar(64), o.id)
      .input("m", sql.NVarChar(10), o.method)
      .input("url", sql.NVarChar(500), o.url)
      .input("body", sql.NVarChar(sql.MAX), o.body ? JSON.stringify(o.body) : null)
      .input("sum", sql.NVarChar(300), OS.describeOp(o).slice(0, 300))
      .input("aid", sql.Int, o.authorId)
      .input("aname", sql.NVarChar(150), o.authorName)
      .input("rec", sql.DateTime2, asDate(o.recordedAt))
      .input("base", sql.DateTime2, asDate(o.baseAt))
      .input("chg", sql.DateTime2, asDate(o.changedAt))
      .input("chgby", sql.NVarChar(150), o.changedBy)
      .query(`IF NOT EXISTS (SELECT 1 FROM offline_clashes WHERE op_id = @op)
              INSERT INTO offline_clashes (computer_id, op_id, method, url, body, summary, author_id, author_name, recorded_at, base_at, server_changed_at, server_changed_by)
              OUTPUT INSERTED.id
              VALUES (@cid, @op, @m, @url, @body, @sum, @aid, @aname, @rec, @base, @chg, @chgby)`);
    if (r.recordset?.length) saved += 1;
  }
  res.json({ saved, received: ops.length });
}));

router.get("/computer/clashes", computerAuth, wrap(async (req, res) => {
  const r = await req.pool.request().input("cid", sql.Int, req.offlineComputer.id)
    .query(`SELECT TOP 500 id, op_id, summary, status, result_message, resolved_at, resolved_by_name, recorded_at FROM offline_clashes
            WHERE computer_id = @cid AND (status IN ('pending', 'applying') OR resolved_at > DATEADD(day, -14, SYSUTCDATETIME()))
            ORDER BY recorded_at`);
  res.json({ clashes: r.recordset || [] });
}));

module.exports = router;
module.exports.ensureTables = ensureTables;
module.exports.isEnabled = isEnabled;
