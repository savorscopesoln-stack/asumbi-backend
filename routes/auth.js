const express = require("express");
const router = express.Router();
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const { sql, poolPromise, getPool, listTenantKeys } = require("../config/db");
const { protect, requirePage } = require("../middleware/authMiddleware");
const { verifyToken } = require("../utils/totp");
const FA = require("../utils/financeAccount");
const LL = require("../utils/loginLookup");
const LA = require("../utils/linkAudit"); // Finance desk link-click + login audit (best-effort, never blocks a sign-in)
const { signSession, pwvOf, isLongSessionRole, LONG_TTL_S, requireRecentAuth } = require("../utils/sessionToken");

// Password every admin-reset account is set back to. Kept as one named
// constant so it's easy to change later without hunting through the file.
const DEFAULT_RESET_PASSWORD = "1234";

// Whitelisted so a table name can never be built from unchecked input.
const SOURCE_TABLE = {
  Users: "Users",
  Students: "Students",
  Teachers: "Teachers",
};

/* A teacher's effective extra roles (premade overlays + TOD duty week),
   recomputed from the DB at sign-in and on every token reissue, so the
   TOD role appears the week the roster says and overlay pages follow
   assignments without a separate login. Fails open to no roles. */
async function teacherRolesFor(pool, id) {
  try { return await require("../services/staffRoles/service").activeRolesForTeacher(pool, id); }
  catch { return { roles: [], pages: [] }; }
}

/* =========================================================
   LOGIN (ALL USERS - MULTI-TENANT)
   ─────────────────────────────────────────────────────────
   Tries every configured tenant database in turn — the "default"
   DB first, then any extra tenants listed in DB_TENANTS (e.g.
   "eregi") — checking Users, then Students, then Teachers in each,
   until a matching username is found, instead of only ever looking
   at one hard-coded database. See config/db.js for how tenants are
   declared. Whichever DB the match came from is stamped into the
   JWT as `tenant`, so later requests (server.js's DB middleware)
   get routed back to that same database automatically.
========================================================= */
/* Brute-force guard for sign-in (R8 F13). Only FAILED attempts count, so a whole school signing in
   from one NAT address is never slowed down by successful logins:
     - 10 failures for one username from one address in 10 minutes -> that pair waits;
     - 100 failures from one address in 10 minutes (any usernames) -> that address waits.
   A successful sign-in clears its username's counter. In-memory per server process, like the
   other limiters here. The client address is the FIRST X-Forwarded-For entry (Render proxy). */
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_PER_USER = 10;
const LOGIN_MAX_PER_IP = 100;
const loginFails = new Map(); // key -> [timestamps]
const loginIp = (req) => req.clientIp || String((req.headers && req.headers["x-forwarded-for"]) || req.ip || "?").split(",")[0].trim().slice(0, 64) || "?";
const recentFails = (key, now) => {
  const list = (loginFails.get(key) || []).filter((t) => now - t < LOGIN_WINDOW_MS);
  if (list.length) loginFails.set(key, list); else loginFails.delete(key);
  return list;
};
const retryAt = (fails, max) => [...fails].sort((a, b) => a - b)[Math.max(0, fails.length - max)] + LOGIN_WINDOW_MS;
const loginGuard = (req, res, next) => {
  const now = Date.now();
  if (loginFails.size > 50000) loginFails.clear(); // memory cap under a flood
  const ip = loginIp(req);
  const user = String((req.body && req.body.username) || "").trim().toLowerCase().slice(0, 100);
  const ipKey = "ip:" + ip;
  const userKey = "u:" + ip + ":" + user;
  const ipFails = recentFails(ipKey, now);
  const userFails = user ? recentFails(userKey, now) : [];
  const ipBlocked = ipFails.length >= LOGIN_MAX_PER_IP;
  const userBlocked = userFails.length >= LOGIN_MAX_PER_USER;
  if (ipBlocked || userBlocked) {
    const unblockAt = Math.max(ipBlocked ? retryAt(ipFails, LOGIN_MAX_PER_IP) : 0, userBlocked ? retryAt(userFails, LOGIN_MAX_PER_USER) : 0);
    const retryAfter = Math.max(1, Math.ceil((unblockAt - now) / 1000));
    if (typeof res.setHeader === "function") res.setHeader("Retry-After", String(retryAfter));
    auditLogin(req, "denied", { username: user || undefined, detail: { reason: "rate_limited" } });
    return res.status(429).json({ message: "Too many failed sign-in attempts. Please wait 10 minutes and try again, or ask an administrator to reset your password." });
  }
  res.on("finish", () => {
    if (res.statusCode === 401) {
      const t = Date.now();
      loginFails.set(ipKey, [...recentFails(ipKey, t), t]);
      if (user) loginFails.set(userKey, [...recentFails(userKey, t), t]);
    } else if (res.statusCode >= 200 && res.statusCode < 300 && user) {
      loginFails.delete(userKey);
    }
  });
  next();
};
router._loginFails = loginFails; // tests only

/* Finance link audit: record each sign-in outcome server-side so the stats cannot be spoofed
   by the client. The browser adds { visitorId, sessionId, path, attribution } to the login body;
   we keep only ids/paths (paths are generalised again in utils/linkAudit.js). Failures are checked
   once per sign-in outcome — the in-memory loginGuard outcome handler already reads status 401. */
