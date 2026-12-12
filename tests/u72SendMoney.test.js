/* update 72 — refunds and creator payouts are SENT with M-Pesa (they used to be only marked in the system).
   Finance presses "Send by M-Pesa" and types the Finance password; Doravo's paybill sends B2C (phone),
   B2B Buy Goods (till) or B2B Pay Bill (paybill + account); the M-Pesa code is recorded when Safaricom answers.
   Refunds can go into the payer's Doravo wallet instead. Covers the Daraja requests and answers, the rules,
   the one-payment-per-thing safety, the adapters of every area, the Finance endpoints and the public hook. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u72SendMoney.test.js");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const R = require("../utils/sendMoney/rules");
const ST = require("../utils/sendMoney/store");
const SM = require("../utils/sendMoney/service");
const SA = require("../utils/sendMoney/areas");
const D = require("../utils/sendMoney/daraja");
const WST = require("../utils/wallet/store");
const WR = require("../utils/wallet/rules");
const { hookToken } = require("../services/studentFees/util");
const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");

/* a pretend Daraja: records the calls, answers "accepted" */
function fakeDaraja({ ready = true, fail = null } = {}) {
  const calls = [];
  return {
    calls,
    readiness: () => (ready ? { ready: true, env: "sandbox", shortcode: "60…99", missing: [] } : { ready: false, env: "sandbox", shortcode: "", missing: ["MPESA_INITIATOR_NAME", "MPESA_SECURITY_CREDENTIAL"] }),
    sendB2C: async (t, a) => { calls.push({ call: "b2c", t, ...a }); if (fail) throw Object.assign(new Error(fail), { status: 400 }); return { conversationId: `AG_C${calls.length}`, originatorId: a.originatorId }; },
    sendB2B: async (t, a) => { calls.push({ call: "b2b", t, ...a }); if (fail) throw Object.assign(new Error(fail), { status: 400 }); return { conversationId: `AG_B${calls.length}`, originatorId: `ORIG-B${calls.length}` }; },
    queryStatus: async (t, a) => { calls.push({ call: "query", t, ...a }); return { conversationId: `AG_Q${calls.length}`, originatorId: `ORIG-Q${calls.length}` }; },
    parseResult: D.parseResult,
  };
}
const depsWith = (daraja) => ({ daraja, resultUrl: () => "https://api.doravo.test/api/wallet-hooks/out/t/result", timeoutUrl: () => "https://api.doravo.test/api/wallet-hooks/out/t/timeout" });
const resultBody = (conv, { code = 0, receipt = "TKA1B2C3D4", name = "254712345678 - JANE ACHIENG", desc = "The service request is processed successfully." } = {}) => ({
  Result: { ResultType: 0, ResultCode: code, ResultDesc: desc, OriginatorConversationID: "x", ConversationID: conv, TransactionID: code === 0 ? receipt : "",
    ResultParameters: { ResultParameter: code === 0 ? [{ Key: "TransactionAmount", Value: 500 }, { Key: "TransactionReceipt", Value: receipt }, { Key: "ReceiverPartyPublicName", Value: name }] : [] } },
});
/* a pretend area: records what happened */
function fakeArea(over = {}) {
  const log = [];
  return {
    log,
    async quote(ref) { if (ref === "404") throw R.err(404, "Payout not found."); return { amount: 500, who: "Jane Achieng", phone: "0712345678", title: `payout ${ref}`, canWallet: false, needsReason: false, ...over.q }; },
    async paid(ref, x) { log.push(["paid", ref, x.receipt]); },
    async failed(ref) { log.push(["failed", ref]); },
    ...over.fns,
  };
}

/* ---------------- rules ---------------- */
test("rules: phone / till / paybill destinations, amounts M-Pesa accepts, plain words for result codes", () => {
  assert.strictEqual(R.phone254("0712 345 678"), "254712345678");
  assert.strictEqual(R.phone254("+254112345678"), "254112345678");
  assert.strictEqual(R.phone254("712345678"), "254712345678");
  assert.strictEqual(R.phone254("0812345678"), null);
  assert.deepStrictEqual(R.cleanDest({ destType: "phone", phone: "0712345678" }), { type: "phone", number: "254712345678", account: "", label: "0712345678" });
  assert.deepStrictEqual(R.cleanDest({ destType: "till", till: "52 1234" }), { type: "till", number: "521234", account: "", label: "Till 521234" });
  assert.strictEqual(R.cleanDest({ destType: "paybill", paybill: "247247", account: "0712345678" }).label, "Paybill 247247, account 0712345678");
  assert.throws(() => R.cleanDest({ destType: "phone", phone: "12" }), (e) => e.status === 400 && /phone number/.test(e.message));
  assert.throws(() => R.cleanDest({ destType: "till", till: "12" }), /till number/);
  assert.throws(() => R.cleanDest({ destType: "paybill", paybill: "247247" }), /account number/);
  assert.throws(() => R.cleanDest({ destType: "paybill", paybill: "247247", account: "THIS-IS-TOO-LONG-1" }), /account number/);
  assert.strictEqual(R.cleanAmount("1,500"), 1500);
  assert.throws(() => R.cleanAmount(5), /at least KSh 10/);
  assert.throws(() => R.cleanAmount(300000), /at most KSh 250,000/);
  assert.match(R.resultText(1), /does not have enough money/);
  assert.match(R.resultText(2001), /initiator name or security credential is wrong/);
  assert.strictEqual(R.resultText(999, "Something odd"), "Something odd");
  assert.ok(R.originatorId(7).startsWith("DRV-OUT-7-") && R.originatorId(7).length <= 40);
  assert.deepStrictEqual(Object.keys(R.AREAS).sort(), ["demo_refund", "docs_refund", "live_payout", "live_refund", "market_payout", "market_refund", "wallet_out"]);
});

