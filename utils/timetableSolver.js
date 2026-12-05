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
     - few gaps in a teacher's day (above their allowance).

   Method: most constrained cards first, each to its best legal position;
   when a card has no legal position, the cards blocking its cheapest
   position are taken out and queued again (iterative repair, with a
   memory so the same cards are not swapped back and forth). If cards are
   still left over, the rules are relaxed one step at a time (as aSc offers):
   1) the same lesson twice a day, 2) teachers' daily maximum ignored,
   3) doubles across short breaks. A final pass moves single cards to
   cheaper free positions. Locked cards stay where they are.

   Positions are (day, slot): slot = index among the LESSON periods of the
   day (breaks and lunch are not slots). periodIndexOf() maps back.
========================================================================= */

const LIMITS = { days: 7, periods: 16, rooms: 300, classes: 300, teachers: 600, subjects: 400, lessons: 3000, perWeek: 40 };
const KINDS = new Set(["lesson", "break", "lunch"]);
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
    id, name: str(t.name, 120) || id, unavailable: cleanUnavailable(t.unavailable),
    maxPerDay: int(t.maxPerDay, null) && int(t.maxPerDay) > 0 ? int(t.maxPerDay) : null,
    maxGapsPerDay: int(t.maxGapsPerDay, null) != null && int(t.maxGapsPerDay) >= 0 ? int(t.maxGapsPerDay) : null,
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
  const lessons = uniq(p.lessons, "lessons", LIMITS.lessons, (l, id) => ({
    id,
    subjectId: idOf(l.subjectId),
    classIds: [...new Set((Array.isArray(l.classIds) ? l.classIds : []).map(idOf).filter(Boolean))],
    teacherIds: [...new Set((Array.isArray(l.teacherIds) ? l.teacherIds : []).map(idOf).filter(Boolean))],
    roomId: idOf(l.roomId) || null,
    perWeek: int(l.perWeek, 0),
    doubles: int(l.doubles, 0),
    pattern: str(l.pattern, 40).replace(/\s+/g, ""),
  }));
  if (!lessons.ok) return lessons;
  for (const l of lessons.value) {
    const name = `Lesson ${l.id}`;
    if (!subjectIds.has(l.subjectId)) return { ok: false, message: `${name}: choose a subject.` };
    if (!l.classIds.length || l.classIds.some((c) => !classIds.has(c))) return { ok: false, message: `${name}: choose at least one class.` };
    if (l.teacherIds.some((t) => !teacherIds.has(t))) return { ok: false, message: `${name}: unknown teacher.` };
    if (l.roomId && !roomIds.has(l.roomId)) return { ok: false, message: `${name}: unknown room.` };
    const lens = cardLengths(l);
    if (!lens) return { ok: false, message: `${name}: periods per week and doubles do not fit (or the pattern is not like 2111).` };
    const total = lens.reduce((a, b) => a + b, 0);
    if (total > LIMITS.perWeek) return { ok: false, message: `${name}: at most ${LIMITS.perWeek} periods a week.` };
    if (Math.max(...lens) > lessonCount) return { ok: false, message: `${name}: a block is longer than the school day.` };
    l.perWeek = total;
    l.doubles = lens.filter((n) => n === 2).length;
  }

  const o = p.options && typeof p.options === "object" ? p.options : {};
  const options = {
    classGapWeight: Math.min(20, Math.max(0, int(o.classGapWeight, 6))),
    teacherGapWeight: Math.min(20, Math.max(0, int(o.teacherGapWeight, 3))),
    spreadWeight: Math.min(20, Math.max(0, int(o.spreadWeight, 3))),
    difficultWeight: Math.min(20, Math.max(0, int(o.difficultWeight, 2))),
    allowRelax: o.allowRelax !== false,
  };
  return { ok: true, value: { days, periods, rooms: rooms.value, classes: classes.value, teachers: teachers.value, subjects: subjects.value, lessons: lessons.value, options } };
}

