/* Update 99: library resources by school type.
   The school owner asked for resource books, story books, activity books, questions and anything relevant to the
   different school types, for the school library. Defaults used (the owner skipped the questions): BOTH a free
   digital shelf (links to official / legal sites only, nothing copied) AND a suggested-books list the librarian
   adds to the catalogue in one go; the shelf is for the librarian, teachers and students. */
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool } = require("./helpers/mockPool");
suite("u99LibraryResources.test.js");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const SH = require("../services/library/shelf");
const L = require("../services/library/library");
const { DATA } = require("../utils/institutionProfiles");
const R = require("../utils/moduleRegistry");

/* ---------------- the data ---------------- */
test("data: every school type has free resources of several kinds and a suggested-books list", () => {
  const types = Object.keys(DATA.types);
  assert.strictEqual(types.length, 10);
  for (const t of types) {
    const free = SH.resourcesFor(t, "teacher");
    const kinds = new Set(free.map((r) => r.kind));
    assert.ok(free.length >= 10, `${t}: ${free.length} resources`);
    assert.ok(kinds.size >= 5, `${t}: ${kinds.size} kinds`);
    assert.ok(kinds.has("questions") || kinds.has("textbooks"), `${t}: questions or textbooks`);
    assert.ok(SH.resourcesFor(t, "student").length >= 10, `${t}: students see at least 10`);
    assert.ok(SH.suggestionsFor(t).length >= 10, `${t}: suggested books`);
  }
});

test("data: ids unique, types known, links https, kinds known, categories valid for the catalogue", () => {
  const ids = new Set();
  const cats = new Set(L.CATEGORIES.map(([k]) => k));
  const kinds = new Set(SH.KINDS.map(([k]) => k));
  for (const x of [...SH.RESOURCES, ...SH.SUGGESTED]) {
    assert.ok(!ids.has(x.id), `duplicate ${x.id}`);
    ids.add(x.id);
    assert.ok(x.types.length && x.types.every((t) => DATA.types[t]), `${x.id}: types`);
  }
  for (const r of SH.RESOURCES) {
    assert.ok(/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(\/|$)/.test(r.url), `${r.id}: ${r.url}`);
    assert.ok(kinds.has(r.kind), `${r.id}: kind ${r.kind}`);
    assert.ok(["all", "staff"].includes(r.who), `${r.id}: who`);
    assert.ok(r.title && r.by && r.desc && r.levels, `${r.id}: text`);
  }
  for (const b of SH.SUGGESTED) {
    assert.ok(cats.has(b.category), `${b.id}: category ${b.category}`);
    assert.ok(b.title.length <= 300 && (b.author || "").length <= 200 && (b.publisher || "").length <= 150, `${b.id}: column lengths`);
    assert.ok((b.subject || "").length <= 100 && (b.level || "").length <= 60, `${b.id}: subject/level lengths`);
    assert.ok(L.validateTitle({ title: b.title, category: b.category, copies: 1 }, { creating: true }).value, `${b.id}: valid title`);
  }
  assert.ok(L.CATEGORIES.some(([k, l]) => k === "activity" && l === "Activity book"), "new Activity book category");
});

test("data: Senior School set books 2026-2030 (Ministry circular 23 Feb 2026) are all there", () => {
  const titles = SH.suggestionsFor("senior").map((b) => b.title);
  for (const t of ["Dreams Denied", "Dear Mama", "The Gold Coin and Other Stories", "Voices from the Woods", "The Parting Clouds",
    "Mlemavu? Sio Mimi", "Fumbo la Baba", "Jahazi la Mchongoma", "Dila ya Ushairi", "Kichaa cha Mlungula na Hadithi Nyingine"]) {
    assert.ok(titles.includes(t), `missing ${t}`);
  }
  assert.ok(titles.includes("Fathers of Nations") && titles.includes("The Samaritan"), "KCSE 2023-2026 set books for the last 8-4-4 candidates");
  assert.ok(!SH.suggestionsFor("primary").some((b) => b.title === "Dreams Denied"), "set books stay with Senior School");
});

test("data: each type gets its own exam material (KNEC, Cambridge, Edexcel, AP, CDACC)", () => {
  const has = (t, id) => SH.resourcesFor(t, "teacher").some((r) => r.id === id);
  assert.ok(has("cambridge", "cambridge-pp") && !has("edexcel", "cambridge-pp"));
  assert.ok(has("edexcel", "pearson-pp") && !has("cambridge", "pearson-pp"));
  assert.ok(has("american", "ap-central"));
  assert.ok(has("tvet", "cdacc") && has("tti", "cdacc") && !has("primary", "cdacc"));
  assert.ok(has("junior", "knec-cba") && has("primary", "knec-cba"));
  assert.ok(has("ttc", "tessa") && has("ttc", "kicd-dte"));
  assert.ok(has("primary", "asb") && has("primary", "storyweaver"));
});

