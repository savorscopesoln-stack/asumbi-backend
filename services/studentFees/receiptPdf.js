/**
 * Official fee receipt (A5 portrait), letterhead style with security features.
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
 * pdfkit standard fonts only (WinAnsi), so no emoji / non-Latin glyphs.
 */
const fs = require("fs");
const path = require("path");
const PDFDocument = require("pdfkit");
const { fmtKes } = require("./util");

let QRCode = null;
try { QRCode = require("qrcode"); } catch { QRCode = null; }

const INK = "#1C1917";
const MUTED = "#6B6B6B";
const RULE = "#E4E2DD";
const BRAND = "#8B1E2D";
const GREEN = "#15803D";
const RED = "#B42318";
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

/** Guilloche: interlaced sine waves clipped to a rectangle. */
function guilloche(doc, x, y, w, h, { color = BRAND, opacity = 0.11, waves = 9 } = {}) {
  doc.save();
  doc.rect(x, y, w, h).clip();
  doc.strokeOpacity(opacity).lineWidth(0.35).strokeColor(color);
  const cy = y + h / 2;
  for (let k = 0; k < waves; k++) {
    for (const sign of [1, -1]) {
      const amp = (h / 2) * (0.35 + 0.65 * (k / Math.max(1, waves - 1)));
      const phase = (k * Math.PI) / waves;
      doc.moveTo(x, cy + sign * amp * Math.sin(phase));
      for (let px = 2; px <= w; px += 2) {
        const t = px / 26;
        doc.lineTo(x + px, cy + sign * amp * Math.sin(t + phase) * Math.cos(t / 3.1 - phase));
      }
      doc.stroke();
    }
  }
  doc.restore();
}

/** Spirograph rosette seal (hypotrochoid) with a ring of text-free petals. */
function rosette(doc, cx, cy, r, color, opacity = 0.55) {
  doc.save();
  doc.strokeOpacity(opacity).lineWidth(0.3).strokeColor(color);
  const R = r, rr = r * 0.37, d = r * 0.62;
  const steps = 900, turns = 37; // rr/R ratio closes after `turns` loops
  for (let i = 0; i <= steps; i++) {
    const t = (i / steps) * Math.PI * 2 * turns / 3.7;
    const px = cx + ((R - rr) * Math.cos(t) + d * Math.cos(((R - rr) / rr) * t)) * 0.62;
    const py = cy + ((R - rr) * Math.sin(t) - d * Math.sin(((R - rr) / rr) * t)) * 0.62;
    if (i === 0) doc.moveTo(px, py); else doc.lineTo(px, py);
  }
  doc.stroke();
  doc.strokeOpacity(Math.min(1, opacity + 0.25)).lineWidth(0.8).circle(cx, cy, r).stroke();
  doc.lineWidth(0.4).circle(cx, cy, r - 3).stroke();
  doc.restore();
}

/** Full-width microtext security strip (3pt repeated text) between two hairlines. */
function microStrip(doc, x, y, w, text, color = BRAND) {
  doc.save();
  doc.rect(x, y, w, 8).clip();
  line(doc, x, y + 0.3, w, color, 0.4);
  line(doc, x, y + 7.7, w, color, 0.4);
  doc.fillColor(color).font("Helvetica").fontSize(3.1);
  const unit = `${text}  `;
  let s = unit;
  while (doc.widthOfString(s) < w + 40) s += unit;
  doc.text(s, x, y + 2.6, { lineBreak: false });
  doc.restore();
}

/** Diagonal repeated watermark text across a region. */
function watermark(doc, x, y, w, h, text) {
  doc.save();
  doc.rect(x, y, w, h).clip();
  doc.fillOpacity(0.035).fillColor(BRAND).font("Helvetica-Bold").fontSize(9);
  doc.rotate(-30, { origin: [x + w / 2, y + h / 2] });
  const unit = `${text}     `;
  let s = unit;
  while (doc.widthOfString(s) < w * 2) s += unit;
  for (let yy = y - h; yy < y + h * 2; yy += 26) {
    doc.text(s, x - w * 0.6, yy, { lineBreak: false });
  }
  doc.restore();
}

