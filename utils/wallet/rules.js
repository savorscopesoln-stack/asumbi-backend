/* =========================================================================
   DORAVO WALLET (update 71): the rules, no database.

   Decided by the owner (u101):
     • one wallet per school (Marketplace + Subscription & payments), one per Teacher Docs teacher,
       one per Live Classes learner;
     • before every M-Pesa prompt the payer types the amount. The smallest amount is what this
       purchase costs minus the wallet balance; anything extra stays in the wallet for next time;
     • a plain "Top up wallet" (nothing bought) is at least KSh 100 (Finance can change it);
     • wallet money does not expire. It comes back out only through Doravo Finance, who sends it
       by M-Pesa and types the M-Pesa code (like every other refund).
   Every M-Pesa payment goes INTO the wallet first and the purchase is then paid FROM the wallet,
   so a short payment, a double tap or a late callback never loses money: it waits in the wallet.
========================================================================= */
const OWNER_TYPES = { school: "School", docs: "Teacher Docs teacher", live: "Live Classes learner" };
const AREAS = { market: "Marketplace", billing: "Subscription & payments", docs: "Teacher Docs", live: "Live Classes", topup: "Top up", finance: "Doravo Finance" };
const MAX_PAY = 250000; // Safaricom's limit for one M-Pesa payment
const DEFAULTS = { minTopup: 100, enabled: true };

const err = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const money = (v) => Math.round(Number(v || 0) * 100) / 100;
const ksh = (v) => `KSh ${money(v).toLocaleString("en-KE", { maximumFractionDigits: 2 })}`;

function owner(type, key, name = null) {
  if (!OWNER_TYPES[type]) throw err(400, "Unknown wallet.");
  const k = String(key == null ? "" : key).trim().toLowerCase().slice(0, 80);
  if (!k) throw err(400, "Unknown wallet.");
  return { type, key: k, name: name ? String(name).slice(0, 160) : null };
}

function mergeSettings(s) {
  const v = { ...DEFAULTS, ...(s && typeof s === "object" ? s : {}) };
  const min = Math.ceil(Number(v.minTopup));
  return { minTopup: Number.isFinite(min) && min >= 1 && min <= 100000 ? min : DEFAULTS.minTopup, enabled: v.enabled !== false };
}
function cleanSettings(body) {
  const min = Math.ceil(Number(body && body.minTopup));
  if (!Number.isFinite(min) || min < 1 || min > 100000) return { error: "The smallest top up must be a whole number of shillings from 1 to 100,000." };
  return { value: { minTopup: min, enabled: !(body && body.enabled === false) } };
}

/* What the payer sees before the prompt. */
function quote(price, balance) {
  const p = money(price);
  const b = money(balance);
  const shortfall = Math.max(0, Math.ceil(p - b - 0.001));
  return { price: p, balance: b, fromWallet: money(Math.min(b, p)), shortfall, canPayFromWallet: b + 0.001 >= p };
}

/* Decide how a purchase (price) or a plain top up (price = null) is paid.
   Returns { mode: "wallet" } or { mode: "mpesa", amount }. Old screens send no amount: they get the shortfall. */
function plan({ price = null, balance = 0, amount = null, useWallet = false, minTopup = DEFAULTS.minTopup }) {
  const typed = amount === null || amount === undefined || String(amount).trim() === "" ? null : Number(String(amount).replace(/[,\s]/g, ""));
  if (typed !== null && !Number.isFinite(typed)) throw err(400, "Type the amount in shillings, for example 500.");
  if (price === null) {
    const a = Math.ceil(typed || 0);
    if (!(a >= minTopup)) throw err(400, `The smallest top up is ${ksh(minTopup)}.`);
    if (a > MAX_PAY) throw err(400, `One M-Pesa payment can be at most ${ksh(MAX_PAY)}.`);
    return { mode: "mpesa", amount: a };
  }
  const q = quote(price, balance);
  if (useWallet) {
    if (!q.canPayFromWallet) throw err(409, `Your Doravo wallet has ${ksh(q.balance)} and this costs ${ksh(q.price)}. Pay at least ${ksh(q.shortfall)} with M-Pesa.`, { code: "WALLET_SHORT", shortfall: q.shortfall });
    return { mode: "wallet", ...q };
  }
  if (typed === null && q.shortfall === 0) return { mode: "wallet", ...q };
  const a = typed === null ? q.shortfall : Math.ceil(typed);
  const least = Math.max(1, q.shortfall);
  if (a < least) {
    throw err(400, q.balance > 0
      ? `Pay at least ${ksh(least)}: this costs ${ksh(q.price)} and your Doravo wallet has ${ksh(q.balance)}.`
      : `Pay at least ${ksh(least)}, the price of this.`, { code: "AMOUNT_LOW", shortfall: least });
  }
  if (a > MAX_PAY) throw err(400, `One M-Pesa payment can be at most ${ksh(MAX_PAY)}.`);
  return { mode: "mpesa", amount: a, ...q, extra: money(a - q.shortfall) };
}

/* The same purchase is credited once, spent once and given back once, whatever calls it (callback, Safaricom's
   status answer, Finance's confirmation, the hourly check). */
const keys = (area, ref) => ({ in: `in:${area}:${ref}`, out: `out:${area}:${ref}`, back: `back:${area}:${ref}` });

const RECEIPT_RE = /^[A-Z0-9]{8,12}$/;
const receiptOf = (v) => String(v || "").trim().toUpperCase().replace(/\s+/g, "");

function ledgerView(r) {
  return {
    id: r.id, kind: r.kind, amount: money(r.amount), balanceAfter: money(r.balance_after), area: r.area || null, areaLabel: AREAS[r.area] || r.area || "",
    ref: r.ref || "", receipt: r.receipt || "", note: r.note || "", actor: r.actor || "", at: r.created_at ? new Date(r.created_at).toISOString() : null,
  };
}

module.exports = { OWNER_TYPES, AREAS, MAX_PAY, DEFAULTS, err, money, ksh, owner, mergeSettings, cleanSettings, quote, plan, keys, RECEIPT_RE, receiptOf, ledgerView };
