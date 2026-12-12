/* update 67 (sweep after u66): (1) every mini school gives its parent's NOT NULL columns that have no DEFAULT a safe
   default, in its own schema only, so no INSERT anywhere in the app (Students, Teachers, Users, Marks, Attendance,
   e-assessments ...) fails like "Cannot insert the value NULL into column 'yearOfStudy' ... Classes".
   (2) object-name checks (constraints, triggers) are tied to the table, so a mini school never skips its own
   constraint because the parent (dbo) has one of the same name. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u67SweepSafeDefaults.test.js");
const fs = require("fs");
const path = require("path");
const sql = require("mssql");
const M = require("../utils/tenancy/mini");
const C = require("../utils/tenancy/catalog");
const { createRegistry } = require("../utils/tenancy/registry");
const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");
const quiet = { log() {}, warn() {}, error() {}, info() {} };

test("safe default per column: numbers, years, flags, text, dates, ids", () => {
  const d = M.safeDefaultSql;
  assert.strictEqual(d("yearOfStudy", "int"), "(1)");
  assert.strictEqual(d("gradeLevel", "tinyint"), "(1)");
  assert.strictEqual(d("academicYear", "int"), "(YEAR(GETDATE()))");
  assert.strictEqual(d("kcpeMarks", "int"), "(0)");
  assert.strictEqual(d("balance", "decimal"), "(0)");
  assert.strictEqual(d("isActive", "bit"), "(1)");
  assert.strictEqual(d("isDeleted", "bit"), "(0)");
  assert.strictEqual(d("isCurrent", "bit"), "(0)", "never makes every new row the current one");
  assert.strictEqual(d("status", "nvarchar"), "(N'Active')");
  assert.strictEqual(d("stream", "varchar"), "(N'')");
  assert.strictEqual(d("createdAt", "datetime2"), "(GETDATE())");
  assert.strictEqual(d("rowGuid", "uniqueidentifier"), "(NEWID())");
  assert.strictEqual(d("photo", "varbinary"), null, "unknown types are left alone");
  assert.strictEqual(d("shape", "geography"), null);
});

test("the column list: mini schema only; never identity, computed, rowversion, keys, unique or foreign-key columns", () => {
  const q = M.REQUIRED_NO_DEFAULT_SQL;
  assert.ok(/schema_id = SCHEMA_ID\(@s\)/.test(q));
  for (const part of ["is_nullable = 0", "is_identity = 0", "is_computed = 0", "default_object_id = 0", "system_type_id <> 189", "is_primary_key = 1 OR i.is_unique = 1", "sys.foreign_key_columns"]) assert.ok(q.includes(part), part);
  assert.ok(!/dbo/i.test(q));
});

function fakeParent(rows, { failOn = null } = {}) {
  const seen = { inputs: [], batches: [] };
  const pool = {
    seen,
    request() {
      const r = {
        input(k, _t, v) { seen.inputs.push([k, v]); return r; },
        async query() { return { recordset: rows.map((x) => ({ ...x })) }; },
        async batch(b) { if (failOn && b.includes(failOn)) throw new Error("boom"); seen.batches.push(b); return {}; },
      };
      return r;
    },
  };
  return pool;
}

test("adds defaults to the mini schema's tables only; skips platform tables and unknown types; keeps going after an error", async () => {
  const pool = fakeParent([
    { tbl: "Classes", col: "yearOfStudy", type: "int" },
    { tbl: "Students", col: "status", type: "nvarchar" },
    { tbl: "Users", col: "createdAt", type: "datetime" },
    { tbl: "pf_tenants", col: "x", type: "int" },
    { tbl: "Files", col: "blob", type: "varbinary" },
    { tbl: "Marks", col: "term", type: "int" },
  ], { failOn: "[Marks]" });
  const r = await M.addSafeDefaults({ pool, sql, key: "doravoacademy" });
  assert.deepStrictEqual(pool.seen.inputs[0], ["s", "mini_doravoacademy"]);
  assert.strictEqual(r.added, 3);
  assert.strictEqual(r.skipped, 1);
  assert.strictEqual(r.problems.length, 1);
  assert.ok(/Marks\.term: boom/.test(r.problems[0]));
  const all = pool.seen.batches.join("\n");
  assert.ok(all.includes("ALTER TABLE [mini_doravoacademy].[Classes] ADD CONSTRAINT [DF_dv_Classes_yearOfStudy] DEFAULT (1) FOR [yearOfStudy];"));
  assert.ok(all.includes("DEFAULT (N'Active') FOR [status]"));
  assert.ok(!/pf_tenants|blob|dbo/.test(all));
  for (const b of pool.seen.batches) assert.ok(b.startsWith("ALTER TABLE [mini_doravoacademy]."), b);
});

test("names are bracket-safe and fit SQL Server's 128 characters", async () => {
  const pool = fakeParent([{ tbl: "We]ird", col: "c".repeat(200), type: "int" }]);
  await M.addSafeDefaults({ pool, sql, key: "k1" });
  const b = pool.seen.batches[0];
  assert.ok(b.includes("[We]]ird]"));
  const name = /ADD CONSTRAINT \[(.*?)\] DEFAULT/.exec(b)[1];
  assert.ok(name.replace(/\]\]/g, "]").length <= 128, "the real name (without the doubled ]) fits");
});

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

test("a new mini school gets the safe defaults right after its structure, before any data or account is written", async () => {
  const calls = [];
  const miniOps = {
    provision: async () => calls.push("provision"), count: async () => 120,
    clone: async () => { calls.push("clone"); return { problems: [] }; },
    safeDefaults: async (pool, key) => { calls.push(`safe:${pool.key}:${key}`); return { added: 2, skipped: 0, problems: [] }; },
    copy: async () => { calls.push("copy"); return { problems: [] }; },
    customise: async () => calls.push("customise"), masterAdmin: async () => calls.push("master"),
    starterAdmin: async () => { calls.push("starter"); return true; }, markSetup: async () => {}, afterChange() {},
  };
  const reg = createRegistry({ db: fakeDb(), catalog: C.memoryCatalog(), env: { JWT_SECRET: "s" }, log: quiet, noTimer: true, miniOps, removeDelayMs: 0 });
  reg.setPreparer(async () => calls.push("tables"));
  await reg.start();
  await reg.setMock("default", true, "fin");
  const m = await reg.createMini({ parent: "default", key: "demo1", name: "Demo", type: "primary", copyData: true, by: "fin", wait: true });
  assert.strictEqual(m.status, "ready", m.message);
  const i = calls.indexOf("safe:default:demo1");
  assert.ok(i > calls.indexOf("clone") && i < calls.indexOf("copy") && i < calls.indexOf("master"), calls.join(","));
});

test("a failing safe-default step never stops the school from being made", async () => {
  const miniOps = {
    provision: async () => {}, count: async () => 120, clone: async () => ({ problems: [] }),
    safeDefaults: async () => { throw new Error("no rights"); },
    copy: async () => ({ problems: [] }), customise: async () => {}, masterAdmin: async () => {},
    starterAdmin: async () => true, markSetup: async () => {}, afterChange() {},
  };
  const reg = createRegistry({ db: fakeDb(), catalog: C.memoryCatalog(), env: { JWT_SECRET: "s" }, log: quiet, noTimer: true, miniOps, removeDelayMs: 0 });
  reg.setPreparer(async () => {});
  await reg.start();
  await reg.setMock("default", true, "fin");
  const m = await reg.createMini({ parent: "default", key: "demo2", name: "Demo", type: "primary", by: "fin", wait: true });
  assert.strictEqual(m.status, "ready", m.message);
});

test("constraint / trigger checks are tied to their table (a same-named one in dbo is not taken as ours)", () => {
  const src = read("utils/aiMarkingSchema.js") + read("utils/ensureSchema.js");
  const re = /FROM sys\.(check_constraints|foreign_keys|triggers|default_constraints)\s+WHERE\s+name\s*=\s*N?'[^']*'(?!\s+AND\s+(parent_object_id|parent_id)\s*=\s*OBJECT_ID)/g;
  const bad = src.match(re) || [];
  assert.deepStrictEqual(bad, []);
});
