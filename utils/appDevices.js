/* =========================================================================
   App devices (update 31, apps 1.4.0): phone and computer notifications.

   The Android and Windows apps show a school's notifications in the phone's
   notification centre (and the Windows notification area) with an unread
   counter on the app icon, also when the app is closed. They do not keep the
   person's sign-in token for that: after sign-in the site asks for a DEVICE
   TOKEN (POST /api/app-devices) and hands it to the app. The device token can
   do exactly one thing: read the unread count and the newest unread titles of
   the person who registered it (GET /api/app-devices/feed). It cannot open any
   page or change anything. Signing out revokes it (DELETE /api/app-devices).

   Storage: only the SHA-256 of the secret is kept (AppDevices.tokenHash), the
   same rule as the calendar feed (utils/lmsCalendarFeed.js). The token the app
   holds is "<school key>.<48 hex>", so the public feed knows which school's
   database to open without a sign-in. A device token lives 90 days; the site
   registers again every 30 days while the person keeps using the app.
========================================================================= */
const crypto = require("crypto");
const sql = require("mssql");

const PLATFORMS = { android: 900, windows: 120 };   // how often each app asks (seconds)
const MAX_DEVICES = 10;                               // per person; older ones are revoked
const LIFETIME_DAYS = 90;
const ITEMS = 5;                                       // newest unread items per answer
const TOKEN_RE = /^([A-Za-z0-9_-]{1,40})\.([a-f0-9]{48})$/;

const hashOf = (secret) => crypto.createHash("sha256").update(String(secret)).digest("hex");
const clip = (s, n) => { const t = String(s == null ? "" : s).replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

function parseDeviceToken(token) {
  const m = TOKEN_RE.exec(String(token || "").trim());
  return m ? { tenant: m[1], secret: m[2] } : null;
}

/* Creates the table the first time (additive; never touches other tables). */
const ensured = new WeakSet();
async function ensureAppDevicesSchema(pool) {
  if (!pool || ensured.has(pool)) return;
  await pool.request().query(`
    IF OBJECT_ID('AppDevices', 'U') IS NULL
    BEGIN
      CREATE TABLE AppDevices (
        id INT IDENTITY(1,1) PRIMARY KEY,
        tokenHash CHAR(64) NOT NULL,
        userId INT NOT NULL,
        userSource NVARCHAR(30) NOT NULL,
        role NVARCHAR(30) NULL,
        platform NVARCHAR(16) NOT NULL,
        label NVARCHAR(80) NULL,
        createdAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
        lastSeenAt DATETIME2 NULL,
        revokedAt DATETIME2 NULL
      );
      CREATE UNIQUE INDEX UX_AppDevices_tokenHash ON AppDevices(tokenHash);
      CREATE INDEX IX_AppDevices_user ON AppDevices(userId, userSource, revokedAt);
    END`);
  ensured.add(pool);
}

/* POST /api/app-devices: the signed-in person registers this app. `previous` (the token the app held
   before, if any) is revoked when it belongs to the same person. */
async function registerDevice(pool, user, tenant, { platform, label, previous } = {}) {
  if (!user) return { ok: false, status: 401, message: "Sign in first." };
  // Update 41 fix: platform accounts (Doravo Finance: id null, source "Env") have no school user to send
  // notifications to. Refuse with 403, NOT 401: the website signs out on any 401, which logged Finance out
  // of the Android / Windows apps straight after signing in.
  if (!user.id || !user.source) return { ok: false, status: 403, code: "APP_NOTIFY_NOT_AVAILABLE", message: "App notifications are for school accounts." };
  if (user.examOnly) return { ok: false, status: 403, message: "Not available during an exam session." };
  const p = String(platform || "").toLowerCase();
  if (!PLATFORMS[p]) return { ok: false, status: 400, message: "Unknown app." };
  const school = String(tenant || "default");
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(school)) return { ok: false, status: 400, message: "Unknown school." };
  await ensureAppDevicesSchema(pool);

  const secret = crypto.randomBytes(24).toString("hex");
  await pool.request()
    .input("h", sql.Char(64), hashOf(secret)).input("u", sql.Int, user.id).input("s", sql.NVarChar(30), String(user.source))
    .input("r", sql.NVarChar(30), String(user.role || "")).input("p", sql.NVarChar(16), p).input("l", sql.NVarChar(80), clip(label, 80) || null)
    .query(`INSERT INTO AppDevices (tokenHash, userId, userSource, role, platform, label) VALUES (@h, @u, @s, @r, @p, @l)`);

  const prev = parseDeviceToken(previous);
  if (prev && prev.tenant === school) {
    await pool.request().input("h", sql.Char(64), hashOf(prev.secret)).input("u", sql.Int, user.id).input("s", sql.NVarChar(30), String(user.source))
      .query(`UPDATE AppDevices SET revokedAt = SYSUTCDATETIME() WHERE tokenHash = @h AND userId = @u AND userSource = @s AND revokedAt IS NULL`);
  }
  // Keep the newest MAX_DEVICES live devices of this person.
  await pool.request().input("u", sql.Int, user.id).input("s", sql.NVarChar(30), String(user.source)).input("n", sql.Int, MAX_DEVICES)
    .query(`UPDATE AppDevices SET revokedAt = SYSUTCDATETIME()
            WHERE userId = @u AND userSource = @s AND revokedAt IS NULL
              AND id NOT IN (SELECT TOP (@n) id FROM AppDevices WHERE userId = @u AND userSource = @s AND revokedAt IS NULL ORDER BY id DESC)`);

  return { ok: true, token: `${school}.${secret}`, pollSeconds: PLATFORMS[p], expiresInDays: LIFETIME_DAYS };
}