function auditLogin(req, outcome, extra = {}) {
  try {
    const b = req.body || {};
    const attr = b.attribution && typeof b.attribution === "object" ? b.attribution : {};
    const ev = LA.normaliseEvent({
      eventType: `login.${outcome}`,
      visitorId: b.visitorId || b.visitor_id || attr.visitorId,
      sessionId: b.sessionId || b.session_id || b.linkSessionId || attr.sessionId,
      path: String(b.path || attr.path || (req.path ? "/login" : "") || "/login"),
      referrer: attr.referrer,
      utmSource: attr.utmSource || attr.utm_source,
      utmMedium: attr.utmMedium || attr.utm_medium,
      utmCampaign: attr.utmCampaign || attr.utm_campaign,
      refCode: attr.refCode || attr.ref_code || attr.ref,
      username: extra.username || b.username,
      actorKey: extra.actorKey,
      name: extra.name,
      role: extra.role,
      source: extra.source,
      tenant: extra.tenant,
      detail: extra.detail,
    }, req, { server: true });
    if (ev) LA.recordLinkAuditHome(ev, req, { server: true }).catch(() => {});
  } catch { /* audit is best-effort */ }
}

router.post("/login", loginGuard, async (req, res) => {
  try {
    let { username, password } = req.body;

    if (!username || !password) {
      return res.status(400).json({
        message: "Username and password required"
      });
    }

    // ================= NORMALIZE INPUT =================
    username = username.trim();

    /* ================= FINANCE ACCOUNT (environment) =================
       Doravo Finance is defined by environment variables (utils/financeAccount.js), not by a
       database row. Its username is reserved: it is answered here and never looked up in any
       school's tables, so a school cannot shadow it, and a wrong password never falls through. */
    if (FA.isFinanceUsername(username)) {
      if (!(await FA.checkPassword(username, password))) {
        auditLogin(req, "failed", { username, role: "finance", source: "Env", tenant: FA.homeTenant(listTenantKeys()), detail: { reason: "bad_password" } });
        return res.status(401).json({ message: "Invalid username or password" });
      }
      const home = FA.homeTenant(listTenantKeys());
      if (FA.mfaRequired()) {
        const mfaToken = jwt.sign({ envFinance: true, tenant: home, mfaPending: true }, process.env.JWT_SECRET || "doravo_core_secret", { expiresIn: "5m" });
        auditLogin(req, "mfa_challenged", { username, role: "finance", source: "Env", tenant: home, actorKey: `finance:${username}`, detail: { reason: "password_ok_mfa_required" } });
        return res.json({ mfaRequired: true, mfaToken });
      }
      const fu = FA.financeUser(home);
      const token = signSession({ id: null, username: fu.username, role: "finance", permissions: [], source: "Env", tenant: home, mustChangePassword: false, profileIncomplete: false }); // 1 day (finance)
      auditLogin(req, "success", { username: fu.username, name: fu.name, role: "finance", source: "Env", tenant: home, actorKey: `finance:${fu.username}`, detail: { via: "password" } });
      return res.json({ token, user: fu });
    }

    let user = null;
    let source = null;
    let tenant = null;

    /* ================= FIND THE ACCOUNT (update 49) =================
       utils/loginLookup.js: one query per school database, all schools at the same time, and the
       username must match EXACTLY, capital letters included ("Jane.W" is not "jane.w").
       The same username can exist in several schools (e.g. "admin"), so every school is still
       checked and only the one whose password matches is used. */
    let wantedTenant = String(req.body?.tenant || req.body?.school || "").trim().toLowerCase();
    const t0 = Date.now();
    /* update 52: the login directory (utils/tenancy) says which school(s) have this username, so only
       those are asked instead of every school. "assist" (default) still asks every school when the
       directory has no answer (or a stale one); "strict" never does. Details: utils/loginLookup.js signInLookup. */
    const REG = require("../utils/tenancy/registry").registry();
    /* update 53: a MINI SCHOOL (Finance > Schools > Mini schools) is signed in to as  username@<mini key>
       with the same password. Plain usernames never reach a mini school, so its copied accounts can
       never clash with the mock school's own accounts. */
    const at = username.lastIndexOf("@");
    if (at > 0 && REG.isMini(username.slice(at + 1).toLowerCase())) {
      wantedTenant = username.slice(at + 1).toLowerCase();
      username = username.slice(0, at);
      // update 60: a suspended school (e.g. a demo school whose days are over) says why
      if (REG.isSuspended && REG.isSuspended(wantedTenant)) {
        auditLogin(req, "denied", { username, tenant: wantedTenant, detail: { reason: "school_suspended" } });
        return res.status(403).json({ message: (REG.suspendNote && REG.suspendNote(wantedTenant)) || "This school's account is suspended. Contact Doravo support." });
      }
    }
    // update 57: a SHARED school (a real school inside a host school's database) is signed in to like any other
    // school, with the plain username; username@<key> works too. Trial mini schools still need @key.
    const allKeys = listTenantKeys().filter((k) => k === wantedTenant || !REG.isMini(k) || (REG.isShared && REG.isShared(k)));
    const found = await LL.signInLookup({ username, password, wantedTenant, keys: allKeys, getPool, sql, directory: REG, compare: bcrypt.compare });
    const lookupMs = Date.now() - t0;
    if (!found.chosen) {
      /* update 92: PARENTS sign in here too, with the phone number on their child's admission form and their
         password (1234 the first time, then their own). Only when no staff / student account matched.
         services/parents/password.js; the answer is { parent: true, sessions, mustChangePassword }. */
      const PW = require("../services/parents/password");
      if (found.status === 401 && PW.looksLikePhone(username)) {
        const out = await PW.passwordSignIn({ phone: username, password });
        if (out.status === 200) console.log("Parent sign-in:", { schools: out.body.sessions.length, mustChange: out.body.mustChangePassword });
        const p0 = out.body && out.body.sessions && out.body.sessions[0] && out.body.sessions[0].parent;
        auditLogin(req, out.status === 200 ? "success" : out.status === 401 ? "failed" : "denied", {
          username, name: p0 && p0.name, role: "parent", source: "parent_accounts",
          actorKey: p0 ? `parent:${p0.id}:${p0.phone}` : `parent:${username}`,
          tenant: out.body && out.body.sessions && out.body.sessions[0] ? out.body.sessions[0].tenant : undefined,
          detail: { via: "phone_password", schools: out.body && out.body.sessions ? out.body.sessions.length : 0 },
        });
        return res.status(out.status).json(out.body);
      }
      auditLogin(req, found.status === 401 ? "failed" : "denied", { username, detail: { reason: "no_matching_account", status: found.status } });
      return res.status(found.status).json({ message: found.message });
    }
    const chosen = found.chosen;

    user = await LL.loadAccount({ getPool, tenant: chosen.tenant, source: chosen.source, id: chosen.id });
    if (!user) {
      auditLogin(req, "failed", { username, source: chosen.source, tenant: chosen.tenant, detail: { reason: "account_not_loaded" } });
      return res.status(401).json({ message: "Invalid username or password" });
    }
    source = chosen.source;
    tenant = chosen.tenant;
    console.log("Lookup result:", { username, found: true, source, tenant, schools: allKeys.length, asked: found.asked, directory: REG.mode(), lookupMs, totalMs: Date.now() - t0 });
    /* ================= ROLE SYSTEM =================
       Four account tiers exist in the Users table now:
       "admin" (full access, every page), "sub_admin" and
       "sub_admin_2" (limited admin capabilities AND limited to
       whichever pages were granted at setup — two independent,
       equally-capable tiers), and "module_admin" (FULL admin
       capabilities, same as "admin", but still limited to whichever
       pages were granted at setup — see authMiddleware.js's
       authorize()/requirePage() for exactly how each tier is
       enforced). Any legacy "staff" rows are migrated to
       "sub_admin" on server boot (ensureSchema), but the
       fallback below covers it defensively too. */
    let role = "user";
    let permissions = [];

    if (source === "Students") {
      role = "student";
    } 
    else if (source === "Teachers") {
      role = "teacher";
    } 
    else {
      const dbRole = (user.role || "").toLowerCase();

      if (dbRole === "admin") role = "admin";
      else if (dbRole === "sub_admin" || dbRole === "staff") role = "sub_admin";
      else if (dbRole === "sub_admin_2") role = "sub_admin_2";
      // "module_admin" — full admin CAPABILITIES (see authMiddleware.js's
      // authorize() bypass), but page access is limited by its own
      // permissions list, same as the sub_admin tiers just above.
      else if (dbRole === "module_admin") role = "module_admin";
      // "finance" — Doravo Finance (wallet/credit-ledger system).
      // Deliberately NOT given the authorize() admin bypass anywhere —
      // see middleware/financeAuth.js's financeOnly, which every
      // routes/finance.js endpoint uses instead of authorize("finance").
      // A Users row with role "finance" is NOT honoured any more: the finance account lives only
      // in the environment (utils/financeAccount.js), so a database edit can never create one.
      else if (dbRole === "finance") {
        auditLogin(req, "failed", { username, name: user.name, role: "finance", source, tenant, actorKey: `${source}:${user.id}`, detail: { reason: "db_finance_row_rejected" } });
        return res.status(401).json({ message: "Invalid username or password" });
      }

      if (role === "sub_admin" || role === "sub_admin_2" || role === "module_admin") {
        try {
          const parsed = JSON.parse(user.permissions || "[]");
          permissions = Array.isArray(parsed) ? parsed : [];
        } catch {
          permissions = [];
        }
      }
    }

    /* ================= TOKEN =================
       profileIncomplete only ever applies to students (see
       Students.profileCompleted in ensureSchema.js) — it drives the
       "complete your profile" step shown right after their first
       forced password change. */
    const mustChangePassword = !!user.mustChangePassword;
    const profileIncomplete = source === "Students" && !user.profileCompleted;
    let secondaryRoles = [];
    let accountRoles = [];
    if (source === "Teachers") {
      const eff = await teacherRolesFor(await getPool(tenant), user.id);
      permissions = eff.pages || [];
      secondaryRoles = (eff.roles || []).map((r) => r.key);
      accountRoles = eff.roles || [];
    }

    // Students and teachers: 30-day sliding sign-in (the installed app); everyone else: 1 day. utils/sessionToken.js
    const token = signSession({
      id: user.id,
      username: user.username,
      role,
      permissions,
      secondaryRoles,
      accountRoles,
      source,
      tenant,
      mustChangePassword,
      profileIncomplete,
      isMaster: !!user.isMaster,
      pwv: pwvOf(user.password),
    });

    /* update 58: a NEW school's admin fills in the school setup first (utils/schoolSetup.js). Only shared
       and trial mini schools can need it, so other schools pay no extra query. */
    /* update 62: a demo school whose days are over: only its admin signs in, to the page where they make it a real
       school or delete it (pages/DemoSchool.jsx); teachers, students and other staff are told it has ended. */
    const demoEnded = !!(REG.isLocked && REG.isLocked(tenant));
    if (demoEnded && !(role === "admin" && source === "Users")) {
      auditLogin(req, "denied", { username: user.username, name: user.name, role, source, tenant, actorKey: `${source}:${user.id}`, detail: { reason: "demo_ended" } });
      return res.status(403).json({ code: "DEMO_ENDED", message: `${(REG.lockNote && REG.lockNote(tenant)) || "This demo school has ended."} Ask your school admin.` });
    }

    /* update 68: a school paused for an unpaid Doravo subscription: only its admin signs in, to pay */
    try {
      const B = require("../utils/billing/service");
      const st = await B.billing().stateOf(tenant, await getPool(tenant));
      const stop = B.loginDecision(st.stage, { role, isMaster: !!user.isMaster, source });
      if (stop) {
        auditLogin(req, "denied", { username: user.username, name: user.name, role, source, tenant, actorKey: `${source}:${user.id}`, detail: { reason: "billing_paused", code: stop.code } });
        return res.status(stop.status).json({ code: stop.code, message: stop.message });
      }
    } catch { /* fails open */ }

    let setupRequired = false;
    if (role === "admin" && source === "Users" && REG.isMini && REG.isMini(tenant)) { // update 59: trial mini schools too
      try { setupRequired = await require("../utils/schoolSetup").isRequired(await getPool(tenant)); } catch { setupRequired = false; }
    }

    /* ================= RESPONSE ================= */
    auditLogin(req, "success", { username: user.username, name: user.name, role, source, tenant, actorKey: `${source}:${user.id}`, detail: { via: "password", setupRequired: !!setupRequired, demoEnded: !!demoEnded } });
    return res.json({
      token,
      user: {
        id: user.id,
        username: user.username,
        name: user.name || "",
        role,
        permissions,
        secondaryRoles,
        accountRoles,
        source,
        tenant,
        subject: user.subject || null,
        photoUrl: user.photoUrl || null,
        mustChangePassword,
        profileIncomplete,
        isMaster: !!user.isMaster,
        setupRequired: demoEnded ? false : setupRequired,
        demoEnded,
      }
    });

  } catch (err) {
    console.log("LOGIN ERROR:", err);
    return res.status(500).json({
      message: "Server error"
    });
  }
});

