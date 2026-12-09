/* =========================================================================
   Update 53 — MINI SCHOOLS inside a MOCK SCHOOL (Finance > Schools > Mini schools)
   The mock school's database stays as it is (its tables are in the dbo schema).
   A mini school is a full school of its own, with its own key, inside that same
   database:
     • its own SQL schema    mini_<key>          (a full set of the app's tables)
     • its own database user doravo_mini_<key>   whose DEFAULT_SCHEMA is mini_<key>
       and who is DENIED everything on dbo — so every query the app runs
       ("SELECT * FROM Students") lands in mini_<key>.Students, and can never
       read or change the parent's tables.
   Making one:  user + schema -> the app creates every table there (the same
                boot checks as a new school) -> optionally copy the parent's rows
                (teachers, students, accounts, classes, marks…) -> set the school
                type, name, motto and that type's grading scale -> master admin.
   Removing one: drop everything in mini_<key>, the schema and the user. The
                parent's tables were never touched, so it is exactly as before.
   Sign-in: members of a mini school sign in as  username@<key>  (same password).
   The database user's password is never stored: it is derived from
   TENANT_SECRET_KEY (or JWT_SECRET) and the key. Needs Azure SQL Database (or
   SQL Server with contained database authentication) and a database login
   that may create users (the server admin login can).
========================================================================= */
const crypto = require("crypto");

const KEEP = /^[a-z][a-z0-9_]{1,39}$/;
const schemaFor = (key) => `mini_${key}`;
const userFor = (key) => `doravo_mini_${key}`;
const RESERVED_KEYS = new Set(["default", "dbo", "sys", "guest", "public", "finance", "admin"]);

function checkKey(key) {
  const k = String(key || "").trim().toLowerCase();
  if (!KEEP.test(k)) return { error: "The key must start with a letter and use only small letters, numbers and _ (2 to 40)." };
  if (RESERVED_KEYS.has(k)) return { error: `"${k}" cannot be used as a key.` };
  return { key: k };
}

/* Never stored: the same secret + key always give the same password. Safe characters only
   (base64url + a fixed tail for Azure's complexity rule), so it can sit inside the SQL text. */
function passwordFor(key, env = process.env) {
  const secret = env.TENANT_SECRET_KEY || env.JWT_SECRET || "";
  if (!secret) throw new Error("Set JWT_SECRET (or TENANT_SECRET_KEY) on Render first.");
  const h = crypto.createHmac("sha256", secret).update(`doravo-mini|${key}`).digest("base64url").replace(/[^A-Za-z0-9]/g, "x");
  return `${h.slice(0, 32)}Mn7`;
}

function configFor(parentCfg, key, env = process.env) {
  const max = env.MINI_POOL_MAX && !isNaN(parseInt(env.MINI_POOL_MAX, 10)) ? parseInt(env.MINI_POOL_MAX, 10) : 5;
  return { ...parentCfg, user: userFor(key), password: passwordFor(key, env), pool: { ...(parentCfg.pool || {}), max, min: 0 } };
}

const q = (name) => `[${String(name).replace(/]/g, "]]")}]`;
const lit = (s) => `N'${String(s).replace(/'/g, "''")}'`;

