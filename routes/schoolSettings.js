const express = require("express");
const { normaliseType, parseOptions, getType } = require("../utils/institutionProfiles");
const CO = require("../utils/curriculumOptions");
const { cleanGradingPayload, saveGradingSystem } = require("../utils/gradingSave");
const { cacheResponse } = require("../utils/responseCache");
const router = express.Router();
const { protect, requirePage } = require("../middleware/authMiddleware");
const { runWebsiteImageUpload, websiteImageUrlFor, deleteWebsiteImageByUrl } = require("../middleware/websitePhotoUpload");
const { listReportThemes, DEFAULT_THEME_KEY } = require("../utils/reportThemes");
const AM = require("../utils/assessmentMode"); // online / pen-and-paper / blend (setup + School Settings)

/* =========================================================
   SCHOOL SETTINGS
   Doravo Core (the software) isn't tied to any one school —
   every school-specific fact that used to be typed straight
   into a result slip, certificate, or the login screen (school
   name, address, phone/email, exam-body centre code, number of
   classes, the officials whose names appear on documents) now
   lives in SchoolSettings / SchoolOfficials (see ensureSchema.js)
   and is edited from the admin's School Settings page instead of
   a code change.

   Read side (GET /) is PUBLIC, same reasoning as GET /api/website:
   the login screen and portal report headers need this before
   there's necessarily a session (or across every role — student,
   teacher, admin — that can each download a record), and none of
   it is sensitive. Every write is admin-portal-only, gated by the
   grantable "School Settings" page like any other sub-admin page.
========================================================= */

/* ── Self-healing School Settings storage ─────────────────────────────
   ensureSchema() runs once at boot and aborts at its first failure, and it
   only inserts the id=1 row when it also CREATES the table. A new tenant DB
   could therefore end up with no table, missing columns, or no id=1 row —
   and then `UPDATE ... WHERE id = 1` silently changed 0 rows, so the saved
   details never reached the tenant. Run this (once per tenant per process)
   before every write so the table, columns and row always exist. */
