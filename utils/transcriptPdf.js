const PDFDocument = require("pdfkit");
const { documentWords } = require("./profileWording");
const { sortByCode } = require("./subjectOrder");
const { SAVANNAH: S, FALLBACK, registerFonts, safeText } = require("./docKit/theme");
const { guilloche, microLine, watermark, securityThread, beads, seal, protectOptions } = require("./docKit/security");
const { qrVector, crest, initialsOf } = require("./docKit/draw");

/* Update 17 (report overhaul, Phase 2): the transcript is drawn in the Savannah
   house style — house fonts and colours, crest or logo, seal, and the security
   layers (guilloche, microtext rules, personalised watermark, colour thread, bead
   border carrying the document fingerprint). With `issue` given, every learner's
   transcript is registered and carries its own document number, verification
   code and QR code (utils/docKit/registry.js, /verify/doc). */
const HOUSE_THEME = { primary: S.green, onPrimary: "#FFFFFF", zebra: S.cream, rule: S.line };
/* Fonts and the learner being drawn. Drawing is synchronous within one build, so
   these slots are never shared between two documents. */
let F = { ...FALLBACK };
let SEC = null;
const fmtGenerated = (d = new Date()) => {
  try { return d.toLocaleString("en-GB", { timeZone: "Africa/Nairobi", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }); } catch { return d.toISOString().slice(0, 16).replace("T", " "); }
};

/* =========================================================================
   TRANSCRIPT PDF BUILDER

   Builds one printable document covering every student passed in —
   each student starts on a fresh page (or spans more than one, if
   they've sat enough exams), so a class transcript run can be printed
   and handed out sheet by sheet. Reuses the same institution header
   (logo/name/address) and school-chosen report theme colors every
   other PDF export in the app uses (utils/reportExport.js /
   utils/reportThemes.js) — a transcript is visually one more member
   of that same family of documents, not a one-off layout.

   Laid out to read as one signed, self-contained record per student
   (course-style intro paragraph, student particulars, a per-exam
   results table, and a signature/stamp block) rather than a bare
   list of numbers — the shape a physical academic transcript takes.

   `students` shape (built by transcript.controller.js):
   [{
     student: { id, name, admissionNo, studentClass, gender, assessmentNumber, yearOfStudy },
     exams: [{
       examName, academic_year, term,
       subjects: [{ subjectCode, subjectName, percentage, grade, points, result }],
       average, overallResult, aggregatePoints,
     }],
     cumulativeAverage, cumulativeResult,
   }]

   `officials` (from utils/reportExport.js's getSigningOfficials):
   [{ title, name }] — only the SchoolOfficials rows flagged isSignatory.
========================================================================= */

const PAGE_MARGINS = { top: 30, left: 40, right: 40, bottom: 50 };

/* One-page fitting. Every size below comes from a "metrics" object built
   for a scale factor. buildTranscriptPdf() tries scale 1 first and steps
   down (dry run on a scratch document) until a student's whole transcript
   fits on ONE A4 page. Fonts/rows never shrink below a readable floor; if
   a student has so many exams that even the floor does not fit, the
   transcript flows onto a second page instead of becoming unreadable. */
const SCALES = [1, 0.94, 0.88, 0.82, 0.76, 0.7, 0.64, 0.58];
const MAX_CELL_LINES = 3; // a code/subject cell wraps to at most this many lines, then ends with "…"
const metricsFor = (s) => ({
  s,
  font: Math.max(6, 8 * s),
  headFont: Math.max(6, 7.5 * s),
  headH: Math.max(12, 16 * s),
  minRowH: Math.max(11, 16 * s),
  pad: Math.max(2, 3.5 * s),
  logo: Math.max(30, Math.round(42 * s)),
  infoRowH: Math.max(24, 30 * s),
  photoH: Math.max(52, Math.round(66 * s)),
  stamp: Math.max(46, Math.round(74 * s)),
  sigBoxH: Math.max(22, 34 * s),
  remarksBoxH: Math.max(18, 26 * s),
  lineOff: Math.max(26, 34 * s),
});

