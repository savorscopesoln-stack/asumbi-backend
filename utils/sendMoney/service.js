/* =========================================================================
   SEND MONEY OUT (update 72): Doravo Finance presses "Send by M-Pesa" (and types the Finance password again);
   the system sends the refund or payout itself with M-Pesa B2C (phone) or B2B (till / paybill) and records
   the M-Pesa code when Safaricom answers. Refunds can instead go into the payer's Doravo wallet.

   Each kind of payment ("area") has an adapter, registered by the router that owns its data:
     quote(ref, body)             → { amount, who, phone, title, canWallet, needsReason, variableAmount?, max? }
                                    throws when there is nothing to pay (already paid, not refundable ...)
     beforeSend(ref, ctx)         optional: e.g. mark the order refunded, take the money out of the wallet
     toWallet(ref, ctx)           refunds only: put the money in the payer's Doravo wallet instead
     paid(ref, { receipt, by })   record it where it belongs (payout paid, demo refund paid ...)
     failed(ref, ctx)             optional: undo beforeSend's money step (wallet money goes back)

   Safety:
     • one payment per thing: active_key is unique while a payment is on its way or after it was sent
       (cleared when it fails, so Finance can try again). Wallet money can be sent back many times, one at a time.
     • statuses only move forward (sending → waiting → paid | failed; waiting → unknown → paid | failed),
       so a late or repeated M-Pesa answer changes nothing.
     • M-Pesa did not answer: "Check with M-Pesa" asks Safaricom; Finance can also record the code from the
       statement, or mark it as not sent. Nothing is ever sent again by itself.
========================================================================= */
const R = require("./rules");
const ST = require("./store");

const TENANT = "market";
const adapters = new Map();
/* A store may carry its own adapters (store.areas = new Map()) — tests do, so they never see each other's. */
const regOf = (store) => (store && store.areas instanceof Map ? store.areas : adapters);
function registerArea(area, adapter, reg = adapters) {
  if (!R.AREAS[area]) throw new Error(`Unknown send-out area ${area}`);
  reg.set(area, adapter);
}
function adapterOf(area, store = null) {
  if (!R.AREAS[area]) throw R.err(400, "Unknown payment type.");
  const a = regOf(store).get(area);
  if (!a) throw R.err(503, `${R.AREAS[area].label} is not available on this server right now.`);
  return a;
}
const clearAreas = () => adapters.clear();

const storeTenant = () => String(process.env.WALLET_DB_TENANT || process.env.MARKET_DB_TENANT || "default").toLowerCase();
let shared = null;
async function sendoutStore(db) {
  if (shared) return shared;
  const d = db || require("../../config/db");
  const s = ST.sqlStore(await d.getPool(storeTenant()));
  await s.ensure();
  shared = s;
  return s;
}
const resetShared = () => { shared = null; };

/* ---------------- moving one payment along ---------------- */
async function markPaid(store, row, { receipt, receiverName, by }) {
  const meta = R.AREAS[row.area] || {};
  const ok = await store.update(row.id, { status: "paid", receipt: receipt || null, receiver_name: receiverName || null, result_code: "0", result_text: "Sent.", finished: true, finished_by: by || null,
    ...(meta.repeatable ? { active_key: null } : {}) }, R.OPEN);
  if (!ok) return false;
  const a = regOf(store).get(row.area);
  if (a && a.paid) {
    try { await a.paid(row.ref, { receipt, by: row.requested_by || by, sendout: row }); }
    catch (e) {
      console.warn(`[send-money] ${row.area} ${row.ref}: sent, but the record was not updated: ${e.message}`);
      await store.update(row.id, { result_text: `Sent, but the record was not updated: ${String(e.message).slice(0, 200)}` });
    }
  }
  return true;
}
async function markFailed(store, row, { code, text, by }) {
  const ok = await store.update(row.id, { status: "failed", active_key: null, result_code: code || null, result_text: text || "M-Pesa did not send the money.", finished: true, finished_by: by || null }, R.OPEN);
  if (!ok) return false;
  const a = regOf(store).get(row.area);
  if (a && a.failed) {
    try { await a.failed(row.ref, { sendout: row, by }); }
    catch (e) { console.warn(`[send-money] ${row.area} ${row.ref}: could not undo after a failed payment: ${e.message}`); }
  }
  return true;
}