/* ---------------- Daraja ---------------- */
test("daraja: security credential is the password encrypted with Safaricom's key; readiness names what is missing (never values)", () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  void privateKey;
  const enc = D.securityCredential("Initiator#2026", publicKey);
  assert.strictEqual(Buffer.from(enc, "base64").length, 256, "RSA-2048 encrypted, base64");
  assert.notStrictEqual(enc, D.securityCredential("Initiator#2026", publicKey), "random padding (PKCS#1 v1.5, as Safaricom asks)");
  const none = D.readiness("market", {});
  assert.strictEqual(none.ready, false);
  assert.deepStrictEqual(none.missing, ["MPESA_CONSUMER_KEY", "MPESA_CONSUMER_SECRET", "MPESA_SHORTCODE", "MPESA_INITIATOR_NAME", "MPESA_SECURITY_CREDENTIAL"]);
  const base = { MPESA_CONSUMER_KEY: "k", MPESA_CONSUMER_SECRET: "s", MPESA_SHORTCODE: "600999", MPESA_INITIATOR_NAME: "doravoapi" };
  assert.strictEqual(D.readiness("market", { ...base, MPESA_SECURITY_CREDENTIAL: "abc==" }).ready, true);
  assert.strictEqual(D.readiness("market", { ...base, MPESA_INITIATOR_PASSWORD: "pw", MPESA_CERT_PEM: publicKey }).ready, true, "password + certificate also works");
  assert.deepStrictEqual(D.readiness("market", { ...base, MPESA_INITIATOR_PASSWORD: "pw" }).missing, ["MPESA_CERT_PEM"]);
  assert.match(D.readiness("market", { ...base, MPESA_INITIATOR_PASSWORD: "pw", MPESA_CERT_PEM: "not a cert" }).missing.join(), /not a valid certificate/);
  const r = D.readiness("market", { ...base, MPESA_SECURITY_CREDENTIAL: "abc==" });
  assert.ok(!JSON.stringify(r).includes("600999") && !JSON.stringify(r).includes("abc=="), "no secrets or full shortcode in the answer");
  assert.strictEqual(D.cfg("market", { ...base, MPESA_B2C_SHORTCODE: "3000" }).shortcode, "3000");
  assert.strictEqual(D.cfg("market", { ...base, MPESA_ENV: "production" }).base, "https://api.safaricom.co.ke");
});