/* Run by the PARENT's connection (dbo). Safe to run again (repairs the user's password/rights). */
function provisionSql(key, password) {
  if (!checkKey(key).key) throw new Error("bad key");
  const s = schemaFor(key);
  const u = userFor(key);
  const pw = String(password).replace(/'/g, "''");
  return `SET NOCOUNT ON;
IF DATABASE_PRINCIPAL_ID(${lit(u)}) IS NULL
  EXEC(N'CREATE USER ${q(u)} WITH PASSWORD = ''${pw}'', DEFAULT_SCHEMA = ${q(s)}');
ELSE
  EXEC(N'ALTER USER ${q(u)} WITH PASSWORD = ''${pw}'', DEFAULT_SCHEMA = ${q(s)}');
IF SCHEMA_ID(${lit(s)}) IS NULL
  EXEC(N'CREATE SCHEMA ${q(s)} AUTHORIZATION ${q(u)}');
GRANT CREATE TABLE, CREATE VIEW, CREATE PROCEDURE, CREATE FUNCTION, CREATE TYPE TO ${q(u)};
DENY CONTROL, SELECT, INSERT, UPDATE, DELETE, EXECUTE, ALTER, REFERENCES, VIEW DEFINITION ON SCHEMA::[dbo] TO ${q(u)};`;
}

/* Run by the PARENT's connection: removes everything of the mini school, never anything in dbo. */
function dropSql(key) {
  if (!checkKey(key).key) throw new Error("bad key");
  const s = schemaFor(key);
  const u = userFor(key);
  const agg = (select, where) =>
    `SET @q = (SELECT STRING_AGG(CAST(${select} AS NVARCHAR(MAX)), N' ') FROM ${where});
IF @q IS NOT NULL EXEC sp_executesql @q;`;
  return `SET NOCOUNT ON;
DECLARE @s sysname = ${lit(s)}, @q NVARCHAR(MAX), @sid INT = SCHEMA_ID(${lit(s)});
BEGIN TRY
  DECLARE @k NVARCHAR(MAX) = (SELECT STRING_AGG(CAST(N'KILL ' + CAST(session_id AS NVARCHAR(10)) + N';' AS NVARCHAR(MAX)), N' ')
    FROM sys.dm_exec_sessions WHERE original_login_name = ${lit(u)} OR login_name = ${lit(u)});
  IF @k IS NOT NULL EXEC sp_executesql @k;
END TRY BEGIN CATCH END CATCH;
IF @sid IS NOT NULL
BEGIN
  ${agg("N'ALTER TABLE ' + QUOTENAME(@s) + N'.' + QUOTENAME(OBJECT_NAME(fk.parent_object_id)) + N' DROP CONSTRAINT ' + QUOTENAME(fk.name) + N';'", "sys.foreign_keys fk WHERE fk.schema_id = @sid")}
  ${agg("N'DROP ' + CASE o.type WHEN 'V' THEN N'VIEW' WHEN 'P' THEN N'PROCEDURE' WHEN 'SO' THEN N'SEQUENCE' WHEN 'SN' THEN N'SYNONYM' ELSE N'FUNCTION' END + N' ' + QUOTENAME(@s) + N'.' + QUOTENAME(o.name) + N';'", "sys.objects o WHERE o.schema_id = @sid AND o.type IN ('V','P','FN','IF','TF','SO','SN')")}
  ${agg("N'DROP TABLE ' + QUOTENAME(@s) + N'.' + QUOTENAME(t.name) + N';'", "sys.tables t WHERE t.schema_id = @sid")}
  ${agg("N'DROP TYPE ' + QUOTENAME(@s) + N'.' + QUOTENAME(ty.name) + N';'", "sys.types ty WHERE ty.schema_id = @sid AND ty.is_user_defined = 1")}
  SET @q = N'DROP SCHEMA ' + QUOTENAME(@s); EXEC sp_executesql @q;
END
IF DATABASE_PRINCIPAL_ID(${lit(u)}) IS NOT NULL EXEC(N'DROP USER ${q(u)}');`;
}

/* Tables made in the mini schema that also exist in the parent (dbo): those are copied. */
const COPY_TABLES_SQL = `SELECT t.name, OBJECTPROPERTY(t.object_id, 'TableHasIdentity') AS hasIdentity
  FROM sys.tables t WHERE t.schema_id = SCHEMA_ID(@s) AND OBJECT_ID(QUOTENAME(N'dbo') + N'.' + QUOTENAME(t.name), N'U') IS NOT NULL
  ORDER BY t.name`;
/* Columns both copies have, minus the ones SQL Server fills itself (computed, rowversion). */
const COPY_COLUMNS_SQL = `SELECT c.name, c.is_identity FROM sys.columns c
  WHERE c.object_id = OBJECT_ID(QUOTENAME(@s) + N'.' + QUOTENAME(@t)) AND c.is_computed = 0 AND c.system_type_id <> 189
    AND EXISTS (SELECT 1 FROM sys.columns p WHERE p.object_id = OBJECT_ID(QUOTENAME(N'dbo') + N'.' + QUOTENAME(@t)) AND p.name = c.name AND p.is_computed = 0 AND p.system_type_id <> 189)
  ORDER BY c.column_id`;

function copyTableSql(schema, table, cols, hasIdentityCol) {
  const list = cols.map(q).join(", ");
  const target = `${q(schema)}.${q(table)}`;
  return `${hasIdentityCol ? `SET IDENTITY_INSERT ${target} ON;\n` : ""}INSERT INTO ${target} (${list}) SELECT ${list} FROM [dbo].${q(table)};${hasIdentityCol ? `\nSET IDENTITY_INSERT ${target} OFF;` : ""}`;
}
const quietSql = (schema, table) => `ALTER TABLE ${q(schema)}.${q(table)} NOCHECK CONSTRAINT ALL; DISABLE TRIGGER ALL ON ${q(schema)}.${q(table)}; DELETE FROM ${q(schema)}.${q(table)};`;
const wakeSql = (schema, table) => `ALTER TABLE ${q(schema)}.${q(table)} WITH NOCHECK CHECK CONSTRAINT ALL; ENABLE TRIGGER ALL ON ${q(schema)}.${q(table)};`;

/* Copy the parent's rows into the mini schema. `pool` = a parent (dbo) connection with a long timeout. */
async function copyFromParent({ pool, sql, key, onProgress = () => {} }) {
  const s = schemaFor(key);
  const tables = (await pool.request().input("s", sql.NVarChar(128), s).query(COPY_TABLES_SQL)).recordset;
  const problems = [];
  for (const t of tables) await pool.request().batch(quietSql(s, t.name));
  let done = 0;
  let rows = 0;
  try {
    for (const t of tables) {
      try {
        const cols = (await pool.request().input("s", sql.NVarChar(128), s).input("t", sql.NVarChar(128), t.name).query(COPY_COLUMNS_SQL)).recordset;
        if (cols.length) {
          const r = await pool.request().batch(copyTableSql(s, t.name, cols.map((c) => c.name), cols.some((c) => c.is_identity)));
          rows += (r.rowsAffected || []).reduce((a, b) => a + (b || 0), 0);
        }
      } catch (e) { problems.push(`${t.name}: ${e.message}`); }
      done++;
      onProgress({ done, total: tables.length, table: t.name });
    }
    // the parent's protected master admin is not copied: the mini school gets its own
    await pool.request().batch(`IF COL_LENGTH(N'${s}.Users', N'isMaster') IS NOT NULL EXEC(N'DELETE FROM ${q(s)}.[Users] WHERE isMaster = 1');`).catch(() => {});
  } finally {
    for (const t of tables) await pool.request().batch(wakeSql(s, t.name)).catch((e) => problems.push(`${t.name} (re-enable): ${e.message}`));
  }
  return { tables: tables.length, rows, problems };
}

/* Count of the mini school's tables (checked by the parent's connection). */
async function tableCount(pool, sql, key) {
  const r = await pool.request().input("s", sql.NVarChar(128), schemaFor(key)).query("SELECT COUNT(*) AS n FROM sys.tables WHERE schema_id = SCHEMA_ID(@s)");
  return r.recordset[0].n;
}

/* Turn a SQL error into words Finance can act on. */
function explain(err) {
  const m = String((err && err.message) || err || "");
  if (/permission|not have|denied|ALTER ANY USER/i.test(m) && /USER|SCHEMA|CREATE/i.test(m))
    return "The database login of this school may not create users. Use the Azure server admin login for this school, or give its login the db_owner role.";
  if (/contained|authentication/i.test(m))
    return "This database does not allow database users with a password. Azure SQL Database allows it; on SQL Server turn on contained database authentication.";
  return m.slice(0, 600);
}

module.exports = {
  checkKey, schemaFor, userFor, passwordFor, configFor, provisionSql, dropSql, copyTableSql,
  COPY_TABLES_SQL, COPY_COLUMNS_SQL, copyFromParent, tableCount, explain, RESERVED_KEYS,
};
