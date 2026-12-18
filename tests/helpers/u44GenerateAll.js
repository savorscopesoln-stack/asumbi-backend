/* Worker for u44CurriculumAsk.test.js: generates a 14-week scheme for every built-in design in a separate
   thread (a few seconds of CPU) so the timers of the other test files are not held up, and posts a summary back. */
const { parentPort } = require("worker_threads");
const F = require("../../utils/profDocFormats");
const LIB = require("../../utils/curriculumLibrary");
const G = require("../../utils/profDocsGen");
const A = require("../../utils/askExperiences");

const LABELLED = /^(Knowledge|Skills?|Attitudes?|Maarifa|Ujuzi|Mtazamo)\s*:/;
const cbe = F.formatForType("junior");
const dte = F.formatForType("ttc");
const out = { lessons: 0, four: 0, unbalanced: [], labelled: [], over6: [], sameAsPrevious: [], lines: 0, repeats: 0 };
for (const row of LIB.builtinIndex().filter((d) => d.band !== "pre-primary")) {   // PP: u106PrePrimaryLevels.test.js
  const format = row.system === "dte" ? dte : cbe;
  const gen = G.generateScheme({ design: LIB.builtinDesign(row.key), weeks: 14, lessonsPerWeek: 5, format, defaults: format.defaults });
  const seen = new Map();
  let prev = null;
  for (const r of gen.rows) {
    if (!r.subNo) continue;
    const id = `${row.key} ${r.subNo} ${r.part || ""}`;
    out.lessons++;
    if (!A.askBalance(r.exp).ok) out.unbalanced.push(`${id}: ${JSON.stringify(r.exp)}`);
    if (r.exp.some((e) => LABELLED.test(e))) out.labelled.push(id);
    if (r.exp.length > 6) out.over6.push(id);
    if (r.exp.length >= 4) out.four++;
    const k = r.exp.join("|");
    if (prev && prev.subNo === r.subNo && prev.k === k) out.sameAsPrevious.push(id);
    prev = { subNo: r.subNo, k };
    for (const e of r.exp) { out.lines++; seen.set(e, (seen.get(e) || 0) + 1); }
  }
  for (const n of seen.values()) if (n > 1) out.repeats += n - 1;
}
parentPort.postMessage(out);
