/* =========================================================================
   SAVANNAH REPORT CARD AND RESULT SLIP (update 17, report overhaul Phase 2)

   Server-drawn, vector, one A4 page per learner (or two result slips per
   A4 page). Replaces the browser screenshot (html2canvas) and its
   browser-computed "checksum". Every card carries the full security set:
   bead-fingerprint borders, guilloche, microtext rules, personalised
   watermark, the official seal over the head of institution's line, the
   document number with check character, the verification code and a vector
   QR code to /verify/doc/:school/:code.

   buildReportCardsPdf({ institution, cards, layout: "card" | "slip", protect })
     cards[i] = normalised card (see normaliseCard) + security
       ({ docNo, code, url, fingerprint } from the registry, may be null)
   Returns a Promise<Buffer>.
========================================================================= */
const { wholeNum } = require("../scoreRound"); // update 77: nearest whole number
const PDFDocument = require("pdfkit");
const { sortByCode } = require("../subjectOrder");
const { SAVANNAH: S, registerFonts, safeText } = require("./theme");
const { beads, guilloche, microLine, watermark, seal, protectOptions } = require("./security");
const { qrVector, crest, initialsOf } = require("./draw");

const A4W = 595.28, A4H = 841.89;
const str = (v, n = 200) => (v === null || v === undefined ? "" : safeText(String(v)).replace(/\s+/g, " ").trim().slice(0, n));
const num = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const pairs = (list, max, kl = 40, vl = 120) => (Array.isArray(list) ? list : []).slice(0, max)
  .filter((p) => Array.isArray(p) && p.length >= 2 && str(p[1]) !== "")
  .map(([k, v]) => [str(k, kl), str(v, vl)]);

/* Pure. Cleans what the browser sent into a bounded card description (no
   unbounded strings or arrays reach the PDF engine). Server truth (positions,
   learner name/class) is applied by the caller afterwards. */
function normaliseCard(raw = {}) {
  const r = raw || {};
  const learner = r.learner || {};
  const subjects = (Array.isArray(r.subjects) ? r.subjects : []).slice(0, 40).map((s) => ({
    name: str(s && s.name, 80) || "Subject",
    code: str(s && s.code, 16),
    score: num(s && s.score),
    note: str(s && s.note, 24),
    grade: str(s && s.grade, 12),
    points: num(s && s.points),
    remark: str(s && s.remark, 90),
    teacher: str(s && s.teacher, 60),
    optional: !!(s && s.optional),
  }));
  // Update 22: every report card and slip lists subjects by code, smallest first (no code: last, by name).
  const ordered = sortByCode(subjects);
  subjects.splice(0, subjects.length, ...ordered);
  const sum = r.summary || {};
  return {
    title: str(r.title, 60) || "Report Form",
    learner: { name: str(learner.name, 80), admissionNo: str(learner.admissionNo, 30), className: str(learner.className, 60), details: pairs(learner.details, 4, 24, 40) },
    photoUrl: str(r.photoUrl, 300) || null,
    exam: { name: str(r.exam && r.exam.name, 120), year: str(r.exam && r.exam.year, 20) },
    labels: {
      subject: str(r.labels && r.labels.subject, 24) || "Subject",
      grade: str(r.labels && r.labels.grade, 16) || "Grade",
      points: str(r.labels && r.labels.points, 16) || "Points",
      remark: str(r.labels && r.labels.remark, 24) || "Remark",
      classPosition: str(r.labels && r.labels.classPosition, 24) || "Class position",
      overallPosition: str(r.labels && r.labels.overallPosition, 24) || "Overall position",
    },
    maxPoints: Math.max(0, Math.min(12, Math.round(num(r.maxPoints) || 0))),
    subjects,
    summary: {
      mean: num(sum.mean), grade: str(sum.grade, 12), result: str(sum.result, 40),
      totalMarks: num(sum.totalMarks), maxMarks: num(sum.maxMarks), totalPoints: num(sum.totalPoints), maxPoints: num(sum.maxPoints),
      assessed: num(sum.assessed),
    },
    showPositions: r.showPositions !== false,
    insights: pairs(r.insights, 3, 24, 60),
    blocks: (Array.isArray(r.blocks) ? r.blocks : []).slice(0, 4).map((b) => ({ heading: str(b && b.heading, 40), items: pairs(b && b.items, 14, 60, 30) })).filter((b) => b.items.length),
    remarks: (Array.isArray(r.remarks) ? r.remarks : []).slice(0, 4).map((x) => ({ title: str(x && x.title, 50), name: str(x && x.name, 60), text: str(x && x.text, 420) })).filter((x) => x.title || x.text),
    generalRemark: str(r.generalRemark, 420),
    scale: str(r.scale, 300),
    side: pairs(r.side, 5, 24, 40),
  };
}

