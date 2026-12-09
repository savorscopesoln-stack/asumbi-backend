/* Update 53 — (1) fix: the Doravo Finance account could not open Festive themes (403 "can only open the
   finance desk"): /api/festive and /api/schools-registry were missing from utils/financeScope.js.
   (2) Mock school + mini schools: Finance marks one school as a mock school (type the key), creates mini
   schools (name + type) and puts existing people in them; members see the mini school's name and type. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u53MiniSchools.test.js");
const express = require("express");
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const MS = require("../utils/miniSchools");
const IP = require("../utils/institutionProfiles");
const C = require("../utils/tenancy/catalog");
const { createRegistry } = require("../utils/tenancy/registry");
const createRouter = require("../routes/schoolsRegistry");
const { allowedForFinance, financeScope } = require("../utils/financeScope");
const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");
const quiet = { log() {}, warn() {}, error() {} };

test("fix: Finance can open Festive themes and Schools; still blocked from school data", () => {
  for (const p of ["/api/festive/desk", "/api/festive/desk?date=2026-12-25", "/api/festive/public", "/api/schools-registry/desk", "/api/schools-registry/desk/asumbi/mini"]) assert.ok(allowedForFinance(p), p);
  for (const p of ["/api/students", "/api/festivex", "/api/schools-registryx/desk"]) assert.ok(!allowedForFinance(p), p);
  const tok = jwt.sign({ role: "finance", id: null }, process.env.JWT_SECRET || "doravo_core_secret");
  let passed = false; let code = 0;
  financeScope({ originalUrl: "/api/festive/desk", headers: { authorization: `Bearer ${tok}` } }, { status(c) { code = c; return { json() {} }; } }, () => { passed = true; });
  assert.ok(passed && !code, "the exact request from the bug report now passes");
});

const MINI = { id: 7, name: "Doravo Demo Primary", institutionType: "primary", institutionOptions: null, motto: "Learn and grow" };

test("overlay: a member sees the mini school's name, motto and type; everyone else the real school", () => {
  const row = { schoolName: "Asumbi TTC", motto: "Real", institutionType: "ttc", logoUrl: "/uploads/x.png" };
  assert.strictEqual(MS.overlaySettings(row), row, "no mini school -> same row");
  MS.runWithMini(MINI, () => {
    const o = MS.overlaySettings(row);
    assert.deepStrictEqual([o.schoolName, o.motto, o.institutionType, o.logoUrl], ["Doravo Demo Primary", "Learn and grow", "primary", "/uploads/x.png"]);
    assert.strictEqual(IP.profileFromSettings(row).key, "primary", "server-made documents use the mini school's type");
    assert.strictEqual(row.schoolName, "Asumbi TTC", "the real row is not changed");
  });
  assert.strictEqual(IP.profileFromSettings(row).key, "ttc");
  MS.runWithMini(null, () => assert.strictEqual(MS.currentMini(), null));
});

test("overlay reaches loadCurriculum, the report header and the school-settings route", async () => {
  const pool = { request() { return { async query() { return { recordset: [{ id: 1, schoolName: "Asumbi TTC", institutionType: "ttc" }] }; } }; } };
  const { loadCurriculum } = require("../utils/curriculumOptions");
  assert.strictEqual((await loadCurriculum(pool)).type, "ttc");
  await new Promise((done) => MS.runWithMini({ ...MINI, institutionType: "senior" }, async () => {
    assert.strictEqual((await loadCurriculum(pool)).type, "senior");
    const h = await require("../utils/reportExport").getInstitutionHeader(pool);
    assert.strictEqual(h.schoolName, "Doravo Demo Primary"); assert.strictEqual(h.profile.key, "senior");
    done();
  }));
  const s = read("routes/schoolSettings.js");
  assert.ok(/MS\.currentMini\(\)[\s\S]{0,200}MS\.overlaySettings\(settingsRow\)/.test(s));
  assert.ok(/overlaySettings/.test(read("routes/studentFees.js")), "receipts too");
});

test("membership: looked up per person, cached, invalidated; never throws", async () => {
  let queries = 0;
  const pool = { request() { const r = { input() { return r; }, async query(q) {
    if (/CREATE|IF OBJECT_ID|sys\.indexes/.test(q)) return { recordset: [] };
    queries++;
    return { recordset: [{ source: "Students", person_id: 12, id: 3, name: "Mini Senior", institution_type: "senior", institution_options: null, motto: null }] };
  } }; return r; } };
  MS.invalidate("mock1");
  const a = await MS.membershipFor({ tenant: "mock1", pool, source: "Students", id: 12, now: 1000 });
  assert.strictEqual(a.name, "Mini Senior"); assert.strictEqual(a.institutionType, "senior");
  assert.strictEqual(await MS.membershipFor({ tenant: "mock1", pool, source: "Teachers", id: 12, now: 2000 }), null, "same id, other table");
  assert.strictEqual(queries, 1, "cached");
  await MS.membershipFor({ tenant: "mock1", pool, source: "Students", id: 12, now: 1000 + 31000 });
  assert.strictEqual(queries, 2, "re-read after 30 s");
  MS.invalidate("mock1");
  await MS.membershipFor({ tenant: "mock1", pool, source: "Students", id: 12, now: 1000 + 32000 });
  assert.strictEqual(queries, 3, "re-read after a change");
  const bad = { request() { throw new Error("db down"); } };
  MS.invalidate("mock2");
  assert.strictEqual(await MS.membershipFor({ tenant: "mock2", pool: bad, source: "Students", id: 1 }), null);
  assert.strictEqual(await MS.membershipFor({ tenant: "mock2", pool, source: "Finance", id: 1 }), null, "unknown source");
});

test("SQL: own tables, one mini school per person, people never with passwords, removals kept 30 days", () => {
  const s = MS.SCHEMA.join("\n");
  assert.ok(/PRIMARY KEY \(source, person_id\)/.test(s));
  assert.ok(/removed_at DATETIME2 NULL/.test(s));
  const src = read("utils/miniSchools.js");
  const peopleFn = src.slice(src.indexOf("async people("), src.indexOf("async classes("));
  assert.ok(!/password/i.test(peopleFn) && !/SELECT \*/.test(peopleFn));
  assert.ok(!/DELETE FROM (Students|Teachers|Users)\b/.test(src) && !/UPDATE (Students|Teachers|Users)\b/.test(src), "people are never changed or deleted");
  assert.strictEqual(MS.KEEP_REMOVED_DAYS, 30);
  assert.ok(/WHERE \(x\.s = N'Students' AND EXISTS/.test(src), "only real people can be added");
});

