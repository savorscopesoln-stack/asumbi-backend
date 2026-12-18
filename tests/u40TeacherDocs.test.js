/* Update 40 — Doravo Teacher Docs: public teacher accounts that generate schemes of work, records of work
   and lesson plans, preview them free and pay per document with M-Pesa.
   Covers rules (levels, prices, masking), accounts (signup, duplicate, lockout), generation for CBE / DTE /
   blank formats, preview masking, the payment flow (STK -> callback -> unlock, idempotent, manual, refund),
   the HTTP router (own token, 402 before payment, files after), the hook and the server wiring.
   In-memory store for the flow; SQL statements only checked for shape (no real SQL Server here). */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u40TeacherDocs.test.js");
const express = require("express");
const jwt = require("jsonwebtoken");
const R = require("../utils/docShop/rules");
const S = require("../utils/docShop/service");
const ST = require("../utils/docShop/store");
const createRouter = require("../routes/docShop");
const createHooks = require("../routes/docShopHooks");
const { hookToken } = require("../services/studentFees/util");

const SIGN = { name: "Jane Achieng", phone: "0712345678", email: "jane@example.com", password: "secret123", schoolName: "Kisumu Day School", schoolType: "junior", terms: true };
const SET = R.mergeSettings({});
const mathsKey = () => S.library("junior").find((d) => d.recommended && /math/i.test(d.subject)).key;
const schemeBody = (o = {}) => ({ designKey: mathsKey(), subject: "Mathematics", className: "Grade 7 East", term: 1, year: 2027, weeks: 13, lessonsPerWeek: 5, ...o });
async function newCustomer(store, o = {}) { return S.signup(store, { ...SIGN, ...o }); }
const okStk = (calls) => async (tenant, p) => { calls.push({ tenant, ...p }); return { checkoutRequestId: `ws_CO_${calls.length}`, merchantRequestId: `m${calls.length}`, customerMessage: "Check your phone" }; };

/* ---------------- rules ---------------- */
test("rules: eleven levels map to the right formats; default prices 100 / 50 / 20 and Finance can change them", () => {
  const map = Object.fromEntries(R.TYPES.map((t) => [t.key, t.format]));
  assert.strictEqual(map.primary, "cbe"); assert.strictEqual(map.junior, "cbe"); assert.strictEqual(map.senior, "cbe");
  assert.strictEqual(map.ttc, "dte"); assert.strictEqual(map.tvet, "cbet"); assert.strictEqual(map.tti, "knec");
  assert.strictEqual(map.cambridge, "cambridge");
  assert.strictEqual(R.TYPES.length, 11); assert.strictEqual(map.eight44, "eight44");
  assert.ok(R.TYPES.find((t) => t.key === "junior").library && R.TYPES.find((t) => t.key === "ttc").library && !R.TYPES.find((t) => t.key === "tvet").library);
  assert.deepStrictEqual([R.priceFor("scheme", SET), R.priceFor("record", SET), R.priceFor("lesson_plan", SET)], [100, 50, 20]);
  const s2 = R.mergeSettings({ prices: { scheme: 150, record: -5, lesson_plan: "abc" } });
  assert.strictEqual(s2.prices.scheme, 150); assert.strictEqual(s2.prices.record, 50, "negative price refused"); assert.strictEqual(s2.prices.lesson_plan, 20);
  assert.strictEqual(R.accountRef(42), "DTD42");
});

test("rules: signup checks name, Kenyan phone, password strength and terms", () => {
  assert.strictEqual(R.signupProblem(SIGN), null);
  assert.ok(R.signupProblem({ ...SIGN, name: "J" }));
  assert.ok(R.signupProblem({ ...SIGN, phone: "12345" }));
  assert.ok(R.signupProblem({ ...SIGN, password: "short1" }));
  assert.ok(R.signupProblem({ ...SIGN, password: "lettersonly" }));
  assert.ok(R.signupProblem({ ...SIGN, terms: false }));
  assert.strictEqual(R.msisdn("0712 345 678"), "254712345678");
});

