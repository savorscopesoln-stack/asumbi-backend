/* =========================================================================
   PARENT SIGN-IN WITH A PASSWORD (update 92)
   Parents sign in on the NORMAL sign-in page (and in the Doravo app) with:
     username = a phone number written on a student's admission record (guardian 1 phone or its alternative,
                guardian 2, guardian 3; any format, compared on the last 9 digits)
     password = their own password, or 1234 (DEFAULT_PASSWORD) until they have set one.
   routes/auth.js POST /login tries this only when the username looks like a phone number and no staff /
   student account matched (the staff / student sign-in always wins).
   A parent signed in with 1234 MUST choose a new password before anything else works: protectParent answers
   403 PARENT_MUST_CHANGE to every parent route except POST /api/parent/auth/password.
   Changing the password signs the parent out everywhere else (revoked_at) and returns a fresh token.
   The school office can put a parent back to 1234 (Parents ▸ Parent sign-in): resetToDefault.
   10 wrong passwords for one number lock it for 30 minutes (on top of the sign-in page's own limits).
   One parent_accounts row per number per school; a parent with children in two schools signs in to every school
   whose password matches (the same number, the same password, normally).
========================================================================= */
const sql = require("mssql");
const I = require("./identity");

const DEFAULT_PASSWORD = "1234";
const MIN_LENGTH = 4;
const MAX_FAILS = 10;
const LOCK_MS = 30 * 60 * 1000;
const ROUNDS = 10;

const bcrypt = () => require("bcrypt");

