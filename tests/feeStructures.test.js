/* Fee structures: build, publish, send to parents / students, bill a term, student view, public link.
   Run: node --test tests/feeStructures.test.js   (from the backend folder) */
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");

const locks = require("../services/studentFees/locks");
const { createFeesService, _directoryCache } = require("../services/studentFees/service");
const { createMemoryNotifier } = require("../services/studentFees/notify");
const { createMemoryRepo } = require("./studentFees.memoryRepo");
const { createMemoryStructRepo } = require("./feeStructures.memoryRepo");
const {
  createFeeStructureService, normalizeInput, totalsOf, renderMessage, kePhone, newShareCode,
} = require("../services/feeStructures/service");
const { buildFeeStructurePdf, payLines } = require("../services/feeStructures/pdf");
const { STATEMENTS } = require("../services/feeStructures/schema");

const STUDENTS = [
  { id: 1, name: "Achieng Otieno", admissionNo: "ADM/015", studentClass: "Form 1", phone: "0712345678", email: "achieng@student.test", residence: "boarder", guardian1_phone: "0700111222", guardian2_phone: "+254 711 333 444", guardian1_email: "otieno@parent.test" },
  { id: 2, name: "Brian Otieno", admissionNo: "ADM/016", studentClass: "Form 1", phone: null, email: null, residence: "boarder", guardian1_phone: "0700 111 222", guardian1_email: "OTIENO@parent.test" }, // sibling: same parent
  { id: 3, name: "Cynthia Wanjiru", admissionNo: "ADM/101", studentClass: "Form 1", phone: "0733000222", residence: "day", guardian1_phone: "0722999888" },
  { id: 4, name: "Dennis Mutua", admissionNo: "ADM/102", studentClass: "Form 2", phone: "0744000333", residence: "boarder", guardian1_phone: "0700555666" },
  { id: 5, name: "Esther Gone", admissionNo: "ADM/001", studentClass: "Form 1", residence: "boarder", guardian1_phone: "0700777888", status: "graduated" },
  { id: 6, name: "Felix Noinfo", admissionNo: "ADM/103", studentClass: "Form 1", residence: null },
];

const INPUT = {
  name: "Form 1 Boarding",
  academic_year: "2027",
  classes: ["Form 1"],
  residence: "boarder",
  terms: ["Term 1", "Term 2", "Term 3"],
  items: [
    { vote_head: "Tuition", amounts: { "Term 1": "12,000", "Term 2": 10000, "Term 3": 8000 } },
    { vote_head: "Boarding", amounts: { "Term 1": 15000, "Term 2": 12000, "Term 3": 9000 } },
    { vote_head: "Activity", amounts: { "Term 1": 1500 } },
    { vote_head: "", amounts: {} }, // blank row left by the editor
  ],
  due_dates: { "Term 1": "2027-01-10", "Term 2": "2027-05-02" },
  notes: "Uniform is bought separately.",
};

function makeSenders({ configured = { sms: true, whatsapp: true, email: true } } = {}) {
  const log = { app: [], sms: [], whatsapp: [], email: [] };
  const reply = (k) => (configured[k] ? { ok: true } : { ok: false, skipped: true, reason: `${k} not configured` });
  return {
    log,
    senders: {
      inApp: async (ids, notice) => { log.app.push({ ids, notice }); },
      sms: async (m) => { log.sms.push(m); return reply("sms"); },
      whatsapp: async (m) => { log.whatsapp.push(m); return reply("whatsapp"); },
      email: async (m) => { log.email.push(m); return reply("email"); },
      available: async () => ({ ...configured }),
    },
  };
}

function setup(opts = {}) {
  _directoryCache.clear();
  locks.invalidate("default");
  const feesRepo = createMemoryRepo({ students: STUDENTS });
  const feesService = createFeesService({ repo: feesRepo, tenant: "default", notifier: createMemoryNotifier() });
  const repo = createMemoryStructRepo({ students: STUDENTS });
  const { log, senders } = makeSenders(opts);
  const fs = createFeeStructureService({
    repo, tenant: "shule", feesService, senders,
    buildPdf: async () => Buffer.from("%PDF-test"),
    school: async () => ({ name: "Shule Bora" }),
  });
  return { repo, feesRepo, feesService, fs, log };
}

test("schema is additive only", () => {
  for (const s of STATEMENTS) {
    assert.match(s, /IF (OBJECT_ID|NOT EXISTS)/, "every statement is guarded");
    assert.doesNotMatch(s, /\bDROP\b|\bALTER\s+TABLE\b.*\bDROP\b|\bTRUNCATE\b/i);
  }
});

