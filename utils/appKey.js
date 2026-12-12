/* =========================================================================
   APP SIGN-IN KEY (update 77, Android app 1.6.0) — the checks, without Express.

   A web page inside the Android app cannot use website passkeys (an Android WebView
   has no WebAuthn), which is why "Sign in with fingerprint / face" never worked in the app.
   The app does the same thing itself instead:
     • it makes a key pair inside the phone's secure hardware (Android Keystore). The
       private key never leaves the phone and can only be used for a few seconds after a
       fingerprint, a face scan Android rates "strong", or the phone's PIN / pattern;
     • the server keeps only the PUBLIC key, in the same UserPasskeys table as website
       passkeys (credentialId "app:<key id>"), so the profile's device list, "Remove",
       and an admin password reset (which deletes the account's passkeys) all cover it;
     • to sign in, the server sends a one-time challenge and the app signs it after the scan.

   The text the phone signs says what it is for, so a signature made to turn the key on
   can never be used to sign in, or the other way round:
       doravo-app-key|<purpose>|<challenge>      purpose: register | login | reauth
   Signatures: ECDSA P-256 with SHA-256 (DER), public keys: X.509 SubjectPublicKeyInfo (DER), base64.
========================================================================= */
const crypto = require("crypto");

const PREFIX = "app:";
const KEY_ID_RX = /^[A-Za-z0-9_-]{16,64}$/;
const TRANSPORT = "android-app";

const message = (purpose, ch) => `doravo-app-key|${purpose}|${ch}`;
const credentialIdOf = (keyId) => PREFIX + keyId;
const isAppCredential = (credentialId) => String(credentialId || "").startsWith(PREFIX);
const validKeyId = (k) => typeof k === "string" && KEY_ID_RX.test(k);
const newChallenge = () => crypto.randomBytes(32).toString("base64url");

/** A P-256 public key in SPKI DER, base64. Returns the KeyObject, or null. */
function readPublicKey(b64) {
  try {
    const s = String(b64 || "");
    if (!s || s.length > 400) return null;
    const key = crypto.createPublicKey({ key: Buffer.from(s, "base64"), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ec") return null;
    const d = key.asymmetricKeyDetails || {};
    if (d.namedCurve && d.namedCurve !== "prime256v1") return null;
    return key;
  } catch { return null; }
}

/** true when `sigB64` is the phone's signature of message(purpose, ch) with the key `publicKeyB64`. */
function verifySignature(publicKeyB64, purpose, ch, sigB64) {
  const key = readPublicKey(publicKeyB64);
  if (!key || !ch || !sigB64) return false;
  try {
    const sig = Buffer.from(String(sigB64), "base64");
    if (!sig.length || sig.length > 80) return false;
    return crypto.verify("sha256", Buffer.from(message(purpose, ch), "utf8"), key, sig);
  } catch { return false; }
}

/* A challenge is good once: a copied signature cannot be sent again while the challenge lasts (5 minutes).
   One server instance only (memory); with several instances the 5-minute expiry still applies. */
const used = new Map(); // ch -> expiry ms
function useChallengeOnce(ch, now = Date.now()) {
  if (used.size > 20000) for (const [k, t] of used) if (t < now) used.delete(k);
  if (used.has(ch)) return false;
  used.set(ch, now + 6 * 60 * 1000);
  return true;
}

module.exports = { PREFIX, TRANSPORT, message, credentialIdOf, isAppCredential, validKeyId, newChallenge, readPublicKey, verifySignature, useChallengeOnce };