const ensuredTenants = new Set();
async function ensureSchoolSettingsStorage(pool, sql, tenant) {
  const key = tenant || "default";
  if (ensuredTenants.has(key)) return;
  await pool.request().query(`
    IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='SchoolSettings' AND xtype='U')
    CREATE TABLE SchoolSettings (
      id INT PRIMARY KEY,
      schoolName NVARCHAR(200) NOT NULL DEFAULT '',
      shortName NVARCHAR(50) NOT NULL DEFAULT '',
      motto NVARCHAR(300) NULL,
      centreCode NVARCHAR(50) NULL,
      address NVARCHAR(300) NULL,
      phone NVARCHAR(100) NULL,
      email NVARCHAR(150) NULL,
      website NVARCHAR(200) NULL,
      numberOfClasses INT NULL,
      logoUrl NVARCHAR(500) NULL,
      updatedAt DATETIME NOT NULL DEFAULT GETDATE(),
      updatedBy INT NULL
    );
    IF NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'reportTheme' AND Object_ID = Object_ID(N'SchoolSettings'))
      ALTER TABLE SchoolSettings ADD reportTheme NVARCHAR(30) NULL;
    IF NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'stampUrl' AND Object_ID = Object_ID(N'SchoolSettings'))
      ALTER TABLE SchoolSettings ADD stampUrl NVARCHAR(500) NULL;
    IF NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'governmentLogoUrl' AND Object_ID = Object_ID(N'SchoolSettings'))
      ALTER TABLE SchoolSettings ADD governmentLogoUrl NVARCHAR(500) NULL;
    IF NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'reportSubjects' AND Object_ID = Object_ID(N'SchoolSettings'))
      ALTER TABLE SchoolSettings ADD reportSubjects NVARCHAR(MAX) NULL;
    -- D17: final year of study (empty = 3) and the last Promote Year date (see utils/promoteYear.js)
    IF NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'finalYear' AND Object_ID = Object_ID(N'SchoolSettings'))
      ALTER TABLE SchoolSettings ADD finalYear INT NULL;
    IF NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'lastPromotedAt' AND Object_ID = Object_ID(N'SchoolSettings'))
      ALTER TABLE SchoolSettings ADD lastPromotedAt DATETIME NULL;
    -- Institution type (utils/institutionProfiles.js). NULL = Teacher Training College, the original behaviour.
    -- Written ONLY by Finance (controllers/financeInstitutionType.controller.js); PUT / below never touches it.
    IF NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'institutionType' AND Object_ID = Object_ID(N'SchoolSettings'))
      ALTER TABLE SchoolSettings ADD institutionType NVARCHAR(30) NULL;
    IF NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'institutionOptions' AND Object_ID = Object_ID(N'SchoolSettings'))
      ALTER TABLE SchoolSettings ADD institutionOptions NVARCHAR(400) NULL;
    -- Curriculum setup (utils/curriculumOptions.js): the school's own choices inside its type.
    -- Written by the school admin through PUT /curriculum; PUT / never touches it.
    IF NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'curriculumOptions' AND Object_ID = Object_ID(N'SchoolSettings'))
      ALTER TABLE SchoolSettings ADD curriculumOptions NVARCHAR(MAX) NULL;
    -- Assessment mode (utils/assessmentMode.js): online | paper | blend, picked in the
    -- school setup and changeable here. NULL = not picked yet = blend (the old behaviour).
    IF NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'assessmentMode' AND Object_ID = Object_ID(N'SchoolSettings'))
      ALTER TABLE SchoolSettings ADD assessmentMode NVARCHAR(20) NULL;
  `);
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM SchoolSettings WHERE id = 1)
      INSERT INTO SchoolSettings (id, schoolName, shortName) VALUES (1, '', '');
  `);
  ensuredTenants.add(key);
}

module.exports = (poolPromise, sql) => {
  /* ================= GET (public) =================
     Returns { settings, officials } in one call so every consumer
     (Login page, StudentReport, TeacherReports, reports.jsx, the
     School Settings admin form) needs exactly one fetch. */
  router.get("/", cacheResponse({ ttl: 60, shared: true }), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware

      const settingsResult = await pool.request().query(
        `SELECT TOP 1 * FROM SchoolSettings WHERE id = 1`
      );
      // LEFT JOIN Teachers so an official linked to a staff record (via
      // teacherId) always shows that teacher's current name, even if it
      // was edited after the official was linked — a hand-typed name
      // (teacherId NULL) is left as-is.
      const officialsResult = await pool.request().query(`
        SELECT so.*, t.name AS teacherName, t.subject AS teacherSubject
        FROM SchoolOfficials so
        LEFT JOIN Teachers t ON t.id = so.teacherId
        ORDER BY so.sortOrder ASC, so.id ASC
      `);

      const officials = (officialsResult.recordset || []).map((o) => ({
        ...o,
        name: o.teacherId ? (o.teacherName || o.name) : o.name,
      }));

      // reportSubjects is persisted as a JSON string (see PUT below) —
      // parse it back into an array here so every consumer (this GET is
      // the only read path) always gets a plain array, never a raw
      // string. Malformed/blank/legacy rows fall back to [] ("no
      // restriction, show every subject"), the same as before this
      // column existed.
      const settingsRow = settingsResult.recordset[0] || null;
      if (settingsRow) {
        try {
          settingsRow.reportSubjects = settingsRow.reportSubjects
            ? JSON.parse(settingsRow.reportSubjects)
            : [];
          if (!Array.isArray(settingsRow.reportSubjects)) settingsRow.reportSubjects = [];
        } catch {
          settingsRow.reportSubjects = [];
        }
        // Institution type: always a known key (NULL / unknown = "ttc", the original behaviour).
        settingsRow.institutionType = normaliseType(settingsRow.institutionType);
        settingsRow.institutionOptions = parseOptions(settingsRow.institutionType, settingsRow.institutionOptions);
        settingsRow.curriculumOptions = CO.normalise(settingsRow.institutionType, settingsRow.curriculumOptions);
        // Assessment mode: the picked value, or null when the school has not picked yet
        // (the frontend treats null as blend — see utils/assessmentMode.js).
        settingsRow.assessmentMode = AM.normalizeMode(settingsRow.assessmentMode);
      }

      // Same LEFT JOIN pattern as officials above — a class teacher
      // linked to a staff record (teacherId) always shows that
      // teacher's current name; a hand-typed name is left as-is.
      const classTeachersResult = await pool.request().query(`
        SELECT ct.*, t.name AS teacherName, t.subject AS teacherSubject
        FROM ClassTeachers ct
        LEFT JOIN Teachers t ON t.id = ct.teacherId
        ORDER BY ct.className ASC, ct.sortOrder ASC, ct.id ASC
      `);
      const classTeachers = (classTeachersResult.recordset || []).map((c) => ({
        ...c,
        name: c.teacherId ? (c.teacherName || c.name) : c.name,
      }));

      res.json({
        settings: settingsRow,
        officials,
        classTeachers,
      });
    } catch (err) {
      console.log("SCHOOL SETTINGS GET ERROR:", err.message);
      // Empty-shaped response, not a 500 — every screen that reads
      // this should fall back to its own generic default rather than
      // breaking a report download just because this lookup hiccups.
      res.json({ settings: null, officials: [], classTeachers: [] });
    }
  });

  /* ================= REPORT THEMES (public) =================
     The fixed catalog the School Settings "Report Theme" picker and
     admin form render from — see utils/reportThemes.js. Public for the
     same reason GET / is: nothing sensitive, and it's just a static
     list of color swatches. */
  router.get("/report-themes", (req, res) => {
    res.json({ themes: listReportThemes(), default: DEFAULT_THEME_KEY });
  });

  /* ================= ASSESSMENT MODE (public, like GET / above) =================
     How this school runs exams: online, pen and paper, or blend. Public (no
     secrets in it) so the exam screens can read the school's starting choice
     before/without a settings fetch. Written during school setup and on the
     School Settings page (PUT / below). */
  router.get("/assessment-mode", cacheResponse({ ttl: 60, shared: true }), async (req, res) => {
    try {
      const { stored, mode, explicit } = await AM.loadAssessmentMode(req.pool, sql);
      res.json({ assessmentMode: stored, mode, explicit, ...AM.info(stored) });
    } catch (err) {
      console.log("ASSESSMENT MODE GET ERROR:", err.message);
      res.json({ assessmentMode: null, mode: AM.DEFAULT_MODE, explicit: false, ...AM.info(null) });
    }
  });

  /* ================= CURRICULUM SETUP (admin) =================
     The decisions each school makes inside its institution type (utils/curriculumOptions.js):
     IGCSE pass grade, grade boundaries, CBET theory share, competency raters, PCIs, timetabling.
       GET /curriculum  -> { type, options, catalog }
       PUT /curriculum  body { ...options, applyGrading?: presetKey }
     applyGrading replaces the grading scale with that preset plus the school's boundaries
     (only presets this type may load). */
  router.get("/curriculum", protect, requirePage("School Settings"), async (req, res) => {
    try {
      await ensureSchoolSettingsStorage(req.pool, sql, req.tenant);
      const { type, options } = await CO.loadCurriculum(req.pool);
      res.set("Cache-Control", "no-store");
      res.json({ type, options, catalog: CO.setupCatalog(type), presets: getType(type).gradingPresets });
    } catch (err) {
      console.error("CURRICULUM SETUP LOAD:", err.message);
      res.status(500).json({ message: "Could not load the curriculum setup" });
    }
  });

  router.put("/curriculum", protect, requirePage("School Settings"), async (req, res) => {
    try {
      const pool = req.pool;
      await ensureSchoolSettingsStorage(pool, sql, req.tenant);
      const { type } = await CO.loadCurriculum(pool);
      const v = CO.validate(type, req.body);
      if (!v.ok) return res.status(400).json({ message: v.message });
      const applyGrading = req.body && req.body.applyGrading ? String(req.body.applyGrading) : null;
      if (applyGrading && !getType(type).gradingPresets.includes(applyGrading)) {
        return res.status(400).json({ message: "That grading scale is not available for this institution type." });
      }
      await pool.request().input("o", sql.NVarChar(sql.MAX), JSON.stringify(v.value))
        .query(`UPDATE SchoolSettings SET curriculumOptions = @o, updatedAt = GETDATE() WHERE id = 1`);
      let gradingApplied = null;
      if (applyGrading) {
        const g = cleanGradingPayload(CO.presetWithOptions(applyGrading, v.value));
        if (!g.ok) return res.status(400).json({ message: g.message || "Those grade boundaries do not make a valid scale." });
        await saveGradingSystem(pool, g.value, req.user && req.user.id);
        gradingApplied = g.value.systemName;
      }
      res.json({ success: true, type, options: v.value, gradingApplied });
    } catch (err) {
      console.error("CURRICULUM SETUP SAVE:", err.message);
      res.status(500).json({ message: "Could not save the curriculum setup" });
    }
  });

  /* ================= UPDATE SETTINGS (admin) ================= */
  router.put("/", protect, requirePage("School Settings"), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware
      const {
        schoolName, shortName, motto, centreCode,
        address, phone, email, website, numberOfClasses, logoUrl, governmentLogoUrl, stampUrl,
        reportTheme, reportSubjects, finalYear, assessmentMode,
      } = req.body || {};

      // Assessment mode: only changed when the form sends a usable value (older
      // screens that don't send it keep the saved choice, like finalYear below).
      const cleanAssessmentMode = assessmentMode === undefined || assessmentMode === null || assessmentMode === ""
        ? null : AM.normalizeMode(assessmentMode);
      if (assessmentMode !== undefined && assessmentMode !== null && assessmentMode !== "" && !cleanAssessmentMode) {
        return res.status(400).json({ message: "Pick how your school runs its exams: Online, Pen and paper, or Blend (a mix)." });
      }

      if (!schoolName || !String(schoolName).trim()) {
        return res.status(400).json({ message: "School name is required" });
      }

      // Only ever persist a key from the known catalog (or NULL to fall
      // back to the default look) — never an arbitrary string, since
      // reportExport.js's resolveReportTheme() already treats anything
      // unrecognized as the default, so silently accepting a typo'd key
      // here would just be a no-op that looks like a saved choice.
      const knownKeys = listReportThemes().map((t) => t.key);
      const cleanReportTheme = reportTheme && knownKeys.includes(reportTheme) ? reportTheme : null;

      // Persisted as a JSON string (see the GET handler above, which
      // parses it back into an array) — an empty/missing array is
      // stored as "[]" rather than NULL so a school that explicitly
      // clears their selection ("show every subject") is stored the
      // same way as one that never touched this setting.
      const cleanReportSubjects = JSON.stringify(Array.isArray(reportSubjects) ? reportSubjects : []);

      await ensureSchoolSettingsStorage(pool, sql, req.tenant);

      const writeResult = await pool.request()
        .input("schoolName", sql.NVarChar, schoolName)
        .input("shortName", sql.NVarChar, shortName || "")
        .input("motto", sql.NVarChar, motto || null)
        .input("centreCode", sql.NVarChar, centreCode || null)
        .input("address", sql.NVarChar, address || null)
        .input("phone", sql.NVarChar, phone || null)
        .input("email", sql.NVarChar, email || null)
        .input("website", sql.NVarChar, website || null)
        .input("numberOfClasses", sql.Int, numberOfClasses ? parseInt(numberOfClasses, 10) : null)
        .input("logoUrl", sql.NVarChar, logoUrl || null)
        .input("governmentLogoUrl", sql.NVarChar, governmentLogoUrl || null)
        .input("stampUrl", sql.NVarChar, stampUrl || null)
        .input("reportTheme", sql.NVarChar, cleanReportTheme)
        .input("reportSubjects", sql.NVarChar(sql.MAX), cleanReportSubjects)
        // D17: only written when the form sends it (1–8); older screens that don't send it keep the saved value.
        .input("finalYear", sql.Int, finalYear === undefined || finalYear === "" || finalYear === null ? null : require("../utils/promoteYear").cleanFinalYear(finalYear))
        // Assessment mode: same only-when-sent rule as finalYear (COALESCE below keeps the saved pick).
        .input("assessmentMode", sql.NVarChar(20), cleanAssessmentMode)
        .input("updatedBy", sql.Int, req.user?.id || null)
        .query(`
          UPDATE SchoolSettings SET
            schoolName = @schoolName,
            shortName = @shortName,
            motto = @motto,
            centreCode = @centreCode,
            address = @address,
            phone = @phone,
            email = @email,
            website = @website,
            numberOfClasses = @numberOfClasses,
            logoUrl = @logoUrl,
            governmentLogoUrl = @governmentLogoUrl,
            stampUrl = @stampUrl,
            reportTheme = @reportTheme,
            reportSubjects = @reportSubjects,
            finalYear = COALESCE(@finalYear, finalYear),
            assessmentMode = COALESCE(@assessmentMode, assessmentMode),
            updatedAt = GETDATE(),
            updatedBy = @updatedBy
          WHERE id = 1
        `);

      // Never report success if nothing was actually written.
      const rows = Array.isArray(writeResult.rowsAffected) ? writeResult.rowsAffected.reduce((a, b) => a + b, 0) : 1;
      if (!rows) {
        console.error(`SCHOOL SETTINGS UPDATE: 0 rows changed (tenant "${req.tenant}")`);
        return res.status(500).json({ message: "School details were not saved to this school's database. Please try again." });
      }

      const result = await pool.request().query(`SELECT TOP 1 * FROM SchoolSettings WHERE id = 1`);
      const savedSettings = result.recordset[0] || null;
      if (savedSettings) {
        try {
          savedSettings.reportSubjects = savedSettings.reportSubjects ? JSON.parse(savedSettings.reportSubjects) : [];
          if (!Array.isArray(savedSettings.reportSubjects)) savedSettings.reportSubjects = [];
        } catch {
          savedSettings.reportSubjects = [];
        }
        savedSettings.institutionType = normaliseType(savedSettings.institutionType);
        savedSettings.institutionOptions = parseOptions(savedSettings.institutionType, savedSettings.institutionOptions);
        savedSettings.curriculumOptions = CO.normalise(savedSettings.institutionType, savedSettings.curriculumOptions);
        savedSettings.assessmentMode = AM.normalizeMode(savedSettings.assessmentMode);
      }
      res.json({ success: true, settings: savedSettings });
    } catch (err) {
      console.log(`SCHOOL SETTINGS UPDATE ERROR (tenant "${req.tenant}"):`, err.message);
      res.status(500).json({ message: "Failed to update school settings" });
    }
  });

  /* ================= LOGO UPLOAD (admin) =================
     Reuses the same upload pipeline as the public-website images
     (backend/uploads/website, served at /uploads/website/<file>) —
     one school logo doesn't need its own bucket/middleware. Returns
     the URL; the frontend then PUTs it into logoUrl via the route
     above (kept as two steps, same as every "photo" field on the
     Website page, so a logo can be previewed before saving). */
  router.post("/logo", protect, requirePage("School Settings"), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware
      await runWebsiteImageUpload(req, res);
      if (!req.file) return res.status(400).json({ message: "No image file received" });

      const url = websiteImageUrlFor(req.file.filename);

      // Best-effort cleanup of the previous logo file.
      const prev = await pool.request().query(`SELECT logoUrl FROM SchoolSettings WHERE id = 1`);
      const prevUrl = prev.recordset[0]?.logoUrl;
      if (prevUrl && prevUrl !== url) deleteWebsiteImageByUrl(prevUrl);

      res.json({ url });
    } catch (err) {
      console.log("SCHOOL LOGO UPLOAD ERROR:", err.message);
      res.status(400).json({ message: err.message || "Upload failed" });
    }
  });

  /* ================= GOVERNMENT LOGO UPLOAD (admin) =================
     The government / ministry emblem printed at the TOP RIGHT of every
     downloadable document, balancing the school logo at the top left.
     Same two-step upload-then-save pattern as the school logo above. */
  router.post("/government-logo", protect, requirePage("School Settings"), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware
      await ensureSchoolSettingsStorage(pool, sql, req.tenant);
      await runWebsiteImageUpload(req, res);
      if (!req.file) return res.status(400).json({ message: "No image file received" });

      const url = websiteImageUrlFor(req.file.filename);

      // Best-effort cleanup of the previous government logo file.
      const prev = await pool.request().query(`SELECT governmentLogoUrl FROM SchoolSettings WHERE id = 1`);
      const prevUrl = prev.recordset[0]?.governmentLogoUrl;
      if (prevUrl && prevUrl !== url) deleteWebsiteImageByUrl(prevUrl);

      res.json({ url });
    } catch (err) {
      console.log("SCHOOL GOVERNMENT LOGO UPLOAD ERROR:", err.message);
      res.status(400).json({ message: err.message || "Upload failed" });
    }
  });

  /* ================= STAMP UPLOAD (admin) =================
     Same pipeline/two-step-then-save pattern as the logo above —
     used at the bottom of a downloaded transcript (utils/transcriptPdf.js)
     next to the signing officials below. */
  router.post("/stamp", protect, requirePage("School Settings"), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware
      await runWebsiteImageUpload(req, res);
      if (!req.file) return res.status(400).json({ message: "No image file received" });

      const url = websiteImageUrlFor(req.file.filename);

      // Best-effort cleanup of the previous stamp file.
      const prev = await pool.request().query(`SELECT stampUrl FROM SchoolSettings WHERE id = 1`);
      const prevUrl = prev.recordset[0]?.stampUrl;
      if (prevUrl && prevUrl !== url) deleteWebsiteImageByUrl(prevUrl);

      res.json({ url });
    } catch (err) {
      console.log("SCHOOL STAMP UPLOAD ERROR:", err.message);
      res.status(400).json({ message: err.message || "Upload failed" });
    }
  });

  /* ================= OFFICIAL/CLASS-TEACHER SIGNATURE UPLOAD (admin) =================
     Personalised signature image for a single official or class
     teacher — same two-step upload-then-save pattern as logo/stamp
     above (upload returns a URL, the frontend then includes it in the
     officials/class-teachers create or update call below). Not scoped
     to an existing row's id because a brand-new official/class teacher
     doesn't have one yet when the image is picked — same reasoning as
     why the school stamp isn't scoped to a row. No "previous file"
     cleanup here (unlike logo/stamp) since the caller doesn't tell us
     which row, if any, is being replaced. */
  router.post("/officials/signature", protect, requirePage("School Settings"), async (req, res) => {
    try {
      await runWebsiteImageUpload(req, res);
      if (!req.file) return res.status(400).json({ message: "No image file received" });
      res.json({ url: websiteImageUrlFor(req.file.filename) });
    } catch (err) {
      console.log("OFFICIAL SIGNATURE UPLOAD ERROR:", err.message);
      res.status(400).json({ message: err.message || "Upload failed" });
    }
  });

  router.post("/class-teachers/signature", protect, requirePage("School Settings"), async (req, res) => {
    try {
      await runWebsiteImageUpload(req, res);
      if (!req.file) return res.status(400).json({ message: "No image file received" });
      res.json({ url: websiteImageUrlFor(req.file.filename) });
    } catch (err) {
      console.log("CLASS TEACHER SIGNATURE UPLOAD ERROR:", err.message);
      res.status(400).json({ message: err.message || "Upload failed" });
    }
  });

  /* ================= OFFICIAL/CLASS-TEACHER STAMP UPLOAD (admin) =================
     Personalised stamp image for a single official or class teacher —
     each individual gets their own stamp rather than every signatory
     sharing SchoolSettings' single school-wide stampUrl. Same
     two-step upload-then-save pattern as the signature endpoints
     above: this returns a URL, the frontend then includes it in the
     officials/class-teachers create or update call below. */
  router.post("/officials/stamp", protect, requirePage("School Settings"), async (req, res) => {
    try {
      await runWebsiteImageUpload(req, res);
      if (!req.file) return res.status(400).json({ message: "No image file received" });
      res.json({ url: websiteImageUrlFor(req.file.filename) });
    } catch (err) {
      console.log("OFFICIAL STAMP UPLOAD ERROR:", err.message);
      res.status(400).json({ message: err.message || "Upload failed" });
    }
  });

  router.post("/class-teachers/stamp", protect, requirePage("School Settings"), async (req, res) => {
    try {
      await runWebsiteImageUpload(req, res);
      if (!req.file) return res.status(400).json({ message: "No image file received" });
      res.json({ url: websiteImageUrlFor(req.file.filename) });
    } catch (err) {
      console.log("CLASS TEACHER STAMP UPLOAD ERROR:", err.message);
      res.status(400).json({ message: err.message || "Upload failed" });
    }
  });

  /* ================= OFFICIALS (admin) ================= */

  /* Teachers picker for the "link to an existing teacher" option below —
     lightweight list (no marks/attendance/etc.), gated by the same
     School Settings page as everything else here. */
  router.get("/officials/teachers", protect, requirePage("School Settings"), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware
      const result = await pool.request().query(
        `SELECT id, name, subject, staffId FROM Teachers ORDER BY name ASC`
      );
      res.json({ teachers: result.recordset || [] });
    } catch (err) {
      console.log("SCHOOL OFFICIALS TEACHERS LIST ERROR:", err.message);
      res.status(500).json({ message: "Failed to load teachers" });
    }
  });

  router.post("/officials", protect, requirePage("School Settings"), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware
      const { title, name, teacherId, sortOrder, isSignatory, signatureUrl, stampUrl } = req.body || {};

      if (!title || !String(title).trim()) {
        return res.status(400).json({ message: "Rank / title is required" });
      }
      if (!teacherId && (!name || !String(name).trim())) {
        return res.status(400).json({ message: "Pick a teacher or type a name" });
      }

      // No more "only one signatory" rule — any number of officials can
      // be flagged isSignatory and will all appear on a report; sortOrder
      // doubles as the order they're signed/listed in.
      const result = await pool.request()
        .input("title", sql.NVarChar, title)
        .input("name", sql.NVarChar, teacherId ? null : name)
        .input("teacherId", sql.Int, teacherId ? parseInt(teacherId, 10) : null)
        .input("sortOrder", sql.Int, sortOrder != null ? parseInt(sortOrder, 10) : 0)
        .input("isSignatory", sql.Bit, isSignatory ? 1 : 0)
        .input("signatureUrl", sql.NVarChar, signatureUrl || null)
        .input("stampUrl", sql.NVarChar, stampUrl || null)
        .query(`
          INSERT INTO SchoolOfficials (title, name, teacherId, sortOrder, isSignatory, signatureUrl, stampUrl)
          OUTPUT INSERTED.*
          VALUES (@title, @name, @teacherId, @sortOrder, @isSignatory, @signatureUrl, @stampUrl)
        `);

      res.json({ success: true, official: result.recordset[0] });
    } catch (err) {
      console.log("SCHOOL OFFICIAL CREATE ERROR:", err.message);
      res.status(500).json({ message: "Failed to add official" });
    }
  });

  router.put("/officials/:id", protect, requirePage("School Settings"), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware
      const { title, name, teacherId, sortOrder, isSignatory, signatureUrl, stampUrl } = req.body || {};

      if (!title || !String(title).trim()) {
        return res.status(400).json({ message: "Rank / title is required" });
      }
      if (!teacherId && (!name || !String(name).trim())) {
        return res.status(400).json({ message: "Pick a teacher or type a name" });
      }

      await pool.request()
        .input("id", sql.Int, req.params.id)
        .input("title", sql.NVarChar, title)
        .input("name", sql.NVarChar, teacherId ? null : name)
        .input("teacherId", sql.Int, teacherId ? parseInt(teacherId, 10) : null)
        .input("sortOrder", sql.Int, sortOrder != null ? parseInt(sortOrder, 10) : 0)
        .input("isSignatory", sql.Bit, isSignatory ? 1 : 0)
        .input("signatureUrl", sql.NVarChar, signatureUrl || null)
        .input("stampUrl", sql.NVarChar, stampUrl || null)
        .query(`
          UPDATE SchoolOfficials SET
            title = @title, name = @name, teacherId = @teacherId, sortOrder = @sortOrder,
            isSignatory = @isSignatory, signatureUrl = @signatureUrl, stampUrl = @stampUrl, updatedAt = GETDATE()
          WHERE id = @id
        `);

      res.json({ success: true });
    } catch (err) {
      console.log("SCHOOL OFFICIAL UPDATE ERROR:", err.message);
      res.status(500).json({ message: "Failed to update official" });
    }
  });

  router.delete("/officials/:id", protect, requirePage("School Settings"), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware
      await pool.request()
        .input("id", sql.Int, req.params.id)
        .query(`DELETE FROM SchoolOfficials WHERE id = @id`);
      res.json({ success: true });
    } catch (err) {
      console.log("SCHOOL OFFICIAL DELETE ERROR:", err.message);
      res.status(500).json({ message: "Failed to delete official" });
    }
  });

  /* ================= CLASS TEACHERS / LECTURERS (admin) =================
     Same shape as Officials above, but scoped to one class at a time —
     every class picked up from Students.studentClass (see
     GET /api/meta/classes) can be given its own "Class Teacher /
     Lecturer" (rank/title editable, e.g. "Form Tutor", "Lecturer"),
     optionally more than one per class (sortOrder as rank, e.g. a
     main Class Teacher plus an Assistant). Consumed by the student's
     own report card, which prints the assignment for the student's
     class instead of a blank hand-signed line. */
  router.post("/class-teachers", protect, requirePage("School Settings"), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware
      const { className, title, name, teacherId, sortOrder, signatureUrl, stampUrl } = req.body || {};

      if (!className || !String(className).trim()) {
        return res.status(400).json({ message: "Class is required" });
      }
      if (!teacherId && (!name || !String(name).trim())) {
        return res.status(400).json({ message: "Pick a teacher or type a name" });
      }

      // update 80: one class teacher per class: adding one for a class that has one replaces it
      const existing = (await pool.request().input("n", sql.NVarChar(200), String(className).trim().toUpperCase())
        .query(`SELECT id, sortOrder FROM ClassTeachers WHERE UPPER(LTRIM(RTRIM(className))) = @n ORDER BY sortOrder ASC, id ASC`)).recordset || [];
      if (existing.length) {
        for (const extra of existing.slice(1)) await pool.request().input("id", sql.Int, extra.id).query(`DELETE FROM ClassTeachers WHERE id = @id`);
        const upd = await pool.request()
          .input("id", sql.Int, existing[0].id)
          .input("title", sql.NVarChar, title && String(title).trim() ? title : "Class Teacher / Lecturer")
          .input("name", sql.NVarChar, teacherId ? null : name)
          .input("teacherId", sql.Int, teacherId ? parseInt(teacherId, 10) : null)
          .input("signatureUrl", sql.NVarChar, signatureUrl || null)
          .input("stampUrl", sql.NVarChar, stampUrl || null)
          .query(`
            UPDATE ClassTeachers SET title = @title, name = @name, teacherId = @teacherId, sortOrder = 0,
              signatureUrl = @signatureUrl, stampUrl = COALESCE(@stampUrl, stampUrl), updatedAt = GETDATE()
            OUTPUT INSERTED.*
            WHERE id = @id
          `);
        return res.json({ success: true, replaced: true, classTeacher: upd.recordset[0] });
      }

      const result = await pool.request()
        .input("className", sql.NVarChar, className)
        .input("title", sql.NVarChar, title && String(title).trim() ? title : "Class Teacher / Lecturer")
        .input("name", sql.NVarChar, teacherId ? null : name)
        .input("teacherId", sql.Int, teacherId ? parseInt(teacherId, 10) : null)
        .input("sortOrder", sql.Int, sortOrder != null ? parseInt(sortOrder, 10) : 0)
        .input("signatureUrl", sql.NVarChar, signatureUrl || null)
        .input("stampUrl", sql.NVarChar, stampUrl || null)
        .query(`
          INSERT INTO ClassTeachers (className, title, name, teacherId, sortOrder, signatureUrl, stampUrl)
          OUTPUT INSERTED.*
          VALUES (@className, @title, @name, @teacherId, @sortOrder, @signatureUrl, @stampUrl)
        `);

      res.json({ success: true, classTeacher: result.recordset[0] });
    } catch (err) {
      console.log("CLASS TEACHER CREATE ERROR:", err.message);
      res.status(500).json({ message: "Failed to add class teacher" });
    }
  });

  router.put("/class-teachers/:id", protect, requirePage("School Settings"), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware
      const { className, title, name, teacherId, sortOrder, signatureUrl, stampUrl } = req.body || {};

      if (!className || !String(className).trim()) {
        return res.status(400).json({ message: "Class is required" });
      }
      if (!teacherId && (!name || !String(name).trim())) {
        return res.status(400).json({ message: "Pick a teacher or type a name" });
      }

      await pool.request()
        .input("id", sql.Int, req.params.id)
        .input("className", sql.NVarChar, className)
        .input("title", sql.NVarChar, title && String(title).trim() ? title : "Class Teacher / Lecturer")
        .input("name", sql.NVarChar, teacherId ? null : name)
        .input("teacherId", sql.Int, teacherId ? parseInt(teacherId, 10) : null)
        .input("sortOrder", sql.Int, sortOrder != null ? parseInt(sortOrder, 10) : 0)
        .input("signatureUrl", sql.NVarChar, signatureUrl || null)
        .input("stampUrl", sql.NVarChar, stampUrl || null)
        .query(`
          UPDATE ClassTeachers SET
            className = @className, title = @title, name = @name,
            teacherId = @teacherId, sortOrder = @sortOrder, signatureUrl = @signatureUrl,
            stampUrl = @stampUrl, updatedAt = GETDATE()
          WHERE id = @id
        `);

      res.json({ success: true });
    } catch (err) {
      console.log("CLASS TEACHER UPDATE ERROR:", err.message);
      res.status(500).json({ message: "Failed to update class teacher" });
    }
  });

  router.delete("/class-teachers/:id", protect, requirePage("School Settings"), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware
      await pool.request()
        .input("id", sql.Int, req.params.id)
        .query(`DELETE FROM ClassTeachers WHERE id = @id`);
      res.json({ success: true });
    } catch (err) {
      console.log("CLASS TEACHER DELETE ERROR:", err.message);
      res.status(500).json({ message: "Failed to delete class teacher" });
    }
  });

  return router;
};

module.exports.ensureSchoolSettingsStorage = ensureSchoolSettingsStorage;
