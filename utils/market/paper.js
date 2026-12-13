/* =========================================================================
   CONTRIBUTORS MARKETPLACE — printable question paper and marking scheme (update 33)
   A school that bought an item can download it with ITS OWN letterhead:
     • PDF  — question paper (answer lines, diagrams) or marking scheme
     • Word — the same, editable, so the school can adapt it
   Every page carries the licence line ("Licensed to <school> · DCL-XXXX-XXXX")
   so a copy that leaks can be traced back to the school that bought it.
========================================================================= */
const fs = require("fs");
const PDFDocument = require("pdfkit");
const JSZip = require("jszip");
const { registerFonts, safeText } = require("../docKit/theme");
const R = require("./rules");

const MAROON = "#8B1E2D", INK = "#1C1917", MUTED = "#57534E", RULE = "#D6D3D1";

function headerLines(meta, inst) {
  const bits = [];
  if (meta.subject) bits.push(meta.subject);
  if (meta.level) bits.push(meta.level);
  if (meta.term) bits.push(`Term ${meta.term}${meta.year ? ` ${meta.year}` : ""}`);
  const second = [];
  if (meta.durationMin) second.push(`Time: ${fmtDuration(meta.durationMin)}`);
  second.push(`Total: ${meta.totalMarks} marks`);
  return { title: meta.title || "Question paper", line1: bits.join(" · "), line2: second.join(" · "), school: inst.schoolName || "" };
}
function fmtDuration(min) {
  const h = Math.floor(min / 60), m = min % 60;
  if (!h) return `${m} minutes`;
  return `${h} hour${h > 1 ? "s" : ""}${m ? ` ${m} minutes` : ""}`;
}

