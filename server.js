require("dotenv").config();
// Phase 11: in production, refuse to start with a missing/default/short JWT_SECRET (see the file header).
require("./utils/securityStartupCheck").enforceSecurityConfig();
const express = require("express");
// Update 37 bug hunt: a rejected promise in any async route goes to the error handlers instead of crashing Node.
const asyncErrors = require("./utils/asyncErrors");
asyncErrors.install(express);
asyncErrors.guardProcess();
const http = require("http");
const cors = require("cors");
const { Server } = require("socket.io");
const multer = require("multer");
const XLSX = require("xlsx");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");

const path = require("path");
const { denyPrivateUploads } = require("./utils/privateUploadGuard");

const { runWithTenant } = require("./utils/uploadPaths");
const { getReportCardSource } = require("./utils/reportCardSource");
const { applyReportFormSubjects } = require("./utils/reportFormSubjects");
const { poolPromise, sql, getPool, listTenantKeys, hasTenant } = require("./config/db");
const { resolveTenantKey } = require("./config/tenants");
const { protect, authorize, adminOnly, requirePage, studentStrict } = require("./middleware/authMiddleware");
// Student fees: requireFeesCleared("<feature>") closes a student feature while fees are overdue
// (nothing is locked until the admin switches it on in Fees ▸ Locks & notices).
const { requireFeesCleared } = require("./middleware/feeLock");
const { ensureSchema } = require("./utils/ensureSchema");
const { photoUrlFor, deletePhotoByUrl, runPhotoUpload } = require("./middleware/photoUpload");
const { cacheResponse, invalidateOnWrite } = require("./utils/responseCache");

// Idempotent startup check — creates/upgrades the Notifications table
// and adds leave_outs.leave_type if either is missing. Runs against
// EVERY configured tenant DB (default + anything in DB_TENANTS).
//
// IMPORTANT: these promises are awaited before the server starts
// accepting traffic (see startServer() near the bottom) — otherwise,
// on a cold Render deploy or a paused Azure SQL Serverless DB, requests
// can land before a tenant's schema check has actually finished,
// producing "Invalid object name" errors that look like the DB is
// broken when it's really just not ready yet. Each tenant's promise
// still catches its own error, so one bad tenant can't block the
// others or crash boot.
// Doravo Finance account lives in the environment (utils/financeAccount.js): log what is missing, never a secret.
require("./utils/financeAccount").financeWarnings().forEach((w) => console.warn("⚠️  " + w));

/* update 52: one function per school, so a school added later through the central school list
   (utils/tenancy) gets the same tables the first time it is used, instead of at boot. */
const prepareTenantSchema = (tenantKey) =>
  getPool(tenantKey)
    .then(async (pool) => {
      await ensureSchema(pool, sql, tenantKey);
      // Run even if an earlier schema step logged a failure above — the user
      // listings below filter on Users.isMaster, so that column must exist.
      // Trial table (set by Doravo Finance) + protected master admin account/trigger; neither throws.
      await require("./utils/tenantLicense").ensureTenantLicenseSchema(pool);
      await require("./utils/tenantModules").ensureTenantModulesSchema(pool);
      await require("./utils/tenantPageAccess").ensureTenantPageAccessSchema(pool);
      await require("./utils/appDevices").ensureAppDevicesSchema(pool).catch((e) => console.error(`AppDevices schema skipped (tenant "${tenantKey}"):`, e.message)); // update 31
      await require("./utils/lmsSchema").ensureLmsSchema(pool, tenantKey); // LMS tables (additive, versioned; never throws)
      await require("./services/studentFees/schema").ensureStudentFeesSchema(pool); // student fees tables (additive; never throws)
      await require("./services/feeStructures/schema").ensureFeeStructuresSchema(pool); // fee structures (additive; never throws)
      await require("./utils/admissions").ensureAdmissionsSchema(pool); // admission details, number settings, hostels/rooms/beds (additive; never throws)
      await require("./services/attendanceCheckin/schema").ensureAttendanceCheckinSchema(pool); // QR + face / RFID check-in tables (additive; never throws)
      await require("./services/offlineExams/schema").ensureOfflineExamsSchema(pool); // offline exams (SEB) + invigilator rooms (additive; never throws)
      await require("./utils/masterAdmin").ensureMasterAdmin(pool, sql, tenantKey);
    })
    .catch((err) =>
      console.error(`Schema ensure skipped (tenant "${tenantKey}"):`, err.message)
    );
const schemaReadyPromises = listTenantKeys().map(prepareTenantSchema);
const tenantRegistry = require("./utils/tenancy/registry").registry();
tenantRegistry.setPreparer(prepareTenantSchema);

// route modules
const registerRoutes = require("./routes/register");
const analyticsRoute = require("./routes/analytics");
const assessmentsRoutes = require("./routes/assessments");
const authRoutes = require("./routes/auth");
const practicumRoutes = require("./routes/practicum");
const leaveOutRoutes = require("./routes/leaveOutRoutes")(poolPromise, sql);
const portalPagesRoutes = require("./routes/portalPages")(poolPromise, sql);
const websiteRoutes = require("./routes/website")(poolPromise, sql);
const schoolSettingsRoutes = require("./routes/schoolSettings")(poolPromise, sql);
const contactRoutes = require("./routes/contact")(poolPromise, sql);
const mealRoutes = require("./routes/mealRoutes");
const gateRoutes = require("./routes/gate");
const kitchenRoutes = require("./routes/kitchen");
const attendanceRoutes = require("./routes/attendance");
const eAssessmentRoutes = require("./routes/eAssessments");
const mainExamsRoutes = require("./routes/mainExams");
const financeRoutes = require("./routes/finance");
const walletRoutes = require("./routes/wallet");
const mainExamsStudentRoutes = require("./routes/mainExamsStudent");
const localSyncRoutes = require("./routes/localSync");
const metaRoutes = require("./routes/meta.routes");
const feesRoutes = require("./routes/fees");
const searchRoutes = require("./routes/searchRecords");
const profileChangeRequestsRoutes = require("./routes/profileChangeRequests");
const notificationsRoutes = require("./routes/notifications");
const broadcastNotificationsRoutes = require("./routes/broadcastNotifications");
const notificationSettingsRoutes = require("./routes/notificationSettings");
const studentCouncilRoutes = require("./routes/studentCouncil");
const { dispatchBroadcast } = require("./controllers/broadcastNotification.controller");
const { startNotificationScheduler } = require("./utils/notificationScheduler");
const { startExamScheduler } = require("./utils/examScheduler");

/* =========================================================
   APP INIT
========================================================= */
const app = express();
// Update 46: the website now reaches this API through Vercel (www.doravocore.co.ke/api -> here), behind Render's own
// proxies. Trust the forwarded headers so req.protocol is https and req.ip is the visitor, not a proxy (utils/clientIp.js).
// TRUST_PROXY=off for a server that is not behind a proxy.
const { trustProxySetting, realClientIp } = require("./utils/clientIp");
app.set("trust proxy", trustProxySetting());
const server = http.createServer(app);

/* =========================================================
   ALLOWED ORIGINS (env-driven — set FRONTEND_URL / WEBSITE_URL in .env)
   Comma-separate multiple origins, e.g.:
   FRONTEND_URL=https://asumbi.vercel.app,http://localhost:5173

   These are TWO separate deployments hitting this same backend:
   FRONTEND_URL is the admin portal (Vite/React, asumbi_system_fixed/frontend).
   WEBSITE_URL is the public marketing site (Next.js, asumbi-website),
   whose ContactForm/newsletter POSTs run client-side in the visitor's
   browser — unlike its GET /api/website content fetch, which runs
   server-side and never sends an Origin header, those two DO need an
   allowed origin here or the browser blocks the response.
   e.g. WEBSITE_URL=https://asumbittc.ac.ke,http://localhost:3000
========================================================= */
const allowedOrigins = `${process.env.FRONTEND_URL || "http://localhost:5173"},${process.env.WEBSITE_URL || "http://localhost:3000"}`
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

// Doravo's two production domains — doravocore.co.ke is the app itself
// (this backend's real FRONTEND_URL: login, dashboards, and the "/"
// landing page), doravo.co.ke is the shorter marketing-facing domain
// (WEBSITE_URL). Hardcoded as a fallback the same way the Vercel
// project URLs below already are, so a misconfigured/missing
// FRONTEND_URL or WEBSITE_URL env var in a given deployment doesn't
// silently break login or the contact form for either domain. Update
// (or remove, once FRONTEND_URL/WEBSITE_URL are reliably set in every
// deployment's env) if these domains ever change.
const HARDCODED_PRODUCTION_ORIGINS = [
  "https://www.doravocore.co.ke",
  "https://doravocore.co.ke",
  "https://www.doravo.co.ke",
  "https://doravo.co.ke",
];

const corsOptions = {
  origin: (origin, callback) => {
    // allow non-browser tools (curl/Postman) which send no origin
    if (!origin) return callback(null, true);

    // allow explicit origins from FRONTEND_URL / WEBSITE_URL
    if (allowedOrigins.includes(origin)) return callback(null, true);

    // allow Doravo's own production domains regardless of env config —
    // see HARDCODED_PRODUCTION_ORIGINS above
    if (HARDCODED_PRODUCTION_ORIGINS.includes(origin)) return callback(null, true);

    // (D9) The old "savorscopesoln" Vercel preview pattern was removed: no live site uses it.
    if (origin === "https://asumbi.vercel.app") return callback(null, true);

    // Deny browser access without turning a disallowed Origin into an application 500.
  callback(null, false);
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Client-Device", "X-SafeExamBrowser-RequestHash", "X-SafeExamBrowser-ConfigKeyHash", "X-Doravo-Kiosk-Token", "X-Doravo-Kiosk-Proof", "X-Doravo-Kiosk-Time", "X-Doravo-Kiosk-Nonce", "X-Offline-Computer", "X-Offline-Op", "X-Db-Tenant"], // update 10: offline school computers + the exam-mode status of a signed-out device
  // Main Examination Excel/PDF exports (Phase 12-13) set Content-Disposition
  // for the download filename; without exposing it cross-origin, the browser
  // can still download the file's bytes but the frontend can't read the
  // server-chosen filename from the response (a cross-origin default, not a
  // bug in the export code itself) — so the report file downloads would
  // silently fall back to a generic name in production. Exposed here rather
  // than only working in dev (where the Vite proxy makes it same-origin).
  exposedHeaders: ["Content-Disposition", "X-Doc-No", "X-Doc-Code", "X-Doc-Url", "X-Pack-Files", "X-Pack-Skipped", "X-Doravo-Operator-Password", "X-Doravo-School-Key", "X-Doravo-Device-Id", "X-Doravo-Download-Id"], // update 17: document number + verification code of a server-drawn PDF; LAN EXE one-time operator password
  credentials: true,
  // update 45: let the browser keep the CORS "preflight" answer for 2 hours (Chrome's limit). Without it
  // Chrome keeps it 5 seconds per URL, so nearly every API call from www.doravocore.co.ke made two trips to
  // the server (OPTIONS, then the real call) - very noticeable on Kenyan mobile networks.
  maxAge: 7200,
};

/* ================= SOCKET.IO ================= */
const io = new Server(server, {
  cors: corsOptions,
});

app.set("io", io);

/* Every realtime event is delivered only to sockets of the SAME school.
   A socket proves its school with its login token — sent in the handshake
   (auth.token) or later via the "auth" event — and joins room tenant:<key>.
   Sockets with no valid token join nothing and receive no school events. */
const tenantRoom = (tenant) => `tenant:${String(tenant || "default").toLowerCase()}`;
app.set("tenantRoom", tenantRoom);
const joinTenantRoom = (socket, token) => {
  try {
    const decoded = jwt.verify(String(token || ""), process.env.JWT_SECRET || "doravo_core_secret");
    if (decoded?.typ === "parent") return; // update 90: parent portal sign-ins get no school realtime events
    const t = decoded?.tenant || "default";
    if (!hasTenant(t)) return;
    for (const r of socket.rooms) if (String(r).startsWith("tenant:")) socket.leave(r);
    socket.join(tenantRoom(t));
  } catch { /* invalid token — stays in no tenant room */ }
};

io.on("connection", (socket) => {
  console.log("Client connected:", socket.id);
  if (socket.handshake?.auth?.token) joinTenantRoom(socket, socket.handshake.auth.token);
  socket.on("auth", (token) => joinTenantRoom(socket, token));
  socket.on("disconnect", () => {
    console.log("Client disconnected:", socket.id);
  });
});

/* ================= MIDDLEWARE ================= */
app.use(realClientIp()); // update 46: req.ip = the real visitor (left-most X-Forwarded-For), for every limiter and log below
app.use(require("./utils/requestTiming").requestTiming()); // update 45: Server-Timing header + slow-request log
app.use(cors(corsOptions));

// Gzip JSON/text responses (the admin E-Assessments lists are large and
// compress ~10x). Guarded so the server still boots if the package hasn't
// been installed yet — run `npm install` after pulling this change.
try {
  const compression = require("compression");
  app.use(compression({ threshold: 1024 }));
} catch (_) {
  console.warn("compression package not installed — run `npm install` to enable response gzip");
}
app.options("*", cors(corsOptions));
// Update 37 bug hunt: the Doravo Finance account may only reach the finance desk APIs (see utils/financeScope.js).
app.use(require("./utils/financeScope").financeScope);
// The camera-photo upload posts a webcam frame AND a full-screen screenshot
// as base64 data URLs, which easily exceeds express.json()'s 100kb default
// (the request used to be rejected with 413 and silently dropped). Give just
// this one route a bigger limit; it must be registered BEFORE the global
// parser below, which then skips the already-parsed body.
app.use("/api/e-assessments/violation-photo", express.json({ limit: "20mb" }));
// Offline exams: a student's upload after the last paper(s) and an invigilator laptop's
// upload of a whole room carry full answer sets, so they get the answers-size limit.
app.use(["/api/offline-exams/sync", "/api/offline-exams/room/upload"], express.json({ limit: "20mb" }));
// PUBLIC payment callbacks (M-Pesa, banks, Pesapal). Mounted BEFORE the global body parser
// because bank signatures are checked over the raw body. Each URL carries a per-school,
// per-channel token; the school comes from the URL, not a login. See routes/studentFeesHooks.js.
app.use("/api/student-fees/hooks", require("./routes/studentFeesHooks")());
// Contributors marketplace (update 33): M-Pesa callback for purchases (Doravo's paybill). Same rule: before the body parser.
app.use("/api/market/hooks", require("./routes/marketHooks")());
// Live Classes (update 35): M-Pesa callback for paid public classes (Doravo's paybill). Same rule: before the body parser.
app.use("/api/live/hooks", require("./routes/liveHooks")());
// Doravo Teacher Docs (update 40): M-Pesa callback for documents bought by independent teachers (Doravo's paybill). Same rule: before the body parser.
app.use("/api/doc-shop/hooks", require("./routes/docShopHooks")());
// Online sign-up (update 58): M-Pesa callback for schools opened from the landing page (Doravo's paybill). Same rule: before the body parser.
app.use("/api/signup/hooks", require("./routes/signupHooks")());
// Automatic billing (update 68): M-Pesa callback for a school paying Doravo in the app (Doravo's paybill). Same rule: before the body parser.
app.use("/api/billing/hooks", require("./routes/billing").createBillingHooksRouter());
// Doravo wallet (update 71): M-Pesa callback for plain wallet top ups (Doravo's paybill). Same rule: before the body parser.
app.use("/api/wallet-hooks", require("./routes/wallet.hooks").createWalletHooksRouter());
// Body limits. The old default (100 KB) rejected larger requests with
// "PayloadTooLargeError". Answers (autosave + submit) can carry rich text and
// music-paper drawings (small PNGs), so they get a big limit; everything else
// gets a comfortable 2 MB instead of 100 KB.
const defaultJson = express.json({ limit: "2mb" });
const answersJson = express.json({ limit: "20mb" });
app.use((req, res, next) => {
  const isAnswerRoute =
    (req.method === "POST" && /(^|\/)e-assessments\/(submit|\d+\/autosave|save-marking(\/bulk)?)\/?$/.test(req.path)) ||
    // marking-session draft autosave carries per-answer HTML for a whole batch
    (req.method === "PUT" && /(^|\/)e-assessments\/marking-session\/\d+\/?$/.test(req.path)) ||
    // update 17: a class pack of report cards / a large table sent for a server-drawn PDF
    (req.method === "POST" && /(^|\/)api\/documents\/(report-cards|render)\/?$/.test(req.path));
  return (isAnswerRoute ? answersJson : defaultJson)(req, res, next);
});
app.use(express.urlencoded({ extended: true }));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });

