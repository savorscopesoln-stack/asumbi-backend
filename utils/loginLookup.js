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
/* update 52: sign-in with the login directory (utils/tenancy/registry.js).
   The directory says which school(s) have this username, so only those are asked. In "assist" mode
   (default) every school is still asked when the directory has no answer, or when its schools no longer
   have the username; "strict" asks only the directory's schools. A wrong password never asks every school.
   Schools found the old way are written back to the directory; stale entries are removed.
   -> { chosen } or { status, message }, plus asked (how many schools were asked). */
async function signInLookup({ username, password, wantedTenant = "", keys, getPool, sql, directory, compare }) {
  const allKeys = keys || [];
  const dirMode = directory ? directory.mode() : "off";
  const dirHits = wantedTenant || !directory ? null : await directory.lookup(username);
  const dirKeys = dirHits && dirHits.filter((k) => allKeys.includes(k)); // update 53: only schools this sign-in may use
  const usedDirectory = !!(dirKeys && dirKeys.length);
  const firstKeys = usedDirectory ? dirKeys : (dirKeys && dirMode === "strict" ? [] : allKeys);
  let candidates = await findCandidates({ username, keys: firstKeys, getPool, sql, wantedTenant });
  if (usedDirectory) for (const k of dirKeys) if (!candidates.some((c) => c.tenant === k)) directory.forget(username, k);

  /* one or more accounts with this username -> the one whose password matches */
  const choose = async (list) => {
    if (list.length === 1) {
      const c = list[0];
      if (!c.password) return { status: 401, message: "Account password missing or not set" };
      return (await compare(password, c.password)) ? { chosen: c } : { status: 401, message: "Invalid username or password" };
    }
    if (list.length > 1) {
      const checks = await Promise.all(list.map(async (c) => (c.password ? compare(password, c.password) : false)));
      const matching = list.filter((c, i) => checks[i]);
      if (matching.length > 1) {
        return { status: 409, message: "This username and password exist in more than one school. Please contact support so the account can be told apart." };
      }
      // none match — behave like any wrong password, without hinting which school has the username
      return matching.length ? { chosen: matching[0] } : { status: 401, message: "Invalid username or password" };
    }
    /* NOT FOUND (in any school) */
    return { status: 401, message: "Invalid username or password" };
  };
  let picked = await choose(candidates);
  let asked = firstKeys.filter((k) => !wantedTenant || k === wantedTenant).length;
  let fannedOut = !usedDirectory && firstKeys === allKeys;
  // only when the directory was wrong (none of its schools has the username): a wrong password never
  // makes sign-in ask every school, so guessing passwords cannot slow the server down
  if (!candidates.length && usedDirectory && dirMode === "assist") {
    const rest = allKeys.filter((k) => !dirKeys.includes(k));
    const more = rest.length ? await findCandidates({ username, keys: rest, getPool, sql, wantedTenant }) : [];
    asked += rest.length;
    if (more.length) { candidates = [...candidates, ...more]; picked = await choose(candidates); }
    fannedOut = true;
  }
  if (fannedOut && directory) for (const c of candidates) directory.record(username, c.tenant, c.source); // teach the directory
  return { ...picked, asked, usedDirectory };
}

async function loadAccount({ getPool, tenant, source, id }) {
  const table = TABLES[source];
  if (!table) return null;
  const pool = await getPool(tenant);
  const r = await pool.request().input("id", id).query(`SELECT * FROM ${table} WHERE id = @id`);
  return (r.recordset && r.recordset[0]) || null;
}

module.exports = {
  signInLookup, LOOKUP_SQL, findCandidates, loadAccount, MAX_USERNAME, CS };
