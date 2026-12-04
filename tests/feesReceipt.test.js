/* Round 7: secure fee receipt (services/studentFees/receiptPdf.js, verifyCode.js) and the public
   verification route (routes/feesVerify.js). Run: node --test tests/feesReceipt.test.js */
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");

const { newVerifyCode, normalizeVerifyCode, formatVerifyCode, ALPHABET } = require("../services/studentFees/verifyCode");
const { buildReceiptPdf, amountInWords, institutionKeys, manualMethod } = require("../services/studentFees/receiptPdf");
const { createMemoryRepo } = require("./studentFees.memoryRepo");
const { createMemoryNotifier } = require("../services/studentFees/notify");
const { _directoryCache } = require("../services/studentFees/service");

function listen(app) {
  return new Promise((resolve) => {
    const srv = http.createServer(app).listen(0, "127.0.0.1", () => resolve({ srv, base: `http://127.0.0.1:${srv.address().port}` }));
  });
}

test("verification codes: 12 chars, no look-alikes, normalise and format", () => {
  const seen = new Set();
  for (let i = 0; i < 300; i++) {
    const c = newVerifyCode();
    assert.equal(c.length, 12);
    assert.ok([...c].every((ch) => ALPHABET.includes(ch)), c);
    seen.add(c);
  }
  assert.equal(seen.size, 300, "no repeats in 300 codes");
  assert.equal(formatVerifyCode("XK7MQ2PA9RTD"), "XK7M-Q2PA-9RTD");
  assert.equal(normalizeVerifyCode("xk7m-q2pa 9rtd"), "XK7MQ2PA9RTD");
  assert.equal(normalizeVerifyCode("XK7M-Q2PA-9RT0"), null, "0 is not in the alphabet");
  assert.equal(normalizeVerifyCode("SHORT"), null);
  assert.equal(normalizeVerifyCode("' OR 1=1 --xx"), null);
});

test("amount in words", () => {
  assert.equal(amountInWords(12500.5), "Kenya Shillings twelve thousand five hundred and fifty cents only");
  assert.equal(amountInWords(1), "Kenya Shillings one only");
  assert.equal(amountInWords(101), "Kenya Shillings one hundred and one only");
  assert.equal(amountInWords(2000045), "Kenya Shillings two million and forty-five only");
  assert.equal(amountInWords(0.01), "Kenya Shillings zero and one cent only");
});

test("payment institution logos follow the money", () => {
  assert.deepEqual(institutionKeys({ channel: "mpesa_c2b", provider: "mpesa", bank_key: "kcb" }), ["mpesa", "kcb"]);
  assert.deepEqual(institutionKeys({ channel: "mpesa_stk", provider: "mpesa" }), ["mpesa"]);
  assert.deepEqual(institutionKeys({ channel: "card", provider: "pesapal" }), ["pesapal", "visa", "mastercard"]);
  assert.deepEqual(institutionKeys({ channel: "bank_ipn", provider: "equity", bank_key: "equity" }), ["equity"]);
  assert.deepEqual(institutionKeys({ channel: "manual", provider: "coop", bank_key: "coop", reference: "BANK_TRANSFER-77" }), ["pesalink", "coop"]);
  assert.deepEqual(institutionKeys({ channel: "manual", provider: "manual", reference: "CASH-AB12" }), []);
  assert.deepEqual(institutionKeys({ channel: "bank_ipn", provider: "../../etc/passwd" }), [], "unsafe keys are ignored");
  assert.equal(manualMethod({ channel: "manual", reference: "CHEQUE-001" }), "Cheque");
  assert.equal(manualMethod({ channel: "mpesa_stk" }), null);
});

test("receipt PDF renders with letterhead, QR and security features; and without them", async () => {
  const payment = { receiptNo: "FR-000123", amount: 12500.5, paid_at: new Date(), channel: "mpesa_c2b", channelLabel: "M-Pesa paybill", provider: "mpesa", bank_key: "kcb", bankName: "KCB Bank", reference: "TKU8ABC123", payer_name: "JOHN", status: "confirmed" };
  const student = { name: "Jane Wanjiku", admissionNo: null, studentClass: "Form 3 East" };
  const full = await buildReceiptPdf({ payment, student, balance: 2000, school: { name: "Asumbi TTC", motto: "Serve", phone: "0712" }, verify: { code: "XK7M-Q2PA-9RTD", url: "https://app.school.test/verify/receipt/erigi/XK7MQ2PA9RTD" } });
  const bare = await buildReceiptPdf({ payment: { ...payment, channel: "manual", provider: "manual", bank_key: null, reference: "CASH-1", status: "reversed" }, student, schoolName: "Plain", balance: 0 });
  for (const pdf of [full, bare]) {
    assert.equal(pdf.slice(0, 4).toString(), "%PDF");
    assert.match(pdf.toString("latin1"), /\/Count 1\b/, "always a single page");
  }
  assert.ok(full.length > bare.length + 2000, "QR + logos make the full receipt larger");
});

