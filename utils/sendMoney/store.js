/* =========================================================================
   SEND MONEY OUT (update 72): storage. Table dw_sendouts in the Doravo platform database (next to the wallets).
     sqlStore(pool)  SQL Server
     memoryStore()   the same in memory (tests)
   active_key stops a second payment for the same thing while one is on its way or after it was sent:
   it is unique when set, and cleared when a payment fails (so Finance can try again).
========================================================================= */
const sql = require("mssql");

const num = (v) => Math.round(Number(v || 0) * 100) / 100;

const STATEMENTS = [
  `IF OBJECT_ID(N'dw_sendouts', N'U') IS NULL
   CREATE TABLE dw_sendouts (
     id INT IDENTITY(1,1) PRIMARY KEY,
     area NVARCHAR(20) NOT NULL,
     ref NVARCHAR(40) NOT NULL,
     amount DECIMAL(12,2) NOT NULL,
     dest_type NVARCHAR(10) NOT NULL,
     dest NVARCHAR(20) NOT NULL,
     account_ref NVARCHAR(20) NULL,
     who NVARCHAR(160) NULL,
     reason NVARCHAR(300) NULL,
     status NVARCHAR(10) NOT NULL CONSTRAINT DF_dw_sendouts_status DEFAULT 'sending',
     active_key NVARCHAR(80) NULL,
     originator_id NVARCHAR(80) NULL,
     conversation_id NVARCHAR(80) NULL,
     query_id NVARCHAR(80) NULL,
     receipt NVARCHAR(40) NULL,
     receiver_name NVARCHAR(160) NULL,
     result_code NVARCHAR(20) NULL,
     result_text NVARCHAR(300) NULL,
     requested_by NVARCHAR(160) NULL,
     finished_by NVARCHAR(160) NULL,
     created_at DATETIME2 NOT NULL CONSTRAINT DF_dw_sendouts_created DEFAULT SYSUTCDATETIME(),
     updated_at DATETIME2 NOT NULL CONSTRAINT DF_dw_sendouts_updated DEFAULT SYSUTCDATETIME(),
     finished_at DATETIME2 NULL
   )`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dw_sendouts') AND name = 'UX_dw_sendouts_active')
   CREATE UNIQUE INDEX UX_dw_sendouts_active ON dw_sendouts (active_key) WHERE active_key IS NOT NULL`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dw_sendouts') AND name = 'UX_dw_sendouts_receipt')
   CREATE UNIQUE INDEX UX_dw_sendouts_receipt ON dw_sendouts (receipt) WHERE receipt IS NOT NULL`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dw_sendouts') AND name = 'IX_dw_sendouts_conv')
   CREATE INDEX IX_dw_sendouts_conv ON dw_sendouts (conversation_id)`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dw_sendouts') AND name = 'IX_dw_sendouts_orig')
   CREATE INDEX IX_dw_sendouts_orig ON dw_sendouts (originator_id)`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dw_sendouts') AND name = 'IX_dw_sendouts_query')
   CREATE INDEX IX_dw_sendouts_query ON dw_sendouts (query_id)`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dw_sendouts') AND name = 'IX_dw_sendouts_ref')
   CREATE INDEX IX_dw_sendouts_ref ON dw_sendouts (area, ref, id)`,
];

const COLS = {
  status: sql.NVarChar(10), active_key: sql.NVarChar(80), originator_id: sql.NVarChar(80), conversation_id: sql.NVarChar(80), query_id: sql.NVarChar(80),
  receipt: sql.NVarChar(40), receiver_name: sql.NVarChar(160), result_code: sql.NVarChar(20), result_text: sql.NVarChar(300), finished_by: sql.NVarChar(160),
};
const row = (r) => (r ? { ...r, amount: num(r.amount) } : null);
const isDup = (e) => e && (e.number === 2601 || e.number === 2627 || /duplicate key/i.test(String(e.message)));

