const express = require("express");
const router = express.Router();
const { requirePage } = require("../middleware/authMiddleware");

// Every student's fee rows: same rule as the admin Fees screen. Mounted behind protect alone, so a
// student could otherwise list all fees or read any other student's by id. (No screen calls these
// two routes today; the Fees page uses /api/student-fees.)
router.use(requirePage("Fees"));

// GET /api/fees  — full fee list (used by the admin Fees page)
router.get("/", async (req, res) => {
  try {
    const pool = req.pool; // tenant-resolved by server.js DB middleware
    const fees = await pool.request().query(`
      SELECT f.*, s.name AS studentName, s.admissionNo
      FROM Fees f
      JOIN Students s ON f.studentId = s.id
      ORDER BY f.id DESC
    `);
    res.json(fees.recordset);
  } catch (err) {
    console.log("FEES LIST ERROR:", err.message);
    res.status(500).json({ message: err.message });
  }
});

router.get("/:studentId", async (req, res) => {
  try {
    const pool = req.pool; // tenant-resolved by server.js DB middleware

    const fees = await pool.request()
      .input("studentId", req.params.studentId)
      .query("SELECT * FROM Fees WHERE studentId = @studentId");

    res.json(fees.recordset);
  } catch (err) {
    console.log("FEES BY STUDENT ERROR:", err.message);
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;