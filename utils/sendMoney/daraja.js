/* =========================================================================
   SEND MONEY OUT WITH M-PESA (update 72): Safaricom Daraja B2C and B2B.
     B2C                 to a phone number           /mpesa/b2c/v3/paymentrequest  (CommandID BusinessPayment)
     B2B Buy Goods       to a till number            /mpesa/b2b/v1/paymentrequest  (CommandID BusinessBuyGoods)
     B2B Pay Bill        to a paybill + account no.  /mpesa/b2b/v1/paymentrequest  (CommandID BusinessPayBill)
     Transaction status  "did it go through?"        /mpesa/transactionstatus/v1/query
   Every call is answered at once with "accepted"; the real result comes later to our ResultURL
   (or the QueueTimeOutURL when M-Pesa gave up waiting).

   Environment (the same Doravo paybill that receives payments, tenant "market"; each key can also be
   given as KEY_MARKET):
     MPESA_ENV, MPESA_CONSUMER_KEY, MPESA_CONSUMER_SECRET, MPESA_SHORTCODE   already set for STK
     MPESA_B2C_SHORTCODE          only if money goes out from a different shortcode (default MPESA_SHORTCODE)
     MPESA_INITIATOR_NAME         the API operator made on the M-Pesa org portal (role "Org B2C API initiator",
                                  and "Org Business Buy Goods / Pay Bill API initiator" for tills / paybills)
     MPESA_SECURITY_CREDENTIAL    that operator's password, encrypted (Daraja portal: "Generate security credential")
       or MPESA_INITIATOR_PASSWORD + MPESA_CERT_PEM (or MPESA_CERT_PATH): we encrypt it with Safaricom's certificate
     MPESA_B2C_COMMAND            BusinessPayment (default) | SalaryPayment | PromotionPayment
     MPESA_B2C_PATH               /mpesa/b2c/v3/paymentrequest (default) — set /mpesa/b2c/v1/paymentrequest for old apps
========================================================================= */
const crypto = require("crypto");
const fs = require("fs");
const { requestJson } = require("../../services/studentFees/providers/http");
const { tenantEnv } = require("../../services/studentFees/util");

const TENANT = "market";
const tokenCache = new Map();

function cfg(tenant = TENANT, env = null) {
  const get = (k, d = "") => (env ? (env[`${k}_${String(tenant).toUpperCase()}`] || env[k] || d) : tenantEnv(tenant, k, d));
  const mode = String(get("MPESA_ENV", "sandbox")).toLowerCase() === "production" ? "production" : "sandbox";
  let cert = get("MPESA_CERT_PEM");
  if (!cert && get("MPESA_CERT_PATH")) { try { cert = fs.readFileSync(get("MPESA_CERT_PATH"), "utf8"); } catch { cert = ""; } }
  return {
    env: mode,
    base: mode === "production" ? "https://api.safaricom.co.ke" : "https://sandbox.safaricom.co.ke",
    key: get("MPESA_CONSUMER_KEY"),
    secret: get("MPESA_CONSUMER_SECRET"),
    shortcode: get("MPESA_B2C_SHORTCODE") || get("MPESA_SHORTCODE"),
    initiator: get("MPESA_INITIATOR_NAME"),
    credential: get("MPESA_SECURITY_CREDENTIAL"),
    password: get("MPESA_INITIATOR_PASSWORD"),
    cert: String(cert || "").replace(/\\n/g, "\n"),
    command: ["BusinessPayment", "SalaryPayment", "PromotionPayment"].includes(get("MPESA_B2C_COMMAND")) ? get("MPESA_B2C_COMMAND") : "BusinessPayment",
    b2cPath: /^\/mpesa\/b2c\/v[13]\/paymentrequest$/.test(get("MPESA_B2C_PATH")) ? get("MPESA_B2C_PATH") : "/mpesa/b2c/v3/paymentrequest",
  };
}

/** The operator's password encrypted with Safaricom's public certificate (RSA, PKCS#1 v1.5), base64. */
function securityCredential(password, certPem) {
  const key = crypto.createPublicKey(certPem);
  return crypto.publicEncrypt({ key, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(String(password))).toString("base64");
}
function credentialOf(c) {
  if (c.credential) return c.credential;
  if (c.password && c.cert) return securityCredential(c.password, c.cert);
  return "";
}

/** What is missing before money can be sent (names only, never values). */
function readiness(tenant = TENANT, env = null) {
  const c = cfg(tenant, env);
  const missing = [];
  if (!c.key) missing.push("MPESA_CONSUMER_KEY");
  if (!c.secret) missing.push("MPESA_CONSUMER_SECRET");
  if (!c.shortcode) missing.push("MPESA_SHORTCODE");
  if (!c.initiator) missing.push("MPESA_INITIATOR_NAME");
  if (!c.credential && !(c.password && c.cert)) missing.push(c.password ? "MPESA_CERT_PEM" : "MPESA_SECURITY_CREDENTIAL");
  let credentialOk = true;
  if (!c.credential && c.password && c.cert) { try { securityCredential(c.password, c.cert); } catch { credentialOk = false; missing.push("MPESA_CERT_PEM (not a valid certificate)"); } }
  return { ready: missing.length === 0 && credentialOk, env: c.env, shortcode: c.shortcode ? `${String(c.shortcode).slice(0, 2)}…${String(c.shortcode).slice(-2)}` : "", missing };
}
const isReady = (tenant = TENANT) => readiness(tenant).ready;

async function getToken(c) {
  const k = `${c.base}|${c.key}`;
  const hit = tokenCache.get(k);
  if (hit && hit.exp > Date.now()) return hit.token;
  const auth = Buffer.from(`${c.key}:${c.secret}`).toString("base64");
  const data = await requestJson(`${c.base}/oauth/v1/generate?grant_type=client_credentials`, { headers: { Authorization: `Basic ${auth}` } });
  const ttl = (Number(data.expires_in) || 3599) - 60;
  tokenCache.set(k, { token: data.access_token, exp: Date.now() + ttl * 1000 });
  return data.access_token;
}

function notReady() { const e = new Error("Sending money with M-Pesa is not set up yet. Doravo needs the initiator name and security credential (see Finance > M-Pesa payouts)."); e.status = 503; return e; }
function accepted(data) {
  if (String(data && data.ResponseCode) !== "0") {
    const e = new Error((data && (data.ResponseDescription || data.errorMessage)) || "M-Pesa did not accept the request.");
    e.status = 400; throw e;
  }
  return { conversationId: String(data.ConversationID || ""), originatorId: String(data.OriginatorConversationID || ""), message: data.ResponseDescription || "Accept the service request successfully." };
}
async function post(c, path, body) {
  const token = await getToken(c);
  return requestJson(`${c.base}${path}`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body, timeoutMs: 30000 });
}

