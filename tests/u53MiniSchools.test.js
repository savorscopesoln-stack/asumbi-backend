/* Update 53 — (1) fix: the Doravo Finance account could not open Festive themes (403): /api/festive and
   /api/schools-registry were missing from utils/financeScope.js. (2) fix: "The school list could not be read:
   Incorrect syntax near the keyword 'plan'" (PLAN is a T-SQL keyword). (3) Mock school + MINI SCHOOLS: each
   mini school is a full school with its own key, in its own SQL schema of the mock school's database, made
   by its own database user; removing it drops only that schema, so the mock school is exactly as before. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u53MiniSchools.test.js");
const express = require("express");
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const C = require("../utils/tenancy/catalog");
const M = require("../utils/tenancy/mini");
const IP = require("../utils/institutionProfiles");
const { createRegistry } = require("../utils/tenancy/registry");
const createRouter = require("../routes/schoolsRegistry");
const LL = require("../utils/loginLookup");
const { allowedForFinance, financeScope } = require("../utils/financeScope");
const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");
const quiet = { log() {}, warn() {}, error() {} };

test("fix: Finance can open Festive themes and Schools; still blocked from school data", () => {
  for (const p of ["/api/festive/desk", "/api/festive/desk?date=2026-12-25", "/api/schools-registry/desk", "/api/schools-registry/desk/asumbi/mini"]) assert.ok(allowedForFinance(p), p);
  for (const p of ["/api/students", "/api/festivex", "/api/schools-registryx/desk"]) assert.ok(!allowedForFinance(p), p);
  const tok = jwt.sign({ role: "finance", id: null }, process.env.JWT_SECRET || "doravo_core_secret");
  let passed = false; let code = 0;
  financeScope({ originalUrl: "/api/festive/desk", headers: { authorization: `Bearer ${tok}` } }, { status(c) { code = c; return { json() {} }; } }, () => { passed = true; });
  assert.ok(passed && !code);
});

test("fix: the school list SQL never uses the keyword plan unbracketed", async () => {
  const sqlText = C.SCHEMA.join("\n");
  assert.ok(!/(^|[^[])\bplan\b/.test(sqlText.replace(/--[^\n]*/g, "")), "CREATE TABLE uses [plan]");
  const seen = [];
  const pool = { request() { const r = { input() { return r; }, async query(q) { seen.push(q); return { recordset: [] }; } }; return r; } };
  await C.sqlCatalog(pool).saveTenant({ key: "k1", name: "K", server: "s", database: "d", plan: "basic" });
  assert.ok(!/(^|[^[])\bplan\b/.test(seen[0]), seen[0]);
  assert.ok(/\[plan\]=@pl/.test(seen[0]) && /status, \[plan\], notes\)/.test(seen[0]));
  assert.ok(/pf_mini_tenants/.test(sqlText));
});

