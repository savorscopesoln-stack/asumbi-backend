/* =========================================================================
   DASHBOARD STATS (update 34)
   Pure helpers behind routes/dashboards.js — no database here, so every
   number on the Student, Teacher and Admin dashboards can be unit-tested.
========================================================================= */

const round1 = (n) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : null);
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const normClass = (c) => String(c || "").trim().replace(/\s+/g, " ").toUpperCase();
const parseList = (v) => {
  if (Array.isArray(v)) return v;
  try { const a = JSON.parse(v || "[]"); return Array.isArray(a) ? a : []; } catch { return []; }
};
const sessionHasClass = (classes, cls) => parseList(classes).some((c) => c === "*" || normClass(c) === normClass(cls));

/* Percentage bands used by every grade-spread chart (independent of each school's grading scale). */
const BANDS = [
  { key: "0-39", min: 0, max: 39.999 },
  { key: "40-49", min: 40, max: 49.999 },
  { key: "50-59", min: 50, max: 59.999 },
  { key: "60-69", min: 60, max: 69.999 },
  { key: "70-79", min: 70, max: 79.999 },
  { key: "80-100", min: 80, max: 1000 },
];
function bandCounts(percentages) {
  const out = BANDS.map((b) => ({ band: b.key, count: 0 }));
  for (const p of percentages || []) {
    const v = Number(p);
    if (!Number.isFinite(v)) continue;
    const i = BANDS.findIndex((b) => v >= b.min && v <= b.max);
    out[i < 0 ? 0 : i].count += 1;
  }
  return out;
}

/* ISO date (YYYY-MM-DD) in East Africa Time. */
function eatDate(d) {
  const t = d instanceof Date ? d : new Date(d);
  if (!Number.isFinite(t.getTime())) return null;
  return new Date(t.getTime() + 3 * 3600000).toISOString().slice(0, 10);
}
/* Monday of the week (EAT) as YYYY-MM-DD. */
function weekStart(iso) {
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(d.getTime())) return null;
  const dow = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}
function lastDays(n, now = new Date()) {
  const out = [];
  const today = eatDate(now);
  const base = new Date(`${today}T00:00:00Z`);
  for (let i = n - 1; i >= 0; i--) { const d = new Date(base); d.setUTCDate(d.getUTCDate() - i); out.push(d.toISOString().slice(0, 10)); }
  return out;
}
function lastMonths(n, now = new Date()) {
  const out = [];
  const t = new Date(`${eatDate(now)}T00:00:00Z`);
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - i, 1));
    out.push(d.toISOString().slice(0, 7));
  }
  return out;
}
const sessionClosed = (s, now = new Date()) => !!s.closed_at || (s.closes_at && Date.parse(s.closes_at) < now.getTime());
const sessionDateOf = (s) => (s.session_date instanceof Date ? s.session_date.toISOString().slice(0, 10) : String(s.session_date || "").slice(0, 10));

/* One student's attendance from the check-in register.
   sessions: [{id, session_date, classes, closes_at, closed_at}], checkins: [{session_id, status}].
   Absent = a closed session for the student's class with no check-in. Rate = (present + late) / (present + late + absent). */
function studentAttendance(sessions, checkins, className, now = new Date()) {
  const bySession = new Map((checkins || []).map((c) => [Number(c.session_id), String(c.status || "present").toLowerCase()]));
  const tally = { present: 0, late: 0, excused: 0, absent: 0 };
  const weeks = new Map();
  for (const s of sessions || []) {
    const mine = sessionHasClass(s.classes, className) || bySession.has(Number(s.id));
    if (!mine) continue;
    let st = bySession.get(Number(s.id));
    if (!st) { if (!sessionClosed(s, now)) continue; st = "absent"; }
    if (!(st in tally)) st = "present";
    tally[st] += 1;
    const w = weekStart(sessionDateOf(s));
    if (!w) continue;
    if (!weeks.has(w)) weeks.set(w, { week: w, present: 0, late: 0, excused: 0, absent: 0 });
    weeks.get(w)[st] += 1;
  }
  const counted = tally.present + tally.late + tally.absent;
  const rate = counted ? round1(((tally.present + tally.late) / counted) * 100) : null;
  const weekly = [...weeks.values()].sort((a, b) => a.week.localeCompare(b.week)).map((w) => {
    const c = w.present + w.late + w.absent;
    return { ...w, rate: c ? round1(((w.present + w.late) / c) * 100) : null };
  });
  return { ...tally, sessions: counted + tally.excused, rate, weekly };
}

/* Attendance of a group of classes, per day.
   classSize: Map(normClass -> active students). checkins: [{session_id, status, studentClass}].
   onlyClasses: optional Set(normClass) to limit the count (a teacher's classes). */