test("rules: preview masking keeps the outline and the first rows, locks the teaching detail", () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ week: String(1 + Math.floor(i / 5)), lesson: String(1 + (i % 5)), strand: "Numbers", subStrand: "Whole numbers", slo: "secret outcome", exp: "secret experience", resources: "chart" }));
  const m = R.maskRows(rows, 6);
  assert.strictEqual(m.length, 10);
  assert.strictEqual(m[0].slo, "secret outcome");
  assert.strictEqual(m[5].exp, "secret experience");
  assert.strictEqual(m[6].subStrand, "Whole numbers", "outline stays visible");
  assert.ok(!JSON.stringify(m.slice(6)).includes("secret"), "detail locked after the free rows");
  assert.ok(R.lockedCount(m) > 0);
  const plan = { fields: { topic: "Fractions" }, sections: { outcomes: ["one", "two", "three"] }, steps: [{ stage: "Introduction", time: "5 min", teacher: "secret step", learner: "secret too" }] };
  const mp = R.maskPlan(plan);
  assert.ok(!JSON.stringify(mp).includes("secret"));
  assert.strictEqual(mp.steps[0].stage, "Introduction");
});

/* ---------------- accounts ---------------- */
test("accounts: sign up, duplicate phone is 409, wrong password locks after 5 tries", async () => {
  const store = ST.memoryStore();
  const c = await newCustomer(store);
  assert.strictEqual(c.phone, "254712345678");
  assert.ok(c.password_hash && c.password_hash !== SIGN.password);
  await assert.rejects(() => newCustomer(store, { phone: "+254 712 345 678" }), (e) => e.status === 409);
  const ok = await S.login(store, "0712345678", "secret123");
  assert.strictEqual(ok.id, c.id);
  for (let i = 0; i < 5; i += 1) await assert.rejects(() => S.login(store, "0712345678", "wrong-pass1"), (e) => e.status === 401);
  await assert.rejects(() => S.login(store, "0712345678", "secret123"), (e) => e.status === 429, "locked even with the right password");
  const later = new Date(Date.now() + 16 * 60000);
  assert.strictEqual((await S.login(store, "0712345678", "secret123", later)).id, c.id, "unlocks after 15 minutes");
});

test("accounts: profile update keeps unspecified fields; password change needs the current password", async () => {
  const store = ST.memoryStore();
  const c = await newCustomer(store, { schoolType: "ttc" });
  const v = await S.updateProfile(store, c.id, { schoolName: "Asumbi TTC" });
  assert.strictEqual(v.schoolType, "ttc"); assert.strictEqual(v.schoolName, "Asumbi TTC"); assert.strictEqual(v.name, SIGN.name);
  await assert.rejects(() => S.changePassword(store, c.id, { current: "nope", next: "newpass99" }), (e) => e.status === 400);
  await S.changePassword(store, c.id, { current: "secret123", next: "newpass99" });
  assert.ok(await S.login(store, SIGN.phone, "newpass99"));
});

/* ---------------- generation ---------------- */
test("library: CBE junior shows recommended Grade 7-9 designs first; DTE has its own; CBET has none", () => {
  const j = S.library("junior");
  assert.ok(j.length > 20 && j[0].recommended);
  assert.ok(S.library("ttc").length > 5);
  assert.deepStrictEqual(S.library("tvet"), []);
  assert.strictEqual(S.builtinDesign("tvet", j[0].key), null, "design of another system refused");
});

test("scheme: preview is free and masked, save stores the full scheme; customer only sees masked rows until paid", async () => {
  const store = ST.memoryStore();
  const c = await newCustomer(store);
  const prev = await S.generateScheme(store, c, schemeBody(), SET);
  assert.strictEqual(prev.preview, true);
  assert.ok(prev.summary.rows > 20);
  assert.strictEqual(prev.price, 100);
  assert.ok(R.lockedCount(prev.rows) > 0);
  assert.strictEqual(store._state.docs.length, 0, "preview saves nothing");
  const saved = await S.generateScheme(store, c, schemeBody({ save: true }), SET);
  const raw = store._state.docs[0];
  assert.strictEqual(raw.kind, "scheme"); assert.strictEqual(raw.format, "cbe"); assert.strictEqual(raw.header.school, "Kisumu Day School"); assert.strictEqual(raw.header.teacher, "Jane Achieng");
  const full = raw.rows.filter((r) => !r.break);
  assert.ok(full.length > 20 && full.every((r) => r.week && r.lesson));
  const read = await S.readDoc(store, c, saved.id, SET);
  assert.strictEqual(read.locked, true);
  assert.ok(read.lockedCount > 0);
  assert.ok(JSON.stringify(read.doc.rows).length < JSON.stringify(raw.rows).length);
});

