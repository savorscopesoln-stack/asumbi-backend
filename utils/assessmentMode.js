/* =========================================================================
   ASSESSMENT MODE — how a school runs its examinations and assessments:
   "online", "paper" (pen and paper) or "blend" (a mix of the two).

   Chosen by the school admin during the first school setup (the
   /school-setup assessment-mode step) and changeable later under
   Settings > School settings. Stored on the school's single
   SchoolSettings row (assessmentMode column); NULL means the school has
   not picked yet, which behaves exactly like "blend" — the behaviour
   every school had before this setting existed, so nothing changes for
   existing schools until they choose.

   The mode is a DEFAULT, not a lock: a new main examination starts in
   the school's mode (Online school -> Online, Pen-and-paper school ->
   Paper and pen, Blend -> Online as before), but the office can still
   pick the other way for a specific examination — the screens warn
   when the choice differs from the school's mode. Analytics and
   reports are deliberately unaffected: the same figures are worked
   out from the marks whether papers were sat online or the marks were
   typed in from pen-and-paper papers (per-paper question/time
   analysis simply has nothing to say about a paper paper).
========================================================================= */
const sqlLibDefault = () => require("mssql");

const MODES = ["online", "paper", "blend"];
const DEFAULT_MODE = "blend"; // unset / unrecognised = blend (today's behaviour)

const ALIASES = {
  online: ["online", "on-line", "online-only", "electronic", "digital", "e-assessment"],
  paper: ["paper", "pen", "paper-and-pen", "paper and pen", "pen-and-paper", "pen and paper", "offline", "paper-only", "pen-only"],
  blend: ["blend", "blended", "mix", "mixed", "mixed-mode", "hybrid", "both", "combination", "mix-of-both"],
};

const INFO = {
  online: {
    mode: "online",
    label: "Online",
    title: "Online",
    description: "Students sit exams and assessments on devices in Doravo. New examinations start as Online.",
    defaultDelivery: "online",
  },
  paper: {
    mode: "paper",
    label: "Pen and paper",
    title: "Pen and paper",
    description: "Students write on paper and subject teachers type the marks in. New examinations start as Paper and pen.",
    defaultDelivery: "paper",
  },
  blend: {
    mode: "blend",
    label: "Blend (mix)",
    title: "Blend (mix)",
    description: "A mix: each examination can be Online or Paper and pen, chosen when the examination is created. New examinations start as Online until you pick otherwise.",
    defaultDelivery: "online",
  },
};

/** "online" | "paper" | "blend" for a sent/stored value, or null when nothing usable was sent. */
function normalizeMode(v) {
  if (v === undefined || v === null || v === "") return null;
  const s = String(v).trim().toLowerCase().replace(/\s+/g, " ");
  for (const mode of MODES) if (ALIASES[mode].includes(s)) return mode;
  return null;
}

/** The mode a school is effectively on: its stored choice, or blend when unset. */
function effectiveMode(stored) {
  return normalizeMode(stored) || DEFAULT_MODE;
}

/** True when the school has actually picked a mode (setup or School Settings). */
function isExplicit(stored) {
  return normalizeMode(stored) !== null;
}

function info(stored) {
  return { ...INFO[effectiveMode(stored)], explicit: isExplicit(stored) };
}

/** The delivery a new main examination starts with under this school mode. */
function defaultDelivery(stored) {
  return INFO[effectiveMode(stored)].defaultDelivery;
}

/**
 * A warning when an examination's delivery differs from an explicitly
 * chosen school mode, or null when it agrees (or the school never
 * picked). The choice is allowed — never blocked — this only explains it.
 */
function deliveryWarning(stored, delivery) {
  const mode = normalizeMode(stored);
  if (!mode || mode === "blend") return null;
  const d = String(delivery || "").trim().toLowerCase() === "paper" ? "paper" : "online";
  if (mode === "online" && d === "paper") {
    return "Your school chose Online in setup, so new examinations start as Online. You can still run this one on paper and pen.";
  }
  if (mode === "paper" && d === "online") {
    return "Your school chose Pen and paper in setup, so new examinations start as Paper and pen. You can still run this one online.";
  }
  return null;
}

const err = (status, message) => Object.assign(new Error(message), { status });

/** The picked mode, or a 400 error the route layer can send as-is. */
function cleanModeOrThrow(v) {
  const mode = normalizeMode(v);
  if (!mode) throw err(400, "Pick how your school runs its exams: Online, Pen and paper, or Blend (a mix).");
  return mode;
}

/* ---------------- storage (SchoolSettings.assessmentMode) ---------------- */
const ensuredPools = new WeakSet();
async function ensureAssessmentModeColumn(pool, sql = sqlLibDefault()) {
  if (!pool || ensuredPools.has(pool)) return;
  await pool.request().query(`
    IF OBJECT_ID(N'SchoolSettings', N'U') IS NOT NULL
       AND COL_LENGTH(N'SchoolSettings', N'assessmentMode') IS NULL
      ALTER TABLE SchoolSettings ADD assessmentMode NVARCHAR(20) NULL`);
  ensuredPools.add(pool);
}

/** { stored, mode, explicit } for this school; blend/unset when anything is missing. */
async function loadAssessmentMode(pool, sql = sqlLibDefault()) {
  try {
    await ensureAssessmentModeColumn(pool, sql);
    const r = await pool.request().query(`SELECT TOP 1 assessmentMode FROM SchoolSettings WHERE id = 1`);
    const stored = normalizeMode(r && r.recordset && r.recordset[0] && r.recordset[0].assessmentMode);
    return { stored, mode: effectiveMode(stored), explicit: !!stored };
  } catch (_) {
    return { stored: null, mode: DEFAULT_MODE, explicit: false };
  }
}

/** Save the school's picked mode. Returns the cleaned mode. */
async function saveAssessmentMode(pool, sql, v, userId) {
  const mode = cleanModeOrThrow(v);
  await ensureAssessmentModeColumn(pool, sql);
  const updated = await pool.request()
    .input("m", sql.NVarChar(20), mode)
    .input("u", sql.Int, Number.isInteger(userId) ? userId : null)
    .query(`UPDATE SchoolSettings SET assessmentMode = @m, updatedAt = GETDATE(), updatedBy = @u WHERE id = 1`);
  const rows = Array.isArray(updated && updated.rowsAffected)
    ? updated.rowsAffected.reduce((a, b) => a + b, 0) : 0;
  if (!rows) {
    await pool.request()
      .input("m", sql.NVarChar(20), mode)
      .input("u", sql.Int, Number.isInteger(userId) ? userId : null)
      .query(`IF NOT EXISTS (SELECT 1 FROM SchoolSettings WHERE id = 1)
                INSERT INTO SchoolSettings (id, schoolName, shortName, assessmentMode, updatedAt, updatedBy)
                VALUES (1, '', '', @m, GETDATE(), @u)`);
  }
  return mode;
}

module.exports = {
  MODES, DEFAULT_MODE, INFO,
  normalizeMode, effectiveMode, isExplicit, info, defaultDelivery, deliveryWarning, cleanModeOrThrow,
  ensureAssessmentModeColumn, loadAssessmentMode, saveAssessmentMode,
};
