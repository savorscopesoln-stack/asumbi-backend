/* Run: node --test test/studentFees.test.js   (from the backend folder) */
process.env.FEES_WEBHOOK_SECRET = "test-secret-for-fees-webhooks-0123456789";
process.env.FEES_PUBLIC_API_URL = "https://api.school.test";
process.env.FEES_APP_URL = "https://app.school.test";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const express = require("express");
const XLSX = require("xlsx");

const util = require("../services/studentFees/util");
const locks = require("../services/studentFees/locks");
const { createFeesService, _directoryCache } = require("../services/studentFees/service");
const { createMemoryNotifier } = require("../services/studentFees/notify");
const { parseStatement, parseStatementDate, parseMoney } = require("../services/studentFees/statementImport");
const mpesa = require("../services/studentFees/providers/mpesa");
const { buildReceiptPdf } = require("../services/studentFees/receiptPdf");
const { createMemoryRepo } = require("./studentFees.memoryRepo");

const STUDENTS = [
  { id: 1, name: "Achieng Otieno", admissionNo: "ATT/2024/015", studentClass: "Year 1", phone: "0712345678" },
  { id: 2, name: "Brian Kiptoo", admissionNo: "ATT/2024/016", studentClass: "Year 1", phone: "0722000111" },
  { id: 3, name: "Cynthia Wanjiru", admissionNo: "ATT/2023/101", studentClass: "Year 2", phone: "0733000222" },
  { id: 4, name: "Dennis Mutua", admissionNo: "ATT/2023/102", studentClass: "Year 2", phone: "0733000222" }, // shares a phone with Cynthia
];

function setup({ tenant = "default" } = {}) {
  _directoryCache.clear();
  locks.invalidate(tenant);
  const repo = createMemoryRepo({ students: STUDENTS });
  const notifier = createMemoryNotifier();
  const svc = createFeesService({ repo, tenant, notifier });
  return { repo, notifier, svc };
}

/* ---------- fetch mock ---------- */
const realFetch = global.fetch;
function mockFetch(handlers) {
  const calls = [];
  global.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    for (const [match, fn] of handlers) {
      if (String(url).includes(match)) {
        const out = await fn(String(url), opts);
        const status = out.__status || 200;
        delete out.__status;
        return { ok: status < 400, status, text: async () => JSON.stringify(out) };
      }
    }
    throw new Error("unmocked fetch " + url);
  };
  return calls;
}
test.afterEach(() => { global.fetch = realFetch; });

function setMpesaEnv() {
  Object.assign(process.env, { MPESA_CONSUMER_KEY: "k", MPESA_CONSUMER_SECRET: "s", MPESA_SHORTCODE: "174379", MPESA_PASSKEY: "pk", MPESA_ENV: "sandbox" });
  mpesa._tokenCache.clear();
}

/* =================== util =================== */
test("phone numbers normalise to 2547/2541 and reject junk", () => {
  assert.equal(util.normalizeKePhone("0712 345 678"), "254712345678");
  assert.equal(util.normalizeKePhone("+254 712-345-678"), "254712345678");
  assert.equal(util.normalizeKePhone("0110000000"), "254110000000");
  assert.equal(util.normalizeKePhone("712345678"), "254712345678");
  assert.equal(util.normalizeKePhone("0812345678"), null);
  assert.equal(util.normalizeKePhone("12345"), null);
  assert.equal(util.displayPhone("254712345678"), "0712 345 678");
});

test("admission numbers compare loosely", () => {
  assert.equal(util.normAdm("ATT/2024/015"), util.normAdm("att 2024-015"));
});

test("webhook tokens are per school and per channel", () => {
  const t = util.hookToken("erigi", "stk");
  assert.ok(util.verifyHookToken("erigi", "stk", t));
  assert.ok(!util.verifyHookToken("kwale", "stk", t));
  assert.ok(!util.verifyHookToken("erigi", "c2b-confirm", t));
  assert.ok(!util.verifyHookToken("erigi", "stk", t.slice(0, -1) + "0"));
  assert.match(util.hookUrl("erigi", "stk"), /^https:\/\/api\.school\.test\/api\/student-fees\/hooks\/erigi\/stk\/[0-9a-f]{40}$/);
  assert.ok(!/mpesa|safaricom/i.test(util.hookUrl("erigi", "stk")), "Daraja rejects URLs containing mpesa/safaricom");
});

test("tenant env falls back to the shared value", () => {
  process.env.X_TEST = "shared";
  process.env.X_TEST_ERIGI = "erigi-only";
  assert.equal(util.tenantEnv("erigi", "X_TEST"), "erigi-only");
  assert.equal(util.tenantEnv("kwale", "X_TEST"), "shared");
  assert.equal(util.tenantEnv("default", "X_TEST"), "shared");
});

