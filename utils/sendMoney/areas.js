/* =========================================================================
   SEND MONEY OUT (update 72): one adapter per kind of payment. Each router builds its own with the data
   access it already has and registers it (see service.js for the adapter shape).
     market_refund / market_payout   routes/market.js
     live_refund / live_payout       routes/live.js
     docs_refund                     routes/docShop.js
     demo_refund                     routes/signup.js
     wallet_out                      routes/wallet.hooks.js (Finance wallets desk)
========================================================================= */
const sql = require("mssql");
const R = require("./rules");
const WR = require("../wallet/rules");

const int = (v) => { const n = parseInt(String(v), 10); return Number.isFinite(n) && n > 0 ? n : 0; };
const notFound = (what) => R.err(404, `${what} not found.`);
const refundKey = (area, id) => `refund:${area}:order:${id}`;
/* refunded before update 72 (money sent by hand) or with the old button: warn before sending it again */
const refundedNote = (o) => `This order was refunded earlier${o.refund_reason ? ` ("${String(o.refund_reason).slice(0, 120)}")` : ""}. Send only if the money was not already sent by hand.`;

async function payoutRow(pool, table, id) {
  const r = await pool.request().input("id", sql.Int, id)
    .query(`SELECT TOP 1 p.*, c.display_name, c.full_name FROM ${table} p LEFT JOIN mkt_contributors c ON c.id = p.contributor_id WHERE p.id = @id`);
  return r.recordset?.[0] || null;
}
function payoutQuote(p, what) {
  if (!p) throw notFound("Payout");
  if (p.status !== "pending") throw R.err(409, p.status === "paid" ? `This payout was already paid (M-Pesa ${p.receipt || ""}).` : "This payout was cancelled.");
  return { amount: Number(p.amount), who: p.full_name || p.display_name || `Contributor ${p.contributor_id}`, phone: p.phone || "", title: `${what} ${p.month}`, canWallet: false, needsReason: false };
}
/* money into a wallet once per refunded order */
async function creditWallet(wallet, owner, { amount, area, orderId, label, reason, by }) {
  if (!wallet) throw R.err(503, "The Doravo wallet is not available right now. Send the money with M-Pesa instead.");
  const r = await wallet.move(owner, { delta: amount, kind: "refund", area, ref: `order:${orderId}`, note: `Refund of ${label}${reason ? `: ${reason}` : ""}`.slice(0, 300), actor: by || "finance", idem: refundKey(area, orderId) });
  if (r.already) throw R.err(409, "This refund is already in the Doravo wallet.");
  return r;
}
async function walletRefunded(wallet, area, id) { return !!(wallet && (await wallet.hasKey(refundKey(area, id)))); }

/* ---------------- Marketplace ---------------- */
function marketAreas({ getPool, S, MR, walletOf }) {
  const order = async (ref) => { const o = await S.orderById(await getPool(), int(ref)); if (!o) throw notFound("Order"); return o; };
  const refundIfPaid = async (o, reason, by) => { if (o.status === "paid") await S.refundOrder(await getPool(), o.id, reason, by); };
  return {
    market_refund: {
      async quote(ref) {
        const o = await order(ref);
        const w = await walletOf();
        if (o.status === "paid") {
          const er = await (await getPool()).request().input("id", sql.Int, o.id).query(`SELECT TOP 1 id, status, payout_id, contributor_id, net FROM mkt_earnings WHERE order_id = @id`);
          const why = MR.canRefund(o, er.recordset?.[0] || null);
          if (why) throw R.err(409, why);
        } else if (o.status !== "refunded") throw R.err(409, "Only a paid (or already refunded) order can be refunded.");
        if (await walletRefunded(w, "market", o.id)) throw R.err(409, "This refund is already in the school's Doravo wallet.");
        return { amount: Math.ceil(Number(o.amount)), who: o.school_name || o.tenant, phone: o.phone || "", title: `order DCM${o.id}`, canWallet: !!w, walletLabel: `${o.school_name || "the school"}'s Doravo wallet`,
          needsReason: o.status === "paid", note: o.status === "refunded" ? refundedNote(o) : "" };
      },
      async beforeSend(ref, { reason, by }) { await refundIfPaid(await order(ref), reason, by); },
      async toWallet(ref, { reason, by, amount }) {
        const o = await order(ref);
        await refundIfPaid(o, reason, by);
        return creditWallet(await walletOf(), WR.owner("school", o.tenant, o.school_name || null), { amount, area: "market", orderId: o.id, label: `marketplace order DCM${o.id}`, reason, by });
      },
      async paid(ref, { receipt, by }) { await S.audit(await getPool(), by, "order.refund_sent", "order", int(ref), receipt || "M-Pesa"); },
    },
    market_payout: {
      async quote(ref) { return payoutQuote(await payoutRow(await getPool(), "mkt_payouts", int(ref)), "marketplace payout for"); },
      async paid(ref, { receipt, by }) { await S.markPayoutPaid(await getPool(), int(ref), receipt, by); },
    },
  };
}

