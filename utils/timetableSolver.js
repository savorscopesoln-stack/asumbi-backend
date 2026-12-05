/* =========================================================================
   CLASS TIMETABLE GENERATOR  (fixed-course schools)
   Pure: no database. Follows the model of aSc Timetables:

   1. The school describes its week: days, the day's periods with bell times,
      and which periods are breaks or lunch (kind "break" / "lunch").
   2. It lists rooms, classes, teachers (with periods they cannot teach and
      optional limits) and subjects (difficult = prefer early periods).
   3. It lists LESSONS, the "contracts": subject + class(es) + teacher(s) +
      optional room + periods per week, with the number of double lessons
      (or an aSc lesson pattern such as "2111" = one double + three singles).
   4. Every lesson is cut into CARDS (a single = 1 period, a double = 2
      consecutive periods). The generator places the cards in the grid.

   Hard rules (never broken):
     - a teacher, class or room is never in two places at once;
     - nothing is placed in a period the teacher or class is unavailable;
     - a double never runs across lunch, nor across a break unless the
       subject allows it;
     - a card of the same lesson at most `maxPerDay` times a day (default 1,
       a double counts once), and a teacher's own `maxPerDay` periods.
   Soft rules (scored, lower is better):
     - lessons of one subject spread over the week (not on neighbouring days);
     - difficult subjects early in the day;
     - few gaps in a class's day (free lessons at the end of the day);
     - few gaps in a teacher's day (above their allowance);
     - lessons spread through the day: each class's and teacher's lessons
       use every period of the day evenly across the week (not all in the
       morning), and a lesson is at a different time on each of its days.
   A reshuffle also avoids the periods each card had before, so the new
   timetable really is different.

   Method: most constrained cards first, each to its best legal position;
   when a card has no legal position, the cards blocking its cheapest
   position are taken out and queued again (iterative repair, with a
   memory so the same cards are not swapped back and forth). If cards are
   still left over, the rules are relaxed one step at a time (as aSc offers):
   1) the same lesson twice a day, 2) teachers' daily maximum ignored,
   3) doubles across short breaks. A final pass moves single cards to
   cheaper free positions. Locked cards stay where they are.

   Groups and blocks (as in aSc):
     - a lesson may be for one GROUP of its class(es) ("Group A", "Boys",
       "CRE"). Groups of a class share a period ONLY inside a "run together"
       block: a class may be split in different ways for different subjects
       (A/B for practicals, History/Geography for options) and those groups
       share students, so outside a block every lesson takes the whole class.
     - lessons with the same "run together" name (TOGETHER) are one block:
       their cards are always placed at the same periods (options, CRE/IRE,
       a class split between two teachers). Every lesson of a block needs the
       same periods and doubles, and a teacher or room is used once in it.
     - combined classes = one lesson with several classes.
     Internally the solver places UNITS: a lone card, or the k-th card of
     every lesson in a block. Placements stay one per card.
   Teachers may list the classes / subjects they teach (classIds,
   subjectIds); the setup screen uses it to offer only those teachers.

   Positions are (day, slot): slot = index among the LESSON periods of the
   day (breaks and lunch are not slots). periodIndexOf() maps back.
========================================================================= */

const LIMITS = { days: 7, periods: 16, rooms: 300, classes: 300, teachers: 600, subjects: 400, lessons: 3000, perWeek: 40 };
const KINDS = new Set(["lesson", "break", "lunch", "games"]); // games: like lunch, nothing is taught and no double runs across it
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

const str = (v, max = 120) => String(v == null ? "" : v).trim().slice(0, max);
const idOf = (v) => str(v, 60);
const int = (v, dflt = null) => { const n = Number.parseInt(v, 10); return Number.isInteger(n) ? n : dflt; };

/* "2111" -> [2,1,1,1]; perWeek + doubles -> the same. -> lengths[] | null */
function cardLengths(lesson) {
  const pattern = str(lesson.pattern, 40).replace(/\s+/g, "");
  if (pattern) {
    if (!/^[1-4]+$/.test(pattern)) return null;
    return pattern.split("").map(Number).sort((a, b) => b - a);
  }
  const perWeek = int(lesson.perWeek, 0);
  const doubles = int(lesson.doubles, 0);
  if (perWeek < 1 || doubles < 0 || doubles * 2 > perWeek) return null;
  return [...Array(doubles).fill(2), ...Array(perWeek - doubles * 2).fill(1)];
}