test("mini SQL: own user + own schema, denied the parent's tables; removal touches only the mini school", () => {
  assert.strictEqual(M.checkKey("Demo_Primary").key, "demo_primary");
  for (const bad of ["1abc", "a", "has-dash", "default", "dbo", "x'; DROP"]) assert.ok(M.checkKey(bad).error, bad);
  const pw = M.passwordFor("demo1", { JWT_SECRET: "s1" });
  assert.strictEqual(pw, M.passwordFor("demo1", { JWT_SECRET: "s1" }), "derived, never stored");
  assert.notStrictEqual(pw, M.passwordFor("demo2", { JWT_SECRET: "s1" }));
  assert.notStrictEqual(pw, M.passwordFor("demo1", { JWT_SECRET: "s2" }));
  assert.ok(/^[A-Za-z0-9]{30,}$/.test(pw), "safe inside SQL text");
  assert.throws(() => M.passwordFor("demo1", {}));
  const p = M.provisionSql("demo1", pw);
  assert.ok(/CREATE USER \[doravo_mini_demo1\] WITH PASSWORD = ''\w+'', DEFAULT_SCHEMA = \[mini_demo1\]/.test(p));
  assert.ok(/CREATE SCHEMA \[mini_demo1\] AUTHORIZATION \[doravo_mini_demo1\]/.test(p));
  assert.ok(/DENY CONTROL, SELECT, INSERT, UPDATE, DELETE[^;]*ON SCHEMA::\[dbo\] TO \[doravo_mini_demo1\]/.test(p));
  assert.ok(!/(INSERT INTO|UPDATE|DELETE FROM|DROP TABLE)\s+\[?dbo/i.test(p));
  const d = M.dropSql("demo1");
  assert.ok(/@s sysname = N'mini_demo1'/.test(d) && /schema_id = @sid/.test(d) && /DROP USER \[doravo_mini_demo1\]/.test(d));
  assert.ok(!/dbo/i.test(d), "never names the parent's schema");
  assert.ok(d.indexOf("sys.foreign_keys") < d.indexOf("DROP TABLE"), "foreign keys first");
  const c = M.copyTableSql("mini_demo1", "Students", ["id", "name"], true);
  assert.ok(/SET IDENTITY_INSERT \[mini_demo1\]\.\[Students\] ON;\nINSERT INTO \[mini_demo1\]\.\[Students\] \(\[id\], \[name\]\) SELECT \[id\], \[name\] FROM \[dbo\]\.\[Students\];/.test(c), "reads dbo, writes only the mini schema");
  assert.ok(/permission|login/i.test(M.explain(new Error("User does not have permission to perform this action. CREATE USER"))));
});

test("the app never names the dbo schema, so a mini school's queries stay in its own schema", () => {
  const dirs = ["routes", "utils", "services", "controllers", "config", "middleware", "models"];
  const bad = [];
  const walk = (d) => { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else if (f.endsWith(".js") && !p.endsWith(path.join("tenancy", "mini.js"))) { const s = fs.readFileSync(p, "utf8"); if (/\bdbo\.|\[dbo\]/.test(s)) bad.push(p); } } };
  for (const d of dirs) if (fs.existsSync(path.join(__dirname, "..", d))) walk(path.join(__dirname, "..", d));
  if (/\bdbo\./.test(read("server.js"))) bad.push("server.js");
  assert.deepStrictEqual(bad, []);
});

test("db: a mini school may use its parent's database only through its own schema", () => {
  const D = require("../config/db");
  const base = D.buildConfig("default");
  assert.throws(() => D.addTenant("zz_twin", { ...base, user: "u", password: "p" }, {}), /share a database/);
  D.addTenant("zz_mini", { ...base, user: "doravo_mini_zz_mini", password: "p" }, { mini: true, schema: "mini_zz_mini" });
  assert.ok(D.hasTenant("zz_mini") && D.tenantMeta("zz_mini").schema === "mini_zz_mini");
  assert.strictEqual(D.tenantConfig("default").database, base.database);
  assert.ok(D.removeTenant("zz_mini"));
});

/* ---------------- registry: making and removing mini schools ---------------- */
function fakeDb() {
  const pools = { default: { cfg: { server: "srv", database: "db1", user: "admin", password: "pw", options: {}, pool: { max: 50 } }, meta: { source: "env" } } };
  return {
    pools,
    getPool: async (k) => ({ key: k }),
    hasTenant: (k) => !!pools[k],
    listTenantKeys: () => Object.keys(pools),
    tenantMeta: (k) => (pools[k] ? { ...pools[k].meta, open: false } : null),
    tenantConfig: (k) => (pools[k] ? JSON.parse(JSON.stringify(pools[k].cfg)) : null),
    addTenant: (k, cfg, meta) => { pools[k] = { cfg, meta: { ...meta, source: "catalog" } }; },
    removeTenant: (k) => { const had = !!pools[k] && k !== "default"; delete pools[k]; return had; },
    buildConfig: () => pools.default.cfg,
    openPoolCount: () => 0,
    TENANT_KEY_RE: /^[a-z][a-z0-9_]{1,39}$/,
  };
}
function setup({ failProvision = false } = {}) {
  const db = fakeDb();
  const calls = [];
  const catalog = C.memoryCatalog();
  const miniOps = {
    provision: async (pool, key) => { calls.push(["provision", pool.key, key]); if (failProvision) throw new Error("User does not have permission to perform this action. CREATE USER"); },
    count: async () => 120,
    clone: async (pool, key) => { calls.push(["clone", pool.key, key]); return { tablesAdded: 3, columnsAdded: 2, problems: [] }; },
    copy: async ({ key, parentCfg, onProgress }) => { calls.push(["copy", key, parentCfg.database]); onProgress({ done: 1, total: 2 }); return { tables: 2, rows: 10, problems: [] }; },
    customise: async (pool, m) => calls.push(["customise", pool.key, m.type, m.name]),
    masterAdmin: async (pool, key) => calls.push(["master", pool.key, key]),
    starterAdmin: async (pool) => { calls.push(["starter", pool.key]); return true; }, markSetup: async () => {},
    drop: async (pool, key) => calls.push(["drop", pool.key, key]),
    afterChange: () => {},
  };
  const reg = createRegistry({ db, catalog, env: { JWT_SECRET: "s" }, log: quiet, noTimer: true, miniOps, removeDelayMs: 0 });
  reg.setPreparer(async (k) => calls.push(["tables", k]));
  return { db, reg, calls, catalog };
}

