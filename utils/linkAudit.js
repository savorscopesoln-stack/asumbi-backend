const sql = require("mssql");
const crypto = require("crypto");

/* =========================================================================
   LINK & LOGIN AUDIT (Finance desk)
   One append-only trail for "who clicked the Doravo link, and who went on
   to log in": page views + link clicks from the public site, and every
   sign-in outcome (success / failed / denied / MFA step) from
   routes/auth.js. Read only by Doravo Finance (routes/finance.js,
   GET /finance/link-audit).

   Stored in the Finance HOME tenant's database (utils/financeAccount.js
   homeTenant) so the numbers are platform-wide, not per-school. The
   table is created in every tenant by ensureSchema, and lazily here too
   (first write or read), so a fresh deployment works without a migration.

   Privacy/safety rules baked in here:
   - paths are generalised (numbers/opaque codes -> :id / :token) so a
     shared-link secret (/r/<token>, /t/<token>, guardian links) can never
     be stored;
   - the referrer is kept as a host only (no path/query);
   - visitor/session ids must look like ids, anything else is hashed;
   - a client may only send page.view / link.click — login events are
     written by the server itself, so the stats cannot be spoofed;
   - writes never throw: an audit hiccup must never block a click or a login.
========================================================================= */

const CLIENT_EVENTS = new Set(["page.view", "link.click"]);
const SERVER_EVENTS = new Set(["login.success", "login.failed", "login.denied", "login.mfa_challenged"]);
const ALL_EVENTS = new Set([...CLIENT_EVENTS, ...SERVER_EVENTS]);

const clean = (v, max = 200) => String(v == null ? "" : v).trim().slice(0, max);
const cleanId = (v) => {
  const s = clean(v, 80);
  if (!s) return null;
  if (/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,79}$/.test(s)) return s;
  return crypto.createHash("sha256").update(s).digest("hex").slice(0, 40);
};

/* "/live/room/40" -> "/live/room/:id"; "/r/AbC123longtoken" -> "/r/:token".
   Ordinary words (subjects, steps, codes like a class id) stay readable. */
