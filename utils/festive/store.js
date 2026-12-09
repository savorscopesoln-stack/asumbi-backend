/* Festive themes (update 51): where Doravo Finance's festive settings are kept.
   One small key-value table in the platform database (the same database as Teacher Docs and the marketplace). */
const SCHEMA = `IF OBJECT_ID(N'pf_festive', N'U') IS NULL
  CREATE TABLE pf_festive (store_key NVARCHAR(40) NOT NULL PRIMARY KEY, value NVARCHAR(MAX) NULL, updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME())`;

const ensured = new WeakSet();
async function ensureFestiveSchema(pool) {
  if (ensured.has(pool)) return;
  await pool.request().query(SCHEMA);
  ensured.add(pool);
}

const parse = (v, dflt) => { try { return v ? JSON.parse(v) : dflt; } catch { return dflt; } };

function sqlStore(pool) {
  const sql = require("mssql");
  const get = async (k, dflt) => parse((await pool.request().input("k", sql.NVarChar(40), k).query("SELECT value FROM pf_festive WHERE store_key = @k")).recordset[0]?.value, dflt);
  const put = async (k, v) => pool.request().input("k", sql.NVarChar(40), k).input("v", sql.NVarChar(sql.MAX), JSON.stringify(v)).query(`
    IF EXISTS (SELECT 1 FROM pf_festive WHERE store_key = @k) UPDATE pf_festive SET value = @v, updated_at = SYSUTCDATETIME() WHERE store_key = @k
    ELSE INSERT INTO pf_festive (store_key, value) VALUES (@k, @v)`);
  return {
    getSettings: () => get("settings", {}),
    saveSettings: (v) => put("settings", v),
    getAudit: () => get("audit", []),
    saveAudit: (v) => put("audit", v),
  };
}

function memoryStore(init = {}) {
  const st = { settings: init.settings || {}, audit: [] };
  const copy = (v) => JSON.parse(JSON.stringify(v));
  return {
    async getSettings() { return copy(st.settings); },
    async saveSettings(v) { st.settings = copy(v); },
    async getAudit() { return copy(st.audit); },
    async saveAudit(v) { st.audit = copy(v); },
  };
}

module.exports = { SCHEMA, ensureFestiveSchema, sqlStore, memoryStore };
