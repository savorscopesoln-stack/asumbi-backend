const store = require("../services/issuerProfile.service");
const {
  buildInvoicePdf, buildReceiptPdf, getIssuerProfile, getBaseIssuerProfile, applySavedProfile,
} = require("../utils/financeDocuments");

/* =========================================================================
   FINANCE — ISSUER PROFILE (invoice & receipt details)
   ─────────────────────────────────────────────────────────────────────
   Platform-wide settings, so there is no :tenantKey here. Mounted behind
   the same protect + financeOnly guards as the rest of routes/finance.js
   (see routes/financeIssuer.routes.js).

     GET    /finance/issuer-profile                 -> current details
     PUT    /finance/issuer-profile                 -> save details (JSON)
     GET    /finance/issuer-profile/:kind           -> logo | signature image
     POST   /finance/issuer-profile/:kind           -> upload (raw PNG/JPG body)
     DELETE /finance/issuer-profile/:kind           -> remove image
     GET    /finance/issuer-profile/letterhead      -> Word letterhead (.docx) from the saved details
     POST   /finance/issuer-profile/preview/:type   -> sample invoice | receipt PDF, or letterhead
                                                       .docx, built from unsaved form values
========================================================================= */

const PLACEHOLDER = /\[[^\]]+\]/; // "[KRA PIN]" etc. from the built-in defaults

const blankPlaceholder = (v) => (typeof v === "string" && PLACEHOLDER.test(v) ? "" : v ?? "");

/** Effective profile shaped for the form (no server paths, no "[placeholders]"). */
function formValues(issuer) {
  const b = issuer.bank || {};
  const m = issuer.mpesa || {};
  const s = issuer.signatory || {};
  return {
    name: blankPlaceholder(issuer.name),
    tagline: blankPlaceholder(issuer.tagline),
    addressLines: (issuer.addressLines || []).filter((l) => !PLACEHOLDER.test(l)),
    phone: blankPlaceholder(issuer.phone),
    email: blankPlaceholder(issuer.email),
    website: blankPlaceholder(issuer.website),
    taxPin: blankPlaceholder(issuer.taxPin),
    regNo: blankPlaceholder(issuer.regNo),
    vatNo: blankPlaceholder(issuer.vatNo),
    bank: {
      name: blankPlaceholder(b.name),
      branch: blankPlaceholder(b.branch),
      accountName: blankPlaceholder(b.accountName),
      accountNumber: blankPlaceholder(b.accountNumber),
      swift: blankPlaceholder(b.swift),
      code: blankPlaceholder(b.code),
    },
    mpesa: { paybill: blankPlaceholder(m.paybill), till: blankPlaceholder(m.till) },
    signatory: { name: blankPlaceholder(s.name), title: blankPlaceholder(s.title) },
    primary: issuer.primary || "#8B1E2D",
    terms: blankPlaceholder(issuer.terms),
    receiptNote: blankPlaceholder(issuer.receiptNote),
    invoiceFooter: blankPlaceholder(issuer.invoiceFooter),
    receiptFooter: blankPlaceholder(issuer.receiptFooter),
    showQr: issuer.showQr !== false,
    showSignatureLine: issuer.showSignatureLine !== false,
    logoIncludesName: Boolean(issuer.logoIncludesName),
  };
}

function snapshot() {
  const saved = store.readSavedProfile();
  return {
    success: true,
    profile: formValues(getIssuerProfile()),
    images: {
      logo: Boolean(store.imagePath("logo")),
      signature: Boolean(store.imagePath("signature")),
      updatedAt: saved?.imagesUpdatedAt || null,
    },
    saved: Boolean(saved && saved.name),
    updatedAt: saved?.updatedAt || null,
    updatedBy: saved?.updatedBy || null,
  };
}

function fail(res, err, fallback) {
  if (err && (err.name === "ProfileError" || err.statusCode)) {
    return res.status(err.statusCode || 400).json({ success: false, message: err.message });
  }
  if (err && err.type === "entity.too.large") {
    return res.status(413).json({ success: false, message: "Image is larger than 2 MB." });
  }
  console.error(`FINANCE ISSUER PROFILE ERROR (${fallback}):`, err);
  return res.status(500).json({ success: false, message: fallback });
}

const actorOf = (req) => ({ id: req.user?.id, name: req.user?.name || req.user?.fullName, email: req.user?.email });

/* ---------------- details ---------------- */

const getProfile = async (req, res) => {
  try {
    res.json(snapshot());
  } catch (err) {
    fail(res, err, "Server error loading invoice details");
  }
};

const updateProfile = async (req, res) => {
  try {
    store.saveProfile(req.body?.profile || req.body || {}, actorOf(req));
    res.json({ ...snapshot(), message: "Invoice and receipt details saved." });
  } catch (err) {
    fail(res, err, "Server error saving invoice details");
  }
};

/* ---------------- images ---------------- */