/* =========================================================
   REPORT LINK — open a student's report form without a password
   The link token (utils/reportLink.js) arrives as a Bearer token, so
   server.js's DB middleware already routes the request to the right
   school's database from its `tenant` claim. It is swapped here for a
   2-hour, REPORT-ONLY student session (see authMiddleware.js). Public,
   so it is rate-limited per IP.
========================================================= */
const reportLinkHits = new Map(); // ip -> [timestamps]
router.post("/report-link", async (req, res) => {
  try {
    const now = Date.now();
    const ip = req.ip || req.headers["x-forwarded-for"] || "unknown";
    const recent = (reportLinkHits.get(ip) || []).filter((t) => now - t < 60_000);
    if (recent.length >= 30) return res.status(429).json({ message: "Too many attempts. Please wait a minute and try again." });
    recent.push(now);
    reportLinkHits.set(ip, recent);
    if (reportLinkHits.size > 5000) reportLinkHits.clear();

    const { verifyReportLink, signReportSession } = require("../utils/reportLink");
    const header = req.headers.authorization || "";
    const linkToken = header.startsWith("Bearer ") ? header.slice(7) : String(req.body?.token || "");
    let link;
    try {
      link = verifyReportLink(linkToken);
    } catch (e) {
      const expired = e.name === "TokenExpiredError";
      return res.status(401).json({
        expired,
        message: expired ? "This link has expired. Please ask your school for a new one." : "This link is not valid.",
      });
    }

    const tenant = link.tenant || "default";
    const pool = await getPool(tenant);
    const r = await pool.request().input("id", link.sid).query(
      `SELECT * FROM Students WHERE id = @id`
    );
    const student = r.recordset[0];
    if (!student) return res.status(404).json({ message: "This student record could not be found." });

    // Report Download Link → "When can students download?": window + what is on offer.
    const { checkDownload, publicView } = require("../utils/downloadAccess");
    const gate = await checkDownload(pool, "any");
    if (!gate.ok) return res.status(gate.status).json({ code: gate.code, message: gate.message });

    return res.json({
      token: signReportSession({ student, tenant, mode: gate.access.mode, src: "link" }),
      downloads: publicView(gate.access),
      user: {
        id: student.id, username: student.username, name: student.name || "", role: "student",
        source: "Students", tenant, photoUrl: student.photoUrl || null, reportLinkSession: true,
      },
    });
  } catch (err) {
    console.log("REPORT LINK ERROR:", err);
    return res.status(500).json({ message: "Could not open this link. Please try again." });
  }
});

