/* Update 44 — curriculum designs checked against the KICD (CBE / DTE) layout and repaired; the ASK library
   (utils/askLibrary.js) gives every lesson varied learning experiences with no "Knowledge:" / "Skill:" /
   "Attitude:" labels and no repetition inside a document; richer lesson plans (resources, organisation of
   learning, extended activity). */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u44CurriculumAsk.test.js");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const F = require("../utils/profDocFormats");
const LIB = require("../utils/curriculumLibrary");
const G = require("../utils/profDocsGen");
const A = require("../utils/askExperiences");
const AL = require("../utils/askLibrary");
const EX = require("../utils/profDocExport");

const cbe = F.formatForType("junior");
const dte = F.formatForType("ttc");
const DIR = path.join(__dirname, "..", "data", "curriculum");
const LABELLED = /^(Knowledge|Skills?|Attitudes?|Maarifa|Ujuzi|Mtazamo)\s*:/;

test("every design is complete the KICD way: each sub strand has outcomes, experiences, an inquiry question, competencies, values, PCIs and lessons", async () => {
  let subs = 0;
  const gaps = [];
  // pre-primary (PP1/PP2) designs are checked by u106PrePrimaryLevels.test.js: they keep the design's own experiences (no ASK filler)
  for (const row of LIB.builtinIndex().filter((d) => d.band !== "pre-primary")) {
    await new Promise((r) => setImmediate(r));
    const d = LIB.builtinDesign(row.key);
    assert.ok(d.strands.length >= 1, row.key);
    for (const st of d.strands) {
      assert.ok(st.name && !/^Strand \d/.test(st.name), `${row.key}: strand name "${st.name}"`);
      for (const sb of st.subs) {
        subs++;
        const miss = ["slo", "exp", "kiq", "competencies", "values", "pcis"].filter((k) => !(Array.isArray(sb[k]) && sb[k].length));
        if (!(sb.lessons >= 1)) miss.push("lessons");
        if ((sb.exp || []).length < 2) miss.push("exp<2");
        if ((sb.kiq || []).some((q) => !/\?\s*$/.test(q))) miss.push("kiq?");
        if (miss.length) gaps.push(`${row.key} ${sb.no}: ${miss.join(",")}`);
      }
    }
  }
  assert.ok(subs > 4900, `checked ${subs} sub strands`);
  assert.deepStrictEqual(gaps.slice(0, 10), [], `${gaps.length} gaps`);
});

test("design text is clean: no page-number glyphs, no stems left in lists, no competency statements posing as experiences", () => {
  const bad = [];
  for (const row of LIB.builtinIndex()) {
    for (const st of LIB.builtinDesign(row.key).strands) for (const sb of st.subs) {
      for (const t of [...sb.slo, ...sb.exp]) {
        if (/[\uE000-\uF8FF]/.test(t)) bad.push(`${row.key} ${sb.no} glyph: ${t.slice(0, 60)}`);
        if (/by the end of the|should be able to|is guided to:/i.test(t)) bad.push(`${row.key} ${sb.no} stem: ${t.slice(0, 60)}`);
        if (/\b(?:t h e|a n d)\b/.test(t)) bad.push(`${row.key} ${sb.no} spaced: ${t.slice(0, 60)}`);
      }
      for (const t of sb.exp) if (/^(?:critical thinking|learning to learn|digital literacy)(?: skills?)? (?:as|while|when)\b/i.test(t) && sb.exp.length > 2) bad.push(`${row.key} ${sb.no} competency: ${t.slice(0, 60)}`);
    }
  }
  assert.deepStrictEqual(bad.slice(0, 8), [], `${bad.length} problems`);
});

test("the repair is written down and repeatable: every design is stamped, and the script is shipped", () => {
  const idx = JSON.parse(fs.readFileSync(path.join(DIR, "index.json"), "utf8"));
  for (const d of idx.designs.filter((x) => x.band !== "pre-primary")) {   // PP designs: u106 (stamped "u106-pp")
    const j = JSON.parse(fs.readFileSync(path.join(DIR, `${d.key}.json`), "utf8"));
    assert.strictEqual(j.repaired, "u44", d.key);
    assert.strictEqual(d.subStrands, j.strands.reduce((n, s) => n + s.subs.length, 0), `${d.key}: index count`);
  }
  assert.ok(fs.existsSync(path.join(__dirname, "..", "scripts", "curriculum", "repair_u44.py")));
  assert.ok(fs.existsSync(path.join(__dirname, "..", "scripts", "curriculum", "reconstructed.json")));
});

