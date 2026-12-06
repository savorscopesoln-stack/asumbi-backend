/**
 * Class attendance report (A4, pdfkit). Register or day-by-day grid first, then every face photo
 * captured at check-in, with name, admission number, session and time under each one.
 * Photos older than the retention period are already gone; the report says how many.
 */
const PDFDocument = require("pdfkit");
const U = require("./util");
/* Update 19 (report overhaul Phase 4): Savannah house style, security layers, registered (AR-). */
const { SAVANNAH: S, registerFonts } = require("../../utils/docKit/theme");
const { beads, microLine, watermark, securityThread, seal, fingerprint, protectOptions } = require("../../utils/docKit/security");
const { qrVector, initialsOf } = require("../../utils/docKit/draw");

const C = {
  text: S.ink, muted: S.mid, faint: S.muted, rule: S.line, head: S.green,
  brand: S.green, present: S.green, late: "#9A6512", excused: "#2F5D8A", absent: S.terra,
};
const CODE = { present: "P", late: "L", excused: "E", absent: "A", open: "–" };
const LABEL = { present: "Present", late: "Late", excused: "Excused", absent: "Absent", open: "Not yet" };
const TONE = { present: C.present, late: C.late, excused: C.excused, absent: C.absent, open: C.faint };
const METHOD = { qr_face: "QR + face", rfid: "ID card", manual: "By staff" };

// Standard PDF fonts only know Windows-1252; anything else becomes "?".
const WIN1252_EXTRA = "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";
const clean = (s) => String(s === null || s === undefined ? "" : s)
  .replace(/[^\n\x20-\x7E\xA0-\xFF]/g, (ch) => (WIN1252_EXTRA.includes(ch) ? ch : "?"));

