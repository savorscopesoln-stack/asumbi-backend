/* =========================================================================
   Update 52 — SCHOOL REGISTRY
   Glue between the central school list (catalog.js), the connection pools
   (config/db.js) and sign-in:
     • start()/refresh(): schools in the list are added to (or removed from)
       the running server — no Render variables, no restart;
     • knows(key): a token for a school added a moment ago still works
       (the list is re-read on demand, at most every few seconds);
     • ready(key): a new school's tables are created the first time it is
       used (the same checks as at boot), instead of at boot for every school;
     • the login directory: username -> school, so sign-in asks one school
       instead of every school. Kept up to date by itself: re-read for a school
       a little after people are added or changed there, and fixed on sign-in.
   LOGIN_DIRECTORY = off | assist (default) | strict
     assist: use the directory; when it has no answer, ask every school (old way)
     strict: use only the directory (fastest; once every school is in it)
========================================================================= */
const C = require("./catalog");
const SECRET = require("./secret");

const SOURCES = ["Users", "Students", "Teachers"];
const USERNAMES_SQL = SOURCES.map((t) => `SELECT username, N'${t}' AS src FROM ${t} WHERE username IS NOT NULL`).join(" UNION ALL ");

function createRegistry(deps = {}) {
  const db = () => deps.db || require("../../config/db");
  const env = deps.env || process.env;
  const now = deps.now || (() => Date.now());
  const log = deps.log || console;
  const catalogTenant = () => String(env.CATALOG_DB_TENANT || env.FESTIVE_DB_TENANT || env.DOCSHOP_DB_TENANT || "default").toLowerCase();
  const int = (n, d) => (env[n] && !isNaN(parseInt(env[n], 10)) ? parseInt(env[n], 10) : d);

  let store = deps.catalog || null;
  async function catalog() {
    if (store) return store;
    const pool = await db().getPool(catalogTenant());
    await C.ensureCatalogSchema(pool);
    store = C.sqlCatalog(pool);
    return store;
  }

  /* ---------------- schools from the list -> pools ---------------- */
  const state = { loadedAt: 0, rows: [], suspended: new Set(), errors: {}, lastError: null, mock: new Map() };
  let refreshing = null;
  let lastOnDemand = 0;

  function configFor(row) {
    const base = db().buildConfig("default");
    let user = row.dbUser || null;
    let password = null;
    if (row.passwordEnc) password = SECRET.decrypt(row.passwordEnc, env.TENANT_SECRET_KEY);
    if (!user || !password) { user = env.TENANT_DB_USER || base.user; password = env.TENANT_DB_PASSWORD || base.password; }
    return {
      ...base,
      user, password, server: row.server, port: row.port || 1433, database: row.database,
      options: { ...base.options, encrypt: row.encrypt !== false, trustServerCertificate: !!row.trustCert },
      pool: { ...base.pool, max: int("DB_TENANT_POOL_MAX", 10), min: 0 },
    };
  }

  async function apply(rows) {
    const D = db();
    const want = new Set();
    const suspended = new Set();
    const errors = {};
    for (const r of rows) {
      if (r.status !== "active") { suspended.add(r.key); continue; }
      const meta = D.tenantMeta(r.key);
      if (meta && meta.source !== "catalog") { errors[r.key] = "Also set in Render's environment; the environment settings are used."; continue; }
      try { D.addTenant(r.key, configFor(r), { name: r.name }); want.add(r.key); } catch (e) { errors[r.key] = e.message; }
    }
    for (const k of D.listTenantKeys()) {
      const m = D.tenantMeta(k);
      if (m && m.source === "catalog" && !want.has(k)) { D.removeTenant(k); readyMemo.delete(k); }
    }
    Object.assign(state, { rows, suspended, errors, loadedAt: now(), lastError: null });
    for (const [k, msg] of Object.entries(errors)) log.warn(`[schools] "${k}": ${msg}`);
  }

  async function refresh() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        const c = await catalog();
        await apply(await c.listTenants());
        try { state.mock = new Map((await c.listMock()).map((m) => [m.key, m])); } catch (e) { log.warn("[schools] mock list:", e.message); }
      }
      catch (e) { state.lastError = e.message; log.warn("[schools] could not read the school list:", e.message); }
      finally { refreshing = null; }
      return state;
    })();
    return refreshing;
  }

  let timer = null;
  async function start() {
    await refresh();
    if (!timer && !deps.noTimer) {
      timer = setInterval(() => refresh().catch(() => {}), int("CATALOG_REFRESH_MS", 60000));
      if (timer.unref) timer.unref();
      if (mode() !== "off") scheduleResync();
    }
    return state;
  }
  function stop() { if (timer) clearInterval(timer); timer = null; if (resyncTimer) clearTimeout(resyncTimer); resyncTimer = null; }

  /* Is this school known? Re-reads the list on demand (a school added a moment ago). */
  async function knows(key) {
    const k = String(key || "default").toLowerCase();
    if (db().hasTenant(k)) return true;
    if (state.suspended.has(k)) return false;
    if (now() - lastOnDemand > int("CATALOG_ON_DEMAND_MS", 5000)) { lastOnDemand = now(); await refresh(); }
    return db().hasTenant(k);
  }
  const isSuspended = (key) => state.suspended.has(String(key || "").toLowerCase());
  /* update 53: a mock school (Finance > Schools) has mini schools inside; cheap check on every request */
  const isMock = (key) => state.mock.has(String(key || "").toLowerCase());
  async function setMock(key, on, by) {
    const k = String(key || "").toLowerCase();
    await (await catalog()).setMock(k, !!on, by);
    if (on) state.mock.set(k, { key: k, at: new Date(now()).toISOString(), by: by || null }); else state.mock.delete(k);
  }

  /* ---------------- first use of a new school: create its tables ---------------- */
  let preparer = null;
  const readyMemo = new Map();
  function setPreparer(fn) { preparer = fn; }
  function ready(key) {
    const k = String(key || "default").toLowerCase();
    const m = db().tenantMeta(k);
    if (!preparer || !m || m.source !== "catalog") return Promise.resolve();
    if (!readyMemo.has(k)) {
      const p = Promise.resolve().then(() => preparer(k)).catch((e) => { readyMemo.delete(k); throw e; });
      readyMemo.set(k, p);
    }
    return readyMemo.get(k);
  }

  /* ---------------- login directory ---------------- */
  function mode() {
    const m = String(env.LOGIN_DIRECTORY || "assist").toLowerCase();
    return ["off", "assist", "strict"].includes(m) ? m : "assist";
  }
  /* -> array of school keys (known, active), or null when the directory cannot answer */
  async function lookup(username) {
    if (mode() === "off") return null;
    try {
      const hits = await (await catalog()).dirLookup(String(username));
      const D = db();
      return [...new Set(hits.map((h) => h.tenant))].filter((k) => D.hasTenant(k));
    } catch (e) { log.warn("[login directory] lookup failed:", e.message); return null; }
  }
  function record(username, tenant, source) {
    if (mode() === "off" || !username || !tenant) return Promise.resolve();
    return catalog().then((c) => c.dirRecord(String(username), tenant, source || "Users")).catch((e) => log.warn("[login directory] record failed:", e.message));
  }
  function forget(username, tenant) {
    if (mode() === "off") return Promise.resolve();
    return catalog().then((c) => c.dirForget(String(username), tenant)).catch(() => {});
  }

  const syncInfo = {}; // tenant -> { at, added, removed, total, error, ms }
  async function rebuildTenant(key) {
    const t0 = now();
    const k = String(key).toLowerCase();
    try {
      const pool = await db().getPool(k);
      const r = await pool.request().query(USERNAMES_SQL);
      const seen = new Map();
      const rank = (s) => SOURCES.indexOf(s);
      for (const row of r.recordset || []) {
        const u = String(row.username || "").trim();
        if (!u || u.length > 200) continue;
        if (!seen.has(u) || rank(row.src) < rank(seen.get(u))) seen.set(u, row.src);
      }
      const entries = [...seen].map(([u, s]) => ({ u, s }));
      const out = await (await catalog()).dirSync(k, entries);
      syncInfo[k] = { at: new Date(now()).toISOString(), ...out, error: null, ms: now() - t0 };
    } catch (e) {
      syncInfo[k] = { ...(syncInfo[k] || {}), at: new Date(now()).toISOString(), error: e.message, ms: now() - t0 };
    }
    return syncInfo[k];
  }

  const job = { running: false, done: 0, total: 0, errors: 0, startedAt: null, finishedAt: null };
  async function rebuildAll({ concurrency = int("LOGIN_DIRECTORY_CONCURRENCY", 2), keys } = {}) {
    if (job.running) return job;
    const list = keys || db().listTenantKeys();
    Object.assign(job, { running: true, done: 0, total: list.length, errors: 0, startedAt: new Date(now()).toISOString(), finishedAt: null });
    const queue = [...list];
    const worker = async () => {
      while (queue.length) {
        const k = queue.shift();
        const r = await rebuildTenant(k);
        job.done++; if (r.error) job.errors++;
      }
    };
    const run = Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, list.length || 1)) }, worker))
      .finally(() => { job.running = false; job.finishedAt = new Date(now()).toISOString(); });
    if (deps.awaitJobs) await run;
    return job;
  }

  /* People added or changed in a school: re-read that school a little later (debounced). */
  const dirty = new Map(); // tenant -> timeout
  const lastRebuild = new Map();
  function markDirty(key) {
    if (mode() === "off") return;
    const k = String(key || "default").toLowerCase();
    if (dirty.has(k)) return;
    const debounce = int("LOGIN_DIRECTORY_DEBOUNCE_MS", 30000);
    const gap = int("LOGIN_DIRECTORY_MIN_GAP_MS", 120000);
    const wait = Math.max(debounce, (lastRebuild.get(k) || 0) + gap - now());
    const t = setTimeout(() => { dirty.delete(k); lastRebuild.set(k, now()); rebuildTenant(k).catch(() => {}); }, wait);
    if (t.unref) t.unref();
    dirty.set(k, t);
  }

  /* Once a day (LOGIN_DIRECTORY_RESYNC_HOURS, 0 = never) every school is re-read slowly. */
  let resyncTimer = null;
  function scheduleResync() {
    const h = int("LOGIN_DIRECTORY_RESYNC_HOURS", 24);
    if (!h) return;
    resyncTimer = setTimeout(() => { rebuildAll({ concurrency: 1 }).catch(() => {}); scheduleResync(); }, h * 3600000);
    if (resyncTimer.unref) resyncTimer.unref();
  }

  async function overview() {
    const D = db();
    let counts = {};
    let rows = state.rows;
    let catalogError = state.lastError;
    try { const c = await catalog(); counts = await c.dirCounts(); rows = await c.listTenants(); } catch (e) { catalogError = e.message; }
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r]));
    const keys = [...new Set([...D.listTenantKeys(), ...rows.map((r) => r.key)])];
    const schools = keys.map((k) => {
      const m = D.tenantMeta(k);
      const r = byKey[k];
      return {
        key: k, name: (r && r.name) || (m && m.name) || k,
        source: m ? m.source : "catalog",
        status: r ? r.status : "active",
        connected: !!(m && m.open), lastUsed: m && m.lastUsed ? new Date(m.lastUsed).toISOString() : null,
        server: r ? r.server : null, database: r ? r.database : null, plan: r ? r.plan : null, notes: r ? r.notes : null,
        dbUser: r ? r.dbUser : null, hasPassword: r ? r.hasPassword : false, encrypt: r ? r.encrypt : null, trustCert: r ? r.trustCert : null, port: r ? r.port : null,
        problem: state.errors[k] || null,
        mock: state.mock.has(k),
        directory: counts[k] ? { usernames: counts[k].n, at: counts[k].at } : { usernames: 0, at: null },
        sync: syncInfo[k] || null,
      };
    }).sort((a, b) => (a.key === "default" ? -1 : b.key === "default" ? 1 : a.name.localeCompare(b.name)));
    return {
      catalogTenant: catalogTenant(), catalogError, loadedAt: state.loadedAt ? new Date(state.loadedAt).toISOString() : null,
      mode: mode(), canStorePasswords: SECRET.canEncrypt(env.TENANT_SECRET_KEY), serverLogin: !!(env.TENANT_DB_USER && env.TENANT_DB_PASSWORD),
      openPools: D.openPoolCount(), maxOpenPools: int("DB_MAX_OPEN_POOLS", 300), poolPerSchool: int("DB_TENANT_POOL_MAX", 10),
      job: { ...job }, schools,
    };
  }

  return {
    start, stop, refresh, knows, isSuspended, isMock, setMock, ready, setPreparer, configFor, catalog,
    mode, lookup, record, forget, rebuildTenant, rebuildAll, markDirty, overview, job, syncInfo, USERNAMES_SQL,
  };
}

let singleton = null;
const registry = () => (singleton || (singleton = createRegistry()));

module.exports = { createRegistry, registry, USERNAMES_SQL };
