/* =========================================================================
   CURRICULUM OPTIONS — choices each school makes during setup
   (School Settings -> Curriculum setup). Finance still sets the institution
   type; these are the decisions that differ from school to school inside a
   type, so they are the school's own:

     igcsePassGrade      Cambridge: the lowest grade counted as a pass (C or G).
     boundaries          International scales: this school's grade boundaries
                         (Edexcel 9 to 1, IB 1 to 7, IGCSE, A Level), e.g. from
                         the latest exam series. Empty = the published defaults.
     cbetTheoryWeight    TVET: the default theory share of a unit (10/30/40/50).
     competencyRaters    CBE: who may rate core competencies and values: the
                         office only, the class teacher (and the office), or also
                         every teacher who teaches the class.
     pciMode             CBE: KICD Pertinent and Contemporary Issues on the
                         report card: off, a short note, or rated EE/ME/AE/BE.
     timetableMode       Timetabling: fixed (the office generates class
                         timetables), registration (students register for
                         courses from the bulletin and build their own), or both.

   Stored as JSON in SchoolSettings.curriculumOptions. normalise() always
   returns a complete object, so callers never deal with missing keys.
========================================================================= */
const { DATA, getType, normaliseType, gradingPreset } = require("./institutionProfiles");

const RATERS = ["office_only", "class_teacher", "class_and_subject_teachers"];
const PCI_MODES = ["off", "note", "rated"];
const TIMETABLE_MODES = ["fixed", "registration", "both"];
const THEORY_WEIGHTS = (DATA.cbet.theoryWeights || []).map(([w]) => Number(w));

/* Presets whose boundaries a school of this type may adjust. */
const BOUNDARY_PRESETS = {
  cambridge: ["cambridge_igcse", "alevel_astar_e"],
  edexcel: ["gcse_9to1", "alevel_astar_e"],
  ib: ["ib_1to7"],
};

/* The grade that counts as the pass on each adjustable scale (pass mark = its lowest score). */
const PASS_GRADE = { gcse_9to1: "4", ib_1to7: "4", alevel_astar_e: "E" };

const defaultsFor = (type) => ({
  igcsePassGrade: "C",
  boundaries: {},
  cbetTheoryWeight: DATA.cbet.defaultTheoryWeight,
  competencyRaters: "class_teacher",
  pciMode: "off",
  timetableMode: type === "tvet" ? "both" : "fixed",
  setupDone: false,
});

/* Grade -> lowest score, validated against the preset: every grade present, whole numbers 0..100,
   strictly falling from the top grade down, the bottom grade stays at 0. -> {ok, value} | {ok:false, message} */
function cleanBoundaries(presetKey, raw) {
  const p = DATA.gradingPresets[presetKey];
  if (!p) return { ok: false, message: "Unknown grading scale." };
  if (!raw || typeof raw !== "object") return { ok: true, value: null };
  const out = {};
  let prev = 101;
  for (let i = 0; i < p.gradeBands.length; i++) {
    const band = p.gradeBands[i];
    const last = i === p.gradeBands.length - 1;
    const v = last ? 0 : Number(raw[band.grade]);
    if (!last && (!Number.isInteger(v) || v < 1 || v > 100)) return { ok: false, message: `Grade ${band.grade}: enter a whole number from 1 to 100.` };
    if (v >= prev) return { ok: false, message: `Grade ${band.grade} must start below the grade above it.` };
    out[band.grade] = v;
    prev = v;
  }
  return { ok: true, value: out };
}

function normalise(typeKey, raw) {
  const type = normaliseType(typeKey);
  const d = defaultsFor(type);
  let r = raw;
  if (typeof r === "string") { try { r = JSON.parse(r); } catch { r = null; } }
  if (!r || typeof r !== "object") return d;
  const out = { ...d };
  if (r.igcsePassGrade === "C" || r.igcsePassGrade === "G") out.igcsePassGrade = r.igcsePassGrade;
  if (THEORY_WEIGHTS.includes(Number(r.cbetTheoryWeight))) out.cbetTheoryWeight = Number(r.cbetTheoryWeight);
  if (RATERS.includes(r.competencyRaters)) out.competencyRaters = r.competencyRaters;
  if (PCI_MODES.includes(r.pciMode)) out.pciMode = r.pciMode;
  if (TIMETABLE_MODES.includes(r.timetableMode)) out.timetableMode = r.timetableMode;
  out.setupDone = r.setupDone === true;
  if (r.boundaries && typeof r.boundaries === "object") {
    for (const key of Object.keys(r.boundaries)) {
      if (!Object.prototype.hasOwnProperty.call(DATA.gradingPresets, key)) continue;
      const c = cleanBoundaries(key, r.boundaries[key]);
      if (c.ok && c.value) out.boundaries[key] = c.value;
    }
  }
  return out;
}