function drawInstitutionHeader(doc, institution, { title, subtitle }, theme, m) {
  const L = doc.page.margins.left;
  const W = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const LOGO = m.logo + 4;
  const top = doc.y;
  guilloche(doc, L, top - 6, W, LOGO + 14, { color: S.green, opacity: 0.075, lines: 12, waves: 6 });
  let logo = false;
  if (institution.logoDiskPath) {
    try { doc.image(institution.logoDiskPath, L, top, { fit: [LOGO, LOGO], align: "center", valign: "center" }); logo = true; } catch (err) { console.error("Could not embed logo in transcript PDF:", err.message); }
  }
  if (!logo) crest(doc, L + LOGO / 2, top + LOGO / 2, LOGO - 4, { fonts: F, initials: initialsOf(institution.schoolName) });
  if (institution.governmentLogoDiskPath) {
    try { doc.image(institution.governmentLogoDiskPath, L + W - LOGO, top, { fit: [LOGO, LOGO], align: "center", valign: "center" }); } catch (err) { console.error("Could not embed government logo in transcript PDF:", err.message); }
  }
  const inset = LOGO + 10;
  const tx = L + inset, tw = W - inset * 2;
  doc.y = top + 2;
  let size = 14 * Math.max(0.85, m.s);
  const name = safeText(String(institution.schoolName || "Institution").toUpperCase());
  doc.font(F.head);
  while (size > 9 && doc.fontSize(size).widthOfString(name) > tw) size -= 0.5;
  doc.fillColor(S.ink).text(name, tx, doc.y, { width: tw, align: "center", characterSpacing: 0.5, lineBreak: false });
  doc.y += size * 1.2;
  if (institution.motto) doc.font(F.bodyMed).fontSize(8).fillColor(S.terra).text(`"${safeText(institution.motto)}"`, tx, doc.y, { width: tw, align: "center", lineBreak: false }), doc.y += 2;
  const parts = [institution.address, institution.phone && `Tel: ${institution.phone}`, institution.email, institution.website].filter(Boolean).map(safeText);
  if (parts.length) doc.font(F.body).fontSize(7.4).fillColor(S.mid).text(parts.join("  ·  "), tx, doc.y + 1, { width: tw, align: "center", height: 20, ellipsis: true });
  let y = Math.max(doc.y, top + LOGO) + 5;
  doc.rect(L, y, W, 1.3).fill(S.green);
  microLine(doc, L, L + W, y + 2.8, `${institution.schoolName || "Doravo Core"} · ${(SEC && SEC.docNo) || "academic transcript"} · genuine`, { font: F.body, size: 2.1, color: S.green });
  y += 9;

  /* title block: transcript title on the left, the verification box on the right */
  const QR = Math.max(40, Math.round(50 * m.s));
  const boxW = SEC && SEC.code ? 168 : 0;
  const lw = W - boxW - (boxW ? 10 : 0);
  doc.font(F.body).fontSize(6.6).fillColor(S.terra).text("OFFICIAL RECORD", L, y, { characterSpacing: 1.6, lineBreak: false });
  doc.font(F.head).fontSize(Math.max(11, 14 * m.s)).fillColor(S.green).text(safeText(documentWords(institution.profile).transcriptTitle), L, y + 9, { width: lw, characterSpacing: 0.4 });
  doc.font(F.bold).fontSize(8.6).fillColor(S.ink).text(safeText(title || ""), L, doc.y + 1, { width: lw });
  if (subtitle) doc.font(F.body).fontSize(7.6).fillColor(S.mid).text(safeText(subtitle), L, doc.y + 1, { width: lw });
  let bottom = doc.y;
  if (boxW) {
    const bx = L + W - boxW, by = y;
    const bh = QR + 8;
    doc.roundedRect(bx, by, boxW, bh, 4).lineWidth(0.6).strokeColor(S.line).stroke();
    if (SEC.url) qrVector(doc, SEC.url, bx + 4, by + 4, QR, S.ink);
    const ix = bx + QR + 10, iw = boxW - QR - 14;
    doc.font(F.body).fontSize(5.8).fillColor(S.mid).text("DOCUMENT NO.", ix, by + 6, { characterSpacing: 0.8, lineBreak: false });
    doc.font(F.bold).fontSize(7.6).fillColor(S.ink).text(SEC.docNo || "-", ix, by + 13, { width: iw, lineBreak: false });
    doc.font(F.body).fontSize(5.8).fillColor(S.mid).text("VERIFICATION CODE", ix, by + 25, { characterSpacing: 0.8, lineBreak: false });
    doc.font(F.head).fontSize(9).fillColor(S.terra).text(SEC.code, ix, by + 32, { width: iw, lineBreak: false, characterSpacing: 0.6 });
    doc.font(F.body).fontSize(5.4).fillColor(S.mid).text("Scan or enter the code to verify", ix, by + 45, { width: iw, lineBreak: false });
    bottom = Math.max(bottom, by + bh);
  }
  doc.x = L;
  doc.y = bottom + 6;
  doc.moveTo(L, doc.y).lineTo(L + W, doc.y).lineWidth(0.5).strokeColor(S.line).stroke();
  doc.y += 6;
}

/* Short confirming sentence, the same role the sample transcript's
   "This is to confirm that ... sat for the ... examination and
   qualified for the award of ..." paragraph plays — names the
   student and the exam scope in one line before the particulars
   and table below. */
function drawIntroParagraph(doc, student, title, words) {
  const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  doc.fontSize(8.5).font(F.body).fillColor(S.body).text(
    `This is to confirm that the ${(words || documentWords(null)).learner} named below sat for ${title} and attained the results shown below.`,
    { width, align: "left" }
  );
  doc.fillColor(S.ink);
  doc.moveDown(0.5);
}

