/**
 * QR + face / RFID check-in — business rules. Talks to the database only through `repo`
 * and to the disk only through `files`, so the whole flow is unit-tested in memory.
 *
 * Student flow:   scan rotating QR → verifyScan (code, class) → second check → ticket (3 min)
 *                 → completeCheckin (ticket + live face photo) → present / late
 *   Second check:  location check OFF (default) → the 4-digit passcode shown under the QR
 *                  location check ON (Settings) → the phone must be on school grounds
 *   The scan is accepted first and the student gets a 2-minute "pending" token, so typing the
 *   passcode or waiting for GPS never makes the 20-second QR expire.
 * Desk flow:      admin scans an RFID card → rfidScan → present / late (optional desk-camera photo)
 * Staff:          open/close registers, mark students by hand, class report with face photos.
 * Photos are deleted after `photo_retention_days` (default 7); the attendance rows stay.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const U = require("./util");

const STATUSES = ["present", "late", "excused"];
const METHOD_LABELS = { qr_face: "QR + face", rfid: "ID card", manual: "Marked by staff" };
const STATUS_LABELS = { present: "Present", late: "Late", excused: "Excused", absent: "Absent", open: "Not yet" };
const MAX_PHOTO_BYTES = 1.5 * 1024 * 1024;
const MAX_REPORT_DAYS = 92;

/* Wrong-passcode limit per student per register (per server process). A 4-digit code that changes
   every few seconds plus 5 tries leaves well under a 1% chance of guessing. */
const PIN_MAX_FAILS = 5;
const PIN_LOCK_MS = 10 * 60000;
const pinFails = new Map();
function pinState(key, t) {
  const e = pinFails.get(key);
  if (e && e.until <= t) { pinFails.delete(key); return { n: 0 }; }
  return e || { n: 0 };
}
function pinFail(key, t) {
  if (pinFails.size > 5000) for (const [k, v] of pinFails) if (v.until <= t) pinFails.delete(k);
  const e = pinState(key, t);
  const next = { n: e.n + 1, until: t + PIN_LOCK_MS };
  pinFails.set(key, next);
  return next.n;
}

function diskFiles(tenant) {
  const root = U.storageRoot(tenant);
  const abs = (rel) => {
    const p = path.resolve(root, rel);
    if (!p.startsWith(path.resolve(root) + path.sep)) throw new Error("bad photo path");
    return p;
  };
  return {
    async write(rel, buf) {
      const p = abs(rel);
      await fs.promises.mkdir(path.dirname(p), { recursive: true });
      await fs.promises.writeFile(p, buf, { mode: 0o640 });
    },
    async read(rel) {
      try { return await fs.promises.readFile(abs(rel)); } catch { return null; }
    },
    async remove(rel) {
      try { await fs.promises.unlink(abs(rel)); return true; } catch (e) { return e && e.code === "ENOENT"; }
    },
  };
}

