/* Curriculum setup (the school's own choices) and the Timetabling module:
   class timetable generator, course bulletin + registration, paper exam timetable. */
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool, makeReq, makeRes } = require("./helpers/mockPool");
const fs = require("fs");
const path = require("path");
const CO = require("../utils/curriculumOptions");
const T = require("../utils/timetableSolver");
const CR = require("../utils/courseRegistration");
const EX = require("../utils/examTimetable");
const comp = require("../routes/competencies");
const tt = require("../routes/timetable");
const R = require("../utils/moduleRegistry");
const { PAGE_KEYS } = require("../utils/pages");
const { cleanGradingPayload } = require("../utils/gradingSave");
const { getGradeForScore } = require("../utils/grading");

suite("timetable.test.js");
const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");

/* Run one route of an express router directly (route-level middleware included). */
async function call(router, method, routePath, req) {
  const layer = router.stack.find((l) => l.route && l.route.path === routePath && l.route.methods[method]);
  assert.ok(layer, `${method} ${routePath} exists`);
  const res = makeRes();
  res.set = () => res;
  for (const h of layer.route.stack.map((s) => s.handle)) {
    let nextCalled = false;
    await h(req, res, () => { nextCalled = true; });
    if (!nextCalled) break;
  }
  return res;
}

/* ---------------- Part A: Curriculum setup ---------------- */
test("curriculum options: complete defaults per type, junk ignored, strict validation", () => {
  const d = CO.normalise("cambridge", null);
  assert.deepStrictEqual(Object.keys(d).sort(), ["boundaries", "cbetTheoryWeight", "competencyRaters", "igcsePassGrade", "pciMode", "setupDone", "timetableMode"]);
  assert.strictEqual(d.igcsePassGrade, "C");
  assert.strictEqual(d.cbetTheoryWeight, 30);
  assert.strictEqual(d.competencyRaters, "class_teacher");
  assert.strictEqual(d.pciMode, "off");
  assert.strictEqual(CO.normalise("tvet", null).timetableMode, "both");
  assert.strictEqual(CO.normalise("ttc", "{bad json").timetableMode, "fixed");
  const junk = CO.normalise("ib", { igcsePassGrade: "Z", cbetTheoryWeight: 33, competencyRaters: "anyone", pciMode: "x", boundaries: { nope: {} } });
  assert.deepStrictEqual(junk, { ...CO.defaultsFor("ib") });
  assert.strictEqual(CO.validate("cambridge", { igcsePassGrade: "B" }).ok, false);
  assert.strictEqual(CO.validate("tvet", { cbetTheoryWeight: 35 }).ok, false);
  assert.strictEqual(CO.validate("primary", { competencyRaters: "office_only", pciMode: "rated" }).ok, true);
  assert.strictEqual(CO.validate("primary", { timetableMode: "weekly" }).ok, false);
  assert.strictEqual(CO.validate("ib", { boundaries: { gcse_9to1: { 9: 90 } } }).ok, false, "Edexcel scale not offered to IB");
  assert.strictEqual(CO.validate("ib", {}).value.setupDone, true);
});

test("curriculum options: IGCSE pass at C or G moves the pass mark only", () => {
  assert.strictEqual(CO.presetWithOptions("cambridge_igcse", { igcsePassGrade: "C" }).passMark, 60);
  const g = CO.presetWithOptions("cambridge_igcse", { igcsePassGrade: "G" });
  assert.strictEqual(g.passMark, 20);
  assert.strictEqual(getGradeForScore(65, g).grade, "C");
  assert.ok(cleanGradingPayload(g).ok);
});

test("curriculum options: edited Edexcel and IB cut-offs must fall, become the scale and the pass mark", () => {
  const bad = CO.validate("edexcel", { boundaries: { gcse_9to1: { 9: 80, 8: 85, 7: 70, 6: 60, 5: 50, 4: 40, 3: 30, 2: 20, 1: 10 } } });
  assert.strictEqual(bad.ok, false);
  assert.ok(/below the grade above/.test(bad.message));
  assert.strictEqual(CO.validate("edexcel", { boundaries: { gcse_9to1: { 9: "x" } } }).ok, false);
  const v = CO.validate("edexcel", { boundaries: { gcse_9to1: { 9: 85, 8: 75, 7: 65, 6: 55, 5: 45, 4: 38, 3: 28, 2: 18, 1: 8 } } });
  assert.ok(v.ok);
  const s = CO.presetWithOptions("gcse_9to1", v.value);
  assert.strictEqual(s.passMark, 38);
  assert.strictEqual(getGradeForScore(38, s).grade, "4");
  assert.strictEqual(getGradeForScore(37, s).grade, "3");
  assert.strictEqual(s.overallBands[0].minScore, 85, "overall bands follow");
  assert.ok(cleanGradingPayload(s).ok);
  const ib = CO.validate("ib", { boundaries: { ib_1to7: { 7: 80, 6: 70, 5: 58, 4: 45, 3: 30, 2: 15 } } });
  assert.ok(ib.ok);
  const si = CO.presetWithOptions("ib_1to7", ib.value);
  assert.strictEqual(getGradeForScore(80, si).points, 7);
  assert.strictEqual(si.passMark, 45);
  // a null resets to the published values
  assert.deepStrictEqual(CO.validate("ib", { boundaries: { ib_1to7: null } }).value.boundaries, {});
});

test("curriculum setup screen: only the questions that apply to the type", () => {
  const cam = CO.setupCatalog("cambridge");
  assert.ok(cam.show.igcsePassGrade && cam.show.boundaries && !cam.show.cbetTheoryWeight && !cam.show.pciMode);
  assert.deepStrictEqual(cam.boundaryPresets.map((p) => p.key), ["cambridge_igcse", "alevel_astar_e"]);
  const jun = CO.setupCatalog("junior");
  assert.ok(jun.show.competencyRaters && jun.show.pciMode && !jun.show.boundaries);
  assert.strictEqual(jun.pcis.length, 8);
  assert.ok(CO.setupCatalog("tvet").show.cbetTheoryWeight);
  assert.ok(CO.setupCatalog("ttc").show.timetableMode);
});

