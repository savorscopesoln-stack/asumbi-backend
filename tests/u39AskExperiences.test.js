/* Update 38: CBE and DTE professional documents carry ASK learning experiences (Knowledge, Skill,
   Attitude): at least 3 in every lesson, one of each kind, labelled (utils/askExperiences.js). */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u39AskExperiences.test.js");
const F = require("../utils/profDocFormats");
const LIB = require("../utils/curriculumLibrary");
const G = require("../utils/profDocsGen");
const A = require("../utils/askExperiences");
const P = require("../utils/pedagogy");

const cbe = F.formatForType("junior");
const dte = F.formatForType("ttc");
const kinds = (exp) => exp.map((e) => A.parseLabel(e).kind);

test("classify: knowledge, skill and attitude verbs, wherever the verb sits", () => {
  const cases = [
    ["Identify suitable materials for making compost manure", "K"],
    ["Prepare compost manure for farming", "S"],
    ["Appreciate importance of compost manure in farming.", "A"],
    ["discuss why one should not over use proverbs", "K"],
    ["practise using proverbs, idioms and phrasal verbs in sentences", "S"],
    ["value the role of proverbs in communication", "A"],
    ["work in a group and use a triangle to generate the ratios", "S"],
    ["read a poem and identify the characters", "K"],
    ["read aloud a short passage", "S"],
    ["Learners to develop communication skills, care for environment and unity while working together", "A"],
    ["kujadiliana na wenzake kuhusu insha", "K"],
    ["kutunga sentensi akitumia viambishi", "S"],
    ["kuthamini matumizi ya lugha fasaha", "A"],
    ["Skill: anything at all", "S"],
    ["Mtazamo: chochote", "A"],
  ];
  for (const [t, k] of cases) assert.strictEqual(A.classify(t), k, t);
});

test("one lesson: at least 3, one of each kind, Knowledge then Skill then Attitude, labelled", () => {
  const exp = A.askExperiences({ exp: ["Discuss materials for compost"], pool: ["Discuss materials for compost", "Make compost using the heap method"], slo: ["Appreciate compost manure"], topic: "Soil Conservation" }, cbe);
  assert.ok(exp.length >= 3);
  assert.deepStrictEqual(kinds(exp), ["K", "S", "A"]);
  assert.ok(exp[0].startsWith("Knowledge: Discuss materials"));
  assert.ok(exp[1].startsWith("Skill: Make compost"), "a missing kind is borrowed from the sub strand first");
  assert.ok(/^Attitude: Learners .*appreciate compost manure/.test(exp[2]), "then written from the outcome of that kind");
  assert.deepStrictEqual(A.askExperiences({ exp }, cbe), exp, "running it again changes nothing");
});

test("nothing in the design: general experiences named after the sub strand; DTE wording for trainees", () => {
  const exp = A.askExperiences({ exp: [], topic: "Micro Teaching" }, dte);
  assert.deepStrictEqual(kinds(exp), ["K", "S", "A"]);
  assert.ok(exp.every((e) => /Micro Teaching/.test(e)));
  assert.ok(/teacher trainees/i.test(exp.join(" ")) && /their own teaching/.test(exp[2]));
});

test("every lesson of every built-in CBE and DTE design passes the ASK check", () => {
  let lessons = 0;
  for (const row of LIB.builtinIndex()) {
    const design = LIB.builtinDesign(row.key);
    const format = row.system === "dte" ? dte : cbe;
    const out = G.generateScheme({ design, weeks: 40, lessonsPerWeek: 15, format, defaults: format.defaults });
    for (const r of out.rows) {
      if (r.break || !r.subNo) continue;
      lessons++;
      const b = A.askBalance(r.exp);
      assert.ok(b.ok, `${row.key} ${r.subNo} ${r.part}: ${JSON.stringify(b)}`);
      assert.ok(r.exp.length <= 6, "readable: at most 6 experiences a lesson");
    }
  }
  assert.ok(lessons > 10000, `checked ${lessons} lessons`);
});

test("Kiswahili designs get Maarifa, Ujuzi, Mtazamo in Kiswahili", () => {
  const row = LIB.builtinIndex().find((d) => /kiswahili/i.test(d.subject) && d.system !== "dte");
  const out = G.generateScheme({ design: LIB.builtinDesign(row.key), weeks: 1, lessonsPerWeek: 3, format: cbe, defaults: cbe.defaults });
  const exp = out.rows.find((r) => r.subNo).exp;
  assert.ok(/^Maarifa: /.test(exp[0]) && exp.some((e) => /^Ujuzi: /.test(e)) && exp.some((e) => /^Mtazamo: /.test(e)), JSON.stringify(exp));
  assert.ok(!/Knowledge|Skill|Attitude|Learners/.test(exp.join(" ")));
});

test("lesson plans: an ASK section, steps that follow it, and old unlabelled scheme rows are completed", () => {
  assert.ok(cbe.lesson.sections.some((s) => s.key === "exp" && /ASK/.test(s.label)));
  assert.ok(dte.lesson.sections.some((s) => s.key === "exp"));
  const plan = G.lessonPlanFromRow({ subStrand: "Soil Conservation", slo: ["Identify materials", "Prepare compost", "Appreciate compost"], exp: ["Discuss materials"] }, cbe, { minutes: 40 });
  assert.deepStrictEqual(kinds(plan.sections.exp), ["K", "S", "A"]);
  const main = plan.steps.slice(1, -1).map((s) => s.activity);
  assert.ok(/Knowledge:/.test(main[0]) && /Skill:/.test(main[1]) && /Attitude:/.test(main[2]), JSON.stringify(main));
  // the approaches panel reads the plain activity, without the label
  const ap = P.suggestApproaches({ subject: "Agriculture", subStrand: "Soil Conservation", slo: ["Prepare compost"], exp: plan.sections.exp }, cbe, 40, 4);
  assert.ok(!JSON.stringify(ap).includes("Knowledge:"));
});

test("other formats (CBET, KNEC, Cambridge ...) keep the design's activities unchanged", () => {
  const row = LIB.builtinIndex().find((d) => d.system !== "dte");
  const design = LIB.builtinDesign(row.key);
  for (const type of ["tvet", "tti", "cambridge"]) {
    const format = F.formatForType(type);
    if (A.usesAsk(format)) continue;
    const out = G.generateScheme({ design, weeks: 2, lessonsPerWeek: 5, format, defaults: format.defaults || {} });
    const r = out.rows.find((x) => x.subNo);
    assert.ok(!r.exp.some((e) => A.parseLabel(e).kind), `${type}: no ASK labels`);
    assert.strictEqual(G.lessonPlanFromRow(r, format, {}).sections.exp, undefined);
  }
});

test("a scheme does not repeat the same three experiences in every lesson of a sub strand", () => {
  const row = LIB.builtinIndex().find((d) => d.key === "g4-agriculture-and-nutrition");
  const out = G.generateScheme({ design: LIB.builtinDesign(row.key), weeks: 2, lessonsPerWeek: 5, format: cbe, defaults: cbe.defaults });
  const lessons = out.rows.filter((r) => r.subNo === "1.1").map((r) => r.exp.join("|"));
  assert.ok(lessons.length >= 4);
  for (let i = 1; i < lessons.length; i++) assert.notStrictEqual(lessons[i], lessons[i - 1], `lessons ${i} and ${i + 1}`);
  assert.ok(!/importance of compost/.test(lessons.join(" ")) || /the importance of compost/.test(lessons.join(" ")));
});
