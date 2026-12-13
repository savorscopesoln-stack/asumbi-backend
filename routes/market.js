/* =========================================================================
   /api/market — DORAVO CONTRIBUTORS MARKETPLACE (update 33)
   Teachers sell exam papers, assignments and question sets; schools buy them with
   M-Pesa and put them straight into E-Assessments or the LMS question bank.

   Mounted in server.js WITHOUT a global protect, because it has four audiences:
     /public/*  no login      meta, independent contributor sign-up and sign-in, images
     /studio/*  contributor   a school teacher (school login) OR an independent contributor
                              (marketplace login, signed with a separate secret so it can
                              never open any school API, socket or download link)
     /shop/*    school        office accounts (admin / module admin, sub-admins with the
                              "Marketplace" page) buy; teachers browse, use bought items,
                              rate, report and ask the office to buy
     /desk/*    Doravo        role "finance" only (financeOnly, no admin bypass): verify
                              contributors, review every item, reports, orders, refunds,
                              monthly payouts, settings
   The M-Pesa callback is a separate router (routes/marketHooks.js) mounted before the
   global JSON parser, like the student-fees hooks.
========================================================================= */
const express = require("express");
const jwt = require("jsonwebtoken");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const R = require("../utils/market/rules");
const S = require("../utils/market/service");
const P = require("../utils/market/paper");
const D = require("../utils/market/deliver");
const B = require("../utils/market/bundle"); // update 85: many papers in one ZIP, marking schemes as separate documents

const MKT_TYP = "market-contributor";
const marketSecret = () => `${process.env.JWT_SECRET || "doravo_core_secret"}::${MKT_TYP}`;
const signContributor = (c) => jwt.sign({ typ: MKT_TYP, cid: c.id }, marketSecret(), { expiresIn: "7d" });
function readContributorToken(token) {
  try { const d = jwt.verify(String(token || ""), marketSecret()); return d && d.typ === MKT_TYP && Number.isInteger(d.cid) ? d : null; } catch { return null; }
}

const OFFICE = new Set(["admin", "module_admin"]);
const SUBS = new Set(["sub_admin", "sub_admin_2"]);
const isBuyer = (u) => !!u && !u.examOnly && (OFFICE.has(u.role) || (SUBS.has(u.role) && Array.isArray(u.permissions) && u.permissions.includes("Marketplace")));
const isSchoolStaff = (u) => !!u && !u.examOnly && (isBuyer(u) || u.role === "teacher");

/* Small in-memory limiter for the public sign-up / sign-in (per IP + route). */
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

const IMG_TYPES = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" };
const imageUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 4 * 1024 * 1024, files: 6 },
  fileFilter: (req, f, cb) => (IMG_TYPES[f.mimetype] ? cb(null, true) : cb(Object.assign(new Error("Only PNG, JPG, WEBP or GIF images."), { status: 400 }))) });
const docxUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
const runUpload = (mw) => (req, res) => new Promise((resolve, reject) => mw(req, res, (e) => (e ? reject(Object.assign(e, { status: e.status || 400 })) : resolve())));