test("make a mini school: own user, all tables, copy, school type, master admin; connects as its own user", async () => {
  const { db, reg, calls } = setup();
  await reg.start();
  await assert.rejects(reg.createMini({ parent: "default", key: "demo1", name: "Demo", type: "primary" }), /mock school first/);
  await reg.setMock("default", true, "fin");
  await assert.rejects(reg.createMini({ parent: "default", key: "default", name: "D", type: "primary" }), /cannot be used/);
  const m = await reg.createMini({ parent: "default", key: "Demo1", name: "Demo Primary", type: "primary", by: "fin", wait: true });
  assert.strictEqual(m.status, "ready", m.message);
  assert.deepStrictEqual(calls.map((c) => c[0]), ["provision", "tables", "clone", "copy", "customise", "master"]);
  assert.deepStrictEqual(calls[0], ["provision", "default", "demo1"], "made by the parent's connection");
  assert.deepStrictEqual(calls[2], ["clone", "default", "demo1"], "the rest of the parent's layout, by the parent's connection");
  assert.deepStrictEqual(calls[4], ["customise", "demo1", "primary", "Demo Primary"], "type set inside the mini school");
  const p = db.pools.demo1;
  assert.strictEqual(p.cfg.user, "doravo_mini_demo1"); assert.strictEqual(p.cfg.database, "db1"); assert.strictEqual(p.cfg.pool.max, 5);
  assert.strictEqual(p.meta.schema, "mini_demo1"); assert.ok(reg.isMini("demo1") && !reg.isMini("default"));
  await assert.rejects(reg.createMini({ parent: "default", key: "demo1", name: "Again", type: "ttc" }), /already used/);
  await assert.rejects(reg.createMini({ parent: "demo1", key: "demo9", name: "Nested", type: "ttc" }), /mock school first|cannot hold/);
  // empty mini school: no copy
  calls.length = 0;
  await reg.createMini({ parent: "default", key: "demo2", name: "Empty IB", type: "ib", copyData: false, wait: true });
  assert.ok(!calls.some((c) => c[0] === "copy"));
  assert.deepStrictEqual(calls.map((c) => c[0]).slice(-2), ["master", "starter"], "an empty mini school gets admin@key");
  assert.deepStrictEqual(calls[calls.length - 1], ["starter", "demo2"], "made inside the mini school");
  // after a restart the list puts ready mini schools back
  delete db.pools.demo1;
  await reg.refresh();
  assert.ok(db.pools.demo1 && db.pools.demo1.cfg.user === "doravo_mini_demo1");
});

test("a failure is shown with words to act on; Try again; a cut-off build is marked after a restart", async () => {
  const { db, reg, catalog } = setup({ failProvision: true });
  await reg.start(); await reg.setMock("default", true);
  const m = await reg.createMini({ parent: "default", key: "demo3", name: "D3", type: "senior", wait: true });
  assert.strictEqual(m.status, "failed");
  assert.ok(/may not create users/.test(m.message), m.message);
  assert.ok(!db.pools.demo3, "not connected");
  await catalog.saveMini({ ...m, key: "demo4", status: "copying" });
  const reg2 = createRegistry({ db, catalog, env: { JWT_SECRET: "s" }, log: quiet, noTimer: true, miniOps: { provision: async () => {}, count: async () => 50, clone: async () => ({ problems: [] }), copy: async () => ({ problems: [] }), customise: async () => {}, masterAdmin: async () => {}, markSetup: async () => {}, afterChange() {} } });
  await reg2.start();
  assert.ok(/restart/.test(reg2.miniOf("demo4").message));
  const again = await reg2.retryMini("demo4", { wait: true });
  assert.strictEqual(again.status, "ready");
});