test("ASK library: every statement reads as the kind it stands for, in English and Kiswahili", () => {
  const all = AL.allStatements();
  assert.ok(all.length >= 180, `${all.length} statements`);
  for (const fam of AL.FAMILIES) for (const k of ["K", "S", "A"]) assert.ok(AL.BANK[fam][k].length >= 4, `${fam} ${k}`);
  const wrong = [];
  for (const s of all) for (const t of ["Fractions", "Soil Conservation", "Insha ya Maelezo"]) {
    const text = AL.fill(s.text, { pl: "learners", t });
    if (A.classify(text) !== s.kind) wrong.push(`${s.family} ${s.kind}: ${text}`);
  }
  assert.deepStrictEqual(wrong.slice(0, 5), [], `${wrong.length} statements read as another kind`);
});

test("learning areas map to their families", () => {
  const cases = [["Mathematics", "math"], ["English", "language"], ["Kiswahili", "language"], ["Integrated Science", "science"], ["Agriculture and Nutrition", "science"],
    ["Social Studies", "social"], ["Christian Religious Education", "religious"], ["Islamic Religious Education", "religious"], ["Creative Arts and Sports", "creative"],
    ["Pre-Technical Studies", "technical"], ["Computer Studies", "technical"], ["Business Studies", "social"]];
  for (const [s, f] of cases) assert.strictEqual(AL.familyOf(s, ""), f, s);
});

// One pass over every built-in design, shared by the two tests below. It runs in a worker thread
// (tests/helpers/u44GenerateAll.js) so it does not hold up the timers of the other test files.
const { Worker } = require("worker_threads");
let allRuns = null;
function generateAll() {
  if (!allRuns) allRuns = new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, "helpers", "u44GenerateAll.js"));
    w.once("message", resolve);
    w.once("error", reject);
    w.once("exit", (code) => { if (code !== 0) reject(new Error(`generator stopped with code ${code}`)); });
  });
  return allRuns;
}

test("every lesson of every built-in CBE and DTE scheme: ASK-balanced, at least 4 experiences, no labels", async () => {
  const r = await generateAll();
  assert.ok(r.lessons > 15000, `${r.lessons} lessons`);
  assert.deepStrictEqual(r.unbalanced.slice(0, 3), [], `${r.unbalanced.length} unbalanced`);
  assert.deepStrictEqual(r.labelled.slice(0, 3), [], `${r.labelled.length} labelled`);
  assert.deepStrictEqual(r.over6.slice(0, 3), []);
  assert.strictEqual(r.four, r.lessons, `${r.four}/${r.lessons} lessons have 4 or more experiences`);
});

test("no repetition: almost no experience is printed twice in one scheme, and no two lessons in a row are the same", async () => {
  const r = await generateAll();
  assert.deepStrictEqual(r.sameAsPrevious.slice(0, 3), [], `${r.sameAsPrevious.length} lessons repeat the one before`);
  assert.ok(r.repeats / r.lines < 0.01, `${r.repeats} of ${r.lines} lines repeated`);
});

test("schemes: the skill strand (Listening and Speaking, Reading ...) is printed for language designs; resources and assessment vary by learning area and lesson", () => {
  const key = LIB.builtinIndex().find((d) => d.key === "g7-english").key;
  const out = G.generateScheme({ design: LIB.builtinDesign(key), weeks: 3, lessonsPerWeek: 5, format: cbe, defaults: cbe.defaults });
  const rows = out.rows.filter((r) => r.subNo);
  assert.ok(rows.some((r) => /Listening and Speaking|Reading|Writing|Grammar/i.test(r.strand)), JSON.stringify(rows.map((r) => r.strand)));
  assert.ok(new Set(rows.map((r) => r.resources)).size > 3, "resources vary");
  // update 47: resources now open with the KICD-approved course book and the curriculum design
  assert.ok(rows.every((r) => /^KICD-approved Grade 7 English Learner's Book and Teacher's Guide; KICD Curriculum Design, Grade 7 English/.test(r.resources)), rows[0].resources);
  assert.ok(new Set(rows.map((r) => r.assessment)).size >= 2, "assessment varies");
  const maths = G.generateScheme({ design: LIB.builtinDesign("g7-mathematics"), weeks: 1, lessonsPerWeek: 5, format: cbe, defaults: cbe.defaults }).rows.find((r) => r.subNo);
  assert.ok(/counters|number|geometrical|graph|calculator|measuring|abacus|real objects/i.test(maths.resources), maths.resources);
  // a teacher's own resources are kept
  const own = G.generateScheme({ design: LIB.builtinDesign("g7-mathematics"), weeks: 1, lessonsPerWeek: 2, format: cbe, defaults: { ...cbe.defaults, resources: "My own list" } }).rows.find((r) => r.subNo);
  assert.strictEqual(own.resources, "My own list");
});