test("normalizeInput tidies the editor's rows and refuses bad input with plain sentences", () => {
  const c = normalizeInput(INPUT);
  assert.equal(c.items.length, 3, "blank row dropped");
  assert.equal(c.items[0].amounts["Term 1"], 12000, "commas allowed");
  assert.equal(c.items[2].amounts["Term 2"], 0, "missing amount = 0");
  assert.equal(c.residence, "boarder");
  assert.deepEqual(c.due_dates, { "Term 1": "2027-01-10", "Term 2": "2027-05-02" });

  assert.throws(() => normalizeInput({ ...INPUT, name: " " }), /name/);
  assert.throws(() => normalizeInput({ ...INPUT, academic_year: "" }), /academic year/);
  assert.throws(() => normalizeInput({ ...INPUT, classes: [] }), /class/);
  assert.throws(() => normalizeInput({ ...INPUT, items: [] }), /vote head/);
  assert.throws(() => normalizeInput({ ...INPUT, items: [{ vote_head: "Tuition", amounts: { "Term 1": "abc" } }] }), /not a number/);
  assert.throws(() => normalizeInput({ ...INPUT, items: [{ vote_head: "Tuition", amounts: { "Term 1": -5 } }] }), /not a number/);
  assert.throws(() => normalizeInput({ ...INPUT, items: [{ vote_head: "", amounts: { "Term 1": 500 } }] }), /vote head name/);
  assert.throws(() => normalizeInput({ ...INPUT, items: [{ vote_head: "Tuition", amounts: {} }] }), /at least one/);
  assert.throws(() => normalizeInput({ ...INPUT, due_dates: { "Term 1": "10/01/2027" } }), /not a date/);
  assert.equal(normalizeInput({ ...INPUT, residence: "weird" }).residence, "all");
  assert.deepEqual(normalizeInput({ ...INPUT, terms: undefined, items: [{ vote_head: "Tuition", amounts: { "Term 1": 1 } }] }).terms, ["Term 1", "Term 2", "Term 3"]);
});

test("totals per term, per row and for the year", () => {
  const t = totalsOf(normalizeInput(INPUT));
  assert.deepEqual(t.byTerm, { "Term 1": 28500, "Term 2": 22000, "Term 3": 17000 });
  assert.deepEqual(t.rows, [30000, 36000, 1500]);
  assert.equal(t.year, 67500);
});

test("helpers: phone normalising, message placeholders, share codes", () => {
  assert.equal(kePhone("0712 345 678"), "254712345678");
  assert.equal(kePhone("+254 111 222333"), "254111222333");
  assert.equal(kePhone("12345"), null);
  assert.equal(renderMessage("{school} {link} {nope}", { school: "A", link: "L" }), "A L {nope}");
  const codes = new Set(Array.from({ length: 200 }, newShareCode));
  assert.equal(codes.size, 200);
  for (const c of codes) assert.match(c, /^[a-z2-9]{10}$/);
  for (const c of codes) assert.doesNotMatch(c, /[01oli]/, "no look-alike characters");
});

test("create, edit, copy, publish, new link, unpublish, delete", async () => {
  const { fs, repo } = setup();
  const s = await fs.create(INPUT, "admin1");
  assert.equal(s.status, "draft");
  assert.equal(s.share_code, null, "no link until published");
  assert.equal(s.totals.year, 67500);

  const edited = await fs.update(s.id, { ...INPUT, notes: "New note" }, "admin1");
  assert.equal(edited.notes, "New note");

  const pub = await fs.publish(s.id, "admin1");
  assert.equal(pub.status, "published");
  assert.match(pub.share_code, /^[a-z2-9]{10}$/);
  assert.ok(await fs.byShareCode(pub.share_code));

  const renewed = await fs.newLink(s.id, "admin1");
  assert.notEqual(renewed.share_code, pub.share_code);
  assert.equal(await fs.byShareCode(pub.share_code), null, "the old link stops at once");

  const copy = await fs.duplicate(s.id, { academic_year: "2028" }, "admin1");
  assert.equal(copy.status, "draft");
  assert.equal(copy.academic_year, "2028");
  assert.deepEqual(copy.due_dates, {}, "due dates do not carry into another year");
  assert.equal(copy.name, "Form 1 Boarding (copy)");

  await fs.unpublish(s.id, "admin1");
  assert.equal(await fs.byShareCode(renewed.share_code), null, "a draft never answers the public link");
  assert.equal(await fs.byShareCode("../../etc"), null);

  await fs.remove(copy.id, "admin1");
  await assert.rejects(fs.get(copy.id), /not found/);
  const actions = repo._db.audit.map((a) => a.action);
  for (const a of ["fee_structure_created", "fee_structure_updated", "fee_structure_published", "fee_structure_link_renewed", "fee_structure_copied", "fee_structure_unpublished", "fee_structure_deleted"]) {
    assert.ok(actions.includes(a), `audit has ${a}`);
  }
});

