/* Update 22: every report lists subjects by SUBJECT CODE, smallest first.
   Numbers compare as numbers ("101" < "121" < "233" < "9811" < "9822E"), letters ignore case,
   a subject with no code goes after the coded ones (alphabetically), and the original order
   breaks any remaining tie, so the sort is stable. Same rule as the main-exam reports
   (mainExamAnalytics.compareSubjectCodes) and the frontend (src/utils/subjectOrder.js). */
const clean = (c) => String(c == null ? "" : c).trim();

function compareSubjectCodes(a, b) {
  const x = clean(a), y = clean(b);
  if (x && !y) return -1;
  if (!x && y) return 1;
  if (!x && !y) return 0;
  return x.localeCompare(y, undefined, { numeric: true, sensitivity: "base" });
}

/** A new array sorted by code, then name. `code` / `name` read the fields (defaults: .code / .name). */
function sortByCode(list, { code = (s) => s && s.code, name = (s) => s && s.name } = {}) {
  return (Array.isArray(list) ? list : [])
    .map((s, i) => ({ s, i }))
    .sort((a, b) => compareSubjectCodes(code(a.s), code(b.s))
      || String(name(a.s) || "").localeCompare(String(name(b.s) || ""), undefined, { numeric: true, sensitivity: "base" })
      || a.i - b.i)
    .map((x) => x.s);
}

module.exports = { compareSubjectCodes, sortByCode };