test("remove: drops only the mini school (parent's connection), disconnects it, forgets it", async () => {
  const { db, reg, calls, catalog } = setup();
  await reg.start(); await reg.setMock("default", true);
  await reg.createMini({ parent: "default", key: "demo5", name: "D5", type: "tvet", wait: true });
  calls.length = 0;
  await reg.removeMini("demo5");
  assert.deepStrictEqual(calls, [["drop", "default", "demo5"]]);
  assert.ok(!db.pools.demo5 && !reg.isMini("demo5"));
  assert.strictEqual((await catalog.listMinis()).length, 0);
  assert.ok(db.pools.default, "the mock school stays");
  await assert.rejects(reg.createMini({ parent: "default", key: "demo5", name: "Again", type: "tvet" }), /after the next restart/, "a removed key waits for a restart");
});

test("structure: the parent's extra tables and columns are duplicated into the mini schema only", async () => {
  const cols = [
    { tbl: "Students", column_id: 1, name: "id", type: "int", is_nullable: false, is_identity: true, seed: "1", incr: "1", tableInMini: 1, columnInMini: 1 },
    { tbl: "Students", column_id: 9, name: "houseColour", type: "nvarchar", max_length: 60, is_nullable: false, def: "(N'red')", collation_name: "SQL_Latin1_General_CP1_CI_AS", tableInMini: 1, columnInMini: 0 },
    { tbl: "Students", column_id: 10, name: "nickname", type: "nvarchar", max_length: -1, is_nullable: false, tableInMini: 1, columnInMini: 0 },
    { tbl: "lazy_table", column_id: 1, name: "id", type: "int", is_nullable: false, is_identity: true, seed: "1", incr: "1", tableInMini: 0, columnInMini: 0 },
    { tbl: "lazy_table", column_id: 2, name: "student_id", type: "int", is_nullable: false, tableInMini: 0, columnInMini: 0 },
    { tbl: "lazy_table", column_id: 3, name: "amount", type: "decimal", precision: 12, scale: 2, is_nullable: false, def: "((0))", tableInMini: 0, columnInMini: 0 },
    { tbl: "lazy_table", column_id: 4, name: "at", type: "datetime2", scale: 7, is_nullable: true, def: "(sysutcdatetime())", tableInMini: 0, columnInMini: 0 },
    { tbl: "pf_tenants", column_id: 1, name: "tenant_key", type: "nvarchar", max_length: 80, is_nullable: false, tableInMini: 0, columnInMini: 0 },
  ];
  const batches = [];
  const pool = { request() { const r = { input() { return r; }, async query(t) {
    if (/sys\.computed_columns/.test(t)) return { recordset: cols };
    if (/sys\.indexes/.test(t)) return { recordset: [
      { tbl: "lazy_table", index_id: 1, name: "PK_lazy", is_primary_key: true, type_desc: "CLUSTERED", col: "id" },
      { tbl: "lazy_table", index_id: 2, name: "IX_lazy_student", is_primary_key: false, is_unique: false, type_desc: "NONCLUSTERED", col: "student_id", filter_definition: "([student_id]>(0))" },
      { tbl: "lazy_table", index_id: 2, name: "IX_lazy_student", is_primary_key: false, is_unique: false, type_desc: "NONCLUSTERED", col: "amount", is_included_column: true }] };
    if (/sys\.check_constraints/.test(t)) return { recordset: [{ tbl: "lazy_table", name: "CK_lazy_amount", definition: "([amount]>=(0))" }] };
    if (/sys\.foreign_keys/.test(t)) return { recordset: [{ object_id: 7, name: "FK_lazy_student", tbl: "lazy_table", ref: "Students", onDelete: "CASCADE", onUpdate: "NO_ACTION", col: "student_id", refCol: "id" }] };
    return { recordset: [] };
  }, async batch(t) { batches.push(t); return { rowsAffected: [0] }; } }; return r; } };
  const out = await M.cloneStructure({ pool, sql: require("mssql"), key: "demo1" });
  assert.deepStrictEqual([out.tablesAdded, out.columnsAdded, out.problems], [1, 2, []]);
  const all = batches.join("\n");
  assert.ok(/CREATE TABLE \[mini_demo1\]\.\[lazy_table\] \(\n  \[id\] int IDENTITY\(1, 1\) NOT NULL,\n  \[student_id\] int NOT NULL,\n  \[amount\] decimal\(12, 2\) NOT NULL DEFAULT \(\(0\)\),\n  \[at\] datetime2\(7\) NULL DEFAULT \(sysutcdatetime\(\)\)\n\);/.test(all), all);
  assert.ok(/ALTER TABLE \[mini_demo1\]\.\[Students\] ADD \[houseColour\] nvarchar\(30\) COLLATE SQL_Latin1_General_CP1_CI_AS NOT NULL DEFAULT \(N'red'\) WITH VALUES;/.test(all));
  assert.ok(/ADD \[nickname\] nvarchar\(MAX\) NULL;/.test(all), "NOT NULL without a default is added as NULL");
  assert.ok(/ADD CONSTRAINT \[PK_lazy\] PRIMARY KEY CLUSTERED \(\[id\]\);/.test(all));
  assert.ok(/CREATE NONCLUSTERED INDEX \[IX_lazy_student\] ON \[mini_demo1\]\.\[lazy_table\] \(\[student_id\]\) INCLUDE \(\[amount\]\) WHERE \(\[student_id\]>\(0\)\);/.test(all));
  assert.ok(/CHECK \(\[amount\]>=\(0\)\)/.test(all));
  assert.ok(/FOREIGN KEY \(\[student_id\]\) REFERENCES \[mini_demo1\]\.\[Students\] \(\[id\]\) ON DELETE CASCADE ON UPDATE NO ACTION;/.test(all));
  assert.ok(!/pf_tenants/.test(all), "platform tables are never duplicated");
  assert.ok(!/(CREATE TABLE|ALTER TABLE|INDEX \[[^\]]+\] ON)\s+\[?dbo/i.test(all), "nothing is written to the parent");
});

