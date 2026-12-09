const path = require("path");
const fs = require("fs");
const XLSX = require("xlsx");
const JSZip = require("jszip");
const PDFDocument = require("pdfkit");
const { SAVANNAH: S, FALLBACK, registerFonts, safeText } = require("./docKit/theme");
const { guilloche, microLine, watermark, securityThread, beads, seal, protectOptions } = require("./docKit/security");
const { qrVector, crest, initialsOf } = require("./docKit/draw");

/* =========================================================================
   REPORT EXPORT ENGINE (Phase 12-13 — §29, §31, §32, §33)

   This file turns the JSON any Phase 11 report handler already returns
   into a real .xlsx or .pdf file. It never recomputes a number: every
   exporter below is fed the exact same JSON the report's own GET
   endpoint returns (via runHandler — see mainExamReports.controller.js
   and mainExamExports.controller.js), so a downloaded file can never
   disagree with what the Reports tab shows on screen (§33, §51).

   Two format engines:
   - EXCEL: the `xlsx` package (already a project dependency) writes the
     workbook. Its community edition doesn't serialize frozen panes on
     write (verified against the installed 0.18.5 — parsing support
     exists, writing doesn't), so §31's "frozen header rows" requirement
     is added as a small post-processing step: unzip the generated
     .xlsx, patch each sheet's <sheetView> to include a frozen <pane>,
     rezip. This only touches the one <sheetView> tag XLSX.js always
     emits as self-closing — if that ever isn't found the sheet is left
     exactly as generated rather than risking a corrupt file.
   - PDF: `pdfkit` (already a project dependency) draws the institutional
     header (logo/name/address from the existing SchoolSettings table —
     §32) and a simple auto-paginating table with a repeated header row
     on every page and page numbers.
========================================================================= */

/* -------------------------------------------------------------------------
   INSTITUTION HEADER (§32 — "Institution Logo, Institution Name...")
   Reads the existing SchoolSettings table (ensureSchema.js) — no new
   settings storage. logoUrl is a served path like
   "/uploads/website/<file>" (see middleware/websitePhotoUpload.js); this
   resolves it to the actual file on disk so pdfkit can embed it.
------------------------------------------------------------------------- */
// Resolves a served path (e.g. "/uploads/website/<file>") to an actual
// file on disk so pdfkit can embed it — shared by the institution's
// logo/stamp and by each signing official's own signature/stamp below.
// Returns null for anything missing/unset, which callers treat as
// "nothing uploaded yet", not an error.
function urlToDiskPath(url) {
  if (!url) return null;
  const clean = String(url).split("?")[0];
  if (clean.split("/").some((p) => p === "..")) return null;
  const candidate = path.join(__dirname, "..", clean.replace(/^\/+/, ""));
  return fs.existsSync(candidate) ? candidate : null;
}

/* Loads an image file in a form pdfkit can embed (JPEG/PNG only). Profile
   photos may also be WEBP (see middleware/photoUpload.js), which pdfkit can't
   read, so those are converted to PNG when the optional `sharp` package is
   installed. Returns a Buffer, or null when there is no usable photo — callers
   then simply leave the photo box out. */
async function loadPdfImage(diskPath) {
  if (!diskPath) return null;
  try {
    const buf = fs.readFileSync(diskPath);
    const isJpg = buf[0] === 0xff && buf[1] === 0xd8;
    const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    if (isJpg || isPng) return buf;
    try {
      const sharp = require("sharp");
      return await sharp(buf).rotate().png().toBuffer();
    } catch (e) {
      return null; // WEBP/other and no converter installed
    }
  } catch (err) {
    console.error("⚠️ Could not load student photo for PDF:", err.message);
    return null;
  }
}

async function getInstitutionHeader(pool) {
  try {
    const result = await pool.request().query(`SELECT TOP 1 * FROM SchoolSettings WHERE id = 1`);
    const settings = require("./miniSchools").overlaySettings(result.recordset[0] || {}); // update 53: mini school name/motto/type
    const logoDiskPath = urlToDiskPath(settings.logoUrl);
    // Government / ministry emblem — drawn top-RIGHT, opposite the school logo.
    const governmentLogoDiskPath = urlToDiskPath(settings.governmentLogoUrl);
    // Same resolve-to-disk-path pattern as the logo, for the school-wide
    // stamp a transcript falls back to when a signing official hasn't
    // uploaded their own (see utils/transcriptPdf.js).
    const stampDiskPath = urlToDiskPath(settings.stampUrl);
    return {
      schoolName: settings.schoolName || "",
      address: settings.address || "",
      phone: settings.phone || "",
      email: settings.email || "",
      website: settings.website || "",
      motto: settings.motto || "",
      logoDiskPath,
      governmentLogoDiskPath,
      stampDiskPath,
      // Stored for compatibility only: since update 16 every PDF uses the one Savannah house style.
      reportTheme: settings.reportTheme || null,
      // Institution type (Finance): wording, layout and whether positions show on every server-made document.
      profile: require("./institutionProfiles").profileFromSettings(settings),
    };
  } catch (err) {
    console.error("⚠️ Could not load institution header for report export:", err.message);
    return { schoolName: "", address: "", phone: "", email: "", website: "", motto: "", logoDiskPath: null, governmentLogoDiskPath: null, stampDiskPath: null, reportTheme: null, profile: require("./institutionProfiles").profileFromSettings(null) };
  }
}

/* -------------------------------------------------------------------------
   SIGNING OFFICIALS (for the transcript's signature block)
   Reads the existing SchoolOfficials table (ensureSchema.js) — the same
   Principal/Dean list the School Settings page manages and reports.jsx's
   on-screen "Approval & Authentication" panel already reads over HTTP.
   Only the ones flagged isSignatory are returned, in sortOrder, since
   those are the only ones meant to appear on a signed document.
------------------------------------------------------------------------- */
async function getSigningOfficials(pool) {
  try {
    const result = await pool.request().query(`
      SELECT so.title, so.name, so.teacherId, so.signatureUrl, so.stampUrl, t.name AS teacherName
      FROM SchoolOfficials so
      LEFT JOIN Teachers t ON t.id = so.teacherId
      WHERE so.isSignatory = 1
      ORDER BY so.sortOrder ASC, so.id ASC
    `);
    return (result.recordset || []).map((o) => ({
      title: o.title,
      name: o.teacherId ? (o.teacherName || o.name) : o.name,
      // Each official's OWN uploaded signature/stamp (School Settings
      // → Officials), resolved to disk so transcriptPdf.js can embed
      // it next to that official's name instead of always falling
      // back to the single school-wide stamp.
      signatureDiskPath: urlToDiskPath(o.signatureUrl),
      stampDiskPath: urlToDiskPath(o.stampUrl),
    }));
  } catch (err) {
    console.error("⚠️ Could not load signing officials for report export:", err.message);
    return [];
  }
}

/* The big "Official stamp" the on-screen Report Form prints in its footer:
   the Dean's stamp, else the Principal's, else the first signatory's (the
   last official when nobody is flagged as a signatory) — resolved to disk. */
async function getFooterStampDiskPath(pool) {
  try {
    const result = await pool.request().query(`
      SELECT title, stampUrl, isSignatory FROM SchoolOfficials ORDER BY sortOrder ASC, id ASC
    `);
    const rows = result.recordset || [];
    const byTitle = (needle) => rows.find((o) => String(o.title || "").toLowerCase().includes(needle));
    const dean = byTitle("dean");
    const principal = byTitle("principal");
    const signatory = rows.find((o) => o.isSignatory) || rows[rows.length - 1] || null;
    return urlToDiskPath(dean?.stampUrl || principal?.stampUrl || signatory?.stampUrl);
  } catch (err) {
    console.error("⚠️ Could not load footer stamp for report export:", err.message);
    return null;
  }
}

/* Class teachers (ClassTeachers table — same rows School Settings and the
   on-screen Report Form read), each with their own uploaded signature
   and stamp resolved to disk so transcriptPdf.js can embed them. */
