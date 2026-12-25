/* Cambridge archive planning helpers. References are navigation aids, not official teaching allocations. */
const isCambridge = (design) => !!design && (design.system === "cambridge" || design.origin === "cambridge");
const clean = (v, n = 600) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n);

function sourceReference(sub) {
  if (!sub || typeof sub !== "object") return "";
  const ref = clean(sub.syllabusReference, 100);
  const no = clean(sub.no, 50);
  const pages = sub.source && Array.isArray(sub.source.pages) ? [...new Set(sub.source.pages.filter((n) => Number.isInteger(n) && n > 0))] : [];
  const label = ref && sub.referenceType !== "library label" ? ref : no && (sub.referenceType === "library label" || pages.length) ? `Library label: ${no}` : "";
  const context = ref && /^\([a-z]\)$/i.test(ref) && no && no !== ref ? `library ID ${no}` : "";
  return [label, context, pages.length ? `PDF ${pages.length === 1 ? "p." : "pp."} ${pages.join(", ")}` : ""].filter(Boolean).join(" · ");
}

function designHeader(design) {
  if (!isCambridge(design)) return {};
  const out = {};
  for (const k of ["syllabusCode", "edition", "sourceUrl", "mirrorUrl", "driveUrl", "sourceNote"]) if (design[k]) out[k] = clean(design[k]);
  return out;
}

const normal = (s) => clean(s, 160).toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
const aliases = (s) => {
  const n = normal(s);
  if (/^(maths|math|mathematics)$/.test(n)) return "mathematics";
  if (/^(business|business studies)$/.test(n)) return "business";
  if (/^(information and communication technology|information communication technology|ict)$/.test(n)) return "ict";
  if (/^(information technology|it)$/.test(n)) return "it";
  if (/^(computer science|computer studies|computing)$/.test(n)) return "computer science";
  if (/^(english|english language|first language english)$/.test(n)) return "english";
  if (/^(literature|literature in english|english literature)$/.test(n)) return "literature";
  if (/^(co ordinated science|coordinated science|co ordinated sciences|coordinated sciences)$/.test(n)) return "coordinated science";
  if (/^(environmental management|environmental science)$/.test(n)) return "environmental management";
  return n;
};
function levelOf(s) {
  const n = normal(s);
  if (/\b(?:igcse|o level)\b/.test(n) || /\b(?:year|yr|grade|form)\s*(?:10|11)\b/.test(n)) return "IGCSE";
  if (/\b(?:as|a|as and a|a and as)\s*level\b|\b(?:as|a)\s*(?:level|year)\b/.test(n) || /\b(?:year|yr|grade|form)\s*(?:12|13)\b/.test(n) || /\blower\s*(?:six|6)\b|\bupper\s*(?:six|6)\b/.test(n)) return "AS and A Level";
  return "";
}
function matchDesign(index, { subject, className, syllabusCode } = {}) {
  const list = Array.isArray(index) ? index : [];
  const code = String(syllabusCode || "").trim();
  if (code) return list.find((d) => String(d.syllabusCode || "") === code) || null;
  const n = normal(subject);
  if (!n) return null;
  const school = list.filter((d) => d.origin === "school" && (normal(d.subject) === n || aliases(d.subject) === aliases(subject)));
  if (school.length === 1) return school[0];
  if (school.length > 1) return null;
  const level = levelOf(`${subject} ${className || ""}`);
  const candidates = list.filter((d) => isCambridge(d) && (normal(d.subject) === n || aliases(d.subject) === aliases(subject)));
  const byLevel = level ? candidates.filter((d) => d.level === level) : candidates;
  return byLevel.length === 1 ? byLevel[0] : null;
}

module.exports = { isCambridge, sourceReference, designHeader, matchDesign };
