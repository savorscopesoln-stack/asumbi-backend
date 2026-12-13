/* update 95 — ID cards: settings, holders (system or typed in), the register with QR verification codes,
   reprints that keep their code, replaced and cancelled cards, access, licensing. */
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool } = require("./helpers/mockPool");
suite("idCards.test.js");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const I = require("../services/idcards/idcards");

test("settings: defaults; dates, designs, signature and booleans validated; lenient read drops junk", () => {
  const d = I.shapeSettings(null);
  assert.strictEqual(d.printFormat, "pvc");
  assert.strictEqual(d.mirrorBacks, true);
  assert.ok(I.TEMPLATE_RE.test(d.studentTemplate) && I.TEMPLATE_RE.test(d.staffTemplate));
  assert.strictEqual(I.validateSettings({ studentExpiry: "2027-02-30" }).ok, false, "not a real day");
  assert.strictEqual(I.validateSettings({ studentExpiry: "2027-12-31" }).value.studentExpiry, "2027-12-31");
  assert.strictEqual(I.validateSettings({ staffExpiry: "" }).value.staffExpiry, "");
  assert.strictEqual(I.validateSettings({ studentTemplate: "../x" }).ok, false);
  assert.strictEqual(I.validateSettings({ signature: "javascript:alert(1)" }).ok, false);
  assert.strictEqual(I.validateSettings({ signature: "data:image/png;base64,iVBORw0KGgo=" }).ok, true);
  assert.strictEqual(I.validateSettings({ signature: `data:image/png;base64,${"A".repeat(300000)}` }).ok, false, "too big");
  assert.strictEqual(I.validateSettings({ showGender: "yes" }).ok, false);
  assert.strictEqual(I.validateSettings({ printFormat: "a3" }).ok, false);
  assert.strictEqual(I.validateSettings({ studentTitle: "" }).value.studentTitle, "STUDENT IDENTITY CARD", "never an empty title");
  assert.strictEqual(I.validateSettings({ returnText: "<b>Return</b> to us" }).value.returnText.includes("<"), false);
  const lenient = I.shapeSettings(JSON.stringify({ printFormat: "zzz", showGender: false, studentExpiry: "bad" }));
  assert.deepStrictEqual([lenient.printFormat, lenient.showGender, lenient.studentExpiry], ["pvc", false, ""]);
});

test("holders: students, teachers and office accounts from the system; typed-in cards need a name and class/role", () => {
  const s = I.studentHolder({ id: 9, name: "Brian  Otieno", admissionNo: "ADM-9", studentClass: "Form 2 East", gender: "M", residence: "boarding", photoUrl: "/uploads/p/9.jpg" });
  assert.deepStrictEqual([s.key, s.type, s.name, s.number, s.classRole, s.gender, s.residence, s.photo], ["student:9", "student", "Brian Otieno", "ADM-9", "Form 2 East", "Male", "Boarder", "/id-cards/photo/student/9"]);
  const t = I.teacherHolder({ id: 5, name: "Achieng Odhiambo", staffId: "TSC-4411", subject: "Mathematics", photoUrl: null });
  assert.deepStrictEqual([t.key, t.type, t.number, t.classRole, t.extra, t.photo], ["teacher:5", "staff", "TSC-4411", "Teacher", "Mathematics", null]);
  assert.strictEqual(I.teacherHolder({ id: 6, name: "X Y", subject: "General" }).extra, "");
  assert.strictEqual(I.userHolder({ id: 3, name: "", username: "bursar", role: "sub_admin" }).name, "bursar");
  assert.strictEqual(I.manualHolder({ name: "Jo" }).ok, false);
  assert.strictEqual(I.manualHolder({ name: "Peter Kamau", type: "staff" }).ok, false, "role needed");
  const m = I.manualHolder({ name: "Peter Kamau", type: "staff", classRole: "Driver", number: "DRV/02" });
  assert.ok(m.ok);
  assert.deepStrictEqual([m.value.type, m.value.key, m.value.source], ["staff", "manual:staff:drv-02", "manual"]);
  assert.strictEqual(I.isCurrent("graduated"), false);
  assert.strictEqual(I.isCurrent("active"), true);
});

