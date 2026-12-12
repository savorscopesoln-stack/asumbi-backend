/* Update 33 — Contributors marketplace: rules, schema, money flow (STK -> sale -> earnings -> payout),
   moderation, the contributor login boundary, paper PDF / Word, delivery into a school, and the M-Pesa hook.
   Mocked pool only: SQL syntax is NOT verified on a real SQL Server. */
process.env.DOC_PROTECT = "0";
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool } = require("./helpers/mockPool");
const { pdfText } = require("./helpers/pdfText");
suite("u33Market.test.js");
const jwt = require("jsonwebtoken");
const JSZip = require("jszip");
const R = require("../utils/market/rules");
const S = require("../utils/market/service");
const { ensureMarketSchema, STATEMENTS, TABLES } = require("../utils/market/schema");
const P = require("../utils/market/paper");
const D = require("../utils/market/deliver");
const createRouter = require("../routes/market");
const createHooks = require("../routes/marketHooks");
const { hookToken } = require("../services/studentFees/util");

const mkRes = () => { const r = { statusCode: 200, body: undefined, headers: {} }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.set = (k, v) => { r.headers[k] = v; return r; }; r.setHeader = (k, v) => { r.headers[k] = v; }; r.send = (b) => { r.body = b; return r; }; return r; };
const SETTINGS = R.mergeSettings({});

const Q_MCQ = { type: "mcq", text: "Which organelle is the site of aerobic respiration in a cell?", marks: 2, options: [{ text: "Nucleus" }, { text: "Mitochondrion" }, { text: "Ribosome" }], answer: "B", guide: "Mitochondrion: 2 marks." };
const Q_ESSAY = { type: "structured", section: "Section B", text: "Explain three adaptations of the leaf for photosynthesis.", marks: 6, guide: "Broad lamina; thin; many stomata — 2 marks each." };
const META = { type: "exam", curriculum: "cbe", level: "Grade 9", subject: "Integrated Science", term: 1, year: 2027, category: "end_term", title: "Grade 9 Integrated Science End Term 1", description: "A full end-term paper with marking scheme for Grade 9 learners.", durationMin: 90, price: 200 };

/* ---------------- rules ---------------- */
test("rules: 70/30 split, balances by hold date, payout plan with KSh 500 minimum and month cut-off", () => {
  assert.deepStrictEqual(R.split(200, 30), { gross: 200, commission: 60, net: 140 });
  assert.deepStrictEqual(R.split(333, 30), { gross: 333, commission: 99.9, net: 233.1 });
  const now = new Date("2026-11-30T10:00:00Z");
  const b = R.balances([{ net: 140, status: "held", available_at: "2026-12-05T00:00:00Z" }, { net: 70, status: "held", available_at: "2026-11-20T00:00:00Z" }, { net: 50, status: "paid" }, { net: 30, status: "reversed" }], now);
  assert.deepStrictEqual([b.held, b.available, b.paid, b.reversed, b.lifetime, b.sales], [140, 70, 50, 30, 260, 3]);
  assert.strictEqual(R.monthEnd("2026-11").toISOString(), "2026-12-01T00:00:00.000Z");
  assert.strictEqual(R.monthEnd("2026-13"), null);
  assert.strictEqual(R.monthKey(new Date("2026-11-30T23:00:00Z")), "2026-11");
  const rows = [
    { id: 1, contributor_id: 7, net: 400, status: "held", available_at: "2026-11-10T00:00:00Z" },
    { id: 2, contributor_id: 7, net: 140, status: "held", available_at: "2026-11-25T00:00:00Z" },
    { id: 3, contributor_id: 7, net: 999, status: "held", available_at: "2026-12-02T00:00:00Z" }, // next month
    { id: 4, contributor_id: 8, net: 140, status: "held", available_at: "2026-11-02T00:00:00Z" },  // below minimum
    { id: 5, contributor_id: 9, net: 900, status: "held", available_at: "2026-11-02T00:00:00Z" },  // suspended
    { id: 6, contributor_id: 7, net: 50, status: "held", available_at: "2026-11-02T00:00:00Z", payout_id: 3 }, // already in a payout
  ];
  const who = new Map([[7, { status: "verified", payout_phone: "254712345678" }], [8, { status: "verified", payout_phone: "254700000000" }], [9, { status: "suspended", payout_phone: "254711111111" }]]);
  const plan = R.payoutPlan(rows, who, { month: "2026-11", minPayout: 500 });
  assert.deepStrictEqual(plan.pay, [{ contributorId: 7, amount: 540, sales: 2, earningIds: [1, 2], phone: "254712345678" }]);
  assert.deepStrictEqual(plan.carry.map((c) => [c.contributorId, c.amount]), [[9, 900], [8, 140]]);
  assert.match(plan.carry.find((c) => c.contributorId === 8).reason, /minimum/);
  assert.throws(() => R.payoutPlan(rows, who, { month: "nope" }));
});