async function getClassTeachers(pool) {
  try {
    const result = await pool.request().query(`
      SELECT ct.className, ct.title, ct.name, ct.teacherId, ct.signatureUrl, ct.stampUrl, t.name AS teacherName
      FROM ClassTeachers ct
      LEFT JOIN Teachers t ON t.id = ct.teacherId
      ORDER BY ct.className ASC, ct.sortOrder ASC, ct.id ASC
    `);
    return (result.recordset || []).map((c) => ({
      className: c.className,
      title: c.title,
      name: c.teacherId ? (c.teacherName || c.name) : c.name,
      signatureDiskPath: urlToDiskPath(c.signatureUrl),
      stampDiskPath: urlToDiskPath(c.stampUrl),
    }));
  } catch (err) {
    console.error("⚠️ Could not load class teachers for report export:", err.message);
    return [];
  }
}

/* =========================================================================
   EXCEL
========================================================================= */

/* -------------------------------------------------------------------------
   EXCEL — letterhead rows, a styled heading row, thin cell borders, real
   percentage cells, frozen headings, autofilter, and print set-up (A4,
   fit to page width, heading row repeated on every printed page, a
   footer with the report name and "Page x of y").

   The community edition of `xlsx` writes neither styles nor print set-up,
   so — exactly like the frozen panes before — the finished file is
   post-processed (polishWorkbook): every cell gets one of the fixed
   styles in STYLES_XML below, chosen from what addReportSheet recorded
   about each row. Nothing is ever recomputed; only presentation changes.
------------------------------------------------------------------------- */
const XL = { DEFAULT: 0, SCHOOL: 1, TITLE: 2, MUTED: 3, HEAD: 4, TEXT: 5, NUM: 6, PCT: 7, TOT_TEXT: 8, TOT_NUM: 9, TOT_PCT: 10, NOTE: 11 };
const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="5">
<font><sz val="11"/><color rgb="FF1F2937"/><name val="Calibri"/><family val="2"/></font>
<font><b/><sz val="11"/><color rgb="FF111827"/><name val="Calibri"/><family val="2"/></font>
<font><b/><sz val="14"/><color rgb="FF111827"/><name val="Calibri"/><family val="2"/></font>
<font><sz val="10"/><color rgb="FF6B7280"/><name val="Calibri"/><family val="2"/></font>
<font><b/><sz val="12"/><color rgb="FF111827"/><name val="Calibri"/><family val="2"/></font>
</fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF3F4F6"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="4">
<border><left/><right/><top/><bottom/><diagonal/></border>
<border><left style="thin"><color rgb="FFD1D5DB"/></left><right style="thin"><color rgb="FFD1D5DB"/></right><top style="thin"><color rgb="FFD1D5DB"/></top><bottom style="thin"><color rgb="FFD1D5DB"/></bottom><diagonal/></border>
<border><left style="thin"><color rgb="FFD1D5DB"/></left><right style="thin"><color rgb="FFD1D5DB"/></right><top style="thin"><color rgb="FFD1D5DB"/></top><bottom style="medium"><color rgb="FF6B7280"/></bottom><diagonal/></border>
<border><left style="thin"><color rgb="FFD1D5DB"/></left><right style="thin"><color rgb="FFD1D5DB"/></right><top style="medium"><color rgb="FF6B7280"/></top><bottom style="thin"><color rgb="FFD1D5DB"/></bottom><diagonal/></border>
</borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="12">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="4" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="9" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="1" fillId="0" borderId="3" xfId="0" applyFont="1" applyBorder="1"/>
<xf numFmtId="0" fontId="1" fillId="0" borderId="3" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center"/></xf>
<xf numFmtId="9" fontId="1" fillId="0" borderId="3" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center"/></xf>
<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment wrapText="0"/></xf>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
<dxfs count="0"/><tableStyles count="0"/>
</styleSheet>`;

/* Keys printed on a report only when one of the codes actually appears in it. */
const KEY_CODES = { AB: "Absent", CRNM: "Course Requirement Not Met" };
function keyLineFor(rowLists) {
  const found = new Set();
  rowLists.forEach((rows) => (rows || []).forEach((row) => Object.values(row || {}).forEach((v) => {
    if (typeof v === "string" && KEY_CODES[v.trim()]) found.add(v.trim());
  })));
  return found.size ? `Key: ${[...found].map((k) => `${k} = ${KEY_CODES[k]}`).join("; ")}.` : null;
}

const SCHOOL_TZ = process.env.SCHOOL_TIMEZONE || "Africa/Nairobi";
function fmtStamp(d = new Date()) {
  try {
    return new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: SCHOOL_TZ }).format(d);
  } catch (_) {
    return d.toISOString().slice(0, 16).replace("T", " ");
  }
}

/* One sheet's worth of a report. `columns`: [{ header, key, width, percent }].
   Above the heading row: school name, report title, examination line,
   generated stamp and — only when AB/CRNM appear in the rows — the key.
   `totals`: optional {key: value} row, printed bold under a heavier rule.
   Returns the layout facts polishWorkbook needs to style the sheet. */
function addReportSheet(workbook, { name, title, subtitle, columns, rows, totals, note }, meta = {}) {
  const aoa = [];
  const roles = []; // style role per row (index = 0-based row)
  const push = (cells, role) => { aoa.push(cells); roles.push(role); };
  if (meta.schoolName) push([meta.schoolName], "school");
  if (title) push([title], "title");
  const examLine = [meta.examinationName, meta.academicYear && `Academic year ${meta.academicYear}`].filter(Boolean).join("  ·  ");
  if (examLine) push([examLine], "muted");
  if (subtitle) push([subtitle], "muted");
  push([`Generated: ${fmtStamp()}`], "muted");
  const key = keyLineFor([rows]);
  if (key) push([key], "muted");
  push([], "blank");
  const headerRowIndex = aoa.length; // 0-based index of the column-header row
  push(columns.map((c) => c.header), "head");
  const dataStart = aoa.length;
  let dataRows = 0;
  if (note) {
    push([note], "note");
  } else if (!rows.length) {
    push(["No data available."], "note");
  } else {
    rows.forEach((row) => { push(columns.map((c) => row[c.key] ?? ""), "data"); dataRows += 1; });
    if (totals) push(columns.map((c) => (c.key in totals ? totals[c.key] ?? "" : "")), "totals");
  }

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = columns.map((c) => ({ wch: c.width || 16 }));
  // Percentage columns hold real Excel percentages (68 -> 0.68, format 0%)
  // so sorting, filtering and formulas treat them as numbers. Values are
  // rounded DOWN to whole percentages — the school-wide rule (report
  // cards, transcripts, every on-screen table).
  const valueRows = dataRows + (totals && dataRows ? 1 : 0);
  for (let r = 0; r < valueRows; r += 1) {
    columns.forEach((c, colIdx) => {
      const cell = ws[XLSX.utils.encode_cell({ r: dataStart + r, c: colIdx })];
      if (!cell || typeof cell.v !== "number") return;
      if (c.percent) { cell.v = Math.floor(cell.v + 1e-9) / 100; cell.z = "0%"; }
      else if (!Number.isInteger(cell.v)) { cell.v = Math.floor(cell.v + 1e-9); }
    });
  }
  if (dataRows) {
    const lastRow = dataStart + valueRows - 1;
    ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: headerRowIndex, c: 0 }, e: { r: lastRow, c: columns.length - 1 } }) };
  }
  const sheetName = name.slice(0, 31); // Excel sheet-name limit
  XLSX.utils.book_append_sheet(workbook, ws, sheetName);
  return { sheetName, roles, headerRowIndex, columns, title: title || name };
}

const xmlEsc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/* Applies styles, frozen headings and print set-up to the finished file.
   Every patch is a narrow regex on markup `xlsx` always emits; when a
   pattern is not found that part is skipped, never forced. */
async function polishWorkbook(buffer, infos, meta = {}) {
  const zip = await JSZip.loadAsync(buffer);
  let wbXml = await zip.file("xl/workbook.xml").async("string");
  const relsXml = await zip.file("xl/_rels/workbook.xml.rels").async("string");
  const sheetEntries = [...wbXml.matchAll(/<sheet[^>]*name="([^"]*)"[^>]*r:id="(rId\d+)"/g)].map((m) => ({ name: m[1], rId: m[2] }));
  const relEntries = [...relsXml.matchAll(/<Relationship[^>]*Id="(rId\d+)"[^>]*Target="([^"]*)"/g)].map((m) => ({ rId: m[1], target: m[2] }));
  const decode = (s) => s.replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  const colIndex = (letters) => letters.split("").reduce((n, ch) => n * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
  const printTitles = [];

  for (let i = 0; i < infos.length; i += 1) {
    const info = infos[i];
    const entry = sheetEntries.find((e) => decode(e.name) === info.sheetName);
    const rel = entry && relEntries.find((r) => r.rId === entry.rId);
    const file = rel && zip.file("xl/" + rel.target.replace(/^\/?(xl\/)?/, ""));
    if (!file) continue;
    let xml = await file.async("string");

    // 1. cell styles
    xml = xml.replace(/<c r="([A-Z]+)(\d+)"([^>]*?)(\/?)>/g, (_m, col, rowNum, attrs, selfClose) => {
      const r = Number(rowNum) - 1;
      const c = colIndex(col);
      const role = info.roles[r];
      const colDef = info.columns[c];
      const isNumCell = !/\bt="(s|str|inlineStr)"/.test(attrs);
      let s = XL.DEFAULT;
      if (role === "school") s = XL.SCHOOL;
      else if (role === "title") s = XL.TITLE;
      else if (role === "muted") s = XL.MUTED;
      else if (role === "note") s = XL.NOTE;
      else if (role === "head") s = XL.HEAD;
      else if (role === "data") s = colDef && colDef.percent && isNumCell ? XL.PCT : isNumCell ? XL.NUM : XL.TEXT;
      else if (role === "totals") s = colDef && colDef.percent && isNumCell ? XL.TOT_PCT : isNumCell ? XL.TOT_NUM : XL.TOT_TEXT;
      const cleaned = attrs.replace(/\s+s="\d+"/, "");
      return `<c r="${col}${rowNum}"${s ? ` s="${s}"` : ""}${cleaned}${selfClose}>`;
    });

    // 2. frozen heading rows (everything down to the column headings)
    const ySplit = info.headerRowIndex + 1;
    const topLeft = `A${ySplit + 1}`;
    xml = xml.replace(/<sheetView([^>]*?)\/>/, (_m, attrs) => `<sheetView${attrs}><pane ySplit="${ySplit}" topLeftCell="${topLeft}" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="${topLeft}" sqref="${topLeft}"/></sheetView>`);

    // 3. print set-up: fit all columns to one page wide, landscape when wide,
    //    footer with the report name and page numbers.
    const landscape = info.columns.length > 6;
    const footerText = [meta.schoolName, info.title].filter(Boolean).join(" - ").replace(/&/g, "and").slice(0, 200);
    const pageXml = `<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.6" header="0.3" footer="0.3"/>`
      + `<pageSetup paperSize="9" orientation="${landscape ? "landscape" : "portrait"}" fitToWidth="1" fitToHeight="0"/>`
      + `<headerFooter><oddFooter>${xmlEsc(`&L&8${footerText}&R&8Page &P of &N`)}</oddFooter></headerFooter>`;
    if (!/<pageSetup/.test(xml)) {
      xml = /<ignoredErrors/.test(xml) ? xml.replace(/<ignoredErrors/, `${pageXml}<ignoredErrors`) : xml.replace(/<\/worksheet>/, `${pageXml}</worksheet>`);
    }
    if (!/<sheetPr/.test(xml)) xml = xml.replace(/(<worksheet[^>]*>)/, `$1<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>`);
    zip.file(file.name, xml);

    const idx = sheetEntries.indexOf(entry);
    printTitles.push(`<definedName name="_xlnm.Print_Titles" localSheetId="${idx}">'${xmlEsc(info.sheetName.replace(/'/g, "''"))}'!$${ySplit}:$${ySplit}</definedName>`);
  }

  // 4. heading row repeated on every printed page
  if (printTitles.length) {
    if (/<definedNames>/.test(wbXml)) wbXml = wbXml.replace(/<\/definedNames>/, `${printTitles.join("")}</definedNames>`);
    else wbXml = wbXml.replace(/<\/sheets>/, `</sheets><definedNames>${printTitles.join("")}</definedNames>`);
    zip.file("xl/workbook.xml", wbXml);
  }
  zip.file("xl/styles.xml", STYLES_XML);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