/* no answer for a long time → "check with M-Pesa" */
async function sweepLate(store, now = Date.now()) {
  for (const r of await store.late(new Date(now - R.LATE_MS))) {
    await store.update(r.id, { status: "unknown", result_text: "M-Pesa has not answered. Press Check with M-Pesa before you send it again." }, ["sending", "waiting"]);
  }
}

/* ---------------- Finance ---------------- */
async function quote(store, { area, ref, body = {} }) {
  const a = adapterOf(area, store);
  const q = await a.quote(String(ref), body || {});
  const history = await store.list({ area, refs: [String(ref)], limit: 10 });
  const meta = R.AREAS[area];
  const busy = history.find((r) => R.OPEN.includes(r.status) || (r.status === "paid" && !meta.repeatable));
  return { area, areaLabel: meta.label, ref: String(ref), amount: q.amount, who: q.who || "", phone: R.phone0(R.phone254(q.phone) || "") || "", title: q.title || "",
    canWallet: !!q.canWallet, walletLabel: q.walletLabel || "", needsReason: !!q.needsReason, variableAmount: !!q.variableAmount, max: q.max ?? null,
    note: q.note || "", existing: busy ? R.view(busy) : null, history: history.map(R.view) };
}

async function send(store, deps, { area, ref, body = {}, by }) {
  const a = adapterOf(area, store);
  const meta = R.AREAS[area];
  ref = String(ref);
  const q = await a.quote(ref, body);
  const reason = R.str(body.reason, 300);
  if (q.needsReason && reason.length < 5) throw R.err(400, "Write the reason for the refund (at least 5 letters).");

  const history = await store.list({ area, refs: [ref], limit: 10 });
  const busy = history.find((r) => R.OPEN.includes(r.status) || (r.status === "paid" && !meta.repeatable));
  if (busy) throw R.err(409, busy.status === "paid" ? `This was already sent (M-Pesa ${busy.receipt || "code pending"}).` : "A payment for this is already on its way. See Finance > M-Pesa payouts.");

  if (body.to === "wallet") {
    if (!q.canWallet || !a.toWallet) throw R.err(400, "This money cannot go into a Doravo wallet.");
    const out = await a.toWallet(ref, { reason, by, amount: q.amount });
    return { to: "wallet", amount: q.amount, balance: out && out.balance != null ? out.balance : null, message: `${R.ksh(q.amount)} is now in ${q.walletLabel || "the Doravo wallet"}.` };
  }

  const dest = R.cleanDest(body);
  let amount = q.amount;
  if (q.variableAmount) {
    amount = R.cleanAmount(body.amount);
    if (q.max != null && amount > q.max) throw R.err(400, `The wallet has only ${R.ksh(q.max)}.`);
  } else amount = R.cleanAmount(Math.ceil(Number(q.amount)));

  const daraja = deps.daraja;
  const ready = daraja.readiness(TENANT);
  if (!ready.ready) throw R.err(503, `Sending money with M-Pesa is not set up yet. Missing on the server: ${ready.missing.join(", ")}.`);

  const id = await store.insert({ area, ref, amount, dest_type: dest.type, dest: dest.number, account_ref: dest.account || null, who: q.who || null, reason: reason || null,
    active_key: meta.repeatable ? `${area}:${ref}:open` : `${area}:${ref}`, requested_by: by || null });
  if (!id) throw R.err(409, "A payment for this is already on its way or was sent. See Finance > M-Pesa payouts.");
  const row = await store.get(id);

  try { if (a.beforeSend) await a.beforeSend(ref, { sendout: row, reason, by, amount }); }
  catch (e) {
    await store.update(id, { status: "failed", active_key: null, result_text: String(e.message || "Could not start").slice(0, 300), finished: true, finished_by: by || null }, R.OPEN);
    throw e;
  }

  const oid = R.originatorId(id);
  await store.update(id, { originator_id: oid });
  const remarks = `${meta.label}${q.title ? ` ${q.title}` : ""}`;
  try {
    const urls = { resultUrl: deps.resultUrl(), timeoutUrl: deps.timeoutUrl() };
    const r = dest.type === "phone"
      ? await daraja.sendB2C(TENANT, { originatorId: oid, phone: dest.number, amount, remarks, occasion: `${area} ${ref}`, ...urls })
      : await daraja.sendB2B(TENANT, { kind: dest.type, partyB: dest.number, account: dest.account || `DRV${id}`, amount, remarks, ...urls });
    await store.update(id, { status: "waiting", conversation_id: r.conversationId || null, originator_id: r.originatorId || oid }, ["sending"]);
  } catch (e) {
    await markFailed(store, { ...row, originator_id: oid }, { text: `M-Pesa did not take the payment: ${String(e.message).slice(0, 240)}`, by });
    throw R.err(e.status === 503 ? 503 : 502, `M-Pesa did not take the payment: ${e.message}`);
  }
  return { to: "mpesa", sendout: R.view(await store.get(id)), message: `Sent to M-Pesa: ${R.ksh(amount)} to ${dest.label}. The M-Pesa code shows here when Safaricom answers (usually within a minute).` };
}

