/* =========================================================================
   OFFLINE EXAMS - crypto helpers (Node built-ins only)

   PAPER PACK  The paper a student downloads in the morning is encrypted
               with a key derived from the exam's own password
               (PBKDF2-SHA256 -> AES-256-GCM). The password never leaves
               the server and is never stored on the laptop, so the paper
               cannot be read until the invigilator reads the password out.
               The browser decrypts it with WebCrypto (same parameters).

   SYNC TICKET HMAC-signed { tenant, student, papers, expiry } handed out
               with the pack. The upload after the last paper uses it
               instead of the 1-day login token, so a late upload works.

   STUDENT PASS RSA-signed with the school CA key. The invigilator laptop
               only holds the CA certificate (public), so it can check that
               a heartbeat really belongs to that student, offline.
========================================================================= */
const crypto = require("crypto");

const PBKDF2_ITERATIONS = 150000;

const b64u = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64u = (s) => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");

const normalizePassword = (pw) => String(pw == null ? "" : pw).trim();

function encryptPack(obj, password, { iterations = PBKDF2_ITERATIONS } = {}) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(Buffer.from(normalizePassword(password), "utf8"), salt, iterations, 32, "sha256");
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(obj), "utf8")), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    alg: "PBKDF2-SHA256/AES-256-GCM",
    iter: iterations,
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    ct: Buffer.concat([ct, tag]).toString("base64"), // WebCrypto expects the tag appended
  };
}

// Used by tests (and handy for support): the browser does the same with WebCrypto.
function decryptPack(pack, password) {
  const key = crypto.pbkdf2Sync(Buffer.from(normalizePassword(password), "utf8"), Buffer.from(pack.salt, "base64"), pack.iter, 32, "sha256");
  const raw = Buffer.from(pack.ct, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(pack.iv, "base64"));
  decipher.setAuthTag(raw.slice(raw.length - 16));
  const pt = Buffer.concat([decipher.update(raw.slice(0, raw.length - 16)), decipher.final()]);
  return JSON.parse(pt.toString("utf8"));
}

const secret = () => String(process.env.OFFLINE_EXAMS_SECRET || process.env.JWT_SECRET || "doravo_core_secret");

function signTicket(payload) {
  const body = b64u(JSON.stringify(payload));
  const sig = b64u(crypto.createHmac("sha256", secret()).update("offline-ticket." + body).digest());
  return `${body}.${sig}`;
}

function verifyTicket(token, now = Date.now()) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig) return null;
  const expected = b64u(crypto.createHmac("sha256", secret()).update("offline-ticket." + body).digest());
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try { payload = JSON.parse(fromB64u(body).toString("utf8")); } catch { return null; }
  if (!payload || (payload.exp && now > payload.exp)) return null;
  return payload;
}

function signPass(payload, caPrivateKeyPem) {
  const body = b64u(JSON.stringify(payload));
  const sig = b64u(crypto.sign("sha256", Buffer.from("offline-pass." + body), caPrivateKeyPem));
  return `${body}.${sig}`;
}

function verifyPass(token, caCertOrPublicKeyPem, now = Date.now()) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig) return null;
  let ok = false;
  try {
    const key = /BEGIN CERTIFICATE/.test(caCertOrPublicKeyPem)
      ? new crypto.X509Certificate(caCertOrPublicKeyPem).publicKey
      : caCertOrPublicKeyPem;
    ok = crypto.verify("sha256", Buffer.from("offline-pass." + body), key, fromB64u(sig));
  } catch { ok = false; }
  if (!ok) return null;
  let payload;
  try { payload = JSON.parse(fromB64u(body).toString("utf8")); } catch { return null; }
  if (!payload || (payload.exp && now > payload.exp)) return null;
  return payload;
}

const hashToken = (raw) => crypto.createHash("sha256").update(String(raw)).digest("hex");
const randomToken = (bytes = 32) => b64u(crypto.randomBytes(bytes));

/* The CA private key is stored in the school's database encrypted with a key
   derived from OFFLINE_EXAMS_SECRET (falls back to JWT_SECRET). */
function sealSecret(plain) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(secret(), salt, 32);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(Buffer.from(plain, "utf8")), c.final(), c.getAuthTag()]);
  return `v1.${salt.toString("base64")}.${iv.toString("base64")}.${ct.toString("base64")}`;
}

function openSecret(sealed) {
  const [v, s, i, c] = String(sealed || "").split(".");
  if (v !== "v1") throw new Error("Unknown sealed format");
  const key = crypto.scryptSync(secret(), Buffer.from(s, "base64"), 32);
  const raw = Buffer.from(c, "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(i, "base64"));
  d.setAuthTag(raw.slice(raw.length - 16));
  return Buffer.concat([d.update(raw.slice(0, raw.length - 16)), d.final()]).toString("utf8");
}

module.exports = {
  PBKDF2_ITERATIONS, encryptPack, decryptPack, normalizePassword,
  signTicket, verifyTicket, signPass, verifyPass,
  hashToken, randomToken, sealSecret, openSecret, b64u, fromB64u,
};