function drawStudentInfo(doc, student, m, words = documentWords(null)) {
  const startX = doc.page.margins.left;
  const fullWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  // Student photo sits at the right edge of the particulars block; the three
  // columns share the remaining width.
  const hasPhoto = !!student.photoImage;
  const photoH = m.photoH;
  const photoW = Math.round(photoH * 0.8);
  const colWidth = (fullWidth - (hasPhoto ? photoW + 12 : 0)) / 3;
  const rowH = hasPhoto ? Math.max(m.infoRowH, photoH / 2) : m.infoRowH;
  // Row/col positions are anchored to `startY`, captured once below —
  // NOT to doc.y at call time. PDFKit still advances doc.y after every
  // .text() call even when it's given an explicit x/y, so if each
  // field read the *current* doc.y it would drift a little further
  // down with every single field drawn (label, then value, then the
  // next field...). By the time the second row's fields were placed,
  // that compounding drift pushed them well past their intended slot
  // and into whatever was drawn next (the exam table header row) —
  // exactly the overlapping text this fixes.
  const startY = doc.y;
  const field = (label, value, col, row) => {
    const x = startX + col * colWidth;
    const y = startY + row * rowH;
    doc.fontSize(7.5).font(F.bold).fillColor(S.mid).text(label.toUpperCase(), x, y);
    // `height` must be paired with `ellipsis` — pdfkit only truncates
    // with "…" when it knows the box is bounded to one line; without
    // it, a long value (e.g. a long student name) silently wraps onto
    // a second line instead of truncating, and that second line then
    // overlaps the next row of fields below it.
    // Shrink the font until the whole value fits on its single line, so a
    // long student name is shown in full instead of being cut with "…".
    const shown = value == null || value === "" ? "—" : String(value);
    let size = 10;
    doc.font(F.bold);
    while (size > 6 && doc.fontSize(size).widthOfString(shown) > colWidth - 6) size -= 0.5;
    doc.fillColor(S.ink).text(shown, x, y + 11 + (10 - size) / 2, { width: colWidth - 4, lineBreak: false });
  };
  // Only: name, gender, email, assessment number (the student's username), class, year of study.
  field(words.nameLabel, student.name, 0, 0);
  field("Gender", student.gender, 1, 0);
  field("Email", student.email, 2, 0);
  field("Assessment No.", student.username || student.assessmentNumber, 0, 1);
  field(words.className, student.studentClass, 1, 1);
  field("Year of Study", student.yearOfStudy, 2, 1);
  if (hasPhoto) {
    const px = startX + fullWidth - photoW;
    try {
      doc.image(student.photoImage, px, startY, { fit: [photoW, photoH], align: "center", valign: "center" });
    } catch (err) {
      console.error("⚠️ Could not embed student photo in transcript PDF:", err.message);
    }
    doc.save().lineWidth(0.8).strokeColor(S.line).rect(px, startY, photoW, photoH).stroke().restore();
  }
  doc.y = startY + Math.max(rowH * 2, hasPhoto ? photoH : 0);
  // Every field above is drawn at an explicit x (one of the three
  // columns), which leaves doc.x parked wherever the last field
  // happened to be (the third/rightmost column) once the loop ends.
  // Anything drawn next without its own explicit x — like the exam
  // heading in drawExamTable — would otherwise inherit that stray x
  // and render on top of this block's last column instead of at the
  // page's left margin.
  doc.x = startX;
  doc.moveDown(0.3);
}

/* One exam's subject table: Subject | Marks % | Points | Description,
   plus a total-marks row and an average row. A paper the student missed shows AB.
     (the numeric grade column was removed — only the band label is shown)
     POINTS = the band's label from the Grading System (e.g. Distinction)
     DESCRIPTION = the result label for the score (overall bands, e.g. CREDIT)
   Row height is MEASURED per row: a long subject code or name wraps (up to
   MAX_CELL_LINES lines) and the row grows to hold it, so text can never
   spill over the row below. Everything is sized from the metrics `m`. */
/* Update 22: "End of Term 1 — 2026", not "End of Term 1 — Term 1 — 2026": the term (and year) are left out
   when the exam's name already says them. Mirrors frontend src/utils/examHeading.js. */
const hWords = (v) => String(v == null ? "" : v).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
function examHeading(exam = {}) {
  const name = String(exam.examName || "").trim();
  let term = String(exam.term || "").trim();
  if (term) {
    if (/^\d+$/.test(term)) term = `Term ${term}`;
    const t = hWords(term);
    if (t && ` ${hWords(name)} `.includes(` ${t} `)) term = "";
  }
  const year = String(exam.academic_year || "").trim();
  return [name, term, year && !hWords(name).split(" ").includes(hWords(year)) ? year : ""].filter(Boolean).join(" — ");
}

