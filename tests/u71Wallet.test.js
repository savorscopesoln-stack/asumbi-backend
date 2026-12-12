/* update 71 — the Doravo wallet: pay more than the price (or top up in advance) and use the money later.
   Covers the rules (smallest amount = price − wallet, plain top up from KSh 100), the store (never below zero,
   one movement per idempotency key), plain top ups (prompt -> callback / Safaricom status -> balance),
   the payer endpoints (mountWallet), the public top-up hook, the Doravo Finance desk (refund by hand with the
   M-Pesa code, add money, confirm a top up, change the smallest top up) and the wiring in every area.
   The per-area money flows are tested in u33 (Marketplace), u35 (Live Classes), u40 (Teacher Docs) and u68 (billing). */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u71Wallet.test.js");
const fs = require("fs");
const path = require("path");
const express = require("express");
const R = require("../utils/wallet/rules");
const ST = require("../utils/wallet/store");
const W = require("../utils/wallet/service");
const H = require("../routes/wallet.hooks");
const { hookToken } = require("../services/studentFees/util");
const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");

const SCHOOL = R.owner("school", "Eregi", "Eregi TTC");
const okStk = (calls) => async (tenant, a) => { calls.push({ tenant, ...a }); return { checkoutRequestId: `ws_CO_W${calls.length}`, merchantRequestId: `m${calls.length}`, customerMessage: "Check your phone" }; };

/* ---------------- rules ---------------- */
test("rules: the smallest M-Pesa amount is the price minus the wallet; more is allowed; a plain top up starts at KSh 100", () => {
  assert.deepStrictEqual(R.quote(300, 120), { price: 300, balance: 120, fromWallet: 120, shortfall: 180, canPayFromWallet: false });
  assert.strictEqual(R.quote(300, 500).canPayFromWallet, true);
  const p = R.plan({ price: 300, balance: 120, amount: "1,000" });
  assert.deepStrictEqual([p.mode, p.amount, p.extra], ["mpesa", 1000, 820]);
  assert.strictEqual(R.plan({ price: 300, balance: 120, amount: null }).amount, 180, "nothing typed = the shortfall");
  assert.throws(() => R.plan({ price: 300, balance: 120, amount: 100 }), (e) => e.status === 400 && e.code === "AMOUNT_LOW" && e.shortfall === 180 && /KSh 180/.test(e.message));
  assert.throws(() => R.plan({ price: 300, balance: 0, amount: "abc" }), (e) => e.status === 400);
  assert.strictEqual(R.plan({ price: 300, balance: 500, useWallet: true }).mode, "wallet");
  assert.throws(() => R.plan({ price: 300, balance: 100, useWallet: true }), (e) => e.status === 409 && e.code === "WALLET_SHORT" && e.shortfall === 200);
  assert.strictEqual(R.plan({ price: null, amount: 100 }).amount, 100);
  assert.throws(() => R.plan({ price: null, amount: 99 }), /smallest top up is KSh 100/);
  assert.throws(() => R.plan({ price: null, amount: 150, minTopup: 200 }), /KSh 200/, "Finance can change the smallest top up");
  assert.throws(() => R.plan({ price: null, amount: R.MAX_PAY + 1 }), /at most/);
  assert.strictEqual(R.cleanSettings({ minTopup: 0 }).error ? true : false, true);
  assert.strictEqual(R.cleanSettings({ minTopup: 250 }).value.minTopup, 250);
  assert.deepStrictEqual(R.keys("market", "order:4"), { in: "in:market:order:4", out: "out:market:order:4", back: "back:market:order:4" });
  assert.strictEqual(SCHOOL.key, "eregi", "school wallets are per tenant (lower case)");
  assert.throws(() => R.owner("teacher", "x"), /Unknown wallet/);
});

