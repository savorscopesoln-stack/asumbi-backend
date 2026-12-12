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

/* update 56: the school admin every EMPTY mini school starts with (sign in as admin@<key>). Demo schools only. */
const STARTER_ADMIN = Object.freeze({ username: "admin", password: "123456" });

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

/* ---------------- duplicate the parent's structure ----------------
   The app makes most tables at start, but some tables and columns are only made the first time a page
   is used. The mock school may already have those (with data), so after the app has made its tables the
   rest of the parent's structure is duplicated into the mini schema: missing tables (columns, identity,
   defaults, keys, indexes, checks, then foreign keys) and missing columns. Platform tables (pf_*) are
   never duplicated. Read from dbo, written only to mini_<key>. */
const PLATFORM_TABLE = /^pf_/i;
const META_COLUMNS_SQL = `SELECT t.name AS tbl, c.column_id, c.name, TYPE_NAME(c.user_type_id) AS type, c.max_length, c.precision, c.scale,
    c.is_nullable, c.is_identity, CAST(ic.seed_value AS NVARCHAR(60)) AS seed, CAST(ic.increment_value AS NVARCHAR(60)) AS incr,
    c.is_computed, cc.definition AS computed, cc.is_persisted, dc.definition AS def, c.collation_name,
    CASE WHEN OBJECT_ID(QUOTENAME(@s) + N'.' + QUOTENAME(t.name), N'U') IS NULL THEN 0 ELSE 1 END AS tableInMini,
    CASE WHEN COL_LENGTH(QUOTENAME(@s) + N'.' + QUOTENAME(t.name), c.name) IS NULL THEN 0 ELSE 1 END AS columnInMini
  FROM sys.tables t JOIN sys.columns c ON c.object_id = t.object_id
  LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
  LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id
  LEFT JOIN sys.default_constraints dc ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
  WHERE t.schema_id = SCHEMA_ID(N'dbo') AND t.is_ms_shipped = 0
  ORDER BY t.name, c.column_id`;
const META_INDEXES_SQL = `SELECT t.name AS tbl, i.index_id, i.name, i.is_primary_key, i.is_unique_constraint, i.is_unique, i.type_desc, i.filter_definition,
    ic.key_ordinal, ic.is_descending_key, ic.is_included_column, c.name AS col
  FROM sys.tables t JOIN sys.indexes i ON i.object_id = t.object_id
  JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
  JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
  WHERE t.schema_id = SCHEMA_ID(N'dbo') AND i.type IN (1, 2) AND i.is_hypothetical = 0 AND t.name IN (SELECT value FROM OPENJSON(@tables))
  ORDER BY t.name, i.index_id, ic.is_included_column, ic.key_ordinal, ic.index_column_id`;
const META_CHECKS_SQL = `SELECT OBJECT_NAME(cc.parent_object_id) AS tbl, cc.name, cc.definition FROM sys.check_constraints cc
  WHERE cc.schema_id = SCHEMA_ID(N'dbo') AND OBJECT_NAME(cc.parent_object_id) IN (SELECT value FROM OPENJSON(@tables))`;
const META_FKS_SQL = `SELECT fk.object_id, fk.name, OBJECT_NAME(fk.parent_object_id) AS tbl, OBJECT_NAME(fk.referenced_object_id) AS ref,
    fk.delete_referential_action_desc AS onDelete, fk.update_referential_action_desc AS onUpdate,
    pc.name AS col, rc.name AS refCol, fkc.constraint_column_id AS ord
  FROM sys.foreign_keys fk JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
  JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
  JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
  WHERE fk.schema_id = SCHEMA_ID(N'dbo') AND OBJECT_NAME(fk.parent_object_id) IN (SELECT value FROM OPENJSON(@tables))
  ORDER BY fk.object_id, fkc.constraint_column_id`;