test("students: only resources open to everyone (no teacher-only or school-login sites)", () => {
  for (const t of Object.keys(DATA.types)) {
    const s = SH.resourcesFor(t, "student");
    assert.ok(s.every((r) => r.who === "all"), t);
  }
  assert.ok(!SH.resourcesFor("junior", "student").some((r) => r.id === "knec-cba"));
  assert.ok(SH.resourcesFor("junior", "teacher").some((r) => r.id === "knec-cba"));
});

test("suggestions: books already in the catalogue are marked (same title, any case / punctuation)", () => {
  const rows = SH.suggestionsFor("senior", ["dear mama", "THE PARTING CLOUDS!"]);
  assert.strictEqual(rows.find((b) => b.title === "Dear Mama").in_catalogue, true);
  assert.strictEqual(rows.find((b) => b.title === "The Parting Clouds").in_catalogue, true);
  assert.strictEqual(rows.find((b) => b.title === "Dreams Denied").in_catalogue, false);
});

test("pickType: a known type wins; otherwise the school's own (normalised) type", () => {
  assert.strictEqual(SH.pickType("ib", "primary"), "ib");
  assert.strictEqual(SH.pickType("nonsense", "primary"), "primary");
  assert.strictEqual(SH.pickType(undefined, "junior"), "junior");
  assert.strictEqual(SH.pickType("__proto__", "senior"), "senior");
});

/* ---------------- database ---------------- */
const settingsPool = (type, titles = []) => makeMockPool([
  ["FROM SchoolSettings", () => (type === undefined ? [] : [{ institutionType: type }])],
  ["SELECT title FROM library_titles", () => titles.map((title) => ({ title }))],
]);

test("freeShelf: uses the school's type from School settings; ?type= shows another type", async () => {
  const own = await SH.freeShelf(settingsPool("cambridge").pool, { role: "teacher" });
  assert.strictEqual(own.type, "cambridge");
  assert.strictEqual(own.own_type, "cambridge");
  assert.ok(own.rows.some((r) => r.id === "cambridge-pp"));
  assert.strictEqual(own.types.length, 10);
  assert.ok(own.kinds.length >= 7);
  const other = await SH.freeShelf(settingsPool("cambridge").pool, { type: "tvet", role: "teacher" });
  assert.strictEqual(other.type, "tvet");
  assert.strictEqual(other.own_type, "cambridge");
  const none = await SH.freeShelf(settingsPool(undefined).pool, {});
  assert.ok(DATA.types[none.type], "no settings row: the default type");
});

test("addSuggested: adds picked books with their details and copies; skips ones already there and unknown ids", async () => {
  const made = [];
  const createTitle = async (_pool, body) => { made.push(body); return { id: 100 + made.length, copies: Array.from({ length: body.copies }, (_, i) => ({ accession_no: `LIB-0000${i + 1}` })) }; };
  const { pool } = settingsPool("senior", ["Dear Mama"]);
  const out = await SH.addSuggested(pool, { items: [{ id: "s-dreams-denied", copies: 40 }, { id: "s-dear-mama", copies: 5 }, { id: "nope" }, { id: "r-kamusi", copies: 0 }] }, "Librarian Mary", { createTitle });
  assert.strictEqual(out.status, 200);
  assert.strictEqual(out.body.added.length, 2);
  assert.strictEqual(made[0].title, "Dreams Denied");
  assert.strictEqual(made[0].author, "James Karuga");
  assert.strictEqual(made[0].publisher, "Storymoja");
  assert.strictEqual(made[0].category, "reader");
  assert.strictEqual(made[0].copies, 40);
  assert.strictEqual(made[1].copies, 0, "0 copies allowed (buying them later)");
  assert.strictEqual(out.body.skipped.length, 2);
  assert.ok(out.body.skipped.some((s) => s.id === "s-dear-mama" && /already/.test(s.reason)));
  assert.ok(/2 books added with 40 copies\. 2 skipped\./.test(out.body.message), out.body.message);
});

test("addSuggested: nothing picked is 400; a refused book is reported, not thrown", async () => {
  assert.strictEqual((await SH.addSuggested(settingsPool("senior").pool, { items: [] }, "M")).status, 400);
  const createTitle = async () => ({ status: 400, body: { message: "Copies must be 0 to 200." } });
  const out = await SH.addSuggested(settingsPool("senior").pool, { items: [{ id: "s-dreams-denied", copies: 999 }] }, "M", { createTitle });
  assert.strictEqual(out.status, 400);
  assert.ok(/Copies must be 0 to 200/.test(out.body.message));
});

