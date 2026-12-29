/* =========================================================================
   /api/doc-shop — DORAVO TEACHER DOCS (update 40)
   Any teacher creates an account (phone + password, no school needed), generates schemes of work,
   records of work and lesson plans for their level (CBE, DTE: filled from the KICD library; CBET, KNEC,
   Cambridge, Edexcel, IB, American: from the topics they type, or blank), previews them free and pays
   per document with M-Pesa to unlock editing and the PDF / Word / Excel files.

   Mounted in server.js WITHOUT the school protect. Three audiences:
     /public/*   no login     meta (levels, prices), sign up, sign in
     /app/*      customer     own login, signed with a separate secret (typ "doc-shop-customer"), so it
                              can never open a school API, socket or download link
     /desk/*     Doravo       role "finance" only (financeOnly, no admin bypass): overview, orders
                              (confirm a missed callback, refund), customers (suspend), prices, audit
   The M-Pesa callback is routes/docShopHooks.js, mounted before the global JSON parser.
========================================================================= */
const express = require("express");
const jwt = require("jsonwebtoken");
const R = require("../utils/docShop/rules");
const S = require("../utils/docShop/service");
const ST = require("../utils/docShop/store");

const TYP = "doc-shop-customer";
const secret = () => `${process.env.JWT_SECRET || "doravo_core_secret"}::${TYP}`;
const signCustomer = (c) => jwt.sign({ typ: TYP, tid: c.id }, secret(), { expiresIn: "30d" });
function readCustomerToken(token) {
  try { const d = jwt.verify(String(token || ""), secret()); return d && d.typ === TYP && Number.isInteger(d.tid) ? d : null; } catch { return null; }
}