function typeSql(c) {
  const t = String(c.type).toLowerCase();
  if (["nvarchar", "nchar"].includes(t)) return `${t}(${c.max_length === -1 ? "MAX" : Math.max(1, c.max_length / 2)})`;
  if (["varchar", "char", "varbinary", "binary"].includes(t)) return `${t}(${c.max_length === -1 ? "MAX" : Math.max(1, c.max_length)})`;
  if (["decimal", "numeric"].includes(t)) return `${t}(${c.precision}, ${c.scale})`;
  if (["datetime2", "time", "datetimeoffset"].includes(t)) return `${t}(${c.scale})`;
  if (t === "timestamp") return "rowversion";
  return t;
}
function columnSql(c, { forAdd = false } = {}) {
  if (c.is_computed) return `${q(c.name)} AS ${c.computed}${c.is_persisted ? " PERSISTED" : ""}`;
  const parts = [q(c.name), typeSql(c)];
  if (c.collation_name && /char|text/i.test(c.type)) parts.push(`COLLATE ${c.collation_name}`);
  if (c.is_identity && !forAdd) parts.push(`IDENTITY(${c.seed || 1}, ${c.incr || 1})`);
  // a NOT NULL column added to a table that may already have rows needs a default; without one it is added as NULL
  const notNull = !c.is_nullable && (!forAdd || c.def);
  parts.push(notNull ? "NOT NULL" : "NULL");
  if (c.def) parts.push(`DEFAULT ${c.def}${forAdd ? " WITH VALUES" : ""}`);
  return parts.join(" ");
}
function createTableSql(schema, table, cols) {
  return `CREATE TABLE ${q(schema)}.${q(table)} (\n  ${cols.map((c) => columnSql(c)).join(",\n  ")}\n);`;
}
function addColumnSql(schema, table, c) {
  return `ALTER TABLE ${q(schema)}.${q(table)} ADD ${columnSql(c, { forAdd: true })};`;
}
function indexSql(schema, table, ix) {
  const keys = ix.cols.filter((c) => !c.included).map((c) => `${q(c.name)}${c.desc ? " DESC" : ""}`).join(", ");
  const inc = ix.cols.filter((c) => c.included).map((c) => q(c.name)).join(", ");
  const kind = /^CLUSTERED/.test(ix.type) ? "CLUSTERED" : "NONCLUSTERED";
  const target = `${q(schema)}.${q(table)}`;
  if (ix.pk) return `ALTER TABLE ${target} ADD CONSTRAINT ${q(ix.name)} PRIMARY KEY ${kind} (${keys});`;
  if (ix.uniqueConstraint) return `ALTER TABLE ${target} ADD CONSTRAINT ${q(ix.name)} UNIQUE ${kind} (${keys});`;
  return `CREATE ${ix.unique ? "UNIQUE " : ""}${kind} INDEX ${q(ix.name)} ON ${target} (${keys})${inc ? ` INCLUDE (${inc})` : ""}${ix.filter ? ` WHERE ${ix.filter}` : ""};`;
}
function fkSql(schema, fk) {
  const act = (a) => String(a || "NO_ACTION").replace(/_/g, " ");
  return `ALTER TABLE ${q(schema)}.${q(fk.tbl)} WITH NOCHECK ADD CONSTRAINT ${q(fk.name)} FOREIGN KEY (${fk.cols.map(q).join(", ")}) REFERENCES ${q(schema)}.${q(fk.ref)} (${fk.refCols.map(q).join(", ")}) ON DELETE ${act(fk.onDelete)} ON UPDATE ${act(fk.onUpdate)};`;
}

