/* =========================================================================
   ISSUER PROFILE — the company details printed on invoices & receipts
   ─────────────────────────────────────────────────────────────────────
   Finance edits these from the Finance dashboard ("Invoice & receipt
   details"). They are platform-wide (Doravo is the issuer for every
   institution), so they are NOT stored in a tenant database: they live in
   a small JSON file plus the uploaded logo / signature images.

     <storage>/issuer-profile.json
     <storage>/logo.png | logo.jpg
     <storage>/signature.png | signature.jpg

   <storage> defaults to backend/storage/finance and can be moved with
   FINANCE_STORAGE_DIR (point it at a persistent / shared volume when the
   API runs on more than one server or in a container).

   Precedence when a PDF is built (see utils/financeDocuments.js):
     saved profile  >  FINANCE_* environment variables  >  built-in defaults
   A field saved as an empty string is deliberately printed as nothing.
========================================================================= */

const fs = require("fs");
const path = require("path");

const STORAGE_DIR = process.env.FINANCE_STORAGE_DIR
  ? path.resolve(process.env.FINANCE_STORAGE_DIR)
  : path.resolve(__dirname, "..", "storage", "finance");
const PROFILE_FILE = path.join(STORAGE_DIR, "issuer-profile.json");

const IMAGE_KINDS = ["logo", "signature"];
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

class ProfileError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "ProfileError";
    this.statusCode = statusCode;
  }
}

/* ---------- field schema (single source of truth for validation) ---------- */

// [key path, max length]
const TEXT_FIELDS = [
  ["name", 120],
  ["tagline", 120],
  ["phone", 60],
  ["email", 120],
  ["website", 120],
  ["taxPin", 40],
  ["regNo", 60],
  ["vatNo", 40],
  ["bank.name", 80],
  ["bank.branch", 80],
  ["bank.accountName", 120],
  ["bank.accountNumber", 40],
  ["bank.swift", 20],
  ["bank.code", 20],
  ["mpesa.paybill", 20],
  ["mpesa.till", 20],
  ["signatory.name", 80],
  ["signatory.title", 80],
  ["terms", 900],
  ["receiptNote", 600],
  ["invoiceFooter", 200],
  ["receiptFooter", 200],
];

const getAt = (obj, key) => key.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
const setAt = (obj, key, value) => {
  const parts = key.split(".");
  let o = obj;
  parts.slice(0, -1).forEach((k) => { if (!o[k] || typeof o[k] !== "object") o[k] = {}; o = o[k]; });
  o[parts[parts.length - 1]] = value;
};

const clean = (v, max) => String(v ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim().slice(0, max);

/** Validate + normalise user input. Unknown keys are dropped. */
function sanitizeProfile(input = {}) {
  const out = {};
  TEXT_FIELDS.forEach(([key, max]) => {
    const v = getAt(input, key);
    if (v !== undefined) setAt(out, key, clean(v, max));
  });

  if (input.addressLines !== undefined) {
    const raw = Array.isArray(input.addressLines) ? input.addressLines : String(input.addressLines || "").split(/\r?\n/);
    out.addressLines = raw.map((l) => clean(l, 120)).filter(Boolean).slice(0, 4);
  }

  if (input.primary !== undefined) {
    const c = String(input.primary || "").trim();
    if (c && !/^#[0-9a-fA-F]{6}$/.test(c)) throw new ProfileError("Brand colour must be a hex colour such as #8B1E2D.");
    if (c) out.primary = c.toUpperCase();
  }

  if (input.showQr !== undefined) out.showQr = Boolean(input.showQr);
  if (input.showSignatureLine !== undefined) out.showSignatureLine = Boolean(input.showSignatureLine);
  if (input.logoIncludesName !== undefined) out.logoIncludesName = Boolean(input.logoIncludesName);

  if (out.name !== undefined && !out.name) throw new ProfileError("Company name is required.");
  if (out.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out.email)) throw new ProfileError("Enter a valid email address.");
  return out;
}

/* ---------- storage ---------- */

let cache = { mtime: -1, data: null };

function ensureDir() {
  fs.mkdirSync(STORAGE_DIR, { recursive: true });
}

/** Saved profile (or null). Synchronous + mtime-cached so PDF builds stay cheap. */
function readSavedProfile() {
  let stat;
  try { stat = fs.statSync(PROFILE_FILE); } catch { cache = { mtime: -1, data: null }; return null; }
  if (stat.mtimeMs === cache.mtime && cache.data) return cache.data;
  try {
    const data = JSON.parse(fs.readFileSync(PROFILE_FILE, "utf8"));
    cache = { mtime: stat.mtimeMs, data };
    return data;
  } catch (err) {
    console.error("FINANCE ISSUER PROFILE: could not read", PROFILE_FILE, err.message);
    return null;
  }
}

function writeAtomic(file, contents) {
  ensureDir();
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, contents);
  fs.renameSync(tmp, file);
}