/* ---------------------------------------------------------------- helpers */
function T(doc, s, x, y, { font, size, color = S.ink, width, align, spacing = 0, lineGap = 0, opacity } = {}) {
  doc.font(font).fontSize(size).fillColor(color);
  if (opacity !== undefined) doc.fillOpacity(opacity);
  const o = { lineBreak: !!width, characterSpacing: spacing, lineGap };
  if (width) { o.width = width; if (align) o.align = align; }
  doc.text(String(s ?? ""), x, y, o);
  if (opacity !== undefined) doc.fillOpacity(1);
}
const tw = (doc, s, font, size, spacing = 0) => { doc.font(font).fontSize(size); return doc.widthOfString(String(s ?? "")) + spacing * Math.max(0, String(s ?? "").length - 1); };
function clip(doc, s, font, size, width) {
  let t = String(s ?? "");
  if (tw(doc, t, font, size) <= width) return t;
  while (t.length > 1 && tw(doc, `${t}…`, font, size) > width) t = t.slice(0, -1);
  return `${t.trimEnd()}…`;
}
const RT = (doc, s, xr, y, o) => T(doc, s, xr - tw(doc, s, o.font, o.size, o.spacing || 0), y, o);
const CT = (doc, s, cx, y, o) => T(doc, s, cx - tw(doc, s, o.font, o.size, o.spacing || 0) / 2, y, o);
const hline = (doc, x1, x2, y, color, w = 0.5) => { doc.save().moveTo(x1, y).lineTo(x2, y).lineWidth(w).strokeColor(color).stroke().restore(); };
const lab = (doc, F, s, x, y, c = S.muted) => T(doc, String(s).toUpperCase(), x, y, { font: F.bold, size: 6.1, color: c, spacing: 0.9 });
const levelColour = (ratio) => (ratio >= 0.75 ? S.green : ratio >= 0.5 ? S.ochre : S.terra);
const levelText = (ratio) => (ratio >= 0.75 ? S.green : ratio >= 0.5 ? S.ochreDark : S.terra);
const ord = (n) => (n == null ? "-" : String(n));

/* How "full" a subject row is: points ladder when the scale has points, else marks out of 100 in 10 steps. */
function ladderOf(s, maxPoints) {
  if (s.score === null) return { steps: maxPoints || 10, on: 0, ratio: 0 };
  if (maxPoints >= 4 && s.points !== null) return { steps: maxPoints, on: Math.max(0, Math.min(maxPoints, Math.round(s.points))), ratio: s.points / maxPoints };
  return { steps: 10, on: Math.max(0, Math.min(10, Math.round(s.score / 10))), ratio: s.score / 100 };
}

function photoBox(doc, diskPath, x, y, size) {
  if (!diskPath) return false;
  try {
    doc.save();
    doc.roundedRect(x, y, size, size, 6).clip();
    doc.image(diskPath, x, y, { cover: [size, size], align: "center", valign: "center" });
    doc.restore();
    doc.roundedRect(x, y, size, size, 6).lineWidth(1.2).strokeColor(S.ochre).stroke();
    return true;
  } catch (err) {
    try { doc.restore(); } catch { /* already restored */ }
    console.error("[reportCard] photo skipped:", err.message);
    return false;
  }
}