/* `pool` = a parent (dbo) connection. Returns { tablesAdded, columnsAdded, problems }. */
async function cloneStructure({ pool, sql, key }) {
  const s = schemaFor(key);
  const rows = (await pool.request().input("s", sql.NVarChar(128), s).query(META_COLUMNS_SQL)).recordset.filter((r) => !PLATFORM_TABLE.test(r.tbl));
  const byTable = new Map();
  for (const r of rows) { if (!byTable.has(r.tbl)) byTable.set(r.tbl, []); byTable.get(r.tbl).push(r); }
  const missingTables = [...byTable.keys()].filter((t) => !byTable.get(t)[0].tableInMini);
  const problems = [];
  const run = async (text, what) => { try { await pool.request().batch(text); return true; } catch (e) { problems.push(`${what}: ${e.message}`); return false; } };
  let tablesAdded = 0;
  let columnsAdded = 0;
  for (const t of missingTables) if (await run(createTableSql(s, t, byTable.get(t)), `table ${t}`)) tablesAdded++;
  for (const [t, cols] of byTable) {
    if (!cols[0].tableInMini) continue;
    for (const c of cols) if (!c.columnInMini && await run(addColumnSql(s, t, c), `column ${t}.${c.name}`)) columnsAdded++;
  }
  if (missingTables.length) {
    const tables = JSON.stringify(missingTables);
    const idx = (await pool.request().input("tables", sql.NVarChar(sql.MAX), tables).query(META_INDEXES_SQL)).recordset;
    const groups = new Map();
    for (const r of idx) {
      const k = `${r.tbl}|${r.index_id}`;
      if (!groups.has(k)) groups.set(k, { tbl: r.tbl, name: r.name, pk: r.is_primary_key, uniqueConstraint: r.is_unique_constraint, unique: r.is_unique, type: r.type_desc, filter: r.filter_definition, cols: [] });
      groups.get(k).cols.push({ name: r.col, desc: !!r.is_descending_key, included: !!r.is_included_column });
    }
    const ordered = [...groups.values()].sort((a, b) => (b.pk - a.pk) || (b.uniqueConstraint - a.uniqueConstraint));
    for (const ix of ordered) await run(indexSql(s, ix.tbl, ix), `index ${ix.tbl}.${ix.name}`);
    const checks = (await pool.request().input("tables", sql.NVarChar(sql.MAX), tables).query(META_CHECKS_SQL)).recordset;
    for (const c of checks) await run(`ALTER TABLE ${q(s)}.${q(c.tbl)} WITH NOCHECK ADD CONSTRAINT ${q(c.name)} CHECK ${c.definition};`, `check ${c.tbl}.${c.name}`);
    const fkRows = (await pool.request().input("tables", sql.NVarChar(sql.MAX), tables).query(META_FKS_SQL)).recordset;
    const fks = new Map();
    for (const r of fkRows) {
      if (!fks.has(r.object_id)) fks.set(r.object_id, { name: r.name, tbl: r.tbl, ref: r.ref, onDelete: r.onDelete, onUpdate: r.onUpdate, cols: [], refCols: [] });
      fks.get(r.object_id).cols.push(r.col); fks.get(r.object_id).refCols.push(r.refCol);
    }
    for (const fk of fks.values()) if (byTable.has(fk.ref)) await run(fkSql(s, fk), `foreign key ${fk.tbl}.${fk.name}`);
  }
  return { tablesAdded, columnsAdded, problems };
}

/* ---------------- update 67: safe defaults for the parent's required columns ----------------
   A table duplicated above keeps the parent's NOT NULL columns. When such a column has no DEFAULT, every INSERT
   that does not name it fails in the mini school (live: "Cannot insert the value NULL into column 'yearOfStudy',
   table '...mini_doravoacademy.Classes'"), although the same code may never write that table in the parent.
   So every NOT NULL column in the MINI schema that has no default gets one (0 / '' / now / a new id ...).
   Columns that must really be given are left alone: identity, computed, rowversion, primary key, unique, and
   foreign-key columns (a made-up value there would be wrong, so the error stays clear). Only mini_<key> is
   changed, never dbo. Safe to run again: columns that have a default are skipped. */
