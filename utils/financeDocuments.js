/* =========================================================================
   FINANCE DOCUMENTS — letterhead invoices & receipts (PDF)
   ─────────────────────────────────────────────────────────────────────
   Drop-in replacement for backend/utils/financeDocuments.js. Same three
   exports, same signatures, used by financeInvoice.controller.js:

     buildInvoicePdf(invoice, { issuer, paidWith })  -> Promise<Buffer>
     buildReceiptPdf(receipt, { issuer, invoice })   -> Promise<Buffer>
     getIssuerProfile()                              -> issuer object
                                       (saved dashboard details > env > defaults)

   Layout (one A4 page each, modern letterhead style):
     • Letterhead  — logo / monogram, company name, tagline, contact block,
                     hairline rule.
     • Title row   — document title, status chip, numbered meta grid.
     • Parties     — Billed to / Received from + Payment details.
     • Line items  — tinted header, hairline rows, totals block.
     • Notes, terms, amount in words, PAID / VOID marks, signature.
     • Footer      — registration / tax PIN / website, verification QR.

   No coloured one-sided stripes anywhere (UI_RULES §1): only 1px rules,
   full outlines and light tints.

   Dependencies: pdfkit (required). qrcode (optional — the verification QR
   is simply left out if it isn't installed).
========================================================================= */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const PDFDocument = require("pdfkit");
/* Update 19 (report overhaul Phase 4): Savannah house style + security layers. */
const { SAVANNAH: S, registerFonts } = require("./docKit/theme");
const { beads, guilloche, microLine, watermark, securityThread, seal, fingerprint, protectOptions } = require("./docKit/security");
const { initialsOf } = require("./docKit/draw");

let QRCode = null;
try { QRCode = require("qrcode"); } catch { QRCode = null; }

// Details saved from the Finance dashboard ("Invoice & receipt details").
// Optional: without the service the env / defaults below are used.
let issuerStore = null;
try { issuerStore = require("../services/issuerProfile.service"); } catch { issuerStore = null; }

/* ───────────────────────── ISSUER (letterhead) ─────────────────────────
   Precedence: details saved from the Finance dashboard  >  FINANCE_*
   environment variables  >  the defaults below. Empty values are simply
   not printed. */
const ISSUER_DEFAULTS = {
  name: "Doravo Technologies Ltd",
  tagline: "Moving Education Forward",
  addressLines: ["[Building / Street]", "P.O. Box [00000-00100], Nairobi, Kenya"],
  phone: "+254 [700 000 000]",
  email: "finance@doravo.co.ke",
  website: "www.doravo.co.ke",
  taxPin: "[KRA PIN]",
  regNo: "[Company Reg. No.]",
  bank: {
    name: "[Bank name]",
    branch: "[Branch]",
    accountName: "Doravo Technologies Ltd",
    accountNumber: "[Account number]",
    swift: "[SWIFT code]",
  },
  mpesa: { paybill: "[Paybill]", accountHint: "Invoice number" },
  signatory: { name: "", title: "Finance Office" },
  logoPath: "", // absolute path, or relative to the backend root, to a PNG/JPG logo
  signaturePath: "", // PNG/JPG of a signature (transparent PNG works best)
  logoIncludesName: false, // true when the logo is a wordmark that already spells the name
  primary: "#1F4D3A", // Savannah green (house style)
  terms: "Payment is due by the due date shown. Quote the invoice number as your payment reference. Credits are deposited once the payment has been confirmed.",
  receiptNote: "Thank you for your payment. Examination credits, where applicable, are deposited into your wallet once issued by Doravo Finance.",
  invoiceFooter: "This is a computer-generated invoice and is valid without a signature.",
  receiptFooter: "This is a computer-generated receipt and is valid without a signature.",
  showQr: true,
  showSignatureLine: true,
};

const env = (...keys) => {
  for (const k of keys) {
    const v = process.env[k];
    if (v !== undefined && String(v).trim() !== "") return String(v).trim();
  }
  return undefined;
};

/** Defaults + environment only (what you get before anything is saved). */
function getBaseIssuerProfile() {
  const d = ISSUER_DEFAULTS;
  const address = env("FINANCE_ISSUER_ADDRESS", "ISSUER_ADDRESS", "COMPANY_ADDRESS");
  return {
    name: env("FINANCE_ISSUER_NAME", "ISSUER_NAME", "COMPANY_NAME") || d.name,
    tagline: env("FINANCE_ISSUER_TAGLINE", "ISSUER_TAGLINE") ?? d.tagline,
    // multi-line addresses: separate lines with "|" in the env value
    addressLines: address ? address.split("|").map((x) => x.trim()).filter(Boolean) : d.addressLines,
    phone: env("FINANCE_ISSUER_PHONE", "ISSUER_PHONE", "COMPANY_PHONE") || d.phone,
    email: env("FINANCE_ISSUER_EMAIL", "ISSUER_EMAIL", "FINANCE_EMAIL", "COMPANY_EMAIL") || d.email,
    website: env("FINANCE_ISSUER_WEBSITE", "ISSUER_WEBSITE", "COMPANY_WEBSITE") || d.website,
    taxPin: env("FINANCE_ISSUER_KRA_PIN", "FINANCE_ISSUER_TAX_PIN", "ISSUER_KRA_PIN", "KRA_PIN") || d.taxPin,
    regNo: env("FINANCE_ISSUER_REG_NO", "ISSUER_REG_NO") || d.regNo,
    vatNo: env("FINANCE_ISSUER_VAT_NO") || "",
    bank: {
      name: env("FINANCE_BANK_NAME", "ISSUER_BANK_NAME") || d.bank.name,
      branch: env("FINANCE_BANK_BRANCH", "ISSUER_BANK_BRANCH") || d.bank.branch,
      accountName: env("FINANCE_BANK_ACCOUNT_NAME", "ISSUER_BANK_ACCOUNT_NAME") || d.bank.accountName,
      accountNumber: env("FINANCE_BANK_ACCOUNT_NUMBER", "ISSUER_BANK_ACCOUNT_NUMBER") || d.bank.accountNumber,
      swift: env("FINANCE_BANK_SWIFT", "ISSUER_BANK_SWIFT") || d.bank.swift,
      code: env("FINANCE_BANK_CODE") || "",
    },
    mpesa: {
      paybill: env("FINANCE_MPESA_PAYBILL", "MPESA_PAYBILL", "ISSUER_PAYBILL") || d.mpesa.paybill,
      accountHint: env("FINANCE_MPESA_ACCOUNT", "MPESA_ACCOUNT_HINT") || d.mpesa.accountHint,
      till: env("FINANCE_MPESA_TILL") || "",
    },
    signatory: {
      name: env("FINANCE_SIGNATORY_NAME") || d.signatory.name,
      title: env("FINANCE_SIGNATORY_TITLE") || d.signatory.title,
    },
    logoPath: env("FINANCE_ISSUER_LOGO", "ISSUER_LOGO_PATH") || d.logoPath,
    signaturePath: env("FINANCE_SIGNATURE_IMAGE") || d.signaturePath,
    logoIncludesName: d.logoIncludesName,
    primary: env("FINANCE_ISSUER_COLOR") || d.primary,
    terms: env("FINANCE_INVOICE_TERMS") || d.terms,
    receiptNote: env("FINANCE_RECEIPT_NOTE") || d.receiptNote,
    invoiceFooter: d.invoiceFooter,
    receiptFooter: d.receiptFooter,
    showQr: d.showQr,
    showSignatureLine: d.showSignatureLine,
  };
}

