/* =========================================================================
   /api/live — DORAVO LIVE CLASSES (update 35)
   Teachers create classrooms, share notes, show their screen and teach live;
   students watch, chat, raise hands, answer polls and speak when invited.

   A separately sold module ("live", NOT part of Core):
     • schools that bought it: their teachers teach their own students free
       (school classrooms; who may join = chosen classes / students);
     • any verified Doravo creator (independent teacher, or a school teacher with
       a creator account) sells public classes at their own price — Doravo keeps
       20 % (commission setting), the teacher gets 80 %, paid monthly.

   Mounted in server.js WITHOUT a global protect — six audiences, each checks its own login:
     /public/*   no login     catalog, class page, learner sign-up / sign-in, calendar files
     /my, /classes, /orders   a member: public learner (own login) or a school student
     /student/*  school student   school classrooms for their class (module required)
     /teach/*    host         a school teacher (school login) or an independent creator
                              (marketplace creator login)
     /room/*     anyone with a role in that lesson: join token, attendance, teacher controls, recap
     /school/*   office accounts: the school's classrooms, lessons and attendance (module required)
     /desk/*     Doravo Finance (financeOnly): overview, settings, rooms, orders, refunds, payouts
   Video never touches this server: /room returns a LiveKit token and the browser
   connects to LiveKit directly (utils/live/livekit.js).
========================================================================= */
const express = require("express");
const jwt = require("jsonwebtoken");
const multer = require("multer");
const sql = require("mssql");
const R = require("../utils/live/rules");
const S = require("../utils/live/service");
const LK = require("../utils/live/livekit");

const LRN_TYP = "live-learner";
const learnerSecret = () => `${process.env.JWT_SECRET || "doravo_core_secret"}::${LRN_TYP}`;
const signLearner = (l) => jwt.sign({ typ: LRN_TYP, lid: l.id }, learnerSecret(), { expiresIn: "30d" });
function readLearnerToken(token) {
  try { const d = jwt.verify(String(token || ""), learnerSecret()); return d && d.typ === LRN_TYP && Number.isInteger(d.lid) ? d : null; } catch { return null; }
}
const OFFICE = new Set(["admin", "module_admin", "sub_admin", "sub_admin_2"]);
const bearer = (req) => { const h = req.headers.authorization || ""; return h.startsWith("Bearer ") ? h.slice(7) : null; };
const toId = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : 0; };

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