test("rules: questions, submit checks, preview hides answers, phones, licence codes, ratings and reports", () => {
  const content = R.cleanContent({ instructions: "Answer all questions.", questions: [Q_MCQ, Q_ESSAY] });
  assert.strictEqual(content.questions[0].answer, "B");
  assert.strictEqual(R.totalMarks(content), 8);
  assert.deepStrictEqual(R.submitProblems(R.cleanMeta(META), content, SETTINGS), []);
  const bad = R.submitProblems(R.cleanMeta({ ...META, price: 10, title: "x" }), R.cleanContent({ questions: [{ type: "mcq", text: "Q", options: [{ text: "a" }, { text: "" }] }] }), SETTINGS);
  assert.ok(bad.some((p) => /title/.test(p)) && bad.some((p) => /price/.test(p)) && bad.some((p) => /correct answer/.test(p)));
  const pv = R.preview(content, { ...SETTINGS, sampleQuestions: 1 });
  assert.strictEqual(pv.sample.length, 1); assert.strictEqual(pv.hiddenCount, 1);
  assert.ok(!("answer" in pv.sample[0]) && !("guide" in pv.sample[0]), "no answers before paying");
  assert.strictEqual(R.msisdn("0712 345 678"), "254712345678");
  assert.strictEqual(R.msisdn("+254110000000"), "254110000000");
  assert.strictEqual(R.msisdn("0812345678"), null);
  assert.match(R.licenceCode(), /^DCL-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.deepStrictEqual(R.cleanRating({ stars: 4, comment: " good " }), { stars: 4, comment: "good" });
  assert.ok(R.cleanRating({ stars: 6 }).error);
  assert.ok(R.cleanReport({ reason: "other", details: "short" }).error);
  assert.deepStrictEqual(R.cleanReport({ reason: "wrong_answers", details: "Q3 key is C not B" }), { reason: "wrong_answers", details: "Q3 key is C not B" });
  assert.strictEqual(R.mergeSettings({ commissionPct: 95 }).commissionPct, 30, "commission above 90% is refused");
});

test("rules: Word import layout, e-assessment and question-bank mapping, refund rules", () => {
  const c = R.parseQuestionLines(["Instructions: Answer all", "SECTION A (30 marks)", "Q1. Name the gas plants take in. (1 mark)", "A) Oxygen", "B) Carbon dioxide", "Answer: B",
    "SECTION B", "Q2. Describe osmosis in plant cells. (4 marks)", "Marking guide: movement of water across a partially permeable membrane"]);
  assert.strictEqual(c.instructions, "Answer all");
  assert.strictEqual(c.questions.length, 2);
  assert.deepStrictEqual([c.questions[0].type, c.questions[0].answer, c.questions[0].section], ["mcq", "B", "Section A (30 marks)"]);
  assert.deepStrictEqual([c.questions[1].type, c.questions[1].marks], ["structured", 4]);
  const cc = R.cleanContent({ questions: [Q_MCQ, Q_ESSAY] });
  const e1 = R.toEAssessmentQuestion(cc.questions[0], ["/uploads/x/question-images/a.png"]);
  assert.deepStrictEqual([e1.question_type, e1.correct_answer, e1.options.length, e1.images.length], ["mcq", "B", 3, 1]);
  const e2 = R.toEAssessmentQuestion(cc.questions[1]);
  assert.deepStrictEqual([e2.question_type, e2.marking_guide.slice(0, 11)], ["essay", "Broad lamin"]);
  assert.ok(e2.question_text.startsWith("[Section B]"));
  const b1 = R.toBankQuestion(cc.questions[0], { subject: "Science" });
  assert.strictEqual(b1.type, "mcq_single"); assert.deepStrictEqual(b1.options.map((o) => o.correct), [false, true, false]);
  const lmsQ = require("../utils/lmsQuizMarking");
  assert.ok(lmsQ.validateQuestion(b1).ok, JSON.stringify(lmsQ.validateQuestion(b1).errors));
  const b2 = R.toBankQuestion(cc.questions[1], { subject: "Science" });
  assert.strictEqual(b2.type, "essay"); assert.ok(lmsQ.validateQuestion(b2).ok);
  assert.strictEqual(R.canRefund({ status: "paid" }, { status: "held" }), null);
  assert.match(R.canRefund({ status: "paid" }, { status: "paid" }), /already been paid/);
  assert.match(R.canRefund({ status: "paid" }, { status: "held", payout_id: 4 }), /payout/);
  assert.match(R.canRefund({ status: "pending" }, null), /Only a paid/);
});

/* ---------------- schema ---------------- */
test("schema: every table is created with IF NOT EXISTS, once per pool, retried after a failure", async () => {
  for (const t of TABLES) assert.ok(STATEMENTS.some((s) => s.includes(`CREATE TABLE ${t} (`)), t);
  assert.ok(STATEMENTS.every((s) => /^\s*IF NOT EXISTS/.test(s)));
  assert.ok(STATEMENTS.some((s) => /UNIQUE INDEX UX_mkt_orders_receipt/.test(s) && /WHERE mpesa_receipt IS NOT NULL/.test(s)), "one receipt = one order");
  const m = makeMockPool([]);
  await ensureMarketSchema(m.pool); await ensureMarketSchema(m.pool);
  assert.strictEqual(m.log.length, STATEMENTS.length);
  let n = 0; const flaky = { request() { return { input() { return this; }, async query() { n += 1; if (n === 1) throw new Error("down"); return { recordset: [] }; } }; } };
  await ensureMarketSchema(flaky).then(() => assert.fail("should throw"), () => {});
  await ensureMarketSchema(flaky);
  assert.strictEqual(n, 1 + STATEMENTS.length);
});

/* ---------------- login boundary ---------------- */
test("contributor login: separate secret (never a school login); school roles that may buy", async () => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || "abcdefghijklmnopqrstuvwxyz0123456789";
  const T = createRouter._test;
  const tok = T.signContributor({ id: 12 });
  assert.strictEqual(T.readContributorToken(tok).cid, 12);
  assert.throws(() => jwt.verify(tok, process.env.JWT_SECRET), "a contributor token must not verify with the school secret");
  assert.strictEqual(T.readContributorToken(jwt.sign({ typ: T.MKT_TYP, cid: 12 }, process.env.JWT_SECRET)), null, "a school-secret token is not a contributor login");
  // and protect refuses the marketplace type even if it were signed with the school secret
  const { protect } = require("../middleware/authMiddleware");
  const res = mkRes(); let nexted = false;
  protect({ headers: { authorization: `Bearer ${jwt.sign({ typ: "market-contributor", id: 1 }, process.env.JWT_SECRET)}` }, originalUrl: "/api/students", method: "GET" }, res, () => { nexted = true; });
  assert.ok(!nexted); assert.strictEqual(res.statusCode, 401);
  assert.ok(T.isBuyer({ role: "admin" }) && T.isBuyer({ role: "module_admin" }) && T.isBuyer({ role: "sub_admin", permissions: ["Marketplace"] }));
  assert.ok(!T.isBuyer({ role: "sub_admin", permissions: ["Fees"] }) && !T.isBuyer({ role: "teacher" }) && !T.isBuyer({ role: "finance" }) && !T.isBuyer({ role: "admin", examOnly: true }));
  assert.ok(T.isSchoolStaff({ role: "teacher" }) && !T.isSchoolStaff({ role: "student" }) && !T.isSchoolStaff({ role: "finance" }));
});

