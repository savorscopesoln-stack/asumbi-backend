/* Update 52 — scaling step 1 + 2: the central school list (schools added without Render variables or a
   restart, idle pools closed, a school's tables created on first use) and the login directory
   (username -> school, so sign-in asks one school instead of every school). */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u52Tenancy.test.js");
const express = require("express");
const fs = require("fs");
const path = require("path");
const D = require("../config/db");
const C = require("../utils/tenancy/catalog");
const SECRET = require("../utils/tenancy/secret");
const LL = require("../utils/loginLookup");
const { createRegistry } = require("../utils/tenancy/registry");
const createRouter = require("../routes/schoolsRegistry");

const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");
const sql = { NVarChar: (n) => ({ type: "nvarchar", n }) };
const quiet = { log() {}, warn() {}, error() {} };

/* fake school databases: { key: { Users:[{id,username,password}], Students:[], Teachers:[] } } */
function fakeSchools(schools) {
  const stats = { lookups: {}, usernameReads: 0 };
  const pools = {};
  for (const [k, tables] of Object.entries(schools)) {
    pools[k] = {
      request() {
        const p = {};
        const r = {
          input(n, t, v) { p[n] = v === undefined ? t : v; return r; },
          async query(text) {
            if (text === LL.LOOKUP_SQL) {
              stats.lookups[k] = (stats.lookups[k] || 0) + 1;
              for (const src of ["Users", "Students", "Teachers"]) {
                const hit = (tables[src] || []).find((x) => x.username === p.u);
                if (hit) return { recordset: [{ src, id: hit.id, password: hit.password }] };
              }
              return { recordset: [] };
            }
            if (/UNION ALL/.test(text)) {
              stats.usernameReads++;
              const out = [];
              for (const src of ["Users", "Students", "Teachers"]) for (const x of tables[src] || []) out.push({ username: x.username, src });
              return { recordset: out };
            }
            throw new Error("unexpected query " + text.slice(0, 40));
          },
        };
        return r;
      },
    };
  }
  return { pools, stats };
}

/* a db module stand-in on top of the real config/db functions (no connections are made) */
function fakeDb(schools) {
  const f = fakeSchools(schools);
  const keys = new Set(Object.keys(schools));
  const catalogKeys = new Set();
  return {
    stats: f.stats, schools,
    getPool: async (k) => f.pools[k] || f.pools.default,
    hasTenant: (k) => keys.has(k),
    listTenantKeys: () => [...keys],
    buildConfig: () => ({ user: "envuser", password: "envpass", server: "env.example", database: "envdb", port: 1433, options: { encrypt: true }, pool: { max: 50 } }),
    addTenant: (k, cfg, meta) => { keys.add(k); catalogKeys.add(k); f.pools[k] = f.pools[k] || fakeSchools({ [k]: {} }).pools[k]; f.last = { k, cfg, meta }; return {}; },
    removeTenant: (k) => { catalogKeys.delete(k); return keys.delete(k); },
    tenantMeta: (k) => (keys.has(k) ? { source: catalogKeys.has(k) ? "catalog" : "env", open: false, lastUsed: null } : null),
    openPoolCount: () => 0,
    TENANT_KEY_RE: D.TENANT_KEY_RE,
    _f: f,
  };
}
const bc = async (plain, hash) => hash === "hash:" + plain;

test("config/db: add a school while running, refuse a shared database, remove only list schools", () => {
  const base = D.buildConfig("default");
  D.addTenant("u52_alpha", { ...base, database: "u52_alpha_db" }, { name: "Alpha" });
  assert.ok(D.hasTenant("u52_alpha") && D.listTenantKeys().includes("u52_alpha"));
  assert.strictEqual(D.tenantMeta("u52_alpha").source, "catalog");
  assert.strictEqual(D.tenantMeta("default").source, "env");
  assert.throws(() => D.addTenant("u52_beta", { ...base, database: "U52_ALPHA_DB" }), /never share a database/);
  assert.throws(() => D.addTenant("u52_gamma", { ...base }), /never share a database/, "the default database is taken");
  assert.throws(() => D.addTenant("Bad Key!", { ...base, database: "zz" }), /Invalid school key/);
  assert.throws(() => D.addTenant("default", { ...base, database: "zz" }), /already set in the environment/);
  assert.throws(() => D.addTenant("u52_delta", { ...base, database: "" }), /no complete database settings/);
  assert.strictEqual(D.removeTenant("default"), false, "never the default school");
  assert.strictEqual(D.removeTenant("u52_alpha"), true);
  assert.ok(!D.hasTenant("u52_alpha"));
  D.addTenant("u52_beta", { ...base, database: "u52_alpha_db" });
  assert.ok(D.hasTenant("u52_beta"), "the database is free again after removal");
  D.removeTenant("u52_beta");
});

