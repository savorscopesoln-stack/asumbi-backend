/* =========================================================================
   EXAM MODE (update 10) — pure rules, shared by routes/examMode.js and tests.

   While exam mode is on, every device that has ever opened this school's
   Doravo opens only the Take exam page (/take-assessment) for students and
   signed-out visitors. Staff who sign in with their password get the normal
   app. The device keeps the school's exam-mode settings (manual switch +
   schedule) so a scheduled window locks it on time even with no internet;
   a manual switch reaches a device the next time it talks to the server.

   state   { manual_on: bool, manual_off_at: Date|null }
             manual_on      "Switch on now": on until switched off
             manual_off_at  "Switch off now": ends every window that had
                            already started at that moment (later windows
                            still start on time)
   windows [{ id, starts_at, ends_at, label, cancelled_at }]
========================================================================= */
const MAX_WINDOW_MS = 14 * 24 * 3600 * 1000; // one window covers at most two weeks of exams
const MAX_LABEL = 120;

const ms = (d) => (d == null ? NaN : d instanceof Date ? d.getTime() : new Date(d).getTime());

/* Is exam mode on at `now`? */
function isActive(state, windows, now = Date.now()) {
  const t = ms(now);
  const s = state || {};
  if (s.manual_on) return true;
  const offAt = ms(s.manual_off_at);
  return (windows || []).some((w) => {
    if (!w || w.cancelled_at) return false;
    const a = ms(w.starts_at), b = ms(w.ends_at);
    if (!(a <= t && t < b)) return false;
    return !(Number.isFinite(offAt) && offAt >= a); // switched off after this window began
  });
}

/* The window that is running now (for "on until …"), or null. */
function currentWindow(state, windows, now = Date.now()) {
  const t = ms(now);
  const offAt = ms((state || {}).manual_off_at);
  return (windows || []).find((w) => w && !w.cancelled_at && ms(w.starts_at) <= t && t < ms(w.ends_at) && !(Number.isFinite(offAt) && offAt >= ms(w.starts_at))) || null;
}

class ExamModeError extends Error {
  constructor(message) { super(message); this.status = 400; this.code = "BAD_EXAM_MODE"; }
}

/* Validates an admin's new window. Returns { starts_at: Date, ends_at: Date, label }. */
function cleanWindow(input, now = Date.now()) {
  const a = new Date(input && input.startsAt);
  const b = new Date(input && input.endsAt);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) throw new ExamModeError("Choose a start and an end date and time.");
  if (b.getTime() <= a.getTime()) throw new ExamModeError("The end must be after the start.");
  if (b.getTime() <= ms(now)) throw new ExamModeError("That time has already passed.");
  if (b.getTime() - a.getTime() > MAX_WINDOW_MS) throw new ExamModeError("One period can be at most 14 days. Add another period for later exams.");
  const label = String((input && input.label) || "").trim().slice(0, MAX_LABEL);
  return { starts_at: a, ends_at: b, label };
}

const iso = (d) => (d == null ? null : new Date(d).toISOString());

/* What every device may know (no login needed): the switch and the windows that have not ended. */
function publicStatus(state, windows, now = Date.now(), tenant = "default") {
  const t = ms(now);
  const s = state || {};
  const upcoming = (windows || [])
    .filter((w) => w && !w.cancelled_at && ms(w.ends_at) > t)
    .sort((x, y) => ms(x.starts_at) - ms(y.starts_at))
    .slice(0, 50)
    .map((w) => ({ id: w.id, start: iso(w.starts_at), end: iso(w.ends_at), label: w.label || "" }));
  const cur = currentWindow(s, windows, t);
  return {
    tenant,
    serverTime: new Date(t).toISOString(),
    manual: { on: !!s.manual_on, offAt: iso(s.manual_off_at) },
    windows: upcoming,
    active: isActive(s, windows, t),
    until: s.manual_on ? null : cur ? iso(cur.ends_at) : null,
  };
}

module.exports = { isActive, currentWindow, cleanWindow, publicStatus, ExamModeError, MAX_WINDOW_MS };