test("school type step makes the SchoolSettings columns first (the 'Invalid column name institutionOptions' report)", async () => {
  const { reg } = setup();
  const seen = [];
  const pool = { request() { const r = { input() { return r; }, async query(t) { seen.push(t); return { recordset: [], rowsAffected: [1] }; }, async batch(t) { seen.push(t); return { recordset: [] }; } }; return r; } };
  const real = createRegistry({ db: fakeDb(), catalog: C.memoryCatalog(), env: { JWT_SECRET: "s" }, log: quiet, noTimer: true });
  await real._miniOps.customise(pool, { key: "zz_mini_type", type: "junior", name: "Demo Junior", motto: "Go" });
  const add = seen.findIndex((t) => /ALTER TABLE SchoolSettings ADD institutionOptions/.test(t));
  const upd = seen.findIndex((t) => /UPDATE SchoolSettings SET institutionType = @t, institutionOptions = @o/.test(t));
  assert.ok(add >= 0 && upd > add, `storage first (${add}) then the update (${upd})`);
  assert.ok(reg);
});

test("empty mini school: admin@key with password 123456, added once; copied schools keep their own accounts", async () => {
  const bcrypt = require("bcryptjs");
  const M = require("../utils/tenancy/mini");
  assert.deepStrictEqual({ ...M.STARTER_ADMIN }, { username: "admin", password: "123456" });
  const seen = [];
  const pool = { request() { const ins = {}; const r = { input(k, _t, v) { ins[k] = v; return r; }, async query(t) { seen.push({ t, ins }); return { recordset: [{ added: 1 }] }; } }; return r; } };
  const real = createRegistry({ db: fakeDb(), catalog: C.memoryCatalog(), env: { JWT_SECRET: "s" }, log: quiet, noTimer: true });
  assert.strictEqual(await real._miniOps.starterAdmin(pool), true);
  assert.ok(/IF COL_LENGTH\('Users', 'mustChangePassword'\) IS NULL ALTER TABLE Users ADD mustChangePassword BIT/.test(seen[0].t) && /COL_LENGTH\('Users', 'permissions'\) IS NULL ALTER TABLE Users ADD permissions/.test(seen[0].t), "Users columns are made first");
  const { t, ins } = seen[1];
  assert.ok(/IF NOT EXISTS \(SELECT 1 FROM Users WHERE username = @u\)/.test(t), "never overwrites an admin that is already there");
  assert.ok(/INSERT INTO Users \(username, role, email, password, mustChangePassword, permissions\) VALUES \(@u, 'admin', NULL, @h, 0, NULL\)/.test(t));
  assert.ok(!/UPDATE/i.test(t), "a retry never resets a changed password");
  assert.strictEqual(ins.u, "admin");
  assert.ok(await bcrypt.compare("123456", ins.h), "stored hashed");
  // copied mini school: no starter account
  const { reg, calls } = setup();
  await reg.start(); await reg.setMock("default", true);
  await reg.createMini({ parent: "default", key: "demo5", name: "Copied", type: "primary", wait: true });
  assert.ok(!calls.some((c) => c[0] === "starter"));
  // older empty mini schools get it after a restart
  const db = fakeDb(); const catalog = C.memoryCatalog(); const got = [];
  await catalog.saveMini({ key: "old1", parent: "default", name: "Old", type: "ib", copyData: false, status: "ready" });
  await catalog.saveMini({ key: "old2", parent: "default", name: "Old2", type: "ib", copyData: true, status: "ready" });
  const reg3 = createRegistry({ db, catalog, env: { JWT_SECRET: "s" }, log: quiet, noTimer: true, miniOps: { starterAdmin: async (p) => { got.push(p.key); return true; }, markSetup: async () => {} } });
  await reg3.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepStrictEqual(got, ["old1"]);
  // the screen tells Finance how to sign in
  const ui = require("fs").readFileSync(require("path").join(__dirname, "../../frontend/src/components/schools/MiniSchoolsPanel.jsx"), "utf8");
  assert.ok(/admin@\{m\.key\}<\/b>, password <b>123456/.test(ui));
});

