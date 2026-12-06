/**
 * Fee structure document (A4 portrait, letterhead style like the fee receipt).
 *
 *   buildFeeStructurePdf({ structure, school, channels, link, student }) -> Promise<Buffer>
 *
 *   structure  a fee structure row (name, academic_year, classes, residence, terms, items, due_dates, notes)
 *   school     { name, motto, address, phone, email, website, logo: Buffer, govLogo: Buffer }
 *   channels   the school's payment channels (studentFees service paymentChannels()): M-Pesa paybill /
 *              till and bank accounts with their account-number format
 *   link       optional public link printed in the footer
 *   student    optional { name, admissionNo } — when given, the account numbers are filled in for that
 *              student; otherwise they read "<admission no.>"
 *
 *   security   optional { docNo, code, url, fingerprint } from the documents register
 *              (utils/docKit/registry.js): printed with a QR code so a parent can check the copy
 *   protect    default true: the file prints but cannot be edited
 *
 * Savannah house style (update 17): house fonts and colours, crest or logo, the school's seal by the
 * totals, and the security layers (guilloche, microtext rules, personalised watermark, colour thread,
 * bead border carrying the document fingerprint). Full outlines only (UI_RULES §1).
 */
const PDFDocument = require("pdfkit");
const { totalsOf, RESIDENCE } = require("./service");
const { SAVANNAH: S, registerFonts } = require("../../utils/docKit/theme");
const { guilloche, microLine, watermark, securityThread, beads, seal, protectOptions } = require("../../utils/docKit/security");
const { qrVector, crest, initialsOf } = require("../../utils/docKit/draw");
const { amountInWords } = require("../studentFees/receiptPdf");

