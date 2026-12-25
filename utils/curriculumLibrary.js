/* =========================================================================
   CURRICULUM LIBRARY (update 27, Professional Documents)
   Built-in: KICD curriculum designs, Grades 1 to 12 (system "cbe") and the Diploma in Teacher Education
   designs for teacher training colleges (system "dte", update 36), read from backend/data/curriculum
   (index.json + one file per design, loaded on first use and cached). Each design:
     { key, grade, level, subject, lessonsPerWeek, lessonMinutes, edition, source,
       strands: [{ no, name, subs: [{ no, name, lessons, slo[], exp[], kiq[], competencies[], values[], pcis[], links[] }] }] }
   School designs (table prof_curriculum) add subjects the library does not have, or replace a
   built-in design with the school's edited copy (same key, school copy wins).
   The content was read from the KICD rationalised designs (Grades 1 to 9, 2024) and the Senior
   School designs (update 41: all 39 subjects for Grades 10, 11 and 12, July 2025 / October 2025 /
   March 2026 editions, each with its pathway in `category`: Core, STEM, Social Sciences,
   Arts & Sports Science, All learners); see proj/research/profdocs and proj/research/senior.
   index.json `aliases` maps retired keys (g10-mathematics -> g10-core-mathematics) so saved
   documents and school copies made before update 41 still open their design.
========================================================================= */
const fs = require("fs");
const path = require("path");

const DIR = path.join(__dirname, "..", "data", "curriculum");
let INDEX = null;
let ALIASES = {};
const CACHE = new Map();

function builtinIndex() {
  if (INDEX) return INDEX;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(DIR, "index.json"), "utf8"));
    INDEX = raw.designs || [];
    ALIASES = raw.aliases && typeof raw.aliases === "object" ? raw.aliases : {};
    const cambridge = path.join(DIR, "cambridge-index.json");
    if (fs.existsSync(cambridge)) {
      const extra = JSON.parse(fs.readFileSync(cambridge, "utf8"));
      const keys = new Set(INDEX.map((d) => d.key));
      for (const d of (extra.designs || [])) if (d && d.system === "cambridge" && !keys.has(d.key)) { INDEX.push(d); keys.add(d.key); }
    }
  } catch (err) {
    console.error("[curriculum] library index missing:", err.message);
    INDEX = [];
  }
  return INDEX;
}

/** Current key for a design key (retired keys map to their replacement; unknown keys are returned unchanged). */
function canonicalKey(key) {
  builtinIndex();
  const k = String(key || "");
  return Object.prototype.hasOwnProperty.call(ALIASES, k) ? ALIASES[k] : k;
}

const KEY_RE = /^[a-z0-9][a-z0-9-]{1,80}$/;
function builtinDesign(key) {
  if (!KEY_RE.test(String(key || ""))) return null;
  key = canonicalKey(key);
  if (CACHE.has(key)) return CACHE.get(key);
  if (!builtinIndex().some((d) => d.key === key)) return null;
  try {
    const d = JSON.parse(fs.readFileSync(path.join(DIR, `${key}.json`), "utf8"));
    CACHE.set(key, d);
    return d;
  } catch (err) {
    console.error("[curriculum] design unreadable:", key, err.message);
    return null;
  }
}

/** Curriculum system of a design row: "cbe", "dte", or "cambridge" (historical IGCSE and AS/A syllabus archive). */
function systemOf(d) { return (d && d.system) || "cbe"; }

/** Built-in designs a library type may open: its own system only (a college never sees Grade 4 designs). */
function builtinForSystem(system) {
  return builtinIndex().filter((d) => systemOf(d) === system);
}

/** Built-in designs a type uses: CBE types by grade band; ttc gets every DTE design. */
function builtinFor(type, TYPE_GRADES, TYPE_SYSTEM = {}) {
  const system = TYPE_SYSTEM[type] || (TYPE_GRADES[type] ? "cbe" : null);
  if (!system) return [];
  if (system !== "cbe") return builtinForSystem(system);
  const band = TYPE_GRADES[type];
  if (!band) return [];
  return builtinForSystem("cbe").filter((d) => d.grade != null && d.grade >= band[0] && d.grade <= band[1]);
}

/** Summary row of a design (what lists show). */
function summarise(d, extra = {}) {
  const strands = d.strands || [];
  return {
    key: d.key, system: systemOf(d), grade: d.grade ?? null, level: d.level || "", subject: d.subject || "", category: d.category || "", lessonsPerWeek: d.lessonsPerWeek || null,
    lessonMinutes: d.lessonMinutes || null, edition: d.edition || "", source: d.source || "",
    strands: Array.isArray(strands) ? strands.length : strands, subStrands: Array.isArray(strands) ? strands.reduce((n, s) => n + (s.subs || []).length, 0) : d.subStrands,
    lessons: Array.isArray(strands) ? strands.reduce((n, s) => n + (s.subs || []).reduce((m, x) => m + (Number(x.lessons) || 0), 0), 0) : d.lessons,
    ...(systemOf(d) === "cambridge" ? { syllabusCode: d.syllabusCode, sourceUrl: d.sourceUrl, mirrorUrl: d.mirrorUrl, driveUrl: d.driveUrl, status: d.status } : {}),
    ...extra,
  };
}

module.exports = { builtinIndex, builtinDesign, canonicalKey, builtinFor, builtinForSystem, systemOf, summarise, KEY_RE };
