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
const M = require("./mini");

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
  const state = { loadedAt: 0, rows: [], suspended: new Set(), locked: new Set(), errors: {}, lastError: null, mock: new Map(), minis: new Map() };
  const building = new Set(); // update 53: mini schools being made or removed right now (this server)
  const progress = {}; // key -> { step, done, total, table }
  const removedKeys = new Set(); // keys of mini schools removed since this server started (some modules remember a school's tables by key)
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

  async function apply(rows, minis = [...state.minis.values()]) {
    const D = db();
    const want = new Set(building);
    const suspended = new Set();
    const locked = new Set(); // update 62: demo schools whose days are over (only the admin's decision page works)
    const errors = {};
    const cfgOf = {}; // update 57: a shared school keeps working while its host school is suspended
    for (const r of rows) {
      try { cfgOf[r.key] = configFor(r); } catch { /* reported below when active */ }
      if (r.status !== "active") { suspended.add(r.key); continue; }
      const meta = D.tenantMeta(r.key);
      if (meta && meta.source !== "catalog") { errors[r.key] = "Also set in Render's environment; the environment settings are used."; continue; }
      try { D.addTenant(r.key, configFor(r), { name: r.name }); want.add(r.key); } catch (e) { errors[r.key] = e.message; }
    }
    // update 53: ready mini schools connect like their parent, as their own database user
    for (const mi of minis) {
      if (mi.status === "suspended") { suspended.add(mi.key); continue; }
      if (mi.status === "locked") locked.add(mi.key);
      if (building.has(mi.key) || !["ready", "locked"].includes(mi.status)) continue;
      const parentCfg = D.tenantConfig(mi.parent) || cfgOf[mi.parent] || null;
      if (!parentCfg) { errors[mi.key] = `Its mock school "${mi.parent}" is not available.`; continue; }
      try { D.addTenant(mi.key, cfgFor(parentCfg, mi), miniMeta(mi)); want.add(mi.key); } catch (e) { errors[mi.key] = e.message; }
    }
    for (const k of D.listTenantKeys()) {
      const m = D.tenantMeta(k);
      if (m && m.source === "catalog" && !want.has(k)) { D.removeTenant(k); readyMemo.delete(k); }
    }
    Object.assign(state, { rows, suspended, locked, errors, loadedAt: now(), lastError: null });
    for (const [k, msg] of Object.entries(errors)) log.warn(`[schools] "${k}": ${msg}`);
  }

  async function refresh() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        const c = await catalog();
        try { state.mock = new Map((await c.listMock()).map((m) => [m.key, m])); } catch (e) { log.warn("[schools] mock list:", e.message); }
        let minis = [...state.minis.values()];
        try { minis = await c.listMinis(); state.minis = new Map(minis.map((m) => [m.key, building.has(m.key) && state.minis.get(m.key) ? state.minis.get(m.key) : m])); } catch (e) { log.warn("[schools] mini list:", e.message); }
        await apply(await c.listTenants(), minis);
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
    // a mini school whose making was cut off by a restart: say so (Finance presses Try again)
    for (const m of state.minis.values()) {
      if (["creating", "copying"].includes(m.status) && !building.has(m.key)) {
        const c = await catalog().catch(() => null);
        const fixed = { ...m, status: "failed", message: "Stopped by a server restart. Press Try again." };
        state.minis.set(m.key, fixed);
        if (c) await c.saveMini(fixed).catch(() => {});
      }
    }
    // update 67: mini schools made before safe defaults existed get them now (only columns that have none; mini schema only)
    for (const m of state.minis.values()) {
      if (["ready", "locked", "suspended"].includes(m.status) && !building.has(m.key)) {
        Promise.resolve().then(async () => safeDefaultsFor(await db().getPool(m.parent), m.key)).catch(() => {});
      }
    }
    // update 56: empty mini schools made before admin@<key> existed get it now (skipped when "admin" is already there)
    for (const m of state.minis.values()) {
      if (m.status === "ready" && !m.copyData && !building.has(m.key)) {
        Promise.resolve().then(async () => ops.starterAdmin(await db().getPool(m.key), m.key, { mustChange: kindOf(m) === "shared", hash: starterHashOf(m) }))
          .then((added) => { if (added) log.info?.(`[mini] "${m.key}": added admin@${m.key}`); })
          .catch((e) => log.warn(`[mini] "${m.key}" admin account:`, e.message));
      }
    }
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
  /* update 60: the reason saved when a shared school was suspended (e.g. "This demo school ended on ...") */
  const suspendNote = (key) => { const m = state.minis.get(String(key || "").toLowerCase()); return m && m.status === "suspended" && m.message ? m.message : ""; };
  /* update 62: a demo school whose days are over is LOCKED: it stays connected so its admin can sign in and choose
     (make it a real school or delete it); every other page and person is refused with lockNote. */
  const isLocked = (key) => state.locked.has(String(key || "").toLowerCase());
  const lockNote = (key) => { const m = state.minis.get(String(key || "").toLowerCase()); return m && m.status === "locked" && m.message ? m.message : ""; };
  /* update 53: a mock school (Finance > Schools) has mini schools inside; cheap check on every request */
  const isMock = (key) => state.mock.has(String(key || "").toLowerCase());
  async function setMock(key, on, by) {
    const k = String(key || "").toLowerCase();
    await (await catalog()).setMock(k, !!on, by);
    if (on) state.mock.set(k, { key: k, at: new Date(now()).toISOString(), by: by || null }); else state.mock.delete(k);
  }

  /* ---------------- update 53: mini schools (see mini.js) ---------------- */
  const miniMeta = (mi) => ({ name: mi.name, mini: true, parent: mi.parent, schema: M.schemaFor(mi.key), kind: kindOf(mi) });
  const kindOf = (mi) => (mi && mi.kind === "shared" ? "shared" : "trial");
  const BCRYPT_RE = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;
  const starterHashOf = (mi) => (mi && mi.setup && BCRYPT_RE.test(String(mi.setup.starterHash || "")) ? mi.setup.starterHash : null);
  const isMini = (key) => state.minis.has(String(key || "").toLowerCase());
  /* update 57: a SHARED school is a real school inside a host school's database: permanent, signed in to like
     any other school (plain username), with the modules and pages Finance picked when making it. */
  const isShared = (key) => kindOf(state.minis.get(String(key || "").toLowerCase())) === "shared";
  const perHost = () => int("MINI_PER_HOST", 50);
  const poolMax = (mi) => (kindOf(mi) === "shared" ? int("SHARED_POOL_MAX", 3) : null);
  const cfgFor = (parentCfg, mi) => { const c = M.configFor(parentCfg, mi.key, env); const mx = poolMax(mi); if (mx) c.pool = { ...c.pool, max: mx }; return c; };
  const miniOf = (key) => state.minis.get(String(key || "").toLowerCase()) || null;
  const minisOf = (parent) => [...state.minis.values()].filter((m) => m.parent === parent).map((m) => ({ ...m, building: building.has(m.key), progress: progress[m.key] || null }));
  const ops = {
    provision: async (pool, key) => { await pool.request().batch(M.provisionSql(key, M.passwordFor(key, env))); },
    drop: async (pool, key) => { await pool.request().batch(M.dropSql(key)); },
    count: (pool, key) => M.tableCount(pool, require("mssql"), key),
    clone: (pool, key) => M.cloneStructure({ pool, sql: require("mssql"), key }),
    // update 67: the parent's NOT NULL columns with no default get a safe default (mini schema only)
    safeDefaults: (pool, key) => M.addSafeDefaults({ pool, sql: require("mssql"), key }),
    copy: async ({ key, parentCfg, onProgress }) => {
      const sql = require("mssql");
      const pool = new sql.ConnectionPool({ ...parentCfg, requestTimeout: int("MINI_COPY_TIMEOUT_MS", 900000), pool: { max: 1, min: 0 } });
      await pool.connect();
      try { return await M.copyFromParent({ pool, sql, key, onProgress }); } finally { await pool.close().catch(() => {}); }
    },
    customise: async (pool, mi) => {
      const sql = require("mssql");
      const P = require("../institutionProfiles");
      const v = P.validateFinanceBody({ type: mi.type, applyGrading: true });
      if (!v.ok) throw new Error(v.message);
      // the same storage step Finance > institution type runs first (adds institutionOptions etc. when missing)
      await require("../../routes/schoolSettings").ensureSchoolSettingsStorage(pool, sql, mi.key);
      await pool.request().input("t", sql.NVarChar(30), v.value.type).input("o", sql.NVarChar(400), JSON.stringify(v.value.options))
        .input("n", sql.NVarChar(200), mi.name).input("m", sql.NVarChar(300), mi.motto || null)
        .query(`UPDATE SchoolSettings SET institutionType = @t, institutionOptions = @o, schoolName = @n, motto = COALESCE(@m, motto) WHERE id = 1;
          IF COL_LENGTH('SchoolSettings', 'curriculumOptions') IS NOT NULL EXEC(N'UPDATE SchoolSettings SET curriculumOptions = NULL WHERE id = 1');`);
      try { // that type's grading scale, like Finance > institution type with "apply the grading scale"
        const { loadCurriculum, presetWithOptions } = require("../curriculumOptions");
        const { cleanGradingPayload, saveGradingSystem } = require("../gradingSave");
        const { options } = await loadCurriculum(pool);
        const g = cleanGradingPayload(presetWithOptions(v.value.preset, options));
        if (g.ok) await saveGradingSystem(pool, g.value, null);
      } catch (e) { log.warn(`[mini] "${mi.key}" grading scale:`, e.message); }
    },
    masterAdmin: (pool, key) => require("../masterAdmin").ensureMasterAdmin(pool, require("mssql"), key),
    /* update 56: a mini school that starts empty comes with one school admin: admin@<key>, password 123456.
       Only added when no account called "admin" is there yet, so a retry never changes a password set since. */
    starterAdmin: async (pool, _key, { mustChange = false, hash: given = null } = {}) => {
      const sql = require("mssql");
      // update 58: a school opened online gets the password shown to its owner (only its hash is kept)
      const hash = given || await require("bcryptjs").hash(M.STARTER_ADMIN.password, 10);
      // a blank copy can be older than the code that adds these columns lazily: add them first (own schema only)
      await pool.request().query(`IF COL_LENGTH('Users', 'mustChangePassword') IS NULL ALTER TABLE Users ADD mustChangePassword BIT NOT NULL CONSTRAINT DF_Users_mustChangePassword_mini DEFAULT 0;
        IF COL_LENGTH('Users', 'permissions') IS NULL ALTER TABLE Users ADD permissions NVARCHAR(MAX) NULL;`);
      const r = await pool.request().input("u", sql.NVarChar(100), M.STARTER_ADMIN.username).input("h", sql.NVarChar(200), hash)
        .query(`IF NOT EXISTS (SELECT 1 FROM Users WHERE username = @u)
          BEGIN
            INSERT INTO Users (username, role, email, password, mustChangePassword, permissions) VALUES (@u, 'admin', NULL, @h, ${mustChange ? 1 : 0}, NULL);
            SELECT 1 AS added;
          END
          ELSE SELECT 0 AS added;`);
      return !!(r.recordset && r.recordset[0] && r.recordset[0].added);
    },
    applySetup: (pool, key, setup) => require("./sharedSetup").applySetup(pool, key, setup),
    /* update 58: a new shared school's admin must fill in the school setup at the first sign-in */
    markSetup: (pool) => require("../schoolSetup").markRequired(pool),
    afterChange: (key) => { try { require("../responseCache").invalidateTenant(key); } catch { /* not loaded */ } },
    ...(deps.miniOps || {}),
  };

  /* update 67: never stops anything; logs what it did */
  async function safeDefaultsFor(parentPool, key) {
    if (typeof ops.safeDefaults !== "function") return null;
    try {
      const r = await ops.safeDefaults(parentPool, key);
      if (r && r.added) log.info?.(`[mini] "${key}": ${r.added} required column(s) given a safe default`);
      if (r && r.problems && r.problems.length) log.warn(`[mini] "${key}" safe defaults:`, r.problems.slice(0, 5).join(" | "));
      return r;
    } catch (e) { log.warn(`[mini] "${key}" safe defaults:`, e.message); return null; }
  }

  async function saveMiniRow(m) {
    state.minis.set(m.key, { ...m });
    await (await catalog()).saveMini(m);
  }

  async function buildMini(key) {
    const m0 = miniOf(key);
    if (!m0 || building.has(key)) return;
    building.add(key);
    const m = { ...m0 };
    const step = (s, extra = {}) => { progress[key] = { step: s, ...extra }; };
    const D = db();
    let problems = [];
    try {
      Object.assign(m, { status: "creating", message: null }); await saveMiniRow(m);
      step("user");
      const parentPool = await D.getPool(m.parent);
      await ops.provision(parentPool, key);
      const parentCfg = D.tenantConfig(m.parent);
      if (!parentCfg) throw new Error(`The host school "${m.parent}" is not available.`);
      D.addTenant(key, cfgFor(parentCfg, m), miniMeta(m));
      step("tables");
      readyMemo.delete(key);
      if (preparer) await preparer(key);
      const n = await ops.count(parentPool, key);
      if (n < 5) throw new Error(`Only ${n} tables were made. The database user may lack rights: see the server log.`);
      // the parent may have tables / columns the app only makes on first use of a page: duplicate those too
      step("structure");
      const cloned = await ops.clone(parentPool, key);
      problems = [...(cloned.problems || [])];
      // update 67: before any data, account or setup row is written into the new school
      await safeDefaultsFor(parentPool, key);
      if (m.copyData) {
        Object.assign(m, { status: "copying" }); await saveMiniRow(m);
        step("copy", { done: 0, total: 0 });
        const out = await ops.copy({ key, parentCfg, onProgress: (p) => step("copy", p) });
        problems = [...problems, ...(out.problems || [])];
      }
      step("type");
      const pool = await D.getPool(key);
      await ops.customise(pool, m);
      await ops.masterAdmin(pool, key);
      if (!m.copyData) await ops.starterAdmin(pool, key, { mustChange: kindOf(m) === "shared", hash: starterHashOf(m) });
      if (kindOf(m) === "shared" && m.setup) { step("pages"); await ops.applySetup(pool, key, m.setup); }
      await ops.markSetup(pool, key); // update 58: shared schools; update 59: trial mini schools too (blank or copied)
      readyMemo.set(key, Promise.resolve());
      // the admin now exists: the online sign-up password hash is not kept any longer
      if (m.setup && m.setup.starterHash) { const { starterHash: _drop, ...rest } = m.setup; m.setup = rest; }
      Object.assign(m, { status: "ready", message: problems.length ? `Ready. ${problems.length} part(s) could not be copied: ${problems.slice(0, 3).join(" | ")}` : null });
      await saveMiniRow(m);
      ops.afterChange(key);
      rebuildTenant(key).catch(() => {});
    } catch (e) {
      log.warn(`[mini] "${key}" could not be made:`, e.message);
      Object.assign(m, { status: "failed", message: M.explain(e) });
      await saveMiniRow(m).catch(() => {});
      D.removeTenant(key); readyMemo.delete(key);
    } finally {
      building.delete(key); delete progress[key];
    }
  }

  /* Finance: make a mini school. Returns at once; the work goes on in the background. */
  async function createMini({ parent, key, name, type, motto, copyData, by, kind = "trial", setup = null, starterHash = null, wait = false }) {
    const D = db();
    const p = String(parent || "").toLowerCase();
    const shared = kind === "shared";
    if (isMini(p)) throw Object.assign(new Error("A mini or shared school cannot hold other schools."), { status: 409 });
    if (!shared && !isMock(p)) throw Object.assign(new Error("Make this a mock school first."), { status: 409 });
    let clean = null;
    if (shared) {
      const v = require("./sharedSetup").cleanSetup(setup);
      if (!v.ok) throw Object.assign(new Error(v.error), { status: 400 });
      clean = v.value;
      if (starterHash && BCRYPT_RE.test(String(starterHash))) clean.starterHash = String(starterHash); // update 58
    }
    if (minisOf(p).length >= perHost()) throw Object.assign(new Error(`${p} already holds ${perHost()} schools, the most one database should carry. Pick another host school.`), { status: 409 });
    const ck = M.checkKey(key);
    if (ck.error) throw Object.assign(new Error(ck.error), { status: 400 });
    const k = ck.key;
    const c = await catalog();
    if (removedKeys.has(k)) throw Object.assign(new Error(`The key "${k}" belonged to a mini school removed since the server last started. Pick another key, or use it again after the next restart.`), { status: 409 });
    const taken = D.hasTenant(k) || isMini(k) || (await c.getTenant(k));
    if (taken) throw Object.assign(new Error(`The key "${k}" is already used by another school.`), { status: 409 });
    // a shared school is a new, real school: it always starts empty (never a copy of the host's people)
    const m = { key: k, parent: p, name, type, motto: motto || null, copyData: shared ? false : copyData !== false, kind: shared ? "shared" : "trial", setup: clean,
      status: "creating", message: null, createdBy: by || null, createdAt: new Date(now()).toISOString() };
    await saveMiniRow(m);
    const run = buildMini(k);
    if (wait) await run;
    return miniOf(k);
  }

  async function retryMini(key, { wait = false } = {}) {
    const m = miniOf(key);
    if (!m) throw Object.assign(new Error("No such mini school."), { status: 404 });
    if (building.has(m.key)) throw Object.assign(new Error("It is being made right now."), { status: 409 });
    if (kindOf(m) === "shared" && m.status !== "failed") throw Object.assign(new Error("This shared school is in use. Change its pages in Finance > Page access instead."), { status: 409 });
    const run = buildMini(m.key);
    if (wait) await run;
    return miniOf(m.key);
  }

  /* Finance: remove a mini school. Drops only mini_<key> and its user; the mock school is as before. */
  async function removeMini(key, opts = {}) {
    const k = String(key || "").toLowerCase();
    const m = miniOf(k);
    if (!m) throw Object.assign(new Error("No such mini school."), { status: 404 });
    if (building.has(k)) throw Object.assign(new Error("Wait until it is made, then remove it."), { status: 409 });
    // update 57: a shared school is a real school: only one that never got ready (failed while being made) can go
    // update 62: ...except a DEMO school that its admin or Finance chose to delete (utils/signup/service.js deleteDemo)
    if (kindOf(m) === "shared" && m.status !== "failed" && !opts.demo) throw Object.assign(new Error("A shared school is permanent and cannot be removed. Suspend it instead."), { status: 409 });
    building.add(k);
    const D = db();
    try {
      await saveMiniRow({ ...m, status: "removing", message: null });
      D.removeTenant(k); readyMemo.delete(k);
      await new Promise((r) => setTimeout(r, deps.removeDelayMs ?? 300));
      await ops.drop(await D.getPool(m.parent), k);
      const c = await catalog();
      await c.deleteMini(k);
      await c.dirClear(k).catch(() => {});
      state.minis.delete(k);
      removedKeys.add(k);
      ops.afterChange(k);
      return { removed: k };
    } catch (e) {
      await saveMiniRow({ ...m, status: "failed", message: `Could not remove: ${M.explain(e)} Press Remove again.` }).catch(() => {});
      throw Object.assign(new Error(`Could not remove it: ${M.explain(e)}`), { status: 500 });
    } finally { building.delete(k); }
  }

  /* update 57: Finance suspends / turns back on a shared school (a real, paying school). Suspended: nobody can
     sign in and its connection is closed; nothing is deleted. */
  async function setMiniStatus(key, status, opts = {}) {
    const k = String(key || "").toLowerCase();
    const m = miniOf(k);
    if (!m || kindOf(m) !== "shared") throw Object.assign(new Error("No such shared school."), { status: 404 });
    if (building.has(k)) throw Object.assign(new Error("It is being made right now."), { status: 409 });
    if (!["active", "suspended", "locked"].includes(status)) throw Object.assign(new Error("Status must be active or suspended."), { status: 400 });
    if (status === "locked") { // update 62: a demo whose days are over: connection kept, only the admin's decision page works
      // (a demo paused by update 60/61 can be locked too: its connection comes back, see below)
      if (!["ready", "suspended"].includes(m.status)) throw Object.assign(new Error("Only a ready school can be locked."), { status: 409 });
      await saveMiniRow({ ...m, status: "locked", message: opts.note ? String(opts.note).slice(0, 400) : null });
    } else if (status === "suspended") {
      if (m.status !== "ready") throw Object.assign(new Error("Only a ready school can be suspended."), { status: 409 });
      await saveMiniRow({ ...m, status: "suspended", message: opts.note ? String(opts.note).slice(0, 400) : null }); // update 60: why (e.g. a demo ended)
      db().removeTenant(k); readyMemo.delete(k); // close its connection now
      await (await catalog()).dirClear(k).catch(() => {});
    } else {
      if (!["suspended", "locked"].includes(m.status)) throw Object.assign(new Error("It is not suspended."), { status: 409 });
      await saveMiniRow({ ...m, status: "ready", message: null });
    }
    await refresh();
    if (status !== "suspended" && m.status === "suspended") rebuildTenant(k).catch(() => {}); // a locked school kept its directory
    ops.afterChange(k);
    return miniOf(k);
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
        mini: state.minis.has(k) ? { parent: state.minis.get(k).parent, status: state.minis.get(k).status } : null,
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
    start, stop, refresh, knows, isSuspended, suspendNote, isLocked, lockNote, isMock, setMock,
    isMini, isShared, miniOf, minisOf, createMini, retryMini, removeMini, setMiniStatus, perHost, _miniOps: ops, ready, setPreparer, configFor, catalog,
    mode, lookup, record, forget, rebuildTenant, rebuildAll, markDirty, overview, job, syncInfo, USERNAMES_SQL,
  };
}

let singleton = null;
const registry = () => (singleton || (singleton = createRegistry()));

module.exports = { createRegistry, registry, USERNAMES_SQL };
