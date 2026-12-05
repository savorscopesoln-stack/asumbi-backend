const sql = require("mssql");
const { getPool } = require("../config/db");
const { assertValidTenant } = require("./finance.controller");
const { logFinanceAudit } = require("../utils/financeAuditLog");
const { invalidateTenant } = require("../utils/responseCache");
const { ensureSchoolSettingsStorage } = require("../routes/schoolSettings");
const { loadGradingSystem } = require("../utils/grading");
const { cleanGradingPayload, saveGradingSystem } = require("../utils/gradingSave");
const P = require("../utils/institutionProfiles");
const { loadCurriculum, presetWithOptions } = require("../utils/curriculumOptions");

/* =========================================================================
   FINANCE — INSTITUTION TYPE
   GET /api/finance/institutions/:tenantKey/institution-type
   PUT /api/finance/institutions/:tenantKey/institution-type
       body { type, showPositions?, applyGrading?, gradingPreset? }

   Same shape as financeTrial.controller.js: the institution comes from
   :tenantKey and its own pool is opened directly (never req.pool).
   protect + financeOnly apply through routes/finance.js.

   The type is stored in that institution's SchoolSettings row and read by
   every report screen through the public GET /api/school-settings, whose
   cached copy is dropped here so the change shows at once. The grading scale
   is replaced only when Finance ticks "apply the grading scale" — otherwise
   the institution's own scale (possibly edited by its admin) is kept.
========================================================================= */

const fail = (res, err, fallback) =>
  res.status(err.statusCode || 500).json({ success: false, message: err.statusCode ? err.message : fallback });

async function readCurrent(pool, tenantKey) {
  await ensureSchoolSettingsStorage(pool, sql, tenantKey);
  const r = await pool.request().query(`SELECT TOP 1 institutionType, institutionOptions FROM SchoolSettings WHERE id = 1`);
  const row = r.recordset[0] || {};
  const type = P.normaliseType(row.institutionType);
  const grading = await loadGradingSystem(pool);
  return { type, explicit: !!row.institutionType, options: P.parseOptions(type, row.institutionOptions), gradingName: grading?.systemName || "" };
}

const getInstitutionType = async (req, res) => {
  try {
    const { tenantKey } = req.params;
    assertValidTenant(tenantKey);
    const pool = await getPool(tenantKey);
    res.json({ success: true, tenantKey, ...(await readCurrent(pool, tenantKey)), catalog: P.catalogForUi() });
  } catch (err) {
    console.error("FINANCE GET INSTITUTION TYPE ERROR:", err);
    fail(res, err, "Server error loading the institution type");
  }
};

const setInstitutionType = async (req, res) => {
  try {
    const { tenantKey } = req.params;
    assertValidTenant(tenantKey);
    const checked = P.validateFinanceBody(req.body);
    if (!checked.ok) return res.status(400).json({ success: false, message: checked.message });
    const { type, options, applyGrading, preset } = checked.value;

    const pool = await getPool(tenantKey);
    const before = await readCurrent(pool, tenantKey);

    await pool.request()
      .input("t", sql.NVarChar(30), type)
      .input("o", sql.NVarChar(400), JSON.stringify(options))
      .query(`UPDATE SchoolSettings SET institutionType = @t, institutionOptions = @o, updatedAt = GETDATE() WHERE id = 1`);

    let gradingApplied = null;
    if (applyGrading) {
      // The school's own boundaries / IGCSE pass grade (Curriculum setup) apply to the preset too.
      const { options: curriculum } = await loadCurriculum(pool);
      const g = cleanGradingPayload(presetWithOptions(preset, curriculum));
      if (!g.ok) return res.status(500).json({ success: false, message: "The grading preset is invalid." }); // data bug, covered by tests
      await saveGradingSystem(pool, g.value, null);
      gradingApplied = g.value.systemName;
    }

    await logFinanceAudit(pool, {
      action: "institution_type_set",
      actorId: Number(req.user?.id) || null,
      actorRole: "finance",
      details: { from: before.type, to: type, showPositions: options.showPositions, gradingPreset: gradingApplied ? preset : null },
    });
    invalidateTenant(tenantKey); // GET /api/school-settings and /grading-system are cached per tenant

    res.json({ success: true, tenantKey, ...(await readCurrent(pool, tenantKey)), gradingApplied });
  } catch (err) {
    console.error("FINANCE SET INSTITUTION TYPE ERROR:", err);
    fail(res, err, "Server error saving the institution type");
  }
};

module.exports = { getInstitutionType, setInstitutionType };