test("daraja: B2C (v3, BusinessPayment), Buy Goods and Pay Bill request bodies; status query; answers parsed", async () => {
  const realFetch = global.fetch;
  const sent = [];
  const env = { MPESA_ENV: "sandbox", MPESA_CONSUMER_KEY: "k72", MPESA_CONSUMER_SECRET: "s72", MPESA_SHORTCODE: "600999", MPESA_INITIATOR_NAME: "doravoapi", MPESA_SECURITY_CREDENTIAL: "CRED==" };
  // other test files run at the same time: only Safaricom's URLs are faked
  global.fetch = async (url, o = {}) => {
    if (!String(url).includes("safaricom.co.ke")) return realFetch(url, o);
    sent.push({ url, body: o.body ? JSON.parse(o.body) : null });
    const body = url.includes("oauth") ? { access_token: "tok", expires_in: "3599" } : { ConversationID: "AG_1", OriginatorConversationID: "O_1", ResponseCode: "0", ResponseDescription: "Accept the service request successfully." };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    const urls = { resultUrl: "https://a/r", timeoutUrl: "https://a/t", env };
    const a = await D.sendB2C("market", { originatorId: "DRV-OUT-1-X", phone: "254712345678", amount: 499.6, remarks: "Marketplace refund", ...urls });
    assert.deepStrictEqual(a, { conversationId: "AG_1", originatorId: "O_1", message: "Accept the service request successfully." });
    const b2c = sent.find((x) => x.url.includes("/b2c/"));
    assert.ok(b2c.url.endsWith("/mpesa/b2c/v3/paymentrequest"));
    assert.deepStrictEqual([b2c.body.CommandID, b2c.body.Amount, b2c.body.PartyA, b2c.body.PartyB, b2c.body.InitiatorName, b2c.body.SecurityCredential, b2c.body.OriginatorConversationID, b2c.body.ResultURL],
      ["BusinessPayment", 500, "600999", "254712345678", "doravoapi", "CRED==", "DRV-OUT-1-X", "https://a/r"]);
    await D.sendB2B("market", { kind: "till", partyB: "521234", amount: 300, account: "DRV5", ...urls });
    await D.sendB2B("market", { kind: "paybill", partyB: "247247", account: "0712345678", amount: 300, ...urls });
    const [till, pb] = sent.filter((x) => x.url.includes("/b2b/"));
    assert.deepStrictEqual([till.body.CommandID, till.body.SenderIdentifierType, till.body.RecieverIdentifierType, till.body.PartyB, till.body.Amount, till.body.Initiator], ["BusinessBuyGoods", "4", "4", "521234", "300", "doravoapi"]);
    assert.deepStrictEqual([pb.body.CommandID, pb.body.AccountReference], ["BusinessPayBill", "0712345678"]);
    await D.queryStatus("market", { originatorId: "DRV-OUT-1-X", ...urls });
    const q = sent.find((x) => x.url.includes("transactionstatus"));
    assert.deepStrictEqual([q.body.CommandID, q.body.OriginalConversationID, q.body.IdentifierType], ["TransactionStatusQuery", "DRV-OUT-1-X", "4"]);
    // refused by Daraja
    global.fetch = async (url, o) => (!String(url).includes("safaricom.co.ke") ? realFetch(url, o) : { ok: true, status: 200, text: async () => JSON.stringify(url.includes("oauth") ? { access_token: "tok2", expires_in: "3599" } : { ResponseCode: "1", ResponseDescription: "Invalid Access" }) });
    await assert.rejects(() => D.sendB2C("market", { originatorId: "x", phone: "254712345678", amount: 50, ...urls }), /Invalid Access/);
  } finally { global.fetch = realFetch; }
  // answers
  const ok = D.parseResult(resultBody("AG_1"));
  assert.deepStrictEqual([ok.ok, ok.receipt, ok.receiverName, ok.amount, ok.conversationId], [true, "TKA1B2C3D4", "254712345678 - JANE ACHIENG", 500, "AG_1"]);
  const bad = D.parseResult(resultBody("AG_2", { code: 2001, desc: "The initiator information is invalid." }));
  assert.deepStrictEqual([bad.ok, bad.code, bad.receipt], [false, "2001", ""]);
  const st = D.parseResult({ Result: { ResultCode: 0, ResultDesc: "ok", ConversationID: "AG_Q", OriginatorConversationID: "OQ", ResultParameters: { ResultParameter: [{ Key: "ReceiptNo", Value: "TKA9Z8Y7X6" }, { Key: "TransactionStatus", Value: "Completed" }] } } });
  assert.deepStrictEqual([st.isStatusAnswer, st.statusText, st.receipt], [true, "Completed", "TKA9Z8Y7X6"]);
  assert.strictEqual(D.parseResult({}), null);
});

/* ---------------- the money flow ---------------- */
test("send: B2C to a phone → waiting → Safaricom's answer records the M-Pesa code once; the same thing is never sent twice", async () => {
    const store = Object.assign(ST.memoryStore(), { areas: new Map() });
  const area = fakeArea();
  SM.registerArea("market_payout", area, store.areas);
  const dj = fakeDaraja();
  const deps = depsWith(dj);
  const q = await SM.quote(store, { area: "market_payout", ref: "5" });
  assert.deepStrictEqual([q.amount, q.phone, q.who, q.existing], [500, "0712345678", "Jane Achieng", null]);
  const out = await SM.send(store, deps, { area: "market_payout", ref: "5", body: { destType: "phone", phone: "0712345678" }, by: "Finance" });
  assert.strictEqual(out.sendout.status, "waiting");
  assert.deepStrictEqual([dj.calls[0].call, dj.calls[0].phone, dj.calls[0].amount, dj.calls[0].t], ["b2c", "254712345678", 500, "market"]);
  assert.match(out.message, /KSh 500 to 0712345678/);
  await assert.rejects(() => SM.send(store, deps, { area: "market_payout", ref: "5", body: { destType: "phone", phone: "0712345678" }, by: "Finance" }), (e) => e.status === 409 && /already on its way/.test(e.message));
  assert.strictEqual(dj.calls.length, 1, "no second prompt");
  await assert.rejects(() => SM.assertNotSending(store, "market_payout", "5"), /being sent with M-Pesa/);
  // the answer
  const r = await SM.handleResult(store, deps, resultBody("AG_C1"));
  assert.deepStrictEqual(r, { ok: true, status: "paid" });
  const row = await SM.one(store, out.sendout.id);
  assert.deepStrictEqual([row.status, row.receipt, row.receiverName, row.open], ["paid", "TKA1B2C3D4", "254712345678 - JANE ACHIENG", false]);
  assert.deepStrictEqual(area.log, [["paid", "5", "TKA1B2C3D4"]], "the payout is marked paid with the code");
  assert.strictEqual((await SM.handleResult(store, deps, resultBody("AG_C1"))).already, true, "a repeated answer changes nothing");
  assert.strictEqual(area.log.length, 1);
  await assert.rejects(() => SM.send(store, deps, { area: "market_payout", ref: "5", body: { destType: "phone", phone: "0712345678" } }), /already sent \(M-Pesa TKA1B2C3D4\)/);
  await assert.rejects(() => SM.assertNotSending(store, "market_payout", "5"), /already sent with M-Pesa/);
  await SM.assertNotSending(store, "market_payout", "6");
  await SM.assertNotSending(null, "market_payout", "5");
});

