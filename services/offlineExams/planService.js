/* =========================================================================
   INVIGILATION PLAN SERVICE (update 48)
   Blocks, seats per room, seat allocation, the invigilation schedule
   (fixed or daily rotation, by a student : invigilator ratio), the people
   left out of invigilation, block supervisors, the two reports, and the
   exam-room access that follows the schedule.
   Pure rules live in ./invigilationPlan.js; this file talks to the repo.

   A "scope" is one main examination ("exam:<id>") or every offline paper
   that is not part of a main examination ("all") — the same scope the exam
   rooms already use.
========================================================================= */
const P = require("./invigilationPlan");

const svc = () => require("./service"); // lazy: service.js also requires this file
const fail = (status, code, message) => { const E = svc().OfflineError; return new E(status, code, message); };

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
function dayLabel(day) {
  if (!day) return "Every exam day (fixed)";
  const d = new Date(`${day}T00:00:00Z`);
  return `${DAY_NAMES[d.getUTCDay()]} ${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}
const isoDay = (v) => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) return /^\d{4}-\d{2}-\d{2}/.test(String(v)) ? String(v).slice(0, 10) : null;
  return d.toISOString().slice(0, 10);
};
const clean = (v, max = 120) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
const sameScope = (row, examId) => (Number(row.main_examination_id) || null) === (examId || null);

function scopeOf(v) {
  if (v == null || v === "" || v === "all" || v === 0 || v === "0") return { examId: null, key: "all" };
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw fail(400, "BAD_EXAM", "Choose a main examination, or \"all offline papers\".");
  return { examId: n, key: `exam:${n}` };
}

/* Exam days of a scope: the timetable dates of the main examination, or the dates of the
   offline papers (scope "all"), plus any days the office typed. */
async function detectDays(pool, repo, examId, now = Date.now()) {
  const out = new Set();
  if (examId) {
    for (const s of await repo.listMainExamSessions(pool, examId)) {
      const d = isoDay(s.exam_date) || isoDay(s.start_time);
      if (d) out.add(d);
    }
  } else {
    const S = svc();
    const today = S.dayBounds(S.schoolNow(now)).dayStart;
    const papers = await repo.listStaffPapers(pool, { from: new Date(today.getTime() - 86400000), to: new Date(today.getTime() + 120 * 86400000) });
    for (const p of papers) {
      const d = p.offline_mode && p.available_from ? isoDay(p.available_from) : null;
      if (d && !(p.main_examination_id)) out.add(d);
    }
  }
  return [...out].sort();
}

function fingerprint({ rooms, blocks, settings, days }) {
  return JSON.stringify({
    r: rooms.map((r) => [r.id, Number(r.student_count) || 0, r.block_id || null]).sort((a, b) => a[0] - b[0]),
    b: blocks.map((b) => [b.id, b.sup_kind ? `${b.sup_kind}:${b.sup_id}` : null]).sort((a, b) => a[0] - b[0]),
    s: [settings.ratio, settings.inv_mode, settings.sup_mode, settings.excluded.slice().sort(), settings.supervisors.slice().sort()],
    d: days,
  });
}

async function loadScope(pool, repo, scope, now) {
  const [groups, allBlocks, candidates, plan] = await Promise.all([
    repo.listGroups(pool), repo.listBlocks(pool), repo.listInvigilatorCandidates(pool), repo.getPlan(pool, scope.key),
  ]);
  const rooms = groups.filter((g) => g.is_active && sameScope(g, scope.examId));
  const blocks = allBlocks.filter((b) => sameScope(b, scope.examId));
  const settings = P.cleanSettings(plan?.settings || {});
  const detected = await detectDays(pool, repo, scope.examId, now);
  const days = [...new Set([...detected, ...settings.days])].sort();
  return { rooms, blocks, candidates, plan, settings, detected, days };
}

function planInputs(ctx) {
  const blockIds = new Set(ctx.blocks.map((b) => b.id));
  return {
    rooms: ctx.rooms.map((r) => ({
      id: r.id, name: r.name, block_id: blockIds.has(r.block_id) ? r.block_id : null,
      students: Number(r.student_count) || 0,
      invigilators: (r._invigilators || []),
    })),
    blocks: ctx.blocks.map((b) => ({ id: b.id, name: b.name, supervisor: b.sup_kind && b.sup_id ? `${b.sup_kind}:${b.sup_id}` : null })),
    candidates: ctx.candidates, settings: ctx.settings, days: ctx.days,
  };
}

/* Turns stored keys into names, grouped by block, for the screen and the PDF. */
function hydrate(schedule, ctx) {
  if (!schedule || !Array.isArray(schedule.days)) return null;
  const who = new Map(ctx.candidates.map((c) => [P.keyOf(c), c]));
  const person = (k) => { const c = who.get(k); return { key: k, name: c ? c.name || c.username || k : "(account removed)", role: c ? c.role : null }; };
  const roomById = new Map(ctx.rooms.map((r) => [r.id, r]));
  const blockById = new Map(ctx.blocks.map((b) => [b.id, b]));
  const days = schedule.days.map((d) => {
    const roomRows = (d.rooms || []).map((r) => ({
      id: r.id, name: roomById.get(r.id)?.name || "(room removed)", students: Number(roomById.get(r.id)?.student_count) || 0,
      block_id: roomById.get(r.id)?.block_id ?? null, need: r.need, short: r.short, invigilators: (r.people || []).map(person),
    }));
    const blocks = (d.blocks || []).map((b) => ({
      id: b.id, name: blockById.get(b.id)?.name || "(block removed)", supervisor: b.supervisor ? person(b.supervisor) : null, short: b.short,
      rooms: roomRows.filter((r) => (b.rooms || []).includes(r.id)),
    }));
    const inBlock = new Set(blocks.flatMap((b) => b.rooms.map((r) => r.id)));
    const loose = roomRows.filter((r) => !inBlock.has(r.id));
    if (loose.length) blocks.push({ id: null, name: "Rooms not in a block", supervisor: null, short: 0, rooms: loose });
    return { day: d.day, label: dayLabel(d.day), blocks };
  });
  const tally = new Map();
  const bump = (k, f) => { if (!tally.has(k)) tally.set(k, { ...person(k), invigilate: 0, supervise: 0 }); tally.get(k)[f]++; };
  for (const d of schedule.days) {
    for (const r of d.rooms || []) for (const k of r.people || []) bump(k, "invigilate");
    for (const b of d.blocks || []) if (b.supervisor) bump(b.supervisor, "supervise");
  }
  const duties = [...tally.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { inv_mode: schedule.inv_mode, sup_mode: schedule.sup_mode, days, duties, warnings: schedule.warnings || [] };
}

async function planView(pool, repo, { exam, now = Date.now() }) {
  const scope = scopeOf(exam);
  const ctx = await loadScope(pool, repo, scope, now);
  const inputs = planInputs(ctx);
  const preview = P.buildSchedule(inputs);
  const split = P.splitPeople(ctx.candidates, ctx.settings);
  const status = new Map();
  for (const p of split.pool) status.set(p.key, "pool");
  for (const p of split.supervisors) status.set(p.key, "supervisor");
  for (const p of split.left_out) status.set(p.key, p.why);
  const examName = scope.examId ? (await repo.getMainExam(pool, scope.examId))?.name || null : null;
  const stored = ctx.plan?.schedule || null;
  const fp = fingerprint({ rooms: ctx.rooms, blocks: ctx.blocks, settings: ctx.settings, days: ctx.days });
  const rooms = inputs.rooms.map((r) => {
    const g = ctx.rooms.find((x) => x.id === r.id);
    return { id: r.id, name: r.name, block_id: r.block_id, seats: g.seats != null ? Number(g.seats) : null, students: r.students, need: P.invigilatorsNeeded(r.students, ctx.settings.ratio) };
  });
  return {
    scope: { key: scope.key, exam_id: scope.examId, exam_name: examName },
    settings: ctx.settings,
    blocks: ctx.blocks.map((b) => ({
      id: b.id, name: b.name,
      supervisor: b.sup_kind && b.sup_id ? `${b.sup_kind}:${b.sup_id}` : null,
      rooms: rooms.filter((r) => r.block_id === b.id).map((r) => r.id),
    })),
    rooms,
    days: { detected: ctx.detected, typed: ctx.settings.days, used: ctx.days },
    people: ctx.candidates.map((c) => ({ key: P.keyOf(c), kind: c.kind, id: c.id, name: c.name || c.username, role: c.role, status: status.get(P.keyOf(c)) || "pool" }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name))),
    totals: {
      students: rooms.reduce((n, r) => n + r.students, 0),
      seats: rooms.reduce((n, r) => n + (r.seats || 0), 0),
      need: rooms.reduce((n, r) => n + r.need, 0),
      pool: split.pool.length, supervisors: split.supervisors.length, left_out: split.left_out.length,
    },
    warnings: preview.warnings,
    schedule: hydrate(stored, ctx),
    generated_at: ctx.plan?.generated_at || null,
    stale: !!(stored && stored.fingerprint !== fp),
  };
}

/* Only these fields can be changed; the people lists must be real accounts. */
async function saveSettings(pool, repo, { exam, body }) {
  const scope = scopeOf(exam);
  const plan = await repo.getPlan(pool, scope.key);
  const cur = P.cleanSettings(plan?.settings || {});
  const b = body && typeof body === "object" ? body : {};
  const next = { ...cur };
  for (const k of ["ratio", "inv_mode", "sup_mode", "seat_order", "days"]) if (b[k] !== undefined) next[k] = b[k];
  const known = new Set((await repo.listInvigilatorCandidates(pool)).map(P.keyOf));
  if (b.excluded !== undefined) next.excluded = P.cleanKeys(b.excluded).filter((k) => known.has(k));
  if (b.supervisors !== undefined) next.supervisors = P.cleanKeys(b.supervisors, 200).filter((k) => known.has(k));
  const st = P.cleanSettings(next);
  // someone cannot be both left out and a supervisor: the latest choice wins
  if (b.supervisors !== undefined) st.excluded = st.excluded.filter((k) => !st.supervisors.includes(k));
  else if (b.excluded !== undefined) st.supervisors = st.supervisors.filter((k) => !st.excluded.includes(k));
  await repo.savePlan(pool, scope.key, { settings: st });
  // a block's fixed supervisor must still be a supervisor
  for (const blk of (await repo.listBlocks(pool)).filter((x) => sameScope(x, scope.examId))) {
    if (blk.sup_kind && !st.supervisors.includes(`${blk.sup_kind}:${blk.sup_id}`)) await repo.updateBlock(pool, blk.id, { supervisor: null });
  }
  return planView(pool, repo, { exam });
}

/* ---------------- blocks ---------------- */
async function createBlock(pool, repo, { exam, body }) {
  const scope = scopeOf(exam);
  const name = clean(body?.name);
  if (!name) throw fail(400, "NO_NAME", "Give the block a name, e.g. Science Block.");
  const existing = (await repo.listBlocks(pool)).filter((x) => sameScope(x, scope.examId));
  if (existing.some((x) => x.name.toLowerCase() === name.toLowerCase())) throw fail(409, "DUPLICATE", "A block with that name already exists for this exam.");
  if (existing.length >= 100) throw fail(400, "TOO_MANY", "That is the most blocks one exam can have.");
  await repo.createBlock(pool, { name, main_examination_id: scope.examId, sort_order: existing.length + 1 });
  return planView(pool, repo, { exam });
}

/* body: { name?, supervisor?: "teacher:12" | null, rooms?: [room ids] } */
async function updateBlock(pool, repo, { blockId, body }) {
  const blk = await repo.getBlock(pool, blockId);
  if (!blk) throw fail(404, "NOT_FOUND", "Block not found.");
  const exam = blk.main_examination_id || "all";
  const scope = scopeOf(exam);
  const f = {};
  if (body?.name !== undefined) { const n = clean(body.name); if (!n) throw fail(400, "NO_NAME", "The block needs a name."); f.name = n; }
  if (body?.supervisor !== undefined) {
    if (!body.supervisor) f.supervisor = null;
    else {
      const [k] = P.cleanKeys([body.supervisor]);
      const st = P.cleanSettings((await repo.getPlan(pool, scope.key))?.settings || {});
      if (!k || !st.supervisors.includes(k)) throw fail(400, "NOT_SUPERVISOR", "Tick this person as a supervisor first.");
      const [kind, id] = k.split(":");
      f.supervisor = { kind, id: Number(id) };
    }
  }
  if (Object.keys(f).length) await repo.updateBlock(pool, blockId, f);
  if (Array.isArray(body?.rooms)) {
    const want = new Set(body.rooms.map(Number).filter((n) => Number.isInteger(n) && n > 0));
    const rooms = (await repo.listGroups(pool)).filter((g) => sameScope(g, scope.examId));
    for (const r of rooms) {
      if (want.has(r.id) && r.block_id !== blockId) await repo.updateGroup(pool, r.id, { block_id: blockId });
      else if (!want.has(r.id) && r.block_id === blockId) await repo.updateGroup(pool, r.id, { block_id: null });
    }
  }
  return planView(pool, repo, { exam });
}

async function deleteBlock(pool, repo, { blockId }) {
  const blk = await repo.getBlock(pool, blockId);
  if (!blk) throw fail(404, "NOT_FOUND", "Block not found.");
  await repo.deleteBlock(pool, blockId);
  return planView(pool, repo, { exam: blk.main_examination_id || "all" });
}

/* Seats per room and its block (room list on the plan screen). body: { seats?, block_id? } */
async function setRoomLayout(pool, repo, { groupId, body }) {
  const g = await repo.getGroup(pool, groupId);
  if (!g) throw fail(404, "NOT_FOUND", "Exam room not found.");
  const f = {};
  if (body?.seats !== undefined) {
    if (body.seats === null || body.seats === "") f.seats = null;
    else {
      const n = Number(body.seats);
      if (!Number.isInteger(n) || n < 0 || n > 2000) throw fail(400, "BAD_SEATS", "Seats must be a whole number from 0 to 2000.");
      f.seats = n || null;
    }
  }
  if (body?.block_id !== undefined) {
    if (!body.block_id) f.block_id = null;
    else {
      const blk = await repo.getBlock(pool, Number(body.block_id));
      if (!blk || (Number(blk.main_examination_id) || null) !== (Number(g.main_examination_id) || null)) throw fail(400, "BAD_BLOCK", "Choose a block of the same exam.");
      f.block_id = blk.id;
    }
  }
  if (Object.keys(f).length) await repo.updateGroup(pool, groupId, f);
  return planView(pool, repo, { exam: g.main_examination_id || "all" });
}

/* ---------------- seats ---------------- */
const studentOut = (s) => ({ id: s.id, name: s.name || s.username || `#${s.id}`, adm: s.admissionNo || "", assessment: s.assessmentNumber || "", cls: s.studentClass || "" });

/* body: { order: adm|assessment|class|random, source: rooms|classes|keep, classes?: [names] } */
async function allocate(pool, repo, { exam, body, seed = null }) {
  const scope = scopeOf(exam);
  const order = P.ORDERS.includes(body?.order) ? body.order : "adm";
  const source = ["rooms", "classes", "keep"].includes(body?.source) ? body.source : "keep";
  const rooms = (await repo.listGroups(pool)).filter((g) => g.is_active && sameScope(g, scope.examId));
  if (!rooms.length) throw fail(400, "NO_ROOMS", "Create the exam rooms for this exam first.");
  const blocks = (await repo.listBlocks(pool)).filter((b) => sameScope(b, scope.examId));
  const roomIds = rooms.map((r) => r.id);
  const inRooms = await repo.listRoomsStudents(pool, roomIds);
  let students;
  if (source === "classes") {
    const classes = [...new Set((Array.isArray(body?.classes) ? body.classes : []).map((c) => clean(c)).filter(Boolean))].slice(0, 200);
    if (!classes.length) throw fail(400, "NO_CLASSES", "Tick the classes that sit this exam.");
    students = (await repo.listStudentsInClasses(pool, classes)).map(studentOut);
  } else {
    const seen = new Set();
    students = inRooms.filter((s) => (seen.has(s.id) ? false : seen.add(s.id))).map(studentOut);
  }
  if (!students.length) throw fail(400, "NO_STUDENTS", source === "classes" ? "No active students in those classes." : "The rooms have no students yet. Add students, or seat whole classes.");
  const mode = source === "keep" ? "keep" : "fill";
  if (mode === "fill" && !rooms.some((r) => Number(r.seats) > 0)) throw fail(400, "NO_SEATS", "Set the number of seats for each room first.");
  const roomsIn = rooms.map((r) => ({ id: r.id, name: r.name, seats: Number(r.seats) || 0, block_id: r.block_id || null, students: inRooms.filter((s) => s.group_id === r.id).map((s) => s.id) }));
  const useSeed = seed || (Date.now() % 2147483647) || 1;
  const res = P.allocateSeats({ rooms: roomsIn, blocks, students, order, seed: useSeed, mode });
  if (mode === "fill" && res.unseated.length) {
    const seats = roomsIn.reduce((n, r) => n + r.seats, 0);
    throw fail(409, "NOT_ENOUGH_SEATS", `${students.length} students but only ${seats} seats: ${res.unseated.length} would have no seat. Add seats or rooms, then try again. Nothing was changed.`);
  }
  await repo.applySeats(pool, roomIds, res.placements, { mode });
  const plan = await repo.getPlan(pool, scope.key);
  await repo.savePlan(pool, scope.key, { settings: { ...P.cleanSettings(plan?.settings || {}), seat_order: order } });
  const view = await planView(pool, repo, { exam });
  return { ...view, seated: res.placements.length, over: res.over, skipped: res.skipped };
}

/* ---------------- schedule ---------------- */
async function generate(pool, repo, { exam, now = Date.now() }) {
  const scope = scopeOf(exam);
  const ctx = await loadScope(pool, repo, scope, now);
  if (!ctx.rooms.length) throw fail(400, "NO_ROOMS", "Create the exam rooms for this exam first.");
  // fixed mode keeps the people the office already put in each room (if they are still allowed)
  const invs = await repo.listGroupInvigilators(pool, null);
  for (const r of ctx.rooms) r._invigilators = invs.filter((i) => i.group_id === r.id).map((i) => `${i.user_kind}:${i.user_id}`);
  const inputs = planInputs(ctx);
  const plan = P.buildSchedule(inputs);
  const schedule = {
    fingerprint: fingerprint({ rooms: ctx.rooms, blocks: ctx.blocks, settings: ctx.settings, days: ctx.days }),
    inv_mode: plan.inv_mode, sup_mode: plan.sup_mode, days: plan.days, warnings: plan.warnings,
  };
  await repo.savePlan(pool, scope.key, { schedule });
  // fixed: the rooms' own invigilator lists become the schedule (the existing room access uses them);
  // rotation: the schedule decides each day, so the hand-picked lists are cleared.
  const first = plan.days[0] || { rooms: [] };
  for (const r of ctx.rooms) {
    const people = plan.inv_mode === "fixed" ? ((first.rooms.find((x) => x.id === r.id) || {}).people || []) : [];
    await repo.setGroupInvigilators(pool, r.id, people.map((k) => { const [kind, id] = k.split(":"); return { kind, id: Number(id) }; }));
  }
  return planView(pool, repo, { exam, now });
}

async function clearSchedule(pool, repo, { exam }) {
  const scope = scopeOf(exam);
  await repo.savePlan(pool, scope.key, { schedule: null });
  return planView(pool, repo, { exam });
}

/* ---------------- access that follows the schedule ---------------- */
/* Rooms this person covers on `day` from every stored schedule: as an invigilator, and as
   the supervisor of a block (all its rooms). A fixed schedule covers every day. */
async function scheduledRoomIds(pool, repo, me, day) {
  if (!me || typeof repo.listPlans !== "function") return new Set();
  const key = `${me.kind}:${me.id}`;
  const out = new Set();
  let plans;
  try { plans = await repo.listPlans(pool); } catch { return out; }
  for (const { schedule } of plans) {
    for (const d of (schedule && schedule.days) || []) {
      if (d.day && d.day !== day) continue;
      for (const r of d.rooms || []) if ((r.people || []).includes(key)) out.add(r.id);
      for (const b of d.blocks || []) if (b.supervisor === key) for (const id of b.rooms || []) out.add(id);
    }
  }
  return out;
}

/* My duties from today on (shown on the invigilator's page). */
async function myDuties(pool, repo, me, fromDay) {
  if (!me || typeof repo.listPlans !== "function") return [];
  const key = `${me.kind}:${me.id}`;
  let plans;
  try { plans = await repo.listPlans(pool); } catch { return []; }
  if (!plans.length) return [];
  const [groups, blocks] = await Promise.all([repo.listGroups(pool), repo.listBlocks(pool)]);
  const rName = (id) => groups.find((g) => g.id === id)?.name || "(room removed)";
  const bName = (id) => blocks.find((b) => b.id === id)?.name || "(block removed)";
  const out = [];
  for (const { schedule } of plans) {
    for (const d of (schedule && schedule.days) || []) {
      if (d.day && d.day < fromDay) continue;
      for (const r of d.rooms || []) if ((r.people || []).includes(key)) out.push({ day: d.day, label: dayLabel(d.day), duty: "Invigilator", place: rName(r.id), room_id: r.id });
      for (const b of d.blocks || []) if (b.supervisor === key) out.push({ day: d.day, label: dayLabel(d.day), duty: "Block supervisor", place: `${bName(b.id)} (${(b.rooms || []).map(rName).join(", ") || "no rooms"})` });
    }
  }
  return out.sort((a, b) => String(a.day || "").localeCompare(String(b.day || ""))).slice(0, 60);
}

/* ---------------- reports (sections for utils/reportExport buildReportPdf) ---------------- */
async function seatReport(pool, repo, { exam }) {
  const view = await planView(pool, repo, { exam });
  const students = await repo.listRoomsStudents(pool, view.rooms.map((r) => r.id));
  const blockName = new Map(view.blocks.map((b) => [b.id, b.name]));
  const ordered = P.roomOrder(view.rooms, view.blocks);
  const sections = [];
  for (const r of ordered) {
    const list = students.filter((s) => s.group_id === r.id).sort((a, b) => (a.seat_no ?? 1e9) - (b.seat_no ?? 1e9) || String(a.name).localeCompare(String(b.name)));
    sections.push({
      heading: `${r.name}${r.block_id && blockName.get(r.block_id) ? ` · ${blockName.get(r.block_id)}` : ""}`,
      aside: `${list.length} student${list.length === 1 ? "" : "s"}${r.seats ? ` · ${r.seats} seats` : ""}`,
      pageBreakBefore: sections.length > 0,
      text: list.length ? null : "No students in this room.",
      columns: [
        { key: "seat", header: "Seat", align: "center" }, { key: "name", header: "Name", align: "left" },
        { key: "adm", header: "Adm. no.", align: "left" }, { key: "assessment", header: "Assessment no.", align: "left" },
        { key: "cls", header: "Class", align: "left" }, { key: "sign", header: "Signature", align: "left" },
      ],
      rows: list.map((s) => ({ seat: s.seat_no != null ? String(s.seat_no) : "—", name: s.name || s.username || "", adm: s.admissionNo || "—", assessment: s.assessmentNumber || "—", cls: s.studentClass || "—", sign: "" })),
    });
  }
  return { view, title: "Seat allocation", sections, rooms: ordered.length, students: students.length };
}

async function scheduleReport(pool, repo, { exam }) {
  const view = await planView(pool, repo, { exam });
  if (!view.schedule) throw fail(400, "NO_SCHEDULE", "Make the invigilation schedule first.");
  const sections = [];
  for (const d of view.schedule.days) {
    const rows = [];
    for (const b of d.blocks) {
      b.rooms.forEach((r, i) => rows.push({
        block: i === 0 ? b.name : "", supervisor: i === 0 ? (b.supervisor ? b.supervisor.name : (b.id ? "— none —" : "")) : "",
        room: r.name, students: String(r.students), invigilators: r.invigilators.map((x) => x.name).join(", ") + (r.short ? `${r.invigilators.length ? "; " : ""}${r.short} more needed` : ""),
      }));
    }
    sections.push({
      heading: d.label, pageBreakBefore: sections.length > 0,
      text: rows.length ? null : "No rooms.",
      columns: [
        { key: "block", header: "Block", align: "left" }, { key: "supervisor", header: "Supervisor", align: "left" },
        { key: "room", header: "Room", align: "left" }, { key: "students", header: "Students", align: "center" },
        { key: "invigilators", header: "Invigilators", align: "left" },
      ],
      rows,
    });
  }
  if (view.schedule.duties.length) {
    sections.push({
      heading: "Duties per person", pageBreakBefore: sections.length > 2,
      columns: [{ key: "name", header: "Name", align: "left" }, { key: "inv", header: "Invigilation", align: "center" }, { key: "sup", header: "Supervision", align: "center" }],
      rows: view.schedule.duties.map((p) => ({ name: p.name, inv: String(p.invigilate), sup: String(p.supervise) })),
    });
  }
  sections.push({ signatures: ["Examinations officer", "Principal"] });
  const modes = `Invigilators: ${view.schedule.inv_mode === "rotation" ? "rotate daily" : "fixed"} · Supervisors: ${view.schedule.sup_mode === "rotation" ? "rotate daily" : "fixed"} · 1 invigilator per ${view.settings.ratio} students`;
  return { view, title: "Invigilation schedule", subtitle: modes, sections };
}

module.exports = {
  scopeOf, detectDays, dayLabel, planView, saveSettings, createBlock, updateBlock, deleteBlock, setRoomLayout,
  allocate, generate, clearSchedule, scheduledRoomIds, myDuties, seatReport, scheduleReport,
};
