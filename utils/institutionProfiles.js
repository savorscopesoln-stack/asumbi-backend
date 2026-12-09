/* =========================================================================
   INSTITUTION TYPES (curriculum profiles)
   Finance picks one type per institution: Teacher Training College (the
   original behaviour, and the default), Junior School (CBE), Senior School
   (CBE / KCSE), TVET (CBET, TVET CDACC) or Technical Training Institute
   (KNEC modular + CBET). The type decides the wording on report cards, the
   report layout (positions, points, competence), the grading presets an admin
   can load and the rubric templates teachers start from.

   The data lives in institutionProfiles.data.json, an exact copy of
   frontend/src/config/institutionProfiles.json (a test keeps them equal).
   Stored per tenant in SchoolSettings.institutionType (+ institutionOptions,
   JSON), written only by Finance.
========================================================================= */
const DATA = require("./institutionProfiles.data.json");

const TYPE_KEYS = Object.freeze([...DATA.order]);
const DEFAULT_TYPE = DATA.defaultType;

const isKnownType = (key) => typeof key === "string" && Object.prototype.hasOwnProperty.call(DATA.types, key);
const normaliseType = (key) => (isKnownType(key) ? key : DEFAULT_TYPE);
const getType = (key) => DATA.types[normaliseType(key)];

/* Options Finance may set on top of the type (only these keys are kept). */
function cleanOptions(typeKey, raw) {
  const t = getType(typeKey);
  const out = { showPositions: !!t.report.positions };
  if (raw && typeof raw === "object" && typeof raw.showPositions === "boolean") out.showPositions = raw.showPositions;
  return out;
}

function parseOptions(typeKey, json) {
  if (!json) return cleanOptions(typeKey, null);
  try { return cleanOptions(typeKey, typeof json === "string" ? JSON.parse(json) : json); } catch { return cleanOptions(typeKey, null); }
}

/* A grading preset in exactly the shape PUT /e-assessments/admin/grading-system stores. */
function gradingPreset(presetKey) {
  const p = DATA.gradingPresets[presetKey];
  if (!p) return null;
  return {
    systemName: p.name,
    passMark: p.passMark,
    totalMarks: null,
    minFailsForOverallFail: p.minFailsForOverallFail ?? null,
    failOverallLabel: p.failOverallLabel || "FAIL",
    gradeBands: p.gradeBands.map((b) => ({ ...b })),
    overallBands: p.overallBands.map((b) => ({ ...b })),
  };
}

/* Presets an institution of this type may load (its own list first). */
const presetsForType = (typeKey) => getType(typeKey).gradingPresets.filter((k) => DATA.gradingPresets[k]);

/* A rubric template expanded into the LMS rubric shape (criteria x levels with points). */
const round2 = (n) => Math.round(n * 100) / 100;
function rubricTemplate(key) {
  const t = DATA.rubricTemplates[key];
  if (!t) return null;
  return {
    title: t.title,
    description: t.description || "",
    criteria: t.criteria.map((c) => ({
      title: c.title,
      description: c.description || "",
      weight: c.weight,
      outcomeIds: [],
      levels: t.levels.map(([label, description, share]) => ({ label, description: description || "", points: round2(c.weight * share) })),
    })),
  };
}

/* Everything the Finance panel needs to draw the picker. */
function catalogForUi() {
  return {
    order: TYPE_KEYS,
    defaultType: DEFAULT_TYPE,
    types: Object.fromEntries(TYPE_KEYS.map((k) => {
      const t = DATA.types[k];
      return [k, {
        label: t.label, short: t.short, desc: t.desc, body: t.body, curriculum: t.curriculum, levels: t.levels, family: t.family || "kenya",
        positions: !!t.report.positions, layout: t.report.layout, defaultGrading: t.defaultGrading,
        gradingPresets: presetsForType(k).map((p) => ({ key: p, name: DATA.gradingPresets[p].name, desc: DATA.gradingPresets[p].desc })),
      }];
    })),
  };
}

/* body: { type, showPositions?, applyGrading?, gradingPreset? } -> { ok, value | message } */
function validateFinanceBody(body) {
  const b = body && typeof body === "object" ? body : {};
  if (!isKnownType(b.type)) return { ok: false, message: "Choose a valid institution type." };
  const options = cleanOptions(b.type, { showPositions: typeof b.showPositions === "boolean" ? b.showPositions : undefined });
  const applyGrading = b.applyGrading === true;
  let preset = null;
  if (applyGrading) {
    preset = b.gradingPreset ? String(b.gradingPreset) : getType(b.type).defaultGrading;
    if (!presetsForType(b.type).includes(preset)) return { ok: false, message: "That grading preset is not available for this institution type." };
  }
  return { ok: true, value: { type: b.type, options, applyGrading, preset } };
}

/* What server-made documents (PDF, Excel) need about the institution, from its SchoolSettings row:
   wording, layout, whether positions show. TTC (and anything unknown) gives exactly the old wording. */
function profileFromSettings(row) {
  row = require("./miniSchools").overlaySettings(row); // update 53: a mini school's member sees its type
  const key = normaliseType(row && row.institutionType);
  const t = DATA.types[key];
  const options = parseOptions(key, row && row.institutionOptions);
  return {
    key,
    isTtc: key === "ttc",
    family: t.family || "kenya",
    label: t.label,
    short: t.short,
    layout: t.report.layout,
    totals: t.report.totals,
    gradeHeader: t.report.gradeHeader || null,
    pointsHeader: t.report.pointsHeader || null,
    showPositions: !!options.showPositions,
    competencies: !!t.competencies,
    cbetComponents: !!t.cbetComponents,
    terms: { ...t.terms },
  };
}

module.exports = {
  profileFromSettings,
  DATA, TYPE_KEYS, DEFAULT_TYPE, isKnownType, normaliseType, getType, cleanOptions, parseOptions,
  gradingPreset, presetsForType, rubricTemplate, catalogForUi, validateFinanceBody,
};
