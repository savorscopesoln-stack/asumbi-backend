/* =========================================================================
   OFFLINE EXAMS - minimal X.509 certificate builder (no npm packages)
   -------------------------------------------------------------------------
   The school gets ONE certificate authority (CA). Its certificate is what
   Windows laptops install once (install-certificate.cmd) and what the
   exam-day .seb file embeds for SEB on macOS. Each invigilator laptop then
   asks the server for a short-lived server certificate for its own Wi-Fi
   addresses, signed by that CA, so SEB trusts https://<laptop-ip>:8443.

   Node can sign bytes (crypto.sign) but cannot build certificates, so this
   file writes the DER structure by hand. Only what a TLS server / CA
   certificate needs is implemented: RSA keys, SHA-256 signatures, subject
   CN/O, validity, basicConstraints, keyUsage, extKeyUsage, subjectAltName
   (DNS + IP), subject/authority key identifiers.
========================================================================= */
const crypto = require("crypto");

/* ---------------- DER primitives ---------------- */
function len(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const seq = (...items) => tlv(0x30, Buffer.concat(items));
const set = (...items) => tlv(0x31, Buffer.concat(items));
const ctx = (n, body, constructed = true) => tlv((constructed ? 0xa0 : 0x80) | n, body);
const nul = () => Buffer.from([0x05, 0x00]);
const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
const octet = (b) => tlv(0x04, b);
const utf8 = (s) => tlv(0x0c, Buffer.from(String(s), "utf8"));
const bitString = (b) => tlv(0x03, Buffer.concat([Buffer.from([0x00]), b]));

function intBuf(buf) {
  let b = Buffer.from(buf);
  while (b.length > 1 && b[0] === 0x00 && !(b[1] & 0x80)) b = b.slice(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0x00]), b]);
  return tlv(0x02, b);
}
const int = (n) => {
  const bytes = [];
  let v = n;
  do { bytes.unshift(v & 0xff); v = Math.floor(v / 256); } while (v > 0);
  return intBuf(Buffer.from(bytes));
};

