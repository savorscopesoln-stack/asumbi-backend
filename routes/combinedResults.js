/* Combined main-examination results for the staff report pages (admin "Results and reports",
   teacher "Subject report"). Read-only. Students are refused: they see their own results on
   their report card. See utils/mainExamCombined.js for the rules. */
const express = require("express");
const { protect, authorize } = require("../middleware/authMiddleware");
const { listCombinableExams, buildCombinedResults } = require("../utils/mainExamCombined");

const router = express.Router();
router.use(protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2", "module_admin"));

router.get("/exams", async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json({ success: true, exams: await listCombinableExams(req.pool) });
  } catch (err) {
    console.error("COMBINED RESULTS EXAMS ERROR:", err.message);
    res.status(500).json({ success: false, message: "Could not load main examinations", exams: [] });
  }
});

router.get("/exams/:id", async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, message: "Invalid id" });
  try {
    const data = await buildCombinedResults(req.pool, id);
    if (!data) return res.status(404).json({ success: false, message: "Main examination not found" });
    res.set("Cache-Control", "no-store");
    res.json({ success: true, ...data });
  } catch (err) {
    console.error("COMBINED RESULTS ERROR:", err.message);
    res.status(500).json({ success: false, message: "Could not build the combined results" });
  }
});

module.exports = router;