/** { meta, content, licence:{code, schoolName}, institution, imagePath(name) -> abs path|null, scheme:boolean } -> Buffer */
function buildPaperPdf({ meta, content, licence = {}, institution = {}, imagePath = () => null, scheme = false, security = { protect: false }, footer = null }) {
  const total = R.totalMarks(content);
  const h = headerLines({ ...meta, totalMarks: total }, institution);
  const qs = content.questions || [];
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margins: { top: 50, bottom: 60, left: 54, right: 54 }, bufferPages: true,
      info: { Title: `${h.title}${scheme ? " — Marking scheme" : ""}`, Author: institution.schoolName || "", Creator: footer != null ? "Doravo Core" : "Doravo Core marketplace" } });
    void security;
    const F = registerFonts(doc);
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    try {
      const L = doc.page.margins.left, W = doc.page.width - L - doc.page.margins.right;
      // letterhead
      let top = doc.y;
      if (institution.logoDiskPath && fs.existsSync(institution.logoDiskPath)) {
        try { doc.image(institution.logoDiskPath, L, top, { fit: [52, 52] }); } catch { /* bad image: skip */ }
      }
      doc.font(F.head).fontSize(15).fillColor(INK).text(safeText(String(h.school || "").toUpperCase()), L + 60, top, { width: W - 120, align: "center" });
      const contact = [institution.address, institution.phone, institution.email].filter(Boolean).join(" · ");
      if (contact) doc.font(F.body).fontSize(8.5).fillColor(MUTED).text(safeText(contact), L + 60, doc.y + 2, { width: W - 120, align: "center" });
      if (institution.motto) doc.font(F.bodyMed).fontSize(8.5).fillColor(MUTED).text(safeText(institution.motto), L + 60, doc.y + 1, { width: W - 120, align: "center" });
      top = Math.max(doc.y, top + 56) + 6;
      doc.moveTo(L, top).lineTo(L + W, top).lineWidth(1).strokeColor(MAROON).stroke();
      doc.y = top + 10;
      doc.font(F.head).fontSize(13).fillColor(MAROON).text(safeText(`${h.title}${scheme ? " — MARKING SCHEME" : ""}`), L, doc.y, { width: W, align: "center" });
      if (h.line1) doc.font(F.bodyMed).fontSize(9.5).fillColor(INK).text(safeText(h.line1), { width: W, align: "center" });
      doc.font(F.body).fontSize(9.5).fillColor(INK).text(safeText(h.line2), { width: W, align: "center" });
      doc.moveDown(0.6);
      if (!scheme) {
        doc.font(F.body).fontSize(10).fillColor(INK).text("Name: ____________________________   Adm. No: __________   Class: ________   Date: __________", L, doc.y, { width: W });
        doc.moveDown(0.6);
        if (content.instructions) {
          doc.font(F.bold).fontSize(10).text("Instructions", L, doc.y);
          doc.font(F.body).fontSize(9.5).fillColor(INK).text(safeText(content.instructions), { width: W });
          doc.moveDown(0.6);
        }
      }
      const room = (need) => { if (doc.y + need > doc.page.height - doc.page.margins.bottom) doc.addPage(); };
      let section = null;
      qs.forEach((q, i) => {
        if (q.section && q.section !== section) {
          section = q.section; room(40);
          doc.moveDown(0.3).font(F.head).fontSize(11).fillColor(MAROON).text(safeText(section.toUpperCase()), L, doc.y, { width: W });
          doc.moveDown(0.2);
        }
        room(50);
        const y0 = doc.y, marks = `(${q.marks} mark${q.marks === 1 ? "" : "s"})`;
        doc.font(F.bold).fontSize(10).fillColor(INK).text(`${i + 1}.`, L, y0, { width: 22 });
        doc.font(F.body).fontSize(10).fillColor(INK).text(safeText(q.text || ""), L + 24, y0, { width: W - 24 - 70 });
        const yText = doc.y;
        doc.font(F.bodyMed).fontSize(9).fillColor(MUTED).text(marks, L + W - 68, y0, { width: 68, align: "right" });
        doc.y = Math.max(yText, y0 + 12);
        for (const name of q.images || []) {
          const abs = imagePath(name);
          if (!abs) continue;
          room(170);
          try { doc.image(abs, L + 24, doc.y + 4, { fit: [Math.min(320, W - 24), 160] }); doc.y += 168; } catch { /* unreadable image: skip */ }
        }
        if (scheme) {
          const ans = q.type === "mcq" ? `Answer: ${q.answer || "—"}${(q.options || []).find((o) => o.label === q.answer) ? ` (${q.options.find((o) => o.label === q.answer).text})` : ""}` : (q.guide || "—");
          doc.font(F.bodyMed).fontSize(9.5).fillColor("#1F4D3A").text(safeText(ans), L + 24, doc.y + 3, { width: W - 24 });
          if (q.type === "mcq" && q.guide) doc.font(F.body).fontSize(9).fillColor(MUTED).text(safeText(q.guide), L + 24, doc.y + 1, { width: W - 24 });
        } else if (q.type === "mcq") {
          for (const o of q.options || []) {
            room(16);
            doc.font(F.body).fontSize(9.5).fillColor(INK).text(safeText(`${o.label}.  ${o.text}`), L + 34, doc.y + 2, { width: W - 34 });
          }
        } else {
          const n = Math.max(0, q.lines ?? R.defaultLines(q.type, q.marks));
          for (let k = 0; k < n; k++) {
            room(20);
            const y = doc.y + 16;
            doc.moveTo(L + 24, y).lineTo(L + W, y).dash(1, { space: 2 }).lineWidth(0.6).strokeColor(RULE).stroke().undash();
            doc.y = y;
          }
        }
        doc.moveDown(0.7);
      });
      // footer on every page
      const range = doc.bufferedPageRange();
      for (let p = range.start; p < range.start + range.count; p++) {
        doc.switchToPage(p);
        const fy = doc.page.height - 40;
        const lic = footerLine(licence, footer);
        const old = doc.page.margins.bottom; doc.page.margins.bottom = 0;
        doc.font(F.body).fontSize(7.5).fillColor(MUTED).text(safeText(lic), L, fy, { width: W - 60, lineBreak: false });
        doc.text(`Page ${p - range.start + 1} of ${range.count}`, L + W - 60, fy, { width: 60, align: "right", lineBreak: false });
        doc.page.margins.bottom = old;
      }
      doc.end();
    } catch (e) { reject(e); }
  });
}

/* The line at the foot of every page: the marketplace licence line, or (update 85) the caller's own
   text — a joint exam set by the school's teachers is not a marketplace item and carries no licence. */
function footerLine(licence = {}, footer = null) {
  if (footer != null) return String(footer);
  return [licence.schoolName ? `Licensed to ${licence.schoolName}` : null, licence.code ? `Licence ${licence.code}` : null, "Doravo Contributors Marketplace"].filter(Boolean).join(" · ");
}

