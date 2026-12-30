/**
 * Safaricom Daraja (M-Pesa) — the school's own paybill or till.
 *
 *  • STK push ("Lipa na M-Pesa Online"): the student types their number, a PIN prompt
 *    appears on the phone, Safaricom calls our STK callback with the receipt.
 *  • C2B: someone pays the paybill from the M-Pesa menu with the admission number as the
 *    account number; Safaricom calls our confirmation URL.
 *
 * Environment (per school: append _<TENANT>, e.g. MPESA_SHORTCODE_ERIGI):
 *   MPESA_ENV              sandbox | production            (default sandbox)
 *   MPESA_CONSUMER_KEY     Daraja app consumer key
 *   MPESA_CONSUMER_SECRET  Daraja app consumer secret
 *   MPESA_SHORTCODE        paybill number (or the till's store/HO number for Buy Goods)
 *   MPESA_PASSKEY          Lipa na M-Pesa Online passkey
 *   MPESA_TYPE             paybill | till                    (default paybill)
 *   MPESA_TILL             till number (only when MPESA_TYPE=till)
 *
 * NOTE: Daraja rejects callback URLs containing words like "mpesa"/"safaricom", which is why
 * our hook paths are /hooks/<school>/stk, /c2b-validate and /c2b-confirm.
 */
const crypto = require("crypto");
const { requestJson } = require("./http");
const { tenantEnv } = require("../util");
const SS = require("../../../utils/systemSettings");

const tokenCache = new Map(); // tenant → { token, exp }

function cfg(tenant) {
  const env = tenantEnv(tenant, "MPESA_ENV", "sandbox").toLowerCase();
  return {
    base: env === "production" ? "https://api.safaricom.co.ke" : "https://sandbox.safaricom.co.ke",
    env,
    key: tenantEnv(tenant, "MPESA_CONSUMER_KEY"),
    secret: tenantEnv(tenant, "MPESA_CONSUMER_SECRET"),
    shortcode: tenantEnv(tenant, "MPESA_SHORTCODE"),
    passkey: tenantEnv(tenant, "MPESA_PASSKEY"),
    type: tenantEnv(tenant, "MPESA_TYPE", "paybill").toLowerCase() === "till" ? "till" : "paybill",
    till: tenantEnv(tenant, "MPESA_TILL"),
  };
}

function isConfigured(tenant) {
  const c = cfg(tenant);
  return !!(c.key && c.secret && c.shortcode && c.passkey && (c.type === "paybill" || c.till));
}

async function getToken(tenant) {
  await SS.warmTenantIfStale(tenant); // pick up values typed into Finance > Settings & keys
  const c = cfg(tenant);
  // Cache per credentials fingerprint, so saving new keys takes effect at once.
  const fp = crypto.createHash("sha256").update(`${c.base}|${c.key}|${c.secret}`).digest("hex").slice(0, 16);
  const cacheKey = `${tenant}|${fp}`;
  const hit = tokenCache.get(cacheKey);
  if (hit && hit.exp > Date.now()) return hit.token;
  const auth = Buffer.from(`${c.key}:${c.secret}`).toString("base64");
  const data = await requestJson(`${c.base}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${auth}` },
  });
  const ttl = (Number(data.expires_in) || 3599) - 60;
  tokenCache.set(cacheKey, { token: data.access_token, exp: Date.now() + ttl * 1000 });
  return data.access_token;
}