/* Indexes of lesson periods, and for each consecutive pair what lies between ("" | "break" | "lunch"). */
function slotMap(periods) {
  const lessonIdx = [];
  periods.forEach((x, i) => { if (x.kind === "lesson") lessonIdx.push(i); });
  const between = [];
  for (let s = 0; s < lessonIdx.length - 1; s++) {
    const inside = periods.slice(lessonIdx[s] + 1, lessonIdx[s + 1]).map((x) => x.kind);
    between.push(inside.includes("lunch") ? "lunch" : inside.includes("break") ? "break" : "");
  }
  return { lessonIdx, between, S: lessonIdx.length };
}
const periodIndexOf = (periods, slot) => slotMap(periods).lessonIdx[slot];

/* Cards from lessons; ids are stable ("<lessonId>-1", "-2", ...) so locks survive a re-run. */
function buildCards(project) {
  const cards = [];
  for (const l of project.lessons) {
    cardLengths(l).forEach((len, i) => {
      cards.push({ id: `${l.id}-${i + 1}`, lessonId: l.id, subjectId: l.subjectId, classIds: l.classIds, teacherIds: l.teacherIds, roomId: l.roomId, len });
    });
  }
  return cards;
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

/* The working state of one generation run. */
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
    occ: new Map(), // "t:<id>:d-s" | "c:<id>:d-s" | "r:<id>:d-s" -> cardId
    pos: new Map(), // cardId -> { day, slot }
    cards: new Map(),
    lessonDay: new Map(), // "<lessonId>:<day>" -> count of cards that day
  };
}

const keysFor = (card, day, slot) => {
  const out = [];
  for (let k = 0; k < card.len; k++) {
    const ds = `${day}-${slot + k}`;
    card.teacherIds.forEach((t) => out.push(`t:${t}:${ds}`));
    card.classIds.forEach((c) => out.push(`c:${c}:${ds}`));
    if (card.roomId) out.push(`r:${card.roomId}:${ds}`);
  }
  return out;
};

/* Static legality (ignores other cards except per-day counts). -> reason string | null */
function staticReason(st, card, day, slot) {
  if (slot < 0 || slot + card.len > st.S || day < 0 || day >= st.D) return "does not fit in the day";
  const s = st.subj.get(card.subjectId) || {};
  for (let k = 0; k < card.len - 1; k++) {
    const b = st.between[slot + k];
    if (b === "lunch") return "a block cannot run across lunch";
    if (b === "break" && !s.doubleOverBreak && st.relax < 3) return "a block cannot run across a break";
  }
  for (let k = 0; k < card.len; k++) {
    const ds = `${day}-${slot + k}`;
    for (const t of card.teacherIds) if (st.unavailable.has(`t:${t}:${ds}`)) return "teacher unavailable";
    for (const c of card.classIds) if (st.unavailable.has(`c:${c}:${ds}`)) return "class unavailable";
  }
  const maxPerDay = (s.maxPerDay || 1) + (st.relax >= 1 ? 1 : 0);
  if ((st.lessonDay.get(`${card.lessonId}:${day}`) || 0) >= maxPerDay) return "this lesson is already on that day";
  if (st.relax >= 1 && (st.lessonDay.get(`${card.lessonId}:${day}`) || 0) >= 1) {
    // relaxed: a second card that day must not touch the first one
    for (const [id, p] of st.pos) {
      const other = st.cards.get(id);
      if (other.lessonId === card.lessonId && p.day === day && !(slot + card.len < p.slot || p.slot + other.len < slot)) return "this lesson is already next to that period";
    }
  }
  if (st.relax < 2) {
    for (const t of card.teacherIds) {
      const max = (st.teach.get(t) || {}).maxPerDay;
      if (max && dayLoad(st, "t", t, day) + card.len > max) return "teacher's daily maximum";
    }
  }
  return null;
}

