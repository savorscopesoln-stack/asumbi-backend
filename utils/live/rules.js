/* =========================================================================
   LIVE CLASSES — pure rules (update 35)
   No database, no network: every money, access and schedule decision lives here
   so it is tested without SQL Server (tests/u35LiveClasses.test.js).

   Two kinds of classroom:
     scope "school"  a school teacher teaches their own students. Free. Needs the
                     school's "live" module (bought from Doravo). Who may join is
                     decided by the audience (classes / picked students).
     scope "public"  a teacher sells a class to anyone (public learners or students
                     of any school). The teacher sets the price; Doravo keeps
                     commissionPct (default 20 %) and pays the rest monthly.

   Media is never stored: the video goes teacher -> LiveKit relay -> students.
   Only small things are kept: notes the teacher uploads, attendance, and the
   class recap (final board pages + chat text) saved when the class ends.
========================================================================= */
const MR = require("../market/rules");

const BILLING = ["once", "monthly", "session"];
const BILLING_TEXT = { once: "one payment for the whole class", monthly: "per month (30 days)", session: "per lesson" };
const LEVELS = ["Lower Primary", "Upper Primary", "Junior School", "Senior School", "Form 1-4", "College / TVET", "University", "Adults / Professional", "Other"];
const ROOM_STATUS = ["draft", "open", "closed", "suspended"];
const SESSION_STATUS = ["scheduled", "live", "ended", "cancelled"];
const COLORS = ["#8B1E2D", "#1D4ED8", "#047857", "#7C3AED", "#B45309", "#0F766E", "#BE185D", "#334155"];

const DEFAULT_SETTINGS = {
  commissionPct: 20, // decided by the owner: teacher 80 % / Doravo 20 %
  holdDays: 3,       // refund window before a sale becomes payable
  minPayout: 500,    // paid monthly once the balance is at least this
  minPrice: 50,
  maxPrice: 50000,
  maxSeats: 500,
  trialDefault: true,
  earlyJoinMin: 15,  // students may wait in the lobby this long before the start
};
const LIMITS = { titleMax: 120, descMax: 3000, noteBytes: 15 * 1024 * 1024, roomNoteBytes: 80 * 1024 * 1024, notesPerRoom: 40,
  recapBytes: 2 * 1024 * 1024, maxDuration: 300, minDuration: 10, sessionsPerRoom: 200, audienceClasses: 60, audienceStudents: 400 };
const NOTE_TYPES = {
  "application/pdf": "pdf", "image/png": "image", "image/jpeg": "image", "image/webp": "image", "image/gif": "image",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "file",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "file",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "file",
  "text/plain": "file",
};

const str = (v, max = 500) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
const text = (v, max = 3000) => String(v == null ? "" : v).replace(/\r/g, "").trim().slice(0, max);
const int = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= lo && n <= hi ? n : d; };
const money = MR.money;
const msisdn = MR.msisdn;
const split = MR.split;
const addDays = MR.addDays;
const err = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

function mergeSettings(saved) {
  const s = { ...DEFAULT_SETTINGS };
  const src = saved && typeof saved === "object" ? saved : {};
  const num = (k, lo, hi) => { const n = Number(src[k]); if (Number.isFinite(n) && n >= lo && n <= hi) s[k] = Math.round(n * 100) / 100; };
  num("commissionPct", 0, 90); num("holdDays", 0, 60); num("minPayout", 0, 100000); num("minPrice", 10, 100000); num("maxPrice", 10, 1000000);
  num("maxSeats", 2, 5000); num("earlyJoinMin", 0, 120);
  if (typeof src.trialDefault === "boolean") s.trialDefault = src.trialDefault;
  if (s.maxPrice < s.minPrice) s.maxPrice = s.minPrice;
  s.holdDays = Math.round(s.holdDays); s.maxSeats = Math.round(s.maxSeats); s.earlyJoinMin = Math.round(s.earlyJoinMin);
  return s;
}

/* ---------------- identities ----------------
   member key  L:<learnerId>              public learner account
               S:<tenant>:<studentId>     a school's student
   host key    T:<tenant>:<teacherId>     a school teacher
               C:<contributorId>          an independent teacher (Doravo creator account)
               A:<tenant>:<userId>        a school office account (observer only)          */