test("scheme: DTE from the library, CBET from typed topics, IGCSE blank; nothing at all is refused", async () => {
  const store = ST.memoryStore();
  const c = await newCustomer(store, { schoolType: "ttc" });
  const dteKey = S.library("ttc")[0].key;
  const d = await S.generateScheme(store, c, { ...schemeBody({ designKey: dteKey, save: true }), type: "ttc" }, SET);
  assert.strictEqual(store._state.docs.find((x) => x.id === d.id).format, "dte");
  const typed = await S.generateScheme(store, c, { type: "tvet", subject: "Electrical Installation", className: "Level 5", term: 1, year: 2027, save: true,
    design: { subject: "Electrical Installation", strands: [{ name: "Wiring", subs: [{ no: "1.1", name: "Cable types", lessons: 4, slo: ["identify cables"] }, { no: "1.2", name: "Conduits", lessons: 3 }] }] } }, SET);
  const t = store._state.docs.find((x) => x.id === typed.id);
  assert.strictEqual(t.format, "cbet");
  assert.ok(t.rows.some((r) => r.subStrand === "Cable types"));
  assert.ok(t.design && t.design.strands.length === 1, "own syllabus kept with the doc");
  const blank = await S.generateScheme(store, c, { type: "cambridge", blank: true, subject: "Chemistry", className: "Year 10", term: 2, year: 2027, weeks: 4, lessonsPerWeek: 3, save: true }, SET);
  const b = store._state.docs.find((x) => x.id === blank.id);
  assert.strictEqual(b.format, "cambridge"); assert.strictEqual(b.rows.length, 12);
  await assert.rejects(() => S.generateScheme(store, c, { type: "cambridge", subject: "X", className: "Y", term: 1, year: 2027 }, SET), (e) => e.status === 400);
  await assert.rejects(() => S.generateScheme(store, c, { type: "junior", designKey: "nope-key", term: 1 }, SET), (e) => e.status === 404);
});

test("record and lesson plan from a scheme; second request returns the same document; own topic lesson plan", async () => {
  const store = ST.memoryStore();
  const c = await newCustomer(store);
  const { id } = await S.generateScheme(store, c, schemeBody({ save: true }), SET);
  const r1 = await S.recordFromScheme(store, c, id);
  const r2 = await S.recordFromScheme(store, c, id);
  assert.strictEqual(r1.id, r2.id); assert.strictEqual(r2.existing, true);
  assert.strictEqual(store._state.docs.find((x) => x.id === r1.id).kind, "record");
  const scheme = store._state.docs.find((x) => x.id === id);
  const idx = scheme.rows.findIndex((r) => !r.break);
  const p1 = await S.planFromScheme(store, c, id, idx);
  const plan = store._state.docs.find((x) => x.id === p1.id);
  assert.strictEqual(plan.kind, "lesson_plan");
  assert.ok(plan.rows && plan.rows.steps && plan.rows.steps.length > 0);
  assert.strictEqual((await S.planFromScheme(store, c, id, idx)).id, p1.id);
  const own = await S.createLessonPlan(store, c, { type: "cambridge", topic: "Rates of reaction", subject: "Chemistry", className: "Year 10", term: 1, year: 2027 });
  assert.strictEqual(store._state.docs.find((x) => x.id === own.id).format, "cambridge");
  const other = await newCustomer(store, { phone: "0722000111" });
  await assert.rejects(() => S.readDoc(store, other, id, SET), (e) => e.status === 404, "another teacher cannot open it");
});

test("editing: rows locked (402) until paid, title and header editable; delete works", async () => {
  const store = ST.memoryStore();
  const c = await newCustomer(store);
  const { id } = await S.generateScheme(store, c, schemeBody({ save: true }), SET);
  await assert.rejects(() => S.updateDoc(store, c, id, { rows: [] }), (e) => e.status === 402);
  await S.updateDoc(store, c, id, { title: "My maths scheme", header: { school: "New School", hacker: "x" } });
  const d = store._state.docs.find((x) => x.id === id);
  assert.strictEqual(d.title, "My maths scheme"); assert.strictEqual(d.header.school, "New School"); assert.ok(!("hacker" in d.header));
  await S.deleteDoc(store, c, id);
  assert.strictEqual(store._state.docs.length, 0);
});

