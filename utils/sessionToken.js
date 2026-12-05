/* =========================================================================
   SESSION TOKENS + RECENT SIGN-IN (update 8, "light app")

   WHO GETS WHAT
   ─────────────────────────────────────────────────────────
   - Students and teachers get a 30-day SLIDING sign-in, so the installed
     home-screen app opens straight into their portal. "Sliding" means each
     time the app is used online it swaps its token for a fresh 30-day one
     (POST /api/auth/refresh); 30 days without being used online and the
     token simply expires, so they sign in again.
   - Every other account (admins of every tier, Doravo Finance) keeps the
     1-day token, exactly as before.

   RECENT SIGN-IN (auth_time)
   ─────────────────────────────────────────────────────────
   Every session token carries `auth_time` (seconds): when the person last
   PROVED who they are (password, fingerprint / face / passkey). Refreshing
   the token keeps auth_time unchanged; only /auth/reauth (or a new sign-in)
   moves it forward. Long-session accounts are then asked to confirm again:
     - critical actions (paying fees, voting, marks, phone / email, official
       reports): if the last confirmation is older than CRITICAL_WINDOW_S;
     - anything that changes data: if the last confirmation is older than
       STALE_AFTER_S (12 hours).
   Reading (and the offline copy on the phone) never needs it.
   Tokens minted before this change have no auth_time: their `iat` is used.
========================================================================= */
const jwt = require("jsonwebtoken");

const LONG_SESSION_ROLES = new Set(["student", "teacher"]);
const LONG_TTL = "30d";
const SHORT_TTL = "1d";
const LONG_TTL_S = 30 * 24 * 3600;
const STALE_AFTER_S = 12 * 3600; // "anything when the last password entry is more than 12 hours old"
const CRITICAL_WINDOW_S = 15 * 60; // money, voting, phone / email, official reports
const MARKS_WINDOW_S = 60 * 60; // marks: one confirmation covers a marking sitting (many scripts / classes)

const SECRET = () => process.env.JWT_SECRET || "doravo_core_secret";
const nowS = () => Math.floor(Date.now() / 1000);

const roleOf = (v) => String(v || "").toLowerCase().trim();
const isLongSessionRole = (role) => LONG_SESSION_ROLES.has(roleOf(role));
const sessionTtl = (role) => (isLongSessionRole(role) ? LONG_TTL : SHORT_TTL);

/* Claims that are never copied into a refreshed token (jwt adds its own). */
const RESERVED = new Set(["iat", "exp", "nbf", "auth_time"]);

/** Sign a portal session. `authTime` (seconds) defaults to now = "just proved who they are". */
function signSession(claims, { authTime } = {}) {
  const at = Number.isFinite(Number(authTime)) && Number(authTime) > 0 ? Math.floor(Number(authTime)) : nowS();
  const clean = {};
  for (const [k, v] of Object.entries(claims || {})) if (!RESERVED.has(k) && v !== undefined) clean[k] = v;
  return jwt.sign({ ...clean, auth_time: at }, SECRET(), { expiresIn: sessionTtl(clean.role) });
}

/* Password fingerprint (update 8): a short one-way digest of the STORED bcrypt hash, carried in the
   session as `pwv`. It reveals nothing usable, but when the password is changed or reset the stored hash
   changes, so POST /auth/refresh refuses the old phone's token and the 30-day sign-in there ends. */
const pwvOf = (storedHash) => (storedHash ? require("crypto").createHash("sha256").update(String(storedHash)).digest("base64url").slice(0, 12) : undefined);

/** When the holder of this token last proved who they are (seconds). */
const authTimeOf = (u) => {
  const at = Number(u?.auth_time ?? u?.authTime);
  if (Number.isFinite(at) && at > 0) return at;
  const iat = Number(u?.iat);
  return Number.isFinite(iat) && iat > 0 ? iat : 0;
};

/* Seconds since the last confirmation. A session that went through `protect` always has auth_time or iat
   (jwt.sign stamps iat), so 0 only happens for a req.user built by hand (internal calls): treated as fresh. */
const ageOf = (u, now = nowS()) => { const at = authTimeOf(u); return at ? Math.max(0, now - at) : 0; };

/* Writes that must never be interrupted by the 12-hour rule:
   signing in / confirming / refreshing / signing out, the exam flow (an exam
   already needs its own exam password and must never stop mid-paper), offline
   exam sync, attendance check-in scans, marking notifications read, and the
   e-assessment answer traffic. */
const STALE_EXEMPT = [
  /^\/api\/auth(\/|$)/,
  /^\/api\/e-assessments\/(submit|exam-session|violation-photo|[^/]+\/(autosave|start-exam))(\/|$)/,
  /^\/api\/offline-exams(\/|$)/,
  /^\/api\/local-sync(\/|$)/,
  /^\/api\/notifications\/(read-all|[^/]+\/read)$/,
];

const isWrite = (method) => !["GET", "HEAD", "OPTIONS"].includes(String(method || "GET").toUpperCase());
const pathOf = (req) => String(req.originalUrl || req.url || "").split("?")[0].replace(/\/+$/, "") || "/";

const reauthBody = (reason, action) => ({
  success: false,
  code: "REAUTH_REQUIRED",
  reason, // "critical" | "stale"
  action: action || null,
  message: reason === "critical"
    ? "Please confirm it's you to continue."
    : "It's been a while since you last confirmed it's you. Please confirm to continue.",
});

/** The 12-hour rule, run inside `protect`. Returns a response body when the request must stop, else null. */
function staleCheck(req, now = nowS()) {
  const u = req.user || {};
  if (!isLongSessionRole(u.role) || u.examOnly) return null;
  if (!isWrite(req.method)) return null;
  const p = pathOf(req);
  if (STALE_EXEMPT.some((re) => re.test(p))) return null;
  return ageOf(u, now) > STALE_AFTER_S ? reauthBody("stale") : null;
}

/** Route middleware for critical actions. `when(req)` may narrow it (e.g. only when phone / email change). */
function requireRecentAuth(action, { within = CRITICAL_WINDOW_S, when } = {}) {
  return (req, res, next) => {
    const u = req.user || {};
    // Admin and finance sessions are 1-day tokens and keep their existing rules; an exam-only session was just
    // opened with the exam password.
    if (!isLongSessionRole(u.role) || u.examOnly) return next();
    if (typeof when === "function" && !when(req)) return next();
    if (ageOf(u) <= within) return next();
    return res.status(401).json(reauthBody("critical", action));
  };
}

module.exports = {
  LONG_SESSION_ROLES, LONG_TTL, SHORT_TTL, LONG_TTL_S, STALE_AFTER_S, CRITICAL_WINDOW_S, MARKS_WINDOW_S,
  isLongSessionRole, sessionTtl, signSession, pwvOf, authTimeOf, ageOf, staleCheck, requireRecentAuth,
  reauthBody, STALE_EXEMPT,
};
