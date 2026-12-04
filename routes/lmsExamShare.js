/* LMS coursework share in an assessment (utils/lmsExamShare.js has the rules).
   Staff only; needs both the Examinations and the LMS module (mounted with both gates in server.js).
     GET  /api/lms-exam-share/available         -> { success:true } (the frontend shows the option only when this answers)
     GET  /api/lms-exam-share/courses?subject=&class_id=&year_of_study=   course choices for the Create form
     GET  /api/lms-exam-share/:id               share, linked courses, every student's LMS mark
     PUT  /api/lms-exam-share/:id               { lms_weight, course_ids: [ids] | "auto" }   (0 = off)
     POST /api/lms-exam-share/:id/refresh       new copy of the LMS marks (+ released marks updated) */
const express = require("express");
const { protect, authorize } = require("../middleware/authMiddleware");
const share = require("../utils/lmsExamShare");

const router = express.Router();
router.use(protect, authorize("teacher", "admin", "sub_admin", "sub_admin_2", "module_admin"));
router.use((req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

const send = (res, out) => res.status(out.status).json(out.body);
const wrap = (label, fn) => async (req, res) => {
  try { send(res, await fn(req)); }
  catch (err) {
    console.error(`LMS EXAM SHARE ${label} ERROR:`, err.message);
    res.status(500).json({ success: false, message: "The LMS marks could not be loaded. Nothing was changed." });
  }
};

router.get("/available", (req, res) => res.json({ success: true }));
router.get("/courses", wrap("COURSES", (req) => share.previewCourses(req.pool, req.query || {})));
router.get("/:id", wrap("GET", (req) => share.getShare(req.pool, req.user, req.params.id)));
router.put("/:id", wrap("SAVE", (req) => share.saveShare(req.pool, req.user, req.params.id, req.body)));
router.post("/:id/refresh", wrap("REFRESH", (req) => share.refreshShare(req.pool, req.user, req.params.id)));

module.exports = router;
