/* =========================================================================
   PARENT SIGN-IN (update 90)
   A parent is a phone number written on a student's admission record (guardian 1 phone, guardian 1
   alternative phone, guardian 2 phone, guardian 3 phone). Numbers are compared on their last 9 digits, so
   0712 345 678, +254712345678 and 254-712-345-678 are the same parent.

     1. POST /api/parent/auth/request-code { phone }
        Every school (database) is asked at the same time which students have this number. Each school that
        has some (and has the portal switched on) stores one 6-digit code and SHOWS IT IN THE CHILDREN'S
        STUDENT ACCOUNTS (app and web portal: a card at the top of every student page + a notification).
        No SMS (no cost). The child reads the code to the parent. The answer never says whether the number
        was found (nobody can probe numbers).
        Because the child sees the code, approving / declining leave needs a second code sent by SMS to the
        parent's own phone (services/parents/portal.js requestLeaveCode / decideLeave).
     2. POST /api/parent/auth/verify { phone, code }
        -> { sessions: [{ token, tenant, school, parent, children }] }, one per school (a parent with children
        in two schools on the same server gets both). Tokens: typ "parent", 30 days.
   Limits: code valid 10 minutes, 5 wrong tries, 60 s between codes, 5 codes an hour per number.
========================================================================= */
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const sql = require("mssql");

const PARENT_TYP = "parent";
const CODE_TTL_MS = 10 * 60 * 1000;
const RESEND_GAP_MS = 60 * 1000;
const MAX_TRIES = 5;
const MAX_PER_HOUR = 5;
const TOKEN_DAYS = 30;

const secret = () => process.env.JWT_SECRET || "doravo_core_secret";

/* Pure: any Kenyan way of writing a mobile number -> its last 9 digits ("712345678"), else null. */
function phone9(input) {
  const d = String(input || "").replace(/\D/g, "");
  if (d.length < 9 || d.length > 13) return null;
  const nine = d.slice(-9);
  if (!/^[17]\d{8}$/.test(nine)) return null; // Safaricom / Airtel / Telkom mobiles start 7xx or 1xx
  if (d.length === 10 && d[0] !== "0") return null;
  if (d.length === 12 && !d.startsWith("254")) return null;
  if (d.length === 11 || d.length === 13) return null;
  return nine;
}
const display = (p9) => (p9 ? `0${p9.slice(0, 3)} ${p9.slice(3, 6)} ${p9.slice(6)}` : "");
const masked = (p9) => (p9 ? `0${p9[0]}·· ··· ${p9.slice(-3)}` : "");

const makeCode = (rand = crypto.randomInt) => String(rand(0, 1000000)).padStart(6, "0");
const hashCode = (p9, code) => crypto.createHash("sha256").update(`doravo-parent:${p9}:${String(code).trim()}`).digest("hex");

/* SQL: a phone column reduced to its last 9 digits (spaces, dashes, plus signs and brackets removed). */
const last9 = (col) => `RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(ISNULL(${col}, N''), N' ', N''), N'-', N''), N'+', N''), N'(', N''), N')', N''), 9)`;

const GONE = ["graduated", "alumni", "left", "transferred", "expelled", "withdrawn", "inactive", "deleted"];

/* The students linked to this number in one school, with how the parent is related to each. */
async function childrenOfPhone(pool, p9) {
  if (!p9) return [];
  let rows = [];
  try {
    rows = (await pool.request().input("p", sql.NVarChar(9), p9).query(`
      IF OBJECT_ID(N'student_admission_details', N'U') IS NOT NULL
        SELECT s.id, s.name, s.admissionNo, s.studentClass, s.photoUrl, s.status,
               d.guardian1_name, d.guardian1_relationship, d.guardian2_name, d.guardian2_relationship, d.guardian3_name, d.guardian3_relationship,
               CASE WHEN ${last9("d.guardian1_phone")} = @p OR ${last9("d.guardian1_alt_phone")} = @p THEN 1
                    WHEN ${last9("d.guardian2_phone")} = @p THEN 2 ELSE 3 END AS which
        FROM student_admission_details d JOIN Students s ON s.id = d.student_id
        WHERE ${last9("d.guardian1_phone")} = @p OR ${last9("d.guardian1_alt_phone")} = @p OR ${last9("d.guardian2_phone")} = @p
           OR ${last9("d.guardian3_phone")} = @p
        ORDER BY s.name`)).recordset || [];
  } catch {
    return [];
  }
  return rows
    .filter((r) => !GONE.includes(String(r.status || "").trim().toLowerCase()))
    .map((r) => ({
      id: r.id, name: r.name, admissionNo: r.admissionNo || null, studentClass: r.studentClass || null, photoUrl: r.photoUrl || null,
      parent_name: r[`guardian${r.which || 1}_name`] || null,
      relation: r[`guardian${r.which || 1}_relationship`] || null,
    }));
}