/* Pure: check and clean a project. -> { ok, value } | { ok:false, message } */
function normaliseProject(raw) {
  const p = raw && typeof raw === "object" ? raw : {};
  const days = (Array.isArray(p.days) ? p.days : DAY_NAMES.slice(0, 5)).map((d) => str(d, 20)).filter(Boolean);
  if (!days.length || days.length > LIMITS.days) return { ok: false, message: `Choose 1 to ${LIMITS.days} school days.` };

  const periods = (Array.isArray(p.periods) ? p.periods : []).map((x, i) => ({
    label: str(x && x.label, 20) || String(i + 1),
    start: str(x && x.start, 5),
    end: str(x && x.end, 5),
    kind: KINDS.has(x && x.kind) ? x.kind : "lesson",
  }));
  if (!periods.length || periods.length > LIMITS.periods + 6) return { ok: false, message: "Set up the periods of the day." };
  const lessonCount = periods.filter((x) => x.kind === "lesson").length;
  if (lessonCount < 1 || lessonCount > LIMITS.periods) return { ok: false, message: `A day needs 1 to ${LIMITS.periods} lesson periods.` };
  for (const x of periods) {
    if ((x.start && !TIME_RE.test(x.start)) || (x.end && !TIME_RE.test(x.end))) return { ok: false, message: `Period "${x.label}": times must look like 08:00.` };
    if (x.start && x.end && x.end <= x.start) return { ok: false, message: `Period "${x.label}" must end after it starts.` };
  }

  const uniq = (list, what, max, map) => {
    if (!Array.isArray(list)) return { ok: true, value: [] };
    if (list.length > max) return { ok: false, message: `Too many ${what} (at most ${max}).` };
    const seen = new Set();
    const out = [];
    for (const item of list) {
      const id = idOf(item && item.id);
      if (!id) return { ok: false, message: `Every one of the ${what} needs an id.` };
      if (seen.has(id)) return { ok: false, message: `Duplicate entry in ${what}: ${id}.` };
      seen.add(id);
      out.push(map(item, id));
    }
    return { ok: true, value: out };
  };
  const cleanUnavailable = (list) => (Array.isArray(list) ? list : [])
    .map((k) => str(k, 10)).filter((k) => /^\d+-\d+$/.test(k))
    .filter((k) => { const [d, s] = k.split("-").map(Number); return d < days.length && s < lessonCount; });

  const rooms = uniq(p.rooms, "rooms", LIMITS.rooms, (r, id) => ({ id, name: str(r.name, 80) || id, capacity: int(r.capacity, null) }));
  if (!rooms.ok) return rooms;
  const classes = uniq(p.classes, "classes", LIMITS.classes, (c, id) => ({ id, name: str(c.name, 80) || id, unavailable: cleanUnavailable(c.unavailable) }));
  if (!classes.ok) return classes;
  const teachers = uniq(p.teachers, "teachers", LIMITS.teachers, (t, id) => ({
    id, name: str(t.name, 120) || id, code: str(t.code, 12), unavailable: cleanUnavailable(t.unavailable),
    maxPerDay: int(t.maxPerDay, null) && int(t.maxPerDay) > 0 ? int(t.maxPerDay) : null,
    maxGapsPerDay: int(t.maxGapsPerDay, null) != null && int(t.maxGapsPerDay) >= 0 ? int(t.maxGapsPerDay) : null,
    classIds: [...new Set((Array.isArray(t.classIds) ? t.classIds : []).map(idOf).filter(Boolean))],
    subjectIds: [...new Set((Array.isArray(t.subjectIds) ? t.subjectIds : []).map(idOf).filter(Boolean))],
  }));
  if (!teachers.ok) return teachers;
  const subjects = uniq(p.subjects, "subjects", LIMITS.subjects, (s, id) => ({
    id, name: str(s.name, 120) || id, short: str(s.short, 8),
    difficult: s.difficult === true, doubleOverBreak: s.doubleOverBreak === true,
    maxPerDay: int(s.maxPerDay, null) && int(s.maxPerDay) > 0 ? Math.min(int(s.maxPerDay), lessonCount) : null,
  }));
  if (!subjects.ok) return subjects;

  const has = (list) => new Set(list.map((x) => x.id));
  const roomIds = has(rooms.value), classIds = has(classes.value), teacherIds = has(teachers.value), subjectIds = has(subjects.value);
  teachers.value.forEach((t) => { t.classIds = t.classIds.filter((c) => classIds.has(c)); t.subjectIds = t.subjectIds.filter((x) => subjectIds.has(x)); });
  const lessons = uniq(p.lessons, "lessons", LIMITS.lessons, (l, id) => ({
    id,
    subjectId: idOf(l.subjectId),
    classIds: [...new Set((Array.isArray(l.classIds) ? l.classIds : []).map(idOf).filter(Boolean))],
    teacherIds: [...new Set((Array.isArray(l.teacherIds) ? l.teacherIds : []).map(idOf).filter(Boolean))],
    roomId: idOf(l.roomId) || null,
    perWeek: int(l.perWeek, 0),
    doubles: int(l.doubles, 0),
    pattern: str(l.pattern, 40).replace(/\s+/g, ""),
    group: str(l.group, 40),
    together: str(l.together, 40),
    row: str(l.row, 40), // groups lessons that are edited as one row on the Lessons tab (one subject for several classes)
    rowTeachers: [...new Set((Array.isArray(l.rowTeachers) ? l.rowTeachers : []).map(idOf).filter(Boolean))], // that row's teachers
    combined: l.combined === true, // several classes taught together ON PURPOSE (not reported as a possible mistake)
  }));
  if (!lessons.ok) return lessons;
  for (const l of lessons.value) {
    const name = `Lesson ${l.id}`;
    if (!subjectIds.has(l.subjectId)) return { ok: false, message: `${name}: choose a subject.` };
    if (!l.classIds.length || l.classIds.some((c) => !classIds.has(c))) return { ok: false, message: `${name}: choose at least one class.` };
    if (l.teacherIds.some((t) => !teacherIds.has(t))) return { ok: false, message: `${name}: unknown teacher.` };
    l.rowTeachers = l.rowTeachers.filter((t) => teacherIds.has(t));
    if (l.roomId && !roomIds.has(l.roomId)) return { ok: false, message: `${name}: unknown room.` };
    const lens = cardLengths(l);
    if (!lens) return { ok: false, message: `${name}: periods per week and doubles do not fit (or the pattern is not like 2111).` };
    const total = lens.reduce((a, b) => a + b, 0);
    if (total > LIMITS.perWeek) return { ok: false, message: `${name}: at most ${LIMITS.perWeek} periods a week.` };
    if (Math.max(...lens) > lessonCount) return { ok: false, message: `${name}: a block is longer than the school day.` };
    l.perWeek = total;
    l.doubles = lens.filter((n) => n === 2).length;
  }
  const blockProblem = checkBlocks(lessons.value, { subjects: subjects.value, classes: classes.value, teachers: teachers.value, rooms: rooms.value });
  if (blockProblem) return { ok: false, message: blockProblem };

  const o = p.options && typeof p.options === "object" ? p.options : {};
  const options = {
    classGapWeight: Math.min(20, Math.max(0, int(o.classGapWeight, 6))),
    teacherGapWeight: Math.min(20, Math.max(0, int(o.teacherGapWeight, 3))),
    spreadWeight: Math.min(20, Math.max(0, int(o.spreadWeight, 3))),
    difficultWeight: Math.min(20, Math.max(0, int(o.difficultWeight, 2))),
    daySpreadWeight: Math.min(20, Math.max(0, int(o.daySpreadWeight, 4))),
    allowRelax: o.allowRelax !== false,
  };
  // departments: named groups of subjects (Sciences = Biology + Chemistry + Physics) for department timetables
  const departments = uniq(p.departments, "departments", 100, (d, id) => ({
    id, name: str(d.name, 80) || id,
    subjectIds: [...new Set((Array.isArray(d.subjectIds) ? d.subjectIds : []).map(idOf))].filter((x) => subjectIds.has(x)),
  }));
  if (!departments.ok) return departments;
  return { ok: true, value: { days, periods, rooms: rooms.value, classes: classes.value, teachers: teachers.value, subjects: subjects.value, lessons: lessons.value, departments: departments.value, options } };
}

