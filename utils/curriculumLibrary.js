/* =========================================================================
   CURRICULUM LIBRARY (update 27, Professional Documents)
   Built-in: KICD curriculum designs, Grades 1 to 10 (system "cbe") and the Diploma in Teacher Education
   designs for teacher training colleges (system "dte", update 36), read from backend/data/curriculum
   (index.json + one file per design, loaded on first use and cached). Each design:
     { key, grade, level, subject, lessonsPerWeek, lessonMinutes, edition, source,
       strands: [{ no, name, subs: [{ no, name, lessons, slo[], exp[], kiq[], competencies[], values[], pcis[], links[] }] }] }
   School designs (table prof_curriculum) add subjects the library does not have, or replace a
   built-in design with the school's edited copy (same key, school copy wins).
   The content was read from the KICD rationalised designs (Grades 1 to 9, 2024) and the Senior
   School Grade 10 first edition; see proj/research/profdocs for how it was extracted.
========================================================================= */
const fs = require("fs");
const path = require("path");

const DIR = path.join(__dirname, "..", "data", "curriculum");
let INDEX = null;
const CACHE = new Map();

function builtinIndex() {
  if (INDEX) return INDEX;
  try {
    INDEX = JSON.parse(fs.readFileSync(path.join(DIR, "index.json"), "utf8")).designs || [];
  } catch (err) {
    console.error("[curriculum] library index missing:", err.message);
    INDEX = [];
  }
  return INDEX;
}

const KEY_RE = /^[a-z0-9][a-z0-9-]{1,80}$/;
function builtinDesign(key) {
  if (!KEY_RE.test(String(key || ""))) return null;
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

/** Curriculum system of a design row: "cbe" (Grades 1 to 10) or "dte" (Diploma in Teacher Education). */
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
  return builtinForSystem("cbe").filter((d) => d.grade >= band[0] && d.grade <= band[1]);
}

/** Summary row of a design (what lists show). */
function summarise(d, extra = {}) {
  const strands = d.strands || [];
  return {
    key: d.key, system: systemOf(d), grade: d.grade ?? null, level: d.level || "", subject: d.subject || "", category: d.category || "", lessonsPerWeek: d.lessonsPerWeek || null,
    lessonMinutes: d.lessonMinutes || null, edition: d.edition || "", source: d.source || "",
    strands: Array.isArray(strands) ? strands.length : strands, subStrands: Array.isArray(strands) ? strands.reduce((n, s) => n + (s.subs || []).length, 0) : d.subStrands,
    lessons: Array.isArray(strands) ? strands.reduce((n, s) => n + (s.subs || []).reduce((m, x) => m + (Number(x.lessons) || 0), 0), 0) : d.lessons,
    ...extra,
  };
}

module.exports = { builtinIndex, builtinDesign, builtinFor, builtinForSystem, systemOf, summarise, KEY_RE };
