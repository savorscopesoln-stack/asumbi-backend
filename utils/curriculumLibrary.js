/* =========================================================================
   CURRICULUM LIBRARY (update 27, Professional Documents)
   Built-in: KICD curriculum designs, Grades 1 to 10, read from backend/data/curriculum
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

/** Built-in designs a type uses (Kenyan CBE types only), by grade band. */
function builtinFor(type, TYPE_GRADES) {
  const band = TYPE_GRADES[type];
  if (!band) return [];
  return builtinIndex().filter((d) => d.grade >= band[0] && d.grade <= band[1]);
}

/** Summary row of a design (what lists show). */
function summarise(d, extra = {}) {
  const strands = d.strands || [];
  return {
    key: d.key, grade: d.grade ?? null, level: d.level || "", subject: d.subject || "", lessonsPerWeek: d.lessonsPerWeek || null,
    lessonMinutes: d.lessonMinutes || null, edition: d.edition || "", source: d.source || "",
    strands: Array.isArray(strands) ? strands.length : strands, subStrands: Array.isArray(strands) ? strands.reduce((n, s) => n + (s.subs || []).length, 0) : d.subStrands,
    lessons: Array.isArray(strands) ? strands.reduce((n, s) => n + (s.subs || []).reduce((m, x) => m + (Number(x.lessons) || 0), 0), 0) : d.lessons,
    ...extra,
  };
}

module.exports = { builtinIndex, builtinDesign, builtinFor, summarise, KEY_RE };