/* ---------- Word ---------- */
const esc = (s) => String(s == null ? "" : s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function run(text, { bold = false, size = 22, color } = {}) {
  return String(text == null ? "" : text).split("\n").map((t, i) => `<w:r><w:rPr>${bold ? "<w:b/>" : ""}${color ? `<w:color w:val="${color}"/>` : ""}<w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr>${i ? "<w:br/>" : ""}<w:t xml:space="preserve">${esc(t)}</w:t></w:r>`).join("");
}
const para = (text, o = {}) => `<w:p><w:pPr>${o.center ? '<w:jc w:val="center"/>' : ""}${o.indent ? `<w:ind w:left="${o.indent}"/>` : ""}<w:spacing w:before="${o.before || 0}" w:after="${o.after ?? 80}"/></w:pPr>${run(text, o)}${o.tail ? run(o.tail, o.tailStyle || {}) : ""}</w:p>`;

async function buildPaperDocx({ meta, content, licence = {}, institution = {}, scheme = false, footer = null }) {
  const total = R.totalMarks(content);
  const h = headerLines({ ...meta, totalMarks: total }, institution);
  const parts = [];
  parts.push(para(String(h.school || "").toUpperCase(), { bold: true, size: 28, center: true, after: 0 }));
  const contact = [institution.address, institution.phone, institution.email].filter(Boolean).join(" · ");
  if (contact) parts.push(para(contact, { size: 18, center: true, color: "57534E", after: 120 }));
  parts.push(para(`${h.title}${scheme ? " — MARKING SCHEME" : ""}`, { bold: true, size: 26, center: true, color: "8B1E2D", after: 40 }));
  if (h.line1) parts.push(para(h.line1, { size: 20, center: true, after: 20 }));
  parts.push(para(h.line2, { size: 20, center: true, after: 200 }));
  if (!scheme) {
    parts.push(para("Name: ______________________________   Adm. No: ___________   Class: _________", { size: 21, after: 160 }));
    if (content.instructions) { parts.push(para("Instructions", { bold: true, size: 21, after: 20 })); parts.push(para(content.instructions, { size: 21, after: 200 })); }
  }
  let section = null;
  (content.questions || []).forEach((q, i) => {
    if (q.section && q.section !== section) { section = q.section; parts.push(para(section.toUpperCase(), { bold: true, size: 22, color: "8B1E2D", before: 160, after: 80 })); }
    parts.push(para(`${i + 1}.  ${q.text || ""}`, { size: 22, before: 120, after: 40, tail: `   (${q.marks} mark${q.marks === 1 ? "" : "s"})`, tailStyle: { size: 18, color: "57534E" } }));
    if ((q.images || []).length) parts.push(para(`[Diagram${q.images.length > 1 ? "s" : ""}: see the PDF copy]`, { size: 18, color: "57534E", indent: 400 }));
    if (scheme) {
      if (q.type === "mcq") parts.push(para(`Answer: ${q.answer || "—"}`, { bold: true, size: 21, color: "1F4D3A", indent: 400 }));
      if (q.guide) parts.push(para(q.guide, { size: 21, color: "1F4D3A", indent: 400 }));
    } else if (q.type === "mcq") {
      for (const o of q.options || []) parts.push(para(`${o.label}.  ${o.text}`, { size: 21, indent: 500, after: 20 }));
    } else {
      const n = Math.max(0, q.lines ?? R.defaultLines(q.type, q.marks));
      for (let k = 0; k < n; k++) parts.push(para(".".repeat(110), { size: 20, color: "A8A29E", indent: 400, after: 60 }));
    }
  });
  const lic = footerLine(licence, footer);
  parts.push(para(lic, { size: 16, color: "78716C", before: 300 }));
  const body = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${parts.join("")}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="900" w:right="1000" w:bottom="900" w:left="1000" w:header="400" w:footer="400" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`);
  zip.file("word/_rels/document.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`);
  zip.file("word/styles.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri" w:eastAsia="Calibri"/><w:sz w:val="22"/><w:lang w:val="en-GB"/></w:rPr></w:rPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>`);
  zip.file("docProps/core.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${esc(h.title)}</dc:title><dc:creator>${esc(institution.schoolName || "Doravo Core")}</dc:creator></cp:coreProperties>`);
  zip.file("word/document.xml", body);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

const fileSafe = (s) => String(s || "paper").replace(/[^\w .-]+/g, "_").trim().slice(0, 80) || "paper";

module.exports = { buildPaperPdf, buildPaperDocx, fmtDuration, fileSafe, footerLine };
