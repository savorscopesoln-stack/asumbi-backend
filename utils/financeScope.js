/* Bug hunt (update 37): keep the Doravo Finance account on the finance desk.

   Doravo Finance is a platform account (set up through environment variables). Its sign-in token
   still names a "home" tenant (FINANCE_HOME_TENANT, else "default"), and that is a real school's
   database. Most school routes only check "signed in and not a student", so the finance desk could
   read that school's student list, marks, report cards, staff profiles and even exam papers with
   their answer keys (GET /api/e-assessments/:id/questions sends correct answers to any non-student).

   Finance needs none of that. Its token may only reach the API areas that the finance desk and the
   app shell use. Anything else gets a 403. Every other role is untouched. */
const jwt = require("jsonwebtoken");

const FINANCE_API_PREFIXES = [
  "/api/auth",
  "/api/finance",
  "/api/tenant",
  "/api/market",          // the marketplace desk (market.js does its own role checks)
  "/api/live",            // the live-classes desk (live*.js do their own role checks)
  "/api/doc-shop/desk",   // update 41 fix: the Teacher Docs desk (routes/docShop.js: protect + financeOnly)
  "/api/festive",         // update 52 fix: Festive themes desk + the greeting line itself (routes/festive.js: /desk is protect + financeOnly, /public is public)
  "/api/billing/status",  // update 68: the app shell's subscription banner (Finance's billing desk itself is under /api/finance/billing)
  "/api/signup/desk",     // update 58: Finance > Online sign-up (routes/signup.js: protect + financeOnly)
  "/api/schools-registry", // update 52: Finance > Schools (routes/schoolsRegistry.js: protect + financeOnly)
  "/api/notifications",
  "/api/me",
  "/api/health",
  "/api/school-settings",
  "/api/portal-pages",
  "/api/website",
  "/api/exam-mode/status",
  "/api/app-devices",
  "/api/offline-exams/time",
  "/api/e-assessments/grading-system",
  "/api/e-assessments/health",
  "/api/e-assessments/public",
  "/api/ranks/titles",
  // public verification pages (no sign-in needed; listed so a signed-in finance user can open them too)
  "/api/lms-verify",
  "/api/fees-verify",
  "/api/doc-verify",
  "/api/fee-structure",
];

const allowedForFinance = (path) => {
  const p = String(path || "").split("?")[0].replace(/\/+$/, "").toLowerCase();
  return FINANCE_API_PREFIXES.some((pre) => p === pre || p.startsWith(pre + "/"));
};

const roleOf = (req) => {
  const h = req.headers && req.headers.authorization;
  if (!h || !h.startsWith("Bearer ")) return "";
  try {
    const d = jwt.verify(h.slice(7), process.env.JWT_SECRET || "doravo_core_secret");
    return String((d && d.role) || "").toLowerCase();
  } catch {
    return ""; // invalid/expired: `protect` rejects it on the route itself
  }
};

function financeScope(req, res, next) {
  const path = String(req.originalUrl || req.url || "");
  if (!path.toLowerCase().startsWith("/api/")) return next();
  if (roleOf(req) !== "finance") return next();
  if (allowedForFinance(path)) return next();
  return res.status(403).json({ message: "The Doravo Finance account can only open the finance desk." });
}

module.exports = { financeScope, allowedForFinance, FINANCE_API_PREFIXES };
