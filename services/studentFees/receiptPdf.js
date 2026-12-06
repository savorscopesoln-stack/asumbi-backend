/**
 * Official fee receipt (A5 portrait) in the Savannah house style (update 17), with security features.
 *
 *   buildReceiptPdf({ payment, student, schoolName, balance, school, verify }) -> Promise<Buffer>
 *
 *   payment  publicPayment() shape (receiptNo, amount, paid_at, channel, channelLabel, provider,
 *            bank_key, bankName, reference, payer_name, status, reversed_reason)
 *   student  { name, admissionNo, studentClass }
 *   school   optional { name, motto, address, phone, email, website, logo: Buffer, govLogo: Buffer }
 *            (logos are PNG/JPEG buffers; the government emblem is drawn only when uploaded)
 *   verify   optional { code, url } — the per-payment verification code and the public URL the
 *            QR code points at (routes/feesVerify.js + the /verify/receipt page)
 *
 * Security features (all drawn as vectors, so a photocopy or a re-typed copy loses them):
 *   • double frame (full outline — no one-sided accent stripes, UI_RULES §1)
 *   • full-width microtext security strips top and bottom (3pt repeated text with the receipt no.)
 *   • guilloche line pattern behind the letterhead and the amount panel, and a spirograph rosette seal
 *   • diagonal watermark text across the body (and a large REVERSED overprint when reversed)
 *   • amount in figures and in words
 *   • random verification code + QR code to the school's public verification page
 *   • logos of the institutions the money moved through (M-Pesa, bank, PesaLink, card)
 *   • Savannah house layers: bead borders carrying this receipt's fingerprint, colour-shifting thread,
 *     microtext rules, the school's official seal over the amount panel
 * House fonts (utils/docKit/theme.js); no emoji / non-Latin glyphs.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const PDFDocument = require("pdfkit");
const { fmtKes } = require("./util");
const { SAVANNAH: S, registerFonts, safeText } = require("../../utils/docKit/theme");
const { guilloche, microLine, watermark, securityThread, beads, seal, fingerprint, protectOptions } = require("../../utils/docKit/security");
const { qrVector, crest, initialsOf } = require("../../utils/docKit/draw");

const INK = S.ink;
const MUTED = S.mid;
const RULE = S.line;
const GREEN = S.green;
const RED = S.terra;
const LOGO_DIR = path.join(__dirname, "..", "..", "assets", "payment-logos");

/* ---------------- amount in words (Kenya shillings) ---------------- */
const ONES = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
  "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
