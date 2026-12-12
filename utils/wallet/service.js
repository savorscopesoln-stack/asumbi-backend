/* =========================================================================
   DORAVO WALLET (update 71): the money flow shared by Marketplace, Subscription & payments,
   Teacher Docs and Live Classes, plus plain top ups and the Doravo Finance desk.
   See rules.js for what the owner decided.

   How a purchase is paid:
     1. plan(): the payer typed an amount (at least price − balance), or chose "Pay from wallet".
     2a. wallet: payFromWallet() takes the price from the wallet and gives what was bought.
     2b. M-Pesa: the prompt asks for the typed amount. When the money arrives, settle() puts ALL of it
         in the wallet, then takes the price out and gives what was bought. Whatever is left stays.
         If the wallet cannot cover the price any more (another purchase used it meanwhile, or M-Pesa
         paid less), the money waits in the wallet and the order says so.
     Nothing is given and nothing is taken twice: every step has its own idempotency key.
========================================================================= */
const R = require("./rules");
const ST = require("./store");

const walletTenant = () => String(process.env.WALLET_DB_TENANT || process.env.MARKET_DB_TENANT || "default").toLowerCase();
let shared = null;
/** The one wallet store of the platform (Doravo platform database). */
async function walletStore(db) {
  if (shared) return shared;
  const d = db || require("../../config/db");
  const pool = await d.getPool(walletTenant());
  const s = ST.sqlStore(pool);
  await s.ensure();
  shared = s;
  return s;
}
const resetShared = () => { shared = null; };

async function settingsOf(store) {
  try { return R.mergeSettings(await store.getSettings()); } catch { return R.mergeSettings(null); }
}
async function balanceOf(store, owner) {
  const w = await store.wallet(owner);
  return w ? w.balance : 0;
}

/** How this purchase (or plain top up when price is null) will be paid. */
async function planFor(store, owner, { price = null, amount = null, useWallet = false } = {}) {
  const settings = await settingsOf(store);
  const balance = await balanceOf(store, owner);
  return { ...R.plan({ price, balance, amount, useWallet, minTopup: settings.minTopup }), balance, minTopup: settings.minTopup };
}

/** Pay a purchase from the wallet. complete(price) gives what was bought and returns { ok, already, reason }. */
async function payFromWallet({ wallet, owner, area, ref, price, actor = null, label = "", complete }) {
  const k = R.keys(area, ref);
  const out = await wallet.move(owner, { delta: -R.money(price), kind: "spend", area, ref, note: label || null, actor, idem: k.out });
  if (!out.ok) {
    const q = R.quote(price, out.balance);
    throw R.err(409, `Your Doravo wallet has ${R.ksh(out.balance)} and this costs ${R.ksh(price)}. Pay at least ${R.ksh(q.shortfall)} with M-Pesa.`, { code: "WALLET_SHORT", shortfall: q.shortfall });
  }
  const r = await complete(R.money(price));
  if (!r || (!r.ok && !r.already)) {
    await wallet.move(owner, { delta: R.money(price), kind: "refund", area, ref, note: `Not given: ${(r && r.reason) || "error"}`, actor: "system", idem: k.back });
    throw R.err(409, `Could not finish: ${(r && r.reason) || "error"}. The money is back in your Doravo wallet.`);
  }
  return { ...r, balance: R.money(out.balance), paidFrom: "wallet" };
}

/** M-Pesa money arrived for a purchase. paid = what M-Pesa says was paid (or what was asked). */
async function settle({ wallet, owner, area, ref, price, paid, receipt = null, actor = null, label = "", complete, fail }) {
  const k = R.keys(area, ref);
  const amt = R.money(paid);
  if (amt > 0) await wallet.move(owner, { delta: amt, kind: "topup", area, ref, receipt, note: label ? `M-Pesa for ${label}`.slice(0, 300) : "M-Pesa", actor: actor || "mpesa", idem: k.in });
  const out = await wallet.move(owner, { delta: -R.money(price), kind: "spend", area, ref, receipt, note: label || null, actor: actor || "mpesa", idem: k.out });
  if (!out.ok) {
    const msg = `${R.ksh(amt)} from M-Pesa is in the Doravo wallet (balance ${R.ksh(out.balance)}), but this costs ${R.ksh(price)}. Pay the rest, or use the wallet later.`;
    if (fail) await fail(msg);
    return { ok: false, reason: "in wallet", inWallet: true, balance: out.balance };
  }
  const r = await complete(R.money(price));
  if (!r || (!r.ok && !r.already)) {
    await wallet.move(owner, { delta: R.money(price), kind: "refund", area, ref, note: `Not given: ${(r && r.reason) || "error"}`, actor: "system", idem: k.back });
    return { ...(r || { ok: false, reason: "error" }), inWallet: true };
  }
  return r;
}

