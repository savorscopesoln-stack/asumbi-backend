/* update 49: sign-in looks the username up in every school AT ONCE, one query per school, and the
   username must match EXACTLY (capital letters included). utils/loginLookup.js + routes/auth.js. */
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
suite("loginLookup.test.js");

const LL = require("../utils/loginLookup");
const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");
const sql = { NVarChar: (n) => ({ type: "nvarchar", n }) };

/* A fake school database. `tables` = { Users: [rows], Students: [...], Teachers: [...] }.
   Like SQL Server with the default collation + the COLLATE ..._CS_AS filter: only exact-case matches,
   Users before Students before Teachers. Counts queries and how many run at the same time. */
function fakeDb(schools, { delay = 25 } = {}) {
  const stats = { queries: 0, inFlight: 0, maxInFlight: 0, byId: 0, params: [] };
  const pools = {};
  for (const [tenant, tables] of Object.entries(schools)) {
    pools[tenant] = {
      request() {
        const params = {};
        const req = {
          input(name, type, value) { params[name] = value === undefined ? type : value; if (value !== undefined) stats.params.push(type); return req; },
          async query(text) {
            stats.queries += 1; stats.inFlight += 1; stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
            await new Promise((r) => setTimeout(r, delay));
            stats.inFlight -= 1;
            if ("id" in params) {
              stats.byId += 1;
              const t = text.match(/FROM (\w+) WHERE id = @id/)[1];
              return { recordset: (tables[t] || []).filter((r) => r.id === params.id) };
            }
            assert.strictEqual(text, LL.LOOKUP_SQL);
            for (const src of ["Users", "Students", "Teachers"]) {
              const hit = (tables[src] || []).find((r) => r.username === params.u);
              if (hit) return { recordset: [{ src, id: hit.id, password: hit.password }] };
            }
            return { recordset: [] };
          },
        };
        return req;
      },
    };
  }
  return { getPool: async (t) => pools[t], keys: Object.keys(schools), stats };
}

test("SQL: one statement over Users, Students, Teachers (in that order), only id + password, exact-case filter, index-friendly", () => {
  const q = LL.LOOKUP_SQL;
  assert.ok(/TOP \(1\)/.test(q) && /ORDER BY x\.ord/.test(q));
  assert.ok(q.indexOf("FROM Users") < q.indexOf("FROM Students") && q.indexOf("FROM Students") < q.indexOf("FROM Teachers"));
  assert.strictEqual((q.match(/username = @u AND username COLLATE Latin1_General_100_CS_AS = @u/g) || []).length, 3, "plain = first (uses the index), then the case-sensitive check");
  assert.ok(!/SELECT \*/.test(q), "no SELECT * in the lookup");
  assert.strictEqual(LL.CS, "Latin1_General_100_CS_AS");
});

test("every school is asked at the same time, one query each", async () => {
  const db = fakeDb({ a: { Users: [] }, b: { Users: [] }, c: { Users: [] }, d: { Teachers: [{ id: 4, username: "jane", password: "h" }] } }, { delay: 40 });
  const c = await LL.findCandidates({ username: "jane", keys: db.keys, getPool: db.getPool, sql });
  assert.strictEqual(db.stats.queries, 4, "4 schools -> 4 queries (was up to 12)");
  assert.strictEqual(db.stats.maxInFlight, 4, "all at once");
  assert.deepStrictEqual(c, [{ tenant: "d", source: "Teachers", id: 4, password: "h" }]);
});

test("capital letters must match: 'Jane.W' is not 'jane.w' or 'JANE.W'", async () => {
  const db = fakeDb({ s: { Teachers: [{ id: 9, username: "Jane.W", password: "h" }] } });
  const go = (u) => LL.findCandidates({ username: u, keys: db.keys, getPool: db.getPool, sql });
  assert.strictEqual((await go("Jane.W")).length, 1);
  assert.strictEqual((await go("jane.w")).length, 0);
  assert.strictEqual((await go("JANE.W")).length, 0);
});