/* ================= PROFILE PHOTOS (static) =================
   Files land on disk via backend/middleware/photoUpload.js under
   backend/uploads/photos; served back out from here so a stored
   photoUrl like "/uploads/photos/xyz.jpg" resolves to a real image. */
// New files live in uploads/<school>/<kind>/... (see utils/uploadPaths.js).
// Old URLs without a school segment still resolve to the legacy shared
// folders until scripts/migrateUploadsToTenantFolders.js has been run — then
// set LEGACY_UPLOADS=off so those shared folders are no longer served.
const LEGACY_UPLOAD_KINDS = new Set(["photos", "website", "website-files", "website-videos", "cover-pages", "question-images", "violation-photos"]);
app.use("/uploads", (req, res, next) => {
  // L5.2b: student submissions (uploads/<school>/lms-private) are served ONLY by the authenticated LMS route, never as static files.
  if (req.path.toLowerCase().includes("lms-private") || /%/.test(req.path)) return denyPrivateUploads(req, res, next);
  // Hidden folders/files are never public. Finance keeps its invoice details,
  // logo and signature in uploads/.finance (FINANCE_STORAGE_DIR) on the Render
  // disk; they are served only through the authenticated /api/finance routes.
  // (express.static's default only hides dot-FILES, not files inside dot-folders.)
  if (path.posix.normalize(req.path).split("/").some((seg) => seg.startsWith("."))) return res.status(404).end();
  if (String(process.env.LEGACY_UPLOADS || "").toLowerCase() === "off") {
    const first = decodeURIComponent(req.path.split("/")[1] || "");
    if (LEGACY_UPLOAD_KINDS.has(first)) return res.status(404).end();
  }
  next();
}, express.static(path.join(__dirname, "uploads"), {
  // Every upload gets a unique <timestamp>-<random> filename (see middleware/*Upload.js), so a file
  // never changes after it is written — browsers can keep photos for a week without re-asking.
  // (Previously every photo in a student list was re-requested on every visit.)
  maxAge: "7d",
  immutable: true,
}));

if (process.env.NODE_ENV !== "production") {
  app.use((req, res, next) => {
    console.log("Incoming:", req.method, req.url);
    next();
  });
}

/* ================= DB MIDDLEWARE (multi-tenant) =================
   Resolves which tenant DB this request belongs to from its JWT's
   `tenant` claim (stamped in routes/auth.js's POST /login once it finds
   which database the username actually lives in — see config/db.js
   for how tenants are declared via DB_TENANTS) and attaches that
   tenant's pool as req.pool / req.tenant.

   Logged-out requests (login itself, register, public pages) and
   tokens minted before multi-tenant support existed have no usable
   tenant claim, so they fall back to the "default" DB — exactly the
   old single-DB behavior. An invalid/expired token is deliberately
   NOT rejected here; that's still `protect`'s job on the actual
   route. This middleware only needs a best-effort tenant hint. */
app.use(async (req, res, next) => {
  // No/invalid token (login page, public school-settings, website): use the
  // X-Db-Tenant header / Origin / Host maps (DB_TENANT_*_MAP) instead of always
  // falling back to the default (Asumbi) database. A valid token overrides this.
  let tenant = "default";
  try { tenant = resolveTenantKey(req) || "default"; } catch { tenant = "default"; }

  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    try {
      const decoded = jwt.verify(
        authHeader.split(" ")[1],
        process.env.JWT_SECRET || "doravo_core_secret"
      );
      if (decoded && decoded.tenant) tenant = decoded.tenant;
    } catch {
      // Invalid/expired — keep the header/origin/host guess and let `protect`
      // reject the request on the route itself.
    }
  }

  try {
    // A token that names a tenant whose DB isn't configured used to fall back
    // to the default (Asumbi) DB — so a new school's edits were written to the
    // WRONG database. Refuse instead of guessing.
    // update 52: a school added to the central school list a moment ago is picked up here
    if (tenant !== "default" && !hasTenant(tenant) && tenantRegistry.isSuspended(tenant)) {
      return res.status(403).json({ message: (tenantRegistry.suspendNote && tenantRegistry.suspendNote(tenant)) || "This school's account is suspended. Contact Doravo support." });
    }
    // update 62: a demo school whose days are over: only sign-in and the admin's decision page (make it a real
    // school or delete it, /api/signup/demo/*) still work; everything else gets the note
    if (tenantRegistry.isLocked && tenantRegistry.isLocked(tenant) && /^\/api\//.test(req.path) && !/^\/api\/(auth|signup\/demo)(\/|$)/.test(req.path)) {
      return res.status(403).json({ code: "DEMO_ENDED", message: (tenantRegistry.lockNote && tenantRegistry.lockNote(tenant)) || "This demo school has ended." });
    }
    if (tenant !== "default" && !hasTenant(tenant) && !(await tenantRegistry.knows(tenant))) {
      console.error(`TENANT NOT CONFIGURED: "${tenant}" is in the login token but has no DB config (check DB_TENANTS and DB_*_${String(tenant).toUpperCase()} in .env)`);
      return res.status(503).json({ message: `This school's database ("${tenant}") is not configured on the server.` });
    }
    req.tenant = tenant;
    await tenantRegistry.ready(tenant); // update 52: first use of a school from the list creates its tables
    req.pool = await getPool(tenant);
    // Everything downstream (uploads, helpers) can ask "which school is this
    // request for?" without the request object — see utils/uploadPaths.js.
    runWithTenant(tenant, next);
  } catch (err) {
    console.error("DB ERROR:", err.message);
    res.status(500).json({ message: "DB connection failed" });
  }
});

/* Any write to /api drops that school's cached reads (see utils/responseCache.js). Must come after
   the DB middleware above (it needs req.tenant) and before every route. */
app.use("/api", invalidateOnWrite);
/* update 52: people added, renamed or removed -> that school's part of the login directory is re-read
   a little later (debounced in utils/tenancy/registry.js). Sign-in also fixes the directory by itself. */
const PEOPLE_WRITE_RE = /^\/api\/(register|admissions|upload|practicum|promote-years|graduation|students|teachers|users)(\/|$)/i;
app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS" && PEOPLE_WRITE_RE.test(req.path)) {
    const tenant = req.tenant;
    res.on("finish", () => { if (res.statusCode < 400) tenantRegistry.markDirty(tenant); });
  }
  next();
});
/* Update 10, offline school: a change sent again by an approved computer is not saved twice, and while the
   school is offline-ready every change notes which record it touched (clash check). Runs after the route answered. */
app.use("/api", require("./middleware/offlineSchool").offlineWrites);

/* =========================================================
   SAFE HELPERS
========================================================= */
const toInt = (val) => {
  const n = parseInt(val, 10);
  return isNaN(n) ? null : n;
};
app.get("/api/health", async (req, res) => {
  // ?deep=1 (sent by the frontend while someone is still on the login page) also runs a trivial
  // query, so a paused Azure SQL Serverless DB starts resuming BEFORE the first real request.
  let db = undefined;
  let dbMs;
  if (req.query.deep) {
    try {
      await req.pool.request().query("SELECT 1 AS ok");
      // update 45: a second, timed query = one trip from this server to the database and back
      const t0 = Date.now();
      await req.pool.request().query("SELECT 1 AS ok");
      dbMs = Date.now() - t0;
      db = "ok";
    } catch (e) { db = "unavailable"; }
  }
  res.status(200).json({
    db,
    dbMs,
    status: "ok",
    message: "Doravo Core backend is running",
    timestamp: new Date().toISOString()
  });
});
/* =========================================================
   HEALTH CHECK (unauthenticated, for uptime monitors)
========================================================= */
app.get("/", (req, res) => {
  res.json({ status: "Server running 🚀" });
});

/* =========================================================
   ROUTERS (each of these owns its own /api/* subtree)
========================================================= */
// Passkeys (fingerprint / face / device-PIN sign-in) — mounted before the general /api/auth router.
// Separately licensed modules (utils/moduleRegistry.js). Unlicensed -> 403 MODULE_NOT_LICENSED.
const { moduleGate } = require("./middleware/moduleGate");
const { featureGate } = require("./middleware/featureGate"); // update 13: one feature of a module switched off by Finance
app.use("/api/auth/passkey", require("./routes/passkey"));
app.use("/api/auth/forgot", require("./routes/passwordReset").createPasswordResetRouter()); // update 96: forgot password with a one-time code (every sign-in page)
app.use("/api/auth/app-key", require("./routes/appKey")); // update 77: fingerprint / face sign-in in the Android app
app.use("/api/auth", authRoutes);
app.use("/api/exam-mode", require("./routes/examMode")); // update 10: exam mode (GET /status is public: every device of the school saves it)
app.use("/api/offline-school", require("./routes/offlineSchool")); // update 10: offline-ready school, computer keys, clashes
/* update 96: Academics & report cards is licensed on its own (update 95) — its APIs answer 403 MODULE_NOT_LICENSED when it is off.
   /api/marks/* and /api/progress-reports are defined inline further down; this gate runs before them. Ranks stay in Core. */