/* Builds and returns the finished .xlsx Buffer for a multi-sheet report.
   `sheets`: array of addReportSheet's options objects.
   `meta` (optional): { schoolName, examinationName, academicYear } for the
   letterhead rows at the top of every sheet. */
async function buildReportWorkbook(sheets, meta = {}) {
  const workbook = XLSX.utils.book_new();
  const infos = sheets.map((sheet) => addReportSheet(workbook, sheet, meta || {}));
  const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
  return polishWorkbook(buffer, infos, meta || {});
}

function sendExcelBuffer(res, buffer, filename) {
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", require("./contentDisposition").attachment(filename, "report"));
  res.send(buffer);
}

/* =========================================================================
   PDF
========================================================================= */

/* =========================================================================
   PDF — one house style for every server-generated report, matching the
   browser table PDFs (utils/pdfExport.js on the frontend) and the
   attendance report:

     page 1      letterhead: logo left, government emblem right, school
                 name / motto / contacts centred, one rule in the school's
                 report colour (School Settings → Report theme)
                 title block: report title + examination line on the left,
                 a small details block on the right (class, candidates,
                 generated, pages…); the AB / CRNM key only when used
     body        sections, each optionally with a left-aligned heading:
                   stats       a row of outlined figure cards
                   fields      a label / value grid (candidate details…)
                   columns     a table — tinted heading row repeated on every
                               page, faint zebra, text columns wrap instead
                               of shrinking, optional bold totals row
                   timetable   the official day-by-day timetable
                   signatures  signature lines kept together at the end
     page 2+     a slim running header (school + report title)
     every page  footer: report title · examination on the left,
                 "Page x of y" on the right

   Colour is kept to the letterhead rule and a light tint on heading rows,
   so the documents photocopy cleanly. No coloured bands or one-sided
   accent stripes (UI_RULES §1).
========================================================================= */
const PDF = {
  M: 36,            // side margins
  TOP: 58,          // top margin on every page (room for the running header)
  BOTTOM: 54,       // bottom margin (room for the footer and the bead border)
  INK: S.ink,
  BODY: S.body,
  MUTED: S.mid,
  RULE: S.line,
  ROW_RULE: "#EFE6D3",
  ZEBRA: S.cream,
};
/* Savannah house style (update 16): one look for every school, so the old
   per-school palette (SchoolSettings.reportTheme) no longer changes PDFs. */
const HOUSE_THEME = { primary: S.green, onPrimary: "#FFFFFF", zebra: S.cream, rule: S.line };
/* Fonts and per-document context. Drawing is synchronous from start to end of one
   buildReportPdf call, so these module-level slots are never shared between documents. */
let F = { ...FALLBACK };
let CUR = { inst: {}, sec: null, sealDrawn: false, plain: false };

const contentWidth = (doc) => doc.page.width - doc.page.margins.left - doc.page.margins.right;
const bottomLimit = (doc) => doc.page.height - doc.page.margins.bottom;

/* Cut `text` to fit `width` at the current font, ending in "…". */
function clipText(doc, text, width) {
  let s = String(text ?? "");
  if (doc.widthOfString(s) <= width) return s;
  while (s.length > 1 && doc.widthOfString(`${s}…`) > width) s = s.slice(0, -1);
  return `${s.trimEnd()}…`;
}

function newPage(doc) {
  doc.addPage();
  doc.x = doc.page.margins.left;
  doc.y = doc.page.margins.top;
  return doc.y;
}