const tenantKey = (t) => String(t || "default").toLowerCase().replace(/[^a-z0-9_.-]/g, "").slice(0, 64) || "default";
function memberKey(who) {
  if (!who) return null;
  if (who.kind === "learner" && Number.isInteger(who.id)) return `L:${who.id}`;
  if (who.kind === "student" && Number.isInteger(who.id)) return `S:${tenantKey(who.tenant)}:${who.id}`;
  if (who.kind === "teacher" && Number.isInteger(who.id)) return `T:${tenantKey(who.tenant)}:${who.id}`;
  if (who.kind === "contributor" && Number.isInteger(who.id)) return `C:${who.id}`;
  if (who.kind === "office" && Number.isInteger(who.id)) return `A:${tenantKey(who.tenant)}:${who.id}`;
  return null;
}
function parseKey(key) {
  const m = /^([LSTCA]):(?:([a-z0-9_.-]{1,64}):)?(\d{1,10})$/.exec(String(key || ""));
  if (!m) return null;
  const kind = { L: "learner", S: "student", T: "teacher", C: "contributor", A: "office" }[m[1]];
  const needsTenant = ["S", "T", "A"].includes(m[1]);
  if (needsTenant !== !!m[2]) return null;
  return { kind, tenant: m[2] || null, id: Number(m[3]) };
}

