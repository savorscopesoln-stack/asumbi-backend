/* Notes written on an exam analysis report (Academics → Results → Analysis).
   One note per report scope: "exam:<mainExamId>" or "assessment:<assessmentId>".
   Mounted at /api/report-notes (server.js): protect + page "Reports". */
const express = require("express");
const sql = require("mssql");
const { protect, requirePage } = require("../middleware/authMiddleware");

const router = express.Router();
const SCOPE = /^(exam|assessment):\d{1,9}$/;
const actor = (req) => String(req.user?.name || req.user?.username || "staff").slice(0, 120);

async function ensureReportNotesSchema(pool) {
  try {
    await pool.request().query(`
      IF OBJECT_ID(N'report_notes', N'U') IS NULL
      CREATE TABLE report_notes (
        scope NVARCHAR(40) NOT NULL PRIMARY KEY,
        notes NVARCHAR(MAX) NULL,
        updated_by NVARCHAR(120) NULL,
        updated_at DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);
  } catch (err) {
    console.error("⚠️  Report notes schema ensure failed:", err.message);
  }
}

router.use(protect, requirePage("Reports"));

router.get("/:scope", async (req, res) => {
  const scope = String(req.params.scope || "");
  if (!SCOPE.test(scope)) return res.status(400).json({ message: "Unknown report" });
  try {
    const r = await req.pool.request().input("s", sql.NVarChar(40), scope).query(`SELECT notes, updated_by, updated_at FROM report_notes WHERE scope = @s`);
    res.set("Cache-Control", "no-store");
    res.json(r.recordset[0] || { notes: "", updated_by: null, updated_at: null });
  } catch (err) {
    console.error("REPORT NOTES GET:", err.message);
    res.status(500).json({ message: "Could not load the notes" });
  }
});

router.put("/:scope", async (req, res) => {
  const scope = String(req.params.scope || "");
  if (!SCOPE.test(scope)) return res.status(400).json({ message: "Unknown report" });
  const notes = String(req.body?.notes ?? "").slice(0, 8000);
  try {
    await req.pool.request().input("s", sql.NVarChar(40), scope).input("n", sql.NVarChar(sql.MAX), notes).input("b", sql.NVarChar(120), actor(req)).query(`
      IF EXISTS (SELECT 1 FROM report_notes WHERE scope = @s)
        UPDATE report_notes SET notes = @n, updated_by = @b, updated_at = GETDATE() WHERE scope = @s
      ELSE
        INSERT INTO report_notes (scope, notes, updated_by) VALUES (@s, @n, @b)`);
    res.json({ ok: true, updated_by: actor(req), updated_at: new Date().toISOString() });
  } catch (err) {
    console.error("REPORT NOTES PUT:", err.message);
    res.status(500).json({ message: "Could not save the notes" });
  }
});

module.exports = router;
module.exports.ensureReportNotesSchema = ensureReportNotesSchema;