/* ---------------- Live Classes ---------------- */
function liveAreas({ getPool, S, walletOf, payoutPaidNotice }) {
  const order = async (ref) => { const o = await S.orderById(await getPool(), int(ref)); if (!o) throw notFound("Order"); return o; };
  const refundIfPaid = async (o, reason, by) => { if (o.status === "paid") await S.refundOrder(await getPool(), o.id, reason, by); };
  return {
    live_refund: {
      async quote(ref) {
        const o = await order(ref);
        const w = await walletOf();
        if (o.status === "paid") {
          const e = await (await getPool()).request().input("o", sql.Int, o.id).query(`SELECT TOP 1 id, status, payout_id FROM live_earnings WHERE order_id = @o`);
          const earn = e.recordset?.[0];
          if (earn && (earn.status === "paid" || earn.payout_id)) throw R.err(409, "The teacher has already been paid (or is in a payout) for this sale. Cancel the payout first or recover it from the next one.");
        } else if (o.status !== "refunded") throw R.err(409, "Only a paid (or already refunded) order can be refunded.");
        if (await walletRefunded(w, "live", o.id)) throw R.err(409, "This refund is already in the learner's Doravo wallet.");
        return { amount: Math.ceil(Number(o.amount)), who: o.member_name || o.member_key, phone: o.phone || "", title: `class order ${o.id}`, canWallet: !!w, walletLabel: `${o.member_name || "the learner"}'s Doravo wallet`,
          needsReason: o.status === "paid", note: o.status === "refunded" ? refundedNote(o) : "" };
      },
      async beforeSend(ref, { reason, by }) { await refundIfPaid(await order(ref), reason, by); },
      async toWallet(ref, { reason, by, amount }) {
        const o = await order(ref);
        await refundIfPaid(o, reason, by);
        return creditWallet(await walletOf(), WR.owner("live", o.member_key, o.member_name || null), { amount, area: "live", orderId: o.id, label: `class order ${o.id}`, reason, by });
      },
      async paid(ref, { receipt, by }) { await S.audit(await getPool(), by, "order.refund_sent", "order", int(ref), receipt || "M-Pesa"); },
    },
    live_payout: {
      async quote(ref) { return payoutQuote(await payoutRow(await getPool(), "live_payouts", int(ref)), "live classes payout for"); },
      async paid(ref, { receipt, by }) {
        await S.markPayoutPaid(await getPool(), int(ref), receipt, by);
        if (payoutPaidNotice) { try { await payoutPaidNotice(int(ref)); } catch { /* notice only */ } }
      },
    },
  };
}

