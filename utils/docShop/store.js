/* =========================================================================
   DORAVO TEACHER DOCS (update 40): storage. One interface, two implementations:
     sqlStore(pool)   SQL Server tables ds_* in the Doravo platform database (same as the marketplace)
     memoryStore()    the same behaviour in memory (tests)
========================================================================= */
const sql = require("mssql");

const parse = (s, d) => { try { const v = JSON.parse(s); return v == null ? d : v; } catch { return d; } };
const dupErr = () => Object.assign(new Error("duplicate"), { code: "DUP" });

const STATEMENTS = [
  `IF OBJECT_ID(N'ds_customers', N'U') IS NULL
   CREATE TABLE ds_customers (
     id INT IDENTITY(1,1) PRIMARY KEY,
     phone NVARCHAR(16) NOT NULL,
     name NVARCHAR(120) NOT NULL,
     email NVARCHAR(254) NULL,
     school_name NVARCHAR(160) NULL,
     school_type NVARCHAR(20) NOT NULL DEFAULT 'junior',
     tsc_no NVARCHAR(20) NULL,
     password_hash NVARCHAR(200) NOT NULL,
     status NVARCHAR(12) NOT NULL DEFAULT 'active',
     failed_logins INT NOT NULL DEFAULT 0,
     locked_until DATETIME2 NULL,
     last_login_at DATETIME2 NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = 'UX_ds_customers_phone' AND object_id = OBJECT_ID(N'ds_customers'))
   CREATE UNIQUE INDEX UX_ds_customers_phone ON ds_customers (phone)`,
  `IF OBJECT_ID(N'ds_docs', N'U') IS NULL
   CREATE TABLE ds_docs (
     id INT IDENTITY(1,1) PRIMARY KEY,
     customer_id INT NOT NULL,
     kind NVARCHAR(20) NOT NULL,
     school_type NVARCHAR(20) NOT NULL,
     format NVARCHAR(20) NOT NULL,
     subject NVARCHAR(160) NOT NULL,
     class_name NVARCHAR(120) NOT NULL,
     term INT NOT NULL,
     year INT NOT NULL,
     title NVARCHAR(200) NULL,
     design_key NVARCHAR(90) NULL,
     design_json NVARCHAR(MAX) NULL,
     source_id INT NULL,
     row_index INT NULL,
     header_json NVARCHAR(MAX) NULL,
     body_json NVARCHAR(MAX) NULL,
     paid BIT NOT NULL DEFAULT 0,
     paid_order_id INT NULL,
     paid_at DATETIME2 NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = 'IX_ds_docs_customer' AND object_id = OBJECT_ID(N'ds_docs'))
   CREATE INDEX IX_ds_docs_customer ON ds_docs (customer_id, updated_at)`,
  `IF OBJECT_ID(N'ds_orders', N'U') IS NULL
   CREATE TABLE ds_orders (
     id INT IDENTITY(1,1) PRIMARY KEY,
     customer_id INT NOT NULL,
     doc_id INT NOT NULL,
     kind NVARCHAR(20) NOT NULL,
     title NVARCHAR(200) NULL,
     amount DECIMAL(10,2) NOT NULL,
     phone NVARCHAR(16) NULL,
     status NVARCHAR(12) NOT NULL DEFAULT 'pending',
     manual BIT NOT NULL DEFAULT 0,
     checkout_request_id NVARCHAR(80) NULL,
     merchant_request_id NVARCHAR(80) NULL,
     mpesa_receipt NVARCHAR(40) NULL,
     paid_amount DECIMAL(10,2) NULL,
     paid_at DATETIME2 NULL,
     confirmed_by NVARCHAR(120) NULL,
     failure_reason NVARCHAR(300) NULL,
     refund_reason NVARCHAR(300) NULL,
     refunded_at DATETIME2 NULL,
     created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
     updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = 'IX_ds_orders_checkout' AND object_id = OBJECT_ID(N'ds_orders'))
   CREATE INDEX IX_ds_orders_checkout ON ds_orders (checkout_request_id)`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = 'UX_ds_orders_receipt' AND object_id = OBJECT_ID(N'ds_orders'))
   CREATE UNIQUE INDEX UX_ds_orders_receipt ON ds_orders (mpesa_receipt) WHERE mpesa_receipt IS NOT NULL`,
  // update 42: prepaid lesson plans (bought in a set) and orders that cover several documents
  `IF COL_LENGTH('ds_customers', 'plan_credits') IS NULL ALTER TABLE ds_customers ADD plan_credits INT NOT NULL CONSTRAINT DF_ds_customers_plan_credits DEFAULT 0`,
  `IF COL_LENGTH('ds_orders', 'quantity') IS NULL ALTER TABLE ds_orders ADD quantity INT NULL`,
  `IF COL_LENGTH('ds_orders', 'doc_ids') IS NULL ALTER TABLE ds_orders ADD doc_ids NVARCHAR(1000) NULL`,
  `IF COL_LENGTH('ds_orders', 'credits') IS NULL ALTER TABLE ds_orders ADD credits INT NULL`,
  // update 43: policy consent, "I paid" claims and notes (paid twice -> refund due)
  `IF COL_LENGTH('ds_customers', 'consent_at') IS NULL ALTER TABLE ds_customers ADD consent_at DATETIME2 NULL`,
  `IF COL_LENGTH('ds_customers', 'consent_version') IS NULL ALTER TABLE ds_customers ADD consent_version NVARCHAR(20) NULL`,
  `IF COL_LENGTH('ds_orders', 'claim_receipt') IS NULL ALTER TABLE ds_orders ADD claim_receipt NVARCHAR(40) NULL`,
  `IF COL_LENGTH('ds_orders', 'claimed_at') IS NULL ALTER TABLE ds_orders ADD claimed_at DATETIME2 NULL`,
  `IF COL_LENGTH('ds_orders', 'note') IS NULL ALTER TABLE ds_orders ADD note NVARCHAR(300) NULL`,
  // update 71: what the M-Pesa prompt asked for (the price minus the wallet, or more); amount stays the price
  `IF COL_LENGTH('ds_orders', 'pay_amount') IS NULL ALTER TABLE ds_orders ADD pay_amount DECIMAL(10,2) NULL`,
  `IF OBJECT_ID(N'ds_settings', N'U') IS NULL
   CREATE TABLE ds_settings (store_key NVARCHAR(40) NOT NULL PRIMARY KEY, value NVARCHAR(MAX) NULL, updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME())`,
  `IF OBJECT_ID(N'ds_audit', N'U') IS NULL
   CREATE TABLE ds_audit (id INT IDENTITY(1,1) PRIMARY KEY, actor NVARCHAR(120) NULL, action NVARCHAR(60) NOT NULL, entity NVARCHAR(30) NULL,
     entity_id INT NULL, detail NVARCHAR(2000) NULL, at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME())`,
];

const ensured = new WeakSet();
async function ensureDocShopSchema(pool) {
  if (ensured.has(pool)) return;
  for (const s of STATEMENTS) {
    try { await pool.request().query(s); } catch (e) { console.error("⚠️  Teacher Docs schema:", e.message); }
  }
  ensured.add(pool);
}

const DOC_SUMMARY = `id, customer_id, kind, school_type, format, subject, class_name, term, year, title, design_key, source_id, row_index, paid, paid_order_id, paid_at, created_at, updated_at`;
function docRow(r, full) {
  if (!r) return null;
  const d = { ...r, paid: !!r.paid };
  if (full) { d.header = parse(r.header_json, {}); d.rows = parse(r.body_json, r.kind === "lesson_plan" ? {} : []); d.design = parse(r.design_json, null); }
  delete d.header_json; delete d.body_json; delete d.design_json;
  return d;
}
const docIdsOf = (v) => { const a = Array.isArray(v) ? v : parse(v, null); return Array.isArray(a) ? a.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 60) : null; };
const orderRow = (r) => (r ? { ...r, manual: !!r.manual, amount: Number(r.amount), paid_amount: r.paid_amount == null ? null : Number(r.paid_amount), pay_amount: r.pay_amount == null ? null : Number(r.pay_amount),
  quantity: r.quantity == null ? 1 : Number(r.quantity), doc_ids: docIdsOf(r.doc_ids), credits: r.credits == null ? 0 : Number(r.credits) } : null);

function sqlStore(pool) {
  const q = () => pool.request();
  const DOC_COLS = { title: sql.NVarChar(200), subject: sql.NVarChar(160), class_name: sql.NVarChar(120), term: sql.Int, year: sql.Int, paid: sql.Bit, paid_order_id: sql.Int, paid_at: sql.DateTime2 };
  const ORDER_COLS = { status: sql.NVarChar(12), manual: sql.Bit, checkout_request_id: sql.NVarChar(80), merchant_request_id: sql.NVarChar(80), mpesa_receipt: sql.NVarChar(40), paid_amount: sql.Decimal(10, 2),
    paid_at: sql.DateTime2, confirmed_by: sql.NVarChar(120), failure_reason: sql.NVarChar(300), refund_reason: sql.NVarChar(300), refunded_at: sql.DateTime2, credits: sql.Int,
    phone: sql.NVarChar(16), claim_receipt: sql.NVarChar(40), claimed_at: sql.DateTime2, note: sql.NVarChar(300) };
  const CUST_COLS = { name: sql.NVarChar(120), email: sql.NVarChar(254), school_name: sql.NVarChar(160), school_type: sql.NVarChar(20), tsc_no: sql.NVarChar(20), password_hash: sql.NVarChar(200),
    status: sql.NVarChar(12), failed_logins: sql.Int, locked_until: sql.DateTime2, last_login_at: sql.DateTime2,
    phone: sql.NVarChar(16), consent_at: sql.DateTime2, consent_version: sql.NVarChar(20) };
  return {
    /* customers */
    async insertCustomer(c) {
      try {
        const r = await q().input("p", sql.NVarChar(16), c.phone).input("n", sql.NVarChar(120), c.name).input("e", sql.NVarChar(254), c.email).input("s", sql.NVarChar(160), c.school_name)
          .input("t", sql.NVarChar(20), c.school_type).input("tsc", sql.NVarChar(20), c.tsc_no).input("h", sql.NVarChar(200), c.password_hash)
          .query(`INSERT INTO ds_customers (phone, name, email, school_name, school_type, tsc_no, password_hash) OUTPUT INSERTED.* VALUES (@p, @n, @e, @s, @t, @tsc, @h)`);
        return r.recordset[0];
      } catch (e) { if (/UX_ds_customers_phone|duplicate key/i.test(e.message || "")) throw dupErr(); throw e; }
    },
    async customerByPhone(phone) { return (await q().input("p", sql.NVarChar(16), phone).query(`SELECT TOP 1 * FROM ds_customers WHERE phone = @p`)).recordset[0] || null; },
    async customerById(id) { return (await q().input("id", sql.Int, id).query(`SELECT TOP 1 * FROM ds_customers WHERE id = @id`)).recordset[0] || null; },
    async updateCustomer(id, patch) {
      const r = q().input("id", sql.Int, id); const set = [];
      for (const [k, t] of Object.entries(CUST_COLS)) if (k in patch) { r.input(k, t, patch[k]); set.push(`${k} = @${k}`); }
      if (set.length) await r.query(`UPDATE ds_customers SET ${set.join(", ")} WHERE id = @id`);
    },
    /* Prepaid lesson plans (update 42). useCredit is atomic: two tabs cannot spend the same credit. */
    async useCredit(id) {
      const r = await q().input("id", sql.Int, id).query(`UPDATE ds_customers SET plan_credits = plan_credits - 1 OUTPUT INSERTED.plan_credits WHERE id = @id AND plan_credits > 0`);
      return (r.recordset || []).length ? { ok: true, left: r.recordset[0].plan_credits } : { ok: false, left: 0 };
    },
    async addCredits(id, n) {
      const r = await q().input("id", sql.Int, id).input("n", sql.Int, n)
        .query(`UPDATE ds_customers SET plan_credits = CASE WHEN plan_credits + @n < 0 THEN 0 ELSE plan_credits + @n END OUTPUT INSERTED.plan_credits WHERE id = @id`);
      return (r.recordset || [])[0]?.plan_credits ?? 0;
    },
    async listCustomers({ q: text } = {}) {
      const r = q(); let where = "";
      if (text) { r.input("q", sql.NVarChar(130), `%${text}%`); where = "WHERE c.name LIKE @q OR c.phone LIKE @q OR c.school_name LIKE @q OR c.email LIKE @q"; }
      return (await r.query(`SELECT TOP 500 c.id, c.phone, c.name, c.email, c.school_name, c.school_type, c.tsc_no, c.status, c.plan_credits, c.created_at, c.last_login_at,
        (SELECT COUNT(*) FROM ds_docs d WHERE d.customer_id = c.id) AS docs,
        (SELECT COALESCE(SUM(o.paid_amount), 0) FROM ds_orders o WHERE o.customer_id = c.id AND o.status = 'paid') AS spent
        FROM ds_customers c ${where} ORDER BY c.id DESC`)).recordset.map((x) => ({ ...x, spent: Number(x.spent || 0) }));
    },
    /* documents */
    async insertDoc(d) {
      const r = await q().input("c", sql.Int, d.customer_id).input("k", sql.NVarChar(20), d.kind).input("st", sql.NVarChar(20), d.school_type).input("f", sql.NVarChar(20), d.format)
        .input("s", sql.NVarChar(160), d.subject).input("cn", sql.NVarChar(120), d.class_name).input("t", sql.Int, d.term).input("y", sql.Int, d.year).input("ti", sql.NVarChar(200), d.title)
        .input("dk", sql.NVarChar(90), d.design_key).input("dj", sql.NVarChar(sql.MAX), d.design ? JSON.stringify(d.design) : null).input("src", sql.Int, d.source_id).input("ri", sql.Int, d.row_index)
        .input("h", sql.NVarChar(sql.MAX), JSON.stringify(d.header || {})).input("b", sql.NVarChar(sql.MAX), JSON.stringify(d.rows ?? []))
        .query(`INSERT INTO ds_docs (customer_id, kind, school_type, format, subject, class_name, term, year, title, design_key, design_json, source_id, row_index, header_json, body_json)
                OUTPUT INSERTED.id VALUES (@c, @k, @st, @f, @s, @cn, @t, @y, @ti, @dk, @dj, @src, @ri, @h, @b)`);
      return r.recordset[0].id;
    },
    async getDoc(id) { return docRow((await q().input("id", sql.Int, id).query(`SELECT TOP 1 * FROM ds_docs WHERE id = @id`)).recordset[0], true); },
    async listDocs(customerId) {
      return (await q().input("c", sql.Int, customerId).query(`SELECT TOP 1000 ${DOC_SUMMARY} FROM ds_docs WHERE customer_id = @c ORDER BY updated_at DESC, id DESC`)).recordset.map((r) => docRow(r, false));
    },
    async updateDoc(id, p) {
      const r = q().input("id", sql.Int, id); const set = ["updated_at = SYSUTCDATETIME()"];
      for (const [k, t] of Object.entries(DOC_COLS)) if (k in p) { r.input(k, t, p[k]); set.push(`${k} = @${k}`); }
      if ("header" in p) { r.input("h", sql.NVarChar(sql.MAX), JSON.stringify(p.header)); set.push("header_json = @h"); }
      if ("rows" in p) { r.input("b", sql.NVarChar(sql.MAX), JSON.stringify(p.rows)); set.push("body_json = @b"); }
      await r.query(`UPDATE ds_docs SET ${set.join(", ")} WHERE id = @id`);
    },
    async deleteDoc(id) { await q().input("id", sql.Int, id).query(`DELETE FROM ds_docs WHERE id = @id`); },
    /* orders */
    async insertOrder(o) {
      const r = await q().input("c", sql.Int, o.customer_id).input("d", sql.Int, o.doc_id).input("k", sql.NVarChar(20), o.kind).input("t", sql.NVarChar(200), o.title)
        .input("a", sql.Decimal(10, 2), o.amount).input("p", sql.NVarChar(16), o.phone).input("s", sql.NVarChar(12), o.status || "pending")
        .input("qn", sql.Int, o.quantity || 1).input("ids", sql.NVarChar(1000), o.doc_ids && o.doc_ids.length ? JSON.stringify(o.doc_ids) : null)
        .input("pa", sql.Decimal(10, 2), o.pay_amount == null ? null : o.pay_amount)
        .query(`INSERT INTO ds_orders (customer_id, doc_id, kind, title, amount, phone, status, quantity, doc_ids, pay_amount) OUTPUT INSERTED.id VALUES (@c, @d, @k, @t, @a, @p, @s, @qn, @ids, @pa)`);
      return r.recordset[0].id;
    },
    async getOrder(id) { return orderRow((await q().input("id", sql.Int, id).query(`SELECT TOP 1 * FROM ds_orders WHERE id = @id`)).recordset[0]); },
    async orderByCheckout(co) { return orderRow((await q().input("co", sql.NVarChar(80), co).query(`SELECT TOP 1 * FROM ds_orders WHERE checkout_request_id = @co`)).recordset[0]); },
    async orderByReceipt(rc) { return orderRow((await q().input("rc", sql.NVarChar(40), rc).query(`SELECT TOP 1 * FROM ds_orders WHERE mpesa_receipt = @rc`)).recordset[0]); },
    /* Changes the order only while its status is one of `from` (null = any). Returns true when a row changed. */
    async updateOrder(id, patch, from = null) {
      const r = q().input("id", sql.Int, id); const set = ["updated_at = SYSUTCDATETIME()"];
      for (const [k, t] of Object.entries(ORDER_COLS)) if (k in patch) { r.input(k, t, patch[k]); set.push(`${k} = @${k}`); }
      let where = "id = @id";
      if (from && from.length) { from.forEach((s, i) => r.input(`f${i}`, sql.NVarChar(12), s)); where += ` AND status IN (${from.map((_, i) => `@f${i}`).join(", ")})`; }
      try {
        const res = await r.query(`UPDATE ds_orders SET ${set.join(", ")} OUTPUT INSERTED.id WHERE ${where}`);
        return (res.recordset || []).length > 0;
      } catch (e) { if (/UX_ds_orders_receipt|duplicate key/i.test(e.message || "")) throw dupErr(); throw e; }
    },
    /* update 43: pending M-Pesa prompts to ask Safaricom about (the callback may never arrive) */
    async pendingPrompts(olderThan, newerThan) {
      return (await q().input("a", sql.DateTime2, olderThan).input("b", sql.DateTime2, newerThan)
        .query(`SELECT TOP 50 * FROM ds_orders WHERE status = 'pending' AND manual = 0 AND checkout_request_id IS NOT NULL AND created_at <= @a AND created_at >= @b ORDER BY id`)).recordset.map(orderRow);
    },
    async listOrders({ status, q: text, customerId } = {}) {
      const r = q(); const w = [];
      if (status === "attention") w.push("((o.claim_receipt IS NOT NULL AND o.status <> 'paid' AND o.status <> 'refunded') OR (o.note IS NOT NULL AND o.status = 'paid'))");
      else if (status) { r.input("s", sql.NVarChar(12), status); w.push("o.status = @s"); }
      if (customerId) { r.input("c", sql.Int, customerId); w.push("o.customer_id = @c"); }
      if (text) { r.input("q", sql.NVarChar(130), `%${text}%`); w.push("(c.name LIKE @q OR o.phone LIKE @q OR o.mpesa_receipt LIKE @q OR o.claim_receipt LIKE @q OR o.title LIKE @q OR CAST(o.id AS NVARCHAR(12)) = @q)"); }
      return (await r.query(`SELECT TOP 500 o.*, c.name AS customer_name, c.phone AS customer_phone FROM ds_orders o LEFT JOIN ds_customers c ON c.id = o.customer_id
        ${w.length ? `WHERE ${w.join(" AND ")}` : ""} ORDER BY o.id DESC`)).recordset.map(orderRow);
    },
    async stats(monthStart) {
      const r = await q().input("m", sql.DateTime2, monthStart).query(`SELECT
        (SELECT COUNT(*) FROM ds_customers) AS customers,
        (SELECT COUNT(*) FROM ds_customers WHERE created_at >= @m) AS newCustomers,
        (SELECT COUNT(*) FROM ds_docs) AS docs,
        (SELECT COUNT(*) FROM ds_docs WHERE paid = 1) AS paidDocs,
        (SELECT COUNT(*) FROM ds_orders WHERE status = 'paid') AS paidOrders,
        (SELECT COALESCE(SUM(paid_amount), 0) FROM ds_orders WHERE status = 'paid') AS revenue,
        (SELECT COALESCE(SUM(paid_amount), 0) FROM ds_orders WHERE status = 'paid' AND paid_at >= @m) AS monthRevenue,
        (SELECT COUNT(*) FROM ds_orders WHERE status = 'pending') AS pending,
        (SELECT COUNT(*) FROM ds_orders WHERE status = 'pending' AND manual = 1) AS manualPending`);
      const s = r.recordset[0] || {};
      return { ...s, revenue: Number(s.revenue || 0), monthRevenue: Number(s.monthRevenue || 0) };
    },
    async salesByKind() {
      return (await q().query(`SELECT kind, COUNT(*) AS n, COALESCE(SUM(paid_amount), 0) AS total FROM ds_orders WHERE status = 'paid' GROUP BY kind`)).recordset.map((x) => ({ kind: x.kind, n: x.n, total: Number(x.total) }));
    },
    /* settings + audit */
    async getSettings() { return parse((await q().input("k", sql.NVarChar(40), "settings").query(`SELECT value FROM ds_settings WHERE store_key = @k`)).recordset[0]?.value, {}); },
    async saveSettings(v) {
      await q().input("k", sql.NVarChar(40), "settings").input("v", sql.NVarChar(sql.MAX), JSON.stringify(v)).query(`
        IF EXISTS (SELECT 1 FROM ds_settings WHERE store_key = @k) UPDATE ds_settings SET value = @v, updated_at = SYSUTCDATETIME() WHERE store_key = @k
        ELSE INSERT INTO ds_settings (store_key, value) VALUES (@k, @v)`);
    },
    async audit(actor, action, entity, entityId, detail) {
      try {
        await q().input("a", sql.NVarChar(120), String(actor || "").slice(0, 120)).input("ac", sql.NVarChar(60), action).input("e", sql.NVarChar(30), entity).input("id", sql.Int, entityId ?? null)
          .input("d", sql.NVarChar(2000), detail ? JSON.stringify(detail).slice(0, 2000) : null).query(`INSERT INTO ds_audit (actor, action, entity, entity_id, detail) VALUES (@a, @ac, @e, @id, @d)`);
      } catch (e) { console.error("[doc-shop] audit:", e.message); }
    },
    async listAudit() { return (await q().query(`SELECT TOP 300 * FROM ds_audit ORDER BY id DESC`)).recordset.map((x) => ({ ...x, detail: parse(x.detail, null) })); },
  };
}

function memoryStore() {
  const st = { customers: [], docs: [], orders: [], settings: {}, audit: [], id: { c: 0, d: 0, o: 0, a: 0 } };
  const now = () => new Date();
  const copy = (x) => (x == null ? x : JSON.parse(JSON.stringify(x)));
  const revive = (o, keys) => { if (!o) return o; for (const k of keys) if (o[k]) o[k] = new Date(o[k]); return o; };
  const ORDER_DATES = ["created_at", "updated_at", "paid_at", "refunded_at", "claimed_at"];
  return {
    _state: st,
    async insertCustomer(c) {
      if (st.customers.some((x) => x.phone === c.phone)) throw dupErr();
      const row = { status: "active", failed_logins: 0, locked_until: null, last_login_at: null, plan_credits: 0, ...copy(c), id: ++st.id.c, created_at: now() };
      st.customers.push(row); return { ...row };
    },
    async customerByPhone(phone) { const c = st.customers.find((x) => x.phone === phone); return c ? { ...c } : null; },
    async customerById(id) { const c = st.customers.find((x) => x.id === id); return c ? { ...c } : null; },
    async updateCustomer(id, patch) { const c = st.customers.find((x) => x.id === id); if (c) Object.assign(c, patch); },
    async useCredit(id) { const c = st.customers.find((x) => x.id === id); if (!c || !(c.plan_credits > 0)) return { ok: false, left: 0 }; c.plan_credits -= 1; return { ok: true, left: c.plan_credits }; },
    async addCredits(id, n) { const c = st.customers.find((x) => x.id === id); if (!c) return 0; c.plan_credits = Math.max(0, (c.plan_credits || 0) + n); return c.plan_credits; },
    async listCustomers({ q: text } = {}) {
      const t = String(text || "").toLowerCase();
      return st.customers.filter((c) => !t || [c.name, c.phone, c.school_name, c.email].some((v) => String(v || "").toLowerCase().includes(t))).slice().reverse()
        .map((c) => ({ ...c, docs: st.docs.filter((d) => d.customer_id === c.id).length, spent: st.orders.filter((o) => o.customer_id === c.id && o.status === "paid").reduce((a, o) => a + Number(o.paid_amount || 0), 0) }));
    },
    async insertDoc(d) { const id = ++st.id.d; st.docs.push({ ...copy(d), id, paid: false, paid_order_id: null, paid_at: null, created_at: now(), updated_at: now() }); return id; },
    async getDoc(id) { const d = st.docs.find((x) => x.id === id); return d ? copy(d) : null; },
    async listDocs(customerId) { return st.docs.filter((d) => d.customer_id === customerId).slice().reverse().map((d) => { const o = copy(d); delete o.rows; delete o.header; delete o.design; return o; }); },
    async updateDoc(id, p) { const d = st.docs.find((x) => x.id === id); if (d) Object.assign(d, copy(p), { updated_at: now() }); },
    async deleteDoc(id) { st.docs = st.docs.filter((x) => x.id !== id); },
    async insertOrder(o) { const id = ++st.id.o; st.orders.push({ status: "pending", manual: false, ...copy(o), amount: Number(o.amount), id, created_at: now(), updated_at: now() }); return id; },
    async getOrder(id) { const o = st.orders.find((x) => x.id === id); return o ? orderRow(revive(copy(o), ORDER_DATES)) : null; },
    async pendingPrompts(olderThan, newerThan) {
      return st.orders.filter((o) => o.status === "pending" && !o.manual && o.checkout_request_id && new Date(o.created_at) <= olderThan && new Date(o.created_at) >= newerThan)
        .map((o) => orderRow(revive(copy(o), ORDER_DATES)));
    },
    async orderByCheckout(co) { const o = st.orders.find((x) => x.checkout_request_id === co); return o ? orderRow(revive(copy(o), ORDER_DATES)) : null; },
    async orderByReceipt(rc) { const o = st.orders.find((x) => x.mpesa_receipt === rc); return o ? orderRow(revive(copy(o), ORDER_DATES)) : null; },
    async updateOrder(id, patch, from = null) {
      const o = st.orders.find((x) => x.id === id);
      if (!o || (from && from.length && !from.includes(o.status))) return false;
      if (patch.mpesa_receipt && st.orders.some((x) => x.id !== id && x.mpesa_receipt === patch.mpesa_receipt)) throw dupErr();
      Object.assign(o, patch, { updated_at: now() }); return true;
    },
    async listOrders({ status, q: text, customerId } = {}) {
      const t = String(text || "").toLowerCase();
      const attention = (o) => (o.claim_receipt && o.status !== "paid" && o.status !== "refunded") || (o.note && o.status === "paid");
      return st.orders.filter((o) => (!status || (status === "attention" ? attention(o) : o.status === status)) && (!customerId || o.customer_id === customerId)).map((o) => {
        const c = st.customers.find((x) => x.id === o.customer_id) || {};
        return orderRow({ ...copy(o), customer_name: c.name || null, customer_phone: c.phone || null });
      }).filter((o) => !t || [o.customer_name, o.phone, o.mpesa_receipt, o.claim_receipt, o.title, String(o.id)].some((v) => String(v || "").toLowerCase().includes(t))).reverse();
    },
    async stats(monthStart) {
      const paid = st.orders.filter((o) => o.status === "paid");
      return {
        customers: st.customers.length, newCustomers: st.customers.filter((c) => c.created_at >= monthStart).length, docs: st.docs.length, paidDocs: st.docs.filter((d) => d.paid).length,
        paidOrders: paid.length, revenue: paid.reduce((a, o) => a + Number(o.paid_amount || 0), 0),
        monthRevenue: paid.filter((o) => new Date(o.paid_at) >= monthStart).reduce((a, o) => a + Number(o.paid_amount || 0), 0),
        pending: st.orders.filter((o) => o.status === "pending").length, manualPending: st.orders.filter((o) => o.status === "pending" && o.manual).length,
      };
    },
    async salesByKind() {
      const m = {};
      for (const o of st.orders.filter((x) => x.status === "paid")) { m[o.kind] = m[o.kind] || { kind: o.kind, n: 0, total: 0 }; m[o.kind].n += 1; m[o.kind].total += Number(o.paid_amount || 0); }
      return Object.values(m);
    },
    async getSettings() { return copy(st.settings); },
    async saveSettings(v) { st.settings = copy(v); },
    async audit(actor, action, entity, entityId, detail) { st.audit.push({ id: ++st.id.a, actor, action, entity, entity_id: entityId ?? null, detail: detail || null, at: now() }); },
    async listAudit() { return st.audit.slice().reverse(); },
  };
}

module.exports = { sqlStore, memoryStore, ensureDocShopSchema, STATEMENTS };