/* ---------------- money flow ---------------- */
const ITEM = { id: 5, contributor_id: 7, type: "exam", curriculum: "cbe", title: "Grade 9 Science", price: 200, status: "listed", live_revision_id: 11, sales_count: 0 };
test("startOrder: STK push to Doravo's paybill (pseudo-tenant 'market'), refuses owned items and bad phones; a failed push marks the order failed", async () => {
  let pushed = null;
  const m = makeMockPool([
    ["FROM mkt_items i WHERE i.id = @id", () => [ITEM]],
    ["FROM mkt_contributors WHERE id = @id", () => [{ id: 7, status: "verified" }]],
    ["FROM mkt_licences WHERE tenant = @t AND item_id = @i", () => []],
    ["INSERT INTO mkt_orders", () => [{ id: 41 }]],
  ]);
  const out = await S.startOrder(m.pool, { tenant: "eregi", schoolName: "Eregi TTC", user: { id: 3, username: "office" }, phone: "0712345678", itemId: 5 },
    { stkPush: async (tenant, a) => { pushed = { tenant, ...a }; return { checkoutRequestId: "ws_CO_1", merchantRequestId: "m1", customerMessage: "ok" }; }, callbackUrl: "https://api/x" });
  assert.deepStrictEqual([out.orderId, out.status, out.amount], [41, "pending", 200]);
  assert.deepStrictEqual([pushed.tenant, pushed.phone, pushed.amount, pushed.accountRef, pushed.callbackUrl], ["market", "254712345678", 200, "DCM41", "https://api/x"]);
  assert.ok(m.log.some((l) => /UPDATE mkt_orders SET checkout_request_id/.test(l.sql) && l.inputs.co === "ws_CO_1"));
  await S.startOrder(m.pool, { tenant: "eregi", user: { id: 3 }, phone: "12345", itemId: 5 }, { stkPush: async () => ({}) }).then(() => assert.fail(), (e) => assert.strictEqual(e.status, 400));
  const owned = makeMockPool([["FROM mkt_items i WHERE i.id = @id", () => [ITEM]], ["FROM mkt_contributors WHERE id = @id", () => [{ id: 7, status: "verified" }]], ["FROM mkt_licences WHERE tenant = @t AND item_id = @i", () => [{ id: 1 }]]]);
  await S.startOrder(owned.pool, { tenant: "eregi", user: { id: 3 }, phone: "0712345678", itemId: 5 }, { stkPush: async () => ({}) }).then(() => assert.fail(), (e) => assert.strictEqual(e.status, 409));
  const down = makeMockPool([["FROM mkt_items i WHERE i.id = @id", () => [ITEM]], ["FROM mkt_contributors WHERE id = @id", () => [{ id: 7, status: "verified" }]], ["INSERT INTO mkt_orders", () => [{ id: 42 }]]]);
  await S.startOrder(down.pool, { tenant: "eregi", user: { id: 3 }, phone: "0712345678", itemId: 5 }, { stkPush: async () => { throw Object.assign(new Error("M-Pesa is not set up"), { status: 503 }); } })
    .then(() => assert.fail(), (e) => assert.strictEqual(e.status, 503));
  assert.ok(down.log.some((l) => /SET status = 'failed'/.test(l.sql) && l.inputs.id === 42));
});

