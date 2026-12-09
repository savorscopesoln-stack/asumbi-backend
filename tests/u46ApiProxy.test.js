/* Update 46: the website calls the API through its own address (www.doravocore.co.ke/api -> Vercel -> Render).
   The server must still see each visitor's own address, know the request was https, and keep a site's school
   database when the browser sends no Origin header (same-site GETs). */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u46ApiProxy.test.js");
const fs = require("fs");
const path = require("path");
const http = require("http");
const { clientIp, cleanAddress, firstAddress, trustsProxy, trustProxySetting, realClientIp } = require("../utils/clientIp");
const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");

const fakeReq = (headers = {}, remote = "10.10.0.5") => ({ headers, socket: { remoteAddress: remote } });

test("addresses are cleaned: ports, brackets, IPv4-in-IPv6 and zone ids go; anything that is not an address is refused", () => {
  assert.strictEqual(cleanAddress("41.90.1.2"), "41.90.1.2");
  assert.strictEqual(cleanAddress(" 41.90.1.2:5678 "), "41.90.1.2");
  assert.strictEqual(cleanAddress("[2001:DB8::1]:443"), "2001:db8::1");
  assert.strictEqual(cleanAddress("::ffff:41.90.1.2"), "41.90.1.2");
  assert.strictEqual(cleanAddress("fe80::1%eth0"), "fe80::1");
  for (const bad of ["", "unknown", "<script>", "1.2.3", "999.1.1.1", "x".repeat(100), null, undefined]) {
    assert.strictEqual(cleanAddress(bad), "", String(bad));
  }
  assert.strictEqual(firstAddress("garbage, 41.90.1.2, 76.76.21.9"), "41.90.1.2");
});

test("the visitor is the left-most forwarded address (Vercel replaces the header; Cloudflare/Render add hops to the right)", () => {
  // through the website: visitor, Vercel's egress, then Render's own hop
  assert.strictEqual(clientIp(fakeReq({ "x-forwarded-for": "41.90.64.7, 76.76.21.9, 10.0.0.1" }), {}), "41.90.64.7");
  // straight to Render
  assert.strictEqual(clientIp(fakeReq({ "x-forwarded-for": "105.160.3.4" }), {}), "105.160.3.4");
  // X-Real-IP when there is no usable X-Forwarded-For
  assert.strictEqual(clientIp(fakeReq({ "x-forwarded-for": "nonsense", "x-real-ip": "41.1.2.3" }), {}), "41.1.2.3");
  // nothing forwarded: the socket
  assert.strictEqual(clientIp(fakeReq({}), {}), "10.10.0.5");
  assert.strictEqual(clientIp({ headers: {} }, {}), "unknown");
  // TRUST_PROXY=off: forwarded headers are ignored (a server that is not behind a proxy)
  assert.strictEqual(clientIp(fakeReq({ "x-forwarded-for": "41.90.64.7" }), { TRUST_PROXY: "off" }), "10.10.0.5");
  assert.strictEqual(trustsProxy({}), true);
  assert.strictEqual(trustsProxy({ TRUST_PROXY: "false" }), false);
  assert.strictEqual(trustProxySetting({}), true);
  assert.strictEqual(trustProxySetting({ TRUST_PROXY: "0" }), false);
});

test("server.js trusts the proxy and fixes req.ip before the limiters, timing and routes", () => {
  const s = read("server.js");
  assert.ok(/app\.set\("trust proxy", trustProxySetting\(\)\)/.test(s));
  const iFix = s.indexOf("app.use(realClientIp())");
  assert.ok(iFix > 0);
  for (const later of ["requestTiming()", "app.use(cors(corsOptions))", 'app.use("/api/student-fees/hooks"', 'app.use("/uploads"']) {
    assert.ok(s.indexOf(later) > iFix, `${later} comes after the fix`);
  }
  // routes that read the header themselves now prefer the checked value
  for (const f of ["routes/auth.js", "routes/contact.js", "routes/lmsFeed.js", "routes/lmsGuardian.js", "routes/docVerify.js", "routes/feesVerify.js", "routes/lmsVerify.js", "routes/feeStructurePublic.js"]) {
    assert.ok(read(f).includes('req.clientIp || String((req.headers && req.headers["x-forwarded-for"])'), f);
  }
});

