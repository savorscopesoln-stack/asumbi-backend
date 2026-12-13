/* =========================================================================
   PARENT IDENTITY (update 90, sign-in changed in update 92)
   A parent is a phone number written on a student's admission record (guardian 1 phone, guardian 1
   alternative phone, guardian 2 phone, guardian 3 phone). Numbers are compared on their last 9 digits, so
   0712 345 678, +254712345678 and 254-712-345-678 are the same parent.
   Sign-in (update 92): the normal sign-in page, phone number + password, 1234 until the parent chooses their
   own (services/parents/password.js, routes/auth.js). The old 6-digit code shown in the child's student account
   was removed at the school's request.
   Approving / declining leave still needs a code sent by SMS to the parent's own phone
   (services/parents/portal.js requestLeaveCode / decideLeave): makeCode, hashCode and the limits below.
   Tokens: typ "parent", 30 days, one per school.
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

async function upsertAccount(pool, p9, name, now) {
  const r = await pool.request().input("p", sql.NVarChar(9), p9).input("n", sql.NVarChar(150), name || null).input("t", sql.DateTime, new Date(now)).query(`
    UPDATE parent_accounts SET last_seen_at = @t, name = COALESCE(@n, name) OUTPUT INSERTED.id, INSERTED.name WHERE phone9 = @p;
    IF @@ROWCOUNT = 0
      INSERT INTO parent_accounts (phone9, name, created_at, last_seen_at) OUTPUT INSERTED.id, INSERTED.name VALUES (@p, @n, @t, @t);`);
  return (r.recordset || [])[0] || null;
}

module.exports = {
  PARENT_TYP, CODE_TTL_MS, RESEND_GAP_MS, MAX_TRIES, MAX_PER_HOUR, TOKEN_DAYS,
  phone9, display, masked, makeCode, hashCode, last9, childrenOfPhone, schoolInfo,
  signParentToken, verifyParentToken, upsertAccount,
};
