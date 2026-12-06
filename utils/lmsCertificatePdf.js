/* LMS course certificate as a printable Savannah certificate (update 19, report overhaul Phase 5).
   The certificate itself (eligibility, its LMS code, revocation) stays in utils/lmsCertificates.js.
   Printing ALSO registers it in the house document registry (CT-, ref "lms-cert:<id>") so the QR
   code opens the normal /verify/doc page; revoking in the LMS revokes that entry too (routes/lms.js).
   Only an ACTIVE (not revoked) certificate of a course that is not deleted can be printed. */
const sql = require("mssql");
const { buildCertificatePdf } = require("./docKit/certificate");
const reg = require("./docKit/registry");

const fmtDay = (d) => { try { return new Date(d).toLocaleDateString("en-GB", { timeZone: "Africa/Nairobi", day: "numeric", month: "long", year: "numeric" }); } catch { return ""; } };

/* where: { certId } for staff, or { studentId } for the learner's own. Returns null when there is nothing to print. */
async function loadActive(pool, courseId, where) {
  const r = pool.request().input("c", sql.Int, courseId);
  let cond;
  if (where.certId) { r.input("i", sql.Int, where.certId); cond = "k.id = @i"; } else { r.input("s", sql.Int, where.studentId); cond = "k.student_id = @s"; }
  const q = await r.query(`SELECT TOP 1 k.id, k.code, k.final_percent, k.grade_label, k.issued_at, k.student_id, c.title AS course_title, st.name AS student_name, st.admissionNo AS admission_no, st.studentClass AS student_class
    FROM lms_certificates k JOIN lms_courses c ON c.id = k.course_id AND c.deleted_at IS NULL LEFT JOIN Students st ON st.id = k.student_id
    WHERE k.course_id = @c AND ${cond} AND k.revoked_at IS NULL ORDER BY k.id DESC`);
  return (q.recordset && q.recordset[0]) || null;
}

/* Pure: the certificate's printed facts. */
function certificateFacts(row, { principal } = {}) {
  const pct = row.final_percent === null || row.final_percent === undefined ? null : Number(row.final_percent);
  const score = pct === null ? null : `${Math.round(pct * 10) / 10}%${row.grade_label ? ` · ${row.grade_label}` : ""}`;
  const issued = row.issued_at ? fmtDay(row.issued_at) : null;
  return {
    kicker: "Course certificate", title: row.course_title || "Course", holder: row.student_name || "—",
    body: `has completed every lesson of this course${score ? ` and achieved an overall result of ${score}` : ""}, meeting the school's pass requirement.`,
    details: [["Result", score], ["Completed", issued], ["Certificate code", row.code], ["Class", row.student_class || null]],
    signatures: [{ title: "Course teacher" }, principal ? { title: principal.title, name: principal.name } : { title: "Principal" }],
    issuedOn: issued,
  };
}

async function buildLmsCertificatePdf(req, courseId, where) {
  const row = await loadActive(req.pool, courseId, where);
  if (!row) return null;
  const { getInstitutionHeader, getSigningOfficials } = require("./reportExport");
  const [institution, officials] = await Promise.all([getInstitutionHeader(req.pool), getSigningOfficials(req.pool)]);
  const principal = officials.find((o) => /principal|head ?teacher/i.test(o.title || "")) || null;
  const facts = certificateFacts(row, { principal });
  const security = await reg.issueForRequest(req, {
    type: "certificate", ref: `lms-cert:${row.id}`, holderName: row.student_name || null,
    title: `Course certificate: ${String(row.course_title || "").slice(0, 150)}`,
    lines: [["Course", row.course_title || null], ["Result", facts.details[0][1]], ["Completed", facts.issuedOn], ["LMS code", row.code]],
    content: { cert: row.id, code: row.code, student: row.student_id, course: row.course_title, pct: row.final_percent, grade: row.grade_label },
  });
  const pdf = await buildCertificatePdf({ institution, title: `Course certificate: ${row.course_title || ""}`, certificates: [{ ...facts, security }], protect: reg.protectFor(req) });
  return { pdf, security, filename: `Certificate-${String(row.course_title || "course").replace(/[^A-Za-z0-9 _.-]+/g, "_").slice(0, 60)}.pdf` };
}

function sendCertificate(res, out) {
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${out.filename}"`);
  res.setHeader("Cache-Control", "private, no-store");
  if (out.security) { res.setHeader("X-Doc-No", out.security.docNo); res.setHeader("X-Doc-Code", out.security.code); }
  res.send(out.pdf);
}

module.exports = { buildLmsCertificatePdf, certificateFacts, sendCertificate, loadActive };
