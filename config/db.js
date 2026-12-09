const sql = require("mssql");
require("dotenv").config();

// =========================================================
// CONFIG — fully env-driven, now MULTI-TENANT.
// Works for local SQL Server Express AND cloud (Azure SQL).
//
// One "default" tenant is always built from the plain DB_* vars
// (DB_USER, DB_SERVER, DB_NAME, ...). Extra tenants are declared by
// listing their keys in DB_TENANTS (comma-separated, e.g.
// "eregi,someOtherSchool") and each one reads DB_<VAR>_<KEY> first,
// falling back to the plain DB_<VAR> if that specific override isn't
// set. Example, for DB_TENANTS=eregi:
//   DB_SERVER_EREGI, DB_NAME_EREGI, DB_USER_EREGI, DB_PASSWORD_EREGI,
//   DB_PORT_EREGI, DB_ENCRYPT_EREGI, DB_TRUST_CERT_EREGI
// =========================================================
function envFor(name, tenantKey) {
  if (tenantKey && tenantKey !== "default") {
    const suffixed = process.env[`${name}_${tenantKey.toUpperCase()}`];
    if (suffixed !== undefined && suffixed !== "") return suffixed;
  }
  return process.env[name];
}

function buildConfig(tenantKey) {
  return {
    user: envFor("DB_USER", tenantKey),
    password: envFor("DB_PASSWORD", tenantKey),
    server: envFor("DB_SERVER", tenantKey),
    database: envFor("DB_NAME", tenantKey),
    port: envFor("DB_PORT", tenantKey) ? parseInt(envFor("DB_PORT", tenantKey), 10) : 1433,
    options: {
      // Azure SQL requires encryption; local SQL Server Express usually doesn't.
      // Set DB_ENCRYPT=true (or DB_ENCRYPT_<TENANT>=true) for Azure SQL / any cloud DB.
      encrypt: envFor("DB_ENCRYPT", tenantKey) === "true",
      trustServerCertificate: envFor("DB_TRUST_CERT", tenantKey) !== "false",
    },
    // Pool sizing — env-driven so it can be tuned per environment without a
    // code change. The old hard-coded max:10/min:0 was fine for normal admin
    // portal traffic but is the confirmed cause of the exam-login failures
    // under a burst of ~900 simultaneous students: only 10 physical SQL
    // connections existed, so requests queued for a connection and, once the
    // queue wait exceeded tarn's default 30s acquireTimeoutMillis, failed as
    // connection-level errors rather than clean 400/401 responses.
    //
    // DB_POOL_MAX default of 50 is a conservative starting point for a
    // 2-query, index-lookup login (not "max:900" — that would just move the
    // bottleneck onto SQL Server's own worker/connection limits). Re-tune
    // upward only after confirming SQL Server CPU/connection headroom at
    // that size during staged load testing (see TESTING STRATEGY).
    //
    // DB_POOL_ACQUIRE_TIMEOUT_MS default of 8000 makes a saturated pool fail
    // fast with a clear, catchable error (caught in examLogin below and
    // turned into a 503 + Retry-After) instead of silently hanging for 30s,
    // which is what produced the connection-reset-style failures under load.
    // (Pool tuning vars aren't tenant-suffixed — every tenant shares the
    // same pool-sizing defaults unless you add DB_POOL_MAX_<TENANT> etc.
    // support later.)
    pool: {
      max: process.env.DB_POOL_MAX ? parseInt(process.env.DB_POOL_MAX, 10) : 50,
      min: process.env.DB_POOL_MIN ? parseInt(process.env.DB_POOL_MIN, 10) : 2,
      // update 45: 5 minutes (was 30 s). Opening a new connection to Azure SQL from Render takes several
      // round trips (TCP, TLS, login), so closing idle connections after 30 s made the next burst of
      // requests pay that cost again. min (2) already keeps connections open, so this does not change
      // whether a serverless database can auto-pause.
      idleTimeoutMillis: process.env.DB_POOL_IDLE_MS
        ? parseInt(process.env.DB_POOL_IDLE_MS, 10)
        : 300000,
      acquireTimeoutMillis: process.env.DB_POOL_ACQUIRE_TIMEOUT_MS
        ? parseInt(process.env.DB_POOL_ACQUIRE_TIMEOUT_MS, 10)
        : 8000,
    },
    // Azure SQL Serverless can be *paused* after a period of inactivity —
    // the first connection after a pause has to wait for it to resume,
    // which can take well over the mssql/tedious default of 15s. Give it
    // real headroom (overridable via env for local SQL Server Express,
    // which reconnects instantly and doesn't need this).
    connectionTimeout: process.env.DB_CONNECT_TIMEOUT_MS
      ? parseInt(process.env.DB_CONNECT_TIMEOUT_MS, 10)
      : 45000,
    requestTimeout: process.env.DB_REQUEST_TIMEOUT_MS
      ? parseInt(process.env.DB_REQUEST_TIMEOUT_MS, 10)
      : 45000,
    // update 45: by default mssql 12 runs an extra "SELECT 1" on the connection EVERY time a query borrows
    // one from the pool, so every query cost two trips to the database. With Render and Azure SQL far
    // apart that doubled the time of every API call. "socket" checks that the connection is logged in
    // and its socket is open, without a query. A connection that died is still thrown away (pool
    // "error" handler below). DB_VALIDATE_CONNECTION=sql brings the old behaviour back.
    validateConnection: validateMode(process.env.DB_VALIDATE_CONNECTION),
  };
}