// update 71: the school's Doravo wallet (shared with Subscription & payments)
test("wallet (u71): pay more -> sold with the split on the price, the rest in the school's wallet; next item from the wallet with no prompt", async () => {
  const W = require("../utils/wallet/store").memoryStore();
  const own = require("../utils/wallet/rules").owner("school", "eregi");
  const state = { order: null, next: 41 };
  const m = makeMockPool([
    ["FROM mkt_items i WHERE i.id = @id", () => [ITEM]],
    ["FROM mkt_contributors WHERE id = @id", () => [{ id: 7, status: "verified" }]],
    ["FROM mkt_licences WHERE tenant = @t AND item_id = @i", () => []],
    ["INSERT INTO mkt_orders", (i) => { state.order = { id: state.next, item_id: 5, revision_id: 11, tenant: i.t, school_name: i.sn, amount: i.a, pay_amount: i.pa, phone: i.ph, status: "pending" }; return [{ id: state.next }]; }],
    ["FROM mkt_orders WHERE checkout_request_id = @co", () => [{ id: state.order.id, status: state.order.status }]],
    ["SELECT TOP 1 * FROM mkt_orders WHERE id = @id", () => [state.order]],
    ["UPDATE mkt_orders SET status = 'paid'", () => { state.order.status = "paid"; return [{ done: 1 }]; }],
  ]);
  const pushes = [];
  const deps = { stkPush: async (t, a) => { pushes.push(a); return { checkoutRequestId: "ws_CO_1" }; }, callbackUrl: "https://api/x", wallet: W, settings: SETTINGS };
  const who = { tenant: "eregi", schoolName: "Eregi TTC", user: { id: 3, username: "office" }, itemId: 5 };
  await assert.rejects(() => S.startOrder(m.pool, { ...who, phone: "0712345678", amount: 150 }, deps), (e) => e.status === 400 && /at least KSh 200/.test(e.message));
  const out = await S.startOrder(m.pool, { ...who, phone: "0712345678", amount: 1000 }, deps);
  assert.deepStrictEqual([out.amount, out.payAmount, pushes[0].amount], [200, 1000, 1000]);
  const r = await S.handleStkCallback(m.pool, { checkoutRequestId: "ws_CO_1", state: "success", receipt: "SKL4ABCD12", amount: 1000, paidAt: new Date() }, SETTINGS, W);
  assert.strictEqual(r.ok, true);
  const tx = m.log.find((l) => /UPDATE mkt_orders SET status = 'paid'/.test(l.sql));
  assert.deepStrictEqual([tx.inputs.g, tx.inputs.n, tx.inputs.rc], [200, 140, "SKL4ABCD12"], "the teacher's 70% is on the price, not on the extra");
  assert.deepStrictEqual([(await W.wallet(own)).balance, (await W.wallet(own)).owner_name], [800, "Eregi TTC"]);
  state.next = 42;
  const w = await S.startOrder(m.pool, { ...who, useWallet: true }, { ...deps, stkPush: async () => { throw new Error("no prompt"); } });
  assert.deepStrictEqual([w.status, w.paidFrom, w.balance], ["paid", "wallet", 600]);
  assert.strictEqual(state.order.phone, null, "no phone needed");
});

test("STK callback: success records the sale with the 70/30 split, licence and held earnings; cancel/underpay never sell; repeat is idempotent", async () => {
  const order = { id: 41, item_id: 5, revision_id: 11, tenant: "eregi", amount: 200, status: "pending" };
  const m = makeMockPool([
    ["FROM mkt_orders WHERE checkout_request_id = @co", () => [{ id: 41, status: "pending" }]],
    ["SELECT TOP 1 * FROM mkt_orders WHERE id = @id", () => [order]],
    ["FROM mkt_items i WHERE i.id = @id", () => [ITEM]],
    ["UPDATE mkt_orders SET status = 'paid'", () => [{ done: 1 }]],
  ]);
  const r = await S.handleStkCallback(m.pool, { checkoutRequestId: "ws_CO_1", state: "success", receipt: "SKL4ABCD12", amount: 200, paidAt: new Date("2026-11-30T08:00:00Z") }, SETTINGS);
  assert.deepStrictEqual([r.ok, r.already], [true, false]);
  const tx = m.log.find((l) => /UPDATE mkt_orders SET status = 'paid'/.test(l.sql));
  assert.ok(/INSERT INTO mkt_licences/.test(tx.sql) && /INSERT INTO mkt_earnings/.test(tx.sql) && /sales_count = sales_count \+ 1/.test(tx.sql) && /IF @@ROWCOUNT = 1/.test(tx.sql));
  assert.deepStrictEqual([tx.inputs.g, tx.inputs.cm, tx.inputs.n, tx.inputs.pct, tx.inputs.rc, tx.inputs.cid], [200, 60, 140, 30, "SKL4ABCD12", 7]);
  assert.strictEqual(tx.inputs.av.toISOString(), "2026-12-07T08:00:00.000Z", "held for 7 days");
  assert.match(tx.inputs.code, /^DCL-/);
  assert.ok(m.log.some((l) => /INSERT INTO mkt_notices/.test(l.sql) && /KSh 140/.test(l.inputs.t)));
  // cancelled
  const c = makeMockPool([["FROM mkt_orders WHERE checkout_request_id = @co", () => [{ id: 41, status: "pending" }]]]);
  await S.handleStkCallback(c.pool, { checkoutRequestId: "ws_CO_1", state: "cancelled", resultDesc: "You cancelled" }, SETTINGS);
  assert.ok(c.log.some((l) => /SET status = @st/.test(l.sql) && l.inputs.st === "cancelled" && /status = 'pending'/.test(l.sql)));
  assert.ok(!c.log.some((l) => /status = 'paid'/.test(l.sql)));
  // underpaid
  const u = makeMockPool([["FROM mkt_orders WHERE checkout_request_id = @co", () => [{ id: 41 }]], ["SELECT TOP 1 * FROM mkt_orders WHERE id = @id", () => [order]], ["FROM mkt_items i WHERE i.id = @id", () => [ITEM]]]);
  const ur = await S.handleStkCallback(u.pool, { checkoutRequestId: "ws_CO_1", state: "success", receipt: "SKL4ABCD13", amount: 50 }, SETTINGS);
  assert.deepStrictEqual([ur.ok, ur.reason], [false, "underpaid"]);
  assert.ok(!u.log.some((l) => /SET status = 'paid'/.test(l.sql)));
  // already paid
  const p = makeMockPool([["FROM mkt_orders WHERE checkout_request_id = @co", () => [{ id: 41 }]], ["SELECT TOP 1 * FROM mkt_orders WHERE id = @id", () => [{ ...order, status: "paid" }]]]);
  assert.deepStrictEqual(await S.handleStkCallback(p.pool, { checkoutRequestId: "ws_CO_1", state: "success", receipt: "X", amount: 200 }, SETTINGS), { ok: true, already: true, orderId: 41 });
  // unknown checkout
  const n = makeMockPool([]);
  assert.strictEqual((await S.handleStkCallback(n.pool, { checkoutRequestId: "nope", state: "success" }, SETTINGS)).ok, false);
});