/* =================== lock rules =================== */
test("lock rule: amount mode, percent mode, grace and overrides", () => {
  const s = { lock_enabled: true, lock_features: ["exams", "results", "bogus"], lock_mode: "amount", lock_threshold: 1000 };
  const t = (charged, dueCharged, paid) => ({ charged, dueCharged, paid });
  assert.equal(locks.evaluateLock({ settings: s, totals: t(50000, 50000, 49500) }).locked, false, "500 overdue is under the 1000 threshold");
  const l = locks.evaluateLock({ settings: s, totals: t(50000, 50000, 40000) });
  assert.equal(l.locked, true);
  assert.deepEqual(l.features, ["exams", "results"], "unknown feature keys are dropped");
  assert.equal(locks.evaluateLock({ settings: s, totals: t(50000, 0, 0) }).locked, false, "nothing due yet (still in grace)");
  assert.equal(locks.evaluateLock({ settings: { ...s, lock_enabled: false }, totals: t(50000, 50000, 0) }).locked, false);

  const p = { ...s, lock_mode: "percent", lock_threshold: 60 };
  assert.equal(locks.evaluateLock({ settings: p, totals: t(10000, 10000, 5000) }).locked, true, "50% paid < 60%");
  assert.equal(locks.evaluateLock({ settings: p, totals: t(10000, 10000, 6000) }).locked, false);

  const today = "2026-11-30";
  assert.equal(locks.evaluateLock({ settings: s, totals: t(50000, 50000, 0), override: { mode: "unlock", until_date: "2026-12-05" }, today }).locked, false);
  assert.equal(locks.evaluateLock({ settings: s, totals: t(50000, 50000, 0), override: { mode: "unlock", until_date: "2026-11-01" }, today }).locked, true, "expired unlock falls back to the rule");
  assert.equal(locks.evaluateLock({ settings: s, totals: t(0, 0, 0), override: { mode: "lock", until_date: null }, today }).locked, true, "manual lock even with no balance");
});

test("lock rule: course registration opens at a set percentage of all charged fees", () => {
  const t = (charged, dueCharged, paid) => ({ charged, dueCharged, paid });
  const base = { lock_enabled: true, lock_features: ["registration", "exams"], lock_mode: "amount", lock_threshold: 0 };
  // no percentage: registration follows the general rule like any feature
  const g = locks.evaluateLock({ settings: base, totals: t(40000, 20000, 10000) });
  assert.deepEqual(g.features, ["registration", "exams"]);
  assert.equal(g.registration, undefined);
  // 50% rule: 10 000 of 40 000 paid = 25% -> registration locked, needs 10 000 more; exams follow the general rule
  const r = { ...base, registration_min_percent: 50 };
  const a = locks.evaluateLock({ settings: r, totals: t(40000, 20000, 10000) });
  assert.equal(a.locked, true);
  assert.deepEqual(a.features, ["exams", "registration"]);
  assert.deepEqual(a.registration, { minPercent: 50, paidPercent: 25, toPay: 10000 });
  // paid 20 000 = 50%: registration opens even though 0 overdue rule... nothing overdue here either
  const b = locks.evaluateLock({ settings: r, totals: t(40000, 20000, 20000) });
  assert.equal(b.locked, false);
  assert.deepEqual(b.features, []);
  // 50% paid but something overdue: exams paused, registration open (the percentage wins for registration)
  const c = locks.evaluateLock({ settings: r, totals: t(40000, 30000, 20000) });
  assert.deepEqual(c.features, ["exams"]);
  assert.equal(c.registration.toPay, 0);
  // nothing charged: never locked
  assert.equal(locks.evaluateLock({ settings: r, totals: t(0, 0, 0) }).locked, false);
  // locks switched off or registration not picked: the percentage does nothing
  assert.equal(locks.evaluateLock({ settings: { ...r, lock_enabled: false }, totals: t(40000, 20000, 0) }).locked, false);
  assert.deepEqual(locks.evaluateLock({ settings: { ...r, lock_features: ["exams"] }, totals: t(40000, 0, 0) }).features, []);
  // an unlock override still lets the student register
  assert.equal(locks.evaluateLock({ settings: r, totals: t(40000, 20000, 0), override: { mode: "unlock", until_date: null }, today: "2026-11-30" }).locked, false);
  assert.ok(locks.FEATURE_KEYS.has("registration"));
});

/* =================== matching & recording =================== */
test("payments match by account ref, narration, then a unique phone", async () => {
  const { svc } = setup();
  assert.equal((await svc.matchStudent({ accountRef: "att2024015" })).student.id, 1);
  assert.equal((await svc.matchStudent({ accountRef: "0123456789#ATT/2024/016" })).student.id, 2);
  assert.equal((await svc.matchStudent({ narration: "FEES ATT/2023/101 CYNTHIA" })).student.id, 3);
  assert.equal((await svc.matchStudent({ phone: "+254712345678" })).student.id, 1);
  assert.equal((await svc.matchStudent({ phone: "0733000222" })).student, null, "a phone shared by two students is not used");
  assert.equal((await svc.matchStudent({ accountRef: "NOPE" })).student, null);
});

test("recordPayment is idempotent and notifies once", async () => {
  const { svc, repo, notifier } = setup();
  const p = { amount: 5000, channel: "mpesa_c2b", provider: "mpesa", provider_ref: "SKL1ABC", account_ref: "ATT/2024/015" };
  const a = await svc.recordPayment(p);
  const b = await svc.recordPayment(p);
  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, true);
  assert.equal(repo._db.payments.length, 1);
  assert.equal(a.payment.status, "confirmed");
  assert.equal(notifier.sent.length, 1);
  assert.match(notifier.sent[0].message, /KES 5,000\.00 received/);
  await assert.rejects(svc.recordPayment({ ...p, provider_ref: "X2", amount: 0 }), /more than zero/);
});