const { validateMode } = require("../utils/dbTuning"); // update 45

// =========================================================
// CONNECTION POOL — reconnects on demand instead of caching
// one dead promise forever.
//
// The old version connected once at startup and cached that single
// Promise. If that first attempt failed (e.g. an Azure SQL Serverless
// database that was paused), every future request kept awaiting the
// same already-rejected Promise and failed instantly — even long
// after the database had woken back up. Only a full process restart
// would recover.
//
// LazyPool fixes that: it's a "thenable" (implements .then/.catch/
// .finally) so existing call sites that do `await poolPromise` keep
// working unchanged, but every await re-checks the pool's live
// `.connected` state and reconnects if needed, instead of trusting a
// stale cached Promise.
// =========================================================
class LazyPool {
  constructor(cfg, meta = {}) {
    this._config = cfg;
    this._pool = null; // a connected ConnectionPool, once we have one
    this._connecting = null; // in-flight connect attempt, if any
    this.meta = meta; // update 52: { source: "env" | "catalog", name }
    this.lastUsed = 0; // update 52: for closing pools nobody used for a while
  }

  /* update 52: true while a live pool (open connections) exists */
  isOpen() {
    return !!(this._pool && this._pool.connected);
  }

  /* update 52: close the connections; the next request opens them again. */
  async close() {
    const p = this._pool;
    this._pool = null;
    if (p) await p.close().catch(() => {});
  }

  _connect() {
    this.lastUsed = Date.now();
    // Already connected and healthy — reuse it.
    if (this._pool && this._pool.connected) {
      return Promise.resolve(this._pool);
    }

    // A connect attempt is already in flight — piggyback on it instead
    // of opening a second pool concurrently.
    if (this._connecting) return this._connecting;

    this._connecting = new sql.ConnectionPool(this._config)
      .connect()
      .then((pool) => {
        console.log("✅ SQL Server Connected");
        this._pool = pool;
        this._connecting = null;

        // If the pool drops later (DB restarts, network blip, the
        // Azure DB auto-pausing again), forget it so the *next*
        // request reconnects instead of reusing a dead pool.
        pool.on("error", (err) => {
          console.error("⚠️ SQL pool error:", err.message);
          // Only throw the pool away when it is really disconnected. An
          // "operation timed out" error is just a request that waited too long
          // for a free connection (pool busy); the pool itself is still fine.
          // Discarding it anyway abandoned up to 50 live connections (never
          // closed) and opened a brand-new pool in the middle of the load —
          // which is what made one slow spell snowball into repeated timeouts.
          if (!pool.connected) {
            if (this._pool === pool) this._pool = null;
            pool.close().catch(() => {});
          }
        });

        return pool;
      })
      .catch((err) => {
        console.error("❌ DB Connection Failed:", err.message);
        this._connecting = null;
        throw err;
      });

    return this._connecting;
  }