test("Users wins over Students and Teachers in the same school (unchanged rule)", async () => {
  const db = fakeDb({ s: { Users: [{ id: 1, username: "x", password: "hu" }], Students: [{ id: 2, username: "x", password: "hs" }], Teachers: [{ id: 3, username: "x", password: "ht" }] } });
  const c = await LL.findCandidates({ username: "x", keys: db.keys, getPool: db.getPool, sql });
  assert.deepStrictEqual(c, [{ tenant: "s", source: "Users", id: 1, password: "hu" }]);
});

test("same username in two schools: both returned so the password can tell them apart; tenant filter narrows", async () => {
  const db = fakeDb({ a: { Users: [{ id: 1, username: "admin", password: "ha" }] }, b: { Users: [{ id: 1, username: "admin", password: "hb" }] } });
  const both = await LL.findCandidates({ username: "admin", keys: db.keys, getPool: db.getPool, sql });
  assert.deepStrictEqual(both.map((c) => c.tenant), ["a", "b"]);
  const one = await LL.findCandidates({ username: "admin", keys: db.keys, getPool: db.getPool, sql, wantedTenant: "b" });
  assert.deepStrictEqual(one.map((c) => c.password), ["hb"]);
});

test("empty or over-long usernames never reach the database; value sent as a parameter", async () => {
  const db = fakeDb({ a: { Users: [] } });
  assert.deepStrictEqual(await LL.findCandidates({ username: "", keys: db.keys, getPool: db.getPool, sql }), []);
  assert.deepStrictEqual(await LL.findCandidates({ username: "x".repeat(201), keys: db.keys, getPool: db.getPool, sql }), []);
  assert.strictEqual(db.stats.queries, 0);
  await LL.findCandidates({ username: "a'; DROP TABLE Users--", keys: db.keys, getPool: db.getPool, sql });
  assert.deepStrictEqual(db.stats.params[0], { type: "nvarchar", n: 200 });
});

test("the full row is read once, by id, only from a known table", async () => {
  const db = fakeDb({ s: { Students: [{ id: 5, username: "st", password: "h", name: "Stu", studentClass: "G7" }] } });
  const row = await LL.loadAccount({ getPool: db.getPool, tenant: "s", source: "Students", id: 5 });
  assert.strictEqual(row.name, "Stu");
  assert.strictEqual(db.stats.byId, 1);
  assert.strictEqual(await LL.loadAccount({ getPool: db.getPool, tenant: "s", source: "Users; DROP", id: 5 }), null);
});

test("wiring: /login uses the parallel lookup, keeps the two-schools 409 and the generic 401, logs the timing", () => {
  // update 52: the lookup + password choice moved to LL.signInLookup (login directory first)
  const a = read("routes/auth.js");
  const l = read("utils/loginLookup.js");
  assert.ok(/LL\.signInLookup\(/.test(a) && /LL\.loadAccount\(/.test(a));
  assert.ok(/await findCandidates\(/.test(l), "signInLookup still uses the parallel lookup");
  assert.ok(!/for \(const tenantKey of listTenantKeys\(\)\)/.test(a), "the old school-by-school loop is gone");
  assert.ok(!/SELECT \* FROM (Users|Students|Teachers) WHERE username/.test(a + l), "no SELECT * by username");
  assert.ok(/status: 409, message: "[^"]*more than one school/.test(l));
  assert.ok(/Invalid username or password/.test(a) && /Invalid username or password/.test(l));
  assert.ok(/lookupMs/.test(a), "timing in the log line");
  assert.ok(/Promise\.all\(list\.map/.test(l), "password checks for several schools run together");
});

test("index: Students.username is built at boot like Users and Teachers", () => {
  const { INDEX_SPECS } = require("../utils/indexSpecs");
  const names = (INDEX_SPECS || []).map((s) => s[1]);
  for (const n of ["IX_Users_username", "IX_Teachers_username", "IX_Students_username"]) assert.ok(names.includes(n), n);
});
