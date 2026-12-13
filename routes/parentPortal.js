/* =========================================================================
   /api/parent — THE PARENT PORTAL (update 90)
   Sign-in (update 92): the normal POST /api/auth/login with the phone number + password (1234 the first time).
   Parent token (middleware/parentAuth.js):
     POST /auth/password { current, password }    choose a new password (also allowed while still on 1234)
     GET  /me                                     parent, school, children, sections switched on, unread counts
     POST /auth/sign-out-everywhere
     GET  /children/:sid/overview                 fee balance, leave now, attendance rate, next exam
     GET  /children/:sid/results                  marks per exam (fee lock 402 like the student's own page)
     POST /children/:sid/report-link              opens the report form (school's download window applies)
     GET  /children/:sid/attendance               last 60 days
     GET  /children/:sid/exams[/:mainExamId]      exam timetable
     GET  /children/:sid/leave                    leave history + countdown
     POST /children/:sid/leave/:leaveId/decision  { decision: approve|decline, note }
     GET  /notices                                (marks them read)
     GET  /messages   GET /messages/:id   POST /messages   POST /messages/:id/reply
   Fees (balance, M-Pesa, statement) are in routes/studentFees.js under /api/student-fees/parent/:sid/…
   so the Fees licence check of that mount applies.
========================================================================= */
const express = require("express");
const { protectParent, requireChild } = require("../middleware/parentAuth");

const hits = new Map(); // ip -> [times]
function limited(req, max) {
  const now = Date.now();
  const ip = req.ip || req.headers["x-forwarded-for"] || "unknown";
  const key = `${req.path}|${ip}`;
  const recent = (hits.get(key) || []).filter((t) => now - t < 60000);
  if (recent.length >= max) return true;
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 5000) hits.clear();
  return false;
}

