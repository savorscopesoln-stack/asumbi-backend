/* =========================================================================
   AUTOMATIC BILLING (update 68) — the tables, in each school's OWN database (or its own schema for a shared
   school). Names are never schema-qualified, so a shared school's rows stay in its own schema.
     billing_settings  one row (id = 1): the school's plan, next due date, grace / read-only days, automation on/off
     billing_invoices  which finance_invoices rows this feature made, and what paying each one gives
                       (subscription period, exam credits, AI-marking top-up, SMS bundle, a module)
     billing_payments  every M-Pesa prompt sent from the school's Subscription & payments page
     billing_events    reminders sent and what happened (one row per reminder, so none is sent twice)
   Prices for every school live in Doravo's own database (pf_billing_prices, catalog tenant).
========================================================================= */
const sql = require("mssql");
const P = require("./plans");

const SCHEMA = [
  `IF OBJECT_ID('billing_settings', 'U') IS NULL
   CREATE TABLE billing_settings (
     id INT NOT NULL PRIMARY KEY CONSTRAINT CK_billing_settings_one CHECK (id = 1),
     plan_type NVARCHAR(30) NOT NULL CONSTRAINT DF_billing_settings_plan DEFAULT 'per_learner_year',
     rate DECIMAL(18,2) NOT NULL CONSTRAINT DF_billing_settings_rate DEFAULT 0,
     min_amount DECIMAL(18,2) NOT NULL CONSTRAINT DF_billing_settings_min DEFAULT 0,
     next_due DATE NULL,
     auto_on BIT NOT NULL CONSTRAINT DF_billing_settings_auto DEFAULT 0,
     grace_days INT NOT NULL CONSTRAINT DF_billing_settings_grace DEFAULT 3,
     readonly_days INT NOT NULL CONSTRAINT DF_billing_settings_ro DEFAULT 2,
     lead_days INT NOT NULL CONSTRAINT DF_billing_settings_lead DEFAULT 14,
     hold_until DATE NULL,
     notify_phone NVARCHAR(20) NULL,
     note NVARCHAR(300) NULL,
     updated_by NVARCHAR(120) NULL,
     updatedAt DATETIME2 NOT NULL CONSTRAINT DF_billing_settings_upd DEFAULT SYSUTCDATETIME()
   )`,
  `IF OBJECT_ID('billing_invoices', 'U') IS NULL
   CREATE TABLE billing_invoices (
     invoice_id INT NOT NULL PRIMARY KEY,
     kind NVARCHAR(20) NOT NULL,
     period_due DATE NULL,
     label NVARCHAR(200) NULL,
     learners INT NULL,
     payload NVARCHAR(2000) NULL,
     fulfilled_at DATETIME2 NULL,
     fulfil_note NVARCHAR(300) NULL,
     createdAt DATETIME2 NOT NULL CONSTRAINT DF_billing_invoices_at DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID('billing_invoices') AND name = 'UX_billing_invoices_period')
   CREATE UNIQUE INDEX UX_billing_invoices_period ON billing_invoices (period_due) WHERE kind = 'subscription'`,
  `IF OBJECT_ID('billing_payments', 'U') IS NULL
   CREATE TABLE billing_payments (
     id INT IDENTITY(1,1) PRIMARY KEY,
     invoice_id INT NOT NULL,
     checkout_id NVARCHAR(100) NULL,
     phone NVARCHAR(20) NULL,
     amount DECIMAL(18,2) NOT NULL,
     status NVARCHAR(20) NOT NULL CONSTRAINT DF_billing_payments_status DEFAULT 'pending',
     receipt NVARCHAR(40) NULL,
     note NVARCHAR(300) NULL,
     requested_by NVARCHAR(120) NULL,
     createdAt DATETIME2 NOT NULL CONSTRAINT DF_billing_payments_at DEFAULT SYSUTCDATETIME(),
     updatedAt DATETIME2 NOT NULL CONSTRAINT DF_billing_payments_upd DEFAULT SYSUTCDATETIME()
   )`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID('billing_payments') AND name = 'IX_billing_payments_checkout')
   CREATE INDEX IX_billing_payments_checkout ON billing_payments (checkout_id)`,
  `IF OBJECT_ID('billing_events', 'U') IS NULL
   CREATE TABLE billing_events (
     id INT IDENTITY(1,1) PRIMARY KEY,
     kind NVARCHAR(40) NOT NULL,
     ref NVARCHAR(100) NOT NULL,
     detail NVARCHAR(400) NULL,
     createdAt DATETIME2 NOT NULL CONSTRAINT DF_billing_events_at DEFAULT SYSUTCDATETIME(),
     CONSTRAINT UQ_billing_events UNIQUE (kind, ref)
   )`,
];

const ensured = new WeakMap(); // pool -> promise
function ensureBillingSchema(pool) {
  if (!ensured.has(pool)) {
    ensured.set(pool, (async () => { for (const s of SCHEMA) await pool.request().batch(s); })().catch((e) => { ensured.delete(pool); throw e; }));
  }
  return ensured.get(pool);
}

const settingsView = (r) => (r ? {
  planType: P.PLAN_KEYS.includes(r.plan_type) ? r.plan_type : P.DEFAULT_PLAN, rate: Number(r.rate) || 0, minAmount: Number(r.min_amount) || 0,
  nextDue: P.toDay(r.next_due), auto: !!r.auto_on, graceDays: Number(r.grace_days), readonlyDays: Number(r.readonly_days), leadDays: Number(r.lead_days),
  holdUntil: P.toDay(r.hold_until), notifyPhone: r.notify_phone || null, note: r.note || null, updatedBy: r.updated_by || null, updatedAt: r.updatedAt || null,
} : null);

function sqlStore(pool) {
  const q = () => pool.request();
  return {
    pool,
    ensure: () => ensureBillingSchema(pool),
    /* read without creating anything: a school Finance never set up has no billing tables (null) */
    async getSettings() {
      const r = await q().query(`IF OBJECT_ID('billing_settings', 'U') IS NULL SELECT TOP 0 1 AS id ELSE SELECT * FROM billing_settings WHERE id = 1`);
      return settingsView(r.recordset[0]);
    },
    /* the oldest subscription invoice that is still unpaid (status issued) */
    async openSubscription() {
      const r = await q().query(`IF OBJECT_ID('billing_invoices', 'U') IS NULL SELECT TOP 0 1 AS invoice_id ELSE
        SELECT TOP 1 b.invoice_id, b.period_due, b.label, i.total_amount, i.invoice_number, i.status
        FROM billing_invoices b JOIN finance_invoices i ON i.id = b.invoice_id
        WHERE b.kind = 'subscription' AND i.status = 'issued' ORDER BY b.period_due`);
      return r.recordset[0] || null;
    },
    async saveSettings(v, by) {
      await q()
        .input("pt", sql.NVarChar(30), v.planType).input("rate", sql.Decimal(18, 2), v.rate).input("min", sql.Decimal(18, 2), v.minAmount)
        .input("due", sql.Date, v.nextDue).input("auto", sql.Bit, v.auto ? 1 : 0).input("g", sql.Int, v.graceDays).input("ro", sql.Int, v.readonlyDays)
        .input("lead", sql.Int, v.leadDays).input("hold", sql.Date, v.holdUntil).input("ph", sql.NVarChar(20), v.notifyPhone)
        .input("note", sql.NVarChar(300), v.note).input("by", sql.NVarChar(120), by ? String(by).slice(0, 120) : null)
        .query(`MERGE billing_settings AS t USING (SELECT 1 AS id) AS s ON t.id = s.id
          WHEN MATCHED THEN UPDATE SET plan_type=@pt, rate=@rate, min_amount=@min, next_due=@due, auto_on=@auto, grace_days=@g, readonly_days=@ro,
            lead_days=@lead, hold_until=@hold, notify_phone=@ph, note=@note, updated_by=@by, updatedAt=SYSUTCDATETIME()
          WHEN NOT MATCHED THEN INSERT (id, plan_type, rate, min_amount, next_due, auto_on, grace_days, readonly_days, lead_days, hold_until, notify_phone, note, updated_by)
            VALUES (1, @pt, @rate, @min, @due, @auto, @g, @ro, @lead, @hold, @ph, @note, @by);`);
    },
    async setNextDue(from, to) { // only moves it on when it still says `from` (two payments never skip two periods)
      const r = await q().input("f", sql.Date, from).input("t", sql.Date, to)
        .query(`UPDATE billing_settings SET next_due = @t, updatedAt = SYSUTCDATETIME() OUTPUT INSERTED.id WHERE id = 1 AND next_due = @f`);
      return !!r.recordset.length;
    },
    async learners() {
      try {
        const r = await q().query(`SELECT COUNT(*) AS n FROM Students WHERE LOWER(ISNULL(CAST(status AS NVARCHAR(40)), 'active')) = 'active'`);
        return Number(r.recordset[0].n) || 0;
      } catch {
        try { const r = await q().query(`SELECT COUNT(*) AS n FROM Students`); return Number(r.recordset[0].n) || 0; } catch { return 0; }
      }
    },
    async profile() {
      try {
        const r = await q().query(`SELECT TOP 1 schoolName, email, phone FROM SchoolSettings WHERE id = 1`);
        return r.recordset[0] || {};
      } catch { return {}; }
    },
    /* every invoice that is not paid / void, with its billing link (if any) */
    async openInvoices() {
      const r = await q().query(`SELECT i.id, i.invoice_number, i.total_amount, i.currency, i.status, i.due_date, i.issue_date, i.invoice_type, i.items_json, i.notes,
          b.kind, b.period_due, b.label, b.learners, b.payload
        FROM finance_invoices i LEFT JOIN billing_invoices b ON b.invoice_id = i.id
        WHERE i.status = 'issued' ORDER BY CASE WHEN i.due_date IS NULL THEN 1 ELSE 0 END, i.due_date, i.id`);
      return r.recordset;
    },
    async recentInvoices(limit = 30) {
      const r = await q().input("n", sql.Int, limit).query(`SELECT TOP (@n) i.id, i.invoice_number, i.total_amount, i.currency, i.status, i.due_date, i.issue_date, i.paid_at,
          b.kind, b.label, rc.id AS receipt_id, rc.receipt_number
        FROM finance_invoices i LEFT JOIN billing_invoices b ON b.invoice_id = i.id
        LEFT JOIN finance_receipts rc ON rc.invoice_id = i.id
        ORDER BY i.id DESC`);
      return r.recordset;
    },
    async invoice(id) {
      const r = await q().input("id", sql.Int, id).query(`SELECT i.*, b.kind, b.period_due, b.label, b.learners, b.payload, b.fulfilled_at
        FROM finance_invoices i LEFT JOIN billing_invoices b ON b.invoice_id = i.id WHERE i.id = @id`);
      return r.recordset[0] || null;
    },
    async subscriptionFor(due) {
      const r = await q().input("d", sql.Date, due).query(`SELECT b.*, i.status FROM billing_invoices b LEFT JOIN finance_invoices i ON i.id = b.invoice_id
        WHERE b.kind = 'subscription' AND b.period_due = @d`);
      return r.recordset[0] || null;
    },
    async linkInvoice({ invoiceId, kind, periodDue = null, label = null, learners = null, payload = null }) {
      await q().input("id", sql.Int, invoiceId).input("k", sql.NVarChar(20), kind).input("d", sql.Date, periodDue).input("l", sql.NVarChar(200), label)
        .input("n", sql.Int, learners).input("p", sql.NVarChar(2000), payload ? JSON.stringify(payload) : null)
        .query(`INSERT INTO billing_invoices (invoice_id, kind, period_due, label, learners, payload) VALUES (@id, @k, @d, @l, @n, @p)`);
    },
    async dropLink(invoiceId) { await q().input("id", sql.Int, invoiceId).query(`DELETE FROM billing_invoices WHERE invoice_id = @id`); },
    /* paid but not yet given (paid by M-Pesa a moment ago, or confirmed by hand by Finance) */
    async unfulfilledPaid() {
      const r = await q().query(`SELECT b.invoice_id FROM billing_invoices b JOIN finance_invoices i ON i.id = b.invoice_id
        WHERE i.status = 'paid' AND b.fulfilled_at IS NULL`);
      return r.recordset.map((x) => x.invoice_id);
    },
    /* voided subscription invoices of the current due date: Finance let the school off that period */
    async claimFulfil(invoiceId) {
      const r = await q().input("id", sql.Int, invoiceId)
        .query(`UPDATE billing_invoices SET fulfilled_at = SYSUTCDATETIME(), fulfil_note = NULL OUTPUT INSERTED.* WHERE invoice_id = @id AND fulfilled_at IS NULL`);
      return r.recordset[0] || null;
    },
    async unclaimFulfil(invoiceId, note) {
      await q().input("id", sql.Int, invoiceId).input("n", sql.NVarChar(300), String(note || "").slice(0, 300))
        .query(`UPDATE billing_invoices SET fulfilled_at = NULL, fulfil_note = @n WHERE invoice_id = @id`);
    },
    async addPayment({ invoiceId, checkoutId, phone, amount, status, note, by }) {
      const r = await q().input("i", sql.Int, invoiceId).input("c", sql.NVarChar(100), checkoutId || null).input("p", sql.NVarChar(20), phone || null)
        .input("a", sql.Decimal(18, 2), amount).input("s", sql.NVarChar(20), status).input("n", sql.NVarChar(300), note || null).input("b", sql.NVarChar(120), by ? String(by).slice(0, 120) : null)
        .query(`INSERT INTO billing_payments (invoice_id, checkout_id, phone, amount, status, note, requested_by) OUTPUT INSERTED.* VALUES (@i, @c, @p, @a, @s, @n, @b)`);
      return r.recordset[0];
    },
    async payment(id) { const r = await q().input("id", sql.Int, id).query(`SELECT * FROM billing_payments WHERE id = @id`); return r.recordset[0] || null; },
    async paymentByCheckout(c) { const r = await q().input("c", sql.NVarChar(100), c).query(`SELECT TOP 1 * FROM billing_payments WHERE checkout_id = @c ORDER BY id DESC`); return r.recordset[0] || null; },
    async pendingFor(invoiceId) {
      const r = await q().input("i", sql.Int, invoiceId).query(`SELECT TOP 1 * FROM billing_payments WHERE invoice_id = @i AND status = 'pending' AND createdAt > DATEADD(MINUTE, -3, SYSUTCDATETIME()) ORDER BY id DESC`);
      return r.recordset[0] || null;
    },
    async stalePending() {
      const r = await q().query(`SELECT * FROM billing_payments WHERE status = 'pending' AND createdAt < DATEADD(SECOND, -60, SYSUTCDATETIME()) AND createdAt > DATEADD(DAY, -2, SYSUTCDATETIME())`);
      return r.recordset;
    },
    async setPayment(id, { status, receipt, note }, onlyFrom = null) {
      const r = await q().input("id", sql.Int, id).input("s", sql.NVarChar(20), status).input("r", sql.NVarChar(40), receipt || null).input("n", sql.NVarChar(300), note ? String(note).slice(0, 300) : null)
        .input("f", sql.NVarChar(20), onlyFrom)
        .query(`UPDATE billing_payments SET status = @s, receipt = COALESCE(@r, receipt), note = COALESCE(@n, note), updatedAt = SYSUTCDATETIME()
          OUTPUT INSERTED.id WHERE id = @id AND (@f IS NULL OR status = @f)`);
      return !!r.recordset.length;
    },
    async recentPayments(limit = 20) {
      const r = await q().input("n", sql.Int, limit).query(`SELECT TOP (@n) p.*, i.invoice_number FROM billing_payments p LEFT JOIN finance_invoices i ON i.id = p.invoice_id ORDER BY p.id DESC`);
      return r.recordset;
    },
    /* true when this event is new (so the reminder is sent once) */
    async once(kind, ref, detail) {
      try {
        await q().input("k", sql.NVarChar(40), kind).input("r", sql.NVarChar(100), String(ref).slice(0, 100)).input("d", sql.NVarChar(400), detail ? String(detail).slice(0, 400) : null)
          .query(`INSERT INTO billing_events (kind, ref, detail) VALUES (@k, @r, @d)`);
        return true;
      } catch (e) {
        if (/UQ_billing_events|duplicate key|unique/i.test(e.message)) return false;
        throw e;
      }
    },
    async event(kind, ref, detail) { return this.once(kind, `${ref}:${Date.now()}`, detail); },
    async recentEvents(limit = 20) {
      const r = await q().input("n", sql.Int, limit).query(`SELECT TOP (@n) kind, ref, detail, createdAt FROM billing_events ORDER BY id DESC`);
      return r.recordset;
    },
  };
}

/* ---------------- the price list (Doravo's own database) ---------------- */
const PRICE_SCHEMA = `IF OBJECT_ID('pf_billing_prices', 'U') IS NULL
  CREATE TABLE pf_billing_prices (id INT NOT NULL PRIMARY KEY CONSTRAINT CK_pf_billing_prices_one CHECK (id = 1), json NVARCHAR(MAX) NOT NULL,
    updated_by NVARCHAR(120) NULL, updatedAt DATETIME2 NOT NULL CONSTRAINT DF_pf_billing_prices_upd DEFAULT SYSUTCDATETIME())`;
function priceStore(pool) {
  let ready = null;
  const ensure = () => (ready = ready || pool.request().batch(PRICE_SCHEMA).catch((e) => { ready = null; throw e; }));
  return {
    async get() {
      await ensure();
      const r = await pool.request().query(`SELECT json FROM pf_billing_prices WHERE id = 1`);
      try { return r.recordset[0] ? JSON.parse(r.recordset[0].json) : null; } catch { return null; }
    },
    async save(value, by) {
      await ensure();
      await pool.request().input("j", sql.NVarChar(sql.MAX), JSON.stringify(value)).input("b", sql.NVarChar(120), by ? String(by).slice(0, 120) : null)
        .query(`MERGE pf_billing_prices AS t USING (SELECT 1 AS id) AS s ON t.id = s.id
          WHEN MATCHED THEN UPDATE SET json = @j, updated_by = @b, updatedAt = SYSUTCDATETIME()
          WHEN NOT MATCHED THEN INSERT (id, json, updated_by) VALUES (1, @j, @b);`);
    },
  };
}

module.exports = { ensureBillingSchema, sqlStore, priceStore, settingsView, SCHEMA };
