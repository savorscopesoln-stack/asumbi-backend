/* =========================================================================
   PROFESSIONAL DOCUMENTS: EXPORTS (update 27)
   One document -> the same content three ways:
     pdfSections(doc, format, ctx)   sections for utils/reportExport.buildReportPdf (fields, the table or the
                                     lesson-plan blocks, the approval stamp, signatures)
     buildDocx(doc, format, ctx)     a Word file (raw OOXML through jszip, no extra dependency), landscape for
                                     schemes and records, portrait for lesson plans, editable by the teacher
     workbookSheets(doc, format)     sheets for utils/reportExport.buildReportWorkbook
   Columns, labels and steps come from the school type's format (utils/profDocFormats.js).
========================================================================= */
const JSZip = require("jszip");
const F = require("./profDocFormats");

// update 44: documents saved before update 44 carry "Knowledge: / Skill: / Attitude:" labels; print the activity only
const ASK_LABEL = /^\s*(?:knowledge|skills?|attitudes?|maarifa|ujuzi|mtazamo)\s*:\s*/i;
const unlabel = (x) => (typeof x === "string" ? x.replace(ASK_LABEL, "").replace(/^[a-z]/, (c) => c.toUpperCase()) : x);
const asText = (v) => (Array.isArray(v) ? v.filter(Boolean).map((x) => `• ${unlabel(x)}`).join("\n") : v == null ? "" : String(v));
const flat = (v) => (Array.isArray(v) ? v.filter(Boolean).map(unlabel).join("; ") : v == null ? "" : String(v));
// update 47: outcomes under the opener are lettered "a) …", the usual KICD layout
const lettered = (v) => { const t = F.withOpener((Array.isArray(v) ? v : v ? [v] : []).map(unlabel), "-"); return t ? t.split("\n").slice(1).join("\n") : ""; };
const STATUS = { draft: "DRAFT", submitted: "SUBMITTED", returned: "RETURNED", approved: "APPROVED" };
const fmtDate = (d) => {
  if (!d) return "";
  const x = d instanceof Date ? d : new Date(d);
  return Number.isNaN(x.getTime()) ? String(d) : x.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
};

/** The header fields every document prints (format words + the format's own header keys). */
function headerFields(doc, format) {
  const h = doc.header || {};
  const w = format.words;
  const termWord = h.termWord || "Term";
  const out = [
    [w.teacher, h.teacher || doc.teacher_name || ""],
    [w.subject, h.subject || doc.subject || ""],
    [w.className, h.className || doc.class_name || ""],
    [termWord, `${termWord} ${doc.term || h.term || ""}, ${doc.year || h.year || ""}`.trim()],
  ];
  if (doc.kind === "scheme" && h.lessonsPerWeek) out.push([`${w.lesson}s per week`, String(h.lessonsPerWeek)]);
  if (h.edition && (doc.kind === "scheme" || format.key === "cambridge")) out.push(["Curriculum design", h.edition]);
  for (const f of format.scheme.header || []) if (h[f.key]) out.push([f.label, h[f.key]]);
  if (format.key === "cambridge") {
    if (h.driveUrl) out.push(["Archived syllabus (Drive)", h.driveUrl]);
    if (h.sourceUrl) out.push(["Original syllabus link", h.sourceUrl]);
    if (h.mirrorUrl) out.push(["Same-edition mirror", h.mirrorUrl]);
    if (h.sourceNote) out.push(["Source / planning note", h.sourceNote]);
    if (doc.kind === "record") out.push(["Record guidance", "Planned objectives are reference prompts, not evidence of teaching. Enter the actual work, dates and notes; tick Covered only after teaching."]);
  }
  return out;
}

function columnsFor(doc, format) {
  if (doc.kind === "record") return format.record.columns;
  return format.scheme.columns;
}

