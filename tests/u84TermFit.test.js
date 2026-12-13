/* Update 84: Professional Documents and Teacher Docs ask for the document details first; the ticked sub strands
   must fill the term exactly. A teacher training college (TTC, DTE format, hours) has Term 1 to Term 9.
   Covers the term lists per level, the settings / create / doc-shop limits, and that the capacity the browser
   shows (frontend termCapacity) equals what the generator places. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u84TermFit.test.js");
const F = require("../utils/profDocFormats");
const G = require("../utils/profDocsGen");
const P = require("../utils/institutionProfiles");
const LIB = require("../utils/curriculumLibrary");
const R = require("../utils/docShop/rules");
const S = require("../utils/docShop/service");
const ST = require("../utils/docShop/store");
// a private copy of the router: u27 and other suites share the cached one and its deps, and the suites run concurrently
const ROUTER_PATH = require.resolve("../routes/profDocs");
const shared = require.cache[ROUTER_PATH];
delete require.cache[ROUTER_PATH];
const router = require("../routes/profDocs");
if (shared) require.cache[ROUTER_PATH] = shared;

test("formats: a TTC has Term 1 to Term 9 with default weeks; schools keep 3 terms (max 4)", () => {
  assert.deepEqual(F.termsForType("ttc"), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(F.maxTermForType("ttc"), 9);
  assert.deepEqual(F.termWeeksForType("ttc"), { 1: 13, 2: 14, 3: 9, 4: 13, 5: 14, 6: 9, 7: 13, 8: 14, 9: 9 });
  for (const t of ["primary", "junior", "senior", "tvet", "cambridge"]) {
    assert.deepEqual(F.termsForType(t), [1, 2, 3], t);
    assert.equal(F.maxTermForType(t), 4, t);
  }
  F.termWeeksForType("ttc")[1] = 99;
  assert.equal(F.TTC_TERM_WEEKS[1], 13, "callers get a copy");
});

test("generator capacity = teaching weeks from the start week, less breaks in range, times lessons a week", () => {
  const design = { strands: [{ no: "1.0", name: "A", subs: [{ no: "1.1", name: "x", lessons: 4 }, { no: "1.2", name: "y", lessons: 8 }] }] };
  // same cases as frontend scripts/test-term-fit.mjs (termCapacity)
  assert.equal(G.generateScheme({ design, weeks: 13, lessonsPerWeek: 3, breaks: [] }).capacity, 39);
  assert.equal(G.generateScheme({ design, weeks: 13, lessonsPerWeek: 3, breaks: [{ week: 7 }] }).capacity, 36);
  assert.equal(G.generateScheme({ design, weeks: 13, lessonsPerWeek: 3, startWeek: 3, breaks: [{ week: 2 }, { week: 7 }] }).capacity, 30);
  // an exact fit places everything and adds no revision rows
  const g = G.generateScheme({ design, weeks: 4, lessonsPerWeek: 3, breaks: [] });
  assert.equal(g.totalLessons, 12); assert.equal(g.placedLessons, 12); assert.equal(g.unplaced.length, 0);
  assert.ok(!g.rows.some((r) => r.subStrand === "Revision / catch-up"));
});

/* ---------------- school workspace routes ---------------- */
let TYPE = "ttc";
let REPO;
const MINE = {
  institution: async () => ({ schoolName: "Kisumu TTC", address: "P.O. Box 1, Kisumu", profile: P.profileFromSettings({ institutionType: TYPE }) }),
  issue: async () => null, protect: () => false, notifyUsers: async () => {}, officeRecipients: async () => [], repo: () => REPO,
};
Object.assign(router._deps, MINE);
const withDeps = (fn) => fn();
const layer = (method, path) => router.stack.find((x) => x.route && x.route.path === path && x.route.methods[method]);
async function call(method, path, { user, params = {}, query = {}, body = {} } = {}) {
  const l = layer(method, path);
  const res = { statusCode: 200, headers: {}, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.set = res.setHeader;
  res.json = (b) => { res.body = b; return res; };
  res.send = (b) => { res.body = b; return res; };
  await l.route.stack[l.route.stack.length - 1].handle({ user, params, query, body, pool: {}, get: () => "portal.test", protocol: "https" }, res);
  return res;
}
const T1 = { id: 11, role: "teacher", name: "Mr. Otieno" };
const ADMIN = { id: 1, role: "admin", name: "Principal" };
const SEED = (settings = {}) => ({ assignments: [{ teacherId: 11, teacher: "Mr. Otieno", subjectId: 3, subject: "Mathematics Education", classId: 7, className: "DPTE Year 3" }], teachers: [{ id: 11, name: "Mr. Otieno" }], settings });
let last = Promise.resolve();
const serial = (name, fn) => { const p = last.then(() => fn()); last = p.catch(() => {}); test(name, () => p); };

serial("routes: a TTC lists Term 1 to Term 9, saves Term 9 weeks and creates a Term 9 scheme; a school stops at 4", () => withDeps(async () => {
  TYPE = "ttc"; REPO = router.memoryRepo(SEED());
  const meta = await call("get", "/meta", { user: T1 });
  assert.deepEqual(meta.body.terms, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(meta.body.termWeeks[9], 9);
  // weeks the college saved earlier for 3 terms are kept; the other terms get defaults
  REPO = router.memoryRepo(SEED({ termWeeks: { 1: 12, 2: 12, 3: 10 } }));
  const m2 = await call("get", "/meta", { user: T1 });
  assert.deepEqual(m2.body.terms, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(m2.body.termWeeks[1], 12); assert.equal(m2.body.termWeeks[8], 14);
  const put = await call("put", "/settings", { user: ADMIN, body: { reviewers: [], termWeeks: { 1: 12, 5: 11, 9: 8, 10: 5 }, breaks: [{ term: 9, week: 4 }, { term: 12, week: 3 }] } });
  assert.equal(put.statusCode, 200);
  const saved = REPO._state.settings;
  assert.equal(saved.termWeeks[9], 8); assert.ok(!saved.termWeeks[10], "no Term 10");
  assert.deepEqual(saved.breaks.map((b) => b.term), [9]);
  const dte = LIB.builtinDesign("dte-curriculum-studies");
  const gen = await call("post", "/generate/scheme", { user: T1, body: { designKey: dte.key, term: 9, lessonsPerWeek: 2, breaks: [] } });
  assert.equal(gen.statusCode, 200);
  assert.equal(gen.body.capacity, 16, "Term 9 weeks from settings (8) × 2 hours");
  const created = await call("post", "/docs", { user: T1, body: { kind: "scheme", subject: dte.subject, className: "DPTE Year 3", term: 9, year: 2027, designKey: dte.key, header: {}, rows: gen.body.rows } });
  assert.equal(created.statusCode, 201);
  assert.equal((await call("post", "/docs", { user: T1, body: { kind: "scheme", subject: dte.subject, className: "DPTE Year 3", term: 10, year: 2027, header: {}, rows: [] } })).statusCode, 400);

  TYPE = "junior"; REPO = router.memoryRepo(SEED());
  const j = await call("get", "/meta", { user: T1 });
  assert.deepEqual(j.body.terms, [1, 2, 3]);
  assert.equal((await call("post", "/docs", { user: T1, body: { kind: "scheme", subject: "Mathematics", className: "Grade 7", term: 5, year: 2027, header: {}, rows: [] } })).statusCode, 400);
  await call("put", "/settings", { user: ADMIN, body: { reviewers: [], termWeeks: { 1: 13, 2: 14, 3: 9, 4: 6, 9: 9 } } });
  assert.deepEqual(Object.keys(REPO._state.settings.termWeeks).map(Number), [1, 2, 3, 4], "schools: up to Term 4");
}));

/* ---------------- Teacher Docs (public portal) ---------------- */
test("Teacher Docs: each level carries its own terms; a TTC saves a Term 9 scheme, a school cannot", async () => {
  const ttc = R.TYPES.find((t) => t.key === "ttc");
  assert.deepEqual(ttc.terms, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(ttc.termWeeks[7], 13);
  assert.deepEqual(R.TYPES.find((t) => t.key === "junior").terms, [1, 2, 3]);
  const m = S.meta({});
  assert.deepEqual(m.types.find((t) => t.key === "ttc").terms.length, 9);
  const store = ST.memoryStore();
  const c = await S.signup(store, { name: "Grace Atieno", phone: "0712345679", email: "grace@example.com", password: "secret123", schoolName: "Kisumu TTC", schoolType: "ttc", terms: true });
  const key = S.library("ttc")[0].key;
  const body = { type: "ttc", designKey: key, subject: "Curriculum Studies", className: "Year 3", term: 9, year: 2027, lessonsPerWeek: 2, save: true };
  const saved = await S.generateScheme(store, c, body, R.mergeSettings({}));
  const doc = store._state.docs.find((x) => x.id === saved.id);
  assert.equal(doc.term, 9);
  assert.equal(doc.header.weeks, 9, "Term 9 default weeks");
  await assert.rejects(() => S.generateScheme(store, c, { ...body, term: 10 }, R.mergeSettings({})), /term/i);
  await assert.rejects(() => S.generateScheme(store, c, { ...body, type: "junior", designKey: S.library("junior")[0].key, term: 9 }, R.mergeSettings({})), /term/i);
});