test("verification lines: school, class or role, expiry and card number — never the admission or staff number", () => {
  const h = I.studentHolder({ id: 9, name: "Brian Otieno", admissionNo: "ADM-9", studentClass: "Form 2 East" });
  const lines = I.verifyLines(h, { schoolName: "Kisumu Girls", expiresOn: "2027-12-31", serial: 2 });
  assert.deepStrictEqual(lines.map((l) => l[0]), ["School", "Class", "Valid until", "Card"]);
  assert.ok(!JSON.stringify(lines).includes("ADM-9"));
  assert.strictEqual(I.verifyLines({ ...h, type: "staff" }, { serial: 1 })[1][0], "Role");
  assert.strictEqual(I.verifyLines(h, { serial: 1 })[2][1], "No expiry");
});

/* A stateful stand-in for the tables the issue flow touches. */
function cardsPool({ students = [], settings = null } = {}) {
  const cards = [];
  const registered = [];
  const revoked = [];
  const { pool, log } = makeMockPool([
    ["FROM idcard_settings", () => (settings ? [{ settings_json: JSON.stringify(settings) }] : [])],
    ["FROM SchoolSettings", () => [{ schoolName: "Kisumu Day Secondary", phone: "0712 000 111", logoUrl: null }]],
    ["FROM Students WHERE id = @id", (inp) => students.filter((s) => s.id === inp.id)],
    ["FROM idcard_cards WHERE holder_key = @k AND status = 'active'", (inp) => cards.filter((c) => c.holder_key === inp.k && c.status === "active").slice(-1)],
    ["SELECT MAX(serial) AS n FROM idcard_cards", (inp) => [{ n: cards.filter((c) => c.holder_key === inp.k).reduce((m, c) => Math.max(m, c.serial), 0) || null }]],
    ["UPDATE idcard_cards SET status = 'replaced'", (inp) => { const c = cards.find((x) => x.id === inp.id); if (c) c.status = "replaced"; return []; }],
    ["UPDATE idcard_cards SET status = 'revoked'", (inp) => { const c = cards.find((x) => x.id === inp.id && x.status === "active"); if (c) { c.status = "revoked"; c.revoke_reason = inp.why; } return []; }],
    ["UPDATE idcard_cards SET template_id", (inp) => { const c = cards.find((x) => x.id === inp.id); if (c) c.template_id = inp.t; return []; }],
    ["INSERT INTO idcard_cards", (inp) => {
      const id = cards.length + 1;
      cards.push({ id, holder_key: inp.k, holder_type: inp.t, holder_name: inp.n, number: inp.num, class_role: inp.cr, template_id: inp.tpl, serial: inp.s,
        expires_on: inp.exp, doc_code: inp.code, doc_no: inp.dno, verify_url: inp.url, status: "active", extra_json: inp.x, issued_at: inp.at, issued_by_name: inp.by });
      return [{ id }];
    }],
    ["FROM idcard_cards WHERE id = @id", (inp) => cards.filter((c) => c.id === inp.id)],
  ]);
  let n = 0;
  const register = async (spec) => { registered.push(spec); n += 1; return { docNo: `ID-2026-${n}`, code: `ABCD-EFGH-JK${n}${n}`.slice(0, 14), url: `https://doravo.test/verify/doc/kdss/${n}` }; };
  const revokeCode = async (code, why) => { revoked.push([code, why]); };
  return { pool, log, cards, registered, revoked, register, revokeCode };
}

test("issue: a new card gets a QR code; printing it again keeps the code; a new expiry replaces it and revokes the old code", async () => {
  const brian = { id: 9, name: "Brian Otieno", admissionNo: "ADM-9", studentClass: "Form 2 East", gender: "M", status: "active", photoUrl: "/uploads/x.jpg" };
  const P = cardsPool({ students: [brian], settings: { studentExpiry: "2027-12-31" } });
  const deps = { actorName: "Office", register: P.register, revokeCode: P.revokeCode };
  const first = await I.issueCards(P.pool, { holders: [{ key: "student:9" }] }, deps);
  assert.strictEqual(first.status, 200, JSON.stringify(first.body));
  const c1 = first.body.cards[0];
  assert.deepStrictEqual([c1.serial, c1.expiresOn, c1.reprint, c1.number, c1.photo], [1, "2027-12-31", false, "ADM-9", "/id-cards/photo/student/9"]);
  assert.ok(c1.code && c1.verifyUrl);
  assert.strictEqual(P.registered[0].type, "id-card");
  assert.strictEqual(P.registered[0].ref, "id-card:student:9:1");
  assert.ok(!JSON.stringify(P.registered[0].lines).includes("ADM-9"), "no admission number in the public facts");
  assert.strictEqual(first.body.school.name, "Kisumu Day Secondary");

  const again = await I.issueCards(P.pool, { holders: [{ key: "student:9" }], templateId: "bold-sunset-dots" }, deps);
  const c2 = again.body.cards[0];
  assert.deepStrictEqual([c2.reprint, c2.code, c2.serial, c2.templateId], [true, c1.code, 1, "bold-sunset-dots"]);
  assert.strictEqual(P.registered.length, 1, "no new code for a reprint");
  assert.ok(/reprinted with the same code/.test(again.body.message));

  const renewed = await I.issueCards(P.pool, { holders: [{ key: "student:9" }], expiresOn: "2028-12-31" }, deps);
  const c3 = renewed.body.cards[0];
  assert.deepStrictEqual([c3.serial, c3.replaced, c3.expiresOn], [2, true, "2028-12-31"]);
  assert.notStrictEqual(c3.code, c1.code);
  assert.deepStrictEqual(P.revoked, [[c1.code, "Replaced by a new card"]]);
  assert.deepStrictEqual(P.cards.map((c) => c.status), ["replaced", "active"]);
});

