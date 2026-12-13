/**
 * /api/attendance-checkin — QR + face check-in, RFID card scanning and class reports.
 *
 *   app.use("/api/attendance-checkin", require("./routes/attendanceCheckin")());
 *
 * Student routes: protect + authorize("student"), always the signed-in student.
 * Staff routes:   teachers, plus admins / sub-admins with the "AttendanceReport" page.
 * Admin routes:   settings, RFID cards and the card scanner — admins / sub-admins with "AttendanceReport".
 * Face photos are never public files: they are streamed here after a permission check.
 */
const express = require("express");
const multer = require("multer");
const { createRepo } = require("../services/attendanceCheckin/repo");
const { createCheckinService } = require("../services/attendanceCheckin/service");
const { buildReportPdf } = require("../services/attendanceCheckin/reportPdf");

const PAGE = "AttendanceReport";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1, fields: 10 },
  fileFilter: (req, file, cb) => cb(null, /^image\/jpe?g$/i.test(file.mimetype || "")),
});
const maybePhoto = (req, res, next) =>
  upload.single("photo")(req, res, (err) => {
    if (err) return res.status(err.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ message: err.code === "LIMIT_FILE_SIZE" ? "The photo is too large." : "The photo could not be read." });
    next();
  });

function createAttendanceCheckinRouter(deps = {}) {
  const auth = deps.auth || require("../middleware/authMiddleware");
  const makeRepo = deps.makeRepo || ((req) => createRepo(req.pool));
  const makeFiles = deps.makeFiles; // tests only
  const router = express.Router();

  const svc = (req) => createCheckinService({ repo: makeRepo(req), tenant: req.tenant || "default", files: makeFiles ? makeFiles(req) : undefined });
  const actor = (req) => {
    const u = req.user || {};
    const role = String(u.role || "").toLowerCase();
    return {
      role, id: Number(u.id) || null, name: u.name || u.fullName || u.username || "",
      label: u.username || u.name || `${role}:${u.id}`, isAdmin: role !== "teacher" && role !== "student",
    };
  };
  const wrap = (fn) => async (req, res) => {
    try {
      const out = await fn(req, res);
      if (out !== undefined && !res.headersSent) res.json(out);
    } catch (e) {
      const status = e.status && e.status >= 400 && e.status < 600 ? e.status : 500;
      if (status >= 500) console.error("[attendance-checkin]", req.method, req.originalUrl, e);
      if (res.headersSent) return;
      const { message, status: _s, stack, ...extra } = e;
      res.status(status).json(status >= 500 && !e.status ? { message: "Something went wrong on the server." } : { message, ...extra });
    }
  };
  const id = (v) => {
    const n = parseInt(v, 10);
    if (!Number.isInteger(n) || n <= 0) throw Object.assign(new Error("Invalid id"), { status: 400 });
    return n;
  };

  // D4: strict student check (no admin bypass). Falls back to the same rule when an injected auth lacks it.
  const studentStrict = auth.studentStrict || ((req, res, next) => (String((req.user && req.user.role) || "").toLowerCase().trim() === "student"
    ? next() : res.status(403).json({ success: false, message: "Only students can do this." })));
  const student = [auth.protect, studentStrict];
  // Teachers always; anyone else needs the AttendanceReport page (admins have every page).
  const staffGate = (req, res, next) => {
    const role = String((req.user && req.user.role) || "").toLowerCase();
    if (role === "teacher") return next();
    if (role === "student") return res.status(403).json({ message: "Staff only." });
    return auth.requirePage(PAGE)(req, res, next);
  };
  const adminGate = (req, res, next) => {
    const role = String((req.user && req.user.role) || "").toLowerCase();
    if (role === "teacher" || role === "student") return res.status(403).json({ message: "Only the school office can do this." });
    return auth.requirePage(PAGE)(req, res, next);
  };
  const staff = [auth.protect, staffGate];
  const admin = [auth.protect, adminGate];

  /* ======================= STUDENT ======================= */
  router.get("/me/today", ...student, wrap((req) => svc(req).studentToday(Number(req.user.id))));
  router.get("/me/history", ...student, wrap((req) => svc(req).studentHistory(Number(req.user.id))));
  router.post("/me/verify", ...student, wrap((req) => svc(req).verifyScan(Number(req.user.id), {
    code: req.body?.code, pending: req.body?.pending, passcode: req.body?.passcode, lat: req.body?.lat, lng: req.body?.lng, accuracy: req.body?.accuracy, deviceId: req.get("x-device-id") || req.body?.deviceId,
  })));
  router.post("/me/checkin", ...student, maybePhoto, wrap((req) => svc(req).completeCheckin(Number(req.user.id), {
    ticket: req.body?.ticket, photo: req.file && req.file.buffer, deviceId: req.get("x-device-id") || req.body?.deviceId,
  })));

  /* ======================= STAFF ======================= */
  router.get("/staff/me", ...staff, wrap(async (req) => {
    const ctx = await svc(req).staffContext(actor(req));
    return { role: ctx.role, isAdmin: ctx.isAdmin, classTeacherOf: ctx.classTeacherOf, name: ctx.name };
  }));
  router.get("/classes", ...staff, wrap((req) => svc(req).listClasses()));
  router.get("/settings", ...staff, wrap((req) => svc(req).getSettings()));

  router.get("/sessions", ...staff, wrap((req) => svc(req).listSessions({ date: req.query.date, from: req.query.from, to: req.query.to }, actor(req))));
  // update 34: the classes on the register get an in-app notice that check-in is on (best-effort)
  const notifyClasses = deps.notifyClasses || ((pool, classes, opts) => require("../utils/notify").notifyClasses(pool, classes, opts));
  router.post("/sessions", ...staff, wrap(async (req) => {
    const out = await svc(req).createSession(req.body || {}, actor(req));
    try {
      const a = actor(req);
      const when = (iso) => new Date(iso).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Africa/Nairobi" });
      const classes = Array.isArray(out && out.classes) ? out.classes : (req.body && req.body.classes) || [];
      const opensAt = (out && out.opens_at) || (req.body && req.body.opens_at);
      const closesAt = (out && out.closes_at) || (req.body && req.body.closes_at);
      if (classes.length && opensAt) {
        await notifyClasses(req.pool, classes, {
          title: `Attendance check-in: ${(out && out.period) || (req.body && req.body.period) || "register"}`,
          message: `Check in on ${(out && out.session_date) || (req.body && req.body.session_date)} between ${when(opensAt)} and ${when(closesAt)} (EAT) from your Attendance page.`,
          type: "attendance", link: "/student/attendance", createdBy: a.id, createdBySource: req.user?.source || null, createdByName: a.name || a.label,
        });
      }
    } catch (e) { console.log("CHECK-IN NOTIFY:", e.message); }
    return out;
  }));
  router.get("/sessions/:id", ...staff, wrap((req) => svc(req).sessionDetail(id(req.params.id), actor(req))));
  router.get("/sessions/:id/qr", ...staff, wrap((req, res) => { res.set("Cache-Control", "no-store"); return svc(req).qrFor(id(req.params.id), actor(req)); }));
  router.post("/sessions/:id/close", ...staff, wrap((req) => svc(req).closeSession(id(req.params.id), actor(req))));
  router.delete("/sessions/:id", ...staff, wrap((req) => svc(req).deleteSession(id(req.params.id), actor(req))));
  router.post("/sessions/:id/reopen", ...staff, wrap((req) => svc(req).reopenSession(id(req.params.id), req.body?.minutes, actor(req))));
  router.post("/sessions/:id/mark", ...staff, wrap((req) => svc(req).markStudent(id(req.params.id), id(req.body?.student_id), { status: req.body?.status, note: req.body?.note }, actor(req))));

  router.get("/photos/:checkinId", ...staff, wrap(async (req, res) => {
    const buf = await svc(req).photoFor(id(req.params.checkinId), actor(req));
    res.set({ "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=600", "Content-Length": buf.length });
    res.end(buf);
  }));

  router.get("/report", ...staff, wrap((req) => svc(req).report({ cls: req.query.class, from: req.query.from, to: req.query.to }, actor(req))));
  router.get("/report.pdf", ...staff, wrap(async (req, res) => {
    const s = svc(req);
    const rep = await s.report({ cls: req.query.class, from: req.query.from, to: req.query.to }, actor(req));
    const cfg = await s.getSettings();
    const schoolName = String(req.query.school || cfg.school_name || "").slice(0, 200);
    const s2 = rep.summary || {};
    const security = req.pool ? await require("../utils/docKit/registry").issueForRequest(req, {
      type: "attendance-report", ref: `attendance:${rep.className}:${rep.from}:${rep.to}`,
      title: `Attendance ${rep.className} ${rep.from}${rep.to !== rep.from ? ` to ${rep.to}` : ""}`,
      lines: [["Class", String(rep.className || "")], ["Period", rep.from === rep.to ? String(rep.from) : `${rep.from} to ${rep.to}`], ["Sessions", String(s2.sessions ?? "")], ["Attendance", s2.rate == null ? null : `${s2.rate}%`]],
      content: { summary: s2, sessions: (rep.sessions || []).length, students: (rep.students || rep.rows || []).length },
    }) : null;
    const pdf = await buildReportPdf(rep, {
      security,
      schoolName,
      tenant: req.tenant || "default",
      photo: (checkinId) => s.photoBytes(checkinId),
    });
    const name = `Attendance ${rep.className} ${rep.from}${rep.to !== rep.from ? ` to ${rep.to}` : ""}.pdf`.replace(/[^\w .-]/g, "_");
    res.set({ "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "private, no-store", ...(security ? { "X-Doc-No": security.docNo, "X-Doc-Code": security.code } : {}) });
    res.end(pdf);
  }));

  /* ======================= ADMIN ======================= */
  router.put("/settings", ...admin, wrap((req) => svc(req).saveSettings(req.body || {}, actor(req))));
  router.get("/students", ...admin, wrap((req) => svc(req).searchStudents({ search: String(req.query.search || "").slice(0, 80), cls: String(req.query.class || ""), limit: Number(req.query.limit) || 30 })));
  router.get("/cards", ...admin, wrap((req) => svc(req).listCards({ search: String(req.query.search || "").slice(0, 80) })));
  router.post("/cards", ...admin, wrap((req) => svc(req).assignCard(req.body || {}, actor(req))));
  router.post("/cards/:id/active", ...admin, wrap((req) => svc(req).setCardActive(id(req.params.id), !!req.body?.active)));
  router.delete("/cards/:id", ...admin, wrap((req) => svc(req).removeCard(id(req.params.id))));
  router.post("/rfid/scan", ...admin, maybePhoto, wrap((req) => svc(req).rfidScan({
    session_id: req.body?.session_id, uid: req.body?.uid, photo: req.file && req.file.buffer,
  }, actor(req))));

  return router;
}

module.exports = createAttendanceCheckinRouter;
