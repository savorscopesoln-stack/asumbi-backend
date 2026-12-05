/* =========================================================================
   OFFLINE SCHOOL (update 10) — pure rules shared by routes/offlineSchool.js,
   middleware/offlineSchool.js and the tests.

   An admin makes the school "offline-ready" and gives ONE key to each
   approved computer. Only those computers keep a copy of the school's data
   (in the browser, nothing to install) and read from it when the internet is
   slow or gone; every other device stays online as before. Changes made on an
   approved computer while offline wait on that computer and are sent when the
   internet is back. A change to a record that someone else also changed
   online in the meantime is a CLASH: it waits for the admin to choose which
   version to keep.

   writeKey(method, url, body) names the record a write touches, so an offline
   change and an online change of the same record can be matched:
     /attendance/save            -> attendance:<date>:<session>   (one register)
     /marks/save                 -> marks:<assessmentId>:<subjectId>
     PUT/PATCH/DELETE/POST /x/12/... -> /x/12   (the record, up to its id)
     PUT/PATCH/DELETE /settings  -> /settings   (a single settings record)
     POST /x (no id)             -> null        (a new record never clashes)
========================================================================= */
const crypto = require("crypto");

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const ID_SEG = /^(\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function cleanPath(url) {
  let p = String(url || "").split("?")[0].split("#")[0].trim();
  p = p.replace(/^https?:\/\/[^/]+/i, "");
  if (!p.startsWith("/")) p = `/${p}`;
  p = p.replace(/^\/api(?=\/|$)/i, "").replace(/\/+/g, "/").replace(/\/$/, "");
  return (p || "/").toLowerCase();
}

function writeKey(method, url, body) {
  const m = String(method || "").toUpperCase();
  if (!m || READ_METHODS.has(m)) return null;
  const p = cleanPath(url);
  const b = body && typeof body === "object" ? body : {};
  if (p === "/attendance/save" && b.date && b.session) {
    return `attendance:${String(b.date).slice(0, 10)}:${String(b.session).toLowerCase()}`.slice(0, 300);
  }
  if (p === "/marks/save" && b.assessmentId && b.subjectId) {
    return `marks:${parseInt(b.assessmentId, 10)}:${parseInt(b.subjectId, 10)}`;
  }
  const segs = p.split("/").filter(Boolean);
  const idx = segs.findIndex((s) => ID_SEG.test(s));
  if (idx === -1) return m === "POST" ? null : p.slice(0, 300);
  return `/${segs.slice(0, idx + 1).join("/")}`.slice(0, 300);
}

/* Writes that are never queued on a computer: they need the live server. */
const ONLINE_ONLY = [
  /^\/auth(\/|$)/,                         // sign-in, passwords, passkeys
  /mpesa|stk|daraja|paystack|flutterwave|pesapal|card-payment|\/card(\/|$)|checkout/, // online money
  /^\/offline-school(\/|$)/,
  /^\/offline-exams(\/|$)/,
  /^\/local-sync(\/|$)/,
  /^\/exam-mode(\/|$)/,
  /^\/e-assessments\/(\d+\/)?(start|submit|answers|autosave|heartbeat|violation|exam-login|exam-session|public)/, // sitting an exam
  /\/me\/pay\//,                            // a student paying online
  /\/payments\/verify/,                      // checking a payment with the bank / M-Pesa
  /^\/student-council\/.*\/vote/,           // votes are counted live
  /^\/wallet\/.*(topup|top-up|pay)/,         // exam wallet top-ups
];
const onlineOnly = (url) => ONLINE_ONLY.some((re) => re.test(cleanPath(url)));

/* ---- keys ---- */
const KEY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I
function newComputerKey(rand = crypto.randomBytes) {
  const bytes = rand(16);
  let s = "";
  for (let i = 0; i < 16; i += 1) s += KEY_ALPHABET[bytes[i] % KEY_ALPHABET.length];
  return s.match(/.{4}/g).join("-");
}
const normalizeKey = (k) => String(k || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const hashKey = (k) => sha256(`doravo-offline-key:${normalizeKey(k)}`);
const hashSecret = (s) => sha256(`doravo-offline-secret:${String(s || "")}`);
const newSecret = () => crypto.randomBytes(32).toString("base64url");

/* "12.secret" -> { id: 12, secret } */
function parseComputerHeader(v) {
  const m = /^(\d{1,9})\.([A-Za-z0-9_-]{20,100})$/.exec(String(v || "").trim());
  return m ? { id: parseInt(m[1], 10), secret: m[2] } : null;
}

const timingSafeEq = (a, b) => {
  const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || ""));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/* Which queued changes clash? `log` = server writes [{ path_key, at, computer_id, user_name }].
   A change clashes when the same record was written on the server after the computer's copy was
   taken (op.baseAt) by anyone other than this computer. Multipart (file) changes are never matched. */
function classifyOps(ops, log, computerId) {
  const byKey = new Map();
  for (const row of log || []) {
    if (!row || !row.path_key) continue;
    if (row.computer_id != null && Number(row.computer_id) === Number(computerId)) continue;
    const list = byKey.get(row.path_key) || [];
    list.push(row);
    byKey.set(row.path_key, list);
  }
  return (ops || []).map((op) => {
    const key = op.multipart ? null : writeKey(op.method, op.url, op.body);
    if (!key) return { id: op.id, status: "ok", key: null };
    const base = new Date(op.baseAt).getTime();
    const hits = (byKey.get(key) || []).filter((r) => new Date(r.at).getTime() > (Number.isFinite(base) ? base : 0));
    if (!hits.length) return { id: op.id, status: "ok", key };
    const last = hits.reduce((a, r) => (new Date(r.at) > new Date(a.at) ? r : a));
    return { id: op.id, status: "clash", key, changedAt: new Date(last.at).toISOString(), changedBy: last.user_name || null };
  });
}

/* A short line the admin sees on the Clashes list. */
function describeOp(op) {
  const p = cleanPath(op && op.url);
  const b = (op && op.body) || {};
  if (p === "/attendance/save") return `Attendance register ${b.date || ""} ${b.session || ""} (${Array.isArray(b.records) ? b.records.length : 0} students)`.trim();
  if (p === "/marks/save") return `Marks: assessment ${b.assessmentId}, subject ${b.subjectId} (${Array.isArray(b.data) ? b.data.length : 0} students)`;
  const verb = { POST: "Saved", PUT: "Edited", PATCH: "Edited", DELETE: "Deleted" }[String(op && op.method).toUpperCase()] || "Changed";
  return `${verb} ${p}`;
}

/* Validates the ops a computer sends (count, size, shape). */
const MAX_OPS = 200;
function cleanOps(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, MAX_OPS).filter((o) => o && typeof o.id === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(o.id) && typeof o.url === "string" && o.url.length < 500)
    .map((o) => ({
      id: o.id,
      method: String(o.method || "POST").toUpperCase().slice(0, 10),
      url: o.url,
      body: o.body && typeof o.body === "object" ? o.body : null,
      multipart: !!o.multipart,
      baseAt: o.baseAt || null,
      recordedAt: o.recordedAt || null,
      authorId: Number.isInteger(Number(o.authorId)) ? Number(o.authorId) : null,
      authorName: String(o.authorName || "").slice(0, 150) || null,
      authorRole: String(o.authorRole || "").slice(0, 30) || null,
      changedAt: o.changedAt || null,
      changedBy: String(o.changedBy || "").slice(0, 150) || null,
    }));
}

module.exports = {
  cleanPath, writeKey, onlineOnly, ONLINE_ONLY,
  newComputerKey, normalizeKey, hashKey, hashSecret, newSecret, parseComputerHeader, timingSafeEq,
  classifyOps, describeOp, cleanOps, MAX_OPS,
};
