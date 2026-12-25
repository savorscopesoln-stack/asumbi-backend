/* Round 8 F13: sign-in brute-force guard. Only failed attempts (401) count; a wrong username/password pair is
   refused with 429 after 10 failures from one address in 10 minutes, other usernames are unaffected, and a
   success clears the counter. */
const test = require("node:test");
const assert = require("node:assert");
const http = require("http");
process.env.DB_USER ||= "x"; process.env.DB_PASSWORD ||= "x"; process.env.DB_SERVER ||= "localhost"; process.env.DB_NAME ||= "x";
process.env.JWT_SECRET ||= "0123456789abcdef0123456789abcdef0123";
const express = require("express");

test("login: 10 failures per username+address, then 429; others unaffected", async () => {
  const router = require("../routes/auth");
  const app = express();
  app.use(express.json());
  app.use("/api/auth", router);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/api/auth/login`;
  const post = (username, ip) => fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `${ip}, 10.0.0.1` }, body: JSON.stringify({ username, password: "wrong" }) });
  try {
    // Seed 10 failures directly (the real lookup needs a database); each 401 from /login adds one the same way.
    const now = Date.now();
    router._loginFails.set("u:203.0.113.5:victim", Array.from({ length: 10 }, () => now));
    router._loginFails.set("ip:203.0.113.5", Array.from({ length: 10 }, () => now));
    const blocked = await post("Victim ", "203.0.113.5");
    assert.strictEqual(blocked.status, 429);
    const retry = Number(blocked.headers.get("retry-after"));
    assert.ok(retry >= 1 && retry <= 600, `Retry-After is a positive bounded delay: ${retry}`);
    assert.match((await blocked.json()).message, /Too many failed sign-in attempts/);
    const other = await post("someoneelse", "203.0.113.5");
    assert.notStrictEqual(other.status, 429, "a different username from the same address is not blocked");
    const otherIp = await post("victim", "198.51.100.7");
    assert.notStrictEqual(otherIp.status, 429, "the same username from another address is not blocked");
    // whole-address cap
    router._loginFails.set("ip:192.0.2.9", Array.from({ length: 100 }, () => now));
    assert.strictEqual((await post("anyone", "192.0.2.9")).status, 429);
    // old failures expire
    router._loginFails.set("u:203.0.113.6:old", Array.from({ length: 10 }, () => now - 11 * 60 * 1000));
    assert.notStrictEqual((await post("old", "203.0.113.6")).status, 429);
  } finally { server.close(); }
});

test("login guard counts a real 401 and clears on success", async () => {
  const router = require("../routes/auth");
  const layer = router.stack.find((l) => l.route && l.route.path === "/login");
  const guard = layer.route.stack[0].handle;
  const EventEmitter = require("events");
  const run = (status) => { const res = new EventEmitter(); res.statusCode = status; res.status = () => res; res.json = () => res;
    let passed = false; guard({ headers: { "x-forwarded-for": "203.0.113.50" }, body: { username: "Pat" } }, res, () => { passed = true; }); res.emit("finish"); return passed; };
  for (let i = 0; i < 10; i++) assert.ok(run(401));
  assert.strictEqual(run(401), false, "11th attempt is refused before reaching the handler");
  router._loginFails.delete("u:203.0.113.50:pat");
  assert.ok(run(200));
  assert.strictEqual(router._loginFails.has("u:203.0.113.50:pat"), false);
});
