/* =========================================================================
   PAPER BUNDLES (update 85) — several papers in one ZIP, each with its marking scheme as a SEPARATE
   document. Used by:
     • the marketplace library (a school downloads many bought items at once),
     • the contributor studio (a teacher downloads the items they put up),
     • joint exams (every subject paper of one exam, with the marking schemes apart).
   Pure layout: the caller passes build(entry, { scheme, ext }) -> Buffer, so the same code makes
   PDF, Word or both, with any letterhead / footer.
========================================================================= */
const JSZip = require("jszip");
const { fileSafe } = require("./paper");

const FORMATS = Object.freeze({ pdf: ["pdf"], docx: ["docx"], both: ["pdf", "docx"] });
const DOCS = Object.freeze({ all: [false, true], questions: [false], scheme: [true] });
const MAX_ITEMS = 40;

const cleanFormat = (f) => (FORMATS[f] ? f : "pdf");
const cleanDocs = (d) => (DOCS[d] ? d : "all");

/** "1,2,x,2,3" | [1,"2"] -> [1,2,3] (positive integers, no repeats, at most MAX_ITEMS) */
function parseIds(v) {
  const raw = Array.isArray(v) ? v : String(v == null ? "" : v).split(",");
  const out = [];
  for (const x of raw) {
    const n = Number.parseInt(String(x).trim(), 10);
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out.slice(0, MAX_ITEMS);
}

/* Names inside the zip never repeat: "Maths", "Maths (2)", … (case-insensitive, like Windows). */
function uniqueName(used, base) {
  const b = fileSafe(base);
  let name = b, n = 2;
  while (used.has(name.toLowerCase())) name = `${b} (${n++})`;
  used.add(name.toLowerCase());
  return name;
}

const docLabel = (scheme) => (scheme ? "marking scheme" : "questions");

/**
 * Plan the files of a bundle without building them (tested on its own).
 * entries: [{ name }]   layout:
 *   "per-item"  — one folder per entry holding "<name> - questions.ext" and "<name> - marking scheme.ext"
 *                 (a single entry has no folder);
 *   "split"     — "Question papers/<name>.ext" and "Marking schemes/<name> - marking scheme.ext"
 *                 (joint exams: the office prints the papers and keeps the schemes apart).
 * -> [{ index, scheme, ext, path }]
 */
function planBundle(entries, { format = "pdf", docs = "all", layout = "per-item" } = {}) {
  const exts = FORMATS[cleanFormat(format)];
  const which = DOCS[cleanDocs(docs)];
  const files = [];
  const folders = new Set();
  const names = new Set();
  entries.forEach((e, index) => {
    if (layout === "split") {
      const base = uniqueName(names, e.name || `Paper ${index + 1}`);
      for (const scheme of which) for (const ext of exts) {
        files.push({ index, scheme, ext, path: scheme ? `Marking schemes/${base} - marking scheme.${ext}` : `Question papers/${base}.${ext}` });
      }
      return;
    }
    const base = fileSafe(e.name || `Paper ${index + 1}`);
    const folder = entries.length > 1 ? `${uniqueName(folders, `${String(index + 1).padStart(2, "0")} ${base}`)}/` : "";
    for (const scheme of which) for (const ext of exts) files.push({ index, scheme, ext, path: `${folder}${base} - ${docLabel(scheme)}.${ext}` });
  });
  return files;
}

/**
 * entries: [{ name, ...anything build() needs }]
 * build(entry, { scheme, ext }) -> Promise<Buffer>
 * readme: optional text put at the top of the zip as "READ ME.txt".
 * -> Promise<Buffer> (a .zip)
 */
async function buildBundle(entries, { format, docs, layout, build, readme } = {}) {
  if (!Array.isArray(entries) || !entries.length) throw Object.assign(new Error("Choose at least one paper."), { status: 400 });
  if (entries.length > MAX_ITEMS) throw Object.assign(new Error(`At most ${MAX_ITEMS} papers in one download.`), { status: 400 });
  const zip = new JSZip();
  for (const f of planBundle(entries, { format, docs, layout })) {
    zip.file(f.path, await build(entries[f.index], { scheme: f.scheme, ext: f.ext }));
  }
  if (readme) zip.file("READ ME.txt", String(readme).replace(/\r?\n/g, "\r\n"));
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 6 } });
}

module.exports = { FORMATS, DOCS, MAX_ITEMS, cleanFormat, cleanDocs, parseIds, uniqueName, planBundle, buildBundle };
