/* Update 42 — Teacher Docs rules that Doravo Finance sets (all OFF by default):
   1. recordNeedsPaidScheme: a record of work can only be made from a scheme of work the teacher has paid for.
   2. recordMinLessons: a record of work must contain at least N lessons (breaks and revision rows do not count).
   3. lessonPlanMinBuy: lesson plans are paid for N at a time. One payment unlocks this plan, the teacher's other
      locked plans, and leaves the rest as prepaid plans that unlock as they are made. Refund re-locks them all. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u42RecordRules.test.js");
const R = require("../utils/docShop/rules");
const S = require("../utils/docShop/service");
const ST = require("../utils/docShop/store");

const SIGN = { name: "Jane Achieng", phone: "0712345678", email: "jane@example.com", password: "secret123", schoolName: "Kisumu Day School", schoolType: "junior", terms: true };
const mathsKey = () => S.library("junior").find((d) => d.recommended && /math/i.test(d.subject)).key;
const schemeBody = (o = {}) => ({ designKey: mathsKey(), subject: "Mathematics", className: "Grade 7 East", term: 1, year: 2027, weeks: 13, lessonsPerWeek: 5, ...o });
const okStk = (calls) => async (tenant, p) => { calls.push({ tenant, ...p }); return { checkoutRequestId: `ws_CO_${calls.length}`, merchantRequestId: `m${calls.length}`, customerMessage: "Check your phone" }; };
const fresh = (store, c) => store.customerById(c.id);
async function paidScheme(store, c, settings) {
  const { id } = await S.generateScheme(store, c, schemeBody({ save: true }), settings);
  const o = await S.startPayment(store, c, id, SIGN.phone, settings, { stkPush: okStk([]) });
  await S.confirmOrder(store, o.orderId, `TKS${String(id).padStart(7, "0")}`, "F:mary");
  return id;
}
const planBody = (topic) => ({ topic, subject: "Maths", className: "G7", term: 1, year: 2027 });

test("settings: the three rules default OFF and are clamped", () => {
  const s = R.mergeSettings({});
  assert.strictEqual(s.recordNeedsPaidScheme, false);
  assert.strictEqual(s.recordMinLessons, 0);
  assert.strictEqual(s.lessonPlanMinBuy, 1);
  const t = R.mergeSettings({ recordNeedsPaidScheme: true, recordMinLessons: "40", lessonPlanMinBuy: "5" });
  assert.deepStrictEqual([t.recordNeedsPaidScheme, t.recordMinLessons, t.lessonPlanMinBuy], [true, 40, 5]);
  const u = R.mergeSettings({ recordNeedsPaidScheme: "yes", recordMinLessons: -3, lessonPlanMinBuy: 0 });
  assert.deepStrictEqual([u.recordNeedsPaidScheme, u.recordMinLessons, u.lessonPlanMinBuy], [false, 0, 1], "only a real true switches it on; no negatives");
  assert.strictEqual(R.mergeSettings({ recordMinLessons: 9999, lessonPlanMinBuy: 999 }).recordMinLessons, 300);
  assert.strictEqual(R.mergeSettings({ lessonPlanMinBuy: 999 }).lessonPlanMinBuy, 50);
  const m = S.meta(t);
  assert.deepStrictEqual(m.rules, { recordMinLessons: 40, recordNeedsPaidScheme: true, lessonPlanMinBuy: 5 }, "the portal can explain the rules");
});

test("lessonCount: real lessons only (breaks, empty and revision / catch-up rows do not count)", () => {
  const rows = [
    { week: 1, lesson: 1, strand: "Numbers", subStrand: "Whole numbers" },
    { week: 1, lesson: 2, strand: "", subStrand: "Fractions", workDone: "add fractions" },
    { week: 7, break: "Half-term break" },
    { week: 13, lesson: 1, strand: "", subStrand: "Revision / catch-up" },
    { week: 13, lesson: 2, strand: "", subStrand: "" },
  ];
  assert.strictEqual(R.lessonCount(rows), 2);
  assert.strictEqual(R.lessonCount(null), 0);
});

test("rules OFF: nothing changes (record from an unpaid scheme, plans one at a time)", async () => {
  const store = ST.memoryStore();
  const SET = R.mergeSettings({});
  const c = await S.signup(store, SIGN);
  const { id } = await S.generateScheme(store, c, schemeBody({ save: true }), SET);
  const r = await S.recordFromScheme(store, c, id, SET);
  assert.ok(r.id && !r.existing);
  const lp = await S.createLessonPlan(store, c, planBody("Area"));
  const o = await S.startPayment(store, c, lp.id, SIGN.phone, SET, { stkPush: okStk([]) });
  assert.strictEqual(o.amount, 20);
  assert.ok(!(await S.readDoc(store, c, lp.id, SET)).bundle);
});

test("paid scheme required: an unpaid scheme is refused with a clear 402; after paying, the record is made", async () => {
  const store = ST.memoryStore();
  const SET = R.mergeSettings({ recordNeedsPaidScheme: true });
  const c = await S.signup(store, SIGN);
  const { id } = await S.generateScheme(store, c, schemeBody({ save: true }), SET);
  await assert.rejects(() => S.recordFromScheme(store, c, id, SET), (e) => e.status === 402 && e.code === "SCHEME_NOT_PAID" && /pay for\) this scheme of work first/i.test(e.message));
  assert.ok(!store._state.docs.some((d) => d.kind === "record"), "no record saved");
  const o = await S.startPayment(store, c, id, SIGN.phone, SET, { stkPush: okStk([]) });
  await S.confirmOrder(store, o.orderId, "TKP0000001", "F:mary");
  const r = await S.recordFromScheme(store, c, id, SET);
  assert.ok(r.id);
});

test("paid scheme required: an old record made before the rule cannot be paid for until its scheme is paid", async () => {
  const store = ST.memoryStore();
  const OFF = R.mergeSettings({});
  const ON = R.mergeSettings({ recordNeedsPaidScheme: true });
  const c = await S.signup(store, SIGN);
  const { id } = await S.generateScheme(store, c, schemeBody({ save: true }), OFF);
  const rec = await S.recordFromScheme(store, c, id, OFF);
  const read = await S.readDoc(store, c, rec.id, ON);
  assert.ok(/paid for/.test(read.blocked || ""), "the portal shows why it cannot be paid yet");
  await assert.rejects(() => S.startPayment(store, c, rec.id, SIGN.phone, ON, { stkPush: okStk([]) }), (e) => e.status === 402);
  await S.deleteDoc(store, c, id);
  await assert.rejects(() => S.startPayment(store, c, rec.id, SIGN.phone, ON, { stkPush: okStk([]) }), (e) => e.status === 402 && /no longer in your documents/.test(e.message));
});

test("minimum lessons: a short scheme is refused with the counts; a long enough one passes", async () => {
  const store = ST.memoryStore();
  const c = await S.signup(store, SIGN);
  const OFF = R.mergeSettings({});
  const short = await S.generateScheme(store, c, schemeBody({ save: true, weeks: 2, lessonsPerWeek: 2 }), OFF);
  const n = R.lessonCount(store._state.docs.find((d) => d.id === short.id).rows);
  assert.ok(n > 0 && n < 10, `short scheme has ${n} lessons`);
  const MIN = R.mergeSettings({ recordMinLessons: 10 });
  await assert.rejects(() => S.recordFromScheme(store, c, short.id, MIN), (e) => e.status === 400 && e.code === "RECORD_TOO_SHORT" && e.need === 10 && e.have === n && e.message.includes("at least 10"));
  const long = await S.generateScheme(store, c, schemeBody({ save: true }), OFF);
  assert.ok(R.lessonCount(store._state.docs.find((d) => d.id === long.id).rows) >= 10);
  assert.ok((await S.recordFromScheme(store, c, long.id, MIN)).id);
  // a record made before the minimum existed is held to it at payment time
  const old = await S.recordFromScheme(store, c, short.id, OFF);
  await assert.rejects(() => S.startPayment(store, c, old.id, SIGN.phone, MIN, { stkPush: okStk([]) }), (e) => e.status === 400 && e.code === "RECORD_TOO_SHORT");
});

test("both record rules together: paid, long scheme works end to end", async () => {
  const store = ST.memoryStore();
  const SET = R.mergeSettings({ recordNeedsPaidScheme: true, recordMinLessons: 20 });
  const c = await S.signup(store, SIGN);
  const sid = await paidScheme(store, c, SET);
  const r = await S.recordFromScheme(store, c, sid, SET);
  const o = await S.startPayment(store, c, r.id, SIGN.phone, SET, { stkPush: okStk([]) });
  assert.strictEqual(o.amount, 50);
  assert.strictEqual((await S.readDoc(store, c, r.id, SET)).blocked, undefined);
});

test("lesson-plan sets: one payment of N × price unlocks this plan and the other locked plans; the rest are prepaid", async () => {
  const store = ST.memoryStore();
  const SET = R.mergeSettings({ lessonPlanMinBuy: 5 });
  const c = await S.signup(store, SIGN);
  const a = await S.createLessonPlan(store, c, planBody("Area"));
  const b = await S.createLessonPlan(store, c, planBody("Volume"));
  const sid = await paidScheme(store, c, SET);
  const p = await S.planFromScheme(store, c, sid, 0);
  const read = await S.readDoc(store, c, b.id, SET);
  assert.deepStrictEqual([read.bundle.size, read.bundle.amount, read.bundle.unitPrice, read.bundle.credits], [5, 100, 20, 2]);
  assert.deepStrictEqual(read.bundle.docs.map((x) => x.id), [b.id, a.id, p.id], "this plan first, then the other locked plans");
  const calls = [];
  const stk = async (t, q) => { calls.push(q); return { checkoutRequestId: "ws_CO_SET5" }; };
  const o = await S.startPayment(store, c, b.id, SIGN.phone, SET, { stkPush: stk });
  assert.strictEqual(o.amount, 100); assert.strictEqual(calls[0].amount, 100); assert.strictEqual(o.quantity, 5);
  const order = await store.getOrder(o.orderId);
  assert.ok(/^5 × /.test(order.title)); assert.deepStrictEqual(order.doc_ids, [b.id, a.id, p.id]);
  await S.handleStkCallback(store, { checkoutRequestId: "ws_CO_SET5", state: "success", receipt: "TKB0000001", amount: 100 });
  for (const id of [a.id, b.id, p.id]) assert.strictEqual((await S.readDoc(store, c, id, SET)).locked, false);
  assert.strictEqual((await fresh(store, c)).plan_credits, 2);
  assert.strictEqual((await store.getOrder(o.orderId)).credits, 2);
  assert.strictEqual(R.customerView(await fresh(store, c)).planCredits, 2);
  // the next two plans unlock as they are made, the third one is locked again
  const n1 = await S.createLessonPlan(store, await fresh(store, c), planBody("Angles"));
  const n2 = await S.planFromScheme(store, await fresh(store, c), sid, 1);
  assert.ok(n1.prepaid && n2.prepaid);
  assert.strictEqual((await S.readDoc(store, c, n1.id, SET)).locked, false);
  assert.strictEqual((await S.readDoc(store, c, n2.id, SET)).locked, false);
  const n3 = await S.createLessonPlan(store, await fresh(store, c), planBody("Money"));
  assert.ok(!n3.prepaid);
  assert.strictEqual((await S.readDoc(store, c, n3.id, SET)).locked, true);
  assert.strictEqual((await fresh(store, c)).plan_credits, 0);
  assert.strictEqual((await store.getOrder(o.orderId)).credits, 0);
});

test("lesson-plan sets: a plan unlocked elsewhere or deleted before the callback becomes a prepaid plan", async () => {
  const store = ST.memoryStore();
  const SET = R.mergeSettings({ lessonPlanMinBuy: 3 });
  const c = await S.signup(store, SIGN);
  const a = await S.createLessonPlan(store, c, planBody("Area"));
  const b = await S.createLessonPlan(store, c, planBody("Volume"));
  const calls = [];
  const o = await S.startPayment(store, c, a.id, SIGN.phone, SET, { stkPush: okStk(calls) });
  await S.deleteDoc(store, c, b.id);
  await S.handleStkCallback(store, { checkoutRequestId: "ws_CO_1", state: "success", receipt: "TKC0000001", amount: 60 });
  assert.strictEqual((await S.readDoc(store, c, a.id, SET)).locked, false);
  assert.strictEqual((await fresh(store, c)).plan_credits, 2, "deleted plan + the never-made third plan");
  assert.strictEqual((await store.getOrder(o.orderId)).credits, 2);
});

test("lesson-plan sets: underpaying the set does not unlock; a prepaid credit unlocks an older locked plan at Pay", async () => {
  const store = ST.memoryStore();
  const SET = R.mergeSettings({ lessonPlanMinBuy: 3 });
  const c = await S.signup(store, SIGN);
  const a = await S.createLessonPlan(store, c, planBody("Area"));
  const calls = [];
  await S.startPayment(store, c, a.id, SIGN.phone, SET, { stkPush: okStk(calls) });
  await S.handleStkCallback(store, { checkoutRequestId: "ws_CO_1", state: "success", receipt: "TKD0000001", amount: 20 });
  assert.strictEqual((await S.readDoc(store, c, a.id, SET)).locked, true, "KSh 20 for a set of 3 is not enough");
  assert.strictEqual((await fresh(store, c)).plan_credits, 0);
  // give the teacher a credit the normal way, then make a plan while the rule is off (it stays locked)
  const o2 = await S.startPayment(store, c, a.id, SIGN.phone, SET, { stkPush: okStk(calls) });
  await S.confirmOrder(store, o2.orderId, "TKD0000002", "F:mary");
  assert.strictEqual((await fresh(store, c)).plan_credits, 2);
  store._state.customers[0].plan_credits = 0;
  const late = await S.createLessonPlan(store, await fresh(store, c), planBody("Money"));
  store._state.customers[0].plan_credits = 2;
  assert.strictEqual((await S.readDoc(store, c, late.id, SET)).locked, true);
  const out = await S.startPayment(store, await fresh(store, c), late.id, SIGN.phone, SET, { stkPush: okStk(calls) });
  assert.strictEqual(out.status, "paid"); assert.ok(out.prepaid);
  assert.strictEqual((await S.readDoc(store, c, late.id, SET)).locked, false);
  assert.strictEqual((await fresh(store, c)).plan_credits, 1);
});

test("lesson-plan sets: refund re-locks every plan of the set (also prepaid ones used) and removes unused credits", async () => {
  const store = ST.memoryStore();
  const SET = R.mergeSettings({ lessonPlanMinBuy: 4 });
  const c = await S.signup(store, SIGN);
  const a = await S.createLessonPlan(store, c, planBody("Area"));
  const o = await S.startPayment(store, c, a.id, SIGN.phone, SET, { stkPush: okStk([]) });
  assert.strictEqual(o.amount, 80);
  await S.confirmOrder(store, o.orderId, "TKE0000001", "F:mary");
  const used = await S.createLessonPlan(store, await fresh(store, c), planBody("Volume"));
  assert.ok(used.prepaid);
  assert.strictEqual((await fresh(store, c)).plan_credits, 2);
  const desk = (await S.deskOrders(store, {})).find((x) => x.id === o.orderId);
  assert.deepStrictEqual([desk.quantity, desk.credits], [4, 2], "Finance sees the set size and prepaid plans left");
  await S.refundOrder(store, o.orderId, "Teacher paid by mistake", "F:mary");
  assert.strictEqual((await S.readDoc(store, c, a.id, SET)).locked, true);
  assert.strictEqual((await S.readDoc(store, c, used.id, SET)).locked, true, "the prepaid plan from this set is locked again");
  assert.strictEqual((await fresh(store, c)).plan_credits, 0);
  const st = store._state.audit.find((x) => x.action === "order.refunded");
  assert.ok(st);
});

test("free lesson plans ignore the set size; sets of 1 behave as before", async () => {
  const store = ST.memoryStore();
  const c = await S.signup(store, SIGN);
  const a = await S.createLessonPlan(store, c, planBody("Area"));
  const free = await S.startPayment(store, c, a.id, "", R.mergeSettings({ lessonPlanMinBuy: 5, prices: { lesson_plan: 0 } }), { stkPush: okStk([]) });
  assert.strictEqual(free.status, "paid"); assert.strictEqual(free.amount, 0);
  const b = await S.createLessonPlan(store, c, planBody("Volume"));
  const one = await S.startPayment(store, c, b.id, SIGN.phone, R.mergeSettings({ lessonPlanMinBuy: 1 }), { stkPush: okStk([]) });
  assert.strictEqual(one.amount, 20); assert.strictEqual((await store.getOrder(one.orderId)).doc_ids, null);
});

test("SQL schema: new columns are added safely to existing tables; the route passes settings to the record rule", () => {
  const sqlText = ST.STATEMENTS ? ST.STATEMENTS.join("\n") : require("fs").readFileSync(require.resolve("../utils/docShop/store"), "utf8");
  for (const col of ["plan_credits", "quantity", "doc_ids", "credits"]) assert.ok(new RegExp(`IF COL_LENGTH\\('ds_(customers|orders)', '${col}'\\) IS NULL ALTER TABLE`).test(sqlText), col);
  const route = require("fs").readFileSync(require.resolve("../routes/docShop"), "utf8");
  assert.ok(/recordFromScheme\(req\.store, req\.customer, req\.params\.id, await settingsOf\(req\.store\)\)/.test(route));
  const store = require("fs").readFileSync(require.resolve("../utils/docShop/store"), "utf8");
  assert.ok(/UPDATE ds_customers SET plan_credits = plan_credits - 1 OUTPUT INSERTED\.plan_credits WHERE id = @id AND plan_credits > 0/.test(store), "credit spend is atomic");
});