/* =========================================================
   TRANSCRIPT LINK — a student downloads their own transcript PDF
   GET with the link token as a Bearer token (so server.js's DB middleware
   picks the right school database from its `tenant` claim). Returns the PDF.
   Public + rate-limited (shares the report-link limiter above).
========================================================= */
/* Shared by the PDF download and the on-screen view below: rate limit, verify the link token, pick the school's
   database from it, and apply the open/close window. Sends the error response itself and returns null when it fails. */
const openTranscriptLink = async (req, res) => {
  const now = Date.now();
  const ip = req.ip || req.headers["x-forwarded-for"] || "unknown";
  const recent = (reportLinkHits.get(ip) || []).filter((t) => now - t < 60_000);
  if (recent.length >= 30) { res.status(429).json({ message: "Too many attempts. Please wait a minute and try again." }); return null; }
  recent.push(now);
  reportLinkHits.set(ip, recent);

  const { verifyTranscriptLink } = require("../utils/reportLink");
  const header = req.headers.authorization || "";
  let link;
  try {
    link = verifyTranscriptLink(header.startsWith("Bearer ") ? header.slice(7) : "");
  } catch (e) {
    const expired = e.name === "TokenExpiredError";
    res.status(401).json({
      expired,
      message: expired ? "This link has expired. Please ask your school for a new one." : "This link is not valid.",
    });
    return null;
  }

  const pool = await getPool(link.tenant || "default");
  // Student fees: a transcript can be paused while fees are overdue (Fees ▸ Locks & notices).
  const { checkFeesCleared } = require("../middleware/feeLock");
  const feeBlock = await checkFeesCleared({ pool, tenant: link.tenant || "default", studentId: link.sid, feature: "transcripts" });
  if (feeBlock) { res.status(402).json(feeBlock); return null; }
  const { checkDownload } = require("../utils/downloadAccess");
  // A link the school sent for ONE student's transcript obeys the open/close window only (not the "what is offered" button).
  const gate = await checkDownload(pool, "any");
  if (!gate.ok) { res.status(gate.status).json({ code: gate.code, message: gate.message }); return null; }
  return { link, pool, gate };
};

