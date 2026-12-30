const sql = require("mssql");
const SS = require("../utils/systemSettings");
const mpesa = require("../services/studentFees/providers/mpesa");

/* =========================================================================
   FINANCE DESK — HEALTH & WEBHOOKS
   "Are the schools' databases up, and are the M-Pesa prompts completing?"
   One screen: server facts, every tenant database pinged with its latency,
   STK intents stuck pending more than 5 minutes (with a Safaricom re-check
   / retry), sign-in failure counts from the link audit, and the
   Settings & keys change history. Mounted in routes/finance.js behind
   protect + financeOnly.
========================================================================= */

async function homePool(req) {
  if (req.healthPool) return req.healthPool;
  return SS.homePool();
}

const withTimeout = (p, ms) => Promise.race([
  p,
  new Promise((_, rej) => setTimeout(() => rej(new Error(`timed out after ${ms}ms`)), ms)),
]);

async function defaultPing(tenant) {
  const { getPool } = require("../config/db");
  const t0 = Date.now();
  const pool = await withTimeout(getPool(tenant), 2500);
  await withTimeout(pool.request().query(`SELECT 1 AS ok`), 2500);
  return { ok: true, ms: Date.now() - t0 };
}

async function tenantPoolOf(req, tenant) {
  if (req.tenantPool) return req.tenantPool(tenant);
  const { getPool } = require("../config/db");
  return getPool(tenant);
}

async function stuckIntents(req, tenant) {
  try {
    const pool = await tenantPoolOf(req, tenant);
    const r = await pool.request().query(`
      SELECT TOP 20 id, student_id, amount, channel, status, provider_request_id, result_desc, created_at
      FROM fee_payment_intents
      WHERE status = 'pending' AND created_at < DATEADD(MINUTE, -5, SYSUTCDATETIME())
      ORDER BY created_at ASC`);
    return { available: true, rows: r.recordset || [] };
  } catch (e) {
    return { available: false, rows: [], error: String(e.message || e).slice(0, 160) };
  }
}

async function getOverview(req, res) {
  try {
    const pool = await homePool(req);
    await SS.ensureSettingsSchema(pool);
    let tenantKeys = [];
    try { tenantKeys = req.tenantKeys || require("../config/db").listTenantKeys(); } catch { tenantKeys = req.tenantKeys || []; }
    tenantKeys = [...new Set((tenantKeys || []).map((t) => String(t).toLowerCase()))].slice(0, 80);

    const pingFn = req.pingTenant || defaultPing;
    const tenants = await Promise.all(tenantKeys.map(async (tenant) => {
      let ping;
      try { ping = await pingFn(tenant); }
      catch (e) { ping = { ok: false, ms: null, error: String(e.message || e).slice(0, 160) }; }
      const stuck = ping.ok ? await stuckIntents(req, tenant) : { available: false, rows: [] };
      return { tenant, ok: !!ping.ok, ms: ping.ms ?? null, error: ping.error || null, stuck: stuck.rows, stuckAvailable: stuck.available };
    }));

    const [auditR, linkR, countsR] = await Promise.all([
      pool.request().query(`SELECT TOP 30 id, tenant_key, setting_key, action, changed_by, created_at FROM doravo_settings_audit ORDER BY id DESC`),
      pool.request().query(`SELECT event_type, COUNT(*) AS n FROM doravo_link_audit WHERE created_at > DATEADD(HOUR, -24, SYSUTCDATETIME()) GROUP BY event_type`).catch(() => ({ recordset: [] })),
      pool.request().query(`SELECT (SELECT COUNT(*) FROM doravo_settings) AS settingsSaved, (SELECT COUNT(*) FROM doravo_link_audit WHERE created_at > DATEADD(HOUR, -24, SYSUTCDATETIME())) AS linkEvents24h`),
    ]);
    const link24 = {};
    for (const row of linkR.recordset || []) link24[row.event_type] = Number(row.n || 0);
    const t0 = countsR.recordset[0] || {};

    return res.json({
      success: true,
      server: {
        uptimeSec: Math.round(process.uptime()),
        node: process.version,
        memoryMB: Math.round(process.memoryUsage().rss / 1048576),
        now: new Date().toISOString(),
      },
      tenants,
      summary: {
        tenantsUp: tenants.filter((t) => t.ok).length,
        tenantsDown: tenants.filter((t) => !t.ok).length,
        stuckCount: tenants.reduce((s, t) => s + (t.stuck ? t.stuck.length : 0), 0),
        settingsSaved: Number(t0.settingsSaved || 0),
        linkEvents24h: Number(t0.linkEvents24h || 0),
        failedLogins24h: (link24["login.failed"] || 0) + (link24["login.denied"] || 0),
      },
      linkAudit24h: link24,
      settingsAudit: auditR.recordset || [],
    });
  } catch (err) {
    console.error("[health] overview failed:", err.message);
    return res.status(500).json({ success: false, message: "Could not load the health overview" });
  }
}

/* Re-ask Safaricom about one stuck STK intent and settle its status.
   A query can prove cancelled/failed; a success still needs the callback
   for the receipt, so the intent is flagged for the school to confirm. */
async function retryStk(req, res) {
  try {
    const body = req.body || {};
    const tenant = SS.normTenant(body.tenant || "default");
    const intentId = Number(body.intentId);
    if (!Number.isInteger(intentId) || intentId <= 0) return res.status(400).json({ success: false, message: "Choose the stuck payment first." });
    const pool = await tenantPoolOf(req, tenant);
    const r = await pool.request().input("id", sql.Int, intentId)
      .query(`SELECT id, student_id, amount, status, provider_request_id FROM fee_payment_intents WHERE id = @id`);
    const intent = (r.recordset || [])[0];
    if (!intent) return res.status(404).json({ success: false, message: "That payment intent no longer exists for this school." });
    if (intent.status !== "pending") return res.status(409).json({ success: false, message: `This payment is already ${intent.status} — nothing to retry.` });
    if (!intent.provider_request_id) return res.status(400).json({ success: false, message: "This intent has no M-Pesa checkout id to ask Safaricom about." });

    const queryFn = req.stkQuery || ((t, id) => mpesa.stkQuery(t, id));
    const q = await queryFn(tenant, intent.provider_request_id);
    let status = "pending";
    let desc = q.resultDesc || "";
    if (q.state === "cancelled" || q.state === "failed") {
      status = q.state;
    } else if (q.state === "success") {
      desc = "Paid on the phone, but M-Pesa's confirmation callback is missing. Ask the school to confirm the receipt on their M-Pesa statement, then allocate it.";
    } else {
      desc = `Still waiting for the PIN (re-checked ${new Date().toLocaleTimeString("en-GB")}).`;
    }
    await pool.request()
      .input("id", sql.Int, intentId)
      .input("s", sql.NVarChar(16), status)
      .input("d", sql.NVarChar(300), desc.slice(0, 300))
      .query(`UPDATE fee_payment_intents SET status = @s, result_desc = @d, updated_at = SYSUTCDATETIME() WHERE id = @id AND status = 'pending'`);
    return res.json({
      success: true, state: status, resultDesc: desc,
      message: status === "success" || status === "pending" ? desc : `Safaricom says this prompt ${status === "cancelled" ? "was cancelled" : "failed"}: ${desc}`,
    });
  } catch (err) {
    const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 502;
    if (status >= 500) console.error("[health] stk retry failed:", err.message);
    return res.status(status).json({ success: false, message: status >= 500 ? `Safaricom could not be asked right now: ${String(err.message || err).slice(0, 200)}` : err.message });
  }
}

module.exports = { getOverview, retryStk };
