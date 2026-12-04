/**
 * Receipt verification codes — 12 random characters from a 31-letter alphabet with no
 * look-alikes (no 0 O 1 I L), printed as XXXX-XXXX-XXXX. ~59 bits, so the public lookup
 * (routes/feesVerify.js, rate-limited) cannot be brute-forced. Stored once per payment
 * (fee_payments.verify_code) the first time a receipt is printed and never changed.
 */
const crypto = require("crypto");

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const LEN = 12;

function newVerifyCode() {
  const bytes = crypto.randomBytes(LEN * 2);
  let out = "";
  for (let i = 0; out.length < LEN && i < bytes.length; i++) {
    const b = bytes[i];
    if (b < 248) out += ALPHABET[b % 31]; // 248 = 8 * 31: rejection sampling keeps it uniform
  }
  while (out.length < LEN) out += ALPHABET[crypto.randomInt(31)];
  return out;
}

/** "xk7m-q2pa 9rtd" -> "XK7MQ2PA9RTD", or null when it can't be a code. */
function normalizeVerifyCode(v) {
  const s = String(v || "").toUpperCase().replace(/[\s-]/g, "");
  return s.length === LEN && [...s].every((c) => ALPHABET.includes(c)) ? s : null;
}

const formatVerifyCode = (c) => (c ? String(c).replace(/(.{4})(?=.)/g, "$1-") : "");

module.exports = { newVerifyCode, normalizeVerifyCode, formatVerifyCode, ALPHABET };