/** Safaricom's result (ResultURL). */
async function handleResult(store, deps, body) {
  const p = deps.daraja.parseResult(body);
  if (!p) return { ok: false, reason: "not a result" };
  const hit = await store.findByIds({ conversationId: p.conversationId, originatorId: p.originatorId });
  if (!hit) return { ok: false, reason: "no matching payment" };
  const row = hit.row;
  if (!R.OPEN.includes(row.status)) return { ok: true, already: true };
  if (hit.viaQuery) {
    // the answer to "Check with M-Pesa"
    if (p.ok && /complete/i.test(p.statusText) && p.receipt) { await markPaid(store, row, { receipt: p.receipt, receiverName: p.receiverName, by: "M-Pesa" }); return { ok: true, status: "paid" }; }
    if (p.ok && /(fail|cancel|expire|declin|revers)/i.test(p.statusText)) { await markFailed(store, row, { code: "status", text: `M-Pesa says this payment ${p.statusText.toLowerCase()}.`, by: "M-Pesa" }); return { ok: true, status: "failed" }; }
    await store.update(row.id, { status: "unknown", result_text: `M-Pesa's answer: ${R.str(p.desc || p.statusText || "no details", 240)}. Check the paybill statement, then record the code or mark it as not sent.` }, R.OPEN);
    return { ok: true, status: "unknown" };
  }
  if (p.ok) { await markPaid(store, row, { receipt: p.receipt, receiverName: p.receiverName, by: "M-Pesa" }); return { ok: true, status: "paid" }; }
  await markFailed(store, row, { code: p.code, text: R.resultText(p.code, p.desc), by: "M-Pesa" });
  return { ok: true, status: "failed" };
}

/** Safaricom gave up waiting (QueueTimeOutURL): we do not know if it went. */
async function handleTimeout(store, deps, body) {
  const p = deps.daraja.parseResult(body);
  if (!p) return { ok: false };
  const hit = await store.findByIds({ conversationId: p.conversationId, originatorId: p.originatorId });
  if (!hit || hit.viaQuery) return { ok: !!hit };
  await store.update(hit.row.id, { status: "unknown", result_text: "M-Pesa did not answer in time. Press Check with M-Pesa before you send it again." }, ["sending", "waiting"]);
  return { ok: true };
}

