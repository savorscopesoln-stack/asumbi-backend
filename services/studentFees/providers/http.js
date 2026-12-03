/** Small fetch wrapper: JSON in/out, timeout, and readable errors (never logs secrets). */
async function requestJson(url, { method = "GET", headers = {}, body, form, timeoutMs = 20000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const h = { Accept: "application/json", ...headers };
  let payload;
  if (form) {
    h["Content-Type"] = "application/x-www-form-urlencoded";
    payload = new URLSearchParams(form).toString();
  } else if (body !== undefined) {
    h["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, { method, headers: h, body: payload, signal: ctrl.signal });
  } catch (e) {
    const err = new Error(e.name === "AbortError" ? `Timed out calling ${new URL(url).host}` : `Could not reach ${new URL(url).host}: ${e.message}`);
    err.status = 502;
    throw err;
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 500) }; }
  if (!res.ok) {
    const msg =
      (data && (data.errorMessage || data.error_description || data.message || data.error?.message || data.ResponseDescription)) ||
      `HTTP ${res.status}`;
    const err = new Error(String(msg));
    err.status = res.status >= 500 ? 502 : 400;
    err.providerStatus = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

module.exports = { requestJson };