test("orderStatus: a status query may fail an order but NEVER marks it paid; other schools cannot read it", async () => {
  const created = new Date(Date.now() - 60000);
  const m = makeMockPool([["SELECT TOP 1 * FROM mkt_orders WHERE id = @id", () => [{ id: 41, tenant: "eregi", item_id: 5, amount: 200, status: "pending", checkout_request_id: "ws", created_at: created }]]]);
  const st = await S.orderStatus(m.pool, "eregi", 41, { stkQuery: async () => ({ state: "success" }) });
  assert.strictEqual(st.status, "pending");
  assert.ok(!m.log.some((l) => /UPDATE mkt_orders/.test(l.sql)));
  await S.orderStatus(m.pool, "asumbi", 41, {}).then(() => assert.fail(), (e) => assert.strictEqual(e.status, 404));
  const f = makeMockPool([["SELECT TOP 1 * FROM mkt_orders WHERE id = @id", () => [{ id: 41, tenant: "eregi", item_id: 5, amount: 200, status: "pending", checkout_request_id: "ws", created_at: created }]]]);
  await S.orderStatus(f.pool, "eregi", 41, { stkQuery: async () => ({ state: "cancelled", resultDesc: "cancelled" }) });
  assert.ok(f.log.some((l) => /UPDATE mkt_orders SET status = @st/.test(l.sql) && l.inputs.st === "cancelled"));
});

test("Finance: manual confirm needs a real receipt; refund revokes the licence and reverses unpaid earnings; payouts run and pay", async () => {
  const pend = { id: 9, item_id: 5, tenant: "eregi", amount: 200, status: "failed" };
  const m = makeMockPool([["SELECT TOP 1 * FROM mkt_orders WHERE id = @id", () => [pend]], ["FROM mkt_items i WHERE i.id = @id", () => [ITEM]], ["UPDATE mkt_orders SET status = 'paid'", () => [{ done: 1 }]]]);
  await S.confirmOrder(m.pool, 9, "bad", "finance:x", SETTINGS).then(() => assert.fail(), (e) => assert.strictEqual(e.status, 400));
  await S.confirmOrder(m.pool, 9, "skl4abcd12", "finance:x", SETTINGS);
  assert.ok(m.log.some((l) => /status = 'paid'/.test(l.sql) && l.inputs.rc === "SKL4ABCD12" && l.inputs.by === "finance:x"));
  const rf = makeMockPool([["SELECT TOP 1 * FROM mkt_orders WHERE id = @id", () => [{ ...pend, status: "paid" }]], ["FROM mkt_earnings WHERE order_id = @id", () => [{ id: 1, status: "held", payout_id: null, contributor_id: 7, net: 140 }]]]);
  await S.refundOrder(rf.pool, 9, "no", "finance:x").then(() => assert.fail(), (e) => assert.strictEqual(e.status, 400));
  await S.refundOrder(rf.pool, 9, "Wrong subject bought", "finance:x");
  const tx = rf.log.find((l) => /status = 'refunded'/.test(l.sql));
  assert.ok(/revoked_at = SYSUTCDATETIME\(\)/.test(tx.sql) && /status = 'reversed'/.test(tx.sql) && /payout_id IS NULL/.test(tx.sql));
  const paidOut = makeMockPool([["SELECT TOP 1 * FROM mkt_orders WHERE id = @id", () => [{ ...pend, status: "paid" }]], ["FROM mkt_earnings WHERE order_id = @id", () => [{ id: 1, status: "paid" }]]]);
  await S.refundOrder(paidOut.pool, 9, "Wrong subject bought", "finance:x").then(() => assert.fail(), (e) => assert.strictEqual(e.status, 409));
  // payouts
  const po = makeMockPool([
    ["FROM mkt_earnings WHERE status = 'held' AND payout_id IS NULL", () => [{ id: 1, contributor_id: 7, net: 400, status: "held", available_at: "2026-11-01" }, { id: 2, contributor_id: 7, net: 200, status: "held", available_at: "2026-11-03" }]],
    ["FROM mkt_contributors WHERE id IN", () => [{ id: 7, display_name: "Mwalimu A", status: "verified", payout_phone: "254712345678" }]],
    ["INSERT INTO mkt_payouts", () => [{ id: 77 }]],
  ]);
  const prev = await S.payoutPreview(po.pool, "2026-11", SETTINGS);
  assert.deepStrictEqual([prev.pay.length, prev.total, prev.pay[0].name], [1, 600, "Mwalimu A"]);
  const run = await S.runPayouts(po.pool, "2026-11", "finance:x", SETTINGS);
  assert.deepStrictEqual(run.created, [{ id: 77, contributorId: 7, amount: 600 }]);
  const ins = po.log.find((l) => /INSERT INTO mkt_payouts/.test(l.sql));
  assert.ok(/IF @@ROWCOUNT <> 2 BEGIN ROLLBACK/.test(ins.sql) && ins.inputs.e0 === 1 && ins.inputs.e1 === 2);
  await S.runPayouts(po.pool, "bad", "x", SETTINGS).then(() => assert.fail(), (e) => assert.strictEqual(e.status, 400));
  const pay = makeMockPool([["UPDATE mkt_payouts SET status = 'paid'", () => [{ done: 1 }]], ["SELECT contributor_id, amount, month FROM mkt_payouts", () => [{ contributor_id: 7, amount: 600, month: "2026-11" }]]]);
  await S.markPayoutPaid(pay.pool, 77, "SKM1ABCDE2", "finance:x");
  assert.ok(pay.log.some((l) => /UPDATE mkt_earnings SET status = 'paid' WHERE payout_id = @id/.test(l.sql)));
  const notPending = makeMockPool([["UPDATE mkt_payouts SET status = 'paid'", () => [{ done: 0 }]]]);
  await S.markPayoutPaid(notPending.pool, 77, "SKM1ABCDE2", "x").then(() => assert.fail(), (e) => assert.strictEqual(e.status, 409));
});

