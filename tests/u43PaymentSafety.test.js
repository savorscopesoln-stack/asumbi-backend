/* Update 43 — Teacher Docs: M-Pesa till check, "nobody pays and gets nothing", pay-on-download, protected
   preview, Usage Policy and Data Collection and Protection Policy (consent, my data, delete account). */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u43PaymentSafety.test.js");
const fs = require("fs");
const path = require("path");
const R = require("../utils/docShop/rules");
const S = require("../utils/docShop/service");
const ST = require("../utils/docShop/store");

const SIGN = { name: "Jane Achieng", phone: "0712345678", email: "jane@example.com", password: "secret123", schoolName: "Kisumu Day School", schoolType: "junior", terms: true };
const SET = R.mergeSettings({});
const CB = "https://asumbi-backend.onrender.com/api/doc-shop/hooks/stk/abc";
const mathsKey = () => S.library("junior").find((d) => d.recommended && /math/i.test(d.subject)).key;
const schemeBody = (o = {}) => ({ designKey: mathsKey(), subject: "Mathematics", className: "Grade 7 East", term: 1, year: 2027, weeks: 13, lessonsPerWeek: 5, save: true, ...o });
let n = 0;
const stk = (calls = []) => async (t, p) => { calls.push(p); n += 1; return { checkoutRequestId: `ws_CO_U43_${n}`, merchantRequestId: `m${n}`, customerMessage: "Check your phone" }; };
const later = (ms) => new Date(Date.now() + ms);
const FRONT = path.join(__dirname, "..", "..", "frontend", "src");
const read = (p) => fs.readFileSync(path.join(FRONT, p), "utf8");

/* ---------------- nobody pays and gets nothing ---------------- */
test("Safaricom's status answer unlocks even if the callback never arrives; the late callback adds the receipt", async () => {
  const store = ST.memoryStore();
  const c = await S.signup(store, SIGN);
  const { id } = await S.generateScheme(store, c, schemeBody(), SET);
  const o = await S.startPayment(store, c, id, SIGN.phone, SET, { stkPush: stk(), callbackUrl: CB });
  const st = await S.orderStatus(store, c, o.orderId, { stkQuery: async () => ({ state: "success" }) }, later(20000));
  assert.strictEqual(st.status, "paid");
  assert.strictEqual((await S.readDoc(store, c, id, SET)).locked, false);
  assert.strictEqual((await store.getOrder(o.orderId)).confirmed_by, "mpesa-status");
  const order = await store.getOrder(o.orderId);
  const r = await S.handleStkCallback(store, { checkoutRequestId: order.checkout_request_id, state: "success", receipt: "TKL0000001", amount: 100 });
  assert.ok(r.already);
  assert.strictEqual((await store.getOrder(o.orderId)).mpesa_receipt, "TKL0000001", "receipt filled in later");
});

test("the server sweep asks Safaricom about prompts 20 s to 30 min old (not manual orders, not too new)", async () => {
  const store = ST.memoryStore();
  const c = await S.signup(store, SIGN);
  const a = await S.generateScheme(store, c, schemeBody(), SET);
  const b = await S.createLessonPlan(store, c, { topic: "Area", subject: "Maths", className: "G7", term: 1, year: 2027 });
  const oa = await S.startPayment(store, c, a.id, SIGN.phone, SET, { stkPush: stk(), callbackUrl: CB });
  const ob = await S.startPayment(store, c, b.id, SIGN.phone, SET, { stkPush: stk(), callbackUrl: CB });
  const asked = [];
  const q = async (t, co) => { asked.push(co); return { state: co === (store._state.orders.find((x) => x.id === oa.orderId)).checkout_request_id ? "success" : "cancelled", resultDesc: "Request cancelled by user" }; };
  assert.deepStrictEqual(await S.reconcilePending(store, q, new Date()), { checked: 0, paid: 0 }, "too new");
  const r = await S.reconcilePending(store, q, later(60000));
  assert.deepStrictEqual(r, { checked: 2, paid: 1 });
  assert.strictEqual((await S.readDoc(store, c, a.id, SET)).locked, false);
  assert.strictEqual((await store.getOrder(ob.orderId)).status, "cancelled");
  assert.strictEqual((await S.reconcilePending(store, q, later(60000))).checked, 0, "nothing pending any more");
});

