/* =========================================================================
   DOCUMENT SECURITY FEATURES (report overhaul, update 16)

   Printed documents are protected in layers. One layer can be copied, but
   copying all of them together, and getting the online check to agree, is
   impractical.

   1. Official seal: a round seal with a serrated rosette edge, the school name
      set around the rim, guilloche rings and the crest or logo in the centre.
      It overlaps the signature line, so cutting and pasting a signature breaks it.
   2. Guilloche: fine interlaced wave lines behind the letterhead and key
      figures. Scanners and photocopiers blur them into a flat grey.
   3. Microtext rules: some lines that look solid are really 2 pt text (school
      name, document number, "GENUINE"). On a copy they turn into a smudge.
   4. Personalised watermark: the holder's name and the document number repeat
      faintly across the page, so marks pasted in from another document stand out.
   5. Security thread: a colour-shifting strip with reversed microtext. Its
      gradient does not reproduce on standard copiers.
   6. Bead fingerprint: the border beads follow a colour sequence taken from
      the document's content hash, so every document looks unique. The online
      check page draws the same sequence for side-by-side comparison.
   7. Document number with a check character (e.g. RC-2026-000317-K) and a
      12-character verification code plus QR code (see registry.js).
   8. PDF protection: the file is encrypted with a random owner password that
      is never stored. Printing (high resolution) and text copying are allowed;
      editing, annotating and page assembly are not.
========================================================================= */
const crypto = require("crypto");
const { SAVANNAH, BEAD_COLOURS } = require("./theme");

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // 31 symbols, no 0 O 1 I L

/* Pure. Check character for a document number: a weighted sum over ALPHABET and digits, mod 31. */
function checkChar(base) {
  const s = String(base || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  let sum = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    const v = /[0-9]/.test(ch) ? Number(ch) + 31 : ch.charCodeAt(0) - 55; // digits and letters never collide
    sum += v * (i + 3) * (i % 2 ? 7 : 3);
  }
  return ALPHABET[sum % 31];
}
/* Pure. "RC", 2026, 317 -> "RC-2026-000317-K" */
function documentNumber(prefix, year, seq) {
  const base = `${String(prefix || "DOC").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4) || "DOC"}-${year}-${String(seq).padStart(6, "0")}`;
  return `${base}-${checkChar(base)}`;
}
/* Pure. true when the last character matches the check character of the rest. */
function validDocumentNumber(no) {
  const m = /^([A-Z]{1,4}-\d{4}-\d{6,})-([A-Z2-9])$/.exec(String(no || "").toUpperCase());
  return !!m && checkChar(m[1]) === m[2];
}

/* Pure. 24 bead colour indexes (0..3) taken from a hex hash. */
function fingerprint(hashHex, n = 24) {
  const hex = String(hashHex || "").replace(/[^0-9a-f]/gi, "").padEnd(64, "0");
  const out = [];
  for (let i = 0; i < n; i += 1) out.push((parseInt(hex[Math.floor(i / 2) % 64], 16) >> ((i % 2) * 2)) & 3);
  return out;
}

/* pdfkit options that encrypt the file: printing allowed, editing not. */
function protectOptions(on = true) {
  if (!on || process.env.DOC_PROTECT === "0") return {};
  return {
    pdfVersion: "1.7",
    ownerPassword: crypto.randomBytes(24).toString("base64"), // random and never stored: nobody can lift the restrictions
    permissions: { printing: "highResolution", modifying: false, copying: true, annotating: false, fillingForms: false, contentAccessibility: true, documentAssembly: false },
  };
}

/* ------------------------------------------------------------- drawing */
/* Beadwork strip: diamonds with a small light centre. With `seq` (fingerprint)
   the colours follow the document's own sequence; without it they cycle. */
function beads(doc, x, y, w, h, { seq = null, base = SAVANNAH.ink } = {}) {
  doc.save();
  doc.rect(x, y, w, h).clip();
  doc.rect(x, y, w, h).fillColor(base).fill();
  const u = h * 1.6;
  for (let i = 0, cx = x; cx < x + w + u; i += 1, cx += u) {
    const col = BEAD_COLOURS[seq && seq.length ? seq[i % seq.length] : i % 3];
    doc.moveTo(cx, y + h / 2).lineTo(cx + u / 2, y).lineTo(cx + u, y + h / 2).lineTo(cx + u / 2, y + h).closePath().fillColor(col).fill();
    const d = h * 0.18;
    doc.moveTo(cx + u / 2 - d, y + h / 2).lineTo(cx + u / 2, y + h * 0.32).lineTo(cx + u / 2 + d, y + h / 2).lineTo(cx + u / 2, y + h * 0.68).closePath()
      .fillColor(col === BEAD_COLOURS[3] ? SAVANNAH.green : "#FFFFFF").fill();
  }
  doc.restore();
}

