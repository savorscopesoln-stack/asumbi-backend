/**
 * Pesapal (API 3.0) — cards (Visa/Mastercard from any bank), bank checkout and mobile money
 * on one hosted payment page. Optional: the module works without it.
 *
 * Environment (per school: append _<TENANT>):
 *   PESAPAL_ENV              sandbox | production   (default sandbox)
 *   PESAPAL_CONSUMER_KEY
 *   PESAPAL_CONSUMER_SECRET
 *   PESAPAL_IPN_ID           optional — registered automatically on first use and cached in memory
 */
const { requestJson } = require("./http");
const { tenantEnv } = require("../util");

const tokenCache = new Map();
const ipnCache = new Map();

function cfg(tenant) {
  const env = tenantEnv(tenant, "PESAPAL_ENV", "sandbox").toLowerCase();
  return {
    base: env === "production" ? "https://pay.pesapal.com/v3" : "https://cybqa.pesapal.com/pesapalv3",
    key: tenantEnv(tenant, "PESAPAL_CONSUMER_KEY"),
    secret: tenantEnv(tenant, "PESAPAL_CONSUMER_SECRET"),
    ipnId: tenantEnv(tenant, "PESAPAL_IPN_ID"),
  };
}
const isConfigured = (tenant) => {
  const c = cfg(tenant);
  return !!(c.key && c.secret);
};

async function getToken(tenant) {
  const hit = tokenCache.get(tenant);
  if (hit && hit.exp > Date.now()) return hit.token;
  const c = cfg(tenant);
  const data = await requestJson(`${c.base}/api/Auth/RequestToken`, {
    method: "POST",
    body: { consumer_key: c.key, consumer_secret: c.secret },
  });
  if (!data || !data.token) throw Object.assign(new Error(data?.error?.message || "Pesapal sign-in failed"), { status: 502 });
  tokenCache.set(tenant, { token: data.token, exp: Date.now() + 4 * 60 * 1000 }); // tokens last 5 minutes
  return data.token;
}

async function ensureIpn(tenant, ipnUrl) {
  const c = cfg(tenant);
  if (c.ipnId) return c.ipnId;
  const cached = ipnCache.get(`${tenant}|${ipnUrl}`);
  if (cached) return cached;
  const token = await getToken(tenant);
  const data = await requestJson(`${c.base}/api/URLSetup/RegisterIPN`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: { url: ipnUrl, ipn_notification_type: "GET" },
  });
  if (!data || !data.ipn_id) throw Object.assign(new Error("Pesapal did not register the notification URL"), { status: 502 });
  ipnCache.set(`${tenant}|${ipnUrl}`, data.ipn_id);
  return data.ipn_id;
}

/** Creates the hosted checkout. Returns { orderTrackingId, redirectUrl }. */
async function submitOrder(tenant, { merchantRef, amount, description, callbackUrl, ipnUrl, email, phone, firstName, lastName }) {
  if (!isConfigured(tenant)) throw Object.assign(new Error("Card payments are not set up for this school yet."), { status: 503 });
  const c = cfg(tenant);
  const notificationId = await ensureIpn(tenant, ipnUrl);
  const token = await getToken(tenant);
  const data = await requestJson(`${c.base}/api/Transactions/SubmitOrderRequest`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: {
      id: merchantRef,
      currency: "KES",
      amount: Number(amount),
      description: String(description || "School fees").slice(0, 100),
      callback_url: callbackUrl,
      notification_id: notificationId,
      billing_address: {
        email_address: email || undefined,
        phone_number: phone || undefined,
        first_name: firstName || undefined,
        last_name: lastName || undefined,
      },
    },
  });
  if (!data || !data.redirect_url) {
    throw Object.assign(new Error(data?.error?.message || "Pesapal did not return a payment page"), { status: 502 });
  }
  return { orderTrackingId: data.order_tracking_id, redirectUrl: data.redirect_url };
}

/**
 * Returns { state: "success"|"failed"|"reversed"|"pending", amount, confirmationCode, method, description }.
 * status_code: 0 invalid, 1 completed, 2 failed, 3 reversed.
 */
async function getStatus(tenant, orderTrackingId) {
  const c = cfg(tenant);
  const token = await getToken(tenant);
  const data = await requestJson(
    `${c.base}/api/Transactions/GetTransactionStatus?orderTrackingId=${encodeURIComponent(orderTrackingId)}`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const code = Number(data?.status_code);
  const state = code === 1 ? "success" : code === 2 ? "failed" : code === 3 ? "reversed" : "pending";
  return {
    state,
    amount: Number(data?.amount) || null,
    confirmationCode: data?.confirmation_code || null,
    method: data?.payment_method || null,
    account: data?.payment_account || null,
    description: data?.payment_status_description || data?.description || "",
    merchantRef: data?.merchant_reference || null,
    paidAt: data?.created_date ? new Date(data.created_date) : new Date(),
  };
}

module.exports = { cfg, isConfigured, submitOrder, getStatus };