/* ---------------- moderation and contributors ---------------- */
test("moderation: only a submitted revision can be decided; return/reject need a note; approve publishes the revision", async () => {
  const rev = { id: 11, item_id: 5, rev_no: 1, status: "submitted", meta_json: JSON.stringify(META), content_json: JSON.stringify({ questions: [Q_MCQ, Q_ESSAY] }) };
  const m = makeMockPool([["SELECT TOP 1 * FROM mkt_revisions WHERE id = @id", () => [rev]], ["FROM mkt_items i WHERE i.id = @id", () => [{ ...ITEM, live_revision_id: null, status: "in_review" }]]]);
  await S.decideRevision(m.pool, 11, "return", "", "finance:x").then(() => assert.fail(), (e) => assert.strictEqual(e.status, 400));
  await S.decideRevision(m.pool, 11, "approve", "", "finance:x");
  const tx = m.log.find((l) => /SET status = 'approved'/.test(l.sql));
  assert.ok(/status = 'superseded'/.test(tx.sql) && /live_revision_id = @rid/.test(tx.sql));
  assert.deepStrictEqual([tx.inputs.mk, tx.inputs.qc, tx.inputs.pr, tx.inputs.ti], [8, 2, 200, META.title]);
  assert.ok(m.log.some((l) => /INSERT INTO mkt_notices/.test(l.sql) && /now on sale/.test(l.inputs.t)));
  const done = makeMockPool([["SELECT TOP 1 * FROM mkt_revisions WHERE id = @id", () => [{ ...rev, status: "approved" }]]]);
  await S.decideRevision(done.pool, 11, "approve", "", "x").then(() => assert.fail(), (e) => assert.strictEqual(e.status, 409));
});

test("contributors: unverified cannot submit; a listed item cannot be deleted; teacher application needs TSC and terms", async () => {
  await S.submitItem(makeMockPool([]).pool, { id: 7, status: "pending" }, 5, SETTINGS).then(() => assert.fail(), (e) => { assert.strictEqual(e.status, 403); assert.match(e.message, /checking/); });
  const m = makeMockPool([["FROM mkt_items i WHERE i.id = @id", () => [{ ...ITEM, contributor_id: 7 }]]]);
  await S.deleteItem(m.pool, { id: 7 }, 5).then(() => assert.fail(), (e) => assert.strictEqual(e.status, 409));
  await S.getMyItem(m.pool, { id: 99 }, 5).then(() => assert.fail(), (e) => assert.strictEqual(e.status, 404), "someone else's item is not found");
  const a = makeMockPool([]);
  await S.applyTeacher(a.pool, { tenant: "eregi", teacherId: 4, teacherName: "Jane Akinyi" }, { subjects: "Biology", payoutPhone: "0712345678", acceptTerms: true }).then(() => assert.fail(), (e) => assert.match(e.message, /TSC/));
  await S.applyTeacher(a.pool, { tenant: "eregi", teacherId: 4, teacherName: "Jane Akinyi" }, { subjects: "Biology", payoutPhone: "0712345678", tscNo: "123456" }).then(() => assert.fail(), (e) => assert.match(e.message, /terms/));
  const ok = makeMockPool([["FROM mkt_contributors WHERE tenant = @t AND teacher_id = @tid", () => []], ["INSERT INTO mkt_contributors", () => [{ id: 3 }]], ["FROM mkt_contributors WHERE id = @id", () => [{ id: 3, kind: "teacher", status: "pending", display_name: "Jane Akinyi" }]]]);
  const c = await S.applyTeacher(ok.pool, { tenant: "eregi", teacherId: 4, teacherName: "Jane Akinyi", schoolName: "Eregi" }, { subjects: "Biology, Chemistry", payoutPhone: "0712345678", tscNo: "123456", acceptTerms: true });
  assert.strictEqual(c.status, "pending");
  const ins = ok.log.find((l) => /INSERT INTO mkt_contributors/.test(l.sql));
  assert.deepStrictEqual([ins.inputs.tenant, ins.inputs.tid, ins.inputs.ph, ins.inputs.dn], ["eregi", 4, "254712345678", "Jane Akinyi"]);
});