app.use(["/api/marks", "/api/progress-reports"], moduleGate("academics"));
app.use("/api/assessments", protect, moduleGate("academics"), assessmentsRoutes);
app.use("/api/practicum", protect, moduleGate("practicum"), requireFeesCleared("practicum"), practicumRoutes);
app.use("/api/timetable", protect, moduleGate("timetable"), require("./routes/timetable")); // class timetables, course bulletin + registration, paper exam timetable
app.use("/api/leave-outs", protect, moduleGate("boarding"), featureGate("boarding", "leave"), requireFeesCleared("leave", { writesOnly: true }), leaveOutRoutes);
app.use("/api/portal-pages", protect, portalPagesRoutes);
// Not wrapped in global `protect` — GET /api/website is intentionally
// public (the separate Next.js marketing site fetches it with no user
// session). The admin-only read/write routes (GET/PUT /:section) apply
// protect + requirePage("Website") internally in routes/website.js.
app.use("/api/website", moduleGate("website", { writesOnly: true }), websiteRoutes); // the public site always loads; only editing needs the module
// Not wrapped in global `protect` either — GET /api/school-settings backs
// the Login screen's brand/footer and every portal's report headers
// before/regardless of role, so it's public read; writes are gated
// requirePage("School Settings") internally in routes/schoolSettings.js.
app.use("/api/school-settings", schoolSettingsRoutes);
// Public "Download report form" page (/report-download): username + password -> (profile step if
// needed) -> a REPORT-ONLY session. No portal login. Rate-limited and locked out per username inside.
app.use("/api/report-access", require("./routes/reportAccess"));
app.use("/api/contact", contactRoutes); // public POSTs (contact form + newsletter); GET/manage routes are protected internally
app.use("/analytics", protect, authorize("teacher", "sub_admin", "sub_admin_2"), analyticsRoute); // D19: staff only (admin passes authorize automatically)
app.use("/api/register", registerRoutes);
app.use("/api/admissions", require("./routes/admissions")()); // full student admission + hostels (protects internally: Registration page; hostels need the boarding module)
app.use("/api/meals", protect, moduleGate("boarding"), featureGate("boarding", "meals"), requireFeesCleared("meals"), mealRoutes);
app.use("/api/gate", protect, moduleGate("boarding"), featureGate("boarding", "gate"), gateRoutes);
app.use("/api/welfare", protect, require("./routes/welfare")()); // update 90: pick-up check + daily summary settings, student contacts
app.use("/api/parent", require("./routes/parentPortal")()); // update 90: parent portal (phone + code shown in the child's student account; own auth in middleware/parentAuth.js)
app.use("/api/parent-office", protect, moduleGate("parents"), featureGate("parents", "portal"), require("./routes/parentOffice")());
app.use("/api/care", protect, moduleGate("care"), require("./routes/care")()); // update 91: discipline, counselling, sick bay (services/care/*) // update 90: staff side — parent messages, notices, settings
app.use("/api/library", protect, moduleGate("library"), featureGate("library", "library"), require("./routes/library")()); // update 93: the library (Library page; services/library/*)
app.use("/api/library-shelf", protect, moduleGate("library"), featureGate("library", "shelf"), require("./routes/libraryShelf")()); // update 99: free online resources for teachers and students
app.use("/api/stores", protect, moduleGate("stores"), featureGate("stores", "stores"), require("./routes/stores")());
app.use("/api/visitors", protect, moduleGate("visitors"), featureGate("visitors", "visitors"), require("./routes/visitors")()); // update 95: the visitor book on its own page (module "visitors")
app.use("/api/id-cards", protect, moduleGate("idcards"), featureGate("idcards", "cards"), require("./routes/idCards")()); // update 95: ID cards (services/idcards/*) // update 93: stores, meal cost, asset register (Stores page; services/stores/*)
app.use("/api/staff-roles", protect, require("./routes/staffRoles")); // premade account templates, teacher extra roles, duty roster
app.use("/api/live-events", protect, require("./routes/liveEvents")); // live event streaming (nominated broadcasters, everyone watches)
app.use("/api/kitchen", protect, moduleGate("boarding"), featureGate("boarding", "kitchen"), kitchenRoutes);
app.use("/api/attendance", protect, moduleGate("attendance"), attendanceRoutes);
// QR + face check-in, RFID card scanning and class reports with face photos (protects internally).
app.use("/api/attendance-checkin", moduleGate("attendance"), require("./routes/attendanceCheckin")());
// AI-assisted essay marking (teacher). Must be mounted BEFORE the e-assessments router so its fixed
// paths are not swallowed by that router's "/:id" routes. Protects internally (protect + authorize("teacher")).
// Jobs and the worker are OFF unless AI_MARKING_JOBS_ENABLED / AI_MARKING_WORKER_ENABLED are "true".
app.use("/api/e-assessments/ai-marking", moduleGate("exams", { flag: "exams_ai" }), require("./routes/aiMarkingTeacher"));
// Fee guard acts on students only, and never on save/submit/proctoring calls: a student who is
// already sitting a paper can always finish it; the lock only stops new papers being opened.
const EXAM_IN_PROGRESS = /(^|\/)(submit|autosave|save|violation|violation-photo|heartbeat|ping|progress)(\/|$)|\/\d+\/autosave/i;
app.use("/api/e-assessments", moduleGate("exams"), requireFeesCleared("exams", { except: EXAM_IN_PROGRESS }), eAssessmentRoutes); // already protects internally
app.use("/api/main-exams", moduleGate("exams"), mainExamsRoutes); // already protects internally (protect + requirePage("E-Assessments"))
app.use("/api/paper-marks", moduleGate("exams"), require("./routes/paperMarks")); // paper-and-pen main exams: teachers enter marks (protects internally: teachers + admins)
app.use("/api/combined-results", moduleGate("exams"), require("./routes/combinedResults"));
// LMS coursework share in an assessment (e.g. LMS 30% + paper 70%). Needs BOTH modules. Staff only (protects internally). Rules: utils/lmsExamShare.js
app.use("/api/lms-exam-share", moduleGate("exams"), moduleGate("lms"), require("./routes/lmsExamShare"));
// update 85: joint exams — the school's teachers set one main exam together (a paper per subject, marking schemes as separate documents). Staff only (protects internally).
app.use("/api/joint-exams", moduleGate("exams"), require("./routes/jointExams")()); // staff only (protects internally): every paper of one main exam combined, for the report pages
app.use("/api/lms-verify", require("./routes/lmsVerify")); // PUBLIC certificate check (L7.5a): the code is the credential; rate limited, uniform 404
app.use("/api/fees-verify", require("./routes/feesVerify")); // PUBLIC fee-receipt check (round 7): the printed code is the credential; rate limited, uniform valid:false
app.use("/api/doc-verify", require("./routes/docVerify")); // PUBLIC document check (update 16): report cards, transcripts, exam reports, certificates; rate limited, uniform valid:false
app.use("/api/documents", require("./routes/documents")); // update 17: server-drawn Savannah PDFs (report cards, class packs, any table/chart document) + issued-documents register (protects internally)
app.use("/api/fee-structure", require("./routes/feeStructurePublic")); // PUBLIC fee structure link sent to parents: the short code is the credential; published only, rate limited, uniform found:false
app.use("/api/lms-guardian", require("./routes/lmsGuardian")); // PUBLIC read-only guardian view (L9.5a): the secret in the link is the credential; rate limited, uniform 404
app.use("/api/lms-feed", require("./routes/lmsFeed")); // PUBLIC calendar subscription (L4.5b): the secret in the link is the credential; rate limited, uniform 404
app.use("/api/lms", requireFeesCleared("lms"), require("./routes/lms")); // LMS (L1.4): protects internally (protect -> requireModule('lms') -> requireLmsPermission)
require("./utils/lmsNotifications").register(); // LMS in-app notices (L4.4b): licence-gated per event, in-process
app.use("/api/tenant", require("./routes/tenantLicense")); // trial countdown (read-only; protects internally)
app.use("/api/billing", require("./routes/billing")()); // update 68: the school's own Subscription & payments (protects internally; always open, even when paused)
app.use("/api/finance", financeRoutes); // already protects internally (protect + financeOnly — strict, no admin bypass, see middleware/financeAuth.js)
app.use("/api/link-audit", require("./routes/linkAudit")); // public click/page-view beacon for the Finance link audit (best-effort, rate-limited)
app.use("/api/referrals", require("./routes/referrals")); // referral codes: public resolve + a school's own code/stats
app.use("/api/ai-marking-analytics", moduleGate("exams", { flag: "exams_ai" }), require("./routes/aiMarkingAnalytics")); // Phase 10, read-only; protects internally (protect + exact role check)
app.use("/api/wallet", moduleGate("exams"), walletRoutes); // already protects internally (protect + requirePage("Wallet"))
// Deliberately a distinct base path, not "/api/main-exams/student" — the
// admin router above has a catch-all "/:id" route that would otherwise
// swallow "/student" as if it were a numeric main-exam id before ever
// reaching this router.
app.use("/api/student/main-exams", moduleGate("exams"), requireFeesCleared("exams", { except: EXAM_IN_PROGRESS }), mainExamsStudentRoutes); // already protects internally (protect + authorize("student"))
// Offline exams (Safe Exam Browser, papers downloaded in the morning) + invigilator rooms.
// The fees lock applies to the student download routes only (/me/...), like online exams;
// uploads, invigilator laptops and staff routes are never blocked by it.
app.use("/api/offline-exams", moduleGate("exams", { flag: "exams_offline" }), requireFeesCleared("exams", { except: /^\/(sync|room|admin|invigilate|seb-config|ca\.crt|time)(\/|$)/ }), require("./routes/offlineExams"));
app.use("/api/local-sync", moduleGate("exams", { flag: "exams_offline" }), localSyncRoutes); // mounted separately so it can't collide with e-assessments' /:id catch-all; protects internally (JWT for admin routes, X-Sync-Token for device routes)
app.use("/api/fees", protect, moduleGate("fees"), feesRoutes);
// Student fees & payments (M-Pesa, Kenyan banks, cards), balances and fee locks.
// Student routes: protect + authorize("student"); admin routes: protect + requirePage("Fees").
app.use("/api/student-fees", moduleGate("fees"), require("./routes/studentFees")()); // M7: the fee LOCKS (feeLock.js) are separate and stay as they are
app.use("/api/search", protect, searchRoutes);
app.use("/api/notifications", protect, notificationsRoutes);
app.use("/api/app-devices", require("./routes/appDevices")); // update 31: phone / computer notifications for the apps (POST protects itself; feed + revoke use the device token)
app.use("/api/me/photo", protect, require("./routes/myPhoto")); // update 32: the signed-in person's own photo for the avatar in every portal (office accounts upload it here)
// Contributors marketplace (update 33): /public (no login), /studio (contributors), /shop (schools), /desk (Doravo Finance). Each part checks its own login.
app.use("/api/market", require("./routes/market")());
// Live Classes (update 35): /public (no login), /my + /classes (learners and students), /teach (teachers), /room (join), /school (office), /desk (Doravo Finance). Each part checks its own login.
app.use("/api/live", require("./routes/live")());
// Doravo Teacher Docs (update 40): /public (no login), /app (independent teachers, own login), /desk (Doravo Finance). Each part checks its own login.
app.use("/api/doc-shop", require("./routes/docShop")());
app.use("/api/signup", require("./routes/signup")()); // update 58: open a school online (public), feature requests (school admin), Finance > Online sign-up (desk)
app.use("/api/school-setup", require("./routes/schoolSetup")()); // update 58: a new school's first-sign-in setup (protect + admin inside)
// Festive themes (update 51): /public (no login, every page reads it), /desk (Doravo Finance).
app.use("/api/festive", require("./routes/festive")());
app.use("/api/schools-registry", require("./routes/schoolsRegistry")()); // update 52: Doravo Finance › Schools (central school list + login directory)
app.use("/api/broadcast-notifications", protect, requirePage("Notifications"), broadcastNotificationsRoutes);
// API-credential management (SMTP/Twilio) — a level above the
// "Notifications" broadcast page permission, so this is admin-only
// even for a sub_admin who was granted that page.
app.use("/api/notification-settings", protect, adminOnly, notificationSettingsRoutes);

// Student Council Voting System — router applies protect/role checks per-route internally
app.use("/api/student-council", moduleGate("council"), requireFeesCleared("council", { writesOnly: true }), studentCouncilRoutes);
// Round 10: graduation ceremonies (prospective graduates, requirements, gowns, tentative/final lists),
// ranks (admin-managed titles for teachers and students) and notes on exam analysis reports.
app.use("/api/graduation", require("./routes/graduation"));
app.use("/api/ranks", require("./routes/ranks"));
app.use("/api/report-notes", moduleGate("academics"), require("./routes/reportNotes")); // update 96: academics
// CBE core competencies and values (class teacher / office), CBET unit mark sheet (TVET), multi-exam progress reports.
app.use("/api/competencies", moduleGate("academics"), require("./routes/competencies")); // update 96: academics
app.use("/api/cbet-marks", moduleGate("academics"), require("./routes/cbetMarks")); // update 96: academics
// Update 27: professional documents (schemes of work, lesson plans, records of work) with HoD / Deputy approval. Core: no module gate.
app.use("/api/prof-docs", protect, moduleGate("academics"), featureGate("academics", "profdocs"), require("./routes/profDocs")); // update 96: academics / professional documents
app.use("/api/dashboard", require("./routes/dashboards")()); // update 34: Student / Teacher / Admin dashboard charts (protects internally)
app.use("/api/teacher", require("./routes/teacherMyStudents")()); // update 79: a teacher's own students + the subjects they teach them (protects internally)
app.use("/api/teaching", require("./routes/teaching")()); // update 80: who teaches what + one class teacher per class (Teachers page; protects internally)
{
  const progress = require("./controllers/progressReport.controller");
  app.get("/api/progress-reports", protect, requirePage("Reports"), progress.getProgress);
  app.get("/api/progress-reports/pdf", protect, requirePage("Reports"), progress.downloadProgressPdf);
  app.get("/api/progress-reports/excel", protect, requirePage("Reports"), progress.downloadProgressExcel);
}

// Student profile change-request queue — router applies protect/role
// checks per-route internally (student submit/check vs admin review).
app.use("/api/student/profile-change-requests", profileChangeRequestsRoutes);
app.use("/api/meta", protect, metaRoutes);

// Sweeps ScheduledNotifications once a minute for anything due and sends
// it out over its configured channels (in-app / email / SMS / WhatsApp).
// update 57: each background job visits only the schools that use it (utils/jobScope.js)
const jobScope = require("./utils/jobScope").startJobScope({ getPool, listTenantKeys });
startNotificationScheduler(getPool, jobScope.keysFor("notifications"), io, dispatchBroadcast);