function drawExamTable(doc, exam, theme, m, words = documentWords(null), profile = null) {
  // Update 22: every caller gets the subjects in code order (smallest first), not only the transcript controller.
  exam = { ...exam, subjects: sortByCode(exam.subjects || [], { code: (x) => x.subjectCode, name: (x) => x.subjectName }) };
  const pageLeft = doc.page.margins.left;
  const pageRight = doc.page.width - doc.page.margins.right;
  const usableWidth = pageRight - pageLeft;
  // Update 22: a CODE column first whenever any subject in this exam has a code (rows are already in code order).
  const hasCodes = exam.subjects.some((s) => String(s.subjectCode || "").trim());
  const o = hasCodes ? 1 : 0;
  const colW = (hasCodes ? [0.10, 0.34, 0.16, 0.20, 0.20] : [0.44, 0.16, 0.20, 0.20]).map((w) => usableWidth * w);
  const colX = [];
  colW.reduce((x, w) => { colX.push(x); return x + w; }, pageLeft);
  const bottomLimit = () => doc.page.height - doc.page.margins.bottom - 20;

  // Never leave an exam heading orphaned at the bottom of a page.
  const neededForHeading = 20 + m.headH + m.minRowH;
  if (doc.y + neededForHeading > doc.page.height - doc.page.margins.bottom) {
    doc.addPage();
  }

  const examLabel = examHeading(exam);
  doc.fontSize(Math.max(8.5, 9.5 * m.s)).font(F.bold).fillColor(theme.primary)
    .text(examLabel, pageLeft, doc.y, { width: usableWidth });
  doc.fillColor(S.ink);
  doc.x = pageLeft;
  doc.moveDown(0.2);

  let y = doc.y;
  const headers = hasCodes ? ["CODE", ...words.headers] : words.headers;
  // Level / rating cells: TTC keeps the band label + description exactly as before; a points scale shows
  // "EE1 (8)", a competence scale the rating + competence, other scales the grade + its label.
  const legacy = !profile || profile.isTtc;
  const competence = !legacy && profile.layout === "competence";
  const levelCell = (s) => {
    if (legacy || competence) return s.points || "—";
    if (s.grade && s.grade !== "—") return s.bandPoints != null ? `${s.grade} (${s.bandPoints})` : s.grade;
    return s.points || "—";
  };
  const descCell = (s) => (legacy || competence ? (s.result || "—") : (s.points || s.result || "—"));
  const aligns = hasCodes ? ["left", "left", "center", "center", "center"] : ["left", "center", "center", "center"];
  const drawHeaderRow = () => {
    doc.rect(pageLeft, y, usableWidth, m.headH).fill(theme.primary);
    doc.fillColor(theme.onPrimary).fontSize(m.headFont).font(F.bold);
    const ty = y + (m.headH - doc.currentLineHeight(true)) / 2;
    headers.forEach((h, i) => {
      doc.text(h, colX[i] + 4, ty, { width: colW[i] - 8, align: aligns[i], lineBreak: false });
    });
    doc.fillColor(S.ink).font(F.body);
    y += m.headH;
  };
  drawHeaderRow();

  exam.subjects.forEach((s, idx) => {
    const cells = [
      ...(hasCodes ? [String(s.subjectCode || "").trim() || "—"] : []),
      (() => {
        const nm = String(s.subjectName || "-").replace(/\s+/g, " ").trim();
        // optional subjects are labelled; they count toward the average when listed (i.e. the student took them)
        return s.optional && !/\(\s*optional\s*\)/i.test(nm) ? `${nm} (Optional)` : nm;
      })(),
      s.absent ? "AB" : (s.percentage != null && !Number.isNaN(Number(s.percentage)) ? `${Math.floor(Number(s.percentage) + 1e-9)}%` : "—"),
      s.absent ? "ABSENT" : levelCell(s),
      s.absent ? "CRNM" : descCell(s),
    ].map(String);

    // Measure first, so the row is exactly tall enough for its wrapped text.
    doc.fontSize(m.font).font(F.body);
    const lh = doc.currentLineHeight(true);
    const maxH = lh * MAX_CELL_LINES + 0.5;
    const heights = cells.map((val, i) => (i < 1 + o
      ? Math.min(maxH, Math.max(lh, doc.heightOfString(val, { width: colW[i] - 8 })))
      : lh));
    const rowH = Math.max(m.minRowH, Math.max(...heights) + 2 * m.pad);

    if (y + rowH > bottomLimit()) {
      doc.addPage();
      y = doc.page.margins.top;
      drawHeaderRow();
    }
    if (idx % 2 === 1) {
      doc.rect(pageLeft, y, usableWidth, rowH).fill(theme.zebra);
    }
    doc.fillColor(S.ink).fontSize(m.font).font(F.body);
    cells.forEach((val, i) => {
      const textY = y + (rowH - heights[i]) / 2;
      const opts = { width: colW[i] - 8, align: aligns[i], ellipsis: true };
      if (i < 1 + o) doc.text(val, colX[i] + 4, textY, { ...opts, height: maxH });
      else doc.text(val, colX[i] + 4, textY, { ...opts, lineBreak: false });
    });
    y += rowH;
  });

  // Total marks row — sits directly above the average (mean) row.
  if (exam.totalMarks != null) {
    if (y + m.minRowH * 2 > bottomLimit()) {
      doc.addPage();
      y = doc.page.margins.top;
    }
    doc.rect(pageLeft, y, usableWidth, m.minRowH).fill(theme.zebra);
    doc.fillColor(S.ink).fontSize(m.font).font(F.bold);
    const ty = y + (m.minRowH - doc.currentLineHeight(true)) / 2;
    doc.text("TOTAL MARKS", pageLeft + 4, ty, { width: colX[1 + o] - pageLeft - 8, lineBreak: false });
    doc.text(
      `${Math.floor(Number(exam.totalMarks) + 1e-9)}${exam.totalPossible ? ` / ${exam.totalPossible}` : ""}`,
      colX[1 + o] + 4, ty, { width: colW[1 + o] - 8, align: "center", lineBreak: false }
    );
    doc.font(F.body);
    y += m.minRowH;
  }

  // Exam average row — theme-filled so it reads as a total.
  if (y + m.minRowH > bottomLimit()) {
    doc.addPage();
    y = doc.page.margins.top;
  }
  doc.rect(pageLeft, y, usableWidth, m.minRowH).fill(theme.primary);
  doc.fillColor(theme.onPrimary).fontSize(m.font).font(F.bold);
  const ay = y + (m.minRowH - doc.currentLineHeight(true)) / 2;
  doc.text("EXAM AVERAGE", pageLeft + 4, ay, { width: colX[1 + o] - pageLeft - 8, lineBreak: false });
  doc.text(exam.average != null ? `${Math.floor(Number(exam.average) + 1e-9)}%` : (exam.subjects.some((x) => x.absent) ? "AB" : "—"), colX[1 + o] + 4, ay, { width: colW[1 + o] - 8, align: "center", lineBreak: false });
  doc.text(exam.overallResult || "—", colX[2 + o], ay, { width: colW[2 + o] + colW[3 + o] - 4, align: "center", lineBreak: false });
  doc.fillColor(S.ink).font(F.body);
  y += m.minRowH;

  doc.y = y + Math.max(3, 6 * m.s);

  // Aggregate points line — the subject grade codes summed (see transcript.controller.js).
  const pointsValue = profile && profile.totals === "gpa" ? exam.gpa : exam.aggregatePoints;
  if (pointsValue != null && words.showPointsTotal) {
    doc.fontSize(8).font(F.bold).fillColor(S.mid)
      .text(`${words.pointsLabel}: ${pointsValue}`, pageLeft, doc.y, { width: usableWidth, align: "right" });
    doc.fillColor(S.ink);
  }

  doc.x = pageLeft;
  doc.y += Math.max(4, 10 * m.s);
}

