/* =========================================================================
   LETTERHEAD (Word .docx) — built from the saved invoice & receipt details
   ─────────────────────────────────────────────────────────────────────
   buildLetterheadDocx(issuer) -> Promise<Buffer>

   Uses the same issuer profile as the invoice / receipt PDFs
   (getIssuerProfile(): saved dashboard details > env > defaults), so the
   logo, name, tagline, address, KRA PIN, bank, M-Pesa, brand colour and
   signatory always match the documents Finance sends.

   Layout (A4, 20 mm side margins):
     Header  — logo (or a monogram tile in the brand colour), company name,
               tagline, contact block on the right, 1pt rule underneath.
     Footer  — legal line (name · Reg. No. · KRA PIN · VAT · website),
               payment line (bank · A/C · Paybill / Till), page number.
     Body    — sample letter: reference + date, recipient, salutation,
               subject, three paragraphs, sign-off with the signatory.
               Every spot to edit is in [brackets].

   No coloured one-sided stripes (UI_RULES §1): only full-width 1px rules.
   Dependency: docx (npm i docx).
========================================================================= */

const fs = require("fs");
const path = require("path");
const {
  Document, Packer, Paragraph, TextRun, ImageRun, Table, TableRow, TableCell, WidthType, BorderStyle,
  AlignmentType, VerticalAlign, PageNumber, ShadingType, HeightRule, TableLayoutType, Header, Footer,
} = require("docx");

// Update 19 (report overhaul Phase 5): the Savannah house tones, same as every PDF.
const INK = "1C1917";
const BODY = "292524";
const MUTED = "57534E";
const RULE = "E7DCC6";
const GREEN = "1F4D3A";
const OCHRE = "D9A23A";

const PAGE_W_MM = 210;
const SIDE_MM = 20;
const CONTENT_MM = PAGE_W_MM - SIDE_MM * 2; // 170

const twip = (mm) => Math.round((mm / 25.4) * 1440);
const px = (mm) => Math.round((mm / 25.4) * 96);
const hex = (c, fallback = GREEN) => (/^#?[0-9a-f]{6}$/i.test(String(c || "")) ? String(c).replace("#", "").toUpperCase() : fallback);
const PLACEHOLDER = /\[[^\]]+\]/;

const NONE = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" };
const NO_BORDERS = { top: NONE, bottom: NONE, left: NONE, right: NONE, insideHorizontal: NONE, insideVertical: NONE };
const CELL_NO_BORDERS = { top: NONE, bottom: NONE, left: NONE, right: NONE };

/* ---------- image helpers (PNG / JPEG size without extra deps) ---------- */

function resolveFile(p) {
  if (!p) return null;
  const candidates = [p, path.resolve(process.cwd(), p), path.resolve(__dirname, "..", p)];
  return candidates.find((c) => { try { return fs.statSync(c).isFile(); } catch { return false; } }) || null;
}