// Sweeps exam_subject_sessions once a minute, auto-activating/ending Main
// Examination subjects on schedule (§7-§9) — same polling pattern as the
// notification scheduler above, just a second independent tick function
// rather than a second scheduling mechanism.
startExamScheduler(getPool, jobScope.keysFor("exams"), io);

// Automatic fee reminders (hourly check; sends only for schools that switched reminders on).
require("./services/studentFees/scheduler").startFeeReminderScheduler(getPool, jobScope.keysFor("feeReminders"), io);
// Automatic billing (update 68): renewal invoices, reminders and the staged lock. Every school is looked at once a day
// (a school Finance never gave a plan costs one small query). Turn it off on extra server instances with BILLING_WORKER=false.
require("./utils/billing/service").startBillingScheduler(getPool, listTenantKeys);
// Deletes check-in face photos after the retention period (default 7 days); attendance rows stay.
require("./services/attendanceCheckin/scheduler").startAttendancePhotoCleaner(getPool, listTenantKeys);
// Update 88: leave-out overstay notices: student 30 min before the return time, office at it, parent a day after.
require("./services/leaveOut/overstay").startLeaveOverstayScheduler(getPool, jobScope.keysFor("leaveOverstay"));
require("./services/welfare/dailySummary").startDailySummaryScheduler(getPool, jobScope.keysFor("dailySummary")); // update 90
// Offline exams: room copies no student upload claimed within 48 h become the submission.
const offlineExamKeys = jobScope.keysFor("offlineExams");
setInterval(() => {
  for (const tenantKey of offlineExamKeys()) {
    getPool(tenantKey).then((pool) => require("./routes/offlineExams").sweepRoomCopies(pool)).catch(() => {});
  }
}, 30 * 60 * 1000).unref();

// AI marking background worker — a no-op unless AI_MARKING_WORKER_ENABLED=true.
const { startAiMarkingWorker } = require("./services/aiMarkingWorker.runner");
const aiMarkingWorker = startAiMarkingWorker(getPool, jobScope.keysFor("aiMarking"));

/* People lists: never send secrets; a student reads only their own row (utils/peopleLists.js). */
const { stripSecrets, studentsSelfOnly, ownStudentIdForStudents, marksScopeForStudents, denyStudents } = require("./utils/peopleLists");

/* =========================================================
   CLASSES
========================================================= */
app.get("/api/student-classes", protect, denyStudents, async (req, res) => {
  try {
    const pool = req.pool;
    const result = await pool.request().query(`
      SELECT DISTINCT studentClass
      FROM Students
      WHERE studentClass IS NOT NULL
      ORDER BY studentClass
    `);
    res.json(result.recordset);
  } catch (err) {
    console.log("CLASSES ERROR:", err);
    res.status(500).json({ message: "Failed classes" });
  }
});

/* =========================================================
   STUDENTS
========================================================= */

app.get("/api/students", protect, studentsSelfOnly, cacheResponse({ ttl: 30, shared: true }), async (req, res) => {
  try {
    const pool = req.pool;
    const request = pool.request();

    let query = `
      SELECT * FROM Students
      WHERE status != 'graduated'
    `;

    // ================= CLASS FILTER (parameterized) =================
    if (req.query.classLevel && req.query.classLevel !== "ALL") {
      const classes = req.query.classLevel.split(",").map((c) => c.trim());
      const paramNames = classes.map((c, i) => {
        const p = `class${i}`;
        request.input(p, sql.NVarChar, c);
        return `@${p}`;
      });
      query += ` AND studentClass IN (${paramNames.join(",")})`;
    }

    // ================= STATUS FILTER (parameterized) =================
    if (req.query.status && req.query.status !== "ALL") {
      request.input("status", sql.NVarChar, req.query.status);
      query += ` AND status = @status`;
    }

    // ================= SEARCH FILTER (parameterized) =================
    if (req.query.search) {
      request.input("search", sql.NVarChar, `%${req.query.search}%`);
      query += ` AND (name LIKE @search OR admissionNo LIKE @search)`;
    }

    const result = await request.query(query);
    res.json(stripSecrets(result.recordset));
  } catch (err) {
    console.log("STUDENTS ERROR:", err);
    res.status(500).json({ message: "Failed students" });
  }
});

/* =========================================================
   STUDENTS WITH MEALS (previously missing — frontend called
   /api/students-with-meals but no backend route existed)
========================================================= */
// Staff only (was any logged-in user, incl. students). No live screen calls it today (only unused legacy pages).
app.get("/api/students-with-meals", protect, authorize("teacher", "sub_admin", "sub_admin_2"), async (req, res) => {
  try {
    const pool = req.pool;
    const result = await pool.request().query(`
      SELECT
        s.id, s.name, s.admissionNo, s.studentClass, s.gender, s.status,
        mc.id AS mealCardId, mc.card_number, mc.meals_per_day,
        mc.meals_remaining, mc.status AS mealCardStatus
      FROM Students s
      LEFT JOIN meal_cards mc ON mc.student_id = s.id
      WHERE s.status = 'active'
      ORDER BY s.name
    `);
    res.json(result.recordset || []);
  } catch (err) {
    console.log("STUDENTS WITH MEALS ERROR:", err);
    res.status(500).json([]);
  }
});

/* =========================================================
   SUBJECTS
========================================================= */
app.get("/api/subjects", protect, cacheResponse({ ttl: 60, shared: true }), async (req, res) => {
  try {
    const pool = req.pool;
    const request = pool.request();

    let query = `
      SELECT id, name
      FROM Subjects
      WHERE name IS NOT NULL
    `;

    if (req.query.search) {
      request.input("search", sql.NVarChar, `%${req.query.search}%`);
      query += ` AND name LIKE @search`;
    }

    query += ` ORDER BY name`;

    const result = await request.query(query);
    res.json(result.recordset || []);
  } catch (err) {
    console.log("SUBJECTS ERROR:", err);
    res.status(500).json({ message: "Failed subjects" });
  }
});

/* =========================================================
   RECORDS (admin only — this drives raw record editing)

   Generalized to work against ANY base table in the DB, not just
   Students/Teachers/Users. mssql can't parameterize identifiers
   (table/column names), so every identifier that ends up inside a
   query string is first checked against a live read of
   INFORMATION_SCHEMA — the client's string is only ever used to
   look up a real name, never interpolated directly.
========================================================= */

// Short aliases kept for backward compatibility with the original
// three record types (and with the separate bulk-import endpoint,
// which still expects these exact lowercase strings). Any other
// real table name can also be passed directly, matched case-
// insensitively against the live schema.
const RECORD_TABLE_ALIASES = { teachers: "Teachers", users: "Users", students: "Students" };

// Column NAME patterns that must never reach the client, or be
// written to, regardless of table.
const RECORD_SENSITIVE_COLUMN_PATTERN = /password|secret|token|apikey|api_key|sealed|private_?key|mfa/i;
// Round 8: the protected master account is hidden from the data manager list, but the write routes took any id.
// Every UPDATE/DELETE on Users now skips it, and nobody can flip the flag itself.
const notMasterSql = (table) => (String(table).toLowerCase() === "users" ? " AND ISNULL([isMaster], 0) = 0" : "");
const RECORD_LOCKED_COLUMNS = new Set(["ismaster"]);

// Tables the data manager will never expose, even to an admin —
// pure internal bookkeeping.
// tenant_license holds the trial period Doravo Finance sets — a school's own admins must not be able to edit it.
const RECORD_TABLE_BLOCKLIST = new Set(["sysdiagrams", "tenant_page_access", "lms_guardian_links", "lms_offline_packs", "lms_offline_pack_lessons", "lms_offline_actions", "lms_paths", "lms_path_items", "lms_path_learners", "lms_help_requests", "lms_office_hours", "tenant_license", "tenant_modules", "lms_user_permissions", "lms_audit_log", "lms_schema_migrations", "lms_settings", "lms_courses", "lms_course_staff", "lms_course_sections", "lms_course_events", "lms_course_enrolments", "lms_enrolment_history", "lms_course_templates", "lms_course_approvals", "lms_lessons", "lms_lesson_blocks", "lms_media_files", "lms_lesson_versions", "lms_lesson_progress", "lms_lesson_prerequisites", "lms_learning_outcomes", "lms_outcome_tags", "lms_announcements", "lms_calendar_feeds", "lms_assignments", "lms_submissions", "lms_submission_files", "lms_rubrics", "lms_rubric_criteria", "lms_rubric_levels", "lms_assignment_rubrics", "lms_submission_grades", "lms_submission_rubric_scores", "lms_assignment_releases", "lms_student_releases", "lms_extensions", "lms_questions", "lms_question_versions", "lms_quizzes", "lms_quiz_questions", "lms_quiz_rules", "lms_flashcard_ratings", "lms_grade_categories", "lms_grade_items", "lms_grades", "lms_grade_history", "lms_quiz_attempts", "lms_quiz_answers", "lms_certificates", "lms_badges", "lms_badge_awards", "lms_forums", "lms_threads", "lms_posts", "lms_post_reports", "lms_groups", "lms_group_members", "lms_peer_review_rounds", "lms_peer_reviews", "lms_peer_review_scores"]); // LMS grants/audit/settings are edited only through validated, audited /api/lms endpoints

// Bug hunt (update 37): more tables the data manager must never show or edit, for the same reason as tenant_license.
//  - Doravo billing: exam credits, AI-marking credits and prices, Doravo invoices/receipts and the SMS allowance
//    (an admin could otherwise give the school free credits or reset the monthly SMS count).
//  - Sign-in and device secrets: passkeys (a row added here would sign in as any account, even the master one),
//    the offline-exams certificate authority (sealed private key), computer and sync-device keys, app devices.
//  - Append-only audit trails and the issued-documents register (revocations go through /api/documents).
//  - Money received from parents: fee payments and M-Pesa payment intents change only through the audited fee pages.
for (const t of [
  "institution_wallets", "wallet_ledger", "credit_issuances", "institution_payments", "institution_exam_billing_settings",
  "student_exam_entitlements", "student_exam_payments", "ai_marking_wallets", "ai_marking_ledger", "ai_marking_pricing",
  "ai_marking_adjustments", "finance_invoices", "finance_receipts", "finance_audit_log", "sms_usage",
  "userpasskeys", "offline_exam_ca", "offline_computers", "e_assessment_sync_devices", "appdevices",
  "exam_audit_log", "fee_audit", "offline_write_log", "issued_documents", "fee_payments", "fee_payment_intents",
  // update 68: the school's Doravo subscription (an admin could otherwise move the due date and unlock the school)
  "billing_settings", "billing_invoices", "billing_payments", "billing_events",
]) RECORD_TABLE_BLOCKLIST.add(t);

const TEXT_COLUMN_TYPES = new Set(["char", "varchar", "nchar", "nvarchar", "text", "ntext"]);

// Schema reads are cached for a minute at a time — long enough to
// avoid hitting INFORMATION_SCHEMA on every request, short enough
// that a migration run while the server is up is picked up without
// a restart.
const SCHEMA_CACHE_TTL_MS = 60_000;
const recordTablesCache = new Map(); // pool -> { list, expires }
const recordColumnsCache = new Map(); // "pool|table" -> { columns, expires }
const primaryKeyCache = new Map(); // "pool|table" -> { pk, expires }
const identityColumnCache = new Map(); // "pool|table" -> { identity, expires }
// update 56: each school (and each mini school) has its own connection pool, so the cache key carries the pool.
// Before, "Users" columns read from one school were reused for every school for a minute.
const recordPoolIds = new WeakMap();
let recordPoolSeq = 0;
const recordCacheKey = (pool, table) => {
  if (!pool || typeof pool !== "object") return `0|${table}`;
  if (!recordPoolIds.has(pool)) recordPoolIds.set(pool, ++recordPoolSeq);
  return `${recordPoolIds.get(pool)}|${table}`;
};
/* update 56: a mini school lives in its own schema (mini_<key>) inside the parent's database, so a parent
   connection now sees the same table names twice. Every schema read is limited to the table the app's own SQL
   resolves to (dbo for a school, mini_<key> for a mini school). Before, a parent read every column twice, which made
   Password Reset fail with "Ambiguous column name 'id'". */
// The table the app's unqualified SQL actually uses: the name resolved the way SQL Server resolves "FROM Users"
// (the connection's default schema first, then dbo). Never another schema's table of the same name.
const OWN_TABLE = (schemaCol, nameCol) => `OBJECT_ID(QUOTENAME(${schemaCol}) + N'.' + QUOTENAME(${nameCol})) = OBJECT_ID(QUOTENAME(${nameCol}))`;

async function getAllTableNames(pool) {
  const cached = recordTablesCache.get(pool);
  if (cached && Date.now() < cached.expires) return cached.list;

  const result = await pool.request().query(`
    SELECT TABLE_NAME
    FROM INFORMATION_SCHEMA.TABLES
    WHERE TABLE_TYPE = 'BASE TABLE' AND ${OWN_TABLE("TABLE_SCHEMA", "TABLE_NAME")}
    ORDER BY TABLE_NAME
  `);

  const list = result.recordset
    .map((r) => r.TABLE_NAME)
    .filter((n) => !RECORD_TABLE_BLOCKLIST.has(n.toLowerCase()) && !/^(live_|mkt_)/i.test(n) && !/^ds_/i.test(n)); // marketplace + live classes + Teacher Docs (ds_): own audited APIs only (password hashes, money)

  recordTablesCache.set(pool, { list, expires: Date.now() + SCHEMA_CACHE_TTL_MS });
  return list;
}

