/* Update 41: the KICD Senior School designs, all 39 subjects for Grades 10, 11 and 12, are in the
   curriculum library with their pathway (category); senior schools and Teacher Docs customers get them;
   retired keys still open; senior subject names match their designs. */
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
suite("u41SeniorLibrary.test.js");
const F = require("../utils/profDocFormats");
const LIB = require("../utils/curriculumLibrary");
const G = require("../utils/profDocsGen");
const R = require("../utils/docShop/rules");
const S = require("../utils/docShop/service");

const PATHWAYS = new Set(["Core", "STEM", "Social Sciences", "Arts & Sports Science", "All learners"]);
const senior = () => LIB.builtinForSystem("cbe").filter((d) => d.grade >= 10);

test("senior: 39 designs in each of Grades 10, 11 and 12, the same subjects, each with a pathway", () => {
  const by = {};
  for (const d of senior()) (by[d.grade] = by[d.grade] || []).push(d);
  for (const g of [10, 11, 12]) {
    assert.equal((by[g] || []).length, 39, `Grade ${g}`);
    for (const d of by[g]) {
      assert.ok(PATHWAYS.has(d.category), `${d.key} pathway ${d.category}`);
      assert.equal(d.band, "senior", d.key);
      assert.equal(d.level, `Grade ${g}`, d.key);
    }
  }
  const names = (g) => by[g].map((d) => d.subject).sort().join("|");
  assert.equal(names(11), names(10));
  assert.equal(names(12), names(10));
  for (const s of ["Core Mathematics", "Essential Mathematics", "English", "Kiswahili", "Community Service Learning", "Physics", "Fasihi ya Kiswahili", "Aviation", "Physical Education", "ICT Skills"]) {
    assert.ok(by[12].some((d) => d.subject === s), s);
  }
});

test("senior: every design has strands, sub strands, lessons, outcomes and experiences", () => {
  let subs = 0, withSlo = 0, withExp = 0;
  for (const row of senior()) {
    const d = LIB.builtinDesign(row.key);
    assert.ok(d && d.strands.length >= 1, row.key);
    assert.ok(/KICD Senior School design, Grade 1[012]/.test(d.edition), `${row.key} edition`);
    assert.equal(d.lessonMinutes, 40, row.key);
    assert.equal(d.lessonsPerWeek, { "Community Service Learning": 3, "Physical Education": 3, "ICT Skills": 2 }[d.subject] || 5, `${row.key} lessons a week`);
    for (const s of d.strands) {
      assert.ok(s.name && !/^Strand \d/.test(s.name), `${row.key} ${s.no} named`);
      for (const x of s.subs) {
        subs++;
        assert.ok(x.name && x.name.length > 1 && x.name.length <= 160, `${row.key} ${x.no} name`);
        assert.ok(x.lessons >= 1 || x.fromSummary, `${row.key} ${x.no} lessons`);
        if (x.slo.length) withSlo++;
        if (x.exp.length) withExp++;
      }
    }
    assert.ok(row.subStrands >= 4, `${row.key} sub strands in the index`);
  }
  assert.ok(subs > 1900, `${subs} sub strands`);
  assert.ok(withSlo / subs > 0.97 && withExp / subs > 0.97, `outcomes ${withSlo}, experiences ${withExp} of ${subs}`);
});

test("senior: a senior school sees Grades 10 to 12 recommended, never a DTE design", () => {
  assert.deepEqual(F.TYPE_GRADES.senior, [10, 12]);
  const rows = LIB.builtinFor("senior", F.TYPE_GRADES, F.TYPE_SYSTEM);
  assert.equal(rows.length, 117);
  assert.ok(rows.every((d) => d.grade >= 10 && d.grade <= 12 && LIB.systemOf(d) === "cbe"));
  assert.ok(!LIB.builtinFor("junior", F.TYPE_GRADES, F.TYPE_SYSTEM).some((d) => d.grade >= 10));
});

