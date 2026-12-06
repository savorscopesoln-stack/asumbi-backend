/* Leave-out permit (update 19, report overhaul Phase 4).
   Drawn by the server from the leave_outs record (never from the browser), in the Savannah house
   style through the report engine: letterhead, verification box (QR code, LO- number, code), seal
   beside the dean's signature, watermark, bead borders, microtext and the security thread.
   The gate code stays on the permit, as before, so the gate desk can key it in. */
const { buildReportPdf } = require("../../utils/reportExport");

const TYPE_LABEL = { short_stay: "Short stay", long: "Long-stay leave", emergency: "Emergency leave" };
const VALID = new Set(["approved", "admin_granted"]);

const fmtDT = (d) => {
  if (!d) return "—";
  const t = new Date(d);
  if (Number.isNaN(t.getTime())) return String(d);
  return t.toLocaleString("en-GB", { timeZone: "Africa/Nairobi", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
};
function duration(min) {
  const m = Number(min) || 0;
  if (!m) return "—";
  if (m < 60) return `${m} minutes`;
  const h = m / 60;
  if (h < 24) return `${Number.isInteger(h) ? h : h.toFixed(1)} hours`;
  const d = h / 24;
  return `${Number.isInteger(d) ? d : d.toFixed(1)} days`;
}

/* Pure: the facts printed on the permit. */
function permitFacts(leave) {
  const start = leave.approved_at || leave.granted_at || leave.created_at;
  const until = start && leave.duration ? new Date(new Date(start).getTime() + Number(leave.duration) * 60000) : null;
  return {
    valid: VALID.has(String(leave.status || "")),
    type: TYPE_LABEL[leave.leave_type] || "Leave",
    from: fmtDT(start),
    until: until ? fmtDT(until) : "—",
    untilDate: until,
    duration: duration(leave.duration),
    approvedBy: (leave.is_admin_granted ? leave.granted_by_name : leave.final_approver_name) || null,
  };
}

async function buildLeavePermitPdf({ leave, institution, security }) {
  const f = permitFacts(leave);
  const expired = f.untilDate && f.untilDate.getTime() < Date.now();
  const sections = [
    { heading: "Learner", fields: [
      ["Name", leave.student_name || "—"], ["Admission no.", leave.admissionNo || "—"],
      ["Class", leave.studentClass || "—"], ["Permit", `LP-${leave.id}`],
    ], fieldColumns: 2 },
    { heading: "Leave", stats: [
      { label: "Type", value: f.type },
      { label: "Duration", value: f.duration },
      { label: "Status", value: expired ? "Expired" : "Approved" },
    ], statsPerRow: 3 },
    { fields: [
      ["Leaves from", f.from], ["Must return by", f.until],
      ["Reason", leave.reason || "—"], ["Approved by", f.approvedBy || "—"],
      ["Gate code", leave.gate_code || "—"],
    ], fieldColumns: 2 },
    { text: "This permit is valid only for the named learner and only within the approved time. Show it on request. Gate staff key in the gate code; anyone can scan the QR code or enter the verification code on the school portal to confirm the permit is genuine. Any alteration makes it invalid." },
    { signatures: ["Learner", "Dean of students"] },
  ];
  return buildReportPdf({
    institution, reportTitle: "Leave-out permit", subtitle: `${f.type} · ${leave.student_name || ""}`.trim(),
    sections, landscape: false, security,
  });
}

module.exports = { buildLeavePermitPdf, permitFacts, VALID };
