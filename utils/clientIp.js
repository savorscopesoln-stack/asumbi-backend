/* =========================================================
   clientIp — the real visitor's address (update 46)

   Since update 46 the website calls the API through its own address
   (www.doravocore.co.ke/api/... -> Vercel -> Render), so a request now passes
   up to three proxies before it reaches this server:

       visitor -> Vercel -> Cloudflare (Render's edge) -> Render's router -> us

   The socket address is always Render's router, the same for every user, so
   req.ip without help would put every school, student and teacher under ONE
   address (one noisy user would lock everybody out of a per-address limit).

   Vercel REPLACES X-Forwarded-For with the visitor's own address (it does not
   pass on a value the browser made up); Cloudflare and Render then add their
   own hops to the right. So the left-most entry is the visitor:
       through the website:  "<visitor>, <vercel>"      (+ Render's hops)
       straight to Render:   "<visitor>"                 (+ Render's hops)

   Someone calling the Render address directly with a hand-written
   X-Forwarded-For can still choose that left-most value. That was already true
   for every route that read the header before update 46; it only lets a caller
   pick which bucket of a per-address limit they land in. Per-user limits
   (signed-in calls) are not affected.

   Only well-formed IPv4/IPv6 addresses are accepted, so nothing a caller types
   ever reaches a log line, a database column or a limiter key as-is.

   Env:
     TRUST_PROXY   unset/"auto" -> trust the forwarded headers (Render, Vercel)
                   "off"/"false"/"0" -> use the socket address only (a server
                   that is NOT behind a proxy)
========================================================= */
const net = require("net");

const MAX_ENTRIES = 20; // a forwarded list is never this long in practice; stop a giant header from costing time

/* "1.2.3.4", "1.2.3.4:5678", "[2001:db8::1]:443", "::ffff:1.2.3.4" -> plain address, or "" when it is not one. */
function cleanAddress(raw) {
  let a = String(raw == null ? "" : raw).trim();
  if (!a || a.length > 64) return "";
  if (a.startsWith("[")) { // [v6]:port
    const end = a.indexOf("]");
    if (end < 0) return "";
    a = a.slice(1, end);
  } else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(a)) { // v4:port
    a = a.slice(0, a.lastIndexOf(":"));
  }
  const pct = a.indexOf("%"); // fe80::1%eth0
  if (pct > 0) a = a.slice(0, pct);
  if (/^::ffff:\d{1,3}(\.\d{1,3}){3}$/i.test(a)) a = a.slice(7);
  return net.isIP(a) ? a.toLowerCase() : "";
}

function firstAddress(list) {
  const parts = String(list == null ? "" : list).split(",", MAX_ENTRIES);
  for (const p of parts) {
    const a = cleanAddress(p);
    if (a) return a;
  }
  return "";
}

function trustsProxy(env = process.env) {
  const v = String((env && env.TRUST_PROXY) || "").trim().toLowerCase();
  return !["off", "false", "0", "no"].includes(v);
}

/* The visitor's address for this request (never empty: "unknown" when nothing usable is there). */
function clientIp(req, env = process.env) {
  const h = (req && req.headers) || {};
  const socketAddr = cleanAddress(req && req.socket && req.socket.remoteAddress);
  if (trustsProxy(env)) {
    const fwd = firstAddress(h["x-forwarded-for"]) || cleanAddress(h["x-real-ip"]);
    if (fwd) return fwd;
  }
  return socketAddr || "unknown";
}

/* Express setting for app.set("trust proxy", …). With it, req.protocol / req.secure / req.hostname follow
   X-Forwarded-Proto / -Host (https links in QR codes and verification pages). */
function trustProxySetting(env = process.env) {
  return trustsProxy(env) ? true : false;
}

/* Middleware: fixes req.ip for every route below it (rate limits, audit logs, download records, login
   lock-outs all read req.ip) and keeps the same value on req.clientIp. */
function realClientIp(opts = {}) {
  const env = opts.env || process.env;
  return function realClientIpMiddleware(req, res, next) {
    const ip = clientIp(req, env);
    try {
      Object.defineProperty(req, "ip", { value: ip, configurable: true, enumerable: true, writable: true });
    } catch { /* a frozen request object — leave Express's own value */ }
    req.clientIp = ip;
    next();
  };
}

module.exports = { clientIp, cleanAddress, firstAddress, trustsProxy, trustProxySetting, realClientIp };
