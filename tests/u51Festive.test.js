/* Update 51 — Festive themes: a Kenyan festival calendar (fixed, computed Easter and gazetted tables),
   the resolver (windows, overlaps, Nairobi day, manual / off / custom), settings validation,
   the public endpoint (no login, never breaks the app) and the Finance desk (auth, audit, preview). */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u51Festive.test.js");
const express = require("express");
const fs = require("fs");
const path = require("path");
const C = require("../utils/festive/catalogue");
const ST = require("../utils/festive/store");
const createRouter = require("../routes/festive");

const at = (d, hhmm = "09:00") => Date.parse(`${d}T${hhmm}:00+03:00`);
const R = (d, s = {}) => C.resolve(C.mergeSettings(s), at(d));

test("calendar: Easter Sunday computed for 2026 and 2027", () => {
  assert.strictEqual(C.easterSunday(2026), "2026-04-05");
  assert.strictEqual(C.easterSunday(2027), "2027-03-28");
  assert.strictEqual(C.easterSunday(2028), "2028-04-16");
});

test("resolver: Christmas season, Jamhuri inside it, New Year crossing the year", () => {
  assert.strictEqual(R("2026-11-30"), null);
  assert.strictEqual(R("2026-12-01").id, "christmas");
  assert.strictEqual(R("2026-12-27").id, "christmas");
  assert.strictEqual(R("2026-12-28"), null);
  assert.strictEqual(R("2026-12-12").id, "jamhuri", "shortest window wins");
  assert.strictEqual(R("2026-12-13").id, "christmas");
  const ny = R("2027-01-02");
  assert.strictEqual(ny.id, "newyear"); assert.ok(/2027/.test(ny.greeting), "{year} filled in");
  assert.strictEqual(R("2026-12-31").greeting, ny.greeting);
});

test("resolver: Mashujaa, Diwali, Eid and Easter windows; Nairobi day boundary", () => {
  assert.strictEqual(R("2026-10-20").id, "mashujaa");
  assert.ok(/Mashujaa/.test(R("2026-10-20").greeting));
  assert.strictEqual(R("2026-11-08").id, "diwali");
  assert.strictEqual(R("2027-03-10").id, "eid-fitr");
  assert.strictEqual(R("2027-03-26").id, "easter");
  assert.strictEqual(R("2026-04-05").id, "easter");
  assert.strictEqual(R("2026-07-01"), null);
  // 22:30 UTC on 30 Nov is already 1 Dec in Nairobi
  assert.strictEqual(C.resolve(C.mergeSettings({}), Date.parse("2026-11-30T22:30:00Z")).id, "christmas");
  assert.strictEqual(C.resolve(C.mergeSettings({}), Date.parse("2026-11-30T20:30:00Z")), null);
});

test("resolver: off, manual, per-festival switch and Finance date override", () => {
  assert.strictEqual(R("2026-12-10", { mode: "off" }), null);
  const m = R("2026-07-01", { mode: "manual", manualId: "diwali" });
  assert.strictEqual(m.id, "diwali"); assert.strictEqual(m.source, "manual");
  assert.strictEqual(R("2026-12-10", { festivals: { christmas: { on: false } } }), null);
  const o = { festivals: { "eid-adha": { dates: { 2026: "2026-05-28" } } } };
  assert.strictEqual(R("2026-05-29", o).id, "eid-adha");
  assert.strictEqual(R("2026-05-27", { festivals: { christmas: { greeting: "Season's greetings", before: 0 } } }).id, "eid-adha");
  assert.strictEqual(R("2026-12-25", { festivals: { christmas: { greeting: "Season's greetings" } } }).greeting, "Season's greetings");
});

test("resolver: custom celebration in auto and manual mode", () => {
  const custom = { name: "Prize giving", greeting: "Congratulations, class of 2026", look: "newyear", start: "2026-07-01", end: "2026-07-03" };
  const a = R("2026-07-02", { custom });
  assert.strictEqual(a.id, "custom"); assert.strictEqual(a.look, "newyear"); assert.strictEqual(a.greeting, custom.greeting);
  assert.strictEqual(R("2026-07-04", { custom }), null);
  assert.strictEqual(R("2026-08-10", { custom, mode: "manual", manualId: "custom" }).id, "custom");
});

test("settings: bad values are cleaned, lengths capped, bad custom dropped", () => {
  const s = C.mergeSettings({ mode: "party", manualId: "nope", intensity: "max", overlay: 0, festivals: { christmas: { before: 99, after: -3, greeting: "x".repeat(200) }, diwali: { dates: { 2026: "2027-01-01", 2028: "2028-11-17" } } }, custom: { greeting: "Hi", start: "2026-07-05", end: "2026-07-01" } });
  assert.strictEqual(s.mode, "auto"); assert.strictEqual(s.manualId, "christmas"); assert.strictEqual(s.intensity, "light");
  assert.strictEqual(s.festivals.christmas.before, 31); assert.strictEqual(s.festivals.christmas.after, 0);
  assert.ok(s.festivals.christmas.greeting.length <= 60);
  assert.deepStrictEqual(s.festivals.diwali.dates, { 2028: "2028-11-17" }, "a date outside its year is refused");
  assert.strictEqual(s.custom, null);
  assert.strictEqual(C.FESTIVALS.length, 12);
  const ids = C.FESTIVALS.map((f) => f.id);
  for (const id of ["christmas", "mashujaa", "jamhuri", "madaraka", "diwali", "eid-fitr", "eid-adha", "easter", "newyear", "mazingira"]) assert.ok(ids.includes(id), id);
});