function drawCumulativeSummary(doc, page, theme) {
  if (page.exams.length < 2) return; // only meaningful across more than one exam
  const pageLeft = doc.page.margins.left;
  const usableWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  if (doc.y + 40 > doc.page.height - doc.page.margins.bottom) doc.addPage();

  doc.moveDown(0.2);
  doc.rect(pageLeft, doc.y, usableWidth, 26).fill(theme.zebra);
  doc.fillColor(theme.primary).fontSize(9).font(F.bold)
    .text(
      `Cumulative Average across ${page.exams.length} exams: ${page.cumulativeAverage != null ? `${Math.floor(Number(page.cumulativeAverage)+1e-9)}%` : "—"}  (${page.cumulativeResult || "—"})`,
      pageLeft + 8, doc.y + 8
    );
  doc.fillColor(S.ink);
  doc.y += 26;
}

/* =========================================================================
   OFFICIAL AUTHORISATION BLOCK — a 1:1 redraw of the student Report Form's
   "Official Authorisation" section (frontend/src/pages/Student/
   StudentReport.jsx, mirrored on screen by
   frontend/src/components/OfficialAuthorisation.jsx), so the downloaded
   transcript carries its stamps and signatures exactly the way the Report
   Form does:

     - a section label bar ("OFFICIAL AUTHORISATION", theme-coloured left
       rule);
     - a two-column grid of rounded cards, filled left-to-right:
         · one "<Title>'s Remarks" card per class teacher of the student's
           class — dashed remarks box, then Name / Signature / Date;
         · one "Approved By" card per signatory — name, title, then
           Signature / Official Stamp;
     - every card's stamp is the person's OWN stamp, falling back to the
       school-wide stamp, drawn LARGE (2in x 1in) over the card's upper
       right corner, tilted -8deg at 85% opacity with a multiply blend so
       it reads as ink pressed onto the page;
     - the dashed "Official Stamp" placeholder shows only on an Approved By
       card when no stamp exists anywhere; a class-teacher card has none.

   Every measurement below is the Report Form's CSS value in px, converted
   with `u` (1px -> points, shrunk by the one-page-fit scale). There is no
   separate footer stamp: the Report Form has none.
========================================================================= */
const IMG_SIZE_CACHE = new Map();
function imageSize(doc, diskPath) {
  if (!diskPath) return null;
  if (IMG_SIZE_CACHE.has(diskPath)) return IMG_SIZE_CACHE.get(diskPath);
  let size = null;
  try {
    const img = doc.openImage(diskPath);
    size = { w: img.width, h: img.height };
  } catch (err) {
    console.error("⚠️ Could not read image for transcript PDF:", err.message);
  }
  IMG_SIZE_CACHE.set(diskPath, size);
  return size;
}

/* Graphics state that gives the stamp the Report Form's `opacity: .85` +
   `mix-blend-mode: multiply`. PDFKit has no blend-mode API, so register the
   ExtGState the same way its own opacity() does. */
function applyMultiplyBlend(doc, opacity) {
  try {
    const key = `mul_${opacity}`;
    let entry = doc._opacityRegistry[key];
    if (!entry) {
      const dict = doc.ref({ Type: "ExtGState", BM: "Multiply", ca: opacity, CA: opacity, AIS: false });
      dict.end();
      entry = [dict, `GsMul${++doc._opacityCount}`];
      doc._opacityRegistry[key] = entry;
    }
    doc.page.ext_gstates[entry[1]] = entry[0];
    doc.addContent(`/${entry[1]} gs`);
  } catch (err) {
    doc.opacity(opacity); // plain transparency if blend modes are unavailable
  }
}