/* ---------------- plain top up ---------------- */
const topupRef = (id) => `DW${id}`;
/** deps: { stkPush(tenant, args), callbackUrl } */
async function startTopup(store, owner, { amount, phone, by = null }, deps) {
  const settings = await settingsOf(store);
  if (!settings.enabled) throw R.err(503, "Wallet top ups are paused for a moment. Try again later.");
  const p = R.plan({ price: null, amount, minTopup: settings.minTopup });
  const msisdn = require("../market/rules").msisdn(phone);
  if (!msisdn) throw R.err(400, "Enter the M-Pesa number that will pay (e.g. 0712 345 678).");
  if (!/^https:\/\/[^/\s]+\//i.test(String(deps.callbackUrl || ""))) throw R.err(503, "M-Pesa top ups are not set up yet. Ask Doravo.");
  const w = await store.ensureWallet(owner);
  const id = await store.insertTopup({ wallet_id: w.id, amount: p.amount, phone: msisdn, requested_by: by });
  try {
    const out = await deps.stkPush("market", { phone: msisdn, amount: p.amount, accountRef: topupRef(id), description: "Doravo wallet", callbackUrl: deps.callbackUrl });
    await store.updateTopup(id, { checkout_request_id: out.checkoutRequestId || null, merchant_request_id: out.merchantRequestId || null });
    return { topupId: id, status: "pending", amount: p.amount, message: out.customerMessage || `Check ${msisdn.replace(/^254/, "0")} and enter your M-Pesa PIN to add ${R.ksh(p.amount)}.` };
  } catch (e) {
    await store.updateTopup(id, { status: "failed", failure_reason: String(e.message || "M-Pesa error").slice(0, 300) });
    throw R.err(e.status === 503 ? 503 : 502, e.status === 503 ? "M-Pesa top ups are not set up yet. Ask Doravo." : `M-Pesa could not send the prompt (${String(e.message || "error").slice(0, 120)}). No money was taken.`);
  }
}
async function completeTopup(store, id, { receipt = null, amount = null, confirmedBy = null } = {}) {
  const t = await store.topup(id);
  if (!t) return { ok: false, reason: "top up not found" };
  const w = await store.walletById(t.wallet_id);
  if (!w) return { ok: false, reason: "wallet missing" };
  const owner = { type: w.owner_type, key: w.owner_key };
  const paid = amount == null ? t.amount : R.money(amount);
  const r = await store.move(owner, { delta: paid, kind: "topup", area: "topup", ref: topupRef(t.id), receipt, note: "Top up with M-Pesa", actor: confirmedBy || "mpesa", idem: `topup:${t.id}` });
  await store.updateTopup(t.id, { status: "paid", receipt: receipt || t.receipt || null, confirmed_by: confirmedBy || null, failure_reason: null }, ["pending", "failed", "cancelled"]);
  return { ok: true, already: r.already, balance: r.balance, topupId: t.id };
}
async function handleTopupCallback(store, parsed) {
  if (!parsed || !parsed.checkoutRequestId) return { ok: false, reason: "not an STK callback" };
  const t = await store.topupByCheckout(parsed.checkoutRequestId);
  if (!t) return { ok: false, reason: "unknown checkout id" };
  if (parsed.state !== "success") {
    await store.updateTopup(t.id, { status: parsed.state === "cancelled" ? "cancelled" : "failed", failure_reason: String(parsed.resultDesc || "").slice(0, 300) }, ["pending"]);
    return { ok: true, state: parsed.state };
  }
  return completeTopup(store, t.id, { receipt: parsed.receipt, amount: parsed.amount });
}
/** The payer's page polls this. Safaricom's own status answer is enough to add the money (server to server). */
async function topupStatus(store, owner, id, deps = {}, now = new Date()) {
  let t = await store.topup(Number(id));
  const w = t ? await store.walletById(t.wallet_id) : null;
  if (!t || !w || w.owner_type !== owner.type || w.owner_key !== owner.key) throw R.err(404, "Top up not found.");
  if (t.status === "pending" && t.checkout_request_id && deps.stkQuery && now - new Date(t.created_at) > 15000) {
    await askSafaricom(store, t, deps.stkQuery);
    t = await store.topup(t.id);
  }
  if (t.status === "pending" && now - new Date(t.created_at) > 10 * 60000) {
    await store.updateTopup(t.id, { status: "failed", failure_reason: "No answer from M-Pesa. If money left your phone, send the M-Pesa message to Doravo." }, ["pending"]);
    t = await store.topup(t.id);
  }
  return { id: t.id, status: t.status, amount: t.amount, receipt: t.receipt || "", failureReason: t.failure_reason || "", balance: await balanceOf(store, owner) };
}
async function askSafaricom(store, t, stkQuery) {
  try {
    const q = await stkQuery("market", t.checkout_request_id);
    if (!q) return null;
    if (q.state === "success") return completeTopup(store, t.id, { confirmedBy: "mpesa-status" });
    if (q.state === "failed" || q.state === "cancelled") await store.updateTopup(t.id, { status: q.state, failure_reason: String(q.resultDesc || "").slice(0, 300) }, ["pending"]);
    return q;
  } catch { return null; }
}
/** Every few minutes: prompts 20 s to 30 min old whose callback has not arrived. */
async function reconcileTopups(store, stkQuery, now = new Date()) {
  const list = await store.pendingTopups(new Date(now.getTime() - 20000), new Date(now.getTime() - 30 * 60000));
  let paid = 0;
  for (const t of list) { const r = await askSafaricom(store, t, stkQuery); if (r && r.ok && !r.already) paid += 1; }
  return { checked: list.length, paid };
}

/** What the payer's wallet card shows. */
async function summary(store, owner) {
  const settings = await settingsOf(store);
  const w = await store.wallet(owner);
  const ledger = w ? (await store.ledger(w.id, 30)).map(R.ledgerView) : [];
  const pending = w ? (await store.topups(w.id, 3)).find((t) => t.status === "pending") : null;
  return { balance: w ? w.balance : 0, minTopup: settings.minTopup, enabled: settings.enabled, ledger, pendingTopup: pending ? { id: pending.id, amount: pending.amount } : null,
    refundNote: "Wallet money does not expire. To get it back, ask Doravo Finance: they send it by M-Pesa." };
}

/* ---------------- Doravo Finance ---------------- */
async function deskList(store, q = {}) {
  const type = R.OWNER_TYPES[q.type] ? q.type : null;
  const text = q.q ? String(q.q).trim().slice(0, 80) : null;
  const rows = await store.listWallets({ type, q: text });
  return { wallets: rows.map((w) => ({ id: w.id, type: w.owner_type, typeLabel: R.OWNER_TYPES[w.owner_type] || w.owner_type, key: w.owner_key, name: w.owner_name || w.owner_key, balance: w.balance, lastAt: w.last_at ? new Date(w.last_at).toISOString() : null })),
    totals: await store.totals(), settings: await settingsOf(store) };
}
async function deskWallet(store, id) {
  const w = await store.walletById(Number(id));
  if (!w) throw R.err(404, "Wallet not found.");
  return { wallet: { id: w.id, type: w.owner_type, typeLabel: R.OWNER_TYPES[w.owner_type] || w.owner_type, key: w.owner_key, name: w.owner_name || w.owner_key, balance: w.balance },
    ledger: (await store.ledger(w.id, 200)).map(R.ledgerView),
    topups: (await store.topups(w.id, 50)).map((t) => ({ id: t.id, ref: topupRef(t.id), amount: t.amount, phone: t.phone || "", status: t.status, receipt: t.receipt || "", failureReason: t.failure_reason || "", at: t.created_at ? new Date(t.created_at).toISOString() : null })) };
}
/** Finance adds money (paid to Doravo outside the app) or sends it back (refund by M-Pesa). Both need the M-Pesa code. */
async function deskAdjust(store, id, { direction, amount, receipt, reason } = {}, by) {
  const w = await store.walletById(Number(id));
  if (!w) throw R.err(404, "Wallet not found.");
  const a = R.money(amount);
  if (!(a > 0) || a > 1000000) throw R.err(400, "Type the amount in shillings.");
  const code = R.receiptOf(receipt);
  if (!R.RECEIPT_RE.test(code)) throw R.err(400, "Type the M-Pesa code (8 to 12 letters and numbers).");
  const why = String(reason || "").trim().slice(0, 300);
  if (why.length < 4) throw R.err(400, "Write the reason.");
  const out = direction === "out";
  const r = await store.move({ type: w.owner_type, key: w.owner_key }, { delta: out ? -a : a, kind: out ? "withdraw" : "adjust", area: "finance", ref: code, receipt: code, note: why, actor: by || "finance", idem: `finance:${out ? "out" : "in"}:${code}` });
  if (!r.ok) throw R.err(409, `The wallet has only ${R.ksh(r.balance)}.`);
  if (r.already) throw R.err(409, `M-Pesa code ${code} is already used on a wallet.`);
  return deskWallet(store, w.id);
}
async function deskConfirmTopup(store, topupId, receipt, by) {
  const code = R.receiptOf(receipt);
  if (!R.RECEIPT_RE.test(code)) throw R.err(400, "Type the M-Pesa code (8 to 12 letters and numbers).");
  const t = await store.topup(Number(topupId));
  if (!t) throw R.err(404, "Top up not found.");
  const r = await completeTopup(store, t.id, { receipt: code, confirmedBy: by || "finance" });
  if (!r.ok) throw R.err(409, `Could not confirm: ${r.reason}.`);
  return deskWallet(store, t.wallet_id);
}
async function deskSaveSettings(store, body, by) {
  const c = R.cleanSettings(body);
  if (c.error) throw R.err(400, c.error);
  await store.saveSettings(c.value, by);
  return c.value;
}

module.exports = {
  walletStore, resetShared, walletTenant, settingsOf, balanceOf, planFor, payFromWallet, settle,
  startTopup, completeTopup, handleTopupCallback, topupStatus, reconcileTopups, summary, topupRef,
  deskList, deskWallet, deskAdjust, deskConfirmTopup, deskSaveSettings,
};