const getImage = async (req, res) => {
  try {
    const file = store.imagePath(req.params.kind);
    if (!file) return res.status(404).json({ success: false, message: "No image uploaded." });
    res.setHeader("Cache-Control", "no-store");
    return res.sendFile(file);
  } catch (err) {
    return fail(res, err, "Server error loading image");
  }
};

const uploadImage = async (req, res) => {
  try {
    if (!Buffer.isBuffer(req.body)) {
      return res.status(400).json({
        success: false,
        message: "No image received. Upload a PNG or JPG file (Content-Type image/png or image/jpeg).",
      });
    }
    store.saveImage(req.params.kind, req.body, actorOf(req));
    res.json({ ...snapshot(), message: req.params.kind === "logo" ? "Logo uploaded." : "Signature uploaded." });
  } catch (err) {
    fail(res, err, "Server error uploading image");
  }
};

const deleteImage = async (req, res) => {
  try {
    store.removeImage(req.params.kind, actorOf(req));
    res.json({ ...snapshot(), message: req.params.kind === "logo" ? "Logo removed." : "Signature removed." });
  } catch (err) {
    fail(res, err, "Server error removing image");
  }
};

/* ---------------- Word letterhead ---------------- */

// Loaded lazily so the API still boots if `npm i docx` hasn't been run yet.
function letterheadLib() {
  try {
    return require("../utils/letterheadDocx");
  } catch (err) {
    if (err && err.code === "MODULE_NOT_FOUND" && /'docx'/.test(err.message)) {
      const e = new Error("Word letterheads need the docx package on the server. Run `npm i docx` in the backend and redeploy.");
      e.statusCode = 501;
      throw e;
    }
    throw err;
  }
}

async function sendLetterhead(res, issuer, fileName) {
  const { buildLetterheadDocx, letterheadFileName } = letterheadLib();
  const buf = await buildLetterheadDocx(issuer);
  const name = (fileName || letterheadFileName(issuer)).replace(/[^A-Za-z0-9._-]/g, "_");
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  res.setHeader("Content-Disposition", require("../utils/contentDisposition").attachment(name, "document.pdf"));
  res.setHeader("Content-Length", buf.length);
  res.setHeader("Cache-Control", "no-store");
  res.send(buf);
}

const downloadLetterhead = async (req, res) => {
  try {
    await sendLetterhead(res, getIssuerProfile());
  } catch (err) {
    fail(res, err, "Server error building the letterhead");
  }
};

/* ---------------- sample PDFs (preview before saving) ---------------- */

function sampleDocs() {
  const today = new Date();
  const iso = (d) => d.toISOString().slice(0, 10);
  const due = new Date(today.getTime() + 14 * 86400000);
  const year = today.getFullYear();
  const invoice = {
    id: 0,
    invoice_number: `INV-${year}-0000`,
    invoice_type: "custom",
    items_json: JSON.stringify([
      { description: "Examination credits (250 candidates)", quantity: 250, unitPrice: 350 },
      { description: "Setup and onboarding", quantity: 1, unitPrice: 15000 },
    ]),
    tax_rate: 16,
    currency: "KES",
    status: "issued",
    issue_date: iso(today),
    due_date: iso(due),
    notes: "Sample invoice — generated to preview your letterhead details.",
    bill_to_name: "Sample Institution",
    bill_to_email: "accounts@sample.ac.ke",
    bill_to_phone: "0700 000 000",
  };
  const receipt = {
    id: 0,
    receipt_number: `RCT-${year}-0000`,
    payment_reference: "SAMPLE12345",
    method: "M-Pesa",
    amount: 118900,
    currency: "KES",
    issued_at: today.toISOString(),
    invoice_id: 0,
    invoice_number: invoice.invoice_number,
    institution_name: "Sample Institution",
  };
  return { invoice, receipt };
}

const previewPdf = async (req, res) => {
  try {
    const { type } = req.params;
    if (!["invoice", "receipt", "letterhead"].includes(type)) return res.status(404).json({ success: false, message: "Unknown document type." });
    const draft = store.sanitizeProfile(req.body?.profile || req.body || {});
    const issuer = applySavedProfile(getBaseIssuerProfile(), draft, {
      logo: store.imagePath("logo"),
      signature: store.imagePath("signature"),
    });
    if (type === "letterhead") return sendLetterhead(res, issuer);
    const { invoice, receipt } = sampleDocs();
    const pdf = type === "invoice"
      ? await buildInvoicePdf(invoice, { issuer })
      : await buildReceiptPdf(receipt, { issuer, invoice: { ...invoice, status: "paid" } });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="sample-${type}.pdf"`);
    res.setHeader("Content-Length", pdf.length);
    res.send(pdf);
  } catch (err) {
    fail(res, err, "Server error building the sample PDF");
  }
};

module.exports = { getProfile, updateProfile, getImage, uploadImage, deleteImage, previewPdf, downloadLetterhead };