/* ---------------- Teacher Docs ---------------- */
function docsAreas({ getStore, S, walletOf }) {
  const order = async (ref) => { const o = await (await getStore()).getOrder(int(ref)); if (!o) throw notFound("Order"); return o; };
  const refundIfPaid = async (o, reason, by) => { if (o.status === "paid") await S.refundOrder(await getStore(), o.id, reason, by); };
  const ownerOf = async (o) => {
    const st = await getStore();
    const c = st.customerById ? await st.customerById(o.customer_id) : null;
    return WR.owner("docs", o.customer_id, c ? `${c.name || "Teacher"} (0${String(c.phone || "").slice(-9)})` : null);
  };
  return {
    docs_refund: {
      async quote(ref) {
        const o = await order(ref);
        if (!["paid", "refunded"].includes(o.status)) throw R.err(409, "Only a paid (or already refunded) order can be refunded.");
        const w = await walletOf();
        if (await walletRefunded(w, "docs", o.id)) throw R.err(409, "This refund is already in the teacher's Doravo wallet.");
        const st = await getStore();
        const c = st.customerById ? await st.customerById(o.customer_id) : null;
        return { amount: Math.ceil(Number(o.amount)), who: c ? `${c.name || "Teacher"} (0${String(c.phone || "").slice(-9)})` : `Teacher ${o.customer_id}`, phone: o.phone || (c && c.phone) || "", title: `order TD${o.id}`, canWallet: !!w, walletLabel: "the teacher's Doravo wallet",
          needsReason: o.status === "paid", note: o.status === "refunded" ? refundedNote(o) : "" };
      },
      async beforeSend(ref, { reason, by }) { await refundIfPaid(await order(ref), reason, by); },
      async toWallet(ref, { reason, by, amount }) {
        const o = await order(ref);
        await refundIfPaid(o, reason, by);
        return creditWallet(await walletOf(), await ownerOf(o), { amount, area: "docs", orderId: o.id, label: `Teacher Docs order TD${o.id}`, reason, by });
      },
      async paid(ref, { receipt, by }) { const st = await getStore(); if (st.audit) await st.audit(by, "order.refund_sent", "order", int(ref), { receipt }); },
    },
  };
}

/* ---------------- Demo schools (half the demo fee back) ---------------- */
function demoAreas({ getStore, S, ctx }) {
  return {
    demo_refund: {
      async quote(ref) {
        const r = await (await getStore()).getSignup(int(ref));
        if (!r) throw notFound("Sign-up");
        if (r.refund_status !== "due") throw R.err(409, r.refund_status === "paid" ? "This refund was recorded already." : "No refund is due for this school.");
        return { amount: Number(r.refund_amount), who: `${r.school_name} (${r.contact_name || "contact"})`, phone: r.phone || "", title: `demo ${r.school_name}`, canWallet: false, needsReason: false };
      },
      async paid(ref, { receipt, by }) { await S.markRefundPaid(await getStore(), int(ref), { receipt, by }, ctx); },
    },
  };
}

/* ---------------- Doravo wallet: money sent back ---------------- */
function walletAreas({ getStore }) {
  const walletOfRef = async (ref) => { const w = await (await getStore()).walletById(int(ref)); if (!w) throw notFound("Wallet"); return w; };
  const ownerOf = (w) => ({ type: w.owner_type, key: w.owner_key });
  return {
    wallet_out: {
      async quote(ref) {
        const w = await walletOfRef(ref);
        if (!(w.balance > 0)) throw R.err(409, "This wallet is empty.");
        const ph = (String(w.owner_name || "").match(/\((0[17]\d{8})\)/) || [])[1] || "";
        return { amount: w.balance, max: w.balance, variableAmount: true, who: w.owner_name || w.owner_key, phone: ph, title: `wallet ${w.id}`, canWallet: false, needsReason: true };
      },
      async beforeSend(ref, { sendout, reason, by, amount }) {
        const w = await walletOfRef(ref);
        const r = await (await getStore()).move(ownerOf(w), { delta: -amount, kind: "withdraw", area: "finance", ref: `sendout:${sendout.id}`, note: `Sent back with M-Pesa: ${reason}`.slice(0, 300), actor: by || "finance", idem: `sendout:${sendout.id}:out` });
        if (!r.ok) throw R.err(409, `The wallet has only ${R.ksh(r.balance)}.`);
      },
      async failed(ref, { sendout }) {
        const st = await getStore();
        if (!(await st.hasKey(`sendout:${sendout.id}:out`))) return;
        const w = await walletOfRef(ref);
        await st.move(ownerOf(w), { delta: Number(sendout.amount), kind: "adjust", area: "finance", ref: `sendout:${sendout.id}`, note: "M-Pesa did not send it: the money is back in the wallet", actor: "M-Pesa", idem: `sendout:${sendout.id}:back` });
      },
      async paid(ref, { receipt, sendout }) { const st = await getStore(); if (st.setReceipt && receipt) await st.setReceipt(`sendout:${sendout.id}:out`, receipt); },
    },
  };
}

/** register every adapter of one group with the service */
function registerAll(group, reg) { const service = require("./service"); for (const [area, a] of Object.entries(group)) service.registerArea(area, a, reg); return group; }

module.exports = { marketAreas, liveAreas, docsAreas, demoAreas, walletAreas, registerAll, refundKey };
