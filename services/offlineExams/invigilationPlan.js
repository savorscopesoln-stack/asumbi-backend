/* =========================================================================
   INVIGILATION PLAN (update 48) — pure, no database
   ---------------------------------------------------------------------------
   For the exam rooms of one scope (one main examination, or "every offline
   paper"):

   Seats     each room has a number of seats. allocateSeats() fills the rooms
             in order (block, then room name) up to their seats, in the order
             the exams office chose:
               adm         admission number (natural order: ADM2 < ADM10)
               assessment  assessment number (students without one go last)
               class       class by class, then admission number
               random      a shuffle that repeats for the same seed
             mode "keep"   students stay in their rooms; only seats are numbered.

   Ratio     a room with S students needs ceil(S / ratio) invigilators
             (at least 1 when S > 0; none for an empty room).

   People    the invigilator pool is every teacher / staff account EXCEPT
               - admin accounts (role admin / module_admin): left out automatically
               - the people the office ticked as "not invigilating"
               - block supervisors (supervisors never invigilate rooms)

   Duties    invigilators: "fixed" = one arrangement for the whole exam (people the
             office already put in a room are kept while they are still allowed);
             "rotation" = a new arrangement every exam day: the least-loaded
             people first, never the room they had the day before when someone
             else can go there, and rooms they have not had yet preferred.
             Supervisors look after BLOCKS (not rooms), one per block, "fixed" or
             "rotation" in the same way. Shortages are reported, never hidden.
========================================================================= */

const AUTO_EXCLUDED_ROLES = ["admin", "module_admin"];
const ORDERS = ["adm", "assessment", "class", "random"];
const MODES = ["fixed", "rotation"];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const keyOf = (p) => `${p.kind}:${p.id}`;
const int = (v, d) => { const n = Number.parseInt(v, 10); return Number.isInteger(n) ? n : d; };
const natural = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const cmp = (a, b) => natural.compare(String(a || ""), String(b || ""));

/* A small deterministic PRNG so "random" seating and tie-breaks repeat for the same seed. */
function rng(seed) {
  let s = (int(seed, 1) >>> 0) || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}