/** Daraja timestamps are Kenyan local time (EAT, UTC+3): YYYYMMDDHHmmss */
function darajaTimestamp(d = new Date()) {
  const t = new Date(d.getTime() + 3 * 3600 * 1000).toISOString();
  return t.slice(0, 19).replace(/[-:T]/g, "");
}
/** 20261130143005 (EAT) → Date */
function parseDarajaTime(v) {
  const s = String(v || "");
  if (!/^\d{14}$/.test(s)) return new Date();
  const iso = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}+03:00`;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

function password(c, ts) {
  return Buffer.from(`${c.shortcode}${c.passkey}${ts}`).toString("base64");
}

/**
 * Sends the PIN prompt. Amount must be whole shillings (M-Pesa has no cents).
 * Returns { merchantRequestId, checkoutRequestId, customerMessage }.
 */
async function stkPush(tenant, { phone, amount, accountRef, description, callbackUrl }) {
  await SS.warmTenantIfStale(tenant);
  const c = cfg(tenant);
  if (!isConfigured(tenant)) {
    const e = new Error("M-Pesa is not set up for this school yet.");
    e.status = 503;
    throw e;
  }
  const ts = darajaTimestamp();
  const body = {
    BusinessShortCode: c.shortcode,
    Password: password(c, ts),
    Timestamp: ts,
    TransactionType: c.type === "till" ? "CustomerBuyGoodsOnline" : "CustomerPayBillOnline",
    Amount: Math.round(amount),
    PartyA: phone,
    PartyB: c.type === "till" ? c.till : c.shortcode,
    PhoneNumber: phone,
    CallBackURL: callbackUrl,
    AccountReference: String(accountRef || "FEES").slice(0, 12),
    TransactionDesc: String(description || "School fees").slice(0, 13),
  };
  const token = await getToken(tenant);
  const data = await requestJson(`${c.base}/mpesa/stkpush/v1/processrequest`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body,
  });
  if (String(data.ResponseCode) !== "0") {
    const e = new Error(data.ResponseDescription || "M-Pesa did not accept the request");
    e.status = 400;
    throw e;
  }
  return {
    merchantRequestId: data.MerchantRequestID,
    checkoutRequestId: data.CheckoutRequestID,
    customerMessage: data.CustomerMessage,
  };
}

/**
 * Asks Safaricom what happened to an STK push (used when the callback is late).
 * Returns { state: "pending" | "success" | "failed" | "cancelled", resultCode, resultDesc }.
 * A success here carries no receipt number, so the payment itself is only recorded from the
 * callback (or C2B / statement import) — never from a query.
 */
async function stkQuery(tenant, checkoutRequestId) {
  const c = cfg(tenant);
  const ts = darajaTimestamp();
  const token = await getToken(tenant);
  try {
    const data = await requestJson(`${c.base}/mpesa/stkpushquery/v1/query`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: { BusinessShortCode: c.shortcode, Password: password(c, ts), Timestamp: ts, CheckoutRequestID: checkoutRequestId },
    });
    return classifyResult(data.ResultCode, data.ResultDesc);
  } catch (e) {
    // "The transaction is being processed" comes back as an HTTP 500 with errorCode 500.001.1001.
    const code = e.data && e.data.errorCode;
    if (code === "500.001.1001" || /being processed/i.test(e.message)) return { state: "pending", resultCode: null, resultDesc: "Waiting for the PIN" };
    throw e;
  }
}

function classifyResult(code, desc) {
  const c = String(code);
  if (c === "0") return { state: "success", resultCode: c, resultDesc: desc || "Paid" };
  if (c === "1032") return { state: "cancelled", resultCode: c, resultDesc: "You cancelled the M-Pesa prompt." };
  if (c === "1037") return { state: "failed", resultCode: c, resultDesc: "The phone could not be reached or the prompt timed out." };
  if (c === "1") return { state: "failed", resultCode: c, resultDesc: "Not enough money in M-Pesa for this payment." };
  if (c === "2001") return { state: "failed", resultCode: c, resultDesc: "Wrong M-Pesa PIN entered." };
  if (c === "1019") return { state: "failed", resultCode: c, resultDesc: "The prompt expired before it was answered." };
  if (c === "1025" || c === "9999") return { state: "failed", resultCode: c, resultDesc: "M-Pesa could not send the prompt. Try again." };
  return { state: "failed", resultCode: c, resultDesc: desc || "M-Pesa payment failed." };
}

/** STK callback body → normalized result */
function parseStkCallback(body) {
  const cb = body && body.Body && body.Body.stkCallback;
  if (!cb || !cb.CheckoutRequestID) return null;
  const items = {};
  for (const it of (cb.CallbackMetadata && cb.CallbackMetadata.Item) || []) items[it.Name] = it.Value;
  const outcome = classifyResult(cb.ResultCode, cb.ResultDesc);
  return {
    checkoutRequestId: cb.CheckoutRequestID,
    merchantRequestId: cb.MerchantRequestID,
    ...outcome,
    receipt: items.MpesaReceiptNumber ? String(items.MpesaReceiptNumber) : null,
    amount: items.Amount !== undefined ? Number(items.Amount) : null,
    phone: items.PhoneNumber ? String(items.PhoneNumber) : null,
    paidAt: items.TransactionDate ? parseDarajaTime(items.TransactionDate) : new Date(),
  };
}

/** C2B confirmation body → normalized payment (MSISDN is masked by Safaricom; names may be partial). */
function parseC2B(body) {
  if (!body || !body.TransID) return null;
  const name = [body.FirstName, body.MiddleName, body.LastName].filter(Boolean).join(" ").trim();
  return {
    provider: "mpesa",
    channel: "mpesa_c2b",
    bank_key: null,
    provider_ref: String(body.TransID),
    amount: Number(body.TransAmount),
    account_ref: body.BillRefNumber ? String(body.BillRefNumber).trim() : null,
    narration: [body.TransactionType, body.BillRefNumber].filter(Boolean).join(" · "),
    payer_name: name || null,
    payer_phone: /^\d{12}$/.test(String(body.MSISDN || "")) ? String(body.MSISDN) : null,
    paid_at: parseDarajaTime(body.TransTime),
    raw: body,
  };
}

/** One-off per shortcode: tells Safaricom where to send C2B payments. Admin button in Banks & channels. */
async function registerC2BUrls(tenant, { confirmationUrl, validationUrl }) {
  const c = cfg(tenant);
  if (!isConfigured(tenant)) {
    const e = new Error("M-Pesa is not set up for this school yet.");
    e.status = 503;
    throw e;
  }
  const token = await getToken(tenant);
  return requestJson(`${c.base}/mpesa/c2b/v1/registerurl`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: {
      ShortCode: c.type === "till" ? c.till : c.shortcode,
      ResponseType: "Completed", // if our server is down, Safaricom completes the payment anyway
      ConfirmationURL: confirmationUrl,
      ValidationURL: validationUrl,
    },
  });
}

module.exports = {
  cfg,
  isConfigured,
  stkPush,
  stkQuery,
  parseStkCallback,
  parseC2B,
  registerC2BUrls,
  classifyResult,
  darajaTimestamp,
  parseDarajaTime,
  _tokenCache: tokenCache,
};
