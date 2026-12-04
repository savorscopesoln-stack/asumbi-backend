/* E-Assessments > Safe Exam Browser: the school's settings for every .seb file the
   system builds (offline exams file and the automatic file for online papers).
   See utils/sebSettings.js for what each setting does. */
const repo = require("../services/offlineExams/repo");
const SEB = require("../utils/sebSettings");

const getSchoolSebSettings = async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json({ success: true, settings: await SEB.getSebSettingsForAdmin(req.pool, repo) });
  } catch (err) {
    console.error("GET SEB SCHOOL SETTINGS ERROR:", err.message);
    res.status(500).json({ message: "Could not load the Safe Exam Browser settings" });
  }
};

const putSchoolSebSettings = async (req, res) => {
  try {
    const settings = await SEB.setSebSettings(req.pool, repo, req.body, req.user?.id);
    res.json({ success: true, settings, message: "Safe Exam Browser settings saved. Students get them the next time they open an exam file." });
  } catch (err) {
    if (err instanceof SEB.SebSettingsError) return res.status(400).json({ message: err.message });
    console.error("PUT SEB SCHOOL SETTINGS ERROR:", err.message);
    res.status(500).json({ message: "Could not save the Safe Exam Browser settings" });
  }
};

module.exports = { getSchoolSebSettings, putSchoolSebSettings };