test("unmatched payments wait in the queue and can be allocated", async () => {
  const { svc, notifier } = setup();
  const r = await svc.recordPayment({ amount: 3000, channel: "bank_ipn", provider: "equity", provider_ref: "EQ123", account_ref: "WRONG" });
  assert.equal(r.payment.status, "unmatched");
  assert.equal(notifier.sent.length, 0);
  const alloc = await svc.allocatePayment(r.payment.id, 2, "bursar");
  assert.equal(alloc.status, "confirmed");
  assert.equal(alloc.student_id, 2);
  assert.equal(notifier.sent.length, 1);
  await assert.rejects(svc.allocatePayment(r.payment.id, 3, "bursar"), /not waiting/);
});

/* =================== charges, locks, unlock on payment =================== */
test("billing a class, locking an overdue student and unlocking on payment", async () => {
  const { svc, notifier } = setup();
  const r = await svc.addCharges({ classes: ["Year 1"], items: [{ description: "Tuition", amount: 30000 }, { description: "Boarding", amount: 12000 }], term: "Term 1", due_date: "2026-01-10" }, "bursar");
  assert.equal(r.students, 2);
  assert.equal(r.charges, 4);
  assert.equal(notifier.sent.filter((n) => n.title === "New fees charge").length, 2);

  await svc.saveLockSettings({ lock_enabled: true, lock_features: ["exams", "results"], lock_mode: "amount", lock_threshold: 5000, lock_grace_days: 7 }, "admin");
  let a = await svc.access(1);
  assert.equal(a.locked, true);
  assert.equal(a.balance, 42000);
  assert.deepEqual(a.features, ["exams", "results"]);

  await svc.recordPayment({ student_id: 1, amount: 38000, channel: "manual", provider: "manual", provider_ref: "CASH-1" });
  a = await svc.access(1);
  assert.equal(a.locked, false, "4,000 overdue is under the 5,000 threshold");
  assert.match(notifier.sent.at(-1).message, /available again/);

  const list = await svc.balances({ filter: "locked" });
  assert.deepEqual(list.map((x) => x.id), [2]);
});

test("charges due in the future don't lock until the due date + grace", async () => {
  const { svc } = setup();
  await svc.addCharges({ studentIds: [3], items: [{ description: "Term 2 fees", amount: 20000 }], due_date: "2099-01-01", notifyStudents: false }, "bursar");
  await svc.saveLockSettings({ lock_enabled: true, lock_features: ["exams"], lock_threshold: 0 }, "admin");
  const a = await svc.access(3);
  assert.equal(a.balance, 20000);
  assert.equal(a.overdue, 0);
  assert.equal(a.locked, false);
});

test("admin overrides: temporary unlock and manual lock are audited", async () => {
  const { svc, repo } = setup();
  await svc.addCharges({ studentIds: [2], items: [{ description: "Tuition", amount: 10000 }], notifyStudents: false }, "bursar");
  await svc.saveLockSettings({ lock_enabled: true, lock_features: ["exams"] }, "admin");
  assert.equal((await svc.access(2)).locked, true);
  await assert.rejects(svc.setOverride(2, { mode: "unlock" }, "admin"), /reason/);
  await svc.setOverride(2, { mode: "unlock", until_date: "2099-12-31", reason: "Parent promised to pay Friday" }, "admin");
  assert.equal((await svc.access(2)).locked, false);
  await svc.setOverride(2, { mode: "auto" }, "admin");
  assert.equal((await svc.access(2)).locked, true);
  assert.ok(repo._db.audit.some((x) => x.action === "lock_override"));
  await assert.rejects(svc.saveLockSettings({ lock_enabled: true, lock_features: [] }, "admin"), /at least one feature/);
});

test("void charge and reverse payment need reasons and update balances", async () => {
  const { svc, repo } = setup();
  await svc.addCharges({ studentIds: [1], items: [{ description: "Trip", amount: 2500 }], notifyStudents: false }, "bursar");
  const id = repo._db.charges[0].id;
  await assert.rejects(svc.voidCharge(id, "", "bursar"), /reason/);
  await svc.voidCharge(id, "Trip cancelled", "bursar");
  assert.equal((await svc.access(1)).balance, 0);
  const pay = await svc.manualPayment({ student_id: 1, amount: 1000, method: "cheque", reference: "000123" }, "bursar");
  assert.equal(pay.reference, "CHEQUE-000123");
  await assert.rejects(svc.manualPayment({ student_id: 1, amount: 1000, method: "cheque", reference: "000123" }, "bursar"), /already recorded/);
  await svc.reversePayment(pay.id, "Cheque bounced", "bursar");
  assert.equal((await svc.access(1)).balance, 0);
});