const getAt = (obj, key) => key.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);

/** Overlay a saved profile (from the dashboard) on top of env / defaults. */
function applySavedProfile(base, saved, images = {}) {
  const out = { ...base, bank: { ...base.bank }, mpesa: { ...base.mpesa }, signatory: { ...base.signatory } };
  if (saved) {
    const keys = (issuerStore && issuerStore.TEXT_FIELDS ? issuerStore.TEXT_FIELDS.map(([k]) => k) : []);
    keys.forEach((key) => {
      const v = getAt(saved, key);
      if (typeof v !== "string") return;
      const [a, b] = key.split(".");
      if (b) out[a] = { ...(out[a] || {}), [b]: v };
      else out[a] = v;
    });
    if (Array.isArray(saved.addressLines)) out.addressLines = saved.addressLines;
    if (saved.primary) out.primary = saved.primary;
    ["showQr", "showSignatureLine", "logoIncludesName"].forEach((k) => { if (typeof saved[k] === "boolean") out[k] = saved[k]; });
    if (!out.name) out.name = base.name;
  }
  if (images.logo) out.logoPath = images.logo;
  if (images.signature) out.signaturePath = images.signature;
  return out;
}

/** The issuer used on every PDF: saved dashboard details > env > defaults. */
function getIssuerProfile() {
  const base = getBaseIssuerProfile();
  if (!issuerStore) return base;
  try {
    return applySavedProfile(base, issuerStore.readSavedProfile(), {
      logo: issuerStore.imagePath("logo"),
      signature: issuerStore.imagePath("signature"),
    });
  } catch (err) {
    console.error("FINANCE ISSUER PROFILE: falling back to defaults —", err.message);
    return base;
  }
}

/* ───────────────────────── helpers ───────────────────────── */

const C = {
  ink: S.ink,
  body: S.body,
  muted: S.mid,
  faint: S.muted,
  rule: S.line,
  tint: S.cream,
  success: S.green,
  danger: S.terra,
  warning: "#9A6512", // deep ochre: readable on white
};
/* The old maroon default (and an unset colour) become the house green; a colour chosen on the dashboard stays. */
const housePrimary = (p) => (!p || /^#?8b1e2d$/i.test(String(p).trim()) ? S.green : p);

const PAGE = { w: 595.28, h: 841.89, m: 48 };
const CONTENT_W = PAGE.w - PAGE.m * 2;

/** first non-empty value among several possible column names */
const pick = (obj, ...keys) => {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = k.includes(".") ? k.split(".").reduce((o, p) => (o == null ? o : o[p]), obj) : obj[k];
    if (v !== undefined && v !== null && String(v).trim() !== "") return v;
  }
  return undefined;
};

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const money = (n, currency) =>
  `${currency ? `${currency} ` : ""}${num(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const qty = (n) => {
  const v = num(n);
  return Number.isInteger(v) ? v.toLocaleString("en-US") : v.toLocaleString("en-US", { maximumFractionDigits: 2 });
};

const fmtDate = (d, { utc } = {}) => {
  if (!d) return "—";
  const dt = new Date(d);
  if (Number.isNaN(dt.getTime())) return String(d);
  return dt.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", ...(utc ? { timeZone: "UTC" } : {}) });
};

const lighten = (hex, amt) => {
  const h = String(hex || "#8B1E2D").replace("#", "");
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  const int = parseInt(full, 16) || 0;
  const r = (int >> 16) & 255, g = (int >> 8) & 255, b = int & 255;
  const mix = (c) => Math.round(c + (255 - c) * amt);
  return `#${[mix(r), mix(g), mix(b)].map((c) => c.toString(16).padStart(2, "0")).join("")}`;
};

const CURRENCY_WORDS = {
  KES: ["Kenya Shillings", "Cents"],
  USD: ["US Dollars", "Cents"],
  UGX: ["Uganda Shillings", "Cents"],
  TZS: ["Tanzania Shillings", "Cents"],
  EUR: ["Euros", "Cents"],
  GBP: ["Pounds Sterling", "Pence"],
};