const transcriptLinkOptions = ({ link, gate }) => ({
  scope: "student", studentId: Number(link.sid), examId: link.exam || null,
  requirePhoto: gate.access?.requirePhoto !== false, allowedExamIds: gate.access?.transcriptExamIds,
});
const transcriptLinkFailure = (res, result) => res.status(result.status).json({
  code: result.code,
  message: result.status === 404 ? "Your transcript isn't available yet — no released marks were found." : result.message,
});

// The transcript as data — the page draws it on screen like a report card, with the Download button on top.
// Nothing is logged here: viewing is not downloading (the PDF route below records the download).
router.get("/transcript-link/view", async (req, res) => {
  try {
    const ctx = await openTranscriptLink(req, res);
    if (!ctx) return;
    const { buildTranscripts } = require("../controllers/transcript.controller");
    const result = await buildTranscripts(ctx.pool, { ...transcriptLinkOptions(ctx), view: true });
    if (!result.ok) return transcriptLinkFailure(res, result);
    res.setHeader("Cache-Control", "no-store");
    return res.json({ filename: result.filename, ...result.view });
  } catch (err) {
    console.log("TRANSCRIPT LINK VIEW ERROR:", err);
    return res.status(500).json({ message: "Could not prepare your transcript. Please try again." });
  }
});

// The PDF itself (the Download button).
router.get("/transcript-link", async (req, res) => {
  try {
    const ctx = await openTranscriptLink(req, res);
    if (!ctx) return;
    const { link, pool } = ctx;
    const { buildTranscripts } = require("../controllers/transcript.controller");
    const { sendPdfBuffer } = require("../utils/reportExport");
    // the learner's own transcript is registered like any other (verification code + QR code)
    const issuer = { pool, tenant: req.tenant || (link && link.tenant) || "default", user: { id: null, role: "student" }, get: (h) => req.get(h), protocol: req.protocol };
    const result = await buildTranscripts(pool, { ...transcriptLinkOptions(ctx), issuer });
    if (!result.ok) return transcriptLinkFailure(res, result);
    try {
      const { logDownload } = require("../utils/downloadAccess");
      const sr = await pool.request().input("id", Number(link.sid)).query(`SELECT id, name, username, studentClass FROM Students WHERE id = @id`);
      await logDownload(pool, { student: sr.recordset[0] || { id: Number(link.sid) }, kind: "transcript", method: "transcript-pdf", source: "transcript-link", req });
    } catch (e) { /* history is best-effort */ }
    return sendPdfBuffer(res, result.buffer, result.filename);
  } catch (err) {
    console.log("TRANSCRIPT LINK ERROR:", err);
    return res.status(500).json({ message: "Could not prepare your transcript. Please try again." });
  }
});

