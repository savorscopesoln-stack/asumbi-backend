/* =========================================================================
   CBET UNIT MARKS (TVET CDACC)
   A unit of competency is assessed in theory and in practice, each by
   formative (continuous) and summative (end of unit) assessment:

     theory    = formative theory    x 60% + summative theory    x 40%
     practical = formative practical x 60% + summative practical x 40%
     overall   = theory x w% + practical x (100 - w)%     w = the unit's theory share
                                                           (10 at Levels 3-4, 30 or 40 at Level 6)
     Competent = theory >= 40 AND practical >= 50 AND overall >= 50

   The weights and pass marks come from institutionProfiles.data.json ("cbet")
   so they are in one place. A component with no theory (w = 0) or no practice
   (w = 100) is not required. Pure functions, no database access.
========================================================================= */
const { DATA } = require("./institutionProfiles");

const CFG = Object.freeze({ ...DATA.cbet });
const r2 = (n) => Math.round(n * 100) / 100;

const num = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
};

/* A mark must be empty or 0..100. -> null | number | NaN (invalid) */
function cleanMark(v) {
  const n = num(v);
  if (n === null) return null;
  if (Number.isNaN(n) || n < 0 || n > 100) return NaN;
  return r2(n);
}

function cleanTheoryWeight(v) {
  const n = Number.parseInt(v, 10);
  if (!Number.isInteger(n) || n < 0 || n > 100) return CFG.defaultTheoryWeight;
  return n;
}

/* Blend formative and summative; both are needed for a component result. */
function blend(formative, summative, cfg = CFG) {
  if (formative == null || summative == null) return null;
  return r2((formative * cfg.formativeWeight + summative * cfg.summativeWeight) / (cfg.formativeWeight + cfg.summativeWeight));
}

/**
 * row: { formativeTheory, formativePractical, summativeTheory, summativePractical, theoryWeight }
 * -> { theory, practical, overall, complete, competent, reasons[], status: "C" | "NYC" | "INCOMPLETE" }
 */
function computeUnit(row, cfg = CFG) {
  const w = cleanTheoryWeight(row && row.theoryWeight);
  const needTheory = w > 0;
  const needPractical = w < 100;
  const theory = needTheory ? blend(num(row.formativeTheory), num(row.summativeTheory), cfg) : null;
  const practical = needPractical ? blend(num(row.formativePractical), num(row.summativePractical), cfg) : null;
  const complete = (!needTheory || theory != null) && (!needPractical || practical != null);
  if (!complete) {
    return { theory, practical, overall: null, theoryWeight: w, complete: false, competent: false, reasons: [], status: "INCOMPLETE" };
  }
  const overall = r2(((needTheory ? theory : 0) * w + (needPractical ? practical : 0) * (100 - w)) / 100);
  const reasons = [];
  if (needTheory && theory < cfg.theoryPass) reasons.push(`theory below ${cfg.theoryPass}`);
  if (needPractical && practical < cfg.practicalPass) reasons.push(`practical below ${cfg.practicalPass}`);
  if (overall < cfg.overallPass) reasons.push(`overall below ${cfg.overallPass}`);
  const competent = reasons.length === 0;
  return { theory, practical, overall, theoryWeight: w, complete: true, competent, reasons, status: competent ? "C" : "NYC" };
}

/* Rating label for a computed unit: the grading band for the overall mark, but never above
   "Not Yet Competent" when a component failed. */
function ratingFor(result, gradeFor) {
  if (!result || !result.complete) return "Incomplete";
  if (!result.competent) return "Not Yet Competent";
  const band = typeof gradeFor === "function" ? gradeFor(result.overall) : null;
  return (band && band.label) || "Competent";
}

module.exports = { CFG, cleanMark, cleanTheoryWeight, blend, computeUnit, ratingFor };
