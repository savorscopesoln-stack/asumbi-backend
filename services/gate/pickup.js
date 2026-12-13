/* =========================================================================
   SAFE PICK-UP CHECK (update 90)
   When the school turns it on (Welfare settings: pick-up check), a student on long-stay / emergency
   leave (or any leave) is only let out once the gate has checked who is collecting them, in one of
   two ways:
     code  the gate presses "Send code to parent": guardian phones from admission get a 6-digit SMS code
           valid for 12 hours. Whoever collects must give that code (the parent, or someone the parent
           passed it to). 5 wrong tries lock the code until a new one is sent.
     id    the collector's name, national ID / passport number, relationship and phone are recorded
           (the registered guardians and guardian 1's ID number are shown so the desk can compare).
   The code is stored only as a hash. Every exit records which check was used and the collector.
========================================================================= */
const crypto = require("crypto");
const sql = require("mssql");

const CODE_TTL_MS = 12 * 60 * 60 * 1000;
const RESEND_GAP_MS = 60 * 1000;
const MAX_TRIES = 5;

/* Pure: does this leave need the check under the school's mode? */
function needsPickup(mode, leaveType) {
  if (mode === "all") return true;
  if (mode === "long_emergency") return leaveType === "long" || leaveType === "emergency";
  return false;
}

const makeCode = (rand = crypto.randomInt) => String(rand(0, 1000000)).padStart(6, "0");
const hashCode = (leaveId, code) => crypto.createHash("sha256").update(`doravo-pickup:${leaveId}:${String(code).trim()}`).digest("hex");

const clean = (v, max) => String(v === undefined || v === null ? "" : v).replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, max);

/* Pure: check what the gate sent against the leave row. Returns { ok, status?, message?, fields? }.
   fields = what to save on leave_outs with the exit. */
function checkPickup(leave, pickup, now = Date.now()) {
  const p = pickup && typeof pickup === "object" ? pickup : null;
  if (!p || !p.method) return { ok: false, status: 428, message: "Check who is collecting this student before letting them out." };
  if (p.method === "code") {
    const code = String(p.code || "").replace(/\D/g, "");
    if (!leave.pickup_code_hash || !leave.pickup_code_sent_at) return { ok: false, status: 400, message: "No pick-up code has been sent to the parent yet. Press Send code to parent first." };
    if (now - new Date(leave.pickup_code_sent_at).getTime() > CODE_TTL_MS) return { ok: false, status: 400, message: "The pick-up code has expired. Send a new code to the parent." };
    if ((Number(leave.pickup_code_tries) || 0) >= MAX_TRIES) return { ok: false, status: 429, message: "Too many wrong codes. Send a new code to the parent." };
    if (code.length !== 6 || hashCode(leave.id, code) !== leave.pickup_code_hash) {
      return { ok: false, status: 400, wrongCode: true, message: "That pick-up code is wrong." };
    }
    return { ok: true, fields: { method: "code", name: null, id_no: null, relation: null, phone: null } };
  }
  if (p.method === "id") {
    const name = clean(p.name, 150), idNo = clean(p.id_no, 40), relation = clean(p.relation, 60), phone = clean(p.phone, 30);
    const errors = [];
    if (name.length < 3) errors.push("the collector's full name");
    if (idNo.length < 4) errors.push("their ID or passport number");
    if (!relation) errors.push("how they are related to the student");
    if (errors.length) return { ok: false, status: 400, message: `Fill in ${errors.join(", ")}.` };
    return { ok: true, fields: { method: "id", name, id_no: idNo, relation, phone: phone || null } };
  }
  return { ok: false, status: 400, message: "Choose a pick-up check: the parent's code or the collector's ID." };
}

const mask = (p) => { const d = String(p || "").replace(/\D/g, ""); return d.length > 6 ? `${d.slice(0, d.length - 6)}···${d.slice(-3)}` : d; };