function serveExpress() {
  const express = require("express");
  const app = express();
  app.set("trust proxy", trustProxySetting({}));
  app.use(realClientIp({ env: {} }));
  app.get("/who", (req, res) => res.json({ ip: req.ip, clientIp: req.clientIp, protocol: req.protocol, secure: req.secure, hostname: req.hostname }));
  return new Promise((resolve) => { const srv = app.listen(0, "127.0.0.1", () => resolve(srv)); });
}
const getJson = (srv, headers) => new Promise((resolve, reject) => {
  http.get({ host: "127.0.0.1", port: srv.address().port, path: "/who", headers }, (res) => {
    let b = ""; res.on("data", (c) => { b += c; }); res.on("end", () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
  }).on("error", reject);
});

test("in a real Express app: each visitor gets their own req.ip, https is recognised, the site's host is seen", async () => {
  const srv = await serveExpress();
  try {
    const a = await getJson(srv, { "x-forwarded-for": "41.90.64.7, 76.76.21.9", "x-forwarded-proto": "https", "x-forwarded-host": "www.doravocore.co.ke" });
    const b = await getJson(srv, { "x-forwarded-for": "105.160.3.4, 76.76.21.9", "x-forwarded-proto": "https" });
    assert.strictEqual(a.ip, "41.90.64.7");
    assert.strictEqual(a.clientIp, "41.90.64.7");
    assert.strictEqual(b.ip, "105.160.3.4");
    assert.notStrictEqual(a.ip, b.ip, "two users behind the same proxy are two different addresses");
    assert.strictEqual(a.protocol, "https");
    assert.strictEqual(a.secure, true);
    assert.strictEqual(a.hostname, "www.doravocore.co.ke");
    const c = await getJson(srv, { "x-forwarded-for": "<script>alert(1)</script>" });
    assert.ok(/^(127\.0\.0\.1|::1)$/.test(c.ip), "a made-up value never becomes req.ip");
  } finally { srv.close(); }
});

function freshTenants(env) {
  const keys = ["DB_TENANTS", "DB_TENANT_HEADER_MAP", "DB_TENANT_ORIGIN_MAP", "DB_TENANT_HOST_MAP"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) { if (env[k] == null) delete process.env[k]; else process.env[k] = env[k]; }
  const p = require.resolve("../config/tenants");
  delete require.cache[p];
  const mod = require("../config/tenants");
  for (const k of keys) { if (saved[k] == null) delete process.env[k]; else process.env[k] = saved[k]; }
  delete require.cache[p];
  return mod;
}

test("a site in DB_TENANT_ORIGIN_MAP keeps its school database through the proxy (no Origin on same-site GETs)", () => {
  const t = freshTenants({
    DB_TENANTS: "eregi",
    DB_TENANT_ORIGIN_MAP: "https://eregi-portal.vercel.app:eregi",
    DB_TENANT_HOST_MAP: "eregi.asumbittc.ac.ke:eregi",
    DB_TENANT_HEADER_MAP: "eregi:eregi",
  });
  // the origin map is read correctly now (it used to split "https://…:eregi" at the first colon)
  assert.strictEqual(t.resolveTenantKey({ headers: { origin: "https://eregi-portal.vercel.app" } }), "eregi");
  // proxied GET: no Origin, Host is the Render name, X-Forwarded-Host is the site
  assert.strictEqual(t.resolveTenantKey({ headers: { host: "asumbi-backend.onrender.com", "x-forwarded-host": "eregi-portal.vercel.app" } }), "eregi");
  assert.strictEqual(t.resolveTenantKey({ headers: { host: "asumbi-backend.onrender.com", "x-forwarded-host": "eregi.asumbittc.ac.ke" } }), "eregi");
  // the main site stays on the default database; an explicit Origin still wins over the forwarded host
  assert.strictEqual(t.resolveTenantKey({ headers: { host: "asumbi-backend.onrender.com", "x-forwarded-host": "www.doravocore.co.ke" } }), "default");
  assert.strictEqual(t.resolveTenantKey({ headers: { origin: "https://www.doravocore.co.ke", "x-forwarded-host": "eregi-portal.vercel.app" } }), "default");
  assert.strictEqual(t.resolveTenantKey({ headers: { "x-db-tenant": "eregi" } }), "eregi");
  // no extra tenants configured: always default
  const t0 = freshTenants({});
  assert.strictEqual(t0.resolveTenantKey({ headers: { "x-forwarded-host": "eregi-portal.vercel.app" } }), "default");
});
