/* =========================================================================
   DORAVO WALLET (update 71): storage. One interface, two implementations:
     sqlStore(pool)   tables dw_* in the Doravo platform database (same database as the marketplace)
     memoryStore()    the same behaviour in memory (tests)
   The balance is only ever changed by move(): one transaction that locks the wallet row, refuses to go
   below zero and writes one ledger row. A ledger row with the same idempotency key is never written twice.
========================================================================= */
const sql = require("mssql");

const parse = (s, d) => { try { const v = JSON.parse(s); return v == null ? d : v; } catch { return d; } };
const num = (v) => Math.round(Number(v || 0) * 100) / 100;

const STATEMENTS = [
  `IF OBJECT_ID(N'dw_wallets', N'U') IS NULL
   CREATE TABLE dw_wallets (
     id INT IDENTITY(1,1) PRIMARY KEY,
     owner_type NVARCHAR(12) NOT NULL,
     owner_key NVARCHAR(80) NOT NULL,
     owner_name NVARCHAR(160) NULL,
     balance DECIMAL(12,2) NOT NULL CONSTRAINT DF_dw_wallets_balance DEFAULT 0,
     created_at DATETIME2 NOT NULL CONSTRAINT DF_dw_wallets_created DEFAULT SYSUTCDATETIME(),
     updated_at DATETIME2 NOT NULL CONSTRAINT DF_dw_wallets_updated DEFAULT SYSUTCDATETIME(),
     CONSTRAINT CK_dw_wallets_balance CHECK (balance >= 0)
   )`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dw_wallets') AND name = 'UX_dw_wallets_owner')
   CREATE UNIQUE INDEX UX_dw_wallets_owner ON dw_wallets (owner_type, owner_key)`,
  `IF OBJECT_ID(N'dw_ledger', N'U') IS NULL
   CREATE TABLE dw_ledger (
     id INT IDENTITY(1,1) PRIMARY KEY,
     wallet_id INT NOT NULL,
     kind NVARCHAR(12) NOT NULL,
     amount DECIMAL(12,2) NOT NULL,
     balance_after DECIMAL(12,2) NOT NULL,
     area NVARCHAR(20) NULL,
     ref NVARCHAR(80) NULL,
     receipt NVARCHAR(40) NULL,
     note NVARCHAR(300) NULL,
     actor NVARCHAR(160) NULL,
     idem_key NVARCHAR(120) NULL,
     created_at DATETIME2 NOT NULL CONSTRAINT DF_dw_ledger_created DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dw_ledger') AND name = 'UX_dw_ledger_idem')
   CREATE UNIQUE INDEX UX_dw_ledger_idem ON dw_ledger (idem_key) WHERE idem_key IS NOT NULL`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dw_ledger') AND name = 'IX_dw_ledger_wallet')
   CREATE INDEX IX_dw_ledger_wallet ON dw_ledger (wallet_id, id)`,
  `IF OBJECT_ID(N'dw_topups', N'U') IS NULL
   CREATE TABLE dw_topups (
     id INT IDENTITY(1,1) PRIMARY KEY,
     wallet_id INT NOT NULL,
     amount DECIMAL(12,2) NOT NULL,
     phone NVARCHAR(16) NULL,
     status NVARCHAR(12) NOT NULL CONSTRAINT DF_dw_topups_status DEFAULT 'pending',
     checkout_request_id NVARCHAR(80) NULL,
     merchant_request_id NVARCHAR(80) NULL,
     receipt NVARCHAR(40) NULL,
     failure_reason NVARCHAR(300) NULL,
     requested_by NVARCHAR(160) NULL,
     confirmed_by NVARCHAR(120) NULL,
     created_at DATETIME2 NOT NULL CONSTRAINT DF_dw_topups_created DEFAULT SYSUTCDATETIME(),
     updated_at DATETIME2 NOT NULL CONSTRAINT DF_dw_topups_updated DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dw_topups') AND name = 'IX_dw_topups_checkout')
   CREATE INDEX IX_dw_topups_checkout ON dw_topups (checkout_request_id)`,
  `IF OBJECT_ID(N'dw_settings', N'U') IS NULL
   CREATE TABLE dw_settings (
     id INT NOT NULL PRIMARY KEY CONSTRAINT CK_dw_settings_one CHECK (id = 1),
     settings_json NVARCHAR(MAX) NOT NULL,
     updated_by NVARCHAR(160) NULL,
     updated_at DATETIME2 NOT NULL CONSTRAINT DF_dw_settings_updated DEFAULT SYSUTCDATETIME()
   )`,
];
const TABLES = ["dw_wallets", "dw_ledger", "dw_topups", "dw_settings"];

const walletRow = (r) => (r ? { id: r.id, owner_type: r.owner_type, owner_key: r.owner_key, owner_name: r.owner_name || null, balance: num(r.balance), created_at: r.created_at, updated_at: r.updated_at } : null);
const topupRow = (r) => (r ? { ...r, amount: num(r.amount) } : null);

function sqlStore(pool) {
  const q = () => pool.request();
  let ready = null;
  const self = {
    kind: "sql",
    ensure() {
      if (!ready) ready = (async () => { for (const s of STATEMENTS) await q().query(s); return true; })().catch((e) => { ready = null; throw e; });
      return ready;
    },
    async wallet(o) {
      await self.ensure();
      const r = await q().input("t", sql.NVarChar(12), o.type).input("k", sql.NVarChar(80), o.key).query(`SELECT TOP 1 * FROM dw_wallets WHERE owner_type = @t AND owner_key = @k`);
      return walletRow(r.recordset[0]);
    },
    async ensureWallet(o) {
      await self.ensure();
      await q().input("t", sql.NVarChar(12), o.type).input("k", sql.NVarChar(80), o.key).input("n", sql.NVarChar(160), o.name || null)
        .query(`IF NOT EXISTS (SELECT 1 FROM dw_wallets WITH (UPDLOCK, HOLDLOCK) WHERE owner_type = @t AND owner_key = @k) INSERT INTO dw_wallets (owner_type, owner_key, owner_name) VALUES (@t, @k, @n)
                ELSE IF @n IS NOT NULL UPDATE dw_wallets SET owner_name = @n WHERE owner_type = @t AND owner_key = @k`);
      return self.wallet(o);
    },
    async walletById(id) {
      await self.ensure();
      return walletRow((await q().input("id", sql.Int, id).query(`SELECT TOP 1 * FROM dw_wallets WHERE id = @id`)).recordset[0]);
    },
    /* the only writer of balance. delta > 0 adds, < 0 takes; never below zero; one ledger row per idem key */
    async move(o, { delta, kind, area = null, ref = null, receipt = null, note = null, actor = null, idem = null }) {
      await self.ensure();
      const r = await q().input("t", sql.NVarChar(12), o.type).input("k", sql.NVarChar(80), o.key).input("n", sql.NVarChar(160), o.name || null)
        .input("d", sql.Decimal(12, 2), num(delta)).input("kind", sql.NVarChar(12), kind).input("area", sql.NVarChar(20), area).input("ref", sql.NVarChar(80), ref ? String(ref).slice(0, 80) : null)
        .input("rc", sql.NVarChar(40), receipt ? String(receipt).slice(0, 40) : null).input("note", sql.NVarChar(300), note ? String(note).slice(0, 300) : null)
        .input("actor", sql.NVarChar(160), actor ? String(actor).slice(0, 160) : null).input("idem", sql.NVarChar(120), idem ? String(idem).slice(0, 120) : null)
        .query(`SET XACT_ABORT ON; BEGIN TRAN;
          DECLARE @wid INT, @bal DECIMAL(12,2), @lid INT;
          SELECT @wid = id, @bal = balance FROM dw_wallets WITH (UPDLOCK, HOLDLOCK) WHERE owner_type = @t AND owner_key = @k;
          IF @wid IS NULL
          BEGIN
            INSERT INTO dw_wallets (owner_type, owner_key, owner_name) VALUES (@t, @k, @n);
            SELECT @wid = id, @bal = balance FROM dw_wallets WITH (UPDLOCK, HOLDLOCK) WHERE owner_type = @t AND owner_key = @k;
          END
          IF @idem IS NOT NULL AND EXISTS (SELECT 1 FROM dw_ledger WHERE idem_key = @idem)
            SELECT 'dup' AS result, @bal AS balance, (SELECT TOP 1 id FROM dw_ledger WHERE idem_key = @idem) AS ledger_id, @wid AS wallet_id;
          ELSE IF @bal + @d < 0
            SELECT 'short' AS result, @bal AS balance, CAST(NULL AS INT) AS ledger_id, @wid AS wallet_id;
          ELSE
          BEGIN
            UPDATE dw_wallets SET balance = balance + @d, owner_name = COALESCE(@n, owner_name), updated_at = SYSUTCDATETIME() WHERE id = @wid;
            INSERT INTO dw_ledger (wallet_id, kind, amount, balance_after, area, ref, receipt, note, actor, idem_key) VALUES (@wid, @kind, @d, @bal + @d, @area, @ref, @rc, @note, @actor, @idem);
            SET @lid = SCOPE_IDENTITY();
            SELECT 'ok' AS result, @bal + @d AS balance, @lid AS ledger_id, @wid AS wallet_id;
          END
          COMMIT;`);
      const row = r.recordset[0] || {};
      return { ok: row.result !== "short", already: row.result === "dup", balance: num(row.balance), ledgerId: row.ledger_id || null, walletId: row.wallet_id || null };
    },
    /* update 72: the M-Pesa code arrives after the money left the wallet (money sent back with M-Pesa) */
    async setReceipt(idem, receipt) {
      await self.ensure();
      await q().input("i", sql.NVarChar(120), idem).input("rc", sql.NVarChar(40), String(receipt).slice(0, 40)).query(`UPDATE dw_ledger SET receipt = @rc WHERE idem_key = @i AND receipt IS NULL`);
    },
    async hasKey(idem) {
      await self.ensure();
      return !!(await q().input("i", sql.NVarChar(120), idem).query(`SELECT TOP 1 id FROM dw_ledger WHERE idem_key = @i`)).recordset[0];
    },
    async ledger(walletId, limit = 30) {
      await self.ensure();
      return (await q().input("w", sql.Int, walletId).input("n", sql.Int, limit).query(`SELECT TOP (@n) * FROM dw_ledger WHERE wallet_id = @w ORDER BY id DESC`)).recordset;
    },
    /* top ups */
    async insertTopup(t) {
      await self.ensure();
      const r = await q().input("w", sql.Int, t.wallet_id).input("a", sql.Decimal(12, 2), t.amount).input("p", sql.NVarChar(16), t.phone || null).input("by", sql.NVarChar(160), t.requested_by || null)
        .query(`INSERT INTO dw_topups (wallet_id, amount, phone, requested_by) OUTPUT INSERTED.id VALUES (@w, @a, @p, @by)`);
      return r.recordset[0].id;
    },
    async topup(id) { await self.ensure(); return topupRow((await q().input("id", sql.Int, id).query(`SELECT TOP 1 * FROM dw_topups WHERE id = @id`)).recordset[0]); },
    async topupByCheckout(co) { await self.ensure(); return topupRow((await q().input("co", sql.NVarChar(80), co).query(`SELECT TOP 1 * FROM dw_topups WHERE checkout_request_id = @co`)).recordset[0]); },
    async updateTopup(id, patch, from = null) {
      await self.ensure();
      const COLS = { status: sql.NVarChar(12), checkout_request_id: sql.NVarChar(80), merchant_request_id: sql.NVarChar(80), receipt: sql.NVarChar(40), failure_reason: sql.NVarChar(300), confirmed_by: sql.NVarChar(120) };
      const r = q().input("id", sql.Int, id);
      const set = ["updated_at = SYSUTCDATETIME()"];
      for (const [k, t] of Object.entries(COLS)) if (k in patch) { r.input(k, t, patch[k] == null ? null : String(patch[k]).slice(0, 300)); set.push(`${k} = @${k}`); }
      let where = "id = @id";
      if (from && from.length) { from.forEach((s, i) => r.input(`f${i}`, sql.NVarChar(12), s)); where += ` AND status IN (${from.map((_, i) => `@f${i}`).join(", ")})`; }
      const res = await r.query(`UPDATE dw_topups SET ${set.join(", ")} OUTPUT INSERTED.id WHERE ${where}`);
      return res.recordset.length > 0;
    },
    async topups(walletId, limit = 10) {
      await self.ensure();
      return (await q().input("w", sql.Int, walletId).input("n", sql.Int, limit).query(`SELECT TOP (@n) * FROM dw_topups WHERE wallet_id = @w ORDER BY id DESC`)).recordset.map(topupRow);
    },
    async pendingTopups(olderThan, newerThan) {
      await self.ensure();
      return (await q().input("a", sql.DateTime2, olderThan).input("b", sql.DateTime2, newerThan)
        .query(`SELECT TOP 50 * FROM dw_topups WHERE status = 'pending' AND checkout_request_id IS NOT NULL AND created_at <= @a AND created_at >= @b ORDER BY id`)).recordset.map(topupRow);
    },
    /* Finance */
    async listWallets({ type = null, q: text = null } = {}) {
      await self.ensure();
      const r = q().input("t", sql.NVarChar(12), type || null).input("q", sql.NVarChar(120), text ? `%${text}%` : null);
      return (await r.query(`SELECT TOP 500 w.*, (SELECT MAX(l.created_at) FROM dw_ledger l WHERE l.wallet_id = w.id) AS last_at
        FROM dw_wallets w WHERE (@t IS NULL OR w.owner_type = @t) AND (@q IS NULL OR w.owner_key LIKE @q OR w.owner_name LIKE @q)
        ORDER BY w.balance DESC, w.id DESC`)).recordset.map((x) => ({ ...walletRow(x), last_at: x.last_at || null }));
    },
    async totals() {
      await self.ensure();
      const r = await q().query(`SELECT owner_type, COUNT(*) AS wallets, COALESCE(SUM(balance), 0) AS held FROM dw_wallets GROUP BY owner_type`);
      return r.recordset.map((x) => ({ type: x.owner_type, wallets: Number(x.wallets), held: num(x.held) }));
    },
    async getSettings() {
      await self.ensure();
      return parse((await q().query(`SELECT TOP 1 settings_json FROM dw_settings WHERE id = 1`)).recordset[0]?.settings_json, null);
    },
    async saveSettings(s, by) {
      await self.ensure();
      await q().input("j", sql.NVarChar(sql.MAX), JSON.stringify(s)).input("by", sql.NVarChar(160), by || null)
        .query(`IF EXISTS (SELECT 1 FROM dw_settings WHERE id = 1) UPDATE dw_settings SET settings_json = @j, updated_by = @by, updated_at = SYSUTCDATETIME() WHERE id = 1
                ELSE INSERT INTO dw_settings (id, settings_json, updated_by) VALUES (1, @j, @by)`);
    },
  };
  return self;
}

function memoryStore() {
  const st = { wallets: [], ledger: [], topups: [], settings: null, id: { w: 0, l: 0, t: 0 } };
  const now = () => new Date();
  const find = (o) => st.wallets.find((w) => w.owner_type === o.type && w.owner_key === o.key);
  const self = {
    kind: "memory", st,
    async ensure() { return true; },
    async wallet(o) { const w = find(o); return w ? walletRow({ ...w }) : null; },
    async ensureWallet(o) {
      let w = find(o);
      if (!w) { w = { id: ++st.id.w, owner_type: o.type, owner_key: o.key, owner_name: o.name || null, balance: 0, created_at: now(), updated_at: now() }; st.wallets.push(w); } else if (o.name) w.owner_name = o.name;
      return walletRow({ ...w });
    },
    async walletById(id) { const w = st.wallets.find((x) => x.id === id); return w ? walletRow({ ...w }) : null; },
    async move(o, { delta, kind, area = null, ref = null, receipt = null, note = null, actor = null, idem = null }) {
      let w = find(o);
      if (!w) { w = { id: ++st.id.w, owner_type: o.type, owner_key: o.key, owner_name: o.name || null, balance: 0, created_at: now(), updated_at: now() }; st.wallets.push(w); }
      if (idem) { const d = st.ledger.find((l) => l.idem_key === idem); if (d) return { ok: true, already: true, balance: num(w.balance), ledgerId: d.id, walletId: w.id }; }
      const after = num(num(w.balance) + num(delta));
      if (after < 0) return { ok: false, already: false, balance: num(w.balance), ledgerId: null, walletId: w.id };
      w.balance = after; w.updated_at = now(); if (o.name) w.owner_name = o.name;
      const row = { id: ++st.id.l, wallet_id: w.id, kind, amount: num(delta), balance_after: after, area, ref, receipt, note, actor, idem_key: idem, created_at: now() };
      st.ledger.push(row);
      return { ok: true, already: false, balance: after, ledgerId: row.id, walletId: w.id };
    },
    async hasKey(idem) { return st.ledger.some((l) => l.idem_key === idem); },
    async setReceipt(idem, receipt) { const l = st.ledger.find((x) => x.idem_key === idem); if (l && !l.receipt) l.receipt = String(receipt); },
    async ledger(walletId, limit = 30) { return st.ledger.filter((l) => l.wallet_id === walletId).sort((a, b) => b.id - a.id).slice(0, limit).map((l) => ({ ...l })); },
    async insertTopup(t) { const id = ++st.id.t; st.topups.push({ status: "pending", ...t, amount: num(t.amount), id, created_at: now(), updated_at: now() }); return id; },
    async topup(id) { const t = st.topups.find((x) => x.id === id); return t ? { ...t } : null; },
    async topupByCheckout(co) { const t = st.topups.find((x) => x.checkout_request_id === co); return t ? { ...t } : null; },
    async updateTopup(id, patch, from = null) {
      const t = st.topups.find((x) => x.id === id);
      if (!t || (from && from.length && !from.includes(t.status))) return false;
      Object.assign(t, patch, { updated_at: now() });
      return true;
    },
    async topups(walletId, limit = 10) { return st.topups.filter((t) => t.wallet_id === walletId).sort((a, b) => b.id - a.id).slice(0, limit).map((t) => ({ ...t })); },
    async pendingTopups(olderThan, newerThan) { return st.topups.filter((t) => t.status === "pending" && t.checkout_request_id && t.created_at <= olderThan && t.created_at >= newerThan).map((t) => ({ ...t })); },
    async listWallets({ type = null, q = null } = {}) {
      const s = q ? String(q).toLowerCase() : null;
      return st.wallets.filter((w) => (!type || w.owner_type === type) && (!s || w.owner_key.includes(s) || String(w.owner_name || "").toLowerCase().includes(s)))
        .sort((a, b) => b.balance - a.balance || b.id - a.id).map((w) => ({ ...walletRow({ ...w }), last_at: (st.ledger.filter((l) => l.wallet_id === w.id).pop() || {}).created_at || null }));
    },
    async totals() {
      const m = new Map();
      for (const w of st.wallets) { const x = m.get(w.owner_type) || { type: w.owner_type, wallets: 0, held: 0 }; x.wallets += 1; x.held = num(x.held + w.balance); m.set(w.owner_type, x); }
      return [...m.values()];
    },
    async getSettings() { return st.settings ? { ...st.settings } : null; },
    async saveSettings(s) { st.settings = { ...s }; },
  };
  return self;
}

module.exports = { sqlStore, memoryStore, STATEMENTS, TABLES };