function drawSignatureBlock(doc, officials, institution, theme, generalRemarks = "", m) {
  const sc = Math.max(0.6, m.s);
  const u = 0.75 * sc; // one Report Form CSS px, in PDF points
  const px = (n) => n * u;
  const fsz = (n) => Math.max(5, n * u);
  const primary = theme.primary;
  const pageLeft = doc.page.margins.left;
  const usable = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const schoolStamp = institution.stampDiskPath;
  const bottomLimit = () => doc.page.height - doc.page.margins.bottom;
  const ensureRoom = (h) => { if (doc.y + h > bottomLimit()) doc.addPage(); };

  const lineH = (size, font) => doc.font(font).fontSize(size).currentLineHeight();
  const textH = (str, size, font, width, opts = {}) =>
    doc.font(font).fontSize(size).heightOfString(String(str), { width, ...opts });

  const GAP = px(6);
  const colW = (usable - GAP) / 2;
  const BORDER = px(1);
  const PAD_X = px(12);
  const PAD_Y = px(8);
  const innerW = colW - 2 * (PAD_X + BORDER);
  const cellW = (innerW - 2 * GAP) / 3; // sigGrid: 3 equal columns, 6px gap

  /* ---- element specs (Report Form CSS) ---- */
  const TITLE = { size: fsz(10.5), font: F.bold, spacing: 0.1, mb: px(9) };
  const LABEL = { size: fsz(9.5), font: F.bold, mb: px(5) };
  const SIG_MAX_W = 0.8 * cellW;
  const SIG_MAX_H = px(32);

  // sigImage: max 80% x 32px, object-fit: contain, never upscaled past natural px size
  const sigDisplay = (diskPath) => {
    const s = imageSize(doc, diskPath);
    if (!s) return null;
    const k = Math.min(1, SIG_MAX_W / (s.w * u), SIG_MAX_H / (s.h * u));
    return { w: s.w * u * k, h: s.h * u * k };
  };

  const titleText = (t) => String(t).toUpperCase();
  const titleHeight = (t) =>
    textH(titleText(t), TITLE.size, TITLE.font, innerW, { characterSpacing: TITLE.spacing * TITLE.size });

  const labelH = () => lineH(LABEL.size, LABEL.font) + LABEL.mb;

  // The Report Form lets a stamp overhang its card; on paper keep it inside
  // so it never runs into whatever is printed below.
  const minForStamp = (c) => (c.stamp ? BORDER * 2 + px(2) + 72 * sc + 5 * sc : 0);

  /* ---- layout: natural height of each card ---- */
  const REMARK_SIZE = fsz(10);
  const layoutRemarks = (c) => {
    const textBlock = textH(c.text || " ", REMARK_SIZE, F.body, innerW - 2 * Math.max(20, 28 * sc) - 6);
    return Math.max(BORDER + PAD_Y + titleHeight(c.title) + TITLE.mb + textBlock + PAD_Y + BORDER, 2 * Math.max(20, 28 * sc) + px(20));
  };

  const layoutApprover = (c) => {
    const nameH = textH(c.name || "—", fsz(14), F.bold, innerW);
    const roleH = textH(c.role || "—", fsz(12), F.body, innerW);
    const identH = px(4) + nameH + px(2) + roleH + px(2) + px(4);
    const sig = c.signatureDiskPath ? sigDisplay(c.signatureDiskPath) : null;
    const items = [
      labelH() + (sig ? sig.h : BORDER),
      labelH() + (c.stamp ? 0 : px(0.7 * 96)), // dashed placeholder is 0.7in tall
    ];
    const gridH = Math.max(...items);
    return Math.max(
      BORDER + PAD_Y + titleHeight(c.title) + TITLE.mb + identH + px(6) + gridH + PAD_Y + BORDER,
      minForStamp(c)
    );
  };

  /* ---- painting ---- */
  const paintSigLine = (x, y, w) => {
    const lw = 0.8 * w;
    doc.lineWidth(BORDER).strokeColor(S.body)
      .moveTo(x + (w - lw) / 2, y + BORDER / 2).lineTo(x + (w + lw) / 2, y + BORDER / 2).stroke();
  };
  const paintLabel = (str, x, y, w) => {
    doc.font(LABEL.font).fontSize(LABEL.size).fillColor(S.mid)
      .text(str, x, y, { width: w, align: "center", lineBreak: false });
    return y + lineH(LABEL.size, LABEL.font) + LABEL.mb;
  };
  const paintSigImage = (diskPath, x, y, w) => {
    const d = sigDisplay(diskPath);
    if (!d) return false;
    try {
      doc.image(diskPath, x + (w - d.w) / 2, y, { width: d.w, height: d.h });
      return true;
    } catch (err) {
      console.error("⚠️ Could not embed signature in transcript PDF:", err.message);
      return false;
    }
  };

  // Stamp: 2in x 1in, top 2px / right 4px of the card, rotate(-8deg),
  // opacity .85, multiply — drawn last so it sits over the card's text.
  const paintStamp = (diskPath, cardX, cardY, cardW) => {
    if (!diskPath) return;
    const w = 144 * sc;
    const h = 72 * sc;
    const x = cardX + cardW - BORDER - px(4) - w;
    const y = cardY + BORDER + px(2);
    try {
      doc.save();
      doc.rotate(-8, { origin: [x + w / 2, y + h / 2] });
      applyMultiplyBlend(doc, 0.85);
      doc.image(diskPath, x, y, { fit: [w, h], align: "center", valign: "center" });
      doc.restore();
    } catch (err) {
      doc.restore();
      console.error("⚠️ Could not embed stamp in transcript PDF:", err.message);
    }
  };

  const paintCardFrame = (x, y, h) => {
    doc.roundedRect(x + BORDER / 2, y + BORDER / 2, colW - BORDER, h - BORDER, px(10))
      .lineWidth(BORDER).strokeColor(S.line).stroke();
  };
  const paintTitle = (str, x, y) => {
    doc.font(TITLE.font).fontSize(TITLE.size).fillColor(primary)
      .text(titleText(str), x, y, { width: innerW, characterSpacing: TITLE.spacing * TITLE.size });
    return y + titleHeight(str) + TITLE.mb;
  };

  const paintRemarks = (c, x, y, h) => {
    paintCardFrame(x, y, h);
    const ix = x + BORDER + PAD_X;
    const cy = paintTitle(c.title, ix, y + BORDER + PAD_Y);
    // the school's official seal sits in the remarks card's lower right corner (room is kept for it)
    const r = Math.max(20, 28 * sc);
    doc.font(F.body).fontSize(REMARK_SIZE).fillColor(S.body).text(c.text || "", ix, cy, { width: innerW - 2 * r - 6 });
    const saved = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    seal(doc, x + colW - r - px(10), y + h - r - px(8), r, { fonts: F, name: institution.schoolName || "Official document", line2: "Official seal", year: String(new Date().getFullYear()), initials: initialsOf(institution.schoolName), logo: institution.logoDiskPath || null });
    doc.page.margins.bottom = saved;
  };

  const paintApprover = (c, x, y, h) => {
    paintCardFrame(x, y, h);
    const ix = x + BORDER + PAD_X;
    let cy = paintTitle(c.title, ix, y + BORDER + PAD_Y);
    // identity block (padding 4px 0)
    cy += px(4);
    const nameH = textH(c.name || "—", fsz(14), F.bold, innerW);
    doc.font(F.bold).fontSize(fsz(14)).fillColor(S.ink).text(c.name || "—", ix, cy, { width: innerW });
    cy += nameH + px(2);
    const roleH = textH(c.role || "—", fsz(12), F.body, innerW);
    doc.font(F.body).fontSize(fsz(12)).fillColor(S.mid).text(c.role || "—", ix, cy, { width: innerW });
    cy += roleH + px(2) + px(4) + px(6);
    // Signature / Official Stamp (columns 1 and 2 of the 3-column grid)
    const c1 = ix;
    const c2 = ix + cellW + GAP;
    const sy = paintLabel("Signature", c1, cy, cellW);
    if (!(c.signatureDiskPath && paintSigImage(c.signatureDiskPath, c1, sy, cellW))) paintSigLine(c1, sy, cellW);
    const sy2 = paintLabel("Official Stamp", c2, cy, cellW);
    if (!c.stamp) {
      // dashed placeholder, 1.4in x 0.7in; like the Report Form it is centred
      // in its column and simply overflows to the right when wider.
      const bw = px(1.4 * 96);
      const bh = px(0.7 * 96);
      const bx = c2 + Math.max(0, (cellW - bw) / 2);
      doc.roundedRect(bx + px(0.75), sy2 + px(0.75), bw - px(1.5), bh - px(1.5), px(4))
        .lineWidth(px(1.5)).dash(px(4), { space: px(3) }).strokeColor(S.mid).stroke();
      doc.undash();
    }
    paintStamp(c.stamp, x, y, colW);
  };

  /* ---- build the cards in the Report Form's order ---- */
  const cards = [];
  // General remarks (automatic) replace the class teacher's remarks.
  cards.push({ kind: "remarks", title: "General Remarks", text: generalRemarks || "No remarks." });
  if (officials.length) {
    officials.forEach((o) => cards.push({
      kind: "approver",
      title: "Approved By",
      name: o.name,
      role: o.title,
      signatureDiskPath: o.signatureDiskPath,
      stamp: o.stampDiskPath || schoolStamp,
    }));
  } else {
    // Report Form fallback when no signatory is configured: the dean /
    // principal / first signatory, whose stamp is resolved into footerStampDiskPath.
    cards.push({
      kind: "approver",
      title: "Approved By",
      name: "—",
      role: "—",
      signatureDiskPath: null,
      stamp: institution.footerStampDiskPath || schoolStamp,
    });
  }

  /* ---- section label bar ---- */
  doc.moveDown(0.4 * m.s);
  const labelSize = fsz(9.5);
  const labelSpacing = 0.12 * labelSize;
  const barH = lineH(labelSize, F.bold);
  const rows = [];
  for (let i = 0; i < cards.length; i += 2) {
    const pair = cards.slice(i, i + 2);
    const hs = pair.map((c) => (c.kind === "remarks" ? layoutRemarks(c) : layoutApprover(c)));
    rows.push({ pair, h: Math.max(...hs) });
  }
  ensureRoom(barH + px(8) + rows[0].h);
  const barY = doc.y;
  doc.rect(pageLeft, barY, px(4), barH).fill(primary);
  doc.font(F.bold).fontSize(labelSize).fillColor(primary)
    .text("OFFICIAL AUTHORISATION", pageLeft + px(4) + px(9), barY, { characterSpacing: labelSpacing, lineBreak: false });
  doc.y = barY + barH + px(8);

  /* ---- rows (grid items in one row share the taller card's height) ---- */
  rows.forEach((row, ri) => {
    if (ri > 0) ensureRoom(row.h);
    const y = doc.y;
    row.pair.forEach((c, ci) => {
      const x = pageLeft + ci * (colW + GAP);
      if (c.kind === "remarks") paintRemarks(c, x, y, row.h);
      else paintApprover(c, x, y, row.h);
    });
    doc.y = y + row.h + GAP;
  });

  doc.fillColor(S.ink).strokeColor("#000").lineWidth(1);
  doc.x = pageLeft;
  doc.y += Math.max(2, 4 * m.s);
}