function below1000(n) {
  const h = Math.floor(n / 100), r = n % 100;
  const parts = [];
  if (h) parts.push(`${ONES[h]} hundred`);
  if (r) {
    const t = r < 20 ? ONES[r] : `${TENS[Math.floor(r / 10)]}${r % 10 ? "-" + ONES[r % 10] : ""}`;
    parts.push(h ? `and ${t}` : t);
  }
  return parts.join(" ");
}
function intToWords(n) {
  if (!n) return "zero";
  const scales = [[1e9, "billion"], [1e6, "million"], [1e3, "thousand"]];
  const out = [];
  let rest = n;
  for (const [v, w] of scales) {
    if (rest >= v) { out.push(`${below1000(Math.floor(rest / v))} ${w}`); rest %= v; }
  }
  if (rest) out.push(rest < 100 && out.length ? `and ${below1000(rest)}` : below1000(rest));
  return out.join(" ");
}
/** 12500.5 -> "Kenya Shillings twelve thousand five hundred and fifty cents only" */
function amountInWords(amount) {
  const a = Math.round(Math.abs(Number(amount) || 0) * 100);
  const shillings = Math.floor(a / 100), cents = a % 100;
  let s = `Kenya Shillings ${intToWords(shillings)}`;
  if (cents) s += ` and ${intToWords(cents)} cent${cents === 1 ? "" : "s"}`;
  s += " only";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/* ---------------- payment institution logos ---------------- */
/** Which brand logos describe how this payment moved (keys of assets/payment-logos/*.png). */
function institutionKeys(p = {}) {
  const ch = String(p.channel || ""), prov = String(p.provider || ""), bank = p.bank_key || null;
  const ref = String(p.reference || "").toUpperCase();
  const keys = [];
  if (ch === "mpesa_stk" || ch === "mpesa_c2b" || prov === "mpesa") keys.push("mpesa");
  if (ch === "card" || prov === "pesapal") keys.push("pesapal", "visa", "mastercard");
  if (ch === "manual" && ref.startsWith("BANK_TRANSFER-")) keys.push("pesalink");
  if (bank) keys.push(bank);
  else if ((ch === "bank_ipn" || ch === "statement") && prov && prov !== "manual" && prov !== "mpesa") keys.push(prov);
  return [...new Set(keys)].filter((k) => /^[a-z0-9_-]{2,30}$/.test(k) && fs.existsSync(path.join(LOGO_DIR, `${k}.png`)));
}
/** Text for "cash" / "cheque" receipts that have no institution logo. */
function manualMethod(p = {}) {
  const ref = String(p.reference || "").toUpperCase();
  if (p.channel !== "manual") return null;
  if (ref.startsWith("CASH-")) return "Cash at the school";
  if (ref.startsWith("CHEQUE-")) return "Cheque";
  if (ref.startsWith("BANK_SLIP-")) return "Bank deposit slip";
  if (ref.startsWith("BANK_TRANSFER-")) return "Bank transfer / PesaLink";
  return "Recorded by the fees office";
}

/* ---------------- drawing helpers ---------------- */
function line(doc, x, y, w, color = RULE, width = 0.6) {
  doc.moveTo(x, y).lineTo(x + w, y).lineWidth(width).strokeColor(color).stroke();
}
function tryImage(doc, buf, x, y, opts) {
  if (!buf) return false;
  try { doc.image(buf, x, y, opts); return true; } catch { return false; }
}
const fmtDateTime = (d) => {
  const t = new Date(d);
  return Number.isNaN(t.getTime()) ? "-" : t.toLocaleString("en-GB", { timeZone: "Africa/Nairobi", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
};
const T = (v) => safeText(v == null ? "" : String(v)).replace(/[—–]/g, "-");

/* ---------------- the receipt ---------------- */
async function buildReceiptPdf({ payment, student, schoolName, balance, school = {}, verify = null, protect = true }) {
  const name = (school && school.name) || schoolName || "School";
  const hash = crypto.createHash("sha256").update(`${payment.receiptNo}|${payment.amount}|${payment.paid_at}|${(verify && verify.code) || ""}`).digest("hex");
  const seq = fingerprint(hash);

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A5", margin: 0, ...protectOptions(protect), info: { Title: `Receipt ${payment.receiptNo}`, Author: T(name), Subject: "Official fees receipt" } });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    const F = registerFonts(doc);

    const PW = doc.page.width, PH = doc.page.height; // 419.5 x 595.3
    const x0 = 30, W = PW - 2 * x0;
    const isReversed = payment.status === "reversed";
    const statusColor = isReversed ? RED : GREEN;
    const chip = isReversed ? "REVERSED" : "PAID";
    const micro = `${name} official fees receipt ${payment.receiptNo}${verify && verify.code ? " " + verify.code : ""} genuine`;

    /* ---- security furniture ---- */
    watermark(doc, `${name} · ${(student && student.name) || ""} · ${payment.receiptNo}`, { font: F.head, size: 7.5, opacity: 0.04, gap: 38 });
    beads(doc, 0, 0, PW, 8, { seq });
    beads(doc, 0, PH - 8, PW, 8, { seq });
    securityThread(doc, 12, 60, PH - 120, `${name} ${payment.receiptNo} genuine`, { font: F.bold, w: 4.5 });

    /* ---- letterhead ---- */
    const headTop = 22;
    const LOGO = 42;
    guilloche(doc, x0, headTop - 6, W, LOGO + 12, { color: S.green, opacity: 0.075, lines: 11, waves: 6 });
    const hasLogo = tryImage(doc, school.logo, x0, headTop, { fit: [LOGO, LOGO], align: "center", valign: "center" });
    if (!hasLogo) crest(doc, x0 + LOGO / 2, headTop + LOGO / 2, LOGO - 4, { fonts: F, initials: initialsOf(name) });
    tryImage(doc, school.govLogo, x0 + W - LOGO, headTop, { fit: [LOGO, LOGO], align: "center", valign: "center" });
    const tx = x0 + LOGO + 8, tw = W - 2 * (LOGO + 8);
    let size = 12.5;
    const up = T(name.toUpperCase());
    doc.font(F.head);
    while (size > 8 && doc.fontSize(size).widthOfString(up) > tw) size -= 0.5;
    doc.fillColor(INK).text(up, tx, headTop + 1, { width: tw, align: "center", lineBreak: false, characterSpacing: 0.3 });
    doc.y = headTop + 1 + size * 1.25;
    if (school.motto) doc.fillColor(S.terra).font(F.bodyMed).fontSize(7).text(`"${T(school.motto)}"`, tx, doc.y, { width: tw, align: "center", lineBreak: false }), doc.y += 1.5;
    const contact = [school.address, school.phone ? `Tel: ${school.phone}` : null, school.email, school.website].filter(Boolean).map(T).join("  ·  ");
    if (contact) doc.fillColor(MUTED).font(F.body).fontSize(6.4).text(contact, tx, doc.y + 1, { width: tw, align: "center", height: 16, ellipsis: true });

    let y = Math.max(doc.y, headTop + LOGO) + 6;
    doc.rect(x0, y, W, 1.2).fill(S.green);
    microLine(doc, x0, x0 + W, y + 2.6, micro, { font: F.body, size: 2, color: S.green });
    y += 10;

    /* ---- title row ---- */
    doc.fillColor(S.terra).font(F.body).fontSize(6).text("OFFICIAL FEES RECEIPT", x0, y, { characterSpacing: 1.6, lineBreak: false });
    doc.fillColor(S.green).font(F.head).fontSize(15).text(T(payment.receiptNo), x0, y + 8, { lineBreak: false });
    doc.font(F.bold).fontSize(7.5);
    const chipW = doc.widthOfString(chip) + 18;
    doc.roundedRect(x0 + W - chipW, y + 2, chipW, 15, 7.5).fillAndStroke(isReversed ? "#FFFFFF" : S.green, statusColor);
    doc.fillColor(isReversed ? statusColor : "#FFFFFF").text(chip, x0 + W - chipW, y + 6, { width: chipW, align: "center", characterSpacing: 0.9, lineBreak: false });
    doc.fillColor(MUTED).font(F.body).fontSize(6.2).text("DATE PAID", x0 + W - 150, y + 20, { width: 150, align: "right", characterSpacing: 0.6, lineBreak: false });
    doc.fillColor(INK).font(F.bold).fontSize(8).text(fmtDateTime(payment.paid_at), x0 + W - 170, y + 28, { width: 170, align: "right", lineBreak: false });
    y += 44;

    /* ---- amount panel (with the school's seal) ---- */
    const panelH = 72;
    doc.roundedRect(x0, y, W, panelH, 6).fill(S.cream);
    guilloche(doc, x0 + 1, y + 1, W - 2, panelH - 2, { color: S.green, opacity: 0.09, lines: 10, waves: 5 });
    doc.roundedRect(x0, y, W, panelH, 6).lineWidth(0.7).strokeColor(S.green).stroke();
    const sealR = 29;
    seal(doc, x0 + W - sealR - 10, y + panelH / 2, sealR, { fonts: F, name, line2: isReversed ? "Reversed" : "Fees office", year: String(new Date(payment.paid_at || Date.now()).getFullYear() || ""), initials: initialsOf(name), logo: school.logo || null, color: statusColor });
    const aw = W - 2 * sealR - 34;
    doc.fillColor(MUTED).font(F.body).fontSize(6.4).text("AMOUNT RECEIVED", x0 + 12, y + 10, { characterSpacing: 0.9, lineBreak: false });
    let as = 22;
    const amt = T(fmtKes(payment.amount));
    doc.font(F.head);
    while (as > 13 && doc.fontSize(as).widthOfString(amt) > aw) as -= 1;
    doc.fillColor(INK).text(amt, x0 + 12, y + 20, { width: aw, lineBreak: false });
    doc.fillColor(S.body).font(F.bodyMed).fontSize(7).text(amountInWords(payment.amount), x0 + 12, y + 47, { width: aw, height: 20, ellipsis: true });
    y += panelH + 10;

    /* ---- details ---- */
    const rows = [
      ["Student", student ? student.name : "-"],
      ["Admission no.", (student && student.admissionNo) || "Not assigned"],
      ["Class", (student && student.studentClass) || "-"],
      ["Paid by", payment.payer_name || "-"],
      ["Transaction ref.", payment.reference || "-"],
      ["Channel", payment.channelLabel || "-"],
    ];
    if (isReversed && payment.reversed_reason) rows.push(["Reversal reason", payment.reversed_reason]);
    const colW = (W - 14) / 2;
    line(doc, x0, y, W);
    for (let i = 0; i < rows.length; i += 2) {
      const ry = y + 5;
      let h = 0;
      [rows[i], rows[i + 1]].forEach((r, j) => {
        if (!r) return;
        const cx = x0 + j * (colW + 14);
        doc.fillColor(MUTED).font(F.body).fontSize(6).text(r[0].toUpperCase(), cx, ry, { width: colW, characterSpacing: 0.6, lineBreak: false });
        doc.fillColor(INK).font(F.bold).fontSize(8.6).text(T(r[1]), cx, ry + 8, { width: colW, height: 22, ellipsis: true });
        h = Math.max(h, doc.y - ry);
      });
      y = ry + h + 4;
      line(doc, x0, y, W);
    }

    /* ---- payment institutions ---- */
    y += 7;
    doc.fillColor(MUTED).font(F.body).fontSize(6).text("PAID THROUGH", x0, y, { characterSpacing: 0.6, lineBreak: false });
    y += 9;
    const keys = institutionKeys(payment);
    const LH = 20;
    let lx = x0;
    for (const k of keys) {
      const box = { w: k === "visa" || k === "mastercard" ? 36 : 60 };
      try {
        doc.roundedRect(lx, y, box.w + 10, LH + 6, 4).lineWidth(0.5).strokeColor(RULE).stroke();
        doc.image(path.join(LOGO_DIR, `${k}.png`), lx + 5, y + 3, { fit: [box.w, LH], align: "center", valign: "center" });
        lx += box.w + 16;
      } catch { /* unreadable logo: skip */ }
    }
    const via = [manualMethod(payment) || payment.channelLabel, payment.bankName && payment.bankName !== payment.channelLabel ? payment.bankName : null].filter(Boolean).map(T).join("  ·  ");
    doc.fillColor(INK).font(F.body).fontSize(8).text(via || "-", lx === x0 ? x0 : lx + 2, y + (LH + 6) / 2 - 4, { width: x0 + W - (lx === x0 ? x0 : lx + 2), lineBreak: false, ellipsis: true });
    y += LH + 13;

    /* ---- balance ---- */
    if (balance !== undefined && balance !== null) {
      doc.roundedRect(x0, y, W, 24, 5).lineWidth(0.6).strokeColor(RULE).stroke();
      const label = balance < 0 ? "Credit on account today" : "Fees balance today";
      doc.fillColor(MUTED).font(F.body).fontSize(7.6).text(label, x0 + 10, y + 8, { lineBreak: false });
      doc.fillColor(balance > 0 ? S.terra : S.green).font(F.bold).fontSize(9.6)
        .text(balance === 0 ? "Fully paid" : T(fmtKes(Math.abs(balance))), x0 + 10, y + 7, { width: W - 20, align: "right", lineBreak: false });
      y += 32;
    }

    /* ---- verification ---- */
    const vTop = Math.max(y + 2, PH - 150);
    line(doc, x0, vTop, W);
    const QR = 74;
    const hasQr = verify && verify.url ? qrVector(doc, verify.url, x0, vTop + 10, QR, S.ink) > 0 : false;
    const vx = hasQr ? x0 + QR + 12 : x0;
    const vw = W - (vx - x0) - 92;
    doc.fillColor(S.green).font(F.head).fontSize(9).text("Verify this receipt", vx, vTop + 10, { width: vw, lineBreak: false });
    doc.fillColor(MUTED).font(F.body).fontSize(6.8).text(
      hasQr ? "Scan the QR code with a phone camera, or open the link below and enter the code. The page confirms the amount and date held by the school."
        : "Contact the school fees office with the receipt number to confirm this receipt.",
      vx, vTop + 23, { width: vw });
    if (verify && verify.code) {
      doc.fillColor(MUTED).font(F.body).fontSize(5.8).text("VERIFICATION CODE", vx, doc.y + 4, { characterSpacing: 0.8, lineBreak: false });
      doc.fillColor(S.terra).font(F.head).fontSize(11).text(T(verify.code), vx, doc.y + 7, { characterSpacing: 0.8, lineBreak: false });
      doc.y += 13;
    }
    if (verify && verify.url) doc.fillColor(MUTED).font(F.body).fontSize(5.6).text(verify.url, vx, doc.y + 3, { width: vw + 84, lineBreak: false, ellipsis: true });
    const sx = x0 + W - 82;
    doc.roundedRect(sx, vTop + 10, 82, 60, 4).dash(2, { space: 2 }).lineWidth(0.5).strokeColor(MUTED).stroke().undash();
    doc.fillColor(MUTED).font(F.body).fontSize(6.2).text("Fees office stamp", sx, vTop + 74, { width: 82, align: "center", lineBreak: false });

    /* ---- footer ---- */
    const fy = PH - 30;
    microLine(doc, x0, x0 + W, fy - 6, micro, { font: F.body, size: 2, color: S.mid });
    doc.fillColor(MUTED).font(F.body).fontSize(5.9).text(
      "Computer-generated receipt, valid without a signature. Any alteration makes it void.", x0, fy, { width: W, lineBreak: false });
    const pg = `${T(payment.receiptNo)}  ·  Generated ${fmtDateTime(new Date())}  ·  Page 1 of 1`;
    doc.font(F.bodyMed).fontSize(5.9);
    doc.text(pg, x0 + W - doc.widthOfString(pg), fy + 8, { lineBreak: false });

    if (isReversed) {
      doc.save();
      doc.fillOpacity(0.12).fillColor(RED).font(F.head).fontSize(60);
      doc.rotate(-32, { origin: [PW / 2, PH / 2] });
      doc.text("REVERSED", 0, PH / 2 - 30, { width: PW, align: "center", lineBreak: false });
      doc.restore();
    }
    doc.end();
  });
}

module.exports = { buildReceiptPdf, amountInWords, institutionKeys, manualMethod, LOGO_DIR };
