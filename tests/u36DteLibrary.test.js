/* Update 36: the KICD Diploma in Teacher Education (DTE, Pre-Primary and Primary) designs fill the college
   (ttc) curriculum library. Colleges see only DTE designs; primary / junior / senior schools never see them. */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u36DteLibrary.test.js");
const F = require("../utils/profDocFormats");
const LIB = require("../utils/curriculumLibrary");
const G = require("../utils/profDocsGen");

const DTE_SUBJECTS = ["English", "Kiswahili", "Mathematics", "Science and Technology", "Home Science", "Christian Religious Education",
  "Islamic Religious Education", "Social Studies", "Physical and Health Education", "Art and Craft", "Music", "Indigenous Languages", "French",
  "Child Development and Psychology", "Curriculum Studies", "Educational Resources", "ICT Integration in Education", "Educational Assessment",
  "Research Skills", "Inclusive Education", "Educational Leadership and Management", "Sociological and Philosophical Foundations of Education",
  "Historical and Comparative Foundations of Education", "Micro Teaching"];

test("dte: all 24 DTE designs are in the library with hours, outcomes and experiences", () => {
  const dte = LIB.builtinForSystem("dte");
  assert.equal(dte.length, 24);
  assert.deepEqual(dte.map((d) => d.subject).sort(), [...DTE_SUBJECTS].sort());
  for (const row of dte) {
    assert.ok(/^dte-[a-z0-9-]+$/.test(row.key), row.key);
    assert.equal(row.grade, null, row.key);
    assert.equal(row.band, "college");
    assert.ok(["Professional", "Content and pedagogy"].includes(row.category), row.key);
    assert.equal(row.lessonMinutes, 60);
    const d = LIB.builtinDesign(row.key);
    assert.ok(d && d.strands.length >= 3, `${row.key} strands`);
    const subs = d.strands.flatMap((s) => s.subs);
    assert.ok(subs.length >= 9, `${row.key} subs ${subs.length}`);
    assert.ok(subs.every((sb) => sb.no && sb.name && sb.lessons > 0 && sb.slo.length > 0 && sb.exp.length > 0), `${row.key} sub strands complete`);
    assert.equal(new Set(subs.map((sb) => sb.no)).size, subs.length, `${row.key} sub strand numbers unique`);
    const nos = d.strands.map((s) => s.no);
    assert.equal(new Set(nos).size, nos.length, `${row.key} strand numbers unique`);
    for (const s of d.strands) {
      assert.ok(s.name && !/[●•\uf0b7]/.test(s.name), `${row.key} strand ${s.no}`);
      for (const sb of s.subs) {
        assert.ok(sb.name.length <= 125 && !/^[a-z]/.test(sb.name) && !/[●•\uf0b7]|kufikia|should be able/i.test(sb.name), `${row.key} ${sb.no} ${sb.name}`);
        assert.ok(sb.slo.every((x) => !/by the end of the sub/i.test(x)), `${row.key} ${sb.no} outcome stem`);
        assert.ok(sb.exp.every((x) => !/^the teacher trainee to/i.test(x)), `${row.key} ${sb.no} experience stem`);
      }
    }
  }
  // KICD programme hours (DTE tables 1 and 2) for the designs that state every sub strand's time
  const hours = Object.fromEntries(dte.map((d) => [d.subject, d.lessons]));
  assert.equal(hours.Mathematics, 180);
  assert.equal(hours.English, 186);
  assert.equal(hours["Child Development and Psychology"], 60);
  assert.equal(hours["Research Skills"], 30);
  const math = LIB.builtinDesign("dte-mathematics");
  const sub = math.strands.find((s) => s.no === "2.0").subs.find((x) => x.no === "2.1");
  assert.equal(sub.name, "Number Concept");
  assert.equal(sub.lessons, 6);
  assert.ok(sub.slo.some((x) => /pre-number activities/.test(x)));
  assert.ok(sub.kiq.some((x) => /\?$/.test(x)));
});

test("dte: colleges see the DTE designs only; CBE schools never see them", () => {
  assert.ok(F.LIBRARY_TYPES.has("ttc"));
  assert.equal(F.TYPE_SYSTEM.ttc, "dte");
  const ttc = LIB.builtinFor("ttc", F.TYPE_GRADES, F.TYPE_SYSTEM);
  assert.equal(ttc.length, 24);
  assert.ok(ttc.every((d) => LIB.systemOf(d) === "dte"));
  for (const t of ["primary", "junior", "senior"]) {
    const rows = LIB.builtinFor(t, F.TYPE_GRADES, F.TYPE_SYSTEM);
    assert.ok(rows.length > 10 && rows.every((d) => LIB.systemOf(d) === "cbe"), t);
  }
  for (const t of ["tvet", "tti", "cambridge", "ib"]) assert.equal(LIB.builtinFor(t, F.TYPE_GRADES, F.TYPE_SYSTEM).length, 0, t);
  assert.equal(LIB.summarise(LIB.builtinDesign("dte-music")).system, "dte");
});

test("dte: a college class with no grade finds its DTE design; the scheme uses one-hour lessons", () => {
  const lib = LIB.builtinForSystem("dte");
  assert.equal(G.matchDesign(lib, { className: "DTE Year 1 A", subject: "Mathematics" }).key, "dte-mathematics");
  assert.equal(G.matchDesign(lib, { className: "Year 2", subject: "Physical Education" }).key, "dte-physical-education");
  assert.equal(G.matchDesign(lib, { className: "Year 1", subject: "Kiswahili" }).key, "dte-kiswahili");
  const d = LIB.builtinDesign("dte-research-skills");
  const nos = d.strands[0].subs.map((s) => String(s.no));
  const g = G.generateScheme({ design: d, subNos: nos, weeks: 12, lessonsPerWeek: d.lessonsPerWeek });
  const taught = g.rows.filter((r) => r.strand);
  assert.equal(g.placedLessons, g.totalLessons, "the first strand fits a 12-week term");
  assert.ok(taught.length === g.totalLessons && taught.every((r) => r.subStrand && r.slo.length > 0), "rows carry the design's outcomes");
  assert.equal(F.formatForType("ttc").defaults.lessonMinutes, 60);
});