  then(onFulfilled, onRejected) {
    return this._connect().then(onFulfilled, onRejected);
  }
  catch(onRejected) {
    return this._connect().catch(onRejected);
  }
  finally(onFinally) {
    return this._connect().finally(onFinally);
  }
}

// =========================================================
// TENANT REGISTRY
// "default" (the plain DB_* vars) always exists. Anything listed in
// DB_TENANTS gets its own LazyPool, built from that tenant's
// DB_*_<KEY> overrides. A tenant with incomplete config is skipped
// (logged, not thrown) so one bad tenant can't take the whole app
// down — it just won't be checked during login.
// =========================================================
const tenantKeys = [
  "default",
  ...String(process.env.DB_TENANTS || "")
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean),
];
const uniqueTenantKeys = [...new Set(tenantKeys)];

const pools = {}; // tenantKey -> LazyPool

const claimedDatabases = new Map(); // "server|port|database" -> tenant key that owns it
for (const key of uniqueTenantKeys) {
  const cfg = buildConfig(key);
  // A non-default tenant MUST name its own database. envFor() falls back to the
  // plain DB_* values, so a tenant with no DB_NAME_<KEY> used to silently
  // connect to the DEFAULT database and read/write another school's data.
  if (key !== "default") {
    const nameVar = `DB_NAME_${key.toUpperCase()}`;
    if (!process.env[nameVar]) {
      console.error(`❌ Tenant "${key}" has no ${nameVar}. Refusing to fall back to the default database. Skipping this tenant.`);
      continue;
    }
  }
  if (cfg.user && cfg.password && cfg.server && cfg.database) {
    const dbId = `${String(cfg.server).toLowerCase()}|${cfg.port}|${String(cfg.database).toLowerCase()}`;
    if (claimedDatabases.has(dbId)) {
      console.error(`❌ Tenant "${key}" points at the same database as tenant "${claimedDatabases.get(dbId)}" (${cfg.database}). Two schools must never share a database. Skipping "${key}".`);
      continue;
    }
    claimedDatabases.set(dbId, key);
  }
  if (!cfg.user || !cfg.password || !cfg.server || !cfg.database) {
    const label = key === "default" ? "" : `_${key.toUpperCase()}`;
    console.error(
      `❌ Missing DB config for tenant "${key}". Check DB_USER${label}, DB_PASSWORD${label}, DB_SERVER${label}, DB_NAME${label} in your .env file. Skipping this tenant.`
    );
    continue;
  }
  pools[key] = new LazyPool(cfg, { source: "env" });
}

// =========================================================
// VALIDATE ENV — fail fast with a clear message. Only the default
// tenant is required at boot; extra tenants are optional/best-effort.
// =========================================================
if (!pools.default) {
  throw new Error(
    "❌ Missing DB config. Check DB_USER, DB_PASSWORD, DB_SERVER, DB_NAME in your .env file."
  );
}

/**
 * Get the LazyPool for a tenant key ("default", "eregi", ...).
 * Unknown/omitted keys fall back to "default" so old callers and
 * old JWTs (minted before multi-tenant support existed) keep working.
 */
function getPool(tenantKey) {
  const key = String(tenantKey || "default").toLowerCase();
  return pools[key] || pools.default;
}

/** True only when this exact tenant key has a working DB config. */
function hasTenant(tenantKey) {
  return Object.prototype.hasOwnProperty.call(pools, String(tenantKey || "default").toLowerCase());
}

/** All tenant keys that actually have a working DB config, "default" first. */
function listTenantKeys() {
  return Object.keys(pools);
}

/* =========================================================
   UPDATE 52 — SCHOOLS ADDED WHILE THE SERVER RUNS + IDLE POOLS
   Schools kept in the central school list (utils/tenancy) are added here
   at boot and whenever the list changes, without a restart. With
   thousands of schools most pools sit idle, so a pool nobody used for
   DB_POOL_CLOSE_IDLE_MS (default 10 minutes) is closed, and no more than
   DB_MAX_OPEN_POOLS (default 300) stay open; the next request simply
   reconnects. The "default" pool is never closed.
========================================================= */
const TENANT_KEY_RE = /^[a-z][a-z0-9_]{1,39}$/;

