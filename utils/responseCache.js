/* =========================================================
   responseCache — short-lived, per-school cache for hot READ endpoints.

   WHY: dashboards, pickers and report screens ask for the same unchanging lists over and
   over (subjects, school settings, student lists, stats…). Each ask cost a database round
   trip — which on Azure SQL Serverless / small tiers is the slowest part of a request.

   HOW:
     app.get("/api/subjects", protect, cacheResponse({ ttl: 60 }), handler)
   Put it AFTER the auth middleware, never before — a cached body is only ever sent to a
   request that already passed `protect`/`requirePage`.

   CORRECTNESS RULES
     • Key = school (tenant) + role + user (unless `shared`) + full URL incl. query string.
       One school's data can never be served to another school.
     • ANY non-GET request to /api (see invalidateOnWrite, mounted once in server.js) drops
       that school's entire cache, whether it succeeded or not — the same coarse rule on
       purpose: simple, and impossible to forget when a new write route is added.
     • A read that STARTED before a write is never stored (per-school version check), so a
       slow query can't re-cache pre-write data.
     • Only HTTP 200 JSON is stored; bodies over 512 KB are skipped; total memory is capped.
     • TTLs are short (10–60 s) because writes made OUTSIDE this process (a second server
       instance, schedulers, scripts) can't invalidate it. With one instance, writes are
       reflected immediately; otherwise stale for at most the TTL.
     • Kill switch: set RESPONSE_CACHE=off in the environment.

   Observability: every response from a wrapped route carries X-Cache: HIT | MISS.
========================================================= */

const MAX_BODY_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const tenants = new Map();  // tenant -> Map(key -> { at, ttlMs, body })
const versions = new Map(); // tenant -> int, bumped on every invalidation
let totalBytes = 0;

const enabled = () => String(process.env.RESPONSE_CACHE || "").toLowerCase() !== "off";
const tenantOf = (req) => String(req.tenant || "default");
const versionOf = (t) => versions.get(t) || 0;

function dropTenant(t) {
  const m = tenants.get(t);
  if (m) {
    for (const e of m.values()) totalBytes -= e.bytes;
    tenants.delete(t);
  }
}

function evictIfNeeded() {
  // Oldest-first across schools until back under the cap.
  while (totalBytes > MAX_TOTAL_BYTES) {
    let oldest = null;
    for (const [t, m] of tenants) {
      for (const [k, e] of m) if (!oldest || e.at < oldest.e.at) oldest = { t, k, e };
    }
    if (!oldest) break;
    tenants.get(oldest.t).delete(oldest.k);
    totalBytes -= oldest.e.bytes;
  }
}

/* Drop everything cached for one school. */
function invalidateTenant(tenant) {
  const t = String(tenant || "default");
  versions.set(t, versionOf(t) + 1);
  dropTenant(t);
}

function clearAll() {
  for (const t of [...tenants.keys()]) invalidateTenant(t);
}

/* Mount ONCE, after the tenant (DB) middleware: app.use("/api", invalidateOnWrite). */
function invalidateOnWrite(req, res, next) {
  if (!SAFE_METHODS.has(req.method)) {
    const t = tenantOf(req);
    // Bump immediately (reads already in flight must not store pre-write data)…
    versions.set(t, versionOf(t) + 1);
    // …and clear again when the write finishes (reads that ran DURING the write are cleared too).
    res.once("finish", () => invalidateTenant(t));
    res.once("close", () => invalidateTenant(t));
  }
  next();
}

/* ttl in seconds. shared:true = the body doesn't depend on WHICH user asks (only on role). */
function cacheResponse({ ttl = 30, shared = false } = {}) {
  const ttlMs = Math.max(1, ttl) * 1000;
  return function responseCacheMiddleware(req, res, next) {
    if (!enabled() || req.method !== "GET") return next();

    const t = tenantOf(req);
    const who = shared ? "-" : String(req.user?.id ?? "anon");
    const role = String(req.user?.role ?? "anon");
    const mini = req.miniSchool ? `|m${req.miniSchool.id}` : ""; // update 53: a mini school sees its own name/type
    const key = `${role}|${who}${mini}|${req.originalUrl}`;

    const bucket = tenants.get(t);
    const hit = bucket && bucket.get(key);
    if (hit) {
      if (Date.now() - hit.at < hit.ttlMs) {
        res.set("X-Cache", "HIT");
        return res.status(200).type("json").send(hit.body);
      }
      bucket.delete(key);
      totalBytes -= hit.bytes;
    }

    const startVersion = versionOf(t);
    const json = res.json.bind(res);
    res.json = (body) => {
      res.set("X-Cache", "MISS");
      try {
        if (res.statusCode === 200 && versionOf(t) === startVersion) {
          const text = JSON.stringify(body);
          if (typeof text === "string" && text.length <= MAX_BODY_BYTES) {
            let m = tenants.get(t);
            if (!m) { m = new Map(); tenants.set(t, m); }
            const prev = m.get(key);
            if (prev) totalBytes -= prev.bytes;
            m.set(key, { at: Date.now(), ttlMs, body: text, bytes: text.length });
            totalBytes += text.length;
            evictIfNeeded();
          }
        }
      } catch { /* never let caching break a response */ }
      return json(body);
    };
    return next();
  };
}

const _stats = () => ({ tenants: tenants.size, bytes: totalBytes, entries: [...tenants.values()].reduce((n, m) => n + m.size, 0) });

module.exports = { cacheResponse, invalidateOnWrite, invalidateTenant, clearAll, _stats };