function numberToWords(n) {
  const ones = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve",
    "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
  const tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
  const chunk = (x) => {
    let out = "";
    if (x >= 100) { out += `${ones[Math.floor(x / 100)]} Hundred`; x %= 100; if (x) out += " and "; }
    if (x >= 20) { out += tens[Math.floor(x / 10)]; if (x % 10) out += `-${ones[x % 10]}`; } else if (x) out += ones[x];
    return out;
  };
  if (n === 0) return "Zero";
  const scales = ["", " Thousand", " Million", " Billion"];
  const parts = [];
  let i = 0;
  while (n > 0 && i < scales.length) {
    const c = n % 1000;
    if (c) parts.unshift(chunk(c) + scales[i]);
    n = Math.floor(n / 1000);
    i += 1;
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function amountInWords(amount, currency) {
  const [major, minor] = CURRENCY_WORDS[String(currency || "").toUpperCase()] || [currency || "", "Cents"];
  const whole = Math.floor(num(amount) + 1e-9);
  const cents = Math.round((num(amount) - whole) * 100);
  return `${major} ${numberToWords(whole)}${cents ? ` and ${numberToWords(cents)} ${minor}` : ""} Only`.trim();
}

/** invoice lines, whatever shape the row is stored in */
function invoiceLines(invoice) {
  const type = pick(invoice, "invoice_type", "invoiceType");
  let items = pick(invoice, "items", "items_json", "line_items");
  if (typeof items === "string") {
    try { items = JSON.parse(items); } catch { items = []; }
  }
  if (type === "custom" && Array.isArray(items) && items.length) {
    return items.map((it) => {
      const q = num(pick(it, "quantity", "qty") ?? 1);
      const p = num(pick(it, "unitPrice", "unit_price", "price"));
      return {
        description: String(pick(it, "description", "name") || "Item"),
        detail: "",
        quantity: q,
        unitPrice: p,
        amount: num(pick(it, "amount", "total") ?? q * p),
      };
    });
  }
  const q = num(pick(invoice, "credit_quantity", "creditQuantity"));
  let p = num(pick(invoice, "unit_price", "unitPrice", "credit_unit_price"));
  const sub = num(pick(invoice, "subtotal", "subtotal_amount", "net_amount"));
  if (!p && q && sub) p = sub / q;
  return [{
    description: "Examination credits",
    detail: "One credit funds one student for one complete main examination.",
    quantity: q,
    unitPrice: p,
    amount: q * p,
  }];
}

function invoiceTotals(invoice, lines) {
  const linesSum = lines.reduce((a, l) => a + num(l.amount), 0);
  const subtotal = num(pick(invoice, "subtotal", "subtotal_amount", "net_amount")) || linesSum;
  const taxRate = num(pick(invoice, "tax_rate", "taxRate"));
  let tax = pick(invoice, "tax_amount", "taxAmount", "tax");
  tax = tax !== undefined ? num(tax) : subtotal * (taxRate / 100);
  const total = num(pick(invoice, "total_amount", "totalAmount", "total")) || subtotal + tax;
  return { subtotal, taxRate, tax, total };
}

/** render a pdfkit document to a Buffer */
function toBuffer(build, { protect = true, layers = null } = {}) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: "A4", margin: 0, bufferPages: true, info: {}, ...protectOptions(protect) });
      // house fonts: the drawing code below names the standard fonts; map them to the embedded ones
      const F = registerFonts(doc);
      const MAP = { Helvetica: F.body, "Helvetica-Bold": F.bold, "Helvetica-Oblique": F.body, "Helvetica-BoldOblique": F.bold };
      const font = doc.font.bind(doc);
      doc.font = (name, ...rest) => font(MAP[name] || name, ...rest);
      doc._F = F;
      if (layers) {
        const under = () => underlay(doc, layers);
        doc.on("pageAdded", under);
        under();
      }
      const chunks = [];
      doc.on("data", (c) => chunks.push(c));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);
      Promise.resolve(build(doc)).then(() => doc.end()).catch(reject);
    } catch (err) {
      reject(err);
    }
  });
}

/* Security layers under the content of every page: personalised watermark, bead borders carrying
   the document's fingerprint, colour-shifting thread and a guilloche behind the letterhead. */