test("calendar: a full year lists every festival once, sorted", () => {
  const cal = C.calendar(C.mergeSettings({}), 2026);
  assert.strictEqual(cal.length, 12);
  const days = cal.map((c) => c.day);
  assert.deepStrictEqual([...days].sort(), days);
  assert.strictEqual(cal.find((c) => c.id === "mashujaa").day, "2026-10-20");
});

test("store: SQL statements use the pf_festive table", () => {
  assert.ok(/pf_festive/.test(ST.SCHEMA));
});

async function withApp(deps, fn) {
  const app = express();
  app.use("/api/festive", createRouter(deps));
  const srv = await new Promise((ok) => { const s = app.listen(0, "127.0.0.1", () => ok(s)); });
  const base = `http://127.0.0.1:${srv.address().port}/api/festive`;
  try { await fn(base); } finally { srv.close(); }
}
const fakeProtect = (req, res, next) => {
  const a = req.headers.authorization || "";
  if (!a) return res.status(401).json({ message: "Not authorised" });
  req.user = { name: a.includes("fin") ? "Finance Admin" : "Teacher", role: a.includes("fin") ? "finance" : "teacher" };
  next();
};
const fakeFinance = (req, res, next) => (req.user.role === "finance" ? next() : res.status(403).json({ message: "Finance only" }));

test("router: public endpoint needs no login, is cacheable and never fails", async () => {
  let t = at("2026-12-05");
  await withApp({ store: ST.memoryStore(), protect: fakeProtect, financeOnly: fakeFinance, now: () => t, cacheMs: 0 }, async (base) => {
    const r = await fetch(`${base}/public`);
    assert.strictEqual(r.status, 200);
    assert.ok(/max-age=300/.test(r.headers.get("cache-control")));
    const j = await r.json();
    assert.strictEqual(j.active.id, "christmas"); assert.strictEqual(j.today, "2026-12-05");
    t = at("2026-07-01");
    assert.strictEqual((await (await fetch(`${base}/public`)).json()).active, null);
  });
  const broken = { getSettings: async () => { throw new Error("db down"); }, saveSettings: async () => {}, getAudit: async () => [], saveAudit: async () => {} };
  const warn = console.warn; console.warn = () => {};
  try {
    await withApp({ store: broken, protect: fakeProtect, financeOnly: fakeFinance, now: () => at("2026-12-05"), cacheMs: 0 }, async (base) => {
      const r = await fetch(`${base}/public`);
      assert.strictEqual(r.status, 200);
      assert.strictEqual((await r.json()).active, null);
    });
  } finally { console.warn = warn; }
});

test("router: desk is Finance only; PUT saves, audits and the public view follows", async () => {
  const store = ST.memoryStore();
  await withApp({ store, protect: fakeProtect, financeOnly: fakeFinance, now: () => at("2026-12-05"), cacheMs: 0 }, async (base) => {
    assert.strictEqual((await fetch(`${base}/desk`)).status, 401);
    assert.strictEqual((await fetch(`${base}/desk`, { headers: { Authorization: "Bearer teacher" } })).status, 403);
    const F = { Authorization: "Bearer fin", "Content-Type": "application/json" };
    const g = await fetch(`${base}/desk?date=2026-10-20`, { headers: F });
    assert.strictEqual(g.status, 200); assert.strictEqual(g.headers.get("cache-control"), "no-store");
    const v = await g.json();
    assert.strictEqual(v.active.id, "christmas");
    assert.strictEqual(v.preview.active.id, "mashujaa");
    assert.strictEqual(v.festivals.length, 12);
    assert.ok(v.calendar[2026] && v.calendar[2027]);
    assert.ok(Array.isArray(v.upcoming));

    const off = await (await fetch(`${base}/desk`, { method: "PUT", headers: F, body: JSON.stringify({ settings: { mode: "off" } }) })).json();
    assert.strictEqual(off.active, null);
    assert.strictEqual(off.audit[0].what, "Switched festive themes off");
    assert.strictEqual(off.audit[0].by, "Finance Admin");
    assert.strictEqual((await (await fetch(`${base}/public`)).json()).active, null);

    const man = await (await fetch(`${base}/desk`, { method: "PUT", headers: F, body: JSON.stringify({ settings: { mode: "manual", manualId: "diwali" } }) })).json();
    assert.strictEqual(man.audit[0].what, "Showing Diwali now");
    const back = await (await fetch(`${base}/desk`, { method: "PUT", headers: F, body: JSON.stringify({ settings: { mode: "auto" } }) })).json();
    assert.strictEqual(back.audit[0].what, "Switched to automatic");
    assert.strictEqual(back.audit.length, 3);
    assert.strictEqual((await store.getSettings()).mode, "auto");
  });
});

test("wiring: server.js mounts /api/festive", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.ok(/app\.use\("\/api\/festive", require\("\.\/routes\/festive"\)\(\)\)/.test(src));
});