/* Letterhead (page 1 only). Returns the y below the rule. */
function drawLetterhead(doc, institution, theme) {
  const L = doc.page.margins.left;
  const W = contentWidth(doc);
  const top = 30;
  const LOGO = 50;
  // security layer: fine guilloche behind the letterhead (blurs on a photocopy)
  guilloche(doc, L, top - 8, W, LOGO + 18, { color: S.green, opacity: 0.075, lines: 12, waves: 6 });
  let gov = false;
  let logo = false;
  if (institution.logoDiskPath) {
    try { doc.image(institution.logoDiskPath, L, top, { fit: [LOGO, LOGO], align: "center", valign: "center" }); logo = true; } catch (err) { console.error("⚠️ Could not embed logo in PDF report:", err.message); }
  }
  // no logo uploaded: the house crest with the school's initials
  if (!logo) crest(doc, L + LOGO / 2, top + LOGO / 2, LOGO - 4, { fonts: F, initials: initialsOf(institution.schoolName) });
  if (institution.governmentLogoDiskPath) {
    try { doc.image(institution.governmentLogoDiskPath, L + W - LOGO, top, { fit: [LOGO, LOGO], align: "center", valign: "center" }); gov = true; } catch (err) { console.error("⚠️ Could not embed government logo in PDF report:", err.message); }
  }
  const inset = LOGO + 12;
  const tx = L + inset;
  const tw = W - inset * 2;
  doc.y = top + 3;
  doc.font(F.head).fontSize(15).fillColor(PDF.INK)
    .text(safeText(String(institution.schoolName || "").toUpperCase() || "INSTITUTION"), tx, doc.y, { width: tw, align: "center", characterSpacing: 0.6 });
  if (institution.motto) {
    doc.moveDown(0.1);
    doc.font(F.bodyMed).fontSize(8.5).fillColor(S.terra).text(`“${safeText(institution.motto)}”`, tx, doc.y, { width: tw, align: "center" });
  }
  const parts = [institution.address, institution.phone && `Tel: ${institution.phone}`, institution.email, institution.website].filter(Boolean).map(safeText);
  if (parts.length) {
    // wrap only BETWEEN the parts, never leaving a separator at the end of a line
    doc.font(F.body).fontSize(7.8).fillColor(PDF.MUTED);
    const lines = [];
    parts.forEach((part) => {
      const cur = lines[lines.length - 1];
      if (cur !== undefined && doc.widthOfString(`${cur}  ·  ${part}`) <= tw) lines[lines.length - 1] = `${cur}  ·  ${part}`;
      else lines.push(part);
    });
    doc.moveDown(0.15);
    lines.forEach((line) => doc.text(line, tx, doc.y, { width: tw, align: "center" }));
  }
  void gov;
  const y = Math.max(doc.y, top + LOGO) + 7;
  doc.rect(L, y, W, 1.4).fill(theme.primary);
  // security layer: this "hairline" is microtext
  if (!CUR.plain) microLine(doc, L, L + W, y + 3, `${institution.schoolName || "Doravo Core"} · ${(CUR.sec && CUR.sec.docNo) || "official document"} · genuine`, { font: F.body, size: 2.1, color: S.green });
  return y + 18;
}

/* Title block under the letterhead. `meta` = [[label, value], …] shown
   right-aligned; "Generated" and "Pages" are always added. Returns
   { y, pagesSlot } — the page count is written into the slot at the end. */
function drawTitleBlock(doc, y, { reportTitle, examinationName, academicYear, subtitle, keyLine, meta = [] }) {
  const L = doc.page.margins.left;
  const W = contentWidth(doc);
  const sec = CUR.sec;
  const metaW = 176;
  const QR = sec && sec.url ? 52 : 0;
  const titleW = W - metaW - 24 - (QR ? QR + 14 : 0);
  doc.font(F.head).fillColor(PDF.INK);
  let size = 18;
  doc.fontSize(size);
  const title = safeText(reportTitle);
  while (size > 13 && doc.widthOfString(title) > titleW) { size -= 0.5; doc.fontSize(size); }
  doc.text(title, L, y, { width: titleW });
  const lines = [
    [examinationName, academicYear && `Academic year ${academicYear}`].filter(Boolean).join("  ·  "),
  ].filter(Boolean);
  doc.font(F.bodyMed).fontSize(9.5).fillColor(S.terra);
  lines.forEach((t) => { doc.text(safeText(t), L, doc.y + 3, { width: titleW }); });
  if (subtitle) doc.font(F.body).fontSize(9).fillColor(PDF.MUTED).text(safeText(subtitle), L, doc.y + 2, { width: titleW });
  if (keyLine) doc.font(F.bold).fontSize(8).fillColor(PDF.MUTED).text(keyLine, L, doc.y + 4, { width: titleW });
  const leftBottom = doc.y;

  const rows = [...meta.filter((r) => r && r[1] != null && r[1] !== ""), ...(sec ? [["Document no.", sec.docNo], ["Verify code", sec.code]] : []), ["Generated", fmtStamp()], ["Pages", ""]];
  const mx = L + W - metaW;
  let my = y + 2;
  let pagesSlot = null;
  // Update 22: the label column fits the longest label (64–100pt) and a label that is still too long is
  // cut with "…" — it used to wrap onto the next row and print over it ("LEARNERS PER" / "GRADE" over "EXAMINATION").
  doc.font(F.bold).fontSize(6.4);
  const labW = Math.max(64, Math.min(100, Math.ceil(Math.max(...rows.map(([label]) => doc.widthOfString(String(label).toUpperCase(), { characterSpacing: 0.5 })))) + 6));
  const fitLabel = (t) => {
    let x = String(t).toUpperCase();
    if (doc.widthOfString(x, { characterSpacing: 0.5 }) <= labW - 4) return x;
    while (x.length > 1 && doc.widthOfString(`${x}…`, { characterSpacing: 0.5 }) > labW - 4) x = x.slice(0, -1);
    return `${x.trimEnd()}…`;
  };
  rows.forEach(([label, value]) => {
    doc.font(F.bold).fontSize(6.4).fillColor(PDF.MUTED).text(fitLabel(label), mx, my + 1.5, { width: labW, characterSpacing: 0.5, lineBreak: false, height: 9 });
    const strong = label === "Document no." || label === "Verify code";
    doc.font(strong ? F.headMed : F.body).fontSize(8.5).fillColor(strong ? S.green : PDF.BODY);
    if (label === "Pages") pagesSlot = { x: mx + labW, y: my, w: metaW - labW };
    else doc.text(clipText(doc, safeText(value), metaW - labW - 4), mx + labW, my, { width: metaW - labW, align: "right", lineBreak: false });
    my += 13;
  });
  if (QR) {
    const qx = mx - QR - 14;
    doc.roundedRect(qx - 3, y - 1, QR + 6, QR + 6, 3).lineWidth(0.6).strokeColor(S.line).stroke();
    qrVector(doc, sec.url, qx, y + 2, QR, S.ink);
    doc.font(F.bold).fontSize(5.6).fillColor(S.green).text("SCAN TO VERIFY", qx - 6, y + QR + 9, { width: QR + 12, align: "center", characterSpacing: 0.4, lineBreak: false });
    my = Math.max(my, y + QR + 20);
  }
  doc.x = L;
  return { y: Math.max(leftBottom, my - 4) + 16, pagesSlot };
}

function drawSectionHeading(doc, y, heading, aside) {
  const L = doc.page.margins.left;
  const W = contentWidth(doc);
  // a single ochre bead marks each section
  doc.moveTo(L, y + 6).lineTo(L + 4, y + 2).lineTo(L + 8, y + 6).lineTo(L + 4, y + 10).closePath().fill(S.ochre);
  doc.font(F.head).fontSize(11).fillColor(PDF.INK);
  const asideW = aside ? 160 : 0;
  doc.text(clipText(doc, safeText(heading), W - asideW - 22), L + 13, y, { lineBreak: false });
  if (aside) doc.font(F.body).fontSize(8.5).fillColor(PDF.MUTED).text(clipText(doc, safeText(aside), asideW), L + W - asideW, y + 2, { width: asideW, align: "right", lineBreak: false });
  return y + 18;
}

/* A row (or rows) of outlined figure cards. stats: [{ label, value, sub }] */
function drawStats(doc, y, stats, perRowWanted) {
  const L = doc.page.margins.left;
  const W = contentWidth(doc);
  const GAP = 8;
  const perRow = Math.max(1, Math.min(stats.length, perRowWanted || 6));
  const boxW = (W - GAP * (perRow - 1)) / perRow;
  const hasSub = stats.some((s) => s.sub);
  const boxH = hasSub ? 50 : 40;
  for (let i = 0; i < stats.length; i += perRow) {
    if (y + boxH > bottomLimit(doc)) y = newPage(doc);
    stats.slice(i, i + perRow).forEach((s, j) => {
      const x = L + j * (boxW + GAP);
      doc.roundedRect(x, y, boxW, boxH, 4).fill(S.cream);
      doc.font(F.bold).fontSize(6.4).fillColor(PDF.MUTED).text(clipText(doc, safeText(String(s.label).toUpperCase()), boxW - 18), x + 9, y + 8, { characterSpacing: 0.5, lineBreak: false });
      doc.font(F.head).fontSize(14).fillColor(S.green).text(clipText(doc, safeText(s.value ?? "—"), boxW - 18), x + 9, y + 18, { lineBreak: false });
      if (s.sub) doc.font(F.body).fontSize(7.2).fillColor(PDF.MUTED).text(clipText(doc, s.sub, boxW - 18), x + 9, y + 36, { lineBreak: false });
    });
    y += boxH + GAP;
  }
  doc.lineWidth(1);
  return y + 4;
}