/* What the gate shows when the check is needed. */
async function pickupInfo(pool, leave) {
  const g = await require("../leaveOut/overstay").guardianContacts(pool, leave.student_id);
  let adm = null;
  try {
    adm = (await pool.request().input("sid", sql.Int, leave.student_id).query(`
      IF OBJECT_ID(N'student_admission_details', N'U') IS NOT NULL
        SELECT guardian1_name, guardian1_relationship, guardian1_id_no, guardian2_name, guardian2_relationship, guardian2_id_no,
               guardian3_name, guardian3_relationship, guardian3_id_no
        FROM student_admission_details WHERE student_id = @sid`)).recordset?.[0] || null;
  } catch { /* none */ }
  const guardians = [];
  if (adm && adm.guardian1_name) guardians.push({ name: adm.guardian1_name, relation: adm.guardian1_relationship || null, id_no: adm.guardian1_id_no || null });
  if (adm && adm.guardian2_name) guardians.push({ name: adm.guardian2_name, relation: adm.guardian2_relationship || null, id_no: adm.guardian2_id_no || null });
  if (adm && adm.guardian3_name) guardians.push({ name: adm.guardian3_name, relation: adm.guardian3_relationship || null, id_no: adm.guardian3_id_no || null });
  const sentAt = leave.pickup_code_sent_at ? new Date(leave.pickup_code_sent_at) : null;
  return {
    pickup_required: true,
    leave_id: leave.id,
    student_name: leave.student_name,
    admissionNo: leave.admissionNo,
    studentClass: leave.studentClass,
    leave_type: leave.leave_type,
    parent_phones: g.phones.map(mask),
    can_send_code: g.phones.length > 0,
    code_sent_at: sentAt ? sentAt.toISOString() : null,
    code_valid: !!(sentAt && Date.now() - sentAt.getTime() <= CODE_TTL_MS && (Number(leave.pickup_code_tries) || 0) < MAX_TRIES),
    guardians,
  };
}

const defaultDeps = () => ({ sendSms: (...a) => require("../studentFees/notify").sendSms(...a) });

/* POST /api/gate/pickup-code { code: gate code } */
async function sendPickupCode(pool, { gateCode, tenant = "default", now = Date.now(), deps = defaultDeps(), rand } = {}) {
  const code = String(gateCode || "").trim();
  if (!code) return { status: 400, body: { message: "Gate code is required" } };
  const leave = (await pool.request().input("code", sql.NVarChar, code).query(`
    SELECT lo.id, lo.student_id, lo.leave_type, lo.status, lo.exit_time, lo.pickup_code_sent_at, s.name AS student_name
    FROM leave_outs lo LEFT JOIN Students s ON s.id = lo.student_id WHERE lo.gate_code = @code`)).recordset?.[0];
  if (!leave) return { status: 404, body: { message: "Invalid gate code" } };
  if (leave.exit_time) return { status: 409, body: { message: "This student has already gone out." } };
  if (!["approved", "admin_granted"].includes(leave.status)) return { status: 400, body: { message: "This leave is not approved, so no pick-up code can be sent." } };
  if (leave.pickup_code_sent_at && now - new Date(leave.pickup_code_sent_at).getTime() < RESEND_GAP_MS) {
    return { status: 429, body: { message: "A code was sent less than a minute ago. Wait a moment before sending another." } };
  }
  const g = await require("../leaveOut/overstay").guardianContacts(pool, leave.student_id);
  if (!g.phones.length) return { status: 422, body: { message: "No parent phone was recorded at admission. Check the collector's ID instead." } };
  const school = await require("../leaveOut/overstay").schoolContact(pool);
  const pin = makeCode(rand);
  const first = String(leave.student_name || "").trim().split(/\s+/)[0] || "your child";
  const text = `${school.name}: pick-up code ${pin} lets ${first} be collected from school today. Give it only to the person collecting. Valid 12 hours.`;
  let sent = 0;
  for (const p of g.phones) {
    try { const r = await deps.sendSms(tenant, p, text, pool); if (r && r.sent) sent += 1; } catch { /* next */ }
  }
  if (!sent) return { status: 422, body: { message: "The SMS could not be sent (check the SMS settings). Check the collector's ID instead." } };
  await pool.request().input("id", sql.Int, leave.id).input("h", sql.NVarChar(64), hashCode(leave.id, pin)).input("now", sql.DateTime, new Date(now))
    .query(`UPDATE leave_outs SET pickup_code_hash = @h, pickup_code_sent_at = @now, pickup_code_tries = 0 WHERE id = @id`);
  return { status: 200, body: { message: `Pick-up code sent by SMS to ${sent} parent number${sent === 1 ? "" : "s"}.`, phones: g.phones.map(mask), sent_at: new Date(now).toISOString() } };
}

async function countWrongTry(pool, leaveId) {
  await pool.request().input("id", sql.Int, leaveId)
    .query(`UPDATE leave_outs SET pickup_code_tries = ISNULL(pickup_code_tries, 0) + 1 WHERE id = @id`);
}

module.exports = { CODE_TTL_MS, RESEND_GAP_MS, MAX_TRIES, needsPickup, makeCode, hashCode, checkPickup, pickupInfo, sendPickupCode, countWrongTry };
