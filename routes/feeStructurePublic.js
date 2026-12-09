/* =========================================================================
   /api/fee-structure  PUBLIC fee structure link (no login). The short code in the link the school
   sends parents by SMS / WhatsApp / email is the credential.

   GET /api/fee-structure/:school/:code       -> { success: true, found: false }
                                              | { success: true, found: true, school, structure, channels }
   GET /api/fee-structure/:school/:code/pdf   -> the fee structure PDF (404 JSON when not found)

   Only a PUBLISHED structure answers; "Unpublish" or "New link" stops the old link at once.
   What is shown is what the school prints anyway: the structure, its classes and the payment
   channels (paybill / bank accounts). Never a student, balance or contact.
   Every failure (bad school, fees not licensed, unknown or malformed code, error) answers the same
   found: false — never 401, so the portal's sign-in handling is never triggered.
   Rate limit (in memory, per instance): 30 a minute per client, 600 a minute overall.
========================================================================= */
const express = require("express");

const deps = {
  hasTenant: (t) => require("../config/db").hasTenant(t),
  getPool: (t) => require("../config/db").getPool(t),
  isLicensed: (pool, t) => require("../utils/tenantModules").isModuleActive(pool, t, "fees"),
  findStructure: (pool, code) => require("../services/feeStructures/repo").createRepo(pool).getByShareCode(code),
  loadSchool: async (pool) => {
    try {
      const { urlToDiskPath, loadPdfImage } = require("../utils/reportExport");
      const r = await pool.request().query(`SELECT TOP 1 * FROM SchoolSettings WHERE id = 1`);
      const s = r.recordset[0] || {};
      const [logo, govLogo] = await Promise.all([loadPdfImage(urlToDiskPath(s.logoUrl)), loadPdfImage(urlToDiskPath(s.governmentLogoUrl))]);
      return { name: s.schoolName || "", motto: s.motto || "", address: s.address || "", phone: s.phone || "", email: s.email || "", website: s.website || "", logo, govLogo };
    } catch {
      return {};
    }
  },
  channels: async (pool, tenant) => {
    const { createFeesService } = require("../services/studentFees/service");
    const { createRepo } = require("../services/studentFees/repo");
    const { createMemoryNotifier } = require("../services/studentFees/notify");
    return createFeesService({ repo: createRepo(pool), tenant, notifier: createMemoryNotifier() }).paymentChannels();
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
const CODE_RE = /^[a-z0-9]{6,16}$/;
const NO = { success: true, found: false };

async function lookup(tenant, code) {
  if (!TENANT_RE.test(String(tenant || "")) || !CODE_RE.test(String(code || ""))) return null;
  if (!deps.hasTenant(tenant)) return null;
  const pool = await deps.getPool(tenant);
  if (!(await deps.isLicensed(pool, tenant))) return null;
  const s = await deps.findStructure(pool, code);
  if (!s || s.status !== "published") return null;
  return { pool, structure: s };
}

const router = express.Router();

router.use((req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.setHeader("Referrer-Policy", "no-referrer");
  if (limited(clientOf(req))) return res.status(429).json({ success: false, message: "Too many requests. Please wait a minute and try again." });
  next();
});

router.get("/:tenant/:code", async (req, res) => {
  try {
    const hit = await lookup(req.params.tenant, req.params.code);
    if (!hit) return res.json(NO);
    const { publicStructure } = require("../services/feeStructures/service");
    const [school, channels] = await Promise.all([deps.loadSchool(hit.pool), deps.channels(hit.pool, req.params.tenant).catch(() => [])]);
    const p = publicStructure(hit.structure);
    res.json({
      success: true, found: true,
      school: { name: school.name || "", motto: school.motto || "", address: school.address || "", phone: school.phone || "", email: school.email || "", website: school.website || "" },
      structure: {
        name: p.name, academic_year: p.academic_year, classes: p.classes, residence: p.residence, residence_label: p.residence_label,
        terms: p.terms, items: p.items, due_dates: p.due_dates, notes: p.notes, totals: p.totals, published_at: p.published_at,
      },
      channels: channels.map((c) => ({ kind: c.kind, name: c.name, paybill: c.paybill || null, till: c.till || null, stk: !!c.stk, accountName: c.accountName || "", accountNumber: c.accountNumber || "", branch: c.branch || "", accountFormat: c.accountFormat || "" })),
    });
  } catch (e) {
    console.error("[fee-structure public]", e.message);
    res.json(NO);
  }
});

router.get("/:tenant/:code/pdf", async (req, res) => {
  try {
    const hit = await lookup(req.params.tenant, req.params.code);
    if (!hit) return res.status(404).json({ success: false, message: "This fee structure link is no longer available. Ask the school for a new one." });
    const { buildFeeStructurePdf } = require("../services/feeStructures/pdf");
    const { slug } = require("../services/feeStructures/service");
    const [school, channels] = await Promise.all([deps.loadSchool(hit.pool), deps.channels(hit.pool, req.params.tenant).catch(() => [])]);
    const s = hit.structure;
    let security = null;
    try {
      const { issueForRequest } = require("../utils/docKit/registry");
      const { totalsOf } = require("../services/feeStructures/service");
      const t = totalsOf(s);
      security = await issueForRequest({ pool: hit.pool, tenant: req.params.tenant, user: null, get: (h) => req.get(h), protocol: req.protocol }, {
        type: "fee-structure", ref: `fee-structure:${s.id || s.name}:${s.academic_year || ""}`, title: `Fee structure ${s.academic_year || ""}: ${s.name || ""}`.trim(),
        lines: [["Structure", s.name || null], ["Academic year", s.academic_year ? String(s.academic_year) : null], ["Classes", (s.classes || []).join(", ") || null], ["Total for the year", `KES ${Number(t.year || 0).toLocaleString("en-KE")}`]],
        content: { items: s.items || [], terms: s.terms || [], due: s.due_dates || {}, classes: s.classes || [], residence: s.residence || null },
      });
    } catch { security = null; }
    const buf = await buildFeeStructurePdf({ structure: s, school, channels, security });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="Fee-structure-${slug(s.name)}-${slug(s.academic_year)}.pdf"`);
    res.send(buf);
  } catch (e) {
    console.error("[fee-structure public pdf]", e.message);
    if (!res.headersSent) res.status(404).json({ success: false, message: "This fee structure could not be prepared. Try again later." });
  }
});

router._deps = deps;
router._reset = () => { hits.clear(); all = { start: 0, n: 0 }; };
module.exports = router;
