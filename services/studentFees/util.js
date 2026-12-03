const crypto = require("crypto");

/**
 * Per-school settings live in the environment so secrets never sit in the database.
 * A school-specific value wins over the shared one:
 *   MPESA_CONSUMER_KEY_ERIGI  (tenant "erigi")  →  falls back to  MPESA_CONSUMER_KEY
 * The default tenant uses the plain name.
 */
function tenantEnv(tenant, key, fallback = "") {
  const t = String(tenant || "default").toUpperCase().replace(/[^A-Z0-9]/g, "_");
  if (t !== "DEFAULT") {
    const v = process.env[`${key}_${t}`];
    if (v !== undefined && v !== "") return v;
  }
  const v = process.env[key];
  return v !== undefined && v !== "" ? v : fallback;
}

/** Money is kept as a number with 2 decimals; anything else is rejected. */
function toAmount(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(/[,\s]/g, "").replace(/^KES/i, ""));
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

/**
 * Kenyan mobile number → 2547XXXXXXXX / 2541XXXXXXXX (the format M-Pesa expects).
 * Returns null when it isn't a valid Kenyan mobile number.
 */
function normalizeKePhone(raw) {
  if (!raw) return null;
  let d = String(raw).replace(/[^\d]/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("254")) d = d.slice(3);
  else if (d.startsWith("0")) d = d.slice(1);
  if (!/^(7|1)\d{8}$/.test(d)) return null;
  return "254" + d;
}

/** For display: 254712345678 → 0712 345 678 */
function displayPhone(p) {
  const n = normalizeKePhone(p);
  if (!n) return p || "";
  const l = "0" + n.slice(3);
  return `${l.slice(0, 4)} ${l.slice(4, 7)} ${l.slice(7)}`;
}

/** Admission numbers compare without case, spaces, slashes or dashes: "ATT/2024/015" == "att 2024-015". */
const normAdm = (v) => String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/* ---------------- webhook URL tokens ----------------
   Payment providers call public URLs. Each URL carries the school (tenant) and an HMAC
   token derived from FEES_WEBHOOK_SECRET, so a stranger can't post fake payments and a
   token for one school is useless for another. */
function webhookSecret() {
  const s = process.env.FEES_WEBHOOK_SECRET || "";
  if (s.length >= 24) return s;
  if (process.env.NODE_ENV === "production") {
    throw new Error("FEES_WEBHOOK_SECRET must be set (24+ characters) in production");
  }
  return "dev-only-fees-webhook-secret-change-me";
}
function hookToken(tenant, channel) {
  return crypto
    .createHmac("sha256", webhookSecret())
    .update(`${String(tenant || "default").toLowerCase()}:${channel}`)
    .digest("hex")
    .slice(0, 40);
}
function verifyHookToken(tenant, channel, token) {
  const want = Buffer.from(hookToken(tenant, channel));
  const got = Buffer.from(String(token || ""));
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

function publicApiBase(tenant) {
  return String(tenantEnv(tenant, "FEES_PUBLIC_API_URL") || tenantEnv(tenant, "PUBLIC_API_URL") || "").replace(/\/+$/, "");
}
/** Absolute URL a provider should call back, e.g. https://api.example.com/api/student-fees/hooks/erigi/mpesa-stk/<token> */
function hookUrl(tenant, channel) {
  const base = publicApiBase(tenant);
  const t = encodeURIComponent(String(tenant || "default").toLowerCase());
  return `${base}/api/student-fees/hooks/${t}/${channel}/${hookToken(tenant, channel)}`;
}

/** Safe equality for secrets (basic-auth passwords, HMACs). */
function safeEqual(a, b) {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

function checkBasicAuth(req, user, pass) {
  if (!user && !pass) return false;
  const h = String(req.headers.authorization || "");
  if (!h.startsWith("Basic ")) return false;
  const [u, ...rest] = Buffer.from(h.slice(6), "base64").toString("utf8").split(":");
  return safeEqual(u, user) && safeEqual(rest.join(":"), pass);
}

const todayISO = (d = new Date()) => {
  // School day in Kenya (EAT, UTC+3) — due dates are calendar dates there.
  const t = new Date(d.getTime() + 3 * 3600 * 1000);
  return t.toISOString().slice(0, 10);
};
const addDaysISO = (iso, days) => {
  const t = new Date(iso + "T00:00:00Z");
  t.setUTCDate(t.getUTCDate() + days);
  return t.toISOString().slice(0, 10);
};

const fmtKes = (n) =>
  "KES " + (Number(n) || 0).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

module.exports = {
  tenantEnv,
  toAmount,
  normalizeKePhone,
  displayPhone,
  normAdm,
  hookToken,
  verifyHookToken,
  hookUrl,
  publicApiBase,
  safeEqual,
  checkBasicAuth,
  todayISO,
  addDaysISO,
  fmtKes,
};
