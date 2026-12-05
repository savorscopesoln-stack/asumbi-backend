/* =========================================================================
   PAPER EXAMINATION TIMETABLE  (multi-course institutions)
   Pure, no database. Inputs:
     sessions     the exam sittings: date + start + end (e.g. three a day)
     papers       one per course: the registered students, duration, and
                  the course lecturer(s)
     venues       halls / rooms with seating capacity
     invigilators staff who may invigilate, with sittings they cannot do
     options      maxPerDay (a student's papers a day), studentsPerInvigilator,
                  minInvigilators (per room), avoidBackToBack

   Hard rules: no student sits two papers in one sitting; a paper fits the
   sitting's length; the papers of a sitting fit the seats available; no
   student has more than maxPerDay papers a day (relaxed by one only if a
   paper cannot be placed otherwise; reported). An invigilator is in one
   room per sitting and never on a sitting they cannot do.
   Soft: no back-to-back sittings for a student on the same day, large
   papers early in the exam period, papers spread over the days.

   Method: graph colouring. Papers that share a student conflict; the most
   conflicted (then largest) paper is placed first in the cheapest legal
   sitting (DSATUR order). Rooms: the largest papers of a sitting take the
   largest rooms first and may span several rooms; a room may seat more
   than one paper when seats remain. Invigilators: each room needs
   max(minInvigilators, ceil(seated / studentsPerInvigilator)); the least
   loaded available staff are chosen, preferring someone who does not teach
   a paper in that room.
========================================================================= */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const str = (v, max) => String(v == null ? "" : v).trim().slice(0, max);
const mins = (t) => { const m = TIME_RE.exec(String(t || "")); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const int = (v, d) => { const n = Number.parseInt(v, 10); return Number.isInteger(n) ? n : d; };

/* Pure: clean the exam project (without the student lists, which come from registrations). */
function normaliseExamProject(raw) {
  const p = raw && typeof raw === "object" ? raw : {};
  const sessions = [];
  const seen = new Set();
  for (const s of Array.isArray(p.sessions) ? p.sessions : []) {
    const date = str(s && s.date, 10), start = str(s && s.start, 5), end = str(s && s.end, 5);
    if (!DATE_RE.test(date)) return { ok: false, message: "Each sitting needs a date." };
    if (mins(start) == null || mins(end) == null || mins(end) <= mins(start)) return { ok: false, message: `Sitting on ${date}: check the start and end times.` };
    const id = `${date} ${start}`;
    if (seen.has(id)) return { ok: false, message: `Two sittings start at ${id}.` };
    seen.add(id);
    sessions.push({ id, date, start, end, label: str(s.label, 30) });
  }
  if (sessions.length > 200) return { ok: false, message: "At most 200 sittings." };
  sessions.sort((a, b) => a.id.localeCompare(b.id));
  const venues = [];
  for (const v of Array.isArray(p.venues) ? p.venues : []) {
    const name = str(v && v.name, 80);
    const capacity = int(v && v.capacity, 0);
    if (!name) return { ok: false, message: "Each venue needs a name." };
    if (capacity < 1 || capacity > 5000) return { ok: false, message: `${name}: enter the number of seats.` };
    venues.push({ id: str(v.id, 40) || name, name, capacity });
  }
  if (new Set(venues.map((v) => v.id)).size !== venues.length) return { ok: false, message: "Two venues have the same name." };
  const invigilators = (Array.isArray(p.invigilators) ? p.invigilators : []).map((x) => ({
    id: str(x && x.id, 40), name: str(x && x.name, 120),
    unavailable: (Array.isArray(x && x.unavailable) ? x.unavailable : []).map((k) => str(k, 20)).filter((k) => seen.has(k)),
  })).filter((x) => x.id);
  const papers = (Array.isArray(p.papers) ? p.papers : []).map((x) => ({
    offeringId: int(x && x.offeringId, null),
    duration: Math.min(600, Math.max(30, int(x && x.duration, 120))),
    include: x && x.include !== false,
  })).filter((x) => x.offeringId);
  const o = p.options && typeof p.options === "object" ? p.options : {};
  const options = {
    maxPerDay: Math.min(4, Math.max(1, int(o.maxPerDay, 2))),
    studentsPerInvigilator: Math.min(200, Math.max(5, int(o.studentsPerInvigilator, 30))),
    minInvigilators: Math.min(5, Math.max(1, int(o.minInvigilators, 1))),
    avoidBackToBack: o.avoidBackToBack !== false,
  };
  return { ok: true, value: { sessions, venues, invigilators, papers, options } };
}

/* Pure: schedule. papers = [{ id, code, title, students:[ids], duration, teacherIds:[ids] }]
   -> { slots:[{ sessionId, papers:[{paperId, seats, rooms:[{venueId, seats}]}], rooms:[{venueId, papers:[{paperId, seats}], invigilators:[id]}] }],
        unplaced:[{paperId, reason}], warnings:[], relaxed:[], stats } */
function scheduleExams({ sessions, venues, invigilators, options }, papers) {
  const totalSeats = venues.reduce((a, v) => a + v.capacity, 0);
  const byId = new Map(papers.map((p) => [String(p.id), { ...p, id: String(p.id), set: new Set((p.students || []).map(String)) }]));
  const list = [...byId.values()];
  // conflict graph
  const conflicts = new Map(list.map((p) => [p.id, new Set()]));
  const sitters = new Map(); // student -> papers
  list.forEach((p) => p.set.forEach((s) => { if (!sitters.has(s)) sitters.set(s, []); sitters.get(s).push(p.id); }));
  sitters.forEach((ps) => { for (let i = 0; i < ps.length; i++) for (let j = i + 1; j < ps.length; j++) { conflicts.get(ps[i]).add(ps[j]); conflicts.get(ps[j]).add(ps[i]); } });

  const sessionIdx = new Map(sessions.map((s, i) => [s.id, i]));
  const dayOf = (sid) => sid.slice(0, 10);
  const assigned = new Map(); // paperId -> sessionId
  const inSession = new Map(sessions.map((s) => [s.id, []]));
  const seatsUsed = new Map(sessions.map((s) => [s.id, 0]));
  const studentDay = new Map(); // "student|date" -> count
  const warnings = [];
  const relaxed = new Set();
  const unplaced = [];

  const legal = (p, s, extraPerDay) => {
    const len = mins(s.end) - mins(s.start);
    if (p.duration > len) return "longer than every sitting";
    if (inSession.get(s.id).some((q) => conflicts.get(p.id).has(q))) return "students would have two papers at once";
    if (seatsUsed.get(s.id) + p.set.size > totalSeats) return "not enough seats";
    const max = options.maxPerDay + extraPerDay;
    for (const st of p.set) if ((studentDay.get(`${st}|${s.date}`) || 0) >= max) return `a student would have more than ${options.maxPerDay} papers that day`;
    return null;
  };
  const cost = (p, s) => {
    let c = 0;
    const i = sessionIdx.get(s.id);
    if (options.avoidBackToBack) {
      for (const j of [i - 1, i + 1]) {
        const n = sessions[j];
        if (!n || n.date !== s.date) continue;
        for (const q of inSession.get(n.id)) if (conflicts.get(p.id).has(q)) c += 8 * shared(p, byId.get(q));
      }
    }
    for (const st of p.set) c += 3 * (studentDay.get(`${st}|${s.date}`) || 0);
    c += (i / Math.max(1, sessions.length)) * p.set.size * 0.05; // big papers early
    c += seatsUsed.get(s.id) / Math.max(1, totalSeats); // fill evenly
    return c;
  };
  const shared = (a, b) => { let n = 0; for (const x of a.set) if (b.set.has(x)) n++; return n; };

  // DSATUR: saturation = distinct sessions used by conflicting papers
  const remaining = new Set(list.map((p) => p.id));
  while (remaining.size) {
    let pick = null, pickKey = null;
    for (const id of remaining) {
      const p = byId.get(id);
      const sat = new Set([...conflicts.get(id)].map((q) => assigned.get(q)).filter(Boolean)).size;
      const key = [sat, conflicts.get(id).size, p.set.size];
      if (!pickKey || key[0] > pickKey[0] || (key[0] === pickKey[0] && (key[1] > pickKey[1] || (key[1] === pickKey[1] && key[2] > pickKey[2])))) { pick = p; pickKey = key; }
    }
    remaining.delete(pick.id);
    let best = null;
    for (const extra of [0, 1]) {
      for (const s of sessions) {
        if (legal(pick, s, extra)) continue;
        const c = cost(pick, s);
        if (!best || c < best.c) best = { s, c };
      }
      if (best) { if (extra) relaxed.add(`some students have ${options.maxPerDay + 1} papers in a day`); break; }
    }
    if (!best) {
      const reasons = sessions.map((s) => legal(pick, s, 1)).filter(Boolean);
      unplaced.push({ paperId: pick.id, reason: sessions.length ? (reasons.sort((a, b) => reasons.filter((x) => x === b).length - reasons.filter((x) => x === a).length)[0] || "no sitting") : "add exam sittings first" });
      continue;
    }
    assigned.set(pick.id, best.s.id);
    inSession.get(best.s.id).push(pick.id);
    seatsUsed.set(best.s.id, seatsUsed.get(best.s.id) + pick.set.size);
    for (const st of pick.set) studentDay.set(`${st}|${best.s.date}`, (studentDay.get(`${st}|${best.s.date}`) || 0) + 1);
  }

  // rooms and invigilators per sitting
  const duty = new Map(invigilators.map((x) => [x.id, 0]));
  const slots = [];
  for (const s of sessions) {
    const ids = inSession.get(s.id);
    if (!ids.length) continue;
    const rooms = venues.map((v) => ({ venueId: v.id, free: v.capacity, papers: [] })).sort((a, b) => b.free - a.free);
    const paperRooms = [];
    for (const id of [...ids].sort((a, b) => byId.get(b).set.size - byId.get(a).set.size)) {
      let need = byId.get(id).set.size;
      const parts = [];
      // a room that takes the whole paper (smallest that fits), else fill the largest rooms
      const whole = rooms.filter((r) => r.free >= need).sort((a, b) => a.free - b.free)[0];
      const order = whole ? [whole] : [...rooms].sort((a, b) => b.free - a.free);
      for (const r of order) {
        if (!need) break;
        if (!r.free) continue;
        const seats = Math.min(r.free, need);
        r.free -= seats; need -= seats;
        r.papers.push({ paperId: id, seats });
        parts.push({ venueId: r.venueId, seats });
      }
      if (need > 0) warnings.push(`${byId.get(id).code}: ${need} student(s) without a seat on ${s.id}.`);
      paperRooms.push({ paperId: id, seats: byId.get(id).set.size, rooms: parts });
    }
    const used = rooms.filter((r) => r.papers.length);
    const busy = new Set();
    for (const r of used) {
      const seated = r.papers.reduce((a, x) => a + x.seats, 0);
      const need = Math.max(options.minInvigilators, Math.ceil(seated / options.studentsPerInvigilator));
      const teachesHere = new Set(r.papers.flatMap((x) => (byId.get(x.paperId).teacherIds || []).map(String)));
      const pool = invigilators.filter((x) => !busy.has(x.id) && !x.unavailable.includes(s.id))
        .sort((a, b) => (teachesHere.has(a.id) - teachesHere.has(b.id)) || (duty.get(a.id) - duty.get(b.id)) || a.name.localeCompare(b.name));
      r.invigilators = pool.slice(0, need).map((x) => x.id);
      r.invigilators.forEach((id) => { busy.add(id); duty.set(id, duty.get(id) + 1); });
      if (r.invigilators.length < need) warnings.push(`${s.id}, ${(venues.find((v) => v.id === r.venueId) || {}).name}: needs ${need} invigilator(s), ${r.invigilators.length} available.`);
    }
    slots.push({ sessionId: s.id, papers: paperRooms, rooms: used.map((r) => ({ venueId: r.venueId, papers: r.papers, invigilators: r.invigilators || [] })) });
  }

  // students with back-to-back papers (for the report)
  let backToBack = 0;
  for (const [, ps] of sitters) {
    const idx = ps.map((p) => assigned.get(p)).filter(Boolean).map((sid) => sessionIdx.get(sid)).sort((a, b) => a - b);
    for (let i = 1; i < idx.length; i++) if (idx[i] - idx[i - 1] === 1 && dayOf(sessions[idx[i]].id) === dayOf(sessions[idx[i - 1]].id)) backToBack++;
  }
  return {
    slots,
    unplaced,
    warnings,
    relaxed: [...relaxed],
    stats: { papers: list.length, placed: assigned.size, students: sitters.size, sittingsUsed: slots.length, backToBack, invigilatorDuties: Object.fromEntries(duty) },
  };
}

/* Pure: one student's exam list from a result. -> [{ sessionId, date, start, end, paperId, venueId }] */
function studentExams(result, sessions, papersById, studentId) {
  const out = [];
  const sid = String(studentId);
  for (const slot of (result && result.slots) || []) {
    const s = sessions.find((x) => x.id === slot.sessionId);
    for (const p of slot.papers) {
      const paper = papersById.get(String(p.paperId));
      if (!paper || !(paper.students || []).map(String).includes(sid)) continue;
      // seat students in room order by their position in the (sorted) list
      const sorted = [...paper.students].map(String).sort();
      let i = sorted.indexOf(sid), venueId = null;
      for (const r of p.rooms) { if (i < r.seats) { venueId = r.venueId; break; } i -= r.seats; }
      out.push({ sessionId: slot.sessionId, date: s && s.date, start: s && s.start, end: s && s.end, paperId: String(p.paperId), code: paper.code, title: paper.title, venueId });
    }
  }
  return out.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
}

module.exports = { normaliseExamProject, scheduleExams, studentExams };
