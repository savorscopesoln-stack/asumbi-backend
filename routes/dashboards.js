/* =========================================================================
   DASHBOARDS (update 34)
     GET /api/dashboard/student   the signed-in student's charts: marks trend vs class, subjects,
                                  attendance, fees, e-assessments
     GET /api/dashboard/teacher   the signed-in teacher's classes, class performance, marks trend,
                                  grade spread, learners who need support, marking + documents to do,
                                  attendance of their classes
     GET /api/dashboard/admin     the school at a glance — each block only for accounts that can open
                                  the matching page (admins see everything)

   Every block is read-only and independent: a table a school does not use (no fees, no check-in
   register) just comes back as null and the dashboard hides that card. Nothing here ever fails the
   whole page.
========================================================================= */
const express = require("express");
const sql = require("mssql");
const D = require("../utils/dashboardStats");

const toInt = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : null; };
const role = (req) => String(req.user?.role || "").toLowerCase().trim();

/* Run one block; any error (a missing table, an old column) -> null, logged once per message. */
const seen = new Set();
async function safe(label, fn) {
  try { return await fn(); } catch (e) {
    const key = `${label}:${e.message}`;
    if (!seen.has(key) && !/Invalid object name/i.test(e.message)) { seen.add(key); console.log(`[dashboard] ${label} skipped:`, e.message); }
    return null;
  }
}
const rows = async (req, q, inputs = {}) => {
  const r = req.pool.request();
  for (const [k, [type, v]] of Object.entries(inputs)) r.input(k, type, v);
  return (await r.query(q)).recordset || [];
};

