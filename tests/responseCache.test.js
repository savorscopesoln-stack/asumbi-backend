/* responseCache — per-school read cache with write invalidation. */
const { EventEmitter } = require("events");
const { suite, test, assert } = require("./helpers/tinytest");
const rc = require("../utils/responseCache");

suite("responseCache.test.js");

const mkRes = () => {
  const res = new EventEmitter();
  res.statusCode = 200; res.headers = {}; res.sent = null;
  res.set = (k, v) => { res.headers[k] = v; return res; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.type = () => res;
  res.send = (b) => { res.sent = b; return res; };
  res.json = (b) => { res.sent = JSON.stringify(b); return res; };
  return res;
};
const run = (mw, req) => { const res = mkRes(); let nexted = false; mw(req, res, () => { nexted = true; }); return { res, nexted }; };
const get = (over = {}) => ({ method: "GET", originalUrl: "/api/subjects", tenant: "a", user: { id: 1, role: "teacher" }, ...over });
const handle = (mw, req, body) => { const r = run(mw, req); if (r.nexted) r.res.json(body); return r.res; };

test("MISS then HIT with identical body, handler skipped on HIT", () => {
  rc.clearAll(); const mw = rc.cacheResponse({ ttl: 30 });
  const a = handle(mw, get(), [{ id: 1 }]);
  assert.strictEqual(a.headers["X-Cache"], "MISS");
  const b = run(mw, get());
  assert.strictEqual(b.nexted, false);
  assert.strictEqual(b.res.headers["X-Cache"], "HIT");
  assert.strictEqual(b.res.sent, '[{"id":1}]');
});

test("schools never share entries", () => {
  rc.clearAll(); const mw = rc.cacheResponse({ ttl: 30 });
  handle(mw, get({ tenant: "a" }), [{ school: "A" }]);
  const other = run(mw, get({ tenant: "b" }));
  assert.strictEqual(other.nexted, true);
});

test("different users / roles / query strings are separate (unless shared)", () => {
  rc.clearAll(); const mw = rc.cacheResponse({ ttl: 30 });
  handle(mw, get(), ["u1"]);
  assert.strictEqual(run(mw, get({ user: { id: 2, role: "teacher" } })).nexted, true);
  assert.strictEqual(run(mw, get({ user: { id: 1, role: "admin" } })).nexted, true);
  assert.strictEqual(run(mw, get({ originalUrl: "/api/subjects?search=m" })).nexted, true);
  const sh = rc.cacheResponse({ ttl: 30, shared: true });
  handle(sh, get({ originalUrl: "/api/x" }), ["s"]);
  assert.strictEqual(run(sh, get({ originalUrl: "/api/x", user: { id: 99, role: "teacher" } })).nexted, false, "shared: same role, other user → HIT");
  assert.strictEqual(run(sh, get({ originalUrl: "/api/x", user: { id: 99, role: "student" } })).nexted, true, "shared still separates roles");
});

test("a write (any non-GET) clears that school only", () => {
  rc.clearAll(); const mw = rc.cacheResponse({ ttl: 30 });
  handle(mw, get({ tenant: "a" }), ["a"]); handle(mw, get({ tenant: "b" }), ["b"]);
  const w = mkRes(); rc.invalidateOnWrite({ method: "POST", tenant: "a" }, w, () => {}); w.emit("finish");
  assert.strictEqual(run(mw, get({ tenant: "a" })).nexted, true);
  assert.strictEqual(run(mw, get({ tenant: "b" })).nexted, false);
});

test("a FAILED write still clears (it may have partly applied)", () => {
  rc.clearAll(); const mw = rc.cacheResponse({ ttl: 30 });
  handle(mw, get(), ["x"]);
  const w = mkRes(); w.statusCode = 500; rc.invalidateOnWrite({ method: "DELETE", tenant: "a" }, w, () => {}); w.emit("finish");
  assert.strictEqual(run(mw, get()).nexted, true);
});

test("a read that started BEFORE a write is not stored afterwards", () => {
  rc.clearAll(); const mw = rc.cacheResponse({ ttl: 30 });
  const slow = run(mw, get());              // read begins (handler not finished yet)
  const w = mkRes(); rc.invalidateOnWrite({ method: "PUT", tenant: "a" }, w, () => {}); w.emit("finish"); // write lands
  slow.res.json(["pre-write data"]);        // slow read finishes with OLD data
  assert.strictEqual(run(mw, get()).nexted, true, "stale body must not have been cached");
});

test("TTL expiry", () => {
  rc.clearAll(); const mw = rc.cacheResponse({ ttl: 1 });
  handle(mw, get(), ["x"]);
  const realNow = Date.now; Date.now = () => realNow() + 1500;
  try { assert.strictEqual(run(mw, get()).nexted, true); } finally { Date.now = realNow; }
});

test("errors and non-200 are not cached; non-GET passes through", () => {
  rc.clearAll(); const mw = rc.cacheResponse({ ttl: 30 });
  const r = run(mw, get()); r.res.status(500); r.res.json({ message: "fail" });
  assert.strictEqual(run(mw, get()).nexted, true);
  assert.strictEqual(run(mw, get({ method: "POST" })).nexted, true);
});

test("kill switch RESPONSE_CACHE=off", () => {
  rc.clearAll(); const mw = rc.cacheResponse({ ttl: 30 });
  process.env.RESPONSE_CACHE = "off";
  try { handle(mw, get(), ["x"]); assert.strictEqual(run(mw, get()).nexted, true); } finally { delete process.env.RESPONSE_CACHE; }
});

test("oversized bodies are skipped", () => {
  rc.clearAll(); const mw = rc.cacheResponse({ ttl: 30 });
  handle(mw, get(), ["x".repeat(600 * 1024)]);
  assert.strictEqual(run(mw, get()).nexted, true);
});