// Resolves whatever the client sent ("students", "Students", or any
// other real table name) to the table's exact, canonical name as it
// exists in the live schema — or null if nothing matches. This is
// the only place a client-supplied table "name" is allowed to turn
// into something usable in a query.
async function resolveTableName(pool, requested) {
  if (!requested) return null;
  const alias = RECORD_TABLE_ALIASES[String(requested).toLowerCase()];
  if (alias) return alias;

  const tables = await getAllTableNames(pool);
  return tables.find((t) => t.toLowerCase() === String(requested).toLowerCase()) || null;
}

// Per-table column list + type, discovered from the DB schema itself
// (via INFORMATION_SCHEMA.COLUMNS) rather than hand-maintained, so a
// column added to any table later shows up automatically. `table`
// here is always an already-resolved, real table name.
async function getRecordColumnInfo(pool, table) {
  const key = recordCacheKey(pool, table);
  const cached = recordColumnsCache.get(key);
  if (cached && Date.now() < cached.expires) return cached.columns;

  const result = await pool
    .request()
    .input("table", sql.NVarChar, table)
    .query(`
      SELECT COLUMN_NAME, DATA_TYPE
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_NAME = @table AND ${OWN_TABLE("TABLE_SCHEMA", "TABLE_NAME")}
      ORDER BY ORDINAL_POSITION
    `);

  const columns = result.recordset.map((r) => ({ name: r.COLUMN_NAME, type: r.DATA_TYPE }));
  recordColumnsCache.set(key, { columns, expires: Date.now() + SCHEMA_CACHE_TTL_MS });
  return columns;
}

// Column names safe to send to the client / accept edits on for this
// table (sensitive columns like password hashes are stripped either
// way).
async function getRecordColumns(pool, table) {
  const info = await getRecordColumnInfo(pool, table);
  return info.filter((c) => !RECORD_SENSITIVE_COLUMN_PATTERN.test(c.name)).map((c) => c.name);
}

// Discovers the table's single-column primary key so row-level
// update/delete works generically. Falls back to "id" (the
// convention every table in this app already follows) when a table
// has no primary key constraint or a composite one.
async function getPrimaryKeyColumn(pool, table) {
  const key = recordCacheKey(pool, table);
  const cached = primaryKeyCache.get(key);
  if (cached && Date.now() < cached.expires) return cached.pk;

  const result = await pool
    .request()
    .input("table", sql.NVarChar, table)
    .query(`
      SELECT KU.COLUMN_NAME
      FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS AS TC
      JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE AS KU
        ON TC.CONSTRAINT_NAME = KU.CONSTRAINT_NAME
        AND TC.TABLE_NAME = KU.TABLE_NAME
        AND TC.TABLE_SCHEMA = KU.TABLE_SCHEMA AND TC.CONSTRAINT_SCHEMA = KU.CONSTRAINT_SCHEMA
      WHERE TC.CONSTRAINT_TYPE = 'PRIMARY KEY' AND TC.TABLE_NAME = @table AND ${OWN_TABLE("TC.TABLE_SCHEMA", "TC.TABLE_NAME")}
      ORDER BY KU.ORDINAL_POSITION
    `);

  const pk = result.recordset.length === 1 ? result.recordset[0].COLUMN_NAME : "id";
  primaryKeyCache.set(key, { pk, expires: Date.now() + SCHEMA_CACHE_TTL_MS });
  return pk;
}

// Discovers whether the table has an IDENTITY (auto-increment) column,
// so the "add record" form knows to leave that column out of the
// INSERT (and out of the form itself) rather than letting the client
// supply a value SQL Server will reject.
async function getIdentityColumn(pool, table) {
  const key = recordCacheKey(pool, table);
  const cached = identityColumnCache.get(key);
  if (cached && Date.now() < cached.expires) return cached.identity;

  const result = await pool
    .request()
    .input("table", sql.NVarChar, table)
    .query(`
      SELECT c.name AS COLUMN_NAME
      FROM sys.identity_columns c
      JOIN sys.tables t ON c.object_id = t.object_id
      WHERE t.name = @table AND t.object_id = OBJECT_ID(QUOTENAME(t.name))
    `);

  const identity = result.recordset.length ? result.recordset[0].COLUMN_NAME : null;
  identityColumnCache.set(key, { identity, expires: Date.now() + SCHEMA_CACHE_TTL_MS });
  return identity;
}

/* -------- list every table the Data Manager can open -------- */
app.get("/api/records/tables", protect, adminOnly, cacheResponse({ ttl: 60, shared: true }), async (req, res) => {
  try {
    const pool = req.pool;
    const tables = await getAllTableNames(pool);
    res.json({ tables });
  } catch (err) {
    console.log("RECORD TABLES ERROR:", err);
    res.status(500).json({ message: "Failed to list tables" });
  }
});

/* -------- read rows from any table, with optional search -------- */
app.get("/api/records", protect, adminOnly, cacheResponse({ ttl: 20, shared: true }), async (req, res) => {
  try {
    const pool = req.pool;
    const requestedTable = req.query.type || req.query.table;
    const table = await resolveTableName(pool, requestedTable);
    if (!table) {
      return res.status(400).json({ message: `Unknown table "${requestedTable || ""}"` });
    }

    const columns = await getRecordColumns(pool, table);
    if (!columns.length) {
      return res.status(500).json({ message: `No columns found for ${table}` });
    }

    const pk = await getPrimaryKeyColumn(pool, table);
    const orderCol = columns.includes(pk) ? pk : columns[0];

    const dbRequest = pool.request();
    let query = `SELECT ${columns.map((c) => `[${c}]`).join(", ")} FROM [${table}]`;
    // the protected master admin account is never shown to tenant admins
    const hideMaster = table === "Users" && columns.includes("isMaster");

    const search = (req.query.search || req.query.q || "").trim();
    if (search) {
      const columnInfo = await getRecordColumnInfo(pool, table);
      const textCols = columnInfo.filter(
        (c) => !RECORD_SENSITIVE_COLUMN_PATTERN.test(c.name) && TEXT_COLUMN_TYPES.has(c.type.toLowerCase())
      );
      if (textCols.length) {
        dbRequest.input("search", sql.NVarChar, `%${search}%`);
        query += ` WHERE (` + textCols.map((c) => `[${c.name}] LIKE @search`).join(" OR ") + `)`;
      }
    }
    if (hideMaster) query += query.includes(" WHERE ") ? ` AND ISNULL([isMaster], 0) = 0` : ` WHERE ISNULL([isMaster], 0) = 0`;

    query += ` ORDER BY [${orderCol}]`;

    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 500, 1), 2000);
    query += ` OFFSET ${(page - 1) * limit} ROWS FETCH NEXT ${limit} ROWS ONLY`;

    const result = await dbRequest.query(query);
    const identityColumn = await getIdentityColumn(pool, table);
    res.json({ records: result.recordset, table, columns, primaryKey: pk, identityColumn });
  } catch (err) {
    console.log("RECORDS ERROR:", err);
    res.status(500).json({ message: "Records failed" });
  }
});

/* =========================================================
   CREATE RECORD (admin only)
   Generic insert for any table the Data Manager can see — mirrors
   /api/update-records but builds an INSERT instead of an UPDATE.
   The table's IDENTITY column (if any) is always left out of the
   statement so SQL Server assigns it; every other writable column
   the client actually sent is included, so a partially-filled form
   still works (unsent columns fall back to the column's own default
   / NULL).
========================================================= */
app.post("/api/records/create", protect, adminOnly, async (req, res) => {
  try {
    const pool = req.pool;
    const requestedTable = req.body.type || req.body.table;
    const table = await resolveTableName(pool, requestedTable);
    if (!table) {
      return res.status(400).json({ message: `Unknown table "${requestedTable || ""}"` });
    }

    const data = req.body.data && typeof req.body.data === "object" ? req.body.data : {};

    const identityColumn = await getIdentityColumn(pool, table);
    const columnInfo = await getRecordColumnInfo(pool, table);
    const writableColumns = new Set(
      columnInfo
        .filter((c) => !RECORD_SENSITIVE_COLUMN_PATTERN.test(c.name) && c.name !== identityColumn && !RECORD_LOCKED_COLUMNS.has(c.name.toLowerCase()))
        .map((c) => c.name)
    );

    const insertCols = Object.keys(data).filter(
      (k) => writableColumns.has(k) && data[k] !== "" && data[k] !== undefined
    );

    if (!insertCols.length) {
      return res.status(400).json({ message: "No fields to insert" });
    }

    const dbRequest = pool.request();
    insertCols.forEach((col, i) => dbRequest.input(`c${i}`, data[col]));

    const colList = insertCols.map((c) => `[${c}]`).join(", ");
    const valList = insertCols.map((c, i) => `@c${i}`).join(", ");

    const result = await dbRequest.query(`
      INSERT INTO [${table}] (${colList})
      OUTPUT INSERTED.*
      VALUES (${valList})
    `);

    res.json({ message: "Record created successfully", record: result.recordset?.[0] || null });
  } catch (err) {
    console.log("CREATE RECORD ERROR:", err);
    res.status(500).json({ message: err.message || "Create failed" });
  }
});

/* =========================================================
   UPDATE RECORDS (admin only)
   Builds the SET clause dynamically from whatever columns are
   present on each submitted row AND actually exist (and are
   writable) on the resolved table — so it works for any table's
   shape without a hand-maintained per-table field list. Only
   columns the client actually sent are touched; anything the row
   doesn't mention is left alone in the DB.
========================================================= */
app.post("/api/update-records", protect, adminOnly, async (req, res) => {
  try {
    const pool = req.pool;
    const requestedTable = req.body.type || req.body.table;
    const table = await resolveTableName(pool, requestedTable);
    if (!table) {
      return res.status(400).json({ message: `Unknown table "${requestedTable || ""}"` });
    }

    const { data } = req.body;
    if (!Array.isArray(data)) {
      return res.status(400).json({ message: "data must be an array" });
    }

    const pk = await getPrimaryKeyColumn(pool, table);
    const columnInfo = await getRecordColumnInfo(pool, table);
    const writableColumns = new Set(
      columnInfo
        .filter((c) => !RECORD_SENSITIVE_COLUMN_PATTERN.test(c.name) && c.name !== pk && !RECORD_LOCKED_COLUMNS.has(c.name.toLowerCase()))
        .map((c) => c.name)
    );

    let updated = 0;
    for (const row of data) {
      const pkValue = row[pk];
      if (pkValue === undefined || pkValue === null || pkValue === "") continue;

      const setCols = Object.keys(row).filter((k) => writableColumns.has(k));
      if (!setCols.length) continue;

      const dbRequest = pool.request();
      dbRequest.input("pkValue", pkValue);
      setCols.forEach((col, i) => dbRequest.input(`c${i}`, row[col]));

      const setClause = setCols.map((col, i) => `[${col}] = @c${i}`).join(", ");
      await dbRequest.query(`UPDATE [${table}] SET ${setClause} WHERE [${pk}] = @pkValue${notMasterSql(table)}`);
      updated++;
    }

    res.json({ message: `Updated ${updated} record${updated === 1 ? "" : "s"} successfully` });
  } catch (err) {
    console.log("UPDATE ERROR:", err);
    res.status(500).json({ message: err.message });
  }
});

/* =========================================================
   DELETE RECORDS (admin only)
========================================================= */
app.post("/api/update-records/delete", protect, adminOnly, async (req, res) => {
  try {
    const pool = req.pool;
    const requestedTable = req.body.type || req.body.table;
    const table = await resolveTableName(pool, requestedTable);
    if (!table) {
      return res.status(400).json({ message: `Unknown table "${requestedTable || ""}"` });
    }

    const { id } = req.body;
    if (id === undefined || id === null || id === "") {
      return res.status(400).json({ message: "Invalid id" });
    }

    if (table.toLowerCase() === "users" && req.user?.id != null && String(id) === String(req.user.id)) {
      return res.status(400).json({ message: "You can't delete your own account." });
    }

    const pk = await getPrimaryKeyColumn(pool, table);
    await pool.request().input("id", id).query(`DELETE FROM [${table}] WHERE [${pk}] = @id${notMasterSql(table)}`);
    res.json({ message: "Deleted" });
  } catch (err) {
    console.log("DELETE ERROR:", err);
    res.status(500).json({ message: "Delete failed" });
  }
});

