const jwt = require("jsonwebtoken");
const { findFeature, featureState } = require("../utils/moduleRegistry");
const { getDisabledPages } = require("../utils/tenantPageAccess");

/* =========================================================================
   FEATURE GATE  (update 13: one feature of a module switched off by Doravo Finance)

     app.use("/api/gate", protect, moduleGate("boarding"), featureGate("boarding", "gate"), gateRoutes)

   A feature (utils/moduleRegistry.js -> features) is off for a school when Finance has switched off every
   page of it (Modules & plan -> the feature's switch, stored in tenant_page_access). While it is off, its
   own API answers 403 { code: "FEATURE_OFF", module, feature } so the feature really stops, not just its
   menu entry. Same rules as moduleGate: only a request with a VALID login token is checked (devices and
   public requests go on to the route's own authentication), and a read error lets the request through
   (page switches fail OPEN, utils/tenantPageAccess.js). "Partly" off (only some pages switched off one
   by one in Page access) does not block the API, because the remaining pages still use it.
========================================================================= */
function verifiedUser(req) {
  if (req.user) return req.user;
  const h = req.headers && req.headers.authorization;
  if (!h || !/^Bearer\s+/i.test(h)) return null;
  try { return jwt.verify(h.replace(/^Bearer\s+/i, ""), process.env.JWT_SECRET || "doravo_core_secret"); } catch { return null; }
}

function featureGate(moduleKey, featureKey) {
  const feature = findFeature(moduleKey, featureKey);
  if (!feature) throw new Error(`featureGate: unknown feature ${moduleKey}.${featureKey}`);
  return async function featureGuard(req, res, next) {
    if (req.method === "OPTIONS") return next();
    const user = verifiedUser(req);
    if (!user || !req.pool) return next();
    let off = false;
    try { off = featureState(feature, await getDisabledPages(req.pool, req.tenant || user.tenant || "default")) === "off"; } catch { off = false; }
    if (!off) return next();
    return res.status(403).json({
      success: false,
      code: "FEATURE_OFF",
      module: moduleKey,
      feature: featureKey,
      message: `${feature.label} is switched off for your school. Please contact Doravo to switch it on.`,
    });
  };
}

module.exports = { featureGate };