test("independent sign-up hashes the password and refuses duplicates; sign-in locks after 5 wrong passwords", async () => {
  const body = { fullName: "Peter Otieno Ouma", email: "Peter@Example.com", password: "secret123", tscNo: "445566", idNo: "12345678", payoutPhone: "0722000111", subjects: ["Mathematics"], acceptTerms: true };
  const m = makeMockPool([["SELECT TOP 1 id FROM mkt_contributors WHERE email = @e", () => []], ["INSERT INTO mkt_contributors", () => [{ id: 9 }]], ["FROM mkt_contributors WHERE id = @id", () => [{ id: 9, kind: "independent", status: "pending", display_name: "Peter Otieno Ouma" }]]]);
  await S.signupIndependent(m.pool, body);
  const ins = m.log.find((l) => /INSERT INTO mkt_contributors/.test(l.sql));
  assert.strictEqual(ins.inputs.email, "peter@example.com");
  assert.ok(ins.inputs.hash.startsWith("$2") && !JSON.stringify(ins.inputs).includes("secret123"));
  const dup = makeMockPool([["SELECT TOP 1 id FROM mkt_contributors WHERE email = @e", () => [{ id: 1 }]]]);
  await S.signupIndependent(dup.pool, body).then(() => assert.fail(), (e) => assert.strictEqual(e.status, 409));
  const hash = require("bcryptjs").hashSync("secret123", 4);
  const l = makeMockPool([["FROM mkt_contributors WHERE email = @e AND kind = 'independent'", () => [{ id: 9, password_hash: hash, failed_logins: 4, status: "pending" }]]]);
  await S.loginIndependent(l.pool, "peter@example.com", "wrong").then(() => assert.fail(), (e) => assert.strictEqual(e.status, 401));
  const upd = l.log.find((x) => /SET failed_logins = @f, locked_until = @lu/.test(x.sql));
  assert.ok(upd.inputs.lu instanceof Date, "5th wrong password locks the account");
  const locked = makeMockPool([["FROM mkt_contributors WHERE email = @e AND kind = 'independent'", () => [{ id: 9, password_hash: hash, locked_until: new Date(Date.now() + 60000) }]]]);
  await S.loginIndependent(locked.pool, "peter@example.com", "secret123").then(() => assert.fail(), (e) => assert.strictEqual(e.status, 429));
});

/* ---------------- paper + delivery ---------------- */
test("paper: PDF and Word carry the school letterhead, the questions and the licence line; the scheme has the answers", async () => {
  const content = R.cleanContent({ instructions: "Answer ALL questions.", questions: [Q_MCQ, Q_ESSAY] });
  const meta = R.cleanMeta(META);
  const args = { meta, content, licence: { code: "DCL-ABCD-EFGH", schoolName: "Eregi TTC" }, institution: { schoolName: "Eregi Teachers College", phone: "0700" } };
  const paper = pdfText(await P.buildPaperPdf(args));
  for (const s of ["EREGI TEACHERS COLLEGE", "Mitochondrion", "Licence DCL-ABCD-EFGH", "Time: 1 hour 30 minutes", "Total: 8 marks"]) assert.ok(paper.includes(s), s);
  assert.ok(!paper.includes("2 marks each"), "the paper has no marking guide");
  const scheme = pdfText(await P.buildPaperPdf({ ...args, scheme: true }));
  assert.ok(scheme.includes("MARKING SCHEME") && scheme.includes("Answer: B") && scheme.includes("2 marks each"));
  const docx = await JSZip.loadAsync(await P.buildPaperDocx(args));
  const xml = await docx.file("word/document.xml").async("string");
  assert.ok(xml.includes("EREGI TEACHERS COLLEGE") && xml.includes("Which organelle") && xml.includes("Licensed to Eregi TTC"));
  assert.strictEqual(P.fmtDuration(45), "45 minutes"); assert.strictEqual(P.fmtDuration(120), "2 hours");
});

test("delivery: a new pending e-assessment with every question in the school's own database; the bank gets school questions", async () => {
  const content = R.cleanContent({ questions: [Q_MCQ, Q_ESSAY] });
  const inserted = [];
  const m = makeMockPool([["SELECT TOP 1 id, name FROM Classes WHERE id = @id", () => [{ id: 3, name: "Grade 9 East" }]], ["INSERT INTO e_assessments", () => [{ id: 500 }]]]);
  const out = await D.deliverToEAssessment({ pool: m.pool, req: { tenant: "eregi" }, meta: R.cleanMeta(META), content, classId: 3, teacherId: 8, licence: { code: "DCL-1" },
    deps: { insertQuestionRow: async (pool, id, q) => { inserted.push([id, q.question_type, q.marks]); } } });
  assert.deepStrictEqual(out, { assessmentId: 500, questions: 2, totalMarks: 8, className: "Grade 9 East" });
  assert.deepStrictEqual(inserted, [[500, "mcq", 2], [500, "essay", 6]]);
  const ins = m.log.find((l) => /INSERT INTO e_assessments/.test(l.sql));
  assert.ok(/'pending', 'Inactive'/.test(ins.sql)); assert.deepStrictEqual([ins.inputs.teacher_id, ins.inputs.total_marks, ins.inputs.duration_minutes], [8, 8, 90]);
  await D.deliverToEAssessment({ pool: makeMockPool([]).pool, req: {}, meta: META, content, classId: 99, licence: {} }).then(() => assert.fail(), (e) => assert.strictEqual(e.status, 400));
  // failure part-way removes the half-made paper
  const f = makeMockPool([["SELECT TOP 1 id, name FROM Classes WHERE id = @id", () => [{ id: 3, name: "G9" }]], ["INSERT INTO e_assessments", () => [{ id: 501 }]]]);
  await D.deliverToEAssessment({ pool: f.pool, req: {}, meta: META, content, classId: 3, licence: { code: "x" }, deps: { insertQuestionRow: async () => { throw new Error("boom"); } } }).then(() => assert.fail(), () => {});
  assert.ok(f.log.some((l) => /DELETE FROM e_assessments WHERE id = @id/.test(l.sql) && l.inputs.id === 501));
  const calls = [];
  const bank = await D.deliverToQuestionBank({ pool: {}, user: { id: 8, role: "teacher" }, meta: { title: "T", subject: "Sci" }, content, licence: { id: 4 },
    deps: { qbank: { createQuestion: async (pool, user, body, ctx) => { calls.push([body.type, body.scope, ctx.source, ctx.ref]); return { ok: true }; } } } });
  assert.deepStrictEqual(bank, { created: 2, failed: [] });
  assert.deepStrictEqual(calls, [["mcq_single", "school", "market", 4], ["essay", "school", "market", 4]]);
});