test("send: failed answer frees it to send again; till and paybill use B2B; not set up = nothing recorded; M-Pesa refusing = failed", async () => {
    const store = Object.assign(ST.memoryStore(), { areas: new Map() });
  const area = fakeArea();
  SM.registerArea("live_payout", area, store.areas);
  const dj = fakeDaraja();
  const deps = depsWith(dj);
  const a = await SM.send(store, deps, { area: "live_payout", ref: "9", body: { destType: "till", till: "521234" }, by: "Finance" });
  assert.deepStrictEqual([dj.calls[0].call, dj.calls[0].kind, dj.calls[0].partyB, dj.calls[0].account], ["b2b", "till", "521234", `DRV${a.sendout.id}`]);
  await SM.handleResult(store, deps, resultBody("AG_B1", { code: 1, desc: "The balance is insufficient for the transaction." }));
  const failed = await SM.one(store, a.sendout.id);
  assert.deepStrictEqual([failed.status, failed.resultCode], ["failed", "1"]);
  assert.match(failed.resultText, /does not have enough money/);
  assert.deepStrictEqual(area.log, [["failed", "9"]]);
  const b = await SM.send(store, deps, { area: "live_payout", ref: "9", body: { destType: "paybill", paybill: "247247", account: "0712345678" } });
  assert.deepStrictEqual([dj.calls[1].call, dj.calls[1].kind, dj.calls[1].account], ["b2b", "paybill", "0712345678"]);
  assert.strictEqual(b.sendout.status, "waiting");
  // not set up
  SM.registerArea("market_payout", fakeArea(), store.areas);
  const off = fakeDaraja({ ready: false });
  await assert.rejects(() => SM.send(store, depsWith(off), { area: "market_payout", ref: "1", body: { phone: "0712345678" } }), (e) => e.status === 503 && /MPESA_INITIATOR_NAME/.test(e.message));
  assert.strictEqual((await store.list({ area: "market_payout" })).length, 0);
  // refused at once
  const no = fakeDaraja({ fail: "Invalid Access Token" });
  await assert.rejects(() => SM.send(store, depsWith(no), { area: "market_payout", ref: "1", body: { phone: "0712345678" } }), /did not take the payment: Invalid Access Token/);
  const [row] = await store.list({ area: "market_payout" });
  assert.deepStrictEqual([row.status, row.active_key], ["failed", null]);
  // bad input never reaches M-Pesa
  await assert.rejects(() => SM.send(store, deps, { area: "market_payout", ref: "1", body: { destType: "phone", phone: "07" } }), /phone number/);
  await assert.rejects(() => SM.send(store, deps, { area: "market_payout", ref: "404", body: { phone: "0712345678" } }), (e) => e.status === 404);
  await assert.rejects(() => SM.send(store, deps, { area: "nope", ref: "1", body: {} }), (e) => e.status === 400);
    await assert.rejects(() => SM.send(store, deps, { area: "demo_refund", ref: "1", body: {} }), (e) => e.status === 503);
});