/* ---------------- room input ---------------- */
function cleanAudience(a) {
  const src = a && typeof a === "object" ? a : {};
  const classes = [...new Set((Array.isArray(src.classes) ? src.classes : []).map((c) => str(c, 80).toUpperCase()).filter(Boolean))].slice(0, LIMITS.audienceClasses);
  const studentIds = [...new Set((Array.isArray(src.studentIds) ? src.studentIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, LIMITS.audienceStudents);
  return { classes, studentIds };
}
function cleanRoomSettings(s) {
  const src = s && typeof s === "object" ? s : {};
  return {
    chat: src.chat !== false,
    studentsDraw: src.studentsDraw === true,
    notesDownload: src.notesDownload !== false,
    studentCams: src.studentCams === true,   // students may switch on their own camera; the microphone still needs the teacher's invite
    lobbyMusic: false,
  };
}
/* The optional LMS link of a school classroom: which LMS course (and lesson) this classroom
   belongs to. Titles are snapshots for display; the ids are the link. Public classes have no LMS. */
function cleanLmsLink(body, scope) {
  const b = body && typeof body === "object" ? body : {};
  const src = b.lms && typeof b.lms === "object" ? b.lms : b;
  const pos = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
  if (scope !== "school") return { lms: { courseId: null, lessonId: null, courseTitle: "", lessonTitle: "" }, problems: [] };
  const lms = {
    courseId: pos(src.lmsCourseId != null ? src.lmsCourseId : src.courseId),
    lessonId: pos(src.lmsLessonId != null ? src.lmsLessonId : src.lessonId),
    courseTitle: str(src.lmsCourseTitle != null ? src.lmsCourseTitle : src.courseTitle, 200),
    lessonTitle: str(src.lmsLessonTitle != null ? src.lmsLessonTitle : src.lessonTitle, 200),
  };
  const problems = [];
  if (lms.lessonId && !lms.courseId) problems.push("Choose the LMS course first, then the lesson it belongs to.");
  if (lms.lessonId && lms.courseId && !lms.lessonTitle) problems.push("Choose the LMS lesson for this classroom.");
  return { lms, problems };
}
/* Which sources a student may publish, from the teacher's media grants.
   The camera is the student's own switch (when the classroom allows student cameras);
   the microphone is granted/revoked by the teacher. Pure, so the routes and tests share it. */
function mediaSources(room, { mic = false, cam = false } = {}) {
  const camsOn = !!(room && room.settings && room.settings.studentCams);
  const out = [];
  if (mic) out.push("microphone");
  if (cam && camsOn) out.push("camera");
  return out;
}
const studentsMaySelfCamera = (room, role) => role === "member" && !!(room && room.settings && room.settings.studentCams);
/* Returns { room, problems[] }. scope decides which fields matter. */
function cleanRoom(body, { scope, settings = DEFAULT_SETTINGS } = {}) {
  const b = body && typeof body === "object" ? body : {};
  const problems = [];
  const room = {
    title: str(b.title, LIMITS.titleMax),
    subject: str(b.subject, 80),
    level: LEVELS.includes(b.level) ? b.level : (str(b.level, 40) || "Other"),
    curriculum: str(b.curriculum, 40),
    description: text(b.description, LIMITS.descMax),
    color: COLORS.includes(b.color) ? b.color : COLORS[0],
    settings: cleanRoomSettings(b.settings),
  };
  const link = cleanLmsLink(b, scope);
  room.lms = link.lms;
  problems.push(...link.problems);
  if (room.title.length < 4) problems.push("Give the class a title (at least 4 letters).");
  if (!room.subject) problems.push("Choose the subject.");
  if (scope === "school") {
    room.audience = cleanAudience(b.audience);
    if (!room.audience.classes.length && !room.audience.studentIds.length) problems.push("Choose at least one class or student who may join.");
    room.price = 0; room.billing = "once"; room.maxSeats = int(b.maxSeats, 2, settings.maxSeats, settings.maxSeats); room.trialFree = false;
  } else {
    room.audience = { classes: [], studentIds: [] };
    const price = money(b.price);
    room.price = price > 0 ? price : 0;
    room.billing = BILLING.includes(b.billing) ? b.billing : "once";
    room.maxSeats = int(b.maxSeats, 2, settings.maxSeats, Math.min(100, settings.maxSeats));
    room.trialFree = room.price > 0 && (b.trialFree === undefined ? !!settings.trialDefault : !!b.trialFree);
    if (room.price > 0 && room.price < settings.minPrice) problems.push(`The lowest price is KSh ${settings.minPrice} (or make the class free).`);
    if (room.price > settings.maxPrice) problems.push(`The highest price is KSh ${settings.maxPrice}.`);
    if (room.description.length < 40) problems.push("Describe the class in at least 40 letters: what learners will be able to do afterwards.");
  }
  return { room, problems };
}

function cleanSession(body, { now = new Date(), allowPast = false } = {}) {
  const b = body && typeof body === "object" ? body : {};
  const problems = [];
  const startsAt = b.startsAt ? new Date(b.startsAt) : null;
  const s = { title: str(b.title, LIMITS.titleMax), startsAt, durationMin: int(b.durationMin, LIMITS.minDuration, LIMITS.maxDuration, 60) };
  if (!startsAt || Number.isNaN(startsAt.getTime())) problems.push("Choose the date and time of the lesson.");
  else if (!allowPast && startsAt.getTime() < now.getTime() - 5 * 60000) problems.push("The lesson time has already passed.");
  else if (startsAt.getTime() > now.getTime() + 400 * 86400000) problems.push("Lessons can be planned up to a year ahead.");
  return { session: s, problems };
}

/* Weekly repeat: the same weekday/time for n weeks (max 26). */
function repeatWeekly(startsAt, weeks) {
  const w = Math.round(Number(weeks));
  const n = Number.isFinite(w) ? Math.min(26, Math.max(1, w)) : 1;
  const first = new Date(startsAt);
  return Array.from({ length: n }, (_, i) => new Date(first.getTime() + i * 7 * 86400000));
}

/* ---------------- access ---------------- */
const accessLive = (a, now = new Date()) => !!a && a.status === "active" && (!a.expires_at || new Date(a.expires_at) > now);

/* Who is this viewer in this room?  -> "host" | "observer" | "member" | null
   viewer: { kind, tenant, id, classes?: [className], isCohost? }
   access: the viewer's live_access rows for this room (public rooms). */
function roleInRoom(room, viewer, access = [], session = null, now = new Date()) {
  if (!room || !viewer) return null;
  const t = tenantKey(viewer.tenant);
  if (room.status === "suspended") return null;
  if (room.scope === "school") {
    if (tenantKey(room.tenant) !== t) return null;
    if (viewer.kind === "teacher" && (viewer.id === room.teacher_id || (room.cohosts || []).includes(viewer.id))) return "host";
    if (viewer.kind === "office") return "observer";
    if (viewer.kind === "teacher") return "observer";
    if (viewer.kind === "student") {
      const aud = room.audience || { classes: [], studentIds: [] };
      if ((aud.studentIds || []).includes(viewer.id)) return "member";
      const cls = String(viewer.className || "").trim().toUpperCase();
      if (cls && (aud.classes || []).includes(cls)) return "member";
    }
    return null;
  }
  // public
  if (viewer.kind === "contributor" && viewer.id === room.contributor_id) return "host";
  if (viewer.kind === "teacher" && room.contributor_id && viewer.contributorId === room.contributor_id) return "host";
  if (!["learner", "student"].includes(viewer.kind)) return null;
  const ok = (access || []).some((a) => accessLive(a, now) && (a.session_id == null || (session && a.session_id === session.id)));
  return ok ? "member" : null;
}

/* Can this person enter this lesson right now? -> { ok, reason, role } */
function joinDecision({ room, session, role, now = new Date(), settings = DEFAULT_SETTINGS, alreadyIn = false }) {
  if (!room || !session) return { ok: false, reason: "This lesson does not exist." };
  if (!role) return { ok: false, reason: room.scope === "public" ? "Enrol in this class first." : "This lesson is not for your class." };
  if (session.status === "cancelled") return { ok: false, reason: "The teacher cancelled this lesson." };
  if (session.status === "ended") return { ok: false, reason: "This lesson has ended. Open the recap instead." };
  if (role === "host") return { ok: true, role };
  if (session.status !== "live") {
    const opensAt = new Date(new Date(session.starts_at).getTime() - settings.earlyJoinMin * 60000);
    return { ok: false, waiting: now >= opensAt, reason: now >= opensAt ? "The teacher has not started yet. This page will open the lesson when they do." : "This lesson has not opened yet." };
  }
  if (session.locked && !alreadyIn) return { ok: false, reason: "The teacher locked the lesson. Ask them to unlock it." };
  return { ok: true, role };
}

/* What a payment buys. -> { sessionId|null, expiresAt|null } */
function grantFor(room, { sessionId = null, currentExpiry = null, paidAt = new Date() } = {}) {
  if (room.billing === "session") return { sessionId, expiresAt: null };
  if (room.billing === "monthly") {
    const base = currentExpiry && new Date(currentExpiry) > paidAt ? new Date(currentExpiry) : new Date(paidAt);
    return { sessionId: null, expiresAt: addDays(base, 30) };
  }
  return { sessionId: null, expiresAt: null };
}

/* Checks before an M-Pesa prompt is sent. */
function purchaseProblem({ room, session = null, access = [], seatsTaken = 0, now = new Date() }) {
  if (!room || room.scope !== "public" || room.status !== "open") return "This class is not open for enrolment.";
  if (!(Number(room.price) > 0)) return "This class is free. Use Enrol instead.";
  if (room.billing === "session") {
    if (!session || session.room_id !== room.id) return "Choose the lesson you are paying for.";
    if (["ended", "cancelled"].includes(session.status)) return "That lesson is over. Choose an upcoming one.";
    if (access.some((a) => accessLive(a, now) && (a.session_id === session.id || a.session_id == null))) return "You already have this lesson.";
    return null;
  }
  if (room.billing === "once" && access.some((a) => accessLive(a, now) && a.session_id == null && a.source !== "trial")) return "You are already enrolled.";
  const enrolled = access.some((a) => accessLive(a, now) && a.session_id == null);
  if (!enrolled && seatsTaken >= room.max_seats) return "This class is full.";
  return null;
}

function trialProblem({ room, session, access = [], everTrial = false, now = new Date() }) {
  if (!room || room.scope !== "public" || room.status !== "open" || !room.trial_free) return "This class has no free trial lesson.";
  if (everTrial) return "You already used your free trial lesson for this class.";
  if (!session || session.room_id !== room.id || ["ended", "cancelled"].includes(session.status)) return "Choose an upcoming lesson for your free trial.";
  if (access.some((a) => accessLive(a, now))) return "You already have access.";
  return null;
}

/* ---------------- attendance ---------------- */
/* A heartbeat every ~30 s. A gap longer than 90 s is not counted (the student left). */
function heartbeatSeconds(lastSeen, now = new Date(), maxGapSec = 90) {
  if (!lastSeen) return 0;
  const gap = Math.round((now.getTime() - new Date(lastSeen).getTime()) / 1000);
  return gap > 0 && gap <= maxGapSec ? gap : 0;
}
function attendanceSummary(rows, durationMin) {
  const list = (rows || []).filter((r) => r.role !== "host");
  const full = Math.max(1, (Number(durationMin) || 60) * 60);
  const out = list.map((r) => {
    const pct = Math.min(100, Math.round((Number(r.seconds || 0) / full) * 100));
    return { memberKey: r.member_key, name: r.member_name || "", minutes: Math.round(Number(r.seconds || 0) / 60), pct,
      status: pct >= 75 ? "present" : pct >= 25 ? "partly" : "brief", joins: r.joins || 1, firstJoin: r.first_join || null, lastSeen: r.last_seen || null };
  }).sort((a, b) => b.minutes - a.minutes || a.name.localeCompare(b.name));
  const avg = out.length ? Math.round(out.reduce((s, r) => s + r.pct, 0) / out.length) : 0;
  return { rows: out, count: out.length, present: out.filter((r) => r.status === "present").length, avgPct: avg };
}

/* ---------------- recap (saved when the class ends) ---------------- */
function cleanRecap(r) {
  const src = r && typeof r === "object" ? r : {};
  const boards = (Array.isArray(src.boards) ? src.boards : []).slice(0, 60).map((b) => ({
    key: str(b && b.key, 60), label: str(b && b.label, 120),
    noteId: Number.isInteger(b && b.noteId) ? b.noteId : null, page: int(b && b.page, 1, 2000, 1),
    strokes: (Array.isArray(b && b.strokes) ? b.strokes : []).slice(0, 3000).map((s) => ({
      c: /^#[0-9a-f]{6}$/i.test(s && s.c) ? s.c : "#111111", w: int(s && s.w, 1, 40, 3), e: !!(s && s.e),
      p: (Array.isArray(s && s.p) ? s.p : []).slice(0, 2000).map((n) => Math.round(Math.min(1, Math.max(0, Number(n) || 0)) * 10000) / 10000),
    })).filter((s) => s.p.length >= 2),
  }));
  const chat = (Array.isArray(src.chat) ? src.chat : []).slice(-800).map((m) => ({ n: str(m && m.n, 80), t: str(m && m.t, 1000), at: Number(m && m.at) || 0, q: !!(m && m.q) })).filter((m) => m.t);
  const polls = (Array.isArray(src.polls) ? src.polls : []).slice(0, 50).map((p) => ({
    q: str(p && p.q, 300), options: (Array.isArray(p && p.options) ? p.options : []).slice(0, 8).map((o) => str(o, 120)),
    votes: (Array.isArray(p && p.votes) ? p.votes : []).slice(0, 8).map((v) => int(v, 0, 100000, 0)), correct: Number.isInteger(p && p.correct) ? p.correct : null,
  }));
  const out = { boards, chat, polls, savedAt: new Date().toISOString() };
  const size = Buffer.byteLength(JSON.stringify(out));
  if (size > LIMITS.recapBytes) { out.boards = out.boards.slice(0, 15); out.chat = out.chat.slice(-300); }
  return out;
}

/* ---------------- display helpers ---------------- */
function priceText(room) {
  const p = money(room.price);
  if (!(p > 0)) return "Free";
  return `KSh ${p.toLocaleString("en-KE")} ${room.billing === "monthly" ? "/ month" : room.billing === "session" ? "/ lesson" : ""}`.trim();
}
const joinCode = () => { const A = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; const b = require("crypto").randomBytes(8); return Array.from(b, (x) => A[x % A.length]).join(""); };
function livekitRoomName(sessionId, secret) {
  const h = require("crypto").createHmac("sha256", String(secret || "doravo-live")).update(`live:${sessionId}`).digest("hex").slice(0, 16);
  return `dv-${sessionId}-${h}`;
}

/* .ics calendar file for one lesson (students tap "Add to calendar"). */
function icsFor({ uid, title, description, startsAt, durationMin, url }) {
  const f = (d) => new Date(d).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const esc = (s) => String(s || "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");
  const end = new Date(new Date(startsAt).getTime() + (Number(durationMin) || 60) * 60000);
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Doravo Core//Live Classes//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "BEGIN:VEVENT",
    `UID:${esc(uid)}@doravocore.co.ke`, `DTSTAMP:${f(new Date())}`, `DTSTART:${f(startsAt)}`, `DTEND:${f(end)}`,
    `SUMMARY:${esc(title)}`, `DESCRIPTION:${esc(description)}${url ? `\\n${esc(url)}` : ""}`, url ? `URL:${esc(url)}` : null,
    "BEGIN:VALARM", "TRIGGER:-PT15M", "ACTION:DISPLAY", `DESCRIPTION:${esc(title)} starts in 15 minutes`, "END:VALARM",
    "END:VEVENT", "END:VCALENDAR"].filter(Boolean).join("\r\n");
}

/* Lessons that need a "starts soon" reminder: scheduled, not reminded, starting within `minutes`. */
function dueReminders(sessions, now = new Date(), minutes = 15) {
  return (sessions || []).filter((s) => s.status === "scheduled" && !s.reminder_sent && new Date(s.starts_at) > now && new Date(s.starts_at) - now <= minutes * 60000);
}

module.exports = {
  BILLING, BILLING_TEXT, LEVELS, ROOM_STATUS, SESSION_STATUS, COLORS, DEFAULT_SETTINGS, LIMITS, NOTE_TYPES,
  mergeSettings, tenantKey, memberKey, parseKey, cleanAudience, cleanRoomSettings, cleanLmsLink, mediaSources, studentsMaySelfCamera, cleanRoom, cleanSession, repeatWeekly,
  accessLive, roleInRoom, joinDecision, grantFor, purchaseProblem, trialProblem, heartbeatSeconds, attendanceSummary, cleanRecap,
  priceText, joinCode, livekitRoomName, icsFor, dueReminders, money, msisdn, split, addDays, str, text, int, err,
  balances: MR.balances, payoutPlan: MR.payoutPlan, monthEnd: MR.monthEnd, monthKey: MR.monthKey, CURRICULA: MR.CURRICULA,
};
