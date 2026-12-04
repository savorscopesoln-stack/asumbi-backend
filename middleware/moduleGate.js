const jwt = require("jsonwebtoken");
const { getModuleStatus, isAllowed } = require("../utils/tenantModules");

/* =========================================================================
   MODULE GATE  (mount-level licence check, see utils/moduleRegistry.js)

     app.use("/api/meals", protect, moduleGate("boarding"), mealRoutes)
     app.use("/api/offline-exams", moduleGate("exams", { flag: "exams_offline", except: /^\/(sync|room)/ }), ...)

   Works before or after `protect` (like middleware/feeLock.js): it only acts on a request that carries a
   VALID login token, because only then is req.pool / req.tenant the school named in that token (server.js).
   Requests without one (public pages, payment callbacks, exam-room laptops and sync devices that use their
   own tokens) pass through to the route's own authentication, so a device is never checked against the
   wrong school's licence.

   Unlicensed -> 403 { code: "MODULE_NOT_LICENSED", module, flag }. The frontend shows the full
   "Not in your plan" page for it. Never deletes or hides data; switching the module back on restores access.
========================================================================= */
function verifiedUser(req) {
  if (req.user) return req.user;
  const h = req.headers && req.headers.authorization;
  if (!h || !/^Bearer\s+/i.test(h)) return null;
  try { return jwt.verify(h.replace(/^Bearer\s+/i, ""), process.env.JWT_SECRET || "doravo_core_secret"); } catch { return null; }
}

function moduleGate(moduleKey, { flag = null, writesOnly = false, except = null } = {}) {
  return async function moduleGuard(req, res, next) {
    if (req.method === "OPTIONS") return next();
    if (writesOnly && (req.method === "GET" || req.method === "HEAD")) return next();
    if (except && except.test(req.path || "")) return next();
    const user = verifiedUser(req);
    if (!user || !req.pool) return next();
    const status = await getModuleStatus(req.pool, req.tenant || user.tenant || "default", moduleKey);
    if (isAllowed(status, flag)) return next();
    return res.status(403).json({
      success: false,
      code: "MODULE_NOT_LICENSED",
      module: moduleKey,
      flag,
      message: "This feature is not included in your institution's plan. Please contact Doravo to add it.",
    });
  };
}

module.exports = { moduleGate };