function imageInfo(buf) {
  if (!buf || buf.length < 24) return null;
  // PNG: IHDR width/height at bytes 16..23
  if (buf.readUInt32BE(0) === 0x89504e47) return { type: "png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  // JPEG: walk markers to the first SOFn
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i < buf.length - 9) {
      if (buf[i] !== 0xff) { i += 1; continue; }
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { type: "jpg", height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
  }
  return null;
}

function loadImage(p) {
  const file = resolveFile(p);
  if (!file) return null;
  try {
    const data = fs.readFileSync(file);
    const info = imageInfo(data);
    return info && info.width && info.height ? { data, ...info } : null;
  } catch {
    return null;
  }
}

/** Fit an image into a box (mm), return docx pixel transformation. */
function fit(img, maxWmm, maxHmm) {
  const ratio = img.width / img.height;
  let w = maxWmm;
  let h = w / ratio;
  if (h > maxHmm) { h = maxHmm; w = h * ratio; }
  return { width: px(w), height: px(h) };
}

/* ---------- text helpers ---------- */

const run = (text, { size = 10.5, bold = false, color = BODY, italics = false, spacing, allCaps = false } = {}) =>
  new TextRun({ text: String(text ?? ""), size: Math.round(size * 2), bold, color, italics, characterSpacing: spacing, allCaps, font: "Calibri" });

const para = (children, { align, before = 0, after = 0, line = 240, border, keepNext } = {}) =>
  new Paragraph({
    children: Array.isArray(children) ? children : [children],
    alignment: align,
    spacing: { before: Math.round(before * 20), after: Math.round(after * 20), line },
    border,
    keepNext,
  });

const clean = (v) => (typeof v === "string" && !PLACEHOLDER.test(v) ? v.trim() : "");

/* ---------- header ---------- */

function monogramTable(letter, primary) {
  const size = twip(14);
  return new Table({
    width: { size, type: WidthType.DXA },
    columnWidths: [size],
    layout: TableLayoutType.FIXED,
    borders: NO_BORDERS,
    rows: [
      new TableRow({
        height: { value: size, rule: HeightRule.EXACT },
        children: [
          new TableCell({
            width: { size, type: WidthType.DXA },
            borders: CELL_NO_BORDERS,
            shading: { type: ShadingType.CLEAR, color: "auto", fill: primary },
            verticalAlign: VerticalAlign.CENTER,
            margins: { top: 0, bottom: 0, left: 0, right: 0 },
            children: [para(run(letter, { size: 22, bold: true, color: "FFFFFF" }), { align: AlignmentType.CENTER })],
          }),
        ],
      }),
    ],
  });
}

function contactLines(issuer) {
  const address = (issuer.addressLines || []).map(clean).filter(Boolean);
  const phoneEmail = [clean(issuer.phone), clean(issuer.email)].filter(Boolean).join("  ·  ");
  return [...address, phoneEmail, clean(issuer.website)].filter(Boolean);
}

function buildHeader(issuer, primary) {
  const logo = loadImage(issuer.logoPath);
  const wide = logo && logo.width / logo.height >= 1.6;
  const name = clean(issuer.name) || "Company name";
  const tagline = clean(issuer.tagline);
  const showName = !(logo && issuer.logoIncludesName);

  const nameParas = [];
  if (showName) nameParas.push(para(run(name, { size: wide ? 14 : 16, bold: true, color: INK }), { before: wide ? 3 : 1 }));
  if (tagline) nameParas.push(para(run(tagline, { size: 9, color: primary, spacing: 6 }), { before: 1 }));

  const contact = contactLines(issuer).map((ln) => para(run(ln, { size: 8.5, color: BODY }), { align: AlignmentType.RIGHT }));
  if (!contact.length) contact.push(para(run("")));

  const contactW = 62;
  let cols;
  if (wide) {
    // wordmark: logo on its own line, name (unless included) + tagline under it
    const leftW = CONTENT_MM - contactW;
    const box = issuer.logoIncludesName ? [70, 15] : [62, 10];
    cols = [
      {
        w: leftW,
        children: [
          para(new ImageRun({ type: logo.type, data: logo.data, transformation: fit(logo, ...box) })),
          ...nameParas,
        ],
      },
      { w: contactW, children: contact },
    ];
  } else {
    const markW = 18;
    const mark = logo
      ? para(new ImageRun({ type: logo.type, data: logo.data, transformation: fit(logo, 14, 14) }))
      : monogramTable(name.charAt(0).toUpperCase(), primary);
    cols = [
      { w: markW, children: [mark] },
      { w: CONTENT_MM - markW - contactW, children: nameParas.length ? nameParas : [para(run(""))], padLeft: 140 },
      { w: contactW, children: contact },
    ];
  }

  const table = new Table({
    width: { size: twip(CONTENT_MM), type: WidthType.DXA },
    columnWidths: cols.map((c) => twip(c.w)),
    layout: TableLayoutType.FIXED,
    borders: NO_BORDERS,
    rows: [
      new TableRow({
        children: cols.map((c) => new TableCell({
          width: { size: twip(c.w), type: WidthType.DXA },
          borders: CELL_NO_BORDERS,
          verticalAlign: VerticalAlign.CENTER,
          margins: { top: 0, bottom: 0, left: c.padLeft || 0, right: 0 },
          children: c.children,
        })),
      }),
    ],
  });

  // house rules under the letterhead: a full-width green rule, then a thin ochre one (never a side stripe)
  const ruleLine = para(run("", { size: 2 }), {
    before: 4,
    line: 40,
    border: { bottom: { style: BorderStyle.SINGLE, size: 12, color: GREEN, space: 1 } },
  });
  const ochreLine = para(run("", { size: 2 }), {
    line: 40,
    border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: OCHRE, space: 1 } },
  });

  return new Header({ children: [table, ruleLine, ochreLine] });
}