async function schoolInfo(pool) {
  try {
    const s = (await pool.request().query(`SELECT TOP 1 schoolName, logoUrl, phone, email FROM SchoolSettings WHERE id = 1`)).recordset?.[0] || {};
    return { name: s.schoolName || "School", logoUrl: s.logoUrl || null, phone: s.phone || null, email: s.email || null };
  } catch {
    return { name: "School", logoUrl: null, phone: null, email: null };
  }
}

const signParentToken = ({ pid, p9, tenant }, days = TOKEN_DAYS) =>
  jwt.sign({ typ: PARENT_TYP, pid, p9, tenant: tenant || "default", role: "parent" }, secret(), { expiresIn: `${days}d` });

function verifyParentToken(token) {
  const d = jwt.verify(String(token || ""), secret());
  if (!d || d.typ !== PARENT_TYP || !d.pid || !d.p9) throw new Error("not a parent token");
  return d;
}

/* Which schools to ask: every configured school except trial mini schools (like the staff sign-in). */
function defaultTenantKeys() {
  const { listTenantKeys } = require("../../config/db");
  let REG = null;
  try { REG = require("../../utils/tenancy/registry").registry(); } catch { REG = null; }
  return listTenantKeys().filter((k) => !REG || !REG.isMini(k) || (REG.isShared && REG.isShared(k)));
}

const defaultDeps = () => ({
  keys: defaultTenantKeys,
  getPool: (k) => require("../../config/db").getPool(k),
  notifyUsers: (...a) => require("../../utils/notify").notifyUsers(...a),
  portalOn: async (pool) => (await require("./settings").getParentSettings(pool)).portal_on,
});

/* The schools (pools) where this number has children and the portal is on. */
async function schoolsFor(p9, deps) {
  const keys = await deps.keys();
  const found = await Promise.all(keys.map(async (tenant) => {
    try {
      const pool = await deps.getPool(tenant);
      if (!(await deps.portalOn(pool))) return null;
      const children = await childrenOfPhone(pool, p9);
      return children.length ? { tenant, pool, children } : null;
    } catch {
      return null;
    }
  }));
  return found.filter(Boolean);
}

const GENERIC = "If this number is on a student's admission form, a 6-digit code has been sent to your child's Doravo account. Ask your child to open the Doravo app or the student portal: the code is at the top of the page. No code? Ask the school office to check your number on the admission form.";

/* Who the child sees asking for the code: "Mary Otieno (Mother) · 07·· ··· 678". */
const parentLabel = (kid, p9) => `${kid.parent_name || "Your parent or guardian"}${kid.relation ? ` (${kid.relation})` : ""} · ${masked(p9)}`;