function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h;
}
function shuffle(list, seed) {
  const a = list.slice();
  const r = rng(seed);
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/* ---------------- settings ---------------- */
function cleanKeys(v, max = 500) {
  const out = [];
  for (const k of Array.isArray(v) ? v : []) {
    const m = /^(teacher|staff):(\d{1,9})$/.exec(String(k || ""));
    if (m && !out.includes(m[0])) out.push(m[0]);
    if (out.length >= max) break;
  }
  return out;
}
function cleanSettings(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  const ratio = Math.min(500, Math.max(1, int(s.ratio, 20)));
  const days = [...new Set((Array.isArray(s.days) ? s.days : []).map((d) => String(d || "").slice(0, 10)).filter((d) => DATE_RE.test(d)))].sort().slice(0, 60);
  return {
    ratio,
    inv_mode: MODES.includes(s.inv_mode) ? s.inv_mode : "fixed",
    sup_mode: MODES.includes(s.sup_mode) ? s.sup_mode : "fixed",
    seat_order: ORDERS.includes(s.seat_order) ? s.seat_order : "adm",
    seed: Math.max(1, int(s.seed, 1) >>> 0) || 1,
    excluded: cleanKeys(s.excluded),
    supervisors: cleanKeys(s.supervisors, 200),
    days,
  };
}

/* ---------------- people ---------------- */
function isAutoExcluded(p) {
  return p.kind === "staff" && AUTO_EXCLUDED_ROLES.includes(String(p.role || "").toLowerCase());
}
/* Splits the candidates into supervisors, the invigilator pool and the people left out. */
function splitPeople(candidates, settings) {
  const st = cleanSettings(settings);
  const excluded = new Set(st.excluded);
  const sup = new Set(st.supervisors);
  const supervisors = [];
  const pool = [];
  const left_out = [];
  for (const p of candidates || []) {
    const k = keyOf(p);
    if (excluded.has(k)) { left_out.push({ ...p, key: k, why: "excluded" }); continue; }
    if (sup.has(k)) { supervisors.push({ ...p, key: k }); continue; }
    if (isAutoExcluded(p)) { left_out.push({ ...p, key: k, why: "admin" }); continue; }
    pool.push({ ...p, key: k });
  }
  // keep the office's order for supervisors (the order they were ticked in)
  supervisors.sort((a, b) => st.supervisors.indexOf(a.key) - st.supervisors.indexOf(b.key));
  return { supervisors, pool, left_out };
}

function invigilatorsNeeded(students, ratio) {
  const n = int(students, 0);
  if (n <= 0) return 0;
  return Math.max(1, Math.ceil(n / Math.max(1, int(ratio, 20))));
}

/* ---------------- seats ---------------- */
function roomOrder(rooms, blocks) {
  const bIndex = new Map((blocks || []).map((b, i) => [b.id, i]));
  return (rooms || []).slice().sort((a, b) => {
    const ba = a.block_id != null && bIndex.has(a.block_id) ? bIndex.get(a.block_id) : 1e9;
    const bb = b.block_id != null && bIndex.has(b.block_id) ? bIndex.get(b.block_id) : 1e9;
    return ba - bb || cmp(a.name, b.name) || a.id - b.id;
  });
}
function orderStudents(students, order, seed) {
  const list = (students || []).slice();
  if (order === "random") return shuffle(list.sort((a, b) => a.id - b.id), seed);
  if (order === "assessment") {
    return list.sort((a, b) => {
      const ea = !String(a.assessment || "").trim(), eb = !String(b.assessment || "").trim();
      return (ea - eb) || cmp(a.assessment, b.assessment) || cmp(a.adm, b.adm) || cmp(a.name, b.name);
    });
  }
  if (order === "class") return list.sort((a, b) => cmp(a.cls, b.cls) || cmp(a.adm, b.adm) || cmp(a.name, b.name));
  return list.sort((a, b) => cmp(a.adm, b.adm) || cmp(a.name, b.name) || a.id - b.id);
}

/**
 * rooms    [{ id, name, seats, block_id, students?: [ids] }]   (active rooms of the scope)
 * students [{ id, name, adm, assessment, cls }]
 * mode     "fill" (put the students into the rooms) | "keep" (students stay; seats are numbered)
 * -> { placements: [{ room_id, student_id, seat }], unseated: [student ids], over: [{ room_id, students, seats }], skipped: [room ids with no seats] }
 */
function allocateSeats({ rooms, blocks, students, order = "adm", seed = 1, mode = "fill" }) {
  const ordered = roomOrder(rooms, blocks);
  const byId = new Map((students || []).map((s) => [s.id, s]));
  const placements = [];
  const over = [];
  const skipped = [];
  if (mode === "keep") {
    for (const r of ordered) {
      const mine = orderStudents((r.students || []).map((id) => byId.get(id)).filter(Boolean), order, seed);
      mine.forEach((s, i) => placements.push({ room_id: r.id, student_id: s.id, seat: i + 1 }));
      const seats = int(r.seats, 0);
      if (seats > 0 && mine.length > seats) over.push({ room_id: r.id, students: mine.length, seats });
    }
    return { placements, unseated: [], over, skipped };
  }
  const queue = orderStudents(students, order, seed);
  let i = 0;
  for (const r of ordered) {
    const seats = int(r.seats, 0);
    if (seats <= 0) { skipped.push(r.id); continue; }
    for (let seat = 1; seat <= seats && i < queue.length; seat++, i++) placements.push({ room_id: r.id, student_id: queue[i].id, seat });
  }
  return { placements, unseated: queue.slice(i).map((s) => s.id), over, skipped };
}

/* ---------------- duties ---------------- */
/* Pick `need` people for one slot from `free`, best score first. */
function pick(free, need, score) {
  const ranked = free.map((p) => ({ p, s: score(p) })).sort((a, b) => {
    for (let i = 0; i < a.s.length; i++) if (a.s[i] !== b.s[i]) return a.s[i] - b.s[i];
    return 0;
  });
  return ranked.slice(0, need).map((x) => x.p);
}

/**
 * Assign people to slots (rooms or blocks) for each day.
 * slots      [{ id, need }]
 * people     [{ key }]
 * days       [day | null]     (null = the whole exam, for "fixed")
 * keep       Map slotId -> [keys] already chosen by the office (fixed only)
 */
function assign({ slots, people, days, mode, seed, keep = new Map(), tag }) {
  const load = new Map(people.map((p) => [p.key, 0]));
  const had = new Map(); // key -> Map slotId -> times
  const yesterday = new Map(); // key -> slotId
  const out = [];
  const allowed = new Set(people.map((p) => p.key));
  const dayList = mode === "rotation" ? days : [null];
  for (const day of dayList) {
    const used = new Set();
    const today = new Map();
    const result = [];
    // biggest need first, so large rooms are not left short
    const order = slots.slice().sort((a, b) => b.need - a.need || cmp(String(a.id), String(b.id)));
    // fixed: the office's own choices first
    if (mode !== "rotation") {
      for (const s of order) {
        const mine = (keep.get(s.id) || []).filter((k) => allowed.has(k) && !used.has(k));
        today.set(s.id, mine.slice());
        for (const k of mine) used.add(k);
      }
    }
    for (const s of order) {
      const have = today.get(s.id) || [];
      const missing = Math.max(0, s.need - have.length);
      const free = people.filter((p) => !used.has(p.key));
      const chosen = pick(free, missing, (p) => {
        const h = had.get(p.key);
        return [
          yesterday.get(p.key) === s.id ? 1 : 0, // never the same room two days running, if avoidable
          load.get(p.key) || 0, // fair share of duties
          h ? h.get(s.id) || 0 : 0, // a room they have not had yet
          hash(`${seed}|${tag}|${day || "all"}|${s.id}|${p.key}`), // stable tie-break
        ];
      });
      for (const p of chosen) used.add(p.key);
      today.set(s.id, [...have, ...chosen.map((p) => p.key)]);
    }
    for (const s of slots) {
      const keys = today.get(s.id) || [];
      for (const k of keys) {
        load.set(k, (load.get(k) || 0) + 1);
        if (!had.has(k)) had.set(k, new Map());
        had.get(k).set(s.id, (had.get(k).get(s.id) || 0) + 1);
      }
      result.push({ id: s.id, need: s.need, people: keys, short: Math.max(0, s.need - keys.length) });
    }
    yesterday.clear();
    for (const r of result) for (const k of r.people) yesterday.set(k, r.id);
    out.push({ day, slots: result });
  }
  return { days: out, load: Object.fromEntries(load) };
}

/**
 * rooms       [{ id, name, block_id, students, invigilators?: [keys] (office's own picks) }]
 * blocks      [{ id, name, supervisor?: key (office's own pick, fixed) }]
 * candidates  [{ kind, id, name, role }]
 * settings    see cleanSettings
 * days        exam days ["YYYY-MM-DD"] (from the timetable, or the office's list)
 */
function buildSchedule({ rooms, blocks, candidates, settings, days }) {
  const st = cleanSettings(settings);
  const { supervisors, pool, left_out } = splitPeople(candidates, st);
  const examDays = [...new Set((days && days.length ? days : st.days).filter((d) => DATE_RE.test(String(d))))].sort();
  const warnings = [];
  const needRotation = st.inv_mode === "rotation" || st.sup_mode === "rotation";
  if (needRotation && !examDays.length) {
    warnings.push({ code: "NO_DAYS", text: "Rotation needs the exam days. Add papers with dates to the timetable, or type the exam days." });
  }
  const roomSlots = roomOrder(rooms, blocks).map((r) => ({ id: r.id, need: invigilatorsNeeded(r.students, st.ratio) }));
  const keep = new Map((rooms || []).map((r) => [r.id, cleanKeys(r.invigilators)]));
  const invMode = st.inv_mode === "rotation" && examDays.length ? "rotation" : "fixed";
  const inv = assign({ slots: roomSlots, people: pool, days: examDays, mode: invMode, seed: st.seed, keep, tag: "inv" });

  const blockSlots = (blocks || []).map((b) => ({ id: b.id, need: (rooms || []).some((r) => r.block_id === b.id) ? 1 : 0 }));
  const supKeep = new Map((blocks || []).map((b) => [b.id, b.supervisor ? cleanKeys([b.supervisor]) : []]));
  const supMode = st.sup_mode === "rotation" && examDays.length ? "rotation" : "fixed";
  const sup = assign({ slots: blockSlots, people: supervisors, days: examDays, mode: supMode, seed: st.seed, keep: supKeep, tag: "sup" });

  const totalNeed = roomSlots.reduce((n, s) => n + s.need, 0);
  if (pool.length < totalNeed) {
    warnings.push({ code: "SHORT_INVIGILATORS", text: `The rooms need ${totalNeed} invigilator${totalNeed === 1 ? "" : "s"} at the same time but only ${pool.length} ${pool.length === 1 ? "person is" : "people are"} available. Lower the ratio, add people, or untick someone in "Not invigilating".` });
  }
  const usedBlocks = blockSlots.filter((b) => b.need > 0).length;
  if (usedBlocks && supervisors.length < usedBlocks) {
    warnings.push({ code: "SHORT_SUPERVISORS", text: `There are ${usedBlocks} block${usedBlocks === 1 ? "" : "s"} with rooms but ${supervisors.length} supervisor${supervisors.length === 1 ? "" : "s"}. Tick more supervisors.` });
  }
  const unblocked = (rooms || []).filter((r) => r.block_id == null).length;
  if ((blocks || []).length && unblocked) warnings.push({ code: "NO_BLOCK", text: `${unblocked} room${unblocked === 1 ? " is" : "s are"} not in a block, so no supervisor covers ${unblocked === 1 ? "it" : "them"}.` });

  // one list of days, each with its rooms and blocks
  const dayKeys = invMode === "rotation" || supMode === "rotation" ? examDays : [null];
  const pickDay = (res, mode, day) => (mode === "rotation" ? res.days.find((d) => d.day === day) : res.days[0]) || { slots: [] };
  const scheduleDays = dayKeys.map((day) => ({
    day,
    rooms: pickDay(inv, invMode, day).slots,
    blocks: pickDay(sup, supMode, day).slots.map((s) => ({ id: s.id, supervisor: s.people[0] || null, short: s.short, rooms: (rooms || []).filter((r) => r.block_id === s.id).map((r) => r.id) })),
  }));
  return {
    settings: st, inv_mode: invMode, sup_mode: supMode, days: scheduleDays,
    pool: pool.map((p) => p.key), supervisors: supervisors.map((p) => p.key), left_out: left_out.map((p) => ({ key: p.key, why: p.why })),
    load: { invigilators: inv.load, supervisors: sup.load }, warnings,
  };
}

/* Rooms each person covers on any day (for exam-room access) and their duty list. */
function dutiesOf(schedule, key) {
  const out = [];
  for (const d of (schedule && schedule.days) || []) {
    for (const r of d.rooms || []) if ((r.people || []).includes(key)) out.push({ day: d.day, duty: "invigilator", room_id: r.id });
    for (const b of d.blocks || []) if (b.supervisor === key) out.push({ day: d.day, duty: "supervisor", block_id: b.id });
  }
  return out;
}
function roomsCovered(schedule) {
  const map = new Map(); // roomId -> Set(keys)
  for (const d of (schedule && schedule.days) || []) {
    for (const r of d.rooms || []) {
      if (!map.has(r.id)) map.set(r.id, new Set());
      for (const k of r.people || []) map.get(r.id).add(k);
    }
  }
  return map;
}

module.exports = {
  AUTO_EXCLUDED_ROLES, ORDERS, MODES, keyOf, cleanSettings, cleanKeys, splitPeople, isAutoExcluded,
  invigilatorsNeeded, orderStudents, roomOrder, allocateSeats, buildSchedule, dutiesOf, roomsCovered, shuffle,
};