/* Validate a PUT body (strict: a bad value is an error, not silently dropped). */
function validate(typeKey, body) {
  const type = normaliseType(typeKey);
  const b = body || {};
  if (b.igcsePassGrade != null && !["C", "G"].includes(b.igcsePassGrade)) return { ok: false, message: "The IGCSE pass grade must be C or G." };
  if (b.cbetTheoryWeight != null && !THEORY_WEIGHTS.includes(Number(b.cbetTheoryWeight))) return { ok: false, message: "Choose one of the offered theory shares." };
  if (b.competencyRaters != null && !RATERS.includes(b.competencyRaters)) return { ok: false, message: "Choose who may rate competencies." };
  if (b.pciMode != null && !PCI_MODES.includes(b.pciMode)) return { ok: false, message: "Choose how PCIs appear on the report card." };
  if (b.timetableMode != null && !TIMETABLE_MODES.includes(b.timetableMode)) return { ok: false, message: "Choose a timetabling mode." };
  const boundaries = {};
  if (b.boundaries && typeof b.boundaries === "object") {
    const allowed = BOUNDARY_PRESETS[type] || [];
    for (const [key, val] of Object.entries(b.boundaries)) {
      if (!allowed.includes(key)) return { ok: false, message: "Those grade boundaries do not apply to this institution type." };
      if (val == null) continue; // null = back to the published defaults
      const c = cleanBoundaries(key, val);
      if (!c.ok) return c;
      boundaries[key] = c.value;
    }
  }
  return { ok: true, value: normalise(type, { ...b, boundaries, setupDone: true }) };
}

/* The grading scale for a preset with this school's choices applied (shape of gradingPreset()). */
function presetWithOptions(presetKey, opts) {
  const base = gradingPreset(presetKey);
  if (!base) return null;
  const mins = (opts && opts.boundaries && opts.boundaries[presetKey]) || null;
  if (mins) {
    const oldToNew = new Map();
    base.gradeBands = base.gradeBands.map((band) => {
      const v = mins[band.grade];
      if (!Number.isInteger(v)) return band;
      oldToNew.set(band.minScore, v);
      return { ...band, minScore: v };
    });
    base.overallBands = base.overallBands.map((band) => (oldToNew.has(band.minScore) ? { ...band, minScore: oldToNew.get(band.minScore) } : band));
  }
  const passGrade = presetKey === "cambridge_igcse" ? (opts?.igcsePassGrade || "C") : PASS_GRADE[presetKey];
  const pb = passGrade && base.gradeBands.find((band) => band.grade === passGrade);
  if (pb) base.passMark = pb.minScore;
  return base;
}

/* What the Curriculum setup screen shows for this type. */
function setupCatalog(typeKey) {
  const type = normaliseType(typeKey);
  const t = getType(type);
  return {
    type,
    show: {
      igcsePassGrade: type === "cambridge",
      boundaries: (BOUNDARY_PRESETS[type] || []).length > 0,
      cbetTheoryWeight: !!t.cbetComponents,
      competencyRaters: !!t.competencies,
      pciMode: !!t.competencies,
      timetableMode: true,
    },
    boundaryPresets: (BOUNDARY_PRESETS[type] || []).map((key) => ({
      key,
      name: DATA.gradingPresets[key].name,
      grades: DATA.gradingPresets[key].gradeBands.map((band) => ({ grade: band.grade, defaultMin: band.minScore })),
    })),
    theoryWeights: DATA.cbet.theoryWeights,
    pcis: DATA.cbe.pcis || [],
  };
}

/* Read this school's options straight from SchoolSettings (never throws: defaults on any problem,
   e.g. a tenant whose SchoolSettings columns have not been added yet). */
async function loadCurriculum(pool) {
  try {
    const r = await pool.request().query(`SELECT TOP 1 * FROM SchoolSettings WHERE id = 1`);
    const row = require("./miniSchools").overlaySettings(r.recordset[0] || {}); // update 53: mini school type
    return { type: normaliseType(row.institutionType), options: normalise(row.institutionType, row.curriculumOptions) };
  } catch {
    return { type: normaliseType(null), options: defaultsFor(normaliseType(null)) };
  }
}

module.exports = { loadCurriculum, normalise, validate, presetWithOptions, setupCatalog, cleanBoundaries, defaultsFor, BOUNDARY_PRESETS, RATERS, PCI_MODES, TIMETABLE_MODES };
