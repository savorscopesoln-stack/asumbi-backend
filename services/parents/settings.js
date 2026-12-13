/* =========================================================================
   PARENT PORTAL SETTINGS (update 90) — table parent_settings, one row (id = 1).
     portal_on       parents can sign in with their phone (default on)
     messages_on     parents can write to the office / class teacher (default on)
     leave_approval  a long-stay leave request waits for the parent before the school (default off)
     app_first       notices (sent with SMS ticked) and staff replies go by SMS only to parents who have not
                     opened the portal in the last 3 days; off = always by SMS too (default on)
   A school without the table yet gets the defaults.
========================================================================= */
const sql = require("mssql");

const DEFAULTS = Object.freeze({ portal_on: true, messages_on: true, leave_approval: false, app_first: true });
const KEYS = Object.keys(DEFAULTS);

const bit = (v, d) => (v === null || v === undefined ? d : v === true || v === 1 || v === "1" || v === "true");

function shape(row) {
  const out = {};
  for (const k of KEYS) out[k] = bit(row && row[k], DEFAULTS[k]);
  out.updated_at = row && row.updated_at ? new Date(row.updated_at).toISOString() : null;
  out.updated_by_name = (row && row.updated_by_name) || null;
  return out;
}

async function getParentSettings(pool) {
  try {
    const r = await pool.request().query(`SELECT TOP 1 * FROM parent_settings WHERE id = 1`);
    return shape((r.recordset || [])[0]);
  } catch {
    return shape(null);
  }
}

/* Update 95: the Parent portal is its own licensed module ("parents"). When Doravo Finance has not licensed it the
   school's own switch does not matter: the portal counts as off (no sign-in, leave never waits for a parent). */
async function parentsLicensed(pool, tenant) {
  try { return await require("../../utils/tenantModules").isModuleActive(pool, tenant || "default", "parents"); } catch { return true; }
}
async function licensedParentSettings(pool, tenant) {
  const [s, on] = await Promise.all([getParentSettings(pool), parentsLicensed(pool, tenant)]);
  return on ? s : { ...s, portal_on: false, licensed: false };
}

/* Pure: only booleans are accepted; missing keys keep the current value. */
function validateParentSettings(body, current = shape(null)) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const out = { ...current };
  const errors = [];
  for (const k of KEYS) {
    if (b[k] === undefined) continue;
    if (typeof b[k] !== "boolean") errors.push(`${k} must be true or false.`);
    else out[k] = b[k];
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: out };
}

async function saveParentSettings(pool, body, actorName) {
  const current = await getParentSettings(pool);
  const v = validateParentSettings(body, current);
  if (!v.ok) return { status: 400, body: { message: v.errors.join(" "), errors: v.errors } };
  const s = v.value;
  await pool.request()
    .input("po", sql.Bit, s.portal_on ? 1 : 0).input("mo", sql.Bit, s.messages_on ? 1 : 0)
    .input("la", sql.Bit, s.leave_approval ? 1 : 0).input("ns", sql.Bit, s.app_first ? 1 : 0)
    .input("by", sql.NVarChar(200), actorName || null)
    .query(`
      UPDATE parent_settings SET portal_on = @po, messages_on = @mo, leave_approval = @la, app_first = @ns,
             updated_at = GETDATE(), updated_by_name = @by WHERE id = 1;
      IF @@ROWCOUNT = 0
        INSERT INTO parent_settings (id, portal_on, messages_on, leave_approval, app_first, updated_at, updated_by_name)
        VALUES (1, @po, @mo, @la, @ns, GETDATE(), @by);`);
  return { status: 200, body: { message: "Parent portal settings saved", settings: await getParentSettings(pool) } };
}

module.exports = { DEFAULTS, shape, getParentSettings, parentsLicensed, licensedParentSettings, validateParentSettings, saveParentSettings };