/* Every page: personalised watermark, colour thread, bead borders (the learner's
   document fingerprint), microtext rule and the footer
   "doc no · generated · Page x of y". `pageSec[i]` is the learner drawn on page i. */
function addPageFurniture(doc, { schoolName, title, pageSec }) {
  const range = doc.bufferedPageRange();
  const generated = fmtGenerated();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const sec = pageSec[i] || null;
    const saved = { ...doc.page.margins };
    doc.page.margins.top = 0;
    doc.page.margins.bottom = 0;
    const L = saved.left, W = doc.page.width - saved.left - saved.right, PH = doc.page.height, PW = doc.page.width;
    watermark(doc, `${schoolName || "Doravo Core"} · ${(sec && sec.holder) || ""} · ${(sec && sec.docNo) || "transcript"}`, { font: F.head, size: 8.5, opacity: 0.035 });
    securityThread(doc, 13, 70, PH - 140, `${schoolName || "Doravo Core"} ${(sec && sec.docNo) || ""} genuine`, { font: F.bold });
    beads(doc, 0, 0, PW, 9, { seq: sec && sec.fingerprint });
    beads(doc, 0, PH - 9, PW, 9, { seq: sec && sec.fingerprint });
    const fy = PH - 34;
    microLine(doc, L, L + W, fy - 1, `${schoolName || ""} · ${(sec && sec.docNo) || title || ""} · page ${i - range.start + 1} · genuine`, { font: F.body, size: 2.1, color: S.mid });
    doc.font(F.body).fontSize(6.8).fillColor(S.mid);
    const left = safeText([title, schoolName].filter(Boolean).join("  ·  "));
    doc.text(left, L, fy + 5, { width: W - 220, lineBreak: false, ellipsis: true, height: 9 });
    const pg = `${sec && sec.docNo ? `${sec.docNo}  ·  ` : ""}Generated ${generated}  ·  Page ${i - range.start + 1} of ${range.count}`;
    doc.font(F.bodyMed).fontSize(6.8).fillColor(S.mid);
    doc.text(pg, L + W - doc.widthOfString(pg), fy + 5, { lineBreak: false });
    doc.page.margins.top = saved.top;
    doc.page.margins.bottom = saved.bottom;
  }
  doc.fillColor(S.ink).lineWidth(1);
}

