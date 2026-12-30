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
const { requireRecentAuth } = require("../utils/sessionToken"); // update 8: confirm it's you before critical actions
const multer = require("multer");
const { createRepo } = require("../services/studentFees/repo");
const { createFeesService } = require("../services/studentFees/service");
const { createNotifier } = require("../services/studentFees/notify");
const { LOCKABLE_FEATURES } = require("../services/studentFees/locks");
const { buildReceiptPdf } = require("../services/studentFees/receiptPdf");
const { buildStatementPdf } = require("../services/studentFees/statementPdf");
const { publicPayment } = require("../services/studentFees/service");
const schoolKeysCtl = require("../controllers/schoolPaymentKeys.controller"); // school's own M-Pesa keys (Finance Settings & keys store)
const parentMsg = require("../controllers/parentMessaging.controller"); // Message parents centre
const { tenantEnv } = require("../services/studentFees/util");
const { formatVerifyCode } = require("../services/studentFees/verifyCode");

/* Letterhead for the receipt: SchoolSettings (name, motto, contacts, school logo, government
   emblem when uploaded). Any failure just means a plainer header, never a failed download. */
async function loadSchoolLetterhead(pool) {
  if (!pool || typeof pool.request !== "function") return {};
  try {
    const { urlToDiskPath, loadPdfImage } = require("../utils/reportExport");
    const r = await pool.request().query(`SELECT TOP 1 * FROM SchoolSettings WHERE id = 1`);
    const s = r.recordset[0] || {};
    const [logo, govLogo] = await Promise.all([loadPdfImage(urlToDiskPath(s.logoUrl)), loadPdfImage(urlToDiskPath(s.governmentLogoUrl))]);
    return { name: s.schoolName || "", motto: s.motto || "", address: s.address || "", phone: s.phone || "", email: s.email || "", website: s.website || "", logo, govLogo };
  } catch (e) {
    console.error("[student-fees] receipt letterhead:", e.message);
    return {};
  }
}

/* Where the receipt QR points. RECEIPT_VERIFY_URL (optional) or the portal (PUBLIC_APP_URL /
   FRONTEND_URL, first non-localhost entry) -> /verify/receipt/:school/:code. With no portal URL
   configured, the API's own plain HTML page is used instead. */
function verifyUrlFor(req, tenant, code) {
  const pick = (v) => String(v || "").split(",").map((x) => x.trim().replace(/\/+$/, "")).filter((x) => /^https?:\/\//.test(x));
  const list = [...pick(process.env.RECEIPT_VERIFY_URL), ...pick(process.env.PUBLIC_APP_URL), ...pick(process.env.FRONTEND_URL)];
  const base = list.find((x) => !/localhost|127\.0\.0\.1/.test(x)) || list[0];
  const t = encodeURIComponent(tenant), c = encodeURIComponent(code);
  if (base) return `${base}/verify/receipt/${t}/${c}`;
  const host = req.get ? req.get("host") : null;
  return host ? `${req.protocol || "https"}://${host}/api/fees-verify/${t}/${c}/page` : null;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => cb(null, /\.(csv|xlsx|xls|txt)$/i.test(file.originalname || "")),
});