function oid(str) {
  const parts = str.split(".").map(Number);
  const out = [40 * parts[0] + parts[1]];
  for (const p of parts.slice(2)) {
    const stack = [p & 0x7f];
    let v = Math.floor(p / 128);
    while (v > 0) { stack.unshift((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
    out.push(...stack);
  }
  return tlv(0x06, Buffer.from(out));
}

function time(d) {
  const pad = (n) => String(n).padStart(2, "0");
  const y = d.getUTCFullYear();
  const body = `${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  // RFC 5280: UTCTime up to 2049, GeneralizedTime from 2050.
  return y < 2050 ? tlv(0x17, Buffer.from(String(y).slice(2) + body)) : tlv(0x18, Buffer.from(String(y) + body));
}

const OID = {
  sha256WithRSA: "1.2.840.113549.1.1.11",
  cn: "2.5.4.3",
  o: "2.5.4.10",
  ou: "2.5.4.11",
  basicConstraints: "2.5.29.19",
  keyUsage: "2.5.29.15",
  extKeyUsage: "2.5.29.37",
  subjectAltName: "2.5.29.17",
  subjectKeyId: "2.5.29.14",
  authorityKeyId: "2.5.29.35",
  serverAuth: "1.3.6.1.5.5.7.3.1",
};

function name({ cn, o, ou }) {
  const rdns = [];
  if (o) rdns.push(set(seq(oid(OID.o), utf8(o))));
  if (ou) rdns.push(set(seq(oid(OID.ou), utf8(ou))));
  if (cn) rdns.push(set(seq(oid(OID.cn), utf8(cn))));
  return seq(...rdns);
}

const ext = (id, critical, value) =>
  critical ? seq(oid(id), bool(true), octet(value)) : seq(oid(id), octet(value));

// keyUsage bits: digitalSignature(0) keyEncipherment(2) keyCertSign(5) cRLSign(6)
function keyUsageBits(bits) {
  let v = 0;
  for (const b of bits) v |= 0x80 >> b;
  const unused = (() => { for (let i = 7; i >= 0; i--) if (v & (1 << (7 - i))) return 7 - i; return 0; })();
  return tlv(0x03, Buffer.from([unused, v]));
}

function ipBytes(ip) {
  const p = String(ip).split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return Buffer.from(p);
}

// Accepts a PEM string, a public KeyObject or a private key (its public half is used).
const spkiDer = (key) => {
  const obj = key instanceof crypto.KeyObject ? (key.type === "public" ? key : crypto.createPublicKey(key)) : crypto.createPublicKey(key);
  return obj.export({ type: "spki", format: "der" });
};

// SHA-1 of the subjectPublicKey BIT STRING contents (RFC 5280 method 1)
function keyId(publicKey) {
  const der = spkiDer(publicKey);
  // SubjectPublicKeyInfo ::= SEQUENCE { algorithm, subjectPublicKey BIT STRING }
  // Walk: outer SEQ -> skip algorithm SEQ -> BIT STRING.
  let i = 0;
  const readLen = () => {
    let l = der[i++];
    if (l & 0x80) { const n = l & 0x7f; l = 0; for (let k = 0; k < n; k++) l = (l << 8) | der[i++]; }
    return l;
  };
  i++; readLen(); // outer SEQUENCE
  i++; const algLen = readLen(); i += algLen; // algorithm
  i++; const bsLen = readLen(); // BIT STRING
  const bits = der.slice(i + 1, i + bsLen); // skip "unused bits" byte
  return crypto.createHash("sha1").update(bits).digest();
}

/**
 * Build and sign a certificate.
 * opts: { subject:{cn,o,ou}, issuer:{cn,o,ou}, publicKey, signingKey, issuerPublicKey,
 *         notBefore, notAfter, isCA, dns:[], ips:[], serial? }
 * Returns PEM string.
 */
function buildCertificate(opts) {
  const serial = opts.serial || (() => { const b = crypto.randomBytes(16); b[0] &= 0x7f; return b; })();
  const sigAlg = seq(oid(OID.sha256WithRSA), nul());
  const exts = [];
  if (opts.isCA) {
    exts.push(ext(OID.basicConstraints, true, seq(bool(true), int(0))));
    exts.push(ext(OID.keyUsage, true, keyUsageBits([0, 5, 6])));
  } else {
    exts.push(ext(OID.basicConstraints, true, seq()));
    exts.push(ext(OID.keyUsage, true, keyUsageBits([0, 2])));
    exts.push(ext(OID.extKeyUsage, false, seq(oid(OID.serverAuth))));
    const gn = [];
    for (const d of opts.dns || []) gn.push(tlv(0x82, Buffer.from(String(d), "ascii")));
    for (const ip of opts.ips || []) { const b = ipBytes(ip); if (b) gn.push(tlv(0x87, b)); }
    if (gn.length) exts.push(ext(OID.subjectAltName, false, seq(...gn)));
  }
  exts.push(ext(OID.subjectKeyId, false, octet(keyId(opts.publicKey))));
  exts.push(ext(OID.authorityKeyId, false, seq(ctx(0, keyId(opts.issuerPublicKey || opts.publicKey), false))));

  const tbs = seq(
    ctx(0, int(2)), // v3
    intBuf(serial),
    sigAlg,
    name(opts.issuer),
    seq(time(opts.notBefore), time(opts.notAfter)),
    name(opts.subject),
    spkiDer(opts.publicKey),
    ctx(3, seq(...exts))
  );
  const signature = crypto.sign("sha256", tbs, opts.signingKey);
  const der = seq(tbs, sigAlg, bitString(signature));
  return derToPem(der);
}

const derToPem = (der) =>
  `-----BEGIN CERTIFICATE-----\n${der.toString("base64").match(/.{1,64}/g).join("\n")}\n-----END CERTIFICATE-----\n`;
const pemToDer = (pem) =>
  Buffer.from(String(pem).replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""), "base64");

const genRsa = () =>
  crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

module.exports = { buildCertificate, derToPem, pemToDer, genRsa, ipBytes, keyId };
