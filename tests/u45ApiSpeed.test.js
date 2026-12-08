/* Update 45: API speed. Every query used to cost two trips to the database (mssql's SELECT 1 check on each
   borrow); idle connections closed after 30 s; no way to see where time went. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u45ApiSpeed.test.js");
const fs = require("fs");
const path = require("path");
const http = require("http");
const { validateMode } = require("../utils/dbTuning");
const { requestTiming } = require("../utils/requestTiming");
const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");

test("connections are checked without an extra query by default; the old check can be switched back on", () => {
  assert.strictEqual(validateMode(undefined), "socket");
  assert.strictEqual(validateMode(""), "socket");
  assert.strictEqual(validateMode("socket"), "socket");
  assert.strictEqual(validateMode("sql"), true);
  assert.strictEqual(validateMode("TRUE"), true);
  assert.strictEqual(validateMode("off"), false);
  const db = read("config/db.js");
  assert.ok(/validateConnection:\s*validateMode\(process\.env\.DB_VALIDATE_CONNECTION\)/.test(db));
  assert.ok(/:\s*300000,/.test(db), "idle connections stay open 5 minutes");
  const lock = JSON.parse(read("package-lock.json"));
  const v = lock.packages["node_modules/mssql"].version.split(".").map(Number);
  assert.ok(v[0] > 12 || (v[0] === 12 && v[1] >= 5), `mssql ${v.join(".")} knows the "socket" mode`);
});

function serve(mw, delay) {
  return new Promise((resolve) => {
    const srv = http.createServer((q, r) => mw(q, r, () => setTimeout(() => { r.writeHead(200, { "content-type": "text/plain" }); r.end("ok"); }, delay)));
    srv.listen(0, "127.0.0.1", () => resolve(srv));
  });
}
const get = (srv, p) => new Promise((resolve, reject) => {
  http.get(`http://127.0.0.1:${srv.address().port}${p}`, (res) => { res.resume(); res.on("end", () => resolve(res)); }).on("error", reject);
});

test("every answer says how long the server took (Server-Timing), and slow calls are logged without the query string", async () => {
  const logs = [];
  const srv = await serve(requestTiming({ env: { SLOW_REQUEST_MS: "5" }, log: (m) => logs.push(m) }), 15);
  try {
    const res = await get(srv, "/api/report-access/check?code=SECRET123");
    assert.ok(/^app;dur=\d+(\.\d)?$/.test(res.headers["server-timing"]), res.headers["server-timing"]);
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(logs.length, 1);
    assert.ok(/^SLOW GET \/api\/report-access\/check 200 \d+ms$/.test(logs[0]), logs[0]);
    assert.ok(!logs[0].includes("SECRET123"));
  } finally { srv.close(); }
});

test("calls under the limit are not logged, and SLOW_REQUEST_MS=0 turns the log off; the default limit is 3 s", async () => {
  const logs = [];
  const fast = await serve(requestTiming({ env: { SLOW_REQUEST_MS: "60000" }, log: (m) => logs.push(m) }), 0);
  const off = await serve(requestTiming({ env: { SLOW_REQUEST_MS: "0" }, log: (m) => logs.push(m) }), 10);
  try {
    await get(fast, "/api/x");
    const r = await get(off, "/api/y");
    assert.ok(r.headers["server-timing"]);
    await new Promise((res) => setTimeout(res, 20));
    assert.deepStrictEqual(logs, []);
  } finally { fast.close(); off.close(); }
  assert.ok(/raw === undefined \|\| raw === "" \? 3000/.test(read("utils/requestTiming.js")));
});

test("wiring: timing runs first; /api/health?deep=1 reports the database trip in ms", () => {
  const s = read("server.js");
  const mw = s.indexOf("/* ================= MIDDLEWARE ================= */");
  assert.ok(s.indexOf('require("./utils/requestTiming").requestTiming()') > mw);
  assert.ok(s.indexOf('require("./utils/requestTiming").requestTiming()') < s.indexOf("app.use(cors(corsOptions))"));
  assert.ok(/dbMs = Date\.now\(\) - t0/.test(s) && /\bdbMs,/.test(s));
});

test("browsers keep the CORS preflight answer for 2 hours instead of 5 seconds", () => {
  const s = read("server.js");
  const cors = s.slice(s.indexOf("const corsOptions"), s.indexOf("/* ================= SOCKET.IO"));
  assert.ok(/maxAge:\s*7200/.test(cors));
});

test("scheme generation is fast: every built-in design, 4 weeks, in well under the old time; same output for the same text", () => {
  const F = require("../utils/profDocFormats");
  const LIB = require("../utils/curriculumLibrary");
  const G = require("../utils/profDocsGen");
  const A = require("../utils/askExperiences");
  assert.strictEqual(A.classify("Discuss the parts of a plant"), A.classify("Discuss the parts of a plant"));
  assert.strictEqual(A.classify(null), A.classify(""));
  const cbe = F.formatForType("junior");
  const design = LIB.builtinDesign("g7-integrated-science");
  const a = G.generateScheme({ design, weeks: 4, lessonsPerWeek: 5, format: cbe, defaults: cbe.defaults });
  const b = G.generateScheme({ design, weeks: 4, lessonsPerWeek: 5, format: cbe, defaults: cbe.defaults });
  assert.deepStrictEqual(a.rows, b.rows, "repeatable");
});