/* =========================================================
   FINANCE MFA — VERIFY
   Exchanges the short-lived mfaToken from the login response above
   (issued only when role === "finance" && Users.mfaEnabled) plus the
   current 6-digit authenticator code for a real, full access token —
   otherwise identical in shape to what /login itself returns, so the
   frontend's existing login-success handling (store token, store
   user, navigate by role) works unchanged for the MFA path too.
========================================================= */
router.post("/finance-mfa/verify", loginGuard, async (req, res) => {
  try {
    const { mfaToken, code } = req.body || {};
    if (!mfaToken || !code) {
      return res.status(400).json({ message: "mfaToken and code are required" });
    }

    let decoded;
    try {
      decoded = jwt.verify(mfaToken, process.env.JWT_SECRET || "doravo_core_secret");
    } catch {
      auditLogin(req, "failed", { role: "finance", source: "Env", detail: { reason: "mfa_challenge_expired" } });
      return res.status(401).json({ message: "MFA challenge expired — please log in again" });
    }
    if (!decoded?.mfaPending || !decoded?.envFinance || !decoded?.tenant || !FA.isConfigured() || !FA.mfaRequired()) {
      auditLogin(req, "failed", { role: "finance", source: "Env", tenant: decoded?.tenant, detail: { reason: "mfa_challenge_invalid" } });
      return res.status(401).json({ message: "Invalid MFA challenge" });
    }
    if (!FA.checkMfaCode(code)) {
      auditLogin(req, "failed", { role: "finance", source: "Env", tenant: decoded.tenant, detail: { reason: "mfa_code_wrong" } });
      return res.status(401).json({ message: "Incorrect or expired code" });
    }

    // Same claim shape /login issues for the finance role, so nothing downstream needs to know
    // this token came via the MFA step.
    const fu = FA.financeUser(decoded.tenant);
    const token = signSession({ id: null, username: fu.username, role: "finance", permissions: [], source: "Env", tenant: fu.tenant, mustChangePassword: false, profileIncomplete: false }); // 1 day (finance)
    auditLogin(req, "success", { username: fu.username, name: fu.name, role: "finance", source: "Env", tenant: fu.tenant, actorKey: `finance:${fu.username}`, detail: { via: "mfa" } });
    return res.json({ token, user: fu });
  } catch (err) {
    console.log("FINANCE MFA VERIFY ERROR:", err);
    return res.status(500).json({ message: "Server error" });
  }
});

/* =========================================================
   CHANGE PASSWORD (ALL USERS - Users / Students / Teachers)
   Works for whichever table the logged-in account came from,
   identified by req.user.source set by the protect middleware
   from the JWT issued at login.
========================================================= */
router.put("/change-password", protect, async (req, res) => {
  try {
    const { oldPassword, newPassword } = req.body;

    if (!oldPassword || !newPassword) {
      return res.status(400).json({
        message: "Old password and new password are required",
      });
    }

    if (String(newPassword).length < 6) {
      return res.status(400).json({
        message: "New password must be at least 6 characters",
      });
    }

    if (req.user.source === "Env") {
      return res.status(403).json({ message: "This account's password is set by the server configuration and cannot be changed here." });
    }

    const table = SOURCE_TABLE[req.user.source];

    if (!table) {
      return res.status(400).json({
        message: "Unable to determine account type for this user",
      });
    }

    // req.pool is already resolved to this account's tenant DB by
    // server.js's DB middleware (it reads the same `tenant` claim off
    // this request's JWT), so no separate tenant lookup is needed here.
    const pool = req.pool;

    const userRes = await pool.request()
      .input("id", sql.Int, req.user.id)
      .query(`SELECT * FROM ${table} WHERE id = @id`);

    const account = userRes.recordset[0];

    if (!account || !account.password) {
      return res.status(404).json({ message: "Account not found" });
    }

    const isMatch = await bcrypt.compare(oldPassword, account.password);

    if (!isMatch) {
      return res.status(401).json({ message: "Old password is incorrect" });
    }

    const hashed = await bcrypt.hash(newPassword, 10);

    await pool.request()
      .input("id", sql.Int, req.user.id)
      .input("password", sql.NVarChar, hashed)
      .query(`UPDATE ${table} SET password = @password, mustChangePassword = 0 WHERE id = @id`);

    /* ================= REISSUE TOKEN =================
       The old token still carries mustChangePassword: true baked in
       from login, and `protect` reads that claim straight off the
       token rather than re-querying the DB every request — so
       without a fresh token every subsequent call would still get
       blocked with PASSWORD_CHANGE_REQUIRED. Mint a new one here with
       the flag cleared (and profileIncomplete carried over for
       students) so the frontend can swap it in immediately. */
    const profileIncomplete =
      req.user.source === "Students" && !account.profileCompleted;
    let effPermissions = req.user.permissions;
    let effSecondaryRoles = req.user.secondaryRoles || [];
    let effAccountRoles = req.user.accountRoles || [];
    if (req.user.source === "Teachers") {
      const eff = await teacherRolesFor(pool, account.id);
      effPermissions = eff.pages || [];
      effSecondaryRoles = (eff.roles || []).map((r) => r.key);
      effAccountRoles = eff.roles || [];
    }

    // The old password was just typed, so this also counts as a fresh confirmation (auth_time = now).
    const newToken = signSession({
      id: account.id,
      username: account.username,
      role: req.user.role,
      permissions: effPermissions,
      secondaryRoles: effSecondaryRoles,
      accountRoles: effAccountRoles,
      source: req.user.source,
      tenant: req.user.tenant,
      mustChangePassword: false,
      profileIncomplete,
      isMaster: !!req.user.isMaster,
      pwv: pwvOf(hashed), // this phone keeps its sign-in; every other device ends at its next refresh
    });

    let setupRequired = false; // update 58: see the login answer
    if (req.user.role === "admin" && req.user.source === "Users") {
      try { setupRequired = await require("../utils/schoolSetup").isRequired(req.pool); } catch { setupRequired = false; }
    }

    return res.json({
      message: "Password updated successfully",
      token: newToken,
      user: {
        id: account.id,
        username: account.username,
        name: account.name || "",
        role: req.user.role,
        permissions: effPermissions,
        secondaryRoles: effSecondaryRoles,
        accountRoles: effAccountRoles,
        source: req.user.source,
        tenant: req.user.tenant,
        subject: account.subject || null,
        photoUrl: account.photoUrl || null,
        mustChangePassword: false,
        profileIncomplete,
        setupRequired,
        demoEnded: (() => { try { const R = require("../utils/tenancy/registry").registry(); return !!(R.isLocked && R.isLocked(req.user.tenant)); } catch { return false; } })(), // update 62
      },
    });

  } catch (err) {
    console.log("CHANGE PASSWORD ERROR:", err);
    return res.status(500).json({ message: "Server error" });
  }
});

