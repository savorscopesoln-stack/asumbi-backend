/* =========================================================================
   /api/fees-verify  (round 7)  PUBLIC fee-receipt verification. No login: the verification code
   printed on the receipt (and inside its QR code) is the credential.

   GET /api/fees-verify/:tenant/:code       -> { success: true, valid: false }
                                             | { success: true, valid: true, receiptNo, amount, currency, paidAt,
                                                 channel, institution, status, school, holder }
   GET /api/fees-verify/:tenant/:code/page  -> the same answer as a small self-contained HTML page (used as the
                                               QR target only when no portal URL is configured).

   Minimal by design (agreed scope): genuine or not, receipt no., amount, date, payment channel, school name and a
   masked student name ("Jane W."). Never the balance, admission no., class, phone or reference.
   A reversed payment answers valid: true, status: "reversed" so a cancelled receipt can't be passed off.
   Every failure (bad school, fees module not licensed, malformed/unknown code, error) answers the SAME
   `valid: false`. Rate limit (in memory, per instance): 30 a minute per client, 600 a minute overall.
========================================================================= */
const express = require("express");
const { normalizeVerifyCode } = require("../services/studentFees/verifyCode");
const { CHANNEL_LABELS } = require("../services/studentFees/service");
const { getBank } = require("../services/studentFees/banks");

const deps = {
  hasTenant: (t) => require("../config/db").hasTenant(t),
  getPool: (t) => require("../config/db").getPool(t),
  isLicensed: (pool, t) => require("../utils/tenantModules").isModuleActive(pool, t, "fees"),
  findPayment: (pool, code) => require("../services/studentFees/repo").createRepo(pool).findPaymentByVerifyCode(code),
  schoolName: async (pool) => {
    try {
      const r = await pool.request().query(`SELECT TOP 1 schoolName FROM SchoolSettings WHERE id = 1`);
      if (r.recordset[0] && r.recordset[0].schoolName) return r.recordset[0].schoolName;
    } catch { /* fall through */ }
    try {
      const r = await pool.request().query(`SELECT TOP 1 school_name FROM dbo.fee_settings WHERE id = 1`);
      return (r.recordset[0] && r.recordset[0].school_name) || "";
    } catch { return ""; }
  },
};

const WINDOW_MS = 60000, MAX_HITS = 30, MAX_KEYS = 5000, GLOBAL_MAX = 600;
const hits = new Map();
let all = { start: 0, n: 0 };
function hitAll(now) { if (now - all.start > WINDOW_MS) all = { start: now, n: 0 }; all.n += 1; return all.n > GLOBAL_MAX; }
function limited(key, now = Date.now()) {
  if (hitAll(now)) return true;
  const h = hits.get(key);
  if (!h || now - h.start > WINDOW_MS) { if (hits.size >= MAX_KEYS) hits.clear(); hits.set(key, { start: now, n: 1 }); return false; }
  h.n += 1; return h.n > MAX_HITS;
}
const clientOf = (req) => req.clientIp || String((req.headers && req.headers["x-forwarded-for"]) || req.ip || "?").split(",")[0].trim().slice(0, 64) || "?";
const TENANT_RE = /^[A-Za-z0-9_-]{1,40}$/;
const NO = { success: true, valid: false };

/** "Jane Wanjiku Achieng" -> "Jane W." */
function maskName(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "";
  return parts.length === 1 ? parts[0] : `${parts[0]} ${parts[1].charAt(0).toUpperCase()}.`;
}