function createParentPortalRouter(deps = {}) {
  const router = express.Router();
  const I = () => require("../services/parents/identity");
  const P = () => require("../services/parents/portal");
  const guard = deps.guard || protectParent();
  const moduleOn = deps.moduleOn || (async (req, key) => {
    try {
      const M = require("../utils/tenantModules");
      return M.isAllowed(await M.getModuleStatus(req.pool, req.tenant || "default", key));
    } catch { return true; }
  });
  const wrap = (fn) => async (req, res) => {
    try {
      const out = await fn(req, res);
      if (out && out.status && out.body !== undefined && !res.headersSent) return res.status(out.status).json(out.body);
      if (out !== undefined && !res.headersSent) res.json(out);
    } catch (e) {
      console.log("PARENT PORTAL ERROR:", req.method, req.originalUrl, e.message);
      if (!res.headersSent) res.status(500).json({ message: "Something went wrong. Please try again." });
    }
  };
  const needs = (key, label) => async (req, res, next) => {
    if (await moduleOn(req, key)) return next();
    return res.status(403).json({ code: "MODULE_NOT_LICENSED", module: key, message: `${label} is not in use at this school.` });
  };

  /* ---------- sign-in (update 92) ----------
     Parents sign in on the normal sign-in page: POST /api/auth/login { username: phone, password }
     (routes/auth.js -> services/parents/password.js). The old code-in-the-child's-account sign-in is gone.
     Here: the parent's own password. Allowed while the parent still has 1234 (that is what it is for). */
  const passwordGuard = deps.passwordGuard || protectParent({ allowMustChange: true });
  router.post("/auth/password", passwordGuard, wrap(async (req) => {
    if (limited(req, 20)) return { status: 429, body: { message: "Too many attempts. Please wait a minute and try again." } };
    return require("../services/parents/password").changePassword(req.pool, req.parent, req.body || {}, Date.now(), req.tenant || "default");
  }));

  /* ---------- the parent ---------- */
  router.post("/auth/sign-out-everywhere", guard, wrap(async (req) => {
    await req.pool.request().input("id", require("mssql").Int, req.parent.id).query(`UPDATE parent_accounts SET revoked_at = GETDATE() WHERE id = @id`);
    return { message: "Signed out on every phone and computer." };
  }));

  router.get("/me", guard, wrap(async (req) => {
    const [fees, exams, attendance, boarding, school, unread] = await Promise.all([
      moduleOn(req, "fees"), moduleOn(req, "exams"), moduleOn(req, "attendance"), moduleOn(req, "boarding"),
      I().schoolInfo(req.pool), P().unreadCounts(req.pool, req.parent),
    ]);
    const s = req.parent.settings;
    return {
      parent: { id: req.parent.id, name: req.parent.name, phone: I().display(req.parent.p9) },
      tenant: req.parent.tenant,
      school,
      children: req.parent.children,
      sections: { fees, results: true, report: true, attendance, exams, leave: boarding, care: true, notices: true, messages: s.messages_on },
      settings: { messages_on: s.messages_on, leave_approval: s.leave_approval },
      unread,
      mustChangePassword: !!req.parent.must_change,
    };
  }));

  /* ---------- one child ---------- */
  const kid = [guard, requireChild];

  router.get("/children/:sid/overview", ...kid, wrap(async (req) => {
    const c = req.child;
    const out = { child: c, fees: null, leave: null, attendance: null, exams: null };
    const tasks = [];
    if (await moduleOn(req, "fees")) {
      tasks.push((async () => {
        try {
          const { createRepo } = require("../services/studentFees/repo");
          const { createFeesService } = require("../services/studentFees/service");
          const sum = await createFeesService({ repo: createRepo(req.pool), tenant: req.tenant || "default" }).studentSummary(c.id);
          out.fees = { currency: sum.currency, balance: sum.totals.balance, overdue: sum.totals.overdue, paid: sum.totals.paid, charged: sum.totals.charged };
        } catch { out.fees = null; }
      })());
    }
    if (await moduleOn(req, "boarding")) {
      tasks.push((async () => {
        const l = await P().leavesFor(req.pool, c.id);
        out.leave = { server_now: l.server_now, out_now: l.rows.find((x) => x.out_now) || null, waiting_for_you: l.rows.filter((x) => x.needs_parent).length };
      })());
    }
    if (await moduleOn(req, "attendance")) {
      tasks.push((async () => { const a = await P().attendanceFor(req.pool, c); out.attendance = { rate: a.rate, total: a.total, absent: a.absent, late: a.late }; })());
    }
    if (await moduleOn(req, "exams")) {
      tasks.push((async () => {
        const d = await callController(req, "getMyExamDashboard", {});
        const next = d && Array.isArray(d.upcoming) ? [...d.upcoming].sort((a, b) => String(a.exam_date).localeCompare(String(b.exam_date)))[0] : null;
        out.exams = { upcoming: d && d.upcoming ? d.upcoming.length : 0, next: next || null };
      })());
    }
    await Promise.all(tasks.map((t) => t.catch(() => {})));
    return out;
  }));

  router.get("/children/:sid/results", ...kid, wrap(async (req) => {
    const { checkFeesCleared } = require("../middleware/feeLock");
    const lock = await checkFeesCleared({ pool: req.pool, tenant: req.tenant || "default", studentId: req.child.id, feature: "results" });
    if (lock) return { status: 402, body: lock };
    const rows = await P().marksFor(req.pool, req.child.id);
    return { exams: P().groupMarks(rows) };
  }));

  router.post("/children/:sid/report-link", ...kid, wrap(async (req) => {
    const { checkFeesCleared } = require("../middleware/feeLock");
    const lock = await checkFeesCleared({ pool: req.pool, tenant: req.tenant || "default", studentId: req.child.id, feature: "results" });
    if (lock) return { status: 402, body: lock };
    const { checkDownload } = require("../utils/downloadAccess");
    const gate = await checkDownload(req.pool, "any");
    if (!gate.ok) return { status: gate.status, body: { code: gate.code, message: gate.message } };
    const { signReportLink } = require("../utils/reportLink");
    const token = signReportLink({ studentId: req.child.id, tenant: req.tenant || "default", days: 1 });
    return { url: `/r/${token}`, message: "The report form opens in a new tab." };
  }));

  router.get("/children/:sid/attendance", ...kid, needs("attendance", "Attendance"), wrap((req) => P().attendanceFor(req.pool, req.child)));

  // The student exam timetable controller, asked as the child (it only reads req.user.id and req.pool).
  function callController(req, name, params) {
    return new Promise((resolve, reject) => {
      const ctrl = require("../controllers/mainExamStudent.controller");
      const fake = { pool: req.pool, tenant: req.tenant, user: { id: req.child.id, role: "student", source: "Students" }, params: params || {}, query: {} };
      const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { if (this.statusCode >= 400) reject(Object.assign(new Error(b && b.message), { status: this.statusCode })); else resolve(b); return this; } };
      Promise.resolve(ctrl[name](fake, res)).catch(reject);
    });
  }
  router.get("/children/:sid/exams", ...kid, needs("exams", "Examinations"), wrap(async (req) => {
    const d = await callController(req, "getMyExamDashboard", {});
    return { upcoming: d.upcoming || [], active: d.active || [], completed: (d.completed || []).slice(0, 40) };
  }));
  router.get("/children/:sid/exams/:mainExamId", ...kid, needs("exams", "Examinations"), wrap(async (req) => {
    const d = await callController(req, "getMyTimetable", { mainExamId: req.params.mainExamId });
    return { examination: d.examination, timetable: d.timetable || [] };
  }));

  // update 91: conduct and health the school shared with the parent (suspension, expulsion, sent home and hospital
  // are always shared; counselling notes never are). Allergies etc. from the health record so the parent can check them.
  router.get("/children/:sid/care", ...kid, wrap(async (req) => {
    const D = require("../services/care/discipline");
    const S = require("../services/care/sickbay");
    const [incidents, visits, health] = await Promise.all([
      D.sharedForParent(req.pool, req.child.id).catch(() => []),
      S.sharedForParent(req.pool, req.child.id).catch(() => []),
      S.getHealth(req.pool, req.child.id).then((h) => (h.status === 200 ? h.body.health : null)).catch(() => null),
    ]);
    return { incidents, visits, health };
  }));

  router.get("/children/:sid/leave", ...kid, needs("boarding", "Leave-outs"), wrap((req) => P().leavesFor(req.pool, req.child.id)));
  // A leave decision needs a code sent by SMS to the parent's own phone (the child may know the parent's password).
  router.post("/children/:sid/leave/:leaveId/code", ...kid, needs("boarding", "Leave-outs"), wrap((req) =>
    P().requestLeaveCode(req.pool, { child: req.child, leaveId: req.params.leaveId, p9: req.parent.p9, tenant: req.tenant || "default" })));
  router.post("/children/:sid/leave/:leaveId/decision", ...kid, needs("boarding", "Leave-outs"), wrap((req) =>
    P().decideLeave(req.pool, { child: req.child, leaveId: req.params.leaveId, decision: req.body && req.body.decision, note: req.body && req.body.note,
      code: req.body && req.body.code, p9: req.parent.p9, parentName: req.parent.name || req.child.parent_name })));

  /* ---------- notices and messages ---------- */
  router.get("/notices", guard, wrap(async (req) => ({ rows: await P().noticesFor(req.pool, req.parent) })));
  router.get("/messages", guard, wrap(async (req) => ({ rows: await P().threadsForParent(req.pool, req.parent), messages_on: req.parent.settings.messages_on })));
  router.get("/messages/:id", guard, wrap(async (req) => {
    const t = await P().threadForParent(req.pool, req.parent, req.params.id);
    return t ? t : { status: 404, body: { message: "Conversation not found" } };
  }));
  router.post("/messages", guard, wrap((req) => P().startThread(req.pool, req.parent, req.body)));
  router.post("/messages/:id/reply", guard, wrap((req) => P().replyAsParent(req.pool, req.parent, req.params.id, req.body)));

  return router;
}

module.exports = createParentPortalRouter;