/* =========================================================
   KEEP SIGNED IN — sliding 30-day session (students + teachers)
   The installed app calls this while online (at most a few times a
   day). It swaps the current token for a fresh 30-day one WITHOUT
   moving auth_time, so the "confirm it's you" rules keep counting
   from the last real password / fingerprint entry. The account must
   still exist. Every other role keeps its 1-day token (403).
========================================================= */
router.post("/refresh", protect, async (req, res) => {
  try {
    const u = req.user;
    if (!isLongSessionRole(u.role) || u.examOnly) {
      return res.status(403).json({ code: "REFRESH_NOT_ALLOWED", message: "This account signs in every day." });
    }
    const table = SOURCE_TABLE[u.source];
    if (!table || !u.id) return res.status(401).json({ message: "Please sign in again." });
    const r = await req.pool.request().input("id", sql.Int, u.id)
      .query(`SELECT * FROM ${table} WHERE id = @id`);
    const account = r.recordset[0];
    if (!account) return res.status(401).json({ message: "Please sign in again." });
    // Password changed or reset since this token was issued (lost / shared phone): end the long sign-in here.
    const pwv = pwvOf(account.password);
    if (u.pwv && pwv && u.pwv !== pwv) {
      return res.status(401).json({ code: "PASSWORD_CHANGED", message: "Your password was changed. Sign in again with the new password." });
    }
    const mustChangePassword = !!account.mustChangePassword;
    const profileIncomplete = u.source === "Students" && !account.profileCompleted;
    let effPermissions = u.permissions;
    let effSecondaryRoles = u.secondaryRoles || [];
    let effAccountRoles = u.accountRoles || [];
    if (u.source === "Teachers") {
      const eff = await teacherRolesFor(req.pool, u.id);
      effPermissions = eff.pages || [];
      effSecondaryRoles = (eff.roles || []).map((r) => r.key);
      effAccountRoles = eff.roles || [];
    }
    const token = signSession({
      id: u.id, username: u.username, role: u.role, permissions: effPermissions, secondaryRoles: effSecondaryRoles, accountRoles: effAccountRoles, source: u.source,
      tenant: u.tenant, mustChangePassword, profileIncomplete, isMaster: !!u.isMaster, pwv,
    }, { authTime: u.auth_time });
    return res.json({ token, authTime: u.auth_time, expiresIn: LONG_TTL_S, permissions: effPermissions, secondaryRoles: effSecondaryRoles, accountRoles: effAccountRoles });
  } catch (err) {
    console.log("REFRESH ERROR:", err);
    return res.status(500).json({ message: "Server error" });
  }
});

