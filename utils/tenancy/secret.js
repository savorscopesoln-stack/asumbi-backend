/* Update 52 — school database passwords in the central school list are stored encrypted
   (AES-256-GCM, key from TENANT_SECRET_KEY on Render). Without that key no password is stored:
   use one server-wide login instead (TENANT_DB_USER / TENANT_DB_PASSWORD). */
const crypto = require("crypto");

function keyFrom(secret) {
  const s = secret === undefined ? process.env.TENANT_SECRET_KEY : secret;
  if (!s || String(s).length < 16) return null;
  return crypto.createHash("sha256").update(String(s)).digest();
}
const canEncrypt = (secret) => !!keyFrom(secret);

function encrypt(plain, secret) {
  const key = keyFrom(secret);
  if (!key) throw new Error("Set TENANT_SECRET_KEY (at least 16 characters) on the server to store database passwords, or leave the password empty to use TENANT_DB_USER / TENANT_DB_PASSWORD.");
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([c.update(String(plain), "utf8"), c.final()]);
  return `v1:${iv.toString("base64")}:${c.getAuthTag().toString("base64")}:${enc.toString("base64")}`;
}

function decrypt(blob, secret) {
  if (!blob) return null;
  const key = keyFrom(secret);
  if (!key) throw new Error("TENANT_SECRET_KEY is missing, so the stored database password cannot be read.");
  const [v, iv, tag, data] = String(blob).split(":");
  if (v !== "v1" || !iv || !tag || !data) throw new Error("Stored database password is not readable.");
  const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(data, "base64")), d.final()]).toString("utf8");
}

module.exports = { encrypt, decrypt, canEncrypt };
