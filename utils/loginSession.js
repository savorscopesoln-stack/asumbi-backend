/* =========================================================================
   LOGIN SESSION (update 77) — the session a password-less sign-in issues.
   Used by fingerprint / face sign-in: website passkeys (routes/passkey.js) and the
   Android app's lock (routes/appBio.js). The same rules as the password login in routes/auth.js:
     • role and page permissions from the account row (finance rows are never honoured);
     • Doravo Finance never signs in this way (password + authenticator code only);
     • an account that must change its password signs in with the password first;
     • a demo school that has ended: only its admin (update 62);
     • a school paused for an unpaid subscription: only who the billing rules allow (update 68);
     • a new mini school's admin is sent to the school setup (update 58/59).
   Returns { status, body }: 200 with { token, user } like /api/auth/login, or an error body.
========================================================================= */
const { getPool } = require("../config/db");
const { signSession, pwvOf } = require("./sessionToken");

function roleOf(user, source) {
  if (source === "Students") return { role: "student", permissions: [] };
  if (source === "Teachers") return { role: "teacher", permissions: [] };
  const dbRole = String(user.role || "").toLowerCase();
  let role = "user";
  if (dbRole === "admin") role = "admin";
  else if (dbRole === "sub_admin" || dbRole === "staff") role = "sub_admin";
  else if (dbRole === "sub_admin_2") role = "sub_admin_2";
  else if (dbRole === "module_admin") role = "module_admin";
  else if (dbRole === "finance") role = "finance";
  let permissions = [];
  if (role === "sub_admin" || role === "sub_admin_2" || role === "module_admin") {
    try { const p = JSON.parse(user.permissions || "[]"); permissions = Array.isArray(p) ? p : []; } catch { permissions = []; }
  }
  return { role, permissions };
}

/** deps (tests): { registry, billing, schoolSetup, getPool } */
async function buildLogin({ tenant, source, user }, deps = {}) {
  if (!user) return { status: 401, body: { message: "Account not found." } };
  const { role, permissions } = roleOf(user, source);
  if (role === "finance") return { status: 403, body: { message: "Finance accounts must sign in with password and authenticator code." } };
  if (user.mustChangePassword) return { status: 403, body: { code: "MUST_CHANGE_PASSWORD", message: "Please sign in with your password once to set a new password." } };

  const REG = deps.registry || (() => { try { return require("./tenancy/registry").registry(); } catch { return {}; } })();
  const pool = deps.getPool || getPool;
  const demoEnded = !!(REG.isLocked && REG.isLocked(tenant));
  if (demoEnded && !(role === "admin" && source === "Users")) {
    return { status: 403, body: { code: "DEMO_ENDED", message: `${(REG.lockNote && REG.lockNote(tenant)) || "This demo school has ended."} Ask your school admin.` } };
  }
  try {
    const B = deps.billing || require("./billing/service");
    const st = await B.billing().stateOf(tenant, await pool(tenant));
    const stop = B.loginDecision(st.stage, { role, isMaster: !!user.isMaster, source });
    if (stop) return { status: stop.status, body: { code: stop.code, message: stop.message } };
  } catch { /* fails open, like the password login */ }

  let setupRequired = false;
  if (!demoEnded && role === "admin" && source === "Users" && REG.isMini && REG.isMini(tenant)) {
    try { setupRequired = await (deps.schoolSetup || require("./schoolSetup")).isRequired(await pool(tenant)); } catch { setupRequired = false; }
  }

  const profileIncomplete = source === "Students" && !user.profileCompleted;
  const token = signSession({
    id: user.id, username: user.username, role, permissions, source, tenant,
    mustChangePassword: false, profileIncomplete, isMaster: !!user.isMaster, pwv: pwvOf(user.password),
  });
  return {
    status: 200,
    body: {
      token,
      user: {
        id: user.id, username: user.username, name: user.name || "", role, permissions, source, tenant,
        subject: user.subject || null, photoUrl: user.photoUrl || null, mustChangePassword: false, profileIncomplete,
        isMaster: !!user.isMaster, setupRequired, demoEnded,
      },
    },
  };
}

module.exports = { buildLogin, roleOf };