/* ---------- footer ---------- */

function buildFooter(issuer) {
  const legal = [
    clean(issuer.name),
    clean(issuer.regNo) && `Reg. No. ${clean(issuer.regNo)}`,
    clean(issuer.taxPin) && `KRA PIN ${clean(issuer.taxPin)}`,
    clean(issuer.vatNo) && `VAT No. ${clean(issuer.vatNo)}`,
    clean(issuer.website),
  ].filter(Boolean).join("   ·   ");

  const b = issuer.bank || {};
  const m = issuer.mpesa || {};
  const bankName = [clean(b.name), clean(b.branch)].filter(Boolean).join(", ");
  const pay = [
    bankName && `Bank: ${bankName}`,
    clean(b.accountNumber) && `A/C ${clean(b.accountNumber)}`,
    clean(b.swift) && `SWIFT ${clean(b.swift)}`,
    clean(m.paybill) && `M-Pesa Paybill ${clean(m.paybill)}`,
    clean(m.till) && `Till ${clean(m.till)}`,
  ].filter(Boolean).join("  ·  ");

  const children = [
    para(run(legal, { size: 7.5, color: MUTED }), {
      align: AlignmentType.CENTER,
      border: { top: { style: BorderStyle.SINGLE, size: 4, color: RULE, space: 6 } },
    }),
  ];
  if (pay) children.push(para(run(pay, { size: 7.5, color: MUTED }), { align: AlignmentType.CENTER, before: 2 }));
  children.push(para([
    run("Page ", { size: 7, color: MUTED }),
    new TextRun({ children: [PageNumber.CURRENT], size: 14, color: MUTED, font: "Calibri" }),
    run(" of ", { size: 7, color: MUTED }),
    new TextRun({ children: [PageNumber.TOTAL_PAGES], size: 14, color: MUTED, font: "Calibri" }),
  ], { align: AlignmentType.RIGHT, before: 2 }));
  return new Footer({ children });
}

/* ---------- body (sample letter) ---------- */

