/**
 * Fee statement (update 17, report overhaul Phase 2) — a learner's account in the Savannah house style:
 * every charge and payment in date order with a running balance, the totals, and the balance in words.
 * Drawn by the shared house engine (utils/reportExport.buildReportPdf), so it carries the same
 * letterhead, seal, QR code, document number and security layers as every other official document.
 *
 *   statementLedger(summary)                     -> { rows, totals }      (pure; exported for tests)
 *   buildStatementPdf({ summary, institution, security, asAt }) -> Promise<Buffer>
 *
 *   summary  studentFees service studentSummary() / studentStatement() shape:
 *            { student, currency, totals: { charged, paid, balance, overdue }, charges[], payments[] }
 */
const { buildReportPdf } = require("../../utils/reportExport");
const { amountInWords } = require("./receiptPdf");

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const money = (n) => round2(n).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dayOf = (d) => {
  if (!d) return null;
  const x = new Date(String(d).length === 10 ? `${d}T00:00:00+03:00` : d);
  return Number.isNaN(x.getTime()) ? null : x;
};
const fmtDay = (d) => (d ? d.toLocaleDateString("en-GB", { timeZone: "Africa/Nairobi", day: "numeric", month: "short", year: "numeric" }) : "-");

/* Charges (debits) and payments (credits) merged in date order with a running balance.
   A reversed payment is listed for the record but moves nothing. */
function statementLedger(summary = {}) {
  const items = [];
  (summary.charges || []).forEach((c) => {
    if (c.status && c.status !== "active") return;
    const when = dayOf(c.due_date) || dayOf(c.created_at);
    const what = [c.description, [c.term, c.academic_year].filter(Boolean).join(" ")].filter(Boolean).join(" · ");
    items.push({ when, order: 0, ref: c.category || "Charge", what: what || "Fee charge", debit: round2(c.amount), credit: 0 });
  });
  (summary.payments || []).forEach((p) => {
    if (p.status === "unmatched") return;
    const reversed = p.status === "reversed";
    const what = [`Payment · ${p.channelLabel || "fees office"}`, p.reference ? `ref. ${p.reference}` : null, reversed ? "REVERSED - no effect" : null].filter(Boolean).join(" · ");
    items.push({ when: dayOf(p.paid_at), order: 1, ref: p.receiptNo || "Receipt", what, debit: 0, credit: reversed ? 0 : round2(p.amount) });
  });
  items.sort((a, b) => ((a.when ? a.when.getTime() : 0) - (b.when ? b.when.getTime() : 0)) || a.order - b.order);
  let bal = 0, charged = 0, paid = 0;
  const rows = items.map((it) => {
    bal = round2(bal + it.debit - it.credit);
    charged = round2(charged + it.debit);
    paid = round2(paid + it.credit);
    return { date: fmtDay(it.when), ref: it.ref, what: it.what, debit: it.debit ? money(it.debit) : "", credit: it.credit ? money(it.credit) : "", balance: bal < 0 ? `(${money(-bal)})` : money(bal) };
  });
  return { rows, totals: { charged, paid, balance: round2(charged - paid) } };
}

async function buildStatementPdf({ summary, institution = {}, security = null, asAt = new Date() }) {
  const st = summary.student || {};
  const cur = summary.currency || "KES";
  const { rows, totals } = statementLedger(summary);
  // the service's own totals are authoritative (they include anything this listing filtered out)
  const charged = summary.totals && summary.totals.charged != null ? round2(summary.totals.charged) : totals.charged;
  const paid = summary.totals && summary.totals.paid != null ? round2(summary.totals.paid) : totals.paid;
  const balance = round2(charged - paid);
  const balLabel = balance < 0 ? "Credit on account" : balance === 0 ? "Fully paid" : "Balance due";
  return buildReportPdf({
    institution,
    reportTitle: "Fee Statement",
    examinationName: `As at ${fmtDay(asAt)}`,
    subtitle: `${st.name || "Learner"}${st.studentClass ? ` · ${st.studentClass}` : ""}`,
    landscape: false,
    meta: [["Admission", st.admissionNo || "Not assigned"], ["Entries", String(rows.length)]],
    security,
    sections: [
      { fields: [["Learner", st.name || "-"], ["Admission no.", st.admissionNo || "Not assigned"], ["Class", st.studentClass || "-"], ["Pay with account / reference", st.payRef || st.admissionNo || "-"]], fieldColumns: 2 },
      { stats: [
        { label: `Charged (${cur})`, value: money(charged) },
        { label: `Paid (${cur})`, value: money(paid) },
        { label: `${balLabel} (${cur})`, value: money(Math.abs(balance)), sub: summary.totals && summary.totals.overdue ? "Overdue" : undefined },
      ], statsPerRow: 3 },
      {
        heading: "Account activity",
        aside: rows.length ? `${rows.length} entr${rows.length === 1 ? "y" : "ies"}` : undefined,
        text: rows.length ? undefined : "No charges or payments have been recorded on this account yet.",
        columns: [
          { key: "date", header: "Date" }, { key: "ref", header: "Reference" }, { key: "what", header: "Details" },
          { key: "debit", header: `Charge (${cur})`, align: "right" }, { key: "credit", header: `Paid (${cur})`, align: "right" }, { key: "balance", header: `Balance (${cur})`, align: "right" },
        ],
        rows,
        totals: rows.length ? { date: "Totals", debit: money(charged), credit: money(paid), balance: balance < 0 ? `(${money(-balance)})` : money(balance) } : undefined,
      },
      { fields: [[`${balLabel} in words`, balance === 0 ? "Nil - the account is fully paid" : amountInWords(Math.abs(balance))]], fieldColumns: 1 },
      { text: "Figures in brackets are a credit on the account. A reversed payment is listed for the record only. Always pay with the learner's admission number as the account / reference so the payment is matched automatically." },
    ],
  });
}

module.exports = { statementLedger, buildStatementPdf };