test("senior: Teacher Docs senior level lists the 117 designs first and generates a Grade 11 scheme", () => {
  const t = R.typeOf("senior");
  assert.ok(t.library && t.system === "cbe");
  assert.match(t.label, /Grades 10.12/);
  const lib = S.library("senior");
  const rec = lib.filter((d) => d.recommended);
  assert.equal(rec.length, 117);
  assert.ok(lib.slice(0, 117).every((d) => d.recommended), "recommended first");
  assert.ok(rec.every((d) => d.category), "pathway on every row");
  const d = S.builtinDesign("senior", "g11-chemistry");
  assert.equal(d.subject, "Chemistry");
  const nos = d.strands[0].subs.map((x) => String(x.no));
  const g = G.generateScheme({ design: d, subNos: nos, weeks: 13, lessonsPerWeek: d.lessonsPerWeek });
  const taught = g.rows.filter((r) => r.strand);
  assert.ok(taught.length > 10 && taught.every((r) => r.slo.length > 0 && r.exp.length > 0), "rows carry outcomes and experiences");
  assert.equal(S.builtinDesign("ttc", "g11-chemistry"), null, "a college (DTE) customer cannot open a CBE design");
  assert.ok(!S.library("junior").find((d) => d.key === "g11-chemistry").recommended, "a junior customer sees it under Other grades only");
});

test("senior: the retired key g10-mathematics opens Core Mathematics (saved documents keep working)", () => {
  assert.equal(LIB.canonicalKey("g10-mathematics"), "g10-core-mathematics");
  assert.equal(LIB.canonicalKey("g10-physics"), "g10-physics");
  assert.equal(LIB.builtinDesign("g10-mathematics").subject, "Core Mathematics");
  assert.equal(S.builtinDesign("senior", "g10-mathematics").key, "g10-core-mathematics");
  assert.ok(!fs.existsSync(path.join(__dirname, "..", "data", "curriculum", "g10-mathematics.json")));
});

test("senior: subject names a school types match the right design", () => {
  const lib = LIB.builtinForSystem("cbe").map((d) => LIB.summarise(d));
  const m = (className, subject) => (G.matchDesign(lib, { className, subject }) || {}).key || null;
  assert.equal(m("Grade 10 East", "Mathematics"), "g10-core-mathematics");
  assert.equal(m("Grade 10 East", "Maths"), "g10-core-mathematics");
  assert.equal(m("Grade 10 East", "Essential Maths"), "g10-essential-mathematics");
  assert.equal(m("Grade 11 A", "Fasihi"), "g11-fasihi-ya-kiswahili");
  assert.equal(m("Grade 11 A", "Kiswahili"), "g11-kiswahili");
  assert.equal(m("Grade 12 B", "Literature"), "g12-literature-in-english");
  assert.equal(m("Grade 12 B", "English"), "g12-english");
  assert.equal(m("Grade 11", "C.R.E"), "g11-christian-religious-education");
  assert.equal(m("Grade 12", "Computer Science"), "g12-computer-studies");
  assert.equal(m("Grade 10", "PE"), "g10-physical-education");
  assert.equal(m("Grade 10", "Physics"), "g10-physics");
  assert.equal(m("Grade 10", "History"), "g10-history-and-citizenship");
  // junior and primary are unchanged
  assert.equal(m("Grade 8 East", "Integrated Science"), "g8-integrated-science");
  assert.equal(m("Grade 7", "English"), "g7-english");
  assert.equal(m("Grade 9", "Mathematics"), "g9-mathematics");
});

test("senior: the seed script lists exactly the 39 library subjects and is safe to re-run", () => {
  const sqlText = fs.readFileSync(path.join(__dirname, "..", "scripts", "seed-senior-subjects.sql"), "utf8");
  const names = [...sqlText.matchAll(/\(N'([^']+)', N'[^']+'\)/g)].map((x) => x[1]).sort();
  const lib = senior().filter((d) => d.grade === 12).map((d) => d.subject).sort();
  assert.deepEqual(names, lib);
  assert.match(sqlText, /WHERE NOT EXISTS/);
});

test("senior: the institution profile offers Grades 10 to 12 and CBE grading", () => {
  const P = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "utils", "institutionProfiles.data.json"), "utf8"));
  const s = (P.types || P).senior;
  assert.deepEqual(s.levels, ["Grade 10", "Grade 11", "Grade 12"]);
  assert.equal(s.defaultGrading, "cbe_8level");
});