/* Guilloche: interlaced sine-wave families clipped to a rectangle. */
function guilloche(doc, x, y, w, h, { color = SAVANNAH.green, opacity = 0.12, lines = 14, waves = 5, width = 0.3 } = {}) {
  doc.save();
  doc.rect(x, y, w, h).clip();
  doc.lineWidth(width).strokeColor(color).strokeOpacity(opacity);
  const steps = Math.max(60, Math.round(w / 2));
  for (let k = 0; k < lines; k += 1) {
    const y0 = y + (h * (k + 0.5)) / lines;
    const amp = h / lines * 1.7;
    const ph = (k * Math.PI) / 3.7;
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      const px = x + t * w;
      const py = y0 + amp * Math.sin(t * Math.PI * 2 * waves + ph) + amp * 0.45 * Math.sin(t * Math.PI * 2 * waves * 2.3 - ph);
      if (s === 0) doc.moveTo(px, py); else doc.lineTo(px, py);
    }
    doc.stroke();
  }
  doc.restore();
}

/* Rosette: a hypotrochoid (spirograph) flower. */
function rosette(doc, cx, cy, r, { color = SAVANNAH.green, opacity = 0.35, width = 0.3, petals = 18, inner = 0.62 } = {}) {
  doc.save();
  doc.lineWidth(width).strokeColor(color).strokeOpacity(opacity);
  const R = 1, rr = 1 / petals * (petals - 1) / 2.2, d = inner;
  const steps = 1400;
  for (let s = 0; s <= steps; s += 1) {
    const t = (s / steps) * Math.PI * 2 * 11;
    const px = (R - rr) * Math.cos(t) + d * rr * Math.cos(((R - rr) / rr) * t);
    const py = (R - rr) * Math.sin(t) - d * rr * Math.sin(((R - rr) / rr) * t);
    const k = r / (R - rr + d * rr);
    if (s === 0) doc.moveTo(cx + px * k, cy + py * k); else doc.lineTo(cx + px * k, cy + py * k);
  }
  doc.stroke();
  doc.restore();
}

/* Text set around a circle (used by the seal). Clockwise from `startDeg` (0 = top). */
function circleText(doc, text, cx, cy, r, { font, size = 6, color = SAVANNAH.green, startDeg = 0, spanDeg = 360, spacing = 0 } = {}) {
  doc.font(font).fontSize(size);
  const chars = [...String(text)];
  const widths = chars.map((c) => doc.widthOfString(c) + spacing);
  const total = widths.reduce((a, b) => a + b, 0);
  const circumference = (2 * Math.PI * r * spanDeg) / 360;
  const scale = total > circumference ? circumference / total : 1;
  let acc = spanDeg === 360 ? 0 : -(total * scale) / 2;
  chars.forEach((c, i) => {
    const mid = acc + (widths[i] * scale) / 2;
    const deg = startDeg + (mid / (2 * Math.PI * r)) * 360;
    doc.save();
    doc.translate(cx, cy).rotate(deg);
    doc.fillColor(color).text(c, -(widths[i] - spacing) / 2, -r - size * 0.35, { lineBreak: false });
    doc.restore();
    acc += widths[i] * scale;
  });
}

/* Official seal. Overlaps whatever is under it (signature line), slightly transparent. */
function seal(doc, cx, cy, r, { fonts, name = "", line2 = "OFFICIAL SEAL", year = "", initials = "", logo = null, color = SAVANNAH.green, opacity = 0.88, rotate = -8 } = {}) {
  doc.save();
  doc.opacity(opacity);
  doc.translate(cx, cy).rotate(rotate);
  // serrated edge
  const teeth = 72;
  for (let i = 0; i <= teeth * 2; i += 1) {
    const a = (i / (teeth * 2)) * Math.PI * 2;
    const rad = i % 2 ? r : r * 0.94;
    const px = Math.cos(a) * rad, py = Math.sin(a) * rad;
    if (i === 0) doc.moveTo(px, py); else doc.lineTo(px, py);
  }
  doc.closePath().fillColor("#FFFFFF").fillOpacity(0.0).strokeColor(color).lineWidth(0.6).stroke();
  doc.circle(0, 0, r * 0.9).lineWidth(1.1).strokeColor(color).stroke();
  doc.circle(0, 0, r * 0.62).lineWidth(0.6).strokeColor(color).stroke();
  doc.circle(0, 0, r * 0.58).lineWidth(0.3).strokeColor(color).stroke();
  rosette(doc, 0, 0, r * 0.56, { color, opacity: 0.45, width: 0.25, petals: 22, inner: 0.7 });
  doc.restore();

  // rim text is drawn unrotated by the seal transform (it carries its own rotation)
  doc.save();
  doc.opacity(opacity);
  const rimR = r * 0.76;
  const top = String(name || "").toUpperCase();
  circleText(doc, top, cx, cy, rimR, { font: fonts.bold, size: Math.max(4.6, Math.min(6.4, r * 0.15)), color, startDeg: rotate, spanDeg: 220, spacing: 0.35 });
  const bottom = `${String(line2).toUpperCase()}${year ? ` · ${year}` : ""}`;
  // bottom arc reads left-to-right along the lower rim
  doc.font(fonts.bold).fontSize(Math.max(4.2, r * 0.12));
  const bw = doc.widthOfString(bottom) + bottom.length * 0.3;
  const bwDeg = (bw / (2 * Math.PI * rimR)) * 360;
  const span = Math.min(96, bwDeg);
  const squeeze = bwDeg > 96 ? 96 / bwDeg : 1;
  const chars = [...bottom];
  let acc = -span / 2;
  chars.forEach((c) => {
    const cw = doc.widthOfString(c) + 0.3;
    const d = ((cw / (2 * Math.PI * rimR)) * 360) * squeeze;
    const deg = 180 + rotate - (acc + d / 2);
    doc.save();
    doc.translate(cx, cy).rotate(deg + 180);
    doc.fillColor(color).text(c, -(cw - 0.3) / 2, rimR - r * 0.12 * 0.35 - r * 0.12 * 0.7, { lineBreak: false });
    doc.restore();
    acc += d;
  });
  // stars between the arcs
  [rotate + 121, rotate - 121].forEach((deg) => {
    const a = ((deg - 90) * Math.PI) / 180;
    star(doc, cx + Math.cos(a) * rimR, cy + Math.sin(a) * rimR + 1, r * 0.06, color);
  });
  // centre: logo, else initials
  let drawn = false;
  if (logo) {
    try { const s = r * 0.7; doc.image(logo, cx - s / 2, cy - s / 2, { fit: [s, s], align: "center", valign: "center" }); drawn = true; } catch { drawn = false; }
  }
  if (!drawn && initials) {
    doc.font(fonts.head).fontSize(r * 0.36);
    const w = doc.widthOfString(initials);
    doc.fillColor(color).text(initials, cx - w / 2, cy - r * 0.22, { lineBreak: false });
  }
  doc.restore();
}

