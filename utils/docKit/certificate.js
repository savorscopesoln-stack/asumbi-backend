/* =========================================================================
   Savannah certificate (update 19, report overhaul Phase 5: ceremony and LMS).

   One A4 landscape page per holder, every page with its OWN security: document
   number, verification code and QR code (each certificate is registered on its own,
   so one revoked certificate never affects the others in the same print run).

   Layers (same family as every other house document):
     cream ground, double frame (green + ochre), guilloche bands, rosette behind the
     name, personalised diagonal watermark (school · holder · number), colour security
     thread, bead borders carrying the content fingerprint, microtext on the rules,
     official seal between the signatures, vector QR code.

   buildCertificatePdf({ institution, certificates, protect })
     certificates: [{
       kicker: "Certificate of completion", title: "Diploma in Education",
       lead: "This is to certify that", holder: "Achieng Otieno",
       body: "has completed ...",                 // up to ~480 characters, centred
       details: [["Year", "2026"], ["Admission no.", "ED/22/014"]],   // up to 4
       signatures: [{ title: "Principal", name: "Dr. J. Mwangi" }],   // up to 3
       security: { docNo, code, url, fingerprint } | null,
       verifyNote: "optional override of the text under the QR code",
     }]
   ========================================================================= */
const PDFDocument = require("pdfkit");
const { SAVANNAH: S, registerFonts, safeText } = require("./theme");
const { guilloche, rosette, microLine, watermark, securityThread, beads, seal, protectOptions } = require("./security");
const { qrVector, crest, initialsOf } = require("./draw");

const fmtDate = (d = new Date()) => {
  try { return d.toLocaleDateString("en-GB", { timeZone: "Africa/Nairobi", day: "numeric", month: "long", year: "numeric" }); } catch { return d.toISOString().slice(0, 10); }
};
const clip = (v, n) => safeText(String(v ?? "")).slice(0, n);

/* Largest font size (max..min) at which `text` fits on one line of `width`. */
function fitSize(doc, font, text, width, max, min) {
  doc.font(font);
  for (let s = max; s > min; s -= 1) { doc.fontSize(s); if (doc.widthOfString(text) <= width) return s; }
  return min;
}