/* =========================================================
   CONFIRM IT'S YOU — password (fingerprint / face: routes/passkey.js)
   Asked by the app before a critical action, or for any change once
   the last confirmation is more than 12 hours old. On success the
   same session is reissued with auth_time = now. Failed attempts are
   limited like sign-in (10 per account per 10 minutes).
========================================================= */
const reauthKey = (u) => `reauth:${u.tenant || "default"}:${u.source}:${u.id}`;
router.post("/reauth", protect, async (req, res) => {
  try {
    const u = req.user;
    if (u.examOnly) return res.status(403).json({ message: "Not available during an exam session." });
    const t = Date.now();
    const key = reauthKey(u);
    if (recentFails(key, t).length >= LOGIN_MAX_PER_USER) {
      return res.status(429).json({ message: "Too many wrong attempts. Please wait 10 minutes and try again." });
    }
    const password = String(req.body?.password || "");
    if (!password) return res.status(400).json({ message: "Enter your password." });

    let ok = false;
    let pwv = u.pwv;
    if (u.source === "Env") {
      ok = FA.isFinanceUsername(u.username) && (await FA.checkPassword(u.username, password));
    } else {
      const table = SOURCE_TABLE[u.source];
      if (!table || !u.id) return res.status(400).json({ message: "Unable to determine account type for this user" });
      const r = await req.pool.request().input("id", sql.Int, u.id).query(`SELECT * FROM ${table} WHERE id = @id`);
      const account = r.recordset[0];
      if (!account || !account.password) return res.status(401).json({ message: "Please sign in again." });
      ok = await bcrypt.compare(password, account.password);
      pwv = pwvOf(account.password);
    }
    if (!ok) {
      loginFails.set(key, [...recentFails(key, t), t]);
      return res.status(400).json({ code: "WRONG_PASSWORD", message: "That password is not correct." });
    }
    loginFails.delete(key);
    let effPermissions = u.permissions;
    let effSecondaryRoles = u.secondaryRoles || [];
    let effAccountRoles = u.accountRoles || [];
    if (u.source === "Teachers" && req.pool) {
      const eff = await teacherRolesFor(req.pool, u.id);
      effPermissions = eff.pages || [];
      effSecondaryRoles = (eff.roles || []).map((r) => r.key);
      effAccountRoles = eff.roles || [];
    }
    const token = signSession({
      id: u.id, username: u.username, role: u.role, permissions: effPermissions, secondaryRoles: effSecondaryRoles, accountRoles: effAccountRoles, source: u.source,
      tenant: u.tenant, mustChangePassword: u.mustChangePassword, profileIncomplete: u.profileIncomplete, isMaster: !!u.isMaster, pwv,
    });
    return res.json({ token, authTime: Math.floor(Date.now() / 1000), permissions: effPermissions, secondaryRoles: effSecondaryRoles, accountRoles: effAccountRoles });
  } catch (err) {
    console.log("REAUTH ERROR:", err);
    return res.status(500).json({ message: "Server error" });
  }
});

/* =========================================================
   CRITICAL-ACTION CHECK for things the browser does on its own
   (the official report card PDF is built on the phone). The page
   calls this first; it answers 401 REAUTH_REQUIRED when the person
   must confirm, then the page continues. ?action= names the action.
========================================================= */
router.post("/recent-auth", protect, (req, res, next) =>
  requireRecentAuth(String(req.body?.action || "critical").slice(0, 40))(req, res, next),
(req, res) => res.json({ ok: true }));

/* =========================================================
   ADMIN: RESET ANY ACCOUNT'S PASSWORD TO THE DEFAULT
   Body: { id, source } where source is "Users" | "Students" | "Teachers"
   (this is the same `source` value already used everywhere else,
   and is exactly what /api/records?type=... returns for each row).
   Sets mustChangePassword = 1 so the account is forced to pick its
   own password the next time it logs in.
========================================================= */
router.put("/admin/reset-password", protect, requirePage("Password Reset"), async (req, res) => {
  try {
    const { id, source } = req.body;
    const table = SOURCE_TABLE[source];

    if (!table || !id) {
      return res.status(400).json({
        message: "id and a valid source (Users, Students, or Teachers) are required",
      });
    }

    // req.pool is already resolved to this account's tenant DB by
    // server.js's DB middleware (it reads the same `tenant` claim off
    // this request's JWT), so no separate tenant lookup is needed here.
    const pool = req.pool;

    const check = await pool.request()
      .input("id", sql.Int, id)
      .query(`SELECT id, username FROM ${table} WHERE id = @id`);

    const account = check.recordset[0];

    if (!account) {
      return res.status(404).json({ message: "Account not found" });
    }

    // Round 8: anyone holding the "Password Reset" page could set the protected master account or the
    // school administrator to the known default and then sign in as them. Staff accounts are checked first.
    if (table === "Users") {
      const staff = (await pool.request().input("id", sql.Int, id)
        .query(`SELECT role, ISNULL(isMaster, 0) AS isMaster FROM Users WHERE id = @id`)).recordset[0] || {};
      if (staff.isMaster) {
        return res.status(403).json({ message: "This account is protected and can't be reset here." });
      }
      const targetRole = String(staff.role || "").toLowerCase();
      const callerRole = String(req.user?.role || "").toLowerCase();
      const isAdminRole = (r) => r === "admin" || r === "module_admin";
      if (isAdminRole(targetRole) && !isAdminRole(callerRole)) {
        return res.status(403).json({ message: "Only a school administrator can reset an administrator's password." });
      }
    }

    const hashed = await bcrypt.hash(DEFAULT_RESET_PASSWORD, 10);

    await pool.request()
      .input("id", sql.Int, id)
      .input("password", sql.NVarChar, hashed)
      .query(`UPDATE ${table} SET password = @password, mustChangePassword = 1 WHERE id = @id`);

    // A reset means the account may be compromised: forget its fingerprint/face devices too.
    try {
      await pool.request().input("s", sql.NVarChar(20), source).input("a", sql.Int, id)
        .query("IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='UserPasskeys' AND xtype='U') DELETE FROM UserPasskeys WHERE source=@s AND accountId=@a");
    } catch (e) { console.error("PASSKEY CLEAR ON RESET ERROR:", e.message); }

    return res.json({
      message: "Password reset to default",
      username: account.username,
      defaultPassword: DEFAULT_RESET_PASSWORD,
    });

  } catch (err) {
    console.log("ADMIN RESET PASSWORD ERROR:", err);
    return res.status(500).json({ message: "Server error" });
  }
});

module.exports = router;