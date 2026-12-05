/* =========================================================
   GRADING SYSTEM — validate + save (GradingSystem row id = 1)
   One place for the rules PUT /e-assessments/admin/grading-system
   has always applied, so the Finance "institution type" switch can
   load a preset with exactly the same checks.
   New: a grade band may carry `points` (CBE EE1 = 8, KCSE A = 12).
   Bands without points stay exactly as before.
========================================================== */
const sql = require("mssql");

/* -> { ok:true, value } | { ok:false, message } */
function cleanGradingPayload(body) {
  const { systemName, passMark, totalMarks, gradeBands, overallBands, minFailsForOverallFail, failOverallLabel } = body || {};
  if (!Array.isArray(gradeBands) || gradeBands.length === 0) return { ok: false, message: "At least one grade band is required" };
  if (!Array.isArray(overallBands) || overallBands.length === 0) return { ok: false, message: "At least one overall-result band is required" };

  const cleanGradeBands = gradeBands
    .map((b) => {
      const band = {
        minScore: Number(b.minScore),
        grade: String(b.grade ?? "").trim(),
        label: String(b.label ?? "").trim(),
        remark: String(b.remark ?? "").trim(),
      };
      if (b.points !== undefined && b.points !== null && String(b.points).trim() !== "") {
        const p = Number(b.points);
        if (Number.isFinite(p) && p >= 0 && p <= 100) band.points = Math.round(p * 100) / 100;
      }
      return band;
    })
    .filter((b) => !Number.isNaN(b.minScore) && b.label)
    .sort((a, b) => b.minScore - a.minScore);

  const cleanOverallBands = overallBands
    .map((b) => ({ minScore: Number(b.minScore), label: String(b.label ?? "").trim() }))
    .filter((b) => !Number.isNaN(b.minScore) && b.label)
    .sort((a, b) => b.minScore - a.minScore);

  if (!cleanGradeBands.length) return { ok: false, message: "Grade bands are invalid" };
  if (!cleanOverallBands.length) return { ok: false, message: "Overall-result bands are invalid" };

  let cleanTotalMarks = null;
  if (totalMarks !== undefined && totalMarks !== null && String(totalMarks).trim() !== "") {
    const n = Number(totalMarks);
    if (!Number.isInteger(n) || n <= 0 || n > 1000000) return { ok: false, message: "Total marks must be a whole number greater than 0 (or left blank)" };
    cleanTotalMarks = n;
  }

  let cleanMinFails = null;
  if (minFailsForOverallFail !== undefined && minFailsForOverallFail !== null && String(minFailsForOverallFail).trim() !== "") {
    const n = Number(minFailsForOverallFail);
    if (!Number.isInteger(n) || n < 0 || n > 100) return { ok: false, message: "Minimum failed subjects must be a whole number (or left blank to switch the rule off)" };
    cleanMinFails = n > 0 ? n : null;
  }

  return {
    ok: true,
    value: {
      systemName: systemName || "Standard Grading",
      passMark: Number.isFinite(Number(passMark)) ? parseInt(passMark, 10) : 40,
      totalMarks: cleanTotalMarks,
      minFailsForOverallFail: cleanMinFails,
      failOverallLabel: String(failOverallLabel ?? "").trim().slice(0, 50) || "FAIL",
      gradeBands: cleanGradeBands,
      overallBands: cleanOverallBands,
    },
  };
}

/* Upsert row id = 1 with an already-cleaned value. Returns the saved row. */
async function saveGradingSystem(pool, v, updatedBy) {
  await pool.request()
    .input("systemName", sql.NVarChar, v.systemName)
    .input("minFailsForOverallFail", sql.Int, v.minFailsForOverallFail)
    .input("failOverallLabel", sql.NVarChar, v.failOverallLabel)
    .input("totalMarks", sql.Int, v.totalMarks)
    .input("passMark", sql.Int, v.passMark)
    .input("gradeBandsJson", sql.NVarChar(sql.MAX), JSON.stringify(v.gradeBands))
    .input("overallBandsJson", sql.NVarChar(sql.MAX), JSON.stringify(v.overallBands))
    .input("updatedBy", sql.Int, updatedBy || null)
    .query(`
      IF EXISTS (SELECT * FROM GradingSystem WHERE id = 1)
        UPDATE GradingSystem SET
          systemName = @systemName,
          passMark = @passMark,
          totalMarks = @totalMarks,
          minFailsForOverallFail = @minFailsForOverallFail,
          failOverallLabel = @failOverallLabel,
          gradeBandsJson = @gradeBandsJson,
          overallBandsJson = @overallBandsJson,
          updatedAt = GETDATE(),
          updatedBy = @updatedBy
        WHERE id = 1
      ELSE
        INSERT INTO GradingSystem (id, systemName, passMark, totalMarks, minFailsForOverallFail, failOverallLabel, gradeBandsJson, overallBandsJson, updatedBy)
        VALUES (1, @systemName, @passMark, @totalMarks, @minFailsForOverallFail, @failOverallLabel, @gradeBandsJson, @overallBandsJson, @updatedBy)
    `);
  const result = await pool.request().query(`SELECT TOP 1 * FROM GradingSystem WHERE id = 1`);
  return result.recordset[0] || null;
}

module.exports = { cleanGradingPayload, saveGradingSystem };