function underlay(doc, { name, number, seq }) {
  const F = doc._F;
  doc.save();
  watermark(doc, `${name} · ${number}`, { font: F.head, size: 8, opacity: 0.035, gap: 44 });
  beads(doc, 0, 0, PAGE.w, 9, { seq });
  beads(doc, 0, PAGE.h - 9, PAGE.w, 9, { seq });
  securityThread(doc, 16, 90, PAGE.h - 180, `${name} ${number} genuine`, { font: F.bold, w: 4.5 });
  guilloche(doc, PAGE.m, 30, CONTENT_W, 70, { color: S.green, opacity: 0.06, lines: 11, waves: 6 });
  doc.restore();
  doc.x = PAGE.m; doc.y = PAGE.m;
}
const layersFor = (issuer, number, parts) => ({
  name: issuer.name || "Doravo", number,
  seq: fingerprint(crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex")),
});

async function qrPng(text) {
  if (!QRCode) return null;
  try {
    return await QRCode.toBuffer(text, { margin: 0, width: 220, errorCorrectionLevel: "M", color: { dark: "#0F172A", light: "#FFFFFF" } });
  } catch {
    return null;
  }
}

const resolveLogo = (p) => {
  if (!p) return null;
  const candidates = [p, path.resolve(process.cwd(), p), path.resolve(__dirname, "..", p)];
  return candidates.find((c) => { try { return fs.statSync(c).isFile(); } catch { return false; } }) || null;
};

/* ───────────────────────── shared drawing ───────────────────────── */

function rule(doc, y, { x = PAGE.m, w = CONTENT_W, color = C.rule, width = 0.75 } = {}) {
  doc.save().moveTo(x, y).lineTo(x + w, y).lineWidth(width).strokeColor(color).stroke().restore();
}

function label(doc, text, x, y, opts = {}) {
  doc.font("Helvetica-Bold").fontSize(6.8).fillColor(C.muted)
    .text(String(text).toUpperCase(), x, y, { characterSpacing: 0.9, lineBreak: false, ...opts });
}

/** Letterhead: logo/monogram + name + tagline on the left, contact block right. Returns next y. */
function drawLetterhead(doc, issuer) {
  const top = 40;
  const primary = housePrimary(issuer.primary);
  const logo = resolveLogo(issuer.logoPath);
  const mark = 44;
  const nameW = 255; // keeps clear of the 220pt contact block on the right
  let leftBottom = top + mark;

  let img = null;
  if (logo) { try { img = doc.openImage(logo); } catch { img = null; /* unreadable image — fall back to monogram */ } }
  const wide = img && img.width / img.height >= 1.6;

  if (img && wide) {
    // Wordmark / horizontal logo: give it width. If it already spells the
    // company name, print only the tagline under it; otherwise stack the name.
    if (issuer.logoIncludesName) {
      doc.image(img, PAGE.m, top, { fit: [nameW, mark], valign: "center" });
      leftBottom = top + mark;
      if (issuer.tagline) {
        doc.font("Helvetica").fontSize(8.5).fillColor(primary)
          .text(issuer.tagline, PAGE.m, leftBottom + 4, { width: nameW, characterSpacing: 0.3, lineBreak: false });
        leftBottom += 15;
      }
    } else {
      doc.image(img, PAGE.m, top, { fit: [nameW, 32], valign: "center" });
      doc.font("Helvetica-Bold").fontSize(14).fillColor(C.ink)
        .text(issuer.name || "", PAGE.m, top + 38, { width: nameW, lineBreak: false });
      leftBottom = top + 55;
      if (issuer.tagline) {
        doc.font("Helvetica").fontSize(8.5).fillColor(primary)
          .text(issuer.tagline, PAGE.m, top + 56, { width: nameW, characterSpacing: 0.3, lineBreak: false });
        leftBottom = top + 68;
      }
    }
  } else {
    if (img) {
      doc.image(img, PAGE.m, top, { fit: [mark, mark], align: "center", valign: "center" });
    } else {
      // monogram tile
      doc.save().roundedRect(PAGE.m, top, mark, mark, 10).fill(primary).restore();
      doc.font("Helvetica-Bold").fontSize(22).fillColor("#FFFFFF")
        .text(String(issuer.name || "D").trim().charAt(0).toUpperCase(), PAGE.m, top + 11, { width: mark, align: "center", lineBreak: false });
    }
    const tx = PAGE.m + mark + 12;
    const showName = !(img && issuer.logoIncludesName);
    if (showName) {
      doc.font("Helvetica-Bold").fontSize(16).fillColor(C.ink)
        .text(issuer.name || "", tx, top + 6, { width: nameW - mark - 12, lineBreak: false, ellipsis: true });
    }
    if (issuer.tagline) {
      doc.font("Helvetica").fontSize(8.5).fillColor(primary)
        .text(issuer.tagline, tx, showName ? top + 26 : top + 17, { width: nameW - mark - 12, characterSpacing: 0.3, lineBreak: false });
    }
  }

  // contact block, right aligned
  const lines = [
    ...(issuer.addressLines || []),
    [issuer.phone, issuer.email].filter(Boolean).join("  ·  "),
    issuer.website,
  ].filter(Boolean);
  const rx = PAGE.w - PAGE.m - 220;
  doc.font("Helvetica").fontSize(7.8).fillColor(C.body);
  let cy = top + 2;
  lines.forEach((ln) => {
    doc.text(ln, rx, cy, { width: 220, align: "right", lineBreak: false });
    cy += 10.5;
  });

  const y = Math.max(leftBottom, cy) + 12;
  rule(doc, y, { color: S.green, width: 1 });
  rule(doc, y + 2.2, { color: S.ochre, width: 0.8 });
  if (doc._F) microLine(doc, PAGE.m, PAGE.m + CONTENT_W, y + 5.5, `${issuer.name || "DORAVO"} GENUINE DOCUMENT`.toUpperCase(), { font: doc._F.body, size: 2, color: S.green });
  return y + 8;
}

/** Footer: hairline, legal line, page note. */
function drawFooter(doc, issuer, note) {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    drawFooterOn(doc, issuer, range.count > 1 ? `${note}   Page ${i - range.start + 1} of ${range.count}.` : note);
  }
}

function drawFooterOn(doc, issuer, note) {
  const y = PAGE.h - 46;
  if (doc._F) microLine(doc, PAGE.m, PAGE.m + CONTENT_W, y - 3, `${issuer.name || "DORAVO"} GENUINE`.toUpperCase(), { font: doc._F.body, size: 2, color: S.mid });
  rule(doc, y);
  const legal = [
    issuer.name,
    issuer.regNo && `Reg. No. ${issuer.regNo}`,
    issuer.taxPin && `KRA PIN ${issuer.taxPin}`,
    issuer.vatNo && `VAT No. ${issuer.vatNo}`,
    issuer.website,
  ].filter(Boolean).join("   ·   ");
  doc.font("Helvetica").fontSize(7).fillColor(C.muted)
    .text(legal, PAGE.m, y + 9, { width: CONTENT_W, align: "center", lineBreak: false });
  if (note) {
    doc.font("Helvetica-Oblique").fontSize(6.8).fillColor(C.faint)
      .text(note, PAGE.m, y + 21, { width: CONTENT_W, align: "center", lineBreak: false });
  }
}

/** Outlined status chip, right aligned at (rightX, y). */
function chip(doc, text, rightX, y, color) {
  doc.font("Helvetica-Bold").fontSize(7.5);
  const w = doc.widthOfString(text, { characterSpacing: 1 }) + 18;
  const x = rightX - w;
  doc.save().roundedRect(x, y, w, 17, 8.5).lineWidth(0.9).strokeColor(color).stroke().restore();
  doc.fillColor(color).text(text, x, y + 5, { width: w, align: "center", characterSpacing: 1, lineBreak: false });
}

/** Document title + meta grid. Returns next y. */
function drawTitleBlock(doc, { title, subtitle, status, statusColor, meta, primary }) {
  const y0 = 0 + doc._lhBottom + 22;
  doc.font("Helvetica-Bold").fontSize(24).fillColor(C.ink)
    .text(title, PAGE.m, y0, { characterSpacing: 1.5, lineBreak: false });
  if (subtitle) {
    doc.font("Helvetica").fontSize(9).fillColor(C.muted).text(subtitle, PAGE.m, y0 + 30, { lineBreak: false });
  }
  if (status) chip(doc, status, PAGE.w - PAGE.m, y0 + 4, statusColor || primary);

  // meta grid: n equal cells with 1px dividers, inside a full outline
  const gy = y0 + 50;
  const h = 38;
  const cw = CONTENT_W / meta.length;
  doc.save().roundedRect(PAGE.m, gy, CONTENT_W, h, 6).lineWidth(0.75).strokeColor(C.rule).stroke().restore();
  meta.forEach((m, i) => {
    const x = PAGE.m + cw * i;
    if (i > 0) doc.save().moveTo(x, gy + 7).lineTo(x, gy + h - 7).lineWidth(0.75).strokeColor(C.rule).stroke().restore();
    label(doc, m.label, x + 12, gy + 9, { width: cw - 20 });
    doc.font("Helvetica-Bold").fontSize(10).fillColor(m.color || C.ink)
      .text(String(m.value ?? "—"), x + 12, gy + 21, { width: cw - 20, lineBreak: false, ellipsis: true });
  });
  return gy + h;
}