test("no answer: timeout or 30 minutes → check with M-Pesa; the status answer records it; Finance can record the code or mark it not sent", async () => {
    const store = Object.assign(ST.memoryStore(), { areas: new Map() });
  const area = fakeArea();
  SM.registerArea("demo_refund", area, store.areas);
  const dj = fakeDaraja();
  const deps = depsWith(dj);
  const a = await SM.send(store, deps, { area: "demo_refund", ref: "3", body: { phone: "0712345678" }, by: "Finance" });
  await SM.handleTimeout(store, deps, { Result: { ResultCode: "SFC_IC0003", ConversationID: "AG_C1", OriginatorConversationID: a.sendout.id } });
  assert.strictEqual((await SM.one(store, a.sendout.id)).status, "unknown");
  await assert.rejects(() => SM.send(store, deps, { area: "demo_refund", ref: "3", body: { phone: "0712345678" } }), /already on its way/, "unknown still blocks a second payment");
  const c = await SM.checkStatus(store, deps, a.sendout.id, "Finance");
  assert.strictEqual(dj.calls[1].call, "query");
  assert.strictEqual(dj.calls[1].originatorId, (await store.get(a.sendout.id)).originator_id);
  assert.match(c.message, /Asked M-Pesa/);
  const statusAnswer = { Result: { ResultCode: 0, ResultDesc: "ok", ConversationID: "AG_Q2", OriginatorConversationID: "ORIG-Q2",
    ResultParameters: { ResultParameter: [{ Key: "ReceiptNo", Value: "TKA5550001" }, { Key: "TransactionStatus", Value: "Completed" }] } } };
  assert.strictEqual((await SM.handleResult(store, deps, statusAnswer)).status, "paid");
  assert.deepStrictEqual(area.log, [["paid", "3", "TKA5550001"]]);
  // record by hand / mark not sent
  const b = await SM.send(store, deps, { area: "demo_refund", ref: "4", body: { phone: "0712345678" } });
  await assert.rejects(() => SM.recordByHand(store, b.sendout.id, "bad", "Finance"), /M-Pesa code/);
  await assert.rejects(() => SM.recordByHand(store, b.sendout.id, "TKA5550001", "Finance"), /already recorded/);
  assert.strictEqual((await SM.recordByHand(store, b.sendout.id, "tka5550002", "Finance")).sendout.receipt, "TKA5550002");
  await assert.rejects(() => SM.giveUp(store, b.sendout.id, "not on the statement", "Finance"), (e) => e.status === 409);
  const c2 = await SM.send(store, deps, { area: "demo_refund", ref: "5", body: { phone: "0712345678" } });
  await assert.rejects(() => SM.giveUp(store, c2.sendout.id, "no", "Finance"), /Write how you know/);
  assert.strictEqual((await SM.giveUp(store, c2.sendout.id, "Not on the paybill statement", "Finance")).sendout.status, "failed");
  // a late one
  const d = await SM.send(store, deps, { area: "demo_refund", ref: "6", body: { phone: "0712345678" } });
  store.st.rows.find((x) => x.id === d.sendout.id).created_at = new Date(Date.now() - 31 * 60000);
  assert.strictEqual((await SM.list(store, { area: "demo_refund", refs: "6" }))[0].status, "unknown");
});

/* ---------------- adapters ---------------- */
test("wallet money sent back: taken out when sending, back in the wallet if M-Pesa fails, the code lands on the movement", async () => {
    const wallet = WST.memoryStore();
  const owner = WR.owner("docs", 5, "Jane Achieng (0712345678)");
  await wallet.move(owner, { delta: 1000, kind: "topup", idem: "t1" });
  const w = await wallet.wallet(owner);
  const store = Object.assign(ST.memoryStore(), { areas: new Map() });
  SA.registerAll(SA.walletAreas({ getStore: async () => wallet }), store.areas);
  const dj = fakeDaraja();
  const deps = depsWith(dj);
  const q = await SM.quote(store, { area: "wallet_out", ref: w.id });
  assert.deepStrictEqual([q.amount, q.max, q.variableAmount, q.phone, q.needsReason], [1000, 1000, true, "0712345678", true]);
  await assert.rejects(() => SM.send(store, deps, { area: "wallet_out", ref: w.id, body: { phone: "0712345678", amount: 400 } }), /reason/);
  await assert.rejects(() => SM.send(store, deps, { area: "wallet_out", ref: w.id, body: { phone: "0712345678", amount: 1500, reason: "Teacher asked" } }), /only KSh 1,000/);
  const a = await SM.send(store, deps, { area: "wallet_out", ref: w.id, body: { phone: "0712345678", amount: 400, reason: "Teacher asked for it back" }, by: "Finance" });
  assert.strictEqual((await wallet.wallet(owner)).balance, 600, "out of the wallet at once, so it cannot be spent meanwhile");
  await assert.rejects(() => SM.send(store, deps, { area: "wallet_out", ref: w.id, body: { phone: "0712345678", amount: 100, reason: "Teacher asked again" } }), /already on its way/, "one at a time");
  await SM.handleResult(store, deps, resultBody("AG_C1", { code: 2040, desc: "Receiver is not a registered customer" }));
  assert.strictEqual((await wallet.wallet(owner)).balance, 1000, "M-Pesa failed: money back in the wallet");
  await SM.handleResult(store, deps, resultBody("AG_C1", { code: 2040 }));
  assert.strictEqual((await wallet.wallet(owner)).balance, 1000, "not twice");
  const b = await SM.send(store, deps, { area: "wallet_out", ref: w.id, body: { phone: "0712345678", amount: 300, reason: "Teacher asked for it back" }, by: "Finance" });
  await SM.handleResult(store, deps, resultBody("AG_C2", { receipt: "TKA7770001" }));
  assert.strictEqual((await wallet.wallet(owner)).balance, 700);
  const out = (await wallet.ledger(w.id)).find((l) => l.idem_key === `sendout:${b.sendout.id}:out`);
  assert.deepStrictEqual([out.kind, out.amount, out.receipt], ["withdraw", -300, "TKA7770001"]);
  const c = await SM.send(store, deps, { area: "wallet_out", ref: w.id, body: { phone: "0712345678", amount: 100, reason: "Second part" } });
  assert.strictEqual(c.sendout.status, "waiting", "after one is sent, the next can go");
});