test("a second tap within 90 s does not send a second prompt", async () => {
  const store = ST.memoryStore();
  const c = await S.signup(store, SIGN);
  const { id } = await S.generateScheme(store, c, schemeBody(), SET);
  const calls = [];
  const o1 = await S.startPayment(store, c, id, SIGN.phone, SET, { stkPush: stk(calls), callbackUrl: CB });
  const o2 = await S.startPayment(store, c, id, SIGN.phone, SET, { stkPush: stk(calls), callbackUrl: CB });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(o2.orderId, o1.orderId); assert.ok(o2.reused && /already sent/.test(o2.message));
});

test("paid twice: a scheme payment is flagged 'refund due' for Finance; a lesson plan becomes a prepaid plan", async () => {
  const store = ST.memoryStore();
  const c = await S.signup(store, SIGN);
  const { id } = await S.generateScheme(store, c, schemeBody(), SET);
  const o1 = await S.startPayment(store, c, id, SIGN.phone, SET, { stkPush: stk(), callbackUrl: CB });
  store._state.orders.find((x) => x.id === o1.orderId).created_at = new Date(Date.now() - 120000); // past the 90 s guard
  const o2 = await S.startPayment(store, c, id, SIGN.phone, SET, { stkPush: stk(), callbackUrl: CB });
  assert.notStrictEqual(o1.orderId, o2.orderId);
  await S.confirmOrder(store, o1.orderId, "TKD1000001", "F:mary");
  await S.confirmOrder(store, o2.orderId, "TKD1000002", "F:mary");
  const second = await store.getOrder(o2.orderId);
  assert.ok(/Refund KSh 100/.test(second.note));
  assert.ok(store._state.audit.some((x) => x.action === "order.refund_due" && x.entity_id === o2.orderId));
  const att = await S.deskOrders(store, { status: "attention" });
  assert.deepStrictEqual(att.map((x) => x.id), [o2.orderId], "Finance sees it under Needs attention");
  // lesson plan
  const lp = await S.createLessonPlan(store, c, { topic: "Area", subject: "Maths", className: "G7", term: 1, year: 2027 });
  const p1 = await S.startPayment(store, c, lp.id, SIGN.phone, SET, { stkPush: stk(), callbackUrl: CB });
  store._state.orders.find((x) => x.id === p1.orderId).created_at = new Date(Date.now() - 120000);
  const p2 = await S.startPayment(store, c, lp.id, SIGN.phone, SET, { stkPush: stk(), callbackUrl: CB });
  await S.confirmOrder(store, p1.orderId, "TKD1000003", "F:mary");
  await S.confirmOrder(store, p2.orderId, "TKD1000004", "F:mary");
  assert.strictEqual((await store.customerById(c.id)).plan_credits, 1);
  assert.ok(!(await store.getOrder(p2.orderId)).note);
});

test("no public https callback (PUBLIC_API_URL_MARKET missing) → no prompt is attempted; a manual order with the DTD ref", async () => {
  const store = ST.memoryStore();
  const c = await S.signup(store, SIGN);
  const { id } = await S.generateScheme(store, c, schemeBody(), SET);
  const calls = [];
  const o = await S.startPayment(store, c, id, SIGN.phone, R.mergeSettings({ manualPay: "Pay to till 8592996." }), { stkPush: stk(calls), callbackUrl: "/api/doc-shop/hooks/stk/abc" });
  assert.strictEqual(calls.length, 0);
  assert.ok(o.manual && o.message.includes(`DTD${o.orderId}`) && o.message.includes("till 8592996"));
  assert.ok(store._state.audit.some((x) => x.action === "mpesa.misconfigured"));
});

test("a refused prompt tells the teacher no money was taken and records Safaricom's reason", async () => {
  const store = ST.memoryStore();
  const c = await S.signup(store, SIGN);
  const { id } = await S.generateScheme(store, c, schemeBody(), SET);
  const bad = async () => { const e = new Error("Bad Request - Invalid BusinessShortCode"); e.status = 400; throw e; };
  await assert.rejects(() => S.startPayment(store, c, id, SIGN.phone, SET, { stkPush: bad, callbackUrl: CB }), (e) => e.status === 502 && /No money was taken/.test(e.message));
  const o = store._state.orders[0];
  assert.strictEqual(o.status, "failed"); assert.ok(/Invalid BusinessShortCode/.test(o.failure_reason));
});