function tryImage(doc, buf, x, y, opts) {
  if (!buf) return false;
  try { doc.image(buf, x, y, opts); return true; } catch { return false; }
}

const fmtDateTime = (d) => {
  const t = new Date(d);
  return Number.isNaN(t.getTime()) ? "—" : t.toLocaleString("en-KE", { timeZone: "Africa/Nairobi", dateStyle: "medium", timeStyle: "short" });
};

async function qrPng(text) {
  if (!QRCode || !text) return null;
  try {
    return await QRCode.toBuffer(text, { margin: 0, width: 240, errorCorrectionLevel: "M", color: { dark: "#111111", light: "#FFFFFF" } });
  } catch { return null; }
}

/* ---------------- the receipt ---------------- */
async function buildReceiptPdf({ payment, student, schoolName, balance, school = {}, verify = null }) {
  const qr = verify && verify.url ? await qrPng(verify.url) : null;
  const name = (school && school.name) || schoolName || "School";

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A5", margin: 0, info: { Title: `Receipt ${payment.receiptNo}`, Author: name, Subject: "Official fees receipt" } });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const PW = doc.page.width, PH = doc.page.height; // 419.5 x 595.3
    const F = 16; // frame inset
    const x0 = F + 16, W = PW - 2 * x0;
    const isReversed = payment.status === "reversed";
    const statusColor = isReversed ? RED : GREEN;
    const micro = `${name.toUpperCase()} OFFICIAL FEES RECEIPT ${payment.receiptNo}${verify && verify.code ? " " + verify.code : ""}`;

    // Frame: two full outlines
    doc.lineWidth(1).strokeColor(BRAND).rect(F, F, PW - 2 * F, PH - 2 * F).stroke();
    doc.lineWidth(0.35).strokeColor(BRAND).rect(F + 3, F + 3, PW - 2 * F - 6, PH - 2 * F - 6).stroke();

    // Watermark across the body (behind everything else)
    watermark(doc, F + 4, F + 120, PW - 2 * F - 8, PH - 2 * F - 200, `${name.toUpperCase()}  OFFICIAL RECEIPT`);

    // Top microtext strip
    microStrip(doc, F + 6, F + 7, PW - 2 * F - 12, micro);

    /* ---- letterhead ---- */
    const headTop = F + 22;
    guilloche(doc, F + 6, headTop - 4, PW - 2 * F - 12, 64, { opacity: 0.07, waves: 7 });
    const LOGO = 46;
    const hasLogo = tryImage(doc, school.logo, x0, headTop, { fit: [LOGO, LOGO], align: "center", valign: "center" });
    const hasGov = tryImage(doc, school.govLogo, x0 + W - LOGO, headTop, { fit: [LOGO, LOGO], align: "center", valign: "center" });
    const tx = x0 + (hasLogo || hasGov ? LOGO + 8 : 0);
    const tw = W - (hasLogo || hasGov ? 2 * (LOGO + 8) : 0);
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(name.length > 38 ? 11.5 : 13).text(name.toUpperCase(), tx, headTop + 2, { width: tw, align: "center", lineGap: 0 });
    if (school.motto) doc.fillColor(BRAND).font("Helvetica-Oblique").fontSize(7.5).text(`"${school.motto}"`, tx, doc.y + 1, { width: tw, align: "center" });
    const contact = [school.address, school.phone ? `Tel: ${school.phone}` : null].filter(Boolean).join("  |  ");
    const web = [school.email, school.website].filter(Boolean).join("  |  ");
    doc.fillColor(MUTED).font("Helvetica").fontSize(7);
    if (contact) doc.text(contact, tx, doc.y + 2, { width: tw, align: "center" });
    if (web) doc.text(web, tx, doc.y + 1, { width: tw, align: "center" });

    /* ---- title ---- */
    let y = Math.max(doc.y, hasLogo || hasGov ? headTop + LOGO : 0) + 10;
    line(doc, x0, y, W, BRAND, 0.8);
    line(doc, x0, y + 2, W, BRAND, 0.3);
    y += 9;
    doc.fillColor(BRAND).font("Helvetica-Bold").fontSize(11).text("OFFICIAL FEES RECEIPT", x0, y, { width: W, align: "center", characterSpacing: 2 });
    y = doc.y + 4;
    doc.fillColor(MUTED).font("Helvetica").fontSize(7.5).text("RECEIPT NO.", x0, y, { characterSpacing: 0.6 });
    doc.fillColor(INK).font("Courier-Bold").fontSize(11).text(payment.receiptNo, x0, y + 9);
    const chip = isReversed ? "REVERSED" : "PAID";
    doc.font("Helvetica-Bold").fontSize(8);
    const chipW = doc.widthOfString(chip) + 18;
    doc.roundedRect(x0 + W - chipW, y + 4, chipW, 16, 8).lineWidth(1).strokeColor(statusColor).stroke();
    doc.fillColor(statusColor).text(chip, x0 + W - chipW, y + 8.5, { width: chipW, align: "center", characterSpacing: 0.8 });
    doc.fillColor(MUTED).font("Helvetica").fontSize(7.5).text("DATE", x0 + W / 2 - 60, y, { width: 120, align: "center", characterSpacing: 0.6 });
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(8.5).text(fmtDateTime(payment.paid_at), x0 + W / 2 - 70, y + 10, { width: 140, align: "center" });
    y += 30;

    /* ---- amount panel ---- */
    const panelH = 70;
    doc.save();
    doc.roundedRect(x0, y, W, panelH, 6).fillOpacity(1).fill("#FBF8F7");
    doc.restore();
    guilloche(doc, x0 + 1, y + 1, W - 2, panelH - 2, { opacity: 0.09, waves: 6 });
    doc.roundedRect(x0, y, W, panelH, 6).lineWidth(0.8).strokeColor(BRAND).stroke();
    const sealR = 27;
    rosette(doc, x0 + W - sealR - 12, y + panelH / 2, sealR, statusColor, 0.5);
    doc.fillColor(statusColor).font("Helvetica-Bold").fontSize(isReversed ? 5.6 : 9)
      .text(chip, x0 + W - 2 * sealR - 12, y + panelH / 2 - (isReversed ? 3 : 4), { width: 2 * sealR, align: "center" });
    const aw = W - 2 * sealR - 36;
    doc.fillColor(MUTED).font("Helvetica").fontSize(7.5).text("AMOUNT RECEIVED", x0 + 12, y + 10, { characterSpacing: 0.6 });
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(21).text(fmtKes(payment.amount), x0 + 12, y + 20, { width: aw, lineBreak: false });
    doc.fillColor(INK).font("Helvetica-Oblique").fontSize(7.5).text(amountInWords(payment.amount), x0 + 12, y + 46, { width: aw, height: 20, ellipsis: true });
    y += panelH + 10;

    /* ---- details ---- */
    const rows = [
      ["Student", student ? student.name : "—"],
      ["Admission no.", (student && student.admissionNo) || "Not assigned"],
      ["Class", (student && student.studentClass) || "—"],
      ["Paid by", payment.payer_name || "—"],
      ["Transaction ref.", payment.reference || "—"],
      ["Channel", payment.channelLabel || "—"],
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
        doc.fillColor(MUTED).font("Helvetica").fontSize(7).text(r[0].toUpperCase(), cx, ry, { width: colW, characterSpacing: 0.4 });
        doc.fillColor(INK).font("Helvetica-Bold").fontSize(9).text(String(r[1]), cx, ry + 9, { width: colW });
        h = Math.max(h, doc.y - ry);
      });
      y = ry + h + 5;
      line(doc, x0, y, W);
    }

    /* ---- payment institutions ---- */
    y += 8;
    doc.fillColor(MUTED).font("Helvetica").fontSize(7).text("PAID THROUGH", x0, y, { characterSpacing: 0.4 });
    y += 10;
    const keys = institutionKeys(payment);
    const LH = 22;
    let lx = x0;
    for (const k of keys) {
      const box = { w: k === "visa" || k === "mastercard" ? 38 : 64 };
      try {
        doc.roundedRect(lx, y, box.w + 10, LH + 6, 4).lineWidth(0.5).strokeColor(RULE).stroke();
        doc.image(path.join(LOGO_DIR, `${k}.png`), lx + 5, y + 3, { fit: [box.w, LH], align: "center", valign: "center" });
        lx += box.w + 16;
      } catch { /* unreadable logo: skip */ }
    }
    const via = [manualMethod(payment) || payment.channelLabel, payment.bankName && payment.bankName !== payment.channelLabel ? payment.bankName : null].filter(Boolean).join(" · ");
    doc.fillColor(INK).font("Helvetica").fontSize(8.5).text(via || "—", lx === x0 ? x0 : lx + 2, y + (LH + 6) / 2 - 4, { width: x0 + W - (lx === x0 ? x0 : lx + 2) });
    y += LH + 14;

    /* ---- balance ---- */
    if (balance !== undefined && balance !== null) {
      doc.roundedRect(x0, y, W, 24, 5).lineWidth(0.6).strokeColor(RULE).stroke();
      const label = balance < 0 ? "Credit on account today" : "Fees balance today";
      doc.fillColor(MUTED).font("Helvetica").fontSize(8).text(label, x0 + 10, y + 8.5);
      doc.fillColor(balance > 0 ? BRAND : INK).font("Helvetica-Bold").fontSize(10)
        .text(balance === 0 ? "Fully paid" : fmtKes(Math.abs(balance)), x0 + 10, y + 7.5, { width: W - 20, align: "right" });
      y += 32;
    }

    /* ---- verification ---- */
    const vTop = Math.max(y + 4, PH - F - 150);
    line(doc, x0, vTop, W);
    const QR = 78;
    const hasQr = tryImage(doc, qr, x0, vTop + 10, { width: QR, height: QR });
    const vx = hasQr ? x0 + QR + 12 : x0;
    const vw = W - (vx - x0) - 90;
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(9).text("Verify this receipt", vx, vTop + 10, { width: vw });
    doc.fillColor(MUTED).font("Helvetica").fontSize(7.2).text(
      hasQr ? "Scan the QR code with a phone camera, or open the link below and enter the code. The page confirms the amount and date held by the school."
        : "Contact the school fees office with the receipt number to confirm this receipt.",
      vx, doc.y + 2, { width: vw });
    if (verify && verify.code) {
      doc.fillColor(MUTED).font("Helvetica").fontSize(6.8).text("VERIFICATION CODE", vx, doc.y + 5, { characterSpacing: 0.5 });
      doc.fillColor(BRAND).font("Courier-Bold").fontSize(12).text(verify.code, vx, doc.y + 1, { characterSpacing: 1 });
    }
    if (verify && verify.url) doc.fillColor(MUTED).font("Helvetica").fontSize(6).text(verify.url, vx, doc.y + 2, { width: vw + 80, lineBreak: false, ellipsis: true });
    // Office stamp box
    const sx = x0 + W - 82;
    doc.roundedRect(sx, vTop + 10, 82, 62, 4).dash(2, { space: 2 }).lineWidth(0.5).strokeColor(MUTED).stroke().undash();
    doc.fillColor(MUTED).font("Helvetica").fontSize(6.5).text("Fees office stamp", sx, vTop + 76, { width: 82, align: "center" });

    /* ---- footer ---- */
    doc.fillColor(MUTED).font("Helvetica").fontSize(6.4).text(
      `Computer-generated receipt, valid without a signature. Any alteration makes it void. Printed ${fmtDateTime(new Date())}.`,
      x0, PH - F - 28, { width: W, align: "center" });
    microStrip(doc, F + 6, PH - F - 15, PW - 2 * F - 12, micro);

    if (isReversed) {
      doc.save();
      doc.fillOpacity(0.13).fillColor(RED).font("Helvetica-Bold").fontSize(64);
      doc.rotate(-32, { origin: [PW / 2, PH / 2] });
      doc.text("REVERSED", 0, PH / 2 - 32, { width: PW, align: "center", lineBreak: false });
      doc.restore();
    }
    doc.end();
  });
}

module.exports = { buildReceiptPdf, amountInWords, institutionKeys, manualMethod, LOGO_DIR };