/* Lessons of each "run together" block: Map(name -> lessons[]), only names used by 2+ lessons. */
function blocksOf(lessons) {
  const m = new Map();
  for (const l of lessons) if (l.together) { if (!m.has(l.together)) m.set(l.together, []); m.get(l.together).push(l); }
  for (const [k, list] of m) if (list.length < 2) m.delete(k);
  return m;
}

/* A block must be placeable as one: same blocks of periods, a teacher / room once, no class asked twice. -> message | null */
function checkBlocks(lessons, { subjects = [], classes = [], teachers = [], rooms = [] } = {}) {
  const nm = (list, id) => (list.find((x) => x.id === id) || {}).name || id;
  const what = (l) => `${nm(subjects, l.subjectId)}${l.group ? ` (${l.group})` : ""}`;
  for (const [name, list] of blocksOf(lessons)) {
    const first = cardLengths(list[0]).join("");
    for (const l of list.slice(1)) {
      if (cardLengths(l).join("") !== first) return `Run together "${name}": every lesson needs the same periods and doubles (${what(list[0])} and ${what(l)} differ).`;
    }
    const seenT = new Map(), seenR = new Map(), whole = new Map(), groups = new Map();
    for (const l of list) {
      for (const t of l.teacherIds) { if (seenT.has(t)) return `Run together "${name}": ${nm(teachers, t)} teaches both ${what(seenT.get(t))} and ${what(l)} at the same time.`; seenT.set(t, l); }
      if (l.roomId) { if (seenR.has(l.roomId)) return `Run together "${name}": ${nm(rooms, l.roomId)} is used by both ${what(seenR.get(l.roomId))} and ${what(l)}.`; seenR.set(l.roomId, l); }
      for (const c of l.classIds) {
        const key = `${c}|${l.group}`;
        if (!l.group) {
          if (whole.has(c) || [...groups.keys()].some((k) => k.startsWith(`${c}|`))) return `Run together "${name}": ${nm(classes, c)} cannot be in two lessons at once. Give each lesson a group (for example Group A and Group B).`;
          whole.set(c, l);
        } else {
          if (whole.has(c)) return `Run together "${name}": ${nm(classes, c)} cannot be in two lessons at once. Give each lesson a group (for example Group A and Group B).`;
          if (groups.has(key)) return `Run together "${name}": ${nm(classes, c)} ${l.group} is in both ${what(groups.get(key))} and ${what(l)}.`;
          groups.set(key, l);
        }
      }
    }
  }
  return null;
}

/* Indexes of lesson periods, and for each consecutive pair what lies between ("" | "break" | "lunch"). */
function slotMap(periods) {
  const lessonIdx = [];
  periods.forEach((x, i) => { if (x.kind === "lesson") lessonIdx.push(i); });
  const between = [];
  for (let s = 0; s < lessonIdx.length - 1; s++) {
    const inside = periods.slice(lessonIdx[s] + 1, lessonIdx[s + 1]).map((x) => x.kind);
    between.push(inside.includes("lunch") || inside.includes("games") ? "lunch" : inside.includes("break") ? "break" : "");
  }
  return { lessonIdx, between, S: lessonIdx.length };
}
const periodIndexOf = (periods, slot) => slotMap(periods).lessonIdx[slot];

/* Cards from lessons; ids are stable ("<lessonId>-1", "-2", ...) so locks survive a re-run. */
function buildCards(project) {
  const cards = [];
  for (const l of project.lessons) {
    cardLengths(l).forEach((len, i) => {
      cards.push({ id: `${l.id}-${i + 1}`, lessonId: l.id, subjectId: l.subjectId, classIds: l.classIds, teacherIds: l.teacherIds, roomId: l.roomId, group: l.group || "", together: l.together || "", len, index: i });
    });
  }
  return cards;
}