test("'I paid, it is still locked': the code is recorded for Finance, never unlocks by itself; Finance confirms with it", async () => {
  const store = ST.memoryStore();
  const c = await S.signup(store, SIGN);
  const { id } = await S.generateScheme(store, c, schemeBody(), SET);
  await assert.rejects(() => S.claimPayment(store, c, id, "abc", SET), (e) => e.status === 400);
  const r = await S.claimPayment(store, c, id, " tkq 9988776 ", SET);
  assert.ok(r.ok && /TKQ9988776/.test(r.message));
  assert.strictEqual((await S.readDoc(store, c, id, SET)).locked, true, "a claim alone never unlocks");
  const o = await store.getOrder(r.orderId);
  assert.strictEqual(o.claim_receipt, "TKQ9988776"); assert.strictEqual(o.manual, true);
  const att = await S.deskOrders(store, { status: "attention" });
  assert.strictEqual(att[0].claimReceipt, "TKQ9988776");
  await S.confirmOrder(store, r.orderId, "TKQ9988776", "F:mary");
  assert.strictEqual((await S.readDoc(store, c, id, SET)).locked, false);
  // a code already used on a paid order is refused
  const lp = await S.createLessonPlan(store, c, { topic: "Area", subject: "Maths", className: "G7", term: 1, year: 2027 });
  await assert.rejects(() => S.claimPayment(store, c, lp.id, "TKQ9988776", SET), (e) => e.status === 409);
  // an existing pending order gets the claim instead of a new order
  const p = await S.startPayment(store, c, lp.id, SIGN.phone, SET, { stkPush: stk(), callbackUrl: CB });
  const r2 = await S.claimPayment(store, c, lp.id, "TKQ1111222", SET);
  assert.strictEqual(r2.orderId, p.orderId);
});

/* ---------------- M-Pesa check ---------------- */
test("M-Pesa check: the user's till settings alone are not enough, and the check says exactly what is missing", () => {
  const env = { MPESA_SHORTCODE_MARKET: "6413030", MPESA_TILL_MARKET: "8592996", MPESA_TYPE_MARKET: "till" };
  const c = S.mpesaCheck(env, "/api/doc-shop/hooks/stk/x");
  assert.strictEqual(c.ready, false);
  assert.deepStrictEqual([c.type, c.shortcode, c.till, c.environment], ["till", "6413030", "8592996", "sandbox"]);
  const all = c.problems.join("\n");
  for (const want of ["MPESA_ENV_MARKET", "MPESA_CONSUMER_KEY_MARKET", "MPESA_PASSKEY_MARKET", "PUBLIC_API_URL_MARKET", "FEES_WEBHOOK_SECRET"]) assert.ok(all.includes(want), want);
  const full = S.mpesaCheck({ ...env, MPESA_ENV_MARKET: "production", MPESA_CONSUMER_KEY_MARKET: "k".repeat(48), MPESA_CONSUMER_SECRET_MARKET: "s".repeat(64), MPESA_PASSKEY_MARKET: "p".repeat(64), FEES_WEBHOOK_SECRET: "w".repeat(32) }, CB);
  assert.strictEqual(full.ready, true, full.problems.join("; "));
  assert.strictEqual(full.consumerKey, "set (48 characters)", "secrets are never shown");
  assert.ok(!JSON.stringify(full).includes("kkkk") && !JSON.stringify(full).includes("pppp"));
  assert.strictEqual(full.callbackHost, "asumbi-backend.onrender.com");
  const same = S.mpesaCheck({ ...env, MPESA_TILL_MARKET: "6413030" }, CB);
  assert.ok(same.problems.some((p) => /are the same/.test(p)));
  const shared = S.mpesaCheck({ MPESA_ENV: "production", MPESA_CONSUMER_KEY: "x" }, CB);
  assert.ok(/shared/.test(shared.sources.MPESA_ENV), "shows when a school-wide value is used");
});