/* ---------------- store ---------------- */
test("store: never below zero; the same idempotency key moves money once; SQL locks the row and keys are unique", async () => {
  const s = ST.memoryStore();
  assert.strictEqual((await s.move(SCHOOL, { delta: 500, kind: "topup", idem: "a" })).balance, 500);
  assert.strictEqual((await s.move(SCHOOL, { delta: 500, kind: "topup", idem: "a" })).already, true);
  const short = await s.move(SCHOOL, { delta: -600, kind: "spend", idem: "b" });
  assert.deepStrictEqual([short.ok, short.balance], [false, 500]);
  assert.strictEqual((await s.move(SCHOOL, { delta: -200, kind: "spend", idem: "c" })).balance, 300);
  assert.strictEqual((await s.wallet(SCHOOL)).owner_name, "Eregi TTC");
  const sqlText = ST.STATEMENTS.join("\n");
  for (const t of ST.TABLES) assert.ok(sqlText.includes(`CREATE TABLE ${t}`), t);
  assert.ok(/UNIQUE INDEX[^`]*dw_ledger[^`]*idem_key[^`]*WHERE idem_key IS NOT NULL/.test(sqlText), "one movement per key");
  assert.ok(/UPDLOCK, HOLDLOCK/.test(read("utils/wallet/store.js")));
  assert.ok(!/sysobjects WHERE name=/.test(sqlText) && !/dbo\./.test(sqlText));
});

/* ---------------- money flow helpers ---------------- */
test("payFromWallet / settle: give once; a failure puts the money back; M-Pesa money that does not cover the price waits in the wallet", async () => {
  const s = ST.memoryStore();
  await s.move(SCHOOL, { delta: 300, kind: "topup", idem: "seed" });
  let gave = 0;
  const r = await W.payFromWallet({ wallet: s, owner: SCHOOL, area: "market", ref: "order:1", price: 200, complete: async () => { gave += 1; return { ok: true }; } });
  assert.deepStrictEqual([r.balance, gave], [100, 1]);
  await assert.rejects(() => W.payFromWallet({ wallet: s, owner: SCHOOL, area: "market", ref: "order:2", price: 200, complete: async () => ({ ok: true }) }), (e) => e.status === 409 && e.code === "WALLET_SHORT");
  await assert.rejects(() => W.payFromWallet({ wallet: s, owner: SCHOOL, area: "market", ref: "order:3", price: 50, complete: async () => ({ ok: false, reason: "sold out" }) }), /back in your Doravo wallet/);
  assert.strictEqual((await s.wallet(SCHOOL)).balance, 100, "refunded");
  let failed = null;
  const st = await W.settle({ wallet: s, owner: SCHOOL, area: "market", ref: "order:4", price: 900, paid: 500, complete: async () => ({ ok: true }), fail: async (m) => { failed = m; } });
  assert.deepStrictEqual([st.ok, st.inWallet, st.balance], [false, true, 600]);
  assert.ok(/in the Doravo wallet/.test(failed));
  const ok = await W.settle({ wallet: s, owner: SCHOOL, area: "market", ref: "order:5", price: 200, paid: 1000, complete: async () => ({ ok: true }) });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual((await s.wallet(SCHOOL)).balance, 1400);
  await W.settle({ wallet: s, owner: SCHOOL, area: "market", ref: "order:5", price: 200, paid: 1000, complete: async () => ({ ok: true, already: true }) });
  assert.strictEqual((await s.wallet(SCHOOL)).balance, 1400, "a repeat changes nothing");
});

/* ---------------- plain top up ---------------- */
test("top up: KSh 100 or more, prompt on Doravo's paybill with DW ref; callback adds once; Safaricom status adds; no answer in 10 min fails", async () => {
  const s = ST.memoryStore();
  const calls = [];
  const deps = { stkPush: okStk(calls), callbackUrl: "https://api.doravo.test/api/wallet-hooks/stk/x" };
  await assert.rejects(() => W.startTopup(s, SCHOOL, { amount: 50, phone: "0712345678" }, deps), /KSh 100/);
  await assert.rejects(() => W.startTopup(s, SCHOOL, { amount: 500, phone: "123" }, deps), /M-Pesa number/);
  await assert.rejects(() => W.startTopup(s, SCHOOL, { amount: 500, phone: "0712345678" }, { ...deps, callbackUrl: "" }), (e) => e.status === 503);
  const t = await W.startTopup(s, SCHOOL, { amount: 500, phone: "0712345678", by: "office" }, deps);
  assert.deepStrictEqual([calls[0].tenant, calls[0].amount, calls[0].accountRef, calls[0].phone], ["market", 500, `DW${t.topupId}`, "254712345678"]);
  const cb = { checkoutRequestId: "ws_CO_W1", state: "success", receipt: "SKL4ABCD12", amount: 500 };
  assert.strictEqual((await W.handleTopupCallback(s, cb)).balance, 500);
  assert.strictEqual((await W.handleTopupCallback(s, cb)).already, true);
  assert.strictEqual((await s.wallet(SCHOOL)).balance, 500);
  // a lost callback: the status answer adds the money
  const t2 = await W.startTopup(s, SCHOOL, { amount: 200, phone: "0712345678" }, deps);
  const v = await W.topupStatus(s, SCHOOL, t2.topupId, { stkQuery: async () => ({ state: "success" }) }, new Date(Date.now() + 20000));
  assert.deepStrictEqual([v.status, v.balance], ["paid", 700]);
  await assert.rejects(() => W.topupStatus(s, R.owner("school", "other"), t2.topupId), /not found/, "another school cannot read it");
  // cancelled
  const t3 = await W.startTopup(s, SCHOOL, { amount: 200, phone: "0712345678" }, deps);
  await W.handleTopupCallback(s, { checkoutRequestId: `ws_CO_W${calls.length}`, state: "cancelled", resultDesc: "You cancelled" });
  assert.strictEqual((await s.topup(t3.topupId)).status, "cancelled");
  // nothing heard for 10 minutes
  const t4 = await W.startTopup(s, SCHOOL, { amount: 200, phone: "0712345678" }, deps);
  assert.strictEqual((await W.topupStatus(s, SCHOOL, t4.topupId, {}, new Date(Date.now() + 11 * 60000))).status, "failed");
  // the summary card
  const sum = await W.summary(s, SCHOOL);
  assert.strictEqual(sum.balance, 700); assert.strictEqual(sum.minTopup, 100);
  assert.ok(sum.ledger.length >= 2 && /does not expire/.test(sum.refundNote));
});

/* ---------------- Doravo Finance ---------------- */
test("Finance desk: list and totals; refund only by hand with the M-Pesa code (never below zero, a code used once); add money; confirm a top up; change the smallest top up", async () => {
  const s = ST.memoryStore();
  await s.move(SCHOOL, { delta: 1000, kind: "topup", idem: "seed" });
  await s.move(R.owner("docs", 5, "Jane (0712345678)"), { delta: 300, kind: "topup", idem: "seed2" });
  const list = await W.deskList(s, {});
  assert.strictEqual(list.wallets.length, 2);
  assert.strictEqual((await W.deskList(s, { type: "docs" })).wallets.length, 1);
  const id = list.wallets.find((w) => w.type === "school").id;
  await assert.rejects(() => W.deskAdjust(s, id, { direction: "out", amount: 400, receipt: "bad", reason: "Refund asked" }, "fin"), /M-Pesa code/);
  await assert.rejects(() => W.deskAdjust(s, id, { direction: "out", amount: 400, receipt: "SKL4ABCD12", reason: "" }, "fin"), /reason/);
  await assert.rejects(() => W.deskAdjust(s, id, { direction: "out", amount: 5000, receipt: "SKL4ABCD12", reason: "Refund asked" }, "fin"), /only KSh 1,000/);
  const after = await W.deskAdjust(s, id, { direction: "out", amount: 400, receipt: "skl4abcd12", reason: "Refund asked by the school" }, "fin");
  assert.strictEqual(after.wallet.balance, 600);
  assert.deepStrictEqual([after.ledger[0].kind, after.ledger[0].amount, after.ledger[0].receipt, after.ledger[0].area], ["withdraw", -400, "SKL4ABCD12", "finance"]);
  await assert.rejects(() => W.deskAdjust(s, id, { direction: "out", amount: 100, receipt: "SKL4ABCD12", reason: "Refund again" }, "fin"), /already used/);
  assert.strictEqual((await W.deskAdjust(s, id, { direction: "in", amount: 250, receipt: "SKL4ABCD13", reason: "Paid at the office" }, "fin")).wallet.balance, 850);
  // a top up whose callback never came: Finance types the code
  const calls = [];
  const t = await W.startTopup(s, SCHOOL, { amount: 300, phone: "0712345678" }, { stkPush: okStk(calls), callbackUrl: "https://x/cb" });
  assert.strictEqual((await W.deskConfirmTopup(s, t.topupId, "SKL4ABCD14", "fin")).wallet.balance, 1150);
  assert.strictEqual((await W.deskConfirmTopup(s, t.topupId, "SKL4ABCD14", "fin")).wallet.balance, 1150, "twice changes nothing");
  await assert.rejects(() => W.deskSaveSettings(s, { minTopup: 0 }, "fin"), (e) => e.status === 400);
  await W.deskSaveSettings(s, { minTopup: 200 }, "fin");
  await assert.rejects(() => W.startTopup(s, SCHOOL, { amount: 150, phone: "0712345678" }, { stkPush: okStk(calls), callbackUrl: "https://x/cb" }), /KSh 200/);
});

/* ---------------- HTTP ---------------- */
async function serve(app) {
  const srv = await new Promise((ok) => { const s = app.listen(0, "127.0.0.1", () => ok(s)); });
  return { base: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((ok) => srv.close(ok)) };
}
test("HTTP: payer wallet endpoints (balance, top up, poll); office-only top up; a missing store says unavailable; the public hook checks its token", async () => {
  const s = ST.memoryStore();
  const calls = [];
  const mpesa = { stkPush: okStk(calls), stkQuery: async () => ({ state: "pending" }), parseStkCallback: (b) => b.parsed || null };
  const app = express();
  const router = express.Router();
  const who = (req, res, next) => { const t = req.headers["x-who"]; if (!t) return res.status(401).json({}); req.user = { tenant: t, role: req.headers["x-role"] || "admin", username: "office" }; next(); };
  H.mountWallet(router, { path: "/shop/wallet", mw: [who], store: s, mpesa, callbackUrl: () => "https://api.doravo.test/api/wallet-hooks/stk/x",
    ownerOf: async (req) => R.owner("school", req.user.tenant), canTopup: (req) => req.user.role === "admin" });
  H.mountWallet(router, { path: "/none/wallet", mw: [who], getStore: async () => null, ownerOf: async (req) => R.owner("school", req.user.tenant) });
  app.use("/api", router);
  app.use("/api/wallet-hooks", H.createWalletHooksRouter({ store: s, mpesa }));
  const { base, close } = await serve(app);
  try {
    const J = (m, p, body, h = { "x-who": "eregi" }) => fetch(`${base}${p}`, { method: m, headers: { "Content-Type": "application/json", ...h }, body: body ? JSON.stringify(body) : undefined });
    assert.strictEqual((await J("GET", "/api/shop/wallet", null, {})).status, 401);
    const g = await (await J("GET", "/api/shop/wallet")).json();
    assert.deepStrictEqual([g.balance, g.minTopup, g.canTopup], [0, 100, true]);
    assert.strictEqual((await J("POST", "/api/shop/wallet/topup", { amount: 500, phone: "0712345678" }, { "x-who": "eregi", "x-role": "teacher" })).status, 403);
    const low = await J("POST", "/api/shop/wallet/topup", { amount: 20, phone: "0712345678" });
    assert.strictEqual(low.status, 400);
    const t = await (await J("POST", "/api/shop/wallet/topup", { amount: 500, phone: "0712345678" })).json();
    assert.strictEqual(t.status, "pending");
    assert.strictEqual((await J("GET", `/api/shop/wallet/topups/${t.topupId}`, null, { "x-who": "other" })).status, 404);
    // the hook
    const parsed = { checkoutRequestId: "ws_CO_W1", state: "success", receipt: "SKL4ABCD12", amount: 500 };
    assert.strictEqual((await J("POST", "/api/wallet-hooks/stk/wrong", { parsed }, {})).status, 404);
    const ack = await (await J("POST", `/api/wallet-hooks/stk/${hookToken("market", "wallet-stk")}`, { parsed }, {})).json();
    assert.strictEqual(ack.ResultCode, 0);
    assert.strictEqual((await (await J("GET", `/api/shop/wallet/topups/${t.topupId}`)).json()).balance, 500);
    assert.strictEqual((await (await J("GET", "/api/none/wallet")).json()).unavailable, true);
    assert.strictEqual((await J("POST", "/api/none/wallet/topup", { amount: 500, phone: "0712345678" })).status, 503);
  } finally { await close(); }
});

test("HTTP: Finance desk router (list, adjust with code, settings, confirm a top up)", async () => {
  const s = ST.memoryStore();
  await s.move(SCHOOL, { delta: 800, kind: "topup", idem: "seed" });
  const app = express();
  app.use((req, res, next) => { req.user = { username: "amina", role: "finance" }; next(); });
  app.use("/api/finance/wallets", H.createWalletDeskRouter({ store: s }));
  const { base, close } = await serve(app);
  try {
    const J = (m, p, body) => fetch(`${base}/api/finance/wallets${p}`, { method: m, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const l = await (await J("GET", "/")).json();
    assert.strictEqual(l.wallets[0].balance, 800);
    const id = l.wallets[0].id;
    assert.strictEqual((await J("POST", `/${id}/adjust`, { direction: "out", amount: 100, receipt: "x", reason: "Refund" })).status, 400);
    const a = await (await J("POST", `/${id}/adjust`, { direction: "out", amount: 100, receipt: "SKL4ABCD12", reason: "Refund asked" })).json();
    assert.strictEqual(a.wallet.balance, 700);
    assert.ok(/amina/.test(a.ledger[0].actor), "who did it is kept");
    assert.strictEqual((await (await J("PUT", "/settings", { minTopup: 300 })).json()).settings.minTopup, 300);
    assert.strictEqual((await J("GET", "/999")).status, 404);
  } finally { await close(); }
});

/* ---------------- wiring ---------------- */
test("wiring: hook before the body parser; desk inside Finance; a wallet in every area; sign-up and demo payment untouched", () => {
  const server = read("server.js");
  const hook = server.indexOf('app.use("/api/wallet-hooks"');
  assert.ok(hook > 0, "wallet hook mounted");
  assert.ok(hook < server.indexOf("const defaultJson = express.json("), "before the body parser");
  assert.ok(/router\.use\("\/wallets", require\("\.\/wallet\.hooks"\)\.createWalletDeskRouter\(\)\)/.test(read("routes/finance.js")), "Finance desk under /api/finance (Finance only)");
  assert.ok(/path: "\/shop\/wallet"/.test(read("routes/market.js")), "Marketplace: the school's wallet");
  assert.ok(/path: "\/wallet"/.test(read("routes/billing.js")) && /owner\("school", tenantOf\(req\)\)/.test(read("routes/billing.js")), "Subscription & payments: the same school wallet");
  assert.ok(/path: "\/app\/wallet"/.test(read("routes/docShop.js")) && /owner\("docs", req\.customer\.id/.test(read("routes/docShop.js")), "Teacher Docs: one per teacher account");
  assert.ok(/path: "\/my\/wallet"/.test(read("routes/live.js")) && /owner\("live", keyOf\(req\.who\)/.test(read("routes/live.js")), "Live Classes: one per buyer");
  for (const f of ["routes/marketHooks.js", "routes/docShopHooks.js", "routes/liveHooks.js"]) assert.ok(/walletStore\(/.test(read(f)), `${f}: callback money goes through the wallet`);
  assert.ok(/completeVia\(tenant, pool, pay, \{ receipt: parsed\.receipt/.test(read("utils/billing/service.js")), "billing callback through the wallet");
  for (const f of ["routes/signup.js", "routes/demo.js", "routes/demoSignup.js"]) { if (fs.existsSync(path.join(__dirname, "..", f))) assert.ok(!/wallet\/service|mountWallet/.test(read(f)), `${f} unchanged (no account yet)`); }
  for (const [f, t] of [["utils/market/schema.js", "mkt_orders"], ["utils/live/schema.js", "live_orders"], ["utils/docShop/store.js", "ds_orders"]]) assert.ok(read(f).includes(`'${t}'`) && /pay_amount DECIMAL\(10,2\) NULL/.test(read(f)), `${t}.pay_amount`);
});