/* Units the solver places: a lone card, or the i-th card of every lesson of a block. -> { units, unitOf: Map(cardId -> unit) } */
function buildUnits(project, cards = buildCards(project)) {
  const blocks = blocksOf(project.lessons);
  const blockOf = new Map();
  for (const [name, list] of blocks) list.forEach((l) => blockOf.set(l.id, name));
  const byKey = new Map();
  const units = [];
  for (const c of cards) {
    const b = blockOf.get(c.lessonId);
    const key = b ? `B:${b}:${c.index}` : `C:${c.id}`;
    let u = byKey.get(key);
    if (!u) { u = { id: c.id, key, block: b || "", lessonKey: b ? `B:${b}` : c.lessonId, len: c.len, members: [] }; byKey.set(key, u); units.push(u); }
    u.members.push(c);
  }
  const unitOf = new Map();
  for (const u of units) {
    u.teacherIds = [...new Set(u.members.flatMap((m) => m.teacherIds))];
    u.classIds = [...new Set(u.members.flatMap((m) => m.classIds))];
    u.roomIds = [...new Set(u.members.map((m) => m.roomId).filter(Boolean))];
    u.subjectIds = [...new Set(u.members.map((m) => m.subjectId))];
    u.lessonIds = [...new Set(u.members.map((m) => m.lessonId))];
    u.members.forEach((m) => unitOf.set(m.id, u));
  }
  return { units, unitOf };
}

/* Card ids that move / lock together with `cardId` (its block); [] when unknown. */
function unitCardIds(project, cardId) {
  const u = buildUnits(project).unitOf.get(cardId);
  return u ? u.members.map((m) => m.id) : [];
}

