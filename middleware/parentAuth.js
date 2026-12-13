/* =========================================================================
   PARENT AUTH (update 90) — guards /api/parent/* and /api/student-fees/parent/*.
   A parent token (services/parents/identity.js) is the ONLY thing accepted here, and the staff/student
   `protect` refuses parent tokens, so the two kinds of sign-in can never be swapped.
   On each request the parent's children are looked up again from the admission records, so a number removed
   from a student's record stops working at once.
     req.parent = { id, p9, name, tenant, children: [...] }
   update 92: a parent still on the default password 1234 (or reset by the office) gets 403 PARENT_MUST_CHANGE
   everywhere, except where the guard is built with { allowMustChange: true } (POST /api/parent/auth/password).
   requireChild: :sid must be one of those children (else 404, the same answer as a student who does not exist).
========================================================================= */
const sql = require("mssql");
const I = require("../services/parents/identity");

const bearer = (req) => {
  const h = (req.headers && req.headers.authorization) || "";
  return h.startsWith("Bearer ") ? h.slice(7) : null;
};

function protectParent(deps = {}) {
  // update 95: licence-aware (an unlicensed Parent portal module counts as switched off)
  const getSettings = deps.getSettings || ((pool, tenant) => require("../services/parents/settings").licensedParentSettings(pool, tenant));
  // update 92: a parent still on 1234 (or reset by the office) can only change the password
  const allowMustChange = !!deps.allowMustChange;
  return async function parentGuard(req, res, next) {
    let d;
    try {
      d = I.verifyParentToken(bearer(req));
    } catch (e) {
      return res.status(401).json({ code: "PARENT_SIGNIN", expired: e && e.name === "TokenExpiredError", message: "Please sign in again with your phone number." });
    }
    if ((d.tenant || "default") !== (req.tenant || "default") || !req.pool) {
      return res.status(401).json({ code: "PARENT_SIGNIN", message: "Please sign in again with your phone number." });
    }
    try {
      const acc = (await req.pool.request().input("id", sql.Int, d.pid).input("p", sql.NVarChar(9), d.p9)
        .query(`SELECT TOP 1 id, phone9, name, revoked_at, last_seen_at, password_hash, must_change FROM parent_accounts WHERE id = @id AND phone9 = @p`)).recordset?.[0];
      if (!acc || (acc.revoked_at && d.iat * 1000 < new Date(acc.revoked_at).getTime())) {
        return res.status(401).json({ code: "PARENT_SIGNIN", message: "You were signed out. Please sign in again." });
      }
      const settings = await getSettings(req.pool, req.tenant || "default");
      if (!settings.portal_on) return res.status(403).json({ code: "PARENT_PORTAL_OFF", message: "The school has switched the parent portal off for now." });
      const children = await I.childrenOfPhone(req.pool, d.p9);
      if (!children.length) return res.status(401).json({ code: "PARENT_SIGNIN", message: "This number is no longer on any student's record. Please contact the school." });
      const mustChange = !acc.password_hash || !!acc.must_change;
      if (mustChange && !allowMustChange) {
        return res.status(403).json({ code: "PARENT_MUST_CHANGE", message: "Choose your own password first. 1234 is only for the first sign-in." });
      }
      req.parent = { must_change: mustChange, id: acc.id, p9: acc.phone9, name: acc.name || children.find((c) => c.parent_name)?.parent_name || null, tenant: req.tenant || "default", children, settings, last_seen_at: acc.last_seen_at };
      if (!acc.last_seen_at || Date.now() - new Date(acc.last_seen_at).getTime() > 5 * 60 * 1000) {
        req.pool.request().input("id", sql.Int, acc.id).query(`UPDATE parent_accounts SET last_seen_at = GETDATE() WHERE id = @id`).catch(() => {});
      }
      return next();
    } catch (e) {
      console.log("PARENT AUTH ERROR:", e.message);
      return res.status(500).json({ message: "Could not open the parent portal. Please try again." });
    }
  };
}

function requireChild(req, res, next) {
  const sid = Number.parseInt(req.params.sid, 10);
  const child = Number.isInteger(sid) && req.parent ? req.parent.children.find((c) => c.id === sid) : null;
  if (!child) return res.status(404).json({ message: "Student not found" });
  req.child = child;
  return next();
}

module.exports = { protectParent, requireChild, bearer };
