/* Update 36: "better approaches" for a lesson plan (utils/pedagogy.js, POST /prof-docs/approaches) and lesson
   plans whose step times add up to the real lesson length (30/35/40 min CBE, 60 min DTE, 120 min CBET ...). */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u37Pedagogy.test.js");
const F = require("../utils/profDocFormats");
const LIB = require("../utils/curriculumLibrary");
const G = require("../utils/profDocsGen");
const P = require("../utils/pedagogy");

const mins = (steps) => steps.reduce((n, s) => n + (parseInt(String(s.time || ""), 10) || 0), 0);
const keys = (list) => list.map((a) => a.key);
const subOf = (pred, i = 0, j = 0) => {
  const row = LIB.builtinIndex().find(pred);
  const d = LIB.builtinDesign(row.key);
  const sb = d.strands[i].subs[j];
  return { design: d, p: { subject: d.subject, strand: d.strands[i].name, subStrand: sb.name, slo: sb.slo, exp: sb.exp, kiq: sb.kiq, grade: d.grade } };
};

test("approaches: every one has evidence with a source link, guidance and timed steps; explicit instruction is always offered", () => {
  for (const a of P.APPROACHES) assert.ok(a.key && a.name && a.summary, a.key);
  const r = P.suggestApproaches({ subject: "Mathematics", subStrand: "Fractions", slo: ["add fractions with the same denominator"], grade: 5 }, F.FORMATS.cbe, 35);
  assert.ok(r.length >= 2 && r.length <= 4);
  assert.ok(keys(r).includes("explicit"));
  for (const a of r) {
    assert.ok(a.why.length > 0, `${a.key} why`);
    assert.ok(a.evidence.length > 0 && a.evidence.every((e) => e.text && e.source && /^https:\/\//.test(e.url)), `${a.key} evidence`);
    assert.ok(a.organisation && a.assessment && a.differentiation, `${a.key} guidance`);
    assert.equal(mins(a.steps), 35, `${a.key} minutes`);
  }
  const scores = r.map((a) => a.score);
  assert.deepEqual(scores.slice(0, -1), [...scores.slice(0, -1)].sort((x, y) => y - x), "ranked best first");
});

test("approaches: the choice fits the subject, what the outcomes ask and the level", () => {
  const maths = P.suggestApproaches({ subject: "Mathematics", subStrand: "Addition", slo: ["add numbers up to 100 using objects"], grade: 2 }, F.FORMATS.cbe, 30);
  assert.ok(keys(maths).includes("cpa"), keys(maths).join());
  const sci = subOf((d) => d.grade === 7 && /science/i.test(d.subject), 1, 0);
  assert.equal(P.suggestApproaches(sci.p, F.FORMATS.cbe, 40)[0].key, "inquiry5e");
  const read = subOf((d) => d.grade === 2 && /english/i.test(d.subject));
  const r2 = P.suggestApproaches(read.p, F.FORMATS.cbe, 30);
  assert.equal(r2[0].key, "reading");
  assert.ok(keys(r2).includes("tarl"), "lower primary: teaching at the right level");
  const pre = P.suggestApproaches({ subject: "Language Activities", subStrand: "Listening", slo: ["listen to a story"], grade: null, level: "PP1" }, F.FORMATS.cbe, 30);
  assert.ok(pre.length >= 2);
  const dte = subOf((d) => d.key === "dte-curriculum-studies");
  const r3 = P.suggestApproaches(dte.p, F.FORMATS.dte, 60);
  assert.ok(keys(r3).includes("micro"), "teacher trainees: microteaching");
  assert.ok(!keys(r3).includes("tarl") && !keys(r3).includes("play"), "no lower-primary methods for a college lesson");
  assert.ok(r3.every((a) => mins(a.steps) === 60));
  assert.ok(r3.some((a) => /teacher trainee/.test(a.summary + a.differentiation)), "uses the format's word for the learner");
  const tvet = P.suggestApproaches({ subject: "Electrical installation", subStrand: "Domestic wiring", slo: ["install a lighting circuit", "test the circuit"] }, F.FORMATS.cbet, 120);
  assert.equal(tvet[0].key, "project");
  assert.ok(tvet.every((a) => mins(a.steps) === 120));
});

test("approaches: the steps use each format's columns and the guidance targets the format's own sections", () => {
  const p = { subject: "Biology", subStrand: "Cells", slo: ["observe plant cells under a microscope", "explain the function of the cell wall"], grade: 9 };
  for (const [k, f] of Object.entries(F.FORMATS)) {
    const cols = f.lesson.steps.columns.map((c) => c.key);
    const minutes = f.defaults.lessonMinutes;
    const r = P.suggestApproaches(p, f, minutes);
    const secKeys = new Set([...f.lesson.sections, ...(f.lesson.closing || [])].map((s) => s.key));
    for (const a of r) {
      assert.equal(mins(a.steps), minutes, `${k} ${a.key}`);
      for (const s of a.steps) {
        assert.ok(Object.keys(s).every((x) => cols.includes(x)), `${k} ${a.key} columns ${Object.keys(s)}`);
        assert.ok(s.stage && s.time, `${k} stage/time`);
        assert.ok(cols.filter((c) => c !== "stage" && c !== "time" && c !== "aids").some((c) => String(s[c] || "").length > 10), `${k} ${a.key} content`);
      }
      for (const t of Object.values(a.targets)) assert.ok(t === null || secKeys.has(t), `${k} target ${t}`);
    }
  }
  assert.equal(P.suggestApproaches(p, F.FORMATS.cbe, 40)[0].targets.organisation, "organisation");
  assert.equal(P.suggestApproaches(p, F.FORMATS.cambridge, 40)[0].targets.differentiation, "differentiation");
});

test("lesson plans: step times add up to the lesson length for every format", () => {
  assert.deepEqual(P.scaleStepTimes([{ time: "5 min" }, { time: "20 min" }, { time: "10 min" }], 40).map((s) => s.time), ["6 min", "23 min", "11 min"]);
  assert.equal(mins(P.scaleStepTimes([{ time: "3" }, { time: "3" }, { time: "3" }], 10)), 10);
  const same = [{ time: "10 min" }, { time: "30 min" }];
  assert.equal(P.scaleStepTimes(same, 40), same, "already right: untouched");
  assert.deepEqual(P.scaleStepTimes([{ time: "" }], 40), [{ time: "" }]);
  const row = { subStrand: "Mixtures", strand: "Matter", slo: ["separate mixtures"], exp: ["filter muddy water"], kiq: "How can we separate mixtures?" };
  for (const [k, f] of Object.entries(F.FORMATS)) {
    const plan = G.lessonPlanFromRow(row, f);
    assert.equal(mins(plan.steps), f.defaults.lessonMinutes, `${k} default minutes`);
  }
  assert.equal(mins(G.lessonPlanFromRow(row, F.FORMATS.cbe, { minutes: 30 }).steps), 30, "lower primary 30 min");
  assert.equal(mins(G.lessonPlanFromRow(row, F.FORMATS.dte, { minutes: 60 }).steps), 60);
  const dte = G.lessonPlanFromRow(row, F.FORMATS.dte);
  assert.ok(!/\blearners answer/.test(JSON.stringify(dte.steps)), "DTE plans say teacher trainees");
});