const INK = S.ink;
const MUTED = S.mid;
const RULE = S.line;
const BRAND = S.green;
const HEAD_BG = S.green;
const ZEBRA = S.cream;
const fmtGenerated = (d = new Date()) => d.toLocaleString("en-GB", { timeZone: "Africa/Nairobi", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

const money = (n) => Number(n || 0).toLocaleString("en-KE", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const fmtDate = (d) => {
  if (!d) return "";
  const x = new Date(String(d).length === 10 ? `${d}T00:00:00` : d);
  return Number.isNaN(x.getTime()) ? String(d) : x.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
};
const clean = (s) => String(s == null ? "" : s).replace(/[^\x20-\x7E\u00A0-\u00FF\n]/g, "");

function tryImage(doc, buf, x, y, opts) {
  if (!buf) return false;
  try { doc.image(buf, x, y, opts); return true; } catch { return false; }
}

const fillAccount = (format, { account = "", admNo = "" }) =>
  String(format || "{account}").split("{account}").join(account).split("{admNo}").join(admNo);

/** One line per channel, e.g. "M-Pesa  Paybill 123456  Account: <admission no.>". */
function payLines(channels = [], student) {
  const adm = student && student.admissionNo ? String(student.admissionNo) : "<admission no.>";
  const out = [];
  for (const c of channels) {
    if (c.kind === "mpesa") {
      if (c.till) out.push({ name: "M-Pesa", detail: `Buy Goods till ${c.till}` });
      else if (c.paybill) out.push({ name: "M-Pesa", detail: `Paybill ${c.paybill}   Account: ${fillAccount(c.accountFormat || "{admNo}", { admNo: adm })}` });
      else if (c.stk) out.push({ name: "M-Pesa", detail: "Pay from the student portal (Fees > Pay now)" });
    } else if (c.kind === "bank") {
      const parts = [`A/C ${c.accountNumber}`];
      if (c.accountName) parts.push(c.accountName);
      if (c.branch) parts.push(`${c.branch} branch`);
      const fmt = c.accountFormat || "{account}";
      const ref = fmt.includes("{admNo}") ? `Account: ${fillAccount(fmt, { account: c.accountNumber, admNo: adm })}` : `Reference: ${adm}`;
      out.push({ name: c.name, detail: `${parts.join(", ")}.   ${ref}` });
      if (c.paybill) out.push({ name: `${c.name} via M-Pesa`, detail: `Paybill ${c.paybill}   Account: ${fillAccount(c.accountFormat || "{account}", { account: c.accountNumber, admNo: adm })}` });
    } else if (c.kind === "card") {
      out.push({ name: "Card", detail: "Visa / Mastercard from the student portal (Fees > Pay now)" });
    }
  }
  return out;
}

async function buildFeeStructurePdf({ structure: s, school = {}, channels = [], link = "", student = null, security = null, protect = true }) {
  const name = clean(school.name || "School");
  const totals = totalsOf(s);
  const terms = s.terms || [];

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 0, bufferPages: true, ...protectOptions(protect), info: { Title: `Fee structure ${s.name} ${s.academic_year}`, Author: name, Subject: "Fee structure" } });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    const FN = registerFonts(doc);
    const FONT = { "Helvetica": FN.body, "Helvetica-Bold": FN.bold, "Helvetica-Oblique": FN.bodyMed };
    const font = doc.font.bind(doc);
    doc.font = (f, ...rest) => font(FONT[f] || f, ...rest);
    const sec = security || null;

    const PW = doc.page.width, PH = doc.page.height; // 595 x 842
    const M = 40, W = PW - 2 * M;
    const BOTTOM = PH - 56;

    /* ---- letterhead ---- */
    const headTop = 30;
    const LOGO = 54;
    guilloche(doc, M, headTop - 8, W, LOGO + 16, { color: S.green, opacity: 0.075, lines: 12, waves: 6 });
    const hasLogo = tryImage(doc, school.logo, M, headTop, { fit: [LOGO, LOGO], align: "center", valign: "center" });
    if (!hasLogo) crest(doc, M + LOGO / 2, headTop + LOGO / 2, LOGO - 4, { fonts: FN, initials: initialsOf(name) });
    tryImage(doc, school.govLogo, M + W - LOGO, headTop, { fit: [LOGO, LOGO], align: "center", valign: "center" });
    const side = LOGO + 10;
    const tx = M + side, tw = W - 2 * side;
    let hs = 16;
    font(FN.head);
    while (hs > 10 && doc.fontSize(hs).widthOfString(name.toUpperCase()) > tw) hs -= 0.5;
    doc.fillColor(INK).text(name.toUpperCase(), tx, headTop + 2, { width: tw, align: "center", characterSpacing: 0.5, lineBreak: false });
    doc.y = headTop + 2 + hs * 1.25;
    if (school.motto) doc.fillColor(S.terra).font("Helvetica-Oblique").fontSize(8.5).text(`"${clean(school.motto)}"`, tx, doc.y + 1, { width: tw, align: "center" });
    const contact = [school.address, school.phone ? `Tel: ${school.phone}` : null, school.email, school.website].filter(Boolean).map(clean).join("  ·  ");
    doc.fillColor(MUTED).font("Helvetica").fontSize(7.8);
    if (contact) doc.text(contact, tx, doc.y + 2, { width: tw, align: "center" });

    let y = Math.max(doc.y, headTop + LOGO) + 8;
    doc.rect(M, y, W, 1.4).fill(S.green);
    microLine(doc, M, M + W, y + 3, `${name} · ${(sec && sec.docNo) || "fee structure"} · genuine`, { font: FN.body, size: 2.1, color: S.green });
    y += 16;

    /* ---- title ---- */
    const vbW = sec && sec.code ? 172 : 0;
    const tW = W - vbW - (vbW ? 12 : 0);
    const ty0 = y;
    doc.fillColor(S.terra).font("Helvetica").fontSize(7).text("OFFICIAL DOCUMENT", M, y, { characterSpacing: 1.6, lineBreak: false });
    font(FN.head);
    doc.fillColor(S.green).fontSize(18).text(`Fee structure ${clean(s.academic_year)}`, M, y + 10, { width: tW });
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(10.5).text(clean(s.name), M, doc.y + 1, { width: tW });
    y = doc.y + 4;
    if (vbW) {
      const bx = M + W - vbW, QR = 52;
      doc.roundedRect(bx, ty0, vbW, QR + 8, 4).lineWidth(0.6).strokeColor(RULE).stroke();
      if (sec.url) qrVector(doc, sec.url, bx + 4, ty0 + 4, QR, INK);
      const ix = bx + QR + 10, iw = vbW - QR - 14;
      doc.fillColor(MUTED).font("Helvetica").fontSize(6).text("DOCUMENT NO.", ix, ty0 + 6, { characterSpacing: 0.8, lineBreak: false });
      doc.fillColor(INK).font("Helvetica-Bold").fontSize(8).text(sec.docNo || "-", ix, ty0 + 13, { width: iw, lineBreak: false });
      doc.fillColor(MUTED).font("Helvetica").fontSize(6).text("VERIFICATION CODE", ix, ty0 + 26, { characterSpacing: 0.8, lineBreak: false });
      font(FN.head);
      doc.fillColor(S.terra).fontSize(9.5).text(sec.code, ix, ty0 + 33, { width: iw, lineBreak: false, characterSpacing: 0.6 });
      doc.fillColor(MUTED).font("Helvetica").fontSize(5.6).text("Scan or enter the code to verify", ix, ty0 + 47, { width: iw, lineBreak: false });
      y = Math.max(y, ty0 + QR + 8);
    }
    y += 10;

    /* ---- facts box (full outline) ---- */
    const facts = [
      ["Classes", (s.classes || []).join(", ")],
      ["Applies to", RESIDENCE[s.residence] || RESIDENCE.all],
      ["Academic year", s.academic_year],
      ["Total for the year", `KES ${money(totals.year)}`],
    ];
    if (student) facts.unshift(["Student", `${student.name || ""}${student.admissionNo ? `  (Adm. ${student.admissionNo})` : ""}`]);
    const colW = W / 2;
    const rowsN = Math.ceil(facts.length / 2);
    const boxH = rowsN * 30 + 8;
    doc.roundedRect(M, y, W, boxH, 4).lineWidth(0.6).strokeColor(RULE).stroke();
    facts.forEach(([k, v], i) => {
      const cx = M + 12 + (i % 2) * colW;
      const cy = y + 8 + Math.floor(i / 2) * 30;
      doc.fillColor(MUTED).font("Helvetica").fontSize(7.5).text(k.toUpperCase(), cx, cy, { width: colW - 24, characterSpacing: 0.5 });
      doc.fillColor(INK).font("Helvetica-Bold").fontSize(9.5).text(clean(v), cx, cy + 10, { width: colW - 24, height: 12, ellipsis: true });
    });
    y += boxH + 14;

    /* ---- the table: vote heads x terms ---- */
    const nCols = terms.length + 1; // + total
    const firstW = Math.max(150, W - nCols * 78);
    const numW = (W - firstW) / nCols;
    const fs = nCols > 5 ? 8 : 9;
    const xs = [M];
    for (let i = 0; i < nCols; i++) xs.push(M + firstW + i * numW);

    const headH = 22;
    const drawHead = () => {
      doc.rect(M, y, W, headH).fill(HEAD_BG);
      doc.fillColor("#FFFFFF").font("Helvetica-Bold").fontSize(fs);
      doc.text("VOTE HEAD", M + 8, y + 7, { width: firstW - 12, characterSpacing: 0.4 });
      terms.forEach((t, i) => doc.text(clean(t).toUpperCase(), xs[i + 1], y + 7, { width: numW - 8, align: "right", characterSpacing: 0.3 }));
      doc.text("TOTAL", xs[nCols], y + 7, { width: numW - 8, align: "right", characterSpacing: 0.4 });
      y += headH;
    };
    const newPage = () => { doc.addPage({ size: "A4", margin: 0 }); y = 44; };
    drawHead();

    (s.items || []).forEach((it, idx) => {
      doc.font("Helvetica").fontSize(fs);
      const h = Math.max(19, doc.heightOfString(clean(it.vote_head), { width: firstW - 16 }) + 9);
      if (y + h > BOTTOM) { newPage(); drawHead(); }
      if (idx % 2 === 1) doc.rect(M, y, W, h).fill(ZEBRA);
      doc.fillColor(INK).font("Helvetica").fontSize(fs).text(clean(it.vote_head), M + 8, y + 5, { width: firstW - 16 });
      terms.forEach((t, i) => {
        const v = Number((it.amounts || {})[t]) || 0;
        doc.fillColor(v ? INK : MUTED).text(v ? money(v) : "-", xs[i + 1], y + 5, { width: numW - 8, align: "right" });
      });
      doc.fillColor(INK).font("Helvetica-Bold").text(money(totals.rows[idx]), xs[nCols], y + 5, { width: numW - 8, align: "right" });
      doc.moveTo(M, y + h).lineTo(M + W, y + h).lineWidth(0.4).strokeColor(RULE).stroke();
      y += h;
    });

    // totals
    if (y + 44 > BOTTOM) { newPage(); drawHead(); }
    doc.rect(M, y, W, 22).fill(S.sand);
    doc.moveTo(M, y).lineTo(M + W, y).lineWidth(0.9).strokeColor(S.green).stroke();
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(fs + 0.5).text("TOTAL (KES)", M + 8, y + 7, { width: firstW - 12 });
    terms.forEach((t, i) => doc.text(money(totals.byTerm[t]), xs[i + 1], y + 7, { width: numW - 8, align: "right" }));
    doc.fillColor(S.terra).text(money(totals.year), xs[nCols], y + 7, { width: numW - 8, align: "right" });
    y += 22;
    doc.moveTo(M, y).lineTo(M + W, y).lineWidth(0.9).strokeColor(S.green).stroke();

    // due dates
    const due = s.due_dates || {};
    if (terms.some((t) => due[t])) {
      doc.fillColor(MUTED).font("Helvetica").fontSize(fs).text("Due by", M + 8, y + 6, { width: firstW - 12 });
      terms.forEach((t, i) => doc.fillColor(INK).text(due[t] ? fmtDate(due[t]) : "-", xs[i + 1], y + 6, { width: numW - 8, align: "right" }));
      y += 20;
      doc.moveTo(M, y).lineTo(M + W, y).lineWidth(0.4).strokeColor(RULE).stroke();
    }
    // the year's total in words, and the school's official seal beside it
    if (y + 70 > BOTTOM) newPage();
    doc.fillColor(MUTED).font("Helvetica").fontSize(6.8).text("TOTAL FOR THE YEAR, IN WORDS", M, y + 10, { characterSpacing: 0.8, lineBreak: false });
    doc.fillColor(INK).font("Helvetica-Oblique").fontSize(9).text(amountInWords(totals.year), M, y + 20, { width: W - 100 });
    seal(doc, M + W - 40, y + 32, 32, { fonts: FN, name, line2: "Official seal", year: String(new Date().getFullYear()), initials: initialsOf(name), logo: school.logo || null });
    y = Math.max(doc.y, y + 64) + 12;

    /* ---- how to pay ---- */
    const lines = payLines(channels, student);
    const section = (title) => {
      if (y + 40 > BOTTOM) newPage();
      doc.fillColor(BRAND).font("Helvetica-Bold").fontSize(9.5).text(title.toUpperCase(), M, y, { characterSpacing: 0.8 });
      y = doc.y + 4;
      doc.moveTo(M, y).lineTo(M + W, y).lineWidth(0.5).strokeColor(RULE).stroke();
      y += 7;
    };
    if (lines.length) {
      section("How to pay");
      for (const l of lines) {
        doc.font("Helvetica").fontSize(9);
        const h = Math.max(14, doc.heightOfString(clean(l.detail), { width: W - 140 }) + 4);
        if (y + h > BOTTOM) newPage();
        doc.fillColor(INK).font("Helvetica-Bold").fontSize(9).text(clean(l.name), M, y, { width: 130 });
        doc.fillColor(INK).font("Helvetica").fontSize(9).text(clean(l.detail), M + 140, y, { width: W - 140 });
        y += h;
      }
      doc.fillColor(MUTED).font("Helvetica-Oblique").fontSize(8).text("Always use the student's admission number as the account / reference so the payment is matched automatically. Keep the M-Pesa or bank slip.", M, y + 2, { width: W });
      y = doc.y + 14;
    }

    /* ---- notes ---- */
    if (s.notes) {
      section("Notes");
      doc.fillColor(INK).font("Helvetica").fontSize(9);
      const text = clean(s.notes);
      if (y + doc.heightOfString(text, { width: W }) > BOTTOM) newPage();
      doc.text(text, M, y, { width: W, lineGap: 1.5 });
      y = doc.y + 14;
    }

    /* ---- security layers and footer on every page ---- */
    const range = doc.bufferedPageRange();
    const generated = fmtGenerated();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      watermark(doc, `${name} · fee structure ${clean(s.academic_year)} · ${(sec && sec.docNo) || ""}`, { font: FN.head, size: 9, opacity: 0.035 });
      securityThread(doc, 14, 70, PH - 140, `${name} ${(sec && sec.docNo) || ""} genuine`, { font: FN.bold });
      beads(doc, 0, 0, PW, 9, { seq: sec && sec.fingerprint });
      beads(doc, 0, PH - 9, PW, 9, { seq: sec && sec.fingerprint });
      const fy = PH - 42;
      microLine(doc, M, M + W, fy - 1, `${name} · ${(sec && sec.docNo) || "fee structure"} · page ${i - range.start + 1} · genuine`, { font: FN.body, size: 2.1, color: S.mid });
      const left = link ? `View online: ${link}` : `${name} - fee structure ${clean(s.academic_year)}`;
      doc.fillColor(MUTED).font("Helvetica").fontSize(7.2).text(left, M, fy + 6, { width: W - 230, lineBreak: false, ellipsis: true });
      const pg = `${sec && sec.docNo ? `${sec.docNo}  ·  ` : ""}Generated ${generated}  ·  Page ${i - range.start + 1} of ${range.count}`;
      doc.font("Helvetica").fontSize(7.2);
      doc.text(pg, M + W - doc.widthOfString(pg), fy + 6, { lineBreak: false });
      doc.text(`Issued ${fmtDate(s.published_at || new Date())}`, M, fy + 17, { width: W, lineBreak: false });
    }
    doc.end();
  });
}

module.exports = { buildFeeStructurePdf, payLines };