test("config/db: idle school pools are closed, busiest kept, the default never", async () => {
  const mk = (k, lastUsed) => { const p = D.addTenant(k, { ...D.buildConfig("default"), database: k + "_db" }); p._pool = { connected: true, close: async () => {} }; p.lastUsed = lastUsed; return p; };
  const now = 10_000_000;
  const a = mk("u52_idle", now - 700000), b = mk("u52_busy", now - 1000), c = mk("u52_mid", now - 300000);
  const closed = await D.closeIdlePools({ now, idleMs: 600000, maxOpen: 1000 });
  assert.deepStrictEqual(closed, ["u52_idle"]);
  assert.ok(!a.isOpen() && b.isOpen() && c.isOpen());
  const closed2 = await D.closeIdlePools({ now, idleMs: 600000, maxOpen: D.openPoolCount() - 1 });
  assert.deepStrictEqual(closed2, ["u52_mid"], "over the limit: the longest-unused goes first; one in use right now is kept");
  ["u52_idle", "u52_busy", "u52_mid"].forEach((k) => D.removeTenant(k));
});

test("secret: database passwords are stored encrypted and need TENANT_SECRET_KEY", () => {
  const k = "a-long-enough-secret-key";
  const blob = SECRET.encrypt("P@ss w0rd", k);
  assert.ok(/^v1:/.test(blob) && !blob.includes("P@ss"));
  assert.strictEqual(SECRET.decrypt(blob, k), "P@ss w0rd");
  assert.throws(() => SECRET.decrypt(blob, "another-long-secret-key"));
  assert.throws(() => SECRET.encrypt("x", ""), /TENANT_SECRET_KEY/);
  assert.strictEqual(SECRET.canEncrypt("short"), false);
});

test("catalog SQL: case-sensitive usernames, one row per username per school, idempotent CREATEs", () => {
  const s = C.SCHEMA.join("\n");
  assert.ok(/username NVARCHAR\(200\) COLLATE Latin1_General_100_CS_AS NOT NULL/.test(s));
  assert.ok(/PRIMARY KEY \(username, tenant_key\)/.test(s));
  assert.strictEqual((s.match(/IF OBJECT_ID|IF NOT EXISTS/g) || []).length, 5, "update 53 adds pf_mock_schools + pf_mini_tenants");
  assert.ok(!/db_password\b/.test(s.replace(/db_password_enc/g, "")), "only the encrypted password column");
});

test("registry: schools from the list are added and removed without a restart; suspended refused", async () => {
  const db = fakeDb({ default: {} });
  const cat = C.memoryCatalog();
  const reg = createRegistry({ db, catalog: cat, env: { TENANT_DB_USER: "srv", TENANT_DB_PASSWORD: "pw" }, log: quiet, noTimer: true });
  await cat.saveTenant({ key: "kisumu_day", name: "Kisumu Day", server: "s1.example", port: 1433, database: "kd", status: "active", encrypt: true });
  await cat.saveTenant({ key: "maseno", name: "Maseno", server: "s1.example", port: 1433, database: "ms", status: "suspended", encrypt: true });
  await reg.start();
  assert.ok(db.hasTenant("kisumu_day") && !db.hasTenant("maseno"));
  assert.strictEqual(db._f.last.cfg.user, "srv", "no own login -> the server-wide login");
  assert.strictEqual(db._f.last.cfg.pool.max, 10, "small pool per school");
  assert.strictEqual(db._f.last.cfg.pool.min, 0);
  assert.ok(reg.isSuspended("maseno"));
  assert.strictEqual(await reg.knows("maseno"), false);
  // a school added after start is known on demand
  await cat.saveTenant({ key: "ahero", name: "Ahero", server: "s2.example", port: 1433, database: "ah", status: "active", encrypt: true });
  assert.strictEqual(await reg.knows("ahero"), true);
  // suspended later -> removed from the running server
  await cat.saveTenant({ ...(await cat.getTenant("ahero")), status: "suspended" });
  await reg.refresh();
  assert.ok(!db.hasTenant("ahero") && reg.isSuspended("ahero"));
  assert.ok(db.hasTenant("default"), "Render's schools are never removed");
});