test("audience: boarders only, current students, siblings' parent counted once", async () => {
  const { fs } = setup();
  const s = await fs.create(INPUT, "a");
  const a = await fs.audienceSummary(s.id);
  assert.equal(a.students, 2, "Achieng + Brian (boarders, Form 1, not graduated)");
  assert.equal(a.parentPhones, 2, "0700111222 shared by the siblings + 0711333444");
  assert.equal(a.parentEmails, 1, "same email in two cases");
  assert.equal(a.studentPhones, 1);
  assert.equal(a.studentEmails, 1);
  assert.equal(a.unknownResidence, 1, "Felix has no boarder/day status recorded");
  assert.deepEqual(a.available, { sms: true, whatsapp: true, email: true });

  const all = await fs.create({ ...INPUT, residence: "all" }, "a");
  const b = await fs.audienceSummary(all.id);
  assert.equal(b.students, 4, "every current Form 1 student");
  assert.equal(b.noParentContact, 1, "Felix");
  assert.equal(b.unknownResidence, 0);

  const list = await fs.recipients(s.id);
  assert.deepEqual(list.map((r) => r.student), ["Achieng Otieno", "Brian Otieno"]);
  assert.equal(list[0].guardianPhone, "+254700111222");
  assert.equal(list[0].guardian2Phone, "+254711333444");
  assert.equal(list[1].studentPhone, "");
});

test("send: must be published; one message per parent; link in every text; PDF attached to email", async () => {
  const { fs, log, repo } = setup();
  const s = await fs.create(INPUT, "a");
  await assert.rejects(fs.send(s.id, { channels: ["sms"], baseUrl: "https://portal.test" }, "a"), /Publish/);
  const pub = await fs.publish(s.id, "a");
  await assert.rejects(fs.send(s.id, { channels: [], baseUrl: "https://portal.test" }, "a"), /at least one way/);
  await assert.rejects(fs.send(s.id, { channels: ["sms"], toParents: false, toStudents: false, baseUrl: "https://portal.test" }, "a"), /parents, students/);
  await assert.rejects(fs.send(s.id, { channels: ["sms"], baseUrl: "" }, "a"), /site address/);

  const out = await fs.send(s.id, { channels: ["app", "sms", "whatsapp", "email"], toParents: true, toStudents: false, baseUrl: "https://portal.test/" }, "admin1");
  const link = `https://portal.test/f/shule/${pub.share_code}`;
  assert.equal(out.link, link);
  assert.equal(out.students, 2);
  assert.deepEqual(log.app[0].ids, [1, 2]);
  assert.equal(log.app[0].notice.link, "/student/fees");
  assert.deepEqual(log.sms.map((m) => m.to).sort(), ["+254700111222", "+254711333444"]);
  assert.equal(log.whatsapp.length, 2);
  assert.equal(log.email.length, 1, "siblings' parent gets one email");
  assert.equal(log.email[0].to, "otieno@parent.test");
  assert.equal(log.email[0].attachments[0].contentType, "application/pdf");
  assert.match(log.email[0].attachments[0].filename, /^Fee-structure-Form-1-Boarding-2027\.pdf$/);
  for (const m of [...log.sms, ...log.whatsapp]) {
    assert.ok(m.message.includes(link), "the link is in the text");
    assert.match(m.message, /Shule Bora/);
    assert.match(m.message, /KES 67,500/);
  }
  assert.deepEqual(out.summary.sms, { sent: 2, failed: 0, skipped: 0 });
  const sibling = out.results.find((r) => r.channel === "sms" && r.to === "+254700111222");
  assert.equal(sibling.students, "Achieng Otieno, Brian Otieno");
  assert.ok((await repo.get(s.id)).last_sent_at);
  assert.ok(repo._db.audit.some((a) => a.action === "fee_structure_sent"));
});