test("issue: typed-in cards, overrides of what is printed, missing people and an empty list", async () => {
  const P = cardsPool({ students: [{ id: 4, name: "Faith Wanjiru Kamau", admissionNo: "A4", studentClass: "Grade 7", status: "active" }] });
  const deps = { actorName: "Office", register: P.register, revokeCode: P.revokeCode };
  assert.strictEqual((await I.issueCards(P.pool, { holders: [] }, deps)).status, 400);
  const out = await I.issueCards(P.pool, { holders: [
    { key: "student:4", override: { name: "Faith W. Kamau" } },
    { key: "student:999" },
    { manual: { name: "Peter Kamau", type: "staff", classRole: "Driver", number: "DRV/02" } },
    { manual: { name: "Al" } },
  ] }, deps);
  assert.strictEqual(out.status, 200);
  assert.deepStrictEqual(out.body.cards.map((c) => c.name), ["Faith W. Kamau", "Peter Kamau"]);
  assert.strictEqual(out.body.cards[1].type, "staff");
  assert.strictEqual(out.body.errors.length, 2);
  // no registry (it failed): the card still prints, without a code
  const P2 = cardsPool({ students: [{ id: 4, name: "Faith Kamau", admissionNo: "A4", studentClass: "Grade 7" }] });
  const noReg = await I.issueCards(P2.pool, { holders: [{ key: "student:4" }] }, { actorName: "Office", register: async () => null });
  assert.strictEqual(noReg.body.cards[0].code, null);
});

test("cancel: needs a reason; revokes the QR code; a cancelled card cannot be cancelled again", async () => {
  const P = cardsPool({ students: [{ id: 9, name: "Brian Otieno", admissionNo: "ADM-9", studentClass: "Form 2", status: "active" }] });
  const deps = { actorName: "Office", register: P.register, revokeCode: P.revokeCode };
  const c = (await I.issueCards(P.pool, { holders: [{ key: "student:9" }] }, deps)).body.cards[0];
  assert.strictEqual((await I.revokeCard(P.pool, c.id, { reason: "" }, deps)).status, 400);
  const ok = await I.revokeCard(P.pool, c.id, { reason: "Lost at the field" }, deps);
  assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
  assert.deepStrictEqual(P.revoked, [[c.code, "Lost at the field"]]);
  assert.strictEqual((await I.revokeCard(P.pool, c.id, { reason: "again" }, deps)).status, 409);
  assert.strictEqual((await I.revokeCard(P.pool, 999, { reason: "nope" }, deps)).status, 404);
});

async function call(router, method, url, { user, body, pool } = {}) {
  return new Promise((resolve) => {
    const req = { method, url, originalUrl: url, path: url.split("?")[0], query: {}, body: body || {}, user, pool: pool || makeMockPool([]).pool, headers: {}, app: { get: () => null } };
    const res = {
      statusCode: 200, headers: {}, headersSent: false,
      setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; this.headersSent = true; resolve(this); return this; }, end(b) { this.body = b; this.headersSent = true; resolve(this); },
    };
    router.handle(req, res, () => resolve({ statusCode: 404 }));
  });
}