/* ---------------------------------------------------------------- full card */
function drawCard(doc, F, inst, card, sec) {
  doc.addPage({ size: "A4", margin: 0 });
  const W = A4W, H = A4H, SW = 172;
  const school = str(inst.schoolName, 90) || "School";
  const docNo = (sec && sec.docNo) || "";
  doc.rect(0, 0, W, H).fillColor("#FFFFFF").fill();
  // security: personalised watermark over the main column only (the sidebar is dark)
  watermark(doc, `${school} · ${docNo || card.learner.name || "report card"}`, { x: SW, y: 0, w: W - SW, h: H, font: F.head, size: 8.5, opacity: 0.04 });
  doc.rect(0, 0, SW, H).fillColor(S.green).fill();
  // sidebar guilloche (tone-on-tone)
  guilloche(doc, 0, 14, SW, H - 28, { color: "#FFFFFF", opacity: 0.05, lines: 10, waves: 3 });
  beads(doc, 0, 0, W, 11, { seq: sec && sec.fingerprint });
  beads(doc, 0, H - 11, W, 11, { seq: sec && sec.fingerprint });

  /* ---- sidebar ---- */
  const sx = 20, sw = SW - 40;
  let y = 30;
  let logo = false;
  if (inst.logoDiskPath) {
    try {
      doc.circle(SW / 2, y + 24, 25).fillColor("#FFFFFF").fill();
      doc.image(inst.logoDiskPath, SW / 2 - 19, y + 5, { fit: [38, 38], align: "center", valign: "center" });
      logo = true;
    } catch { logo = false; }
  }
  if (!logo) crest(doc, SW / 2, y + 24, 44, { fonts: F, initials: initialsOf(school) });
  y += 56;
  doc.font(F.head).fontSize(10);
  const nameLines = doc.heightOfString(school.toUpperCase(), { width: sw, characterSpacing: 0.8 });
  T(doc, school.toUpperCase(), sx, y, { font: F.head, size: 10, color: "#FFFFFF", width: sw, align: "center", spacing: 0.8 });
  y += Math.min(nameLines, 40) + 3;
  if (inst.motto) { T(doc, `“${str(inst.motto, 80)}”`, sx, y, { font: F.body, size: 6.8, color: S.ochre, width: sw, align: "center" }); y = doc.y + 2; }
  y += 6; hline(doc, sx, sx + sw, y, "#3C6B57", 0.6); y += 10;

  lab(doc, F, "Learner", sx, y, S.greenSoft); y += 10;
  const hasPhoto = photoBox(doc, card.photoDiskPath, sx + sw - 46, y, 46);
  const nameW = hasPhoto ? sw - 52 : sw;
  doc.font(F.head).fontSize(13);
  const nh = Math.min(doc.heightOfString(card.learner.name || "-", { width: nameW, lineGap: -1 }), 48);
  doc.save(); doc.rect(sx, y, nameW, 48).clip();
  T(doc, card.learner.name || "-", sx, y, { font: F.head, size: 13, color: "#FFFFFF", width: nameW, lineGap: -1 });
  doc.restore();
  y += Math.max(nh, hasPhoto ? 50 : 0) + 6;
  const facts = [["Admission", card.learner.admissionNo], ["Class", card.learner.className], ...card.learner.details].filter((p) => p[1]);
  facts.slice(0, 5).forEach(([k, v]) => {
    T(doc, k, sx, y, { font: F.body, size: 7, color: S.greenSoft });
    RT(doc, clip(doc, v, F.bold, 7.4, sw - 54), sx + sw, y, { font: F.bold, size: 7.4, color: "#FFFFFF" });
    y += 13;
  });
  y += 4; hline(doc, sx, sx + sw, y, "#3C6B57", 0.6); y += 12;

  // grade medallion
  const g = card.summary.grade || (card.summary.result || "-");
  doc.circle(SW / 2, y + 36, 36).fillColor(S.ochre).fill();
  doc.save().circle(SW / 2, y + 36, 30.5).lineWidth(0.9).strokeColor(S.green).dash(2, { space: 2 }).stroke().undash().restore();
  const gs = g.length > 4 ? 13 : g.length > 2 ? 20 : 27;
  CT(doc, g, SW / 2, y + 36 - gs * 0.62, { font: F.head, size: gs, color: S.green });
  CT(doc, card.summary.mean !== null ? `MEAN ${card.summary.mean}%` : "MEAN -", SW / 2, y + 52, { font: F.bold, size: 6.2, color: S.green, spacing: 0.8 });
  y += 82;
  if (card.summary.result && card.summary.result !== g) { CT(doc, clip(doc, card.summary.result.toUpperCase(), F.bold, 7, sw), SW / 2, y, { font: F.bold, size: 7, color: "#FFFFFF", spacing: 0.8 }); y += 13; }

  // tiles
  const tiles = [];
  const p = card.positions || {};
  if (card.showPositions && p.classPosition) tiles.push([card.labels.classPosition, ord(p.classPosition), p.classRankedCount ? `/ ${p.classRankedCount}` : ""]);
  if (card.showPositions && p.overallPosition) tiles.push([card.labels.overallPosition, ord(p.overallPosition), p.overallRankedCount ? `/ ${p.overallRankedCount}` : ""]);
  if (card.summary.totalPoints !== null && card.summary.maxPoints) tiles.push([`Total ${card.labels.points.toLowerCase()}`, String(card.summary.totalPoints), `/ ${card.summary.maxPoints}`]);
  if (card.summary.totalMarks !== null) tiles.push(["Total marks", String(wholeNum(card.summary.totalMarks)), card.summary.maxMarks ? `/ ${card.summary.maxMarks}` : ""]);
  if (!tiles.length && card.summary.assessed !== null) tiles.push(["Assessed", String(card.summary.assessed), ""]);
  tiles.slice(0, 4).forEach(([k, v, o], i) => {
    const bw = sw / 2 - 3, bx = sx + (i % 2) * (bw + 6), by = y + Math.floor(i / 2) * 46;
    doc.roundedRect(bx, by, bw, 40, 4).fillColor(S.green2).fill();
    T(doc, clip(doc, k, F.body, 6, bw - 12), bx + 7, by + 6, { font: F.body, size: 6, color: S.greenSoft });
    const vs = v.length > 4 ? 11 : 15;
    T(doc, v, bx + 7, by + 16, { font: F.head, size: vs, color: "#FFFFFF" });
    if (o) T(doc, clip(doc, o, F.body, 6.2, bw - 16 - tw(doc, v, F.head, vs)), bx + 9 + tw(doc, v, F.head, vs), by + 16 + vs * 0.55, { font: F.body, size: 6.2, color: S.greenSoft });
  });
  y += Math.ceil(Math.min(tiles.length, 4) / 2) * 46 + 6;

  // side facts (attendance, fees, dates) sent by the browser, shown only when present
  const footTop = H - 150;
  card.side.forEach(([k, v]) => {
    if (y > footTop - 14) return;
    T(doc, k, sx, y, { font: F.body, size: 6.8, color: S.greenSoft });
    RT(doc, clip(doc, v, F.bold, 7.2, sw - 60), sx + sw, y, { font: F.bold, size: 7.2, color: "#FFFFFF" });
    y += 13;
  });

  // sidebar foot: QR + code
  let fy = H - 128;
  hline(doc, sx, sx + sw, fy - 8, "#3C6B57", 0.6);
  if (sec && sec.url) {
    doc.roundedRect(sx, fy, 58, 58, 4).fillColor("#FFFFFF").fill();
    qrVector(doc, sec.url, sx + 4, fy + 4, 50, S.green);
    T(doc, "SCAN TO VERIFY", sx + 64, fy + 3, { font: F.bold, size: 6.3, color: "#FFFFFF", spacing: 0.6 });
    T(doc, sec.code, sx + 64, fy + 15, { font: F.headMed, size: 7.6, color: S.ochre });
    T(doc, docNo, sx + 64, fy + 28, { font: F.headMed, size: 6.4, color: S.greenSoft });
    T(doc, "Compare the bead border with the online check.", sx + 64, fy + 39, { font: F.body, size: 5.2, color: S.greenSoft, width: sw - 64 });
  } else {
    T(doc, "Official document", sx, fy + 4, { font: F.bold, size: 7, color: "#FFFFFF" });
  }
  fy += 66;
  microLine(doc, sx, sx + sw, fy, `${school} · ${docNo || "official"} · genuine`, { font: F.body, size: 2, color: S.greenSoft });

  /* ---- main column ---- */
  const L = SW + 24, R = W - 26, MW = R - L;
  guilloche(doc, L - 6, 22, MW + 12, 56, { color: S.green, opacity: 0.07, lines: 10, waves: 5 });
  y = 32;
  T(doc, card.title, L, y, { font: F.head, size: 22, color: S.ink });
  T(doc, clip(doc, [card.exam.name, card.exam.year].filter(Boolean).join("  ·  ") || "-", F.bodyMed, 8.6, MW - 120), L, y + 28, { font: F.bodyMed, size: 8.6, color: S.terra });
  if (docNo) RT(doc, docNo, R, y + 6, { font: F.headMed, size: 7, color: S.mid });
  RT(doc, "Generated " + new Date().toLocaleDateString("en-GB", { timeZone: "Africa/Nairobi", day: "2-digit", month: "short", year: "numeric" }), R, y + 17, { font: F.body, size: 6.4, color: S.muted });
  y += 46;
  doc.rect(L, y, MW, 1.2).fill(S.green);
  microLine(doc, L, R, y + 2.6, `${school} · ${docNo || "report card"} · genuine`, { font: F.body, size: 2, color: S.green });
  y += 12;

  // insight chips
  if (card.insights.length) {
    const n = card.insights.length, gap = 7, iw = (MW - gap * (n - 1)) / n, cols = [S.green, S.terra, S.ochre];
    card.insights.forEach(([k, v], i) => {
      const x = L + i * (iw + gap);
      doc.roundedRect(x, y, iw, 34, 5).fillColor(S.cream).fill();
      doc.circle(x + 11, y + 10.5, 2.8).fillColor(cols[i % 3]).fill();
      T(doc, clip(doc, k, F.body, 6.6, iw - 24), x + 18, y + 7, { font: F.body, size: 6.6, color: S.mid });
      T(doc, clip(doc, v, F.head, 8.6, iw - 16), x + 9, y + 18, { font: F.head, size: 8.6, color: S.ink });
    });
    y += 44;
  }

  // what must fit below the table
  const remarkH = card.remarks.length * 46;
  const blockRows = card.blocks.reduce((a, b) => a + Math.ceil(b.items.length / 2), 0);
  const blocksH = card.blocks.length ? card.blocks.length * 16 + blockRows * 10.5 + 6 : 0;
  const tail = 24 + (card.generalRemark ? 30 : 0) + blocksH + remarkH + (card.scale ? 16 : 0) + 40;
  const avail = H - 40 - tail - y - 14;
  const n = Math.max(1, card.subjects.length);
  const rh = Math.max(15, Math.min(32, avail / n));
  const compact = rh < 24;

  // subject table
  const maxP = card.maxPoints;
  const steps = maxP >= 4 ? maxP : 10;
  const segW = Math.min(8.5, 104 / steps), segGap = Math.min(1.8, segW * 0.22);
  // Update 22: a CODE column before the subject whenever the card has codes (shown in compact mode too).
  const hasCodes = card.subjects.some((s) => s.code);
  const cw = hasCodes ? 26 : 0;
  const cx = { code: L + 4, sub: L + 4 + cw, mk: L + 150, lad: L + 160, gr: R - 34 };
  if (hasCodes) lab(doc, F, "CODE", cx.code, y);
  lab(doc, F, card.labels.subject, cx.sub, y);
  RT(doc, "MARK", cx.mk, y, { font: F.bold, size: 6.1, color: S.muted, spacing: 0.9 });
  lab(doc, F, maxP >= 4 ? `${card.labels.points} ladder · ${card.labels.remark}` : `Out of 100 · ${card.labels.remark}`, cx.lad, y);
  lab(doc, F, card.labels.grade.slice(0, 6), cx.gr, y);
  y += 10; hline(doc, L, R, y, S.ink, 1);
  card.subjects.forEach((s, i) => {
    if (i % 2 === 0) doc.rect(L, y, MW, rh).fillColor(S.cream).fill();
    const top = y + (compact ? 3 : 6);
    if (hasCodes && s.code) T(doc, clip(doc, s.code, F.head, compact ? 7.2 : 7.8, cw - 3), cx.code, top + 0.3, { font: F.head, size: compact ? 7.2 : 7.8, color: S.mid });
    T(doc, clip(doc, s.name, F.bold, compact ? 7.4 : 8, cx.mk - 24 - cx.sub), cx.sub, top, { font: F.bold, size: compact ? 7.4 : 8, color: S.ink });
    const sub2 = [s.teacher, s.optional ? "optional" : ""].filter(Boolean).join(" · ");
    if (!compact && sub2) T(doc, clip(doc, sub2, F.body, 6.1, cx.mk - 24 - cx.sub), cx.sub, top + 11, { font: F.body, size: 6.1, color: S.muted });
    const shown = s.score !== null ? String(wholeNum(s.score)) : (s.note || "-");
    RT(doc, shown, cx.mk, top + (compact ? 0 : 2), { font: F.head, size: s.score !== null ? (compact ? 10 : 12) : 7.4, color: s.score !== null ? S.ink : S.terra });
    const ld = ladderOf(s, maxP);
    for (let k = 0; k < ld.steps; k += 1) {
      doc.roundedRect(cx.lad + k * segW, top + 1, segW - segGap, compact ? 6.5 : 8, 1.4).fillColor(k < ld.on ? levelColour(ld.ratio) : S.sand).fill();
    }
    const remark = [s.remark, compact && s.teacher ? s.teacher : ""].filter(Boolean).join(" · ");
    if (remark) {
      const rx = compact ? cx.lad + steps * segW + 6 : cx.lad;
      const ry = compact ? top - 0.5 : top + 12;
      T(doc, clip(doc, remark, F.body, 6.5, cx.gr - rx - 6), rx, ry, { font: F.body, size: 6.5, color: S.mid });
    }
    T(doc, s.grade || (s.score === null ? "" : "-"), cx.gr, top + (compact ? 0 : 2), { font: F.head, size: compact ? 8.6 : 10, color: s.score !== null ? levelText(ld.ratio) : S.muted });
    y += rh;
  });
  hline(doc, L, R, y, S.ink, 1); y += 6;
  const totals = [
    card.summary.totalMarks !== null ? `Total ${wholeNum(card.summary.totalMarks)}${card.summary.maxMarks ? ` / ${card.summary.maxMarks}` : ""}` : null,
    card.summary.totalPoints !== null && card.summary.maxPoints ? `${card.summary.totalPoints} / ${card.summary.maxPoints} ${card.labels.points.toLowerCase()}` : null,
    card.summary.mean !== null ? `mean ${card.summary.mean}%${card.summary.grade ? `  ${card.summary.grade}` : ""}` : null,
    card.summary.result || null,
  ].filter(Boolean).join("   ·   ");
  T(doc, clip(doc, totals, F.bold, 7.4, MW - 8), L + 4, y, { font: F.bold, size: 7.4, color: S.ink });
  y += 16;

  if (card.generalRemark) {
    lab(doc, F, "Summary", L, y, S.terra);
    doc.save(); doc.rect(L, y + 8, MW, 22).clip();
    T(doc, card.generalRemark, L, y + 9, { font: F.body, size: 7.2, color: S.body, width: MW, lineGap: 0.5 });
    doc.restore();
    y += 32;
  }

  // competencies / values (CBE) or other rated blocks, two columns
  card.blocks.forEach((b) => {
    lab(doc, F, b.heading || "Ratings", L, y, S.terra); y += 10;
    const colW = (MW - 12) / 2;
    b.items.forEach(([k, v], i) => {
      const x = L + (i % 2) * (colW + 12), yy = y + Math.floor(i / 2) * 10.5;
      T(doc, clip(doc, k, F.body, 6.8, colW - 44), x, yy, { font: F.body, size: 6.8, color: S.body });
      RT(doc, clip(doc, v, F.bold, 6.8, 40), x + colW, yy, { font: F.bold, size: 6.8, color: S.green });
    });
    y += Math.ceil(b.items.length / 2) * 10.5 + 6;
  });

  // remarks with signature lines; the seal sits on the last (head of institution) line
  let last = null;
  const signLine = (m, yy) => {
    hline(doc, R - 112, R, yy + 30, S.muted, 0.6);
    T(doc, clip(doc, m.name || "Signature / date", F.body, 6.3, 112), R - 112, yy + 33, { font: F.body, size: 6.3, color: S.mid });
  };
  card.remarks.forEach((m, i) => {
    if (y > H - 80) return;
    const textW = i === card.remarks.length - 1 ? MW - 186 : MW - 130; // the last one leaves room for the seal
    lab(doc, F, m.title || "Remarks", L, y, S.terra);
    doc.save(); doc.rect(L, y + 8, textW, 28).clip();
    T(doc, m.text || " ", L, y + 9, { font: F.body, size: 7.4, color: S.ink, width: textW, lineGap: 0.8 });
    doc.restore();
    signLine(m, y);
    last = { m, y };
    y += 46;
  });
  // the seal is stamped beside the last (head of institution) signature, touching the start of its line
  if (last) seal(doc, R - 140, last.y + 24, 27, { fonts: F, name: school, line2: "Official seal", year: String(new Date().getFullYear()), initials: initialsOf(school), logo: inst.logoDiskPath || null });
  else seal(doc, R - 50, Math.min(y + 40, H - 70), 30, { fonts: F, name: school, line2: "Official seal", year: String(new Date().getFullYear()), initials: initialsOf(school), logo: inst.logoDiskPath || null });

  if (card.scale) T(doc, clip(doc, card.scale, F.body, 6, MW), L, H - 44, { font: F.body, size: 6, color: S.mid });
  microLine(doc, L, R, H - 33, `${school} · ${docNo || "report card"} · ${card.learner.name || ""} · genuine`, { font: F.body, size: 2, color: S.mid });
  const foot = [inst.address, inst.phone && `Tel ${inst.phone}`, inst.email].filter(Boolean).map((x) => str(x, 80)).join("  ·  ");
  T(doc, clip(doc, foot || school, F.body, 6, MW - 90), L, H - 27, { font: F.body, size: 6, color: S.muted });
  RT(doc, docNo ? `${docNo}  ·  Page 1 of 1` : "Page 1 of 1", R, H - 27, { font: F.bodyMed, size: 6, color: S.muted });
}

