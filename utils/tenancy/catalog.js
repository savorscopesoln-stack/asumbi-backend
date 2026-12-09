/* =========================================================================
   Update 52 — THE CENTRAL SCHOOL LIST (catalogue) + LOGIN DIRECTORY
   Kept in the platform database (CATALOG_DB_TENANT, default "default"):
     pf_tenants          one row per school: key, name, server, database,
                         optional own login (password encrypted), status, plan
     pf_login_directory  username -> school. Usernames are case-sensitive
                         (Latin1_General_100_CS_AS), like sign-in since update 49.
   Schools set in Render's environment (DB_TENANTS) keep working; this list
   adds schools without touching Render and without a restart.
========================================================================= */
const CS = "Latin1_General_100_CS_AS";
const SCHEMA = [
  `IF OBJECT_ID(N'pf_tenants', N'U') IS NULL
  CREATE TABLE pf_tenants (
    tenant_key NVARCHAR(40) NOT NULL PRIMARY KEY,
    name NVARCHAR(160) NOT NULL,
    server NVARCHAR(200) NOT NULL,
    port INT NOT NULL DEFAULT 1433,
    database_name NVARCHAR(128) NOT NULL,
    db_user NVARCHAR(128) NULL,
    db_password_enc NVARCHAR(600) NULL,
    encrypt BIT NOT NULL DEFAULT 1,
    trust_cert BIT NOT NULL DEFAULT 0,
    status NVARCHAR(16) NOT NULL DEFAULT N'active',
    plan NVARCHAR(40) NULL,
    notes NVARCHAR(400) NULL,
    created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME())`,
  `IF OBJECT_ID(N'pf_login_directory', N'U') IS NULL
  CREATE TABLE pf_login_directory (
    username NVARCHAR(200) COLLATE ${CS} NOT NULL,
    tenant_key NVARCHAR(40) NOT NULL,
    source NVARCHAR(16) NOT NULL,
    updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    CONSTRAINT PK_pf_login_directory PRIMARY KEY (username, tenant_key))`,
  `IF OBJECT_ID(N'pf_mock_schools', N'U') IS NULL
  CREATE TABLE pf_mock_schools (
    tenant_key NVARCHAR(40) NOT NULL PRIMARY KEY,
    marked_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    marked_by NVARCHAR(120) NULL)`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_pf_login_directory_tenant' AND object_id = OBJECT_ID(N'pf_login_directory'))
  CREATE INDEX IX_pf_login_directory_tenant ON pf_login_directory (tenant_key)`,
];
const STATUSES = ["active", "suspended"];

const ensured = new WeakSet();
async function ensureCatalogSchema(pool) {
  if (ensured.has(pool)) return;
  for (const q of SCHEMA) await pool.request().query(q);
  ensured.add(pool);
}

const rowOut = (r) => r && ({
  key: r.tenant_key, name: r.name, server: r.server, port: r.port, database: r.database_name,
  dbUser: r.db_user || null, hasPassword: !!r.db_password_enc, passwordEnc: r.db_password_enc || null,
  encrypt: !!r.encrypt, trustCert: !!r.trust_cert, status: r.status, plan: r.plan || null, notes: r.notes || null,
  createdAt: r.created_at, updatedAt: r.updated_at,
});

/* entries: [{ u, s }] for ONE school, already de-duplicated by username */
function sqlCatalog(pool) {
  const sql = require("mssql");
  return {
    async listTenants() {
      return (await pool.request().query("SELECT * FROM pf_tenants ORDER BY name")).recordset.map(rowOut);
    },
    async getTenant(key) {
      return rowOut((await pool.request().input("k", sql.NVarChar(40), key).query("SELECT * FROM pf_tenants WHERE tenant_key = @k")).recordset[0]);
    },
    async saveTenant(t) {
      const q = pool.request()
        .input("k", sql.NVarChar(40), t.key).input("n", sql.NVarChar(160), t.name).input("s", sql.NVarChar(200), t.server)
        .input("p", sql.Int, t.port || 1433).input("d", sql.NVarChar(128), t.database).input("u", sql.NVarChar(128), t.dbUser || null)
        .input("pw", sql.NVarChar(600), t.passwordEnc || null).input("e", sql.Bit, t.encrypt ? 1 : 0).input("tc", sql.Bit, t.trustCert ? 1 : 0)
        .input("st", sql.NVarChar(16), t.status || "active").input("pl", sql.NVarChar(40), t.plan || null).input("no", sql.NVarChar(400), t.notes || null);
      await q.query(`IF EXISTS (SELECT 1 FROM pf_tenants WHERE tenant_key = @k)
        UPDATE pf_tenants SET name=@n, server=@s, port=@p, database_name=@d, db_user=@u, db_password_enc=@pw, encrypt=@e, trust_cert=@tc,
          status=@st, plan=@pl, notes=@no, updated_at=SYSUTCDATETIME() WHERE tenant_key=@k
      ELSE INSERT INTO pf_tenants (tenant_key, name, server, port, database_name, db_user, db_password_enc, encrypt, trust_cert, status, plan, notes)
        VALUES (@k, @n, @s, @p, @d, @u, @pw, @e, @tc, @st, @pl, @no)`);
    },
    async dirLookup(username) {
      const r = await pool.request().input("u", sql.NVarChar(200), username)
        .query(`SELECT tenant_key, source FROM pf_login_directory WHERE username = @u`);
      return r.recordset.map((x) => ({ tenant: x.tenant_key, source: x.source }));
    },
    async dirRecord(username, tenant, source) {
      await pool.request().input("u", sql.NVarChar(200), username).input("t", sql.NVarChar(40), tenant).input("s", sql.NVarChar(16), source)
        .query(`IF EXISTS (SELECT 1 FROM pf_login_directory WHERE username=@u AND tenant_key=@t)
            UPDATE pf_login_directory SET source=@s, updated_at=SYSUTCDATETIME() WHERE username=@u AND tenant_key=@t
          ELSE INSERT INTO pf_login_directory (username, tenant_key, source) VALUES (@u, @t, @s)`);
    },
    async dirForget(username, tenant) {
      await pool.request().input("u", sql.NVarChar(200), username).input("t", sql.NVarChar(40), tenant)
        .query("DELETE FROM pf_login_directory WHERE username=@u AND tenant_key=@t");
    },
    async dirSync(tenant, entries) {
      const r = await pool.request().input("t", sql.NVarChar(40), tenant).input("j", sql.NVarChar(sql.MAX), JSON.stringify(entries))
        .query(`SET NOCOUNT ON;
          DECLARE @src TABLE (username NVARCHAR(200) COLLATE ${CS} NOT NULL PRIMARY KEY, source NVARCHAR(16) NOT NULL);
          INSERT INTO @src (username, source) SELECT x.u COLLATE ${CS}, MIN(x.s) FROM OPENJSON(@j) WITH (u NVARCHAR(200) '$.u', s NVARCHAR(16) '$.s') x WHERE x.u IS NOT NULL AND x.u <> N'' GROUP BY x.u COLLATE ${CS};
          DECLARE @added INT, @removed INT;
          DELETE d FROM pf_login_directory d WHERE d.tenant_key = @t AND NOT EXISTS (SELECT 1 FROM @src s WHERE s.username = d.username);
          SET @removed = @@ROWCOUNT;
          INSERT INTO pf_login_directory (username, tenant_key, source)
            SELECT s.username, @t, s.source FROM @src s WHERE NOT EXISTS (SELECT 1 FROM pf_login_directory d WHERE d.tenant_key = @t AND d.username = s.username);
          SET @added = @@ROWCOUNT;
          SELECT @added AS added, @removed AS removed, (SELECT COUNT(*) FROM @src) AS total;`);
      return r.recordset[0];
    },
    async dirClear(tenant) {
      await pool.request().input("t", sql.NVarChar(40), tenant).query("DELETE FROM pf_login_directory WHERE tenant_key=@t");
    },
    /* update 53: schools marked as a mock school (mini schools inside) */
    async listMock() {
      const r = await pool.request().query("SELECT tenant_key, marked_at, marked_by FROM pf_mock_schools");
      return r.recordset.map((x) => ({ key: x.tenant_key, at: x.marked_at, by: x.marked_by }));
    },
    async setMock(key, on, by) {
      const q = pool.request().input("k", sql.NVarChar(40), key).input("b", sql.NVarChar(120), by || null);
      await q.query(on
        ? "IF NOT EXISTS (SELECT 1 FROM pf_mock_schools WHERE tenant_key=@k) INSERT INTO pf_mock_schools (tenant_key, marked_by) VALUES (@k, @b)"
        : "DELETE FROM pf_mock_schools WHERE tenant_key=@k");
    },
    async dirCounts() {
      const r = await pool.request().query("SELECT tenant_key, COUNT(*) AS n, MAX(updated_at) AS at FROM pf_login_directory GROUP BY tenant_key");
      return Object.fromEntries(r.recordset.map((x) => [x.tenant_key, { n: x.n, at: x.at }]));
    },
  };
}

function memoryCatalog() {
  const tenants = new Map();
  let dir = []; // { u, t, s, at }
  const mock = new Map();
  const copy = (v) => JSON.parse(JSON.stringify(v));
  return {
    _dir: () => dir,
    async listTenants() { return [...tenants.values()].map(copy).sort((a, b) => a.name.localeCompare(b.name)); },
    async getTenant(key) { return tenants.has(key) ? copy(tenants.get(key)) : null; },
    async saveTenant(t) {
      const old = tenants.get(t.key);
      const now = new Date().toISOString();
      tenants.set(t.key, { ...copy(t), hasPassword: !!t.passwordEnc, createdAt: old ? old.createdAt : now, updatedAt: now });
    },
    async dirLookup(username) { return dir.filter((x) => x.u === username).map((x) => ({ tenant: x.t, source: x.s })); },
    async dirRecord(username, tenant, source) {
      const e = dir.find((x) => x.u === username && x.t === tenant);
      if (e) { e.s = source; e.at = Date.now(); } else dir.push({ u: username, t: tenant, s: source, at: Date.now() });
    },
    async dirForget(username, tenant) { dir = dir.filter((x) => !(x.u === username && x.t === tenant)); },
    async dirSync(tenant, entries) {
      const want = new Map();
      for (const e of entries) if (e && e.u && !want.has(e.u)) want.set(e.u, e.s);
      const before = dir.filter((x) => x.t === tenant);
      const removed = before.filter((x) => !want.has(x.u)).length;
      const have = new Set(before.map((x) => x.u));
      dir = dir.filter((x) => x.t !== tenant || want.has(x.u));
      let added = 0;
      for (const [u, s] of want) if (!have.has(u)) { dir.push({ u, t: tenant, s, at: Date.now() }); added++; }
      return { added, removed, total: want.size };
    },
    async dirClear(tenant) { dir = dir.filter((x) => x.t !== tenant); },
    async listMock() { return [...mock.values()].map(copy); },
    async setMock(key, on, by) { if (on) { if (!mock.has(key)) mock.set(key, { key, at: new Date().toISOString(), by: by || null }); } else mock.delete(key); },
    async dirCounts() {
      const out = {};
      for (const x of dir) { out[x.t] = out[x.t] || { n: 0, at: null }; out[x.t].n++; out[x.t].at = new Date(Math.max(x.at, out[x.t].at ? Date.parse(out[x.t].at) : 0)).toISOString(); }
      return out;
    },
  };
}

module.exports = { SCHEMA, STATUSES, ensureCatalogSchema, sqlCatalog, memoryCatalog, CS };