/** Two side-by-side outlined cards. Each card: { title, lines: [{ text, bold, muted }] } */
function drawCards(doc, y, cards) {
  const gap = 14;
  const w = (CONTENT_W - gap) / 2;
  const pad = 12;
  // measure
  const heights = cards.map((c) => {
    let h = pad + 14;
    c.lines.forEach((ln) => {
      doc.font(ln.bold ? "Helvetica-Bold" : "Helvetica").fontSize(ln.size || 8.8);
      h += doc.heightOfString(ln.text, { width: w - pad * 2 }) + 3;
    });
    return h + pad - 3;
  });
  const h = Math.max(...heights);
  cards.forEach((c, i) => {
    const x = PAGE.m + i * (w + gap);
    doc.save().roundedRect(x, y, w, h, 6).fillAndStroke(c.tint ? C.tint : "#FFFFFF", C.rule).restore();
    label(doc, c.title, x + pad, y + pad);
    let cy = y + pad + 14;
    c.lines.forEach((ln) => {
      doc.font(ln.bold ? "Helvetica-Bold" : "Helvetica").fontSize(ln.size || 8.8)
        .fillColor(ln.muted ? C.muted : ln.bold ? C.ink : C.body);
      doc.text(ln.text, x + pad, cy, { width: w - pad * 2 });
      cy = doc.y + 3;
    });
  });
  return y + h;
}

/** Line-item table. Returns next y. */
const BODY_LIMIT = PAGE.h - 46 - 104; // keep clear of the QR / signature band + footer

function drawItems(doc, y, lines, currency, primary, issuer) {
  const compact = lines.length > 8;
  const cols = [
    { key: "n", label: "#", w: 34, align: "left" },
    { key: "description", label: "Description", w: CONTENT_W - 34 - 60 - 100 - 110, align: "left" },
    { key: "quantity", label: "Qty", w: 60, align: "right" },
    { key: "unitPrice", label: `Unit price (${currency})`, w: 100, align: "right" },
    { key: "amount", label: `Amount (${currency})`, w: 110, align: "right" },
  ];
  const padX = 8;
  const hh = 22;
  // header (light tint of the brand colour, rules top & bottom)
  const header = () => {
    doc.save().rect(PAGE.m, y, CONTENT_W, hh).fill(lighten(primary, 0.93)).restore();
    rule(doc, y, { color: C.ink, width: 0.9 });
    rule(doc, y + hh, { color: C.ink, width: 0.9 });
    let x = PAGE.m;
    cols.forEach((c) => {
      doc.font("Helvetica-Bold").fontSize(7).fillColor(C.body)
        .text(c.label.toUpperCase(), x + padX, y + 8, { width: c.w - padX * 2, align: c.align, characterSpacing: 0.7, lineBreak: false });
      x += c.w;
    });
    y += hh;
  };
  header();

  lines.forEach((ln, i) => {
    const descW = cols[1].w - padX * 2;
    doc.font("Helvetica-Bold").fontSize(9);
    let rh = doc.heightOfString(ln.description, { width: descW });
    if (ln.detail) {
      doc.font("Helvetica").fontSize(7.5);
      rh += doc.heightOfString(ln.detail, { width: descW }) + 2;
    }
    rh = Math.max(rh + (compact ? 9 : 14), compact ? 19 : 26);
    // continue on a new page rather than running into the footer band
    if (y + rh > PAGE.h - 46 - 20) {
      doc.addPage();
      y = drawLetterhead(doc, issuer) + 18;
      doc.font("Helvetica-Bold").fontSize(7.5).fillColor(C.muted).text("LINE ITEMS (CONTINUED)", PAGE.m, y, { characterSpacing: 1, lineBreak: false });
      y += 16;
      header();
    }
    let cx = PAGE.m;
    const ty = y + (compact ? 5 : 8);
    const cells = {
      n: String(i + 1).padStart(2, "0"),
      quantity: qty(ln.quantity),
      unitPrice: money(ln.unitPrice),
      amount: money(ln.amount),
    };
    cols.forEach((c) => {
      if (c.key === "description") {
        doc.font("Helvetica-Bold").fontSize(9).fillColor(C.ink).text(ln.description, cx + padX, ty, { width: descW });
        if (ln.detail) doc.font("Helvetica").fontSize(7.5).fillColor(C.muted).text(ln.detail, cx + padX, doc.y + 2, { width: descW });
      } else {
        doc.font(c.key === "amount" ? "Helvetica-Bold" : "Helvetica").fontSize(9)
          .fillColor(c.key === "n" ? C.faint : C.ink)
          .text(cells[c.key], cx + padX, ty, { width: c.w - padX * 2, align: c.align, lineBreak: false });
      }
      cx += c.w;
    });
    y += rh;
    rule(doc, y);
  });
  return y;
}

/** Start a fresh page if `need` points won't fit above the bottom band. Returns y. */
function ensureSpace(doc, y, need, issuer) {
  if (y + need <= BODY_LIMIT) return y;
  doc.addPage();
  return drawLetterhead(doc, issuer) + 18;
}

/** Right-hand totals block. rows: [{ label, value, strong, color }]. Returns next y. */
function drawTotals(doc, y, rows, primary) {
  const w = 230;
  const x = PAGE.w - PAGE.m - w;
  let cy = y + 8;
  rows.forEach((r) => {
    if (r.strong) {
      const h = 30;
      doc.save().roundedRect(x, cy, w, h, 6).fill(lighten(primary, 0.92)).restore();
      doc.font("Helvetica-Bold").fontSize(9).fillColor(C.ink).text(r.label, x + 12, cy + 10.5, { width: 100, lineBreak: false });
      doc.font("Helvetica-Bold").fontSize(13).fillColor(primary).text(r.value, x + 100, cy + 8.5, { width: w - 112, align: "right", lineBreak: false });
      cy += h + 6;
    } else {
      doc.font("Helvetica").fontSize(8.8).fillColor(C.muted).text(r.label, x + 12, cy, { width: 120, lineBreak: false });
      doc.font("Helvetica-Bold").fontSize(9).fillColor(r.color || C.ink).text(r.value, x + 100, cy, { width: w - 112, align: "right", lineBreak: false });
      cy += 16;
    }
  });
  return { y: cy, x };
}