/* ---------------- routes ---------------- */
test("router: every part is wired; desk is Finance-only; shop refuses students; hooks verify the token and always acknowledge", async () => {
  const router = createRouter({ marketPool: async () => makeMockPool([]).pool });
  const paths = router.stack.filter((l) => l.route).map((l) => `${Object.keys(l.route.methods)[0].toUpperCase()} ${l.route.path}`);
  for (const p of ["GET /public/meta", "POST /public/signup", "POST /public/login", "GET /img/:name", "GET /studio/me", "POST /studio/apply", "POST /studio/items", "PUT /studio/items/:id",
    "POST /studio/items/:id/submit", "POST /studio/images", "POST /studio/import", "GET /studio/earnings", "GET /shop/items", "POST /shop/items/:id/buy", "GET /shop/orders/:id",
    "GET /shop/library", "GET /shop/library/:id/paper", "POST /shop/library/:id/deliver", "POST /shop/items/:id/rate", "POST /shop/items/:id/report", "POST /shop/items/:id/request",
    "GET /desk/overview", "GET /desk/queue", "POST /desk/revisions/:id/:decision", "POST /desk/contributors/:id/:action", "POST /desk/orders/:id/confirm", "POST /desk/orders/:id/refund",
    "GET /shop/report/:fmt", "GET /desk/payouts/preview", "POST /desk/payouts/run", "POST /desk/payouts/:id/paid", "GET /desk/payouts/export", "PUT /desk/settings"]) assert.ok(paths.includes(p), p);
  const layer = (m, p) => router.stack.find((l) => l.route && l.route.path === p && l.route.methods[m]).route.stack;
  // desk: protect then financeOnly (strict, no admin bypass)
  const { financeOnly } = require("../middleware/financeAuth");
  assert.strictEqual(layer("get", "/desk/overview")[1].handle, financeOnly);
  // shop refuses a student even with a valid school token
  const fake = createRouter({ protect: (req, res, next) => { req.user = { id: 1, role: "student", tenant: "eregi" }; next(); }, marketPool: async () => makeMockPool([]).pool });
  const shopGuard = fake.stack.find((l) => l.route && l.route.path === "/shop/items" && l.route.methods.get).route.stack[0].handle;
  const res = mkRes(); let next = false; shopGuard({ headers: {} }, res, () => { next = true; });
  assert.ok(!next); assert.strictEqual(res.statusCode, 403);
  // img: only the random-name pattern is served
  const img = layer("get", "/img/:name")[0].handle;
  const r404 = mkRes(); img({ params: { name: "../../server.js" } }, r404); assert.strictEqual(r404.statusCode, 404);

  // hooks
  const handled = [];
  const hooks = createHooks({ marketPool: async () => makeMockPool([]).pool, service: { getSettings: async () => SETTINGS, handleStkCallback: async (pool, parsed) => { handled.push(parsed.checkoutRequestId); return { ok: true }; } } });
  const post = hooks.stack.find((l) => l.route && l.route.path === "/stk/:token").route.stack[0].handle;
  const bad = mkRes(); await post({ params: { token: "x".repeat(40) }, body: {} }, bad); assert.strictEqual(bad.statusCode, 404);
  const body = { Body: { stkCallback: { MerchantRequestID: "m", CheckoutRequestID: "ws_CO_9", ResultCode: 0, ResultDesc: "ok", CallbackMetadata: { Item: [{ Name: "Amount", Value: 200 }, { Name: "MpesaReceiptNumber", Value: "SKL4ABCD12" }] } } } };
  const good = mkRes(); await post({ params: { token: hookToken("market", "market-stk") }, body }, good);
  assert.deepStrictEqual(good.body, { ResultCode: 0, ResultDesc: "Accepted" }); assert.deepStrictEqual(handled, ["ws_CO_9"]);
  // a student-fees token for a school called "market" is NOT a marketplace token (different channel)
  const other = mkRes(); await post({ params: { token: hookToken("market", "stk") }, body }, other); assert.strictEqual(other.statusCode, 404);
  assert.ok(!/mpesa|safaricom/i.test(createHooks.marketHookUrl()), "Daraja refuses callback URLs naming M-Pesa");
});
