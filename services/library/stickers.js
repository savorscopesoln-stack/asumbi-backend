/* =========================================================================
   LIBRARY STICKERS (update 93) — an A4 sheet of 24 stickers (3 x 8, 70 x 37 mm: the common A4 label sheet).
   Each sticker: QR code of the accession number (LIB-00123), the number in large print, the title, the shelf
   and the school name. The Library page scans the QR (or the number is typed).
========================================================================= */
const PDFDocument = require("pdfkit");
const QRCode = require("qrcode");

const MM = 72 / 25.4;
const PAGE = { w: 210 * MM, h: 297 * MM };
const COLS = 3;
const ROWS = 8;
const LABEL = { w: 70 * MM, h: 37 * MM };
const MARGIN_TOP = (PAGE.h - ROWS * LABEL.h) / 2;

/* Pure: where sticker i (0-based) of a page sits. */
function slot(i) {
  const k = i % (COLS * ROWS);
  return { page: Math.floor(i / (COLS * ROWS)), x: (k % COLS) * LABEL.w, y: MARGIN_TOP + Math.floor(k / COLS) * LABEL.h };
}

/* stickers: [{ accession_no, title, shelf }]; skip = empty stickers to leave at the start (a half-used sheet). */
async function buildStickerPdf(stickers, { school = "", skip = 0 } = {}) {
  const list = Array.isArray(stickers) ? stickers.slice(0, 600) : [];
  const pre = Math.min(Math.max(Number.parseInt(skip, 10) || 0, 0), COLS * ROWS - 1);
  const qrs = await Promise.all(list.map((s) => QRCode.toBuffer(String(s.accession_no), { errorCorrectionLevel: "M", margin: 0, width: 220 })));
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 0, info: { Title: "Library stickers", Author: "Doravo" } });
    const parts = [];
    doc.on("data", (d) => parts.push(d));
    doc.on("end", () => resolve(Buffer.concat(parts)));
    doc.on("error", reject);
    let page = 0;
    list.forEach((s, n) => {
      const pos = slot(n + pre);
      if (pos.page > page) { doc.addPage({ size: "A4", margin: 0 }); page = pos.page; }
      const pad = 3 * MM;
      const q = LABEL.h - 2 * pad;
      doc.image(qrs[n], pos.x + pad, pos.y + pad, { width: q, height: q });
      const tx = pos.x + pad + q + 2.5 * MM;
      const tw = LABEL.w - (tx - pos.x) - pad;
      doc.font("Helvetica-Bold").fontSize(13).fillColor("#000").text(String(s.accession_no), tx, pos.y + pad, { width: tw, lineBreak: false });
      doc.font("Helvetica").fontSize(7.5).text(String(s.title || "").slice(0, 90), tx, pos.y + pad + 16, { width: tw, height: 28, ellipsis: true });
      if (s.shelf) doc.fontSize(7).fillColor("#333").text(`Shelf ${String(s.shelf).slice(0, 20)}`, tx, pos.y + LABEL.h - pad - 18, { width: tw, lineBreak: false });
      doc.fontSize(6.5).fillColor("#555").text(String(school || "School library").slice(0, 40), tx, pos.y + LABEL.h - pad - 9, { width: tw, lineBreak: false, ellipsis: true });
    });
    if (!list.length) doc.font("Helvetica").fontSize(12).text("No copies picked.", 40, 60);
    doc.end();
  });
}

module.exports = { COLS, ROWS, slot, buildStickerPdf };