test("registry: a school's own login is decrypted; a school also set in Render keeps Render's settings", async () => {
  const db = fakeDb({ default: {}, asumbi: {} });
  const cat = C.memoryCatalog();
  const env = { TENANT_SECRET_KEY: "a-long-enough-secret-key" };
  const reg = createRegistry({ db, catalog: cat, env, log: quiet, noTimer: true });
  await cat.saveTenant({ key: "own", name: "Own", server: "s.example", database: "own", dbUser: "ownuser", passwordEnc: SECRET.encrypt("ownpw", env.TENANT_SECRET_KEY), status: "active", encrypt: true });
  await cat.saveTenant({ key: "asumbi", name: "Asumbi", server: "x", database: "y", status: "active", encrypt: true });
  await reg.start();
  assert.strictEqual(db._f.last.k, "own");
  assert.strictEqual(db._f.last.cfg.user, "ownuser");
  assert.strictEqual(db._f.last.cfg.password, "ownpw");
  const ov = await reg.overview();
  assert.ok(/Render/.test(ov.schools.find((s) => s.key === "asumbi").problem));
  assert.strictEqual(db.tenantMeta("asumbi").source, "env");
});

test("registry: a new school's tables are created once, on first use, only for list schools", async () => {
  const db = fakeDb({ default: {} });
  const cat = C.memoryCatalog();
  const reg = createRegistry({ db, catalog: cat, env: {}, log: quiet, noTimer: true });
  const made = [];
  reg.setPreparer(async (k) => { made.push(k); });
  await cat.saveTenant({ key: "newsch", name: "New", server: "s", database: "n", status: "active", encrypt: true });
  await reg.start();
  await Promise.all([reg.ready("newsch"), reg.ready("newsch"), reg.ready("default")]);
  await reg.ready("newsch");
  assert.deepStrictEqual(made, ["newsch"]);
});

test("login directory: rebuilt from a school's people, case kept, Users first, stale names removed", async () => {
  const db = fakeDb({ default: {}, a: { Users: [{ id: 1, username: "admin" }], Students: [{ id: 2, username: "Jane.W" }, { id: 3, username: "admin" }], Teachers: [{ id: 4, username: "jane.w" }] } });
  const cat = C.memoryCatalog();
  const reg = createRegistry({ db, catalog: cat, env: {}, log: quiet, noTimer: true, awaitJobs: true });
  const r = await reg.rebuildTenant("a");
  assert.strictEqual(r.total, 3, "admin, Jane.W and jane.w (different usernames)");
  assert.deepStrictEqual(await cat.dirLookup("admin"), [{ tenant: "a", source: "Users" }]);
  assert.deepStrictEqual(await cat.dirLookup("Jane.W"), [{ tenant: "a", source: "Students" }]);
  assert.deepStrictEqual(await cat.dirLookup("JANE.W"), []);
  db.schools.a.Teachers = [];
  const r2 = await reg.rebuildTenant("a");
  assert.strictEqual(r2.removed, 1);
  assert.deepStrictEqual(await cat.dirLookup("jane.w"), []);
  const job = await reg.rebuildAll({ concurrency: 2 });
  assert.strictEqual(job.done, 2); assert.strictEqual(job.errors, 0);
});