test("send: custom message gets the link even when {link} is left out; students' own phones; unconfigured channels are skipped", async () => {
  const { fs, log } = setup({ configured: { sms: true, whatsapp: false, email: false } });
  const s = await fs.create({ ...INPUT, residence: "all" }, "a");
  const pub = await fs.publish(s.id, "a");
  const out = await fs.send(s.id, { channels: ["sms", "whatsapp", "email"], toParents: false, toStudents: true, message: "Dear student, {structure} for {year}: {term_total} in {term}.", baseUrl: "https://p.test" }, "a");
  assert.deepEqual(log.sms.map((m) => m.to).sort(), ["+254712345678", "+254733000222"]);
  assert.equal(log.sms[0].message, `Dear student, Form 1 Boarding for 2027: KES 28,500 in Term 1. https://p.test/f/shule/${pub.share_code}`);
  assert.equal(out.summary.whatsapp.skipped, 2);
  assert.equal(out.summary.email.skipped, 1);
  assert.equal(out.summary.sms.sent, 2);
});

test("bill a term through the normal Billing; refuses a second time unless 'Bill again'", async () => {
  const { fs, feesRepo } = setup();
  const s = await fs.create(INPUT, "a");
  await assert.rejects(fs.billTerm(s.id, { term: "Term 1" }, "a"), /Publish/);
  await fs.publish(s.id, "a");
  await assert.rejects(fs.billTerm(s.id, { term: "Term 9" }, "a"), /terms/);

  const out = await fs.billTerm(s.id, { term: "Term 1" }, "bursar");
  assert.equal(out.students, 2, "boarders only");
  assert.equal(out.totalPerStudent, 28500);
  const charges = feesRepo._db.charges;
  assert.equal(charges.length, 6, "3 vote heads x 2 students");
  assert.deepEqual([...new Set(charges.map((c) => c.student_id))].sort(), [1, 2]);
  const tuition = charges.find((c) => c.description === "Tuition");
  assert.equal(tuition.category, "Tuition", "vote head kept as the category");
  assert.equal(tuition.term, "Term 1");
  assert.equal(tuition.academic_year, "2027");
  assert.equal(tuition.due_date, "2027-01-10", "the structure's due date");

  await assert.rejects(fs.billTerm(s.id, { term: "Term 1" }, "bursar"), /already billed/);
  const again = await fs.billTerm(s.id, { term: "Term 1", again: true }, "bursar");
  assert.equal(again.students, 2);

  const t3 = await fs.billTerm(s.id, { term: "Term 3", due_date: "2027-09-01" }, "bursar");
  assert.equal(t3.totalPerStudent, 17000, "Activity has no Term 3 amount, so it is left out");
  assert.equal(feesRepo._db.charges.filter((c) => c.term === "Term 3").length, 4);
  const billed = (await fs.get(s.id)).billed;
  assert.ok(billed["Term 1"].batchId && billed["Term 3"].batchId);
});

test("student view: published structures for my class and boarding status only", async () => {
  const { fs } = setup();
  const boarding = await fs.create(INPUT, "a");
  const day = await fs.create({ ...INPUT, name: "Form 1 Day", residence: "day" }, "a");
  const everyone = await fs.create({ ...INPUT, name: "Form 1 All", residence: "all" }, "a");
  await fs.create({ ...INPUT, name: "Draft", residence: "all" }, "a");
  const f2 = await fs.create({ ...INPUT, name: "Form 2", classes: ["Form 2"] }, "a");
  for (const x of [boarding, day, everyone, f2]) await fs.publish(x.id, "a");

  const mine = await fs.forStudent(1);
  assert.deepEqual(mine.map((x) => x.name).sort(), ["Form 1 All", "Form 1 Boarding"]);
  assert.equal(mine[0].share_code, undefined, "students do not get the share code or billing history");
  assert.equal(mine[0].billed, undefined);
  assert.deepEqual((await fs.forStudent(3)).map((x) => x.name).sort(), ["Form 1 All", "Form 1 Day"]);
  assert.deepEqual((await fs.forStudent(6)).map((x) => x.name), ["Form 1 All"], "no status recorded: only 'all students'");
  await assert.rejects(fs.studentStructure(1, f2.id), /not found/);
  assert.equal((await fs.studentStructure(1, boarding.id)).name, "Form 1 Boarding");
});

