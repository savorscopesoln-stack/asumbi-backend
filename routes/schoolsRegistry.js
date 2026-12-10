/* Update 52 — Doravo Finance › Schools: the central school list and the login directory.
   GET  /api/schools-registry/desk                    every school (Render's + the list), pools, login directory
   POST /api/schools-registry/desk/test               try a database before saving (nothing is saved)
   PUT  /api/schools-registry/desk/:key               add a school / change its database settings
   POST /api/schools-registry/desk/:key/status        { status: "active" | "suspended" }
   POST /api/schools-registry/desk/directory/rebuild  { key? } re-read usernames (one school, or all slowly)
   update 53: /desk/:key/mock and /desk/:key/mini… (mock school + mini schools, see below)
   Finance accounts only. Passwords are never sent back. */
const express = require("express");
const C = require("../utils/tenancy/catalog");
const SECRET = require("../utils/tenancy/secret");

const clip = (v, n) => String(v == null ? "" : v).trim().slice(0, n);
const SERVER_RE = /^[A-Za-z0-9.\-_\\]{3,200}$/;
const DB_RE = /^[A-Za-z0-9_\-]{1,128}$/;

function createSchoolsRegistryRouter(deps = {}) {
  const protect = deps.protect || require("../middleware/authMiddleware").protect;
  const financeOnly = deps.financeOnly || require("../middleware/financeAuth").financeOnly;
  const db = () => deps.db || require("../config/db");
  const reg = () => deps.registry || require("../utils/tenancy/registry").registry();
  const env = deps.env || process.env;
  const tryConnect = deps.tryConnect || (async (cfg) => {
    const sql = require("mssql");
    const pool = new sql.ConnectionPool({ ...cfg, pool: { max: 1, min: 0 }, connectionTimeout: 15000, requestTimeout: 15000 });
    try {
      await pool.connect();
      const r = await pool.request().query("SELECT DB_NAME() AS db, CASE WHEN OBJECT_ID(N'Users', N'U') IS NULL THEN 0 ELSE 1 END AS hasUsers");
      return r.recordset[0];
    } finally { pool.close().catch(() => {}); }
  });

  const router = express.Router();
  const json = express.json({ limit: "32kb" });
  router.use("/desk", protect, financeOnly);
  const wrap = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (e) {
      console.error("[schools]", req.method, req.originalUrl, e && e.message);
      if (!res.headersSent) res.status(500).json({ message: "Something went wrong. Try again." });
    }
  };

  /* body -> row fields (validated). existing: the saved row, to keep its password when none is typed */
  function readBody(b, key, existing, forTest = false) {
    const t = {
      key,
      name: clip(b.name, 160),
      server: clip(b.server, 200),
      port: parseInt(b.port, 10) || 1433,
      database: clip(b.database, 128),
      dbUser: clip(b.dbUser, 128) || null,
      encrypt: b.encrypt !== false,
      trustCert: !!b.trustCert,
      status: C.STATUSES.includes(b.status) ? b.status : (existing ? existing.status : "active"),
      plan: clip(b.plan, 40) || null,
      notes: clip(b.notes, 400) || null,
      passwordEnc: existing ? existing.passwordEnc : null,
    };
    if (!t.name) return { error: "Type the school's name." };
    if (!SERVER_RE.test(t.server)) return { error: "Type the database server, for example doravo-sql.database.windows.net." };
    if (!DB_RE.test(t.database)) return { error: "Type the database name (letters, numbers, - and _ only)." };
    if (t.port < 1 || t.port > 65535) return { error: "The port must be between 1 and 65535." };
    if (b.clearPassword) t.passwordEnc = null;
    if (b.password && forTest) {
      t.plainPassword = String(b.password).slice(0, 256); // only for the test connection, never saved
    } else if (b.password) {
      if (!SECRET.canEncrypt(env.TENANT_SECRET_KEY)) return { error: "To keep a password for this school, set TENANT_SECRET_KEY on Render first. Or leave the password empty to use the server-wide login (TENANT_DB_USER / TENANT_DB_PASSWORD)." };
      t.passwordEnc = SECRET.encrypt(String(b.password).slice(0, 256), env.TENANT_SECRET_KEY);
    }
    if (t.dbUser && !t.passwordEnc && !t.plainPassword) return { error: "Type the password for this database login, or clear the login to use the server-wide one." };
    if (!t.passwordEnc && !t.plainPassword && !(env.TENANT_DB_USER && env.TENANT_DB_PASSWORD) && !env.DB_USER) return { error: "No database login: type one for this school or set TENANT_DB_USER / TENANT_DB_PASSWORD on Render." };
    return { row: t };
  }

  router.get("/desk", wrap(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await reg().overview());
  }));

  router.post("/desk/test", json, wrap(async (req, res) => {
    const b = req.body || {};
    const key = clip(b.key, 40).toLowerCase() || "test_school";
    const existing = db().TENANT_KEY_RE.test(key) ? await (await reg().catalog()).getTenant(key).catch(() => null) : null;
    const r = readBody({ ...b, name: b.name || "test" }, key, existing, true);
    if (r.error) return res.status(400).json({ message: r.error });
    try {
      const cfg = reg().configFor(r.row);
      if (r.row.plainPassword) Object.assign(cfg, { user: r.row.dbUser || cfg.user, password: r.row.plainPassword });
      const out = await tryConnect(cfg);
      res.json({ ok: true, database: out.db, hasTables: !!out.hasUsers,
        message: out.hasUsers ? "Connected. This database already has Doravo tables." : "Connected. The database is empty; Doravo creates its tables the first time the school is used." });
    } catch (e) {
      res.json({ ok: false, message: `Could not connect: ${String(e.message || e).slice(0, 300)}` });
    }
  }));

  router.post("/desk/directory/rebuild", json, wrap(async (req, res) => {
    const key = clip((req.body || {}).key, 40).toLowerCase();
    if (key) {
      if (!db().hasTenant(key)) return res.status(404).json({ message: "No such school." });
      const out = await reg().rebuildTenant(key);
      return res.json({ key, ...out });
    }
    res.json({ job: { ...(await reg().rebuildAll()) } });
  }));

  router.put("/desk/:key", json, wrap(async (req, res) => {
    const key = clip(req.params.key, 40).toLowerCase();
    if (!db().TENANT_KEY_RE.test(key)) return res.status(400).json({ message: "The school key must start with a letter and use only small letters, numbers and _ (2–40 characters)." });
    const meta = db().tenantMeta(key);
    if (reg().isMini && reg().isMini(key)) return res.status(409).json({ message: `"${key}" is a mini school. Pick another key.` });
    if (key === "default" || (meta && meta.source !== "catalog")) return res.status(409).json({ message: `"${key}" is set in Render's environment. Change it there, or pick another key.` });
    const cat = await reg().catalog();
    const existing = await cat.getTenant(key);
    const r = readBody(req.body || {}, key, existing);
    if (r.error) return res.status(400).json({ message: r.error });
    // the same database must never belong to two schools
    const dbId = (x) => `${String(x.server).toLowerCase()}|${x.port || 1433}|${String(x.database).toLowerCase()}`;
    const clash = (await cat.listTenants()).find((x) => x.key !== key && dbId(x) === dbId(r.row));
    if (clash) return res.status(409).json({ message: `That database already belongs to "${clash.name}" (${clash.key}). Two schools must never share a database.` });
    const D = db();
    for (const k of D.listTenantKeys()) {
      const m = D.tenantMeta(k);
      if (m && m.source !== "catalog") {
        const c = D.buildConfig(k);
        if (dbId({ server: c.server, port: c.port, database: c.database }) === dbId(r.row)) return res.status(409).json({ message: `That database already belongs to "${k}" (set in Render). Two schools must never share a database.` });
      }
    }
    await cat.saveTenant(r.row);
    await reg().refresh();
    const ov = await reg().overview();
    const school = ov.schools.find((s) => s.key === key) || null;
    if (school && school.status === "active" && !school.problem) {
      // create the tables and fill the login directory in the background
      reg().ready(key).then(() => reg().rebuildTenant(key)).catch((e) => console.warn(`[schools] preparing "${key}":`, e.message));
    }
    res.status(existing ? 200 : 201).json({ school, message: school && school.problem ? school.problem : existing ? "Saved." : "School added. Its tables are being created now." });
  }));

  router.post("/desk/:key/status", json, wrap(async (req, res) => {
    const key = clip(req.params.key, 40).toLowerCase();
    const status = (req.body || {}).status;
    if (!C.STATUSES.includes(status)) return res.status(400).json({ message: "Status must be active or suspended." });
    const cat = await reg().catalog();
    const row = await cat.getTenant(key);
    if (!row) return res.status(404).json({ message: "Only schools added here can be suspended. Schools set in Render are changed there." });
    await cat.saveTenant({ ...row, status });
    await reg().refresh();
    if (status === "suspended") await cat.dirClear(key).catch(() => {});
    else reg().ready(key).then(() => reg().rebuildTenant(key)).catch(() => {});
    const hosted = reg().minisOf ? reg().minisOf(key).filter((m) => m.kind === "shared").length : 0;
    const also = status === "suspended" && hosted ? ` Its ${hosted} shared school(s) keep working.` : "";
    res.json({ key, status, message: (status === "suspended" ? "Suspended. Nobody from this school can sign in until you turn it back on." : "Active again.") + also });
  }));

  /* =================== update 53: mock school + mini schools ===================
     GET  /desk/:key/mini                    the mock school's state, school types, its mini schools (with progress)
     POST /desk/:key/mock                    { on, confirm: key }  mark / unmark (unmark only with no mini schools)
     POST /desk/:key/mini                    { key, name, type, motto, copyData }  make a mini school (202, in the background)
     POST /desk/:key/mini/:mini/retry        try again after a failure
     POST /desk/:key/mini/:mini/remove       { confirm: mini key }  drop the mini school; the mock school is as before
     update 57, SHARED schools (real, permanent; the host does not need to be a mock school):
     POST /desk/:key/mini                    { kind: "shared", key, name, type, motto, setup: { modules, pagesOff } }
     POST /desk/:key/mini/:mini/status       { status: active|suspended, confirm: shared school key } */
  const IP = require("../utils/institutionProfiles");
  const types = () => IP.TYPE_KEYS.map((k) => ({ key: k, label: IP.DATA.types[k].label }));
  const who = (req) => clip((req.user && (req.user.username || req.user.name)) || "finance", 120);
  const afterChange = (key) => { try { require("../utils/responseCache").invalidateTenant(key); } catch { /* not loaded */ } };
  const school = (req, res) => {
    const key = clip(req.params.key, 40).toLowerCase();
    if (!db().hasTenant(key) || reg().isMini(key)) { res.status(404).json({ message: "No such school." }); return null; }
    return key;
  };
  const fail = (e, res) => res.status(e.status || 500).json({ message: e.status ? e.message : "Something went wrong. Try again." });

  router.get("/desk/:key/mini", wrap(async (req, res) => {
    const key = school(req, res); if (!key) return;
    res.set("Cache-Control", "no-store");
    const S = require("../utils/tenancy/sharedSetup");
    const schools = reg().minisOf(key).map((m) => ({ ...m, kind: m.kind === "shared" ? "shared" : "trial", setup: undefined, picked: S.summary(m.setup) }));
    res.json({ key, mock: reg().isMock(key), types: types(), schools, perHost: reg().perHost ? reg().perHost() : 50 });
  }));

  router.post("/desk/:key/mock", json, wrap(async (req, res) => {
    const key = school(req, res); if (!key) return;
    const b = req.body || {};
    if (String(b.confirm || "").trim().toLowerCase() !== key) return res.status(400).json({ message: `Type the school key "${key}" to confirm.` });
    if (b.on) {
      await reg().setMock(key, true, who(req));
      return res.json({ key, mock: true, message: "This is now a mock school. Nothing in it was changed. Add mini schools." });
    }
    const left = reg().minisOf(key).filter((m) => m.kind !== "shared"); // shared schools stay; they never needed the mock mark
    if (left.length) return res.status(409).json({ message: `Remove its ${left.length} mini school(s) first.` });
    await reg().setMock(key, false, who(req));
    res.json({ key, mock: false, message: "It is a normal school again." });
  }));

  router.post("/desk/:key/mini", json, wrap(async (req, res) => {
    const key = school(req, res); if (!key) return;
    const b = req.body || {};
    const name = clip(b.name, 160);
    const type = clip(b.type, 30);
    const kind = b.kind === "shared" ? "shared" : "trial";
    if (!name) return res.status(400).json({ message: kind === "shared" ? "Type the school's name." : "Type the mini school's name." });
    if (!IP.isKnownType(type)) return res.status(400).json({ message: "Pick a school type." });
    try {
      const m = await reg().createMini({ parent: key, key: clip(b.key, 40), name, type, motto: clip(b.motto, 200) || null, copyData: b.copyData !== false, by: who(req),
        kind, setup: kind === "shared" ? b.setup : null });
      res.status(202).json({ school: { ...m, setup: undefined }, message: `Making ${m.name}. This takes a minute or more; the list shows the progress.` });
    } catch (e) { fail(e, res); }
  }));

  router.post("/desk/:key/mini/:mini/retry", json, wrap(async (req, res) => {
    const key = school(req, res); if (!key) return;
    const m = reg().miniOf(clip(req.params.mini, 40).toLowerCase());
    if (!m || m.parent !== key) return res.status(404).json({ message: "No such mini school." });
    try { await reg().retryMini(m.key); res.status(202).json({ message: `Trying again to make ${m.name}.` }); } catch (e) { fail(e, res); }
  }));

  router.post("/desk/:key/mini/:mini/status", json, wrap(async (req, res) => {
    const key = school(req, res); if (!key) return;
    const m = reg().miniOf(clip(req.params.mini, 40).toLowerCase());
    if (!m || m.parent !== key || m.kind !== "shared") return res.status(404).json({ message: "No such shared school." });
    const b = req.body || {};
    if (String(b.confirm || "").trim().toLowerCase() !== m.key) return res.status(400).json({ message: `Type the school key "${m.key}" to confirm.` });
    try {
      await reg().setMiniStatus(m.key, b.status);
      afterChange(m.key);
      res.json({ key: m.key, status: b.status, message: b.status === "suspended" ? `${m.name} is suspended. Nobody from it can sign in until you turn it back on. Nothing was deleted.` : `${m.name} is active again.` });
    } catch (e) { fail(e, res); }
  }));

  router.post("/desk/:key/mini/:mini/remove", json, wrap(async (req, res) => {
    const key = school(req, res); if (!key) return;
    const m = reg().miniOf(clip(req.params.mini, 40).toLowerCase());
    if (!m || m.parent !== key) return res.status(404).json({ message: "No such mini school." });
    if (String((req.body || {}).confirm || "").trim().toLowerCase() !== m.key) return res.status(400).json({ message: `Type the mini school's key "${m.key}" to confirm.` });
    try {
      await reg().removeMini(m.key);
      afterChange(key);
      res.json({ message: `${m.name} removed with all its tables. ${key} is exactly as it was.` });
    } catch (e) { fail(e, res); }
  }));

  return router;
}

module.exports = createSchoolsRegistryRouter;