function addTenant(tenantKey, cfg, meta = {}) {
  const key = String(tenantKey || "").toLowerCase();
  if (!TENANT_KEY_RE.test(key)) throw new Error(`Invalid school key "${tenantKey}"`);
  if (pools[key] && (pools[key].meta || {}).source !== "catalog") throw new Error(`School "${key}" is already set in the environment`);
  if (!cfg || !cfg.server || !cfg.database || !cfg.user || !cfg.password) throw new Error(`School "${key}" has no complete database settings`);
  // update 53: a mini school lives in its own SQL schema of its parent's database (meta.schema),
  // reached through its own database user, so it does not "share" the parent's tables.
  const dbId = `${String(cfg.server).toLowerCase()}|${cfg.port || 1433}|${String(cfg.database).toLowerCase()}${meta.schema ? `|schema:${meta.schema}` : ""}`;
  const owner = claimedDatabases.get(dbId);
  if (owner && owner !== key) throw new Error(`School "${key}" points at the same database as "${owner}" (${cfg.database}). Two schools must never share a database.`);
  const old = pools[key];
  if (old) {
    const same = JSON.stringify(old._config) === JSON.stringify(cfg);
    if (same) { old.meta = { ...old.meta, ...meta, source: "catalog" }; return old; }
    old.close();
    for (const [id, k] of claimedDatabases) if (k === key) claimedDatabases.delete(id);
  }
  claimedDatabases.set(dbId, key);
  pools[key] = new LazyPool(cfg, { ...meta, source: "catalog" });
  return pools[key];
}

/* Only schools from the central list can be removed (never "default" or an env school). */
function removeTenant(tenantKey) {
  const key = String(tenantKey || "").toLowerCase();
  const p = pools[key];
  if (!p || key === "default" || (p.meta || {}).source !== "catalog") return false;
  p.close();
  delete pools[key];
  for (const [id, k] of claimedDatabases) if (k === key) claimedDatabases.delete(id);
  return true;
}

/* update 53: a copy of a school's connection settings (a mini school connects like its parent). */
function tenantConfig(tenantKey) {
  const p = pools[String(tenantKey || "default").toLowerCase()];
  return p && p._config ? JSON.parse(JSON.stringify(p._config)) : null;
}

function tenantMeta(tenantKey) {
  const p = pools[String(tenantKey || "default").toLowerCase()];
  return p ? { source: "env", ...(p.meta || {}), open: p.isOpen(), lastUsed: p.lastUsed || null } : null;
}

function openPoolCount() {
  return Object.values(pools).filter((p) => p.isOpen()).length;
}

async function closeIdlePools({ now = Date.now(), idleMs = 600000, maxOpen = 300, minIdleForLru = 120000 } = {}) {
  const closed = [];
  const open = Object.entries(pools).filter(([k, p]) => k !== "default" && p.isOpen());
  for (const [k, p] of open) if (now - (p.lastUsed || 0) > idleMs) { closed.push(k); await p.close(); }
  let still = open.filter(([k]) => !closed.includes(k)).sort((a, b) => (a[1].lastUsed || 0) - (b[1].lastUsed || 0));
  let count = openPoolCount();
  for (const [k, p] of still) {
    if (count <= maxOpen) break;
    if (now - (p.lastUsed || 0) < minIdleForLru) break; // never cut a pool that is in use right now
    closed.push(k); await p.close(); count--;
  }
  return closed;
}

const intEnv = (n, d) => (process.env[n] && !isNaN(parseInt(process.env[n], 10)) ? parseInt(process.env[n], 10) : d);
if (process.env.NODE_ENV !== "test") {
  setInterval(() => {
    closeIdlePools({ idleMs: intEnv("DB_POOL_CLOSE_IDLE_MS", 600000), maxOpen: intEnv("DB_MAX_OPEN_POOLS", 300) })
      .then((c) => { if (c.length) console.log(`[db] closed ${c.length} idle school pool(s)`); })
      .catch(() => {});
  }, 60000).unref();
}

module.exports = {
  sql,
  poolPromise: pools.default, // backward-compatible: existing single-tenant call sites are untouched
  getPool,
  listTenantKeys,
  hasTenant,
  // update 52
  buildConfig,
  addTenant,
  removeTenant,
  tenantMeta,
  tenantConfig, // update 53
  openPoolCount,
  closeIdlePools,
  TENANT_KEY_RE,
  LazyPool,
};