/** Large rotated outlined stamp, e.g. PAID / VOID. */
function stamp(doc, text, sub, cx, cy, color) {
  doc.save();
  doc.rotate(-12, { origin: [cx, cy] });
  doc.font("Helvetica-Bold").fontSize(26);
  const w = Math.max(doc.widthOfString(text, { characterSpacing: 4 }), sub ? doc.font("Helvetica-Bold").fontSize(7).widthOfString(sub) : 0) + 34;
  const h = sub ? 56 : 44;
  doc.opacity(0.85);
  doc.roundedRect(cx - w / 2, cy - h / 2, w, h, 8).lineWidth(2).strokeColor(color).stroke();
  doc.roundedRect(cx - w / 2 + 3.5, cy - h / 2 + 3.5, w - 7, h - 7, 6).lineWidth(0.6).strokeColor(color).stroke();
  doc.font("Helvetica-Bold").fontSize(26).fillColor(color)
    .text(text, cx - w / 2, cy - h / 2 + 10, { width: w, align: "center", characterSpacing: 4, lineBreak: false });
  if (sub) {
    doc.font("Helvetica-Bold").fontSize(7).fillColor(color)
      .text(sub, cx - w / 2, cy + h / 2 - 16, { width: w, align: "center", lineBreak: false });
  }
  doc.restore();
}

/** Verification QR + caption at bottom-left above the footer. */
async function drawVerification(doc, payload, caption, y) {
  const png = await qrPng(typeof payload === "string" ? payload : Object.values(payload).filter((v) => v !== null && v !== undefined && v !== "").join(" | "));
  const size = 58;
  if (png) {
    doc.save().roundedRect(PAGE.m, y, size + 10, size + 10, 5).lineWidth(0.75).strokeColor(C.rule).stroke().restore();
    doc.image(png, PAGE.m + 5, y + 5, { width: size, height: size });
  }
  const tx = png ? PAGE.m + size + 22 : PAGE.m;
  doc.font("Helvetica-Bold").fontSize(7.5).fillColor(C.ink).text("Verification", tx, y + 6, { lineBreak: false });
  doc.font("Helvetica").fontSize(7.3).fillColor(C.muted)
    .text(caption, tx, y + 18, { width: 140, lineGap: 1.5 }); // narrow: the seal sits to the right
}

/** Signature line block at the bottom-right. */
function drawSignature(doc, issuer, y) {
  const w = 190;
  const x = PAGE.w - PAGE.m - w;
  const sig = resolveLogo(issuer.signaturePath);
  if (sig) {
    try { doc.image(sig, x + 25, y + 2, { fit: [w - 50, 40], align: "center", valign: "bottom" }); } catch { /* unreadable image */ }
  }
  rule(doc, y + 44, { x, w, color: C.body, width: 0.75 });
  if (doc._F) {
    seal(doc, x - 38, y + 38, 31, { fonts: doc._F, name: issuer.name || "", line2: "Finance office", year: String(new Date().getFullYear()), initials: initialsOf(issuer.name || "D"), color: S.green });
  }
  doc.font("Helvetica-Bold").fontSize(8.5).fillColor(C.ink)
    .text(issuer.signatory?.name || "Authorised signatory", x, y + 50, { width: w, align: "center", lineBreak: false });
  doc.font("Helvetica").fontSize(7.5).fillColor(C.muted)
    .text(`${issuer.signatory?.title || "Finance Office"}, ${issuer.name || ""}`, x, y + 62, { width: w, align: "center", lineBreak: false });
}

/* ───────────────────────── INVOICE ───────────────────────── */