test("PDF: a real A4 document; payment lines fill in the admission number", async () => {
  const s = { ...normalizeInput(INPUT), published_at: new Date().toISOString() };
  const channels = [
    { kind: "mpesa", name: "M-Pesa", paybill: "247247", till: null, stk: true, accountFormat: "{admNo}" },
    { kind: "bank", name: "KCB", paybill: "522522", accountName: "Shule Bora", accountNumber: "1100223344", branch: "Kisumu", accountFormat: "{account}#{admNo}" },
    { kind: "bank", name: "Equity", paybill: null, accountName: "Shule Bora", accountNumber: "0170", branch: "", accountFormat: "{account}" },
  ];
  const lines = payLines(channels, { admissionNo: "ADM/015" });
  assert.equal(lines[0].detail, "Paybill 247247   Account: ADM/015");
  assert.match(lines[1].detail, /A\/C 1100223344.*Account: 1100223344#ADM\/015/);
  assert.equal(lines[2].name, "KCB via M-Pesa");
  assert.equal(lines[2].detail, "Paybill 522522   Account: 1100223344#ADM/015");
  assert.equal(lines[3].name, "Equity");
  assert.equal(lines[3].detail.endsWith("Reference: ADM/015"), true);
  assert.match(payLines(channels)[0].detail, /<admission no\.>/);

  const buf = await buildFeeStructurePdf({ structure: s, school: { name: "Shule Bora", motto: "Strive", phone: "0700" }, channels, link: "https://p.test/f/shule/abc" });
  assert.equal(buf.subarray(0, 5).toString(), "%PDF-");
  assert.ok(buf.length > 2000);

  // many vote heads spill onto a second page without failing
  const big = { ...s, items: Array.from({ length: 60 }, (_, i) => ({ vote_head: `Vote head ${i + 1}`, amounts: { "Term 1": 100 + i } })) };
  const buf2 = await buildFeeStructurePdf({ structure: big, school: {}, channels: [] });
  assert.ok((buf2.toString("latin1").match(/\/Type \/Page\b/g) || []).length >= 2);
});

/* ---------------- routes ---------------- */
function listen(app) {
  return new Promise((resolve) => {
    const srv = http.createServer(app).listen(0, "127.0.0.1", () => resolve(srv));
  });
}

test("routes: admin builds, publishes and sends; students see theirs; staff-only guarded", async () => {
  _directoryCache.clear();
  locks.invalidate("default");
  const feesRepo = createMemoryRepo({ students: STUDENTS });
  const structRepo = createMemoryStructRepo({ students: STUDENTS });
  const { log, senders } = makeSenders();
  const fakeAuth = {
    protect: (req, res, next) => {
      const [role, uid] = String(req.headers["x-test-user"] || "").split(":");
      if (!role) return res.status(401).json({ message: "no token" });
      req.user = { role, id: Number(uid), username: `${role}${uid}` };
      next();
    },
    requirePage: () => (req, res, next) => (req.user.role === "admin" ? next() : res.status(403).json({ message: "forbidden" })),
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.tenant = "shule"; req.pool = {}; next(); });
  app.use("/api/student-fees", require("../routes/studentFees")({
    auth: fakeAuth, makeRepo: () => feesRepo, makeNotifier: () => createMemoryNotifier(),
    loadSchool: async () => ({ name: "Shule Bora" }),
    makeStructRepo: () => structRepo, makeSenders: () => senders,
  }));
  const prevUrl = process.env.PUBLIC_APP_URL;
  process.env.PUBLIC_APP_URL = "https://portal.shule.test";
  const srv = await listen(app);
  const base = `http://127.0.0.1:${srv.address().port}/api/student-fees`;
  const call = (method, path, user, body) => fetch(base + path, { method, headers: { "content-type": "application/json", "x-test-user": user }, body: body ? JSON.stringify(body) : undefined });
  try {
    assert.equal((await call("POST", "/admin/structures", "student:1", INPUT)).status, 403);
    const bad = await call("POST", "/admin/structures", "admin:9", { ...INPUT, classes: [] });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).message, /class/);

    const created = await (await call("POST", "/admin/structures", "admin:9", INPUT)).json();
    assert.equal(created.status, "draft");
    assert.equal(created.link, "");
    const pub = await (await call("POST", `/admin/structures/${created.id}/publish`, "admin:9")).json();
    assert.equal(pub.link, `https://portal.shule.test/f/shule/${pub.share_code}`);

    const list = await (await call("GET", "/admin/structures", "admin:9")).json();
    assert.equal(list.length, 1);
    const aud = await (await call("GET", `/admin/structures/${created.id}/audience`, "admin:9")).json();
    assert.equal(aud.students, 2);

    const sent = await (await call("POST", `/admin/structures/${created.id}/send`, "admin:9", { channels: ["sms"], toParents: true })).json();
    assert.equal(sent.summary.sms.sent, 2);
    assert.ok(log.sms[0].message.includes(pub.link));

    const pdf = await call("GET", `/admin/structures/${created.id}/pdf`, "admin:9");
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get("content-type"), "application/pdf");
    assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), "%PDF-");
    const xlsx = await call("GET", `/admin/structures/${created.id}/xlsx`, "admin:9");
    assert.equal(xlsx.status, 200);
    assert.match(xlsx.headers.get("content-type"), /spreadsheetml/);

    const billed = await (await call("POST", `/admin/structures/${created.id}/bill`, "admin:9", { term: "Term 2" })).json();
    assert.equal(billed.students, 2);
    const batches = await call("GET", `/admin/structures-billing-batches/${billed.batchId}/items`, "admin:9");
    assert.deepEqual((await batches.json()).map((i) => i.description), ["Tuition", "Boarding"]);

    const mine = await (await call("GET", "/me/structures", "student:1")).json();
    assert.deepEqual(mine.map((x) => x.name), ["Form 1 Boarding"]);
    assert.equal((await call("GET", "/me/structures", "admin:9")).status, 403, "students only");
    const spdf = await call("GET", `/me/structures/${created.id}/pdf`, "student:1");
    assert.equal(spdf.status, 200);
    assert.equal((await call("GET", `/me/structures/${created.id}/pdf`, "student:4")).status, 404, "Form 2 student cannot read Form 1's");

    const del = await call("DELETE", `/admin/structures/${created.id}`, "admin:9");
    assert.deepEqual(await del.json(), { deleted: true });
  } finally {
    srv.close();
    if (prevUrl === undefined) delete process.env.PUBLIC_APP_URL; else process.env.PUBLIC_APP_URL = prevUrl;
  }
});