/* =========================================================
   BULK DELETE RECORDS (admin only)
   Deletes many rows of one table by primary key in a single
   transaction: either every selected row is deleted or, if any
   delete fails (e.g. a foreign key still points at one of the
   rows), none are. Ids are sent in chunks so we never exceed
   SQL Server's 2100-parameter limit.
========================================================= */
app.post("/api/update-records/bulk-delete", protect, adminOnly, async (req, res) => {
  let transaction = null;
  try {
    const pool = req.pool;
    const requestedTable = req.body.type || req.body.table;
    const table = await resolveTableName(pool, requestedTable);
    if (!table) {
      return res.status(400).json({ message: `Unknown table "${requestedTable || ""}"` });
    }

    let ids = Array.isArray(req.body.ids) ? req.body.ids : [];
    ids = [...new Set(ids.filter((v) => v !== undefined && v !== null && v !== "").map((v) => String(v)))];
    if (!ids.length) return res.status(400).json({ message: "No records selected" });
    if (ids.length > 5000) {
      return res.status(400).json({ message: "Too many records at once (max 5000). Select fewer rows." });
    }

    // Never let an admin delete the account they're logged in with.
    if (table.toLowerCase() === "users" && req.user?.id != null && ids.includes(String(req.user.id))) {
      return res.status(400).json({ message: "You can't delete your own account. Unselect it and try again." });
    }

    const pk = await getPrimaryKeyColumn(pool, table);

    transaction = pool.transaction();
    await transaction.begin();
    let deleted = 0;
    const CHUNK = 1000;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      const dbRequest = transaction.request();
      chunk.forEach((v, j) => dbRequest.input(`id${j}`, v));
      const result = await dbRequest.query(
        `DELETE FROM [${table}] WHERE [${pk}] IN (${chunk.map((_, j) => `@id${j}`).join(", ")})${notMasterSql(table)}`
      );
      deleted += (result.rowsAffected || []).reduce((a, b) => a + b, 0);
    }
    await transaction.commit();

    res.json({ message: `Deleted ${deleted} record${deleted === 1 ? "" : "s"}`, deleted });
  } catch (err) {
    console.log("BULK DELETE ERROR:", err);
    if (transaction) { try { await transaction.rollback(); } catch { /* already rolled back */ } }
    const fk = /REFERENCE constraint|FOREIGN KEY/i.test(err.message || "");
    res.status(fk ? 409 : 500).json({
      message: fk
        ? "Nothing was deleted: some of the selected records are still used by other data (e.g. linked results or submissions). Remove or reassign that data first."
        : "Bulk delete failed — nothing was deleted.",
    });
  }
});

/* =========================================================
   STATS
========================================================= */
app.get("/api/stats", protect, denyStudents, cacheResponse({ ttl: 30, shared: true }), async (req, res) => {
  try {
    const pool = req.pool;

    const students = await pool.request().query(`SELECT COUNT(*) c FROM Students`);
    const teachers = await pool.request().query(`SELECT COUNT(*) c FROM Teachers`);
    const users = await pool.request().query(`SELECT COUNT(*) c FROM Users WHERE ISNULL(isMaster, 0) = 0`);
    const active = await pool.request().query(`SELECT COUNT(*) c FROM Students WHERE status='active'`);
    const grads = await pool.request().query(`SELECT COUNT(*) c FROM Graduations`);
    // update 34: "Accounts by role" was always empty — count the office accounts by role (plus teachers and students)
    let roles = [];
    try {
      const r = await pool.request().query(`SELECT LOWER(ISNULL(role, 'user')) AS role, COUNT(*) AS c FROM Users WHERE ISNULL(isMaster, 0) = 0 GROUP BY LOWER(ISNULL(role, 'user'))`);
      roles = (r.recordset || []).map((x) => ({ role: x.role, count: Number(x.c) || 0 }));
      roles.push({ role: "teacher", count: Number(teachers.recordset[0].c) || 0 }, { role: "student", count: Number(students.recordset[0].c) || 0 });
      roles = roles.filter((x) => x.count > 0).sort((a, b) => b.count - a.count);
    } catch { roles = []; }

    res.json({
      students: students.recordset[0].c,
      teachers: teachers.recordset[0].c,
      users: users.recordset[0].c,
      activeStudents: active.recordset[0].c,
      graduates: grads.recordset[0].c,
      roles,
    });
  } catch (err) {
    console.log("STATS ERROR:", err);
    res.status(500).json({ message: "Stats failed" });
  }
});

/* =========================================================
   GRADUATIONS
========================================================= */
app.get("/api/graduations", protect, denyStudents, cacheResponse({ ttl: 30, shared: true }), async (req, res) => {
  try {
    const pool = req.pool;
    const result = await pool.request().query(`SELECT * FROM Graduations ORDER BY graduationYear DESC`);
    res.json({ data: result.recordset });
  } catch (err) {
    console.log("GRADUATIONS ERROR:", err);
    res.status(500).json({ message: "Graduations failed" });
  }
});

/* =========================================================
   PROMOTE YEARS (admin only, destructive-ish bulk op)
========================================================= */
app.post("/api/promote-years", protect, adminOnly, async (req, res) => {
  // Logic + rationale in utils/promoteYear.js (moves Year 1/2 up AND graduates Year 3, in one transaction).
  try {
    const r = await require("./utils/promoteYear").promoteYear(req.pool, sql);
    res.json({
      message: `Promotion complete: ${r.promoted} student${r.promoted === 1 ? "" : "s"} moved up a year, ${r.graduated} graduated (final year: Year ${r.finalYear}).`,
      promoted: r.promoted,
      graduated: r.graduated,
      finalYear: r.finalYear,
    });
  } catch (err) {
    if (err && err.code === "TOO_SOON") {
      // D17: a second click within 6 months would move everyone up twice.
      const fmt = (d) => new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
      return res.status(409).json({
        message: `Students were already promoted on ${fmt(err.lastPromotedAt)}. The next promotion is possible from ${fmt(err.nextAllowedAt)}. Nothing was changed.`,
        lastPromotedAt: err.lastPromotedAt,
        nextAllowedAt: err.nextAllowedAt,
      });
    }
    console.log("PROMOTE YEARS ERROR:", err);
    res.status(500).json({ message: "Promotion failed. Nothing was changed." });
  }
});

/* =========================================================
   UPLOAD (admin only — bulk-inserts accounts with default password)
========================================================= */
app.use("/api/upload/preview", protect, adminOnly, require("./routes/users")); // L11.6 dry run, no DB
app.post("/api/upload", protect, adminOnly, upload.single("file"), async (req, res) => {
  try {
    const pool = req.pool;
    const type = req.body.type;

    if (!req.file) {
      return res.status(400).json({ message: "No file uploaded" });
    }

    let rows;
    try {
      rows = require("./utils/safeSpreadsheet").firstSheetRows(req.file.buffer);
    } catch (e) {
      return res.status(e.status || 400).json({ code: e.code || "BAD_FILE", message: e.message });
    }

    if (type === "students") {
      for (const row of rows) {
        const name = (row.name || "").toString().trim();
        const admissionNo = (row.admissionNo || "").toString().trim();
        if (!name || !admissionNo) continue;

        const studentClass = (row.studentClass || row.class || "A").toString().toUpperCase();
        const gender = (row.gender || "Unknown").toString();
        const status = (row.status || "active").toString().toLowerCase();
        const yearOfStudy = parseInt(row.yearOfStudy) || 1;
        const username = admissionNo;
        const password = await bcrypt.hash("1234", 10);

        await pool
          .request()
          .input("name", sql.NVarChar, name)
          .input("admissionNo", sql.NVarChar, admissionNo)
          .input("studentClass", sql.NVarChar, studentClass)
          .input("gender", sql.NVarChar, gender)
          .input("status", sql.NVarChar, status)
          .input("yearOfStudy", sql.Int, yearOfStudy)
          .input("username", sql.NVarChar, username)
          .input("password", sql.NVarChar, password)
          .input("role", sql.NVarChar, "student")
          .input("assessmentNumber", sql.NVarChar, row.assessmentNumber || null)
          .input("Phone", sql.NVarChar, (row.phone || "").toString().trim())
          .query(`
            INSERT INTO Students
            (name, admissionNo, studentClass, gender, status, yearOfStudy, username, password, role, Phone, mustChangePassword)
            VALUES
            (@name, @admissionNo, @studentClass, @gender, @status, @yearOfStudy, @username, @password, @role, @Phone, 1)
          `);
      }
    }

    if (type === "teachers") {
      for (const row of rows) {
        const name = (row.name || "").toString().trim();
        const staffId = (row.staffId || "").toString().trim();
        const subject = (row.subject || "General").toString();
        const phone = (row.phone || "").toString().trim();
        const email = row.email || null;
        if (!name || !staffId) continue;

        const cleanPhone = phone.startsWith("07") ? "+254" + phone.substring(1) : phone;
        const username = staffId;
        const password = await bcrypt.hash("1234", 10);

        await pool
          .request()
          .input("name", sql.NVarChar, name)
          .input("staffId", sql.NVarChar, staffId)
          .input("subject", sql.NVarChar, subject)
          .input("phone", sql.NVarChar, cleanPhone)
          .input("email", sql.NVarChar, email)
          .input("username", sql.NVarChar, username)
          .input("password", sql.NVarChar, password)
          .input("role", sql.NVarChar, "teacher")
          .query(`
            INSERT INTO Teachers (name, staffId, subject, phone, email, username, password, role, mustChangePassword)
            VALUES (@name, @staffId, @subject, @phone, @email, @username, @password, @role, 1)
          `);
      }
    }

    if (type === "users") {
      for (const row of rows) {
        const hashedPassword = await bcrypt.hash(row.password || "1234", 10);
        await pool
          .request()
          .input("username", sql.NVarChar, row.username || "")
          .input("role", sql.NVarChar, row.role || "user")
          .input("email", sql.NVarChar, row.email || "")
          .input("password", sql.NVarChar, hashedPassword)
          .query(`
            INSERT INTO Users (username, role, email, password, mustChangePassword)
            VALUES (@username, @role, @email, @password, 1)
          `);
      }
    }

    res.json({ message: "Upload successful", type, inserted: rows.length });
  } catch (err) {
    console.log("UPLOAD ERROR:", err);
    res.status(500).json({ message: "Upload failed", error: err.message });
  }
});

/* =========================================================
   MARKS
========================================================= */
// Numbers only: otherwise "/api/marks/filter" and "/api/marks/report" (defined further down) land here as assessment "filter"/"report" and always answer [].
app.get("/api/marks/:assessmentId(\\d+)", protect, marksScopeForStudents, async (req, res) => {
  try {
    const pool = req.pool;
    const assessmentId = toInt(req.params.assessmentId);
    const subjectId = toInt(req.query.subjectId);
    if (!assessmentId) return res.json([]);

    let query = `
      SELECT studentId, subjectId, score, percentage, grade
      FROM Marks
      WHERE assessmentId = @assessmentId
    `;
    const request = pool.request().input("assessmentId", sql.Int, assessmentId);

    if (subjectId) {
      query += ` AND subjectId = @subjectId`;
      request.input("subjectId", sql.Int, subjectId);
    }
    if (req.marksOnlyStudentId) {
      query += ` AND studentId = @onlyStudentId`;
      request.input("onlyStudentId", sql.Int, req.marksOnlyStudentId);
    }

    const result = await request.query(query);
    res.json(result.recordset || []);
  } catch (err) {
    console.log("MARKS FETCH ERROR:", err);
    res.status(500).json([]);
  }
});

/* What the report card may show right now: { mode: none|assessment|exam, id, name, subjects[] } */
app.get("/api/report-card-source", protect, ownStudentIdForStudents, async (req, res) => {
  try {
    // + the admin's "Report Form Subjects" list (which subjects show, which are optional)
    const src = await applyReportFormSubjects(req.pool, await getReportCardSource(req.pool));
    // ?studentId= : is this student registered for the picked exam? (a registered student with no marks still gets a report card: AB / ABSENT / CRNM)
    if (req.query.studentId) src.registered = await require("./utils/reportCardSource").isStudentRegistered(req.pool, src, req.query.studentId);
    res.json(src);
  } catch (err) {
    console.log("REPORT CARD SOURCE ERROR:", err.message);
    res.status(500).json({ mode: "none", id: null, name: null, subjects: [] });
  }
});

/* The learner's competency + values ratings and CBET unit marks for the report card (students: their own only). */
app.get("/api/student/competencies", protect, ownStudentIdForStudents, requireFeesCleared("results"), require("./routes/competencies").studentCompetencies);
app.get("/api/student/cbet-units", protect, ownStudentIdForStudents, requireFeesCleared("results"), require("./routes/cbetMarks").studentCbetUnits);

