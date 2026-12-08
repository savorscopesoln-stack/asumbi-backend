/* Update 37 bug hunt: regressions for what the sweep found. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u38BugHunt.test.js");
const fs = require("fs"), path = require("path");
const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");

test("GET /api/marks/:assessmentId takes numbers only, so /api/marks/filter and /api/marks/report reach their own handlers", () => {
  const i = server.indexOf('app.get("/api/marks/:assessmentId(\\\\d+)"');
  const f = server.indexOf('app.get("/api/marks/filter"'), r = server.indexOf('app.get("/api/marks/report"');
  assert.ok(i > 0 && f > 0 && r > 0);
  assert.ok(!/app\.get\("\/api\/marks\/:assessmentId",/.test(server), "no unconstrained :assessmentId route");
  // the Express path really does skip non-numbers
  const p2r = require("path-to-regexp"); // the copy Express 4 uses (0.1.x: a plain function)
  const re = p2r("/api/marks/:assessmentId(\\d+)");
  assert.ok(re.test("/api/marks/12") && !re.test("/api/marks/filter") && !re.test("/api/marks/report"));
});

test("data manager: Doravo billing, sign-in secrets, audit trails and parent payments are blocked", () => {
  const m = server.match(/for \(const t of \[([\s\S]*?)\]\) RECORD_TABLE_BLOCKLIST\.add\(t\);/);
  assert.ok(m, "extra blocklist present");
  const extra = m[1];
  for (const t of ["institution_wallets", "wallet_ledger", "credit_issuances", "ai_marking_wallets", "ai_marking_pricing", "finance_invoices", "finance_receipts", "sms_usage",
    "userpasskeys", "offline_exam_ca", "offline_computers", "e_assessment_sync_devices", "appdevices", "exam_audit_log", "fee_audit", "issued_documents", "fee_payments", "fee_payment_intents"]) {
    assert.ok(extra.includes(`"${t}"`), t);
    assert.strictEqual(t, t.toLowerCase(), `${t} must be lower case (the check lower-cases table names)`);
  }
  assert.ok(server.indexOf("RECORD_TABLE_BLOCKLIST.add(t)") > server.indexOf("const RECORD_TABLE_BLOCKLIST = new Set"), "added after the set exists");
});

test("data manager never returns sealed or private keys, or MFA columns", () => {
  const m = server.match(/const RECORD_SENSITIVE_COLUMN_PATTERN = (\/.*\/i);/);
  const re = eval(m[1]); // eslint-disable-line no-eval
  for (const c of ["password", "mfaSecret", "mfaEnabled", "key_sealed", "private_key", "privateKey", "token_hash", "api_key"]) assert.ok(re.test(c), c);
  for (const c of ["name", "admissionNo", "cert_pem", "phone", "studentClass"]) assert.ok(!re.test(c), c);
});

test("async route errors answer 500 JSON instead of hanging the request or crashing Node", async () => {
  const express = require("express"), http = require("http");
  const asyncErrors = require("../utils/asyncErrors");
  assert.ok(asyncErrors.install(express));
  assert.ok(asyncErrors.install(express), "installing twice is harmless");
  const app = express();
  app.use("/mw", async () => { throw new Error("db timeout in middleware"); });
  app.get("/boom", async () => { await Promise.resolve(); throw new Error("db timeout"); });
  app.get("/teapot", async () => { const e = new Error("short and stout"); e.status = 418; throw e; });
  app.get("/ok", async (req, res) => res.json({ ok: true }));
  app.get("/sync", () => { throw new Error("sync throw"); });
  app.use(asyncErrors.finalErrorHandler);
  const quiet = console.error; console.error = () => {};
  const server = http.createServer(app).listen(0);
  const port = server.address().port;
  const get = (p) => new Promise((resolve, reject) => http.get({ port, path: p, timeout: 30000 }, (r) => { let b = ""; r.on("data", (c) => (b += c)); r.on("end", () => resolve({ status: r.statusCode, body: b })); }).on("timeout", () => reject(new Error(`${p} hung`))).on("error", reject));
  try {
    for (const p of ["/boom", "/mw", "/sync"]) {
      const r = await get(p);
      assert.strictEqual(r.status, 500, p);
      assert.ok(!/at |Error:/.test(r.body), `${p}: no stack trace`);
      assert.strictEqual(JSON.parse(r.body).message, "Something went wrong on the server. Please try again.");
    }
    assert.strictEqual((await get("/teapot")).status, 418);
    assert.deepStrictEqual(JSON.parse((await get("/ok")).body), { ok: true });
  } finally { server.close(); console.error = quiet; }
});

test("server.js installs the async guard before any route and the JSON handler after every route", () => {
  const i = server.indexOf("asyncErrors.install(express);"), firstRoute = server.search(/\napp\.(get|post|use)\(/);
  assert.ok(i > 0 && i < firstRoute, "installed before the first route");
  assert.ok(server.includes("asyncErrors.guardProcess();"));
  const h = server.indexOf("app.use(asyncErrors.finalErrorHandler)");
  assert.ok(h > 0 && !/\napp\.(get|post|put|patch|delete|use)\(/.test(server.slice(h + 10)), "final handler is the last app.use/route");
});

test("Doravo Finance tokens only reach the finance desk APIs; other roles are untouched", () => {
  const jwt = require("jsonwebtoken");
  const { financeScope, allowedForFinance } = require("../utils/financeScope");
  const secret = process.env.JWT_SECRET || "doravo_core_secret";
  const tok = (role) => "Bearer " + jwt.sign({ id: 1, role, tenant: "default" }, secret);
  const run = (url, auth) => {
    let status = 0, passed = false;
    const res = { status(s) { status = s; return this; }, json() { return this; } };
    financeScope({ originalUrl: url, headers: auth ? { authorization: auth } : {} }, res, () => { passed = true; });
    return passed ? "next" : status;
  };
  for (const u of ["/api/students", "/api/marks/5", "/api/e-assessments/9/questions", "/api/records?type=Users", "/api/dashboard/admin", "/api/student/profile", "/api/meta"])
    assert.strictEqual(run(u, tok("finance")), 403, u);
  for (const u of ["/api/finance/institutions", "/api/market/desk/queue", "/api/live/desk/rooms", "/api/tenant/modules", "/api/notifications/unread-count", "/api/me/photo", "/api/auth/recent-auth", "/api/school-settings", "/api/exam-mode/status", "/api/e-assessments/grading-system"])
    assert.strictEqual(run(u, tok("finance")), "next", u);
  assert.strictEqual(run("/api/students", tok("admin")), "next");
  assert.strictEqual(run("/api/students", tok("teacher")), "next");
  assert.strictEqual(run("/api/students", "Bearer not-a-token"), "next", "bad tokens are protect's job");
  assert.strictEqual(run("/api/students"), "next");
  assert.strictEqual(run("/uploads/x.png", tok("finance")), "next", "only /api is scoped");
  assert.ok(!allowedForFinance("/api/meta") && !allowedForFinance("/api/financex") && allowedForFinance("/api/me"), "matches whole path segments");
});

test("server.js mounts the finance scope before any API route", () => {
  const i = server.indexOf('app.use(require("./utils/financeScope").financeScope);');
  const firstApi = server.search(/\napp\.(get|post|put|patch|delete|use)\(\s*\[?"\/api/);
  assert.ok(i > 0 && i < firstApi, "financeScope before the first /api route");
});
