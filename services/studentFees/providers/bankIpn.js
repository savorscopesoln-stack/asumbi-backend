/**
 * Real-time "money arrived" notifications from banks (IPN / webhooks).
 *
 * Each bank posts to /api/student-fees/hooks/<school>/bank-<bankKey>/<token>.
 * The URL token already proves the caller knows our secret; on top of that each adapter
 * checks the bank's own credential (basic auth, HMAC or RSA signature) when configured.
 *
 *  jenga   Equity Bank — Jenga IPN (account credits incl. M-Pesa → 247247 paybill).
 *          Auth: basic auth you set in Jenga HQ → JENGA_IPN_USERNAME / JENGA_IPN_PASSWORD
 *  kcb     KCB Buni — paybill 522522 / account credit notification.
 *          Auth: "Signature" header, RSA-SHA256 over the raw body → KCB_IPN_PUBLIC_KEY (PEM)
 *  coop    Co-op Bank Connect — account credit IPN.
 *          Auth: basic auth → COOP_IPN_USERNAME / COOP_IPN_PASSWORD
 *  generic Any other bank's IPN / host-to-host notification, or an aggregator.
 *          Auth: X-Signature = hex HMAC-SHA256(raw body, FEES_IPN_SECRET_<BANK>) or basic auth
 *          FEES_IPN_USER_<BANK> / FEES_IPN_PASS_<BANK>. Field names are mapped per bank in
 *          Fees ▸ Banks & channels (ipn_field_map), defaulting to our normalized names.
 *
 * Field names follow the banks' published IPN samples; confirm them against the spec your
 * bank gives you when the integration is signed off. Every adapter is tolerant: it looks at
 * several common names, and the generic adapter can be pointed at any field with a map.
 */
const crypto = require("crypto");
const { tenantEnv, checkBasicAuth, safeEqual, toAmount } = require("../util");