app.get("/api/student/marks", protect, ownStudentIdForStudents, requireFeesCleared("results"), async (req, res) => {
  try {
    const pool = req.pool;
    const studentId = toInt(req.query.studentId);
    if (!studentId) return res.status(400).json({ message: "studentId required" });

    // The REPORT CARD asks with ?reportCard=1 and may only see what the admin
    // picked under E-Assessments → "Report card marks": nothing (blank), one
    // e-assessment, or one main examination. Everything else (dashboard,
    // results page) keeps getting every mark as before.
    if (String(req.query.reportCard) === "1") {
      const source = await getReportCardSource(pool);
      if (source.mode === "none") return res.json([]);
      const scope = source.mode === "assessment"
        ? "a.sourceRefId = @sourceId"
        : `a.sourceRefId IN (SELECT ess.e_assessment_id FROM exam_subject_sessions ess
                              WHERE ess.main_examination_id = @sourceId AND ess.e_assessment_id IS NOT NULL)`;
      const scoped = await pool.request()
        .input("studentId", sql.Int, studentId)
        .input("sourceId", sql.Int, source.id)
        .input("examName", sql.NVarChar, source.name)
        .query(`
          SELECT m.studentId, m.subjectId, s.name AS subjectName, s.code AS subjectCode,
                 m.assessmentId, m.score, m.percentage, m.grade, m.createdAt, @examName AS examName, a.totalMarks
          FROM Marks m
          JOIN Subjects s ON s.id = m.subjectId
          JOIN Assessments a ON a.id = m.assessmentId AND a.sourceSystem = 'e_assessment' AND ${scope}
          WHERE m.studentId = @studentId
          ORDER BY m.createdAt DESC
        `);
      return res.json(scoped.recordset);
    }

    /* update 77: every mark with the exam it belongs to, oldest first, so the student's Marks page can show one
       exam at a time (an e-assessment paper inside a main examination is listed under that main examination)
       and the trend across exams. The old 4 fields are unchanged. */
    let result;
    try {
      result = await pool.request().input("studentId", sql.Int, studentId).query(`
        SELECT s.name AS subjectName, m.score, m.percentage, m.grade,
               m.subjectId, s.code AS subjectCode, m.assessmentId, m.createdAt,
               a.name AS assessmentName, a.term, a.year, a.totalMarks,
               me.id AS mainExamId, me.name AS mainExamName
        FROM Marks m
        JOIN Subjects s ON s.id = m.subjectId
        LEFT JOIN Assessments a ON a.id = m.assessmentId
        OUTER APPLY (SELECT TOP 1 mx.id, mx.name FROM exam_subject_sessions ess
                     JOIN main_examinations mx ON mx.id = ess.main_examination_id
                     WHERE a.sourceSystem = 'e_assessment' AND ess.e_assessment_id = a.sourceRefId) me
        WHERE m.studentId = @studentId
        ORDER BY m.createdAt ASC, m.id ASC
      `);
    } catch (e) {
      console.log("STUDENT MARKS (exam details) fell back:", e.message);
      result = await pool.request().input("studentId", sql.Int, studentId).query(`
        SELECT s.name AS subjectName, m.score, m.percentage, m.grade, m.subjectId, s.code AS subjectCode, m.assessmentId, m.createdAt
        FROM Marks m
        JOIN Subjects s ON s.id = m.subjectId
        WHERE m.studentId = @studentId
        ORDER BY m.createdAt ASC
      `);
    }

    res.json(result.recordset);
  } catch (err) {
    console.log("STUDENT MARKS ERROR:", err);
    res.status(500).json([]);
  }
});

/* =========================================================
   STUDENT REPORT-CARD POSITIONS
   Calculates rankings from marks belonging to ALL students in the
   currently selected report-card source. The student marks endpoint
   above intentionally returns only one student's marks, so it must
   not be used to rank the rest of the cohort.
   Ties share the same competition rank (1, 1, 3).
========================================================= */
app.get("/api/student/positions", protect, ownStudentIdForStudents, requireFeesCleared("results"), async (req, res) => {
  try {
    const studentId = toInt(req.query.studentId);
    if (!studentId) {
      return res.status(400).json({ success: false, message: "studentId required" });
    }
    // update 17: the ranking lives in utils/reportCardTruth.js so the server-drawn report card PDF uses the same numbers
    const p = await require("./utils/reportCardTruth").positionsFor(req.pool, studentId);
    return res.json({ success: true, ...p });
  } catch (err) {
    console.error("STUDENT REPORT-CARD POSITIONS ERROR:", err);
    return res.status(500).json({
      success: false,
      message: "Could not calculate student positions",
    });
  }
});

/* =========================================================
   STUDENT PROFILE — CLASS LIST
   The classes a student can pick from on the "complete your profile"
   screen. Lives under /api/student/profile on purpose: authMiddleware
   lets a profile-incomplete student through ONLY on that path, so the
   general /api/e-assessments/classes route would 403 them straight
   back to /complete-profile in a loop. Reads the real Classes table.
========================================================= */
app.get("/api/student/profile/classes", protect, async (req, res) => {
  try {
    const result = await req.pool
      .request()
      .query(`SELECT id, name FROM Classes ORDER BY name ASC`);
    res.json(
      result.recordset.map((c) => ({
        id: c.id,
        name: c.name,
        class_id: c.id,
        class_name: c.name,
      }))
    );
  } catch (err) {
    console.log("STUDENT PROFILE CLASSES ERROR:", err);
    res.status(500).json([]);
  }
});

app.get("/api/student/profile", protect, ownStudentIdForStudents, async (req, res) => {
  try {
    const pool = req.pool;
    // A logged-in student's own id from their token is the normal case;
    // ?studentId= stays supported for an admin/teacher looking someone up.
    const studentId = toInt(req.query.studentId) || req.user.id;

    const result = await pool
      .request()
      .input("studentId", sql.Int, studentId)
      .query(`
        SELECT id, name, admissionNo, studentClass, gender, yearOfStudy, status,
               email, phone, assessmentNumber, photoUrl, profileCompleted
        FROM Students
        WHERE id = @studentId
      `);

    res.json(result.recordset[0] || {});
  } catch (err) {
    console.log("STUDENT PROFILE ERROR:", err);
    res.status(500).json({});
  }
});

/* =========================================================
   STUDENT PROFILE — SELF-SERVICE UPDATE (FIRST TIME ONLY)
   A student can fill in every column on their own Students row
   EXCEPT name and admissionNo (those stay staff-managed, set at
   registration) — but only the very first time, right after their
   forced password change. Always acts on the logged-in student's
   own id from the token — never a studentId in the body — so one
   student can never edit another's record through this endpoint.

   Any save AFTER the first one is rejected here (409) and must go
   through POST /api/student/profile-change-requests instead, which
   queues it for admin approval rather than applying it directly —
   see routes/profileChangeRequests.js.

   This first save is also what flips profileCompleted to 1, which
   clears the "complete your profile" step enforced right after a
   student's first password change (see authMiddleware.js) — and
   from that point on is exactly the flag that routes every future
   save into the approval queue above.
========================================================= */
app.put("/api/student/profile", protect, studentStrict, async (req, res) => {
  try {
    const pool = req.pool;
    const studentId = req.user.id;

    const existing = await pool
      .request()
      .input("id", sql.Int, studentId)
      .query(`SELECT profileCompleted FROM Students WHERE id = @id`);

    if (existing.recordset[0]?.profileCompleted) {
      return res.status(409).json({
        code: "PROFILE_ALREADY_COMPLETED",
        message:
          "Your profile is already set up. Further changes need admin approval — submit a change request instead.",
      });
    }

    let { studentClass, gender, email, phone, assessmentNumber } = req.body;

    studentClass = (studentClass || "").toString().trim();
    gender = (gender || "").toString().trim();
    email = (email || "").toString().trim();
    phone = (phone || "").toString().trim();
    assessmentNumber = (assessmentNumber || "").toString().trim();

    if (!studentClass || !gender || !email || !phone || !assessmentNumber) {
      return res.status(400).json({
        message: "Class, gender, email, phone, and assessment number are required",
      });
    }

    // Class and gender are pick-lists on the form, so enforce that here
    // too — a hand-crafted request can't save a free-typed value.
    if (!["Male", "Female"].includes(gender)) {
      return res.status(400).json({ message: "Please select a valid gender" });
    }

    const classRows = await pool.request().query(`SELECT name FROM Classes`);
    if (
      classRows.recordset.length > 0 &&
      !classRows.recordset.some((c) => c.name === studentClass)
    ) {
      return res.status(400).json({
        message: "Please select a class from the list",
      });
    }

    // Same "0xxxxxxxxx" -> "+254xxxxxxxxx" normalization used
    // everywhere else students'/teachers' phone numbers are saved.
    let cleanPhone = phone;
    if (cleanPhone.startsWith("0")) {
      cleanPhone = "+254" + cleanPhone.substring(1);
    }

    await pool
      .request()
      .input("id", sql.Int, studentId)
      .input("studentClass", sql.NVarChar, studentClass)
      .input("gender", sql.NVarChar, gender)
      .input("email", sql.NVarChar, email)
      .input("phone", sql.NVarChar, cleanPhone)
      .input("assessmentNumber", sql.NVarChar, assessmentNumber)
      .query(`
        UPDATE Students
        SET studentClass = @studentClass,
            gender = @gender,
            email = @email,
            phone = @phone,
            assessmentNumber = @assessmentNumber,
            profileCompleted = 1
        WHERE id = @id
      `);

    const updated = await pool
      .request()
      .input("id", sql.Int, studentId)
      .query(`
        SELECT id, name, admissionNo, studentClass, gender, yearOfStudy, status,
               email, phone, assessmentNumber, photoUrl, profileCompleted
        FROM Students
        WHERE id = @id
      `);

    const profile = updated.recordset[0] || {};

    /* ================= REISSUE TOKEN =================
       Same reasoning as change-password: the token the student is
       currently using still has profileIncomplete: true baked in
       from login, and `protect` reads that straight off the token —
       so a fresh one (with the flag cleared) has to go back to the
       frontend for every route to unblock immediately. */
    // tenant is carried over (it was missing, which sent a student of a second school to the default
    // school's database after this step); auth_time too, so this is not counted as a new confirmation.
    const newToken = require("./utils/sessionToken").signSession({
      id: profile.id,
      username: req.user.username,
      role: req.user.role,
      permissions: req.user.permissions,
      source: req.user.source,
      tenant: req.user.tenant,
      mustChangePassword: false,
      profileIncomplete: false,
      pwv: req.user.pwv,
    }, { authTime: req.user.auth_time });

    res.json({
      message: "Profile updated",
      token: newToken,
      profile,
      user: {
        id: profile.id,
        username: req.user.username,
        name: profile.name || "",
        role: req.user.role,
        permissions: req.user.permissions,
        source: req.user.source,
        photoUrl: profile.photoUrl || null,
        mustChangePassword: false,
        profileIncomplete: false,
      },
    });
  } catch (err) {
    console.log("STUDENT PROFILE UPDATE ERROR:", err);
    res.status(500).json({ message: "Server error" });
  }
});

/* =========================================================
   TEACHER PROFILE (mirrors /api/student/profile above)
========================================================= */
app.get("/api/teacher/profile", protect, denyStudents, async (req, res) => {
  try {
    const pool = req.pool;
    const teacherId = toInt(req.query.teacherId) || req.user.id;

    const result = await pool
      .request()
      .input("teacherId", sql.Int, teacherId)
      .query(`
        SELECT id, name, staffId, subject, phone, email, status, photoUrl
        FROM Teachers
        WHERE id = @teacherId
      `);

    res.json(result.recordset[0] || {});
  } catch (err) {
    console.log("TEACHER PROFILE ERROR:", err);
    res.status(500).json({});
  }
});

/* =========================================================
   PROFILE PHOTO — SELF-SERVICE UPLOAD/REPLACE
   Student or teacher uploads/replaces their own photo from
   their profile page. The old file (if any) is cleaned up
   after the DB row is updated to point at the new one.
========================================================= */
app.put("/api/student/profile/photo", protect, studentStrict, async (req, res) => {
  let uploaded;
  try {
    await runPhotoUpload(req, res);
    uploaded = req.file;
  } catch (err) {
    return res.status(400).json({ message: err.message || "Photo upload failed" });
  }

  try {
    if (!uploaded) {
      return res.status(400).json({ message: "No photo file received" });
    }

    const pool = req.pool;
    const photoUrl = photoUrlFor(uploaded.filename);

    const existing = await pool
      .request()
      .input("id", sql.Int, req.user.id)
      .query(`SELECT photoUrl FROM Students WHERE id = @id`);

    await pool
      .request()
      .input("id", sql.Int, req.user.id)
      .input("photoUrl", sql.NVarChar, photoUrl)
      .query(`UPDATE Students SET photoUrl = @photoUrl WHERE id = @id`);

    const oldPhotoUrl = existing.recordset[0]?.photoUrl;
    if (oldPhotoUrl) deletePhotoByUrl(oldPhotoUrl);

    res.json({ message: "Profile photo updated", photoUrl });
  } catch (err) {
    deletePhotoByUrl(uploaded.path);
    console.log("STUDENT PHOTO UPLOAD ERROR:", err);
    res.status(500).json({ message: "Photo upload failed" });
  }
});

app.put("/api/teacher/profile/photo", protect, authorize("teacher"), async (req, res) => {
  let uploaded;
  try {
    await runPhotoUpload(req, res);
    uploaded = req.file;
  } catch (err) {
    return res.status(400).json({ message: err.message || "Photo upload failed" });
  }

  try {
    if (!uploaded) {
      return res.status(400).json({ message: "No photo file received" });
    }

    const pool = req.pool;
    const photoUrl = photoUrlFor(uploaded.filename);

    const existing = await pool
      .request()
      .input("id", sql.Int, req.user.id)
      .query(`SELECT photoUrl FROM Teachers WHERE id = @id`);

    await pool
      .request()
      .input("id", sql.Int, req.user.id)
      .input("photoUrl", sql.NVarChar, photoUrl)
      .query(`UPDATE Teachers SET photoUrl = @photoUrl WHERE id = @id`);

    const oldPhotoUrl = existing.recordset[0]?.photoUrl;
    if (oldPhotoUrl) deletePhotoByUrl(oldPhotoUrl);

    res.json({ message: "Profile photo updated", photoUrl });
  } catch (err) {
    deletePhotoByUrl(uploaded.path);
    console.log("TEACHER PHOTO UPLOAD ERROR:", err);
    res.status(500).json({ message: "Photo upload failed" });
  }
});

app.get("/api/student/summary", protect, ownStudentIdForStudents, async (req, res) => {
  try {
    const pool = req.pool;
    const studentId = toInt(req.query.studentId);

    const result = await pool
      .request()
      .input("studentId", sql.Int, studentId)
      .query(`
        SELECT ROUND(AVG(CAST(percentage AS FLOAT)), 2) AS average, COUNT(*) AS totalSubjects
        FROM Marks
        WHERE studentId = @studentId
      `);

    const data = result.recordset[0];
    let grade = "Fail";
    if (data.average >= 75) grade = "Distinction";
    else if (data.average >= 60) grade = "Credit";
    else if (data.average >= 40) grade = "Pass";

    res.json({ average: data.average || 0, totalSubjects: data.totalSubjects || 0, grade });
  } catch (err) {
    console.log("STUDENT SUMMARY ERROR:", err);
    res.status(500).json({});
  }
});

