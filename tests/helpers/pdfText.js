/* Text extraction for tests, using only Node's zlib (update 16).
   Handles both PDF text styles the backend produces:
   - standard fonts (Helvetica): hex strings are the latin1 characters;
   - embedded fonts (the Savannah house typefaces): hex strings are glyph ids, mapped back
     through every ToUnicode CMap in the file.
   Each hex string is decoded every possible way and the results are joined, so includes()
   finds a phrase whichever font drew it. Encrypted PDFs can't be read: tests set DOC_PROTECT=0. */
const zlib = require("zlib");

function streams(buffer) {
  const raw = buffer.toString("latin1");
  const out = [];
  const re = /stream\r?\n([\s\S]*?)endstream/g;
  let m;
  while ((m = re.exec(raw))) {
    try { out.push(zlib.inflateSync(Buffer.from(m[1], "latin1")).toString("latin1")); } catch { /* not FlateDecode */ }
  }
  return out;
}
const hexToUtf16 = (h) => { let s = ""; for (let i = 0; i + 4 <= h.length; i += 4) s += String.fromCharCode(parseInt(h.slice(i, i + 4), 16)); return s; };
function parseCMap(text) {
  const map = new Map();
  const blocks = text.match(/beginbfchar([\s\S]*?)endbfchar/g) || [];
  blocks.forEach((b) => { const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f\s]+)>/g; let m; while ((m = re.exec(b))) map.set(parseInt(m[1], 16), hexToUtf16(m[2].replace(/\s+/g, ""))); });
  const ranges = text.match(/beginbfrange([\s\S]*?)endbfrange/g) || [];
  ranges.forEach((b) => {
    const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(\[[^\]]*\]|<[0-9A-Fa-f\s]+>)/g;
    let m;
    while ((m = re.exec(b))) {
      const lo = parseInt(m[1], 16), hi = parseInt(m[2], 16);
      if (m[3].startsWith("[")) { const items = m[3].match(/<([0-9A-Fa-f\s]+)>/g) || []; items.forEach((it, k) => map.set(lo + k, hexToUtf16(it.slice(1, -1).replace(/\s+/g, "")))); } // ligatures: <0074 0074> = "tt"
      else { const base = m[3].slice(1, -1); const start = parseInt(base, 16); for (let c = lo; c <= hi; c += 1) map.set(c, base.length <= 4 ? String.fromCharCode(start + c - lo) : hexToUtf16(base)); }
    }
  });
  return map;
}
/* All text in the PDF, as one string (decoded several ways). */
function pdfText(buffer) {
  const all = streams(buffer);
  const maps = all.filter((s) => s.includes("begincmap")).map(parseCMap);
  let latin = "";
  const perMap = maps.map(() => "");
  all.filter((s) => !s.includes("begincmap")).forEach((content) => {
    const re = /<([0-9A-Fa-f]+)>/g;
    let h;
    while ((h = re.exec(content))) {
      const hex = h[1];
      latin += Buffer.from(hex, "hex").toString("latin1");
      if (hex.length % 4 === 0) maps.forEach((map, i) => { let s = ""; for (let k = 0; k < hex.length; k += 4) { const v = map.get(parseInt(hex.slice(k, k + 4), 16)); s += v === undefined ? "\u0000" : v; } perMap[i] += s; });
    }
    latin += "\n"; perMap.forEach((_, i) => { perMap[i] += "\n"; });
  });
  return [latin, ...perMap].join("\n");
}
const pdfContainsText = (buffer, needle) => pdfText(buffer).includes(needle);
module.exports = { pdfText, pdfContainsText };
