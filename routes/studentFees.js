/**
 * /api/student-fees — student fees, payments and fee locks.
 *
 *   app.use("/api/student-fees", require("./routes/studentFees")());
 *
 * Student routes: protect + authorize("student"), always scoped to the signed-in student.
 * Admin routes:   protect + requirePage("Fees") (admins, and sub-admins given the Fees page).
 * Provider callbacks are in routes/studentFeesHooks.js (public, token-checked).
 */
const express = require("express");
const multer = require("multer");
const { createRepo } = require("../services/studentFees/repo");
const { createFeesService } = require("../services/studentFees/service");
const { createNotifier } = require("../services/studentFees/notify");
const { LOCKABLE_FEATURES } = require("../services/studentFees/locks");
const { buildReceiptPdf } = require("../services/studentFees/receiptPdf");
const { publicPayment } = require("../services/studentFees/service");
const { tenantEnv } = require("../services/studentFees/util");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => cb(null, /\.(csv|xlsx|xls|txt)$/i.test(file.originalname || "")),
});

function createStudentFeesRouter(deps = {}) {
  const auth = deps.auth || require("../middleware/authMiddleware");
  const makeRepo = deps.makeRepo || ((req) => createRepo(req.pool));
  const makeNotifier = deps.makeNotifier || ((req) => createNotifier({ pool: req.pool, tenant: req.tenant || "default", io: req.app.get("io") }));
  const router = express.Router();

  const svc = (req) => createFeesService({ repo: makeRepo(req), tenant: req.tenant || "default", notifier: makeNotifier(req) });
  const actor = (req) => (req.user && (req.user.username || `${req.user.role}:${req.user.id}`)) || "unknown";
  const wrap = (fn) => async (req, res) => {
    try {
      const out = await fn(req, res);
      if (out !== undefined && !res.headersSent) res.json(out);
    } catch (e) {
      const status = e.status && e.status >= 400 && e.status < 600 ? e.status : 500;
      if (status >= 500) console.error("[student-fees]", req.method, req.originalUrl, e);
      if (!res.headersSent) res.status(status).json({ message: status >= 500 && !e.status ? "Something went wrong on the server." : e.message });
    }
  };
  const id = (v) => {
    const n = parseInt(v, 10);
    if (!Number.isInteger(n) || n <= 0) throw Object.assign(new Error("Invalid id"), { status: 400 });
    return n;
  };

  const student = [auth.protect, auth.authorize("student")];
  const admin = [auth.protect, auth.requirePage("Fees")];

  /* ======================= STUDENT ======================= */
  router.get("/me", ...student, wrap((req) => svc(req).studentSummary(Number(req.user.id))));

  router.get("/me/access", ...student, wrap(async (req) => {
    const a = await svc(req).access(Number(req.user.id));
    return { locked: a.locked, features: a.features, message: a.message, balance: a.balance, overdue: a.overdue };
  }));

  router.post("/me/pay/mpesa", ...student, wrap((req) =>
    svc(req).startStk(Number(req.user.id), { phone: req.body?.phone, amount: req.body?.amount })));

  router.post("/me/pay/card", ...student, wrap((req) =>
    svc(req).startCard(Number(req.user.id), { amount: req.body?.amount, email: req.body?.email, phone: req.body?.phone, returnUrl: req.body?.returnUrl })));

  router.get("/me/intents/:id", ...student, wrap((req) => svc(req).intentStatus(Number(req.user.id), id(req.params.id))));

  router.get("/me/payments/:id/receipt.pdf", ...student, wrap(async (req, res) => {
    const s = svc(req);
    const p = await s.getPayment(id(req.params.id));
    if (!p || p.student_id !== Number(req.user.id) || p.status === "unmatched") return res.status(404).json({ message: "Receipt not found." });
    await sendReceipt(s, p, res);
  }));

  /* ======================= ADMIN ======================= */
  router.get("/admin/overview", ...admin, wrap((req) => svc(req).overview()));
  router.get("/admin/classes", ...admin, wrap((req) => svc(req).listClasses()));

  router.get("/admin/students", ...admin, wrap((req) =>
    svc(req).balances({ search: String(req.query.search || "").slice(0, 80), studentClass: String(req.query.class || ""), filter: String(req.query.filter || "all") })));
  router.get("/admin/students/:id", ...admin, wrap((req) => svc(req).studentStatement(id(req.params.id))));
  router.post("/admin/students/:id/override", ...admin, wrap((req) =>
    svc(req).setOverride(id(req.params.id), { mode: req.body?.mode, until_date: req.body?.until_date || null, reason: req.body?.reason }, actor(req))));

  router.get("/admin/charges/batches", ...admin, wrap((req) => svc(req).listBatches()));
  router.post("/admin/charges", ...admin, wrap((req) => svc(req).addCharges(req.body || {}, actor(req))));
  router.post("/admin/charges/:id/void", ...admin, wrap((req) => svc(req).voidCharge(id(req.params.id), req.body?.reason, actor(req))));
  router.post("/admin/charges/batches/:batchId/void", ...admin, wrap((req) =>
    svc(req).voidBatch(String(req.params.batchId).slice(0, 40), req.body?.reason, actor(req))));

  router.get("/admin/payments", ...admin, wrap((req) =>
    svc(req).listPayments({
      status: ["confirmed", "unmatched", "reversed"].includes(req.query.status) ? req.query.status : "",
      search: String(req.query.search || "").slice(0, 80),
      from: /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || "") ? req.query.from : null,
      to: /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || "") ? req.query.to : null,
      limit: req.query.limit,
    })));
  router.post("/admin/payments", ...admin, wrap((req) => svc(req).manualPayment(req.body || {}, actor(req))));
  router.post("/admin/payments/:id/allocate", ...admin, wrap((req) => svc(req).allocatePayment(id(req.params.id), req.body?.student_id, actor(req))));
  router.post("/admin/payments/:id/reverse", ...admin, wrap((req) => svc(req).reversePayment(id(req.params.id), req.body?.reason, actor(req))));
  router.get("/admin/payments/:id/receipt.pdf", ...admin, wrap(async (req, res) => {
    const s = svc(req);
    const p = await s.getPayment(id(req.params.id));
    if (!p || !p.student_id) return res.status(404).json({ message: "Receipt not found." });
    await sendReceipt(s, p, res);
  }));

  const smsConfigured = (req) => !!(tenantEnv(req.tenant || "default", "AT_USERNAME") && tenantEnv(req.tenant || "default", "AT_API_KEY"));
  router.get("/admin/settings", ...admin, wrap(async (req) => ({ settings: await svc(req).settings(), features: LOCKABLE_FEATURES, smsConfigured: smsConfigured(req) })));
  router.put("/admin/settings", ...admin, wrap(async (req) => ({ settings: await svc(req).saveLockSettings(req.body || {}, actor(req)), features: LOCKABLE_FEATURES, smsConfigured: smsConfigured(req) })));
  router.post("/admin/reminders", ...admin, wrap((req) => svc(req).sendReminders(req.body || {}, actor(req))));

  router.get("/admin/channels", ...admin, wrap((req) => svc(req).listChannels()));
  router.put("/admin/channels/:key", ...admin, wrap((req) => svc(req).saveChannel(req.params.key, req.body || {}, actor(req))));
  router.post("/admin/channels/mpesa/register-c2b", ...admin, wrap((req) => svc(req).registerC2B(actor(req))));

  router.post("/admin/statement/preview", ...admin, (req, res, next) =>
    upload.single("file")(req, res, (err) => (err ? res.status(400).json({ message: err.code === "LIMIT_FILE_SIZE" ? "The file is larger than 8 MB." : err.message }) : next())),
    wrap((req) => {
      if (!req.file) throw Object.assign(new Error("Choose a CSV or Excel statement file."), { status: 400 });
      return svc(req).previewStatement(req.file.buffer, req.file.originalname, req.body?.source);
    }));
  router.post("/admin/statement/commit", ...admin, wrap((req) => svc(req).commitStatement(req.body?.source, req.body?.rows, actor(req))));

  router.get("/admin/audit", ...admin, wrap((req) => svc(req).listAudit(Math.min(500, parseInt(req.query.limit, 10) || 200))));

  async function sendReceipt(s, p, res) {
    const [student, settings, sum] = await Promise.all([s.getStudent(p.student_id), s.settings(), s.studentSummary(p.student_id)]);
    const pdf = await buildReceiptPdf({ payment: publicPayment(p), student, schoolName: settings.school_name, balance: sum.totals.balance });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="Receipt-FR-${String(p.id).padStart(6, "0")}.pdf"`);
    res.send(pdf);
  }

  return router;
}

module.exports = createStudentFeesRouter;