function dayLoad(st, kind, id, day) {
  let n = 0;
  for (let s = 0; s < st.S; s++) if (st.occ.has(`${kind}:${id}:${day}-${s}`)) n++;
  return n;
}
function dayGaps(st, kind, id, day, extra) {
  let first = -1, last = -1, busy = 0;
  for (let s = 0; s < st.S; s++) {
    const on = st.occ.has(`${kind}:${id}:${day}-${s}`) || (extra && extra.has(s));
    if (on) { if (first < 0) first = s; last = s; busy++; }
  }
  return first < 0 ? 0 : last - first + 1 - busy;
}

/* Soft cost of putting `card` at (day, slot) given the current state. */
function softCost(st, card, day, slot) {
  const o = st.project.options;
  const s = st.subj.get(card.subjectId) || {};
  let cost = 0;
  if (s.difficult) cost += o.difficultWeight * slot;
  // spread: penalise a card of the same lesson on the neighbouring days
  for (const d of [day - 1, day + 1]) if ((st.lessonDay.get(`${card.lessonId}:${d}`) || 0) > 0) cost += o.spreadWeight;
  const extra = new Set(Array.from({ length: card.len }, (_, k) => slot + k));
  for (const c of card.classIds) cost += o.classGapWeight * (dayGaps(st, "c", c, day, extra) - dayGaps(st, "c", c, day));
  for (const t of card.teacherIds) {
    const allowed = (st.teach.get(t) || {}).maxGapsPerDay;
    const after = dayGaps(st, "t", t, day, extra);
    const before = dayGaps(st, "t", t, day);
    const over = (n) => Math.max(0, n - (allowed == null ? 1 : allowed));
    cost += o.teacherGapWeight * (after - before) * 0.5 + o.teacherGapWeight * 2 * (over(after) - over(before));
  }
  // a class's free periods belong at the end of the day: small pull towards early slots
  cost += slot * 0.15;
  return cost;
}

function place(st, card, day, slot, locked = false) {
  for (const k of keysFor(card, day, slot)) st.occ.set(k, card.id);
  st.pos.set(card.id, { day, slot, locked });
  const lk = `${card.lessonId}:${day}`;
  st.lessonDay.set(lk, (st.lessonDay.get(lk) || 0) + 1);
}
function unplace(st, card) {
  const p = st.pos.get(card.id);
  if (!p) return;
  for (const k of keysFor(card, p.day, p.slot)) if (st.occ.get(k) === card.id) st.occ.delete(k);
  st.pos.delete(card.id);
  const lk = `${card.lessonId}:${p.day}`;
  st.lessonDay.set(lk, Math.max(0, (st.lessonDay.get(lk) || 0) - 1));
}
const blockers = (st, card, day, slot) => {
  const set = new Set();
  for (const k of keysFor(card, day, slot)) { const id = st.occ.get(k); if (id) set.add(id); }
  return set;
};

/* How hard a card is to place: fewer legal positions first, then longer and more shared. */
function difficulty(st, card) {
  let legal = 0;
  for (let d = 0; d < st.D; d++) for (let s = 0; s < st.S; s++) if (!staticReason(st, card, d, s)) legal++;
  const teacherLoad = card.teacherIds.reduce((a, t) => a + (st.loads.get(`t:${t}`) || 0), 0);
  return legal * 10 - card.len * 25 - (card.teacherIds.length + card.classIds.length) * 15 - teacherLoad;
}