test("Password Reset in a mini school: schema reads see only the connection's own schema ('Ambiguous column name id' report)", () => {
  const src = require("fs").readFileSync(require("path").join(__dirname, "../server.js"), "utf8");
  const reads = src.match(/FROM INFORMATION_SCHEMA\.[A-Z_]+[\s\S]{0,700}?`\)/g) || [];
  assert.strictEqual(reads.length, 3);
  for (const r of reads) assert.ok(/\$\{OWN_TABLE\("(TC\.)?TABLE_SCHEMA", "(TC\.)?TABLE_NAME"\)\}/.test(r), r);
  // the same table "FROM Users" uses: default schema first, then dbo (a school whose login has another default schema keeps working)
  assert.ok(src.includes("const OWN_TABLE = (schemaCol, nameCol) => `OBJECT_ID(QUOTENAME(${schemaCol}) + N'.' + QUOTENAME(${nameCol})) = OBJECT_ID(QUOTENAME(${nameCol}))`;"));
  assert.ok(/WHERE t\.name = @table AND t\.object_id = OBJECT_ID\(QUOTENAME\(t\.name\)\)/.test(src));
  assert.ok(!/const key = `\$\{table\}`;/.test(src), "schema caches are per connection, not shared by every school");
  // every "does this table / index exist" check is limited to the connection's schema
  const glob = require("child_process").execSync("grep -rl --include=*.js -e sysobjects -e sys.indexes routes utils controllers server.js", { cwd: require("path").join(__dirname, "..") }).toString().split("\n").filter(Boolean);
  for (const f of glob) {
    if (/tenancy\/mini\.js$/.test(f)) continue;
    const t = require("fs").readFileSync(require("path").join(__dirname, "..", f), "utf8");
    assert.ok(!/FROM sysobjects WHERE name=/.test(t), `${f}: sysobjects without id=OBJECT_ID(QUOTENAME(name))`);
    assert.ok(!/FROM sys\.indexes\s+WHERE name/.test(t), `${f}: sys.indexes without the table check`);
    for (const m of t.matchAll(/FROM sysobjects WHERE ([^'"`]*?)name=/g)) assert.strictEqual(m[1], "id=OBJECT_ID(QUOTENAME(name)) AND ", f);
    assert.ok(!/SCHEMA_ID\(\)|SCHEMA_NAME\(\)/.test(t), `${f}: plain schema check would miss dbo tables for a login with another default schema`);
  }
});