async function requestCode({ phone, now = Date.now(), deps = defaultDeps(), rand } = {}) {
  const p9 = phone9(phone);
  if (!p9) return { status: 400, body: { message: "Enter your phone number, like 0712 345 678." } };
  const schools = await schoolsFor(p9, deps);
  if (!schools.length) return { status: 200, body: { message: GENERIC, sent: true } };

  // limits, counted in every school that has this number
  for (const s of schools) {
    let row = null;
    try {
      row = (await s.pool.request().input("p", sql.NVarChar(9), p9).input("h", sql.DateTime, new Date(now - 3600000)).query(`
        SELECT MAX(sent_at) AS last_at, SUM(CASE WHEN sent_at >= @h THEN 1 ELSE 0 END) AS hour_n FROM parent_login_codes WHERE phone9 = @p AND purpose IS NULL`)).recordset?.[0];
    } catch { row = null; }
    if (row && row.last_at && now - new Date(row.last_at).getTime() < RESEND_GAP_MS) {
      return { status: 429, body: { message: "A code was sent less than a minute ago. Wait a moment, then try again." } };
    }
    if (row && Number(row.hour_n) >= MAX_PER_HOUR) {
      return { status: 429, body: { message: "Too many codes for this number in the last hour. Try again later." } };
    }
  }

  const code = makeCode(rand);
  const h = hashCode(p9, code);
  let delivered = 0;
  for (const s of schools) {
    try {
      const ins = await s.pool.request().input("p", sql.NVarChar(9), p9).input("h", sql.NVarChar(64), h).input("t", sql.DateTime, new Date(now))
        .input("c", sql.NVarChar(6), code)
        .query(`INSERT INTO parent_login_codes (phone9, code_hash, sent_at, tries, code_plain) OUTPUT INSERTED.id VALUES (@p, @h, @t, 0, @c)`);
      const codeId = ins.recordset?.[0]?.id;
      if (!codeId) continue;
      for (const kid of s.children) {
        await s.pool.request().input("cid", sql.Int, codeId).input("sid", sql.Int, kid.id).input("l", sql.NVarChar(200), parentLabel(kid, p9))
          .input("t", sql.DateTime, new Date(now))
          .query(`INSERT INTO parent_code_students (code_id, student_id, parent_label, created_at) VALUES (@cid, @sid, @l, @t)`);
        delivered += 1;
      }
      // a push / in-app notification too, so the child's phone shows it straight away
      const byKid = s.children.map((k) => ({ k, label: parentLabel(k, p9) }));
      for (const { k, label } of byKid) {
        try {
          await deps.notifyUsers(s.pool, [{ id: k.id, source: "Students" }], {
            title: "Parent portal code", type: "parent_code", link: "/student",
            message: `${label} is signing in to the parent portal. Code: ${code} (valid 10 minutes). Give it only to your parent or guardian.`,
          });
        } catch { /* the card on the student pages still shows it */ }
      }
    } catch { /* next school */ }
  }
  if (!delivered) return { status: 503, body: { message: "The code could not be sent right now. Please try again in a few minutes, or contact the school." } };
  return { status: 200, body: { message: GENERIC, sent: true } };
}

/* The child's side: parent sign-in codes waiting to be read out (newest code of each number, unused, not expired). */
async function studentCodes(pool, studentId, now = Date.now()) {
  const sid = Number.parseInt(studentId, 10);
  if (!Number.isInteger(sid) || sid <= 0) return [];
  let rows = [];
  try {
    rows = (await pool.request().input("sid", sql.Int, sid).input("since", sql.DateTime, new Date(now - CODE_TTL_MS)).query(`
      SELECT pcs.id, pcs.parent_label, c.code_plain, c.sent_at
      FROM parent_code_students pcs JOIN parent_login_codes c ON c.id = pcs.code_id
      WHERE pcs.student_id = @sid AND pcs.hidden_at IS NULL AND c.used_at IS NULL AND c.purpose IS NULL AND c.code_plain IS NOT NULL
        AND c.sent_at >= @since AND ISNULL(c.tries, 0) < ${MAX_TRIES}
        AND c.id = (SELECT MAX(x.id) FROM parent_login_codes x WHERE x.phone9 = c.phone9 AND x.purpose IS NULL)
      ORDER BY c.id DESC`)).recordset || [];
  } catch { rows = []; }
  return rows.map((r) => ({
    id: r.id, code: r.code_plain, parent: r.parent_label || "Your parent or guardian",
    expires_at: new Date(new Date(r.sent_at).getTime() + CODE_TTL_MS).toISOString(),
  }));
}

async function hideStudentCode(pool, studentId, id) {
  const r = await pool.request().input("sid", sql.Int, Number(studentId) || 0).input("id", sql.Int, Number.parseInt(id, 10) || 0)
    .query(`UPDATE parent_code_students SET hidden_at = GETDATE() OUTPUT INSERTED.id WHERE id = @id AND student_id = @sid AND hidden_at IS NULL`);
  return !!(r.recordset && r.recordset.length);
}