function createCheckinService({ repo, tenant = "default", files, now = () => Date.now() }) {
  const store = files || diskFiles(tenant);
  let settingsCache = null;
  const settings = async () => (settingsCache = settingsCache || (await repo.getSettings()));
  const rotateOf = (s) => Math.min(Math.max(Number(s.qr_rotate_seconds) || 20, 10), 120);
  const pointSet = (cfg) => cfg.school_lat !== null && cfg.school_lat !== undefined && cfg.school_lng !== null && cfg.school_lng !== undefined;
  /** Location check ON in Settings and the school point is saved. */
  const locationActive = (cfg) => !!cfg.location_check && pointSet(cfg);
  /** How a register's scans are confirmed: "location" or "passcode". */
  const checkOf = (s, cfg) => (locationActive(cfg) && s.require_location ? "location" : "passcode");

  const todayISO = () => {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: U.tz(tenant), year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now()));
    return parts; // en-CA gives YYYY-MM-DD
  };
  const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

  /* ---------------- helpers ---------------- */
  function stateOf(s, t = now()) {
    if (s.closed_at) return "closed";
    if (t < Date.parse(s.opens_at)) return "scheduled";
    if (t > Date.parse(s.closes_at)) return "closed";
    return "open";
  }
  function statusFor(s, t = now()) {
    if (s.late_after_minutes === null || s.late_after_minutes === undefined) return "present";
    return t > Date.parse(s.opens_at) + s.late_after_minutes * 60000 ? "late" : "present";
  }
  const publicSession = (s, extra = {}) => {
    if (!s) return null;
    const { secret, ...rest } = s;
    return { ...rest, state: stateOf(s), ...extra };
  };
  const publicCheckin = (c) => (c ? {
    id: c.id, session_id: c.session_id, student_id: c.student_id, status: c.status, method: c.method,
    methodLabel: METHOD_LABELS[c.method] || c.method, checked_at: c.checked_at,
    hasPhoto: !!c.photo_path, photoRemoved: !!c.had_photo && !c.photo_path,
    accuracy_m: c.accuracy_m, distance_m: c.distance_m, flag: c.flag, note: c.note, recorded_by: c.recorded_by,
  } : null);

  async function staffContext(actor) {
    if (!actor) throw U.httpError(401, "Sign in again.");
    if (actor.isAdmin) return { ...actor, classTeacherOf: [] };
    let classTeacherOf = [];
    try {
      classTeacherOf = await repo.classTeacherClasses(actor.id, U.tenantEnv(tenant, "ATTENDANCE_CLASS_TEACHER_TABLE") || undefined);
    } catch (e) {
      console.warn("[attendance-checkin] class-teacher lookup failed:", e.message);
    }
    return { ...actor, classTeacherOf };
  }
  const isClassTeacherOf = (ctx, cls) => (ctx.classTeacherOf || []).some((c) => U.normClass(c) === U.normClass(cls));
  const createdBy = (s, ctx) => s.created_by_role === ctx.role && Number(s.created_by_id) === Number(ctx.id);
  const canManage = (s, ctx) => ctx.isAdmin || createdBy(s, ctx) || (s.classes || []).some((c) => c !== U.ALL_CLASSES && isClassTeacherOf(ctx, c));

  async function loadSession(id) {
    const s = await repo.getSession(id);
    if (!s) throw U.httpError(404, "That register no longer exists.");
    return s;
  }
  async function loadManaged(id, actor) {
    const ctx = await staffContext(actor);
    const s = await loadSession(id);
    if (!canManage(s, ctx)) throw U.httpError(403, "Only the teacher who opened this register, the class teacher or an admin can change it.");
    return { s, ctx };
  }

  function photoRel(sessionId, studentId) {
    const d = new Date(now());
    const month = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    return `${month}/${sessionId}-${studentId}-${crypto.randomBytes(6).toString("hex")}.jpg`;
  }
  function checkPhoto(buf, required) {
    if (!buf || !buf.length) {
      if (required) throw U.httpError(400, "Take a photo of your face to finish checking in.", { code: "PHOTO_REQUIRED" });
      return null;
    }
    if (buf.length > MAX_PHOTO_BYTES) throw U.httpError(413, "The photo is too large. Try again.");
    if (!U.isJpeg(buf)) throw U.httpError(400, "The photo could not be read. Try again.");
    return buf;
  }
  async function insertWithPhoto(row, photo) {
    let rel = null;
    if (photo) {
      rel = photoRel(row.session_id, row.student_id);
      await store.write(rel, photo);
    }
    try {
      return await repo.insertCheckin({ ...row, photo_path: rel });
    } catch (e) {
      if (rel) await store.remove(rel);
      throw e;
    }
  }

  /* ======================= SETTINGS ======================= */
  async function getSettings() {
    const s = await settings();
    return { ...s, locationReady: pointSet(s), locationActive: locationActive(s) };
  }
  async function saveSettings(input = {}, actor) {
    const cur = await repo.getSettings();
    const int = (v, lo, hi, def) => {
      const n = Math.round(Number(v));
      if (!Number.isFinite(n)) return def;
      if (n < lo || n > hi) throw U.httpError(400, `Use a value between ${lo} and ${hi}.`);
      return n;
    };
    let lat = input.school_lat === "" || input.school_lat === undefined ? cur.school_lat : input.school_lat === null ? null : Number(input.school_lat);
    let lng = input.school_lng === "" || input.school_lng === undefined ? cur.school_lng : input.school_lng === null ? null : Number(input.school_lng);
    if ((lat === null) !== (lng === null)) throw U.httpError(400, "Enter both latitude and longitude, or clear both.");
    if (lat !== null && (!U.isLat(lat) || !U.isLng(lng))) throw U.httpError(400, "That location is not valid.");
    if (lat !== null) { lat = Math.round(lat * 1e6) / 1e6; lng = Math.round(lng * 1e6) / 1e6; }
    const next = {
      school_name: input.school_name === undefined ? cur.school_name : String(input.school_name || "").trim().slice(0, 200),
      school_lat: lat,
      school_lng: lng,
      radius_m: input.radius_m === undefined ? cur.radius_m : int(input.radius_m, 30, 5000, cur.radius_m),
      max_accuracy_m: input.max_accuracy_m === undefined ? cur.max_accuracy_m : int(input.max_accuracy_m, 20, 2000, cur.max_accuracy_m),
      require_location: input.require_location === undefined ? cur.require_location : !!input.require_location,
      location_check: input.location_check === undefined ? !!cur.location_check : !!input.location_check,
      qr_rotate_seconds: input.qr_rotate_seconds === undefined ? cur.qr_rotate_seconds : int(input.qr_rotate_seconds, 10, 120, cur.qr_rotate_seconds),
      photo_retention_days: input.photo_retention_days === undefined ? cur.photo_retention_days : int(input.photo_retention_days, 1, 30, cur.photo_retention_days),
      default_late_minutes: input.default_late_minutes === undefined ? cur.default_late_minutes : int(input.default_late_minutes, 0, 240, cur.default_late_minutes),
    };
    if (next.location_check && (next.school_lat === null || next.school_lng === null)) {
      throw U.httpError(400, "Set the school location before turning on the location check.");
    }
    await repo.saveSettings(next, actor && actor.label);
    settingsCache = null;
    return getSettings();
  }

  /* ======================= STAFF: SESSIONS ======================= */
  async function createSession(input = {}, actor) {
    await staffContext(actor);
    const s = await settings();
    let classes = Array.isArray(input.classes) ? input.classes.map((c) => String(c || "").trim()).filter(Boolean) : [];
    if (classes.includes(U.ALL_CLASSES)) classes = [U.ALL_CLASSES];
    classes = [...new Map(classes.map((c) => [U.normClass(c), c])).values()].slice(0, 40);
    if (!classes.length) throw U.httpError(400, "Choose at least one class.");
    const period = String(input.period || "").trim().slice(0, 60);
    if (!period) throw U.httpError(400, "Name the session, e.g. Morning or Afternoon.");
    if (!U.isIsoDate(input.session_date)) throw U.httpError(400, "Choose the date.");
    const opens = Date.parse(input.opens_at);
    const closes = Date.parse(input.closes_at);
    if (!Number.isFinite(opens) || !Number.isFinite(closes)) throw U.httpError(400, "Set when the register opens and closes.");
    if (closes <= opens) throw U.httpError(400, "The closing time must be after the opening time.");
    if (closes - opens > 16 * 3600000) throw U.httpError(400, "A register can stay open for at most 16 hours.");
    let late = input.late_after_minutes;
    if (late === undefined) late = s.default_late_minutes;
    late = late === null || late === "" ? null : Math.round(Number(late));
    if (late !== null && (!Number.isFinite(late) || late < 0 || late > 600)) throw U.httpError(400, "Late after must be between 0 and 600 minutes.");
    const id = await repo.createSession({
      title: String(input.title || "").trim().slice(0, 150) || null,
      session_date: input.session_date,
      period,
      classes,
      opens_at: new Date(opens).toISOString(),
      closes_at: new Date(closes).toISOString(),
      late_after_minutes: late,
      require_location: input.require_location === undefined ? true : !!input.require_location,
      secret: U.newSecret(),
      created_by_role: actor.role,
      created_by_id: actor.id,
      created_by_name: actor.name || actor.label,
    });
    const created = await repo.getSession(id);
    return publicSession(created, { canManage: true, check: checkOf(created, s) });
  }

  async function listSessions({ date, from, to } = {}, actor) {
    const ctx = await staffContext(actor);
    const f = U.isIsoDate(from) ? from : U.isIsoDate(date) ? date : todayISO();
    const t = U.isIsoDate(to) ? to : U.isIsoDate(date) ? date : f;
    if (Date.parse(t) < Date.parse(f)) throw U.httpError(400, "The end date is before the start date.");
    if ((Date.parse(t) - Date.parse(f)) / 86400000 > MAX_REPORT_DAYS) throw U.httpError(400, `Choose at most ${MAX_REPORT_DAYS} days.`);
    const [rows, everyone, cfg] = await Promise.all([repo.listSessions({ from: f, to: t }), repo.studentsInClasses([U.ALL_CLASSES]), settings()]);
    return {
      from: f, to: t, today: todayISO(),
      sessions: rows.map((s) => publicSession(s, {
        canManage: canManage(s, ctx),
        check: checkOf(s, cfg),
        expected: everyone.filter((st) => U.sessionHasClass(s.classes, st.studentClass)).length,
      })),
    };
  }

  async function sessionDetail(id, actor) {
    const ctx = await staffContext(actor);
    const s = await loadSession(id);
    const [students, checkins] = await Promise.all([repo.studentsInClasses(s.classes), repo.checkinsForSessions([s.id])]);
    const byStudent = new Map(checkins.map((c) => [c.student_id, c]));
    const roster = students.map((st) => ({ student: st, checkin: publicCheckin(byStudent.get(st.id)) }));
    // Students who checked in and have since moved class still appear.
    for (const c of checkins) {
      if (!students.some((st) => st.id === c.student_id)) {
        const st = await repo.getStudent(c.student_id);
        if (st) roster.push({ student: st, checkin: publicCheckin(c) });
      }
    }
    const count = (k) => roster.filter((r) => r.checkin && r.checkin.status === k).length;
    const st = stateOf(s);
    const cfg = await settings();
    return {
      session: publicSession(s, { canManage: canManage(s, ctx), check: checkOf(s, cfg) }),
      roster,
      summary: {
        expected: roster.length,
        present: count("present"),
        late: count("late"),
        excused: count("excused"),
        missing: roster.filter((r) => !r.checkin).length,
        flagged: roster.filter((r) => r.checkin && r.checkin.flag).length,
        state: st,
      },
      settings: { locationReady: pointSet(cfg), locationActive: locationActive(cfg), rotate: rotateOf(cfg) },
    };
  }

  async function qrFor(id, actor) {
    const { s } = await loadManaged(id, actor);
    const st = stateOf(s);
    if (st !== "open") return { state: st, opens_at: s.opens_at, closes_at: s.closes_at };
    const cfg = await settings();
    const rotate = rotateOf(cfg);
    const qr = U.makeQrCode(s, rotate, now());
    const check = checkOf(s, cfg);
    return {
      state: st, ...qr, check,
      passcode: check === "passcode" ? U.passcodeFor(s, U.windowOf(now(), rotate)) : null,
      closes_at: s.closes_at, serverTime: new Date(now()).toISOString(),
    };
  }

  async function closeSession(id, actor) {
    const { s } = await loadManaged(id, actor);
    await repo.updateSessionWindow(s.id, { closes_at: null, closed_at: new Date(now()).toISOString(), closed_by: actor.label });
    return publicSession(await repo.getSession(s.id), { canManage: true });
  }

  /* update 86: a register can be deleted by whoever may manage it (opener, class teacher or admin). */
  async function deleteSession(id, actor) {
    const { s } = await loadManaged(id, actor);
    const photos = await repo.deleteSession(s.id);
    for (const rel of photos || []) { try { await store.remove(rel); } catch { /* the file may already be gone */ } }
    return { ok: true, id: s.id, removedPhotos: (photos || []).length };
  }

  async function reopenSession(id, minutes, actor) {
    const { s } = await loadManaged(id, actor);
    const m = Math.round(Number(minutes) || 15);
    if (m < 5 || m > 600) throw U.httpError(400, "Reopen for between 5 and 600 minutes.");
    const until = Math.max(Date.parse(s.closes_at), now() + m * 60000);
    if (until - Date.parse(s.opens_at) > 24 * 3600000) throw U.httpError(400, "Open a new register for another day instead.");
    await repo.updateSessionWindow(s.id, { closes_at: new Date(until).toISOString(), closed_at: null, closed_by: null });
    return publicSession(await repo.getSession(s.id), { canManage: true });
  }

  async function markStudent(sessionId, studentId, { status, note } = {}, actor) {
    const { s } = await loadManaged(sessionId, actor);
    const student = await repo.getStudent(studentId);
    if (!student) throw U.httpError(404, "Student not found.");
    const existing = await repo.getCheckin(s.id, student.id);
    const cleanNote = String(note || "").trim().slice(0, 300);
    if (status === "absent") {
      if (!existing) return { checkin: null };
      if (!cleanNote) throw U.httpError(400, "Give a reason for removing this check-in.");
      if (existing.photo_path) await store.remove(existing.photo_path);
      await repo.deleteCheckin(existing.id);
      return { checkin: null };
    }
    if (!STATUSES.includes(status)) throw U.httpError(400, "Choose present, late, excused or absent.");
    if (!U.sessionHasClass(s.classes, student.studentClass) && !existing) throw U.httpError(409, `${student.name} is not in this register's classes.`);
    if (existing) {
      if (!cleanNote && existing.method !== "manual") throw U.httpError(400, "Give a reason for changing a scanned check-in.");
      const c = await repo.updateCheckin(existing.id, {
        status, method: existing.method, note: cleanNote || existing.note, recorded_by: actor.label, flag: existing.flag,
      });
      return { checkin: publicCheckin(c) };
    }
    if (!cleanNote) throw U.httpError(400, "Add a short note, e.g. phone battery dead, seen in class.");
    const c = await repo.insertCheckin({
      session_id: s.id, student_id: student.id, status, method: "manual", note: cleanNote, recorded_by: actor.label,
    });
    return { checkin: publicCheckin(c) };
  }

  /* ======================= STUDENT ======================= */
  async function studentToday(studentId) {
    const student = await repo.getStudent(studentId);
    if (!student) throw U.httpError(404, "Your student record was not found.");
    const today = todayISO();
    const s = await settings();
    const rows = (await repo.listSessions({ from: today, to: today })).filter((x) => U.sessionHasClass(x.classes, student.studentClass));
    const mine = await repo.checkinsForSessions(rows.map((x) => x.id));
    return {
      student: { id: student.id, name: student.name, admissionNo: student.admissionNo, studentClass: student.studentClass, photoUrl: student.photoUrl },
      today,
      locationRequired: locationActive(s),
      sessions: rows
        .sort((a, b) => Date.parse(a.opens_at) - Date.parse(b.opens_at))
        .map((x) => ({
          id: x.id, title: x.title, period: x.period, opens_at: x.opens_at, closes_at: x.closes_at, state: stateOf(x),
          late_after_minutes: x.late_after_minutes, check: checkOf(x, s),
          checkin: publicCheckin(mine.find((c) => c.session_id === x.id && c.student_id === student.id)),
        })),
    };
  }

  /**
   * Step 1 — { code }: checks the QR, the register and the class. If the register needs a second
   *   check it answers { need: "passcode" | "location", pending, expiresIn } instead of a ticket.
   * Step 2 — { pending, passcode } or { pending, lat, lng, accuracy }: answers { ticket } for the face photo.
   * { code, passcode } or { code, lat, lng } in one call also works.
   */
  async function verifyScan(studentId, { code, pending, passcode, lat, lng, accuracy, deviceId } = {}) {
    const cfg = await settings();
    const rotate = rotateOf(cfg);
    let s;
    let scanWindow;
    let pend = null;
    if (pending) {
      const peek = U.readTicketUnverified(pending);
      s = peek && peek.s ? await repo.getSession(Number(peek.s)) : null;
      const p = s && U.verifyTicket(pending, s, now(), "p");
      if (!p || p.st !== Number(studentId)) throw U.httpError(410, "That took too long. Scan the code on the screen again.", { code: "QR_EXPIRED" });
      scanWindow = p.w;
      pend = { token: pending, exp: p.exp };
    } else {
      const parsed = U.parseQrCode(code);
      if (!parsed) throw U.httpError(400, "That is not a class attendance code.", { code: "QR_INVALID" });
      s = await repo.getSession(parsed.sessionId);
      if (!s) throw U.httpError(400, "That is not a class attendance code.", { code: "QR_INVALID" });
      const check = U.checkQrCode(parsed, s, rotate, now());
      if (!check.ok) {
        throw check.reason === "expired"
          ? U.httpError(410, "That code has changed. Scan the code on the screen again.", { code: "QR_EXPIRED" })
          : U.httpError(400, "That is not a class attendance code.", { code: "QR_INVALID" });
      }
      scanWindow = parsed.window;
    }
    const st = stateOf(s);
    if (st === "scheduled") throw U.httpError(409, "This register has not opened yet.", { code: "SESSION_NOT_OPEN" });
    if (st === "closed") throw U.httpError(409, "This register is closed. See your teacher.", { code: "SESSION_CLOSED" });
    const student = await repo.getStudent(studentId);
    if (!student) throw U.httpError(404, "Your student record was not found.");
    if (!U.sessionHasClass(s.classes, student.studentClass)) {
      throw U.httpError(403, `This code is for ${s.classes.join(", ")}. You are in ${student.studentClass || "no class"}.`, { code: "WRONG_CLASS" });
    }
    const existing = await repo.getCheckin(s.id, student.id);
    if (existing) throw U.httpError(409, "You are already checked in for this session.", { code: "ALREADY", checkin: publicCheckin(existing) });

    const mode = checkOf(s, cfg);
    const session = { id: s.id, title: s.title, period: s.period, classes: s.classes, closes_at: s.closes_at };
    // The pending token keeps its first expiry: retrying never stretches the time allowed.
    if (!pend) {
      const token = U.makeTicket(s, { st: student.id, w: scanWindow }, now(), "p", U.PENDING_SECONDS);
      pend = { token, exp: U.readTicketUnverified(token).exp };
    }
    const pendingInfo = () => ({ pending: pend.token, expiresIn: Math.max(1, pend.exp - Math.floor(now() / 1000)) });
    const dev = String(deviceId || "").slice(0, 64) || null;
    const ticketFor = (extra) => ({
      ticket: U.makeTicket(s, { st: student.id, la: null, ln: null, ac: null, di: null, fl: [], dv: dev, ...extra }, now()),
      expiresIn: U.TICKET_SECONDS, session, willBe: statusFor(s), check: mode,
    });

    if (mode === "passcode") {
      const pin = String(passcode === undefined || passcode === null ? "" : passcode).replace(/\D/g, "");
      if (!pin) return { need: "passcode", ...pendingInfo(), session, willBe: statusFor(s), check: mode };
      const key = `${tenant}:${s.id}:${student.id}`;
      if (pinState(key, now()).n >= PIN_MAX_FAILS) {
        throw U.httpError(429, "Too many wrong passcodes. Wait 10 minutes or ask your teacher to mark you.", { code: "PASSCODE_LOCKED" });
      }
      // Accept the passcode of any window from the scan until now (the screen may have moved on while typing).
      const cur = U.windowOf(now(), rotate);
      const fromW = Math.max(scanWindow - 1, cur - Math.ceil(U.PENDING_SECONDS / rotate) - 2);
      let ok = false;
      if (pin.length === 4) for (let w = fromW; w <= cur + 1; w += 1) if (U.safeEqual(pin, U.passcodeFor(s, w))) ok = true;
      if (!ok) {
        const n = pinFail(key, now());
        const left = PIN_MAX_FAILS - n;
        if (left <= 0) throw U.httpError(429, "Too many wrong passcodes. Wait 10 minutes or ask your teacher to mark you.", { code: "PASSCODE_LOCKED" });
        throw U.httpError(400, `That passcode is not right. Type the 4 digits shown under the code now. ${left} ${left === 1 ? "try" : "tries"} left.`, { code: "PASSCODE_WRONG", attemptsLeft: left, ...pendingInfo() });
      }
      pinFails.delete(key);
      return ticketFor({});
    }

    // Location check (switched on in Settings and the school point is set)
    const la = lat === null || lat === undefined || lat === "" ? null : Number(lat);
    const ln = lng === null || lng === undefined || lng === "" ? null : Number(lng);
    const acc = accuracy === null || accuracy === undefined || accuracy === "" ? null : Math.round(Number(accuracy));
    const hasFix = la !== null && ln !== null && U.isLat(la) && U.isLng(ln);
    if (!hasFix) return { need: "location", ...pendingInfo(), session, willBe: statusFor(s), check: mode };
    const flags = [];
    if (acc !== null && acc > cfg.max_accuracy_m) {
      throw U.httpError(422, `Your location is too rough (about ${acc} m). Turn on precise location or GPS, step near a window and try again.`, { code: "LOCATION_IMPRECISE", accuracy: acc, ...pendingInfo() });
    }
    const distance = U.distanceMeters(la, ln, cfg.school_lat, cfg.school_lng);
    const slack = Math.min(acc || 0, 50);
    if (distance > cfg.radius_m + slack) {
      throw U.httpError(403, `You appear to be about ${distance >= 1000 ? `${(distance / 1000).toFixed(1)} km` : `${distance} m`} from school. Check in from school grounds.`, { code: "OUTSIDE_SCHOOL", distance, ...pendingInfo() });
    }
    if (acc !== null && acc > 100) flags.push(`Location approximate (about ${acc} m)`);
    return ticketFor({ la: Math.round(la * 1e5) / 1e5, ln: Math.round(ln * 1e5) / 1e5, ac: acc, di: distance, fl: flags });
  }

  async function completeCheckin(studentId, { ticket, photo, deviceId } = {}) {
    const peek = U.readTicketUnverified(ticket);
    if (!peek || !peek.s) throw U.httpError(400, "Scan the class code again.", { code: "TICKET_INVALID" });
    const s = await repo.getSession(peek.s);
    const p = s && U.verifyTicket(ticket, s, now());
    if (!p || p.st !== Number(studentId)) throw U.httpError(410, "That took too long. Scan the class code again.", { code: "TICKET_EXPIRED" });
    if (stateOf(s) === "closed") throw U.httpError(409, "This register closed before you finished. See your teacher.", { code: "SESSION_CLOSED" });
    const img = checkPhoto(photo, true);
    const flags = Array.isArray(p.fl) ? [...p.fl] : [];
    const dev = String(deviceId || p.dv || "").slice(0, 64) || null;
    const other = await repo.deviceUsedByOther(s.id, dev, Number(studentId));
    if (other) flags.push(`Same phone as ${other.name || "another student"}`);
    try {
      const c = await insertWithPhoto({
        session_id: s.id, student_id: Number(studentId), status: statusFor(s), method: "qr_face",
        lat: p.la, lng: p.ln, accuracy_m: p.ac, distance_m: p.di, device_id: dev,
        flag: flags.join("; ").slice(0, 200) || null, recorded_by: "student",
      }, img);
      return { checkin: publicCheckin(c), session: { id: s.id, title: s.title, period: s.period } };
    } catch (e) {
      if (e.duplicate) {
        const ex = await repo.getCheckin(s.id, Number(studentId));
        throw U.httpError(409, "You are already checked in for this session.", { code: "ALREADY", checkin: publicCheckin(ex) });
      }
      throw e;
    }
  }

  async function studentHistory(studentId) {
    return repo.studentHistory(studentId, 60);
  }

  /* ======================= RFID ======================= */
  async function rfidScan({ session_id, uid, photo } = {}, actor) {
    const s = await loadSession(Number(session_id));
    const st = stateOf(s);
    if (st !== "open") throw U.httpError(409, st === "scheduled" ? "This register has not opened yet." : "This register is closed. Reopen it to keep scanning.", { code: st === "scheduled" ? "SESSION_NOT_OPEN" : "SESSION_CLOSED" });
    const norm = U.normalizeUid(uid);
    if (!/^[0-9A-F]{4,40}$/.test(norm)) throw U.httpError(400, "That card number could not be read. Scan again.", { code: "CARD_UNREADABLE" });
    const card = await repo.findCardByUids(U.uidVariants(norm));
    if (!card) throw U.httpError(404, "This card is not assigned to a student yet.", { code: "CARD_UNKNOWN", uid: norm });
    const student = await repo.getStudent(card.student_id);
    if (!student) throw U.httpError(404, "This card belongs to a student who is no longer on the roll.", { code: "CARD_UNKNOWN", uid: norm });
    if (!card.active) throw U.httpError(409, `This card was switched off. It belongs to ${student.name}.`, { code: "CARD_INACTIVE", student });
    await repo.touchCard(card.id);
    if (!U.sessionHasClass(s.classes, student.studentClass)) {
      throw U.httpError(409, `${student.name} (${student.studentClass || "no class"}) is not in this register's classes.`, { code: "WRONG_CLASS", student });
    }
    const existing = await repo.getCheckin(s.id, student.id);
    if (existing) return { already: true, student, checkin: publicCheckin(existing) };
    const img = checkPhoto(photo, false);
    try {
      const c = await insertWithPhoto({
        session_id: s.id, student_id: student.id, status: statusFor(s), method: "rfid", card_uid: card.uid, recorded_by: actor.label,
      }, img);
      return { already: false, student, checkin: publicCheckin(c) };
    } catch (e) {
      if (e.duplicate) return { already: true, student, checkin: publicCheckin(await repo.getCheckin(s.id, student.id)) };
      throw e;
    }
  }

  async function assignCard({ uid, student_id, label } = {}, actor) {
    const norm = U.normalizeUid(uid);
    if (!/^[0-9A-F]{4,40}$/.test(norm)) throw U.httpError(400, "Scan the card, or type its number (digits and letters A–F only).");
    const student = await repo.getStudent(Number(student_id));
    if (!student) throw U.httpError(404, "Choose a student.");
    const clash = await repo.findCardByUids(U.uidVariants(norm));
    if (clash) {
      const owner = await repo.getStudent(clash.student_id);
      throw U.httpError(409, `This card is already ${clash.active ? "assigned" : "registered (switched off)"} to ${owner ? owner.name : "another student"}.`, { code: "CARD_TAKEN", cardId: clash.id });
    }
    try {
      const id = await repo.createCard({ uid: norm, student_id: student.id, label: String(label || "").trim().slice(0, 60), created_by: actor.label });
      return { id, uid: norm, student };
    } catch (e) {
      if (e.duplicate) throw U.httpError(409, "This card is already registered.", { code: "CARD_TAKEN" });
      throw e;
    }
  }
  async function setCardActive(id, active) {
    const c = await repo.getCard(id);
    if (!c) throw U.httpError(404, "Card not found.");
    await repo.setCardActive(id, !!active);
    return { id, active: !!active };
  }
  async function removeCard(id) {
    const c = await repo.getCard(id);
    if (!c) throw U.httpError(404, "Card not found.");
    await repo.deleteCard(id);
    return { id, removed: true };
  }

  /* ======================= REPORT ======================= */
  async function report({ cls, from, to } = {}, actor) {
    const ctx = await staffContext(actor);
    const className = String(cls || "").trim();
    if (!className) throw U.httpError(400, "Choose a class.");
    const f = U.isIsoDate(from) ? from : todayISO();
    const t = U.isIsoDate(to) ? to : f;
    if (Date.parse(t) < Date.parse(f)) throw U.httpError(400, "The end date is before the start date.");
    if ((Date.parse(t) - Date.parse(f)) / 86400000 > MAX_REPORT_DAYS) throw U.httpError(400, `Choose at most ${MAX_REPORT_DAYS} days.`);
    const fullAccess = ctx.isAdmin || isClassTeacherOf(ctx, className);
    const all = (await repo.listSessions({ from: f, to: t })).filter((s) => U.sessionHasClass(s.classes, className));
    const sessions = fullAccess ? all : all.filter((s) => createdBy(s, ctx));
    if (!fullAccess && !sessions.length) {
      throw U.httpError(403, "You can report on classes where you are the class teacher, or on registers you opened yourself.", { code: "NOT_CLASS_TEACHER" });
    }
    sessions.sort((a, b) => Date.parse(a.opens_at) - Date.parse(b.opens_at));
    const students = await repo.studentsInClasses([className]);
    const ids = new Set(students.map((s) => s.id));
    const checkins = (await repo.checkinsForSessions(sessions.map((s) => s.id))).filter((c) => ids.has(c.student_id));
    const key = (sid, stid) => `${sid}:${stid}`;
    const map = new Map(checkins.map((c) => [key(c.session_id, c.student_id), c]));
    const sessionStates = new Map(sessions.map((s) => [s.id, stateOf(s)]));

    const rows = students.map((st) => {
      const cells = {};
      const tot = { present: 0, late: 0, excused: 0, absent: 0, open: 0 };
      for (const s of sessions) {
        const c = map.get(key(s.id, st.id));
        let status = c ? c.status : sessionStates.get(s.id) === "closed" ? "absent" : "open";
        if (!c && sessionStates.get(s.id) === "scheduled") status = "open";
        tot[status] = (tot[status] || 0) + 1;
        cells[s.id] = c ? { status, checkinId: c.id, time: c.checked_at, method: c.method, flag: c.flag, hasPhoto: !!c.photo_path, photoRemoved: !!c.had_photo && !c.photo_path, note: c.note } : { status };
      }
      const counted = tot.present + tot.late + tot.absent;
      return {
        student: { id: st.id, name: st.name, admissionNo: st.admissionNo, photoUrl: st.photoUrl },
        cells,
        totals: { ...tot, rate: counted ? Math.round(((tot.present + tot.late) / counted) * 1000) / 10 : null },
      };
    });

    const photos = checkins
      .filter((c) => c.had_photo)
      .map((c) => {
        const st = students.find((x) => x.id === c.student_id);
        const s = sessions.find((x) => x.id === c.session_id);
        return {
          checkinId: c.id, studentId: c.student_id, name: st ? st.name : "", admissionNo: st ? st.admissionNo : "",
          sessionId: c.session_id, date: s.session_date, period: s.period, time: c.checked_at, method: c.method,
          status: c.status, flag: c.flag, available: !!c.photo_path,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name) || Date.parse(a.time) - Date.parse(b.time));

    const sum = rows.reduce((a, r) => {
      a.present += r.totals.present; a.late += r.totals.late; a.excused += r.totals.excused; a.absent += r.totals.absent; return a;
    }, { present: 0, late: 0, excused: 0, absent: 0 });
    const counted = sum.present + sum.late + sum.absent;
    const cfg = await settings();
    return {
      className, from: f, to: t,
      scope: fullAccess ? "class" : "own",
      generatedAt: new Date(now()).toISOString(),
      generatedBy: actor.name || actor.label,
      retentionDays: cfg.photo_retention_days,
      sessions: sessions.map((s) => ({
        id: s.id, title: s.title, period: s.period, session_date: s.session_date, opens_at: s.opens_at, closes_at: s.closes_at,
        state: sessionStates.get(s.id), created_by_name: s.created_by_name,
      })),
      rows,
      photos,
      summary: {
        ...sum,
        students: students.length,
        sessions: sessions.length,
        rate: counted ? Math.round(((sum.present + sum.late) / counted) * 1000) / 10 : null,
        flagged: checkins.filter((c) => c.flag).length,
        photosAvailable: photos.filter((p) => p.available).length,
        photosRemoved: photos.filter((p) => !p.available).length,
      },
    };
  }

  /** Returns the JPEG for a check-in if the signed-in staff member may see it. */
  async function photoFor(checkinId, actor) {
    const ctx = await staffContext(actor);
    const c = await repo.getCheckinById(checkinId);
    if (!c) throw U.httpError(404, "Photo not found.");
    if (!c.photo_path) throw U.httpError(410, `Photos are removed after ${(await settings()).photo_retention_days} days. The attendance record is kept.`);
    if (!ctx.isAdmin) {
      const s = await repo.getSession(c.session_id);
      const st = await repo.getStudent(c.student_id);
      const ok = (s && createdBy(s, ctx)) || (st && isClassTeacherOf(ctx, st.studentClass));
      if (!ok) throw U.httpError(403, "Only the class teacher, the teacher who opened the register or an admin can see this photo.");
    }
    const buf = await store.read(c.photo_path);
    if (!buf) throw U.httpError(410, "This photo is no longer on the server.");
    return buf;
  }

  /** Photo bytes for the PDF (already permission-checked through report()). */
  async function photoBytes(checkinId) {
    const c = await repo.getCheckinById(checkinId);
    return c && c.photo_path ? store.read(c.photo_path) : null;
  }

  /* ======================= RETENTION ======================= */
  async function purgePhotos() {
    const days = Math.min(Math.max((await repo.getSettings()).photo_retention_days || 7, 1), 30);
    let removed = 0;
    for (;;) {
      const batch = await repo.expiredPhotos(days, 200);
      if (!batch.length) break;
      for (const row of batch) {
        await store.remove(row.photo_path); // missing file is fine
        await repo.markPhotoDeleted(row.id);
        removed++;
      }
      if (batch.length < 200) break;
    }
    return { removed, days };
  }

  return {
    getSettings, saveSettings, staffContext,
    listClasses: () => repo.listClasses(),
    searchStudents: (o) => repo.searchStudents(o),
    createSession, listSessions, sessionDetail, qrFor, closeSession, reopenSession, deleteSession, markStudent,
    studentToday, verifyScan, completeCheckin, studentHistory,
    rfidScan, assignCard, setCardActive, removeCard, listCards: (o) => repo.listCards(o),
    report, photoFor, photoBytes, purgePhotos,
    _stateOf: stateOf, todayISO,
  };
}

module.exports = { createCheckinService, METHOD_LABELS, STATUS_LABELS, diskFiles };
