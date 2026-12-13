/* =========================================================================
   FORGOT PASSWORD WITH A ONE-TIME CODE (update 96) — the pure rules.

   Who pays for the SMS:
     school accounts (office staff, teachers, students, parents)  -> the school: one SMS from its monthly allowance /
                                                                     bundles (utils/smsQuota). Used up -> no code.
     Doravo's own portals (Teacher Docs, Marketplace contributors,
     Live Classes learners)                                       -> Doravo Finance: every code goes in pf_otp_ledger.
   Channel: SMS when a phone number is on record, otherwise email (email costs nothing). Students: their own
   phone only (no email on student records). Office staff have only an email.
   The person must type their sign-in name AND the phone number or email on record, so a stranger can't
   make a school pay for SMS to someone else.
========================================================================= */
const crypto = require("crypto");

const CODE_LENGTH = 6;
const CODE_MINUTES = 10;
const MAX_TRIES = 5;
const RESEND_MS = 60 * 1000;
const DAY_MAX = 5; // codes per account per day

const PORTALS = ["school", "tdocs", "market", "live"];
const PLATFORM_PORTALS = ["tdocs", "market", "live"];
const PORTAL_LABEL = { school: "School account", tdocs: "Teacher Docs", market: "Marketplace contributor", live: "Live Classes learner" };

const secret = () => String(process.env.JWT_SECRET || "doravo_core_secret");

/* a 6-digit code (never starts the same way twice in a row for tests: crypto.randomInt) */
function makeCode(randomInt = crypto.randomInt) {
  let s = "";
  for (let i = 0; i < CODE_LENGTH; i++) s += String(randomInt(10));
  return s;
}
const makeKey = () => crypto.randomBytes(18).toString("base64url");
const hashOf = (...parts) => crypto.createHmac("sha256", secret()).update(parts.map(String).join("|")).digest("hex");
const codeHash = (key, code) => hashOf("code", key, String(code || "").replace(/\D/g, ""));
const keyHash = (key) => hashOf("key", key);
function sameHash(a, b) {
  const x = Buffer.from(String(a || ""), "utf8");
  const y = Buffer.from(String(b || ""), "utf8");
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

/* "<portal>.<tenant>.<key>": the answer to /complete must reach the same database */
function requestId(portal, tenant, key) {
  return `${portal}.${String(tenant || "-").replace(/[^a-z0-9_-]/gi, "")}.${key}`;
}
function parseRequestId(id) {
  const m = /^([a-z]+)\.([a-z0-9_-]+)\.([A-Za-z0-9_-]{16,40})$/i.exec(String(id || "").trim());
  if (!m || !PORTALS.includes(m[1])) return null;
  return { portal: m[1], tenant: m[2] === "-" ? null : m[2].toLowerCase(), key: m[3] };
}

/* phones compared on the last 9 digits (0712…, +254712…, 254712… are one number) */
function phone9(v) {
  const d = String(v || "").replace(/\D/g, "");
  return d.length >= 9 ? d.slice(-9) : null;
}
const cleanEmail = (v) => {
  const s = String(v || "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
};
function maskPhone(v) {
  const p = phone9(v);
  return p ? `0${p.slice(0, 2)}•• ••• ${p.slice(-3)}` : "";
}
function maskEmail(v) {
  const e = cleanEmail(v);
  if (!e) return "";
  const [user, domain] = e.split("@");
  return `${user.slice(0, Math.min(2, user.length))}${"•".repeat(Math.max(1, Math.min(6, user.length - 2)))}@${domain}`;
}

/* does what the person typed match the phone or the email on record? */
function contactMatches(record, typed) {
  const t = String(typed || "").trim();
  if (!t) return false;
  const tp = /@/.test(t) ? null : phone9(t);
  const te = cleanEmail(t);
  if (tp && record.phone && phone9(record.phone) === tp) return true;
  if (te && record.email && cleanEmail(record.email) === te) return true;
  return false;
}

/* SMS when a phone is on record, else email; students never by email (none on record) */
function chooseChannel(record) {
  if (record.phone && phone9(record.phone)) return { channel: "sms", to: record.phone, masked: maskPhone(record.phone) };
  if (!record.phoneOnly && record.email && cleanEmail(record.email)) return { channel: "email", to: cleanEmail(record.email), masked: maskEmail(record.email) };
  return null;
}

function message(code, { minutes = CODE_MINUTES, place = "Doravo" } = {}) {
  return `${place}: your password reset code is ${code}. It expires in ${minutes} minutes. Do not share it with anyone.`;
}

/* new-password rules per portal (the same as each portal's own Change password) */
function passwordProblem(portal, pw) {
  const s = String(pw || "");
  if (s.length > 100) return "That password is too long.";
  if (portal === "school") return s.length < 6 ? "Choose a password of at least 6 characters." : null;
  if (s.length < 8 || !/[A-Za-z]/.test(s) || !/\d/.test(s)) return "Use a password of at least 8 characters with letters and numbers.";
  return null;
}

/* pure: may another code be sent? recent = [{ created_at }] for this account today, newest first */
function sendLimit(recent, now = Date.now()) {
  const list = (recent || []).map((r) => new Date(r.created_at).getTime()).filter((t) => Number.isFinite(t));
  const dayAgo = now - 24 * 3600 * 1000;
  const today = list.filter((t) => t > dayAgo);
  if (today.length >= DAY_MAX) return { ok: false, status: 429, message: `Too many codes for this account today. Try again tomorrow, or ask for help.` };
  const last = Math.max(0, ...list);
  if (last && now - last < RESEND_MS) {
    const wait = Math.ceil((RESEND_MS - (now - last)) / 1000);
    return { ok: false, status: 429, message: `A code was sent a moment ago. Wait ${wait} seconds before asking for another one.` };
  }
  return { ok: true };
}

/* pure: can this stored code still be used? */
function codeState(row, now = Date.now()) {
  if (!row) return { ok: false, message: "This reset has expired. Ask for a new code." };
  if (row.used_at) return { ok: false, message: "This code was already used. Ask for a new code if you need one." };
  if (new Date(row.expires_at).getTime() <= now) return { ok: false, message: "The code has expired. Ask for a new code." };
  if (Number(row.attempts || 0) >= MAX_TRIES) return { ok: false, message: "Too many wrong codes. Ask for a new code." };
  return { ok: true };
}

module.exports = {
  CODE_LENGTH, CODE_MINUTES, MAX_TRIES, RESEND_MS, DAY_MAX, PORTALS, PLATFORM_PORTALS, PORTAL_LABEL,
  makeCode, makeKey, codeHash, keyHash, sameHash, requestId, parseRequestId, phone9, cleanEmail, maskPhone, maskEmail,
  contactMatches, chooseChannel, message, passwordProblem, sendLimit, codeState,
};
