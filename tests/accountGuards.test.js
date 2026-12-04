/* Round 8: staff-account guards.
   - PUT /admin/reset-password never resets the protected master account, and only an administrator can reset an
     administrator (a sub-admin holding the "Password Reset" page could otherwise take over the admin account).
   - The admin data manager (records create / update / delete / bulk-delete) can't touch the master account or
     its flag, and a single delete can't remove the caller's own account. */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const http = require("http");

process.env.DB_USER ||= "x"; process.env.DB_PASSWORD ||= "x"; process.env.DB_SERVER ||= "localhost"; process.env.DB_NAME ||= "x";
process.env.JWT_SECRET ||= "0123456789abcdef0123456789abcdef0123";

const express = require("express");
const jwt = require("jsonwebtoken");

const ACCOUNTS = {
  1: { id: 1, username: "master", role: "admin", isMaster: 1 },
  2: { id: 2, username: "head", role: "admin", isMaster: 0 },
  3: { id: 3, username: "deputy", role: "sub_admin", isMaster: 0 },
};

function fakePool(log) {
  return {
    request() {
      const p = {};
      return {
        input(n, t, v) { p[n] = arguments.length === 2 ? t : v; return this; },
        async query(q) {
          log.push(q);
          const acc = ACCOUNTS[p.id];
          if (/SELECT id, username FROM Users/.test(q)) return { recordset: acc ? [{ id: acc.id, username: acc.username }] : [] };
          if (/SELECT role, ISNULL\(isMaster, 0\) AS isMaster FROM Users/.test(q)) return { recordset: acc ? [{ role: acc.role, isMaster: acc.isMaster }] : [] };
          return { recordset: [], rowsAffected: [1] };
        },
      };
    },
  };
}

async function call(user, body) {
  const log = [];
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.pool = fakePool(log); next(); });
  app.use("/api/auth", require("../routes/auth"));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const token = jwt.sign({ id: user.id, role: user.role, username: user.username, tenant: "default", permissions: user.permissions || [] }, process.env.JWT_SECRET);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/admin/reset-password`, {
      method: "PUT", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json(), log };
  } finally {
    server.close();
  }
}

const ADMIN = { id: 2, role: "admin", username: "head" };
const DEPUTY = { id: 3, role: "sub_admin", username: "deputy", permissions: ["Password Reset", "/password-reset"] };

test("the master account can never be reset, even by an administrator", async () => {
  const r = await call(ADMIN, { id: 1, source: "Users" });
  assert.strictEqual(r.status, 403);
  assert.ok(!r.log.some((q) => /UPDATE Users SET password/.test(q)), "no password write");
});

test("a sub-admin cannot reset the school administrator", async () => {
  const r = await call(DEPUTY, { id: 2, source: "Users" });
  assert.strictEqual(r.status, 403);
  assert.match(r.body.message, /Only a school administrator/, "blocked by the new guard, not by the page check");
  assert.ok(!r.log.some((q) => /UPDATE Users SET password/.test(q)));
});

test("an administrator can still reset another staff account, students and teachers are unaffected", async () => {
  const r = await call(ADMIN, { id: 3, source: "Users" });
  assert.strictEqual(r.status, 200);
  assert.ok(r.log.some((q) => /UPDATE Users SET password = @password, mustChangePassword = 1/.test(q)));
});

test("the data manager write routes skip the master account and its flag", () => {
  const src = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  assert.match(src, /const notMasterSql = \(table\) => \(String\(table\)\.toLowerCase\(\) === "users" \? " AND ISNULL\(\[isMaster\], 0\) = 0" : ""\);/);
  assert.match(src, /UPDATE \[\$\{table\}\] SET \$\{setClause\} WHERE \[\$\{pk\}\] = @pkValue\$\{notMasterSql\(table\)\}/);
  assert.match(src, /DELETE FROM \[\$\{table\}\] WHERE \[\$\{pk\}\] = @id\$\{notMasterSql\(table\)\}/);
  assert.match(src, /\.join\(", "\)\}\)\$\{notMasterSql\(table\)\}/, "bulk delete");
  assert.strictEqual((src.match(/!RECORD_LOCKED_COLUMNS\.has\(c\.name\.toLowerCase\(\)\)/g) || []).length, 2, "create + update can't write isMaster");
  assert.match(src, /You can't delete your own account\./);
});