function createStudentFeesRouter(deps = {}) {
  const auth = deps.auth || require("../middleware/authMiddleware");
  const makeRepo = deps.makeRepo || ((req) => createRepo(req.pool));
  const loadSchool = deps.loadSchool || ((req) => loadSchoolLetterhead(req.pool));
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

  // D4: strict student check (no admin bypass). Falls back to the same rule when an injected auth lacks it.
  const studentStrict = auth.studentStrict || ((req, res, next) => (String((req.user && req.user.role) || "").toLowerCase().trim() === "student"
    ? next() : res.status(403).json({ success: false, message: "Only students can do this." })));
  const student = [auth.protect, studentStrict];
  const admin = [auth.protect, auth.requirePage("Fees")];

  /* ======================= STUDENT ======================= */
  router.get("/me", ...student, wrap((req) => svc(req).studentSummary(Number(req.user.id))));

  router.get("/me/access", ...student, wrap(async (req) => {
    const a = await svc(req).access(Number(req.user.id));
    return { locked: a.locked, features: a.features, message: a.message, balance: a.balance, overdue: a.overdue, registration: a.registration || null };
  }));

  router.post("/me/pay/mpesa", ...student, requireRecentAuth("pay_fees"), wrap((req) =>
    svc(req).startStk(Number(req.user.id), { phone: req.body?.phone, amount: req.body?.amount })));

  router.post("/me/pay/card", ...student, requireRecentAuth("pay_fees"), wrap((req) =>
    svc(req).startCard(Number(req.user.id), { amount: req.body?.amount, email: req.body?.email, phone: req.body?.phone, returnUrl: req.body?.returnUrl })));

  router.get("/me/intents/:id", ...student, wrap((req) => svc(req).intentStatus(Number(req.user.id), id(req.params.id))));

  router.get("/me/payments/:id/receipt.pdf", ...student, wrap(async (req, res) => {
    const s = svc(req);
    const p = await s.getPayment(id(req.params.id));
    if (!p || p.student_id !== Number(req.user.id) || p.status === "unmatched") return res.status(404).json({ message: "Receipt not found." });
    await sendReceipt(s, p, res, req);
  }));

  // The learner's own fee statement (update 17): every charge and payment with a running balance, registered.
  router.get("/me/statement.pdf", ...student, wrap(async (req, res) => {
    await sendStatement(svc(req), Number(req.user.id), res, req);
  }));

  /* ======================= PARENT (update 90) =======================
     A parent signed in with their phone (routes/parentPortal.js) sees and pays one of THEIR children's fees.
     The child must be on the parent's number (middleware/parentAuth.js requireChild). The M-Pesa prompt goes to
     the phone the parent types and is confirmed there with their PIN. */
  const parentGuards = deps.parentGuards || (() => { const P = require("../middleware/parentAuth"); return [P.protectParent(), P.requireChild]; })();
  router.get("/parent/:sid", ...parentGuards, wrap((req) => svc(req).studentSummary(req.child.id)));
  router.post("/parent/:sid/pay/mpesa", ...parentGuards, wrap((req) =>
    svc(req).startStk(req.child.id, { phone: req.body?.phone, amount: req.body?.amount })));
  router.get("/parent/:sid/intents/:id", ...parentGuards, wrap((req) => svc(req).intentStatus(req.child.id, id(req.params.id))));
  router.get("/parent/:sid/statement.pdf", ...parentGuards, wrap(async (req, res) => {
    await sendStatement(svc(req), req.child.id, res, req);
  }));
  router.get("/parent/:sid/payments/:id/receipt.pdf", ...parentGuards, wrap(async (req, res) => {
    const s = svc(req);
    const p = await s.getPayment(id(req.params.id));
    if (!p || p.student_id !== req.child.id || p.status === "unmatched") return res.status(404).json({ message: "Receipt not found." });
    await sendReceipt(s, p, res, req);
  }));

  /* ======================= ADMIN ======================= */
  router.get("/admin/overview", ...admin, wrap((req) => svc(req).overview()));
  router.get("/admin/classes", ...admin, wrap((req) => svc(req).listClasses()));

  /* The school's own M-Pesa (Daraja) keys — typed here by the bursar, stored
     encrypted in the Finance home DB (utils/systemSettings.js). Saving a key
     is critical: it needs a recent re-authentication like other money actions. */
  router.get("/admin/payment-keys", ...admin, wrap((req) => schoolKeysCtl.listKeys(req)));
  router.post("/admin/payment-keys", ...admin, requireRecentAuth("payment_keys"), wrap((req) => schoolKeysCtl.saveKey(req)));
  router.post("/admin/payment-keys/test", ...admin, wrap((req) => schoolKeysCtl.testKeys(req)));

  /* Message parents centre: templates over the fees balances + register. */
  router.get("/admin/parent-msg/templates", ...admin, wrap(async () => ({ success: true, templates: parentMsg.TEMPLATES })));
  router.get("/admin/parent-msg/quota", ...admin, wrap(async (req) => ({ success: true, quota: await parentMsg.quotaInfo(req.pool) })));
  router.post("/admin/parent-msg/preview", ...admin, wrap((req) => parentMsg.preview(req.pool, schoolKeysCtl.tenantOf(req), req.body || {})));
  router.post("/admin/parent-msg/send", ...admin, wrap((req) => parentMsg.send(req.pool, schoolKeysCtl.tenantOf(req), req.body || {}, actor(req))));
  router.get("/admin/parent-msg/log", ...admin, wrap((req) => parentMsg.listLog(req.pool, req.query.limit)));

  router.get("/admin/students", ...admin, wrap((req) =>
    svc(req).balances({ search: String(req.query.search || "").slice(0, 80), studentClass: String(req.query.class || ""), filter: String(req.query.filter || "all") })));
  router.get("/admin/students/:id", ...admin, wrap((req) => svc(req).studentStatement(id(req.params.id))));
  router.get("/admin/students/:id/statement.pdf", ...admin, wrap(async (req, res) => {
    await sendStatement(svc(req), id(req.params.id), res, req);
  }));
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
    await sendReceipt(s, p, res, req);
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

  // Fee structures: build, publish, send to parents / students, bill a term (routes/feeStructures.js).
  require("./feeStructures").mountFeeStructureRoutes(router, { admin, student, wrap, id, actor, svc, loadSchool, smsConfigured, deps });

  async function sendStatement(s, studentId, res, req) {
    const summary = await s.studentStatement(studentId);
    const { getInstitutionHeader } = require("../utils/reportExport");
    const { issueForRequest, setDocHeaders } = require("../utils/docKit/registry");
    const { statementLedger } = require("../services/studentFees/statementPdf");
    const institution = req.pool ? await getInstitutionHeader(req.pool).catch(() => ({})) : {};
    if (!institution.schoolName) institution.schoolName = summary.schoolName || "";
    const st = summary.student || {};
    const led = statementLedger(summary);
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Nairobi" });
    const kes = (n) => `${summary.currency || "KES"} ${Number(n || 0).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const security = req.pool ? await issueForRequest(req, {
      type: "statement", ref: `student:${st.id}:statement:${today}`, title: `Fee statement as at ${today}`, holderName: st.name,
      lines: [["Class", st.studentClass || null], ["Charged", kes(summary.totals.charged)], ["Paid", kes(summary.totals.paid)], ["Balance", kes(summary.totals.balance)], ["Entries", String(led.rows.length)]],
      content: { sid: st.id, rows: led.rows, totals: summary.totals },
    }) : null;
    const pdf = await buildStatementPdf({ summary, institution, security });
    const safe = String(st.name || "learner").replace(/[^\w.-]+/g, "-").slice(0, 60);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="Fee-statement-${safe}-${today}.pdf"`);
    res.setHeader("Cache-Control", "no-store");
    setDocHeaders(res, security);
    res.send(pdf);
  }

  async function sendReceipt(s, p, res, req) {
    const [student, settings, sum, school, code] = await Promise.all([
      s.getStudent(p.student_id), s.settings(), s.studentSummary(p.student_id), loadSchool(req),
      s.receiptCode(p.id).catch((e) => { console.error("[student-fees] receipt code:", e.message); return null; }),
    ]);
    const tenant = req.tenant || "default";
    const verify = code ? { code: formatVerifyCode(code), url: verifyUrlFor(req, tenant, code) } : null;
    const pdf = await buildReceiptPdf({
      payment: publicPayment(p), student, schoolName: settings.school_name, balance: sum.totals.balance,
      school: { ...school, name: school.name || settings.school_name || "" }, verify,
    });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="Receipt-FR-${String(p.id).padStart(6, "0")}.pdf"`);
    res.setHeader("Cache-Control", "no-store");
    res.send(pdf);
  }

  return router;
}

module.exports = createStudentFeesRouter;