/* Label / value grid inside one outlined box. fields: [[label, value], …] */
function drawFields(doc, y, fields, columns = 2) {
  const L = doc.page.margins.left;
  const W = contentWidth(doc);
  const PAD = 10;
  const cols = Math.max(1, columns);
  const cellW = (W - PAD * 2) / cols;
  const rows = Math.ceil(fields.length / cols);
  const CELL_H = 27;
  const h = rows * CELL_H + PAD * 2 - 6;
  if (y + h > bottomLimit(doc)) y = newPage(doc);
  doc.roundedRect(L, y, W, h, 3).lineWidth(0.75).strokeColor(PDF.RULE).stroke();
  fields.forEach(([label, value], i) => {
    const x = L + PAD + (i % cols) * cellW;
    const cy = y + PAD + Math.floor(i / cols) * CELL_H;
    doc.font(F.body).fontSize(6.8).fillColor(PDF.MUTED).text(String(label).toUpperCase(), x, cy, { characterSpacing: 0.3, lineBreak: false });
    doc.font(F.bold).fontSize(9.5).fillColor(PDF.INK).text(clipText(doc, value == null || value === "" ? "—" : value, cellW - 12), x, cy + 10, { lineBreak: false });
  });
  doc.lineWidth(1);
  return y + h + 12;
}

/* Horizontal bar chart (update 17, replaces screenshot charts). bars: { items: [{ label, value, sub }],
   max = 100, unit = "%", mark = pass mark line or null }. Values are printed, so the chart reads in greyscale. */
function drawBars(doc, y, bars) {
  const L = doc.page.margins.left;
  const W = contentWidth(doc);
  const items = (bars.items || []).filter((b) => b && Number.isFinite(Number(b.value)));
  if (!items.length) return y;
  const max = Number(bars.max) > 0 ? Number(bars.max) : Math.max(...items.map((b) => Number(b.value)), 1);
  const unit = bars.unit ?? "%";
  const labelW = Math.min(170, W * 0.3);
  const valW = 44;
  const trackX = L + labelW + 8;
  const trackW = W - labelW - valW - 16;
  const rh = items.length > 24 ? 12 : 15;
  items.forEach((b, i) => {
    if (y + rh > bottomLimit(doc)) y = newPage(doc);
    const v = Number(b.value);
    const ratio = Math.max(0, Math.min(1, v / max));
    const pm = bars.mark != null ? Number(bars.mark) : null;
    // counts (no unit, no pass mark) are not good or bad: one colour. Scores keep the traffic scale.
    const col = pm != null ? (v >= pm ? (ratio >= 0.75 ? S.green : S.ochre) : S.terra) : unit === "" ? S.green : (ratio >= 0.75 ? S.green : ratio >= 0.5 ? S.ochre : S.terra);
    if (i % 2 === 0) doc.rect(L, y, W, rh).fill(S.cream);
    doc.font(F.body).fontSize(rh < 14 ? 7 : 8).fillColor(PDF.INK).text(clipText(doc, safeText(b.label), labelW - 6), L + 4, y + (rh - 8) / 2, { lineBreak: false });
    doc.roundedRect(trackX, y + rh * 0.28, trackW, rh * 0.44, 2).fill(S.sand);
    if (ratio > 0) doc.roundedRect(trackX, y + rh * 0.28, Math.max(2, trackW * ratio), rh * 0.44, 2).fill(col);
    if (pm != null && pm > 0 && pm < max) { const mx = trackX + trackW * (pm / max); doc.moveTo(mx, y + 1).lineTo(mx, y + rh - 1).lineWidth(0.8).strokeColor(S.ink).stroke(); }
    const vs = `${Math.floor(v + 1e-9)}${unit}${b.sub ? `  ${b.sub}` : ""}`;
    doc.font(F.head).fontSize(rh < 14 ? 7.5 : 8.5).fillColor(PDF.INK).text(clipText(doc, safeText(vs), valW + 40), trackX + trackW + 6, y + (rh - 9) / 2, { lineBreak: false });
    y += rh;
  });
  if (bars.mark != null) {
    doc.font(F.body).fontSize(7).fillColor(PDF.MUTED).text(`Vertical line = ${bars.markLabel || "pass mark"} (${bars.mark}${unit}).`, L, y + 3, { lineBreak: false });
    y += 12;
  }
  doc.lineWidth(1);
  return y + 6;
}

/* Podium for the top three (merit lists). podium: [{ name, value, sub }] in rank order 1, 2, 3. */
function drawPodium(doc, y, podium) {
  const L = doc.page.margins.left;
  const W = contentWidth(doc);
  const top = (podium || []).slice(0, 3);
  if (!top.length) return y;
  if (y + 96 > bottomLimit(doc)) y = newPage(doc);
  const bw = Math.min(150, (W - 24) / 3);
  const cx = L + W / 2;
  const slots = [{ i: 1, x: cx - bw * 1.5 - 8, h: 34, c: "#8B8F94" }, { i: 0, x: cx - bw / 2, h: 48, c: S.ochre }, { i: 2, x: cx + bw / 2 + 8, h: 24, c: S.terra }];
  const base = y + 92;
  slots.forEach(({ i, x, h, c }) => {
    const r = top[i];
    if (!r) return;
    doc.rect(x, base - h, bw, h).fill(c);
    doc.font(F.head).fontSize(14).fillColor("#FFFFFF");
    const n = String(i + 1);
    doc.text(n, x + bw / 2 - doc.widthOfString(n) / 2, base - h + 6, { lineBreak: false });
    doc.font(F.bold).fontSize(8.5).fillColor(PDF.INK);
    const nm = clipText(doc, safeText(r.name), bw - 6);
    doc.text(nm, x + bw / 2 - doc.widthOfString(nm) / 2, base - h - 26, { lineBreak: false });
    doc.font(F.body).fontSize(7.5).fillColor(PDF.MUTED);
    const sub = clipText(doc, safeText([r.value, r.sub].filter((v) => v !== null && v !== undefined && v !== "").join("  ·  ")), bw - 6);
    doc.text(sub, x + bw / 2 - doc.widthOfString(sub) / 2, base - h - 13, { lineBreak: false });
  });
  doc.moveTo(L + 20, base).lineTo(L + W - 20, base).lineWidth(1).strokeColor(S.green).stroke();
  return base + 12;
}

/* Formats a cell value for display — percentages and other non-whole
   numbers are rounded DOWN to whole numbers (the school-wide rule). */
function formatPdfCell(val, c) {
  if (val == null || val === "") return "—";
  if (typeof val === "number" && (c.percent || !Number.isInteger(val))) return String(Math.floor(val + 1e-9));
  return String(val);
}

/* Auto-paginating table. Column widths come from the real content; when
   the natural widths do not fit, the font steps down (8.5 → 6pt) and then
   text columns (names, subjects, remarks) WRAP onto a second line instead
   of being shrunk or cut. Numbers are centred, text left-aligned. The
   heading row is repeated on every page. `totals` = {key: value} adds a
   bold closing row. */