test("receipt route: the verification code is created on first print and then stays the same", async () => {
  const repo = createMemoryRepo({ students: [{ id: 1, name: "Achieng Otieno", admissionNo: "A/1", studentClass: "Y1", phone: "0712345678" }] });
  _directoryCache.clear();
  const fakeAuth = {
    protect: (req, res, next) => { const [role, id] = String(req.headers["x-test-user"] || "").split(":"); req.user = { role, id: Number(id), username: role }; next(); },
    requirePage: () => (req, res, next) => (req.user.role === "admin" ? next() : res.status(403).json({})),
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.tenant = "erigi"; req.pool = {}; next(); });
  app.use("/api/student-fees", require("../routes/studentFees")({ auth: fakeAuth, makeRepo: () => repo, makeNotifier: () => createMemoryNotifier(), loadSchool: async () => ({ name: "Erigi School" }) }));
  const { srv, base } = await listen(app);
  try {
    const call = (p, u, o = {}) => fetch(base + p, { ...o, headers: { "Content-Type": "application/json", "x-test-user": u } });
    const pay = await (await call("/api/student-fees/admin/payments", "admin:9", { method: "POST", body: JSON.stringify({ student_id: 1, amount: 5000, method: "cash" }) })).json();
    let r = await call(`/api/student-fees/admin/payments/${pay.id}/receipt.pdf`, "admin:9");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-store");
    const code1 = repo._db.payments.find((p) => p.id === pay.id).verify_code;
    assert.ok(normalizeVerifyCode(code1), "a valid code was stored");
    r = await call(`/api/student-fees/me/payments/${pay.id}/receipt.pdf`, "student:1");
    assert.equal(r.status, 200);
    assert.equal(repo._db.payments.find((p) => p.id === pay.id).verify_code, code1, "reprint keeps the code");
    assert.deepEqual(await repo.findPaymentByVerifyCode(code1).then((p) => p && p.id), pay.id);
  } finally { srv.close(); }
});

test("public verify route: minimal answer, masked name, reversed flagged, uniform failures, rate limit", async () => {
  const router = require("../routes/feesVerify");
  const d = router._deps;
  const saved = { ...d };
  const PAY = { id: 42, amount: 12500, currency: "KES", channel: "mpesa_c2b", provider: "mpesa", bank_key: "kcb", provider_ref: "SECRETREF", status: "confirmed", paid_at: "2026-11-02T08:00:00Z", student_id: 7, student_name: "Jane Wanjiku Achieng" };
  let licensed = true, row = PAY, lookups = 0;
  Object.assign(d, {
    hasTenant: (t) => t === "erigi",
    getPool: async () => ({}),
    isLicensed: async () => licensed,
    findPayment: async (pool, code) => { lookups += 1; return code === "XK7MQ2PA9RTD" ? row : null; },
    schoolName: async () => "Erigi <School>",
  });
  router._resetAll();
  const app = express();
  app.use("/api/fees-verify", router);
  const { srv, base } = await listen(app);
  try {
    const get = async (p) => { const r = await fetch(base + p); return { status: r.status, body: r.headers.get("content-type").includes("json") ? await r.json() : await r.text(), r }; };
    let a = await get("/api/fees-verify/erigi/xk7m-q2pa-9rtd");
    assert.equal(a.status, 200);
    assert.deepEqual(a.body, { success: true, valid: true, receiptNo: "FR-000042", amount: 12500, currency: "KES", paidAt: "2026-11-02T08:00:00Z", channel: "M-Pesa paybill", institution: "KCB Bank", status: "confirmed", school: "Erigi <School>", holder: "Jane W." });
    assert.equal(a.r.headers.get("cache-control"), "no-store");
    assert.ok(!JSON.stringify(a.body).includes("SECRETREF"), "transaction reference never exposed");

    row = { ...PAY, status: "reversed" };
    a = await get("/api/fees-verify/erigi/XK7MQ2PA9RTD");
    assert.equal(a.body.status, "reversed");

    const NO = { success: true, valid: false };
    assert.deepEqual((await get("/api/fees-verify/erigi/XK7MQ2PA9RTE")).body, NO, "unknown code");
    const before = lookups;
    assert.deepEqual((await get("/api/fees-verify/erigi/not-a-code")).body, NO, "malformed code");
    assert.deepEqual((await get("/api/fees-verify/nowhere/XK7MQ2PA9RTD")).body, NO, "unknown school");
    assert.equal(lookups, before, "malformed code / unknown school never hit the database");
    licensed = false;
    assert.deepEqual((await get("/api/fees-verify/erigi/XK7MQ2PA9RTD")).body, NO, "fees module not licensed");
    licensed = true;
    row = { ...PAY, status: "unmatched", student_id: null };
    assert.deepEqual((await get("/api/fees-verify/erigi/XK7MQ2PA9RTD")).body, NO, "unallocated payments are not receipts");
    row = PAY;

    const page = await get("/api/fees-verify/erigi/XK7MQ2PA9RTD/page");
    assert.equal(page.status, 200);
    assert.match(page.body, /Genuine receipt/);
    assert.match(page.body, /Erigi &lt;School&gt;/, "HTML-escaped");
    assert.match((await get("/api/fees-verify/erigi/XK7MQ2PA9RTE/page")).body, /No matching receipt/);

    router._resetAll();
    let last;
    for (let i = 0; i < 31; i++) last = await get("/api/fees-verify/erigi/XK7MQ2PA9RTD");
    assert.equal(last.status, 429);
    assert.equal(router._maskName("Otieno"), "Otieno");
    assert.equal(router._maskName("  "), "");
  } finally {
    srv.close();
    Object.assign(d, saved);
    router._resetAll();
  }
});
