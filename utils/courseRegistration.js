/* =========================================================================
   COURSE BULLETIN AND REGISTRATION  (multi-course institutions)
   Pure helpers, no database. The office publishes course offerings in the
   academic bulletin, each with fixed weekly meetings (day + start + end +
   venue). Students register for the courses they want; registration is
   refused when:
     - registration is closed (or outside its dates);
     - the course is full (capacity);
     - one of its meetings overlaps a meeting of a course already taken;
     - the course is limited to some classes / programmes and the student's
       class is not one of them;
     - it would take the student over the credit limit.
   The student's personal timetable is the meetings of the courses taken.
========================================================================= */

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const CODE_RE = /^[A-Za-z0-9 ._/-]{1,30}$/;

const str = (v, max) => String(v == null ? "" : v).trim().slice(0, max);
const mins = (t) => { const m = TIME_RE.exec(String(t || "")); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };

/* Two meetings overlap when they share a day and their times cross (touching ends do not clash). */
const overlaps = (a, b) => a.day === b.day && mins(a.start) < mins(b.end) && mins(b.start) < mins(a.end);

/* Pure: clean one offering from the admin form. -> { ok, value } | { ok:false, message } */
function validateOffering(body) {
  const b = body && typeof body === "object" ? body : {};
  const code = str(b.code, 30);
  const title = str(b.title, 160);
  if (!CODE_RE.test(code)) return { ok: false, message: "Enter a course code (letters, digits, . _ / -)." };
  if (!title) return { ok: false, message: "Enter the course title." };
  const capacity = b.capacity === "" || b.capacity == null ? null : Number.parseInt(b.capacity, 10);
  if (capacity !== null && (!Number.isInteger(capacity) || capacity < 1 || capacity > 5000)) return { ok: false, message: "Capacity must be a whole number from 1 to 5000, or empty for no limit." };
  const credits = b.credits === "" || b.credits == null ? 0 : Number(b.credits);
  if (!Number.isFinite(credits) || credits < 0 || credits > 60) return { ok: false, message: "Credits must be from 0 to 60." };
  const meetings = Array.isArray(b.meetings) ? b.meetings : [];
  if (!meetings.length) return { ok: false, message: "Add at least one weekly meeting." };
  if (meetings.length > 14) return { ok: false, message: "At most 14 meetings a week." };
  const clean = [];
  for (const m of meetings) {
    const day = DAYS.includes(m && m.day) ? m.day : null;
    const start = str(m && m.start, 5), end = str(m && m.end, 5);
    if (!day) return { ok: false, message: "Each meeting needs a day." };
    if (mins(start) == null || mins(end) == null) return { ok: false, message: "Meeting times must look like 08:00." };
    if (mins(end) <= mins(start)) return { ok: false, message: `${day} ${start}: the meeting must end after it starts.` };
    clean.push({ day, start, end, venue: str(m.venue, 80), kind: str(m.kind, 20) || "Lecture" });
  }
  for (let i = 0; i < clean.length; i++) for (let j = i + 1; j < clean.length; j++) {
    if (overlaps(clean[i], clean[j])) return { ok: false, message: `Two meetings of this course overlap (${clean[i].day} ${clean[i].start}).` };
  }
  const classes = [...new Set((Array.isArray(b.classes) ? b.classes : []).map((c) => str(c, 80)).filter(Boolean))].slice(0, 100);
  const toInt = (v) => { const n = Number.parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };
  return {
    ok: true,
    value: {
      code: code.toUpperCase(), title, credits, capacity, meetings: clean, classes,
      teacherId: toInt(b.teacherId), subjectId: toInt(b.subjectId),
      period: str(b.period, 40), description: str(b.description, 600), active: b.active !== false,
    },
  };
}

/* Pure: does `offering` clash with any of `taken`? -> [{ code, title, day, start, end }] */
function findClashes(offering, taken) {
  const out = [];
  for (const other of taken || []) {
    if (String(other.id) === String(offering.id)) continue;
    for (const a of offering.meetings || []) for (const b of other.meetings || []) {
      if (overlaps(a, b)) out.push({ code: other.code, title: other.title, day: a.day, start: b.start, end: b.end });
    }
  }
  return out;
}