function limiter(max, windowMs) {
  const hits = new Map();
  return (req, res, next) => {
    const k = `${req.ip}|${req.path}`, now = Date.now();
    const arr = (hits.get(k) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) return res.status(429).json({ message: "Too many attempts. Wait a few minutes and try again." });
    arr.push(now); hits.set(k, arr);
    if (hits.size > 5000) for (const [key, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(key);
    next();
  };
}
const fileSafe = (s) => String(s || "document").replace(/[^\w.-]+/g, "_").replace(/_+/g, "_").slice(0, 90);

function createDocShopRouter(deps = {}) {
  const db = () => deps.db || require("../config/db"); // lazy: tests inject a store and never touch SQL
  const mpesa = deps.mpesa || require("../services/studentFees/providers/mpesa");
  const protect = deps.protect || require("../middleware/authMiddleware").protect;
  const financeOnly = deps.financeOnly || require("../middleware/financeAuth").financeOnly;
  const tenant = () => String(process.env.DOCSHOP_DB_TENANT || process.env.MARKET_DB_TENANT || "default").toLowerCase();
  const getStore = deps.store
    ? async () => deps.store
    : async () => { const pool = await db().getPool(tenant()); await ST.ensureDocShopSchema(pool); return ST.sqlStore(pool); };
  const callbackUrl = deps.callbackUrl || (() => require("./docShopHooks").docShopHookUrl());
  const exporter = deps.exporter || buildFile;
  const router = express.Router();
  const json = express.json({ limit: "1mb" });

  const wrap = (fn) => async (req, res, next) => {
    try { await fn(req, res, next); } catch (e) {
      const st = e && e.status >= 400 && e.status < 600 ? e.status : 500;
      if (st === 500) console.error("[doc-shop]", req.method, req.originalUrl, e);
      if (!res.headersSent) res.status(st).json({ message: st === 500 ? "Something went wrong. Try again." : e.message });
    }
  };
  const settingsOf = async (store) => R.mergeSettings(await store.getSettings());
  // update 71: the Doravo wallet store (tests that inject a store and no wallet keep the old, wallet-free flow)
  const walletOf = "wallet" in deps ? async () => deps.wallet : deps.store ? async () => null
    : async () => { try { return await require("../utils/wallet/service").walletStore(db()); } catch (e) { console.warn("[doc-shop] wallet not available:", e.message); return null; } };
  // update 72: Teacher Docs refunds sent with M-Pesa or put in the teacher's Doravo wallet (utils/sendMoney/areas.js)
  require("../utils/sendMoney/areas").registerAll(require("../utils/sendMoney/areas").docsAreas({ getStore, S, walletOf }));

  /* -------- who is calling -------- */
  const customer = wrap(async (req, res, next) => {
    const h = String(req.headers.authorization || "");
    const tok = readCustomerToken(h.startsWith("Bearer ") ? h.slice(7) : "");
    if (!tok) return res.status(401).json({ message: "Sign in to Doravo Teacher Docs." });
    const store = await getStore();
    const c = await store.customerById(tok.tid);
    if (!c) return res.status(401).json({ message: "Sign in to Doravo Teacher Docs." });
    if (c.status !== "active") return res.status(403).json({ message: "This account is suspended. Contact Doravo." });
    req.store = store; req.customer = c;
    next();
  });
  const desk = [protect, financeOnly, wrap(async (req, res, next) => { req.store = await getStore(); next(); })];
  const by = (req) => `F:${req.user?.name || req.user?.username || req.user?.id || "finance"}`.slice(0, 120);

  /* =================== PUBLIC =================== */
  router.get("/public/meta", wrap(async (req, res) => res.json(S.meta(await settingsOf(await getStore())))));
  router.post("/public/signup", express.json({ limit: "32kb" }), limiter(8, 15 * 60000), wrap(async (req, res) => {
    const store = await getStore();
    const c = await S.signup(store, req.body || {});
    /* Finance link audit + referral sign-up (best-effort, server-recorded). */
    try {
      const b = req.body || {};
      const audit = {
        visitorId: b.visitorId, sessionId: b.sessionId, path: "/schemes",
        attribution: b.attribution || undefined,
        username: c.phone, name: c.name, role: "teacher", source: "doc_shop_customers",
        actorKey: `customer:${c.id}`, detail: { via: "signup" },
      };
      require("../utils/linkAudit").recordLinkAuditHome({ ...audit, eventType: "login.success" }, req, { server: true }).catch(() => {});
      const code = b.refCode || b.ref || (b.attribution && b.attribution.refCode);
      if (code) require("../utils/referrals").attributeHome({
        code, visitorId: b.visitorId, referredType: "teacher", referredKey: `customer:${c.id}`,
        referredLabel: c.name, guardContact: c.phone,
      }).catch(() => {});
    } catch { /* audit/referrals are best-effort */ }
    res.status(201).json({ token: signCustomer(c), customer: R.customerView(c) });
  }));
  router.post("/public/login", express.json({ limit: "16kb" }), limiter(20, 15 * 60000), wrap(async (req, res) => {
    const store = await getStore();
    const c = await S.login(store, (req.body || {}).phone, (req.body || {}).password);
    try {
      const b = req.body || {};
      require("../utils/linkAudit").recordLinkAuditHome({
        eventType: "login.success",
        visitorId: b.visitorId, sessionId: b.sessionId, path: "/schemes",
        attribution: b.attribution || undefined,
        username: c.phone, name: c.name, role: "teacher", source: "doc_shop_customers",
        actorKey: `customer:${c.id}`, detail: { via: "login" },
      }, req, { server: true }).catch(() => {});
    } catch { /* audit is best-effort */ }
    res.json({ token: signCustomer(c), customer: R.customerView(c) });
  }));

  /* =================== CUSTOMER =================== */
  router.get("/app/me", customer, wrap(async (req, res) => res.json({ customer: R.customerView(req.customer) })));
  /* Own referral code + stats (Account > Refer a teacher). */
  router.get("/app/me/referral", customer, wrap(async (req, res) => {
    const REF = require("../utils/referrals");
    const { myReferrals } = require("../controllers/referralsFinance.controller");
    const pool = await REF.homePool();
    const data = await myReferrals(pool, {
      ownerType: "teacher", ownerId: String(req.customer.id),
      ownerLabel: req.customer.name || "", ownerContact: req.customer.phone || "",
    });
    if (!data) return res.status(500).json({ message: "Could not load your referral code." });
    res.json(data);
  }));
  router.put("/app/me", customer, json, wrap(async (req, res) => res.json({ customer: await S.updateProfile(req.store, req.customer.id, req.body || {}) })));
  router.post("/app/me/password", customer, json, wrap(async (req, res) => res.json(await S.changePassword(req.store, req.customer.id, req.body || {}))));
  router.get("/app/library", customer, wrap(async (req, res) => res.json({ designs: S.library(req.query.type || req.customer.school_type) })));
  // update 47: KICD-approved course books for a design (names only)
  router.get("/app/coursebooks", customer, wrap(async (req, res) => res.json({ designKey: String(req.query.designKey || ""), ...require("../utils/coursebooks").forDesign(req.query.designKey) })));
  router.get("/app/library/:key", customer, wrap(async (req, res) => {
    const d = S.builtinDesign(req.query.type || req.customer.school_type, req.params.key);
    if (!d) return res.status(404).json({ message: "Curriculum design not found." });
    res.json({ design: d });
  }));
  router.post("/app/generate/scheme", customer, json, wrap(async (req, res) => {
    const out = await S.generateScheme(req.store, req.customer, req.body || {}, await settingsOf(req.store));
    res.status(out.id ? 201 : 200).json(out);
  }));
  router.post("/app/lesson-plans", customer, json, wrap(async (req, res) => res.status(201).json(await S.createLessonPlan(req.store, req.customer, req.body || {}))));
  router.get("/app/docs", customer, wrap(async (req, res) => res.json({ docs: await S.listDocs(req.store, req.customer, await settingsOf(req.store)) })));
  router.get("/app/docs/:id", customer, wrap(async (req, res) => res.json(await S.readDoc(req.store, req.customer, req.params.id, await settingsOf(req.store)))));
  router.put("/app/docs/:id", customer, json, wrap(async (req, res) => res.json(await S.updateDoc(req.store, req.customer, req.params.id, req.body || {}))));
  router.delete("/app/docs/:id", customer, wrap(async (req, res) => res.json(await S.deleteDoc(req.store, req.customer, req.params.id))));
  router.post("/app/docs/:id/record", customer, wrap(async (req, res) => { const r = await S.recordFromScheme(req.store, req.customer, req.params.id, await settingsOf(req.store)); res.status(r.existing ? 200 : 201).json(r); }));
  router.post("/app/docs/:id/lesson-plan", customer, json, wrap(async (req, res) => { const r = await S.planFromScheme(req.store, req.customer, req.params.id, (req.body || {}).rowIndex); res.status(r.existing ? 200 : 201).json(r); }));
  router.post("/app/docs/:id/pay", customer, json, limiter(12, 10 * 60000), wrap(async (req, res) => {
    const b = req.body || {};
    const out = await S.startPayment(req.store, req.customer, req.params.id, b.phone, await settingsOf(req.store),
      { stkPush: (t, p) => mpesa.stkPush(t, p), callbackUrl: callbackUrl(), wallet: await walletOf(), amount: b.amount, useWallet: !!b.useWallet });
    res.status(201).json(out);
  }));
  // update 71: the teacher's own Doravo wallet
  require("./wallet.hooks").mountWallet(router, { path: "/app/wallet", mw: [customer], getStore: walletOf,
    ownerOf: async (req) => require("../utils/wallet/rules").owner("docs", req.customer.id, `${req.customer.name || "Teacher"} (0${String(req.customer.phone || "").slice(-9)})`) });
  // update 43: "I paid but it is still locked" (Finance checks the M-Pesa code), your data, delete account
  router.post("/app/docs/:id/claim", customer, json, limiter(10, 60 * 60000), wrap(async (req, res) => res.json(await S.claimPayment(req.store, req.customer, req.params.id, (req.body || {}).receipt, await settingsOf(req.store)))));
  router.get("/app/me/data", customer, wrap(async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.json(await S.exportMyData(req.store, req.customer));
  }));
  router.post("/app/me/delete", customer, json, limiter(5, 60 * 60000), wrap(async (req, res) => res.json(await S.deleteAccount(req.store, req.customer, (req.body || {}).password))));
  router.get("/app/orders", customer, wrap(async (req, res) => res.json({ orders: await S.customerOrders(req.store, req.customer) })));
  router.get("/app/orders/:id", customer, wrap(async (req, res) => res.json(await S.orderStatus(req.store, req.customer, req.params.id, { stkQuery: (t, id) => mpesa.stkQuery(t, id), wallet: await walletOf() }))));
  router.get("/app/docs/:id/export/:fmt", customer, wrap(async (req, res) => {
    const fmt = String(req.params.fmt);
    if (!["pdf", "docx", "excel"].includes(fmt)) return res.status(400).json({ message: "Unknown format" });
    const doc = await S.ownDoc(req.store, req.customer, req.params.id);
    if (!doc.paid) return res.status(402).json({ message: "Unlock this document to download it." });
    const file = await exporter(doc, req.customer, fmt);
    res.setHeader("Content-Type", file.type);
    res.setHeader("Content-Disposition", require("../utils/contentDisposition").attachment(file.name, "document"));
    res.setHeader("Cache-Control", "private, no-store");
    res.send(file.buffer);
  }));

  /* =================== DORAVO FINANCE =================== */
  router.get("/desk/overview", ...desk, wrap(async (req, res) => res.json(await S.deskOverview(req.store, await settingsOf(req.store)))));
  router.get("/desk/orders", ...desk, wrap(async (req, res) => res.json({ orders: await S.deskOrders(req.store, req.query || {}) })));
  router.post("/desk/orders/:id/confirm", ...desk, json, wrap(async (req, res) => res.json({ order: await S.confirmOrder(req.store, req.params.id, (req.body || {}).receipt, by(req), await walletOf()) })));
  router.post("/desk/orders/:id/refund", ...desk, json, wrap(async (req, res) => res.json(await S.refundOrder(req.store, req.params.id, (req.body || {}).reason, by(req)))));
  router.get("/desk/customers", ...desk, wrap(async (req, res) => res.json({ customers: await S.deskCustomers(req.store, req.query || {}) })));
  router.post("/desk/customers/:id/suspend", ...desk, json, wrap(async (req, res) => res.json({ customer: await S.setCustomerStatus(req.store, req.params.id, !!(req.body || {}).suspended, by(req)) })));
  router.post("/desk/customers/:id/reset-password", ...desk, wrap(async (req, res) => res.json(await S.resetCustomerPassword(req.store, req.params.id, by(req)))));
  router.get("/desk/settings", ...desk, wrap(async (req, res) => res.json({ settings: await settingsOf(req.store) })));
  router.put("/desk/settings", ...desk, json, wrap(async (req, res) => res.json({ settings: await S.saveSettings(req.store, req.body || {}, by(req)) })));
  // update 43: why the M-Pesa prompt does not come, and a KSh 1 test prompt
  router.get("/desk/mpesa", ...desk, wrap(async (req, res) => { let cb = ""; try { cb = callbackUrl(); } catch { cb = ""; } res.json(S.mpesaCheck(process.env, cb)); }));
  router.post("/desk/mpesa/test", ...desk, json, limiter(6, 10 * 60000), wrap(async (req, res) => {
    let cb = ""; try { cb = callbackUrl(); } catch { cb = ""; }
    const check = S.mpesaCheck(process.env, cb);
    const out = await S.mpesaTest(mpesa, (req.body || {}).phone, cb);
    await req.store.audit(by(req), "mpesa.test", "settings", null, { ok: out.ok, message: out.message });
    res.json({ ...out, check });
  }));
  router.get("/desk/audit", ...desk, wrap(async (req, res) => res.json({ audit: await req.store.listAudit() })));

  router.all("*", (req, res) => res.status(404).json({ message: "Not found" }));

  // update 43: every minute, ask Safaricom about prompts whose callback has not arrived, so a teacher who paid
  // gets the document even if the callback is lost (only on the real server, never in tests).
  if (!deps.store && process.env.DOCSHOP_RECONCILE !== "0" && process.env.NODE_ENV !== "test") {
    let busy = false;
    const timer = setInterval(async () => {
      if (busy || !mpesa.isConfigured("market")) return;
      busy = true;
      try { const r = await S.reconcilePending(await getStore(), (t, id) => mpesa.stkQuery(t, id), new Date(), await walletOf()); if (r.paid) console.log(`[doc-shop] unlocked ${r.paid} paid order(s) from M-Pesa status`); }
      catch (e) { console.warn("[doc-shop] reconcile:", e.message); }
      // update 71: wallet top ups whose callback is late (the same Doravo paybill)
      try { const w = await walletOf(); if (w) { const r = await require("../utils/wallet/service").reconcileTopups(w, (t, id) => mpesa.stkQuery(t, id)); if (r.paid) console.log(`[wallet] added ${r.paid} top up(s) from M-Pesa status`); } }
      catch (e) { console.warn("[wallet] reconcile:", e.message); }
      busy = false;
    }, 60000);
    if (timer.unref) timer.unref();
  }
  return router;
}

/* The files: the same exporters as the school version, with the teacher's own school name on top and
   signature lines for the HoD / Deputy (no Doravo approval stamp: there is no school review here). */
async function buildFile(doc, customer, fmt) {
  const F = require("../utils/profDocFormats");
  const X = require("../utils/profDocExport");
  const RX = require("../utils/reportExport");
  const format = F.FORMATS[doc.format] || F.formatForType(doc.school_type);
  const title = F.kindTitle(format, doc.kind);
  const h = doc.header || {};
  const institution = {
    schoolName: h.school || customer.school_name || "", address: "", phone: "", email: "", website: "", motto: "",
    logoDiskPath: null, governmentLogoDiskPath: null, stampDiskPath: null, reportTheme: null,
    profile: require("../utils/institutionProfiles").profileFromSettings(null),
  };
  const full = { ...doc, teacher_name: h.teacher || customer.name, status: "draft", header: { ...h, termWord: "Term" } };
  const xctx = { reviewerTitle: "Head of department", institution, title, noApproval: true };
  const base = fileSafe(`${title}-${doc.subject}-${doc.class_name}-Term${doc.term}-${doc.year}`);
  if (fmt === "excel") {
    const buffer = await RX.buildReportWorkbook(X.workbookSheets(full, format, title), { schoolName: institution.schoolName, examinationName: `Term ${doc.term}, ${doc.year}` });
    return { buffer, name: `${base}.xlsx`, type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
  }
  if (fmt === "docx") {
    const buffer = await X.buildDocx(full, format, xctx);
    return { buffer, name: `${base}.docx`, type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
  }
  const buffer = await RX.buildReportPdf({
    institution, reportTitle: title, examinationName: `${doc.subject} · ${doc.class_name} · Term ${doc.term}, ${doc.year}`,
    subtitle: doc.kind === "lesson_plan" ? doc.title : format.label, landscape: doc.kind !== "lesson_plan", sections: X.pdfSections(full, format, xctx), security: null, plain: true,
  });
  return { buffer, name: `${base}.pdf`, type: "application/pdf" };
}

module.exports = createDocShopRouter;
module.exports.buildFile = buildFile;
module.exports._test = { signCustomer, readCustomerToken, secret, TYP };