function generalisePath(raw) {
  let p = clean(raw, 600).split(/[?#]/)[0];
  if (!p) return "/";
  try { p = decodeURIComponent(p); } catch { /* keep as typed */ }
  if (!p.startsWith("/")) p = "/" + p;
  const parts = p.split("/").filter(Boolean).map((seg) => {
    if (/^\d+$/.test(seg)) return ":id";
    if (seg.length > 18) return ":token";
    if (/[@]/.test(seg) || /^[A-Fa-f0-9-]{24,}$/.test(seg)) return ":token";
    return seg;
  });
  return ("/" + parts.join("/")).slice(0, 300);
}

function referrerHost(raw) {
  const s = clean(raw, 500);
  if (!s) return null;
  try { return new URL(s).host.slice(0, 200) || null; } catch { return null; }
}

function deviceOf(ua = "", platform = "") {
  const s = `${ua} ${platform}`.toLowerCase();
  if (/whatsapp/.test(s)) return "WhatsApp in-app";
  if (/fban|fbav|fb_iab|instagram|tiktok|musical_ly|; wv\)/.test(s)) return "In-app browser";
  if (/iphone|ipad|ipod/.test(s)) return /ipad/.test(s) ? "iPad" : "iPhone";
  if (/android/.test(s)) return "Android phone";
  if (/windows/.test(s)) return "Windows";
  if (/macintosh|mac os/.test(s) && !/iphone|ipad/.test(s)) return "Mac";
  if (/linux/.test(s)) return "Linux";
  if (/mobile/.test(s)) return "Mobile";
  return s.trim() ? "Computer" : "Unknown";
}
function browserOf(ua = "") {
  const s = String(ua || "");
  if (/Edg\//i.test(s)) return "Edge";
  if (/OPR\/|Opera/i.test(s)) return "Opera";
  if (/CriOS|Chrome\//i.test(s)) return "Chrome";
  if (/Firefox\//i.test(s)) return "Firefox";
  if (/Safari\//i.test(s) && !/Chrome\//i.test(s)) return "Safari";
  if (/WhatsApp/i.test(s)) return "WhatsApp";
  return s ? "Other" : "Unknown";
}

/* Attribution: explicit UTM/ref params win; otherwise the referrer host; else "direct". */
function sourceLabel(e = {}) {
  return clean(e.utmSource || e.utm_source, 80)
    || clean(e.refCode || e.ref_code || e.ref, 80)
    || clean(e.source, 80)
    || referrerHost(e.referrer) || "direct";
}

const SCHEMA_SQL = `
  IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='doravo_link_audit' AND xtype='U')
  CREATE TABLE doravo_link_audit (
    id INT IDENTITY(1,1) PRIMARY KEY,
    event_type NVARCHAR(30) NOT NULL,
    visitor_id NVARCHAR(90) NULL,
    session_id NVARCHAR(90) NULL,
    path NVARCHAR(300) NULL,
    referrer_host NVARCHAR(200) NULL,
    utm_source NVARCHAR(80) NULL,
    utm_medium NVARCHAR(80) NULL,
    utm_campaign NVARCHAR(120) NULL,
    ref_code NVARCHAR(80) NULL,
    actor_key NVARCHAR(120) NULL,
    username NVARCHAR(120) NULL,
    actor_name NVARCHAR(160) NULL,
    role NVARCHAR(40) NULL,
    source_table NVARCHAR(40) NULL,
    tenant_key NVARCHAR(80) NULL,
    ip_address NVARCHAR(64) NULL,
    device NVARCHAR(40) NULL,
    browser NVARCHAR(40) NULL,
    detail NVARCHAR(MAX) NULL,
    created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
  );
  IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id=OBJECT_ID(N'doravo_link_audit') AND name=N'IX_doravo_link_audit_created')
    CREATE INDEX IX_doravo_link_audit_created ON doravo_link_audit(created_at DESC);
  IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id=OBJECT_ID(N'doravo_link_audit') AND name=N'IX_doravo_link_audit_event_created')
    CREATE INDEX IX_doravo_link_audit_event_created ON doravo_link_audit(event_type, created_at DESC);
  IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id=OBJECT_ID(N'doravo_link_audit') AND name=N'IX_doravo_link_audit_visitor')
    CREATE INDEX IX_doravo_link_audit_visitor ON doravo_link_audit(visitor_id);
`;

const ensured = new WeakSet();
async function ensureLinkAuditSchema(pool) {
  if (!pool || ensured.has(pool)) return;
  await pool.request().query(SCHEMA_SQL);
  ensured.add(pool);
}

/* Normalise one event into the stored shape. `server` events come from the
   auth routes; client events are restricted to page.view / link.click. */
function normaliseEvent(input = {}, req = {}, { server = false } = {}) {
  const body = input || {};
  const attr = body.attribution || {};
  const eventType = clean(body.eventType || body.event_type || body.type, 30);
  const allowed = server ? ALL_EVENTS : CLIENT_EVENTS;
  if (!allowed.has(eventType)) return null;
  const headers = (req && req.headers) || {};
  const ua = clean(body.userAgent || headers["user-agent"] || "", 300);
  const detail = {
    ...(body.detail && typeof body.detail === "object" ? body.detail : {}),
  };
  if (body.linkText || body.label) detail.linkText = clean(body.linkText || body.label, 80);
  if (body.targetPath) detail.targetPath = generalisePath(body.targetPath);
  if (body.targetHost) detail.targetHost = clean(body.targetHost, 200);
  const ev = {
    eventType,
    visitorId: cleanId(body.visitorId || body.visitor_id || headers["x-dv-visitor-id"]),
    sessionId: cleanId(body.sessionId || body.session_id || body.linkSessionId),
    path: generalisePath(body.path || (req && req.path) || "/"),
    referrerHost: referrerHost(body.referrer || body.referrerHost || attr.referrer || headers.referer || headers.referrer),
    utmSource: clean(body.utmSource || body.utm_source || attr.utmSource || attr.utm_source, 80) || null,
    utmMedium: clean(body.utmMedium || body.utm_medium || attr.utmMedium || attr.utm_medium, 80) || null,
    utmCampaign: clean(body.utmCampaign || body.utm_campaign || attr.utmCampaign || attr.utm_campaign, 120) || null,
    refCode: clean(body.refCode || body.ref_code || body.ref || attr.refCode || attr.ref, 80) || null,
    actorKey: clean(body.actorKey, 120) || null,
    username: clean(body.username, 120) || null,
    actorName: clean(body.name || body.actorName, 160) || null,
    role: clean(body.role, 40) || null,
    sourceTable: clean(body.source || body.sourceTable, 40) || null,
    tenantKey: clean(body.tenant || body.tenantKey, 80) || null,
    ip: clean(body.ip || (req && (req.clientIp || req.ip)) || "", 64) || null,
    device: deviceOf(ua, body.platform || ""),
    browser: browserOf(ua),
    detail: Object.keys(detail).length ? detail : null,
  };
  return ev;
}

async function recordLinkAudit(pool, input, req = {}, opts = {}) {
  try {
    const ev = normaliseEvent(input, req, opts);
    if (!ev || !pool) return null;
    await ensureLinkAuditSchema(pool);
    await pool.request()
      .input("eventType", sql.NVarChar, ev.eventType)
      .input("visitorId", sql.NVarChar, ev.visitorId)
      .input("sessionId", sql.NVarChar, ev.sessionId)
      .input("path", sql.NVarChar, ev.path)
      .input("referrerHost", sql.NVarChar, ev.referrerHost)
      .input("utmSource", sql.NVarChar, ev.utmSource)
      .input("utmMedium", sql.NVarChar, ev.utmMedium)
      .input("utmCampaign", sql.NVarChar, ev.utmCampaign)
      .input("refCode", sql.NVarChar, ev.refCode)
      .input("actorKey", sql.NVarChar, ev.actorKey)
      .input("username", sql.NVarChar, ev.username)
      .input("actorName", sql.NVarChar, ev.actorName)
      .input("role", sql.NVarChar, ev.role)
      .input("sourceTable", sql.NVarChar, ev.sourceTable)
      .input("tenantKey", sql.NVarChar, ev.tenantKey)
      .input("ip", sql.NVarChar, ev.ip)
      .input("device", sql.NVarChar, ev.device)
      .input("browser", sql.NVarChar, ev.browser)
      .input("detail", sql.NVarChar, ev.detail ? JSON.stringify(ev.detail).slice(0, 4000) : null)
      .query(`
        INSERT INTO doravo_link_audit
          (event_type, visitor_id, session_id, path, referrer_host, utm_source, utm_medium, utm_campaign,
           ref_code, actor_key, username, actor_name, role, source_table, tenant_key, ip_address, device, browser, detail)
        VALUES
          (@eventType, @visitorId, @sessionId, @path, @referrerHost, @utmSource, @utmMedium, @utmCampaign,
           @refCode, @actorKey, @username, @actorName, @role, @sourceTable, @tenantKey, @ip, @device, @browser, @detail)
      `);
    return ev;
  } catch (e) {
    console.error("[link-audit] write failed:", e.message);
    return null;
  }
}

/* The Finance home pool — where the platform-wide trail lives. */
async function homePool() {
  const { getPool, listTenantKeys } = require("../config/db");
  const FA = require("./financeAccount");
  return getPool(FA.homeTenant(listTenantKeys()));
}
async function recordLinkAuditHome(input, req = {}, opts = {}) {
  try {
    const pool = await homePool();
    return recordLinkAudit(pool, input, req, opts);
  } catch (e) {
    console.error("[link-audit] home pool failed:", e.message);
    return null;
  }
}

module.exports = {
  CLIENT_EVENTS, SERVER_EVENTS, ALL_EVENTS, SCHEMA_SQL,
  cleanId, generalisePath, referrerHost, deviceOf, browserOf, sourceLabel,
  ensureLinkAuditSchema, normaliseEvent, recordLinkAudit, recordLinkAuditHome, homePool,
};