function drawCertificate(doc, F, institution, c, { page, pages, generated }) {
  const PW = doc.page.width, PH = doc.page.height;
  const sec = c.security || null;
  const school = clip(institution.schoolName || "Institution", 90);
  const holder = clip(c.holder || "—", 80);

  // ground and frame
  doc.save().rect(0, 0, PW, PH).fill(S.cream).restore();
  guilloche(doc, 34, 34, PW - 68, 92, { opacity: 0.1, lines: 12 });
  guilloche(doc, 34, PH - 126, PW - 68, 92, { opacity: 0.1, lines: 12, color: S.terra });
  watermark(doc, `${school} · ${holder} · ${(sec && sec.docNo) || "certificate"}`, { font: F.head, size: 9, opacity: 0.04 });
  beads(doc, 0, 0, PW, 10, { seq: sec && sec.fingerprint });
  beads(doc, 0, PH - 10, PW, 10, { seq: sec && sec.fingerprint });
  doc.save().lineWidth(2.2).strokeColor(S.green).rect(22, 22, PW - 44, PH - 44).stroke().restore();
  doc.save().lineWidth(0.7).strokeColor(S.ochre).rect(29, 29, PW - 58, PH - 58).stroke().restore();
  microLine(doc, 40, PW - 40, 33, `${school} · ${(sec && sec.docNo) || "certificate"} · genuine · `, { font: F.body, size: 2.1, color: S.green });
  microLine(doc, 40, PW - 40, PH - 33, `${school} · ${holder} · genuine · `, { font: F.body, size: 2.1, color: S.green });
  securityThread(doc, 40, 90, PH - 180, `${school} ${(sec && sec.docNo) || ""} genuine`, { font: F.bold });

  // crest / logo and school
  const cx = PW / 2;
  let logo = false;
  if (institution.logoDiskPath) {
    try { doc.image(institution.logoDiskPath, cx - 24, 46, { fit: [48, 48], align: "center", valign: "center" }); logo = true; } catch { logo = false; }
  }
  if (!logo) crest(doc, cx, 70, 44, { fonts: F, initials: initialsOf(school) });
  doc.font(F.head).fontSize(fitSize(doc, F.head, school.toUpperCase(), PW - 220, 17, 10)).fillColor(S.green)
    .text(school.toUpperCase(), 110, 101, { width: PW - 220, align: "center", lineBreak: false, characterSpacing: 0.6 });
  if (institution.motto) doc.font(F.bodyMed).fontSize(8.5).fillColor(S.terra).text(`"${clip(institution.motto, 90)}"`, 110, 121, { width: PW - 220, align: "center", lineBreak: false });

  // kicker and title
  doc.font(F.bodyMed).fontSize(9.5).fillColor(S.terra)
    .text(clip(c.kicker || "Certificate", 60).toUpperCase(), 110, 146, { width: PW - 220, align: "center", lineBreak: false, characterSpacing: 3 });
  const title = clip(c.title || "", 90);
  if (title) doc.font(F.head).fontSize(fitSize(doc, F.head, title, PW - 240, 26, 14)).fillColor(S.ink).text(title, 120, 162, { width: PW - 240, align: "center", lineBreak: false });

  // the holder, over a faint rosette
  rosette(doc, cx, 252, 62, { opacity: 0.16 });
  doc.font(F.body).fontSize(10.5).fillColor(S.mid).text(clip(c.lead || "This is to certify that", 80), 110, 204, { width: PW - 220, align: "center", lineBreak: false });
  const ns = fitSize(doc, F.head, holder, PW - 260, 34, 16);
  doc.font(F.head).fontSize(ns).fillColor(S.green).text(holder, 130, 238 - ns / 2 + 8, { width: PW - 260, align: "center", lineBreak: false });
  const nw = Math.min(PW - 260, doc.widthOfString(holder) + 60);
  doc.save().lineWidth(0.9).strokeColor(S.ochre).moveTo(cx - nw / 2, 272).lineTo(cx + nw / 2, 272).stroke().restore();
  microLine(doc, cx - nw / 2, cx + nw / 2, 275, `${holder} · ${(sec && sec.docNo) || ""} · `, { font: F.body, size: 2, color: S.terra });

  if (c.body) doc.font(F.body).fontSize(10.5).fillColor(S.body).text(clip(c.body, 480), 150, 286, { width: PW - 300, align: "center", lineGap: 2.5, height: 62, ellipsis: true });

  // details strip
  const details = (Array.isArray(c.details) ? c.details : []).filter((d) => d && d[1]).slice(0, 4);
  if (details.length) {
    const dw = Math.min(150, (PW - 300) / details.length), dx0 = cx - (dw * details.length) / 2;
    details.forEach(([k, v], i) => {
      const x = dx0 + i * dw;
      doc.font(F.body).fontSize(7).fillColor(S.mid).text(clip(k, 30).toUpperCase(), x, 356, { width: dw, align: "center", lineBreak: false, characterSpacing: 1 });
      doc.font(F.bodyMed).fontSize(10).fillColor(S.ink).text(clip(v, 40), x, 367, { width: dw, align: "center", lineBreak: false, ellipsis: true });
      if (i > 0) doc.save().lineWidth(0.5).strokeColor(S.line).moveTo(x, 357).lineTo(x, 380).stroke().restore();
    });
  }

  // signatures with the seal between them, QR code on the right
  const sigs = (Array.isArray(c.signatures) ? c.signatures : []).slice(0, 3);
  const sy = PH - 120, sw = 150;
  const slots = sigs.length <= 1 ? [130] : sigs.length === 2 ? [130, PW - 330 - sw / 2] : [110, 280, PW - 400];
  sigs.forEach((s, i) => {
    const x = slots[i];
    doc.save().lineWidth(0.7).strokeColor(S.ink).moveTo(x, sy).lineTo(x + sw, sy).stroke().restore();
    if (s.name) doc.font(F.bodyMed).fontSize(9).fillColor(S.ink).text(clip(s.name, 50), x, sy + 5, { width: sw, align: "center", lineBreak: false, ellipsis: true });
    doc.font(F.body).fontSize(7.5).fillColor(S.mid).text(clip(s.title || "Signature", 50), x, sy + (s.name ? 17 : 5), { width: sw, align: "center", lineBreak: false });
  });
  const sealX = sigs.length >= 2 ? (slots[0] + sw + slots[1]) / 2 : 130 + sw + 60;
  seal(doc, sealX, sy - 6, 36, { fonts: F, name: school, line2: "Official seal", year: String(new Date().getFullYear()), initials: initialsOf(school), logo: institution.logoDiskPath || null });
  doc.font(F.body).fontSize(8).fillColor(S.mid).text(`Issued ${c.issuedOn ? clip(c.issuedOn, 40) : fmtDate()}`, 110, sy + 34, { width: 240, lineBreak: false });

  if (sec && sec.url) {
    const q = 62, qx = PW - 66 - q, qy = PH - 66 - q - 22;
    doc.save().rect(qx - 4, qy - 4, q + 8, q + 8).fill("#FFFFFF").restore();
    qrVector(doc, sec.url, qx, qy, q, S.ink);
    doc.font(F.bodyMed).fontSize(7.5).fillColor(S.green).text(sec.code || "", qx - 30, qy + q + 6, { width: q + 60, align: "center", lineBreak: false });
    doc.font(F.body).fontSize(6).fillColor(S.mid).text(clip(c.verifyNote || "Scan to verify", 40), qx - 30, qy + q + 16, { width: q + 60, align: "center", lineBreak: false });
  }

  // footer
  const foot = `${sec && sec.docNo ? `${sec.docNo}  ·  ` : ""}Generated ${generated}  ·  Page ${page} of ${pages}`;
  doc.font(F.body).fontSize(6.5).fillColor(S.mid).text(foot, 40, PH - 48, { width: PW - 80, align: "right", lineBreak: false });
  doc.text(safeText(`${school}  ·  ${clip(c.kicker || "Certificate", 60)}`), 40, PH - 48, { width: PW - 300, lineBreak: false, ellipsis: true });
}

async function buildCertificatePdf({ institution = {}, certificates = [], protect = true, title = "Certificates" } = {}) {
  const list = (Array.isArray(certificates) ? certificates : []).filter(Boolean);
  if (!list.length) throw new Error("No certificates to draw");
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: "A4", layout: "landscape", margins: { top: 0, left: 0, right: 0, bottom: 0 }, autoFirstPage: false, ...protectOptions(protect),
        info: { Title: safeText(title), Author: safeText(institution.schoolName || "Doravo Core"), Subject: "Certificate" } });
      const chunks = [];
      doc.on("data", (b) => chunks.push(b));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);
      const F = registerFonts(doc);
      const generated = (() => { try { return new Date().toLocaleString("en-GB", { timeZone: "Africa/Nairobi", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }); } catch { return new Date().toISOString().slice(0, 16); } })();
      list.forEach((c, i) => { doc.addPage(); drawCertificate(doc, F, institution, c, { page: i + 1, pages: list.length, generated }); });
      doc.end();
    } catch (err) { reject(err); }
  });
}

module.exports = { buildCertificatePdf };
