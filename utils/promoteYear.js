/* =========================================================================
   PROMOTE YEAR  (admin dashboard "Promote year" -> POST /api/promote-years)

   The confirmation on the dashboard says: "Move every student up one year of
   study? Final-year students will be marked as graduated." The old handler did
   only the second half, so Year 1 and Year 2 students never moved up.

   In ONE transaction (all or nothing):
     1. active final-year students get a Graduations row (once) and status
        'graduated';
     2. every other active student moves up one year;
     3. the promotion date is stored.
   Graduated / inactive students are never touched, so earlier graduates are
   not counted again.

   D17:
   - The final year is a School Setting (SchoolSettings.finalYear, 1–8; empty = 3,
     the value used everywhere before), so 2- and 4-year programmes work.
   - A second promotion within 6 months is refused (it would move everyone up
     twice). The refusal throws { code: "TOO_SOON", lastPromotedAt, nextAllowedAt }.
========================================================================= */
const DEFAULT_FINAL_YEAR = 3;
const MIN_GAP_DAYS = 183;

const cleanFinalYear = (v) => {
  const n = Number.parseInt(v, 10);
  return Number.isInteger(n) && n >= 1 && n <= 8 ? n : DEFAULT_FINAL_YEAR;
};

async function promoteYear(pool, sql, { now = new Date() } = {}) {
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    // Columns added on first use (idempotent), then the settings row is locked for the whole run,
    // so two admins clicking at the same moment cannot both promote.
    await new sql.Request(tx).query(`
      IF OBJECT_ID(N'SchoolSettings', N'U') IS NOT NULL AND COL_LENGTH('SchoolSettings', 'finalYear') IS NULL
        ALTER TABLE SchoolSettings ADD finalYear INT NULL;
      IF OBJECT_ID(N'SchoolSettings', N'U') IS NOT NULL AND COL_LENGTH('SchoolSettings', 'lastPromotedAt') IS NULL
        ALTER TABLE SchoolSettings ADD lastPromotedAt DATETIME NULL;
    `);
    const st = await new sql.Request(tx).query(`
      IF OBJECT_ID(N'SchoolSettings', N'U') IS NOT NULL
        SELECT TOP 1 finalYear, lastPromotedAt FROM SchoolSettings WITH (UPDLOCK, HOLDLOCK) WHERE id = 1
    `);
    const row = (st && st.recordset && st.recordset[0]) || {};
    const finalYear = cleanFinalYear(row.finalYear);
    if (row.lastPromotedAt) {
      const last = new Date(row.lastPromotedAt);
      const nextAllowedAt = new Date(last.getTime() + MIN_GAP_DAYS * 86400000);
      if (now < nextAllowedAt) {
        const e = new Error("Students were already promoted recently.");
        Object.assign(e, { code: "TOO_SOON", lastPromotedAt: last, nextAllowedAt });
        throw e;
      }
    }

    const grads = await new sql.Request(tx)
      .input("finalYear", sql.Int, finalYear)
      .query(`SELECT id, name, admissionNo, studentClass FROM Students WITH (UPDLOCK, HOLDLOCK) WHERE yearOfStudy >= @finalYear AND status = 'active'`);
    const year = now.getFullYear();
    for (const s of grads.recordset || []) {
      await new sql.Request(tx)
        .input("studentId", sql.Int, s.id)
        .input("name", sql.NVarChar, s.name)
        .input("admissionNo", sql.NVarChar, s.admissionNo)
        .input("studentClass", sql.NVarChar, s.studentClass)
        .input("graduationYear", sql.Int, year)
        .query(`
          IF NOT EXISTS (SELECT 1 FROM Graduations WHERE studentId = @studentId)
            INSERT INTO Graduations (studentId, name, admissionNo, studentClass, graduationYear)
            VALUES (@studentId, @name, @admissionNo, @studentClass, @graduationYear);
          UPDATE Students SET status = 'graduated' WHERE id = @studentId;
        `);
    }
    const up = await new sql.Request(tx)
      .input("finalYear", sql.Int, finalYear)
      .query(`UPDATE Students SET yearOfStudy = yearOfStudy + 1 WHERE status = 'active' AND yearOfStudy >= 1 AND yearOfStudy < @finalYear`);
    await new sql.Request(tx).query(`
      IF OBJECT_ID(N'SchoolSettings', N'U') IS NOT NULL
        UPDATE SchoolSettings SET lastPromotedAt = GETDATE() WHERE id = 1
    `);
    await tx.commit();
    return { promoted: (up.rowsAffected && up.rowsAffected[0]) || 0, graduated: (grads.recordset || []).length, finalYear };
  } catch (err) {
    try { await tx.rollback(); } catch { /* already rolled back */ }
    throw err;
  }
}

module.exports = { promoteYear, cleanFinalYear, DEFAULT_FINAL_YEAR, MIN_GAP_DAYS };
