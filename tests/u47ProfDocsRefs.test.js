/* Update 47: professional documents
   - outcomes can open with "By the end of the lesson, the learner should be able to:" (switch, ON by default);
   - KICD-approved course books (names only, never page numbers) and the curriculum design are cited in resources;
   - curriculum-design pages are printed only when they were matched from the PDF (sub.page), never guessed. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u47ProfDocsRefs.test.js");
const F = require("../utils/profDocFormats");
const G = require("../utils/profDocsGen");
const E = require("../utils/profDocExport");
const B = require("../utils/coursebooks");
const g7math = () => JSON.parse(JSON.stringify(require("../data/curriculum/g7-mathematics.json")));

test("the opener switch is ON unless it is turned off", () => {
  assert.strictEqual(F.sloOpenerOn({}), true);
  assert.strictEqual(F.sloOpenerOn(null), true);
  assert.strictEqual(F.sloOpenerOn({ sloOpener: "on" }), true);
  for (const off of ["off", "0", "false", "no", "OFF"]) assert.strictEqual(F.sloOpenerOn({ sloOpener: off }), false, off);
});

test("CBE, KNEC, DTE and CBET have an opener; the international formats do not", () => {
  assert.match(F.sloOpener(F.FORMATS.cbe), /By the end of the lesson, the learner should be able to:/);
  assert.match(F.sloOpener(F.FORMATS.dte), /trainee should be able to:/);
  assert.match(F.sloOpener(F.FORMATS.cbet), /session, the trainee/);
  for (const k of ["cambridge", "edexcel", "ib", "american"]) assert.strictEqual(F.sloOpener(F.FORMATS[k]), "", k);
});

test("withOpener letters the outcomes a), b) … and keeps acronyms", () => {
  const t = F.withOpener(["Identify sounds.", "ICT tools use;"], "By the end of the lesson, the learner should be able to:");
  assert.strictEqual(t, "By the end of the lesson, the learner should be able to:\na) identify sounds\nb) ICT tools use");
  assert.ok(!F.withOpener([], "X"), "nothing to print");
});

test("scheme / record rows print the opener when on and a flat list when off", () => {
  const doc = (h) => ({ kind: "scheme", header: h, rows: [{ week: 1, lesson: 1, strand: "S", subStrand: "Sub", slo: ["Identify sounds.", "Read words;"] }] });
  const flat = (d) => JSON.stringify(E.tableRows(d, F.FORMATS.cbe));
  assert.ok(flat(doc({})).includes("By the end of the lesson, the learner should be able to:\\na) identify sounds\\nb) read words"), flat(doc({})));
  assert.ok(!flat(doc({ sloOpener: "off" })).includes("By the end of the lesson"));
});

test("lesson-plan outcomes open with the sentence and are lettered", () => {
  const lp = { kind: "lesson_plan", header: {}, rows: { fields: {}, sections: { slo: ["Read words", "Spell names"] }, steps: [] } };
  const sec = E.pdfSections(lp, F.FORMATS.cbe).find((s) => /outcome/i.test(s.heading || ""));
  assert.strictEqual(sec.text, "By the end of the lesson, the learner should be able to:\na) read words\nb) spell names");
  const off = E.pdfSections({ ...lp, header: { sloOpener: "off" } }, F.FORMATS.cbe).find((s) => /outcome/i.test(s.heading || ""));
  assert.ok(!/By the end/.test(off.text));
});

test("the KICD list is loaded and linked to designs (names only)", () => {
  const b = B.forDesign("g7-mathematics");
  assert.ok(b.learner.length >= 5, "several approved Grade 7 Mathematics books");
  assert.ok(b.teacher.length >= 5);
  for (const x of [...b.learner, ...b.teacher]) {
    assert.match(x.title, /Grade 7/);
    assert.ok(!/\bp\.\s*\d|page\s*\d/i.test(x.title));
  }
  assert.deepStrictEqual(B.forDesign("no-such-design"), { learner: [], teacher: [] });
  assert.ok(B.forDesign("g10-biology").learner.length > 0);
  assert.ok(B.forDesign("g11-english").learner.length > 0);
});

test("a chosen book is cited with its own Teacher's Guide; unknown titles are ignored", () => {
  const first = B.forDesign("g7-mathematics").learner[0];
  const p = B.pick("g7-mathematics", first.title);
  assert.strictEqual(p.book, first.title);
  assert.match(p.guide, /Teacher.s Guide/i);
  assert.strictEqual(B.pick("g7-mathematics", "Made Up Mathematics Book"), null);
  assert.strictEqual(B.pick("g7-mathematics", ""), null);
});

test("scheme resources open with the book and the design; no page unless matched", () => {
  const d = g7math();
  const title = B.forDesign("g7-mathematics").learner[0].title;
  let out = G.generateScheme({ design: d, weeks: 1, lessonsPerWeek: 1, format: F.FORMATS.cbe, defaults: F.FORMATS.cbe.defaults, coursebook: title });
  const r = out.rows.find((x) => x.subNo);
  assert.ok(r.resources.startsWith(title), r.resources);
  assert.match(r.resources, /KICD Curriculum Design, Grade 7 Mathematics;/);
  assert.ok(!/p\. \d/.test(r.resources), "no design page without a match");
  assert.ok(!/learner's book and teacher's guide/i.test(r.resources.split(";").slice(3).join(";")), "generic book item is not repeated");
  // a page matched from the PDF is printed
  d.strands[0].subs[0].page = 23;
  out = G.generateScheme({ design: d, weeks: 1, lessonsPerWeek: 1, format: F.FORMATS.cbe, defaults: F.FORMATS.cbe.defaults });
  assert.match(out.rows.find((x) => x.subNo).resources, /^KICD-approved Grade 7 Mathematics Learner's Book and Teacher's Guide; KICD Curriculum Design, Grade 7 Mathematics, p\. 23/);
});

test("non-CBE formats are unchanged", () => {
  const d = g7math();
  for (const k of ["dte", "knec"]) {
    const out = G.generateScheme({ design: d, weeks: 1, lessonsPerWeek: 1, format: F.FORMATS[k], defaults: F.FORMATS[k].defaults });
    assert.ok(!/KICD Curriculum Design/.test(out.rows[0].resources || ""), k);
  }
});

test("Kiswahili designs get the citation in Kiswahili", () => {
  const d = require("../data/curriculum/g5-kiswahili.json");
  const out = G.generateScheme({ design: d, weeks: 1, lessonsPerWeek: 1, format: F.FORMATS.cbe, defaults: F.FORMATS.cbe.defaults });
  assert.match(out.rows.find((x) => x.subNo).resources, /Mtaala wa KICD \(Curriculum Design\) Gredi ya 5 Kiswahili/);
});

test("the saved header keeps the opener switch and the course book", () => {
  const read = (f) => require("fs").readFileSync(require("path").join(__dirname, "..", f), "utf8");
  assert.match(read("routes/profDocs.js"), /"sloOpener", "coursebook"/);
  assert.match(read("utils/docShop/service.js"), /"sloOpener", "coursebook"/);
  assert.match(read("utils/docShop/service.js"), /extra\.coursebook = /);
});

test("a lesson plan made straight from the design cites the course book and the design; DTE is unchanged", () => {
  const L = require("../utils/curriculumLibrary");
  const d = L.builtinDesign("g7-mathematics");
  const sb = d.strands[0].subs[0];
  const seed = { strand: d.strands[0].name, subStrand: sb.name, subNo: sb.no, slo: sb.slo, exp: sb.exp, kiq: sb.kiq };
  let p = G.lessonPlanFromRow(seed, F.FORMATS.cbe, { subject: d.subject, designKey: "g7-mathematics", design: d });
  assert.match(p.sections.resources, /^KICD-approved Grade 7 Mathematics Learner's Book and Teacher's Guide; KICD Curriculum Design, Grade 7 Mathematics; /);
  const title = B.forDesign("g7-mathematics").learner[0].title;
  p = G.lessonPlanFromRow(seed, F.FORMATS.cbe, { subject: d.subject, designKey: "g7-mathematics", design: d, coursebook: title });
  assert.ok(p.sections.resources.startsWith(title), p.sections.resources);
  assert.ok(!/, p\. \d/.test(p.sections.resources), "no page numbers are guessed");
  // a row that already has resources (from a scheme) keeps them
  p = G.lessonPlanFromRow({ ...seed, resources: "From the scheme" }, F.FORMATS.cbe, { subject: d.subject, designKey: "g7-mathematics", design: d });
  assert.strictEqual(p.sections.resources, "From the scheme");
  const dk = L.builtinIndex().find((x) => x.key.startsWith("dte-")).key;
  const D = L.builtinDesign(dk); const s2 = D.strands[0].subs[0];
  p = G.lessonPlanFromRow({ subStrand: s2.name, subNo: s2.no, slo: s2.slo, exp: s2.exp }, F.FORMATS.dte, { subject: D.subject, designKey: dk, design: D });
  assert.ok(!/KICD-approved/.test(p.sections.resources), p.sections.resources);
  const read = (f) => require("fs").readFileSync(require("path").join(__dirname, "..", f), "utf8");
  assert.match(read("routes/profDocs.js"), /design: seedDesign, coursebook:/);
  assert.match(read("utils/docShop/service.js"), /design: seed\.subNo \? design : null, coursebook:/);
});
