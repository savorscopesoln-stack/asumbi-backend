/**
 * All SQL for the student fees module lives here (SQL Server / mssql).
 * The service layer only talks to this interface, so it can be unit-tested with an
 * in-memory stand-in (see test/studentFees.test.js).
 *
 * Uses the existing Students table read-only: id, name, admissionNo, studentClass, phone, status.
 */
const sql = require("mssql");

const parseJson = (v, fallback) => {
  if (v === null || v === undefined || v === "") return fallback;
  try { return JSON.parse(v); } catch { return fallback; }
};
const num = (v) => (v === null || v === undefined ? 0 : Number(v));
const dateOnly = (v) => (v ? new Date(v).toISOString().slice(0, 10) : null);

function settingsRow(r) {
  if (!r) return null;
  return {
    school_name: r.school_name || "",
    currency: r.currency || "KES",
    lock_enabled: !!r.lock_enabled,
    lock_features: parseJson(r.lock_features, []),
    lock_mode: r.lock_mode === "percent" ? "percent" : "amount",
    lock_threshold: num(r.lock_threshold),
    registration_min_percent: num(r.registration_min_percent),
    lock_grace_days: Number(r.lock_grace_days) || 0,
    lock_message: r.lock_message || "",
    notify_on_payment: r.notify_on_payment === undefined ? true : !!r.notify_on_payment,
    notify_sms: !!r.notify_sms,
    reminders_enabled: !!r.reminders_enabled,
    reminder_every_days: Number(r.reminder_every_days) || 7,
    last_reminder_at: r.last_reminder_at || null,
    updated_by: r.updated_by || null,
    updated_at: r.updated_at || null,
  };
}
const paymentRow = (r) =>
  r && {
    ...r,
    amount: num(r.amount),
    raw: undefined, // never sent to the browser
  };
const chargeRow = (r) => r && { ...r, amount: num(r.amount), due_date: dateOnly(r.due_date) };
const intentRow = (r) => r && { ...r, amount: num(r.amount) };
const overrideRow = (r) => r && { ...r, until_date: dateOnly(r.until_date) };
const channelRow = (r) => r && { ...r, enabled: !!r.enabled, ipn_enabled: !!r.ipn_enabled, ipn_field_map: parseJson(r.ipn_field_map, null) };