/** Table rows with lists flattened; break weeks become one spanning line in the first text column. */
function tableRows(doc, format) {
  const cols = columnsFor(doc, format);
  const textKey = (cols.find((c) => !["week", "lesson", "date"].includes(c.key)) || cols[0]).key;
  const opener = F.sloOpenerOn(doc.header) ? F.sloOpener(format) : ""; // update 47
  return (Array.isArray(doc.rows) ? doc.rows : []).map((r) => {
    if (r.break) return { week: r.week, [textKey]: String(r.break).toUpperCase() };
    const o = {};
    for (const c of cols) {
      if (c.key === "sign") o.sign = r.covered ? "✓" : "";
      else if (c.key === "lesson" && r.lessonMarker) o.lesson = `${flat(r.lesson)}\n${r.lessonMarker}`;
      else if (c.key === "subNo" && format.key === "cambridge") o.subNo = r.sourceRef || (r.subNo ? `Topic ID: ${r.subNo}` : "");
      else if (c.key === "subStrand" && r.part && doc.kind === "scheme") o.subStrand = `${r.subNo ? `${r.subNo} ` : ""}${r.subStrand || ""}${r.part ? ` (${r.part})` : ""}`.trim();
      else if (c.key === "slo" && opener) o.slo = F.withOpener((Array.isArray(r.slo) ? r.slo : r.slo ? [r.slo] : []).map(unlabel), opener) ?? flat(r.slo);
      else o[c.key] = flat(r[c.key]);
    }
    return o;
  });
}

function approvalBlock(doc, ctx) {
  const st = STATUS[doc.status] || "DRAFT";
  const lines = [
    ["Prepared by", doc.teacher_name || (doc.header || {}).teacher || ""],
    ["Submitted", fmtDate(doc.submitted_at)],
  ];
  if (doc.status === "approved") { lines.push(["Approved by", doc.reviewed_by_name || ""]); lines.push(["Approved on", fmtDate(doc.approved_at)]); }
  else if (doc.status === "returned") { lines.push(["Returned by", doc.reviewed_by_name || ""]); lines.push(["Returned on", fmtDate(doc.reviewed_at)]); }
  return {
    status: st,
    stampLine: doc.status === "approved" ? `${fmtDate(doc.approved_at)} · ${ctx.reviewerTitle || "HoD / Deputy"}` : doc.status === "submitted" ? `Awaiting review · ${fmtDate(doc.submitted_at)}` : doc.status === "returned" ? `For correction · ${fmtDate(doc.reviewed_at)}` : "Not yet submitted",
    lines,
    note: doc.status === "returned" && ctx.lastComment ? `Reviewer's comment: ${ctx.lastComment}` : "",
  };
}

/* ---------- PDF ---------- */
function pdfSections(doc, format, ctx = {}) {
  const sections = [{ fields: headerFields(doc, format), fieldColumns: 3 }];
  const w = format.words;
  if (doc.kind === "lesson_plan") {
    const p = doc.rows && !Array.isArray(doc.rows) ? doc.rows : { fields: {}, sections: {}, steps: [] };
    const fields = format.lesson.fields.map((f) => [f.label, p.fields?.[f.key] || ""]).filter(([, v]) => v !== "");
    if (fields.length) sections.push({ heading: "Lesson details", fields, fieldColumns: 3 });
    for (const s of format.lesson.sections) {
      const v = p.sections?.[s.key];
      if (!v || (Array.isArray(v) && !v.length)) continue;
      const hint = s.hint && s.list && (s.key !== "slo" || F.sloOpenerOn(doc.header)) ? s.hint : ""; // update 47: the opener is a switch
      sections.push({ heading: s.label, text: `${hint ? `${hint}\n` : ""}${s.key === "slo" && hint ? lettered(v) : asText(v)}` });
    }
    const stepCols = format.lesson.steps.columns.map((c) => ({ key: c.key, header: c.label }));
    const steps = (p.steps || []).map((s) => Object.fromEntries(stepCols.map((c) => [c.key, s[c.key] || ""])));
    if (steps.length) sections.push({ heading: format.lesson.steps.label, columns: stepCols, rows: steps });
    for (const s of format.lesson.closing || []) {
      const v = p.sections?.[s.key];
      if (v && (!Array.isArray(v) || v.length)) sections.push({ heading: s.label, text: asText(v) });
    }
  } else {
    // short headings for the number columns (Wk / Lsn), the usual abbreviations, so the text columns keep their width
    const SHORT = { week: "Wk", lesson: format.words.lesson === "Session" ? "Sn" : "Lsn", date: "Date" };
    const cols = columnsFor(doc, format).map((c) => ({ key: c.key, header: SHORT[c.key] || c.label, ...(SHORT[c.key] ? { align: "center" } : {}) }));
    // empty reflection / remarks cells keep room to write by hand on the printed copy
    const rows = tableRows(doc, format).map((r) => (r.lesson && !r.reflection && cols.some((c) => c.key === "reflection") ? { ...r, reflection: "\u00A0".repeat(18) } : r));
    sections.push({ heading: doc.kind === "record" ? `${w.lesson}s taught` : `Weekly plan (${rows.filter((r) => r.lesson).length} ${w.lesson.toLowerCase()}s)`, columns: cols, rows });
  }
  if (!ctx.noApproval) sections.push({ approval: approvalBlock(doc, ctx) }); // update 40: independent teachers (Doravo Teacher Docs) have no school review
  sections.push({ signatures: [format.words.teacher, ctx.reviewerTitle || "Head of department", "Deputy / Principal"] });
  return sections;
}