function buildBody(issuer) {
  const name = clean(issuer.name) || "[Company name]";
  const sigName = clean(issuer.signatory?.name) || "[Full name]";
  const sigTitle = clean(issuer.signatory?.title) || "[Title]";
  const contact = [clean(issuer.email) || "[email]", clean(issuer.phone) || "[phone]"].join("  ·  ");
  const prefix = (name.match(/[A-Za-z]+/g) || ["DOC"])[0].slice(0, 3).toUpperCase();
  const year = new Date().getFullYear();
  const today = new Date().toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });

  const meta = new Table({
    width: { size: twip(CONTENT_MM), type: WidthType.DXA },
    columnWidths: [twip(95), twip(75)],
    layout: TableLayoutType.FIXED,
    borders: NO_BORDERS,
    rows: [
      new TableRow({
        children: [
          new TableCell({
            width: { size: twip(95), type: WidthType.DXA }, borders: CELL_NO_BORDERS,
            children: [para([run("OUR REF  ", { size: 7.5, bold: true, color: MUTED, spacing: 14 }), run(`[${prefix}/FIN/${year}/001]`, { size: 10, bold: true, color: INK })])],
          }),
          new TableCell({
            width: { size: twip(75), type: WidthType.DXA }, borders: CELL_NO_BORDERS,
            children: [para([run("DATE  ", { size: 7.5, bold: true, color: MUTED, spacing: 14 }), run(`[${today}]`, { size: 10, bold: true, color: INK })], { align: AlignmentType.RIGHT })],
          }),
        ],
      }),
    ],
  });

  const recipient = ["[Recipient name]", "[Title / Position]", "[Institution name]", "[P.O. Box / Address]", "[Town, Country]"]
    .map((ln, i) => para(run(ln, { bold: i === 0 || i === 2, color: i === 0 || i === 2 ? INK : BODY }), { before: i === 0 ? 14 : 0 }));

  const paragraphs = [
    "[Opening paragraph — state the purpose of the letter in one or two sentences.]",
    "[Body paragraph — give the details, figures, dates and any action you need from the reader. Keep paragraphs short and focused on one point each.]",
    "[Closing paragraph — summarise the next steps, deadline, and who to contact for questions.]",
  ].map((t) => new Paragraph({ children: [run(t)], alignment: AlignmentType.JUSTIFIED, spacing: { after: 180, line: 300 } }));

  return [
    meta,
    ...recipient,
    para(run("Dear [Recipient name],"), { before: 16, after: 10 }),
    para(run("RE: [SUBJECT OF THE LETTER]", { bold: true, color: INK }), {
      after: 10,
      border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: RULE, space: 4 } },
    }),
    ...paragraphs,
    para(run("Yours faithfully,"), { before: 8, keepNext: true }),
    para(run("______________________________", { color: MUTED }), { before: 34, keepNext: true }),
    para(run(sigName, { bold: true, color: INK }), { before: 3, keepNext: true }),
    para(run(`${sigTitle}, ${name}`, { size: 9.5, color: MUTED }), { keepNext: true }),
    para(run(contact, { size: 9.5, color: MUTED })),
    para([run("CC  ", { size: 7.5, bold: true, color: MUTED, spacing: 14 }), run("[Name, Title]", { size: 9.5, color: BODY })], { before: 18 }),
  ];
}

/* ---------- document ---------- */

async function buildLetterheadDocx(issuer = {}) {
  // the old default maroon (or no colour) becomes the house green, as on the invoice and receipt PDFs
  const primary = /^#?8b1e2d$/i.test(String(issuer.primary || "").trim()) ? GREEN : hex(issuer.primary);
  const name = clean(issuer.name) || "Company";
  const doc = new Document({
    creator: name,
    title: `${name} — Letterhead`,
    description: "Official letterhead generated from the Finance invoice & receipt details.",
    styles: {
      default: {
        document: { run: { font: "Calibri", size: 21, color: BODY }, paragraph: { spacing: { after: 120, line: 300 } } },
      },
    },
    sections: [
      {
        properties: {
          page: {
            size: { width: twip(210), height: twip(297) },
            margin: { top: twip(issuer.logoPath && !issuer.logoIncludesName ? 46 : 42), bottom: twip(28), left: twip(SIDE_MM), right: twip(SIDE_MM), header: twip(12), footer: twip(10) },
          },
        },
        headers: { default: buildHeader(issuer, primary) },
        footers: { default: buildFooter(issuer) },
        children: buildBody(issuer),
      },
    ],
  });
  return Packer.toBuffer(doc);
}

/** Safe file name, e.g. "Doravo-Technologies-Ltd-Letterhead.docx". */
function letterheadFileName(issuer = {}) {
  const base = (clean(issuer.name) || "Company").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return `${base || "Company"}-Letterhead.docx`;
}

module.exports = { buildLetterheadDocx, letterheadFileName };