/* Pure: does this sign-in name look like a phone number (and not a username)? */
function looksLikePhone(username) {
  const s = String(username || "").trim();
  if (!/^[+\d(][\d\s\-()]*$/.test(s)) return false;
  return !!I.phone9(s);
}

/* Pure: why a new password is not allowed, or null. */
function passwordProblem(pw, p9) {
  const s = String(pw || "");
  if (s.length < MIN_LENGTH) return `Choose a password of at least ${MIN_LENGTH} characters.`;
  if (s.length > 100) return "That password is too long.";
  if (s === DEFAULT_PASSWORD) return "Choose a password other than 1234.";
  const digits = s.replace(/\D/g, "");
  if (p9 && digits.length >= 9 && digits.slice(-9) === p9 && digits.length === s.length) return "Do not use your phone number as the password.";
  return null;
}

async function readAccount(pool, p9) {
  const r = await pool.request().input("p", sql.NVarChar(9), p9).query(`
    SELECT TOP 1 id, name, password_hash, must_change, fail_count, locked_until FROM parent_accounts WHERE phone9 = @p`);
  return (r.recordset || [])[0] || null;
}

/* The row must exist to count wrong passwords; it is created without last_seen_at (not "signed in"). */
async function ensureAccount(pool, p9, name, now) {
  const r = await pool.request().input("p", sql.NVarChar(9), p9).input("n", sql.NVarChar(150), name || null).input("t", sql.DateTime, new Date(now)).query(`
    IF NOT EXISTS (SELECT 1 FROM parent_accounts WHERE phone9 = @p)
      INSERT INTO parent_accounts (phone9, name, created_at) VALUES (@p, @n, @t);
    SELECT TOP 1 id, name, password_hash, must_change, fail_count, locked_until FROM parent_accounts WHERE phone9 = @p;`);
  return (r.recordset || [])[0] || null;
}

const mustChange = (acc) => !acc || !acc.password_hash || !!acc.must_change;

async function checkOne(pool, acc, password) {
  if (!acc || !acc.password_hash) return String(password) === DEFAULT_PASSWORD;
  try { return await bcrypt().compare(String(password), acc.password_hash); } catch { return false; }
}

/* POST /api/auth/login with a phone number. -> { status, body } like the staff sign-in.
   200 body: { parent: true, mustChangePassword, sessions: [{ token, tenant, school, parent, children }] } */
async function passwordSignIn({ phone, password, now = Date.now(), deps } = {}) {
  const d = deps || defaultDeps();
  const p9 = I.phone9(phone);
  const NO = { status: 401, body: { message: "Invalid username or password" } };
  if (!p9 || !password) return NO;
  let schools = [];
  try { schools = await d.schoolsFor(p9); } catch { schools = []; }
  if (!schools.length) return NO;

  const sessions = [];
  let locked = false;
  let change = false;
  for (const s of schools) {
    try {
      const name = s.children.find((k) => k.parent_name)?.parent_name || null;
      const acc = await ensureAccount(s.pool, p9, name, now);
      if (!acc) continue;
      if (acc.locked_until && new Date(acc.locked_until).getTime() > now) { locked = true; continue; }
      if (!(await checkOne(s.pool, acc, password))) {
        const fails = (Number(acc.fail_count) || 0) + 1;
        const lock = fails >= MAX_FAILS;
        await s.pool.request().input("id", sql.Int, acc.id).input("f", sql.Int, lock ? 0 : fails)
          .input("u", sql.DateTime, lock ? new Date(now + LOCK_MS) : null)
          .query(`UPDATE parent_accounts SET fail_count = @f, locked_until = @u WHERE id = @id`);
        if (lock) locked = true;
        continue;
      }
      const up = await I.upsertAccount(s.pool, p9, name, now);
      await s.pool.request().input("id", sql.Int, acc.id).query(`UPDATE parent_accounts SET fail_count = 0, locked_until = NULL WHERE id = @id`);
      const mc = mustChange(acc);
      if (mc) change = true;
      sessions.push({
        token: I.signParentToken({ pid: acc.id, p9, tenant: s.tenant }),
        tenant: s.tenant,
        school: await I.schoolInfo(s.pool),
        parent: { id: acc.id, name: (up && up.name) || acc.name || name, phone: I.display(p9) },
        children: s.children,
        mustChangePassword: mc,
      });
    } catch (e) {
      console.log("PARENT PASSWORD SIGN-IN ERROR:", s.tenant, e.message);
    }
  }
  if (!sessions.length) {
    if (locked) return { status: 429, body: { message: "Too many wrong passwords for this phone number. Wait 30 minutes, or ask the school office to reset your password." } };
    return NO;
  }
  return { status: 200, body: { parent: true, mustChangePassword: change, sessions } };
}

/* POST /api/parent/auth/password { current, password } (parent token). The current password is not asked
   while the parent still has 1234 / a reset (they have just typed it to sign in). */
async function changePassword(pool, parent, body = {}, now = Date.now(), tenant = "default") {
  const acc = await readAccount(pool, parent.p9);
  if (!acc) return { status: 401, body: { code: "PARENT_SIGNIN", message: "Please sign in again with your phone number." } };
  const forced = mustChange(acc);
  if (!forced && !(await checkOne(pool, acc, body.current || ""))) {
    return { status: 400, body: { message: "Your current password is not right." } };
  }
  const problem = passwordProblem(body.password, parent.p9);
  if (problem) return { status: 400, body: { message: problem } };
  const hash = await bcrypt().hash(String(body.password), ROUNDS);
  // revoked_at a second in the past: every older token stops working, the fresh one below keeps working
  await pool.request().input("id", sql.Int, acc.id).input("h", sql.NVarChar(200), hash)
    .input("t", sql.DateTime, new Date(now)).input("r", sql.DateTime, new Date(now - 1000))
    .query(`UPDATE parent_accounts SET password_hash = @h, must_change = 0, password_set_at = @t, fail_count = 0, locked_until = NULL, revoked_at = @r WHERE id = @id`);
  return {
    status: 200,
    body: { message: "Password saved. Use it next time you sign in.", token: I.signParentToken({ pid: acc.id, p9: parent.p9, tenant }) },
  };
}

/* The office: what the school knows about this number (for Parents ▸ Parent sign-in). */
async function accountStatus(pool, phone, now = Date.now()) {
  const p9 = I.phone9(phone);
  if (!p9) return { status: 400, body: { message: "Type a mobile number such as 0712 345 678." } };
  const children = await I.childrenOfPhone(pool, p9);
  if (!children.length) return { status: 404, body: { message: "No current student has this number on the admission form. Add it under Students ▸ Missing details." } };
  const acc = await readAccount(pool, p9);
  let state = "default";
  if (acc && acc.locked_until && new Date(acc.locked_until).getTime() > now) state = "locked";
  else if (acc && acc.password_hash && !acc.must_change) state = "own";
  const r = acc ? (await pool.request().input("id", sql.Int, acc.id).query(`SELECT last_seen_at, password_set_at FROM parent_accounts WHERE id = @id`)).recordset?.[0] : null;
  return {
    status: 200,
    body: {
      phone: I.display(p9),
      name: children.find((k) => k.parent_name)?.parent_name || (acc && acc.name) || null,
      children: children.map((k) => ({ id: k.id, name: k.name, admissionNo: k.admissionNo, studentClass: k.studentClass, relation: k.relation })),
      state, // default = still 1234 (or reset) · own = chose a password · locked = too many wrong passwords
      last_seen_at: (r && r.last_seen_at) || null,
      password_set_at: (r && r.password_set_at) || null,
    },
  };
}

/* The office puts a parent back to 1234 (must change it again) and signs them out everywhere. */
async function resetToDefault(pool, phone, now = Date.now()) {
  const p9 = I.phone9(phone);
  if (!p9) return { status: 400, body: { message: "Type a mobile number such as 0712 345 678." } };
  const children = await I.childrenOfPhone(pool, p9);
  if (!children.length) return { status: 404, body: { message: "No current student has this number on the admission form." } };
  const acc = await ensureAccount(pool, p9, children.find((k) => k.parent_name)?.parent_name || null, now);
  if (!acc) return { status: 500, body: { message: "Could not reset the password. Please try again." } };
  await pool.request().input("id", sql.Int, acc.id).input("t", sql.DateTime, new Date(now))
    .query(`UPDATE parent_accounts SET password_hash = NULL, must_change = 1, fail_count = 0, locked_until = NULL, revoked_at = @t WHERE id = @id`);
  return { status: 200, body: { message: `Password reset to ${DEFAULT_PASSWORD}. The parent signs in with ${I.display(p9)} and ${DEFAULT_PASSWORD}, then chooses a new password.` } };
}

/* Which schools (pools) have children for this number, with the portal on. */
function defaultDeps() {
  const keys = () => {
    const { listTenantKeys } = require("../../config/db");
    let REG = null;
    try { REG = require("../../utils/tenancy/registry").registry(); } catch { REG = null; }
    return listTenantKeys().filter((k) => !REG || !REG.isMini(k) || (REG.isShared && REG.isShared(k)));
  };
  return {
    schoolsFor: async (p9) => {
      const found = await Promise.all(keys().map(async (tenant) => {
        try {
          const pool = await require("../../config/db").getPool(tenant);
          if (!(await require("./settings").licensedParentSettings(pool, tenant)).portal_on) return null; // update 95: licence too
          const children = await I.childrenOfPhone(pool, p9);
          return children.length ? { tenant, pool, children } : null;
        } catch {
          return null;
        }
      }));
      return found.filter(Boolean);
    },
  };
}

module.exports = {
  DEFAULT_PASSWORD, MIN_LENGTH, MAX_FAILS, LOCK_MS,
  looksLikePhone, passwordProblem, mustChange, passwordSignIn, changePassword, accountStatus, resetToDefault, readAccount,
  defaultDeps, // update 96: forgot password finds the parent's schools the same way
};