function runOnce(project, cards, locks, relax, seed) {
  const st = makeState(project, relax);
  const rand = rng(seed);
  st.loads = new Map();
  cards.forEach((c) => {
    st.cards.set(c.id, c);
    c.teacherIds.forEach((t) => st.loads.set(`t:${t}`, (st.loads.get(`t:${t}`) || 0) + c.len));
    c.classIds.forEach((x) => st.loads.set(`c:${x}`, (st.loads.get(`c:${x}`) || 0) + c.len));
  });
  const lockProblems = [];
  for (const lk of locks) {
    const card = st.cards.get(lk.cardId);
    if (!card) continue;
    const why = staticReason(st, card, lk.day, lk.slot);
    const clash = blockers(st, card, lk.day, lk.slot);
    if (why || clash.size) { lockProblems.push({ cardId: card.id, reason: why || "clashes with another locked card" }); continue; }
    place(st, card, lk.day, lk.slot, true);
  }
  const lockedIds = new Set([...st.pos.keys()]);
  let queue = cards.filter((c) => !lockedIds.has(c.id))
    .map((c) => ({ c, k: difficulty(st, c) + rand() }))
    .sort((a, b) => a.k - b.k).map((x) => x.c);

  const ejected = new Map();
  const maxSteps = Math.max(2000, cards.length * 60);
  let steps = 0;
  const unplaced = new Map();
  while (queue.length && steps < maxSteps) {
    steps++;
    const card = queue.shift();
    let best = null;
    let bestRepair = null;
    for (let d = 0; d < st.D; d++) {
      for (let s = 0; s < st.S; s++) {
        if (staticReason(st, card, d, s)) continue;
        const b = blockers(st, card, d, s);
        const cost = softCost(st, card, d, s) + rand() * 0.5;
        if (!b.size) { if (!best || cost < best.cost) best = { d, s, cost }; continue; }
        if (best) continue; // a free position exists: no need to look at repairs
        if ([...b].some((id) => st.pos.get(id).locked)) continue;
        let pain = 0;
        for (const id of b) pain += 10 * st.cards.get(id).len + 15 * (ejected.get(id) || 0);
        const r = pain + cost + rand() * 5;
        if (!bestRepair || r < bestRepair.r) bestRepair = { d, s, b, r };
      }
    }
    if (best) { place(st, card, best.d, best.s); unplaced.delete(card.id); continue; }
    if (!bestRepair) { unplaced.set(card.id, explain(st, card)); continue; }
    for (const id of bestRepair.b) {
      const other = st.cards.get(id);
      unplace(st, other);
      ejected.set(id, (ejected.get(id) || 0) + 1);
      queue.push(other);
    }
    place(st, card, bestRepair.d, bestRepair.s);
    unplaced.delete(card.id);
  }
  for (const c of queue) if (!st.pos.has(c.id)) unplaced.set(c.id, explain(st, c));

  improve(st, rand, Math.min(4000, cards.length * 8));
  return { st, unplaced, lockProblems };
}

/* Why a card cannot go anywhere (for the unplaced list). */
function explain(st, card) {
  const reasons = new Map();
  for (let d = 0; d < st.D; d++) for (let s = 0; s < st.S; s++) {
    const r = staticReason(st, card, d, s) || (blockers(st, card, d, s).size ? "teacher, class or room already busy" : null);
    if (r) reasons.set(r, (reasons.get(r) || 0) + 1);
  }
  const top = [...reasons.entries()].sort((a, b) => b[1] - a[1])[0];
  return top ? top[0] : "no free position";
}

/* Local search: move a card to a free position with a lower total cost. */
function improve(st, rand, rounds) {
  const movable = [...st.pos.entries()].filter(([, p]) => !p.locked).map(([id]) => st.cards.get(id));
  if (!movable.length) return;
  for (let i = 0; i < rounds; i++) {
    const card = movable[Math.floor(rand() * movable.length)];
    const p = st.pos.get(card.id);
    if (!p) continue;
    unplace(st, card);
    const here = softCost(st, card, p.day, p.slot);
    let best = { d: p.day, s: p.slot, cost: here };
    for (let tries = 0; tries < 12; tries++) {
      const d = Math.floor(rand() * st.D), s = Math.floor(rand() * st.S);
      if (staticReason(st, card, d, s) || blockers(st, card, d, s).size) continue;
      const cost = softCost(st, card, d, s);
      if (cost < best.cost - 0.01) best = { d, s, cost };
    }
    place(st, card, best.d, best.s);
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
    const card = st.cards.get(id);
    const s = st.subj.get(card.subjectId) || {};
    if (s.difficult) cost += o.difficultWeight * p.slot;
  }
  return { cost: Math.round(cost * 10) / 10, classGaps: gapsC, teacherGaps: gapsT };
}