/* ---------------- payments ---------------- */
test("payment: STK on Doravo's paybill with DTD ref, callback unlocks; repeat callback is idempotent; a pending status answer does not pay", async () => {
  const store = ST.memoryStore();
  const c = await newCustomer(store);
  const { id } = await S.generateScheme(store, c, schemeBody({ save: true }), SET);
  const calls = [];
  const out = await S.startPayment(store, c, id, "0712345678", SET, { stkPush: okStk(calls), callbackUrl: "https://x/cb" });
  assert.strictEqual(out.status, "pending"); assert.strictEqual(out.amount, 100);
  assert.strictEqual(calls[0].tenant, "market"); assert.strictEqual(calls[0].accountRef, `DTD${out.orderId}`); assert.strictEqual(calls[0].amount, 100); assert.strictEqual(calls[0].phone, "254712345678");
  const st0 = await S.orderStatus(store, c, out.orderId, { stkQuery: async () => ({ state: "pending" }) }, new Date(Date.now() + 60000));
  assert.strictEqual(st0.status, "pending", "still waiting for the PIN");
  // update 43: Safaricom's own status answer unlocks (so a lost callback never leaves a paying teacher with nothing)
  const cb = { checkoutRequestId: "ws_CO_1", state: "success", receipt: "TKA1B2C3D4", amount: 100, paidAt: new Date() };
  assert.strictEqual((await S.handleStkCallback(store, cb)).ok, true);
  assert.strictEqual((await S.handleStkCallback(store, cb)).already, true);
  const read = await S.readDoc(store, c, id, SET);
  assert.strictEqual(read.locked, false);
  assert.ok(read.doc.paid);
  assert.deepStrictEqual(read.doc.rows, store._state.docs.find((x) => x.id === id).rows, "full content after payment");
  await S.updateDoc(store, c, id, { rows: read.doc.rows.slice(0, 3) });
  assert.strictEqual((await S.readDoc(store, c, id, SET)).doc.paid, true, "stays paid after edits");
  await assert.rejects(() => S.startPayment(store, c, id, "0712345678", SET, { stkPush: okStk(calls) }), (e) => e.status === 409);
});

// update 71: the teacher types the amount; the extra stays in the teacher's Doravo wallet for the next document
test("wallet (u71): pay more -> unlocked + rest in the wallet; next document from the wallet (no prompt); Safaricom's status answer and Finance confirm also go through the wallet", async () => {
  const W = require("../utils/wallet/store").memoryStore();
  const store = ST.memoryStore();
  const c = await newCustomer(store);
  const a = await S.generateScheme(store, c, schemeBody({ save: true }), SET);
  const calls = [];
  await assert.rejects(() => S.startPayment(store, c, a.id, SIGN.phone, SET, { stkPush: okStk(calls), callbackUrl: "https://x/cb", wallet: W, amount: 50 }), (e) => e.status === 400 && /at least KSh 100/.test(e.message));
  const o = await S.startPayment(store, c, a.id, SIGN.phone, SET, { stkPush: okStk(calls), callbackUrl: "https://x/cb", wallet: W, amount: 500 });
  assert.deepStrictEqual([o.amount, o.payAmount, calls[0].amount], [100, 500, 500]);
  await S.handleStkCallback(store, { checkoutRequestId: "ws_CO_1", state: "success", receipt: "TKA1B2C3D4", amount: 500, paidAt: new Date() }, W);
  assert.strictEqual((await S.readDoc(store, c, a.id, SET)).locked, false);
  const own = require("../utils/wallet/rules").owner("docs", c.id);
  assert.strictEqual((await W.wallet(own)).balance, 400);
  // the next document straight from the wallet
  const b = await S.createLessonPlan(store, c, { topic: "Fractions", subject: "Maths", className: "G7", term: 1, year: 2027 });
  const w = await S.startPayment(store, c, b.id, null, SET, { stkPush: async () => { throw new Error("no prompt"); }, wallet: W, useWallet: true });
  assert.deepStrictEqual([w.status, w.paidFrom, w.balance], ["paid", "wallet", 380]);
  assert.strictEqual((await S.readDoc(store, c, b.id, SET)).locked, false);
  // no amount typed and the wallet covers it -> no prompt either
  const d = await S.createLessonPlan(store, c, { topic: "Decimals", subject: "Maths", className: "G7", term: 1, year: 2027 });
  assert.strictEqual((await S.startPayment(store, c, d.id, null, SET, { stkPush: okStk(calls), wallet: W })).paidFrom, "wallet");
  // a lost callback: Safaricom's status answer puts the prompt money in the wallet and unlocks
  const c2 = await newCustomer(store, { phone: "0722000111", email: "b@example.com" });
  const e = await S.generateScheme(store, c2, schemeBody({ save: true }), SET);
  const o2 = await S.startPayment(store, c2, e.id, "0722000111", SET, { stkPush: okStk(calls), callbackUrl: "https://x/cb", wallet: W, amount: 250 });
  await S.reconcilePending(store, async () => ({ state: "success" }), new Date(Date.now() + 60000), W);
  assert.strictEqual((await store.getOrder(o2.orderId)).status, "paid");
  assert.strictEqual((await W.wallet(require("../utils/wallet/rules").owner("docs", c2.id))).balance, 150);
  await S.handleStkCallback(store, { checkoutRequestId: `ws_CO_${calls.length}`, state: "success", receipt: "TKA1B2C3D9", amount: 250, paidAt: new Date() }, W);
  assert.strictEqual((await W.wallet(require("../utils/wallet/rules").owner("docs", c2.id))).balance, 150, "the late callback adds nothing");
  // Finance confirm (manual) also uses the amount the prompt asked for
  const f = await S.createLessonPlan(store, c2, { topic: "Area", subject: "Maths", className: "G7", term: 1, year: 2027 });
  const o3 = await S.startPayment(store, c2, f.id, "0722000111", SET, { stkPush: okStk(calls), callbackUrl: "https://x/cb", wallet: W, amount: 100 });
  await S.confirmOrder(store, o3.orderId, "TKA1B2C3E1", "finance:1", W);
  assert.strictEqual((await W.wallet(require("../utils/wallet/rules").owner("docs", c2.id))).balance, 230, "150 + 100 paid - 20 lesson plan");
});

