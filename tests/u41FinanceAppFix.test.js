/* Update 41 fixes: (1) Doravo Finance was signed out of the Android / Windows apps straight after signing in:
   the app's notification sign-up (POST /api/app-devices) answered 401 for the Finance account (no school
   user id), and the website ends the session on any 401. (2) The Teacher Docs desk answered 403 to Finance:
   /api/doc-shop/desk was missing from the Finance allow-list (utils/financeScope.js). */
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const { suite, test, assert } = require("./helpers/tinytest");
suite("u41FinanceAppFix.test.js");
const { financeScope, allowedForFinance } = require("../utils/financeScope");
const D = require("../utils/appDevices");

const FINANCE = { id: null, username: "finance", role: "finance", permissions: [], source: "Env", tenant: "default" };

test("finance scope: the Teacher Docs desk is open to Finance; school data stays closed", () => {
  for (const p of ["/api/doc-shop/desk/overview", "/api/doc-shop/desk/orders?status=paid", "/api/doc-shop/desk/settings", "/api/doc-shop/desk/orders/5/confirm"]) assert.ok(allowedForFinance(p), p);
  for (const p of ["/api/students", "/api/e-assessments/3/questions", "/api/doc-shop/app/docs", "/api/doc-shop/deskx"]) assert.ok(!allowedForFinance(p), p);
  const secret = process.env.JWT_SECRET || "doravo_core_secret";
  const tok = jwt.sign({ role: "finance", tenant: "default" }, secret);
  const run = (url) => { let passed = false, code = 0; const res = { status(c) { code = c; return { json() {} }; } };
    financeScope({ originalUrl: url, headers: { authorization: `Bearer ${tok}` } }, res, () => { passed = true; }); return passed ? 200 : code; };
  assert.equal(run("/api/doc-shop/desk/overview"), 200);
  assert.equal(run("/api/students"), 403);
});

test("finance scope: every API the Finance desk screens call is on the allow-list", () => {
  const src = path.join(__dirname, "..", "..", "frontend", "src");
  if (!fs.existsSync(src)) return; // backend deployed alone
  const files = ["pages/finance/FinanceDashboard.jsx", "components/aiMarking/AiFinanceWalletPanel.jsx", "components/aiMarking/AiFinanceAnalyticsPanel.jsx",
    "components/finance/TrialPanel.jsx", "components/market/MarketDesk.jsx", "components/live/LiveDesk.jsx", "components/teacherDocs/TeacherDocsDesk.jsx",
    "components/finance/PageAccessPanel.jsx", "components/finance/ModulesPanel.jsx", "components/finance/InstitutionTypePanel.jsx", "components/finance/IssuerProfileSettings.jsx",
    // update 52 fix: the festive desk was missing here, so its 403 was not caught
    "components/festive/FestiveDesk.jsx", "components/festive/PosterStudio.jsx", "festive/FestiveLayer.jsx", "components/schools/SchoolsDesk.jsx"];
  const blocked = [];
  for (const f of files) {
    const file = path.join(src, f);
    if (!fs.existsSync(file)) continue;
    const s = fs.readFileSync(file, "utf8");
    for (const m of s.matchAll(/\b(?:API|api)\.(?:get|post|put|patch|delete)\(\s*[`"'](\/[^`"'$?]*)/g)) {
      const p = m[1].startsWith("/api/") ? m[1] : `/api${m[1]}`;
      if (!allowedForFinance(p)) blocked.push(`${f}: ${p}`);
    }
  }
  assert.deepStrictEqual(blocked, []);
});

test("app notifications: the Finance account is refused with 403, never 401 (a 401 signs the app out)", async () => {
  let wrote = false;
  const pool = { request() { const r = { input() { return r; }, async query() { wrote = true; return { recordset: [] }; } }; return r; } };
  const r = await D.registerDevice(pool, FINANCE, "default", { platform: "android" });
  assert.equal(r.ok, false);
  assert.equal(r.status, 403);
  assert.equal(r.code, "APP_NOTIFY_NOT_AVAILABLE");
  assert.ok(!wrote, "nothing written");
  assert.equal((await D.registerDevice(pool, null, "default", { platform: "android" })).status, 401, "no sign-in at all is still 401");
});

test("app notifications: the website skips the sign-up for Finance and never signs out on that background call", () => {
  const src = path.join(__dirname, "..", "..", "frontend", "src");
  if (!fs.existsSync(src)) return;
  const nativeApp = fs.readFileSync(path.join(src, "utils", "nativeApp.js"), "utf8");
  assert.match(nativeApp, /user\.id === null \|\| user\.id === undefined \|\| String\(user\.role \|\| ""\)\.toLowerCase\(\) === "finance"/);
  assert.match(nativeApp, /API\.post\(p, b, \{ background: true \}\)/);
  const api = fs.readFileSync(path.join(src, "api.js"), "utf8");
  assert.match(api, /error\.config\?\.prefetch \|\| error\.config\?\.background\) return Promise\.reject\(error\)/);
});
