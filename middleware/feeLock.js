/**
 * requireFeesCleared("<feature>"[, { writesOnly }]) — closes a student feature while fees are overdue.
 *
 *   const { requireFeesCleared } = require("./middleware/feeLock");
 *   app.use("/api/student/main-exams", requireFeesCleared("exams"), mainExamsStudentRoutes);
 *   app.use("/api/leave-outs", protect, requireFeesCleared("leave", { writesOnly: true }), leaveOutRoutes);
 *
 * Feature keys: results, transcripts, exams, lms, meals, leave, council, practicum, registration
 * (services/studentFees/locks.js). Nothing is ever locked until the admin switches the
 * feature on in Fees ▸ Locks & notices, so wiring a route is safe by default.
 *
 * • Only students are affected; staff, admins and requests without a token pass straight through.
 * • Works before OR after `protect`: if req.user isn't set yet (a router that protects
 *   internally), the Bearer token is read here — an invalid token is simply passed on for the
 *   route's own `protect` to reject.
 * • writesOnly: GET/HEAD stay open (e.g. students can still see past leave-outs, only new
 *   requests are blocked).
 * • except: a RegExp tested against req.path for calls that must never be blocked — used so a
 *   student already sitting an exam can still autosave and submit (the lock stops new starts).
 * • A locked request gets HTTP 402 { code: "FEES_LOCKED", feature, message, balance, overdue };
 *   the frontend (feeLock.js interceptor + FeeLockGate) shows the "Fees overdue" page.
 * • If the fees tables can't be read the request is let through and logged: a database blip
 *   must never block a student mid-exam.
 * • Cost: the school's lock settings are cached for 30 s, so a feature that isn't locked costs
 *   no query at all; a student's own status is cached for 30 s too and cleared on payment.
 */
const jwt = require("jsonwebtoken");
const { createRepo } = require("../services/studentFees/repo");
const { createFeesService } = require("../services/studentFees/service");
const { FEATURE_KEYS, cleanFeatures, cacheGet, cacheSet } = require("../services/studentFees/locks");

const SETTINGS_KEY = "__settings";

function tokenUser(req) {
  const h = req.headers && req.headers.authorization;
  if (!h || !/^Bearer\s+/i.test(h)) return null;
  try {
    return jwt.verify(h.replace(/^Bearer\s+/i, ""), process.env.JWT_SECRET || "doravo_core_secret");
  } catch {
    return null;
  }
}

async function lockedFeatures(repo, tenant) {
  const hit = cacheGet(tenant, SETTINGS_KEY);
  if (hit) return hit;
  const s = await repo.getSettings();
  const value = cleanFeatures(s.lock_features);
  cacheSet(tenant, SETTINGS_KEY, value);
  return value;
}

function requireFeesCleared(feature, { writesOnly = false, except = null } = {}) {
  if (!FEATURE_KEYS.has(feature)) throw new Error(`requireFeesCleared: unknown feature "${feature}"`);
  return async function feeLockGuard(req, res, next) {
    if (req.method === "OPTIONS") return next();
    if (writesOnly && (req.method === "GET" || req.method === "HEAD")) return next();
    if (except && except.test(req.path || "")) return next();
    const user = req.user || tokenUser(req);
    if (!user || String(user.role || "").toLowerCase() !== "student" || !req.pool) return next();
    const studentId = Number(user.id);
    if (!Number.isInteger(studentId) || studentId <= 0) return next();
    const tenant = req.tenant || "default";
    try {
      const repo = createRepo(req.pool);
      // Locks act only on features the admin picked (a manual lock uses the same list).
      if (!(await lockedFeatures(repo, tenant)).includes(feature)) return next();
      const acc = await createFeesService({ repo, tenant }).access(studentId);
      if (acc.locked && acc.features.includes(feature)) {
        return res.status(402).json({
          code: "FEES_LOCKED",
          feature,
          message: acc.message,
          balance: acc.balance,
          overdue: acc.overdue,
          registration: acc.registration || null,
        });
      }
      return next();
    } catch (e) {
      if (!/Invalid object name/i.test(e.message)) console.error(`[fees] lock check failed (${feature}) — letting the request through:`, e.message);
      return next();
    }
  };
}

/**
 * checkFeesCleared({ pool, tenant, studentId, feature }) → null when allowed, or the 402 body when the
 * feature is paused for this student. For routes that don't carry a normal student login (a report-only
 * session or an emailed transcript link) and so can't use requireFeesCleared. Same rules, same fail-open:
 * if the fees tables can't be read the student is let through. `repo` may be injected for tests.
 */
async function checkFeesCleared({ pool, tenant = "default", studentId, feature, repo = null }) {
  const id = Number(studentId);
  if (!FEATURE_KEYS.has(feature) || !Number.isInteger(id) || id <= 0 || (!pool && !repo)) return null;
  try {
    const r = repo || createRepo(pool);
    if (!(await lockedFeatures(r, tenant)).includes(feature)) return null;
    const acc = await createFeesService({ repo: r, tenant }).access(id);
    if (acc.locked && acc.features.includes(feature)) {
      return { code: "FEES_LOCKED", feature, message: acc.message, balance: acc.balance, overdue: acc.overdue, registration: acc.registration || null };
    }
    return null;
  } catch (e) {
    if (!/Invalid object name/i.test(e.message)) console.error(`[fees] lock check failed (${feature}) — letting the request through:`, e.message);
    return null;
  }
}

module.exports = { requireFeesCleared, checkFeesCleared };