test("payment: underpaid and cancelled callbacks do not unlock; receipt cannot be reused on another order", async () => {
  const store = ST.memoryStore();
  const c = await newCustomer(store);
  const a = await S.generateScheme(store, c, schemeBody({ save: true }), SET);
  const b = await S.createLessonPlan(store, c, { topic: "Fractions", subject: "Maths", className: "G7", term: 1, year: 2027 });
  const calls = [];
  const o1 = await S.startPayment(store, c, a.id, SIGN.phone, SET, { stkPush: okStk(calls) });
  const o2 = await S.startPayment(store, c, b.id, SIGN.phone, SET, { stkPush: okStk(calls) });
  assert.strictEqual(o2.amount, 20);
  await S.handleStkCallback(store, { checkoutRequestId: "ws_CO_1", state: "success", receipt: "TKZ0000001", amount: 10 });
  assert.strictEqual((await S.readDoc(store, c, a.id, SET)).locked, true);
  await S.handleStkCallback(store, { checkoutRequestId: "ws_CO_2", state: "cancelled", resultDesc: "Request cancelled by user" });
  assert.strictEqual((await store.getOrder(o2.orderId)).status, "cancelled");
  await S.confirmOrder(store, o2.orderId, "TKR1111111", "F:mary");
  assert.strictEqual((await S.readDoc(store, c, b.id, SET)).locked, false, "Finance confirms a missed payment");
  await assert.rejects(() => S.confirmOrder(store, o1.orderId, "TKR1111111", "F:mary"), (e) => e.status === 409);
  await assert.rejects(() => S.confirmOrder(store, o1.orderId, "bad", "F:mary"), (e) => e.status === 400);
});

test("payment: M-Pesa not configured → manual order with the DTD reference; free price unlocks at once; paused shop refuses", async () => {
  const store = ST.memoryStore();
  const c = await newCustomer(store);
  const { id } = await S.generateScheme(store, c, schemeBody({ save: true }), SET);
  const down = async () => { const e = new Error("M-Pesa is not configured"); e.status = 503; throw e; };
  const m = await S.startPayment(store, c, id, SIGN.phone, R.mergeSettings({ manualPay: "Pay to Paybill 123456." }), { stkPush: down });
  assert.strictEqual(m.manual, true); assert.ok(m.message.includes(`DTD${m.orderId}`) && m.message.includes("Paybill 123456"));
  const lp = await S.createLessonPlan(store, c, { topic: "Area", subject: "Maths", className: "G7", term: 1, year: 2027 });
  const free = await S.startPayment(store, c, lp.id, "", R.mergeSettings({ prices: { lesson_plan: 0 } }), { stkPush: down });
  assert.strictEqual(free.status, "paid");
  assert.strictEqual((await S.readDoc(store, c, lp.id, SET)).locked, false);
  await assert.rejects(() => S.startPayment(store, c, id, SIGN.phone, R.mergeSettings({ enabled: false }), { stkPush: down }), (e) => e.status === 503);
  const failing = async () => { throw new Error("timeout"); };
  await assert.rejects(() => S.startPayment(store, c, id, SIGN.phone, SET, { stkPush: failing }), (e) => e.status === 502);
});