test("addSuggested: the real createTitle stores the book (no ISBN) with N copies", async () => {
  const { pool, log } = makeMockPool([
    ["FROM SchoolSettings", () => [{ institutionType: "primary" }]],
    ["SELECT title FROM library_titles", () => []],
    ["INSERT INTO library_titles", () => [{ id: 31 }]],
    ["INSERT INTO library_copies", () => [{ id: 1, accession_no: "LIB-00001" }, { id: 2, accession_no: "LIB-00002" }]],
  ]);
  const out = await SH.addSuggested(pool, { items: [{ id: "f-handa", copies: 2 }] }, "Mary");
  assert.strictEqual(out.status, 200, JSON.stringify(out.body));
  const ins = log.find((l) => l.matched === "INSERT INTO library_titles");
  assert.ok(ins, "title inserted");
  assert.ok(Object.values(ins.inputs).includes("Handa's Surprise"));
  assert.ok(Object.values(ins.inputs).includes("fiction"));
  assert.strictEqual(ins.inputs.isbn, null, "ISBN left empty (differs by edition)");
  assert.strictEqual(out.body.added[0].copies, 2);
  assert.strictEqual(out.body.added[0].first, "LIB-00001");
});

/* ---------------- routes, mount and licence ---------------- */
async function call(router, method, url, { user, body, pool, query } = {}) {
  return new Promise((resolve) => {
    const req = { method, url, originalUrl: url, path: url.split("?")[0], query: query || {}, body: body || {}, user, pool: pool || makeMockPool([]).pool, headers: {}, app: { get: () => null } };
    const res = {
      statusCode: 200, headers: {}, headersSent: false,
      setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; this.headersSent = true; resolve(this); return this; }, end(b) { this.body = b; this.headersSent = true; resolve(this); },
    };
    router.handle(req, res, () => resolve({ statusCode: 404 }));
  });
}

test("routes: students and teachers open the free shelf; a student cannot switch the type; suggested is librarian-only", async () => {
  const shelf = require("../routes/libraryShelf")();
  const st = await call(shelf, "GET", "/", { user: { id: 9, role: "student" }, pool: settingsPool("junior").pool, query: { type: "ib" } });
  assert.strictEqual(st.statusCode, 200);
  assert.strictEqual(st.body.type, "junior");
  assert.ok(st.body.rows.every((r) => r.who === "all"));
  const te = await call(shelf, "GET", "/", { user: { id: 7, role: "teacher" }, pool: settingsPool("junior").pool, query: { type: "ib" } });
  assert.strictEqual(te.body.type, "ib");
  const lib = require("../routes/library")({ actorName: async () => "Mary" });
  assert.strictEqual((await call(lib, "GET", "/suggested", { user: { id: 7, role: "teacher" } })).statusCode, 403);
  assert.strictEqual((await call(lib, "POST", "/suggested", { user: { id: 9, role: "student" }, body: { items: [{ id: "f-handa" }] } })).statusCode, 403);
  const ok = await call(lib, "GET", "/suggested", { user: { id: 2, role: "sub_admin", permissions: ["Library"] }, pool: settingsPool("primary").pool });
  assert.strictEqual(ok.statusCode, 200);
  assert.strictEqual(ok.body.type, "primary");
  assert.ok(ok.body.rows.length >= 10);
});

test("mount and licence: /api/library-shelf behind protect + the library module + its own Free resources switch", () => {
  const server = read("server.js");
  assert.ok(/app\.use\("\/api\/library-shelf", protect, moduleGate\("library"\), featureGate\("library", "shelf"\), require\("\.\/routes\/libraryShelf"\)\(\)\)/.test(server));
  const f = R.findFeature("library", "shelf");
  assert.ok(f && f.api.includes("/api/library-shelf"));
  assert.deepStrictEqual(f.pages, { student: ["/student/library"], teacher: ["/teacher/library"] });
  assert.deepStrictEqual(R.MODULE_DEFS.library.pages, { admin: ["Library"], student: ["/student/library"], teacher: ["/teacher/library"] });
  assert.strictEqual(R.featureForApi("/api/library-shelf").moduleKey, "library");
  const off = R.unlicensedPages({ library: { enabled: false, flags: [] } });
  assert.ok(off.student.includes("/student/library") && off.teacher.includes("/teacher/library") && off.admin.includes("Library"));
});