async function checkStatus(store, deps, id, by) {
  const row = await store.get(Number(id));
  if (!row) throw R.err(404, "Payment not found.");
  if (!R.OPEN.includes(row.status)) throw R.err(409, `This payment is already ${R.STATUS[row.status].toLowerCase()}.`);
  if (!row.originator_id && !row.conversation_id) throw R.err(409, "M-Pesa never took this payment. Mark it as not sent.");
  const r = await deps.daraja.queryStatus(TENANT, { originatorId: row.originator_id || row.conversation_id, resultUrl: deps.resultUrl(), timeoutUrl: deps.timeoutUrl() });
  await store.update(row.id, { query_id: r.originatorId || r.conversationId || null, status: "unknown", result_text: `Asked M-Pesa (${by || "Finance"}). The answer usually comes within a minute.` }, R.OPEN);
  return { sendout: R.view(await store.get(row.id)), message: "Asked M-Pesa. The answer usually comes within a minute." };
}

/** Finance found the payment on the paybill statement. */
async function recordByHand(store, id, receipt, by) {
  const row = await store.get(Number(id));
  if (!row) throw R.err(404, "Payment not found.");
  if (!R.OPEN.includes(row.status)) throw R.err(409, `This payment is already ${R.STATUS[row.status].toLowerCase()}.`);
  const code = R.receiptOf(receipt);
  if (!R.RECEIPT_RE.test(code)) throw R.err(400, "Type the M-Pesa code from the paybill statement, e.g. TKA1B2C3D4.");
  await markPaid(store, row, { receipt: code, by });
  return { sendout: R.view(await store.get(row.id)), message: `Recorded as sent (M-Pesa ${code}).` };
}

/** Finance checked the statement: it did not go. */
async function giveUp(store, id, note, by) {
  const row = await store.get(Number(id));
  if (!row) throw R.err(404, "Payment not found.");
  if (!R.OPEN.includes(row.status)) throw R.err(409, `This payment is already ${R.STATUS[row.status].toLowerCase()}.`);
  const why = R.str(note, 200);
  if (why.length < 4) throw R.err(400, "Write how you know it was not sent (for example: not on the paybill statement).");
  await markFailed(store, row, { code: "finance", text: `Marked as not sent by Finance: ${why}`, by });
  return { sendout: R.view(await store.get(row.id)), message: "Marked as not sent. You can send it again." };
}

async function list(store, q = {}) {
  await sweepLate(store);
  const status = R.STATUS[q.status] ? q.status : null;
  const area = R.AREAS[q.area] ? q.area : null;
  const refs = q.refs ? String(q.refs).split(",").map((s) => s.trim()).filter(Boolean).slice(0, 200) : null;
  return (await store.list({ status, area, refs })).map(R.view);
}
async function one(store, id) {
  await sweepLate(store);
  const r = await store.get(Number(id));
  if (!r) throw R.err(404, "Payment not found.");
  return R.view(r);
}

/** For the old "type the M-Pesa code" buttons: refuse while (or after) the system sends the same thing. */
async function assertNotSending(store, area, ref) {
  if (!store) return;
  const rows = await store.list({ area, refs: [String(ref)], limit: 5 });
  const busy = rows.find((r) => R.OPEN.includes(r.status) || (r.status === "paid" && !(R.AREAS[area] || {}).repeatable));
  if (busy) throw R.err(409, busy.status === "paid" ? `This was already sent with M-Pesa (${busy.receipt || "code pending"}).` : "This is being sent with M-Pesa right now. Wait for the answer (Finance > M-Pesa payouts).");
}

module.exports = { TENANT, regOf, registerArea, adapterOf, clearAreas, sendoutStore, resetShared, quote, send, handleResult, handleTimeout, checkStatus, recordByHand, giveUp, list, one, sweepLate, assertNotSending, markPaid, markFailed };