/* Pure: check the input before generating (like aSc "Check input data"). -> problems[] */
function checkInput(project) {
  const { S } = slotMap(project.periods);
  const D = project.days.length;
  const problems = [];
  const load = new Map();
  for (const l of project.lessons) {
    l.classIds.forEach((c) => load.set(`c:${c}`, (load.get(`c:${c}`) || 0) + l.perWeek));
    l.teacherIds.forEach((t) => load.set(`t:${t}`, (load.get(`t:${t}`) || 0) + l.perWeek));
    if (l.roomId) load.set(`r:${l.roomId}`, (load.get(`r:${l.roomId}`) || 0) + l.perWeek);
    const lens = cardLengths(l);
    const subj = project.subjects.find((s) => s.id === l.subjectId) || {};
    const perDay = subj.maxPerDay || 1;
    if (lens.length > D * perDay) problems.push({ level: "warning", message: `${subj.name || l.subjectId} (${l.id}): ${lens.length} blocks a week but at most ${perDay} a day over ${D} days; the rule will need relaxing.` });
  }
  const name = (list, id) => (list.find((x) => x.id === id) || {}).name || id;
  for (const c of project.classes) {
    const avail = D * S - c.unavailable.length;
    const need = load.get(`c:${c.id}`) || 0;
    if (need > avail) problems.push({ level: "error", message: `${c.name}: ${need} periods a week but only ${avail} available.` });
  }
  for (const t of project.teachers) {
    const avail = D * Math.min(S, t.maxPerDay || S) - t.unavailable.length;
    const need = load.get(`t:${t.id}`) || 0;
    if (need > avail) problems.push({ level: "error", message: `${t.name}: ${need} periods a week but only about ${Math.max(0, avail)} available.` });
  }
  for (const r of project.rooms) {
    const need = load.get(`r:${r.id}`) || 0;
    if (need > D * S) problems.push({ level: "error", message: `${name(project.rooms, r.id)}: ${need} periods a week but the week has ${D * S}.` });
  }
  return problems;
}

/* Pure: generate. locks = [{cardId, day, slot}] (e.g. the locked cards of the version being reworked).
   -> { placements, unplaced, lockProblems, relaxed, stats, problems } */
function generate(project, { locks = [], seed = 1, attempts = 3 } = {}) {
  const cards = buildCards(project);
  const problems = checkInput(project);
  const relaxSteps = project.options.allowRelax ? [0, 1, 2, 3] : [0];
  let best = null;
  for (const relax of relaxSteps) {
    for (let a = 0; a < attempts; a++) {
      const run = runOnce(project, cards, locks, relax, seed + a * 7919 + relax * 104729);
      const score = run.unplaced.size * 100000 + totalCost(run.st).cost;
      if (!best || score < best.score) best = { ...run, relax, score };
      if (!run.unplaced.size && a >= 0) break;
    }
    if (!best.unplaced.size) break;
  }
  const { st } = best;
  const RELAX_TEXT = ["", "the same lesson may appear twice a day (not back to back)", "teachers' daily maximum ignored", "blocks may run across short breaks"];
  const placements = [...st.pos.entries()].map(([cardId, p]) => {
    const c = st.cards.get(cardId);
    return { cardId, lessonId: c.lessonId, day: p.day, slot: p.slot, len: c.len, locked: !!p.locked };
  }).sort((a, b) => a.day - b.day || a.slot - b.slot || a.cardId.localeCompare(b.cardId));
  return {
    placements,
    unplaced: [...best.unplaced.entries()].map(([cardId, reason]) => ({ cardId, lessonId: st.cards.get(cardId).lessonId, len: st.cards.get(cardId).len, reason })),
    lockProblems: best.lockProblems,
    relaxed: RELAX_TEXT.slice(1, best.relax + 1),
    stats: { cards: cards.length, placed: placements.length, ...totalCost(st) },
    problems,
  };
}