/* sign-in with the directory */
function signInSetup(mode = "assist") {
  const db = fakeDb({
    a: { Users: [{ id: 1, username: "admin", password: "hash:a" }] },
    b: { Users: [{ id: 1, username: "admin", password: "hash:b" }], Teachers: [{ id: 7, username: "Mary.K", password: "hash:m" }] },
    c: {}, d: {}, e: {}, f: {},
  });
  const cat = C.memoryCatalog();
  const reg = createRegistry({ db, catalog: cat, env: { LOGIN_DIRECTORY: mode }, log: quiet, noTimer: true });
  const go = (username, password, wantedTenant = "") => LL.signInLookup({ username, password, wantedTenant, keys: db.listTenantKeys(), getPool: db.getPool, sql, directory: reg, compare: bc });
  const asked = () => Object.values(db.stats.lookups).reduce((x, y) => x + y, 0);
  return { db, cat, reg, go, asked };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

test("sign-in: first time asks every school and teaches the directory; next time asks only that school", async () => {
  const t = signInSetup();
  const r1 = await t.go("Mary.K", "m");
  assert.strictEqual(r1.chosen.tenant, "b");
  assert.strictEqual(t.asked(), 6, "not in the directory yet -> every school");
  await tick();
  assert.deepStrictEqual(await t.cat.dirLookup("Mary.K"), [{ tenant: "b", source: "Teachers" }]);
  const r2 = await t.go("Mary.K", "m");
  assert.strictEqual(r2.chosen.tenant, "b"); assert.strictEqual(r2.asked, 1);
  assert.strictEqual(t.asked(), 7, "one query, not six");
  assert.strictEqual(r2.usedDirectory, true);
});

test("sign-in: the unchanged rules — exact case, wrong password 401, same username in two schools picked by password, 409", async () => {
  const t = signInSetup();
  assert.strictEqual((await t.go("mary.k", "m")).status, 401, "capital letters must match");
  await t.reg.rebuildAll({ concurrency: 3 }); await tick(); await tick();
  const before = t.asked();
  assert.strictEqual((await t.go("admin", "b")).chosen.tenant, "b");
  assert.strictEqual((await t.go("admin", "a")).chosen.tenant, "a");
  assert.strictEqual(t.asked() - before, 4, "two schools each time, not six");
  const before2 = t.asked();
  assert.strictEqual((await t.go("admin", "zzz")).status, 401);
  assert.strictEqual(t.asked() - before2, 2, "a wrong password never asks every school");
  t.db.schools.a.Users[0].password = "hash:b";
  assert.strictEqual((await t.go("admin", "b")).status, 409, "same username + password in two schools");
  assert.strictEqual((await t.go("admin", "b", "a")).chosen.tenant, "a", "a chosen school narrows it");
});

test("sign-in: a stale directory entry is removed and every school asked (assist); strict asks only the directory", async () => {
  const t = signInSetup();
  await t.cat.dirRecord("Mary.K", "c", "Teachers"); // wrong school
  const r = await t.go("Mary.K", "m");
  assert.strictEqual(r.chosen.tenant, "b");
  await tick();
  assert.deepStrictEqual(await t.cat.dirLookup("Mary.K"), [{ tenant: "b", source: "Teachers" }]);
  const s = signInSetup("strict");
  assert.strictEqual((await s.go("Mary.K", "m")).status, 401, "strict: not in the directory -> no");
  assert.strictEqual(s.asked(), 0);
  await s.reg.rebuildTenant("b");
  assert.strictEqual((await s.go("Mary.K", "m")).chosen.tenant, "b");
  const off = signInSetup("off");
  assert.strictEqual((await off.go("Mary.K", "m")).chosen.tenant, "b");
  assert.strictEqual(off.asked(), 6); await tick();
  assert.deepStrictEqual(off.cat._dir(), [], "off: nothing written");
});

test("sign-in: when the directory cannot be read, sign-in still works the old way", async () => {
  const t = signInSetup();
  t.cat.dirLookup = async () => { throw new Error("down"); };
  const r = await t.go("Mary.K", "m");
  assert.strictEqual(r.chosen.tenant, "b"); assert.strictEqual(t.asked(), 6);
});

/* Finance › Schools API */
function app(over = {}) {
  const db = fakeDb({ default: {} });
  const cat = C.memoryCatalog();
  const env = { TENANT_SECRET_KEY: "a-long-enough-secret-key", TENANT_DB_USER: "srv", TENANT_DB_PASSWORD: "pw", ...(over.env || {}) };
  const reg = createRegistry({ db, catalog: cat, env, log: quiet, noTimer: true });
  const a = express();
  const role = over.role || "finance";
  a.use("/api/schools-registry", createRouter({
    db, registry: reg, env,
    protect: (req, res, next) => { req.user = { role }; next(); },
    financeOnly: (req, res, next) => (req.user.role === "finance" ? next() : res.status(403).json({ message: "no" })),
    tryConnect: async (cfg) => { if (cfg.database === "bad") throw new Error("Login failed"); return { db: cfg.database, hasUsers: 0, cfg }; },
  }));
  return { a, db, cat, reg };
}
async function call(a, method, url, body) {
  const srv = a.listen(0);
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}${url}`, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  } finally { srv.close(); }
}
const good = { name: "Kisumu Girls", server: "doravo-sql.database.windows.net", database: "kisumu_girls" };

test("Schools API: finance only; add a school; it is live at once; password kept encrypted and never sent back", async () => {
  const t = app();
  assert.strictEqual((await call(app({ role: "admin" }).a, "GET", "/api/schools-registry/desk")).status, 403);
  const r = await call(t.a, "PUT", "/api/schools-registry/desk/kisumu_girls", { ...good, dbUser: "kg", password: "s3cret" });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  assert.ok(t.db.hasTenant("kisumu_girls"), "live without a restart");
  const row = await t.cat.getTenant("kisumu_girls");
  assert.ok(row.passwordEnc && !row.passwordEnc.includes("s3cret"));
  const ov = await call(t.a, "GET", "/api/schools-registry/desk");
  assert.ok(!JSON.stringify(ov.body).includes("s3cret") && !JSON.stringify(ov.body).includes(row.passwordEnc), "no password, not even encrypted");
  const sch = ov.body.schools.find((s) => s.key === "kisumu_girls");
  assert.strictEqual(sch.hasPassword, true); assert.strictEqual(sch.source, "catalog");
  // edit without a password keeps the stored one
  await call(t.a, "PUT", "/api/schools-registry/desk/kisumu_girls", { ...good, name: "Kisumu Girls High", dbUser: "kg" });
  assert.strictEqual((await t.cat.getTenant("kisumu_girls")).passwordEnc, row.passwordEnc);
});

test("Schools API: checks — bad key, Render's keys, shared database, no secret key, suspend and back", async () => {
  const t = app();
  assert.strictEqual((await call(t.a, "PUT", "/api/schools-registry/desk/Bad Key", good)).status, 400);
  assert.strictEqual((await call(t.a, "PUT", "/api/schools-registry/desk/default", good)).status, 409);
  assert.strictEqual((await call(t.a, "PUT", "/api/schools-registry/desk/one", { ...good, server: "" })).status, 400);
  await call(t.a, "PUT", "/api/schools-registry/desk/one", good);
  const clash = await call(t.a, "PUT", "/api/schools-registry/desk/two", { ...good, name: "Two", database: "KISUMU_GIRLS" });
  assert.strictEqual(clash.status, 409); assert.ok(/never share/.test(clash.body.message));
  const envClash = await call(t.a, "PUT", "/api/schools-registry/desk/three", { ...good, server: "env.example", database: "envdb" });
  assert.strictEqual(envClash.status, 409, "the database of a Render school");
  const nokey = app({ env: { TENANT_SECRET_KEY: "" } });
  assert.strictEqual((await call(nokey.a, "PUT", "/api/schools-registry/desk/x1", { ...good, dbUser: "u", password: "p" })).status, 400);
  const sus = await call(t.a, "POST", "/api/schools-registry/desk/one/status", { status: "suspended" });
  assert.strictEqual(sus.status, 200); assert.ok(!t.db.hasTenant("one"));
  assert.strictEqual((await call(t.a, "POST", "/api/schools-registry/desk/default/status", { status: "suspended" })).status, 404);
  await call(t.a, "POST", "/api/schools-registry/desk/one/status", { status: "active" });
  assert.ok(t.db.hasTenant("one"));
});

test("Schools API: test a connection before saving (typed password used, nothing saved)", async () => {
  const t = app({ env: { TENANT_SECRET_KEY: "" } });
  const ok = await call(t.a, "POST", "/api/schools-registry/desk/test", { ...good, dbUser: "u", password: "typed" });
  assert.strictEqual(ok.body.ok, true, JSON.stringify(ok.body));
  assert.deepStrictEqual(await t.cat.listTenants(), []);
  const bad = await call(t.a, "POST", "/api/schools-registry/desk/test", { ...good, database: "bad" });
  assert.strictEqual(bad.body.ok, false); assert.ok(/Login failed/.test(bad.body.message));
});

test("wiring: server uses the registry (on-demand schools, suspended 403, first-use tables), sign-in uses signInLookup", () => {
  const s = read("server.js");
  assert.ok(/const prepareTenantSchema = \(tenantKey\)/.test(s) && /listTenantKeys\(\)\.map\(prepareTenantSchema\)/.test(s));
  assert.ok(/tenantRegistry\.setPreparer\(prepareTenantSchema\)/.test(s));
  assert.ok(/tenantRegistry\.isSuspended\(tenant\)/.test(s) && /status\(403\)/.test(s));
  assert.ok(/!\(await tenantRegistry\.knows\(tenant\)\)/.test(s), "the 503 for an unknown school stays, after asking the list");
  assert.ok(/await tenantRegistry\.ready\(tenant\)/.test(s));
  assert.ok(/tenantRegistry\.start\(\)/.test(s) && /tenantRegistry\.markDirty\(tenant\)/.test(s));
  assert.ok(/\/api\/schools-registry/.test(s));
  const a = read("routes/auth.js");
  assert.ok(/LL\.signInLookup\(/.test(a) && /directory: REG/.test(a));
  assert.ok(fs.existsSync(path.join(__dirname, "..", "scripts", "buildLoginDirectory.js")));
});