function drawPdfTable(doc, { columns, rows, totals, theme }) {
  const L = doc.page.margins.left;
  const W = contentWidth(doc);
  const PAD_X = 4;
  const PAD_Y = 3.6;
  const allRows = totals ? [...rows, totals] : rows;
  const isNumericCol = columns.map((c) => {
    if (c.align) return c.align !== "left";
    return rows.length > 0 && rows.every((r) => {
      const v = r[c.key];
      return v == null || v === "" || /^[\d.,%/\s\-—–+]+$|^(AB|CRNM)$/.test(String(v));
    });
  });
  const aligns = columns.map((c, i) => c.align || (isNumericCol[i] ? "center" : "left"));

  const measure = (fs) => columns.map((c, i) => {
    doc.font(F.bold).fontSize(fs);
    const header = String(c.header ?? "");
    const headFull = doc.widthOfString(header);
    const headWord = Math.max(...header.split(/\s+/).map((w) => doc.widthOfString(w)), 0);
    doc.font(F.body);
    let body = 0;
    allRows.forEach((row) => { body = Math.max(body, doc.widthOfString(formatPdfCell(row[c.key], c))); });
    const pad = PAD_X * 2 + 1;
    const natural = Math.max(body, headFull) + pad;
    // text columns may wrap down to ~45% of their longest value (never below 46pt)
    const minBody = isNumericCol[i] ? body : Math.min(body, Math.max(46, body * 0.45));
    const min = Math.max(minBody, headWord) + pad;
    // the longest single word (heading or a number cell) never breaks mid-word: "Reflectio-n", "W-k"
    const floor = (isNumericCol[i] ? Math.max(body, headWord) : headWord) + pad;
    return { natural, min, floor: Math.min(floor, min) };
  });

  const n = columns.length;
  let fontSize = n <= 6 ? 8.5 : n <= 10 ? 8 : n <= 14 ? 7.2 : 6.6;
  let m = measure(fontSize);
  const sum = (k) => m.reduce((s, x) => s + x[k], 0);
  while (sum("natural") > W && fontSize > 6) { fontSize = Math.max(6, fontSize - 0.4); m = measure(fontSize); }

  let widths;
  if (sum("natural") <= W) {
    // Fill the width evenly: every column grows by the same share of the
    // spare room (plus a little in proportion to its own width), so short
    // number columns get breathing space and no single text column balloons.
    // Very small tables (≤ 3 columns) stay compact at 60% of the width.
    const total = sum("natural");
    const target = n <= 3 && total < W * 0.6 ? W * 0.6 : W;
    const extra = Math.max(0, target - total);
    widths = m.map((x) => x.natural + extra * (0.6 / n + 0.4 * (x.natural / total)));
  } else if (sum("min") <= W) {
    const spare = W - sum("min");
    const want = m.reduce((s, x) => s + (x.natural - x.min), 0) || 1;
    widths = m.map((x) => x.min + spare * ((x.natural - x.min) / want));
  } else if (sum("floor") < W) {
    // update 27: shrink only what can wrap; every column keeps its unbreakable floor
    const k = (W - sum("floor")) / (m.reduce((s, x) => s + (x.min - x.floor), 0) || 1);
    widths = m.map((x) => x.floor + (x.min - x.floor) * k);
  } else {
    const k = W / sum("min");
    widths = m.map((x) => x.min * k);
  }
  const tableW = widths.reduce((s, w) => s + w, 0);
  const lineGap = 0.6;
  const cellHeight = (text, w, bold) => {
    doc.font(bold ? F.bold : F.body).fontSize(fontSize);
    return doc.heightOfString(text, { width: Math.max(4, w - PAD_X * 2), lineGap });
  };
  const rowHeight = (cells, bold) => Math.max(fontSize + PAD_Y * 2 + 2,
    ...cells.map((t, i) => cellHeight(t, widths[i], bold) + PAD_Y * 2));
  const drawCells = (cells, top, h, bold, color) => {
    let x = L;
    doc.font(bold ? F.bold : F.body).fontSize(fontSize).fillColor(color);
    cells.forEach((t, i) => {
      const w = widths[i] - PAD_X * 2;
      const th = cellHeight(t, widths[i], bold);
      doc.font(bold ? F.bold : F.body).fontSize(fontSize).fillColor(color);
      doc.text(t, x + PAD_X, top + Math.max(PAD_Y, (h - th) / 2), { width: Math.max(4, w), align: aligns[i], lineGap });
      x += widths[i];
    });
  };

  const headCells = columns.map((c) => String(c.header ?? ""));
  const headH = rowHeight(headCells, true);
  let y = doc.y;
  const drawHead = () => {
    doc.rect(L, y, tableW, headH).fill(theme.primary);
    drawCells(headCells, y, headH, true, theme.onPrimary);
    doc.rect(L, y + headH - 1.2, tableW, 1.2).fill(S.ochre);
    y += headH;
  };

  const firstH = rows.length ? rowHeight(columns.map((c) => formatPdfCell(rows[0][c.key], c)), false) : 20;
  if (y + headH + firstH > bottomLimit(doc)) y = newPage(doc);
  drawHead();

  if (!rows.length) {
    doc.font(F.body).fontSize(9).fillColor(PDF.MUTED).text("No data available.", L, y + 7, { width: tableW, align: "center" });
    doc.x = L;
    doc.y = y + 28;
    return;
  }

  rows.forEach((row, idx) => {
    const cells = columns.map((c) => formatPdfCell(row[c.key], c));
    const h = rowHeight(cells, false);
    if (y + h > bottomLimit(doc)) { y = newPage(doc); drawHead(); }
    if (idx % 2 === 1) doc.rect(L, y, tableW, h).fill(PDF.ZEBRA);
    drawCells(cells, y, h, false, PDF.BODY);
    doc.moveTo(L, y + h).lineTo(L + tableW, y + h).lineWidth(0.4).strokeColor(PDF.ROW_RULE).stroke();
    y += h;
  });

  if (totals) {
    const cells = columns.map((c) => (c.key in totals ? formatPdfCell(totals[c.key], c) : ""));
    const h = rowHeight(cells, true);
    if (y + h > bottomLimit(doc)) { y = newPage(doc); drawHead(); }
    doc.moveTo(L, y).lineTo(L + tableW, y).lineWidth(0.8).strokeColor("#9CA3AF").stroke();
    drawCells(cells, y, h, true, PDF.INK);
    y += h;
  }
  doc.lineWidth(1);
  doc.x = L;
  doc.y = y + 12;
}

/* Signature lines, kept together on one page. labels: ["Class teacher", …] */
function drawSignatures(doc, y, labels) {
  const L = doc.page.margins.left;
  const W = contentWidth(doc);
  const per = Math.min(3, labels.length);
  const GAP = 28;
  const w = (W - GAP * (per - 1)) / per;
  const rowsNeeded = Math.ceil(labels.length / per);
  if (y + rowsNeeded * 54 + 30 > bottomLimit(doc)) y = newPage(doc);
  y += 18;
  let last = null;
  labels.forEach((label, i) => {
    const x = L + (i % per) * (w + GAP);
    const ly = y + Math.floor(i / per) * 54 + 22;
    doc.moveTo(x, ly).lineTo(x + w, ly).lineWidth(0.6).strokeColor("#A8A29E").stroke();
    doc.font(F.bold).fontSize(8.5).fillColor(PDF.INK).text(safeText(label), x, ly + 4, { width: w * 0.62, lineBreak: false });
    doc.font(F.body).fontSize(7.5).fillColor(PDF.MUTED).text("Signature / date", x + w * 0.62, ly + 5, { width: w * 0.38, align: "right", lineBreak: false });
    last = { x, ly, w };
  });
  // the official seal overlaps the last signature line
  if (last && !CUR.plain) { drawSeal(doc, last.x + last.w * 0.5, last.ly - 6, 36); }
  doc.lineWidth(1);
  return y + rowsNeeded * 54 + 6;
}

/* Update 27 (Professional Documents): an approval block with a stamp. approval = { status: "APPROVED" | "RETURNED"
   | "SUBMITTED" | "DRAFT", lines: [[label, value]], note }. Green for approved, ochre otherwise. */