/* Draws ONE student's whole transcript starting at the current page. */
function renderStudentPage(doc, page, ctx, m) {
  drawInstitutionHeader(doc, ctx.institution, { title: ctx.title, subtitle: ctx.subtitle }, ctx.theme, m);
  drawIntroParagraph(doc, page.student, ctx.title, ctx.words);
  drawStudentInfo(doc, page.student, m, ctx.words);
  page.exams.forEach((exam) => drawExamTable(doc, exam, ctx.theme, m, ctx.words, ctx.profile));
  drawCumulativeSummary(doc, page, ctx.theme);
  // Key to the abbreviations used in the tables above.
  doc.x = doc.page.margins.left;
  doc.fontSize(7.5).font(F.bold).fillColor(S.mid)
    .text("Key: CRNM = Course Requirement Not Met; AB = Absent.", doc.page.margins.left, doc.y + 2, { width: doc.page.width - doc.page.margins.left - doc.page.margins.right });
  doc.font(F.body).fillColor(S.ink);
  doc.x = doc.page.margins.left;
  drawSignatureBlock(doc, ctx.signers, ctx.institution, ctx.theme, page.generalRemarks, m);
  doc.fillColor(S.ink);
}

/* Returns a Buffer. `students` is the per-student array shaped by
   transcript.controller.js; `title`/`subtitle` describe the exam
   scope and class/audience scope for the header on every page.
   `officials` is the school's signing officials (see file header).
   Each student gets ONE page: the layout is dry-run on a scratch document
   at decreasing scales until it fits (see SCALES above). */
/* Returns a Promise<Buffer>. `students` is the per-student array shaped by
   transcript.controller.js; `title`/`subtitle` describe the exam scope.
   `officials` is the school's signing officials (see file header).
   `issue(page)` (optional, async) registers one learner's transcript and returns
   { docNo, code, url, fingerprint } or null; `protect` (default on) encrypts the
   file so it prints but cannot be edited.
   Each student gets ONE page: the layout is dry-run on a scratch document
   at decreasing scales until it fits (see SCALES above). */
async function buildTranscriptPdf({ institution, officials, classTeachers, title, subtitle, students, issue = null, protect = true }) {
  institution = institution || {};
  const secs = [];
  for (const page of students) {
    let sec = null;
    if (typeof issue === "function") { try { sec = await issue(page); } catch (err) { console.error("[transcript] registry:", err.message); sec = null; } }
    secs.push(sec ? { ...sec, holder: page.student && page.student.name } : null);
  }
  const theme = HOUSE_THEME;
  const ctx = {
    institution, title, subtitle, theme,
    profile: institution?.profile || null,
    words: documentWords(institution?.profile),
    signers: Array.isArray(officials) ? officials : [],
    classTeachers: Array.isArray(classTeachers) ? classTeachers : [],
  };
  return new Promise((resolve, reject) => {
    try {
      const opts = { layout: "portrait", margins: PAGE_MARGINS, size: "A4", bufferPages: true };
      const doc = new PDFDocument({ ...opts, ...protectOptions(protect), info: { Title: safeText(title || "Academic transcript"), Author: safeText(institution.schoolName || "Doravo Core"), Subject: "Academic transcript" } });
      const chunks = [];
      doc.on("data", (chunk) => chunks.push(chunk));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);
      F = registerFonts(doc);

      // Scratch document used only to measure; its output is discarded.
      const scratch = new PDFDocument(opts);
      scratch.on("data", () => {});
      registerFonts(scratch);
      const fitsOnOnePage = (page, m) => {
        scratch.addPage();
        const before = scratch.bufferedPageRange().count;
        renderStudentPage(scratch, page, ctx, m);
        return scratch.bufferedPageRange().count === before;
      };
      const pickMetrics = (page) => {
        for (const sc of SCALES) {
          const m = metricsFor(sc);
          if (fitsOnOnePage(page, m)) return m;
        }
        return metricsFor(SCALES[SCALES.length - 1]);
      };

      const pageSec = [];
      students.forEach((page, idx) => {
        SEC = secs[idx];
        const m = pickMetrics(page);
        if (idx > 0) doc.addPage();
        const first = doc.bufferedPageRange().count - 1;
        renderStudentPage(doc, page, ctx, m);
        const last = doc.bufferedPageRange().count - 1;
        for (let i = first; i <= last; i++) pageSec[i] = secs[idx];
      });
      scratch.end();

      addPageFurniture(doc, { schoolName: institution.schoolName, title, pageSec });
      SEC = null;
      doc.end();
    } catch (err) {
      SEC = null;
      reject(err);
    }
  });
}

module.exports = { buildTranscriptPdf };
