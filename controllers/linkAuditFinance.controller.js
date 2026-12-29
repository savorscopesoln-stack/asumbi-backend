const sql = require("mssql");
const LA = require("../utils/linkAudit");

/* =========================================================================
   FINANCE DESK — LINK CLICKS & LOGINS (GET /finance/link-audit)
   Platform-wide funnel from the doravo_link_audit trail:
   link opens (page.view) -> unique visitors -> successful logins,
   plus the full audit rows. Finance-only (the router already applies
   protect + financeOnly). Data lives in the Finance home tenant DB;
   `req.linkAuditPool` may inject a pool in tests.
========================================================================= */

const num = (v) => Number(v || 0);
const clampDays = (v) => Math.min(365, Math.max(1, parseInt(v, 10) || 30));
const clampLimit = (v) => Math.min(1000, Math.max(1, parseInt(v, 10) || 200));

async function resolvePool(req) {
  if (req.linkAuditPool) return req.linkAuditPool;
  return LA.homePool();
}

const SINCE = `created_at >= DATEADD(day, -(@days - 1), CAST(GETDATE() AS DATE))`;

async function getLinkAudit(req, res) {
  try {
    const days = clampDays(req.query.days);
    const limit = clampLimit(req.query.limit);
    const eventFilter = LA.ALL_EVENTS.has(String(req.query.event || "")) ? String(req.query.event) : null;
    const q = String(req.query.q || "").trim().slice(0, 120);
    const pool = await resolvePool(req);
    await LA.ensureLinkAuditSchema(pool);

    const summaryP = pool.request().input("days", sql.Int, days).query(`
      SELECT
        COUNT(*) AS totalEvents,
        SUM(CASE WHEN event_type = 'page.view' THEN 1 ELSE 0 END) AS pageViews,
        SUM(CASE WHEN event_type = 'link.click' THEN 1 ELSE 0 END) AS linkClicks,
        SUM(CASE WHEN event_type = 'login.success' THEN 1 ELSE 0 END) AS successfulLogins,
        SUM(CASE WHEN event_type = 'login.failed' THEN 1 ELSE 0 END) AS failedLogins,
        SUM(CASE WHEN event_type = 'login.denied' THEN 1 ELSE 0 END) AS deniedLogins,
        SUM(CASE WHEN event_type = 'login.mfa_challenged' THEN 1 ELSE 0 END) AS mfaChallenged,
        COUNT(DISTINCT CASE WHEN event_type IN ('page.view','link.click') THEN visitor_id END) AS uniqueVisitors,
        COUNT(DISTINCT CASE WHEN event_type = 'login.success' THEN actor_key END) AS uniqueUsers,
        COUNT(DISTINCT CASE WHEN event_type = 'login.success' AND visitor_id IS NOT NULL THEN visitor_id END) AS loginVisitors
      FROM doravo_link_audit WHERE ${SINCE}
    `);

    const dailyP = pool.request().input("days", sql.Int, days).query(`
      SELECT CAST(created_at AS DATE) AS day,
        SUM(CASE WHEN event_type = 'page.view' THEN 1 ELSE 0 END) AS opens,
        SUM(CASE WHEN event_type = 'link.click' THEN 1 ELSE 0 END) AS clicks,
        SUM(CASE WHEN event_type = 'login.success' THEN 1 ELSE 0 END) AS logins,
        SUM(CASE WHEN event_type = 'login.failed' THEN 1 ELSE 0 END) AS failed,
        COUNT(DISTINCT CASE WHEN event_type IN ('page.view','link.click') THEN visitor_id END) AS visitors
      FROM doravo_link_audit WHERE ${SINCE}
      GROUP BY CAST(created_at AS DATE)
      ORDER BY day ASC
    `);

    const bySourceP = pool.request().input("days", sql.Int, days).query(`
      SELECT COALESCE(NULLIF(utm_source,''), NULLIF(ref_code,''), NULLIF(referrer_host,''), 'direct') AS source,
        SUM(CASE WHEN event_type = 'page.view' THEN 1 ELSE 0 END) AS opens,
        SUM(CASE WHEN event_type = 'link.click' THEN 1 ELSE 0 END) AS clicks,
        SUM(CASE WHEN event_type = 'login.success' THEN 1 ELSE 0 END) AS logins,
        COUNT(DISTINCT CASE WHEN event_type IN ('page.view','link.click') THEN visitor_id END) AS visitors
      FROM doravo_link_audit WHERE ${SINCE}
      GROUP BY COALESCE(NULLIF(utm_source,''), NULLIF(ref_code,''), NULLIF(referrer_host,''), 'direct')
      ORDER BY opens DESC, clicks DESC
    `);

    const byPageP = pool.request().input("days", sql.Int, days).query(`
      SELECT TOP 25 path,
        SUM(CASE WHEN event_type = 'page.view' THEN 1 ELSE 0 END) AS opens,
        SUM(CASE WHEN event_type = 'link.click' THEN 1 ELSE 0 END) AS clicks
      FROM doravo_link_audit
      WHERE ${SINCE} AND event_type IN ('page.view','link.click') AND path IS NOT NULL
      GROUP BY path
      ORDER BY opens DESC, clicks DESC
    `);

    const byRoleP = pool.request().input("days", sql.Int, days).query(`
      SELECT COALESCE(NULLIF(role,''), 'unknown') AS role,
        SUM(CASE WHEN event_type = 'login.success' THEN 1 ELSE 0 END) AS logins,
        SUM(CASE WHEN event_type = 'login.failed' THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN event_type = 'login.denied' THEN 1 ELSE 0 END) AS denied
      FROM doravo_link_audit
      WHERE ${SINCE} AND event_type LIKE 'login.%'
      GROUP BY COALESCE(NULLIF(role,''), 'unknown')
      ORDER BY logins DESC, failed DESC
    `);

    const recentReq = pool.request().input("days", sql.Int, days).input("limit", sql.Int, limit);
    let recentSql = `SELECT TOP (@limit) id, event_type, visitor_id, session_id, path, referrer_host, utm_source, utm_medium,\n      utm_campaign, ref_code, actor_key, username, actor_name, role, source_table, tenant_key, ip_address, device, browser, detail, created_at\n      FROM doravo_link_audit WHERE ${SINCE}`;
    if (eventFilter) { recentReq.input("event", sql.NVarChar, eventFilter); recentSql += ` AND event_type = @event`; }
    if (q) {
      recentReq.input("q", sql.NVarChar, q);
      recentSql += ` AND (username LIKE '%' + @q + '%' OR actor_name LIKE '%' + @q + '%' OR actor_key LIKE '%' + @q + '%' OR visitor_id LIKE '%' + @q + '%' OR path LIKE '%' + @q + '%' OR tenant_key LIKE '%' + @q + '%' OR utm_source LIKE '%' + @q + '%')`;
    }
    recentSql += ` ORDER BY id DESC`;
    const recentP = recentReq.query(recentSql);

    const [summaryR, dailyR, bySourceR, byPageR, byRoleR, recentR] = await Promise.all([summaryP, dailyP, bySourceP, byPageP, byRoleP, recentP]);
    const s = summaryR.recordset[0] || {};
    const uniqueVisitors = num(s.uniqueVisitors);
    const loginVisitors = num(s.loginVisitors);

    // fill every day in the window so the table/chart has no gaps
    const dayMap = new Map((dailyR.recordset || []).map((d) => [String(d.day).slice(0, 10), d]));
    const daily = [];
    const start = new Date(); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - (days - 1));
    for (let i = 0; i < days; i += 1) {
      const d = new Date(start); d.setDate(start.getDate() + i);
      const key = d.toISOString().slice(0, 10);
      const row = dayMap.get(key) || {};
      daily.push({
        day: key,
        opens: num(row.opens), clicks: num(row.clicks), logins: num(row.logins),
        failed: num(row.failed), visitors: num(row.visitors),
      });
    }

    return res.json({
      success: true,
      days,
      summary: {
        totalEvents: num(s.totalEvents),
        linkOpens: num(s.pageViews),
        linkClicks: num(s.linkClicks),
        successfulLogins: num(s.successfulLogins),
        failedLogins: num(s.failedLogins),
        deniedLogins: num(s.deniedLogins),
        mfaChallenged: num(s.mfaChallenged),
        uniqueVisitors,
        uniqueUsers: num(s.uniqueUsers),
        loginVisitors,
        conversionPct: uniqueVisitors ? Math.round((loginVisitors / uniqueVisitors) * 1000) / 10 : 0,
      },
      daily,
      bySource: (bySourceR.recordset || []).map((r) => ({ source: r.source, opens: num(r.opens), clicks: num(r.clicks), logins: num(r.logins), visitors: num(r.visitors) })),
      byPage: (byPageR.recordset || []).map((r) => ({ path: r.path, opens: num(r.opens), clicks: num(r.clicks) })),
      byRole: (byRoleR.recordset || []).map((r) => ({ role: r.role, logins: num(r.logins), failed: num(r.failed), denied: num(r.denied) })),
      recent: (recentR.recordset || []).map((r) => ({
        ...r,
        detail: (() => { try { return r.detail ? JSON.parse(r.detail) : null; } catch { return null; } })(),
      })),
    });
  } catch (err) {
    console.error("[link-audit] finance read failed:", err.message);
    return res.status(500).json({ success: false, message: "Could not load the link audit" });
  }
}

module.exports = { getLinkAudit, clampDays, clampLimit };