/** B2C: phone is 2547XXXXXXXX / 2541XXXXXXXX. */
async function sendB2C(tenant, { originatorId, phone, amount, remarks, occasion, resultUrl, timeoutUrl, env = null }) {
  const c = cfg(tenant, env);
  if (!readiness(tenant, env).ready) throw notReady();
  const body = {
    OriginatorConversationID: String(originatorId),
    InitiatorName: c.initiator,
    SecurityCredential: credentialOf(c),
    CommandID: c.command,
    Amount: Math.round(Number(amount)),
    PartyA: c.shortcode,
    PartyB: String(phone),
    Remarks: String(remarks || "Doravo refund").slice(0, 100),
    QueueTimeOutURL: timeoutUrl,
    ResultURL: resultUrl,
    Occasion: String(occasion || "").slice(0, 100),
  };
  return accepted(await post(c, c.b2cPath, body));
}

/** B2B: kind "till" (Buy Goods) or "paybill" (Pay Bill, needs the account number). */
async function sendB2B(tenant, { kind, partyB, account, amount, remarks, requester, resultUrl, timeoutUrl, env = null }) {
  const c = cfg(tenant, env);
  if (!readiness(tenant, env).ready) throw notReady();
  const body = {
    Initiator: c.initiator,
    SecurityCredential: credentialOf(c),
    CommandID: kind === "paybill" ? "BusinessPayBill" : "BusinessBuyGoods",
    SenderIdentifierType: "4",
    RecieverIdentifierType: "4",
    Amount: String(Math.round(Number(amount))),
    PartyA: c.shortcode,
    PartyB: String(partyB),
    AccountReference: String(account || "Doravo").slice(0, 13),
    Remarks: String(remarks || "Doravo refund").slice(0, 100),
    QueueTimeOutURL: timeoutUrl,
    ResultURL: resultUrl,
  };
  if (requester) body.Requester = String(requester);
  return accepted(await post(c, "/mpesa/b2b/v1/paymentrequest", body));
}

/** Asks M-Pesa what happened to an earlier payment (by our OriginatorConversationID, or the M-Pesa code). */
async function queryStatus(tenant, { originatorId, transactionId, resultUrl, timeoutUrl, env = null }) {
  const c = cfg(tenant, env);
  if (!readiness(tenant, env).ready) throw notReady();
  const body = {
    Initiator: c.initiator,
    SecurityCredential: credentialOf(c),
    CommandID: "TransactionStatusQuery",
    PartyA: c.shortcode,
    IdentifierType: "4",
    ResultURL: resultUrl,
    QueueTimeOutURL: timeoutUrl,
    Remarks: "Doravo check",
    Occasion: "",
  };
  if (transactionId) body.TransactionID = String(transactionId);
  else body.OriginalConversationID = String(originatorId);
  return accepted(await post(c, "/mpesa/transactionstatus/v1/query", body));
}

/** Result (or timeout) callback → one plain object. */
function parseResult(body) {
  const r = body && (body.Result || body.result);
  if (!r) return null;
  const params = {};
  const list = (r.ResultParameters && r.ResultParameters.ResultParameter) || [];
  for (const p of Array.isArray(list) ? list : [list]) if (p && p.Key) params[p.Key] = p.Value;
  const code = String(r.ResultCode ?? "");
  const receipt = String(params.TransactionReceipt || params.ReceiptNo || r.TransactionID || "").trim().toUpperCase();
  const statusText = params.TransactionStatus ? String(params.TransactionStatus) : "";
  return {
    code,
    ok: code === "0",
    desc: String(r.ResultDesc || ""),
    conversationId: String(r.ConversationID || ""),
    originatorId: String(r.OriginatorConversationID || ""),
    receipt: /^[A-Z0-9]{8,12}$/.test(receipt) && receipt !== "000000000000" ? receipt : "",
    receiverName: String(params.ReceiverPartyPublicName || params.CreditPartyName || "").slice(0, 160),
    amount: params.TransactionAmount != null ? Number(params.TransactionAmount) : params.Amount != null ? Number(params.Amount) : null,
    statusText, // only on a transaction status answer: "Completed", "Failed", ...
    isStatusAnswer: !!(params.TransactionStatus || params.ReceiptNo || params.DebitPartyName),
  };
}

module.exports = { TENANT, cfg, readiness, isReady, securityCredential, sendB2C, sendB2B, queryStatus, parseResult };
