/* =========================================================================
   WELFARE SETTINGS (update 90) — one row (id = 1) in `welfare_settings`.
     pickup_mode      'off' | 'long_emergency' | 'all'   which leaves need a pick-up check at the gate
                      (a code the parent gets by SMS, or the collector's ID details). Default 'off'.
     summary_on       daily summary to the principal / administrators (in-app; SMS when phones are set)
     summary_hour     hour of day (Africa/Nairobi, 0-23) the summary is sent; default 18
     summary_phones   up to 3 phone numbers for the SMS copy, comma separated
     summary_last_date  'YYYY-MM-DD' of the last summary sent (claimed atomically, so it goes once a day)
========================================================================= */
const sql = require("mssql");

const PICKUP_MODES = ["off", "long_emergency", "all"];
const DEFAULTS = Object.freeze({ pickup_mode: "off", summary_on: false, summary_hour: 18, summary_phones: [] });

function shape(row) {
  if (!row) return { ...DEFAULTS, summary_phones: [], updated_at: null, updated_by_name: null };
  const hour = Number(row.summary_hour);
  return {
    pickup_mode: PICKUP_MODES.includes(row.pickup_mode) ? row.pickup_mode : "off",
    summary_on: !!row.summary_on,
    summary_hour: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 18,
    summary_phones: String(row.summary_phones || "").split(",").map((p) => p.trim()).filter(Boolean),
    updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    updated_by_name: row.updated_by_name || null,
  };
}

async function getSettings(pool) {
  try {
    const r = await pool.request().query(`SELECT TOP 1 * FROM welfare_settings WHERE id = 1`);
    return shape((r.recordset || [])[0]);
  } catch {
    return shape(null); // table not created yet: everything off
  }
}

/* Pure: request body -> clean values or errors. Missing keys keep the current value. */
function validateSettings(body, current = shape(null)) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const errors = [];
  const out = { ...current };
  if (b.pickup_mode !== undefined) {
    if (!PICKUP_MODES.includes(b.pickup_mode)) errors.push("Pick-up check must be off, long-stay and emergency leave, or all leave.");
    else out.pickup_mode = b.pickup_mode;
  }
  if (b.summary_on !== undefined) out.summary_on = b.summary_on === true || b.summary_on === "true" || b.summary_on === 1;
  if (b.summary_hour !== undefined) {
    const h = Number(b.summary_hour);
    if (!Number.isInteger(h) || h < 0 || h > 23) errors.push("Summary time must be an hour from 0 to 23.");
    else out.summary_hour = h;
  }
  if (b.summary_phones !== undefined) {
    const { normalizeKePhone } = require("../studentFees/util");
    const list = (Array.isArray(b.summary_phones) ? b.summary_phones : String(b.summary_phones || "").split(","))
      .map((p) => String(p || "").trim()).filter(Boolean);
    if (list.length > 3) errors.push("Up to 3 phone numbers for the summary SMS.");
    const bad = list.filter((p) => !normalizeKePhone(p));
    if (bad.length) errors.push(`Not a valid Kenyan phone number: ${bad.join(", ")}.`);
    if (!bad.length && list.length <= 3) out.summary_phones = [...new Set(list.map((p) => "0" + normalizeKePhone(p).slice(3)))];
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: out };
}

async function saveSettings(pool, body, actorName) {
  const current = await getSettings(pool);
  const v = validateSettings(body, current);
  if (!v.ok) return { status: 400, body: { message: v.errors.join(" "), errors: v.errors } };
  const s = v.value;
  await pool.request()
    .input("pm", sql.NVarChar(20), s.pickup_mode)
    .input("so", sql.Bit, s.summary_on ? 1 : 0)
    .input("sh", sql.Int, s.summary_hour)
    .input("sp", sql.NVarChar(200), s.summary_phones.join(",") || null)
    .input("by", sql.NVarChar(200), actorName || null)
    .query(`
      UPDATE welfare_settings SET pickup_mode = @pm, summary_on = @so, summary_hour = @sh, summary_phones = @sp,
             updated_at = GETDATE(), updated_by_name = @by WHERE id = 1;
      IF @@ROWCOUNT = 0
        INSERT INTO welfare_settings (id, pickup_mode, summary_on, summary_hour, summary_phones, updated_at, updated_by_name)
        VALUES (1, @pm, @so, @sh, @sp, GETDATE(), @by);`);
  return { status: 200, body: { message: "Settings saved", settings: await getSettings(pool) } };
}

module.exports = { PICKUP_MODES, DEFAULTS, shape, getSettings, validateSettings, saveSettings };