test("public link: published only, uniform answer, never 401, rate limited", async () => {
  const router = require("../routes/feeStructurePublic");
  router._reset();
  const structRepo = createMemoryStructRepo({ students: STUDENTS });
  const fs = createFeeStructureService({ repo: structRepo, tenant: "shule", senders: {} });
  const s = await fs.create(INPUT, "a");
  const pub = await fs.publish(s.id, "a");
  const draft = await fs.create({ ...INPUT, name: "Draft" }, "a");
  await structRepo.setShareCode(draft.id, "draftcode22");

  const saved = { ...router._deps };
  Object.assign(router._deps, {
    hasTenant: (t) => t === "shule",
    getPool: async () => ({}),
    isLicensed: async () => true,
    findStructure: (pool, code) => structRepo.getByShareCode(code),
    loadSchool: async () => ({ name: "Shule Bora", phone: "0700", logo: null }),
    channels: async () => [{ kind: "mpesa", name: "M-Pesa", paybill: "247247", accountFormat: "{admNo}" }],
  });
  const app = express();
  app.use("/api/fee-structure", router);
  const srv = await listen(app);
  const base = `http://127.0.0.1:${srv.address().port}/api/fee-structure`;
  try {
    const ok = await fetch(`${base}/shule/${pub.share_code}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    const body = await ok.json();
    assert.equal(body.found, true);
    assert.equal(body.school.name, "Shule Bora");
    assert.equal(body.structure.totals.year, 67500);
    assert.equal(body.structure.share_code, undefined);
    assert.equal(body.structure.billed, undefined);
    assert.equal(body.channels[0].paybill, "247247");
    assert.equal(JSON.stringify(body).includes("0712345678"), false, "no student contacts");

    for (const p of ["/shule/draftcode22", "/shule/nosuchcode1", "/other/" + pub.share_code, "/shule/BAD!", "/sh%20ule/abc"]) {
      const r = await fetch(base + p);
      assert.notEqual(r.status, 401);
      if (r.status === 200) assert.deepEqual(await r.json(), { success: true, found: false });
    }
    const pdf = await fetch(`${base}/shule/${pub.share_code}/pdf`);
    assert.equal(pdf.status, 200);
    assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), "%PDF-");
    const gone = await fetch(`${base}/shule/draftcode22/pdf`);
    assert.equal(gone.status, 404);

    router._reset();
    let last;
    for (let i = 0; i < 31; i++) last = await fetch(`${base}/shule/nosuchcode1`);
    assert.equal(last.status, 429);
  } finally {
    srv.close();
    Object.assign(router._deps, saved);
    router._reset();
  }
});