/* a pretend SQL pool for the marketplace / live adapters */
function fakePool(rows) {
  return { request() { const self = { input() { return self; }, async query(text) { for (const [re, rs] of rows) if (re.test(text)) return { recordset: typeof rs === "function" ? rs() : rs }; return { recordset: [] }; } }; return self; } };
}
test("marketplace and live refunds: refund + money in one step, to M-Pesa or into the wallet (once); payouts marked paid with the code", async () => {
    const MR = require("../utils/market/rules");
  const orders = { 7: { id: 7, status: "paid", amount: 350, tenant: "eregi", school_name: "Eregi TTC", phone: "254712345678", paid_at: new Date(), item_id: 1 },
    8: { id: 8, status: "refunded", amount: 200, tenant: "eregi", school_name: "Eregi TTC", phone: "" }, 9: { id: 9, status: "pending", amount: 200, tenant: "eregi" } };
  const log = [];
  const S = {
    orderById: async (pool, id) => (orders[id] ? { ...orders[id] } : null),
    refundOrder: async (pool, id, reason) => { log.push(["refund", id, reason]); orders[id].status = "refunded"; },
    markPayoutPaid: async (pool, id, rc, by) => log.push(["payout", id, rc, by]),
    audit: async (pool, by, action, kind, id, d) => log.push(["audit", action, id, d]),
  };
  const pool = fakePool([[/FROM mkt_earnings/, []], [/FROM mkt_payouts/, [{ id: 3, status: "pending", amount: 1200, phone: "0722000111", month: "2026-10", full_name: "Peter Ouma", contributor_id: 4 }]]]);
  const wallet = WST.memoryStore();
  const store = Object.assign(ST.memoryStore(), { areas: new Map() });
  SA.registerAll(SA.marketAreas({ getPool: async () => pool, S, MR, walletOf: async () => wallet }), store.areas);
  const dj = fakeDaraja();
  const deps = depsWith(dj);
  const q = await SM.quote(store, { area: "market_refund", ref: 7 });
  assert.deepStrictEqual([q.amount, q.phone, q.canWallet, q.needsReason], [350, "0712345678", true, true]);
  await assert.rejects(() => SM.send(store, deps, { area: "market_refund", ref: 7, body: { phone: "0712345678" } }), /reason/);
  await SM.send(store, deps, { area: "market_refund", ref: 7, body: { phone: "0712345678", reason: "Wrong paper bought" }, by: "Finance" });
  assert.deepStrictEqual(log[0], ["refund", 7, "Wrong paper bought"], "the order is refunded before the money goes");
  await SM.handleResult(store, deps, resultBody("AG_C1", { receipt: "TKA0000007" }));
  assert.deepStrictEqual(log[1], ["audit", "order.refund_sent", 7, "TKA0000007"]);
  // already refunded order (by the old button): only the money is left; into the school's wallet
  const q8 = await SM.quote(store, { area: "market_refund", ref: 8 });
  assert.deepStrictEqual([q8.needsReason, /not already sent by hand/.test(q8.note)], [false, true]);
  const w = await SM.send(store, deps, { area: "market_refund", ref: 8, body: { to: "wallet" }, by: "Finance" });
  assert.deepStrictEqual([w.to, w.amount], ["wallet", 200]);
  assert.match(w.message, /Eregi TTC's Doravo wallet/);
  assert.strictEqual((await wallet.wallet(WR.owner("school", "eregi"))).balance, 200);
  await assert.rejects(() => SM.quote(store, { area: "market_refund", ref: 8 }), /already in the school's Doravo wallet/);
  await assert.rejects(() => SM.quote(store, { area: "market_refund", ref: 9 }), /Only a paid/);
  await assert.rejects(() => SM.send(store, deps, { area: "market_refund", ref: 7, body: { to: "wallet" } }), /already sent/, "M-Pesa sent it: not into the wallet as well");
  // payout
  const qp = await SM.quote(store, { area: "market_payout", ref: 3 });
  assert.deepStrictEqual([qp.amount, qp.who, qp.phone, qp.canWallet], [1200, "Peter Ouma", "0722000111", false]);
  await assert.rejects(() => SM.send(store, deps, { area: "market_payout", ref: 3, body: { to: "wallet" } }), /cannot go into a Doravo wallet/);
  await SM.send(store, deps, { area: "market_payout", ref: 3, body: { phone: "0722000111" }, by: "Finance" });
  await SM.handleResult(store, deps, resultBody("AG_C2", { receipt: "TKA0000003" }));
  assert.deepStrictEqual(log.find((x) => x[0] === "payout"), ["payout", 3, "TKA0000003", "Finance"]);
  // live: the teacher already in a payout → no refund
  const liveOrders = { 4: { id: 4, status: "paid", amount: 150, member_key: "L:9", member_name: "Amina W", phone: "254700111222" } };
  const LS = { orderById: async (p, id) => liveOrders[id] || null, refundOrder: async (p, id) => { liveOrders[id].status = "refunded"; }, markPayoutPaid: async () => {}, audit: async () => {} };
  SA.registerAll(SA.liveAreas({ getPool: async () => fakePool([[/FROM live_earnings/, [{ id: 1, status: "held", payout_id: 12 }]]]), S: LS, walletOf: async () => wallet }), store.areas);
  await assert.rejects(() => SM.quote(store, { area: "live_refund", ref: 4 }), /already been paid \(or is in a payout\)/);
  SA.registerAll(SA.liveAreas({ getPool: async () => fakePool([[/FROM live_earnings/, []]]), S: LS, walletOf: async () => wallet }), store.areas);
  await SM.send(store, deps, { area: "live_refund", ref: 4, body: { to: "wallet", reason: "Class was cancelled" }, by: "Finance" });
  assert.strictEqual((await wallet.wallet(WR.owner("live", "L:9"))).balance, 150);
  assert.strictEqual(liveOrders[4].status, "refunded");
});

test("Teacher Docs refunds and demo refunds: right amount and number; demo refund recorded as paid with the code", async () => {
    const docStore = { getOrder: async (id) => (id === 2 ? { id: 2, status: "paid", amount: 50, customer_id: 5, phone: "254711000222" } : null), customerById: async () => ({ id: 5, name: "Jane", phone: "254711000222" }), audit: async () => {} };
  const DS = { refundOrder: async () => ({ ok: true }) };
  const wallet = WST.memoryStore();
  const store = Object.assign(ST.memoryStore(), { areas: new Map() });
  SA.registerAll(SA.docsAreas({ getStore: async () => docStore, S: DS, walletOf: async () => wallet }), store.areas);
  const deps = depsWith(fakeDaraja());
  const q = await SM.quote(store, { area: "docs_refund", ref: 2 });
  assert.deepStrictEqual([q.amount, q.phone, q.who], [50, "0711000222", "Jane (0711000222)"]);
  await SM.send(store, deps, { area: "docs_refund", ref: 2, body: { to: "wallet", reason: "Downloaded twice by mistake" } });
  assert.strictEqual((await wallet.wallet(WR.owner("docs", 5))).balance, 50);
  const signups = { 11: { id: 11, refund_status: "due", refund_amount: 2500, phone: "254733000444", school_name: "Hill Academy", contact_name: "Mary" } };
  const marked = [];
  SA.registerAll(SA.demoAreas({ getStore: async () => ({ getSignup: async (id) => signups[id] || null }), S: { markRefundPaid: async (st, id, o) => marked.push([id, o.receipt]) }, ctx: {} }), store.areas);
  const qd = await SM.quote(store, { area: "demo_refund", ref: 11 });
  assert.deepStrictEqual([qd.amount, qd.phone, qd.canWallet], [2500, "0733000444", false]);
  await SM.send(store, deps, { area: "demo_refund", ref: 11, body: { phone: "0733000444" } });
  await SM.handleResult(store, deps, resultBody("AG_C1", { receipt: "TKA0000011" }));
  assert.deepStrictEqual(marked, [[11, "TKA0000011"]]);
  signups[11].refund_status = "paid";
  await assert.rejects(() => SM.quote(store, { area: "demo_refund", ref: 11 }), /recorded already/);
});

/* ---------------- HTTP ---------------- */
async function serve(app) {
  const srv = await new Promise((ok) => { const s = app.listen(0, "127.0.0.1", () => ok(s)); });
  return { base: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((ok) => srv.close(ok)) };
}
test("HTTP: Finance must type the password to send; status, quote, list, check; the public hook checks its token and records the code", async () => {
    const store = Object.assign(ST.memoryStore(), { areas: new Map() });
  const area = fakeArea();
  SM.registerArea("market_payout", area, store.areas);
  const dj = fakeDaraja();
  const { createSendMoneyRouter } = require("../routes/sendMoney");
  const H = require("../routes/wallet.hooks");
  const app = express();
  app.use("/api/finance/send-money", (req, res, next) => { req.user = { role: "finance", username: "doravo-finance", name: "Doravo Finance" }; next(); },
    createSendMoneyRouter({ store, daraja: dj, checkPassword: async (pw) => pw === "Fin@nce2026", resultUrl: () => "https://x/r", timeoutUrl: () => "https://x/t" }));
  app.use("/api/wallet-hooks", H.createWalletHooksRouter({ store: WST.memoryStore(), mpesa: { parseStkCallback: () => null }, sendoutStore: store, daraja: dj }));
  const { base, close } = await serve(app);
  try {
    const J = (m, p, body) => fetch(`${base}${p}`, { method: m, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const st = await (await J("GET", "/api/finance/send-money/status")).json();
    assert.deepStrictEqual([st.ready, st.min, st.max, st.destTypes.till], [true, 10, 250000, "Till (Buy Goods)"]);
    const q = await (await J("POST", "/api/finance/send-money/quote", { area: "market_payout", ref: 5 })).json();
    assert.strictEqual(q.amount, 500);
    assert.strictEqual((await J("POST", "/api/finance/send-money/send", { area: "market_payout", ref: 5, phone: "0712345678" })).status, 400, "no password");
    const bad = await J("POST", "/api/finance/send-money/send", { area: "market_payout", ref: 5, phone: "0712345678", password: "guess" });
    assert.deepStrictEqual([bad.status, (await bad.json()).code], [401, "BAD_PASSWORD"]);
    assert.strictEqual(dj.calls.length, 0);
    const ok = await J("POST", "/api/finance/send-money/send", { area: "market_payout", ref: 5, destType: "phone", phone: "0712345678", password: "Fin@nce2026" });
    assert.strictEqual(ok.status, 201);
    const id = (await ok.json()).sendout.id;
    assert.strictEqual((await (await J("GET", `/api/finance/send-money/${id}`)).json()).sendout.status, "waiting");
    // the hook
    const tok = hookToken("market", "send-out");
    assert.strictEqual((await J("POST", "/api/wallet-hooks/out/wrong/result", resultBody("AG_C1"))).status, 404);
    const ack = await (await J("POST", `/api/wallet-hooks/out/${tok}/result`, resultBody("AG_C1", { receipt: "TKA3330001" }))).json();
    assert.strictEqual(ack.ResultCode, 0);
    const done = (await (await J("GET", `/api/finance/send-money/${id}`)).json()).sendout;
    assert.deepStrictEqual([done.status, done.receipt], ["paid", "TKA3330001"]);
    assert.strictEqual((await (await J("GET", "/api/finance/send-money?area=market_payout")).json()).sendouts.length, 1);
    assert.strictEqual((await J("POST", `/api/finance/send-money/${id}/check`)).status, 409, "already sent");
    assert.strictEqual((await J("POST", `/api/finance/send-money/${id}/record`, { receipt: "TKA3330002" })).status, 400, "record needs the password");
    assert.strictEqual((await J("POST", `/api/wallet-hooks/out/${tok}/timeout`, { Result: { ConversationID: "nothing" } })).status, 200);
    // too many wrong passwords
    for (let i = 0; i < 8; i++) await J("POST", "/api/finance/send-money/send", { area: "market_payout", ref: 6, phone: "0712345678", password: "x" });
    assert.strictEqual((await J("POST", "/api/finance/send-money/send", { area: "market_payout", ref: 6, phone: "0712345678", password: "Fin@nce2026" })).status, 429);
  } finally { await close(); }
});

/* ---------------- wiring ---------------- */
test("wiring: Finance mounts /send-money; each area registers its adapter; the old 'type the code' buttons refuse while it is being sent", () => {
  assert.match(read("routes/finance.js"), /router\.use\("\/send-money", require\("\.\/sendMoney"\)\.createSendMoneyRouter\(\)\)/);
  assert.match(read("routes/wallet.hooks.js"), /mountSendMoneyHooks\(router/);
  assert.match(read("routes/wallet.hooks.js"), /SA\.walletAreas\(\{ getStore \}\)/);
  assert.match(read("routes/market.js"), /marketAreas\(\{ getPool, S, MR: R, walletOf \}\)/);
  assert.match(read("routes/market.js"), /assertNotSending\(await sendoutsOf\(\), "market_payout"/);
  assert.match(read("routes/live.js"), /liveAreas\(\{ getPool, S, walletOf, payoutPaidNotice \}\)/);
  assert.match(read("routes/live.js"), /assertNotSending\(await sendoutsOf\(\), "live_payout"/);
  assert.match(read("routes/docShop.js"), /docsAreas\(\{ getStore, S, walletOf \}\)/);
  assert.match(read("routes/signup.js"), /demoAreas\(\{ getStore, S, ctx \}\)/);
  assert.match(read("routes/signup.js"), /assertNotSending\(await sendoutsOf\(\), "demo_refund"/);
  assert.match(read("routes/sendMoney.js"), /\/api\/wallet-hooks\/out\//);
  assert.ok(!/mpesa|safaricom/i.test(require("../routes/sendMoney").resultUrl().replace(/^https?:\/\/[^/]*/, "")), "Daraja refuses callback paths with 'mpesa' in them");
  const sqlText = ST.STATEMENTS.join("\n");
  assert.match(sqlText, /UX_dw_sendouts_active ON dw_sendouts \(active_key\) WHERE active_key IS NOT NULL/);
  assert.match(sqlText, /UX_dw_sendouts_receipt ON dw_sendouts \(receipt\) WHERE receipt IS NOT NULL/);
  assert.ok(!/dbo\./.test(sqlText));
});