/* GET /api/app-devices/feed: { unread, latestId, items[] }. `after` = the newest notification id the app has
   already seen. On the first ask (no `after`) nothing old is returned, so a new phone is not flooded. */
async function deviceFeed(pool, secret, after, now = new Date()) {
  if (!/^[a-f0-9]{48}$/.test(String(secret || ""))) return { ok: false };
  await ensureAppDevicesSchema(pool);
  const dev = (await pool.request().input("h", sql.Char(64), hashOf(secret)).input("d", sql.Int, LIFETIME_DAYS)
    .query(`SELECT TOP 1 id, userId, userSource, lastSeenAt FROM AppDevices
            WHERE tokenHash = @h AND revokedAt IS NULL AND createdAt > DATEADD(day, -@d, SYSUTCDATETIME())`)).recordset?.[0];
  if (!dev) return { ok: false };

  const sum = (await pool.request().input("u", sql.Int, dev.userId).input("s", sql.NVarChar(30), dev.userSource)
    .query(`SELECT SUM(CASE WHEN isRead = 0 THEN 1 ELSE 0 END) AS unread, MAX(id) AS latestId
            FROM Notifications WHERE recipientId = @u AND recipientSource = @s`)).recordset?.[0] || {};
  const unread = Number(sum.unread) || 0;
  const latestId = Number(sum.latestId) || 0;

  let items = [];
  const a = Number.parseInt(after, 10);
  if (Number.isFinite(a) && a >= 0 && latestId > a && unread > 0) {
    const rows = (await pool.request().input("u", sql.Int, dev.userId).input("s", sql.NVarChar(30), dev.userSource).input("a", sql.Int, a).input("n", sql.Int, ITEMS)
      .query(`SELECT TOP (@n) id, title, message, type, createdAt FROM Notifications
              WHERE recipientId = @u AND recipientSource = @s AND isRead = 0 AND archivedAt IS NULL AND id > @a
              ORDER BY id DESC`)).recordset || [];
    items = rows.map((r) => ({ id: Number(r.id), title: clip(r.title || "Notification", 80), message: clip(r.message, 240), type: clip(r.type, 30) || "general", createdAt: r.createdAt }));
  }

  const seen = dev.lastSeenAt ? new Date(dev.lastSeenAt).getTime() : 0;
  if (!seen || now.getTime() - seen > 3600000) {
    try { await pool.request().input("i", sql.Int, dev.id).query(`UPDATE AppDevices SET lastSeenAt = SYSUTCDATETIME() WHERE id = @i`); } catch { /* never breaks the feed */ }
  }
  return { ok: true, unread, latestId, items };
}

/* DELETE /api/app-devices: the app signs out. Always "done", whether or not the token was live. */
async function revokeDevice(pool, secret) {
  if (!/^[a-f0-9]{48}$/.test(String(secret || ""))) return { ok: true, revoked: false };
  await ensureAppDevicesSchema(pool);
  const r = await pool.request().input("h", sql.Char(64), hashOf(secret))
    .query(`UPDATE AppDevices SET revokedAt = SYSUTCDATETIME() WHERE tokenHash = @h AND revokedAt IS NULL`);
  return { ok: true, revoked: !!(r && r.rowsAffected && r.rowsAffected[0]) };
}

module.exports = { PLATFORMS, MAX_DEVICES, LIFETIME_DAYS, ITEMS, hashOf, parseDeviceToken, ensureAppDevicesSchema, registerDevice, deviceFeed, revokeDevice };