async function buildInvoicePdf(invoice, { issuer = getIssuerProfile(), paidWith = null, protect = true } = {}) {
  issuer = { ...getIssuerProfile(), ...(issuer || {}) };
  const primary = housePrimary(issuer.primary);
  const currency = String(pick(invoice, "currency") || "KES").toUpperCase();
  const number = pick(invoice, "invoice_number", "invoiceNumber") || `INV-${invoice?.id ?? ""}`;
  const status = String(pick(invoice, "status") || "issued").toLowerCase();
  const issued = pick(invoice, "issue_date", "issued_at", "invoice_date", "created_at", "createdAt");
  const due = pick(invoice, "due_date", "dueDate");
  const lines = invoiceLines(invoice);
  const t = invoiceTotals(invoice, lines);
  const isPaid = status === "paid";
  const isVoid = status === "void" || status === "voided";

  const billName = pick(invoice, "bill_to_name", "billToName", "billTo.name", "institution_name", "institutionName", "school_name") || "—";
  const billEmail = pick(invoice, "bill_to_email", "billToEmail", "billTo.email", "institution_email");
  const billPhone = pick(invoice, "bill_to_phone", "billToPhone", "billTo.phone", "institution_phone");
  const billAddress = pick(invoice, "bill_to_address", "billTo.address", "institution_address");

  return toBuffer(async (doc) => {
    doc.info.Title = `Invoice ${number}`;
    doc.info.Author = issuer.name;
    doc.info.Subject = `Invoice ${number} — ${billName}`;

    doc._lhBottom = drawLetterhead(doc, issuer);

    let y = drawTitleBlock(doc, {
      title: "INVOICE",
      subtitle: pick(invoice, "invoice_type") === "custom" ? "Tax invoice — services" : "Tax invoice — examination credits",
      status: isVoid ? "VOID" : isPaid ? "PAID" : "PAYMENT DUE",
      statusColor: isVoid ? C.danger : isPaid ? C.success : C.warning,
      primary,
      meta: [
        { label: "Invoice no.", value: number },
        { label: "Issue date", value: fmtDate(issued) },
        { label: "Due date", value: due ? fmtDate(due, { utc: true }) : "On receipt" },
        { label: isPaid ? "Amount paid" : "Amount due", value: money(isVoid ? 0 : t.total, currency), color: isPaid ? C.success : primary },
      ],
    });

    y = drawCards(doc, y + 14, [
      {
        title: "Billed to",
        lines: [
          { text: String(billName), bold: true, size: 10.5 },
          billAddress && { text: String(billAddress) },
          billEmail && { text: String(billEmail) },
          billPhone && { text: String(billPhone) },
        ].filter(Boolean),
      },
      isVoid ? {
        title: "Status",
        tint: true,
        lines: [
          { text: "Cancelled — not payable", bold: true },
          { text: pick(invoice, "void_reason", "voidReason") ? `Reason: ${pick(invoice, "void_reason", "voidReason")}` : "This invoice was voided by Doravo Finance.", muted: true },
        ],
      } : isPaid ? {
        title: "Payment received",
        tint: true,
        lines: [
          { text: "Paid in full — thank you", bold: true },
          paidWith?.method && { text: `Method: ${paidWith.method}` },
          paidWith?.payment_reference && { text: `Transaction reference: ${paidWith.payment_reference}` },
          pick(invoice, "paid_at") && { text: `Paid on ${fmtDate(pick(invoice, "paid_at"))}`, muted: true },
        ].filter(Boolean),
      } : {
        title: "How to pay",
        tint: true,
        lines: [
          issuer.mpesa?.paybill && { text: `M-Pesa Paybill ${issuer.mpesa.paybill}  ·  Account: ${number}`, bold: true },
          issuer.mpesa?.till && { text: `M-Pesa Buy Goods Till ${issuer.mpesa.till}`, bold: !issuer.mpesa?.paybill },
          issuer.bank?.name && { text: `${issuer.bank.name}${issuer.bank.branch ? `, ${issuer.bank.branch}` : ""}` },
          issuer.bank?.accountNumber && { text: `A/C ${issuer.bank.accountNumber}  ·  ${issuer.bank.accountName || issuer.name}` },
          (issuer.bank?.swift || issuer.bank?.code) && {
            text: [issuer.bank.swift && `SWIFT ${issuer.bank.swift}`, issuer.bank.code && `Bank code ${issuer.bank.code}`].filter(Boolean).join("  ·  "),
            muted: true,
          },
          { text: `Quote ${number} as your payment reference.`, muted: true },
        ].filter(Boolean),
      },
    ]);

    y = drawItems(doc, y + 18, lines, currency, primary, issuer);
    y = ensureSpace(doc, y, 150, issuer);

    const rows = [
      { label: "Subtotal", value: money(t.subtotal, currency) },
      { label: t.taxRate ? `VAT / Tax (${qty(t.taxRate)}%)` : "VAT / Tax", value: money(t.tax, currency) },
      { label: "Total", value: money(t.total, currency), strong: true },
    ];
    if (isPaid) {
      rows.push({ label: "Less: amount paid", value: money(t.total, currency), color: C.success });
      rows.push({ label: "Balance due", value: money(0, currency) });
    } else if (!isVoid) {
      rows.push({ label: "Balance due", value: money(t.total, currency), color: primary });
    }
    const tot = drawTotals(doc, y, rows, primary);

    // left of totals: amount in words + notes + terms
    const lw = tot.x - PAGE.m - 20;
    let ly = y + 10;
    label(doc, "Amount in words", PAGE.m, ly);
    doc.font("Helvetica-Bold").fontSize(8.5).fillColor(C.ink).text(amountInWords(t.total, currency), PAGE.m, ly + 12, { width: lw });
    ly = doc.y + 10;
    const notes = pick(invoice, "notes");
    if (notes) {
      label(doc, "Notes", PAGE.m, ly);
      doc.font("Helvetica").fontSize(8.3).fillColor(C.body).text(String(notes), PAGE.m, ly + 12, { width: lw });
      ly = doc.y + 10;
    }
    if (isVoid) {
      const reason = pick(invoice, "void_reason", "voidReason");
      label(doc, "Voided", PAGE.m, ly, { color: C.danger });
      doc.font("Helvetica").fontSize(8.3).fillColor(C.danger)
        .text(`This invoice has been cancelled and is not payable.${reason ? ` Reason: ${reason}` : ""}`, PAGE.m, ly + 12, { width: lw });
      ly = doc.y + 10;
    }
    y = Math.max(tot.y, ly) + 6;

    if (issuer.terms && !isVoid && !isPaid) {
      rule(doc, y);
      label(doc, "Terms", PAGE.m, y + 10);
      doc.font("Helvetica").fontSize(7.8).fillColor(C.muted).text(issuer.terms, PAGE.m, y + 22, { width: CONTENT_W, lineGap: 1.5 });
      y = doc.y;
    }

    // PAID / VOID mark in the open space under the content
    const markY = Math.min(y + 70, PAGE.h - 46 - 130);
    if (isPaid) stamp(doc, "PAID", paidWith?.payment_reference ? `REF ${paidWith.payment_reference}` : fmtDate(pick(invoice, "paid_at") || issued).toUpperCase(), PAGE.w - PAGE.m - 120, markY, C.success);
    if (isVoid) stamp(doc, "VOID", "NOT PAYABLE", PAGE.w - PAGE.m - 120, markY, C.danger);

    // bottom band: QR + signature (own page only if the content ran into it)
    if (Math.max(y, doc.y) > BODY_LIMIT + 6) { doc.addPage(); drawLetterhead(doc, issuer); }
    const by = PAGE.h - 46 - 92;
    if (issuer.showQr !== false) {
      await drawVerification(doc, {
        type: "invoice", number, issuer: issuer.name, billTo: billName, total: t.total, currency, status,
      }, `Scan to check this invoice against ${issuer.name}'s records. Invoice ${number}, ${money(t.total, currency)}.`, by + 6);
    }
    if (issuer.showSignatureLine !== false) drawSignature(doc, issuer, by);

    drawFooter(doc, issuer, issuer.invoiceFooter ?? ISSUER_DEFAULTS.invoiceFooter);
  }, { protect, layers: layersFor(issuer, number, { number, status, total: t.total, billName, lines }) });
}

/* ───────────────────────── RECEIPT ───────────────────────── */

