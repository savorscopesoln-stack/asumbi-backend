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
 * Full outlines only, no one-sided accent stripes (UI_RULES §1). pdfkit standard fonts (WinAnsi).
 */
const PDFDocument = require("pdfkit");
const { totalsOf, RESIDENCE } = require("./service");

const INK = "#1C1917";
const MUTED = "#6B6B6B";
const RULE = "#E4E2DD";
const BRAND = "#8B1E2D";
const HEAD_BG = "#F6F1F0";
const ZEBRA = "#FAFAF9";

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

async function buildFeeStructurePdf({ structure: s, school = {}, channels = [], link = "", student = null }) {
  const name = clean(school.name || "School");
  const totals = totalsOf(s);
  const terms = s.terms || [];

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 0, bufferPages: true, info: { Title: `Fee structure ${s.name} ${s.academic_year}`, Author: name, Subject: "Fee structure" } });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const PW = doc.page.width, PH = doc.page.height; // 595 x 842
    const M = 40, W = PW - 2 * M;
    const BOTTOM = PH - 56;

    /* ---- letterhead ---- */
    const headTop = 34;
    const LOGO = 58;
    const hasLogo = tryImage(doc, school.logo, M, headTop, { fit: [LOGO, LOGO], align: "center", valign: "center" });
    const hasGov = tryImage(doc, school.govLogo, M + W - LOGO, headTop, { fit: [LOGO, LOGO], align: "center", valign: "center" });
    const side = hasLogo || hasGov ? LOGO + 10 : 0;
    const tx = M + side, tw = W - 2 * side;
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(name.length > 44 ? 14 : 16).text(name.toUpperCase(), tx, headTop + 2, { width: tw, align: "center" });
    if (school.motto) doc.fillColor(BRAND).font("Helvetica-Oblique").fontSize(9).text(`"${clean(school.motto)}"`, tx, doc.y + 1, { width: tw, align: "center" });
    const contact = [school.address, school.phone ? `Tel: ${school.phone}` : null].filter(Boolean).map(clean).join("  |  ");
    const web = [school.email, school.website].filter(Boolean).map(clean).join("  |  ");
    doc.fillColor(MUTED).font("Helvetica").fontSize(8.5);
    if (contact) doc.text(contact, tx, doc.y + 3, { width: tw, align: "center" });
    if (web) doc.text(web, tx, doc.y + 1, { width: tw, align: "center" });

    let y = Math.max(doc.y, side ? headTop + LOGO : 0) + 12;
    doc.moveTo(M, y).lineTo(M + W, y).lineWidth(1).strokeColor(BRAND).stroke();
    doc.moveTo(M, y + 2.5).lineTo(M + W, y + 2.5).lineWidth(0.35).strokeColor(BRAND).stroke();
    y += 14;

    /* ---- title ---- */
    doc.fillColor(BRAND).font("Helvetica-Bold").fontSize(13).text(`FEE STRUCTURE ${clean(s.academic_year)}`.toUpperCase(), M, y, { width: W, align: "center", characterSpacing: 1.5 });
    y = doc.y + 2;
    doc.fillColor(INK).font("Helvetica").fontSize(10.5).text(clean(s.name), M, y, { width: W, align: "center" });
    y = doc.y + 10;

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
      doc.rect(M, y, W, headH).lineWidth(0.5).strokeColor(RULE).stroke();
      doc.fillColor(INK).font("Helvetica-Bold").fontSize(fs);
      doc.text("VOTE HEAD", M + 8, y + 7, { width: firstW - 12, characterSpacing: 0.4 });
      terms.forEach((t, i) => doc.text(clean(t).toUpperCase(), xs[i + 1], y + 7, { width: numW - 8, align: "right", characterSpacing: 0.3 }));
      doc.text("TOTAL", xs[nCols], y + 7, { width: numW - 8, align: "right", characterSpacing: 0.4 });
      y += headH;
    };
    const newPage = () => { doc.addPage({ size: "A4", margin: 0 }); y = 40; };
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
    doc.rect(M, y, W, 22).fill(HEAD_BG);
    doc.moveTo(M, y).lineTo(M + W, y).lineWidth(0.9).strokeColor(INK).stroke();
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(fs + 0.5).text("TOTAL (KES)", M + 8, y + 7, { width: firstW - 12 });
    terms.forEach((t, i) => doc.text(money(totals.byTerm[t]), xs[i + 1], y + 7, { width: numW - 8, align: "right" }));
    doc.fillColor(BRAND).text(money(totals.year), xs[nCols], y + 7, { width: numW - 8, align: "right" });
    y += 22;
    doc.moveTo(M, y).lineTo(M + W, y).lineWidth(0.9).strokeColor(INK).stroke();

    // due dates
    const due = s.due_dates || {};
    if (terms.some((t) => due[t])) {
      doc.fillColor(MUTED).font("Helvetica").fontSize(fs).text("Due by", M + 8, y + 6, { width: firstW - 12 });
      terms.forEach((t, i) => doc.fillColor(INK).text(due[t] ? fmtDate(due[t]) : "-", xs[i + 1], y + 6, { width: numW - 8, align: "right" }));
      y += 20;
      doc.moveTo(M, y).lineTo(M + W, y).lineWidth(0.4).strokeColor(RULE).stroke();
    }
    y += 16;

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

    /* ---- footer on every page ---- */
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const fy = PH - 40;
      doc.moveTo(M, fy).lineTo(M + W, fy).lineWidth(0.5).strokeColor(RULE).stroke();
      const left = link ? `View online: ${link}` : `${name} - fee structure ${clean(s.academic_year)}`;
      doc.fillColor(MUTED).font("Helvetica").fontSize(7.5).text(left, M, fy + 6, { width: W - 120, lineBreak: false, ellipsis: true });
      doc.text(`Page ${i - range.start + 1} of ${range.count}`, M + W - 110, fy + 6, { width: 110, align: "right", lineBreak: false });
      doc.text(`Issued ${fmtDate(s.published_at || new Date())}`, M, fy + 17, { width: W, lineBreak: false });
    }
    doc.end();
  });
}

module.exports = { buildFeeStructurePdf, payLines };
