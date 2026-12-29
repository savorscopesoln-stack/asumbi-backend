/* =========================================================================
   /api/signup (update 58): open a school online + feature requests. Mounted WITHOUT the school protect.
     PUBLIC (rate limited)
       GET  /plans                    { open, types: [{ type, label, price, levels }], included, supportPhone, reason }
       GET  /key?name=..|key=..       { key, free, message }   a free school key for the name
       POST /start                    { schoolName, type, key, motto, contactName, phone, email, password, demo } -> { token, status, ... }
                                      update 60: demo=true makes a demo school (any type, demo fee, 0 = free)
       GET  /order/:token             { status, step, schoolName, key, login, note, ... }  (the order page polls it)
     SCHOOL ADMIN (protect, role admin)
       GET  /requests/mine            this school's feature requests
       GET  /demo/mine                update 60: { demo, endsAt, supportPhone } for a demo school
                                      update 62: + ended, price, paid, balance, refund, convert
       POST /demo/convert             update 62: { phone }  pay the balance with M-Pesa: a real school
       POST /demo/delete              update 62: { confirm: <school key> }  delete the demo school (paid: half back)
                                      (these work while the demo is locked: server.js lets /api/signup/demo through)
       POST /requests                 { module, flag, portal, page, note }
     DORAVO FINANCE (protect + financeOnly; listed in utils/financeScope.js)
       GET  /desk                     settings, host room, sign-ups, counts
       GET  /desk/alerts              update 62: { approvals, decisions, refunds, openRequests, total }  the badge
       PUT  /desk/settings            { enabled, prices: { type: KSh }, setup, hosts: [key], supportPhone, manualPay, welcome,
                                        demo: { enabled, fee, days } }
       POST /desk/signups/:id/confirm { receipt }   a payment made by hand
       POST /desk/signups/:id/retry   make the school again (after adding a host)
       POST /desk/signups/:id/demo    update 60: { action: keep|extend, days }  a demo school
       POST /desk/signups/:id/approve update 62: a free demo request -> made now, SMS to the requester
       POST /desk/signups/:id/decline update 62: { note }
       POST /desk/signups/:id/convert update 62: { receipt, amount, note }  bank payment / agreed price
       POST /desk/signups/:id/delete  update 62: { reason }  delete a demo school (paid: half back)
       POST /desk/signups/:id/refund  update 62: { receipt }  the refund was sent (M-Pesa code)
       GET  /desk/requests?status=    feature requests from schools
       POST /desk/requests/:id        { decision: approve|done|decline, note }
   Payments: Doravo's paybill (MPESA_*_MARKET), callback in routes/signupHooks.js. Data: platform database
   (CATALOG_DB_TENANT), utils/signup/store.js.
========================================================================= */
const express = require("express");
const S = require("../utils/signup/service");
const ST = require("../utils/signup/store");

/* the live registry as the service sees it (tests pass their own ctx) */
function registryCtx(reg, db) {
  return {
    keyTaken: async (k) => db().hasTenant(k) || reg().isMini(k) || !!(await (await reg().catalog()).getTenant(k)),
    hostRoom: (h) => {
      const r = reg();
      if (!db().hasTenant(h) || r.isMini(h) || (r.isSuspended && r.isSuspended(h))) return 0;
      return Math.max(0, r.perHost() - r.minisOf(h).length);
    },
    createMini: (a) => reg().createMini(a),
    retryMini: (k) => reg().retryMini(k),
    miniOf: (k) => {
      const r = reg();
      const m = r.miniOf(k);
      if (!m) return null;
      const live = r.minisOf(m.parent).find((x) => x.key === m.key) || m;
      return { status: live.status, message: live.message || null, progress: live.progress || null };
    },
    perHost: () => reg().perHost(),
    setMiniStatus: (k, status, opts) => reg().setMiniStatus(k, status, opts), // update 60: demo schools end / come back
    removeMini: (k, opts) => reg().removeMini(k, opts), // update 62: a demo school deleted by its admin or Finance
    sms: require("../utils/signup/sms").platformSms(process.env, { category: "demo", getSettings: async () => (await require("../services/passwordReset/platform").platformStore()()).get() }),
    candidates: () => db().listTenantKeys().filter((k) => !reg().isMini(k) && !(reg().isSuspended && reg().isSuspended(k))).sort(),
  };
}