test("competencies: PCIs follow pciMode; rater choice decides the classes", async () => {
  assert.deepStrictEqual(comp.catalogFor("off").pcis, []);
  assert.strictEqual(comp.catalogFor("rated").pcis.length, 8);
  assert.ok(comp.catalogFor("note").notes.some((n) => n.code === "pci_note"));
  assert.ok(comp.validateSave({ className: "G7", year: 2026, term: "Term 1", changes: [{ studentId: 1, itemCode: "pci_env", level: "ME" }, { studentId: 1, itemCode: "pci_note", note: "Tree planting" }] }).ok);
  const pool = makeMockPool([
    ["FROM ClassTeachers", () => [{ className: "G7 East" }]],
    ["FROM TeacherSubjects", () => [{ className: "G8 West" }, { className: "G7 East" }]],
  ]).pool;
  const req = { pool, user: { id: 4, role: "teacher" } };
  assert.deepStrictEqual(await comp.classesFor(req, "office_only"), []);
  assert.deepStrictEqual(await comp.classesFor(req, "class_teacher"), ["G7 East"]);
  assert.deepStrictEqual(await comp.classesFor(req, "class_and_subject_teachers"), ["G7 East", "G8 West"]);
});

test("curriculum wiring: column added, GET returns options, Finance and the CBET sheet use the school's choices", () => {
  const ss = read("routes/schoolSettings.js");
  assert.ok(/ADD curriculumOptions NVARCHAR\(MAX\)/.test(ss));
  assert.ok(/router\.put\("\/curriculum", protect, requirePage\("School Settings"\)/.test(ss));
  assert.ok(/settingsRow\.curriculumOptions = CO\.normalise/.test(ss));
  assert.ok(/presetWithOptions\(preset, curriculum\)/.test(read("controllers/financeInstitutionType.controller.js")));
  assert.ok(/schoolDefault = \(await loadCurriculum\(req\.pool\)\)\.options\.cbetTheoryWeight/.test(read("routes/cbetMarks.js")));
});

/* ---------------- Part B1: class timetable generator ---------------- */
function school({ classes = 6, tight = false } = {}) {
  const P = (label, start, end, kind = "lesson") => ({ label, start, end, kind });
  const periods = [P("1", "08:00", "08:40"), P("2", "08:40", "09:20"), P("B", "09:20", "09:30", "break"), P("3", "09:30", "10:10"), P("4", "10:10", "10:50"),
    P("B", "10:50", "11:20", "break"), P("5", "11:20", "12:00"), P("6", "12:00", "12:40"), P("L", "12:40", "14:00", "lunch"), P("7", "14:00", "14:40"), P("8", "14:40", "15:20"), P("9", "15:20", "16:00")];
  const subj = [["eng", 6, 1], ["kis", 5, 0], ["mat", 6, 1], ["bio", 4, 1], ["chem", 4, 1], ["phy", 4, 1], ["his", 3, 0], ["geo", 3, 0], ["cre", 3, 0], ["bst", 3, 0]];
  if (tight) subj.push(["pe", 2, 0], ["cmp", 2, 1]);
  const cls = Array.from({ length: classes }, (_, i) => ({ id: `C${i}`, name: `Form ${1 + Math.floor(i / 2)}${i % 2 ? "E" : "W"}` }));
  const teachers = [];
  const lessons = [];
  subj.forEach(([s]) => { for (let k = 0; k < Math.ceil(classes / 3); k++) teachers.push({ id: `${s}${k}`, name: `${s} ${k}`, maxPerDay: 7 }); });
  cls.forEach((c, i) => subj.forEach(([s, per, dbl]) => lessons.push({ id: `${c.id}${s}`, subjectId: s, classIds: [c.id], teacherIds: [`${s}${Math.floor(i / 3)}`], perWeek: per, doubles: dbl, roomId: s === "cmp" && i < 3 ? "lab" : null })));
  return { days: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"], periods, rooms: [{ id: "lab", name: "Computer lab" }], classes: cls, teachers, subjects: subj.map(([s]) => ({ id: s, name: s.toUpperCase(), difficult: s === "mat" })), lessons };
}

function verify(p, r) {
  const cards = new Map(T.buildCards(p).map((c) => [c.id, c]));
  const { S, between } = T.slotMap(p.periods);
  const occ = new Set();
  const errs = [];
  const perDay = new Map();
  for (const pl of r.placements) {
    const c = cards.get(pl.cardId);
    for (let k = 0; k < c.len; k++) {
      if (pl.slot + k >= S) errs.push("overflow");
      if (k < c.len - 1 && between[pl.slot + k]) errs.push(`${c.id} crosses ${between[pl.slot + k]}`);
      for (const key of [...c.teacherIds.map((t) => `t${t}`), ...c.classIds.map((x) => `c${x}`), ...(c.roomId ? [`r${c.roomId}`] : [])]) {
        const kk = `${key}:${pl.day}-${pl.slot + k}`;
        if (occ.has(kk)) errs.push(`clash ${kk}`);
        occ.add(kk);
      }
      for (const t of c.teacherIds) if ((p.teachers.find((x) => x.id === t).unavailable || []).includes(`${pl.day}-${pl.slot + k}`)) errs.push(`unavailable ${t}`);
    }
    perDay.set(`${c.lessonId}:${pl.day}`, (perDay.get(`${c.lessonId}:${pl.day}`) || 0) + 1);
  }
  return { errs, perDayMax: Math.max(0, ...perDay.values()) };
}

test("solver input: lesson pattern 2111 = one double + three singles; bad input refused with a reason", () => {
  assert.deepStrictEqual(T.cardLengths({ pattern: "2111" }), [2, 1, 1, 1]);
  assert.deepStrictEqual(T.cardLengths({ perWeek: 5, doubles: 2 }), [2, 2, 1]);
  assert.strictEqual(T.cardLengths({ perWeek: 3, doubles: 2 }), null);
  const base = school({ classes: 1 });
  assert.ok(T.normaliseProject(base).ok);
  assert.ok(/subject/.test(T.normaliseProject({ ...base, lessons: [{ id: "x", subjectId: "nope", classIds: ["C0"], perWeek: 1 }] }).message));
  assert.ok(/08:00/.test(T.normaliseProject({ ...base, periods: [{ label: "1", start: "8am", end: "09:00" }] }).message));
  assert.ok(/Duplicate/.test(T.normaliseProject({ ...base, classes: [{ id: "a" }, { id: "a" }] }).message));
  const p = T.normaliseProject({ ...base, lessons: [{ id: "L", subjectId: "eng", classIds: ["C0"], teacherIds: ["eng0"], pattern: "2111" }] }).value;
  assert.strictEqual(p.lessons[0].perWeek, 5);
  assert.strictEqual(p.lessons[0].doubles, 1);
  assert.strictEqual(T.slotMap(p.periods).S, 9);
  assert.deepStrictEqual(T.slotMap(p.periods).between, ["", "break", "", "break", "", "lunch", "", ""]);
});

test("solver: a full school is placed with no clash, no double across a break or lunch, a lesson once a day", () => {
  const p = T.normaliseProject(school({ classes: 6 })).value;
  const r = T.generate(p, { seed: 5 });
  assert.strictEqual(r.unplaced.length, 0, JSON.stringify(r.unplaced.slice(0, 3)));
  assert.strictEqual(r.stats.placed, r.stats.cards);
  const v = verify(p, r);
  assert.deepStrictEqual(v.errs, []);
  assert.strictEqual(v.perDayMax, 1);
  assert.deepStrictEqual(r.relaxed, []);
});

test("solver: a 100% full week with an unavailable teacher and a shared lab still works", () => {
  const raw = school({ classes: 9, tight: true });
  raw.teachers[0].unavailable = ["0-0", "0-1", "2-8"];
  const p = T.normaliseProject(raw).value;
  assert.deepStrictEqual(T.checkInput(p).filter((x) => x.level === "error"), []);
  const r = T.generate(p, { seed: 11 });
  assert.strictEqual(r.unplaced.length, 0);
  assert.deepStrictEqual(verify(p, r).errs, []);
  // class days are full: no class gaps
  assert.strictEqual(r.stats.classGaps, 0);
});

test("solver: impossible input is reported before generating and the leftovers are listed with a reason", () => {
  const raw = school({ classes: 1 });
  raw.lessons.push({ id: "extra", subjectId: "eng", classIds: ["C0"], teacherIds: ["eng0"], perWeek: 10 });
  const p = T.normaliseProject(raw).value;
  const problems = T.checkInput(p);
  assert.ok(problems.some((x) => x.level === "error" && /Form 1W/.test(x.message)));
  const r = T.generate(p, { seed: 1, attempts: 1 });
  assert.ok(r.unplaced.length > 0);
  assert.ok(r.unplaced.every((u) => typeof u.reason === "string" && u.reason));
  assert.deepStrictEqual(verify(p, r).errs, []);
});

test("solver: locked cards stay put; same seed = same timetable", () => {
  const p = T.normaliseProject(school({ classes: 3 })).value;
  const a = T.generate(p, { seed: 7 });
  const b = T.generate(p, { seed: 7 });
  assert.deepStrictEqual(a.placements, b.placements);
  const lock = { cardId: "C0mat-1", day: 4, slot: 7 }; // the double, last two periods of Friday
  const c = T.generate(p, { seed: 9, locks: [lock, { cardId: "C0eng-1", day: 0, slot: 1 }] }); // eng double over the break: refused
  const placed = c.placements.find((x) => x.cardId === "C0mat-1");
  assert.strictEqual(placed.day, 4);
  assert.strictEqual(placed.slot, 7);
  assert.deepStrictEqual(c.lockProblems.map((x) => x.cardId), ["C0eng-1"]);
  assert.strictEqual(placed.locked, true);
  assert.deepStrictEqual(verify(p, c).errs, []);
});

test("manual edits: a move into a busy period is refused, a swap is checked both ways, a double cannot cross lunch", () => {
  const p = T.normaliseProject(school({ classes: 2 })).value;
  const r = T.generate(p, { seed: 3 });
  const single = r.placements.find((x) => x.len === 1 && x.cardId.startsWith("C0"));
  const other = r.placements.find((x) => x.len === 1 && x.cardId.startsWith("C0") && x.cardId !== single.cardId && x.day !== single.day);
  const refused = T.moveCard(p, r.placements, single.cardId, other.day, other.slot);
  assert.strictEqual(refused.ok, false);
  const sw = T.moveCard(p, r.placements, single.cardId, other.day, other.slot, { swap: true });
  if (sw.ok) {
    assert.deepStrictEqual(verify(p, { placements: sw.placements }).errs, []);
    assert.strictEqual(sw.swappedWith, other.cardId);
  } else {
    assert.ok(/swap|already/.test(sw.message + JSON.stringify(sw.conflicts)));
  }
  const dbl = r.placements.find((x) => x.len === 2);
  const lunchSlot = 5; // slots 5|6 sit either side of lunch
  const across = T.checkMove(p, r.placements.filter((x) => x.cardId !== dbl.cardId), dbl.cardId, 0, lunchSlot);
  assert.strictEqual(across.ok, false);
  assert.ok(across.conflicts.some((c) => /lunch/.test(c.message)));
});

test("views: a class, teacher and room grid shows the lesson in every period it covers", () => {
  const p = T.normaliseProject(school({ classes: 3, tight: true })).value;
  const r = T.generate(p, { seed: 2 });
  const g = T.viewGrid(p, r.placements, "class", "C0");
  assert.strictEqual(g.length, 5);
  assert.strictEqual(g[0].length, 9);
  const filled = g.flat().filter((cell) => cell.length).length;
  assert.strictEqual(filled, p.lessons.filter((l) => l.classIds.includes("C0")).reduce((a, l) => a + l.perWeek, 0));
  const room = T.viewGrid(p, r.placements, "room", "lab").flat().filter((c) => c.length).length;
  assert.strictEqual(room, 2 * 3);
});

/* Groups (split classes), "run together" blocks (options, split practicals) and combined classes. */
function groupedSchool() {
  const raw = school({ classes: 4 });
  const drop = new Set(["C2cre", "C3cre", "C0chem", "C0phy", "C1pe"]);
  raw.lessons = raw.lessons.filter((l) => !drop.has(l.id));
  raw.subjects.push({ id: "ire", name: "IRE" }, { id: "pe", name: "PE" });
  raw.teachers.push({ id: "ireT", name: "Ire T" }, { id: "peB", name: "Pe B" }, { id: "peG", name: "Pe G" }, { id: "chemX", name: "Chem X" }, { id: "phyX", name: "Phy X" });
  raw.rooms.push({ id: "labA", name: "Lab A" }, { id: "labB", name: "Lab B" });
  raw.lessons.push(
    // options: Form 2W + 2E students split into CRE and IRE, same periods
    { id: "rCRE", subjectId: "cre", classIds: ["C2", "C3"], teacherIds: ["cre1"], perWeek: 3, group: "CRE", together: "Religion" },
    { id: "rIRE", subjectId: "ire", classIds: ["C2", "C3"], teacherIds: ["ireT"], perWeek: 3, group: "IRE", together: "Religion" },
    // Form 1W: whole-class chemistry and physics + practicals with the class split in half (A in one lab, B in the other, then swap)
    { id: "C0chem", subjectId: "chem", classIds: ["C0"], teacherIds: ["chem0"], perWeek: 2 },
    { id: "C0phy", subjectId: "phy", classIds: ["C0"], teacherIds: ["phy0"], perWeek: 2 },
    { id: "pChemA", subjectId: "chem", classIds: ["C0"], teacherIds: ["chem0"], roomId: "labA", pattern: "2", group: "A", together: "Practical 1" },
    { id: "pPhyB", subjectId: "phy", classIds: ["C0"], teacherIds: ["phyX"], roomId: "labB", pattern: "2", group: "B", together: "Practical 1" },
    { id: "pPhyA", subjectId: "phy", classIds: ["C0"], teacherIds: ["phy0"], roomId: "labB", pattern: "2", group: "A", together: "Practical 2" },
    { id: "pChemB", subjectId: "chem", classIds: ["C0"], teacherIds: ["chemX"], roomId: "labA", pattern: "2", group: "B", together: "Practical 2" },
    // Form 1E: PE in two groups NOT linked: they must not share a period (the other half would be in two places)
    { id: "peBoys", subjectId: "pe", classIds: ["C1"], teacherIds: ["peB"], perWeek: 1, group: "Boys" },
    { id: "peGirls", subjectId: "pe", classIds: ["C1"], teacherIds: ["peG"], perWeek: 1, group: "Girls" },
    // combined classes: one lesson for Form 1W and 1E together
    { id: "joint", subjectId: "pe", classIds: ["C0", "C1"], teacherIds: ["peB"], perWeek: 1 },
  );
  raw.teachers.find((t) => t.id === "ireT").classIds = ["C2", "C3", "nope"];
  raw.teachers.find((t) => t.id === "ireT").subjectIds = ["ire", "nope"];
  return raw;
}

/* Clash check with group rules: a class may be in two cards at once only when both are groups of one "run together" block. */
function verifyGroups(p, r) {
  const cards = new Map(T.buildCards(p).map((c) => [c.id, c]));
  const errs = [];
  const at = new Map(); // "d-s" -> [card]
  for (const pl of r.placements) {
    const c = cards.get(pl.cardId);
    for (let k = 0; k < c.len; k++) { const ds = `${pl.day}-${pl.slot + k}`; if (!at.has(ds)) at.set(ds, []); at.get(ds).push(c); }
  }
  for (const [ds, list] of at) {
    const t = new Set(), rm = new Set(), cls = new Map(); // class -> [cards]
    for (const c of list) {
      c.teacherIds.forEach((x) => { if (t.has(x)) errs.push(`teacher ${x} ${ds}`); t.add(x); });
      if (c.roomId) { if (rm.has(c.roomId)) errs.push(`room ${c.roomId} ${ds}`); rm.add(c.roomId); }
      for (const cl of c.classIds) { if (!cls.has(cl)) cls.set(cl, []); cls.get(cl).push(c); }
    }
    for (const [cl, cs] of cls) {
      if (cs.length < 2) continue;
      const oneBlock = cs.every((c) => c.together && c.together === cs[0].together && c.group);
      const distinct = new Set(cs.map((c) => c.group)).size === cs.length;
      if (!oneBlock || !distinct) errs.push(`class ${cl} ${ds}: ${cs.map((c) => c.id).join("+")}`);
    }
  }
  return errs;
}

test("groups and blocks: options and split practicals run at the same periods, groups never clash with their whole class", () => {
  const v = T.normaliseProject(groupedSchool());
  assert.ok(v.ok, v.message);
  const p = v.value;
  const ire = p.teachers.find((t) => t.id === "ireT");
  assert.deepStrictEqual(ire.classIds, ["C2", "C3"]); // unknown ids dropped
  assert.deepStrictEqual(ire.subjectIds, ["ire"]);
  assert.strictEqual(p.lessons.find((l) => l.id === "pChemA").group, "A");
  assert.strictEqual(p.lessons.find((l) => l.id === "pChemA").together, "Practical 1");
  const r = T.generate(p, { seed: 4 });
  assert.strictEqual(r.unplaced.length, 0, JSON.stringify(r.unplaced.slice(0, 3)));
  assert.strictEqual(r.stats.placed, r.stats.cards);
  assert.deepStrictEqual(verifyGroups(p, r), []);
  const at = (id) => r.placements.filter((x) => x.lessonId === id).map((x) => `${x.day}-${x.slot}`).sort();
  assert.deepStrictEqual(at("rCRE"), at("rIRE"));
  assert.strictEqual(at("rCRE").length, 3);
  assert.deepStrictEqual(at("pChemA"), at("pPhyB"));
  assert.deepStrictEqual(at("pPhyA"), at("pChemB"));
  // a block counts once a day: the three religion periods are on three different days
  assert.strictEqual(new Set(at("rCRE").map((x) => x.split("-")[0])).size, 3);
  // the class grid shows both halves of a practical in one period
  const g = T.viewGrid(p, r.placements, "class", "C0");
  const [d, sl] = at("pChemA")[0].split("-").map(Number);
  assert.deepStrictEqual(g[d][sl].map((x) => x.group).sort(), ["A", "B"]);
  // groups from different splits never meet: the A/B practical is never in the same period as anything else of Form 1W,
  // and the unlinked PE groups of Form 1E never share a period
  const peB = at("peBoys"), peG = at("peGirls");
  assert.strictEqual(peB.filter((x) => peG.includes(x)).length, 0);
  for (const cell of g.flat()) if (cell.length > 1) assert.ok(cell.every((x) => ["pChemA", "pPhyB", "pPhyA", "pChemB"].includes(x.lessonId)), JSON.stringify(cell));
});

test("groups and blocks: the period count per class counts parallel groups once; bad blocks are refused with a reason", () => {
  const p = T.normaliseProject(groupedSchool()).value;
  const need = T.classNeeds(p);
  const wholeC1 = p.lessons.filter((l) => l.classIds.includes("C1") && !l.group).reduce((a, l) => a + l.perWeek, 0);
  assert.strictEqual(need.get("C1"), wholeC1 + 2); // PE boys and girls are not linked: 1 + 1 separate periods
  const wholeC2 = p.lessons.filter((l) => l.classIds.includes("C2") && !l.group).reduce((a, l) => a + l.perWeek, 0);
  assert.strictEqual(need.get("C2"), wholeC2 + 3); // CRE / IRE option counted once

  const bad = (mutate) => { const raw = groupedSchool(); mutate(raw); return T.normaliseProject(raw); };
  const len = bad((raw) => { raw.lessons.find((l) => l.id === "rIRE").perWeek = 2; });
  assert.strictEqual(len.ok, false);
  assert.ok(/Religion.*same periods and doubles/.test(len.message), len.message);
  const teacher = bad((raw) => { raw.lessons.find((l) => l.id === "rIRE").teacherIds = ["cre1"]; });
  assert.ok(/cre 1 teaches both/.test(teacher.message), teacher.message);
  const room = bad((raw) => { raw.lessons.find((l) => l.id === "pPhyB").roomId = "labA"; });
  assert.ok(/Lab A is used by both/.test(room.message), room.message);
  const whole = bad((raw) => { raw.lessons.find((l) => l.id === "rIRE").group = ""; });
  assert.ok(/cannot be in two lessons at once.*group/.test(whole.message), whole.message);
  const twice = bad((raw) => { raw.lessons.find((l) => l.id === "rIRE").group = "CRE"; });
  assert.ok(/Form 2W CRE is in both/.test(twice.message), twice.message);
  // one lesson alone under a name is just a lesson
  assert.ok(bad((raw) => { raw.lessons.find((l) => l.id === "C0chem").together = "Lonely"; }).ok);
});

test("groups and blocks: a card of a block moves, locks and comes off with its block", async () => {
  const p = T.normaliseProject(groupedSchool()).value;
  const r = T.generate(p, { seed: 4 });
  const cre = r.placements.find((x) => x.lessonId === "rCRE");
  assert.deepStrictEqual(T.unitCardIds(p, cre.cardId).sort(), [cre.cardId, cre.cardId.replace("rCRE", "rIRE")].sort());
  assert.deepStrictEqual(T.unitCardIds(p, "C0chem-1"), ["C0chem-1"]);
  // find a free position for the whole block and move it there
  let moved = null;
  for (let d = 0; d < 5 && !moved; d++) for (let s = 0; s < 9 && !moved; s++) {
    const m = T.moveCard(p, r.placements, cre.cardId, d, s);
    if (m.ok && (d !== cre.day || s !== cre.slot)) moved = { m, d, s };
  }
  assert.ok(moved, "some free position exists");
  const ire = moved.m.placements.find((x) => x.cardId === cre.cardId.replace("rCRE", "rIRE"));
  assert.strictEqual(ire.day, moved.d);
  assert.strictEqual(ire.slot, moved.s);
  assert.strictEqual(moved.m.movedCardIds.length, 2);
  assert.deepStrictEqual(verifyGroups(p, { placements: moved.m.placements }), []);
  assert.strictEqual(moved.m.placements.length, r.placements.length);
  // a group lesson cannot go where its whole class already is
  const chemA = r.placements.find((x) => x.lessonId === "pChemA");
  const wholeC0 = r.placements.find((x) => x.lessonId === "C0chem");
  const into = T.checkMove(p, r.placements, chemA.cardId, wholeC0.day, wholeC0.slot);
  assert.strictEqual(into.ok, false);
  // routes: lock and take off act on the whole block
  const version = { id: 9, name: "v", project: p, result: { ...r, placements: r.placements.map((x) => ({ ...x })) }, published: false };
  const src = read("routes/timetable.js");
  assert.ok(/T\.unitCardIds\(v\.project, cardId\)\.concat\(cardId\)[\s\S]*x\.locked = /.test(src));
  assert.ok(/movedCardIds/.test(src));
  assert.ok(version.result.placements.length > 0);
  // the public copy keeps the group so students see "CHEM (A)"
  const pub = tt.publicProject(p);
  assert.strictEqual(pub.lessons.find((l) => l.id === "pChemA").group, "A");
  assert.strictEqual(pub.teachers[0].classIds, undefined);
});

test("setup check: joint lessons, a teacher entered twice and lessons without a teacher are flagged; departments kept", () => {
  const raw = school({ classes: 4 });
  raw.lessons.push({ id: "jPE", subjectId: raw.subjects[0].id, classIds: ["C0", "C1", "C2"], teacherIds: [raw.teachers[0].id], perWeek: 1 });
  raw.teachers.push({ id: "dup", name: ` ${raw.teachers[1].name.toUpperCase()} `, unavailable: [] });
  raw.lessons.push({ id: "noT", subjectId: raw.subjects[1].id, classIds: ["C3"], teacherIds: [], perWeek: 1 });
  raw.departments = [{ id: "sci", name: "Sciences", subjectIds: [raw.subjects[0].id, "nope"] }];
  const v = T.normaliseProject(raw);
  assert.ok(v.ok, v.message);
  assert.deepStrictEqual(v.value.departments, [{ id: "sci", name: "Sciences", subjectIds: [raw.subjects[0].id] }]);
  const probs = T.checkInput(v.value);
  const joint = probs.find((x) => x.code === "joint");
  assert.ok(joint && joint.lessonId === "jPE" && joint.level === "warning" && /taught together, at the same time/.test(joint.message));
  assert.ok(probs.some((x) => x.code === "duplicate-teacher" && /listed 2 times/.test(x.message)));
  assert.ok(probs.some((x) => x.code === "no-teacher" && /1 lesson has no teacher/.test(x.message)));
  // separate lessons with one teacher never share a period (the generator's promise)
  const r = T.generate(v.value, { seed: 5 });
  assert.deepStrictEqual(verify(v.value, r).errs, []);
  assert.strictEqual(T.normaliseProject({ ...raw, departments: undefined }).value.departments.length, 0);
});

test("reshuffle: same lessons in a new arrangement, locked cards stay, one step undo", async () => {
  const p = T.normaliseProject(school({ classes: 4 })).value;
  const r = T.generate(p, { seed: 11 });
  r.seed = 11;
  r.placements[0].locked = true;
  let stored = { id: 3, name: "Term 1", project: JSON.stringify(p), result: JSON.stringify(r), published: 0 };
  const { pool } = makeMockPool([
    ["SELECT * FROM tt_versions WHERE id", () => [stored]],
    ["UPDATE tt_versions SET result", (inp) => { stored = { ...stored, result: inp.r }; return []; }],
  ]);
  const user = { id: 1, role: "admin" };
  const res = await call(tt, "post", "/versions/:id/reshuffle", { pool, user, params: { id: "3" }, body: {} });
  assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.locked, 1);
  const after = JSON.parse(stored.result);
  assert.notStrictEqual(after.seed, 11);
  assert.strictEqual(after.placements.length, r.placements.length);
  assert.deepStrictEqual(after.placements.map((x) => x.cardId).sort(), r.placements.map((x) => x.cardId).sort());
  const lockedNow = after.placements.find((x) => x.cardId === r.placements[0].cardId);
  assert.ok(lockedNow.locked && lockedNow.day === r.placements[0].day && lockedNow.slot === r.placements[0].slot);
  const moved = after.placements.filter((x) => { const o = r.placements.find((y) => y.cardId === x.cardId); return o.day !== x.day || o.slot !== x.slot; }).length;
  assert.ok(moved > r.placements.length / 2, `most lessons move (${moved})`);
  assert.deepStrictEqual(verify(p, after).errs, []);
  assert.strictEqual(after.previous.seed, 11);
  assert.strictEqual(after.previous.previous, undefined);
  // the version as loaded hides the stored copy and says undo is possible
  const got = await call(tt, "get", "/versions/:id", { pool, user, params: { id: "3" } });
  assert.strictEqual(got.body.version.result.previous, undefined);
  assert.strictEqual(got.body.version.result.canUndoReshuffle, true);
  // undo brings the first arrangement back
  const undo = await call(tt, "post", "/versions/:id/reshuffle", { pool, user, params: { id: "3" }, body: { undo: true } });
  assert.strictEqual(undo.body.undone, true);
  const back = JSON.parse(stored.result);
  assert.strictEqual(back.seed, 11);
  assert.deepStrictEqual(back.placements.map((x) => `${x.cardId}@${x.day}-${x.slot}`), r.placements.map((x) => `${x.cardId}@${x.day}-${x.slot}`));
  const teacher = await call(tt, "post", "/versions/:id/reshuffle", { pool, user: { id: 2, role: "teacher" }, params: { id: "3" }, body: {} });
  assert.ok(teacher.statusCode === 403 || teacher.statusCode === 401);
});

/* ---------------- Part B2: course bulletin ---------------- */
const course = (id, code, meetings, extra = {}) => ({ id, code, title: code, credits: 3, capacity: null, classes: [], active: true, meetings, ...extra });

test("course offerings: meetings validated, overlapping meetings of one course refused", () => {
  assert.ok(CR.validateOffering({ code: "edu 101", title: "Intro", meetings: [{ day: "Monday", start: "08:00", end: "10:00" }] }).ok);
  assert.strictEqual(CR.validateOffering({ code: "EDU101", title: "Intro", meetings: [] }).ok, false);
  assert.strictEqual(CR.validateOffering({ code: "EDU101", title: "Intro", meetings: [{ day: "Funday", start: "08:00", end: "09:00" }] }).ok, false);
  assert.strictEqual(CR.validateOffering({ code: "EDU101", title: "Intro", meetings: [{ day: "Monday", start: "10:00", end: "09:00" }] }).ok, false);
  const twice = CR.validateOffering({ code: "EDU101", title: "Intro", meetings: [{ day: "Monday", start: "08:00", end: "10:00" }, { day: "Monday", start: "09:00", end: "11:00" }] });
  assert.ok(/overlap/.test(twice.message));
  assert.strictEqual(CR.validateOffering({ code: "edu 101", title: "Intro", meetings: [{ day: "Monday", start: "08:00", end: "10:00" }] }).value.code, "EDU 101");
});

test("registration: closed, full, wrong class, credit limit and time clash are refused; back-to-back is fine", () => {
  const open = { registrationOpen: true, maxCredits: 9 };
  const a = course(1, "A", [{ day: "Monday", start: "08:00", end: "10:00" }]);
  const b = course(2, "B", [{ day: "Monday", start: "09:00", end: "11:00" }]);
  const c = course(3, "C", [{ day: "Monday", start: "10:00", end: "12:00" }]);
  assert.ok(/closed/.test(CR.canRegister({ offering: c, taken: [], settings: {}, registeredCount: 0 }).message));
  const clash = CR.canRegister({ offering: b, taken: [a], settings: open, registeredCount: 0 });
  assert.strictEqual(clash.ok, false);
  assert.ok(/Clashes with A/.test(clash.message));
  assert.ok(CR.canRegister({ offering: c, taken: [a], settings: open, registeredCount: 0 }).ok, "10:00 end and 10:00 start do not clash");
  assert.ok(/full/.test(CR.canRegister({ offering: { ...c, capacity: 20 }, taken: [], settings: open, registeredCount: 20 }).message));
  assert.ok(/not offered/.test(CR.canRegister({ offering: { ...c, classes: ["BEd Y1"] }, taken: [], settings: open, studentClass: "BEd Y2", registeredCount: 0 }).message));
  assert.ok(CR.canRegister({ offering: { ...c, classes: ["BEd Y1"] }, taken: [], settings: open, studentClass: "bed y1", registeredCount: 0 }).ok);
  const d = course(4, "D", [{ day: "Tuesday", start: "08:00", end: "09:00" }]);
  const e = course(5, "E", [{ day: "Wednesday", start: "08:00", end: "09:00" }]);
  assert.ok(/limit is 9/.test(CR.canRegister({ offering: e, taken: [a, d, c], settings: open, registeredCount: 0 }).message));
  assert.ok(/opens on/.test(CR.canRegister({ offering: d, taken: [], settings: { registrationOpen: true, opensOn: "2099-01-01" }, registeredCount: 0 }).message));
  const week = CR.personalTimetable([d, a, c]);
  assert.deepStrictEqual(week.map((x) => x.code), ["A", "C", "D"]);
});

test("bulletin check: shared lecturer, venue or students in overlapping meetings are flagged", () => {
  const a = course(1, "A", [{ day: "Monday", start: "08:00", end: "10:00", venue: "Hall 1" }], { teacherId: 7 });
  const b = course(2, "B", [{ day: "Monday", start: "09:00", end: "11:00", venue: "hall 1" }], { teacherId: 7 });
  const c = course(3, "C", [{ day: "Monday", start: "09:00", end: "11:00", venue: "Lab" }]);
  const out = CR.bulletinClashes([a, b, c], (x, y) => (x === 1 && y === 3 ? 4 : 0));
  assert.ok(out.some((x) => x.a === "A" && x.b === "B" && /same lecturer/.test(x.why) && /same venue/.test(x.why)));
  assert.ok(out.some((x) => x.a === "A" && x.b === "C" && /4 student/.test(x.why)));
  assert.ok(!out.some((x) => x.a === "B" && x.b === "C"));
});

test("student registration route: identity from the login, a clash comes back as 409 with the reason", async () => {
  const offerings = [
    { id: 1, code: "A", title: "A", credits: 3, capacity: null, meetings: JSON.stringify([{ day: "Monday", start: "08:00", end: "10:00" }]), classes: "[]", active: 1, registered: 3 },
    { id: 2, code: "B", title: "B", credits: 3, capacity: null, meetings: JSON.stringify([{ day: "Monday", start: "09:00", end: "11:00" }]), classes: "[]", active: 1, registered: 0 },
  ];
  const { pool, log } = makeMockPool([
    ["FROM course_offerings o", () => offerings],
    ["FROM Teachers", () => []],
    ["SELECT id, studentClass FROM Students", () => [{ id: 42, studentClass: "Y1" }]],
    ["SELECT offering_id FROM course_registrations WHERE student_id", () => [{ offering_id: 1 }]],
    ["FROM tt_store", () => [{ value: JSON.stringify({ registrationOpen: true }) }]],
  ]);
  const res = await call(tt, "post", "/student/register", { pool, user: { id: 42, role: "student" }, body: { offeringId: 2, studentId: 999 } });
  assert.strictEqual(res.statusCode, 409);
  assert.ok(/Clashes with A/.test(res.body.message));
  assert.ok(!log.some((l) => /INSERT INTO course_registrations/.test(l.sql)));
  const teacher = await call(tt, "post", "/student/register", { pool, user: { id: 5, role: "teacher" }, body: { offeringId: 2 } });
  assert.strictEqual(teacher.statusCode, 403);
});

/* ---------------- Part B3: paper exam timetable ---------------- */
test("exam timetable: no student sits two papers at once, seats and per-day limit kept, invigilators assigned", () => {
  const v = EX.normaliseExamProject({
    sessions: [["2026-12-07", "08:30", "10:30"], ["2026-12-07", "11:00", "13:00"], ["2026-12-07", "14:00", "16:00"], ["2026-12-08", "08:30", "10:30"], ["2026-12-08", "11:00", "13:00"], ["2026-12-08", "14:00", "16:00"], ["2026-12-09", "08:30", "10:30"], ["2026-12-09", "11:00", "13:00"]].map(([date, start, end]) => ({ date, start, end })),
    venues: [{ name: "Main hall", capacity: 120 }, { name: "Room 4", capacity: 40 }],
    invigilators: Array.from({ length: 8 }, (_, i) => ({ id: String(i + 1), name: `Staff ${i + 1}` })),
    options: { maxPerDay: 2, studentsPerInvigilator: 40 },
  });
  assert.ok(v.ok, v.message);
  // 6 papers; students 1-100 take A+B+C, 50-150 take C+D, 1-30 take E, everyone F (150)
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
  const papers = [
    { id: 1, code: "A", students: range(1, 100), duration: 120 }, { id: 2, code: "B", students: range(1, 100), duration: 120 },
    { id: 3, code: "C", students: range(1, 150), duration: 120, teacherIds: ["1"] }, { id: 4, code: "D", students: range(50, 150), duration: 90 },
    { id: 5, code: "E", students: range(1, 30), duration: 60 }, { id: 6, code: "F", students: range(1, 150), duration: 120 },
  ];
  const r = EX.scheduleExams(v.value, papers);
  assert.strictEqual(r.unplaced.length, 0, JSON.stringify(r.unplaced));
  const at = new Map();
  const perDay = new Map();
  for (const slot of r.slots) {
    const seen = new Set();
    let seats = 0;
    for (const p of slot.papers) {
      const paper = papers.find((x) => x.id === Number(p.paperId));
      for (const s of paper.students) {
        assert.ok(!seen.has(s), `student ${s} twice in ${slot.sessionId}`);
        seen.add(s);
        const k = `${s}|${slot.sessionId.slice(0, 10)}`;
        perDay.set(k, (perDay.get(k) || 0) + 1);
      }
      assert.strictEqual(p.rooms.reduce((a, x) => a + x.seats, 0), paper.students.length);
      seats += paper.students.length;
    }
    assert.ok(seats <= 160);
    for (const room of slot.rooms) {
      const seated = room.papers.reduce((a, x) => a + x.seats, 0);
      assert.ok(room.invigilators.length >= Math.ceil(seated / 40));
      assert.strictEqual(new Set(room.invigilators).size, room.invigilators.length);
    }
    const all = slot.rooms.flatMap((x) => x.invigilators);
    assert.strictEqual(new Set(all).size, all.length, "an invigilator in one room per sitting");
    at.set(slot.sessionId, slot.papers.length);
  }
  assert.ok(Math.max(...perDay.values()) <= 2);
  assert.deepStrictEqual(r.relaxed, []);
  const mine = EX.studentExams(r, v.value.sessions, new Map(papers.map((p) => [String(p.id), p])), 120);
  assert.deepStrictEqual(mine.map((x) => x.code).sort(), ["C", "D", "F"]);
  assert.ok(mine.every((x) => x.venueId));
});

test("exam timetable: a paper longer than every sitting or with too few seats is listed, not forced", () => {
  const v = EX.normaliseExamProject({ sessions: [{ date: "2026-12-07", start: "08:30", end: "10:30" }], venues: [{ name: "Room", capacity: 10 }] }).value;
  const r = EX.scheduleExams(v, [{ id: 1, code: "LONG", students: [1], duration: 180 }, { id: 2, code: "BIG", students: Array.from({ length: 20 }, (_, i) => i + 1), duration: 60 }]);
  assert.strictEqual(r.unplaced.length, 2);
  assert.ok(r.unplaced.some((u) => /longer/.test(u.reason)));
  assert.ok(r.unplaced.some((u) => /seats/.test(u.reason)));
  assert.strictEqual(EX.normaliseExamProject({ sessions: [{ date: "07/12/2026", start: "08:30", end: "10:30" }] }).ok, false);
});

/* ---------------- module wiring ---------------- */
test("timetable module: licensed module with its pages, page key in both lists, gate on the mount, schema ensured", () => {
  assert.ok(R.MODULE_DEFS.timetable && R.MODULE_DEFS.timetable.defaultOn);
  assert.ok(PAGE_KEYS.includes("Timetable"));
  assert.ok(read("../frontend/src/permissions.js").includes('key: "Timetable"'));
  assert.ok(/app\.use\("\/api\/timetable", protect, moduleGate\("timetable"\)/.test(read("server.js")));
  assert.ok(/ensureTimetableSchema\(pool\)/.test(read("utils/ensureSchema.js")));
  assert.ok(read("../frontend/src/hooks/useModules.js").includes('"timetable"'));
  const routes = tt.stack.filter((l) => l.route).map((l) => `${Object.keys(l.route.methods)[0]} ${l.route.path}`);
  for (const r of ["get /project", "post /generate", "put /versions/:id/move", "get /bulletin", "post /student/register", "post /exams/generate", "get /student/me", "get /teacher/me"]) assert.ok(routes.includes(r), r);
  // every office route carries the page check
  const src = read("routes/timetable.js");
  const officeRoutes = src.match(/router\.(get|put|post|delete)\("\/(project|assignments|check|generate|versions|bulletin|offerings|registrations|exams)[^"]*", [a-zA-Z]+/g);
  assert.ok(officeRoutes.length >= 20);
  officeRoutes.forEach((r) => assert.ok(/, office$/.test(r), r));
});

test("default week is valid and the public copy hides teacher constraints", () => {
  const d = tt.defaultProject();
  assert.ok(T.normaliseProject(d).ok);
  const p = T.normaliseProject(school({ classes: 1 })).value;
  p.teachers[0].unavailable = ["0-0"];
  const pub = tt.publicProject(p);
  assert.strictEqual(pub.teachers[0].unavailable, undefined);
  assert.strictEqual(pub.teachers[0].maxPerDay, undefined);
});

/* ---------------- spread through the day, reshuffle variety, setup fields ---------------- */
test("lessons spread through the day: a class with free periods still has lessons in the afternoon; a lesson changes time across its days", () => {
  const raw = school({ classes: 6 });
  raw.lessons.forEach((l) => { if (l.perWeek >= 4) l.perWeek -= 1; }); // 8 free periods a week per class
  const p = T.normaliseProject(raw).value;
  assert.strictEqual(p.options.daySpreadWeight, 4, "on by default");
  const r = T.generate(p, { seed: 5 });
  assert.deepStrictEqual(verify(p, r).errs, []);
  assert.strictEqual(r.unplaced.length, 0);
  const { S } = T.slotMap(p.periods);
  let after = 0, all = 0;
  const cards = new Map(T.buildCards(p).map((c) => [c.id, c]));
  for (const pl of r.placements) for (let k = 0; k < cards.get(pl.cardId).len; k++) { all++; if (pl.slot + k >= S - 3) after++; }
  assert.ok(after / all > 0.25, `afternoon share ${after}/${all}`);
  // the same lesson rarely starts at the same period on two days
  const by = new Map();
  r.placements.forEach((pl) => { if (!by.has(pl.lessonId)) by.set(pl.lessonId, []); by.get(pl.lessonId).push(pl); });
  let pairs = 0, same = 0;
  for (const list of by.values()) for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) { if (list[i].day !== list[j].day) { pairs++; if (list[i].slot === list[j].slot) same++; } }
  assert.ok(same / pairs < 0.15, `same time ${same}/${pairs}`);
  // switched off: the old behaviour (free periods drift to the end of the day) is still available
  const off = T.normaliseProject({ ...raw, options: { daySpreadWeight: 0 } }).value;
  assert.strictEqual(off.options.daySpreadWeight, 0);
  assert.deepStrictEqual(verify(off, T.generate(off, { seed: 5 })).errs, []);
});

test("reshuffle variety: with `avoid`, almost every card gets a different period and nothing clashes", () => {
  const p = T.normaliseProject(school({ classes: 6 })).value;
  const a = T.generate(p, { seed: 3 });
  const b = T.generate(p, { seed: 4, avoid: a.placements });
  assert.deepStrictEqual(verify(p, b).errs, []);
  assert.strictEqual(b.placements.length, a.placements.length);
  const was = new Map(a.placements.map((x) => [x.cardId, `${x.day}-${x.slot}`]));
  const moved = b.placements.filter((x) => was.get(x.cardId) !== `${x.day}-${x.slot}`).length;
  assert.ok(moved / b.placements.length > 0.9, `moved ${moved}/${b.placements.length}`);
  assert.ok(read("routes/timetable.js").includes("avoid: cur.placements"), "the reshuffle route avoids the previous arrangement");
});

test("setup fields: games periods, teacher codes, lesson rows and combined lessons are kept; a combined lesson is not reported as joint", () => {
  const raw = school({ classes: 2 });
  raw.periods.push({ label: "Games", start: "16:00", end: "17:00", kind: "games" });
  raw.periods.splice(10, 0, { label: "Games", start: "14:40", end: "15:00", kind: "games" }); // between lessons 7 and 8
  raw.teachers[0].code = "T 01";
  raw.lessons[0] = { ...raw.lessons[0], row: "W1", rowTeachers: [raw.teachers[0].id, "ghost"] };
  raw.lessons.push({ id: "PE", subjectId: "eng", classIds: ["C0", "C1"], teacherIds: ["eng0"], perWeek: 1, combined: true });
  const n = T.normaliseProject(raw);
  assert.ok(n.ok, n.message);
  const p = n.value;
  assert.ok(p.periods.some((x) => x.kind === "games"));
  assert.strictEqual(T.slotMap(p.periods).between[6], "lunch", "a double never runs across games");
  assert.strictEqual(p.teachers[0].code, "T 01");
  assert.strictEqual(p.lessons[0].row, "W1");
  assert.deepStrictEqual(p.lessons[0].rowTeachers, [raw.teachers[0].id], "unknown teachers dropped from a row");
  assert.strictEqual(p.lessons.find((l) => l.id === "PE").combined, true);
  assert.ok(!T.checkInput(p).some((x) => x.code === "joint"), "combined on purpose: no joint warning");
  const pub = tt.publicProject(p);
  assert.strictEqual(pub.teachers[0].code, "T 01", "codes reach teachers' and students' timetables");
});

void makeReq;