/* Small seeded random generator (mulberry32) so a run can be repeated exactly. */
function rng(seed) {
  let a = (Number(seed) >>> 0) || 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* The working state of one generation run. st.cards holds UNITS (see buildUnits). */
function makeState(project, relax) {
  const { S, between } = slotMap(project.periods);
  const D = project.days.length;
  const subj = new Map(project.subjects.map((s) => [s.id, s]));
  const teach = new Map(project.teachers.map((t) => [t.id, t]));
  const cls = new Map(project.classes.map((c) => [c.id, c]));
  const unavailable = new Set();
  project.teachers.forEach((t) => t.unavailable.forEach((k) => unavailable.add(`t:${t.id}:${k}`)));
  project.classes.forEach((c) => c.unavailable.forEach((k) => unavailable.add(`c:${c.id}:${k}`)));
  return {
    project, relax, S, D, between, subj, teach, cls, unavailable,
    occ: new Map(), // "t:<id>:d-s" | "c:<class>:d-s" | "r:<id>:d-s" -> unitId (the groups of a block share their unit's key)
    pos: new Map(), // unitId -> { day, slot, locked }
    cards: new Map(), // unitId -> unit
    lessonDay: new Map(), // "<lessonKey>:<day>" -> count of units that day
    col: new Map(), // "c:<class>:<slot>" | "t:<teacher>:<slot>" -> periods taught at that slot over the week
    lessonSlot: new Map(), // "<lessonKey>:<slot>" -> units of that lesson starting at that slot (any day)
    avoid: null, // reshuffle: Map(cardId -> { day, slot }) of the previous arrangement
  };
}

/* Keys a unit occupies (and that must be free for it). */
const keysFor = (unit, day, slot) => {
  const out = [];
  for (let k = 0; k < unit.len; k++) {
    const ds = `${day}-${slot + k}`;
    unit.teacherIds.forEach((t) => out.push(`t:${t}:${ds}`));
    unit.classIds.forEach((c) => out.push(`c:${c}:${ds}`));
    unit.roomIds.forEach((r) => out.push(`r:${r}:${ds}`));
  }
  return out;
};

const unitMaxPerDay = (st, unit) => Math.min(...unit.subjectIds.map((id) => (st.subj.get(id) || {}).maxPerDay || 1));

/* Static legality (ignores other units except per-day counts). -> reason string | null */
function staticReason(st, unit, day, slot) {
  if (slot < 0 || slot + unit.len > st.S || day < 0 || day >= st.D) return "does not fit in the day";
  const overBreak = unit.subjectIds.every((id) => (st.subj.get(id) || {}).doubleOverBreak);
  for (let k = 0; k < unit.len - 1; k++) {
    const b = st.between[slot + k];
    if (b === "lunch") return "a block cannot run across lunch";
    if (b === "break" && !overBreak && st.relax < 3) return "a block cannot run across a break";
  }
  for (let k = 0; k < unit.len; k++) {
    const ds = `${day}-${slot + k}`;
    for (const t of unit.teacherIds) if (st.unavailable.has(`t:${t}:${ds}`)) return "teacher unavailable";
    for (const c of unit.classIds) if (st.unavailable.has(`c:${c}:${ds}`)) return "class unavailable";
  }
  const maxPerDay = unitMaxPerDay(st, unit) + (st.relax >= 1 ? 1 : 0);
  const today = st.lessonDay.get(`${unit.lessonKey}:${day}`) || 0;
  if (today >= maxPerDay) return "this lesson is already on that day";
  if (st.relax >= 1 && today >= 1) {
    // relaxed: a second card that day must not touch the first one
    for (const [id, p] of st.pos) {
      const other = st.cards.get(id);
      if (other.lessonKey === unit.lessonKey && p.day === day && !(slot + unit.len < p.slot || p.slot + other.len < slot)) return "this lesson is already next to that period";
    }
  }
  if (st.relax < 2) {
    for (const t of unit.teacherIds) {
      const max = (st.teach.get(t) || {}).maxPerDay;
      if (max && dayLoad(st, "t", t, day) + unit.len > max) return "teacher's daily maximum";
    }
  }
  return null;
}

const busy = (st, kind, id, ds) => st.occ.has(`${kind}:${id}:${ds}`);
function dayLoad(st, kind, id, day) {
  let n = 0;
  for (let s = 0; s < st.S; s++) if (busy(st, kind, id, `${day}-${s}`)) n++;
  return n;
}
function dayGaps(st, kind, id, day, extra) {
  let first = -1, last = -1, n = 0;
  for (let s = 0; s < st.S; s++) {
    const on = busy(st, kind, id, `${day}-${s}`) || (extra && extra.has(s));
    if (on) { if (first < 0) first = s; last = s; n++; }
  }
  return first < 0 ? 0 : last - first + 1 - n;
}

/* Soft cost of putting `unit` at (day, slot) given the current state. */
function softCost(st, unit, day, slot) {
  const o = st.project.options;
  let cost = 0;
  if (unit.subjectIds.some((id) => (st.subj.get(id) || {}).difficult)) cost += o.difficultWeight * slot;
  // spread: penalise a card of the same lesson on the neighbouring days
  for (const d of [day - 1, day + 1]) if ((st.lessonDay.get(`${unit.lessonKey}:${d}`) || 0) > 0) cost += o.spreadWeight;
  const extra = new Set(Array.from({ length: unit.len }, (_, k) => slot + k));
  for (const c of unit.classIds) cost += o.classGapWeight * (dayGaps(st, "c", c, day, extra) - dayGaps(st, "c", c, day));
  for (const t of unit.teacherIds) {
    const allowed = (st.teach.get(t) || {}).maxGapsPerDay;
    const after = dayGaps(st, "t", t, day, extra);
    const before = dayGaps(st, "t", t, day);
    const over = (n) => Math.max(0, n - (allowed == null ? 1 : allowed));
    cost += o.teacherGapWeight * (after - before) * 0.5 + o.teacherGapWeight * 2 * (over(after) - over(before));
  }
  const w = o.daySpreadWeight;
  if (w > 0) {
    // spread through the day: prefer periods this class / teacher has used least so far this week
    for (let k = 0; k < unit.len; k++) {
      for (const c of unit.classIds) cost += w * 0.25 * (st.col.get(`c:${c}:${slot + k}`) || 0);
      for (const t of unit.teacherIds) cost += w * 0.15 * (st.col.get(`t:${t}:${slot + k}`) || 0);
    }
    // the same lesson at a different time on each of its days
    const at = (s) => st.lessonSlot.get(`${unit.lessonKey}:${s}`) || 0;
    cost += w * 0.8 * at(slot) + w * 0.25 * (at(slot - 1) + at(slot + 1));
  } else {
    cost += slot * 0.15; // no spreading asked for: free periods drift to the end of the day
  }
  if (st.avoid) {
    // reshuffle: stay away from where each card was before
    for (const m of unit.members) {
      const a = st.avoid.get(m.id);
      if (!a) continue;
      if (a.day === day && a.slot === slot) cost += 6;
      else if (a.slot === slot) cost += 1.5;
    }
  }
  return cost;
}

const bump = (m, k, by) => m.set(k, Math.max(0, (m.get(k) || 0) + by));
function track(st, unit, day, slot, by) {
  bump(st.lessonDay, `${unit.lessonKey}:${day}`, by);
  bump(st.lessonSlot, `${unit.lessonKey}:${slot}`, by);
  for (let k = 0; k < unit.len; k++) {
    unit.classIds.forEach((c) => bump(st.col, `c:${c}:${slot + k}`, by));
    unit.teacherIds.forEach((t) => bump(st.col, `t:${t}:${slot + k}`, by));
  }
}
function place(st, unit, day, slot, locked = false) {
  for (const k of keysFor(unit, day, slot)) st.occ.set(k, unit.id);
  st.pos.set(unit.id, { day, slot, locked });
  track(st, unit, day, slot, 1);
}
function unplace(st, unit) {
  const p = st.pos.get(unit.id);
  if (!p) return;
  for (const k of keysFor(unit, p.day, p.slot)) if (st.occ.get(k) === unit.id) st.occ.delete(k);
  st.pos.delete(unit.id);
  track(st, unit, p.day, p.slot, -1);
}
const blockers = (st, unit, day, slot) => {
  const set = new Set();
  for (const k of keysFor(unit, day, slot)) { const id = st.occ.get(k); if (id && id !== unit.id) set.add(id); }
  return set;
};

/* How hard a unit is to place: fewer legal positions first, then longer and more shared. */
function difficulty(st, unit) {
  let legal = 0;
  for (let d = 0; d < st.D; d++) for (let s = 0; s < st.S; s++) if (!staticReason(st, unit, d, s)) legal++;
  const teacherLoad = unit.teacherIds.reduce((a, t) => a + (st.loads.get(`t:${t}`) || 0), 0);
  return legal * 10 - unit.len * 25 - (unit.teacherIds.length + unit.classIds.length) * 15 - teacherLoad;
}

function runOnce(project, units, unitOf, locks, relax, seed, avoid) {
  const st = makeState(project, relax);
  st.avoid = avoid || null;
  const rand = rng(seed);
  st.loads = new Map();
  units.forEach((u) => {
    st.cards.set(u.id, u);
    u.teacherIds.forEach((t) => st.loads.set(`t:${t}`, (st.loads.get(`t:${t}`) || 0) + u.len));
    u.classIds.forEach((x) => st.loads.set(`c:${x}`, (st.loads.get(`c:${x}`) || 0) + u.len));
  });
  const lockProblems = [];
  const lockedDone = new Set();
  for (const lk of locks) {
    const unit = unitOf.get(lk.cardId);
    if (!unit || lockedDone.has(unit.id)) continue;
    lockedDone.add(unit.id);
    const why = staticReason(st, unit, lk.day, lk.slot);
    const clash = blockers(st, unit, lk.day, lk.slot);
    if (why || clash.size) { lockProblems.push({ cardId: lk.cardId, reason: why || "clashes with another locked card" }); continue; }
    place(st, unit, lk.day, lk.slot, true);
  }
  const lockedIds = new Set([...st.pos.keys()]);
  let queue = units.filter((u) => !lockedIds.has(u.id))
    .map((u) => ({ u, k: difficulty(st, u) + rand() }))
    .sort((a, b) => a.k - b.k).map((x) => x.u);

  const ejected = new Map();
  const maxSteps = Math.max(2000, units.length * 60);
  let steps = 0;
  const unplaced = new Map();
  while (queue.length && steps < maxSteps) {
    steps++;
    const unit = queue.shift();
    let best = null;
    let bestRepair = null;
    for (let d = 0; d < st.D; d++) {
      for (let s = 0; s < st.S; s++) {
        if (staticReason(st, unit, d, s)) continue;
        const b = blockers(st, unit, d, s);
        const cost = softCost(st, unit, d, s) + rand() * 0.5;
        if (!b.size) { if (!best || cost < best.cost) best = { d, s, cost }; continue; }
        if (best) continue; // a free position exists: no need to look at repairs
        if ([...b].some((id) => st.pos.get(id).locked)) continue;
        let pain = 0;
        for (const id of b) pain += 10 * st.cards.get(id).len * st.cards.get(id).members.length + 15 * (ejected.get(id) || 0);
        const r = pain + cost + rand() * 5;
        if (!bestRepair || r < bestRepair.r) bestRepair = { d, s, b, r };
      }
    }
    if (best) { place(st, unit, best.d, best.s); unplaced.delete(unit.id); continue; }
    if (!bestRepair) { unplaced.set(unit.id, explain(st, unit)); continue; }
    for (const id of bestRepair.b) {
      const other = st.cards.get(id);
      unplace(st, other);
      ejected.set(id, (ejected.get(id) || 0) + 1);
      queue.push(other);
    }
    place(st, unit, bestRepair.d, bestRepair.s);
    unplaced.delete(unit.id);
  }
  for (const u of queue) if (!st.pos.has(u.id)) unplaced.set(u.id, explain(st, u));

  improve(st, rand, Math.min(4000, units.length * 8));
  return { st, unplaced, lockProblems };
}

/* Why a unit cannot go anywhere (for the unplaced list). */
function explain(st, unit) {
  const reasons = new Map();
  for (let d = 0; d < st.D; d++) for (let s = 0; s < st.S; s++) {
    const r = staticReason(st, unit, d, s) || (blockers(st, unit, d, s).size ? "teacher, class or room already busy" : null);
    if (r) reasons.set(r, (reasons.get(r) || 0) + 1);
  }
  const top = [...reasons.entries()].sort((a, b) => b[1] - a[1])[0];
  return top ? top[0] : "no free position";
}

/* Local search: move a unit to a free position with a lower total cost. */
function improve(st, rand, rounds) {
  const movable = [...st.pos.entries()].filter(([, p]) => !p.locked).map(([id]) => st.cards.get(id));
  if (!movable.length) return;
  for (let i = 0; i < rounds; i++) {
    const unit = movable[Math.floor(rand() * movable.length)];
    const p = st.pos.get(unit.id);
    if (!p) continue;
    unplace(st, unit);
    const here = softCost(st, unit, p.day, p.slot);
    let best = { d: p.day, s: p.slot, cost: here };
    for (let tries = 0; tries < 12; tries++) {
      const d = Math.floor(rand() * st.D), s = Math.floor(rand() * st.S);
      if (staticReason(st, unit, d, s) || blockers(st, unit, d, s).size) continue;
      const cost = softCost(st, unit, d, s);
      if (cost < best.cost - 0.01) best = { d, s, cost };
    }
    place(st, unit, best.d, best.s);
  }
}

function totalCost(st) {
  let gapsC = 0, gapsT = 0, cost = 0;
  for (let d = 0; d < st.D; d++) {
    st.project.classes.forEach((c) => { gapsC += dayGaps(st, "c", c.id, d); });
    st.project.teachers.forEach((t) => { gapsT += dayGaps(st, "t", t.id, d); });
  }
  const o = st.project.options;
  cost += gapsC * o.classGapWeight + gapsT * o.teacherGapWeight;
  for (const [id, p] of st.pos) {
    const unit = st.cards.get(id);
    if (unit.subjectIds.some((x) => (st.subj.get(x) || {}).difficult)) cost += o.difficultWeight * p.slot;
  }
  const w = o.daySpreadWeight;
  if (w > 0) {
    const pairs = (n) => (n * (n - 1)) / 2;
    for (const [k, n] of st.col) cost += w * (k[0] === "c" ? 0.25 : 0.15) * pairs(n);
    for (const n of st.lessonSlot.values()) cost += w * 0.8 * pairs(n);
  }
  return { cost: Math.round(cost * 10) / 10, classGaps: gapsC, teacherGaps: gapsT };
}

/* Periods a week a class needs: every unit it is in, once (the groups of a block share their periods). */
function classNeeds(project, units = buildUnits(project).units) {
  const out = new Map(project.classes.map((c) => [c.id, 0]));
  for (const u of units) for (const c of u.classIds) out.set(c, (out.get(c) || 0) + u.len);
  return out;
}

/* Pure: check the input before generating (like aSc "Check input data"). -> problems[] */
function checkInput(project) {
  const { S } = slotMap(project.periods);
  const D = project.days.length;
  const problems = [];
  const { units } = buildUnits(project);
  const load = new Map();
  for (const u of units) {
    u.teacherIds.forEach((t) => load.set(`t:${t}`, (load.get(`t:${t}`) || 0) + u.len));
    u.roomIds.forEach((r) => load.set(`r:${r}`, (load.get(`r:${r}`) || 0) + u.len));
  }
  const warned = new Set();
  for (const l of project.lessons) {
    const key = blocksOf(project.lessons).has(l.together) ? `B:${l.together}` : l.id;
    if (warned.has(key)) continue;
    warned.add(key);
    const lens = cardLengths(l);
    const subj = project.subjects.find((s) => s.id === l.subjectId) || {};
    const perDay = subj.maxPerDay || 1;
    if (lens.length > D * perDay) problems.push({ level: "warning", message: `${subj.name || l.subjectId} (${l.id}): ${lens.length} blocks a week but at most ${perDay} a day over ${D} days; the rule will need relaxing.` });
  }
  const need = classNeeds(project, units);
  const name = (list, id) => (list.find((x) => x.id === id) || {}).name || id;
  for (const c of project.classes) {
    const avail = D * S - c.unavailable.length;
    const n = need.get(c.id) || 0;
    if (n > avail) problems.push({ level: "error", message: `${c.name}: ${n} periods a week but only ${avail} available.` });
  }
  for (const t of project.teachers) {
    const avail = D * Math.min(S, t.maxPerDay || S) - t.unavailable.length;
    const n = load.get(`t:${t.id}`) || 0;
    if (n > avail) problems.push({ level: "error", message: `${t.name}: ${n} periods a week but only about ${Math.max(0, avail)} available.` });
  }
  for (const r of project.rooms) {
    const n = load.get(`r:${r.id}`) || 0;
    if (n > D * S) problems.push({ level: "error", message: `${name(project.rooms, r.id)}: ${n} periods a week but the week has ${D * S}.` });
  }
  // joint lessons: several classes on ONE lesson are taught together, at the same time. Easy to do by mistake.
  for (const l of project.lessons) {
    if (l.classIds.length < 2 || l.group || l.together || l.combined) continue; // options across streams (a group / block) are meant to be joint
    problems.push({ level: "warning", code: "joint", lessonId: l.id, message: `${name(project.subjects, l.subjectId)} for ${l.classIds.map((c) => name(project.classes, c)).join(", ")} is ONE joint lesson: these classes are taught together, at the same time. If each class has its own lessons, use Separate on the Lessons tab.` });
  }
  // the same person entered twice is two teachers to the generator, so they can be put in two classes at once
  const byName = new Map();
  for (const t of project.teachers) { const k = t.name.trim().toLowerCase().replace(/\s+/g, " "); if (!byName.has(k)) byName.set(k, []); byName.get(k).push(t); }
  for (const list of byName.values()) {
    if (list.length < 2) continue;
    problems.push({ level: "warning", code: "duplicate-teacher", message: `${list[0].name} is listed ${list.length} times as different teachers. The generator treats them as different people and may put them in two classes at once. Keep one and move the lessons to it.` });
  }
  const noTeacher = project.lessons.filter((l) => !l.teacherIds.length);
  if (noTeacher.length) problems.push({ level: "warning", code: "no-teacher", message: `${noTeacher.length} lesson${noTeacher.length === 1 ? " has" : "s have"} no teacher, so nothing stops them clashing with a teacher's other lessons: ${noTeacher.slice(0, 6).map((l) => `${name(project.subjects, l.subjectId)} (${l.classIds.map((c) => name(project.classes, c)).join(", ")})`).join("; ")}${noTeacher.length > 6 ? " …" : ""}.` });
  return problems;
}

/* Pure: generate. locks = [{cardId, day, slot}] (e.g. the locked cards of the version being reworked).
   -> { placements, unplaced, lockProblems, relaxed, stats, problems } */
function generate(project, { locks = [], seed = 1, attempts = 3, avoid = null } = {}) {
  const avoidMap = Array.isArray(avoid) && avoid.length ? new Map(avoid.map((p) => [p.cardId, { day: p.day, slot: p.slot }])) : null;
  const cards = buildCards(project);
  const { units, unitOf } = buildUnits(project, cards);
  const problems = checkInput(project);
  const relaxSteps = project.options.allowRelax ? [0, 1, 2, 3] : [0];
  let best = null;
  for (const relax of relaxSteps) {
    for (let a = 0; a < attempts; a++) {
      const run = runOnce(project, units, unitOf, locks, relax, seed + a * 7919 + relax * 104729, avoidMap);
      const score = run.unplaced.size * 100000 + totalCost(run.st).cost;
      if (!best || score < best.score) best = { ...run, relax, score };
      if (!run.unplaced.size) break;
    }
    if (!best.unplaced.size) break;
  }
  const { st } = best;
  const RELAX_TEXT = ["", "the same lesson may appear twice a day (not back to back)", "teachers' daily maximum ignored", "blocks may run across short breaks"];
  const placements = [];
  for (const [unitId, p] of st.pos) {
    for (const c of st.cards.get(unitId).members) placements.push({ cardId: c.id, lessonId: c.lessonId, day: p.day, slot: p.slot, len: c.len, locked: !!p.locked });
  }
  placements.sort((a, b) => a.day - b.day || a.slot - b.slot || a.cardId.localeCompare(b.cardId));
  const unplaced = [];
  for (const [unitId, reason] of best.unplaced) for (const c of st.cards.get(unitId).members) unplaced.push({ cardId: c.id, lessonId: c.lessonId, len: c.len, reason });
  return {
    placements,
    unplaced,
    lockProblems: best.lockProblems,
    relaxed: RELAX_TEXT.slice(1, best.relax + 1),
    stats: { cards: cards.length, placed: placements.length, ...totalCost(st) },
    problems,
  };
}

/* Pure: rebuild a state from saved placements (to check a manual move). -> { st, unitOf } */
function stateFrom(project, placements) {
  const st = makeState(project, 0);
  const { units, unitOf } = buildUnits(project);
  units.forEach((u) => st.cards.set(u.id, u));
  for (const p of placements || []) {
    const unit = unitOf.get(p.cardId);
    if (unit && !st.pos.has(unit.id)) place(st, unit, p.day, p.slot, !!p.locked);
  }
  return { st, unitOf };
}

/* Pure: what stops `cardId` (with the rest of its block) going to (day, slot)? -> { ok, conflicts:[{cardId?, message}] }
   ignore = card ids treated as absent (the other card of a swap). */
function checkMove(project, placements, cardId, day, slot, ignore = []) {
  const { st, unitOf } = stateFrom(project, placements);
  const unit = unitOf.get(cardId);
  if (!unit) return { ok: false, conflicts: [{ message: "That card is not in this timetable any more." }] };
  unplace(st, unit);
  for (const id of ignore) { const u = unitOf.get(id); if (u) unplace(st, u); }
  const conflicts = [];
  const why = staticReason(st, unit, day, slot);
  if (why) conflicts.push({ message: why });
  for (const id of blockers(st, unit, day, slot)) conflicts.push({ cardId: id, message: "teacher, class or room already busy" });
  return { ok: conflicts.length === 0, conflicts };
}

/* Pure: apply a move (or a swap with the single unit in the way). A card of a block moves with its block.
   -> { ok, placements, movedCardIds, message? } */
function moveCard(project, placements, cardId, day, slot, { swap = false } = {}) {
  const list = (placements || []).map((p) => ({ ...p }));
  const { unitOf } = buildUnits(project);
  const unit = unitOf.get(cardId);
  if (!unit) return { ok: false, message: "That card is not in this timetable any more." };
  const memberIds = new Set(unit.members.map((m) => m.id));
  const mine = list.find((p) => p.cardId === cardId) || list.find((p) => memberIds.has(p.cardId));
  const direct = checkMove(project, list, cardId, day, slot);
  const putAt = (u, rest, d, s, locked) => { for (const m of u.members) rest.push({ cardId: m.id, lessonId: m.lessonId, day: d, slot: s, len: m.len, locked }); return rest; };
  if (direct.ok) return { ok: true, placements: putAt(unit, list.filter((p) => !memberIds.has(p.cardId)), day, slot, mine ? !!mine.locked : false), movedCardIds: [...memberIds] };
  const others = [...new Set(direct.conflicts.filter((c) => c.cardId).map((c) => c.cardId))];
  const staticProblem = direct.conflicts.find((c) => !c.cardId);
  if (!swap || staticProblem || others.length !== 1 || !mine) {
    return { ok: false, message: staticProblem ? staticProblem.message : "That period is taken.", conflicts: direct.conflicts };
  }
  const otherUnit = unitOf.get(others[0]);
  const otherIds = new Set(otherUnit.members.map((m) => m.id));
  const other = list.find((p) => otherIds.has(p.cardId));
  if (!other) return { ok: false, message: "That period is taken.", conflicts: direct.conflicts };
  if (list.some((p) => otherIds.has(p.cardId) && p.locked)) return { ok: false, message: "The card in that period is locked." };
  const a = checkMove(project, list, cardId, day, slot, [other.cardId]);
  const withMine = putAt(unit, list.filter((p) => !memberIds.has(p.cardId)), day, slot, !!mine.locked);
  const b = checkMove(project, withMine, other.cardId, mine.day, mine.slot);
  if (!a.ok || !b.ok) return { ok: false, message: "The two cards cannot swap places.", conflicts: [...a.conflicts, ...b.conflicts] };
  const done = putAt(otherUnit, withMine.filter((p) => !otherIds.has(p.cardId)), mine.day, mine.slot, false);
  return { ok: true, placements: done, swappedWith: other.cardId, movedCardIds: [...memberIds, ...otherIds] };
}

/* Pure: the grid for one class / teacher / room. -> rows[day][slot] = [{cardId, subjectId, ...}] */
function viewGrid(project, placements, kind, id) {
  const { S } = slotMap(project.periods);
  const cards = new Map(buildCards(project).map((c) => [c.id, c]));
  const grid = project.days.map(() => Array.from({ length: S }, () => []));
  for (const p of placements || []) {
    const c = cards.get(p.cardId);
    if (!c) continue;
    const hit = kind === "class" ? c.classIds.includes(id) : kind === "teacher" ? c.teacherIds.includes(id) : c.roomId === id;
    if (!hit) continue;
    for (let k = 0; k < c.len; k++) if (grid[p.day] && grid[p.day][p.slot + k]) grid[p.day][p.slot + k].push({ cardId: c.id, lessonId: c.lessonId, subjectId: c.subjectId, classIds: c.classIds, teacherIds: c.teacherIds, roomId: c.roomId, group: c.group, part: k, len: c.len });
  }
  return grid;
}

module.exports = {
  LIMITS, DAY_NAMES, normaliseProject, cardLengths, slotMap, periodIndexOf, buildCards, buildUnits, unitCardIds, classNeeds, checkBlocks, checkInput,
  generate, checkMove, moveCard, viewGrid, rng,
};