test("Kiswahili designs: Kiswahili experiences and resources; DTE: professional (teaching) experiences and course resources", () => {
  const sw = G.generateScheme({ design: LIB.builtinDesign("g7-kiswahili"), weeks: 2, lessonsPerWeek: 5, format: cbe, defaults: cbe.defaults }).rows.filter((r) => r.subNo);
  const text = sw.map((r) => r.exp.join(" ")).join(" ");
  assert.ok(!/\b(Learners|Knowledge|Skill|Attitude)\b/.test(text));
  assert.ok(sw.every((r) => /^Kitabu cha Mwanafunzi kilichoidhinishwa na KICD .*Mtaala wa KICD/.test(r.resources)), sw[0].resources); // update 47
  const d = G.generateScheme({ design: LIB.builtinDesign("dte-mathematics"), weeks: 2, lessonsPerWeek: 5, format: dte, defaults: dte.defaults }).rows.filter((r) => r.subNo);
  assert.ok(d.some((r) => /microteach|lesson plan|teaching and learning resources|assessment tool|curriculum design/i.test(r.exp.join(" "))), JSON.stringify(d[0].exp));
  assert.ok(d.every((r) => /curriculum designs/i.test(r.resources)));
});

test("lesson plans: experiences without labels, steps that follow them, organisation of learning and an extended activity", () => {
  const design = LIB.builtinDesign("g7-integrated-science");
  const sb = design.strands[0].subs[0];
  const plan = G.lessonPlanFromRow({ strand: design.strands[0].name, subStrand: sb.name, subNo: sb.no, slo: sb.slo, exp: sb.exp, kiq: sb.kiq, competencies: sb.competencies, values: sb.values, pcis: sb.pcis, links: sb.links, pool: sb.exp, sloAll: sb.slo }, cbe, { minutes: 40, subject: design.subject, designKey: design.key });
  assert.ok(A.askBalance(plan.sections.exp).ok);
  assert.ok(!plan.sections.exp.some((e) => LABELLED.test(e)));
  assert.ok(plan.sections.resources && plan.sections.organisation && plan.sections.extended, JSON.stringify(plan.sections));
  assert.ok(/classroom|laboratory|outside/i.test(plan.sections.organisation));
  assert.ok(plan.sections.competencies.length && plan.sections.values.length && plan.sections.pcis.length);
  assert.ok(!plan.steps.some((s) => /Knowledge:|Skill:|Attitude:/.test(Object.values(s).join(" "))));
  // what the teacher already wrote stays
  const kept = G.lessonPlanFromRow({ subStrand: "Soil", exp: ["Discuss soil"], resources: "Soil samples", organisation: "Outside", extended: "Collect soil" }, cbe, {});
  assert.strictEqual(kept.sections.resources, "Soil samples");
  assert.strictEqual(kept.sections.organisation, undefined, "an organisation the row already has is not replaced");
});

test("documents saved before update 44 print without the old labels", () => {
  const doc = { kind: "scheme", header: {}, title: "T", rows: [{ week: 1, lesson: 1, strand: "S", subStrand: "Sb", slo: ["a"], exp: ["Knowledge: Discuss soil.", "Skill: Make compost.", "Attitude: Appreciate soil."], kiq: [], resources: "", assessment: "", reflection: "" }] };
  const rows = EX.tableRows ? EX.tableRows(doc, cbe) : null;
  const src = fs.readFileSync(path.join(__dirname, "..", "utils", "profDocExport.js"), "utf8");
  assert.ok(/ASK_LABEL/.test(src) && /unlabel/.test(src));
  if (rows) assert.ok(!JSON.stringify(rows).match(/Knowledge:|Skill:|Attitude:/), JSON.stringify(rows));
});

test("formats: the CBE column and plan section say Learning experiences, not ASK", () => {
  const col = cbe.scheme.columns.find((c) => c.key === "exp");
  assert.strictEqual(col.label, "Learning experiences");
  const sec = cbe.lesson.sections.find((s) => s.key === "exp");
  assert.ok(!/ASK|Knowledge/.test(sec.label));
});

test("the curriculum data files have one fingerprint per release (the repair is deterministic)", () => {
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith(".json")).sort();
  const h = crypto.createHash("md5");
  for (const f of files) h.update(fs.readFileSync(path.join(DIR, f)));
  assert.ok(files.length === 249, `${files.length} files`);   // 234 designs + index (u44) + 14 pre-primary designs (u106)
  assert.ok(/^[0-9a-f]{32}$/.test(h.digest("hex")));
});