function star(doc, cx, cy, r, color) {
  doc.save();
  for (let i = 0; i < 10; i += 1) {
    const a = (Math.PI / 5) * i - Math.PI / 2;
    const rad = i % 2 ? r * 0.45 : r;
    const px = cx + Math.cos(a) * rad, py = cy + Math.sin(a) * rad;
    if (i === 0) doc.moveTo(px, py); else doc.lineTo(px, py);
  }
  doc.closePath().fillColor(color).fill();
  doc.restore();
}

/* Microtext rule: looks like a hairline, reads as repeated text under a loupe. */
function microLine(doc, x1, x2, y, text, { font, size = 2.1, color = SAVANNAH.mid, opacity = 1 } = {}) {
  const unit = `${String(text).toUpperCase()} · `;
  doc.save();
  doc.rect(x1, y - 1, x2 - x1, size + 2).clip();
  doc.font(font).fontSize(size).fillColor(color).fillOpacity(opacity);
  const uw = doc.widthOfString(unit) || 1;
  const reps = Math.ceil((x2 - x1) / uw) + 1;
  doc.text(unit.repeat(reps), x1, y, { lineBreak: false });
  doc.restore();
}

/* Personalised diagonal watermark over a region. */
function watermark(doc, text, { x = 0, y = 0, w = doc.page.width, h = doc.page.height, font, size = 9, color = SAVANNAH.green, opacity = 0.045, angle = -32, gap = 46 } = {}) {
  const unit = `${String(text).toUpperCase()}     `;
  doc.save();
  doc.rect(x, y, w, h).clip();
  doc.font(font).fontSize(size).fillColor(color).fillOpacity(opacity);
  const cx = x + w / 2, cy = y + h / 2, diag = Math.sqrt(w * w + h * h);
  doc.translate(cx, cy).rotate(angle);
  const uw = doc.widthOfString(unit) || 1;
  const line = unit.repeat(Math.ceil(diag / uw) + 2);
  for (let k = -Math.ceil(diag / gap / 2), row = 0; k <= Math.ceil(diag / gap / 2); k += 1, row += 1) {
    doc.text(line, -diag / 2 - (row % 2) * uw * 0.5, k * gap, { lineBreak: false });
  }
  doc.restore();
}

/* Colour-shifting vertical security thread with reversed microtext. */
function securityThread(doc, x, y, h, text, { font, w = 5 } = {}) {
  doc.save();
  const g = doc.linearGradient(x, y, x, y + h);
  g.stop(0, SAVANNAH.terra).stop(0.5, SAVANNAH.ochre).stop(1, SAVANNAH.green);
  doc.rect(x, y, w, h).fill(g);
  doc.rect(x, y, w, h).clip();
  doc.translate(x + w / 2 + 1.1, y + h).rotate(-90);
  doc.font(font).fontSize(2.3).fillColor("#FFFFFF");
  const unit = `${String(text).toUpperCase()} · `;
  const uw = doc.widthOfString(unit) || 1;
  doc.text(unit.repeat(Math.ceil(h / uw) + 1), 0, -1.2, { lineBreak: false });
  doc.restore();
}

module.exports = { ALPHABET, checkChar, documentNumber, validDocumentNumber, fingerprint, protectOptions, beads, guilloche, rosette, circleText, seal, star, microLine, watermark, securityThread };