test("Finance: refund locks the document again; overview counts revenue; settings saved and audited", async () => {
  const store = ST.memoryStore();
  const c = await newCustomer(store);
  const { id } = await S.generateScheme(store, c, schemeBody({ save: true }), SET);
  const o = await S.startPayment(store, c, id, SIGN.phone, SET, { stkPush: okStk([]) });
  await S.confirmOrder(store, o.orderId, "TKQ2222222", "F:mary");
  let ov = await S.deskOverview(store, SET);
  assert.strictEqual(Number(ov.revenue), 100); assert.strictEqual(Number(ov.paidDocs), 1);
  await assert.rejects(() => S.refundOrder(store, o.orderId, "", "F:mary"), (e) => e.status === 400);
  await S.refundOrder(store, o.orderId, "Paid twice by mistake", "F:mary");
  assert.strictEqual((await S.readDoc(store, c, id, SET)).locked, true);
  ov = await S.deskOverview(store, SET);
  assert.strictEqual(Number(ov.revenue), 0);
  const s = await S.saveSettings(store, { prices: { scheme: 120, record: 60, lesson_plan: 25 }, previewRows: 4 }, "F:mary");
  assert.strictEqual(s.prices.scheme, 120);
  assert.strictEqual(R.priceFor("scheme", await store.getSettings()), 120);
  const acts = (await store.listAudit()).map((a) => a.action);
  assert.ok(acts.includes("order.refunded") && acts.includes("settings.saved") && acts.includes("order.paid"));
  const list = await S.deskCustomers(store, { q: "jane" });
  assert.strictEqual(list.length, 1); assert.strictEqual(list[0].docs, 1);
  const { tempPassword } = await S.resetCustomerPassword(store, c.id, "F:mary");
  assert.ok(/^[a-z]{4}[2-9]{4}$/.test(tempPassword));
  assert.strictEqual((await S.login(store, SIGN.phone, tempPassword)).id, c.id, "forgotten password: Finance gives a one-time password");
  await assert.rejects(() => S.login(store, SIGN.phone, "secret123"), (e) => e.status === 401, "old password no longer works");
  const susp = await S.setCustomerStatus(store, c.id, true, "F:mary");
  assert.strictEqual(susp.status, "suspended");
  await assert.rejects(() => S.login(store, SIGN.phone, tempPassword), (e) => e.status === 403);
});

