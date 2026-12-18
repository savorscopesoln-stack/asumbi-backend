/* Update 47: KICD-approved course books (Orange Book addendum PP1-G9 Dec 2024, Grade 10 list Mar 2026,
   Grade 11 list Oct 2026), linked to the curriculum designs in data/curriculum.

   Book names are exactly as KICD lists them. We never print page numbers inside a book (they differ by
   edition and are not published by KICD). Curriculum-design pages come only from sub.page, which is filled
   from the KICD design PDFs (scripts/curriculum/design_pages.py); when it is missing nothing is printed. */
const path = require("path");
const fs = require("fs");

let DATA = null;
function data() {
  if (DATA) return DATA;
  try {
    DATA = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "coursebooks", "kicd-approved.json"), "utf8"));
  } catch {
    DATA = { books: [], sources: {} };
  }
  DATA.byDesign = new Map();
  for (const b of DATA.books) {
    if (!b.d) continue;
    if (!DATA.byDesign.has(b.d)) DATA.byDesign.set(b.d, []);
    DATA.byDesign.get(b.d).push(b);
  }
  return DATA;
}

const norm = (s) => String(s || "").toLowerCase().replace(/[’'`]/g, "'").replace(/\s+/g, " ").trim();
// the series name: "Spotlight Mathematics Learner's Book Grade 7" -> "spotlight mathematics"
const series = (t) => norm(t).replace(/\b(learner'?s?'? book|teacher'?s?'? guide|kitabu cha mwanafunzi|mwongozo wa mwalimu|livre de l.?[ée]l[èe]ve|guide p[ée]dagogique)\b.*$/i, "").trim();

/** Approved books for one curriculum design: { learner: [...], teacher: [...] } (public fields only). */
function forDesign(designKey) {
  const list = data().byDesign.get(String(designKey || "")) || [];
  const pub = (b) => ({ title: b.t, publisher: b.pub, authors: b.by, kind: b.k === "t" ? "teacher" : "learner" });
  return { learner: list.filter((b) => b.k !== "t").map(pub), teacher: list.filter((b) => b.k === "t").map(pub) };
}

/** The chosen learner's book (must be on the approved list for that design) and its matching teacher's guide. */
function pick(designKey, title) {
  const list = data().byDesign.get(String(designKey || "")) || [];
  const want = norm(title);
  if (!want) return null;
  const book = list.find((b) => b.k !== "t" && norm(b.t) === want) || list.find((b) => norm(b.t) === want);
  if (!book) return null;
  const s = series(book.t);
  const guide = list.find((b) => b.k === "t" && b !== book && series(b.t) === s && b.pub === book.pub) || list.find((b) => b.k === "t" && series(b.t) === s) || null;
  return { book: book.t, publisher: book.pub, guide: guide ? guide.t : "" };
}

function hasBooks(designKey) {
  return (data().byDesign.get(String(designKey || "")) || []).length > 0;
}

/** "KICD Curriculum Design, Grade 7 Mathematics, p. 23" (page only when it was matched from the PDF). */
function designRef(design, sub, sw) {
  if (!design || !design.key || design.system && design.system !== "cbe") return "";
  const level = design.level || (Number(design.grade) === -1 ? "PP1" : design.grade != null && Number(design.grade) === 0 ? "PP2" : design.grade ? `Grade ${design.grade}` : "");
  const name = [level, design.subject].filter(Boolean).join(" ");
  const page = sub && Number(sub.page) > 0 ? Number(sub.page) : 0;
  if (sw) return `Mtaala wa KICD (Curriculum Design) ${name.replace(/^Grade /, "Gredi ya ")}${page ? `, uk. ${page}` : ""}`;
  return `KICD Curriculum Design, ${name}${page ? `, p. ${page}` : ""}`;
}

/** The reference text that opens the resources cell of a CBE scheme row / lesson plan. */
function referenceText({ design, sub, coursebook, sw }) {
  if (!design || !design.key || (design.system && design.system !== "cbe")) return "";
  const parts = [];
  const chosen = pick(design.key, coursebook);
  if (chosen) {
    parts.push(`${chosen.book} (${chosen.publisher})`);
    if (chosen.guide) parts.push(chosen.guide);
  } else if (hasBooks(design.key)) {
    const level = design.level || `Grade ${design.grade || ""}`.trim();
    parts.push(sw ? `Kitabu cha Mwanafunzi kilichoidhinishwa na KICD (${design.subject} ${level.replace(/^Grade /, "Gredi ya ")}) na Mwongozo wa Mwalimu` : `KICD-approved ${level} ${design.subject} Learner's Book and Teacher's Guide`);
  }
  const ref = designRef(design, sub, sw);
  if (ref) parts.push(ref);
  return parts.join("; ");
}

function sources() {
  return data().sources || {};
}

module.exports = { forDesign, pick, hasBooks, designRef, referenceText, sources, _series: series };