test("M-Pesa test prompt: KSh 1 to Finance's phone; Safaricom's refusal comes back with a plain-language fix", async () => {
  const ok = await S.mpesaTest({ stkPush: async (t, p) => { assert.strictEqual(t, "market"); assert.strictEqual(p.amount, 1); return { checkoutRequestId: "ws1" }; } }, "0712345678", CB);
  assert.ok(ok.ok && /0712345678/.test(ok.message));
  const bad = await S.mpesaTest({ stkPush: async () => { throw new Error("Bad Request - Invalid BusinessShortCode"); } }, "0712345678", CB);
  assert.ok(!bad.ok && /Store \(HO\) number/.test(bad.hint));
  assert.ok(/production/i.test(S.mpesaHint("Invalid Access Token")));
  assert.ok(/passkey/i.test(S.mpesaHint("Bad Request - Invalid Password")));
  await assert.rejects(() => S.mpesaTest({ stkPush: async () => ({}) }, "123", CB), (e) => e.status === 400);
});

/* ---------------- policies and your data ---------------- */
test("sign-up records consent to the policies (version and time); meta tells the portal the version and support email", async () => {
  const store = ST.memoryStore();
  const c = await S.signup(store, SIGN);
  const row = await store.customerById(c.id);
  assert.strictEqual(row.consent_version, R.POLICY_VERSION); assert.ok(row.consent_at instanceof Date);
  assert.ok(/Usage Policy/.test(R.signupProblem({ ...SIGN, terms: false })));
  const m = S.meta(R.mergeSettings({ supportEmail: "Help@Doravocore.co.ke" }));
  assert.strictEqual(m.policyVersion, R.POLICY_VERSION); assert.strictEqual(m.supportEmail, "help@doravocore.co.ke");
  assert.strictEqual(R.mergeSettings({ supportEmail: "not an email" }).supportEmail, "");
});

test("download my data: profile, payments and PAID documents in full; unpaid previews only by their details", async () => {
  const store = ST.memoryStore();
  const c = await S.signup(store, SIGN);
  const paid = await S.generateScheme(store, c, schemeBody(), SET);
  const o = await S.startPayment(store, c, paid.id, SIGN.phone, SET, { stkPush: stk(), callbackUrl: CB });
  await S.confirmOrder(store, o.orderId, "TKX0000001", "F:mary");
  const unpaid = await S.generateScheme(store, c, schemeBody({ subject: "Maths 2" }), SET);
  const out = await S.exportMyData(store, await store.customerById(c.id));
  assert.strictEqual(out.profile.phone, "254712345678"); assert.strictEqual(out.profile.consentVersion, R.POLICY_VERSION);
  assert.ok(Array.isArray(out.documents.find((d) => d.id === paid.id).content));
  assert.ok(!("content" in out.documents.find((d) => d.id === unpaid.id)), "no free full content through the export");
  assert.strictEqual(out.payments[0].receipt, "TKX0000001");
});

test("delete my account: needs the password; documents and personal details go, payment records stay with the phone hidden", async () => {
  const store = ST.memoryStore();
  const c = await S.signup(store, SIGN);
  const { id } = await S.generateScheme(store, c, schemeBody(), SET);
  const o = await S.startPayment(store, c, id, SIGN.phone, SET, { stkPush: stk(), callbackUrl: CB });
  await S.confirmOrder(store, o.orderId, "TKY0000001", "F:mary");
  const row0 = await store.customerById(c.id);
  await assert.rejects(() => S.deleteAccount(store, row0, "wrong"), (e) => e.status === 400);
  await S.deleteAccount(store, await store.customerById(c.id), SIGN.password);
  const row = await store.customerById(c.id);
  assert.strictEqual(row.status, "deleted"); assert.strictEqual(row.name, "Deleted account"); assert.strictEqual(row.email, null); assert.notStrictEqual(row.phone, "254712345678");
  assert.strictEqual(store._state.docs.filter((d) => d.customer_id === c.id).length, 0);
  const ord = await store.getOrder(o.orderId);
  assert.strictEqual(ord.status, "paid"); assert.strictEqual(ord.mpesa_receipt, "TKY0000001"); assert.ok(/\*\*\*\*/.test(ord.phone));
  await assert.rejects(() => S.login(store, SIGN.phone, SIGN.password), (e) => e.status === 401);
  const again = await S.signup(store, SIGN);
  assert.ok(again.id && again.id !== c.id, "the phone number can be used for a new account");
});