/* ---------------- Finance › Schools › Mini schools API ---------------- */
async function call(a, method, url, body) {
  const srv = a.listen(0);
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}${url}`, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  } finally { srv.close(); }
}
test("API: type the key to mark; make (202); list with progress; remove needs the mini key; unmark only when empty", async () => {
  const { db, reg } = setup();
  await reg.start();
  const a = express();
  a.use("/api/schools-registry", createRouter({ db, registry: reg, env: {}, protect: (req, res, next) => { req.user = { role: "finance", username: "fin" }; next(); }, financeOnly: (q, r, n) => n() }));
  const U = "/api/schools-registry/desk/default";
  assert.strictEqual((await call(a, "POST", `${U}/mini`, { key: "d1", name: "X", type: "primary" })).status, 409);
  assert.strictEqual((await call(a, "POST", `${U}/mock`, { on: true, confirm: "defaul" })).status, 400);
  assert.strictEqual((await call(a, "POST", `${U}/mock`, { on: true, confirm: "Default" })).status, 200);
  assert.strictEqual((await call(a, "POST", `${U}/mini`, { key: "d1", name: "X", type: "kindergarten" })).status, 400);
  const mk = await call(a, "POST", `${U}/mini`, { key: "d1", name: "Demo One", type: "junior", motto: "Go" });
  assert.strictEqual(mk.status, 202, JSON.stringify(mk.body));
  await new Promise((r) => setTimeout(r, 20));
  const g = await call(a, "GET", `${U}/mini`);
  assert.deepStrictEqual(g.body.types.map((t) => t.key), IP.TYPE_KEYS);
  assert.strictEqual(g.body.schools[0].status, "ready");
  assert.strictEqual((await call(a, "GET", "/api/schools-registry/desk/d1/mini")).status, 404, "a mini school is not a parent");
  assert.strictEqual((await call(a, "POST", `${U}/mock`, { on: false, confirm: "default" })).status, 409);
  assert.strictEqual((await call(a, "POST", `${U}/mini/d1/remove`, { confirm: "demo one" })).status, 400);
  const rm = await call(a, "POST", `${U}/mini/d1/remove`, { confirm: "d1" });
  assert.strictEqual(rm.status, 200); assert.ok(/exactly as it was/.test(rm.body.message));
  assert.strictEqual((await call(a, "POST", `${U}/mock`, { on: false, confirm: "default" })).status, 200);
});

test("sign-in: mini schools only with username@key; plain usernames never reach them", async () => {
  const asked = [];
  const pool = (tenant) => ({ request() { const r = { input() { return r; }, async query() { asked.push(tenant); return { recordset: [{ src: "Students", id: 1, password: "h" }] }; } }; return r; } });
  const directory = { mode: () => "assist", lookup: async () => ["default", "demo1"], forget() {}, record() {} };
  const out = await LL.signInLookup({ username: "amina", password: "p", keys: ["default"], getPool: async (t) => pool(t), sql: require("mssql"), directory, compare: async () => true });
  assert.strictEqual(out.chosen.tenant, "default");
  assert.deepStrictEqual(asked, ["default"], "the directory's mini school is not asked");
  const s = read("routes/auth.js");
  assert.ok(/REG\.isMini\(username\.slice\(at \+ 1\)\.toLowerCase\(\)\)/.test(s));
  assert.ok(/listTenantKeys\(\)\.filter\(\(k\) => k === wantedTenant \|\| !REG\.isMini\(k\) \|\| \(REG\.isShared && REG\.isShared\(k\)\)\)/.test(s), "trial mini schools still need @key (update 57: shared schools do not)");
});

test("Finance desk has the Mini schools screen", () => {
  const fe = path.join(__dirname, "..", "..", "frontend", "src", "components", "schools", "MiniSchoolsPanel.jsx");
  if (!fs.existsSync(fe)) return;
  const d = fs.readFileSync(fe, "utf8");
  assert.ok(/\/mock`/.test(d) && /\/mini`/.test(d) && /\/remove`/.test(d) && /\/retry`/.test(d) && /@\$\{/.test(d));
});
