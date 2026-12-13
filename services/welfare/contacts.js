/* =========================================================================
   STUDENT CONTACTS (update 90) — for the Call / WhatsApp buttons on the student's admission record,
   the fee statement and anywhere else staff need to reach a student or their family.
   Phones come from the student's record and the admission details (guardian 1 and 2); WhatsApp
   numbers saved from the Students outside panel (table student_whatsapp, update 89) win over phones.
========================================================================= */
const sql = require("mssql");
const { normalizeWa } = require("../leaveOut/outside");

// Staff pages from which contacts may be opened (page-scoped accounts need one of them).
const CONTACT_PAGES = ["Students", "Registration", "Fees", "Leave-out", "Gate"];

function canOpenContacts(user) {
  const role = String((user && user.role) || "").toLowerCase();
  if (role === "admin") return true;
  if (!["sub_admin", "sub_admin_2", "module_admin"].includes(role)) return false;
  const perms = Array.isArray(user.permissions) ? user.permissions : [];
  return CONTACT_PAGES.some((p) => perms.includes(p));
}

const validKe = (p) => { const { normalizeKePhone } = require("../studentFees/util"); return normalizeKePhone(p) ? String(p).trim() : null; };

/* Pure: rows -> the payload the buttons need. */
function shapeContacts(st, adm, wa, school) {
  const guardians = [];
  const seen = new Set();
  const add = (name, relation, phone, idNo) => {
    const p = validKe(phone);
    const key = p ? normalizeWa(p) : null;
    if (!p || seen.has(key)) return;
    seen.add(key);
    guardians.push({ name: name || null, relation: relation || null, phone: p, id_no: idNo || null });
  };
  if (adm) {
    add(adm.guardian1_name, adm.guardian1_relationship, adm.guardian1_phone, adm.guardian1_id_no);
    add(adm.guardian1_name, adm.guardian1_relationship ? `${adm.guardian1_relationship} (alt.)` : "alt. phone", adm.guardian1_alt_phone, null);
    add(adm.guardian2_name, adm.guardian2_relationship, adm.guardian2_phone, adm.guardian2_id_no);
    add(adm.guardian3_name, adm.guardian3_relationship, adm.guardian3_phone, adm.guardian3_id_no);
  }
  const studentPhone = validKe(st && st.phone);
  const waStudent = normalizeWa(wa && wa.student_number) || normalizeWa(studentPhone);
  const waParent = normalizeWa(wa && wa.parent_number) || normalizeWa(guardians[0] && guardians[0].phone);
  const first = String((st && st.name) || "").trim().split(/\s+/)[0] || "your child";
  const schoolName = (school && school.name) || "the school";
  return {
    student: { id: st.id, name: st.name, admissionNo: st.admissionNo || null, studentClass: st.studentClass || null, phone: studentPhone },
    guardians,
    whatsapp: {
      student_number: (wa && wa.student_number) || null,
      parent_number: (wa && wa.parent_number) || null,
      parent_label: (wa && wa.parent_label) || null,
    },
    wa: { student: waStudent, parent: waParent },
    greeting: {
      student: `Hello ${first}, this is ${schoolName}.`,
      parent: `Hello, this is ${schoolName} about ${first}${st.admissionNo ? ` (${st.admissionNo})` : ""}.`,
    },
  };
}

async function studentContacts(pool, studentId) {
  const sid = Number.parseInt(studentId, 10);
  if (!Number.isInteger(sid) || sid <= 0) return null;
  const st = (await pool.request().input("id", sql.Int, sid)
    .query(`SELECT TOP 1 id, name, admissionNo, studentClass, phone FROM Students WHERE id = @id`)).recordset?.[0];
  if (!st) return null;
  let adm = null, wa = null;
  try {
    adm = (await pool.request().input("id", sql.Int, sid).query(`
      IF OBJECT_ID(N'student_admission_details', N'U') IS NOT NULL
        SELECT guardian1_name, guardian1_relationship, guardian1_phone, guardian1_alt_phone, guardian1_id_no,
               guardian2_name, guardian2_relationship, guardian2_phone, guardian2_id_no,
               guardian3_name, guardian3_relationship, guardian3_phone, guardian3_id_no
        FROM student_admission_details WHERE student_id = @id`)).recordset?.[0] || null;
  } catch { /* no admission details */ }
  try {
    wa = (await pool.request().input("id", sql.Int, sid)
      .query(`SELECT student_number, parent_number, parent_label FROM student_whatsapp WHERE student_id = @id`)).recordset?.[0] || null;
  } catch { /* table not created yet */ }
  const school = await require("../leaveOut/overstay").schoolContact(pool);
  return shapeContacts(st, adm, wa, school);
}

module.exports = { CONTACT_PAGES, canOpenContacts, shapeContacts, studentContacts };
