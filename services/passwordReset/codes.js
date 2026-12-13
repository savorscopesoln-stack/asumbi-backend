/* Forgot-password codes (update 96): where they are kept.
   School accounts: in the school's own database. Doravo's portals: in Doravo's own database (catalog tenant).
   Only a keyed hash of the code is stored, never the code itself. */
const sql = require("mssql");

const SCHEMA = `IF OBJECT_ID('password_reset_codes', 'U') IS NULL
BEGIN
  CREATE TABLE password_reset_codes (id INT IDENTITY(1,1) PRIMARY KEY, key_hash CHAR(64) NOT NULL, portal NVARCHAR(10) NOT NULL,
    source NVARCHAR(12) NOT NULL, account_ref NVARCHAR(40) NOT NULL, channel NVARCHAR(10) NOT NULL, to_masked NVARCHAR(80) NULL,
    code_hash CHAR(64) NOT NULL, expires_at DATETIME2 NOT NULL, attempts INT NOT NULL CONSTRAINT DF_prc_attempts DEFAULT 0,
    used_at DATETIME2 NULL, created_at DATETIME2 NOT NULL CONSTRAINT DF_prc_created DEFAULT SYSUTCDATETIME(), ip NVARCHAR(64) NULL);
  CREATE UNIQUE INDEX UX_prc_key ON password_reset_codes (key_hash);
  CREATE INDEX IX_prc_account ON password_reset_codes (portal, source, account_ref, created_at);
END`;

const ready = new WeakMap();
function sqlCodes(pool) {
  const ensure = () => {
    if (!ready.has(pool)) ready.set(pool, pool.request().batch(SCHEMA).catch((e) => { ready.delete(pool); throw e; }));
    return ready.get(pool);
  };
  const acct = (r, a) => r.input("portal", sql.NVarChar(10), a.portal).input("source", sql.NVarChar(12), a.source).input("ref", sql.NVarChar(40), String(a.ref));
  return {
    async recent(a) {
      await ensure();
      const r = await acct(pool.request(), a).query(`SELECT TOP 10 created_at FROM password_reset_codes
        WHERE portal = @portal AND source = @source AND account_ref = @ref AND created_at > DATEADD(hour, -24, SYSUTCDATETIME()) ORDER BY id DESC`);
      return r.recordset;
    },
    async add(a, row) {
      await ensure();
      // a new code replaces any older one for this account
      await acct(pool.request(), a).query(`UPDATE password_reset_codes SET used_at = SYSUTCDATETIME()
        WHERE portal = @portal AND source = @source AND account_ref = @ref AND used_at IS NULL`);
      await acct(pool.request(), a)
        .input("k", sql.Char(64), row.keyHash).input("c", sql.Char(64), row.codeHash).input("ch", sql.NVarChar(10), row.channel)
        .input("to", sql.NVarChar(80), row.toMasked || null).input("x", sql.DateTime2, row.expiresAt).input("ip", sql.NVarChar(64), row.ip || null)
        .query(`INSERT INTO password_reset_codes (key_hash, portal, source, account_ref, channel, to_masked, code_hash, expires_at, ip)
          VALUES (@k, @portal, @source, @ref, @ch, @to, @c, @x, @ip)`);
    },
    async byKey(keyHash) {
      await ensure();
      const r = await pool.request().input("k", sql.Char(64), keyHash).query(`SELECT TOP 1 * FROM password_reset_codes WHERE key_hash = @k`);
      return r.recordset[0] || null;
    },
    async wrongTry(id) {
      await ensure();
      await pool.request().input("id", sql.Int, id).query(`UPDATE password_reset_codes SET attempts = attempts + 1 WHERE id = @id`);
    },
    /* true only for the one request that uses it (two tabs cannot both use one code) */
    async use(id) {
      await ensure();
      const r = await pool.request().input("id", sql.Int, id).query(`UPDATE password_reset_codes SET used_at = SYSUTCDATETIME() OUTPUT INSERTED.id WHERE id = @id AND used_at IS NULL`);
      return (r.recordset || []).length === 1;
    },
    async drop(keyHash) {
      await ensure();
      await pool.request().input("k", sql.Char(64), keyHash).query(`DELETE FROM password_reset_codes WHERE key_hash = @k`);
    },
  };
}

function memoryCodes() {
  const rows = [];
  let id = 0;
  const same = (r, a) => r.portal === a.portal && r.source === a.source && r.account_ref === String(a.ref);
  return {
    rows,
    async recent(a) { return rows.filter((r) => same(r, a) && Date.now() - r.created_at.getTime() < 864e5).reverse().map((r) => ({ created_at: r.created_at })); },
    async add(a, row) {
      for (const r of rows) if (same(r, a) && !r.used_at) r.used_at = new Date();
      rows.push({ id: ++id, key_hash: row.keyHash, portal: a.portal, source: a.source, account_ref: String(a.ref), channel: row.channel, to_masked: row.toMasked,
        code_hash: row.codeHash, expires_at: row.expiresAt, attempts: 0, used_at: null, created_at: row.createdAt || new Date(), ip: row.ip || null });
    },
    async byKey(k) { const r = rows.find((x) => x.key_hash === k); return r ? { ...r } : null; },
    async wrongTry(i) { const r = rows.find((x) => x.id === i); if (r) r.attempts++; },
    async use(i) { const r = rows.find((x) => x.id === i); if (!r || r.used_at) return false; r.used_at = new Date(); return true; },
    async drop(k) { const i = rows.findIndex((x) => x.key_hash === k); if (i >= 0) rows.splice(i, 1); },
  };
}

module.exports = { SCHEMA, sqlCodes, memoryCodes };