/* Pure: the clashes inside a set of offerings (for the admin bulletin check). -> [{a, b, day}] */
function bulletinClashes(offerings, sharedStudents) {
  const out = [];
  for (let i = 0; i < offerings.length; i++) for (let j = i + 1; j < offerings.length; j++) {
    const a = offerings[i], b = offerings[j];
    const sameTeacher = a.teacherId && a.teacherId === b.teacherId;
    const shared = sharedStudents ? sharedStudents(a.id, b.id) : 0;
    const sameVenue = (x, y) => x.venue && y.venue && x.venue.toLowerCase() === y.venue.toLowerCase();
    for (const x of a.meetings) for (const y of b.meetings) {
      if (!overlaps(x, y)) continue;
      const why = [sameTeacher && "same lecturer", sameVenue(x, y) && "same venue", shared && `${shared} student(s) in both`].filter(Boolean);
      if (why.length) out.push({ a: a.code, b: b.code, day: x.day, start: x.start, why: why.join(", ") });
    }
  }
  return out;
}

/* Pure: can this student register? -> { ok } | { ok:false, message, clashes? } */
function canRegister({ offering, taken, settings, studentClass, registeredCount, now = new Date() }) {
  const s = settings || {};
  if (!offering || !offering.active) return { ok: false, message: "This course is not open for registration." };
  if (!s.registrationOpen) return { ok: false, message: "Course registration is closed." };
  const day = now.toISOString().slice(0, 10);
  if (s.opensOn && day < s.opensOn) return { ok: false, message: `Registration opens on ${s.opensOn}.` };
  if (s.closesOn && day > s.closesOn) return { ok: false, message: `Registration closed on ${s.closesOn}.` };
  if ((taken || []).some((t) => String(t.id) === String(offering.id))) return { ok: false, message: "You are already registered for this course." };
  if (offering.classes && offering.classes.length) {
    const mine = String(studentClass || "").trim().toLowerCase();
    if (!offering.classes.some((c) => c.toLowerCase() === mine)) return { ok: false, message: "This course is not offered to your class or programme." };
  }
  if (offering.capacity && registeredCount >= offering.capacity) return { ok: false, message: "This course is full." };
  const maxCredits = Number(s.maxCredits) || 0;
  if (maxCredits) {
    const credits = (taken || []).reduce((a, t) => a + (Number(t.credits) || 0), 0) + (Number(offering.credits) || 0);
    if (credits > maxCredits) return { ok: false, message: `That would take you to ${credits} credits; the limit is ${maxCredits}.` };
  }
  const maxCourses = Number(s.maxCourses) || 0;
  if (maxCourses && (taken || []).length >= maxCourses) return { ok: false, message: `You may register for at most ${maxCourses} courses.` };
  const clashes = findClashes(offering, taken);
  if (clashes.length) {
    const c = clashes[0];
    return { ok: false, message: `Clashes with ${c.code} ${c.title} on ${c.day} ${c.start}–${c.end}.`, clashes };
  }
  return { ok: true };
}

/* Pure: bulletin settings from the admin form. */
function cleanBulletinSettings(b) {
  const x = b && typeof b === "object" ? b : {};
  const date = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);
  const n = (v, max) => { const k = Number.parseInt(v, 10); return Number.isInteger(k) && k > 0 ? Math.min(k, max) : 0; };
  return {
    registrationOpen: x.registrationOpen === true,
    opensOn: date(x.opensOn), closesOn: date(x.closesOn),
    maxCredits: n(x.maxCredits, 200), maxCourses: n(x.maxCourses, 30),
    allowDrop: x.allowDrop !== false,
    period: str(x.period, 40),
    days: (Array.isArray(x.days) ? x.days : DAYS.slice(0, 5)).filter((d) => DAYS.includes(d)),
    dayStart: mins(x.dayStart) != null ? x.dayStart : "07:00",
    dayEnd: mins(x.dayEnd) != null ? x.dayEnd : "18:00",
  };
}

/* Pure: a student's week from the courses taken. -> [{ day, start, end, code, title, venue, kind }] sorted */
function personalTimetable(taken) {
  const rows = [];
  for (const o of taken || []) for (const m of o.meetings || []) rows.push({ day: m.day, start: m.start, end: m.end, code: o.code, title: o.title, venue: m.venue, kind: m.kind });
  return rows.sort((a, b) => DAYS.indexOf(a.day) - DAYS.indexOf(b.day) || mins(a.start) - mins(b.start));
}

module.exports = { DAYS, mins, overlaps, validateOffering, findClashes, bulletinClashes, canRegister, cleanBulletinSettings, personalTimetable };
