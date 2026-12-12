/* =========================================================================
   SEND MONEY OUT (update 72): rules with no I/O.
   A "send-out" is one M-Pesa payment Doravo makes: a refund or a creator payout.
   Status:  sending → waiting (M-Pesa accepted it) → paid | failed
            waiting → unknown (M-Pesa did not answer in time: check before sending again)
========================================================================= */
const AREAS = {
  market_refund: { label: "Marketplace refund", refund: true, wallet: "school" },
  docs_refund: { label: "Teacher Docs refund", refund: true, wallet: "docs" },
  live_refund: { label: "Live Classes refund", refund: true, wallet: "live" },
  demo_refund: { label: "Demo school refund", refund: true, wallet: null },
  wallet_out: { label: "Doravo wallet money sent back", refund: true, wallet: null, repeatable: true },
  market_payout: { label: "Marketplace payout", refund: false, wallet: null },
  live_payout: { label: "Live Classes payout", refund: false, wallet: null },
};
const DEST_TYPES = { phone: "Phone (M-Pesa)", till: "Till (Buy Goods)", paybill: "Paybill" };
const STATUS = { sending: "Sending", waiting: "Waiting for M-Pesa", paid: "Sent", failed: "Not sent", unknown: "Check with M-Pesa" };
const OPEN = ["sending", "waiting", "unknown"];
const MIN_SEND = 10; // Safaricom's smallest B2C amount
const MAX_SEND = 250000; // and the largest single payment
const LATE_MS = 30 * 60000; // no answer in 30 minutes → "check with M-Pesa"

const err = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const str = (v, n) => String(v == null ? "" : v).trim().slice(0, n);
const ksh = (n) => `KSh ${Number(n || 0).toLocaleString("en-KE", { maximumFractionDigits: 2 })}`;
const RECEIPT_RE = /^[A-Z0-9]{8,12}$/;
const receiptOf = (v) => String(v || "").trim().toUpperCase().replace(/\s+/g, "");

/** 07XX…, 01XX…, +2547…, 2547…, 7XX… → 2547XXXXXXXX (or null). */
function phone254(v) {
  const d = String(v || "").replace(/[^\d]/g, "");
  if (/^254[17]\d{8}$/.test(d)) return d;
  if (/^0[17]\d{8}$/.test(d)) return `254${d.slice(1)}`;
  if (/^[17]\d{8}$/.test(d)) return `254${d}`;
  return null;
}
const phone0 = (p) => (p && /^254\d{9}$/.test(p) ? `0${p.slice(3)}` : p || "");

/** Where the money goes. Returns { type, number, account, label } or throws 400. */
function cleanDest(b = {}) {
  const type = DEST_TYPES[b.destType] ? b.destType : "phone";
  if (type === "phone") {
    const p = phone254(b.phone);
    if (!p) throw err(400, "Type the M-Pesa phone number, e.g. 0712345678.");
    return { type, number: p, account: "", label: phone0(p) };
  }
  if (type === "till") {
    const t = String(b.till || "").replace(/\s+/g, "");
    if (!/^\d{5,8}$/.test(t)) throw err(400, "Type the till number (5 to 8 digits).");
    return { type, number: t, account: "", label: `Till ${t}` };
  }
  const pb = String(b.paybill || "").replace(/\s+/g, "");
  if (!/^\d{5,7}$/.test(pb)) throw err(400, "Type the paybill number (5 to 7 digits).");
  const acc = str(b.account, 40);
  if (!acc || !/^[A-Za-z0-9 #\-/.]{1,13}$/.test(acc)) throw err(400, "Type the account number for the paybill (up to 13 letters or numbers).");
  return { type, number: pb, account: acc, label: `Paybill ${pb}, account ${acc}` };
}

function cleanAmount(v) {
  const a = Math.round(Number(String(v ?? "").replace(/[,\s]/g, "").replace(/^KSh/i, "")));
  if (!Number.isFinite(a) || a <= 0) throw err(400, "Type the amount in whole shillings.");
  if (a < MIN_SEND) throw err(400, `M-Pesa sends at least ${ksh(MIN_SEND)}.`);
  if (a > MAX_SEND) throw err(400, `M-Pesa sends at most ${ksh(MAX_SEND)} in one payment. Send the rest as a second payment.`);
  return a;
}

/** Plain words for the result codes Finance is most likely to see. */
function resultText(code, desc) {
  const c = String(code || "");
  const map = {
    0: "Sent.",
    1: "Doravo's M-Pesa account does not have enough money for this payment. Add money to the paybill's working account, then try again.",
    2: "The amount is below the smallest M-Pesa allows.",
    3: "The amount is above the largest M-Pesa allows.",
    8: "The receiver cannot get more money today (M-Pesa limit).",
    11: "The paybill is not allowed to send this payment. Ask Safaricom to turn on B2C / B2B for it.",
    17: "M-Pesa stopped this payment for safety (the same amount to the same number a short while ago). Wait a few minutes.",
    21: "The initiator is not allowed to send this. Give the operator the API initiator role on the M-Pesa org portal.",
    2001: "The initiator name or security credential is wrong. Check MPESA_INITIATOR_NAME and MPESA_SECURITY_CREDENTIAL.",
    2006: "The receiver's M-Pesa account is not active.",
    2028: "This payment type is not allowed for the paybill. Ask Safaricom to turn on B2C / B2B.",
    2040: "The receiver is not a registered M-Pesa customer.",
    8006: "The initiator's password is locked. Reset it on the M-Pesa org portal and make a new security credential.",
    SFC_IC0003: "The receiver number is not valid.",
  };
  return map[c] || (desc ? String(desc).slice(0, 300) : "M-Pesa did not send the money.");
}

function view(r) {
  if (!r) return null;
  const a = AREAS[r.area] || { label: r.area };
  return {
    id: r.id, area: r.area, areaLabel: a.label, ref: r.ref, amount: Number(r.amount),
    destType: r.dest_type, destTypeLabel: DEST_TYPES[r.dest_type] || r.dest_type, dest: r.dest_type === "phone" ? phone0(r.dest) : r.dest, account: r.account_ref || "",
    who: r.who || "", reason: r.reason || "", status: r.status, statusLabel: STATUS[r.status] || r.status,
    receipt: r.receipt || "", receiverName: r.receiver_name || "", resultCode: r.result_code || "", resultText: r.result_text || "",
    requestedBy: r.requested_by || "", finishedBy: r.finished_by || "",
    at: r.created_at ? new Date(r.created_at).toISOString() : null, finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null,
    open: OPEN.includes(r.status),
  };
}

/** Our own id for the payment, sent to M-Pesa as OriginatorConversationID (unique, ≤ 40 characters). */
const originatorId = (id) => `DRV-OUT-${id}-${Date.now().toString(36).toUpperCase()}`;

module.exports = { AREAS, DEST_TYPES, STATUS, OPEN, MIN_SEND, MAX_SEND, LATE_MS, err, str, ksh, RECEIPT_RE, receiptOf, phone254, phone0, cleanDest, cleanAmount, resultText, view, originatorId };