function groupAttendanceByDay(sessions, checkins, classSize, days, { onlyClasses = null, now = new Date() } = {}) {
  const out = new Map((days || []).map((d) => [d, { date: d, expected: 0, present: 0, late: 0, sessions: 0 }]));
  const want = (k) => !onlyClasses || onlyClasses.has(k);
  const sById = new Map();
  for (const s of sessions || []) {
    const d = sessionDateOf(s);
    if (!out.has(d) || !sessionClosed(s, now)) continue;
    const list = parseList(s.classes);
    const keys = list.includes("*") ? [...classSize.keys()] : list.map(normClass);
    const mine = keys.filter(want);
    if (!mine.length) continue;
    sById.set(Number(s.id), { d, keys: new Set(mine) });
    const row = out.get(d);
    row.sessions += 1;
    for (const k of mine) row.expected += num(classSize.get(k));
  }
  for (const c of checkins || []) {
    const s = sById.get(Number(c.session_id));
    if (!s || !s.keys.has(normClass(c.studentClass))) continue;
    const st = String(c.status || "").toLowerCase();
    if (st === "present") out.get(s.d).present += 1;
    else if (st === "late") out.get(s.d).late += 1;
  }
  return [...out.values()].map((r) => ({ ...r, rate: r.expected ? Math.min(100, round1(((r.present + r.late) / r.expected) * 100)) : null }));
}

/* Subject table for a student: [{subjectName, code, percentage, at}] -> [{subject, code, avg, last, prev, change, count}] (sorted by code, then name). */
function subjectSummary(rows) {
  const by = new Map();
  for (const r of rows || []) {
    const key = String(r.subjectName || r.subject || "").trim();
    if (!key) continue;
    if (!by.has(key)) by.set(key, { subject: key, code: r.code || r.subjectCode || null, list: [] });
    const p = Number(r.percentage);
    if (Number.isFinite(p)) by.get(key).list.push({ p, at: r.at ? Date.parse(r.at) || 0 : 0 });
  }
  const out = [...by.values()].map((x) => {
    const sorted = x.list.sort((a, b) => a.at - b.at);
    const avg = sorted.length ? sorted.reduce((s, v) => s + v.p, 0) / sorted.length : null;
    const last = sorted.length ? sorted[sorted.length - 1].p : null;
    const prev = sorted.length > 1 ? sorted[sorted.length - 2].p : null;
    return { subject: x.subject, code: x.code, avg: round1(avg), last: round1(last), prev: round1(prev), change: prev === null || last === null ? null : round1(last - prev), count: sorted.length };
  });
  const codeNum = (c) => { const n = parseInt(String(c || "").replace(/\D+/g, ""), 10); return Number.isFinite(n) ? n : Infinity; };
  return out.sort((a, b) => (codeNum(a.code) - codeNum(b.code)) || a.subject.localeCompare(b.subject));
}

/* Daily money series: rows [{day, amount}] -> one entry per day in `days` (0 when nothing). */
function dailySeries(rows, days, key = "amount") {
  const m = new Map();
  for (const r of rows || []) { const d = r.day instanceof Date ? r.day.toISOString().slice(0, 10) : String(r.day || "").slice(0, 10); m.set(d, num(m.get(d)) + num(r[key])); }
  return (days || []).map((d) => ({ date: d, [key]: Math.round(num(m.get(d)) * 100) / 100 }));
}
function monthlySeries(rows, months, key = "amount") {
  const m = new Map();
  for (const r of rows || []) { const k = String(r.month || "").slice(0, 7); m.set(k, num(m.get(k)) + num(r[key])); }
  return (months || []).map((mo) => ({ month: mo, [key]: Math.round(num(m.get(mo)) * 100) / 100 }));
}

/* Merge recent activity lists into one feed, newest first. */
function mergeActivity(lists, limit = 12) {
  return [].concat(...(lists || []).map((l) => l || []))
    .filter((x) => x && x.at)
    .map((x) => ({ ...x, at: new Date(x.at).toISOString() }))
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, limit);
}

const hasPage = (user, page) => {
  const role = String(user?.role || "").toLowerCase();
  if (role === "admin") return true;
  return ["sub_admin", "sub_admin_2", "module_admin"].includes(role) && Array.isArray(user?.permissions) && user.permissions.includes(page);
};

module.exports = {
  round1, num, normClass, parseList, sessionHasClass, BANDS, bandCounts, eatDate, weekStart, lastDays, lastMonths,
  sessionClosed, studentAttendance, groupAttendanceByDay, subjectSummary, dailySeries, monthlySeries, mergeActivity, hasPage,
};