function createDashboardsRouter(deps = {}) {
  const router = express.Router();
  const protect = deps.protect || require("../middleware/authMiddleware").protect;
  const feesCleared = deps.feesCleared || ((args) => require("../middleware/feeLock").checkFeesCleared(args));
  const now = deps.now || (() => new Date());
  router.use(protect);
  router.use((req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });

  /* ---------------------------------- STUDENT ---------------------------------- */
  router.get("/student", async (req, res) => {
    if (role(req) !== "student") return res.status(403).json({ message: "Students only." });
    const sid = toInt(req.user.id);
    if (!sid) return res.status(400).json({ message: "Unknown student." });
    const t = now();
    try {
      const me = (await safe("student", () => rows(req, `SELECT TOP 1 id, name, studentClass FROM Students WHERE id = @s`, { s: [sql.Int, sid] })))?.[0] || { id: sid };
      const cls = me.studentClass || "";

      const locked = await safe("fees-lock", () => feesCleared({ pool: req.pool, tenant: req.tenant || "default", studentId: sid, feature: "results" }));
      let marks = null;
      if (locked) marks = { locked: true, message: locked.message || "Results are paused until fees are cleared." };
      else {
        marks = await safe("marks", async () => {
          const list = await rows(req, `
            SELECT m.assessmentId, m.percentage, m.createdAt AS at, s.name AS subjectName, s.code AS subjectCode,
                   a.name AS assessmentName, a.term, a.year, a.startDate
            FROM Marks m
            JOIN Subjects s ON s.id = m.subjectId
            LEFT JOIN Assessments a ON a.id = m.assessmentId
            WHERE m.studentId = @s`, { s: [sql.Int, sid] });
          const byA = new Map();
          for (const r of list) {
            const k = r.assessmentId;
            if (!byA.has(k)) byA.set(k, { assessmentId: k, name: r.assessmentName || `Assessment ${k}`, term: r.term, year: r.year, at: r.startDate || r.at, sum: 0, n: 0 });
            const p = Number(r.percentage);
            if (Number.isFinite(p)) { byA.get(k).sum += p; byA.get(k).n += 1; }
            const at = Date.parse(r.at);
            if (Number.isFinite(at) && at < Date.parse(byA.get(k).at || r.at)) byA.get(k).at = r.at;
          }
          let trend = [...byA.values()].filter((x) => x.n).sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0)).slice(-10);
          // the class average on the same assessments (only students of the same class)
          const ids = trend.map((x) => toInt(x.assessmentId)).filter(Boolean);
          if (ids.length && cls) {
            const avgs = await safe("class-avg", () => rows(req, `
              SELECT m.assessmentId, AVG(CAST(m.percentage AS FLOAT)) AS avg
              FROM Marks m JOIN Students st ON st.id = m.studentId
              WHERE m.assessmentId IN (${ids.join(",")}) AND UPPER(LTRIM(RTRIM(st.studentClass))) = @c
              GROUP BY m.assessmentId`, { c: [sql.NVarChar(120), D.normClass(cls)] }));
            const am = new Map((avgs || []).map((x) => [Number(x.assessmentId), Number(x.avg)]));
            trend = trend.map((x) => ({ ...x, classAvg: D.round1(am.get(Number(x.assessmentId))) }));
          }
          trend = trend.map(({ sum, n, ...x }) => ({ ...x, avg: D.round1(sum / n), subjects: n, at: x.at ? new Date(x.at).toISOString() : null }));
          const subjects = D.subjectSummary(list.map((r) => ({ subjectName: r.subjectName, code: r.subjectCode, percentage: r.percentage, at: r.startDate || r.at })));
          const all = list.map((r) => Number(r.percentage)).filter(Number.isFinite);
          const ranked = subjects.filter((s) => s.avg !== null).sort((a, b) => b.avg - a.avg);
          return {
            locked: false, trend, subjects, bands: D.bandCounts(all),
            overall: all.length ? D.round1(all.reduce((s, v) => s + v, 0) / all.length) : null,
            best: ranked[0] || null, weakest: ranked.length > 1 ? ranked[ranked.length - 1] : null,
            change: trend.length > 1 ? D.round1(trend[trend.length - 1].avg - trend[trend.length - 2].avg) : null,
          };
        });
      }

      const attendance = await safe("attendance", async () => {
        const sessions = await rows(req, `
          SELECT id, session_date, classes, closes_at, closed_at FROM att_sessions
          WHERE session_date >= DATEADD(day, -70, CAST(GETDATE() AS date))`);
        if (!sessions.length) return null;
        const checks = await rows(req, `
          SELECT c.session_id, c.status FROM att_checkins c
          JOIN att_sessions s ON s.id = c.session_id
          WHERE c.student_id = @s AND s.session_date >= DATEADD(day, -70, CAST(GETDATE() AS date))`, { s: [sql.Int, sid] });
        const a = D.studentAttendance(sessions, checks, cls, t);
        return a.sessions ? a : null;
      });

      const fees = await safe("fees", async () => {
        const tot = (await rows(req, `
          SELECT (SELECT ISNULL(SUM(amount), 0) FROM fee_charges WHERE student_id = @s AND status = N'active') AS charged,
                 (SELECT ISNULL(SUM(amount), 0) FROM fee_payments WHERE student_id = @s AND status = N'confirmed') AS paid`, { s: [sql.Int, sid] }))[0] || {};
        const charged = D.num(tot.charged), paid = D.num(tot.paid);
        if (!charged && !paid) return null;
        const months = D.lastMonths(6, t);
        const pm = await rows(req, `
          SELECT CONVERT(char(7), paid_at, 126) AS month, SUM(amount) AS amount FROM fee_payments
          WHERE student_id = @s AND status = N'confirmed' AND paid_at >= DATEADD(month, -6, GETDATE())
          GROUP BY CONVERT(char(7), paid_at, 126)`, { s: [sql.Int, sid] });
        return { charged, paid, balance: Math.round((charged - paid) * 100) / 100, percentPaid: charged ? Math.min(100, D.round1((paid / charged) * 100)) : null, months: D.monthlySeries(pm, months) };
      });

      const exams = await safe("e-assessments", async () => {
        const r = await rows(req, `SELECT status, COUNT(*) AS n FROM e_assessment_submissions WHERE student_id = @s GROUP BY status`, { s: [sql.Int, sid] });
        const by = Object.fromEntries(r.map((x) => [String(x.status || "").toLowerCase(), D.num(x.n)]));
        const done = Object.values(by).reduce((s, v) => s + v, 0);
        return done ? { done, released: by.released || 0, awaiting: (by.submitted || 0) + (by.marked || 0) + (by.ended || 0) } : null;
      });

      res.json({ student: { id: sid, name: me.name || "", className: cls }, marks, attendance, fees, exams, generatedAt: t.toISOString() });
    } catch (err) {
      console.error("DASHBOARD STUDENT ERROR:", err);
      res.status(500).json({ message: "Could not load your dashboard." });
    }
  });

  /* ---------------------------------- TEACHER ---------------------------------- */
  router.get("/teacher", async (req, res) => {
    if (role(req) !== "teacher") return res.status(403).json({ message: "Teachers only." });
    const tid = toInt(req.user.id);
    if (!tid) return res.status(400).json({ message: "Unknown teacher." });
    const t = now();
    const T = { t: [sql.Int, tid] };
    // the teacher's (subject, class) pairs joined to their students' marks
    const MY_MARKS = `
      FROM TeacherSubjects ts
      JOIN Classes c ON c.id = ts.class_id
      JOIN Students st ON UPPER(LTRIM(RTRIM(st.studentClass))) = UPPER(LTRIM(RTRIM(c.name)))
      JOIN Marks m ON m.studentId = st.id AND m.subjectId = ts.subject_id
      WHERE ts.teacher_id = @t`;
    try {
      const classes = await safe("assignments", async () => {
        const list = await rows(req, `
          SELECT ts.subject_id, s.name AS subject, s.code, ts.class_id, c.name AS className
          FROM TeacherSubjects ts JOIN Subjects s ON s.id = ts.subject_id JOIN Classes c ON c.id = ts.class_id
          WHERE ts.teacher_id = @t`, T);
        if (!list.length) return [];
        const sizes = await rows(req, `SELECT UPPER(LTRIM(RTRIM(studentClass))) AS k, COUNT(*) AS n FROM Students WHERE LOWER(ISNULL(status, 'active')) = 'active' GROUP BY UPPER(LTRIM(RTRIM(studentClass)))`);
        const size = new Map(sizes.map((x) => [x.k, D.num(x.n)]));
        const perf = (await safe("class-perf", () => rows(req, `
          SELECT ts.subject_id, ts.class_id, AVG(CAST(m.percentage AS FLOAT)) AS avg, COUNT(*) AS n, COUNT(DISTINCT m.assessmentId) AS assessments ${MY_MARKS}
          GROUP BY ts.subject_id, ts.class_id`, T))) || [];
        const pm = new Map(perf.map((x) => [`${x.subject_id}:${x.class_id}`, x]));
        return list.map((x) => {
          const p = pm.get(`${x.subject_id}:${x.class_id}`) || {};
          return { subjectId: x.subject_id, subject: x.subject, code: x.code || null, classId: x.class_id, className: x.className, students: size.get(D.normClass(x.className)) || 0, avg: D.round1(Number(p.avg)), marks: D.num(p.n), assessments: D.num(p.assessments) };
        }).sort((a, b) => a.className.localeCompare(b.className) || a.subject.localeCompare(b.subject));
      });

      const trend = await safe("trend", async () => {
        const r = await rows(req, `
          SELECT TOP 10 a.id, a.name, a.term, a.year, MIN(m.createdAt) AS at, AVG(CAST(m.percentage AS FLOAT)) AS avg, COUNT(*) AS n
          ${MY_MARKS.replace("JOIN Marks m ON m.studentId = st.id AND m.subjectId = ts.subject_id", "JOIN Marks m ON m.studentId = st.id AND m.subjectId = ts.subject_id JOIN Assessments a ON a.id = m.assessmentId")}
          GROUP BY a.id, a.name, a.term, a.year ORDER BY MIN(m.createdAt) DESC`, T);
        return r.reverse().map((x) => ({ assessmentId: x.id, name: x.name, term: x.term, year: x.year, at: x.at ? new Date(x.at).toISOString() : null, avg: D.round1(Number(x.avg)), marks: D.num(x.n) }));
      });

      const bands = await safe("bands", async () => {
        const r = await rows(req, `SELECT TOP 5000 m.percentage ${MY_MARKS} AND m.createdAt >= DATEADD(day, -180, GETDATE())`, T);
        return r.length ? D.bandCounts(r.map((x) => x.percentage)) : null;
      });

      const learners = await safe("learners", async () => {
        const r = await rows(req, `
          SELECT st.id, st.name, st.studentClass, AVG(CAST(m.percentage AS FLOAT)) AS avg, COUNT(*) AS n ${MY_MARKS}
          AND m.createdAt >= DATEADD(day, -180, GETDATE())
          GROUP BY st.id, st.name, st.studentClass`, T);
        const list = r.map((x) => ({ id: x.id, name: x.name, className: x.studentClass, avg: D.round1(Number(x.avg)), marks: D.num(x.n) })).filter((x) => x.avg !== null);
        if (!list.length) return null;
        const top = [...list].sort((a, b) => b.avg - a.avg).slice(0, 5);
        const support = list.filter((x) => x.avg < 50).sort((a, b) => a.avg - b.avg).slice(0, 6);
        return { top, support, total: list.length };
      });

      const todo = await safe("todo", async () => {
        const ea = await safe("ea", () => rows(req, `SELECT LOWER(ISNULL(status, 'draft')) AS status, COUNT(*) AS n FROM e_assessments WHERE teacher_id = @t GROUP BY LOWER(ISNULL(status, 'draft'))`, T)) || [];
        const toMark = (await safe("to-mark", () => rows(req, `
          SELECT COUNT(*) AS n FROM e_assessment_submissions s JOIN e_assessments ea ON ea.id = s.e_assessment_id
          WHERE ea.teacher_id = @t AND s.status = 'submitted'`, T)))?.[0];
        const docs = await safe("docs", () => rows(req, `SELECT kind, status, COUNT(*) AS n FROM prof_docs WHERE teacher_id = @t GROUP BY kind, status`, T)) || [];
        const docBy = {};
        for (const d of docs) { docBy[d.kind] = docBy[d.kind] || { draft: 0, submitted: 0, returned: 0, approved: 0 }; docBy[d.kind][d.status] = D.num(d.n); }
        return {
          eAssessments: Object.fromEntries(ea.map((x) => [x.status, D.num(x.n)])),
          toMark: D.num(toMark && toMark.n),
          docs: docBy,
          docsReturned: docs.filter((d) => d.status === "returned").reduce((s, d) => s + D.num(d.n), 0),
        };
      });

      const attendance = await safe("attendance", async () => {
        const mine = new Set((classes || []).map((c) => D.normClass(c.className)));
        if (!mine.size) return null;
        const days = D.lastDays(14, t);
        const sessions = await rows(req, `SELECT id, session_date, classes, closes_at, closed_at FROM att_sessions WHERE session_date >= DATEADD(day, -14, CAST(GETDATE() AS date))`);
        if (!sessions.length) return null;
        const checks = await rows(req, `
          SELECT c.session_id, c.status, st.studentClass FROM att_checkins c
          JOIN att_sessions s ON s.id = c.session_id JOIN Students st ON st.id = c.student_id
          WHERE s.session_date >= DATEADD(day, -14, CAST(GETDATE() AS date))`);
        const sizes = await rows(req, `SELECT UPPER(LTRIM(RTRIM(studentClass))) AS k, COUNT(*) AS n FROM Students WHERE LOWER(ISNULL(status, 'active')) = 'active' GROUP BY UPPER(LTRIM(RTRIM(studentClass)))`);
        const daily = D.groupAttendanceByDay(sessions, checks, new Map(sizes.map((x) => [x.k, D.num(x.n)])), days, { onlyClasses: mine, now: t }).filter((d) => d.sessions);
        if (!daily.length) return null;
        const exp = daily.reduce((s, d) => s + d.expected, 0), got = daily.reduce((s, d) => s + d.present + d.late, 0);
        return { daily, rate: exp ? Math.min(100, D.round1((got / exp) * 100)) : null };
      });

      res.json({ classes: classes || [], trend, bands, learners, todo, attendance, generatedAt: t.toISOString() });
    } catch (err) {
      console.error("DASHBOARD TEACHER ERROR:", err);
      res.status(500).json({ message: "Could not load your dashboard." });
    }
  });

  /* ----------------------------------- ADMIN ----------------------------------- */
  router.get("/admin", async (req, res) => {
    const r0 = role(req);
    if (r0 === "student" || r0 === "teacher" || req.user?.examOnly) return res.status(403).json({ message: "Office accounts only." });
    const can = (page) => D.hasPage(req.user, page);
    const t = now();
    try {
      const sizes = await safe("sizes", () => rows(req, `
        SELECT UPPER(LTRIM(RTRIM(studentClass))) AS k, MAX(LTRIM(RTRIM(studentClass))) AS name, COUNT(*) AS n
        FROM Students WHERE LOWER(ISNULL(status, 'active')) = 'active' GROUP BY UPPER(LTRIM(RTRIM(studentClass)))`)) || [];

      const people = can("Students") || can("Dashboard") ? await safe("people", async () => {
        const g = await rows(req, `SELECT LOWER(LTRIM(RTRIM(ISNULL(gender, '')))) AS g, COUNT(*) AS n FROM Students WHERE LOWER(ISNULL(status, 'active')) = 'active' GROUP BY LOWER(LTRIM(RTRIM(ISNULL(gender, ''))))`);
        const gender = { male: 0, female: 0, other: 0 };
        for (const x of g) { const k = /^(m|male|boy)$/.test(x.g) ? "male" : /^(f|female|girl)$/.test(x.g) ? "female" : "other"; gender[k] += D.num(x.n); }
        const st = (await safe("status", () => rows(req, `SELECT LOWER(ISNULL(status, 'active')) AS s, COUNT(*) AS n FROM Students GROUP BY LOWER(ISNULL(status, 'active'))`))) || [];
        const byClass = sizes.filter((x) => x.k).map((x) => ({ className: x.name, students: D.num(x.n) })).sort((a, b) => a.className.localeCompare(b.className, undefined, { numeric: true }));
        return { gender, byStatus: Object.fromEntries(st.map((x) => [x.s, D.num(x.n)])), byClass, classes: byClass.length };
      }) : null;

      const performance = can("Marks") || can("Reports") ? await safe("performance", async () => {
        const r = await rows(req, `
          SELECT UPPER(LTRIM(RTRIM(st.studentClass))) AS k, MAX(LTRIM(RTRIM(st.studentClass))) AS name, AVG(CAST(m.percentage AS FLOAT)) AS avg, COUNT(*) AS n
          FROM Marks m JOIN Students st ON st.id = m.studentId
          WHERE m.createdAt >= DATEADD(day, -180, GETDATE())
          GROUP BY UPPER(LTRIM(RTRIM(st.studentClass)))`);
        const subj = await safe("subjects", () => rows(req, `
          SELECT TOP 12 s.name AS subject, s.code, AVG(CAST(m.percentage AS FLOAT)) AS avg, COUNT(*) AS n
          FROM Marks m JOIN Subjects s ON s.id = m.subjectId WHERE m.createdAt >= DATEADD(day, -180, GETDATE())
          GROUP BY s.name, s.code ORDER BY COUNT(*) DESC`)) || [];
        const all = await safe("bands", () => rows(req, `SELECT TOP 20000 percentage FROM Marks WHERE createdAt >= DATEADD(day, -180, GETDATE())`)) || [];
        if (!r.length && !all.length) return null;
        return {
          byClass: r.filter((x) => x.k).map((x) => ({ className: x.name, avg: D.round1(Number(x.avg)), marks: D.num(x.n) })).sort((a, b) => a.className.localeCompare(b.className, undefined, { numeric: true })),
          bySubject: (subj.map((x) => ({ subject: x.subject, code: x.code, avg: D.round1(Number(x.avg)), marks: D.num(x.n) }))).sort((a, b) => b.avg - a.avg),
          bands: D.bandCounts(all.map((x) => x.percentage)),
          overall: all.length ? D.round1(all.reduce((s, x) => s + D.num(x.percentage), 0) / all.length) : null,
        };
      }) : null;

      const fees = can("Fees") ? await safe("fees", async () => {
        const tot = (await rows(req, `
          SELECT (SELECT ISNULL(SUM(amount), 0) FROM fee_charges WHERE status = N'active') AS charged,
                 (SELECT ISNULL(SUM(amount), 0) FROM fee_payments WHERE status = N'confirmed') AS paid,
                 (SELECT COUNT(*) FROM fee_payments WHERE status = N'unmatched') AS unmatched`))[0] || {};
        const charged = D.num(tot.charged), paid = D.num(tot.paid);
        const days = D.lastDays(30, t);
        const daily = await rows(req, `
          SELECT CONVERT(char(10), DATEADD(hour, 3, paid_at), 126) AS day, SUM(amount) AS amount FROM fee_payments
          WHERE status = N'confirmed' AND paid_at >= DATEADD(day, -31, GETDATE())
          GROUP BY CONVERT(char(10), DATEADD(hour, 3, paid_at), 126)`);
        const ch = await rows(req, `SELECT LOWER(channel) AS channel, SUM(amount) AS amount FROM fee_payments WHERE status = N'confirmed' AND paid_at >= DATEADD(day, -90, GETDATE()) GROUP BY LOWER(channel)`);
        const series = D.dailySeries(daily, days);
        if (!charged && !paid) return null;
        return {
          charged, paid, balance: Math.round((charged - paid) * 100) / 100, unmatched: D.num(tot.unmatched),
          rate: charged ? Math.min(100, D.round1((paid / charged) * 100)) : null,
          daily: series, last30: Math.round(series.reduce((s, d) => s + d.amount, 0) * 100) / 100,
          byChannel: ch.map((x) => ({ channel: x.channel || "other", amount: D.num(x.amount) })).sort((a, b) => b.amount - a.amount),
        };
      }) : null;

      const attendance = can("AttendanceReport") ? await safe("attendance", async () => {
        const days = D.lastDays(7, t);
        const sessions = await rows(req, `SELECT id, session_date, classes, closes_at, closed_at, opens_at FROM att_sessions WHERE session_date >= DATEADD(day, -7, CAST(GETDATE() AS date))`);
        if (!sessions.length) return null;
        const checks = await rows(req, `
          SELECT c.session_id, c.status, st.studentClass FROM att_checkins c
          JOIN att_sessions s ON s.id = c.session_id JOIN Students st ON st.id = c.student_id
          WHERE s.session_date >= DATEADD(day, -7, CAST(GETDATE() AS date))`);
        const size = new Map(sizes.map((x) => [x.k, D.num(x.n)]));
        const daily = D.groupAttendanceByDay(sessions, checks, size, days, { now: t });
        const today = D.eatDate(t);
        const todaySessions = sessions.filter((s) => (s.session_date instanceof Date ? s.session_date.toISOString().slice(0, 10) : String(s.session_date).slice(0, 10)) === today);
        const todayIds = new Set(todaySessions.map((s) => Number(s.id)));
        const todayChecks = checks.filter((c) => todayIds.has(Number(c.session_id)));
        return {
          daily,
          today: { sessions: todaySessions.length, open: todaySessions.filter((s) => !D.sessionClosed(s, t) && Date.parse(s.opens_at) <= t.getTime()).length,
            present: todayChecks.filter((c) => c.status === "present").length, late: todayChecks.filter((c) => c.status === "late").length },
        };
      }) : null;

      const approvals = await safe("approvals", async () => {
        const out = [];
        const count = async (page, label, link, q) => { if (!can(page)) return; const n = (await safe(label, () => rows(req, q)))?.[0]?.n; if (n !== undefined && n !== null) out.push({ key: label, label, count: D.num(n), link }); };
        await count("Leave-out", "Leave requests", "/leave-out", `SELECT COUNT(*) AS n FROM leave_outs WHERE status = 'pending'`);
        await count("Profile Change Requests", "Profile changes", "/profile-change-requests", `SELECT COUNT(*) AS n FROM student_profile_change_requests WHERE status = 'pending'`);
        await count("Professional Documents", "Documents to review", "/professional-documents", `SELECT COUNT(*) AS n FROM prof_docs WHERE status = 'submitted'`);
        await count("E-Assessments", "Assessments to approve", "/admin-e-assessments", `SELECT COUNT(*) AS n FROM e_assessments WHERE status = 'pending'`);
        await count("E-Assessments", "Scripts awaiting marking", "/admin-e-assessments", `SELECT COUNT(*) AS n FROM e_assessment_submissions WHERE status = 'submitted'`);
        await count("Fees", "Unmatched payments", "/fees", `SELECT COUNT(*) AS n FROM fee_payments WHERE status = N'unmatched'`);
        return out;
      });

      const activity = await safe("activity", async () => {
        const lists = [];
        if (can("Fees")) lists.push((await safe("act-fees", () => rows(req, `SELECT TOP 6 p.amount, p.paid_at AS at, p.channel, s.name FROM fee_payments p LEFT JOIN Students s ON s.id = p.student_id WHERE p.status = N'confirmed' ORDER BY p.paid_at DESC`)) || [])
          .map((x) => ({ kind: "payment", at: x.at, title: `KSh ${D.num(x.amount).toLocaleString("en-KE")} received`, detail: [x.name, x.channel].filter(Boolean).join(" · "), link: "/fees" })));
        if (can("Leave-out")) lists.push((await safe("act-leave", () => rows(req, `SELECT TOP 6 l.status, l.createdAt AS at, l.leave_type, s.name FROM leave_outs l LEFT JOIN Students s ON s.id = l.student_id ORDER BY l.createdAt DESC`)) || [])
          .map((x) => ({ kind: "leave", at: x.at, title: `Leave request (${String(x.leave_type || "").replace(/_/g, " ")})`, detail: `${x.name || "Student"} · ${x.status}`, link: "/leave-out" })));
        if (can("Professional Documents")) lists.push((await safe("act-docs", () => rows(req, `SELECT TOP 6 kind, status, teacher_name, subject, class_name, COALESCE(reviewed_at, submitted_at, updated_at) AS at FROM prof_docs WHERE status <> 'draft' ORDER BY COALESCE(reviewed_at, submitted_at, updated_at) DESC`)) || [])
          .map((x) => ({ kind: "document", at: x.at, title: `${{ scheme: "Scheme of work", lesson_plan: "Lesson plan", record: "Record of work" }[x.kind] || "Document"} ${x.status}`, detail: `${x.teacher_name || ""} · ${x.subject || ""} ${x.class_name || ""}`.trim(), link: "/professional-documents" })));
        if (can("Profile Change Requests")) lists.push((await safe("act-profile", () => rows(req, `SELECT TOP 4 r.status, r.requested_at AS at, s.name FROM student_profile_change_requests r LEFT JOIN Students s ON s.id = r.student_id ORDER BY r.requested_at DESC`)) || [])
          .map((x) => ({ kind: "profile", at: x.at, title: "Profile change request", detail: `${x.name || "Student"} · ${x.status}`, link: "/profile-change-requests" })));
        return D.mergeActivity(lists, 14);
      });

      const exams = can("E-Assessments") ? await safe("exams", async () => {
        const r = (await rows(req, `
          SELECT (SELECT COUNT(*) FROM e_assessments WHERE LOWER(ISNULL(active_status, '')) = 'active') AS live,
                 (SELECT COUNT(*) FROM e_assessment_submissions WHERE submitted_at >= DATEADD(day, -7, GETDATE())) AS week,
                 (SELECT COUNT(*) FROM e_assessment_submissions WHERE status = 'submitted') AS toMark`))[0] || {};
        return { live: D.num(r.live), submissionsThisWeek: D.num(r.week), toMark: D.num(r.toMark) };
      }) : null;

      /* update 69: the home page's "Recent payments" table — every status (Paid / Unmatched / Reversed) plus
         M-Pesa prompts of the last 3 days that are still pending or failed. Fees page only. */
      const payments = can("Fees") ? await safe("payments", async () => {
        const paid = (await safe("pay-list", () => rows(req, `SELECT TOP 10 p.id, p.amount, p.paid_at AS at, p.channel, p.status, p.provider_ref AS ref, COALESCE(s.name, p.payer_name) AS name
          FROM fee_payments p LEFT JOIN Students s ON s.id = p.student_id ORDER BY p.paid_at DESC`)) || [])
          .map((x) => ({ id: `p${x.id}`, at: x.at, amount: D.num(x.amount), channel: String(x.channel || "").toLowerCase(), name: x.name || "",
            ref: x.ref || "", status: { confirmed: "paid", unmatched: "unmatched", reversed: "reversed" }[String(x.status || "").toLowerCase()] || String(x.status || "").toLowerCase() }));
        const asked = (await safe("pay-intents", () => rows(req, `SELECT TOP 6 i.id, i.amount, i.created_at AS at, i.channel, i.status, s.name FROM fee_payment_intents i
          LEFT JOIN Students s ON s.id = i.student_id WHERE i.status IN (N'pending', N'failed') AND i.created_at >= DATEADD(day, -3, SYSUTCDATETIME()) ORDER BY i.created_at DESC`)) || [])
          .map((x) => ({ id: `i${x.id}`, at: x.at, amount: D.num(x.amount), channel: String(x.channel || "mpesa").toLowerCase(), name: x.name || "", ref: "",
            status: String(x.status || "").toLowerCase() === "failed" ? "failed" : "pending" }));
        return D.mergeActivity([paid, asked], 12);
      }) : null;

      res.json({ people, performance, fees, attendance, approvals: approvals || [], activity: activity || [], exams, payments, generatedAt: t.toISOString() });
    } catch (err) {
      console.error("DASHBOARD ADMIN ERROR:", err);
      res.status(500).json({ message: "Could not load the dashboard." });
    }
  });

  return router;
}

module.exports = createDashboardsRouter;