function createMarketRouter(deps = {}) {
  const db = deps.db || require("../config/db");
  const mpesa = deps.mpesa || require("../services/studentFees/providers/mpesa");
  const protect = deps.protect || require("../middleware/authMiddleware").protect;
  const financeOnly = deps.financeOnly || require("../middleware/financeAuth").financeOnly;
  const getPool = deps.marketPool || (() => S.marketPool(db));
  const callbackUrl = deps.callbackUrl || (() => require("./marketHooks").marketHookUrl());
  const institutionOf = deps.institutionOf || (async (pool) => require("../utils/reportExport").getInstitutionHeader(pool));
  const imageDir = deps.imageDir || D.MARKET_IMG_DIR;
  // update 34: in-app notices in the school's own inbox (best-effort, injectable for tests)
  const notifyOffice = deps.notifyOffice || ((pool, page, opts) => require("../utils/notify").notifyOffice(pool, page, opts));
  const router = express.Router();

  const wrap = (fn) => async (req, res, next) => {
    try { await fn(req, res, next); } catch (e) {
      const st = e && e.status >= 400 && e.status < 600 ? e.status : 500;
      if (st === 500) console.error("[market]", req.method, req.originalUrl, e);
      if (!res.headersSent) res.status(st).json({ message: st === 500 ? "Something went wrong in the marketplace. Try again." : e.message, ...(e.problems ? { problems: e.problems } : {}) });
    }
  };
  const settingsOf = async (pool) => S.getSettings(pool);
  // update 71: the Doravo wallet store (tests that inject a db and no wallet keep the old, wallet-free flow)
  const WR = require("../utils/wallet/rules");
  const walletOf = "wallet" in deps ? async () => deps.wallet : (deps.db || deps.marketPool) ? async () => null
    : async () => { try { return await require("../utils/wallet/service").walletStore(db); } catch (e) { console.warn("[market] wallet not available:", e.message); return null; } };
  // update 72: refunds and payouts sent with M-Pesa (utils/sendMoney). Tests that inject a pool and no store skip it.
  const SM = require("../utils/sendMoney/service");
  const sendoutsOf = "sendouts" in deps ? async () => deps.sendouts : (deps.db || deps.marketPool) ? async () => null
    : async () => { try { return await SM.sendoutStore(db); } catch (e) { console.warn("[send-money] not available:", e.message); return null; } };
  require("../utils/sendMoney/areas").registerAll(require("../utils/sendMoney/areas").marketAreas({ getPool, S, MR: R, walletOf }));
  const publicSettings = (s) => ({ commissionPct: s.commissionPct, contributorPct: 100 - s.commissionPct, holdDays: s.holdDays, minPayout: s.minPayout, minPrice: s.minPrice, maxPrice: s.maxPrice, sampleQuestions: s.sampleQuestions });
  const imagePath = (name) => { const n = String(name || ""); if (!R.IMG_NAME_RE.test(n)) return null; const abs = path.join(imageDir, n); return fs.existsSync(abs) ? abs : null; };

  /* =================== PUBLIC =================== */
  router.get("/public/meta", wrap(async (req, res) => {
    const pool = await getPool();
    let mpesaReady = false; try { mpesaReady = !!mpesa.isConfigured("market"); } catch { mpesaReady = false; }
    res.json({ curricula: R.CURRICULA, types: R.TYPES, categories: R.CATEGORIES, questionTypes: R.QUESTION_TYPES, reportReasons: R.REPORT_REASONS, limits: R.LIMITS,
      settings: publicSettings(await settingsOf(pool)), mpesaReady });
  }));
  router.post("/public/signup", express.json({ limit: "64kb" }), limiter(8, 15 * 60000), wrap(async (req, res) => {
    const pool = await getPool();
    const c = await S.signupIndependent(pool, req.body || {});
    res.status(201).json({ token: signContributor(c), contributor: S.contributorView(c) });
  }));
  router.post("/public/login", express.json({ limit: "16kb" }), limiter(20, 15 * 60000), wrap(async (req, res) => {
    const pool = await getPool();
    const c = await S.loginIndependent(pool, req.body && req.body.email, req.body && req.body.password);
    res.json({ token: signContributor(c), contributor: S.contributorView(c) });
  }));
  // Diagrams: unguessable random names (96 bits). Sample-question images are shown before buying; the rest are only named to people entitled to the paper.
  router.get("/img/:name", (req, res) => {
    const abs = imagePath(req.params.name);
    if (!abs) return res.status(404).json({ message: "Not found" });
    res.setHeader("Cache-Control", "public, max-age=604800, immutable");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.sendFile(abs);
  });

  /* =================== STUDIO (contributors) =================== */
  const studioAuth = (req, res, next) => {
    const h = req.headers.authorization || "";
    const token = h.startsWith("Bearer ") ? h.slice(7) : null;
    if (!token) return res.status(401).json({ message: "Sign in first." });
    const d = readContributorToken(token);
    if (d) { req.mkt = { kind: "independent", cid: d.cid }; return next(); }
    return protect(req, res, () => {
      if (req.user.role !== "teacher" || req.user.examOnly) return res.status(403).json({ message: "Only teachers can sell on the marketplace. School office accounts buy from Marketplace instead." });
      req.mkt = { kind: "teacher", tenant: String(req.user.tenant || "default").toLowerCase(), teacherId: req.user.id };
      next();
    });
  };
  const loadContributor = wrap(async (req, res, next) => {
    const pool = await getPool();
    req.mpool = pool;
    req.contributor = req.mkt.kind === "independent" ? await S.contributorById(pool, req.mkt.cid) : await S.contributorByTeacher(pool, req.mkt.tenant, req.mkt.teacherId);
    if (req.mkt.kind === "independent" && (!req.contributor || req.contributor.kind !== "independent")) return res.status(401).json({ message: "Sign in again." });
    next();
  });
  const needContributor = (req, res, next) => (req.contributor ? next() : res.status(403).json({ message: "Apply to become a contributor first." }));
  const studio = [studioAuth, loadContributor];
  const studioC = [...studio, needContributor];
  const json = express.json({ limit: "3mb" });

  router.get("/studio/me", ...studio, wrap(async (req, res) => {
    const s = await settingsOf(req.mpool);
    const out = { kind: req.mkt.kind, contributor: S.contributorView(req.contributor), settings: publicSettings(s) };
    if (req.contributor) {
      const n = await S.notices(req.mpool, req.contributor.id);
      out.unread = n.filter((x) => !x.read).length;
    } else {
      out.canApply = req.mkt.kind === "teacher";
      out.suggested = { displayName: req.user?.username || "", schoolName: "" };
      try {
        if (req.pool) {
          const t = await req.pool.request().input("id", require("mssql").Int, req.mkt.teacherId).query(`SELECT TOP 1 name FROM Teachers WHERE id = @id`);
          if (t.recordset?.[0]?.name) out.suggested.displayName = t.recordset[0].name;
          out.suggested.schoolName = (await institutionOf(req.pool)).schoolName || "";
        }
      } catch { /* suggestions only */ }
    }
    res.json(out);
  }));
  router.post("/studio/apply", ...studio, json, wrap(async (req, res) => {
    if (req.mkt.kind !== "teacher") return res.status(400).json({ message: "You already have a contributor account." });
    let teacherName = "", schoolName = "";
    try {
      if (req.pool) {
        const t = await req.pool.request().input("id", require("mssql").Int, req.mkt.teacherId).query(`SELECT TOP 1 name FROM Teachers WHERE id = @id`);
        teacherName = t.recordset?.[0]?.name || "";
        schoolName = (await institutionOf(req.pool)).schoolName || "";
      }
    } catch { /* optional */ }
    const c = await S.applyTeacher(req.mpool, { tenant: req.mkt.tenant, teacherId: req.mkt.teacherId, teacherName, schoolName }, req.body || {});
    res.status(201).json({ contributor: S.contributorView(c) });
  }));
  router.put("/studio/me", ...studioC, json, wrap(async (req, res) => {
    res.json({ contributor: S.contributorView(await S.updateProfile(req.mpool, req.contributor, req.body || {})) });
  }));
  router.post("/studio/password", ...studioC, json, wrap(async (req, res) => {
    if (req.mkt.kind !== "independent") return res.status(400).json({ message: "Change your school password from your school profile." });
    await S.changePassword(req.mpool, req.contributor, req.body && req.body.current, req.body && req.body.next);
    res.json({ ok: true });
  }));
  router.get("/studio/notices", ...studioC, wrap(async (req, res) => res.json({ notices: await S.notices(req.mpool, req.contributor.id) })));
  router.post("/studio/notices/read", ...studioC, wrap(async (req, res) => { await S.readNotices(req.mpool, req.contributor.id); res.json({ ok: true }); }));

  router.get("/studio/items", ...studioC, wrap(async (req, res) => res.json({ items: await S.listMyItems(req.mpool, req.contributor.id) })));
  router.post("/studio/items", ...studioC, json, wrap(async (req, res) => res.status(201).json(await S.createItem(req.mpool, req.contributor, req.body || {}))));
  router.get("/studio/items/:id", ...studioC, wrap(async (req, res) => res.json(await S.getMyItem(req.mpool, req.contributor, toId(req.params.id)))));
  router.put("/studio/items/:id", ...studioC, json, wrap(async (req, res) => res.json(await S.saveDraft(req.mpool, req.contributor, toId(req.params.id), req.body || {}))));
  router.post("/studio/items/:id/submit", ...studioC, wrap(async (req, res) => res.json(await S.submitItem(req.mpool, req.contributor, toId(req.params.id), await settingsOf(req.mpool)))));
  router.post("/studio/items/:id/withdraw", ...studioC, wrap(async (req, res) => res.json(await S.withdrawItem(req.mpool, req.contributor, toId(req.params.id)))));
  router.post("/studio/items/:id/pause", ...studioC, json, wrap(async (req, res) => res.json(await S.pauseItem(req.mpool, req.contributor, toId(req.params.id), !!(req.body && req.body.paused)))));
  router.delete("/studio/items/:id", ...studioC, wrap(async (req, res) => { await S.deleteItem(req.mpool, req.contributor, toId(req.params.id)); res.json({ ok: true }); }));
  router.get("/studio/items/:id/paper", ...studioC, wrap(async (req, res) => {
    const it = await S.getMyItem(req.mpool, req.contributor, toId(req.params.id));
    const meta = R.cleanMeta(it.working.meta), content = R.cleanContent(it.working.content);
    const scheme = req.query.scheme === "1";
    if (req.query.format === "docx") { // update 85: the contributor's own editable copy
      const buf = await P.buildPaperDocx({ meta, content, scheme, institution: { schoolName: "" }, footer: contributorFooter(req.contributor) });
      return sendFile(res, buf, DOCX, `${P.fileSafe(meta.title)}${scheme ? " - marking scheme" : ""}.docx`);
    }
    const pdf = await P.buildPaperPdf({ meta, content, scheme, imagePath, institution: { schoolName: "SAMPLE SCHOOL (preview)" }, licence: { schoolName: "preview only", code: "DCL-PREV-IEW0" } });
    sendFile(res, pdf, "application/pdf", `${P.fileSafe(meta.title)}${scheme ? " - marking scheme" : ""} (preview).pdf`);
  }));
  // update 85: download several of MY items at once — a ZIP with each paper and its marking scheme as separate documents.
  router.get("/studio/items-zip", ...studioC, wrap(async (req, res) => {
    const ids = B.parseIds(req.query.ids);
    if (!ids.length) return res.status(400).json({ message: "Choose at least one item." });
    const entries = [];
    for (const id of ids) {
      const it = await S.getMyItem(req.mpool, req.contributor, id);
      const meta = R.cleanMeta(it.working.meta), content = R.cleanContent(it.working.content);
      entries.push({ name: meta.title || it.item.title, meta, content });
    }
    const footer = contributorFooter(req.contributor);
    const buf = await B.buildBundle(entries, { format: B.cleanFormat(req.query.format), docs: B.cleanDocs(req.query.docs),
      build: (e, { scheme, ext }) => (ext === "docx"
        ? P.buildPaperDocx({ meta: e.meta, content: e.content, scheme, institution: { schoolName: "" }, footer })
        : P.buildPaperPdf({ meta: e.meta, content: e.content, scheme, imagePath, institution: { schoolName: "" }, footer })) });
    sendFile(res, buf, "application/zip", entries.length === 1 ? `${P.fileSafe(entries[0].name)}.zip` : `My marketplace items (${entries.length}).zip`);
  }));
  router.post("/studio/images", ...studioC, wrap(async (req, res) => {
    await runUpload(imageUpload.array("images", 6))(req, res);
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ message: "Choose an image." });
    fs.mkdirSync(imageDir, { recursive: true });
    const names = files.map((f) => {
      const name = `${crypto.randomBytes(12).toString("hex")}${IMG_TYPES[f.mimetype]}`;
      fs.writeFileSync(path.join(imageDir, name), f.buffer);
      return name;
    });
    res.status(201).json({ names });
  }));
  router.post("/studio/import", ...studioC, wrap(async (req, res) => {
    await runUpload(docxUpload.single("file"))(req, res);
    if (!req.file) return res.status(400).json({ message: "Choose a Word (.docx) file." });
    const mammoth = require("mammoth");
    let text = "";
    try { text = (await mammoth.extractRawText({ buffer: req.file.buffer })).value || ""; } catch { return res.status(400).json({ message: "That file could not be read. Save it as a Word .docx file and try again." }); }
    const content = R.parseQuestionLines(text.split(/\r?\n/));
    if (!content.questions.length) return res.status(400).json({ message: "No questions were found. Start each question with Q1., Q2. … as shown in the template." });
    res.json({ content });
  }));
  router.get("/studio/earnings", ...studioC, wrap(async (req, res) => res.json({ ...(await S.earnings(req.mpool, req.contributor.id)), settings: publicSettings(await settingsOf(req.mpool)) })));

  /* =================== SHOP (schools) =================== */
  const school = (req, res, next) => protect(req, res, () => {
    if (!isSchoolStaff(req.user)) return res.status(403).json({ message: "The marketplace is for school office accounts with the Marketplace page, and teachers." });
    req.buyerTenant = String(req.user.tenant || "default").toLowerCase();
    next();
  });
  const buyerOnly = (req, res, next) => (isBuyer(req.user) ? next() : res.status(403).json({ message: "Only the school office (Marketplace page) can buy. Use “Ask the office to buy”." }));
  const withPool = wrap(async (req, res, next) => { req.mpool = await getPool(); next(); });
  const shop = [school, withPool];
  const schoolName = async (req) => {
    if (req._schoolName !== undefined) return req._schoolName;
    try { req._schoolName = (await institutionOf(req.pool)).schoolName || req.buyerTenant; } catch { req._schoolName = req.buyerTenant; }
    return req._schoolName;
  };
  const who = async (req) => ({ tenant: req.buyerTenant, schoolName: await schoolName(req), user: { id: req.user.id, name: req.user.username, username: req.user.username } });

  router.get("/shop/items", ...shop, wrap(async (req, res) => res.json(await S.browse(req.mpool, req.buyerTenant, req.query || {}))));
  router.get("/shop/items/:id", ...shop, wrap(async (req, res) => {
    const d = await S.itemDetail(req.mpool, req.buyerTenant, toId(req.params.id), await settingsOf(req.mpool));
    res.json({ ...d, canBuy: isBuyer(req.user) });
  }));
  router.post("/shop/items/:id/buy", ...shop, buyerOnly, json, wrap(async (req, res) => {
    const w = await who(req);
    const b = req.body || {};
    const out = await S.startOrder(req.mpool, { ...w, phone: b.phone, itemId: toId(req.params.id), amount: b.amount, useWallet: !!b.useWallet },
      { stkPush: mpesa.stkPush, callbackUrl: callbackUrl(), wallet: await walletOf(), settings: await settingsOf(req.mpool) });
    res.status(201).json(out);
  }));
  // update 71: the school's Doravo wallet (the same one Subscription & payments uses). Anyone who can see the shop sees
  // the balance; only the office (Marketplace page) adds money.
  require("./wallet.hooks").mountWallet(router, { path: "/shop/wallet", mw: shop, getStore: walletOf,
    ownerOf: async (req) => WR.owner("school", req.buyerTenant, await schoolName(req)), canTopup: (req) => isBuyer(req.user) });
  router.get("/shop/orders", ...shop, buyerOnly, wrap(async (req, res) => res.json({ orders: await S.schoolOrders(req.mpool, req.buyerTenant) })));
  // Report Centre (update 33): the school's marketplace purchases and library, with the letterhead.
  router.get("/shop/report/:fmt", ...shop, buyerOnly, wrap(async (req, res) => {
    const fmt = req.params.fmt === "excel" ? "excel" : "pdf";
    const RX = require("../utils/reportExport");
    const inst = await institutionOf(req.pool).catch(() => ({ schoolName: req.buyerTenant }));
    const [orders, lib] = await Promise.all([S.schoolOrders(req.mpool, req.buyerTenant), S.library(req.mpool, req.buyerTenant)]);
    const from = req.query.from ? new Date(req.query.from) : null, to = req.query.to ? new Date(`${req.query.to}T23:59:59`) : null;
    const inRange = (d) => (!from || isNaN(from) || new Date(d) >= from) && (!to || isNaN(to) || new Date(d) <= to);
    const o = orders.filter((x) => inRange(x.at)).map((x) => ({ ...x, ref: `DCM${x.id}`, date: x.at ? x.at.slice(0, 10) : "", amountText: x.amount.toFixed(2), statusText: x.status[0].toUpperCase() + x.status.slice(1) }));
    const l = lib.filter((x) => inRange(x.boughtAt)).map((x) => ({ title: x.item.title, type: x.item.typeLabel, level: x.item.level, subject: x.item.subject, teacher: x.item.contributor ? x.item.contributor.name : "", code: x.code, bought: x.boughtAt ? x.boughtAt.slice(0, 10) : "", used: x.deliveries }));
    const paid = o.filter((x) => x.status === "paid").reduce((s2, x) => s2 + x.amount, 0);
    const oc = [{ key: "ref", header: "Order" }, { key: "date", header: "Date" }, { key: "title", header: "Item" }, { key: "amountText", header: "Amount (KSh)" }, { key: "statusText", header: "Status" }, { key: "receipt", header: "M-Pesa receipt" }, { key: "buyer", header: "Bought by" }];
    const lc = [{ key: "title", header: "Item" }, { key: "type", header: "Type" }, { key: "level", header: "Class" }, { key: "subject", header: "Subject" }, { key: "teacher", header: "Teacher" }, { key: "code", header: "Licence" }, { key: "bought", header: "Bought" }, { key: "used", header: "Times used" }];
    const period = [req.query.from, req.query.to].filter(Boolean).join(" to ") || "All time";
    const title = "Marketplace purchases";
    if (fmt === "excel") {
      const buf = await RX.buildReportWorkbook([{ name: "Orders", title, subtitle: period, columns: oc, rows: o, totals: { title: "Total paid", amountText: paid.toFixed(2) } }, { name: "Library", title: "Marketplace library", subtitle: period, columns: lc, rows: l }], { schoolName: inst.schoolName });
      return RX.sendExcelBuffer(res, buf, "marketplace-purchases.xlsx");
    }
    const pdf = await RX.buildReportPdf({ institution: inst, reportTitle: title, subtitle: period, landscape: true,
      sections: [{ stats: [{ label: "Paid orders", value: String(o.filter((x) => x.status === "paid").length) }, { label: "Total paid", value: `KSh ${paid.toFixed(2)}` }, { label: "Items owned", value: String(l.length) }], statsPerRow: 3 },
        { heading: "Orders", columns: oc, rows: o.length ? o : [{ ref: "No orders in this period." }] }, { heading: "Library", columns: lc, rows: l.length ? l : [{ title: "Nothing bought in this period." }] }],
      security: { protect: false } });
    RX.sendPdfBuffer(res, pdf, "marketplace-purchases.pdf");
  }));
  router.get("/shop/orders/:id", ...shop, wrap(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await S.orderStatus(req.mpool, req.buyerTenant, toId(req.params.id), { stkQuery: mpesa.stkQuery }));
  }));
  router.get("/shop/library", ...shop, wrap(async (req, res) => res.json({ items: await S.library(req.mpool, req.buyerTenant) })));
  router.get("/shop/library/:id", ...shop, wrap(async (req, res) => {
    const x = await S.licencedContent(req.mpool, req.buyerTenant, toId(req.params.id));
    res.json({ ...x, totalMarks: R.totalMarks(x.content), deliveries: await S.deliveries(req.mpool, req.buyerTenant, x.licence.id) });
  }));
  router.get("/shop/library/:id/paper", ...shop, wrap(async (req, res) => {
    const x = await S.licencedContent(req.mpool, req.buyerTenant, toId(req.params.id));
    const inst = await institutionOf(req.pool).catch(() => ({}));
    const scheme = req.query.scheme === "1";
    const licence = { code: x.licence.code, schoolName: inst.schoolName || req.buyerTenant };
    const base = `${P.fileSafe(x.meta.title)}${scheme ? " - marking scheme" : ""}`;
    if (req.query.format === "docx") {
      const buf = await P.buildPaperDocx({ meta: x.meta, content: x.content, licence, institution: inst, scheme });
      return sendFile(res, buf, DOCX, `${base}.docx`);
    }
    const pdf = await P.buildPaperPdf({ meta: x.meta, content: x.content, licence, institution: inst, scheme, imagePath });
    sendFile(res, pdf, "application/pdf", `${base}.pdf`);
  }));
  // update 85: download several bought items at once — a ZIP; every paper and its marking scheme are separate
  // documents (PDF, Word or both), each with the school letterhead and its own licence line.
  router.get("/shop/library-zip", ...shop, wrap(async (req, res) => {
    const ids = B.parseIds(req.query.ids);
    if (!ids.length) return res.status(400).json({ message: "Choose at least one item from your library." });
    const inst = await institutionOf(req.pool).catch(() => ({}));
    const schoolName = inst.schoolName || req.buyerTenant;
    const entries = [];
    for (const id of ids) {
      const x = await S.licencedContent(req.mpool, req.buyerTenant, id); // 404 for anything the school does not own
      entries.push({ name: x.meta.title, meta: x.meta, content: x.content, licence: { code: x.licence.code, schoolName } });
    }
    const buf = await B.buildBundle(entries, { format: B.cleanFormat(req.query.format), docs: B.cleanDocs(req.query.docs),
      build: (e, { scheme, ext }) => (ext === "docx"
        ? P.buildPaperDocx({ meta: e.meta, content: e.content, licence: e.licence, institution: inst, scheme })
        : P.buildPaperPdf({ meta: e.meta, content: e.content, licence: e.licence, institution: inst, scheme, imagePath })) });
    sendFile(res, buf, "application/zip", entries.length === 1 ? `${P.fileSafe(entries[0].name)}.zip` : `Marketplace papers (${entries.length}).zip`);
  }));
  router.post("/shop/library/:id/deliver", ...shop, json, wrap(async (req, res) => {
    const x = await S.licencedContent(req.mpool, req.buyerTenant, toId(req.params.id));
    const target = req.body && req.body.target;
    const user = req.user;
    let out;
    if (target === "e-assessment") {
      const teacherId = user.role === "teacher" ? user.id : (req.body.teacherId || null);
      out = await D.deliverToEAssessment({ pool: req.pool, req, meta: x.meta, content: x.content, classId: req.body.classId, teacherId, title: req.body.title, licence: x.licence });
      await S.recordDelivery(req.mpool, { licenceId: x.licence.id, tenant: req.buyerTenant, target, refId: out.assessmentId, user: { id: user.id, name: user.username } });
    } else if (target === "question-bank") {
      out = await D.deliverToQuestionBank({ pool: req.pool, user, meta: x.meta, content: x.content, licence: x.licence });
      if (!out.created) return res.status(400).json({ message: out.failed[0] ? `No question could be added: ${out.failed[0].error}` : "No question could be added.", ...out });
      await S.recordDelivery(req.mpool, { licenceId: x.licence.id, tenant: req.buyerTenant, target, refId: null, user: { id: user.id, name: user.username } });
    } else if (target === "joint-exam") {
      // update 85: add every question (with its marking guide) to a subject paper of a joint exam
      const JX = require("../utils/jointExams/service");
      out = await JX.addQuestions(req.pool, user, toId(req.body.examId), toId(req.body.paperId), x.content.questions, { source: "marketplace" });
      await S.recordDelivery(req.mpool, { licenceId: x.licence.id, tenant: req.buyerTenant, target, refId: Number(req.body.examId) || null, user: { id: user.id, name: user.username } });
    } else return res.status(400).json({ message: "Choose where to put it: E-Assessments, the question bank or a joint exam." });
    res.status(201).json({ ok: true, target, ...out });
  }));
  router.post("/shop/items/:id/rate", ...shop, json, wrap(async (req, res) => res.json(await S.rateItem(req.mpool, await who(req), toId(req.params.id), req.body || {}))));
  router.post("/shop/items/:id/report", ...shop, json, wrap(async (req, res) => res.status(201).json(await S.reportItem(req.mpool, await who(req), toId(req.params.id), req.body || {}))));
  router.post("/shop/items/:id/request", ...shop, json, wrap(async (req, res) => {
    if (req.user.role !== "teacher") return res.status(400).json({ message: "You can buy it yourself." });
    const out = await S.requestPurchase(req.mpool, await who(req), toId(req.params.id), req.body && req.body.note);
    try {
      const it = await S.itemRow(req.mpool, toId(req.params.id));
      if (req.pool) await notifyOffice(req.pool, "Marketplace", {
        title: "Teacher asked to buy a resource",
        message: `${req.user.name || req.user.username || "A teacher"} asked the school to buy "${(it && it.title) || "a marketplace item"}"${it && it.price ? ` (KSh ${Number(it.price).toLocaleString("en-KE")})` : ""}.`,
        type: "marketplace", link: "/marketplace", createdBy: Number(req.user.id) || null, createdBySource: req.user.source || null, createdByName: req.user.name || req.user.username || null,
      });
    } catch (e) { console.log("MARKET NOTIFY:", e.message); }
    res.status(201).json(out);
  }));
  router.get("/shop/requests", ...shop, buyerOnly, wrap(async (req, res) => res.json({ requests: await S.schoolRequests(req.mpool, req.buyerTenant) })));
  router.post("/shop/requests/:id/close", ...shop, buyerOnly, wrap(async (req, res) => { await S.closeRequest(req.mpool, req.buyerTenant, toId(req.params.id)); res.json({ ok: true }); }));

  /* =================== DESK (Doravo Finance) =================== */
  const desk = [protect, financeOnly, withPool];
  const by = (req) => `finance:${req.user.username || "finance"}`;
  router.get("/desk/overview", ...desk, wrap(async (req, res) => {
    let mpesaReady = false; try { mpesaReady = !!mpesa.isConfigured("market"); } catch { mpesaReady = false; }
    res.json({ ...(await S.deskOverview(req.mpool)), mpesaReady, callbackUrl: mpesaReady ? callbackUrl().replace(/[a-f0-9]{40}$/, "…") : "" });
  }));
  router.get("/desk/settings", ...desk, wrap(async (req, res) => res.json({ settings: await settingsOf(req.mpool) })));
  router.put("/desk/settings", ...desk, json, wrap(async (req, res) => res.json({ settings: await S.saveSettings(req.mpool, req.body || {}, by(req)) })));
  router.get("/desk/contributors", ...desk, wrap(async (req, res) => res.json({ contributors: await S.listContributors(req.mpool, req.query || {}) })));
  router.post("/desk/contributors/:id/:action", ...desk, json, wrap(async (req, res) => {
    await S.setContributorStatus(req.mpool, toId(req.params.id), req.params.action, req.body && req.body.note, by(req));
    res.json({ ok: true });
  }));
  router.get("/desk/queue", ...desk, wrap(async (req, res) => res.json({ queue: await S.reviewQueue(req.mpool) })));
  router.get("/desk/revisions/:id", ...desk, wrap(async (req, res) => res.json(await S.revisionForReview(req.mpool, toId(req.params.id)))));
  router.get("/desk/revisions/:id/paper", ...desk, wrap(async (req, res) => {
    const rev = await S.revisionById(req.mpool, toId(req.params.id));
    if (!rev) return res.status(404).json({ message: "Revision not found." });
    const meta = R.cleanMeta(S.parse(rev.meta_json, {})), content = R.cleanContent(S.parse(rev.content_json, {}));
    const scheme = req.query.scheme === "1";
    const pdf = await P.buildPaperPdf({ meta, content, scheme, imagePath, institution: { schoolName: "DORAVO REVIEW COPY" }, licence: { schoolName: "Doravo moderation", code: `REV-${rev.id}` } });
    sendFile(res, pdf, "application/pdf", `${P.fileSafe(meta.title)} (review ${rev.rev_no})${scheme ? " - scheme" : ""}.pdf`);
  }));
  router.post("/desk/revisions/:id/:decision", ...desk, json, wrap(async (req, res) => {
    if (!["approve", "return", "reject"].includes(req.params.decision)) return res.status(404).json({ message: "Not found" });
    res.json(await S.decideRevision(req.mpool, toId(req.params.id), req.params.decision, req.body && req.body.notes, by(req)));
  }));
  router.get("/desk/items", ...desk, wrap(async (req, res) => res.json({ items: await S.deskItems(req.mpool, req.query || {}) })));
  router.post("/desk/items/:id/remove", ...desk, json, wrap(async (req, res) => { await S.setItemRemoved(req.mpool, toId(req.params.id), true, req.body && req.body.reason, by(req)); res.json({ ok: true }); }));
  router.post("/desk/items/:id/restore", ...desk, wrap(async (req, res) => { await S.setItemRemoved(req.mpool, toId(req.params.id), false, "", by(req)); res.json({ ok: true }); }));
  router.get("/desk/items/:id/ratings", ...desk, wrap(async (req, res) => res.json({ ratings: await S.deskRatings(req.mpool, toId(req.params.id)) })));
  router.post("/desk/ratings/:id/hide", ...desk, json, wrap(async (req, res) => { await S.hideRating(req.mpool, toId(req.params.id), !!(req.body && req.body.hidden), by(req)); res.json({ ok: true }); }));
  router.get("/desk/reports", ...desk, wrap(async (req, res) => res.json({ reports: await S.deskReports(req.mpool, req.query || {}) })));
  router.post("/desk/reports/:id/resolve", ...desk, json, wrap(async (req, res) => { await S.resolveReport(req.mpool, toId(req.params.id), req.body && req.body.action, req.body && req.body.note, by(req)); res.json({ ok: true }); }));
  router.get("/desk/orders", ...desk, wrap(async (req, res) => res.json({ orders: await S.deskOrders(req.mpool, req.query || {}) })));
  router.post("/desk/orders/:id/confirm", ...desk, json, wrap(async (req, res) => res.json(await S.confirmOrder(req.mpool, toId(req.params.id), req.body && req.body.receipt, by(req), await settingsOf(req.mpool), await walletOf()))));
  router.post("/desk/orders/:id/refund", ...desk, json, wrap(async (req, res) => { await S.refundOrder(req.mpool, toId(req.params.id), req.body && req.body.reason, by(req)); res.json({ ok: true }); }));
  router.get("/desk/payouts/preview", ...desk, wrap(async (req, res) => {
    const month = R.monthEnd(req.query.month) ? req.query.month : R.monthKey();
    res.json(await S.payoutPreview(req.mpool, month, await settingsOf(req.mpool)));
  }));
  router.post("/desk/payouts/run", ...desk, json, wrap(async (req, res) => res.status(201).json(await S.runPayouts(req.mpool, req.body && req.body.month, by(req), await settingsOf(req.mpool)))));
  router.get("/desk/payouts", ...desk, wrap(async (req, res) => res.json({ payouts: await S.listPayouts(req.mpool, req.query || {}) })));
  router.get("/desk/payouts/export", ...desk, wrap(async (req, res) => {
    const month = R.monthEnd(req.query.month) ? req.query.month : null;
    const rows = (await S.listPayouts(req.mpool, { month })).map((p) => ({ ...p, amountText: p.amount.toFixed(2), kindLabel: p.kind === "teacher" ? "School teacher" : "Independent", paid: p.paidAt ? p.paidAt.slice(0, 10) : "" }));
    const columns = [{ key: "month", header: "Month" }, { key: "fullName", header: "Contributor" }, { key: "kindLabel", header: "Kind" }, { key: "tscNo", header: "TSC no." },
      { key: "phone", header: "M-Pesa number" }, { key: "sales", header: "Sales" }, { key: "amountText", header: "Amount (KSh)" }, { key: "status", header: "Status" }, { key: "receipt", header: "M-Pesa receipt" }, { key: "paid", header: "Paid on" }];
    const total = rows.filter((r) => r.status !== "cancelled").reduce((s, r) => s + r.amount, 0);
    const title = `Contributor payouts${month ? ` — ${month}` : ""}`;
    const R2 = require("../utils/reportExport");
    const inst = { schoolName: "Doravo Core — Contributors Marketplace" };
    if (req.query.format === "xlsx") {
      const buf = await R2.buildReportWorkbook([{ name: "Payouts", title, columns, rows, totals: { fullName: "Total", amountText: total.toFixed(2) } }], { schoolName: inst.schoolName });
      return R2.sendExcelBuffer(res, buf, `contributor-payouts${month ? `-${month}` : ""}.xlsx`);
    }
    const pdf = await R2.buildReportPdf({ institution: inst, reportTitle: title, subtitle: `Total KSh ${total.toFixed(2)} · ${rows.length} payout(s)`, sections: [{ heading: "Payouts", columns, rows }], security: { protect: false } });
    R2.sendPdfBuffer(res, pdf, `contributor-payouts${month ? `-${month}` : ""}.pdf`);
  }));
  router.post("/desk/payouts/:id/paid", ...desk, json, wrap(async (req, res) => { await SM.assertNotSending(await sendoutsOf(), "market_payout", toId(req.params.id)); await S.markPayoutPaid(req.mpool, toId(req.params.id), req.body && req.body.receipt, by(req)); res.json({ ok: true }); }));
  router.post("/desk/payouts/:id/cancel", ...desk, json, wrap(async (req, res) => { await S.cancelPayout(req.mpool, toId(req.params.id), req.body && req.body.note, by(req)); res.json({ ok: true }); }));
  router.get("/desk/audit", ...desk, wrap(async (req, res) => res.json({ audit: await S.auditLog(req.mpool) })));

  return router;
}

function toId(v) {
  const n = Number.parseInt(v, 10);
  if (!Number.isInteger(n) || n <= 0) throw Object.assign(new Error("Not found."), { status: 404 });
  return n;
}
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const contributorFooter = (c) => { const n = c && (c.display_name || c.displayName); return `Contributor copy${n ? ` · ${n}` : ""} · Doravo Contributors Marketplace`; };
function sendFile(res, buf, type, filename) {
  res.setHeader("Content-Type", type);
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Disposition", require("../utils/contentDisposition").attachment(filename, "paper"));
  res.send(buf);
}

module.exports = createMarketRouter;
module.exports._test = { isBuyer, isSchoolStaff, signContributor, readContributorToken, marketSecret, MKT_TYP, toId, limiter };