/** Column headers are narrow: "Afternoon" -> "Aft.", other long names cut with a dot. */
const PERIOD_ABBR = { afternoon: "Aft.", "evening prep": "Prep", assembly: "Assem.", evening: "Eve." };
function shortPeriod(p) {
  const s = String(p || "").trim();
  if (s.length <= 7) return s;
  return PERIOD_ABBR[s.toLowerCase()] || `${s.slice(0, 5)}.`;
}
async function buildReportPdf(report, { schoolName = "", tenant = "default", photo, security = null, protect = true } = {}) {
  const many = report.sessions.length > 1;
  const landscape = many && report.sessions.length > 8;
  const doc = new PDFDocument({ size: "A4", layout: landscape ? "landscape" : "portrait", margin: 36, bufferPages: true, info: { Title: `Attendance ${report.className} ${report.from}` }, ...protectOptions(protect) });
  const F = registerFonts(doc);
  const FMAP = { Helvetica: F.body, "Helvetica-Bold": F.bold, "Helvetica-Oblique": F.body };
  const font0 = doc.font.bind(doc);
  doc.font = (n, ...r) => font0(FMAP[n] || n, ...r);
  const docNo = (security && security.docNo) || "";
  const seq = fingerprint((security && security.hash) || require("crypto").createHash("sha256").update(JSON.stringify([report.className, report.from, report.to, report.summary])).digest("hex"));
  const under = () => {
    doc.save();
    watermark(doc, clean(`${schoolName} · ${report.className} · ${docNo}`), { font: F.head, size: 8, opacity: 0.035, gap: 44 });
    beads(doc, 0, 0, doc.page.width, 8, { seq });
    beads(doc, 0, doc.page.height - 8, doc.page.width, 8, { seq });
    securityThread(doc, 12, 80, doc.page.height - 160, clean(`${schoolName} ${docNo} genuine`), { font: F.bold, w: 4 });
    doc.restore();
    doc.x = 36; doc.y = 36;
  };
  doc.on("pageAdded", under);
  under();
  const chunks = [];
  doc.on("data", (c) => chunks.push(c));
  const done = new Promise((res) => doc.on("end", () => res(Buffer.concat(chunks))));

  const M = 36;
  const W = doc.page.width - M * 2;
  const bottom = () => doc.page.height - M - 18;
  const fd = (d) => U.fmtDate(d, tenant);
  const ft = (d) => U.fmtTime(d, tenant);
  const range = report.from === report.to ? fd(report.from) : `${fd(report.from)} – ${fd(report.to)}`;

  /* ---------- header ---------- */
  function header(first) {
    const top = M;
    doc.fillColor(C.text).font("Helvetica-Bold").fontSize(first ? 15 : 11).text(clean(schoolName || "Attendance report"), M, top, { width: W * 0.62 });
    doc.font("Helvetica").fontSize(first ? 10 : 8.5).fillColor(C.muted).text(first ? "Class attendance report" : `Attendance report · ${clean(report.className)} · ${range}`, M, doc.y + 2, { width: W * 0.62 });
    if (first) {
      doc.font("Helvetica-Bold").fontSize(11).fillColor(C.text).text(clean(report.className), M + W * 0.62, top, { width: W * 0.38, align: "right" });
      doc.font("Helvetica").fontSize(9).fillColor(C.muted).text(range, M + W * 0.62, doc.y + 2, { width: W * 0.38, align: "right" });
    }
    let y = Math.max(doc.y, top + (first ? 34 : 24)) + 8;
    if (first && security && security.code) {
      // verification strip: QR + document number + code (checked at /verify/doc)
      const q = 44;
      if (security.url) qrVector(doc, security.url, M + W - q, y, q, S.ink);
      doc.font("Helvetica").fontSize(6.5).fillColor(C.muted).text("DOCUMENT NO.", M + W - q - 170, y + 4, { width: 160, align: "right", characterSpacing: 0.6 });
      doc.font("Helvetica-Bold").fontSize(9).fillColor(S.green).text(security.docNo || "", M + W - q - 170, y + 13, { width: 160, align: "right" });
      doc.font("Helvetica").fontSize(6.5).fillColor(C.muted).text("VERIFY CODE · scan or enter it online", M + W - q - 170, y + 25, { width: 160, align: "right", characterSpacing: 0.3 });
      doc.font("Helvetica-Bold").fontSize(9).fillColor(S.green).text(security.code, M + W - q - 170, y + 34, { width: 160, align: "right" });
      y += q + 8;
    }
    doc.moveTo(M, y).lineTo(M + W, y).lineWidth(1).strokeColor(S.green).stroke();
    doc.moveTo(M, y + 2.2).lineTo(M + W, y + 2.2).lineWidth(0.8).strokeColor(S.ochre).stroke();
    microLine(doc, M, M + W, y + 5.5, clean(`${schoolName || "SCHOOL"} ATTENDANCE ${docNo} GENUINE`).toUpperCase(), { font: F.body, size: 2, color: S.green });
    doc.y = y + 16;
  }
  function newPage() {
    doc.addPage();
    header(false);
  }
  function ensure(h) {
    if (doc.y + h > bottom()) newPage();
  }
  function sectionTitle(t, sub) {
    ensure(40);
    doc.font("Helvetica-Bold").fontSize(11).fillColor(C.text).text(clean(t), M, doc.y);
    if (sub) doc.font("Helvetica").fontSize(8.5).fillColor(C.muted).text(clean(sub), M, doc.y + 1, { width: W });
    doc.y += 8;
  }

  header(true);

  /* ---------- summary boxes (1px outline, no accent stripes) ---------- */
  const s = report.summary;
  const boxes = [
    ["Students", String(s.students)],
    ["Sessions", String(s.sessions)],
    ["Attendance", s.rate === null ? "–" : `${s.rate}%`],
    ["Late", String(s.late)],
    ["Absent", String(s.absent)],
    ["Excused", String(s.excused)],
  ];
  const bw = W / boxes.length;
  const by = doc.y;
  boxes.forEach(([k, v], i) => {
    const x = M + i * bw;
    doc.roundedRect(x + (i ? 3 : 0), by, bw - (i ? 3 : 0) - (i < boxes.length - 1 ? 3 : 0), 46, 5).lineWidth(0.8).strokeColor(C.rule).stroke();
    doc.font("Helvetica").fontSize(7.5).fillColor(C.muted).text(k.toUpperCase(), x + 12, by + 9, { width: bw - 20, characterSpacing: 0.4 });
    doc.font("Helvetica-Bold").fontSize(15).fillColor(C.text).text(v, x + 12, by + 21, { width: bw - 20 });
  });
  doc.y = by + 46 + 10;
  doc.font("Helvetica").fontSize(8).fillColor(C.muted).text(
    clean(`Generated ${U.fmtDate(report.generatedAt, tenant)} ${ft(report.generatedAt)} by ${report.generatedBy || "staff"}.` +
      (report.scope === "own" ? " Only registers you opened are included." : "") +
      (s.flagged ? ` ${s.flagged} check-in${s.flagged === 1 ? "" : "s"} flagged for review.` : "")),
    M, doc.y, { width: W });
  doc.y += 12;

  if (!report.sessions.length) {
    doc.font("Helvetica").fontSize(10).fillColor(C.muted).text("No registers were opened for this class in this period.", M, doc.y + 10);
  }

  /* ---------- table helper ---------- */
  function table(cols, rows, { rowH = 17, headH = 20, zebra = true } = {}) {
    const drawHead = () => {
      const y = doc.y;
      doc.rect(M, y, W, headH).fill(C.head);
      let x = M;
      cols.forEach((c) => {
        doc.font("Helvetica-Bold").fontSize(c.headSize || 7.5).fillColor("#FFFFFF")
          .text(clean(c.label), x + 4, y + (c.headSize ? 3 : 6.5), { width: c.w - 8, align: c.align || "left", lineGap: -1 });
        x += c.w;
      });
      doc.y = y + headH;
    };
    drawHead();
    rows.forEach((r, i) => {
      if (doc.y + rowH > bottom()) { newPage(); drawHead(); }
      const y = doc.y;
      if (zebra && i % 2 === 1) doc.rect(M, y, W, rowH).fill("#FAFAFA");
      let x = M;
      cols.forEach((c) => {
        const v = r[c.key];
        const cell = v && typeof v === "object" ? v : { text: v };
        doc.font(cell.bold ? "Helvetica-Bold" : "Helvetica").fontSize(cell.size || 8.5).fillColor(cell.color || C.text)
          .text(clean(cell.text ?? ""), x + 4, y + (rowH - 9) / 2, { width: c.w - 8, align: c.align || "left", lineBreak: false, ellipsis: true });
        x += c.w;
      });
      doc.moveTo(M, y + rowH).lineTo(M + W, y + rowH).lineWidth(0.5).strokeColor(C.rule).stroke();
      doc.y = y + rowH;
    });
    doc.y += 14;
  }

  /* ---------- register / grid ---------- */
  if (report.sessions.length === 1) {
    const ses = report.sessions[0];
    sectionTitle(`Register · ${fd(ses.session_date)} · ${ses.period}${ses.title ? ` · ${ses.title}` : ""}`,
      `Open ${ft(ses.opens_at)} – ${ft(ses.closes_at)}${ses.created_by_name ? ` · opened by ${ses.created_by_name}` : ""}`);
    const cols = [
      { key: "n", label: "#", w: 22 },
      { key: "name", label: "Student", w: W * 0.28 },
      { key: "adm", label: "Adm. no.", w: W * 0.15 },
      { key: "status", label: "Status", w: W * 0.1 },
      { key: "time", label: "Time", w: W * 0.08 },
      { key: "method", label: "How", w: W * 0.12 },
    ];
    cols.push({ key: "note", label: "Notes", w: W - cols.reduce((a, c) => a + c.w, 0) });
    table(cols, report.rows.map((r, i) => {
      const c = r.cells[ses.id] || { status: "absent" };
      return {
        n: { text: String(i + 1), color: C.muted },
        name: { text: r.student.name, bold: true },
        adm: r.student.admissionNo,
        status: { text: LABEL[c.status], color: TONE[c.status], bold: true },
        time: c.time ? ft(c.time) : "",
        method: c.method ? METHOD[c.method] : "",
        note: { text: [c.flag, c.note].filter(Boolean).join(" · "), color: c.flag ? C.late : C.muted, size: 7.5 },
      };
    }));
  } else if (report.sessions.length > 1) {
    sectionTitle("Day-by-day register", "P present · L late · E excused · A absent · – register still open. Rate counts present and late out of present, late and absent.");
    const fixed = 22 + 150 + 78;
    const tail = 4 * 26 + 40;
    const per = Math.max(4, Math.floor((W - fixed - tail) / 26));
    for (let i = 0; i < report.sessions.length; i += per) {
      const part = report.sessions.slice(i, i + per);
      const cw = (W - fixed - tail) / part.length;
      const cols = [
        { key: "n", label: "#", w: 22 },
        { key: "name", label: "Student", w: 150 },
        { key: "adm", label: "Adm. no.", w: 78 },
        ...part.map((ses) => ({ key: `s${ses.id}`, label: `${U.fmtDate(ses.session_date, tenant, { day: "2-digit", month: "short" })}\n${shortPeriod(ses.period)}`, w: cw, align: "center", headSize: 6.5 })),
        { key: "p", label: "P", w: 26, align: "center" },
        { key: "l", label: "L", w: 26, align: "center" },
        { key: "a", label: "A", w: 26, align: "center" },
        { key: "e", label: "E", w: 26, align: "center" },
        { key: "rate", label: "Rate", w: 40, align: "right" },
      ];
      if (report.sessions.length > per) {
        doc.font("Helvetica").fontSize(8).fillColor(C.muted).text(`Sessions ${i + 1}–${Math.min(i + per, report.sessions.length)} of ${report.sessions.length}`, M, doc.y);
        doc.y += 4;
      }
      table(cols, report.rows.map((r, n) => {
        const row = {
          n: { text: String(n + 1), color: C.muted },
          name: { text: r.student.name, bold: true },
          adm: { text: r.student.admissionNo, size: 8 },
          p: String(r.totals.present), l: String(r.totals.late), a: { text: String(r.totals.absent), color: r.totals.absent ? C.absent : C.text }, e: String(r.totals.excused),
          rate: { text: r.totals.rate === null ? "–" : `${r.totals.rate}%`, bold: true },
        };
        part.forEach((ses) => {
          const c = r.cells[ses.id] || { status: "absent" };
          row[`s${ses.id}`] = { text: CODE[c.status] + (c.flag ? "*" : ""), color: TONE[c.status], bold: true };
        });
        return row;
      }), { headH: 24 });
    }
    if (report.summary.flagged) {
      doc.font("Helvetica").fontSize(7.5).fillColor(C.muted).text("* flagged for review (see the photo list).", M, doc.y - 8);
      doc.y += 6;
    }
    sectionTitle("Sessions in this report");
    table([
      { key: "date", label: "Date", w: W * 0.16 },
      { key: "period", label: "Session", w: W * 0.24 },
      { key: "time", label: "Open", w: W * 0.18 },
      { key: "by", label: "Opened by", w: W * 0.24 },
      { key: "att", label: "Attended", w: W * 0.18, align: "right" },
    ], report.sessions.map((ses) => {
      const att = report.rows.filter((r) => ["present", "late"].includes((r.cells[ses.id] || {}).status)).length;
      return {
        date: fd(ses.session_date), period: [ses.period, ses.title].filter(Boolean).join(" · "),
        time: `${ft(ses.opens_at)} – ${ft(ses.closes_at)}`, by: ses.created_by_name || "", att: `${att} of ${report.rows.length}`,
      };
    }), { rowH: 16 });
  }

  /* ---------- face photos ---------- */
  const available = report.photos.filter((p) => p.available);
  const removed = report.photos.length - available.length;
  if (report.photos.length) {
    newPage();
    sectionTitle("Face photos captured at check-in",
      `${available.length} photo${available.length === 1 ? "" : "s"}. Photos are deleted automatically ${report.retentionDays} days after check-in; attendance records are kept.` +
      (removed ? ` ${removed} older photo${removed === 1 ? " has" : "s have"} already been deleted.` : ""));
    const cols = landscape ? 7 : 5;
    const gap = 10;
    const cw = (W - gap * (cols - 1)) / cols;
    const ph = cw * 1.22;
    const cellH = ph + 48;
    let col = 0;
    let rowY = doc.y;
    for (const p of available) {
      if (col === 0 && rowY + cellH > bottom()) { newPage(); rowY = doc.y; }
      const x = M + col * (cw + gap);
      doc.roundedRect(x, rowY, cw, ph, 4).lineWidth(0.8).strokeColor(C.rule).stroke();
      let img = null;
      try { img = photo ? await photo(p.checkinId) : null; } catch { img = null; }
      if (img) {
        try {
          doc.save();
          doc.roundedRect(x + 0.5, rowY + 0.5, cw - 1, ph - 1, 4).clip();
          doc.image(img, x + 0.5, rowY + 0.5, { cover: [cw - 1, ph - 1], align: "center", valign: "center" });
          doc.restore();
        } catch {
          doc.restore();
          doc.font("Helvetica").fontSize(7).fillColor(C.faint).text("Photo unreadable", x, rowY + ph / 2 - 4, { width: cw, align: "center" });
        }
      } else {
        doc.font("Helvetica").fontSize(7).fillColor(C.faint).text("Photo deleted", x, rowY + ph / 2 - 4, { width: cw, align: "center" });
      }
      let ty = rowY + ph + 5;
      doc.font("Helvetica-Bold").fontSize(7.5).fillColor(C.text).text(clean(p.name), x, ty, { width: cw, lineBreak: false, ellipsis: true });
      ty += 10;
      doc.font("Helvetica").fontSize(7).fillColor(C.muted).text(clean(p.admissionNo), x, ty, { width: cw, lineBreak: false, ellipsis: true });
      ty += 9;
      doc.text(clean(`${U.fmtDate(p.date, tenant, { day: "2-digit", month: "short" })} · ${p.period} · ${ft(p.time)}`), x, ty, { width: cw, lineBreak: false, ellipsis: true });
      ty += 9;
      doc.fillColor(p.flag ? C.late : TONE[p.status] || C.muted).text(clean(p.flag ? p.flag : `${LABEL[p.status] || p.status} · ${METHOD[p.method] || p.method}`), x, ty, { width: cw, lineBreak: false, ellipsis: true });
      col++;
      if (col === cols) { col = 0; rowY += cellH + 8; }
    }
    doc.y = rowY + (col ? cellH + 8 : 0);
    if (!available.length) {
      doc.font("Helvetica").fontSize(9).fillColor(C.muted).text("All photos for this period have been deleted. The attendance records above are kept.", M, doc.y);
    }
  }

  /* ---------- seal on the last page, beside a signature line ---------- */
  {
    if (doc.y + 80 > bottom()) newPage();
    const sy = doc.y + 30;
    doc.moveTo(M, sy).lineTo(M + 200, sy).lineWidth(0.7).strokeColor(S.body).stroke();
    doc.font("Helvetica-Bold").fontSize(8).fillColor(C.text).text("Class teacher / register officer", M, sy + 5, { width: 200 });
    seal(doc, M + 250, sy - 4, 30, { fonts: F, name: clean(schoolName || "School"), line2: "Attendance", year: String(new Date().getFullYear()), initials: initialsOf(schoolName || "S") });
    doc.y = sy + 40;
  }

  /* ---------- footer with page numbers ---------- */
  const range2 = doc.bufferedPageRange();
  for (let i = range2.start; i < range2.start + range2.count; i++) {
    doc.switchToPage(i);
    const keep = doc.page.margins.bottom;
    doc.page.margins.bottom = 0; // writing inside the margin must not add a page
    const y = doc.page.height - M + 4;
    microLine(doc, M, M + W, y - 4, clean(`${schoolName || "SCHOOL"} ${docNo} GENUINE`).toUpperCase(), { font: F.body, size: 2, color: S.mid });
    doc.font("Helvetica").fontSize(7).fillColor(C.faint)
      .text(clean(`${schoolName ? `${schoolName} · ` : ""}${report.className} · ${range}`), M, y, { width: W * 0.6, lineBreak: false })
      .text(clean(`${docNo ? `${docNo} · ` : ""}Page ${i + 1} of ${range2.count}`), M + W * 0.6, y, { width: W * 0.4, align: "right", lineBreak: false });
    doc.page.margins.bottom = keep;
  }
  doc.end();
  return done;
}

module.exports = { buildReportPdf };