test("routes: the principal and office accounts with the ID Cards page only; licensed module; schema wired", async () => {
  const r = require("../routes/idCards")({ actorName: async () => "Office" });
  assert.strictEqual((await call(r, "GET", "/settings", { user: { id: 7, role: "teacher" } })).statusCode, 403);
  assert.strictEqual((await call(r, "GET", "/settings", { user: { id: 2, role: "sub_admin", permissions: ["Library"] } })).statusCode, 403);
  const ok = await call(r, "GET", "/settings", { user: { id: 2, role: "sub_admin", permissions: ["ID Cards"] } });
  assert.strictEqual(ok.statusCode, 200);
  assert.strictEqual(ok.body.printFormat, "pvc");
  assert.strictEqual((await call(r, "GET", "/settings", { user: { id: 1, role: "admin" } })).statusCode, 200);
  assert.strictEqual((await call(r, "GET", "/cards/abc", { user: { id: 1, role: "admin" } })).statusCode, 404);
  assert.ok(require("../utils/pages").PAGE_KEYS.includes("ID Cards"));
  assert.ok(read("server.js").includes('app.use("/api/id-cards", protect, moduleGate("idcards"), featureGate("idcards", "cards"), require("./routes/idCards")())'));
  assert.ok(read("utils/ensureSchema.js").includes('require("../services/idcards/schema").ensureIdCardSchema(pool)'));
  const schema = require("../services/idcards/schema").SCHEMA.join("\n");
  assert.ok(/idcard_settings/.test(schema) && /idcard_cards/.test(schema) && !/dbo\./.test(schema));
  assert.ok(require("../utils/docKit/registry").TYPES["id-card"], "the registry knows ID cards");
});

/* ---------------- update 97: the photos and the logo really reach the card designer ---------------- */
test("update 97: the photo route sends the WHOLE picture (it used to answer 200 with 0 bytes, so cards showed a silhouette)", async () => {
  const http = require("http");
  const express = require("express");
  const dir = path.join(__dirname, "..", "uploads", "zz-u97-test", "photos");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "1-photo.jpg");
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Array.from({ length: 300 }, (_, i) => i % 251), 0xff, 0xd9]);
  fs.writeFileSync(file, bytes);
  let photoUrl = "/uploads/zz-u97-test/photos/1-photo.jpg";
  const pool = { request() { const q = { input() { return q; }, async query(s) {
    if (/FROM SchoolSettings/.test(s)) return { recordset: [{ schoolName: "Eregi", logoUrl: photoUrl }] };
    return { recordset: [{ photoUrl }] };
  } }; return q; } };
  const app = express();
  app.use((req, _res, next) => { req.pool = pool; req.user = { id: 1, role: "admin", source: "Users" }; next(); });
  app.use("/api/id-cards", require("../routes/idCards")({ actorName: async () => "Office" }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}/api/id-cards`;
  try {
    for (const p of ["/photo/student/7", "/photo/teacher/5", "/photo/user/3", "/logo"]) {
      const r = await fetch(base + p);
      assert.strictEqual(r.status, 200, p);
      assert.strictEqual(r.headers.get("content-type"), "image/jpeg", p);
      assert.ok(Buffer.from(await r.arrayBuffer()).equals(bytes), `${p}: every byte arrives`);
    }
    photoUrl = "https://api.doravo.co.ke/uploads/zz-u97-test/photos/1-photo.jpg"; // a full address also works
    assert.strictEqual((await fetch(base + "/photo/student/7")).status, 200);
    photoUrl = "/uploads/zz-u97-test/photos/missing.jpg";
    assert.strictEqual((await fetch(base + "/photo/student/7")).status, 404);
    assert.strictEqual((await fetch(base + "/photo/parent/7")).status, 404, "unknown kind");
  } finally {
    server.close();
    fs.rmSync(path.join(__dirname, "..", "uploads", "zz-u97-test"), { recursive: true, force: true });
  }
});

test("update 97: picture addresses -> files; office accounts use their own photo", () => {
  assert.strictEqual(I.diskPathOf(null), null);
  assert.strictEqual(I.diskPathOf("data:image/png;base64,AAAA"), null);
  assert.strictEqual(I.diskPathOf("/uploads/../server.js"), null);
  assert.strictEqual(I.diskPathOf("/etc/passwd"), null);
  const u = I.userHolder({ id: 3, name: "Jane Bursar", username: "bursar", role: "sub_admin", photoUrl: "/uploads/eregi/photos/b.jpg" });
  assert.deepStrictEqual([u.hasPhoto, u.photo], [true, "/id-cards/photo/user/3"]);
  assert.deepStrictEqual([I.userHolder({ id: 4, username: "clerk", role: "sub_admin" }).photo], [null]);
  assert.ok(read("services/idcards/idcards.js").includes("u.id, u.name, u.username, u.role, u.photoUrl"), "the staff list reads Users.photoUrl");
});
