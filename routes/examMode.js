/* =========================================================================
   EXAM MODE (update 10) — /api/exam-mode
     GET    /status          PUBLIC. The switch + the windows that have not ended,
                             so every device of the school can save them and lock
                             itself on time (also with no internet).
     GET    /                admin: state, windows (recent and coming), who changed it
     POST   /switch {on}     admin: switch on now / switch off now
     POST   /windows         admin: {startsAt, endsAt, label} add a scheduled period
     DELETE /windows/:id     admin: cancel a period
   Admin = protect + requirePage("E-Assessments") (admins, and sub-admins given that page).
   Rules: utils/examMode.js. Tables are created on first use.
========================================================================= */
const express = require("express");
const router = express.Router();
const { sql } = require("../config/db");
const { protect, requirePage } = require("../middleware/authMiddleware");
const EM = require("../utils/examMode");

const ready = new WeakSet();
async function ensureTables(pool) {
  if (ready.has(pool)) return;
  await pool.request().query(`
    IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='exam_mode_state' AND xtype='U')
    CREATE TABLE exam_mode_state (
      id INT NOT NULL PRIMARY KEY,
      manual_on BIT NOT NULL DEFAULT 0,
      manual_off_at DATETIME2 NULL,
      updated_at DATETIME2 NULL,
      updated_by INT NULL,
      updated_by_name NVARCHAR(150) NULL
    );
    IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='exam_mode_windows' AND xtype='U')
    CREATE TABLE exam_mode_windows (
      id INT IDENTITY(1,1) PRIMARY KEY,
      starts_at DATETIME2 NOT NULL,
      ends_at DATETIME2 NOT NULL,
      label NVARCHAR(120) NULL,
      created_by INT NULL,
      created_by_name NVARCHAR(150) NULL,
      created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
      cancelled_at DATETIME2 NULL
    );
  `);
  ready.add(pool);
}

async function load(pool) {
  await ensureTables(pool);
  const s = await pool.request().query(`SELECT TOP 1 manual_on, manual_off_at, updated_at, updated_by_name FROM exam_mode_state WHERE id = 1`);
  const w = await pool.request().query(`
    SELECT id, starts_at, ends_at, label, created_by_name, created_at, cancelled_at
    FROM exam_mode_windows
    WHERE ends_at > DATEADD(day, -30, SYSUTCDATETIME())
    ORDER BY starts_at`);
  return { state: s.recordset[0] || { manual_on: false, manual_off_at: null }, windows: w.recordset || [] };
}

const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) {
    if (err instanceof EM.ExamModeError) return res.status(400).json({ message: err.message, code: err.code });
    console.error("EXAM MODE ERROR:", err);
    res.status(500).json({ message: "Exam mode could not be read or saved. Try again." });
  }
};
const who = (req) => ({ id: req.user?.id || null, name: String(req.user?.name || req.user?.username || "").slice(0, 150) || null });

router.get("/status", wrap(async (req, res) => {
  const { state, windows } = await load(req.pool);
  res.set("Cache-Control", "no-store");
  res.json(EM.publicStatus(state, windows, Date.now(), req.tenant || "default"));
}));

const admin = [protect, requirePage("E-Assessments")];

router.get("/", admin, wrap(async (req, res) => {
  const { state, windows } = await load(req.pool);
  res.json({
    ...EM.publicStatus(state, windows, Date.now(), req.tenant || "default"),
    updatedAt: state.updated_at || null,
    updatedBy: state.updated_by_name || null,
    all: windows.map((w) => ({ id: w.id, start: w.starts_at, end: w.ends_at, label: w.label || "", by: w.created_by_name || null, cancelled: !!w.cancelled_at })),
  });
}));

router.post("/switch", admin, wrap(async (req, res) => {
  await ensureTables(req.pool);
  const on = req.body?.on === true;
  const u = who(req);
  await req.pool.request()
    .input("on", sql.Bit, on ? 1 : 0)
    .input("offAt", sql.DateTime2, on ? null : new Date())
    .input("by", sql.Int, u.id)
    .input("byName", sql.NVarChar(150), u.name)
    .query(`
      IF EXISTS (SELECT 1 FROM exam_mode_state WHERE id = 1)
        UPDATE exam_mode_state SET manual_on = @on, manual_off_at = @offAt, updated_at = SYSUTCDATETIME(), updated_by = @by, updated_by_name = @byName WHERE id = 1
      ELSE
        INSERT INTO exam_mode_state (id, manual_on, manual_off_at, updated_at, updated_by, updated_by_name) VALUES (1, @on, @offAt, SYSUTCDATETIME(), @by, @byName)
    `);
  const { state, windows } = await load(req.pool);
  res.json({ message: on ? "Exam mode is on." : "Exam mode is off.", ...EM.publicStatus(state, windows, Date.now(), req.tenant || "default") });
}));

router.post("/windows", admin, wrap(async (req, res) => {
  await ensureTables(req.pool);
  const w = EM.cleanWindow(req.body || {});
  const u = who(req);
  const r = await req.pool.request()
    .input("a", sql.DateTime2, w.starts_at)
    .input("b", sql.DateTime2, w.ends_at)
    .input("label", sql.NVarChar(120), w.label || null)
    .input("by", sql.Int, u.id)
    .input("byName", sql.NVarChar(150), u.name)
    .query(`INSERT INTO exam_mode_windows (starts_at, ends_at, label, created_by, created_by_name) OUTPUT INSERTED.id VALUES (@a, @b, @label, @by, @byName)`);
  res.status(201).json({ message: "Exam mode period added.", id: r.recordset?.[0]?.id || null });
}));

router.delete("/windows/:id", admin, wrap(async (req, res) => {
  await ensureTables(req.pool);
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: "Unknown period." });
  await req.pool.request().input("id", sql.Int, id).query(`UPDATE exam_mode_windows SET cancelled_at = SYSUTCDATETIME() WHERE id = @id AND cancelled_at IS NULL`);
  res.json({ message: "Period cancelled." });
}));

module.exports = router;
module.exports.ensureTables = ensureTables;