/* update 70: continuous-assessment marks are typed by the office only (teachers type paper-exam
   marks in /api/paper-marks). Blank = no mark, range-checked, one transaction — see utils/caMarks.js. */
app.post("/api/marks/save", protect, requirePage("Marks"), require("./utils/sessionToken").requireRecentAuth("marks", { within: require("./utils/sessionToken").MARKS_WINDOW_S }), require("./utils/caMarks").saveHandler(sql));

app.post(
  "/api/assessment-students/save",
  protect,
  authorize("teacher", "admin"),
  async (req, res) => {
    try {
      const pool = req.pool;
      let { assessmentId, students } = req.body;

      if (!assessmentId || !Array.isArray(students)) {
        return res.status(400).json({ message: "Invalid data" });
      }

      const aId = toInt(assessmentId);
      if (!aId) return res.status(400).json({ message: "Invalid assessmentId" });

      students = [...new Set(students)].map(toInt).filter((id) => id);

      const transaction = pool.transaction();
      await transaction.begin();

      try {
        await transaction
          .request()
          .input("assessmentId", sql.Int, aId)
          .query(`DELETE FROM AssessmentStudents WHERE assessmentId = @assessmentId`);

        for (const studentId of students) {
          await transaction
            .request()
            .input("assessmentId", sql.Int, aId)
            .input("studentId", sql.Int, studentId)
            .query(`
              INSERT INTO AssessmentStudents (assessmentId, studentId)
              VALUES (@assessmentId, @studentId)
            `);
        }

        await transaction.commit();
        res.json({ message: "Assessment students saved successfully" });
      } catch (err) {
        await transaction.rollback();
        throw err;
      }
    } catch (err) {
      console.log("ASSESSMENT STUDENTS ERROR:", err);
      res.status(500).json({ message: "Failed to save assessment students" });
    }
  }
);

/* =========================================================
   MARKS FILTER (fixed: was raw string interpolation — SQLi)
========================================================= */
app.get("/api/marks/filter", protect, denyStudents, async (req, res) => {
  try {
    const pool = req.pool;
    const assessmentId = toInt(req.query.assessmentId) || 0;
    const classLevel = req.query.class;

    const request = pool.request().input("assessmentId", sql.Int, assessmentId);
    let query = `
      SELECT m.studentId, m.score AS rawScore, m.percentage, m.grade
      FROM Marks m
      JOIN Students s ON m.studentId = s.id
      WHERE m.assessmentId = @assessmentId
    `;

    if (classLevel) {
      request.input("classLevel", sql.NVarChar, classLevel);
      query += ` AND s.studentClass = @classLevel`;
    }

    const result = await request.query(query);
    res.json(result.recordset || []);
  } catch (err) {
    console.log("MARKS FILTER ERROR:", err);
    res.status(500).json([]);
  }
});

/* =========================================================
   MARKS REPORT — pick ONE, SEVERAL, or ALL assessments
   GET /api/marks/report

   The building block for transcripts and any other report that needs
   more than "every mark this student has ever sat" (/api/student/marks,
   no filtering) or "exactly one assessment" (/api/marks/:assessmentId).

   Query params (one of studentId / classLevel is required):
     studentId      -> marks for one student
     classLevel     -> marks for every student in a class (Students.studentClass)
     assessmentIds  -> comma-separated Assessments.id list, e.g. "4,7,9"
                       (picks specific assessments — one, a few, or all of them)
     examScope      -> 'main' or 'subject', used instead of assessmentIds to
                       pull every assessment of that kind (e.g. every main
                       exam a student has sat, for an end-of-year transcript)
     term, year     -> optional extra narrowing alongside examScope

   With none of assessmentIds/examScope given, every assessment the
   student(s) have marks for is returned (equivalent to "all exams").

   Response: { assessments: [...distinct assessments involved...],
               marks: [...one row per student+assessment+subject...] }
   so a transcript can build its columns from `assessments` and its rows
   from `marks` without a second round trip.
========================================================= */
app.get("/api/marks/report", protect, denyStudents, requireFeesCleared("results"), async (req, res) => {
  try {
    const pool = req.pool;
    const studentId = toInt(req.query.studentId);
    const classLevel = req.query.class || req.query.classLevel;
    if (!studentId && !classLevel) {
      return res.status(400).json({ message: "studentId or classLevel is required" });
    }

    const assessmentIds = String(req.query.assessmentIds || "")
      .split(",")
      .map((v) => toInt(v))
      .filter((v) => v != null);
    const examScope = ["main", "subject"].includes(req.query.examScope) ? req.query.examScope : null;
    const term = req.query.term || null;
    const year = req.query.year || null;

    const request = pool.request();
    const filters = [];

    if (studentId) {
      request.input("studentId", sql.Int, studentId);
      filters.push("m.studentId = @studentId");
    }
    if (classLevel) {
      request.input("classLevel", sql.NVarChar, classLevel);
      filters.push("s.studentClass = @classLevel");
    }
    if (assessmentIds.length) {
      filters.push(`m.assessmentId IN (${assessmentIds.join(",")})`); // already sanitized via toInt
    } else if (examScope) {
      request.input("examScope", sql.NVarChar, examScope);
      filters.push("a.examScope = @examScope");
    }
    if (term) {
      request.input("term", sql.NVarChar, term);
      filters.push("a.term = @term");
    }
    if (year) {
      request.input("year", sql.NVarChar, year);
      filters.push("a.year = @year");
    }

    const result = await request.query(`
      SELECT
        s.id AS studentId, s.name AS studentName, s.studentClass,
        a.id AS assessmentId, a.name AS assessmentName, a.assessmentType,
        a.examScope, a.term, a.year, a.totalMarks AS assessmentTotalMarks,
        sub.id AS subjectId, sub.name AS subjectName,
        m.score, m.percentage, m.grade
      FROM Marks m
      JOIN Students s ON s.id = m.studentId
      JOIN Assessments a ON a.id = m.assessmentId
      LEFT JOIN Subjects sub ON sub.id = m.subjectId
      WHERE ${filters.join(" AND ")}
      ORDER BY a.year, a.term, a.id, s.name, sub.name
    `);

    const rows = result.recordset || [];
    const assessmentsById = new Map();
    for (const r of rows) {
      if (!assessmentsById.has(r.assessmentId)) {
        assessmentsById.set(r.assessmentId, {
          id: r.assessmentId,
          name: r.assessmentName,
          assessmentType: r.assessmentType,
          examScope: r.examScope,
          term: r.term,
          year: r.year,
          totalMarks: r.assessmentTotalMarks,
        });
      }
    }

    res.json({
      assessments: Array.from(assessmentsById.values()),
      marks: rows,
    });
  } catch (err) {
    console.log("MARKS REPORT ERROR:", err);
    res.status(500).json({ message: "Failed to build marks report" });
  }
});

/* =========================================================
   CLASSES / STUDENTS / SUBJECTS FROM ASSESSMENT
   (fixed: parameterized — was raw string interpolation)
========================================================= */
app.get("/api/assessment-classes/:assessmentId", protect, denyStudents, async (req, res) => {
  try {
    const pool = req.pool;
    const assessmentId = toInt(req.params.assessmentId);

    const result = await pool
      .request()
      .input("assessmentId", sql.Int, assessmentId)
      .query(`
        SELECT DISTINCT s.studentClass
        FROM AssessmentStudents ast
        JOIN Students s ON ast.studentId = s.id
        WHERE ast.assessmentId = @assessmentId
        ORDER BY s.studentClass
      `);

    res.json(result.recordset || []);
  } catch (err) {
    console.log("ASSESSMENT CLASSES ERROR:", err);
    res.status(500).json([]);
  }
});

app.get("/api/assessment-students/:assessmentId", protect, denyStudents, async (req, res) => {
  try {
    const pool = req.pool;
    const assessmentId = toInt(req.params.assessmentId);
    const classLevel = req.query.classLevel;

    const request = pool.request().input("assessmentId", sql.Int, assessmentId);
    let query = `
      SELECT s.id, s.name, s.studentClass
      FROM AssessmentStudents ast
      JOIN Students s ON ast.studentId = s.id
      WHERE ast.assessmentId = @assessmentId
    `;

    if (classLevel) {
      request.input("classLevel", sql.NVarChar, classLevel);
      query += ` AND s.studentClass = @classLevel`;
    }

    const result = await request.query(query);
    res.json(result.recordset || []);
  } catch (err) {
    console.log("ASSESSMENT STUDENTS ERROR:", err);
    res.status(500).json([]);
  }
});

app.get("/api/assessment-subjects/:assessmentId", protect, denyStudents, async (req, res) => {
  try {
    const pool = req.pool;
    const id = toInt(req.params.assessmentId);

    const result = await pool
      .request()
      .input("assessmentId", sql.Int, id)
      .query(`
        SELECT s.id, s.name
        FROM AssessmentSubjects asub
        JOIN Subjects s ON asub.subjectId = s.id
        WHERE asub.assessmentId = @assessmentId
        ORDER BY s.name
      `);

    res.json(result.recordset || []);
  } catch (err) {
    console.log("ASSESSMENT SUBJECTS ERROR:", err);
    res.status(500).json([]);
  }
});

/* =========================================================
   TEACHERS / USERS
========================================================= */
app.get("/api/teachers", protect, async (req, res) => {
  try {
    const pool = req.pool;
    const result = await pool.request().query(`SELECT id, name FROM Teachers`);
    res.json(result.recordset);
  } catch (err) {
    console.log("TEACHERS ERROR:", err);
    res.status(500).json([]);
  }
});

app.get("/api/users", protect, requirePage("Users"), async (req, res) => {
  try {
    const pool = req.pool;
    const hasTpl = await pool.request().query(`SELECT CASE WHEN COL_LENGTH(N'Users', N'account_template') IS NULL THEN 0 ELSE 1 END AS has_tpl`);
    const tplSelect = hasTpl.recordset?.[0]?.has_tpl ? ", account_template" : ", NULL AS account_template";
    const result = await pool.request().query(`
      SELECT id, username, email, role, permissions${tplSelect} FROM Users WHERE ISNULL(isMaster, 0) = 0
    `);

    const rows = (result.recordset || []).map((row) => {
      let permissions = [];
      try {
        permissions = JSON.parse(row.permissions || "[]");
        if (!Array.isArray(permissions)) permissions = [];
      } catch {
        permissions = [];
      }
      return { ...row, permissions };
    });

    res.json(rows);
  } catch (err) {
    console.log("USERS ERROR:", err);
    res.status(500).json([]);
  }
});

/* =========================================================
   START SERVER
========================================================= */
const PORT = process.env.PORT || 5000;
// Explicit backlog: the new WARN[...]/"actively refused" failures seen in
// the 900-VU-at-once k6 debug run are OS-level TCP connection refusals,
// NOT the DB pool (no DB_BUSY/503s showed up in that run's checks, and
// exam-login's own duration/latency was reasonable whenever it did reach
// Express). That points at the *listen backlog* — the queue of pending
// TCP connections the OS holds while Node's event loop catches up.
// Node's default (no second arg to .listen) delegates to libuv's default
// backlog of 511; against a burst of 900 near-simultaneous connection
// attempts that's not enough headroom, and on Windows specifically a
// full backlog queue causes an immediate RST ("actively refused") rather
// than the SYN just being silently queued/dropped as on Linux.
//
// Raising this is cheap and has no functional downside — it only widens
// the queue of *already-established-at-the-TCP-level* connections
// waiting for Node to accept() them; it doesn't change app behavior.
// NOTE: on Windows, the effective backlog Winsock will actually honor is
// capped well below whatever you request here (historically ~200),
// so this helps but isn't a full fix for a Windows-hosted server taking
// a 900-at-once burst — see the accompanying report for the OS-level
// follow-up options (and note staging here is Windows; confirm your
// actual production OS before assuming this alone is sufficient).
// Oversized request bodies: log exactly which route sent one (the raw
// PayloadTooLargeError stack trace never says) and answer with a clean 413.
app.use((err, req, res, next) => {
  if (err && err.type === "entity.too.large") {
    console.error(`413 PAYLOAD TOO LARGE: ${req.method} ${req.originalUrl} (${err.length || "?"} bytes, limit ${err.limit})`);
    return res.status(413).json({ message: "That request was too large to process." });
  }
  return next(err);
});
app.use(asyncErrors.finalErrorHandler); // JSON 500, no stack trace (update 37)

const LISTEN_BACKLOG = process.env.LISTEN_BACKLOG
  ? parseInt(process.env.LISTEN_BACKLOG, 10)
  : 1024;
async function startServer() {
  console.log("⏳ Waiting for tenant DB schema checks before accepting traffic...");
  // update 52: schools from the central school list are added alongside (never blocks boot for long)
  await Promise.allSettled([...schemaReadyPromises, tenantRegistry.start()]);
  // Settings & keys typed into Finance (encrypted in the Finance home DB)
  // override server environment values — warm the overlay before traffic.
  await require("./utils/systemSettings").warmAll();
  console.log("✅ Schema checks settled — starting server.");

  server.listen(PORT, LISTEN_BACKLOG, () => {
    console.log(`Server running on port ${PORT} (listen backlog ${LISTEN_BACKLOG})`);
  });
}

startServer();