/* ---------------------------------------------------------------- result slip (2 per A4) */
function drawSlip(doc, F, inst, card, sec, top) {
  const W = A4W, HH = A4H / 2, L = 30, R = W - 30, MW = R - L;
  const school = str(inst.schoolName, 90) || "School";
  const docNo = (sec && sec.docNo) || "";
  watermark(doc, `${school} · ${docNo || card.learner.name || "result slip"}`, { x: 0, y: top, w: W, h: HH, font: F.head, size: 8, opacity: 0.04 });
  beads(doc, 0, top + 6, W, 8, { seq: sec && sec.fingerprint });
  let y = top + 24;
  guilloche(doc, L, y - 4, MW, 44, { color: S.green, opacity: 0.07, lines: 9, waves: 5 });
  let logo = false;
  if (inst.logoDiskPath) { try { doc.image(inst.logoDiskPath, L, y, { fit: [34, 34] }); logo = true; } catch { logo = false; } }
  if (!logo) crest(doc, L + 15, y + 17, 32, { fonts: F, initials: initialsOf(school) });
  T(doc, clip(doc, school.toUpperCase(), F.head, 11, MW - 170), L + 42, y + 2, { font: F.head, size: 11, color: S.ink, spacing: 0.6 });
  T(doc, clip(doc, `Result Slip  ·  ${[card.exam.name, card.exam.year].filter(Boolean).join("  ·  ")}`, F.bodyMed, 8, MW - 170), L + 42, y + 18, { font: F.bodyMed, size: 8, color: S.terra });
  if (sec && sec.url) {
    qrVector(doc, sec.url, R - 46, y - 4, 46, S.green);
    RT(doc, "SCAN TO VERIFY", R - 52, y + 2, { font: F.bold, size: 5.8, color: S.green, spacing: 0.5 });
    RT(doc, sec.code, R - 52, y + 12, { font: F.headMed, size: 7, color: S.terra });
    RT(doc, docNo, R - 52, y + 23, { font: F.headMed, size: 6, color: S.mid });
  }
  y += 48;
  doc.rect(L, y, MW, 1.1).fill(S.green);
  microLine(doc, L, R, y + 2.4, `${school} · ${docNo || "result slip"} · genuine`, { font: F.body, size: 2, color: S.green });
  y += 10;
  // learner strip
  doc.roundedRect(L, y, MW, 30, 4).fillColor(S.green).fill();
  T(doc, clip(doc, card.learner.name || "-", F.head, 11, 200), L + 10, y + 9, { font: F.head, size: 11, color: "#FFFFFF" });
  const facts = [card.learner.admissionNo && `Adm ${card.learner.admissionNo}`, card.learner.className].filter(Boolean).join("   ·   ");
  T(doc, clip(doc, facts, F.body, 7.4, 150), L + 220, y + 11, { font: F.body, size: 7.4, color: S.greenSoft });
  const g = card.summary.grade || card.summary.result || "-";
  doc.circle(R - 22, y + 15, 19).fillColor(S.ochre).fill();
  CT(doc, g, R - 22, y + 15 - (g.length > 2 ? 6 : 8), { font: F.head, size: g.length > 2 ? 10 : 13, color: S.green });
  const pos = card.positions || {};
  const kp = [card.summary.mean !== null ? `Mean ${card.summary.mean}%` : null, card.showPositions && pos.classPosition ? `${card.labels.classPosition} ${pos.classPosition}${pos.classRankedCount ? `/${pos.classRankedCount}` : ""}` : null].filter(Boolean).join("   ·   ");
  RT(doc, clip(doc, kp, F.bold, 7.4, 150), R - 48, y + 11, { font: F.bold, size: 7.4, color: "#FFFFFF" });
  y += 38;
  // subjects in two columns
  const half = Math.ceil(card.subjects.length / 2);
  const rows = Math.max(1, half);
  const remarkH = card.remarks.length ? 44 : 0;
  const rh = Math.max(11, Math.min(24, (top + HH - 74 - remarkH - y) / rows));
  const colW = (MW - 14) / 2;
  [card.subjects.slice(0, half), card.subjects.slice(half)].forEach((col, ci) => {
    const x = L + ci * (colW + 14);
    let yy = y;
    col.forEach((s, i) => {
      if (i % 2 === 0) doc.rect(x, yy, colW, rh).fillColor(S.cream).fill();
      const ty = yy + (rh - 8) / 2;
      const scw = card.subjects.some((q) => q.code) ? 24 : 0; // update 22: code before the name
      if (scw && s.code) T(doc, clip(doc, s.code, F.head, 7, scw - 3), x + 5, ty, { font: F.head, size: 7, color: S.mid });
      T(doc, clip(doc, s.name, F.body, 7.4, colW - 92 - scw), x + 5 + scw, ty, { font: F.body, size: 7.4, color: S.ink });
      const shown = s.score !== null ? String(wholeNum(s.score)) : (s.note || "-");
      RT(doc, shown, x + colW - 40, ty - 0.5, { font: F.head, size: 8.4, color: s.score !== null ? S.ink : S.terra });
      const ld = ladderOf(s, card.maxPoints);
      T(doc, s.grade || "", x + colW - 30, ty - 0.5, { font: F.head, size: 8.4, color: s.score !== null ? levelText(ld.ratio) : S.muted });
      yy += rh;
    });
  });
  y += rows * rh + 6;
  const totals = [card.summary.totalMarks !== null ? `Total ${wholeNum(card.summary.totalMarks)}${card.summary.maxMarks ? ` / ${card.summary.maxMarks}` : ""}` : null, card.summary.totalPoints !== null && card.summary.maxPoints ? `${card.summary.totalPoints} / ${card.summary.maxPoints} ${card.labels.points.toLowerCase()}` : null, card.summary.result || null].filter(Boolean).join("   ·   ");
  T(doc, clip(doc, totals, F.bold, 7.2, MW - 120), L, y, { font: F.bold, size: 7.2, color: S.ink });
  y += 14;
  if (card.generalRemark) {
    doc.save(); doc.rect(L, y, MW - 140, 20).clip();
    T(doc, card.generalRemark, L, y, { font: F.body, size: 6.8, color: S.mid, width: MW - 140, lineGap: 0.3 });
    doc.restore();
    y += 22;
  }
  // one remark (class teacher) with its signature line; the seal is stamped over that line
  const m = card.remarks[0];
  let sealY = Math.min(y + 4, top + HH - 50);
  if (m && y + 40 < top + HH - 34) {
    lab(doc, F, m.title || "Remarks", L, y, S.terra);
    doc.save(); doc.rect(L, y + 8, MW - 176, 20).clip();
    T(doc, m.text || " ", L, y + 9, { font: F.body, size: 7, color: S.ink, width: MW - 176, lineGap: 0.4 });
    doc.restore();
    sealY = y + 24;
  }
  seal(doc, m && sealY === y + 24 ? R - 138 : R - 50, sealY, 22, { fonts: F, name: school, line2: "Official seal", year: String(new Date().getFullYear()), initials: initialsOf(school), logo: inst.logoDiskPath || null });
  if (m && sealY === y + 24) {
    hline(doc, R - 112, R, y + 26, S.muted, 0.6);
    T(doc, clip(doc, m.name || "Signature / date", F.body, 6.2, 112), R - 112, y + 29, { font: F.body, size: 6.2, color: S.mid });
  }
  microLine(doc, L, R, top + HH - 30, `${school} · ${docNo || "result slip"} · ${card.learner.name || ""} · genuine`, { font: F.body, size: 2, color: S.mid });
  T(doc, clip(doc, `${school}  ·  generated ${new Date().toLocaleDateString("en-GB", { timeZone: "Africa/Nairobi", day: "2-digit", month: "short", year: "numeric" })}`, F.body, 6, MW - 120), L, top + HH - 24, { font: F.body, size: 6, color: S.muted });
  if (docNo) RT(doc, docNo, R, top + HH - 24, { font: F.bodyMed, size: 6, color: S.muted });
}

