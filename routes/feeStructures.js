/**
 * Fee structure routes, mounted inside /api/student-fees (routes/studentFees.js) so they share its
 * auth, module gate and error handling.
 *
 *   ADMIN (protect + requirePage("Fees"))
 *     GET    /admin/structures                      list
 *     POST   /admin/structures                      create (draft)
 *     GET    /admin/structures/:id                  one
 *     PUT    /admin/structures/:id                  save
 *     DELETE /admin/structures/:id                  delete
 *     POST   /admin/structures/:id/copy             copy (e.g. next year)       { name, academic_year }
 *     POST   /admin/structures/:id/publish          publish (makes the public link)
 *     POST   /admin/structures/:id/unpublish        back to draft (link and student view stop)
 *     POST   /admin/structures/:id/new-link         replace the public link
 *     GET    /admin/structures/:id/audience         who a send would reach + which channels are set up
 *     GET    /admin/structures/:id/recipients       the students and their contacts on file (contact list CSV)
 *     POST   /admin/structures/:id/send             { channels, toParents, toStudents, message }
 *     POST   /admin/structures/:id/bill             { term, due_date, notifyStudents, again }
 *     GET    /admin/structures/:id/pdf | /xlsx      the document
 *     GET    /admin/structures-billing-batches      billing batches to start a structure from
 *     GET    /admin/structures-billing-batches/:batchId/items   that batch's fee items
 *
 *   STUDENT (protect + student)
 *     GET    /me/structures                         published structures for my class / residence
 *     GET    /me/structures/:id/pdf                 with my admission number filled in
 *
 * Public link (no login): routes/feeStructurePublic.js at /api/fee-structure/:school/:code.
 */
const { createRepo: createStructRepo } = require("../services/feeStructures/repo");
const { createFeeStructureService, totalsOf, slug, RESIDENCE } = require("../services/feeStructures/service");
const { buildFeeStructurePdf } = require("../services/feeStructures/pdf");
const { issueForRequest } = require("../utils/docKit/registry");

/* Update 17: every fee structure PDF is registered (same structure -> same code), so a parent can check a
   copy at /verify/doc. `issuer` is a request or a request-like { pool, tenant, user, get, protocol }. */
function feeStructureSecurity(issuer, structure, totalsOfFn) {
  if (!issuer || !structure) return Promise.resolve(null);
  const t = totalsOfFn(structure);
  return issueForRequest(issuer, {
    type: "fee-structure",
    ref: `fee-structure:${structure.id || structure.name}:${structure.academic_year || ""}`,
    title: `Fee structure ${structure.academic_year || ""}: ${structure.name || ""}`.trim(),
    holderName: null,
    lines: [["Structure", structure.name || null], ["Academic year", structure.academic_year ? String(structure.academic_year) : null], ["Classes", (structure.classes || []).join(", ") || null], ["Total for the year", `KES ${Number(t.year || 0).toLocaleString("en-KE")}`]],
    content: { items: structure.items || [], terms: structure.terms || [], due: structure.due_dates || {}, classes: structure.classes || [], residence: structure.residence || null },
  });
}