/* Pure: rebuild a state from saved placements (to check a manual move). */
function stateFrom(project, placements) {
  const st = makeState(project, 0);
  const cards = buildCards(project);
  cards.forEach((c) => st.cards.set(c.id, c));
  for (const p of placements || []) {
    const card = st.cards.get(p.cardId);
    if (card) place(st, card, p.day, p.slot, !!p.locked);
  }
  return st;
}

/* Pure: what stops `cardId` going to (day, slot)? -> { ok, conflicts:[{cardId?, message}] }
   ignore = card ids treated as absent (the other card of a swap). */
function checkMove(project, placements, cardId, day, slot, ignore = []) {
  const st = stateFrom(project, placements);
  const card = st.cards.get(cardId);
  if (!card) return { ok: false, conflicts: [{ message: "That card is not in this timetable any more." }] };
  unplace(st, card);
  for (const id of ignore) { const c = st.cards.get(id); if (c) unplace(st, c); }
  const conflicts = [];
  const why = staticReason(st, card, day, slot);
  if (why) conflicts.push({ message: why });
  for (const id of blockers(st, card, day, slot)) conflicts.push({ cardId: id, message: "teacher, class or room already busy" });
  return { ok: conflicts.length === 0, conflicts };
}

/* Pure: apply a move (or a swap with the single card in the way). -> { ok, placements, message? } */
function moveCard(project, placements, cardId, day, slot, { swap = false } = {}) {
  const list = (placements || []).map((p) => ({ ...p }));
  const mine = list.find((p) => p.cardId === cardId);
  const direct = checkMove(project, list, cardId, day, slot);
  const card = buildCards(project).find((c) => c.id === cardId);
  if (!card) return { ok: false, message: "That card is not in this timetable any more." };
  const toPlaced = () => {
    const rest = list.filter((p) => p.cardId !== cardId);
    rest.push({ cardId, lessonId: card.lessonId, day, slot, len: card.len, locked: mine ? mine.locked : false });
    return rest;
  };
  if (direct.ok) return { ok: true, placements: toPlaced() };
  const others = [...new Set(direct.conflicts.filter((c) => c.cardId).map((c) => c.cardId))];
  const staticProblem = direct.conflicts.find((c) => !c.cardId);
  if (!swap || staticProblem || others.length !== 1 || !mine) {
    return { ok: false, message: staticProblem ? staticProblem.message : "That period is taken.", conflicts: direct.conflicts };
  }
  const other = list.find((p) => p.cardId === others[0]);
  if (other.locked) return { ok: false, message: "The card in that period is locked." };
  const a = checkMove(project, list, cardId, day, slot, [other.cardId]);
  const withMine = list.filter((p) => p.cardId !== cardId && p.cardId !== other.cardId);
  withMine.push({ ...mine, day, slot });
  const b = checkMove(project, [...withMine, other], other.cardId, mine.day, mine.slot);
  if (!a.ok || !b.ok) return { ok: false, message: "The two cards cannot swap places.", conflicts: [...a.conflicts, ...b.conflicts] };
  withMine.push({ ...other, day: mine.day, slot: mine.slot });
  return { ok: true, placements: withMine, swappedWith: other.cardId };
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
    for (let k = 0; k < c.len; k++) if (grid[p.day] && grid[p.day][p.slot + k]) grid[p.day][p.slot + k].push({ cardId: c.id, lessonId: c.lessonId, subjectId: c.subjectId, classIds: c.classIds, teacherIds: c.teacherIds, roomId: c.roomId, part: k, len: c.len });
  }
  return grid;
}

module.exports = {
  LIMITS, DAY_NAMES, normaliseProject, cardLengths, slotMap, periodIndexOf, buildCards, checkInput,
  generate, checkMove, moveCard, viewGrid, rng,
};