async function buildReceiptPdf(receipt, { issuer = getIssuerProfile(), invoice = null, protect = true } = {}) {
  issuer = { ...getIssuerProfile(), ...(issuer || {}) };
  const primary = housePrimary(issuer.primary);
  const currency = String(pick(receipt, "currency") || pick(invoice, "currency") || "KES").toUpperCase();
  const number = pick(receipt, "receipt_number", "receiptNumber") || `RCT-${receipt?.id ?? ""}`;
  const amount = num(pick(receipt, "amount", "amount_paid", "total_amount"));
  const issued = pick(receipt, "issued_at", "receipt_date", "created_at", "createdAt", "verified_at");
  const method = pick(receipt, "method", "payment_method", "paymentMethod") || "—";
  const reference = pick(receipt, "payment_reference", "paymentReference") || "—";
  const invNumber = pick(receipt, "invoice_number") || pick(invoice, "invoice_number");
  const from = pick(receipt, "received_from", "institution_name", "institutionName", "bill_to_name")
    || pick(invoice, "bill_to_name", "billTo.name", "institution_name") || "—";
  const fromEmail = pick(receipt, "bill_to_email") || pick(invoice, "bill_to_email", "billTo.email");
  const fromPhone = pick(receipt, "bill_to_phone") || pick(invoice, "bill_to_phone", "billTo.phone");
  const notes = pick(receipt, "notes");

  return toBuffer(async (doc) => {
    doc.info.Title = `Receipt ${number}`;
    doc.info.Author = issuer.name;
    doc.info.Subject = `Official receipt ${number} — ${from}`;

    doc._lhBottom = drawLetterhead(doc, issuer);

    let y = drawTitleBlock(doc, {
      title: "OFFICIAL RECEIPT",
      subtitle: "Payment received with thanks",
      status: "PAID",
      statusColor: C.success,
      primary,
      meta: [
        { label: "Receipt no.", value: number },
        { label: "Date", value: fmtDate(issued) },
        { label: "Payment method", value: method },
        { label: "Reference", value: reference },
      ],
    });

    // amount received hero
    y += 14;
    const hh = 62;
    doc.save().roundedRect(PAGE.m, y, CONTENT_W, hh, 8).fillAndStroke(lighten(primary, 0.94), lighten(primary, 0.75)).restore();
    label(doc, "Amount received", PAGE.m + 16, y + 12);
    doc.font("Helvetica-Bold").fontSize(22).fillColor(primary).text(money(amount, currency), PAGE.m + 16, y + 26, { lineBreak: false });
    doc.font("Helvetica-Oblique").fontSize(8.3).fillColor(C.body)
      .text(amountInWords(amount, currency), PAGE.m + 250, y + 22, { width: CONTENT_W - 266, align: "right" });
    y += hh;

    y = drawCards(doc, y + 14, [
      {
        title: "Received from",
        lines: [
          { text: String(from), bold: true, size: 10.5 },
          fromEmail && { text: String(fromEmail) },
          fromPhone && { text: String(fromPhone) },
        ].filter(Boolean),
      },
      {
        title: "Payment details",
        tint: true,
        lines: [
          { text: `Method: ${method}` },
          { text: `Transaction reference: ${reference}` },
          { text: invNumber ? `Settles invoice: ${invNumber}` : "Not linked to an invoice", bold: !!invNumber },
          notes && { text: String(notes), muted: true },
        ].filter(Boolean),
      },
    ]);

    // what it was for
    y += 18;
    let lines;
    if (invoice) {
      lines = invoiceLines(invoice);
    } else {
      const cq = num(pick(receipt, "credit_quantity"));
      lines = [{
        description: cq ? "Examination credits" : "Payment received",
        detail: cq ? "" : "Payment on account.",
        quantity: cq || 1,
        unitPrice: cq ? amount / cq : amount,
        amount,
      }];
    }
    y = drawItems(doc, y, lines, currency, primary, issuer);
    y = ensureSpace(doc, y, 120, issuer);

    const rows = [];
    if (invoice) {
      const t = invoiceTotals(invoice, lines);
      rows.push({ label: "Invoice total", value: money(t.total, currency) });
      rows.push({ label: "Amount received", value: money(amount, currency), strong: true });
      const bal = Math.max(0, t.total - amount);
      rows.push({ label: "Balance", value: money(bal, currency), color: bal > 0.004 ? C.warning : C.success });
    } else {
      rows.push({ label: "Amount received", value: money(amount, currency), strong: true });
    }
    const tot = drawTotals(doc, y, rows, primary);

    const lw = tot.x - PAGE.m - 20;
    let ly = y + 10;
    label(doc, "Status", PAGE.m, ly);
    doc.font("Helvetica-Bold").fontSize(9).fillColor(C.success)
      .text(invoice && Math.max(0, invoiceTotals(invoice, lines).total - amount) > 0.004 ? "Part payment received" : "Paid in full", PAGE.m, ly + 12, { width: lw });
    ly = doc.y + 10;
    const thanks = issuer.receiptNote ?? ISSUER_DEFAULTS.receiptNote;
    if (thanks) {
      doc.font("Helvetica").fontSize(8).fillColor(C.muted)
        .text(thanks, PAGE.m, ly, { width: lw, lineGap: 1.5 });
    }

    stamp(doc, "PAID", fmtDate(issued).toUpperCase(), PAGE.w - PAGE.m - 120, Math.min(Math.max(doc.y, y + 60) + 70, PAGE.h - 46 - 130), C.success);

    if (doc.y > BODY_LIMIT + 6) { doc.addPage(); drawLetterhead(doc, issuer); }
    const by = PAGE.h - 46 - 92;
    if (issuer.showQr !== false) {
      await drawVerification(doc, {
        type: "receipt", number, issuer: issuer.name, from, amount, currency, reference, invoice: invNumber || null,
      }, `Scan to check this receipt against ${issuer.name}'s records. Receipt ${number}, ${money(amount, currency)}.`, by + 6);
    }
    if (issuer.showSignatureLine !== false) drawSignature(doc, issuer, by);

    drawFooter(doc, issuer, issuer.receiptFooter ?? ISSUER_DEFAULTS.receiptFooter);
  }, { protect, layers: layersFor(issuer, number, { number, amount, from, reference, invNumber }) });
}

module.exports = {
  buildInvoicePdf,
  buildReceiptPdf,
  getIssuerProfile,
  getBaseIssuerProfile,
  applySavedProfile,
  amountInWords,
  ISSUER_DEFAULTS,
};