/* ---------------- HTTP ---------------- */
async function serve(router) {
  const app = express(); app.use("/api/doc-shop", router);
  const srv = await new Promise((ok) => { const s = app.listen(0, "127.0.0.1", () => ok(s)); });
  return { srv, base: `http://127.0.0.1:${srv.address().port}/api/doc-shop` };
}
test("router: public meta/signup/login, own token only, 402 file before paying, file after; desk is finance-only", async () => {
  const store = ST.memoryStore();
  const calls = [];
  const router = createRouter({
    store, callbackUrl: () => "https://x/cb", mpesa: { stkPush: okStk(calls), stkQuery: async () => ({ state: "pending" }) },
    protect: (req, res, next) => (req.headers["x-finance"] ? ((req.user = { name: "Mary", role: "finance" }), next()) : res.status(401).json({ message: "no" })),
    financeOnly: (req, res, next) => next(),
    exporter: async (doc, cust, fmt) => ({ buffer: Buffer.from(`${fmt}:${doc.id}:${cust.school_name}`), name: `x.${fmt}`, type: "application/octet-stream" }),
  });
  const { srv, base } = await serve(router);
  const J = (method, path, body, tok, extra = {}) => fetch(`${base}${path}`, { method, headers: { "Content-Type": "application/json", ...(tok ? { Authorization: `Bearer ${tok}` } : {}), ...extra }, body: body ? JSON.stringify(body) : undefined });
  try {
    const meta = await (await J("GET", "/public/meta")).json();
    assert.strictEqual(meta.prices.scheme, 100); assert.ok(meta.formats.cbe && meta.formats.dte && meta.types.length === 11);
    const su = await J("POST", "/public/signup", SIGN);
    assert.strictEqual(su.status, 201);
    const { token, customer } = await su.json();
    assert.strictEqual(customer.schoolName, "Kisumu Day School"); assert.ok(!("password_hash" in customer));
    assert.strictEqual((await J("POST", "/public/signup", SIGN)).status, 409);
    assert.strictEqual((await J("POST", "/public/login", { phone: SIGN.phone, password: "secret123" })).status, 200);
    assert.strictEqual((await J("GET", "/app/docs")).status, 401);
    const schoolTok = jwt.sign({ id: customer.id, role: "teacher" }, process.env.JWT_SECRET || "doravo_core_secret");
    assert.strictEqual((await J("GET", "/app/docs", null, schoolTok)).status, 401, "a school login token is refused");
    const lib = await (await J("GET", "/app/library", null, token)).json();
    assert.ok(lib.designs.length > 10);
    const prev = await J("POST", "/app/generate/scheme", { ...schemeBody(), designKey: lib.designs.find((d) => d.recommended).key }, token);
    assert.strictEqual(prev.status, 200);
    const saved = await (await J("POST", "/app/generate/scheme", { ...schemeBody(), designKey: lib.designs.find((d) => d.recommended).key, save: true }, token)).json();
    const docs = (await (await J("GET", "/app/docs", null, token)).json()).docs;
    assert.strictEqual(docs.length, 1); assert.strictEqual(docs[0].price, 100); assert.strictEqual(docs[0].paid, false);
    assert.strictEqual((await J("GET", `/app/docs/${saved.id}/export/pdf`, null, token)).status, 402);
    const pay = await (await J("POST", `/app/docs/${saved.id}/pay`, { phone: SIGN.phone }, token)).json();
    assert.strictEqual(pay.status, "pending");
    const hooks = createHooks({ store, mpesa: require("../services/studentFees/providers/mpesa") });
    const happ = express(); happ.use("/h", hooks);
    const hs = await new Promise((ok) => { const s = happ.listen(0, "127.0.0.1", () => ok(s)); });
    try {
      const hb = `http://127.0.0.1:${hs.address().port}/h`;
      const body = { Body: { stkCallback: { MerchantRequestID: "m1", CheckoutRequestID: "ws_CO_1", ResultCode: 0, ResultDesc: "ok", CallbackMetadata: { Item: [{ Name: "Amount", Value: 100 }, { Name: "MpesaReceiptNumber", Value: "TKH3333333" }, { Name: "TransactionDate", Value: 20270110101010 }, { Name: "PhoneNumber", Value: 254712345678 }] } } } };
      assert.strictEqual((await fetch(`${hb}/stk/wrong-token`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).status, 404);
      const r = await fetch(`${hb}/stk/${hookToken("market", "docs-stk")}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      assert.strictEqual(r.status, 200);
    } finally { hs.close(); }
    const st = await (await J("GET", `/app/orders/${pay.orderId}`, null, token)).json();
    assert.strictEqual(st.status, "paid");
    const file = await J("GET", `/app/docs/${saved.id}/export/docx`, null, token);
    assert.strictEqual(file.status, 200);
    assert.strictEqual(await file.text(), `docx:${saved.id}:Kisumu Day School`);
    assert.strictEqual((await J("GET", `/app/docs/${saved.id}/export/zip`, null, token)).status, 400);
    assert.strictEqual((await J("GET", "/desk/overview", null, token)).status, 401, "customer token cannot open the desk");
    const ov = await (await J("GET", "/desk/overview", null, null, { "x-finance": "1" })).json();
    assert.strictEqual(Number(ov.revenue), 100);
    const put = await J("PUT", "/desk/settings", { prices: { scheme: 130, record: 50, lesson_plan: 20 } }, null, { "x-finance": "1" });
    assert.strictEqual((await put.json()).settings.prices.scheme, 130);
    assert.strictEqual((await (await J("GET", "/public/meta")).json()).prices.scheme, 130);
  } finally { srv.close(); }
});

test("files: the real exporter builds a PDF, Word and Excel file with the teacher's school name and no approval stamp", async () => {
  const store = ST.memoryStore();
  const c = await newCustomer(store);
  const { id } = await S.generateScheme(store, c, schemeBody({ save: true }), SET);
  const doc = await store.getDoc(id);
  const pdf = await createRouter.buildFile(doc, c, "pdf");
  assert.ok(pdf.buffer.slice(0, 4).toString() === "%PDF" && pdf.name.endsWith(".pdf"));
  const xl = await createRouter.buildFile(doc, c, "excel");
  assert.ok(xl.buffer.length > 1000 && xl.name.endsWith(".xlsx"));
  const X = require("../utils/profDocExport");
  const F = require("../utils/profDocFormats");
  const secs = JSON.stringify(X.pdfSections({ ...doc, status: "draft" }, F.FORMATS.cbe, { reviewerTitle: "HoD", title: "Scheme", noApproval: true }));
  assert.ok(!/Approved by|Approval/i.test(secs), "no approval block");
  let docxOk = true;
  try { require.resolve("docx"); } catch { docxOk = false; }
  if (docxOk) { const w = await createRouter.buildFile(doc, c, "docx"); assert.ok(w.buffer.slice(0, 2).toString() === "PK"); }
});

test("store: SQL schema creates the five ds_ tables with unique phone and receipt; school record editor hides them", () => {
  const all = ST.STATEMENTS.join("\n");
  for (const t of ["ds_customers", "ds_docs", "ds_orders", "ds_settings", "ds_audit"]) assert.ok(all.includes(t), t);
  assert.ok(/UX_ds_customers_phone/.test(all) && /UX_ds_orders_receipt/.test(all));
  const s = require("fs").readFileSync(require("path").join(__dirname, "..", "server.js"), "utf8");
  assert.ok(s.includes("!/^ds_/i.test(n)"));
});

test("wiring: /api/doc-shop mounted, its hook before the body parser, hook URL uses the docs-stk token", () => {
  const s = require("fs").readFileSync(require("path").join(__dirname, "..", "server.js"), "utf8");
  const hook = s.indexOf('app.use("/api/doc-shop/hooks"');
  assert.ok(hook > 0 && hook < s.indexOf("const defaultJson = express.json"));
  assert.ok(s.includes('app.use("/api/doc-shop", require("./routes/docShop")());'));
  assert.ok(createHooks.docShopHookUrl().endsWith(`/api/doc-shop/hooks/stk/${hookToken("market", "docs-stk")}`));
});

test('PP2 typed-topic scheme keeps early-years experiences through preview, payment unlock and lesson plan', async () => {
  const store=ST.memoryStore(); const c=await newCustomer(store,{schoolType:'primary'});
  const body={type:'primary',subject:'Environmental Activities',className:'PP2 West',term:1,year:2027,weeks:2,lessonsPerWeek:5,
    design:{subject:'Environmental Activities',strands:[{name:'Myself',subs:[{no:'1.1',name:'Body parts',lessons:10,slo:['Name body parts'],exp:['Sing a body-parts song'],kiq:['Which parts?']}]}]}};
  const prev=await S.generateScheme(store,c,body,SET);
  assert.ok(R.lockedCount(prev.rows)>0); assert.strictEqual(store._state.docs.length,0);
  const saved=await S.generateScheme(store,c,{...body,save:true},SET);
  const full=store._state.docs.find(d=>d.id===saved.id);
  assert.deepStrictEqual(full.rows[0].exp,['Sing a body-parts song']);
  assert.strictEqual((await S.readDoc(store,c,saved.id,SET)).locked,true);
  const order=await S.startPayment(store,c,saved.id,'0712345678',SET,{stkPush:okStk([]),callbackUrl:'https://x/cb'});
  assert.strictEqual((await S.handleStkCallback(store,{checkoutRequestId:'ws_CO_1',state:'success',receipt:'TKPP20001',amount:100,paidAt:new Date()})).ok,true);
  assert.strictEqual((await S.readDoc(store,c,saved.id,SET)).locked,false);
  const created=await S.planFromScheme(store,c,saved.id,0);
  const plan=store._state.docs.find(d=>d.id===created.id);
  assert.deepStrictEqual(plan.rows.sections.exp,['Sing a body-parts song']);
  assert.ok(!/essay|dictionary|research/i.test(JSON.stringify(plan.rows)));
  assert.ok(order.orderId);
});