async function lookup(tenant, rawCode) {
  const code = normalizeVerifyCode(rawCode);
  if (!code || !TENANT_RE.test(String(tenant || "")) || !deps.hasTenant(tenant)) return NO;
  const pool = await deps.getPool(tenant);
  if (!(await deps.isLicensed(pool, tenant))) return NO;
  const p = await deps.findPayment(pool, code);
  if (!p || !p.student_id || (p.status !== "confirmed" && p.status !== "reversed")) return NO;
  const bank = p.bank_key ? getBank(p.bank_key) : null;
  return {
    success: true,
    valid: true,
    receiptNo: `FR-${String(p.id).padStart(6, "0")}`,
    amount: Number(p.amount),
    currency: p.currency || "KES",
    paidAt: p.paid_at,
    channel: CHANNEL_LABELS[p.channel] || p.channel,
    institution: bank ? bank.name : p.provider === "mpesa" ? "M-Pesa" : null,
    status: p.status,
    school: await deps.schoolName(pool),
    holder: maskName(p.student_name),
  };
}

const router = express.Router();
const headers = (res) => res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow" });

async function answer(req, res) {
  headers(res);
  if (limited(clientOf(req))) return { status: 429, body: { success: false, message: "Too many requests" } };
  try { return { status: 200, body: await lookup(req.params.tenant, req.params.code) }; }
  catch (e) { console.error("FEES VERIFY ERROR:", e.message); return { status: 200, body: NO }; }
}

router.get("/:tenant/:code", async (req, res) => {
  const a = await answer(req, res);
  if (a.status === 429) res.set("Retry-After", "60");
  res.status(a.status).json(a.body);
});

const esc = (v) => String(v === null || v === undefined ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
router.get("/:tenant/:code/page", async (req, res) => {
  const a = await answer(req, res);
  const b = a.body;
  const money = (n) => `KES ${Number(n || 0).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const when = (d) => { const t = new Date(d); return Number.isNaN(t.getTime()) ? "" : t.toLocaleString("en-KE", { timeZone: "Africa/Nairobi", dateStyle: "medium", timeStyle: "short" }); };
  let inner;
  if (a.status === 429) inner = `<h1>Too many checks</h1><p>Please wait a minute and try again.</p>`;
  else if (!b.valid) inner = `<p class="chip bad">Not verified</p><h1>No matching receipt</h1><p>This code does not match any receipt issued by the school. Check the code, or contact the school fees office.</p>`;
  else {
    const rev = b.status === "reversed";
    inner = `<p class="chip ${rev ? "bad" : "ok"}">${rev ? "Reversed: not valid for payment" : "Genuine receipt"}</p>
<h1>${esc(b.school || "School")} fees receipt</h1>
<dl><dt>Receipt no.</dt><dd>${esc(b.receiptNo)}</dd><dt>Amount</dt><dd>${esc(money(b.amount))}</dd><dt>Date paid</dt><dd>${esc(when(b.paidAt))}</dd>
<dt>Channel</dt><dd>${esc([b.channel, b.institution].filter(Boolean).join(" · "))}</dd><dt>Student</dt><dd>${esc(b.holder)}</dd></dl>
<p class="muted">${rev ? "The school reversed this payment. The printed receipt must not be accepted." : "Compare these details with the printed receipt. If any differ, the receipt has been altered."}</p>`;
  }
  res.status(a.status).type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Receipt verification</title>
<style>body{margin:0;font-family:Inter,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#F7F6F3;color:#1C1917}main{margin:32px 16px;padding:24px;background:#fff;border:1px solid #E4E2DD;border-radius:12px}h1{font-size:20px;margin:8px 0 16px}dl{display:grid;grid-template-columns:max-content 1fr;gap:8px 20px;margin:0 0 16px}dt{color:#6B6B6B}dd{margin:0;font-weight:600}.chip{display:inline-block;margin:0;padding:3px 10px;border-radius:999px;font-size:13px;font-weight:600;border:1px solid}.ok{color:#15803D;border-color:#15803D;background:#F0FDF4}.bad{color:#B42318;border-color:#B42318;background:#FEF3F2}.muted{color:#6B6B6B;font-size:14px}</style></head>
<body><main>${inner}</main></body></html>`);
});

router._deps = deps; router._limited = limited; router._maskName = maskName;
router._resetAll = () => { all = { start: 0, n: 0 }; hits.clear(); }; // tests only
module.exports = router;