function createRepo(pool) {
  const q = () => pool.request();

  return {
    /* ---------------- settings ---------------- */
    async getSettings() {
      const r = await q().query(`SELECT TOP 1 * FROM dbo.fee_settings WHERE id = 1`);
      return settingsRow(r.recordset[0]) || settingsRow({});
    },
    async saveSettings(s, by) {
      await q()
        .input("school_name", sql.NVarChar(200), s.school_name || null)
        .input("lock_enabled", sql.Bit, s.lock_enabled ? 1 : 0)
        .input("lock_features", sql.NVarChar(sql.MAX), JSON.stringify(s.lock_features || []))
        .input("lock_mode", sql.NVarChar(16), s.lock_mode === "percent" ? "percent" : "amount")
        .input("lock_threshold", sql.Decimal(18, 2), s.lock_threshold || 0)
        .input("reg_pct", sql.Decimal(5, 2), Math.min(100, Math.max(0, Number(s.registration_min_percent) || 0)))
        .input("lock_grace_days", sql.Int, s.lock_grace_days || 0)
        .input("lock_message", sql.NVarChar(500), s.lock_message || null)
        .input("notify_on_payment", sql.Bit, s.notify_on_payment ? 1 : 0)
        .input("notify_sms", sql.Bit, s.notify_sms ? 1 : 0)
        .input("reminders_enabled", sql.Bit, s.reminders_enabled ? 1 : 0)
        .input("reminder_every_days", sql.Int, s.reminder_every_days || 7)
        .input("by", sql.NVarChar(100), by || null)
        .query(`UPDATE dbo.fee_settings SET
                  school_name = @school_name, lock_enabled = @lock_enabled, lock_features = @lock_features,
                  lock_mode = @lock_mode, lock_threshold = @lock_threshold, registration_min_percent = @reg_pct, lock_grace_days = @lock_grace_days,
                  lock_message = @lock_message, notify_on_payment = @notify_on_payment, notify_sms = @notify_sms,
                  reminders_enabled = @reminders_enabled, reminder_every_days = @reminder_every_days,
                  updated_by = @by, updated_at = SYSUTCDATETIME()
                WHERE id = 1`);
    },
    async markReminderSent() {
      await q().query(`UPDATE dbo.fee_settings SET last_reminder_at = SYSUTCDATETIME() WHERE id = 1`);
    },

    /* ---------------- students (read-only) ---------------- */
    async getStudent(id) {
      const r = await q().input("id", sql.Int, id)
        .query(`SELECT id, name, admissionNo, username, studentClass, phone, status FROM Students WHERE id = @id`);
      return r.recordset[0] || null;
    },
    /** Light list used to match payments to students by admission number / phone. */
    async studentDirectory() {
      const r = await q().query(`SELECT id, name, admissionNo, username, studentClass, phone, status FROM Students`);
      return r.recordset;
    },
    async listClasses() {
      const r = await q().query(`SELECT DISTINCT studentClass FROM Students WHERE studentClass IS NOT NULL AND status <> 'graduated' ORDER BY studentClass`);
      return r.recordset.map((x) => x.studentClass);
    },
    async studentIdsForBilling({ classes = [], studentIds = [] }) {
      const req = q();
      const parts = [];
      if (classes.length) {
        parts.push(`studentClass IN (${classes.map((c, i) => { req.input(`c${i}`, sql.NVarChar(100), c); return `@c${i}`; }).join(",")})`);
      }
      if (studentIds.length) {
        parts.push(`id IN (${studentIds.map((id, i) => { req.input(`s${i}`, sql.Int, id); return `@s${i}`; }).join(",")})`);
      }
      if (!parts.length) return [];
      const r = await req.query(`SELECT id FROM Students WHERE status <> 'graduated' AND (${parts.join(" OR ")})`);
      return r.recordset.map((x) => x.id);
    },

    /* ---------------- balances ---------------- */
    async getTotals(studentId, dueCutoff) {
      const r = await q()
        .input("id", sql.Int, studentId)
        .input("cut", sql.Date, dueCutoff)
        .query(`SELECT
                  (SELECT ISNULL(SUM(amount), 0) FROM dbo.fee_charges WHERE student_id = @id AND status = N'active') AS charged,
                  (SELECT ISNULL(SUM(CASE WHEN due_date IS NULL OR due_date <= @cut THEN amount ELSE 0 END), 0)
                     FROM dbo.fee_charges WHERE student_id = @id AND status = N'active') AS dueCharged,
                  (SELECT ISNULL(SUM(amount), 0) FROM dbo.fee_payments WHERE student_id = @id AND status = N'confirmed') AS paid`);
      const x = r.recordset[0] || {};
      return { charged: num(x.charged), dueCharged: num(x.dueCharged), paid: num(x.paid) };
    },
    async listBalances({ search = "", studentClass = "", dueCutoff }) {
      const req = q().input("cut", sql.Date, dueCutoff);
      let where = `s.status <> 'graduated'`;
      if (search) { req.input("search", sql.NVarChar(120), `%${search}%`); where += ` AND (s.name LIKE @search OR s.admissionNo LIKE @search)`; }
      if (studentClass) { req.input("cls", sql.NVarChar(100), studentClass); where += ` AND s.studentClass = @cls`; }
      const r = await req.query(`
        SELECT s.id, s.name, s.admissionNo, s.username, s.studentClass, s.phone,
               ISNULL(c.charged, 0) AS charged, ISNULL(c.dueCharged, 0) AS dueCharged,
               ISNULL(p.paid, 0) AS paid, p.lastPaidAt,
               o.mode AS overrideMode, o.until_date AS overrideUntil, o.reason AS overrideReason
        FROM Students s
        LEFT JOIN (
          SELECT student_id, SUM(amount) AS charged,
                 SUM(CASE WHEN due_date IS NULL OR due_date <= @cut THEN amount ELSE 0 END) AS dueCharged
          FROM dbo.fee_charges WHERE status = N'active' GROUP BY student_id
        ) c ON c.student_id = s.id
        LEFT JOIN (
          SELECT student_id, SUM(amount) AS paid, MAX(paid_at) AS lastPaidAt
          FROM dbo.fee_payments WHERE status = N'confirmed' AND student_id IS NOT NULL GROUP BY student_id
        ) p ON p.student_id = s.id
        LEFT JOIN dbo.fee_lock_overrides o ON o.student_id = s.id
        WHERE ${where}
        ORDER BY s.studentClass, s.name`);
      return r.recordset.map((x) => ({
        ...x,
        charged: num(x.charged),
        dueCharged: num(x.dueCharged),
        paid: num(x.paid),
        override: x.overrideMode ? { mode: x.overrideMode, until_date: dateOnly(x.overrideUntil), reason: x.overrideReason } : null,
      }));
    },
    async overview() {
      const r = await q().query(`
        SELECT
          (SELECT ISNULL(SUM(amount), 0) FROM dbo.fee_charges WHERE status = N'active') AS charged,
          (SELECT ISNULL(SUM(amount), 0) FROM dbo.fee_payments WHERE status = N'confirmed') AS collected,
          (SELECT ISNULL(SUM(amount), 0) FROM dbo.fee_payments WHERE status = N'confirmed'
              AND paid_at >= DATEADD(HOUR, -3, CAST(CAST(DATEADD(HOUR, 3, SYSUTCDATETIME()) AS DATE) AS DATETIME2))) AS collectedToday,
          (SELECT ISNULL(SUM(amount), 0) FROM dbo.fee_payments WHERE status = N'confirmed' AND paid_at >= DATEADD(DAY, -30, SYSUTCDATETIME())) AS collected30d,
          (SELECT COUNT(*) FROM dbo.fee_payments WHERE status = N'unmatched') AS unmatchedCount,
          (SELECT ISNULL(SUM(amount), 0) FROM dbo.fee_payments WHERE status = N'unmatched') AS unmatchedAmount`);
      const byChannel = await q().query(`
        SELECT channel, COUNT(*) AS count, ISNULL(SUM(amount), 0) AS amount
        FROM dbo.fee_payments WHERE status = N'confirmed' AND paid_at >= DATEADD(DAY, -30, SYSUTCDATETIME())
        GROUP BY channel ORDER BY amount DESC`);
      const x = r.recordset[0] || {};
      return {
        charged: num(x.charged), collected: num(x.collected), collectedToday: num(x.collectedToday),
        collected30d: num(x.collected30d), unmatchedCount: Number(x.unmatchedCount) || 0, unmatchedAmount: num(x.unmatchedAmount),
        byChannel: byChannel.recordset.map((c) => ({ channel: c.channel, count: Number(c.count), amount: num(c.amount) })),
      };
    },

    /* ---------------- charges ---------------- */
    async listCharges(studentId) {
      const r = await q().input("id", sql.Int, studentId)
        .query(`SELECT * FROM dbo.fee_charges WHERE student_id = @id ORDER BY ISNULL(due_date, CAST(created_at AS DATE)) DESC, id DESC`);
      return r.recordset.map(chargeRow);
    },
    async getCharge(id) {
      const r = await q().input("id", sql.Int, id).query(`SELECT * FROM dbo.fee_charges WHERE id = @id`);
      return chargeRow(r.recordset[0]);
    },
    /** rows: [{student_id, description, category, term, academic_year, amount, due_date}] — inserted in one transaction. */
    async addCharges(rows, { by, batchId }) {
      if (!rows.length) return 0;
      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        const CHUNK = 100; // 9 params per row → 900 params, under SQL Server's 2100 limit
        for (let i = 0; i < rows.length; i += CHUNK) {
          const req = new sql.Request(tx);
          const values = rows.slice(i, i + CHUNK).map((row, j) => {
            const k = `${i + j}`;
            req.input(`sid${k}`, sql.Int, row.student_id);
            req.input(`d${k}`, sql.NVarChar(200), row.description);
            req.input(`cat${k}`, sql.NVarChar(60), row.category || null);
            req.input(`t${k}`, sql.NVarChar(40), row.term || null);
            req.input(`y${k}`, sql.NVarChar(20), row.academic_year || null);
            req.input(`a${k}`, sql.Decimal(18, 2), row.amount);
            req.input(`due${k}`, sql.Date, row.due_date || null);
            req.input(`b${k}`, sql.NVarChar(40), batchId || null);
            req.input(`by${k}`, sql.NVarChar(100), by || null);
            return `(@sid${k}, @d${k}, @cat${k}, @t${k}, @y${k}, @a${k}, @due${k}, @b${k}, @by${k})`;
          });
          await req.query(`INSERT INTO dbo.fee_charges (student_id, description, category, term, academic_year, amount, due_date, batch_id, created_by)
                           VALUES ${values.join(",")}`);
        }
        await tx.commit();
        return rows.length;
      } catch (e) {
        await tx.rollback().catch(() => {});
        throw e;
      }
    },
    async voidCharge(id, reason, by) {
      const r = await q().input("id", sql.Int, id).input("reason", sql.NVarChar(300), reason).input("by", sql.NVarChar(100), by || null)
        .query(`UPDATE dbo.fee_charges SET status = N'void', void_reason = @reason, voided_by = @by, voided_at = SYSUTCDATETIME()
                OUTPUT INSERTED.* WHERE id = @id AND status = N'active'`);
      return chargeRow(r.recordset[0]);
    },
    async voidBatch(batchId, reason, by) {
      const r = await q().input("b", sql.NVarChar(40), batchId).input("reason", sql.NVarChar(300), reason).input("by", sql.NVarChar(100), by || null)
        .query(`UPDATE dbo.fee_charges SET status = N'void', void_reason = @reason, voided_by = @by, voided_at = SYSUTCDATETIME()
                OUTPUT INSERTED.student_id WHERE batch_id = @b AND status = N'active'`);
      return r.recordset.map((x) => x.student_id);
    },
    async listBatches(limit = 50) {
      const r = await q().input("n", sql.Int, limit).query(`
        SELECT TOP (@n) batch_id, MIN(description) AS description, MIN(term) AS term, MIN(academic_year) AS academic_year,
               MIN(due_date) AS due_date, COUNT(DISTINCT student_id) AS students, COUNT(*) AS items, COUNT(DISTINCT description) AS item_types,
               SUM(CASE WHEN status = N'active' THEN amount ELSE 0 END) AS total,
               SUM(CASE WHEN status = N'active' THEN 1 ELSE 0 END) AS active,
               MIN(created_by) AS created_by, MIN(created_at) AS created_at
        FROM dbo.fee_charges WHERE batch_id IS NOT NULL
        GROUP BY batch_id ORDER BY MIN(created_at) DESC`);
      return r.recordset.map((b) => ({ ...b, total: num(b.total), due_date: dateOnly(b.due_date), students: Number(b.students), items: Number(b.items), item_types: Number(b.item_types), active: Number(b.active) }));
    },

    /** The distinct fee items of one billing batch (used to start a fee structure from it). */
    async batchItems(batchId) {
      const r = await q().input("b", sql.NVarChar(40), batchId).query(`
        SELECT description, MIN(category) AS category, MAX(amount) AS amount, MIN(term) AS term, MIN(academic_year) AS academic_year
        FROM dbo.fee_charges WHERE batch_id = @b AND status = N'active'
        GROUP BY description ORDER BY MIN(id)`);
      return r.recordset.map((x) => ({ description: x.description, category: x.category || null, amount: num(x.amount), term: x.term || null, academic_year: x.academic_year || null }));
    },

    /* ---------------- payments ---------------- */
    async listPayments({ status = "", studentId = null, search = "", from = null, to = null, limit = 500 }) {
      const req = q().input("n", sql.Int, Math.min(Math.max(Number(limit) || 500, 1), 2000));
      const where = ["1 = 1"];
      if (status) { req.input("st", sql.NVarChar(16), status); where.push("p.status = @st"); }
      if (studentId) { req.input("sid", sql.Int, studentId); where.push("p.student_id = @sid"); }
      if (from) { req.input("from", sql.Date, from); where.push("p.paid_at >= @from"); }
      if (to) { req.input("to", sql.Date, to); where.push("p.paid_at < DATEADD(DAY, 1, CAST(@to AS DATETIME2))"); }
      if (search) {
        req.input("q", sql.NVarChar(120), `%${search}%`);
        where.push("(p.provider_ref LIKE @q OR p.account_ref LIKE @q OR p.payer_name LIKE @q OR p.payer_phone LIKE @q OR p.narration LIKE @q OR s.name LIKE @q OR s.admissionNo LIKE @q)");
      }
      const r = await req.query(`
        SELECT TOP (@n) p.id, p.student_id, p.amount, p.currency, p.channel, p.provider, p.bank_key, p.provider_ref, p.account_ref,
               p.payer_name, p.payer_phone, p.narration, p.status, p.paid_at, p.recorded_by, p.allocated_by, p.allocated_at,
               p.reversed_reason, p.reversed_by, p.reversed_at, p.created_at,
               s.name AS student_name, s.admissionNo AS admission_no, s.studentClass AS student_class
        FROM dbo.fee_payments p LEFT JOIN Students s ON s.id = p.student_id
        WHERE ${where.join(" AND ")}
        ORDER BY p.paid_at DESC, p.id DESC`);
      return r.recordset.map(paymentRow);
    },
    async getPayment(id) {
      const r = await q().input("id", sql.Int, id).query(`
        SELECT p.*, s.name AS student_name, s.admissionNo AS admission_no, s.studentClass AS student_class
        FROM dbo.fee_payments p LEFT JOIN Students s ON s.id = p.student_id WHERE p.id = @id`);
      return paymentRow(r.recordset[0]);
    },
    /** Sets the receipt verification code once (never overwrites) and returns the stored one. */
    async ensureVerifyCode(id, code) {
      const r = await q().input("id", sql.Int, id).input("c", sql.NVarChar(16), code).query(`
        UPDATE dbo.fee_payments SET verify_code = @c WHERE id = @id AND verify_code IS NULL;
        SELECT verify_code FROM dbo.fee_payments WHERE id = @id`);
      return (r.recordset[0] && r.recordset[0].verify_code) || null;
    },
    /** Public receipt check: the payment + student name for a verification code (or null). */
    async findPaymentByVerifyCode(code) {
      const r = await q().input("c", sql.NVarChar(16), code).query(`
        SELECT TOP 1 p.id, p.amount, p.currency, p.channel, p.provider, p.bank_key, p.provider_ref, p.status, p.paid_at,
               p.student_id, s.name AS student_name
        FROM dbo.fee_payments p LEFT JOIN Students s ON s.id = p.student_id
        WHERE p.verify_code = @c`);
      return paymentRow(r.recordset[0]) || null;
    },
    async getPaymentByRef(provider, providerRef) {
      const r = await q().input("p", sql.NVarChar(40), provider).input("r", sql.NVarChar(100), providerRef)
        .query(`SELECT * FROM dbo.fee_payments WHERE provider = @p AND provider_ref = @r`);
      return paymentRow(r.recordset[0]);
    },
    /** Idempotent: the same (provider, provider_ref) twice returns the first row with duplicate = true. */
    async insertPayment(p) {
      try {
        const r = await q()
          .input("student_id", sql.Int, p.student_id || null)
          .input("amount", sql.Decimal(18, 2), p.amount)
          .input("currency", sql.NVarChar(8), p.currency || "KES")
          .input("channel", sql.NVarChar(30), p.channel)
          .input("provider", sql.NVarChar(40), p.provider)
          .input("bank_key", sql.NVarChar(40), p.bank_key || null)
          .input("provider_ref", sql.NVarChar(100), p.provider_ref)
          .input("account_ref", sql.NVarChar(100), p.account_ref || null)
          .input("payer_name", sql.NVarChar(150), p.payer_name || null)
          .input("payer_phone", sql.NVarChar(30), p.payer_phone || null)
          .input("narration", sql.NVarChar(400), p.narration ? String(p.narration).slice(0, 400) : null)
          .input("status", sql.NVarChar(16), p.status)
          .input("paid_at", sql.DateTime2, p.paid_at || new Date())
          .input("recorded_by", sql.NVarChar(100), p.recorded_by || null)
          .input("raw", sql.NVarChar(sql.MAX), p.raw ? JSON.stringify(p.raw) : null)
          .query(`INSERT INTO dbo.fee_payments
                    (student_id, amount, currency, channel, provider, bank_key, provider_ref, account_ref, payer_name, payer_phone,
                     narration, status, paid_at, recorded_by, raw)
                  OUTPUT INSERTED.*
                  VALUES (@student_id, @amount, @currency, @channel, @provider, @bank_key, @provider_ref, @account_ref, @payer_name,
                          @payer_phone, @narration, @status, @paid_at, @recorded_by, @raw)`);
        return { payment: paymentRow(r.recordset[0]), duplicate: false };
      } catch (e) {
        const n = e && (e.number || e.originalError?.info?.number);
        if (n === 2627 || n === 2601) {
          return { payment: await this.getPaymentByRef(p.provider, p.provider_ref), duplicate: true };
        }
        throw e;
      }
    },
    async allocatePayment(id, studentId, by) {
      const r = await q().input("id", sql.Int, id).input("sid", sql.Int, studentId).input("by", sql.NVarChar(100), by || null)
        .query(`UPDATE dbo.fee_payments SET student_id = @sid, status = N'confirmed', allocated_by = @by, allocated_at = SYSUTCDATETIME()
                OUTPUT INSERTED.* WHERE id = @id AND status = N'unmatched'`);
      return paymentRow(r.recordset[0]);
    },
    async reversePayment(id, reason, by) {
      const r = await q().input("id", sql.Int, id).input("reason", sql.NVarChar(300), reason).input("by", sql.NVarChar(100), by || null)
        .query(`UPDATE dbo.fee_payments SET status = N'reversed', reversed_reason = @reason, reversed_by = @by, reversed_at = SYSUTCDATETIME()
                OUTPUT INSERTED.* WHERE id = @id AND status <> N'reversed'`);
      return paymentRow(r.recordset[0]);
    },

    /* ---------------- payment intents (STK push / card checkout in progress) ---------------- */
    async createIntent(i) {
      const r = await q()
        .input("student_id", sql.Int, i.student_id)
        .input("amount", sql.Decimal(18, 2), i.amount)
        .input("channel", sql.NVarChar(30), i.channel)
        .input("phone", sql.NVarChar(30), i.phone || null)
        .input("merchant_ref", sql.NVarChar(60), i.merchant_ref)
        .query(`INSERT INTO dbo.fee_payment_intents (student_id, amount, channel, phone, merchant_ref)
                OUTPUT INSERTED.* VALUES (@student_id, @amount, @channel, @phone, @merchant_ref)`);
      return intentRow(r.recordset[0]);
    },
    async getIntent(id) {
      const r = await q().input("id", sql.Int, id).query(`SELECT * FROM dbo.fee_payment_intents WHERE id = @id`);
      return intentRow(r.recordset[0]);
    },
    async getIntentByRequestId(requestId) {
      const r = await q().input("r", sql.NVarChar(100), requestId).query(`SELECT * FROM dbo.fee_payment_intents WHERE provider_request_id = @r`);
      return intentRow(r.recordset[0]);
    },
    async getIntentByMerchantRef(ref) {
      const r = await q().input("r", sql.NVarChar(60), ref).query(`SELECT * FROM dbo.fee_payment_intents WHERE merchant_ref = @r`);
      return intentRow(r.recordset[0]);
    },
    /** Only moves a pending intent; returns null when it was already finished (so callbacks can't double-apply). */
    async updateIntent(id, patch, { onlyIfPending = false } = {}) {
      const req = q().input("id", sql.Int, id);
      const sets = ["updated_at = SYSUTCDATETIME()"];
      if (patch.status !== undefined) { req.input("status", sql.NVarChar(16), patch.status); sets.push("status = @status"); }
      if (patch.provider_request_id !== undefined) { req.input("prid", sql.NVarChar(100), patch.provider_request_id); sets.push("provider_request_id = @prid"); }
      if (patch.result_desc !== undefined) { req.input("rd", sql.NVarChar(300), String(patch.result_desc || "").slice(0, 300)); sets.push("result_desc = @rd"); }
      if (patch.payment_id !== undefined) { req.input("pid", sql.Int, patch.payment_id); sets.push("payment_id = @pid"); }
      const r = await req.query(`UPDATE dbo.fee_payment_intents SET ${sets.join(", ")} OUTPUT INSERTED.*
                                 WHERE id = @id${onlyIfPending ? " AND status = N'pending'" : ""}`);
      return intentRow(r.recordset[0]);
    },
    async listIntents(studentId, limit = 10) {
      const r = await q().input("id", sql.Int, studentId).input("n", sql.Int, limit)
        .query(`SELECT TOP (@n) * FROM dbo.fee_payment_intents WHERE student_id = @id ORDER BY id DESC`);
      return r.recordset.map(intentRow);
    },

    /* ---------------- lock overrides ---------------- */
    async getOverride(studentId) {
      const r = await q().input("id", sql.Int, studentId).query(`SELECT * FROM dbo.fee_lock_overrides WHERE student_id = @id`);
      return overrideRow(r.recordset[0]);
    },
    async setOverride(studentId, { mode, until_date, reason }, by) {
      await q()
        .input("id", sql.Int, studentId)
        .input("mode", sql.NVarChar(10), mode)
        .input("until", sql.Date, until_date || null)
        .input("reason", sql.NVarChar(300), reason || null)
        .input("by", sql.NVarChar(100), by || null)
        .query(`MERGE dbo.fee_lock_overrides AS t
                USING (SELECT @id AS student_id) AS s ON t.student_id = s.student_id
                WHEN MATCHED THEN UPDATE SET mode = @mode, until_date = @until, reason = @reason, set_by = @by, set_at = SYSUTCDATETIME()
                WHEN NOT MATCHED THEN INSERT (student_id, mode, until_date, reason, set_by) VALUES (@id, @mode, @until, @reason, @by);`);
    },
    async clearOverride(studentId) {
      await q().input("id", sql.Int, studentId).query(`DELETE FROM dbo.fee_lock_overrides WHERE student_id = @id`);
    },

    /* ---------------- channels (bank accounts, paybills) ---------------- */
    async listChannels() {
      const r = await q().query(`SELECT * FROM dbo.fee_channels`);
      return r.recordset.map(channelRow);
    },
    async getChannel(key) {
      const r = await q().input("k", sql.NVarChar(40), key).query(`SELECT * FROM dbo.fee_channels WHERE channel_key = @k`);
      return channelRow(r.recordset[0]);
    },
    async saveChannel(key, c, by) {
      await q()
        .input("k", sql.NVarChar(40), key)
        .input("enabled", sql.Bit, c.enabled ? 1 : 0)
        .input("account_name", sql.NVarChar(150), c.account_name || null)
        .input("account_number", sql.NVarChar(60), c.account_number || null)
        .input("branch", sql.NVarChar(100), c.branch || null)
        .input("paybill", sql.NVarChar(20), c.paybill || null)
        .input("account_format", sql.NVarChar(100), c.account_format || null)
        .input("ipn_enabled", sql.Bit, c.ipn_enabled ? 1 : 0)
        .input("ipn_field_map", sql.NVarChar(sql.MAX), c.ipn_field_map ? JSON.stringify(c.ipn_field_map) : null)
        .input("notes", sql.NVarChar(300), c.notes || null)
        .input("by", sql.NVarChar(100), by || null)
        .query(`MERGE dbo.fee_channels AS t
                USING (SELECT @k AS channel_key) AS s ON t.channel_key = s.channel_key
                WHEN MATCHED THEN UPDATE SET enabled = @enabled, account_name = @account_name, account_number = @account_number,
                     branch = @branch, paybill = @paybill, account_format = @account_format, ipn_enabled = @ipn_enabled,
                     ipn_field_map = @ipn_field_map, notes = @notes, updated_by = @by, updated_at = SYSUTCDATETIME()
                WHEN NOT MATCHED THEN INSERT (channel_key, enabled, account_name, account_number, branch, paybill, account_format,
                     ipn_enabled, ipn_field_map, notes, updated_by, updated_at)
                     VALUES (@k, @enabled, @account_name, @account_number, @branch, @paybill, @account_format,
                     @ipn_enabled, @ipn_field_map, @notes, @by, SYSUTCDATETIME());`);
    },

    /* ---------------- audit ---------------- */
    async audit(actor, action, studentId, detail) {
      try {
        await q()
          .input("actor", sql.NVarChar(100), actor || null)
          .input("action", sql.NVarChar(60), action)
          .input("sid", sql.Int, studentId || null)
          .input("detail", sql.NVarChar(sql.MAX), detail ? JSON.stringify(detail) : null)
          .query(`INSERT INTO dbo.fee_audit (actor, action, student_id, detail) VALUES (@actor, @action, @sid, @detail)`);
      } catch (e) {
        console.error("fee_audit insert failed:", e.message); // never block a payment on the audit log
      }
    },
    async listAudit(limit = 200) {
      const r = await q().input("n", sql.Int, limit).query(`
        SELECT TOP (@n) a.id, a.actor, a.action, a.student_id, a.detail, a.created_at, s.name AS student_name, s.admissionNo AS admission_no
        FROM dbo.fee_audit a LEFT JOIN Students s ON s.id = a.student_id ORDER BY a.id DESC`);
      return r.recordset.map((x) => ({ ...x, detail: parseJson(x.detail, null) }));
    },
  };
}

module.exports = { createRepo };