function writeProfile(data) {
  writeAtomic(PROFILE_FILE, JSON.stringify(data, null, 2));
  cache = { mtime: -1, data: null };
}

/** Replace the editable fields. Image metadata is kept. */
function saveProfile(input, actor = {}) {
  const fields = sanitizeProfile(input);
  const prev = readSavedProfile() || {};
  const next = {
    ...fields,
    logoFile: prev.logoFile || null,
    signatureFile: prev.signatureFile || null,
    imagesUpdatedAt: prev.imagesUpdatedAt || null,
    updatedAt: new Date().toISOString(),
    updatedBy: actor.name || actor.email || (actor.id != null ? String(actor.id) : null),
  };
  writeProfile(next);
  return next;
}

/* ---------- images ---------- */

function detectImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return null;
  if (buffer.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: "png", mime: "image/png" };
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return { ext: "jpg", mime: "image/jpeg" };
  return null;
}

function assertKind(kind) {
  if (!IMAGE_KINDS.includes(kind)) throw new ProfileError("Unknown image type.", 404);
}

function imagePath(kind) {
  assertKind(kind);
  const saved = readSavedProfile();
  const file = saved && saved[`${kind}File`];
  if (!file) return null;
  const full = path.join(STORAGE_DIR, path.basename(file));
  try { return fs.statSync(full).isFile() ? full : null; } catch { return null; }
}

function saveImage(kind, buffer, actor = {}) {
  assertKind(kind);
  if (!buffer || !buffer.length) throw new ProfileError("No image received. Choose a PNG or JPG file.");
  if (buffer.length > MAX_IMAGE_BYTES) throw new ProfileError("Image is larger than 2 MB.", 413);
  const type = detectImage(buffer);
  // pdfkit can only embed PNG and JPEG
  if (!type) throw new ProfileError("Use a PNG or JPG image (SVG, WebP and GIF cannot be printed on PDFs).", 415);

  ensureDir();
  ["png", "jpg"].forEach((ext) => {
    if (ext !== type.ext) { try { fs.unlinkSync(path.join(STORAGE_DIR, `${kind}.${ext}`)); } catch { /* none */ } }
  });
  const fileName = `${kind}.${type.ext}`;
  writeAtomic(path.join(STORAGE_DIR, fileName), buffer);

  const prev = readSavedProfile() || {};
  writeProfile({
    ...prev,
    [`${kind}File`]: fileName,
    imagesUpdatedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    updatedBy: actor.name || actor.email || (actor.id != null ? String(actor.id) : prev.updatedBy || null),
  });
  return fileName;
}

function removeImage(kind, actor = {}) {
  assertKind(kind);
  ["png", "jpg"].forEach((ext) => { try { fs.unlinkSync(path.join(STORAGE_DIR, `${kind}.${ext}`)); } catch { /* none */ } });
  const prev = readSavedProfile();
  if (prev) {
    writeProfile({
      ...prev,
      [`${kind}File`]: null,
      imagesUpdatedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      updatedBy: actor.name || actor.email || (actor.id != null ? String(actor.id) : prev.updatedBy || null),
    });
  }
}

module.exports = {
  STORAGE_DIR,
  ProfileError,
  TEXT_FIELDS,
  sanitizeProfile,
  readSavedProfile,
  saveProfile,
  saveImage,
  removeImage,
  imagePath,
  detectImage,
  MAX_IMAGE_BYTES,
};