function createLiveRouter(deps = {}) {
  const db = deps.db || require("../config/db");
  const mpesa = deps.mpesa || require("../services/studentFees/providers/mpesa");
  const protect = deps.protect || require("../middleware/authMiddleware").protect;
  const financeOnly = deps.financeOnly || require("../middleware/financeAuth").financeOnly;
  const getPool = deps.livePool || (() => S.livePool(db));
  const tenantPool = deps.tenantPool || ((t) => db.getPool(t));
  const MS = deps.marketService || require("../utils/market/service");
  const getMarketPool = deps.marketPool || (() => MS.marketPool(db));
  const readContributorToken = deps.readContributorToken || require("./market")._test.readContributorToken;
  const moduleActive = deps.moduleActive || ((pool, tenant) => require("../utils/tenantModules").isModuleActive(pool, tenant, "live"));
  const callbackUrl = deps.callbackUrl || (() => require("./liveHooks").liveHookUrl());
  const institutionOf = deps.institutionOf || (async (pool) => require("../utils/reportExport").getInstitutionHeader(pool));
  const notify = deps.notify || require("../utils/notify");
  const lk = deps.livekit || LK;
  const lmsProgress = deps.lmsProgress || require("../utils/lmsProgress");
  const env = deps.env || process.env;
  const appUrl = () => String(env.FRONTEND_URL || env.APP_URL || "https://www.doravocore.co.ke").replace(/\/+$/, "");
  const router = express.Router();
  const json = express.json({ limit: "2mb" });
  const recapJson = express.json({ limit: "3mb" });
  const noteUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: R.LIMITS.noteBytes, files: 1 } }).single("file");

  const wrap = (fn) => async (req, res, next) => {
    try { await fn(req, res, next); } catch (e) {
      const st = e && e.status >= 400 && e.status < 600 ? e.status : (e && e.code === "LIMIT_FILE_SIZE" ? 413 : 500);
      if (st === 500) console.error("[live]", req.method, req.originalUrl, e);
      if (!res.headersSent) res.status(st).json({ message: st === 500 ? "Something went wrong in Live Classes. Try again." : (e.code && e.code !== "LIMIT_FILE_SIZE" && ["LESSON_SUSPENDED"].includes(e.code) ? e.message : e.code === "LIMIT_FILE_SIZE" ? "A note can be at most 15 MB." : e.message), ...(e.code && e.code !== "LIMIT_FILE_SIZE" ? { code: e.code } : {}), ...(e.problems ? { problems: e.problems } : {}) });
    }
  };
  const settingsOf = (pool) => S.getSettings(pool);
  // update 71: the Doravo wallet store (tests that inject a db and no wallet keep the old, wallet-free flow)
  const walletOf = "wallet" in deps ? async () => deps.wallet : (deps.db || deps.livePool) ? async () => null
    : async () => { try { return await require("../utils/wallet/service").walletStore(db); } catch (e) { console.warn("[live] wallet not available:", e.message); return null; } };
  // update 72: refunds and payouts sent with M-Pesa (utils/sendMoney). Tests that inject a pool and no store skip it.
  const SM = require("../utils/sendMoney/service");
  const sendoutsOf = "sendouts" in deps ? async () => deps.sendouts : (deps.db || deps.livePool) ? async () => null
    : async () => { try { return await SM.sendoutStore(db); } catch (e) { console.warn("[send-money] not available:", e.message); return null; } };
  const payoutPaidNotice = async (id) => {
    const p = (await S.listPayouts(await getPool(), {})).find((x) => x.id === id);
    if (p) await MS.notice(await getMarketPool(), p.contributorId, `Doravo paid you KSh ${p.amount} for your live classes in ${p.month} (M-Pesa ${p.receipt}).`);
  };
  require("../utils/sendMoney/areas").registerAll(require("../utils/sendMoney/areas").liveAreas({ getPool, S, walletOf, payoutPaidNotice }));
  const publicSettings = (s) => ({ commissionPct: s.commissionPct, teacherPct: 100 - s.commissionPct, holdDays: s.holdDays, minPayout: s.minPayout, minPrice: s.minPrice, maxPrice: s.maxPrice, maxSeats: s.maxSeats, earlyJoinMin: s.earlyJoinMin });

  /* -------- who is calling? (learner / creator / school user) -------- */
  async function schoolWho(req) {
    const u = req.user;
    const tenant = R.tenantKey(req.tenant || u.tenant);
    const pool = req.pool;
    if (u.examOnly) return null;
    if (u.role === "teacher") {
      let name = u.username || "Teacher", schoolName = "";
      try { const t = await pool.request().input("id", sql.Int, u.id).query(`SELECT TOP 1 name FROM Teachers WHERE id = @id`); if (t.recordset?.[0]?.name) name = t.recordset[0].name; } catch { /* name only */ }
      try { schoolName = (await institutionOf(pool)).schoolName || ""; } catch { /* name only */ }
      let contributor = null;
      try { contributor = await MS.contributorByTeacher(await getMarketPool(), tenant, u.id); } catch { contributor = null; }
      return { kind: "teacher", tenant, id: u.id, name, schoolName, contributorId: contributor ? contributor.id : null, contributorStatus: contributor ? contributor.status : null };
    }
    if (u.role === "student") {
      let name = u.username || "Student", className = "";
      try { const s = await pool.request().input("id", sql.Int, u.id).query(`SELECT TOP 1 name, studentClass FROM Students WHERE id = @id`); if (s.recordset?.[0]) { name = s.recordset[0].name || name; className = s.recordset[0].studentClass || ""; } } catch { /* name only */ }
      return { kind: "student", tenant, id: u.id, name, className };
    }
    if (OFFICE.has(u.role)) return { kind: "office", tenant, id: u.id, name: u.username || "Office" };
    return null;
  }
  /* Sets req.who and req.lpool. kinds = allowed kinds. */
  const auth = (kinds) => (req, res, next) => {
    const token = bearer(req);
    if (!token) return res.status(401).json({ message: "Sign in first." });
    const done = wrap(async () => {
      if (!req.who || !kinds.includes(req.who.kind)) return res.status(403).json({ message: kinds.includes("learner") && !kinds.includes("teacher") ? "Sign in as a learner or student." : "You cannot open this page." });
      req.lpool = await getPool();
      next();
    });
    const l = readLearnerToken(token);
    if (l) {
      return wrap(async () => {
        const pool = await getPool();
        const row = await S.learnerById(pool, l.lid);
        if (!row || row.status !== "active") return res.status(401).json({ message: "Sign in again." });
        req.who = { kind: "learner", id: row.id, name: row.name, phone: row.phone };
        return done(req, res, next);
      })(req, res, next);
    }
    const c = readContributorToken(token);
    if (c) {
      return wrap(async () => {
        const c2 = await MS.contributorById(await getMarketPool(), c.cid);
        if (!c2 || c2.kind !== "independent") return res.status(401).json({ message: "Sign in again." });
        req.who = { kind: "contributor", id: c2.id, contributorId: c2.id, contributorStatus: c2.status, name: c2.display_name || c2.full_name || "Teacher", tenant: null };
        return done(req, res, next);
      })(req, res, next);
    }
    return protect(req, res, () => wrap(async () => {
      req.who = await schoolWho(req);
      return done(req, res, next);
    })(req, res, next));
  };
  const needModule = wrap(async (req, res, next) => {
    if (!req.who.tenant || !req.pool) return res.status(403).json({ code: "MODULE_NOT_LICENSED", module: "live", message: "Live Classes is not part of your school's plan." });
    if (!(await moduleActive(req.pool, req.who.tenant))) return res.status(403).json({ code: "MODULE_NOT_LICENSED", module: "live", message: "Live Classes is not part of your school's plan. Your school can buy it from Doravo." });
    next();
  });
  const hostOf = (who) => ({ kind: who.kind === "contributor" ? "contributor" : "teacher", tenant: who.tenant, id: who.id, name: who.name, schoolName: who.schoolName || "",
    contributorId: who.contributorId || null, contributorStatus: who.contributorStatus || null });
  /* A school classroom may link to an LMS course/lesson the teacher is staff on (in the school's
     own LMS database). Titles are always taken from the LMS, never trusted from the client. */
  async function validateLmsLink(req, body) {
    const { room, problems } = R.cleanRoom(body, { scope: "school", settings: await settingsOf(req.lpool) });
    if (problems.length && problems.some((p) => /LMS/.test(p))) throw R.err(400, problems.find((p) => /LMS/.test(p)));
    const lms = room.lms;
    if (!lms.courseId) return;
    if (!req.pool) throw R.err(400, "The linked LMS course was not found for your school.");
    const t = R.tenantKey(req.who.tenant);
    const staff = await req.pool.request().input("c", sql.Int, lms.courseId).input("s", sql.NVarChar(20), "Teachers").input("u", sql.Int, req.who.id)
      .query(`SELECT TOP 1 c.title AS course_title FROM lms_courses c JOIN lms_course_staff st ON st.course_id = c.id
              WHERE c.id = @c AND c.deleted_at IS NULL AND st.user_source = @s AND st.user_id = @u AND st.is_active = 1`);
    const course = staff.recordset?.[0];
    if (!course) throw R.err(400, "That LMS course is not one you teach. Choose a course from your LMS list.");
    body.lms = { courseId: lms.courseId, lessonId: lms.lessonId, courseTitle: course.course_title, lessonTitle: "" };
    if (lms.lessonId) {
      const les = await req.pool.request().input("c", sql.Int, lms.courseId).input("l", sql.Int, lms.lessonId)
        .query(`SELECT TOP 1 title FROM lms_lessons WHERE id = @l AND course_id = @c AND deleted_at IS NULL`);
      if (!les.recordset?.[0]) throw R.err(400, "That LMS lesson does not belong to the chosen course.");
      body.lms.lessonTitle = les.recordset[0].title;
    }
    void t;
  }
  // school rooms need the module; public rooms do not
  const roomGate = async (req, room) => {
    if (room.scope !== "school") return;
    if (!req.pool || !(await moduleActive(req.pool, room.tenant))) throw R.err(403, "Live Classes is not part of your school's plan.");
  };

  /* -------- notifications (best-effort) -------- */
  async function announce(room, session, kind) {
    try {
      const when = session ? new Date(session.starts_at || session.startsAt).toLocaleString("en-KE", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Africa/Nairobi" }) : "";
      const texts = {
        scheduled: [`New live lesson: ${room.title}`, `${room.owner_name || "Your teacher"} scheduled "${session?.title || room.title}" for ${when}.`],
        moved: [`Lesson moved: ${room.title}`, `"${session?.title || room.title}" now starts ${when}.`],
        live: [`Live now: ${room.title}`, `${room.owner_name || "Your teacher"} is teaching now. Tap to join.`],
        cancelled: [`Lesson cancelled: ${room.title}`, `"${session?.title || room.title}" (${when}) was cancelled.`],
        soon: [`Starts in 15 minutes: ${room.title}`, `"${session?.title || room.title}" starts at ${when}. Get ready to join.`],
      };
      const [title, message] = texts[kind] || texts.scheduled;
      if (room.scope === "school") {
        const pool = await tenantPool(room.tenant);
        const recips = [...(await notify.studentsOfClasses(pool, room.audience.classes || [])), ...(room.audience.studentIds || []).map((id) => ({ id, source: "Students" }))];
        const uniq = [...new Map(recips.map((r) => [`${r.source}:${r.id}`, r])).values()];
        await notify.notifyUsers(pool, uniq, { title, message, type: "live", link: "/student/live", createdByName: room.owner_name || null });
        return uniq.length;
      }
      const lpool = await getPool();
      const keys = await S.memberKeysOfRoom(lpool, room.id, { sessionId: session ? session.id : null });
      const bySchool = new Map();
      for (const k of keys) {
        const p = R.parseKey(k);
        if (!p) continue;
        if (p.kind === "learner") await S.notice(lpool, k, `${title} — ${message}`, `/learn/class/${room.id}`);
        if (p.kind === "student") { if (!bySchool.has(p.tenant)) bySchool.set(p.tenant, []); bySchool.get(p.tenant).push({ id: p.id, source: "Students" }); }
      }
      for (const [t, recips] of bySchool) {
        try { await notify.notifyUsers(await tenantPool(t), recips, { title, message, type: "live", link: "/student/live" }); } catch { /* one school failing must not stop the rest */ }
      }
      return keys.length;
    } catch (e) { console.error("[live] announce failed:", e.message); return 0; }
  }

  /* -------- reminders: "starts in 15 minutes" (once per lesson) -------- */
  if (deps.reminders !== false && env.NODE_ENV !== "test" && env.LIVE_REMINDERS !== "0") {
    const tick = async () => {
      try {
        const pool = await getPool();
        for (const s of await S.claimReminders(pool)) {
          const room = await S.roomRow(pool, s.room_id);
          if (room && room.status === "open") await announce(room, s, "soon");
        }
      } catch (e) { if (!/not configured|ECONN|Failed to connect/i.test(e.message || "")) console.error("[live] reminders:", e.message); }
    };
    const t = setInterval(tick, 60000); if (t.unref) t.unref();
  }

  /* =================== PUBLIC =================== */
  router.get("/public/meta", wrap(async (req, res) => {
    const pool = await getPool();
    let mpesaReady = false; try { mpesaReady = !!mpesa.isConfigured("market"); } catch { mpesaReady = false; }
    res.json({ levels: R.LEVELS, billing: R.BILLING, billingText: R.BILLING_TEXT, colors: R.COLORS, curricula: R.CURRICULA, limits: { noteBytes: R.LIMITS.noteBytes, maxDuration: R.LIMITS.maxDuration },
      settings: publicSettings(await settingsOf(pool)), mpesaReady, videoReady: lk.isConfigured(env) });
  }));
  router.get("/public/catalog", wrap(async (req, res) => res.json({ classes: await S.catalog(await getPool(), req.query || {}) })));
  router.get("/public/class/:id", wrap(async (req, res) => {
    const pool = await getPool();
    // optional sign-in: show "you are enrolled" etc.
    let member = null;
    const token = bearer(req);
    const l = token ? readLearnerToken(token) : null;
    if (l) { const row = await S.learnerById(pool, l.lid); if (row && row.status === "active") member = { kind: "learner", id: row.id, name: row.name }; }
    res.json(await S.publicRoom(pool, req.params.id, member));
  }));
  router.post("/public/learner/signup", express.json({ limit: "32kb" }), limiter(8, 15 * 60000), wrap(async (req, res) => {
    const l = await S.signupLearner(await getPool(), req.body || {});
    res.status(201).json({ token: signLearner(l), learner: S.learnerView(l) });
  }));
  router.post("/public/learner/login", express.json({ limit: "16kb" }), limiter(20, 15 * 60000), wrap(async (req, res) => {
    const l = await S.loginLearner(await getPool(), req.body && req.body.phone, req.body && req.body.password);
    res.json({ token: signLearner(l), learner: S.learnerView(l) });
  }));
  router.get("/public/session/:id/calendar.ics", wrap(async (req, res) => {
    const pool = await getPool();
    const s = await S.sessionRow(pool, toId(req.params.id));
    const room = s ? await S.roomRow(pool, s.room_id) : null;
    if (!s || !room || room.status === "suspended") return res.status(404).json({ message: "Lesson not found." });
    const url = room.scope === "public" ? `${appUrl()}/learn/class/${room.id}` : `${appUrl()}/student/live`;
    res.setHeader("Content-Type", "text/calendar; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="doravo-lesson-${s.id}.ics"`);
    res.send(R.icsFor({ uid: `live-${s.id}`, title: `${room.title}${s.title ? ` — ${s.title}` : ""}`, description: `Live lesson with ${room.owner_name || "your teacher"} on Doravo.`, startsAt: s.starts_at, durationMin: s.duration_min, url }));
  }));

  /* =================== MEMBERS (public learners + school students) =================== */
  const member = auth(["learner", "student"]);
  const keyOf = (who) => R.memberKey(who);
  router.get("/me", auth(["learner", "student", "teacher", "contributor", "office"]), wrap(async (req, res) => {
    const w = req.who;
    const out = { kind: w.kind, name: w.name, memberKey: ["learner", "student"].includes(w.kind) ? keyOf(w) : null };
    if (w.kind === "learner") { out.learner = S.learnerView(await S.learnerById(req.lpool, w.id)); out.unread = (await S.notices(req.lpool, keyOf(w))).filter((n) => !n.read).length; }
    if (w.tenant && req.pool) { try { out.schoolModule = !!(await moduleActive(req.pool, w.tenant)); } catch { out.schoolModule = false; } }
    res.json(out);
  }));
  router.put("/me", auth(["learner"]), json, wrap(async (req, res) => res.json({ learner: await S.updateLearner(req.lpool, req.who.id, req.body || {}) })));
  router.get("/my/classes", member, wrap(async (req, res) => {
    const out = { public: await S.myPublicClasses(req.lpool, keyOf(req.who)), school: [] };
    if (req.who.kind === "student" && req.pool) {
      try { if (await moduleActive(req.pool, req.who.tenant)) out.school = await S.schoolRoomsForStudent(req.lpool, req.who.tenant, req.who); } catch { out.school = []; }
    }
    res.json(out);
  }));
  router.get("/my/orders", member, wrap(async (req, res) => res.json({ orders: await S.memberOrders(req.lpool, keyOf(req.who)) })));
  router.get("/my/notices", member, wrap(async (req, res) => res.json({ notices: await S.notices(req.lpool, keyOf(req.who)) })));
  router.post("/my/notices/read", member, wrap(async (req, res) => { await S.readNotices(req.lpool, keyOf(req.who)); res.json({ ok: true }); }));
  // the caller's place in one public class (enrolled? trial used? lessons bought? own rating) — works for school students too
  router.get("/classes/:id/me", member, wrap(async (req, res) => {
    const room = await S.roomRow(req.lpool, toId(req.params.id));
    if (!room || room.scope !== "public") return res.status(404).json({ message: "Class not found." });
    res.json(await S.memberState(req.lpool, room, req.who));
  }));
  router.post("/classes/:id/enrol", member, wrap(async (req, res) => {
    const r = await S.enrolFree(req.lpool, toId(req.params.id), req.who);
    res.json({ ok: true, already: r.already });
  }));
  router.post("/classes/:id/leave", member, wrap(async (req, res) => { await S.leaveClass(req.lpool, toId(req.params.id), req.who); res.json({ ok: true }); }));
  router.post("/classes/:id/trial", member, json, wrap(async (req, res) => {
    const r = await S.claimTrial(req.lpool, toId(req.params.id), toId(req.body && req.body.sessionId), req.who);
    res.json({ ok: true, session: r.session });
  }));
  router.post("/classes/:id/pay", member, json, wrap(async (req, res) => {
    const b = req.body || {};
    const out = await S.startOrder(req.lpool, { roomId: toId(req.params.id), sessionId: toId(b.sessionId) || null, member: req.who, phone: b.phone, amount: b.amount, useWallet: !!b.useWallet },
      { stkPush: (t, a) => mpesa.stkPush(t, a), callbackUrl: callbackUrl(), wallet: await walletOf(), settings: await settingsOf(req.lpool) });
    res.status(201).json(out);
  }));
  // update 71: the learner's own Doravo wallet
  require("./wallet.hooks").mountWallet(router, { path: "/my/wallet", mw: [member], getStore: walletOf,
    ownerOf: async (req) => require("../utils/wallet/rules").owner("live", keyOf(req.who), req.who && req.who.name) });
  router.get("/orders/:id", member, wrap(async (req, res) => res.json(await S.orderStatus(req.lpool, keyOf(req.who), toId(req.params.id), { stkQuery: (t, id) => mpesa.stkQuery(t, id) }))));
  router.post("/classes/:id/rate", member, json, wrap(async (req, res) => res.json(await S.rateRoom(req.lpool, toId(req.params.id), req.who, req.body || {}))));

  /* =================== SCHOOL STUDENT =================== */
  router.get("/student/rooms", auth(["student"]), needModule, wrap(async (req, res) => res.json({ rooms: await S.schoolRoomsForStudent(req.lpool, req.who.tenant, req.who) })));

  /* =================== TEACH (hosts) =================== */
  const host = auth(["teacher", "contributor"]);
  router.get("/teach/me", host, wrap(async (req, res) => {
    const w = req.who;
    let schoolModule = false;
    if (w.kind === "teacher" && req.pool) { try { schoolModule = !!(await moduleActive(req.pool, w.tenant)); } catch { schoolModule = false; } }
    res.json({ kind: w.kind, name: w.name, schoolName: w.schoolName || "", canSchool: w.kind === "teacher" && schoolModule, schoolModule,
      canSell: w.contributorStatus === "verified", contributorStatus: w.contributorStatus || null, settings: publicSettings(await settingsOf(req.lpool)), videoReady: lk.isConfigured(env) });
  }));
  router.get("/teach/rooms", host, wrap(async (req, res) => res.json({ rooms: await S.hostRooms(req.lpool, hostOf(req.who)) })));
  router.post("/teach/rooms", host, json, wrap(async (req, res) => {
    const body = req.body || {};
    if (body.scope !== "public") { if (req.who.kind !== "teacher") throw R.err(403, "Only a school teacher can create a school classroom."); if (!(await moduleActive(req.pool, req.who.tenant))) throw R.err(403, "Live Classes is not part of your school's plan."); await validateLmsLink(req, body); }
    res.status(201).json({ room: await S.createRoom(req.lpool, hostOf(req.who), body, await settingsOf(req.lpool)) });
  }));
  router.get("/teach/rooms/:id", host, wrap(async (req, res) => {
    const room = await S.ownRoom(req.lpool, hostOf(req.who), toId(req.params.id));
    const [sessions, notes, taken] = await Promise.all([S.listSessions(req.lpool, room.id), S.listNotes(req.lpool, room.id), S.seatsTaken(req.lpool, room.id)]);
    res.json({ room: S.roomView(room, { host: true, seatsTaken: taken }), sessions, notes, isOwner: room.scope === "public" || room.teacher_id === req.who.id });
  }));
  router.put("/teach/rooms/:id", host, json, wrap(async (req, res) => res.json({ room: await S.updateRoom(req.lpool, hostOf(req.who), toId(req.params.id), req.body || {}, await settingsOf(req.lpool)) })));
  router.post("/teach/rooms/:id/status", host, json, wrap(async (req, res) => res.json({ room: await S.setRoomStatus(req.lpool, hostOf(req.who), toId(req.params.id), req.body && req.body.status) })));
  router.delete("/teach/rooms/:id", host, wrap(async (req, res) => { await S.deleteRoom(req.lpool, hostOf(req.who), toId(req.params.id)); res.json({ ok: true }); }));
  router.post("/teach/rooms/:id/sessions", host, json, wrap(async (req, res) => {
    const r = await S.createSessions(req.lpool, hostOf(req.who), toId(req.params.id), req.body || {});
    if (r.room.status === "open") { const first = r.sessions.find((s) => s.id === r.ids[0]); if (first) announce(r.room, { ...first, starts_at: first.startsAt }, "scheduled"); }
    res.status(201).json({ sessions: r.sessions, created: r.ids.length });
  }));
  router.post("/teach/rooms/:id/instant", host, json, wrap(async (req, res) => {
    await roomGate(req, await S.ownRoom(req.lpool, hostOf(req.who), toId(req.params.id)));
    const r = await S.instantSession(req.lpool, hostOf(req.who), toId(req.params.id), req.body || {});
    announce(r.room, { ...r.session, id: r.session.id, starts_at: r.session.startsAt }, "live");
    res.status(201).json({ session: r.session });
  }));
  router.put("/teach/sessions/:id", host, json, wrap(async (req, res) => {
    const r = await S.updateSession(req.lpool, hostOf(req.who), toId(req.params.id), req.body || {});
    if (r.moved && r.room.status === "open") announce(r.room, { ...r.session, starts_at: r.session.startsAt }, "moved");
    res.json({ session: r.session });
  }));
  router.post("/teach/sessions/:id/cancel", host, wrap(async (req, res) => {
    const r = await S.cancelSession(req.lpool, hostOf(req.who), toId(req.params.id));
    if (r.room.status === "open") announce(r.room, { ...r.session, starts_at: r.session.startsAt }, "cancelled");
    res.json({ session: r.session });
  }));
  router.post("/teach/sessions/:id/start", host, wrap(async (req, res) => {
    const { room } = await S.ownSession(req.lpool, hostOf(req.who), toId(req.params.id));
    await roomGate(req, room);
    const r = await S.startSession(req.lpool, hostOf(req.who), toId(req.params.id));
    if (!r.already) announce(r.room, { ...r.session, starts_at: r.session.startsAt }, "live");
    res.json({ session: r.session });
  }));
  router.post("/teach/sessions/:id/end", host, recapJson, wrap(async (req, res) => {
    const r = await S.endSession(req.lpool, hostOf(req.who), toId(req.params.id), req.body && req.body.recap);
    if (lk.isConfigured(env)) { try { await lk.deleteRoom(R.livekitRoomName(r.session.id, env.LIVEKIT_API_SECRET), { env }); } catch { /* the room closes by itself when empty */ } }
    res.json({ session: r.session });
  }));
  router.post("/teach/sessions/:id/lock", host, json, wrap(async (req, res) => res.json(await S.setLocked(req.lpool, hostOf(req.who), toId(req.params.id), !!(req.body && req.body.locked)))));
  router.get("/teach/sessions/:id/attendance", host, wrap(async (req, res) => {
    await S.ownSession(req.lpool, hostOf(req.who), toId(req.params.id));
    res.json(await S.attendance(req.lpool, toId(req.params.id)));
  }));
  router.get("/teach/rooms/:id/members", host, wrap(async (req, res) => {
    const room = await S.ownRoom(req.lpool, hostOf(req.who), toId(req.params.id));
    res.json({ members: await S.roomMembers(req.lpool, room.id) });
  }));
  router.post("/teach/rooms/:id/notes", host, (req, res, next) => noteUpload(req, res, (e) => (e ? wrap(async () => { throw e; })(req, res, next) : next())), wrap(async (req, res) => {
    if (!req.file) throw R.err(400, "Choose a file.");
    res.status(201).json({ note: await S.addNote(req.lpool, hostOf(req.who), toId(req.params.id), req.file) });
  }));
  router.put("/teach/notes/:id", host, json, wrap(async (req, res) => res.json(await S.updateNote(req.lpool, hostOf(req.who), toId(req.params.id), req.body || {}))));
  router.delete("/teach/notes/:id", host, wrap(async (req, res) => { await S.deleteNote(req.lpool, hostOf(req.who), toId(req.params.id)); res.json({ ok: true }); }));
  router.get("/teach/earnings", host, wrap(async (req, res) => {
    if (!req.who.contributorId) return res.json({ balances: R.balances([]), sales: [], payouts: [], settings: publicSettings(await settingsOf(req.lpool)) });
    res.json({ ...(await S.earnings(req.lpool, req.who.contributorId)), settings: publicSettings(await settingsOf(req.lpool)) });
  }));
  // School classroom helpers: classes, students (search), teachers (co-hosts)
  router.get("/teach/school-options", auth(["teacher"]), needModule, wrap(async (req, res) => {
    const pool = req.pool;
    const out = { classes: [], students: [], teachers: [] };
    try { out.classes = ((await pool.request().query(`SELECT DISTINCT studentClass AS name FROM Students WHERE studentClass IS NOT NULL AND LTRIM(RTRIM(studentClass)) <> '' AND LOWER(ISNULL(status, 'active')) = 'active'`)).recordset || []).map((r) => String(r.name).trim()).filter(Boolean).sort(); } catch { /* optional */ }
    const q = R.str(req.query.q, 60);
    if (q.length >= 2) {
      try { out.students = ((await pool.request().input("q", sql.NVarChar(80), `%${q}%`).query(`SELECT TOP 30 id, name, username, studentClass FROM Students WHERE (name LIKE @q OR username LIKE @q) AND LOWER(ISNULL(status, 'active')) = 'active' ORDER BY name`)).recordset || []).map((s) => ({ id: s.id, name: s.name, adm: s.username || "", className: s.studentClass || "" })); } catch { /* optional */ }
    }
    if (req.query.ids) {
      const ids = String(req.query.ids).split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 400);
      if (ids.length) { try { const rq = pool.request(); ids.forEach((id, i) => rq.input(`i${i}`, sql.Int, id)); out.picked = ((await rq.query(`SELECT id, name, username, studentClass FROM Students WHERE id IN (${ids.map((_, i) => `@i${i}`).join(",")})`)).recordset || []).map((s) => ({ id: s.id, name: s.name, adm: s.username || "", className: s.studentClass || "" })); } catch { out.picked = []; } }
    }
    try { out.teachers = ((await pool.request().query(`SELECT TOP 500 id, name FROM Teachers ORDER BY name`)).recordset || []).filter((t) => t.id !== req.who.id).map((t) => ({ id: t.id, name: t.name })); } catch { /* optional */ }
    // LMS courses this teacher is staff on (for linking the classroom), and the lessons of one course
    try {
      out.lmsCourses = ((await pool.request().input("u", sql.Int, req.who.id).query(`SELECT TOP 100 c.id, c.code, c.title, c.status FROM lms_courses c JOIN lms_course_staff st ON st.course_id = c.id
        WHERE st.user_source = 'Teachers' AND st.user_id = @u AND st.is_active = 1 AND c.deleted_at IS NULL ORDER BY c.title`)).recordset || [])
        .map((c) => ({ id: c.id, code: c.code || "", title: c.title || "", status: c.status || "" }));
    } catch { /* LMS not set up for this school: no courses to link */ }
    const lmsCourseId = toId(req.query.courseId);
    if (lmsCourseId) {
      try {
        const staffed = out.lmsCourses.some((c) => c.id === lmsCourseId) || ((await pool.request().input("c", sql.Int, lmsCourseId).input("u", sql.Int, req.who.id)
          .query(`SELECT TOP 1 id FROM lms_course_staff WHERE course_id = @c AND user_source = 'Teachers' AND user_id = @u AND is_active = 1`)).recordset || []).length > 0;
        if (staffed) out.lmsLessons = ((await pool.request().input("c", sql.Int, lmsCourseId).query(`SELECT TOP 300 id, title FROM lms_lessons WHERE course_id = @c AND deleted_at IS NULL ORDER BY sort_order, id`)).recordset || [])
          .map((l) => ({ id: l.id, title: l.title || "" }));
      } catch { /* optional */ }
    }
    res.json(out);
  }));

  /* =================== ROOM (join, attendance, teacher controls, notes, recap) =================== */
  const anyone = auth(["learner", "student", "teacher", "contributor", "office"]);
  async function roleFor(req, room, session) {
    const w = req.who;
    if (S.isHost(room, hostOf(w)) && ["teacher", "contributor"].includes(w.kind)) return "host";
    const access = ["learner", "student"].includes(w.kind) && room.scope === "public" ? await S.accessRows(req.lpool, room.id, keyOf(w)) : [];
    return R.roleInRoom(room, w, access, session);
  }
  const identityOf = (w, role) => (role === "host" ? (w.kind === "contributor" ? `C:${w.id}` : `T:${w.tenant}:${w.id}`) : R.memberKey(w));
  async function loadLesson(req) {
    const s = await S.sessionRow(req.lpool, toId(req.params.id));
    if (!s) throw R.err(404, "Lesson not found.");
    const room = await S.roomRow(req.lpool, s.room_id);
    if (!room) throw R.err(404, "Lesson not found.");
    const role = await roleFor(req, room, s);
    if (!role) throw R.err(403, room.scope === "public" ? "Enrol in this class first." : "This lesson is not for your class.");
    if (role !== "host") {
      const removal = await S.removalFor(req.lpool, s.id, identityOf(req.who, role));
      if (removal) throw R.err(403, "You have been suspended from this lesson by your teacher. You cannot rejoin it.", { code: "LESSON_SUSPENDED", reason: removal.reason || "" });
    }
    await roomGate(req, room);
    return { s, room, role };
  }
  router.get("/room/:id", anyone, wrap(async (req, res) => {
    const { s, room, role } = await loadLesson(req);
    const settings = await settingsOf(req.lpool);
    const identity = identityOf(req.who, role);
    const alreadyIn = role !== "host" && s.locked ? await S.wasInSession(req.lpool, s.id, identity) : false;
    const d = R.joinDecision({ room, session: s, role, settings, alreadyIn });
    const selfCamera = R.studentsMaySelfCamera(room, role);
    const out = { session: S.sessionView(s), room: S.roomView(room, { host: role === "host" }), role, me: { identity, name: req.who.name, kind: req.who.kind },
      media: { camera: role === "host" || selfCamera, microphone: role === "host" },
      notes: await S.listNotes(req.lpool, room.id), videoReady: lk.isConfigured(env), canJoin: d.ok, waiting: !!d.waiting, reason: d.ok ? "" : d.reason };
    if (d.ok && s.status === "live" && lk.isConfigured(env)) {
      const isHost = role === "host";
      out.livekit = {
        url: lk.config(env).url,
        token: lk.accessToken({ identity, name: req.who.name, room: R.livekitRoomName(s.id, env.LIVEKIT_API_SECRET), metadata: { role, kind: req.who.kind },
          canPublish: isHost || selfCamera, sources: isHost ? lk.SOURCES_HOST : selfCamera ? lk.SOURCES_CAMERA : [], canPublishData: role !== "observer", roomAdmin: isHost, ttlSec: (s.duration_min + 180) * 60 }, env),
      };
    }
    res.json(out);
  }));
  router.post("/room/:id/heartbeat", anyone, json, wrap(async (req, res) => {
    const { s, room, role } = await loadLesson(req);
    if (s.status !== "live") return res.json({ ok: false, status: s.status });
    const identity = identityOf(req.who, role);
    const r = await S.heartbeat(req.lpool, { session: s, memberKey: identity, name: req.who.name, role });
    if (role === "host" && Number.isInteger(req.body && req.body.count)) await S.updatePeak(req.lpool, s.id, Math.max(0, Math.min(5000, req.body.count)));
    // LMS link: a school student's time in a lesson linked to an LMS lesson counts toward that
    // lesson's progress (only for students actively enrolled in the course; server-credited seconds).
    const lms = room.lms || {};
    if (role === "member" && req.who.kind === "student" && lms.courseId && lms.lessonId && req.pool && (r.firstTime || (r.credited || 0) > 0)) {
      try {
        const enr = await req.pool.request().input("c", sql.Int, lms.courseId).input("s", sql.Int, req.who.id)
          .query(`SELECT TOP 1 status FROM lms_course_enrolments WHERE course_id = @c AND student_id = @s AND status = 'active'`);
        if (enr.recordset?.length) await lmsProgress.recordView(req.pool, lms.courseId, lms.lessonId, req.who.id, { seconds: Math.min(r.credited || 0, 600) }, req.who.tenant);
      } catch (e) { console.warn("[live] LMS progress credit failed:", e.message); }
    }
    res.json({ ok: true, status: s.status, locked: !!s.locked, seconds: r.seconds });
  }));
  router.post("/room/:id/moderate", anyone, json, wrap(async (req, res) => {
    const { s, room, role } = await loadLesson(req);
    if (role !== "host") throw R.err(403, "Only the teacher can do this.");
    if (s.status !== "live") throw R.err(409, "The lesson is not live.");
    const b = req.body || {};
    const lkRoom = R.livekitRoomName(s.id, env.LIVEKIT_API_SECRET);
    const identity = R.str(b.identity, 90);
    if (b.action !== "muteAll" && !R.parseKey(identity)) throw R.err(400, "Choose a participant.");
    const o = { env };
    const cams = !!room.settings.studentCams;
    if (b.action === "allowSpeak") await lk.setPermission(lkRoom, identity, { canPublish: true, sources: R.mediaSources(room, { mic: true, cam: cams }) }, o);
    else if (b.action === "revokeSpeak") await lk.setPermission(lkRoom, identity, { canPublish: cams, sources: R.mediaSources(room, { mic: false, cam: cams }) }, o);
    else if (b.action === "allowCamera") await lk.setPermission(lkRoom, identity, { canPublish: true, sources: R.mediaSources(room, { mic: !!b.withMic, cam: true }) }, o);
    else if (b.action === "revokeCamera") await lk.setPermission(lkRoom, identity, { canPublish: !!b.withMic, sources: R.mediaSources(room, { mic: !!b.withMic, cam: false }) }, o);
    else if (b.action === "mute") { if (!b.trackSid) throw R.err(400, "Which microphone?"); await lk.mutePublishedTrack(lkRoom, identity, R.str(b.trackSid, 60), true, o); }
    else if (b.action === "remove") {
      // record the suspension first, so the student cannot slip back in while being removed
      await S.suspendMember(req.lpool, { sessionId: s.id, roomId: room.id, memberKey: identity, memberName: R.str(b.name, 120) || null, reason: R.str(b.reason, 300) || "Removed by the teacher", by: identityOf(req.who, "host") });
      await lk.removeParticipant(lkRoom, identity, o);
    }
    else if (b.action === "restore") { await S.clearRemoval(req.lpool, s.id, identity); await S.audit(req.lpool, identityOf(req.who, "host"), "room.restore", "session", s.id, identity); return res.json({ ok: true, restored: true }); }
    else if (b.action === "muteAll") return res.json({ ok: true, muted: await lk.muteAll(lkRoom, [identityOf(req.who, "host")], o) });
    else throw R.err(400, "Unknown action.");
    await S.audit(req.lpool, identityOf(req.who, "host"), `room.${b.action}`, "session", s.id, identity);
    res.json({ ok: true, suspended: b.action === "remove" });
  }));
  router.get("/room/:id/suspended", anyone, wrap(async (req, res) => {
    const { s, role } = await loadLesson(req);
    if (role !== "host") throw R.err(403, "Only the teacher can see this list.");
    res.json({ suspended: await S.listRemovals(req.lpool, s.id) });
  }));
  router.get("/room/:id/recap", anyone, wrap(async (req, res) => {
    const { s, room, role } = await loadLesson(req);
    if (s.status !== "ended") throw R.err(409, "The recap is ready when the lesson ends.");
    res.json({ session: S.sessionView(s, { recap: true }), room: S.roomView(room), role, notes: await S.listNotes(req.lpool, room.id) });
  }));
  router.get("/notes/:id", anyone, wrap(async (req, res) => {
    const n = await S.noteData(req.lpool, toId(req.params.id));
    if (!n) return res.status(404).json({ message: "Note not found." });
    const room = await S.roomRow(req.lpool, n.room_id);
    if (!room) return res.status(404).json({ message: "Note not found." });
    const role = await roleFor(req, room, null);
    // members of a per-lesson class may see the notes of the lesson they paid for
    const ok = role || (room.scope === "public" && ["learner", "student"].includes(req.who.kind) && (await S.accessRows(req.lpool, room.id, keyOf(req.who))).some((a) => R.accessLive(a)));
    if (!ok) return res.status(403).json({ message: "You cannot open this note." });
    await roomGate(req, room);
    const download = req.query.download === "1";
    if (download && role !== "host" && !n.downloadable) return res.status(403).json({ message: "The teacher has not allowed downloading this note." });
    res.setHeader("Content-Type", n.mime);
    res.setHeader("Content-Disposition", `${download ? "attachment" : "inline"}; filename="${encodeURIComponent(n.name)}"`);
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(Buffer.from(n.data));
  }));

  /* =================== SCHOOL OFFICE =================== */
  const office = auth(["office"]);
  router.get("/school/overview", office, needModule, wrap(async (req, res) => res.json(await S.schoolOverview(req.lpool, req.who.tenant))));
  router.get("/school/sessions/:id/attendance", office, needModule, wrap(async (req, res) => {
    const s = await S.sessionRow(req.lpool, toId(req.params.id));
    const room = s ? await S.roomRow(req.lpool, s.room_id) : null;
    if (!room || room.scope !== "school" || R.tenantKey(room.tenant) !== req.who.tenant) return res.status(404).json({ message: "Lesson not found." });
    res.json({ ...(await S.attendance(req.lpool, s.id)), room: S.roomView(room) });
  }));

  /* =================== DORAVO DESK =================== */
  const desk = [protect, financeOnly, wrap(async (req, res, next) => { req.lpool = await getPool(); next(); })];
  const by = (req) => `finance:${req.user && (req.user.username || req.user.email || req.user.id)}`;
  router.get("/desk/overview", ...desk, wrap(async (req, res) => res.json({ ...(await S.deskOverview(req.lpool)), settings: await settingsOf(req.lpool), videoReady: lk.isConfigured(env) })));
  router.get("/desk/settings", ...desk, wrap(async (req, res) => res.json({ settings: await settingsOf(req.lpool) })));
  router.put("/desk/settings", ...desk, json, wrap(async (req, res) => res.json({ settings: await S.saveSettings(req.lpool, req.body || {}, by(req)) })));
  router.get("/desk/rooms", ...desk, wrap(async (req, res) => res.json({ rooms: await S.deskRooms(req.lpool, req.query || {}) })));
  router.post("/desk/rooms/:id/suspend", ...desk, json, wrap(async (req, res) => res.json({ room: await S.suspendRoom(req.lpool, toId(req.params.id), !!(req.body && req.body.suspended), req.body && req.body.note, by(req)) })));
  router.get("/desk/orders", ...desk, wrap(async (req, res) => res.json({ orders: await S.deskOrders(req.lpool, req.query || {}) })));
  router.post("/desk/orders/:id/confirm", ...desk, json, wrap(async (req, res) => {
    const r = await S.confirmOrder(req.lpool, toId(req.params.id), req.body && req.body.receipt, by(req), await settingsOf(req.lpool), await walletOf());
    await require("./liveHooks").tellTeacher({ db, marketService: MS, marketPool: deps.marketPool }, r);
    res.json({ ok: true });
  }));
  router.post("/desk/orders/:id/refund", ...desk, json, wrap(async (req, res) => { await S.refundOrder(req.lpool, toId(req.params.id), req.body && req.body.reason, by(req)); res.json({ ok: true }); }));
  router.get("/desk/payouts/preview", ...desk, wrap(async (req, res) => res.json(await S.payoutPreview(req.lpool, String(req.query.month || R.monthKey(new Date())), await settingsOf(req.lpool)))));
  router.post("/desk/payouts/run", ...desk, json, wrap(async (req, res) => res.json(await S.runPayouts(req.lpool, String(req.body && req.body.month), by(req), await settingsOf(req.lpool)))));
  router.get("/desk/payouts", ...desk, wrap(async (req, res) => res.json({ payouts: await S.listPayouts(req.lpool, req.query || {}) })));
  router.post("/desk/payouts/:id/paid", ...desk, json, wrap(async (req, res) => {
    await SM.assertNotSending(await sendoutsOf(), "live_payout", toId(req.params.id));
    await S.markPayoutPaid(req.lpool, toId(req.params.id), req.body && req.body.receipt, by(req));
    try { await payoutPaidNotice(toId(req.params.id)); } catch { /* notice only */ }
    res.json({ ok: true });
  }));
  router.post("/desk/payouts/:id/cancel", ...desk, json, wrap(async (req, res) => { await S.cancelPayout(req.lpool, toId(req.params.id), req.body && req.body.note, by(req)); res.json({ ok: true }); }));
  router.get("/desk/audit", ...desk, wrap(async (req, res) => res.json({ audit: await S.auditLog(req.lpool) })));

  router.use((req, res) => res.status(404).json({ message: "Not found" }));
  router._announce = announce;
  return router;
}

module.exports = createLiveRouter;
module.exports._test = { signLearner, readLearnerToken, learnerSecret, LRN_TYP, toId };