/* ---------- Word ---------- */
const esc = (s) => String(s == null ? "" : s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function run(text, { bold = false, size = 18, color } = {}) {
  const parts = String(text == null ? "" : text).split("\n");
  return parts.map((t, i) => `<w:r><w:rPr>${bold ? "<w:b/>" : ""}${color ? `<w:color w:val="${color}"/>` : ""}<w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr>${i ? "<w:br/>" : ""}<w:t xml:space="preserve">${esc(t)}</w:t></w:r>`).join("");
}
const para = (text, o = {}) => `<w:p><w:pPr>${o.center ? '<w:jc w:val="center"/>' : ""}<w:spacing w:before="${o.before || 0}" w:after="${o.after ?? 60}"/></w:pPr>${run(text, o)}</w:p>`;
function cell(text, width, { bold = false, shade, size = 16 } = {}) {
  return `<w:tc><w:tcPr><w:tcW w:w="${Math.round(width)}" w:type="dxa"/>${shade ? `<w:shd w:val="clear" w:color="auto" w:fill="${shade}"/>` : ""}</w:tcPr><w:p><w:pPr><w:spacing w:before="20" w:after="20"/></w:pPr>${run(text, { bold, size })}</w:p></w:tc>`;
}
function table(columns, rows, totalWidth, { header = true } = {}) {
  const sum = columns.reduce((s, c) => s + (c.width || 10), 0);
  const widths = columns.map((c) => ((c.width || 10) / sum) * totalWidth);
  const grid = widths.map((w) => `<w:gridCol w:w="${Math.round(w)}"/>`).join("");
  const head = header ? `<w:tr><w:trPr><w:tblHeader/></w:trPr>${columns.map((c, i) => cell(c.label, widths[i], { bold: true, shade: "EDE7DF" })).join("")}</w:tr>` : "";
  const body = rows.map((r) => `<w:tr><w:trPr><w:cantSplit/></w:trPr>${columns.map((c, i) => cell(r[c.key], widths[i], { bold: !!r.__bold && i === 0 })).join("")}</w:tr>`).join("");
  return `<w:tbl><w:tblPr><w:tblW w:w="${Math.round(totalWidth)}" w:type="dxa"/><w:tblLayout w:type="fixed"/><w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"].map((b) => `<w:${b} w:val="single" w:sz="4" w:space="0" w:color="A8A29E"/>`).join("")}</w:tblBorders><w:tblCellMar><w:left w:w="70" w:type="dxa"/><w:right w:w="70" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${head}${body}</w:tbl>`;
}
function fieldsTable(fields, totalWidth, perRow = 3) {
  const cols = [];
  for (let i = 0; i < perRow; i++) cols.push({ key: `l${i}`, label: "", width: 7 }, { key: `v${i}`, label: "", width: 13 });
  const rows = [];
  for (let i = 0; i < fields.length; i += perRow) {
    const r = {};
    fields.slice(i, i + perRow).forEach(([l, v], j) => { r[`l${j}`] = l; r[`v${j}`] = v; });
    rows.push(r);
  }
  const sum = cols.reduce((s, c) => s + c.width, 0);
  const widths = cols.map((c) => (c.width / sum) * totalWidth);
  const body = rows.map((r) => `<w:tr>${cols.map((c, i) => cell(r[c.key] || "", widths[i], { bold: i % 2 === 1, shade: i % 2 === 0 ? "F5F2EE" : null })).join("")}</w:tr>`).join("");
  return `<w:tbl><w:tblPr><w:tblW w:w="${Math.round(totalWidth)}" w:type="dxa"/><w:tblLayout w:type="fixed"/><w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"].map((b) => `<w:${b} w:val="single" w:sz="4" w:space="0" w:color="D6D3D1"/>`).join("")}</w:tblBorders></w:tblPr><w:tblGrid>${widths.map((w) => `<w:gridCol w:w="${Math.round(w)}"/>`).join("")}</w:tblGrid>${body}</w:tbl>`;
}

async function buildDocx(doc, format, ctx = {}) {
  const landscape = doc.kind !== "lesson_plan";
  const pageW = landscape ? 16838 : 11906, pageH = landscape ? 11906 : 16838, margin = 720;
  const W = pageW - margin * 2;
  const title = ctx.title || "";
  const inst = ctx.institution || {};
  const parts = [];
  parts.push(para(String(inst.schoolName || "").toUpperCase(), { bold: true, size: 26, center: true, after: 0 }));
  const contact = [inst.address, inst.phone, inst.email].filter(Boolean).join(" · ");
  if (contact) parts.push(para(contact, { size: 16, center: true, color: "57534E", after: 80 }));
  parts.push(para(title.toUpperCase(), { bold: true, size: 24, center: true, color: "8B1E2D", after: 120 }));
  parts.push(fieldsTable(headerFields(doc, format), W, 3));
  parts.push(para("", { after: 80 }));
  if (doc.kind === "lesson_plan") {
    const p = doc.rows && !Array.isArray(doc.rows) ? doc.rows : { fields: {}, sections: {}, steps: [] };
    const lf = format.lesson.fields.map((f) => [f.label, p.fields?.[f.key] || ""]);
    parts.push(fieldsTable(lf, W, 3));
    for (const s of format.lesson.sections) {
      const v = p.sections?.[s.key];
      parts.push(para(s.label, { bold: true, size: 19, before: 120, after: 30 }));
      const opened = s.key === "slo" && s.hint && s.list && F.sloOpenerOn(doc.header);
      if (s.hint && s.list && (s.key !== "slo" || opened)) parts.push(para(s.hint, { size: 17, color: "57534E", after: 20 }));
      parts.push(para((opened ? lettered(v) : asText(v)) || " ", { size: 18 }));
    }
    parts.push(para(format.lesson.steps.label, { bold: true, size: 19, before: 120, after: 40 }));
    parts.push(table(format.lesson.steps.columns, (p.steps || []).map((s) => Object.fromEntries(format.lesson.steps.columns.map((c) => [c.key, s[c.key] || ""]))), W));
    for (const s of format.lesson.closing || []) {
      parts.push(para(s.label, { bold: true, size: 19, before: 120, after: 30 }));
      parts.push(para(asText(p.sections?.[s.key]) || " ", { size: 18 }));
    }
  } else {
    parts.push(table(columnsFor(doc, format), tableRows(doc, format), W));
  }
  if (!ctx.noApproval) {
    const a = approvalBlock(doc, ctx);
    parts.push(para(`Status: ${a.status}${a.stampLine ? ` (${a.stampLine})` : ""}`, { bold: true, size: 18, before: 200, color: a.status === "APPROVED" ? "1F4D3A" : "B45309" }));
    for (const [l, v] of a.lines) if (v) parts.push(para(`${l}: ${v}`, { size: 17 }));
    if (a.note) parts.push(para(a.note, { size: 17, color: "57534E" }));
  }
  const sig = [format.words.teacher, ctx.reviewerTitle || "Head of department", "Deputy / Principal"];
  parts.push(table(sig.map((s, i) => ({ key: `s${i}`, label: s, width: 10 })), [Object.fromEntries(sig.map((_, i) => [`s${i}`, "\nSignature: ______________   Date: __________"]))], W));
  if (ctx.security && ctx.security.code) parts.push(para(`Document ${ctx.security.docNo || ""} · verification code ${ctx.security.code}${ctx.security.url ? ` · ${ctx.security.url}` : ""}`, { size: 14, color: "78716C", before: 120 }));

  const body = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${parts.join("")}<w:sectPr><w:pgSz w:w="${pageW}" w:h="${pageH}"${landscape ? ' w:orient="landscape"' : ""}/><w:pgMar w:top="${margin}" w:right="${margin}" w:bottom="${margin}" w:left="${margin}" w:header="360" w:footer="360" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`);
  zip.file("word/_rels/document.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`);
  zip.file("word/styles.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri" w:eastAsia="Calibri"/><w:sz w:val="18"/><w:lang w:val="en-GB"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="60" w:line="252" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>`);
  zip.file("docProps/core.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${esc(title)}</dc:title><dc:creator>${esc(inst.schoolName || "Doravo Core")}</dc:creator></cp:coreProperties>`);
  zip.file("word/document.xml", body);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

/* ---------- Excel ---------- */
/* sheet names follow the format: "Learning Plan", "Session Plan", "Unit Planner" (Excel: ≤ 31 chars, no / \\ ? * [ ] :) */
const sheetName = (format, kind) => String(F.kindTitle(format, kind) || kind).split(" (")[0].replace(/[\\/?*[\]:]/g, " ").slice(0, 31);
function workbookSheets(doc, format, title = "") {
  const FV = [{ key: "field", header: "Field", width: 30 }, { key: "value", header: "Value", width: 70 }];
  const head = headerFields(doc, format).map(([k, v]) => ({ field: k, value: v }));
  if (doc.kind === "lesson_plan") {
    const p = doc.rows && !Array.isArray(doc.rows) ? doc.rows : { fields: {}, sections: {}, steps: [] };
    const details = [...format.lesson.fields.map((f) => ({ field: f.label, value: p.fields?.[f.key] || "" })), ...[...format.lesson.sections, ...(format.lesson.closing || [])].map((s) => ({ field: s.label, value: (s.key === "slo" && F.sloOpenerOn(doc.header) && F.withOpener((p.sections?.slo || []).map ? (p.sections.slo || []).map(unlabel) : p.sections?.slo, F.sloOpener(format))) || flat(p.sections?.[s.key]) }))];
    const sc = format.lesson.steps.columns.map((c) => ({ key: c.key, header: c.label, width: Math.max(10, Math.round((c.width || 10) * 1.2)) }));
    return [
      { name: sheetName(format, "lesson_plan"), title, columns: FV, rows: [...head, ...details] },
      { name: "Procedure", title: format.lesson.steps.label, columns: sc, rows: (p.steps || []).map((s) => Object.fromEntries(sc.map((c) => [c.key, s[c.key] || ""]))) },
    ];
  }
  const cols = columnsFor(doc, format).map((c) => ({ key: c.key, header: c.label, width: Math.max(6, Math.round((c.width || 10) * 1.6)) }));
  return [
    { name: sheetName(format, doc.kind === "record" ? "record" : "scheme"), title, subtitle: head.slice(0, 4).map((h) => `${h.field}: ${h.value}`).join("  ·  "), columns: cols, rows: tableRows(doc, format) },
    { name: "Details", title: "Document details", columns: FV, rows: head },
  ];
}

module.exports = { pdfSections, buildDocx, workbookSheets, headerFields, tableRows, approvalBlock, fmtDate };
