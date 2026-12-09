/* =========================================================================
   /api/doc-verify  (update 16)  PUBLIC document verification. No login is
   needed: the code printed on the document (and in its QR code) is the credential.

   GET /api/doc-verify/:tenant/:code       -> { success: true, valid: false }
                                            | { success: true, valid: true, status: "valid"|"revoked", docNo, type,
                                                title, holder, issuedAt, lines: [[label, value]], fingerprint: [0..3 x24], school }
   GET /api/doc-verify/:tenant/:code/page  -> the same answer as a small self-contained HTML page
                                              (the QR target when no portal URL is configured).

   It shows only the facts the issuing code chose to make public (masked name, title, summary lines)
   and the bead fingerprint, which must match the border of the printed document.
   Every failure (bad school, malformed or unknown code, error) gets the SAME `valid: false`.
   Rate limit (in memory, per instance): 30 a minute per client, 600 a minute overall.
========================================================================= */
const express = require("express");
const registry = require("../utils/docKit/registry");
const { BEAD_COLOURS } = require("../utils/docKit/theme");

const deps = {
  hasTenant: (t) => require("../config/db").hasTenant(t),
  getPool: (t) => require("../config/db").getPool(t),
  repo: (pool) => registry.sqlRepo(pool),
  schoolName: async (pool) => {
    try {
      const r = await pool.request().query(`SELECT TOP 1 schoolName FROM SchoolSettings WHERE id = 1`);
      return (r.recordset[0] && r.recordset[0].schoolName) || "";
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

async function lookup(tenant, rawCode) {
  if (!registry.normaliseCode(rawCode) || !TENANT_RE.test(String(tenant || "")) || !deps.hasTenant(tenant)) return NO;
  const pool = await deps.getPool(tenant);
  const found = await registry.lookup(deps.repo(pool), rawCode);
  if (!found) return NO;
  return { success: true, valid: true, ...found, school: await deps.schoolName(pool) };
}

const router = express.Router();
const headers = (res) => res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow" });
async function answer(req, res) {
  headers(res);
  if (limited(clientOf(req))) return { status: 429, body: { success: false, message: "Too many requests" } };
  try { return { status: 200, body: await lookup(req.params.tenant, req.params.code) }; }
  catch (e) { console.error("DOC VERIFY ERROR:", e.message); return { status: 200, body: NO }; }
}

router.get("/:tenant/:code", async (req, res) => {
  const a = await answer(req, res);
  if (a.status === 429) res.set("Retry-After", "60");
  res.status(a.status).json(a.body);
});

const esc = (v) => String(v === null || v === undefined ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
/* Pure. The bead fingerprint as inline SVG (same drawing as the PDF border). */
function beadsSvg(seq, { h = 18 } = {}) {
  const u = h * 1.6, w = u * seq.length;
  const parts = seq.map((k, i) => {
    const x = i * u, col = BEAD_COLOURS[k] || BEAD_COLOURS[0], inner = k === 3 ? "#1F4D3A" : "#FFFFFF", d = h * 0.18;
    return `<path d="M${x} ${h / 2}L${x + u / 2} 0L${x + u} ${h / 2}L${x + u / 2} ${h}Z" fill="${col}"/><path d="M${x + u / 2 - d} ${h / 2}L${x + u / 2} ${h * 0.32}L${x + u / 2 + d} ${h / 2}L${x + u / 2} ${h * 0.68}Z" fill="${inner}"/>`;
  }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="100%" style="max-width:${w}px;display:block;background:#1C1917;border-radius:3px" role="img" aria-label="Document fingerprint">${parts}</svg>`;
}
router.get("/:tenant/:code/page", async (req, res) => {
  const a = await answer(req, res);
  const b = a.body;
  const when = (d) => { const t = new Date(d); return Number.isNaN(t.getTime()) ? "" : t.toLocaleString("en-GB", { timeZone: "Africa/Nairobi", dateStyle: "medium", timeStyle: "short" }); };
  let inner;
  if (a.status === 429) inner = `<h1>Too many checks</h1><p>Please wait a minute and try again.</p>`;
  else if (!b.valid) inner = `<p class="chip bad">Not verified</p><h1>No matching document</h1><p>This code does not match any document issued by the school. Check the code, or contact the school office.</p>`;
  else {
    const rev = b.status === "revoked";
    const rows = [["Document no.", b.docNo], ["Issued", when(b.issuedAt)], ...(b.holder ? [["Holder", b.holder]] : []), ...b.lines];
    inner = `<p class="chip ${rev ? "bad" : "ok"}">${rev ? "Revoked: no longer valid" : "Genuine document"}</p>
<h1>${esc(b.title)}</h1><p class="muted">${esc(b.school || "")}</p>
<dl>${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>
<p class="lab">Fingerprint: must match the bead border on the printed document</p>${beadsSvg(b.fingerprint || [])}
<p class="muted">${rev ? "The school revoked this document. The printed copy must not be accepted." : "Compare these details with the printed document. If any differ, the document has been altered."}</p>`;
  }
  res.status(a.status).type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Document verification</title>
<style>body{margin:0;font-family:"DM Sans",system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#FBF6EC;color:#1C1917}main{max-width:560px;margin:32px auto;padding:24px;background:#fff;border:1px solid #E7DCC6;border-radius:12px}h1{font-size:20px;margin:10px 0 2px}dl{display:grid;grid-template-columns:max-content 1fr;gap:8px 20px;margin:16px 0}dt{color:#57534E}dd{margin:0;font-weight:600}.chip{display:inline-block;margin:0;padding:3px 10px;border-radius:999px;font-size:13px;font-weight:600;border:1px solid}.ok{color:#1F4D3A;border-color:#1F4D3A;background:#DCEBE2}.bad{color:#B42318;border-color:#B42318;background:#FEF3F2}.muted{color:#57534E;font-size:14px}.lab{font-size:12px;color:#57534E;margin:14px 0 6px}</style></head>
<body><main>${inner}</main></body></html>`);
});

router._deps = deps; router._limited = limited; router._beadsSvg = beadsSvg;
router._resetAll = () => { all = { start: 0, n: 0 }; hits.clear(); }; // tests only
module.exports = router;