async function upsertAccount(pool, p9, name, now) {
  const r = await pool.request().input("p", sql.NVarChar(9), p9).input("n", sql.NVarChar(150), name || null).input("t", sql.DateTime, new Date(now)).query(`
    UPDATE parent_accounts SET last_seen_at = @t, name = COALESCE(@n, name) OUTPUT INSERTED.id, INSERTED.name WHERE phone9 = @p;
    IF @@ROWCOUNT = 0
      INSERT INTO parent_accounts (phone9, name, created_at, last_seen_at) OUTPUT INSERTED.id, INSERTED.name VALUES (@p, @n, @t, @t);`);
  return (r.recordset || [])[0] || null;
}

async function verifyCode({ phone, code, now = Date.now(), deps = defaultDeps() } = {}) {
  const p9 = phone9(phone);
  const c = String(code || "").replace(/\D/g, "");
  if (!p9 || c.length !== 6) return { status: 400, body: { message: "Enter your phone number and the 6-digit code from your child's account." } };
  const keys = await deps.keys();
  const results = await Promise.all(keys.map(async (tenant) => {
    try {
      const pool = await deps.getPool(tenant);
      const row = (await pool.request().input("p", sql.NVarChar(9), p9).query(`
        SELECT TOP 1 id, code_hash, sent_at, tries, used_at FROM parent_login_codes WHERE phone9 = @p AND purpose IS NULL ORDER BY id DESC`)).recordset?.[0];
      if (!row || row.used_at) return null;
      if (now - new Date(row.sent_at).getTime() > CODE_TTL_MS) return { tenant, pool, row, state: "expired" };
      if ((Number(row.tries) || 0) >= MAX_TRIES) return { tenant, pool, row, state: "locked" };
      return { tenant, pool, row, state: row.code_hash === hashCode(p9, c) ? "ok" : "wrong" };
    } catch {
      return null;
    }
  }));
  const live = results.filter(Boolean);
  const good = live.filter((x) => x.state === "ok");
  if (!good.length) {
    for (const x of live.filter((y) => y.state === "wrong")) {
      try { await x.pool.request().input("id", sql.Int, x.row.id).query(`UPDATE parent_login_codes SET tries = ISNULL(tries, 0) + 1 WHERE id = @id`); } catch { /* next */ }
    }
    if (live.some((x) => x.state === "wrong")) return { status: 400, body: { message: "That code is not right. Check the code in your child's account and try again." } };
    if (live.some((x) => x.state === "locked")) return { status: 429, body: { message: "Too many wrong codes. Ask for a new code." } };
    if (live.some((x) => x.state === "expired")) return { status: 400, body: { message: "That code has expired. Ask for a new code." } };
    return { status: 400, body: { message: "Ask for a code first." } };
  }
  const sessions = [];
  for (const x of good) {
    // single use: only the request that marks it wins
    const claim = await x.pool.request().input("id", sql.Int, x.row.id).input("t", sql.DateTime, new Date(now))
      .query(`UPDATE parent_login_codes SET used_at = @t, code_plain = NULL OUTPUT INSERTED.id WHERE id = @id AND used_at IS NULL`);
    if (!(claim.recordset && claim.recordset.length)) continue;
    const children = await childrenOfPhone(x.pool, p9);
    if (!children.length) continue;
    const name = children.find((k) => k.parent_name)?.parent_name || null;
    const acc = await upsertAccount(x.pool, p9, name, now);
    if (!acc) continue;
    sessions.push({
      token: signParentToken({ pid: acc.id, p9, tenant: x.tenant }),
      tenant: x.tenant,
      school: await schoolInfo(x.pool),
      parent: { id: acc.id, name: acc.name || name, phone: display(p9) },
      children,
    });
  }
  if (!sessions.length) return { status: 400, body: { message: "That code has already been used. Ask for a new code." } };
  return { status: 200, body: { sessions } };
}

module.exports = {
  PARENT_TYP, CODE_TTL_MS, RESEND_GAP_MS, MAX_TRIES, MAX_PER_HOUR, TOKEN_DAYS, GENERIC,
  phone9, display, masked, makeCode, hashCode, last9, childrenOfPhone, schoolInfo, parentLabel,
  signParentToken, verifyParentToken, requestCode, verifyCode, upsertAccount, studentCodes, hideStudentCode,
};