/* ---------------- wiring and the website ---------------- */
test("routes: claim, my data, delete account, M-Pesa check and test; the minute sweep only runs on the real server", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "routes", "docShop.js"), "utf8");
  for (const r of ['"/app/docs/:id/claim"', '"/app/me/data"', '"/app/me/delete"', '"/desk/mpesa"', '"/desk/mpesa/test"']) assert.ok(src.includes(r), r);
  assert.ok(/router\.get\("\/desk\/mpesa", \.\.\.desk/.test(src) && /router\.post\("\/desk\/mpesa\/test", \.\.\.desk/.test(src), "Finance only");
  assert.ok(/if \(!deps\.store && process\.env\.DOCSHOP_RECONCILE !== "0"/.test(src) && /timer\.unref/.test(src));
  const scope = fs.readFileSync(path.join(__dirname, "..", "utils", "financeScope.js"), "utf8");
  assert.ok(scope.includes("/api/doc-shop/desk"));
  const sqlText = ST.STATEMENTS.join("\n");
  for (const col of ["consent_at", "consent_version", "claim_receipt", "claimed_at", "note"]) assert.ok(new RegExp(`COL_LENGTH\\('ds_(customers|orders)', '${col}'\\) IS NULL`).test(sqlText), col);
});

test("website: payment opens only from Download; the preview is protected; policies are linked from sign-up", () => {
  const portal = read("pages/teacherDocs/TeacherDocsPortal.jsx");
  assert.ok(/const wantDownload = \(fmt\) =>/.test(portal) && /setPayFor\(fmt\)/.test(portal));
  const payBoxes = portal.match(/<PayBox /g) || [];
  assert.strictEqual(payBoxes.length, 1, "one PayBox, inside the download overlay");
  assert.ok(/\{payFor && !paid && \(\s*<PageOverlay/.test(portal));
  assert.ok(/<ProtectedPreview active=\{!paid\}/.test(portal));
  assert.ok(/I paid, it is still locked/.test(portal));
  assert.ok(/href="\/schemes\/terms"/.test(portal) && /href="\/schemes\/privacy"/.test(portal));
  const prot = read("pages/teacherDocs/ProtectedPreview.jsx");
  for (const f of ["beforeprint", "visibilitychange", "printscreen", "contextmenu", "copy", "@media print", "DoravoNative?.secure", "DoravoDesktop?.secure", "user-select: none"]) assert.ok(prot.toLowerCase().includes(f.toLowerCase()), f);
  const pol = read("pages/teacherDocs/TeacherDocsPolicies.jsx");
  for (const f of ["Usage Policy", "Data Collection and Protection Policy", "Data Protection Act, 2019", "odpc.go.ke", "72 hours", "Download my data", "Delete my account"]) assert.ok(pol.includes(f), f);
  const app = read("App.jsx");
  assert.ok(app.includes('path="/schemes/terms"') && app.includes('path="/schemes/privacy"'));
  const desk = read("components/teacherDocs/TeacherDocsDesk.jsx");
  assert.ok(/function MpesaCheck/.test(desk) && /\/doc-shop\/desk\/mpesa\/test/.test(desk) && /Needs attention/.test(desk));
});

test("apps: Android FLAG_SECURE and Windows content protection are switched by the page (next app build)", () => {
  const apps = path.join(__dirname, "..", "..", "..", "apps");
  if (!fs.existsSync(apps)) return; // app sources are not part of the backend repo
  const java = fs.readFileSync(path.join(apps, "android", "src", "ke", "co", "doravocore", "app", "MainActivity.java"), "utf8");
  assert.ok(/public void secure\(final boolean on\)/.test(java) && /FLAG_SECURE/.test(java));
  const main = fs.readFileSync(path.join(apps, "windows", "app", "main.js"), "utf8");
  assert.ok(/m\.kind === "secure"/.test(main) && /setContentProtection/.test(main));
});