/** The portal address the links point at: PUBLIC_APP_URL / FRONTEND_URL (first non-localhost), else the page's origin. */
function publicBaseUrl(req) {
  const pick = (v) => String(v || "").split(",").map((x) => x.trim().replace(/\/+$/, "")).filter((x) => /^https?:\/\//.test(x));
  const list = [...pick(process.env.PUBLIC_APP_URL), ...pick(process.env.FRONTEND_URL)];
  const good = list.find((x) => !/localhost|127\.0\.0\.1/.test(x));
  if (good) return good;
  const origin = req.get ? String(req.get("origin") || "").replace(/\/+$/, "") : "";
  if (/^https?:\/\/[^\s/]+$/i.test(origin)) return origin;
  return list[0] || "";
}

function realSenders(req, smsConfiguredLegacy) {
  const pool = req.pool;
  const tenant = req.tenant || "default";
  const ch = () => require("../services/notificationChannels");
  return {
    async inApp(studentIds, notice) {
      await require("../utils/notify").notifyUsers(pool, studentIds.map((sid) => ({ id: sid, source: "Students" })), {
        ...notice, type: "fees", createdByName: "Fees office",
      });
    },
    async sms({ to, message }) {
      const out = await require("../services/studentFees/notify").sendSms(tenant, to, message, pool);
      if (out && out.sent) return { ok: true };
      const reason = (out && out.reason) || "Not sent";
      return { ok: false, skipped: /not configured/i.test(reason), reason };
    },
    whatsapp: ({ to, message }) => ch().sendWhatsapp({ to, message }, pool),
    email: ({ to, subject, message, attachments }) => ch().sendEmail({ to, subject, message, attachments }, pool),
    async available() {
      const [at, tw, em] = await Promise.all([
        ch().atConfigured(pool).catch(() => false),
        ch().twilioConfigured(pool).catch(() => false),
        ch().emailConfigured(pool).catch(() => false),
      ]);
      return { sms: !!(at || tw || smsConfiguredLegacy(req)), whatsapp: !!tw, email: !!em };
    },
  };
}

function mountFeeStructureRoutes(router, ctx) {
  const { admin, student, wrap, id, actor, svc, loadSchool, smsConfigured, deps = {} } = ctx;
  const makeStructRepo = deps.makeStructRepo || ((req) => createStructRepo(req.pool));
  const makeSenders = deps.makeSenders || ((req) => realSenders(req, smsConfigured));

  async function documentFor(req, structure, { link = "", student: who = null } = {}) {
    const [school, channels, security] = await Promise.all([
      loadSchool(req),
      svc(req).paymentChannels().catch(() => []),
      req.pool ? feeStructureSecurity(req, structure, totalsOf) : null,
    ]);
    return buildFeeStructurePdf({ structure, school: school || {}, channels, link, student: who, security });
  }

  const fs = (req) => createFeeStructureService({
    repo: makeStructRepo(req),
    tenant: req.tenant || "default",
    feesService: svc(req),
    senders: makeSenders(req),
    school: async () => {
      const s = (await loadSchool(req)) || {};
      if (!s.name) { try { s.name = (await svc(req).settings()).school_name || ""; } catch { /* plain */ } }
      return s;
    },
    buildPdf: async (structure) => {
      const f = fs(req);
      return documentFor(req, structure, { link: f.linkFor(structure, publicBaseUrl(req)) });
    },
  });

  const withLink = (req, s) => {
    if (!s) return s;
    const base = publicBaseUrl(req);
    const link = s.share_code && s.status === "published" && base ? `${base}/f/${encodeURIComponent(req.tenant || "default")}/${s.share_code}` : "";
    return { ...s, link };
  };

  const sendPdf = (res, buf, name) => {
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", require("../utils/contentDisposition").attachment(name, "Fee-structure.pdf"));
    res.setHeader("Cache-Control", "no-store");
    res.send(buf);
  };

  /* ---------------- admin ---------------- */
  router.get("/admin/structures", ...admin, wrap(async (req) => (await fs(req).list()).map((s) => withLink(req, s))));
  router.post("/admin/structures", ...admin, wrap(async (req) => withLink(req, await fs(req).create(req.body || {}, actor(req)))));
  router.get("/admin/structures-billing-batches", ...admin, wrap((req) => svc(req).listBatches()));
  router.get("/admin/structures-billing-batches/:batchId/items", ...admin, wrap((req) => svc(req).batchItems(req.params.batchId)));
  router.get("/admin/structures/:id", ...admin, wrap(async (req) => withLink(req, await fs(req).get(id(req.params.id)))));
  router.put("/admin/structures/:id", ...admin, wrap(async (req) => withLink(req, await fs(req).update(id(req.params.id), req.body || {}, actor(req)))));
  router.delete("/admin/structures/:id", ...admin, wrap((req) => fs(req).remove(id(req.params.id), actor(req))));
  router.post("/admin/structures/:id/copy", ...admin, wrap(async (req) =>
    withLink(req, await fs(req).duplicate(id(req.params.id), { name: req.body?.name, academic_year: req.body?.academic_year }, actor(req)))));
  router.post("/admin/structures/:id/publish", ...admin, wrap(async (req) => withLink(req, await fs(req).publish(id(req.params.id), actor(req)))));
  router.post("/admin/structures/:id/unpublish", ...admin, wrap(async (req) => withLink(req, await fs(req).unpublish(id(req.params.id), actor(req)))));
  router.post("/admin/structures/:id/new-link", ...admin, wrap(async (req) => withLink(req, await fs(req).newLink(id(req.params.id), actor(req)))));
  router.get("/admin/structures/:id/audience", ...admin, wrap((req) => fs(req).audienceSummary(id(req.params.id))));
  router.get("/admin/structures/:id/recipients", ...admin, wrap((req) => fs(req).recipients(id(req.params.id))));
  router.post("/admin/structures/:id/send", ...admin, wrap((req) => fs(req).send(id(req.params.id), {
    channels: req.body?.channels, toParents: req.body?.toParents, toStudents: req.body?.toStudents,
    message: req.body?.message, baseUrl: publicBaseUrl(req),
  }, actor(req))));
  router.post("/admin/structures/:id/bill", ...admin, wrap((req) => fs(req).billTerm(id(req.params.id), {
    term: String(req.body?.term || ""), due_date: req.body?.due_date || null,
    notifyStudents: req.body?.notifyStudents !== false, again: !!req.body?.again,
  }, actor(req))));

  router.get("/admin/structures/:id/pdf", ...admin, wrap(async (req, res) => {
    const f = fs(req);
    const s = await makeStructRepo(req).get(id(req.params.id));
    if (!s) return res.status(404).json({ message: "Fee structure not found." });
    const buf = await documentFor(req, s, { link: s.status === "published" ? f.linkFor(s, publicBaseUrl(req)) : "" });
    sendPdf(res, buf, `Fee-structure-${slug(s.name)}-${slug(s.academic_year)}.pdf`);
  }));

  router.get("/admin/structures/:id/xlsx", ...admin, wrap(async (req, res) => {
    const s = await makeStructRepo(req).get(id(req.params.id));
    if (!s) return res.status(404).json({ message: "Fee structure not found." });
    const { buildReportWorkbook, sendExcelBuffer } = require("../utils/reportExport");
    const school = (await loadSchool(req)) || {};
    const t = totalsOf(s);
    const columns = [{ key: "vote_head", header: "Vote head", width: 34 }, ...s.terms.map((term, i) => ({ key: `t${i}`, header: `${term} (KES)`, width: 16 })), { key: "total", header: "Total (KES)", width: 16 }];
    const rows = s.items.map((it, r) => {
      const row = { vote_head: it.vote_head, total: t.rows[r] };
      s.terms.forEach((term, i) => { row[`t${i}`] = Number((it.amounts || {})[term]) || 0; });
      return row;
    });
    const totals = { vote_head: "Total", total: t.year };
    s.terms.forEach((term, i) => { totals[`t${i}`] = t.byTerm[term]; });
    const due = s.terms.map((term) => (s.due_dates || {})[term] ? `${term}: ${s.due_dates[term]}` : null).filter(Boolean).join("; ");
    const buffer = await buildReportWorkbook([{
      name: "Fee structure", title: `Fee structure: ${s.name}`,
      subtitle: [`Classes: ${s.classes.join(", ")}`, RESIDENCE[s.residence] || RESIDENCE.all, due ? `Due: ${due}` : null].filter(Boolean).join("  ·  "),
      columns, rows, totals,
    }], { schoolName: school.name || "", academicYear: s.academic_year });
    sendExcelBuffer(res, buffer, `Fee-structure-${slug(s.name)}-${slug(s.academic_year)}.xlsx`);
  }));

  /* ---------------- student ---------------- */
  router.get("/me/structures", ...student, wrap((req) => fs(req).forStudent(Number(req.user.id))));
  router.get("/me/structures/:id/pdf", ...student, wrap(async (req, res) => {
    const s = await fs(req).studentStructure(Number(req.user.id), id(req.params.id));
    const st = await svc(req).getStudent(Number(req.user.id)).catch(() => null);
    const buf = await documentFor(req, s, { student: st ? { name: st.name, admissionNo: st.admissionNo || st.username || "" } : null });
    sendPdf(res, buf, `Fee-structure-${slug(s.name)}-${slug(s.academic_year)}.pdf`);
  }));
}

module.exports = { mountFeeStructureRoutes, publicBaseUrl, realSenders };