const REQUIRED_NO_DEFAULT_SQL = `SELECT t.name AS tbl, c.name AS col, TYPE_NAME(c.system_type_id) AS type
  FROM sys.tables t JOIN sys.columns c ON c.object_id = t.object_id
  WHERE t.schema_id = SCHEMA_ID(@s) AND c.is_nullable = 0 AND c.is_identity = 0 AND c.is_computed = 0
    AND c.default_object_id = 0 AND c.system_type_id <> 189
    AND NOT EXISTS (SELECT 1 FROM sys.index_columns ic JOIN sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id
      WHERE ic.object_id = c.object_id AND ic.column_id = c.column_id AND (i.is_primary_key = 1 OR i.is_unique = 1))
    AND NOT EXISTS (SELECT 1 FROM sys.foreign_key_columns f WHERE f.parent_object_id = c.object_id AND f.parent_column_id = c.column_id)
  ORDER BY t.name, c.column_id`;
const NUM_T = new Set(["int", "bigint", "smallint", "tinyint", "decimal", "numeric", "float", "real", "money", "smallmoney"]);
const TEXT_T = new Set(["nvarchar", "varchar", "nchar", "char", "ntext", "text"]);
const DATE_T = new Set(["date", "datetime", "datetime2", "smalldatetime", "datetimeoffset"]);
/* The DEFAULT expression for one column, or null to leave it. */
function safeDefaultSql(col, type) {
  const n = String(col).toLowerCase();
  const t = String(type).toLowerCase();
  const calendarYear = /year/.test(n) && /academic|session|calendar|intake|school|current/.test(n);
  if (NUM_T.has(t)) return calendarYear ? "(YEAR(GETDATE()))" : /year|level|grade|form/.test(n) ? "(1)" : "(0)";
  // "current"/"open" stay 0 here: a table-wide default of 1 would mark every new row current (e.g. every term)
  if (t === "bit") return /active|enabled|visible|show|allow/.test(n) ? "(1)" : "(0)";
  if (TEXT_T.has(t)) return /status/.test(n) ? "(N'Active')" : "(N'')";
  if (DATE_T.has(t)) return "(GETDATE())";
  if (t === "time") return "('00:00:00')";
  if (t === "uniqueidentifier") return "(NEWID())";
  return null;
}
const defaultName = (tbl, col) => `DF_dv_${tbl}_${col}`.slice(0, 128);

/* `pool` = a parent (dbo) connection. Returns { added, skipped, problems }. */
async function addSafeDefaults({ pool, sql, key }) {
  const s = schemaFor(key);
  const rows = (await pool.request().input("s", sql.NVarChar(128), s).query(REQUIRED_NO_DEFAULT_SQL)).recordset || [];
  const problems = [];
  let added = 0;
  let skipped = 0;
  for (const r of rows) {
    if (PLATFORM_TABLE.test(r.tbl)) continue;
    const def = safeDefaultSql(r.col, r.type);
    if (!def) { skipped++; continue; }
    try {
      await pool.request().batch(`ALTER TABLE ${q(s)}.${q(r.tbl)} ADD CONSTRAINT ${q(defaultName(r.tbl, r.col))} DEFAULT ${def} FOR ${q(r.col)};`);
      added++;
    } catch (e) { problems.push(`${r.tbl}.${r.col}: ${e.message}`); }
  }
  return { added, skipped, problems };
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
  const tables = (await pool.request().input("s", sql.NVarChar(128), s).query(COPY_TABLES_SQL)).recordset.filter((t) => !PLATFORM_TABLE.test(t.name));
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
  STARTER_ADMIN, checkKey, schemaFor, userFor, passwordFor, configFor, provisionSql, dropSql, copyTableSql,
  cloneStructure, createTableSql, addColumnSql, indexSql, fkSql, typeSql, PLATFORM_TABLE,
  addSafeDefaults, safeDefaultSql, REQUIRED_NO_DEFAULT_SQL, // update 67
  COPY_TABLES_SQL, COPY_COLUMNS_SQL, copyFromParent, tableCount, explain, RESERVED_KEYS,
};