/* =================== M-Pesa STK =================== */
test("STK push → callback records the payment and completes the intent", async () => {
  setMpesaEnv();
  const { svc, repo } = setup();
  let sentBody;
  mockFetch([
    ["/oauth/v1/generate", () => ({ access_token: "tok", expires_in: "3599" })],
    ["/mpesa/stkpush/v1/processrequest", (u, o) => { sentBody = JSON.parse(o.body); return { MerchantRequestID: "m1", CheckoutRequestID: "ws_CO_1", ResponseCode: "0", CustomerMessage: "Success. Request accepted for processing" }; }],
  ]);
  await assert.rejects(svc.startStk(1, { phone: "0812", amount: 100 }), /Safaricom number/);
  await assert.rejects(svc.startStk(1, { phone: "0712345678", amount: 100.5 }), /whole shillings/);
  await assert.rejects(svc.startStk(1, { phone: "0712345678", amount: 300000 }), /up to/);
  const intent = await svc.startStk(1, { phone: "0712 345 678", amount: 1500 });
  assert.equal(intent.status, "pending");
  assert.equal(sentBody.PartyA, "254712345678");
  assert.equal(sentBody.Amount, 1500);
  assert.equal(sentBody.AccountReference, "ATT/2024/015".slice(0, 12));
  assert.equal(sentBody.TransactionType, "CustomerPayBillOnline");
  assert.match(sentBody.CallBackURL, /\/hooks\/default\/stk\//);
  assert.equal(Buffer.from(sentBody.Password, "base64").toString(), `174379pk${sentBody.Timestamp}`);

  const cb = { Body: { stkCallback: { MerchantRequestID: "m1", CheckoutRequestID: "ws_CO_1", ResultCode: 0, ResultDesc: "ok",
    CallbackMetadata: { Item: [{ Name: "Amount", Value: 1500 }, { Name: "MpesaReceiptNumber", Value: "TKU8ABC123" }, { Name: "TransactionDate", Value: 20261130101500 }, { Name: "PhoneNumber", Value: 254712345678 }] } } } };
  const r1 = await svc.handleStkCallback(cb);
  const r2 = await svc.handleStkCallback(cb);
  assert.equal(r1.state, "success");
  assert.equal(r2.duplicate, true);
  assert.equal(repo._db.payments.length, 1);
  assert.equal(repo._db.payments[0].student_id, 1);
  assert.equal(new Date(repo._db.payments[0].paid_at).toISOString(), "2026-11-30T07:15:00.000Z", "Daraja time is EAT");
  const st = await svc.intentStatus(1, intent.id);
  assert.equal(st.status, "completed");
  await assert.rejects(svc.intentStatus(2, intent.id), /not found/i, "students can't read each other's payments");
});

test("STK cancelled by the student marks the intent cancelled", async () => {
  setMpesaEnv();
  const { svc } = setup();
  mockFetch([
    ["/oauth/v1/generate", () => ({ access_token: "tok", expires_in: "3599" })],
    ["/stkpush/v1/processrequest", () => ({ CheckoutRequestID: "ws_CO_2", ResponseCode: "0" })],
  ]);
  const intent = await svc.startStk(2, { phone: "0722000111", amount: 200 });
  await svc.handleStkCallback({ Body: { stkCallback: { CheckoutRequestID: "ws_CO_2", ResultCode: 1032, ResultDesc: "Request cancelled by user" } } });
  const st = await svc.intentStatus(2, intent.id);
  assert.equal(st.status, "cancelled");
  assert.match(st.message, /cancelled/);
});

test("STK push fails cleanly when M-Pesa isn't configured", async () => {
  delete process.env.MPESA_PASSKEY;
  const { svc } = setup();
  await assert.rejects(svc.startStk(1, { phone: "0712345678", amount: 100 }), (e) => e.status === 503);
});

/* =================== C2B =================== */
test("C2B confirmation with the admission number as account", async () => {
  const { svc, repo } = setup();
  const r = await svc.handleC2BConfirmation({ TransactionType: "Pay Bill", TransID: "TKL0XYZ", TransTime: "20261130120000", TransAmount: "2500.00", BusinessShortCode: "600000", BillRefNumber: "att2023101", MSISDN: "2547 ***", FirstName: "JANE" });
  assert.equal(r.status, "confirmed");
  assert.equal(repo._db.payments[0].student_id, 3);
  assert.equal(svc.c2bValidation({ TransAmount: "0" }).ResultCode, "C2B00013");
});

/* =================== bank IPNs =================== */
function fakeReq(body, headers = {}) {
  const raw = Buffer.from(JSON.stringify(body));
  return { body, headers, rawBody: raw };
}
const basic = (u, p) => "Basic " + Buffer.from(`${u}:${p}`).toString("base64");

test("Equity Jenga IPN with basic auth", async () => {
  const { svc, repo } = setup();
  const body = { callbackType: "IPN", customer: { name: "JOHN DOE", mobileNumber: "254712345678", reference: "" },
    transaction: { date: "2026-11-30 10:00:00", reference: "EQ20261130XYZ", paymentMode: "MPESA", amount: "7000", billNumber: "1234567890#ATT/2024/016", status: "SUCCESS", remarks: "school fees" },
    bank: { reference: "FT123", transactionType: "C", account: "1234567890" } };
  await assert.rejects(svc.handleBankIpn("equity", fakeReq(body)), (e) => e.status === 403, "IPN off until switched on");
  await repo.saveChannel("equity", { enabled: true, account_number: "1234567890", ipn_enabled: true });
  process.env.JENGA_IPN_USERNAME = "jenga";
  process.env.JENGA_IPN_PASSWORD = "secret-pass";
  await assert.rejects(svc.handleBankIpn("equity", fakeReq(body, { authorization: basic("jenga", "wrong") })), (e) => e.status === 401);
  const r = await svc.handleBankIpn("equity", fakeReq(body, { authorization: basic("jenga", "secret-pass") }));
  assert.equal(r.status, "confirmed");
  assert.equal(repo._db.payments[0].student_id, 2);
  assert.equal(repo._db.payments[0].provider, "equity");
  const again = await svc.handleBankIpn("equity", fakeReq(body, { authorization: basic("jenga", "secret-pass") }));
  assert.equal(again.duplicate, true);
  delete process.env.JENGA_IPN_USERNAME; delete process.env.JENGA_IPN_PASSWORD;
});

test("KCB Buni IPN verifies the RSA signature over the raw body", async () => {
  const { svc, repo } = setup();
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  process.env.KCB_IPN_PUBLIC_KEY = publicKey.export({ type: "spki", format: "pem" });
  await repo.saveChannel("kcb", { enabled: true, account_number: "1100000000", ipn_enabled: true });
  const body = { transactionReference: "KCB123", requestId: "r1", channelCode: "202", timestamp: "20261130103000", transactionAmount: "4500.00", currency: "KES", customerReference: "ATT/2023/102", customerName: "MUTUA", customerMobileNumber: "254700000000", narration: "fees" };
  const req = fakeReq(body);
  req.headers.signature = crypto.sign("RSA-SHA256", req.rawBody, privateKey).toString("base64");
  const r = await svc.handleBankIpn("kcb", req);
  assert.equal(r.status, "confirmed");
  assert.equal(r.ack.body.statusCode, "0");
  assert.equal(repo._db.payments[0].student_id, 4);
  const tampered = fakeReq({ ...body, transactionAmount: "45000.00", transactionReference: "KCB124" });
  tampered.headers.signature = req.headers.signature;
  await assert.rejects(svc.handleBankIpn("kcb", tampered), (e) => e.status === 401);
  delete process.env.KCB_IPN_PUBLIC_KEY;
});

test("Co-op IPN ignores debits and records credits", async () => {
  const { svc, repo } = setup();
  await repo.saveChannel("coop", { enabled: true, account_number: "01100000000", ipn_enabled: true });
  const r0 = await svc.handleBankIpn("coop", fakeReq({ EventType: "DEBIT", PaymentRef: "D1", Amount: 10 }));
  assert.ok(r0.ignored);
  const r = await svc.handleBankIpn("coop", fakeReq({ MessageReference: "M1", EventType: "CREDIT", PaymentRef: "CP991", Amount: 12000, Narration: "MPESA ATT/2024/015", TransactionDate: "2026-11-30 09:00:00" }));
  assert.equal(r.status, "confirmed");
  assert.equal(repo._db.payments[0].student_id, 1);
});

test("Generic bank IPN with HMAC and a custom field map", async () => {
  const { svc, repo } = setup();
  await repo.saveChannel("ncba", { enabled: true, account_number: "777", ipn_enabled: true, ipn_field_map: { reference: "txn.id", amount: "txn.value", accountRef: "txn.ref2" } });
  process.env.FEES_IPN_SECRET_NCBA = "ncba-hmac-secret";
  const body = { txn: { id: "NC-9", value: "8000", ref2: "ATT/2024/016" } };
  const req = fakeReq(body);
  req.headers["x-signature"] = crypto.createHmac("sha256", "ncba-hmac-secret").update(req.rawBody).digest("hex");
  const r = await svc.handleBankIpn("ncba", req);
  assert.equal(r.status, "confirmed");
  assert.equal(repo._db.payments[0].provider, "ncba");
  const bad = fakeReq(body);
  bad.headers["x-signature"] = "00";
  await assert.rejects(svc.handleBankIpn("ncba", bad), (e) => e.status === 401);
  delete process.env.FEES_IPN_SECRET_NCBA;
});

/* =================== statement import =================== */
function csvBuffer(rows) {
  return Buffer.from(rows.map((r) => r.map((c) => (String(c).includes(",") ? `"${c}"` : c)).join(",")).join("\n"));
}

test("bank statement import: detects columns, keeps credits, matches, de-duplicates", async () => {
  const { svc, repo } = setup();
  await repo.saveChannel("family", { enabled: true, account_number: "0451234567" });
  const buf = csvBuffer([
    ["Family Bank — account statement", "", "", "", ""],
    ["Account", "0451234567", "", "", ""],
    ["Transaction Date", "Narration", "Reference", "Debit", "Credit"],
    ["01/11/2026", "MPESA C2B ATT/2024/015 ACHIENG", "FB001", "", "10,000.00"],
    ["02/11/2026", "CHQ DEP ATT 2023 101", "FB002", "", "5,500.00"],
    ["03/11/2026", "BANK CHARGES", "FB003", "150.00", ""],
    ["04/11/2026", "DEPOSIT UNKNOWN PAYER", "FB004", "", "2,000.00"],
  ]);
  const prev = await svc.previewStatement(buf, "family.csv", "family");
  assert.equal(prev.rows.length, 3);
  assert.equal(prev.skipped, 1);
  assert.equal(prev.summary.matched, 2);
  assert.equal(prev.summary.unmatched, 1);
  assert.equal(prev.rows[0].student.id, 1);
  assert.equal(prev.rows[1].student.id, 3);

  const commit = await svc.commitStatement("family", prev.rows.map((r) => ({ ...r, student_id: r.student ? r.student.id : null })), "bursar");
  assert.deepEqual(commit, { imported: 2, unmatched: 1, duplicates: 0 });
  const again = await svc.previewStatement(buf, "family.csv", "family");
  assert.equal(again.summary.alreadyImported, 3);
  const re = await svc.commitStatement("family", again.rows.map((r) => ({ ...r, student_id: r.student ? r.student.id : null })), "bursar");
  assert.equal(re.duplicates, 3);
});

test("M-Pesa org-portal statement (xlsx) uses Receipt No. so it dedups with C2B", async () => {
  const { svc, repo } = setup();
  await svc.handleC2BConfirmation({ TransID: "TKL0XYZ", TransTime: "20261101090000", TransAmount: "2500", BillRefNumber: "ATT/2023/101" });
  const ws = XLSX.utils.aoa_to_sheet([
    ["Receipt No.", "Completion Time", "Details", "Transaction Status", "Paid In", "Withdrawn", "A/C No.", "Other Party Info"],
    ["TKL0XYZ", "2026-11-01 09:00:00", "Pay Bill from 2547***", "Completed", 2500, "", "ATT/2023/101", "2547*** JANE"],
    ["TKL0ABC", "2026-11-02 10:00:00", "Pay Bill from 2547***", "Completed", 1000, "", "att2024016", "2547*** BRIAN"],
    ["TKL0FAIL", "2026-11-02 11:00:00", "Pay Bill", "Failed", 999, "", "ATT/2024/015", ""],
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Statement");
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  const prev = await svc.previewStatement(buf, "mpesa.xlsx", "mpesa");
  assert.equal(prev.rows.length, 2, "failed rows are skipped");
  assert.equal(prev.rows[0].alreadyImported, true);
  assert.equal(prev.rows[1].student.id, 2);
  await svc.commitStatement("mpesa", prev.rows.filter((r) => !r.alreadyImported).map((r) => ({ ...r, student_id: r.student.id })), "bursar");
  assert.equal(repo._db.payments.length, 2);
});

test("statement helpers parse Kenyan dates and money", () => {
  assert.equal(parseStatementDate("05/11/2026").toISOString(), "2026-11-05T09:00:00.000Z");
  assert.equal(parseStatementDate("05-Nov-2026").toISOString().slice(0, 10), "2026-11-05");
  assert.equal(parseStatementDate("2026-11-05 14:22:11").toISOString(), "2026-11-05T11:22:11.000Z");
  assert.equal(parseMoney("1,500.00"), 1500);
  assert.equal(parseMoney("(1,500.00)"), -1500);
  assert.equal(parseMoney("KES 2,000 CR"), 2000);
  assert.throws(() => parseStatement(csvBuffer([["a", "b"], ["1", "2"]])), /Could not find the columns/);
});

/* =================== Pesapal =================== */
test("card checkout via Pesapal → IPN sync records the payment", async () => {
  Object.assign(process.env, { PESAPAL_CONSUMER_KEY: "ck", PESAPAL_CONSUMER_SECRET: "cs" });
  const { svc, repo } = setup();
  let order;
  mockFetch([
    ["/api/Auth/RequestToken", () => ({ token: "ptok" })],
    ["/api/URLSetup/RegisterIPN", () => ({ ipn_id: "ipn-1" })],
    ["/api/Transactions/SubmitOrderRequest", (u, o) => { order = JSON.parse(o.body); return { order_tracking_id: "trk-1", redirect_url: "https://pay.example/checkout" }; }],
    ["/api/Transactions/GetTransactionStatus", () => ({ status_code: 1, amount: 2500, confirmation_code: "PSP-CONF-1", payment_method: "Visa", payment_account: "4111xxxx1111", merchant_reference: order.id, created_date: "2026-11-30T10:00:00Z" })],
  ]);
  const r = await svc.startCard(1, { amount: 2500, email: "a@b.c", returnUrl: "https://evil.example/steal" });
  assert.equal(r.redirectUrl, "https://pay.example/checkout");
  assert.equal(order.callback_url, "https://app.school.test/student/fees?card=done", "foreign return URLs are replaced");
  assert.equal(order.notification_id, "ipn-1");
  await svc.syncPesapal("trk-1");
  await svc.syncPesapal("trk-1");
  assert.equal(repo._db.payments.length, 1);
  assert.equal(repo._db.payments[0].channel, "card");
  assert.equal((await svc.intentStatus(1, r.intentId)).status, "completed");
  delete process.env.PESAPAL_CONSUMER_KEY; delete process.env.PESAPAL_CONSUMER_SECRET;
});

/* =================== channels, reminders, summary =================== */
test("channel settings validate and only switched-on banks reach students", async () => {
  const { svc } = setup();
  await assert.rejects(svc.saveChannel("equity", { enabled: true }), /account number/);
  await assert.rejects(svc.saveChannel("equity", { enabled: true, account_number: "1", paybill: "12" }), /5–7 digits/);
  await assert.rejects(svc.saveChannel("equity", { enabled: true, account_number: "1", account_format: "ABC" }), /must contain/);
  await assert.rejects(svc.saveChannel("nobank", {}), /Unknown/);
  await svc.saveChannel("equity", { enabled: true, account_number: "1234 5678 90", account_name: "Asumbi TTC Fees", account_format: "{account}#{admNo}" });
  await svc.saveChannel("kcb", { enabled: false, account_number: "999" });
  const sum = await svc.studentSummary(1);
  const banks = sum.channels.filter((c) => c.kind === "bank");
  assert.deepEqual(banks.map((b) => b.key), ["equity"]);
  assert.equal(banks[0].accountNumber, "1234567890");
  assert.equal(banks[0].paybill, "247247");
  const list = await svc.listChannels();
  assert.ok(list.banks.length >= 40, "all Kenyan banks are listed");
  assert.ok(list.banks.every((b) => /^https:\/\/api\.school\.test\/api\/student-fees\/hooks\/default\/bank-[a-z0-9]+\/[0-9a-f]{40}$/.test(b.ipnUrl)));
});

test("reminders go to students with overdue balances", async () => {
  const { svc, notifier } = setup();
  await svc.addCharges({ studentIds: [1, 2], items: [{ description: "Tuition", amount: 1000 }], notifyStudents: false }, "bursar");
  await svc.recordPayment({ student_id: 2, amount: 1000, channel: "manual", provider: "manual", provider_ref: "C1" });
  notifier.sent.length = 0;
  const r = await svc.sendReminders({ filter: "overdue" }, "bursar");
  assert.equal(r.sent, 1);
  assert.equal(notifier.sent[0].studentId, 1);
  assert.match(notifier.sent[0].message, /KES 1,000\.00/);
});

test("overview totals", async () => {
  const { svc } = setup();
  await svc.addCharges({ classes: ["Year 1", "Year 2"], items: [{ description: "Tuition", amount: 1000 }], notifyStudents: false }, "bursar");
  await svc.recordPayment({ student_id: 1, amount: 1000, channel: "mpesa_c2b", provider: "mpesa", provider_ref: "A" });
  await svc.recordPayment({ amount: 50, channel: "bank_ipn", provider: "kcb", provider_ref: "B", account_ref: "?" });
  const o = await svc.overview();
  assert.equal(o.charged, 4000);
  assert.equal(o.collected, 1000);
  assert.equal(o.outstanding, 3000);
  assert.equal(o.studentsOwing, 3);
  assert.equal(o.unmatchedCount, 1);
  assert.equal(o.collectionRate, 25);
});

test("receipt PDF renders", async () => {
  const pdf = await buildReceiptPdf({
    payment: { receiptNo: "FR-000001", amount: 1500, paid_at: new Date(), channelLabel: "M-Pesa (prompt)", bankName: "M-Pesa", reference: "TKU8ABC123", status: "confirmed" },
    student: STUDENTS[0], schoolName: "Asumbi TTC", balance: 40500,
  });
  assert.equal(pdf.slice(0, 4).toString(), "%PDF");
  assert.ok(pdf.length > 1500);
});

/* =================== HTTP: routers & middleware =================== */
function listen(app) {
  return new Promise((resolve) => {
    const srv = http.createServer(app).listen(0, "127.0.0.1", () => resolve({ srv, base: `http://127.0.0.1:${srv.address().port}` }));
  });
}

test("hooks router: token check, STK ack, bank ack, uniform 404", async () => {
  const repo = createMemoryRepo({ students: STUDENTS });
  _directoryCache.clear();
  const app = express();
  app.use("/api/student-fees/hooks", require("../routes/studentFeesHooks")({
    db: { hasTenant: (t) => t === "erigi", getPool: async () => ({}) },
    makeRepo: () => repo,
    makeNotifier: () => createMemoryNotifier(),
  }));
  app.use(express.json());
  const { srv, base } = await listen(app);
  global.fetch = realFetch;
  try {
    const post = (path, body, headers = {}) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
    const bad = await post(`/api/student-fees/hooks/erigi/stk/${"0".repeat(40)}`, {});
    assert.equal(bad.status, 404);
    const otherSchool = await post(`/api/student-fees/hooks/nowhere/stk/${util.hookToken("nowhere", "stk")}`, {});
    assert.equal(otherSchool.status, 404);

    const stk = await post(`/api/student-fees/hooks/erigi/c2b-confirm/${util.hookToken("erigi", "c2b-confirm")}`, { TransID: "TKZ1", TransTime: "20261130120000", TransAmount: "100", BillRefNumber: "ATT/2024/015" });
    assert.equal(stk.status, 200);
    assert.deepEqual(await stk.json(), { ResultCode: 0, ResultDesc: "Accepted" });
    assert.equal(repo._db.payments[0].student_id, 1);

    await repo.saveChannel("coop", { enabled: true, account_number: "1", ipn_enabled: true });
    const coop = await post(`/api/student-fees/hooks/erigi/bank-coop/${util.hookToken("erigi", "bank-coop")}`, { MessageReference: "MR1", EventType: "CREDIT", PaymentRef: "CP1", Amount: 300, Narration: "ATT/2024/016" });
    assert.equal(coop.status, 200);
    assert.equal((await coop.json()).MessageCode, "0");
    assert.equal(repo._db.payments.length, 2);

    const kcbOff = await post(`/api/student-fees/hooks/erigi/bank-kcb/${util.hookToken("erigi", "bank-kcb")}`, { transactionReference: "K1", transactionAmount: "1" });
    assert.equal(kcbOff.status, 403, "IPN switched off → 4xx so the bank sees it");
  } finally {
    srv.close();
  }
});

test("student routes are scoped to the signed-in student; 402 lock middleware", async () => {
  const repo = createMemoryRepo({ students: STUDENTS });
  _directoryCache.clear();
  locks.invalidate("default");
  const fakeAuth = {
    protect: (req, res, next) => {
      const [role, id] = String(req.headers["x-test-user"] || "").split(":");
      if (!role) return res.status(401).json({ message: "no token" });
      req.user = { role, id: Number(id), username: `${role}${id}` };
      next();
    },
    authorize: (...roles) => (req, res, next) => (roles.includes(req.user.role) ? next() : res.status(403).json({ message: "forbidden" })),
    requirePage: () => (req, res, next) => (req.user.role === "admin" ? next() : res.status(403).json({ message: "forbidden" })),
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.tenant = "default"; req.pool = {}; next(); });
  app.use("/api/student-fees", require("../routes/studentFees")({ auth: fakeAuth, makeRepo: () => repo, makeNotifier: () => createMemoryNotifier() }));

  // lock middleware with the memory repo: swap createRepo through the module cache
  const repoMod = require("../services/studentFees/repo");
  const realCreate = repoMod.createRepo;
  repoMod.createRepo = () => repo;
  delete require.cache[require.resolve("../middleware/feeLock")];
  const { requireFeesCleared } = require("../middleware/feeLock");
  app.get("/api/exams", fakeAuth.protect, requireFeesCleared("exams"), (req, res) => res.json({ ok: true }));
  app.get("/api/meals", fakeAuth.protect, requireFeesCleared("meals"), (req, res) => res.json({ ok: true }));
  app.all(/^\/api\/raw-exams/, requireFeesCleared("exams", { except: /(^|\/)(submit|autosave)(\/|$)|\/\d+\/autosave/ }), (req, res) => res.json({ ok: true }));
  app.all("/api/leave-w", requireFeesCleared("leave", { writesOnly: true }), (req, res) => res.json({ ok: true }));

  const { srv, base } = await listen(app);
  global.fetch = realFetch;
  const call = (path, user, opts = {}) => fetch(base + path, { ...opts, headers: { "Content-Type": "application/json", "x-test-user": user, ...(opts.headers || {}) } });
  try {
    assert.equal((await call("/api/student-fees/admin/overview", "student:1")).status, 403);
    assert.equal((await call("/api/student-fees/me", "admin:9")).status, 403);

    let r = await call("/api/student-fees/admin/charges", "admin:9", { method: "POST", body: JSON.stringify({ studentIds: [1], items: [{ description: "Tuition", amount: 9000 }] }) });
    assert.equal(r.status, 200);
    r = await call("/api/student-fees/admin/settings", "admin:9", { method: "PUT", body: JSON.stringify({ lock_enabled: true, lock_features: ["exams"], lock_threshold: 0 }) });
    assert.equal(r.status, 200);

    const me = await (await call("/api/student-fees/me", "student:1")).json();
    assert.equal(me.totals.balance, 9000);
    assert.equal(me.access.locked, true);
    assert.equal(me.student.id, 1);

    r = await call("/api/exams", "student:1");
    assert.equal(r.status, 402);
    const body = await r.json();
    assert.equal(body.code, "FEES_LOCKED");
    assert.equal(body.balance, 9000);
    assert.equal((await call("/api/meals", "student:1")).status, 200, "meals not in the locked list");
    assert.equal((await call("/api/exams", "student:2")).status, 200, "student 2 owes nothing");
    assert.equal((await call("/api/exams", "admin:9")).status, 200, "staff are never locked");

    // Guard mounted before a router that protects internally: reads the Bearer token itself.
    const jwt = require("jsonwebtoken");
    const tok = (role, id) => "Bearer " + jwt.sign({ id, role, tenant: "default" }, process.env.JWT_SECRET || "doravo_core_secret");
    r = await fetch(base + "/api/raw-exams", { headers: { authorization: tok("student", 1) } });
    assert.equal(r.status, 402);
    r = await fetch(base + "/api/raw-exams/12/autosave", { method: "POST", headers: { authorization: tok("student", 1) } });
    assert.equal(r.status, 200, "a paper already open can still autosave");
    r = await fetch(base + "/api/raw-exams/submit", { method: "POST", headers: { authorization: tok("student", 1) } });
    assert.equal(r.status, 200, "…and submit");
    r = await fetch(base + "/api/raw-exams", { headers: { authorization: tok("teacher", 1) } });
    assert.equal(r.status, 200);
    r = await fetch(base + "/api/raw-exams", { headers: { authorization: "Bearer garbage" } });
    assert.equal(r.status, 200, "invalid token is left for the route's own protect");
    r = await fetch(base + "/api/leave-w", { headers: { authorization: tok("student", 1) } });
    assert.equal(r.status, 200, "writesOnly: reading stays open");
    r = await fetch(base + "/api/leave-w", { method: "POST", headers: { authorization: tok("student", 1) } });
    assert.equal(r.status, 200, "leave is not a locked feature");

    r = await call("/api/student-fees/admin/payments", "admin:9", { method: "POST", body: JSON.stringify({ student_id: 1, amount: 9000, method: "cash" }) });
    assert.equal(r.status, 200);
    const pay = await r.json();
    assert.match(pay.receiptNo, /^FR-0{5}1$/);
    assert.equal((await call("/api/exams", "student:1")).status, 200, "unlocked right after payment");

    const pdf = await call(`/api/student-fees/me/payments/${pay.id}/receipt.pdf`, "student:1");
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get("content-type"), "application/pdf");
    assert.equal((await call(`/api/student-fees/me/payments/${pay.id}/receipt.pdf`, "student:2")).status, 404, "can't download another student's receipt");

    r = await call("/api/student-fees/admin/payments", "admin:9", { method: "POST", body: JSON.stringify({ student_id: 1, amount: -5, method: "cash" }) });
    assert.equal(r.status, 400);
    assert.match((await r.json()).message, /more than zero/);
  } finally {
    srv.close();
    repoMod.createRepo = realCreate;
  }
});
