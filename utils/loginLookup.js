/* =========================================================================
   LOGIN LOOKUP (update 49): fast, case-sensitive.
   ---------------------------------------------------------------------------
   Before: for every school database, ONE AFTER ANOTHER, up to three queries
   (Users, then Students, then Teachers), each "SELECT *". With N schools a
   teacher waited for up to 3 x N round trips before the password was checked.

   Now:
     - ONE query per school (Users, Students and Teachers together, the same
       order of preference as before: Users first, then Students, then
       Teachers), returning only the table, the id and the password hash;
     - every school is asked AT THE SAME TIME;
     - the full account row is read once, only for the account whose password
       matched.

   Usernames are CASE-SENSITIVE: "Jane.W" can only sign in as "Jane.W", not
   "jane.w". The first condition (username = @u) uses the column's own,
   usually case-insensitive, collation so the username index is still used;
   the second keeps only the exact-case match.
   Every school is still checked, so the same username in two schools is
   still told apart by the password (unchanged rule).
========================================================================= */

const CS = "Latin1_General_100_CS_AS"; // case- and accent-sensitive

const branch = (ord, table) =>
  `SELECT ${ord} AS ord, N'${table}' AS src, id, password COLLATE DATABASE_DEFAULT AS password FROM ${table} ` +
  `WHERE username = @u AND username COLLATE ${CS} = @u`;

const LOOKUP_SQL = `SELECT TOP (1) x.src, x.id, x.password FROM (
  ${branch(1, "Users")}
  UNION ALL ${branch(2, "Students")}
  UNION ALL ${branch(3, "Teachers")}
) x ORDER BY x.ord`;

const TABLES = { Users: "Users", Students: "Students", Teachers: "Teachers" };
const MAX_USERNAME = 200;

/* -> [{ tenant, source, id, password }] in the schools' own order (one per school at most). */
async function findCandidates({ username, keys, getPool, sql, wantedTenant = "" }) {
  const u = String(username || "");
  if (!u || u.length > MAX_USERNAME) return [];
  const list = (keys || []).filter((k) => !wantedTenant || k === wantedTenant);
  const rows = await Promise.all(list.map(async (tenant) => {
    const pool = await getPool(tenant);
    const r = await pool.request().input("u", sql.NVarChar(MAX_USERNAME), u).query(LOOKUP_SQL);
    const row = r.recordset && r.recordset[0];
    return row && TABLES[row.src] ? { tenant, source: row.src, id: row.id, password: row.password || null } : null;
  }));
  return rows.filter(Boolean);
}

/* The full row of the account that signed in (one query, by id). */
async function loadAccount({ getPool, tenant, source, id }) {
  const table = TABLES[source];
  if (!table) return null;
  const pool = await getPool(tenant);
  const r = await pool.request().input("id", id).query(`SELECT * FROM ${table} WHERE id = @id`);
  return (r.recordset && r.recordset[0]) || null;
}

module.exports = { LOOKUP_SQL, findCandidates, loadAccount, MAX_USERNAME, CS };
