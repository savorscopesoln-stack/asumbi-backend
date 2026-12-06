/* Shared pdfkit drawing helpers for the Savannah house style (update 16). */
const QRCode = require("qrcode");
const { SAVANNAH } = require("./theme");

/* Vector QR code (sharp at any zoom, no image decoding). Returns the drawn size. */
function qrVector(doc, text, x, y, size, color = SAVANNAH.ink) {
  if (!text) return 0;
  let qr;
  try { qr = QRCode.create(String(text), { errorCorrectionLevel: "M" }); } catch { return 0; }
  const n = qr.modules.size, cell = size / n, data = qr.modules.data;
  doc.save().fillColor(color);
  for (let r = 0; r < n; r += 1) {
    let run = -1;
    for (let c = 0; c <= n; c += 1) {
      const on = c < n && data[r * n + c];
      if (on && run < 0) run = c;
      if (!on && run >= 0) { doc.rect(x + run * cell, y + r * cell, (c - run) * cell + 0.05, cell + 0.05); run = -1; }
    }
  }
  doc.fill();
  doc.restore();
  return size;
}

/* "Kisumu Hills Secondary School" -> "KH" */
function initialsOf(name) {
  const stop = new Set(["of", "the", "and", "&", "school", "secondary", "primary", "high", "academy", "college", "institute", "university", "girls", "boys", "mixed", "national", "county"]);
  const words = String(name || "").split(/\s+/).filter((w) => w && !stop.has(w.toLowerCase()));
  const pick = (words.length ? words : String(name || "D").split(/\s+/)).slice(0, 2).map((w) => w.charAt(0).toUpperCase()).join("");
  return pick || "D";
}

/* Vector shield with initials, used when a school has not uploaded a logo. */
function crest(doc, cx, cy, size, { fonts, initials = "D", fill = SAVANNAH.ochre, ink = SAVANNAH.green, accent = "#FFFFFF" } = {}) {
  const w = size * 0.84, h = size, x = cx - w / 2, y = cy - h / 2;
  doc.save();
  doc.moveTo(x, y).lineTo(x + w, y).lineTo(x + w, y + h * 0.55)
    .bezierCurveTo(x + w, y + h * 0.82, cx + w * 0.12, y + h * 0.94, cx, y + h)
    .bezierCurveTo(cx - w * 0.12, y + h * 0.94, x, y + h * 0.82, x, y + h * 0.55).closePath().fillColor(fill).fill();
  doc.moveTo(x + w * 0.2, y + h * 0.68).lineTo(cx, y + h * 0.78).lineTo(x + w * 0.8, y + h * 0.68).lineWidth(Math.max(0.8, size * 0.03)).strokeColor(accent).stroke();
  doc.font(fonts.head).fontSize(size * 0.3).fillColor(ink);
  const tw = doc.widthOfString(initials);
  doc.text(initials, cx - tw / 2, y + h * 0.24, { lineBreak: false });
  doc.restore();
}

module.exports = { qrVector, initialsOf, crest };