function drawApproval(doc, y, approval) {
  const L = doc.page.margins.left;
  const W = contentWidth(doc);
  const lines = (approval.lines || []).filter((x) => x && x[1] != null && x[1] !== "");
  const note = approval.note ? safeText(String(approval.note)) : "";
  doc.font(F.body).fontSize(8.5);
  const noteH = note ? doc.heightOfString(note, { width: W * 0.62 - 20 }) + 6 : 0;
  const h = Math.max(78, 18 + lines.length * 14 + noteH + 10);
  if (y + h + 10 > bottomLimit(doc)) y = newPage(doc);
  const ok = String(approval.status || "").toUpperCase() === "APPROVED";
  const colour = ok ? "#1F4D3A" : "#B45309";
  doc.roundedRect(L, y, W, h, 3).lineWidth(0.75).strokeColor(PDF.RULE).stroke();
  let ly = y + 10;
  lines.forEach(([label, value]) => {
    doc.font(F.body).fontSize(7).fillColor(PDF.MUTED).text(String(label).toUpperCase(), L + 12, ly + 1, { width: 110, lineBreak: false, characterSpacing: 0.3 });
    doc.font(F.bold).fontSize(9).fillColor(PDF.INK).text(clipText(doc, String(value), W * 0.62 - 130), L + 124, ly, { lineBreak: false });
    ly += 14;
  });
  if (note) doc.font(F.body).fontSize(8.5).fillColor(PDF.MUTED).text(note, L + 12, ly + 2, { width: W * 0.62 - 20 });
  // the stamp: a double-ruled rotated box with the status and the date
  const sw = 168, sh = 54;
  const cx = L + W - sw / 2 - 26, cy = y + h / 2;
  doc.save();
  doc.rotate(-8, { origin: [cx, cy] });
  doc.roundedRect(cx - sw / 2, cy - sh / 2, sw, sh, 6).lineWidth(2).strokeColor(colour).stroke();
  doc.roundedRect(cx - sw / 2 + 4, cy - sh / 2 + 4, sw - 8, sh - 8, 4).lineWidth(0.7).strokeColor(colour).stroke();
  doc.font(F.bold).fontSize(17).fillColor(colour).text(String(approval.status || "").toUpperCase(), cx - sw / 2, cy - 15, { width: sw, align: "center", characterSpacing: 2, lineBreak: false });
  if (approval.stampLine) doc.font(F.body).fontSize(7.5).fillColor(colour).text(safeText(approval.stampLine), cx - sw / 2 + 6, cy + 6, { width: sw - 12, align: "center", lineBreak: false });
  doc.restore();
  doc.lineWidth(1).fillColor(PDF.INK);
  return y + h + 10;
}

/* The school's official seal (security layer 1), once per document. */
function drawSeal(doc, cx, cy, r) {
  const inst = CUR.inst || {};
  const saved = doc.page.margins.bottom;
  doc.page.margins.bottom = 0;
  seal(doc, cx, cy, r, { fonts: F, name: inst.schoolName || "Official document", line2: "Official seal", year: String(new Date().getFullYear()), initials: initialsOf(inst.schoolName), logo: inst.logoDiskPath || null });
  doc.page.margins.bottom = saved;
  CUR.sealDrawn = true;
}

/* Running header (page 2+), footer (every page) and the page count. */
function addPageFurniture(doc, { schoolName, reportTitle, examinationName, pagesSlot }) {
  const range = doc.bufferedPageRange();
  const sec = CUR.sec;
  const docNo = sec && sec.docNo;
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    // Writing inside the margins: zero them first, or pdfkit appends a
    // blank page for every line written below the content area.
    const saved = { ...doc.page.margins };
    doc.page.margins.top = 0;
    doc.page.margins.bottom = 0;
    const L = saved.left;
    const W = doc.page.width - saved.left - saved.right;
    const PH = doc.page.height;
    const PW = doc.page.width;
    // security layers on every page: personalised watermark, colour-shifting thread, bead border (fingerprint)
    if (!CUR.plain) watermark(doc, `${schoolName || "Doravo Core"} · ${docNo || reportTitle || "official document"}`, { font: F.head, size: 9, opacity: 0.04 });
    if (!CUR.plain) securityThread(doc, 13, 70, PH - 140, `${schoolName || "Doravo Core"} ${docNo || ""} genuine`, { font: F.bold });
    beads(doc, 0, 0, PW, 9, { seq: sec && sec.fingerprint });
    beads(doc, 0, PH - 9, PW, 9, { seq: sec && sec.fingerprint });
    if (i > range.start) {
      doc.font(F.head).fontSize(8).fillColor(PDF.INK);
      doc.text(clipText(doc, safeText(String(schoolName || "").toUpperCase() || reportTitle), W / 2 - 10), L, 26, { lineBreak: false });
      doc.font(F.body).fontSize(8).fillColor(S.terra);
      const right = clipText(doc, safeText(reportTitle), W / 2 - 10);
      doc.text(right, L + W - doc.widthOfString(right), 26, { lineBreak: false });
      doc.rect(L, 39, W, 0.8).fill(S.green);
      if (!CUR.plain) microLine(doc, L, L + W, 41.2, `${schoolName || ""} · ${docNo || ""} · genuine`, { font: F.body, size: 2, color: S.green });
    }
    const fy = PH - 38;
    if (!CUR.plain) microLine(doc, L, L + W, fy - 1, `${schoolName || ""} · ${docNo || reportTitle || ""} · page ${i - range.start + 1} · genuine`, { font: F.body, size: 2.1, color: S.mid });
    doc.font(F.body).fontSize(7.2).fillColor(PDF.MUTED);
    doc.text(clipText(doc, safeText([reportTitle, examinationName, schoolName].filter(Boolean).join("  ·  ")), W - 170), L, fy + 6, { lineBreak: false });
    const pg = `${docNo ? `${docNo}  ·  ` : ""}Page ${i - range.start + 1} of ${range.count}`;
    doc.font(F.bodyMed).fontSize(7.2).fillColor(PDF.MUTED);
    doc.text(pg, L + W - doc.widthOfString(pg), fy + 6, { lineBreak: false });
    doc.page.margins.top = saved.top;
    doc.page.margins.bottom = saved.bottom;
  }
  if (pagesSlot) {
    doc.switchToPage(range.start);
    const saved = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.font(F.body).fontSize(8.5).fillColor(PDF.BODY).text(String(range.count), pagesSlot.x, pagesSlot.y, { width: pagesSlot.w, align: "right", lineBreak: false });
    doc.page.margins.bottom = saved;
  }
  doc.fillColor("#000").lineWidth(1);
}

/* ── Official-style examination timetable (matches the on-screen
   Timetable tab): # | Day / Date (merged down the day) | Time | S/N |
   Subject | Duration | Venue, with tinted "Break" rows derived from the
   gap between one session's end and the next one's start that day.
   `days` is [{ key: "2026-09-21", dayName, dateLabel, rows: [
     { type: "exam", time, sn, subject, duration, venue } |
     { type: "break", time, duration } ] }]. Built by SHAPES.timetable
   in mainExamExports.controller.js. Long days split across pages with
   the day cell repeated on the continuation; a day with a single short
   paper gets enough height for its day and date. ── */