/* ---------------- helpers ---------------- */
const pick = (obj, paths) => {
  for (const p of paths) {
    const v = getPath(obj, p);
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
};
function getPath(obj, path) {
  if (!obj || !path) return undefined;
  return String(path).split(".").reduce((o, k) => (o === undefined || o === null ? undefined : o[k]), obj);
}
function toDate(v) {
  if (!v) return new Date();
  if (v instanceof Date) return v;
  const s = String(v).trim();
  if (/^\d{14}$/.test(s)) {
    // YYYYMMDDHHmmss, Kenyan time
    return new Date(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}+03:00`);
  }
  // "2026-11-30 14:22:05" without zone → Kenyan time
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (m) return new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] || "00"}+03:00`);
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}
const str = (v) => (v === undefined || v === null ? null : String(v).trim() || null);

/* ---------------- Equity Jenga ---------------- */
const jenga = {
  verify(req, tenant) {
    const user = tenantEnv(tenant, "JENGA_IPN_USERNAME");
    const pass = tenantEnv(tenant, "JENGA_IPN_PASSWORD");
    if (!user && !pass) return { ok: true, note: "no Jenga basic-auth configured; URL token only" };
    return { ok: checkBasicAuth(req, user, pass) };
  },
  parse(body) {
    const status = String(pick(body, ["transaction.status", "status"]) || "SUCCESS").toUpperCase();
    const type = String(pick(body, ["bank.transactionType", "transactionType"]) || "C").toUpperCase();
    if (status !== "SUCCESS" || !(type === "C" || type === "CREDIT")) return { ignore: true, reason: `status ${status} / type ${type}` };
    const ref = str(pick(body, ["transaction.reference", "bank.reference", "reference"]));
    const amount = toAmount(pick(body, ["transaction.amount", "transaction.orderAmount", "amount"]));
    if (!ref || !amount) return null;
    return {
      provider: "equity",
      channel: "bank_ipn",
      bank_key: "equity",
      provider_ref: ref,
      amount,
      account_ref: str(pick(body, ["transaction.billNumber", "customer.reference", "billNumber"])),
      narration: str(pick(body, ["transaction.remarks", "transaction.additionalInfo", "transaction.paymentMode"])),
      payer_name: str(pick(body, ["customer.name"])),
      payer_phone: str(pick(body, ["customer.mobileNumber"])),
      paid_at: toDate(pick(body, ["transaction.date", "date"])),
      raw: body,
    };
  },
  ack: () => ({ status: 200, body: { responseCode: "OK", message: "Received" } }),
};

/* ---------------- KCB Buni ---------------- */
const kcb = {
  verify(req, tenant) {
    const pem = tenantEnv(tenant, "KCB_IPN_PUBLIC_KEY").replace(/\\n/g, "\n");
    if (!pem) return { ok: true, note: "no KCB public key configured; URL token only" };
    const sig = req.headers["signature"] || req.headers["x-signature"];
    if (!sig || !req.rawBody) return { ok: false };
    try {
      const v = crypto.createVerify("RSA-SHA256");
      v.update(req.rawBody);
      v.end();
      return { ok: v.verify(pem, String(sig), "base64") };
    } catch {
      return { ok: false };
    }
  },
  parse(body) {
    const ref = str(pick(body, ["transactionReference", "TransactionReference", "transactionId"]));
    const amount = toAmount(pick(body, ["transactionAmount", "TransactionAmount", "amount"]));
    if (!ref || !amount) return null;
    return {
      provider: "kcb",
      channel: "bank_ipn",
      bank_key: "kcb",
      provider_ref: ref,
      amount,
      currency: str(pick(body, ["currency"])) || "KES",
      account_ref: str(pick(body, ["customerReference", "billReference", "accountReference"])),
      narration: str(pick(body, ["narration", "channelCode"])),
      payer_name: str(pick(body, ["customerName"])),
      payer_phone: str(pick(body, ["customerMobileNumber", "msisdn"])),
      paid_at: toDate(pick(body, ["timestamp", "transactionDate"])),
      raw: body,
    };
  },
  ack: (body) => ({
    status: 200,
    body: { transactionID: str(pick(body, ["transactionReference", "requestId"])) || "", statusCode: "0", statusMessage: "Notification received" },
  }),
};

/* ---------------- Co-op Bank Connect ---------------- */
const coop = {
  verify(req, tenant) {
    const user = tenantEnv(tenant, "COOP_IPN_USERNAME");
    const pass = tenantEnv(tenant, "COOP_IPN_PASSWORD");
    if (!user && !pass) return { ok: true, note: "no Co-op basic-auth configured; URL token only" };
    return { ok: checkBasicAuth(req, user, pass) };
  },
  parse(body) {
    const event = String(pick(body, ["EventType", "eventType"]) || "CREDIT").toUpperCase();
    if (event !== "CREDIT") return { ignore: true, reason: `event ${event}` };
    const ref = str(pick(body, ["PaymentRef", "TransactionId", "MessageReference", "paymentRef"]));
    const amount = toAmount(pick(body, ["Amount", "amount"]));
    if (!ref || !amount) return null;
    const memo = [pick(body, ["CustMemoLine1", "CustMemo.CustMemoLine1"]), pick(body, ["CustMemoLine2", "CustMemo.CustMemoLine2"]), pick(body, ["CustMemoLine3", "CustMemo.CustMemoLine3"])]
      .filter(Boolean).join(" ");
    return {
      provider: "coop",
      channel: "bank_ipn",
      bank_key: "coop",
      provider_ref: ref,
      amount,
      currency: str(pick(body, ["Currency"])) || "KES",
      account_ref: str(pick(body, ["CustMemoLine1", "CustMemo.CustMemoLine1", "BillRef"])),
      narration: str([pick(body, ["Narration"]), memo].filter(Boolean).join(" · ")),
      payer_name: null,
      payer_phone: null,
      paid_at: toDate(pick(body, ["TransactionDate", "PostingDate", "MessageDateTime"])),
      raw: body,
    };
  },
  ack: (body) => ({ status: 200, body: { MessageReference: str(pick(body, ["MessageReference"])) || "", MessageCode: "0", MessageDescription: "SUCCESS" } }),
};

/* ---------------- Generic (any bank / aggregator) ---------------- */
const DEFAULT_MAP = {
  reference: ["reference", "transactionReference", "transaction_ref", "TransID", "paymentRef", "id"],
  amount: ["amount", "transactionAmount", "TransAmount", "credit"],
  accountRef: ["accountRef", "account_reference", "billRef", "BillRefNumber", "customerReference"],
  narration: ["narration", "description", "remarks", "details"],
  payerName: ["payerName", "customerName", "name"],
  payerPhone: ["payerPhone", "msisdn", "phone", "customerMobileNumber"],
  paidAt: ["paidAt", "timestamp", "transactionDate", "date", "TransTime"],
  direction: ["direction", "type", "transactionType", "EventType"],
};
const generic = {
  verify(req, tenant, bankKey) {
    const K = String(bankKey).toUpperCase();
    const secret = tenantEnv(tenant, `FEES_IPN_SECRET_${K}`);
    const user = tenantEnv(tenant, `FEES_IPN_USER_${K}`);
    const pass = tenantEnv(tenant, `FEES_IPN_PASS_${K}`);
    if (secret) {
      const sig = String(req.headers["x-signature"] || req.headers["x-hub-signature-256"] || "").replace(/^sha256=/, "");
      const want = crypto.createHmac("sha256", secret).update(req.rawBody || "").digest("hex");
      return { ok: safeEqual(sig.toLowerCase(), want) };
    }
    if (user || pass) return { ok: checkBasicAuth(req, user, pass) };
    return { ok: true, note: `no FEES_IPN_SECRET_${K} / basic auth configured; URL token only` };
  },
  parse(body, bankKey, fieldMap) {
    const map = { ...DEFAULT_MAP };
    if (fieldMap && typeof fieldMap === "object") {
      for (const [k, v] of Object.entries(fieldMap)) if (v) map[k] = [String(v)];
    }
    const dir = String(pick(body, map.direction) || "CREDIT").toUpperCase();
    if (/^(D|DR|DEBIT|OUT)$/.test(dir)) return { ignore: true, reason: "debit" };
    const ref = str(pick(body, map.reference));
    const amount = toAmount(pick(body, map.amount));
    if (!ref || !amount || amount <= 0) return null;
    return {
      provider: bankKey,
      channel: "bank_ipn",
      bank_key: bankKey,
      provider_ref: ref,
      amount,
      account_ref: str(pick(body, map.accountRef)),
      narration: str(pick(body, map.narration)),
      payer_name: str(pick(body, map.payerName)),
      payer_phone: str(pick(body, map.payerPhone)),
      paid_at: toDate(pick(body, map.paidAt)),
      raw: body,
    };
  },
  ack: () => ({ status: 200, body: { status: "received" } }),
};

const ADAPTERS = { jenga, kcb, coop, generic };
module.exports = { ADAPTERS, DEFAULT_MAP, getPath, toDate };