test("response cache: a mini school member never gets the main school's cached settings", () => {
  const { cacheResponse, clearAll } = require("../utils/responseCache");
  clearAll();
  const mw = cacheResponse({ ttl: 60, shared: true });
  const run = (mini, body) => new Promise((resolve) => {
    const req = { method: "GET", tenant: "mockc", originalUrl: "/api/school-settings", user: { role: "student", id: 1 }, miniSchool: mini };
    const headers = {};
    const res = { statusCode: 200, set(k, v) { headers[k] = v; return res; }, setHeader(k, v) { headers[k] = v; }, getHeader(k) { return headers[k]; },
      status(c) { res.statusCode = c; return res; }, json(b) { resolve({ body: b, hit: headers["X-Cache"] }); return res; } };
    mw(req, res, () => res.json(body));
  });
  return run(null, { schoolName: "Real" }).then(() => run(MINI, { schoolName: "Mini" })).then((r) => {
    assert.strictEqual(r.body.schoolName, "Mini", "different cache entry for the mini school");
    clearAll();
  });
});

/* ---------------- Finance › Schools › Mini schools API ---------------- */
function fakeRepo() {
  const st = { schools: [], members: [], next: 1 };
  return {
    st,
    async list() { return st.schools.map((s) => ({ ...s, members: st.members.filter((m) => m.mini === s.id).length })); },
    async create({ name, type, motto, by }) { const s = { id: st.next++, name, institutionType: type, motto, createdBy: by, removedAt: null }; st.schools.push(s); return s; },
    async update(id, v) { const s = st.schools.find((x) => x.id === id && !x.removedAt); if (!s) return null; Object.assign(s, { name: v.name, institutionType: v.type, motto: v.motto }); return s; },
    async remove(id) { const s = st.schools.find((x) => x.id === id); s.removedAt = "now"; return true; },
    async restore(id) { const s = st.schools.find((x) => x.id === id && x.removedAt); if (!s) return false; s.removedAt = null; return true; },
    async members(id) { return st.members.filter((m) => m.mini === id); },
    async addMembers(id, people) { for (const p of people) { st.members = st.members.filter((m) => !(m.source === p.source && m.id === p.id)); st.members.push({ ...p, mini: id }); } return { added: people.length }; },
    async removeMembers(id, people) { const before = st.members.length; st.members = st.members.filter((m) => !(m.mini === id && people.some((p) => p.source === m.source && p.id === m.id))); return { removed: before - st.members.length }; },
    async people() { return [{ source: "Students", id: 1, name: "Amina", username: "amina" }]; },
    async classes() { return [{ name: "Grade 7", n: 3 }]; },
  };
}
function app() {
  const keys = new Set(["default", "asumbi"]);
  const db = { hasTenant: (k) => keys.has(k), listTenantKeys: () => [...keys], getPool: async () => ({}), tenantMeta: () => ({ source: "env" }), TENANT_KEY_RE: /^[a-z][a-z0-9_]{1,39}$/, buildConfig: () => ({}) };
  const reg = createRegistry({ db, catalog: C.memoryCatalog(), env: {}, log: quiet, noTimer: true });
  const repo = fakeRepo();
  const invalidated = [];
  const ms = { ...MS, invalidate: (k) => invalidated.push(k), ensureSchema: async () => {} };
  const a = express();
  a.use("/api/schools-registry", createRouter({ db, registry: reg, env: {}, miniSchools: ms, miniRepo: () => repo,
    protect: (req, res, next) => { req.user = { role: "finance", username: "fin" }; next(); }, financeOnly: (req, res, next) => next() }));
  return { a, reg, repo, invalidated };
}
async function call(a, method, url, body) {
  const srv = a.listen(0);
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}${url}`, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  } finally { srv.close(); }
}
const U = "/api/schools-registry/desk/asumbi";

test("mock school: needs the typed school key; mini schools only in a mock school", async () => {
  const t = app();
  assert.strictEqual((await call(t.a, "POST", `${U}/mini`, { name: "X", type: "primary" })).status, 409, "not a mock school yet");
  assert.strictEqual((await call(t.a, "POST", `${U}/mock`, { on: true, confirm: "asumb" })).status, 400);
  const ok = await call(t.a, "POST", `${U}/mock`, { on: true, confirm: "Asumbi " });
  assert.strictEqual(ok.status, 200); assert.ok(/Nothing was deleted/.test(ok.body.message));
  assert.ok(t.reg.isMock("asumbi") && !t.reg.isMock("default"));
  const g = await call(t.a, "GET", `${U}/mini`);
  assert.strictEqual(g.body.mock, true);
  assert.deepStrictEqual(g.body.types.map((x) => x.key), IP.TYPE_KEYS, "every school type offered");
  assert.strictEqual((await call(t.a, "GET", "/api/schools-registry/desk/nope/mini")).status, 404);
});

test("mini schools: add, put people in, take out, edit, remove (type its name), restore; unmark only when none left", async () => {
  const t = app();
  await call(t.a, "POST", `${U}/mock`, { on: true, confirm: "asumbi" });
  assert.strictEqual((await call(t.a, "POST", `${U}/mini`, { name: "", type: "primary" })).status, 400);
  assert.strictEqual((await call(t.a, "POST", `${U}/mini`, { name: "X", type: "kindergarten" })).status, 400);
  const c = await call(t.a, "POST", `${U}/mini`, { name: "Demo Primary", type: "primary", motto: "Grow" });
  assert.strictEqual(c.status, 201); const id = c.body.school.id;
  assert.strictEqual(c.body.school.createdBy, "fin");
  const add = await call(t.a, "POST", `${U}/mini/${id}/members`, { add: [{ source: "Students", id: 1 }, { source: "Teachers", id: 4 }] });
  assert.strictEqual(add.body.added, 2);
  assert.strictEqual((await call(t.a, "GET", `${U}/mini/${id}/members`)).body.members.length, 2);
  assert.strictEqual((await call(t.a, "POST", `${U}/mini/${id}/members`, { remove: [{ source: "Teachers", id: 4 }] })).body.removed, 1);
  assert.strictEqual((await call(t.a, "PUT", `${U}/mini/${id}`, { name: "Demo Junior", type: "junior" })).body.school.institutionType, "junior");
  assert.strictEqual((await call(t.a, "POST", `${U}/mock`, { on: false, confirm: "asumbi" })).status, 409, "mini schools left");
  assert.strictEqual((await call(t.a, "POST", `${U}/mini/${id}/remove`, { confirm: "demo junior" })).status, 400, "exact name");
  const rm = await call(t.a, "POST", `${U}/mini/${id}/remove`, { confirm: "Demo Junior" });
  assert.strictEqual(rm.status, 200); assert.ok(/restore it for 30 days/.test(rm.body.message));
  assert.strictEqual(t.repo.st.members.length, 1, "membership kept for Restore");
  assert.strictEqual((await call(t.a, "POST", `${U}/mini/${id}/restore`)).status, 200);
  await call(t.a, "POST", `${U}/mini/${id}/remove`, { confirm: "Demo Junior" });
  assert.strictEqual((await call(t.a, "POST", `${U}/mock`, { on: false, confirm: "asumbi" })).status, 200);
  assert.ok(!t.reg.isMock("asumbi"));
  assert.ok(t.invalidated.filter((k) => k === "asumbi").length >= 5, "members see changes straight away");
  assert.strictEqual((await call(t.a, "GET", `${U}/people`)).status, 409, "people search only in a mock school");
});

test("wiring: server sets the mini school per request only in mock schools; Finance desk has the Mini schools screen", () => {
  const s = read("server.js");
  assert.ok(/claims = decoded/.test(s));
  assert.ok(/tenantRegistry\.isMock\(tenant\)[\s\S]{0,200}membershipFor\(/.test(s));
  assert.ok(/runWithTenant\(tenant, \(\) => require\("\.\/utils\/miniSchools"\)\.runWithMini\(mini, next\)\)/.test(s));
  const fe = path.join(__dirname, "..", "..", "frontend", "src", "components", "schools");
  if (fs.existsSync(fe)) {
    const d = fs.readFileSync(path.join(fe, "MiniSchoolsPanel.jsx"), "utf8");
    assert.ok(/\/mock`/.test(d) && /\/mini`/.test(d) && /\/members`/.test(d) && /\/restore`/.test(d));
  }
});
