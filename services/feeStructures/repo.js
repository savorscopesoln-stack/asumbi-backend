/**
 * Fee structures — SQL Server repository. Same interface as tests/feeStructures.memoryRepo.js.
 * Rows come back as plain objects with the JSON columns already parsed (see rowOf).
 */
const sql = require("mssql");

const parse = (s, fallback) => {
  if (s == null || s === "") return fallback;
  try { const v = JSON.parse(s); return v == null ? fallback : v; } catch { return fallback; }
};

function rowOf(r) {
  if (!r) return null;
  return {
    id: r.id,
    name: r.name,
    academic_year: r.academic_year,
    classes: parse(r.classes_json, []),
    residence: r.residence || "all",
    terms: parse(r.terms_json, []),
    items: parse(r.items_json, []),
    due_dates: parse(r.due_dates_json, {}),
    notes: r.notes || "",
    status: r.status || "draft",
    share_code: r.share_code || null,
    billed: parse(r.billed_json, {}),
    published_at: r.published_at || null,
    last_sent_at: r.last_sent_at || null,
    created_by: r.created_by || null,
    created_at: r.created_at || null,
    updated_by: r.updated_by || null,
    updated_at: r.updated_at || null,
  };
}

function createRepo(pool) {
  const q = () => pool.request();
  const bindRow = (req, s) => req
    .input("name", sql.NVarChar(120), s.name)
    .input("ay", sql.NVarChar(20), s.academic_year)
    .input("classes", sql.NVarChar(sql.MAX), JSON.stringify(s.classes || []))
    .input("res", sql.NVarChar(10), s.residence || "all")
    .input("terms", sql.NVarChar(sql.MAX), JSON.stringify(s.terms || []))
    .input("items", sql.NVarChar(sql.MAX), JSON.stringify(s.items || []))
    .input("due", sql.NVarChar(sql.MAX), JSON.stringify(s.due_dates || {}))
    .input("notes", sql.NVarChar(2000), s.notes || null);

  return {
    async list() {
      const r = await q().query(`SELECT * FROM fee_structures ORDER BY academic_year DESC, name`);
      return r.recordset.map(rowOf);
    },
    async get(id) {
      const r = await q().input("id", sql.Int, id).query(`SELECT * FROM fee_structures WHERE id = @id`);
      return rowOf(r.recordset[0]);
    },
    async getByShareCode(code) {
      const r = await q().input("c", sql.NVarChar(16), code).query(`SELECT * FROM fee_structures WHERE share_code = @c`);
      return rowOf(r.recordset[0]);
    },
    async insert(s, by) {
      const r = await bindRow(q(), s)
        .input("by", sql.NVarChar(100), by || null)
        .query(`INSERT INTO fee_structures (name, academic_year, classes_json, residence, terms_json, items_json, due_dates_json, notes, created_by)
                OUTPUT INSERTED.id
                VALUES (@name, @ay, @classes, @res, @terms, @items, @due, @notes, @by)`);
      return r.recordset[0].id;
    },
    async update(id, s, by) {
      await bindRow(q(), s)
        .input("id", sql.Int, id)
        .input("by", sql.NVarChar(100), by || null)
        .query(`UPDATE fee_structures SET name = @name, academic_year = @ay, classes_json = @classes, residence = @res,
                  terms_json = @terms, items_json = @items, due_dates_json = @due, notes = @notes,
                  updated_by = @by, updated_at = SYSUTCDATETIME()
                WHERE id = @id`);
    },
    async remove(id) {
      await q().input("id", sql.Int, id).query(`DELETE FROM fee_structures WHERE id = @id`);
    },
    async setStatus(id, status, by) {
      await q().input("id", sql.Int, id).input("st", sql.NVarChar(16), status).input("by", sql.NVarChar(100), by || null)
        .query(`UPDATE fee_structures SET status = @st, updated_by = @by, updated_at = SYSUTCDATETIME(),
                  published_at = CASE WHEN @st = N'published' THEN SYSUTCDATETIME() ELSE published_at END
                WHERE id = @id`);
    },
    async setShareCode(id, code) {
      await q().input("id", sql.Int, id).input("c", sql.NVarChar(16), code).query(`UPDATE fee_structures SET share_code = @c WHERE id = @id`);
    },
    async setBilled(id, billed) {
      await q().input("id", sql.Int, id).input("b", sql.NVarChar(sql.MAX), JSON.stringify(billed || {}))
        .query(`UPDATE fee_structures SET billed_json = @b WHERE id = @id`);
    },
    async markSent(id) {
      await q().input("id", sql.Int, id).query(`UPDATE fee_structures SET last_sent_at = SYSUTCDATETIME() WHERE id = @id`);
    },

    /** Current students in the classes, with the contacts recorded at admission (when that table exists). */
    async audience({ classes = [] }) {
      if (!classes.length) return [];
      const t = await q().query(`SELECT CASE WHEN OBJECT_ID(N'student_admission_details', N'U') IS NULL THEN 0 ELSE 1 END AS has`);
      const hasDetails = !!(t.recordset[0] && t.recordset[0].has);
      const req = q();
      const list = classes.map((c, i) => { req.input(`c${i}`, sql.NVarChar(100), c); return `@c${i}`; }).join(",");
      const r = await req.query(hasDetails
        ? `SELECT s.id, s.name, s.admissionNo, s.studentClass, s.phone, s.email,
                  d.residence, d.guardian1_name, d.guardian1_phone, d.guardian2_phone, d.guardian3_phone, d.guardian1_email
             FROM Students s LEFT JOIN student_admission_details d ON d.student_id = s.id
            WHERE s.status <> 'graduated' AND s.studentClass IN (${list})
            ORDER BY s.studentClass, s.name`
        : `SELECT s.id, s.name, s.admissionNo, s.studentClass, s.phone, s.email,
                  CAST(NULL AS NVARCHAR(10)) AS residence, CAST(NULL AS NVARCHAR(150)) AS guardian1_name,
                  CAST(NULL AS NVARCHAR(30)) AS guardian1_phone, CAST(NULL AS NVARCHAR(30)) AS guardian2_phone, CAST(NULL AS NVARCHAR(30)) AS guardian3_phone,
                  CAST(NULL AS NVARCHAR(150)) AS guardian1_email
             FROM Students s
            WHERE s.status <> 'graduated' AND s.studentClass IN (${list})
            ORDER BY s.studentClass, s.name`);
      return r.recordset;
    },

    /** The signed-in student's class and boarder / day status. */
    async studentProfile(studentId) {
      const r = await q().input("id", sql.Int, studentId).query(`
        IF OBJECT_ID(N'student_admission_details', N'U') IS NOT NULL
          SELECT s.id, s.studentClass, d.residence FROM Students s
            LEFT JOIN student_admission_details d ON d.student_id = s.id WHERE s.id = @id
        ELSE
          SELECT s.id, s.studentClass, CAST(NULL AS NVARCHAR(10)) AS residence FROM Students s WHERE s.id = @id`);
      return r.recordset[0] || null;
    },

    async audit(actor, action, detail) {
      try {
        await q()
          .input("actor", sql.NVarChar(100), actor || null)
          .input("action", sql.NVarChar(60), action)
          .input("detail", sql.NVarChar(sql.MAX), detail ? JSON.stringify(detail) : null)
          .query(`INSERT INTO fee_audit (actor, action, student_id, detail) VALUES (@actor, @action, NULL, @detail)`);
      } catch (e) {
        console.warn("[fee-structures] audit skipped:", e.message);
      }
    },
  };
}

module.exports = { createRepo, rowOf };