/* a few tries per minute per address for the public calls that cost something */
function limiter(max, windowMs) {
  const hits = new Map();
  return (req, res, next) => {
    const ip = String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim() || "?";
    const now = Date.now();
    const list = (hits.get(ip) || []).filter((t) => now - t < windowMs);
    if (list.length >= max) return res.status(429).json({ message: "Too many tries. Wait a minute and try again." });
    list.push(now); hits.set(ip, list);
    if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
    return next();
  };
}

function createSignupRouter(deps = {}) {
  const db = () => deps.db || require("../config/db");
  const reg = () => deps.registry || require("../utils/tenancy/registry").registry();
  const protect = deps.protect || require("../middleware/authMiddleware").protect;
  const financeOnly = deps.financeOnly || require("../middleware/financeAuth").financeOnly;
  const mpesa = deps.mpesa || require("../services/studentFees/providers/mpesa");
  const callbackUrl = deps.callbackUrl || (() => require("./signupHooks").signupHookUrl());
  const tenant = () => String(process.env.CATALOG_DB_TENANT || process.env.FESTIVE_DB_TENANT || process.env.DOCSHOP_DB_TENANT || "default").toLowerCase();
  let ready = null;
  const getStore = deps.store ? async () => deps.store : async () => {
    const pool = await db().getPool(tenant());
    if (!ready) ready = ST.ensureSignupSchema(pool).catch((e) => { ready = null; throw e; });
    await ready;
    return ST.sqlStore(pool);
  };
  const ctx = deps.ctx || registryCtx(reg, db);
  // update 72: half the demo fee sent back with M-Pesa (utils/sendMoney/areas.js); the old "type the code" button refuses while it is being sent
  require("../utils/sendMoney/areas").registerAll(require("../utils/sendMoney/areas").demoAreas({ getStore, S, ctx }));
  const SM = require("../utils/sendMoney/service");
  const sendoutsOf = "sendouts" in deps ? async () => deps.sendouts : deps.store ? async () => null
    : async () => { try { return await SM.sendoutStore(deps.db); } catch (e) { console.warn("[send-money] not available:", e.message); return null; } };
  const enable = deps.enable || (async (t, item) => require("../utils/signup/enable").enableFeature(await db().getPool(t), t, item));
  const router = express.Router();
  const wrap = (fn) => async (req, res, next) => {
    try { await fn(req, res, next); } catch (e) {
      if (e.status && e.status < 500) return res.status(e.status).json({ message: e.message });
      if (e.status) return res.status(e.status).json({ message: e.message });
      console.error("[signup]", e.message);
      return res.status(500).json({ message: "Something went wrong. Try again in a minute." });
    }
  };
  const who = (req) => (req.user && (req.user.username || req.user.email || req.user.id)) || "finance";

  /* ---------- public ---------- */
  router.get("/plans", limiter(60, 60000), wrap(async (req, res) => res.json(await S.plans(await getStore(), ctx))));
  router.get("/key", limiter(60, 60000), wrap(async (req, res) => res.json(await S.checkKey(await getStore(), { key: req.query.key, name: req.query.name }, ctx))));
  router.post("/start", limiter(6, 60000), wrap(async (req, res) => {
    let cb; try { cb = callbackUrl(); } catch { cb = ""; }
    const configured = mpesa.isConfigured ? mpesa.isConfigured("market") : true;
    const out = await S.startSignup(await getStore(), req.body, ctx, { stkPush: configured ? (t, p) => mpesa.stkPush(t, p) : null, callbackUrl: cb });
    /* Referral sign-up event (best-effort): remembered so the payment hook can
       credit the referrer when this school pays, and Finance can count it. */
    try {
      const b = req.body || {};
      const code = b.refCode || b.ref || (b.attribution && b.attribution.refCode);
      if (code && out && out.key) {
        require("../utils/referrals").attributeHome({
          code, visitorId: b.visitorId, referredType: "school", referredKey: `school:${out.key}`,
          referredLabel: b.schoolName || b.name, guardContact: b.phone,
        }).catch(() => {});
      }
    } catch { /* referrals are best-effort */ }
    res.status(201).json(out);
  }));
  router.get("/order/:token", limiter(120, 60000), wrap(async (req, res) => {
    const configured = mpesa.isConfigured ? mpesa.isConfigured("market") : true;
    res.json(await S.orderStatus(await getStore(), req.params.token, ctx, { stkQuery: configured && mpesa.stkQuery ? (t, id) => mpesa.stkQuery(t, id) : null }));
  }));

  /* ---------- school admin: feature requests ---------- */
  const schoolAdmin = (req, res, next) => (String((req.user || {}).role || "").toLowerCase() === "admin" ? next() : res.status(403).json({ message: "Ask your school admin to request this." }));
  router.get("/requests/mine", protect, schoolAdmin, wrap(async (req, res) => {
    const list = await (await getStore()).listRequests({ tenant: req.tenant || (req.user || {}).tenant || "default", limit: 50 });
    res.json({ requests: list.map(S.requestView) });
  }));
  // update 60: a demo school's admin sees when the demo ends
  const stkQueryFn = () => { const c = mpesa.isConfigured ? mpesa.isConfigured("market") : true; return c && mpesa.stkQuery ? (t, id) => mpesa.stkQuery(t, id) : null; };
  const tenantOf = (req) => String(req.tenant || (req.user || {}).tenant || "default").toLowerCase();
  router.get("/demo/mine", protect, schoolAdmin, wrap(async (req, res) => {
    res.json(await S.demoInfo(await getStore(), tenantOf(req), { stkQuery: stkQueryFn(), ctx }));
  }));
  // update 62: the admin makes the demo a real school (M-Pesa for the balance) or deletes it
  router.post("/demo/convert", protect, schoolAdmin, limiter(6, 60000), wrap(async (req, res) => {
    let cb; try { cb = callbackUrl(); } catch { cb = ""; }
    const configured = mpesa.isConfigured ? mpesa.isConfigured("market") : true;
    res.json(await S.startConvert(await getStore(), tenantOf(req), { phone: (req.body || {}).phone }, ctx, { stkPush: configured ? (t, p) => mpesa.stkPush(t, p) : null, callbackUrl: cb }));
  }));
  router.post("/demo/delete", protect, schoolAdmin, limiter(6, 60000), wrap(async (req, res) => {
    const t = tenantOf(req);
    if (String((req.body || {}).confirm || "").trim().toLowerCase() !== t) return res.status(400).json({ message: `Type ${t} to confirm.` });
    const store = await getStore();
    const out = await S.deleteDemo(store, await store.signupByTenant(t), { by: `admin:${who(req)}`, reason: "Deleted by the school admin" }, ctx);
    res.json({ ...out, message: `${out.schoolName} was deleted.${out.refund ? ` Doravo will send KSh ${out.refund} back to your phone.` : ""}` });
  }));
  router.post("/requests", protect, schoolAdmin, limiter(20, 60000), wrap(async (req, res) => {
    const t = req.tenant || (req.user || {}).tenant || "default";
    let schoolName = "";
    try { const m = reg().miniOf(t); schoolName = m ? m.name : ""; } catch { /* registry not loaded */ }
    const out = await S.requestFeature(await getStore(), { tenant: t, schoolName, user: who(req), body: req.body });
    res.status(out.already ? 200 : 201).json(out);
  }));

  /* ---------- Doravo Finance ---------- */
  const desk = [protect, financeOnly];
  router.get("/desk", ...desk, wrap(async (req, res) => res.json(await S.deskOverview(await getStore(), ctx))));
  router.get("/desk/alerts", ...desk, wrap(async (req, res) => res.json(await S.deskAlerts(await getStore())))); // update 62: the Finance badge
  router.put("/desk/settings", ...desk, wrap(async (req, res) => {
    const store = await getStore();
    const v = S.cleanSettings(req.body, await store.getSettings());
    if (!v.ok) return res.status(400).json({ message: v.error });
    for (const h of v.value.hosts) {
      if (!db().hasTenant(h) || reg().isMini(h)) return res.status(400).json({ message: `"${h}" is not a school on this server (a mini or shared school cannot be a host).` });
    }
    await store.saveSettings(v.value, who(req));
    res.json({ settings: v.value, message: v.value.enabled ? "Saved. Online sign-up is open." : "Saved. Online sign-up is closed." });
  }));
  router.post("/desk/signups/:id/confirm", ...desk, wrap(async (req, res) => {
    const out = await S.confirmSignup(await getStore(), parseInt(req.params.id, 10) || 0, (req.body || {}).receipt, who(req), ctx);
    res.json({ signup: out, message: `Payment confirmed. ${out.schoolName} is being made.` });
  }));
  router.post("/desk/signups/:id/retry", ...desk, wrap(async (req, res) => {
    const out = await S.retrySignup(await getStore(), parseInt(req.params.id, 10) || 0, ctx);
    res.json({ signup: out, message: `Making ${out.schoolName} again.` });
  }));
  router.post("/desk/signups/:id/demo", ...desk, wrap(async (req, res) => {
    const b = req.body || {};
    const out = await S.demoAction(await getStore(), parseInt(req.params.id, 10) || 0, { action: b.action, days: b.days }, ctx);
    res.json({ signup: out, message: b.action === "keep" ? `${out.schoolName} is kept. It is a regular school now.` : `${out.schoolName} now ends on ${new Date(out.expiresAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "Africa/Nairobi" })}.` });
  }));
  // update 62: approve / decline free demo requests; make a demo a real school, delete it, record refunds
  const sid = (req) => parseInt(req.params.id, 10) || 0;
  router.post("/desk/signups/:id/approve", ...desk, wrap(async (req, res) => {
    const out = await S.approveDemo(await getStore(), sid(req), { by: who(req) }, ctx);
    res.json({ ...out, message: `Approved. ${out.signup.schoolName} is being made.${out.sms ? " The requester got an SMS." : ""}` });
  }));
  router.post("/desk/signups/:id/decline", ...desk, wrap(async (req, res) => {
    const out = await S.declineDemo(await getStore(), sid(req), { note: (req.body || {}).note, by: who(req) }, ctx);
    res.json({ ...out, message: `Declined.${out.sms ? " The requester got an SMS." : ""}` });
  }));
  router.post("/desk/signups/:id/convert", ...desk, wrap(async (req, res) => {
    const b = req.body || {};
    const out = await S.financeConvert(await getStore(), sid(req), { receipt: b.receipt, amount: b.amount, note: b.note, by: who(req) }, ctx);
    res.json({ signup: out, message: `${out.schoolName} is now a real school.` });
  }));
  router.post("/desk/signups/:id/delete", ...desk, wrap(async (req, res) => {
    const store = await getStore();
    const out = await S.deleteDemo(store, await store.getSignup(sid(req)), { by: who(req), reason: (req.body || {}).reason }, ctx);
    res.json({ ...out, message: `${out.schoolName} was deleted.${out.refund ? ` KSh ${out.refund} is now under Refunds due.` : ""}` });
  }));
  router.post("/desk/signups/:id/refund", ...desk, wrap(async (req, res) => {
    await SM.assertNotSending(await sendoutsOf(), "demo_refund", sid(req));
    const out = await S.markRefundPaid(await getStore(), sid(req), { receipt: (req.body || {}).receipt, by: who(req) }, ctx);
    res.json({ signup: out, message: `Refund recorded for ${out.schoolName}.` });
  }));
  router.get("/desk/requests", ...desk, wrap(async (req, res) => {
    const status = ["open", "done", "declined"].includes(req.query.status) ? req.query.status : undefined;
    res.json({ requests: (await (await getStore()).listRequests({ status, limit: 300 })).map(S.requestView) });
  }));
  router.post("/desk/requests/:id", ...desk, wrap(async (req, res) => {
    const b = req.body || {};
    const out = await S.decideRequest(await getStore(), parseInt(req.params.id, 10) || 0, { decision: b.decision, note: b.note, by: who(req) }, { enable });
    const msg = b.decision === "approve" ? `Switched on for ${out.request.schoolName}.` : b.decision === "decline" ? "Declined." : "Marked as done.";
    res.json({ ...out, message: msg });
  }));

  router.all("*", (req, res) => res.status(404).json({ message: "Not found" }));

  // every minute: lost M-Pesa callbacks, paid sign-ups waiting for room, schools being made (real server only)
  if (!deps.store && process.env.SIGNUP_RECONCILE !== "0" && process.env.NODE_ENV !== "test") {
    let busy = false;
    const timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const configured = mpesa.isConfigured ? mpesa.isConfigured("market") : false;
        const r = await S.reconcile(await getStore(), ctx, configured ? (t, id) => mpesa.stkQuery(t, id) : null);
        if (r.paid || r.made || r.ended) console.log(`[signup] ${r.paid} payment(s) found, ${r.made} school(s) started, ${r.ended || 0} demo(s) ended`);
      } catch (e) { if (!/not configured|ECONNREFUSED/i.test(String(e.message))) console.warn("[signup] reconcile:", e.message); }
      busy = false;
    }, 60000);
    if (timer.unref) timer.unref();
  }
  return router;
}

module.exports = createSignupRouter;
module.exports.registryCtx = registryCtx;