function drawTimetablePdf(doc, { days }, theme) {
  const left = doc.page.margins.left;
  const usable = contentWidth(doc);
  const fixed = { num: 26, day: 104, time: 112, sn: 30, dur: 90, venue: 96 };
  const subjW = usable - (fixed.num + fixed.day + fixed.time + fixed.sn + fixed.dur + fixed.venue);
  const X = {};
  let cx = left;
  [["num", fixed.num], ["day", fixed.day], ["time", fixed.time], ["sn", fixed.sn], ["subject", subjW], ["dur", fixed.dur], ["venue", fixed.venue]]
    .forEach(([k, w]) => { X[k] = { x: cx, w }; cx += w; });

  const PAD = 4;
  const LINE = PDF.RULE;
  const BREAK_FILL = "#F3F4F6";
  let y = doc.y;

  const cell = (k, top, h, text, opts = {}) => {
    const { x, w } = X[k];
    if (opts.fill) doc.rect(x, top, w, h).fill(opts.fill);
    doc.lineWidth(0.5).strokeColor(LINE).rect(x, top, w, h).stroke();
    if (text != null && text !== "") {
      doc.fillColor(opts.color || PDF.BODY).font(opts.bold ? F.bold : opts.italic ? F.body : F.body).fontSize(opts.size || 8)
        .text(String(text), x + PAD, top + PAD + 1, { width: w - PAD * 2, align: opts.align || "left" });
    }
  };

  const header = () => {
    const h = 19;
    doc.rect(left, y, usable, h).fill(theme.primary);
    doc.fillColor(theme.onPrimary).font(F.bold).fontSize(7.5);
    [["num", "#", "center"], ["day", "DAY / DATE"], ["time", "TIME"], ["sn", "S/N", "center"], ["subject", "SUBJECT"], ["dur", "DURATION"], ["venue", "VENUE"]]
      .forEach(([k, label, align]) => doc.text(label, X[k].x + PAD, y + 6, { width: X[k].w - PAD * 2, align: align || "left", lineBreak: false }));
    doc.rect(left, y + h - 1.2, usable, 1.2).fill(S.ochre);
    y += h;
  };

  const rowHeight = (r) => {
    if (r.type === "break") return 18;
    doc.font(F.bold).fontSize(8);
    const hs = doc.heightOfString(String(r.subject || ""), { width: subjW - PAD * 2 });
    doc.font(F.body);
    const hd = doc.heightOfString(String(r.duration || ""), { width: fixed.dur - PAD * 2 });
    const hv = doc.heightOfString(String(r.venue || "-"), { width: fixed.venue - PAD * 2 });
    return Math.max(19, Math.max(hs, hd, hv) + PAD * 2 + 2);
  };
  const dayCellHeight = (day) => {
    doc.font(F.bold).fontSize(8);
    const w = fixed.day - PAD * 2;
    return doc.heightOfString(String(day.dayName || "").toUpperCase(), { width: w }) + 3 + doc.heightOfString(String(day.dateLabel || ""), { width: w }) + PAD * 2 + 2;
  };

  if (!days.length) {
    doc.font(F.body).fontSize(9).fillColor(PDF.MUTED).text("No subjects scheduled yet.", left, y + 6);
    doc.fillColor("#000");
    return;
  }

  if (y + 60 > bottomLimit(doc)) y = newPage(doc);
  header();

  days.forEach((day, dayIdx) => {
    const heights = day.rows.map(rowHeight);
    const need = dayCellHeight(day);
    const total = heights.reduce((s, h) => s + h, 0);
    if (heights.length && total < need) heights[heights.length - 1] += need - total;
    // keep a short day together on one page
    if (total <= 200 && y + Math.max(total, need) > bottomLimit(doc)) { y = newPage(doc); header(); }

    let segment = [];
    let segTop = y;
    const flushSegment = () => {
      if (!segment.length) return;
      const segH = segment.reduce((sum, r) => sum + r.h, 0);
      cell("num", segTop, segH, `${dayIdx + 1}.`, { bold: true, align: "center" });
      const { x, w } = X.day;
      doc.lineWidth(0.5).strokeColor(LINE).rect(x, segTop, w, segH).stroke();
      doc.fillColor(PDF.INK).font(F.bold).fontSize(8)
        .text(String(day.dayName || "").toUpperCase(), x + PAD, segTop + PAD + 1, { width: w - PAD * 2 });
      doc.font(F.body).fillColor(PDF.BODY).text(day.dateLabel, x + PAD, doc.y + 3, { width: w - PAD * 2 });
      segment = [];
    };

    day.rows.forEach((r, ri) => {
      const h = heights[ri];
      if (y + h > bottomLimit(doc)) {
        flushSegment();
        y = newPage(doc);
        header();
        segTop = y;
      }
      if (r.type === "break") {
        cell("time", y, h, r.time, { fill: BREAK_FILL, color: PDF.MUTED });
        cell("sn", y, h, "", { fill: BREAK_FILL });
        cell("subject", y, h, "Break", { italic: true, fill: BREAK_FILL, color: PDF.MUTED });
        cell("dur", y, h, r.duration, { fill: BREAK_FILL, color: PDF.MUTED });
        cell("venue", y, h, "", { fill: BREAK_FILL });
      } else {
        cell("time", y, h, r.time);
        cell("sn", y, h, `${r.sn}.`, { align: "center" });
        cell("subject", y, h, r.subject, { bold: true, color: PDF.INK });
        cell("dur", y, h, r.duration);
        cell("venue", y, h, r.venue || "-");
      }
      segment.push({ h });
      y += h;
    });
    flushSegment();
  });

  doc.lineWidth(1);
  doc.x = left;
  doc.y = y + 12;
}

/* Builds a full PDF report and returns a Buffer.
   sections: [{ heading?, aside?, text?, stats?, statsPerRow?, fields?,
                fieldColumns?, columns?, rows?, totals?, timetable?,
                signatures?, pageBreakBefore? }]
   meta: extra [label, value] rows for the details block (e.g. Class).
   `landscape` defaults true since most of these are wide result tables. */
function buildReportPdf({ institution, examinationName, academicYear, reportTitle, subtitle, sections, landscape = true, meta = [], security = null, plain = false }) {
  // One house style (Savannah, update 16). `security` = { docNo, code, url, fingerprint, protect }
  // from utils/docKit/registry.issueForRequest adds the QR code, document number and bead fingerprint.
  // `plain` (update 40, Teacher Docs): a teacher's own document, not issued by a school: no seal, no
  // "official / genuine" microtext or watermark, no edit lock. Letterhead, layout and signature lines stay.
  const theme = HOUSE_THEME;
  const inst = institution || {};
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      layout: landscape ? "landscape" : "portrait",
      size: "A4",
      margins: { top: PDF.TOP, bottom: PDF.BOTTOM, left: PDF.M, right: PDF.M },
      bufferPages: true,
      info: { Title: [reportTitle, examinationName].filter(Boolean).join(" — "), Author: inst.schoolName || "", Creator: "Doravo Core", Subject: security && security.docNo ? `Document ${security.docNo}` : "Official document" },
      ...protectOptions(!plain && !(security && security.protect === false)),
    });
    F = registerFonts(doc);
    CUR = { inst, sec: security && security.docNo && !plain ? security : null, sealDrawn: false, plain: !!plain };
    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    try {
      let y = drawLetterhead(doc, inst, theme);
      const keyLine = keyLineFor((sections || []).map((s) => s.rows));
      const title = drawTitleBlock(doc, y, { reportTitle, examinationName, academicYear, subtitle, keyLine, meta });
      y = title.y;
      doc.y = y;

      (sections || []).forEach((section, idx) => {
        const L = doc.page.margins.left;
        const W = contentWidth(doc);
        y = doc.y;
        if (section.pageBreakBefore && idx > 0) y = newPage(doc);
        else if (idx > 0) y += 8;
        // never leave a heading alone at the foot of a page
        if ((section.heading || section.text) && y + 70 > bottomLimit(doc)) y = newPage(doc);
        if (section.heading) y = drawSectionHeading(doc, y, section.heading, section.aside);
        if (section.text) {
          doc.font(F.body).fontSize(8.5).fillColor(PDF.MUTED).text(section.text, L, y, { width: W, lineGap: 1 });
          y = doc.y + 6;
        }
        doc.x = L;
        doc.y = y;
        if (section.stats && section.stats.length) { y = drawStats(doc, y, section.stats, section.statsPerRow); doc.y = y; }
        if (section.fields && section.fields.length) { y = drawFields(doc, y, section.fields, section.fieldColumns); doc.y = y; }
        if (section.podium && section.podium.length) { y = drawPodium(doc, y, section.podium); doc.y = y; }
        if (section.bars && section.bars.items && section.bars.items.length) { y = drawBars(doc, y, section.bars); doc.y = y; }
        if (section.timetable) {
          drawTimetablePdf(doc, section.timetable, theme);
        } else if (section.columns && !(section.text && !(section.rows || []).length)) {
          // a section that already says why it is empty doesn't also need an empty table under it
          drawPdfTable(doc, { columns: section.columns, rows: section.rows || [], totals: section.totals, theme });
        }
        if (section.approval) { doc.y = drawApproval(doc, doc.y + 4, section.approval); }
        if (section.signatures && section.signatures.length) { doc.y = drawSignatures(doc, doc.y, section.signatures); }
        doc.x = L;
      });

      // no signature block: the seal closes the document when there is room
      if (!CUR.sealDrawn && !CUR.plain && doc.y + 84 <= bottomLimit(doc)) {
        const L = doc.page.margins.left;
        const W = contentWidth(doc);
        drawSeal(doc, L + W - 46, doc.y + 42, 32);
        doc.font(F.body).fontSize(7).fillColor(PDF.MUTED).text(CUR.sec ? `Official document ${CUR.sec.docNo}. Scan the QR code or enter ${CUR.sec.code} on the school portal to confirm it is genuine.` : "Official document.", L, doc.y + 36, { width: W - 120 });
      }
      addPageFurniture(doc, { schoolName: inst.schoolName, reportTitle, examinationName, pagesSlot: title.pagesSlot });
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

function sendPdfBuffer(res, buffer, filename) {
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", require("./contentDisposition").attachment(filename, "report"));
  res.send(buffer);
}

module.exports = {
  urlToDiskPath,
  loadPdfImage,
  getInstitutionHeader,
  getSigningOfficials,
  getFooterStampDiskPath,
  getClassTeachers,
  buildReportWorkbook,
  sendExcelBuffer,
  buildReportPdf,
  sendPdfBuffer,
};