function sqlStore(pool) {
  const q = () => pool.request();
  let ready = null;
  const self = {
    kind: "sql",
    ensure() {
      if (!ready) ready = (async () => { for (const s of STATEMENTS) await q().query(s); return true; })().catch((e) => { ready = null; throw e; });
      return ready;
    },
    /** returns the new id, or null when active_key is already taken */
    async insert(o) {
      await self.ensure();
      try {
        const r = await q().input("area", sql.NVarChar(20), o.area).input("ref", sql.NVarChar(40), String(o.ref)).input("a", sql.Decimal(12, 2), num(o.amount))
          .input("dt", sql.NVarChar(10), o.dest_type).input("d", sql.NVarChar(20), o.dest).input("acc", sql.NVarChar(20), o.account_ref || null)
          .input("who", sql.NVarChar(160), o.who ? String(o.who).slice(0, 160) : null).input("why", sql.NVarChar(300), o.reason ? String(o.reason).slice(0, 300) : null)
          .input("k", sql.NVarChar(80), o.active_key || null).input("by", sql.NVarChar(160), o.requested_by || null)
          .query(`INSERT INTO dw_sendouts (area, ref, amount, dest_type, dest, account_ref, who, reason, active_key, requested_by) OUTPUT INSERTED.id
                  VALUES (@area, @ref, @a, @dt, @d, @acc, @who, @why, @k, @by)`);
        return r.recordset[0].id;
      } catch (e) { if (isDup(e)) return null; throw e; }
    },
    async get(id) { await self.ensure(); return row((await q().input("id", sql.Int, id).query(`SELECT TOP 1 * FROM dw_sendouts WHERE id = @id`)).recordset[0]); },
    /** by M-Pesa's ConversationID or our OriginatorConversationID (a payment or a status question about it) */
    async findByIds({ conversationId, originatorId }) {
      await self.ensure();
      const r = await q().input("c", sql.NVarChar(80), conversationId || null).input("o", sql.NVarChar(80), originatorId || null)
        .query(`SELECT TOP 1 *, CASE WHEN query_id IN (@c, @o) THEN 1 ELSE 0 END AS via_query FROM dw_sendouts
                WHERE (@c IS NOT NULL AND (conversation_id = @c OR query_id = @c)) OR (@o IS NOT NULL AND (originator_id = @o OR query_id = @o)) ORDER BY id DESC`);
      const x = r.recordset[0];
      return x ? { row: row(x), viaQuery: x.via_query === 1 } : null;
    },
    async update(id, patch, from = null) {
      await self.ensure();
      const r = q().input("id", sql.Int, id);
      const set = ["updated_at = SYSUTCDATETIME()"];
      for (const [k, t] of Object.entries(COLS)) if (k in patch) { r.input(k, t, patch[k] == null ? null : String(patch[k]).slice(0, 300)); set.push(`${k} = @${k}`); }
      if (patch.finished) set.push("finished_at = SYSUTCDATETIME()");
      let where = "id = @id";
      if (from && from.length) { from.forEach((s, i) => r.input(`f${i}`, sql.NVarChar(10), s)); where += ` AND status IN (${from.map((_, i) => `@f${i}`).join(", ")})`; }
      try {
        const res = await r.query(`UPDATE dw_sendouts SET ${set.join(", ")} OUTPUT INSERTED.id WHERE ${where}`);
        return res.recordset.length > 0;
      } catch (e) { if (isDup(e)) { const x = new Error("That M-Pesa code is already recorded on another payment."); x.status = 409; throw x; } throw e; }
    },
    async list({ status = null, area = null, refs = null, limit = 300 } = {}) {
      await self.ensure();
      const r = q().input("s", sql.NVarChar(10), status || null).input("a", sql.NVarChar(20), area || null).input("n", sql.Int, limit);
      let refSql = "";
      if (refs && refs.length) { refs.slice(0, 200).forEach((x, i) => r.input(`r${i}`, sql.NVarChar(40), String(x))); refSql = ` AND ref IN (${refs.slice(0, 200).map((_, i) => `@r${i}`).join(", ")})`; }
      return (await r.query(`SELECT TOP (@n) * FROM dw_sendouts WHERE (@s IS NULL OR status = @s) AND (@a IS NULL OR area = @a)${refSql} ORDER BY id DESC`)).recordset.map(row);
    },
    async late(before) {
      await self.ensure();
      return (await q().input("b", sql.DateTime2, before).query(`SELECT TOP 100 * FROM dw_sendouts WHERE status IN ('sending', 'waiting') AND created_at <= @b ORDER BY id`)).recordset.map(row);
    },
  };
  return self;
}

function memoryStore() {
  const st = { rows: [], id: 0 };
  const now = () => new Date();
  const self = {
    kind: "memory", st,
    async ensure() { return true; },
    async insert(o) {
      if (o.active_key && st.rows.some((r) => r.active_key === o.active_key)) return null;
      const r = { id: ++st.id, area: o.area, ref: String(o.ref), amount: num(o.amount), dest_type: o.dest_type, dest: o.dest, account_ref: o.account_ref || null, who: o.who || null, reason: o.reason || null,
        status: "sending", active_key: o.active_key || null, originator_id: null, conversation_id: null, query_id: null, receipt: null, receiver_name: null, result_code: null, result_text: null,
        requested_by: o.requested_by || null, finished_by: null, created_at: o.created_at || now(), updated_at: now(), finished_at: null };
      st.rows.push(r);
      return r.id;
    },
    async get(id) { const r = st.rows.find((x) => x.id === id); return r ? { ...r } : null; },
    async findByIds({ conversationId, originatorId }) {
      const hit = (v) => v && [conversationId, originatorId].includes(v);
      const r = [...st.rows].reverse().find((x) => hit(x.conversation_id) || hit(x.originator_id) || hit(x.query_id));
      return r ? { row: { ...r }, viaQuery: hit(r.query_id) } : null;
    },
    async update(id, patch, from = null) {
      const r = st.rows.find((x) => x.id === id);
      if (!r || (from && from.length && !from.includes(r.status))) return false;
      if (patch.receipt && st.rows.some((x) => x.id !== id && x.receipt === patch.receipt)) { const e = new Error("That M-Pesa code is already recorded on another payment."); e.status = 409; throw e; }
      const { finished, ...rest } = patch;
      Object.assign(r, rest, { updated_at: now() }, finished ? { finished_at: now() } : {});
      return true;
    },
    async list({ status = null, area = null, refs = null, limit = 300 } = {}) {
      const set = refs && refs.length ? new Set(refs.map(String)) : null;
      return st.rows.filter((r) => (!status || r.status === status) && (!area || r.area === area) && (!set || set.has(r.ref))).sort((a, b) => b.id - a.id).slice(0, limit).map((r) => ({ ...r }));
    },
    async late(before) { return st.rows.filter((r) => ["sending", "waiting"].includes(r.status) && r.created_at <= before).map((r) => ({ ...r })); },
  };
  return self;
}

module.exports = { sqlStore, memoryStore, STATEMENTS };