function buildReportCardsPdf({ institution, cards, layout = "card", protect = true }) {
  const inst = institution || {};
  const list = Array.isArray(cards) ? cards : [];
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      autoFirstPage: false,
      size: "A4",
      margin: 0,
      info: { Title: list.length === 1 ? `${list[0].title || "Report Form"} — ${list[0].learner.name || ""}` : `${layout === "slip" ? "Result slips" : "Report forms"} (${list.length})`, Author: inst.schoolName || "", Creator: "Doravo Core", Subject: list.length === 1 && list[0].security ? `Document ${list[0].security.docNo}` : "Official documents" },
      ...protectOptions(protect),
    });
    const F = registerFonts(doc);
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    try {
      if (!list.length) { doc.addPage({ size: "A4", margin: 0 }); T(doc, "No report forms to print.", 40, 60, { font: F.body, size: 11 }); }
      if (layout === "slip") {
        list.forEach((c, i) => {
          if (i % 2 === 0) doc.addPage({ size: "A4", margin: 0 });
          const top = i % 2 === 0 ? 0 : A4H / 2;
          drawSlip(doc, F, inst, c, c.security || null, top);
          if (i % 2 === 0) { doc.save().moveTo(18, A4H / 2).lineTo(A4W - 18, A4H / 2).lineWidth(0.5).dash(3, { space: 3 }).strokeColor(S.muted).stroke().undash().restore(); T(doc, "cut here", A4W - 52, A4H / 2 - 9, { font: F.body, size: 5.5, color: S.muted }); }
        });
      } else {
        list.forEach((c) => drawCard(doc, F, inst, c, c.security || null));
      }
      doc.end();
    } catch (err) { reject(err); }
  });
}

module.exports = { normaliseCard, buildReportCardsPdf, ladderOf };
