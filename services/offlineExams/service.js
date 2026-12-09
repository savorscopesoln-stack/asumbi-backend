/* =========================================================================
   OFFLINE EXAMS - business rules
   ---------------------------------------------------------------------------
   Day flow
     1. Morning, online, in SEB: the student downloads today's offline papers
        (GET /me/today, GET /me/pack/:id). Each paper is encrypted with its
        own exam password. Correct answers and marking guides are never sent.
     2. The invigilator laptop downloads the same encrypted papers and the
        class lists (GET /room/today) and a server certificate for its Wi-Fi
        addresses (POST /room/cert), signed by the school CA.
     3. Exam, internet off: the student opens a paper with the exam password,
        inside the paper's scheduled time. Answers are kept on the laptop and
        mirrored to the invigilator laptop over the room Wi-Fi.
     4. After the last paper the student reconnects and uploads (POST /sync,
        signed ticket). The invigilator laptop uploads its copy too
        (POST /room/upload). Submissions are written by the SAME function as
        online exams (utils/examAttempts.persistAttempt), so marking,
        results and release work unchanged.

   Schools with no exam-room Wi-Fi (setting room_laptops off)
     The invigilator laptop is not used. Students download over the school
     Wi-Fi straight from this server, write offline, and when their papers
     are done (sync_after "last") or after each paper ("each") the student
     page stays on a "connect to send" screen until every answer is received.
     The exams office groups students into exam rooms and assigns staff or
     teachers to each room; an invigilator sees only the students of their
     rooms (GET /invigilate/rooms/:id): downloaded, received, flags.

   Which copy becomes the submission
     - A student upload is submitted straight away. If the room has a copy
       with MORE saved changes (seq), the room copy is used instead (the
       laptop lost answers, e.g. SEB wiped its storage after a restart).
     - A room copy alone waits: the student's own upload is preferred. Staff
       can submit it from the Invigilation page, and it is submitted
       automatically 48 hours after it arrived if the student never uploads.
========================================================================= */
const os = require("os");
const fs = require("fs");
const path = require("path");
const X = require("./x509");
const C = require("./crypto");

const EAT_OFFSET_MS = 3 * 60 * 60 * 1000;
const MIN_PASSWORD_LENGTH = 6;
const ROOM_COPY_AUTO_SUBMIT_HOURS = 48;
const TICKET_DAYS = 14;
const WELL_KNOWN_HOTSPOT_IPS = ["192.168.137.1", "192.168.2.1"]; // Windows Mobile Hotspot, macOS Internet Sharing
const MAX_TEXT_ANSWER = 200 * 1024;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

class OfflineError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/* ---------------- time (school wall clock, see utils/examAccess.js) ---------------- */
const schoolNow = (ms = Date.now()) => new Date(ms + EAT_OFFSET_MS);
const toRealMs = (labelled) => (labelled ? new Date(labelled).getTime() - EAT_OFFSET_MS : null);
function dayBounds(labelledNow) {
  const d = new Date(labelledNow);
  const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  return { dayStart: start, dayEnd: new Date(start.getTime() + 86400000) };
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n) => String(n).padStart(2, "0");
const wallLabel = (labelled) => {
  if (!labelled) return "";
  const d = new Date(labelled);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
};

/* ---------------- paper summary sent to students / rooms / staff ---------------- */
function paperMeta(p) {
  return {
    id: p.id,
    title: p.title,
    subject: p.subject,
    class_name: p.class_name || null,
    duration_minutes: Number(p.duration_minutes) || 0,
    total_marks: p.total_marks,
    question_count: Number(p.question_count) || 0,
    from_ms: toRealMs(p.available_from),
    until_ms: toRealMs(p.available_until),
    from_label: wallLabel(p.available_from),
    until_label: wallLabel(p.available_until),
    require_seb: !!p.require_seb,
    drawing_paper: !!(p.music_paper || p.art_paper),
    // Paper in a Main Examination: the generated timetable owns its date and time.
    main_exam: p.main_examination_id ? { id: p.main_examination_id, name: p.main_exam_name || null, session_id: p.session_id || null } : null,
    venue: p.venue || null,
  };
}

/* ---------------- school certificate authority ---------------- */
const caCache = new Map();
async function ensureCa(pool, repo, tenant) {
  const key = String(tenant || "default");
  const hit = caCache.get(key);
  if (hit) return hit;
  let row = await repo.getCa(pool);
  if (!row) {
    const kp = X.genRsa();
    const now = Date.now();
    const subject = { cn: `Doravo Exam Rooms CA (${key})`, o: "Doravo Core", ou: "Offline exams" };
    const certPem = X.buildCertificate({
      subject, issuer: subject, publicKey: kp.publicKey, signingKey: kp.privateKey,
      notBefore: new Date(now - 86400000), notAfter: new Date(now + 3650 * 86400000), isCA: true,
    });
    row = await repo.saveCa(pool, { cert_pem: certPem, key_sealed: C.sealSecret(kp.privateKey) });
  }
  const ca = { certPem: row.cert_pem, keyPem: C.openSecret(row.key_sealed), createdAt: row.created_at };
  caCache.set(key, ca);
  return ca;
}

const isPrivateIPv4 = (ip) => {
  const p = String(ip).split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || (p[0] === 127);
};

// "O=..\nOU=..\nCN=.." -> { o, ou, cn } (x509.name() writes them back in the same order)
function subjectFields(subject) {
  const f = {};
  for (const line of String(subject).split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) f[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1);
  }
  return { cn: f.cn, o: f.o, ou: f.ou };
}

function issueRoomCertificate(ca, { publicKeyPem, ips = [], hostnames = [], roomName = "Exam room" }) {
  let pub;
  try { pub = require("crypto").createPublicKey(publicKeyPem); } catch { throw new OfflineError(400, "BAD_KEY", "The laptop sent an unreadable public key."); }
  if (pub.asymmetricKeyType !== "rsa" && pub.asymmetricKeyType !== "ec") throw new OfflineError(400, "BAD_KEY", "Only RSA or EC keys are accepted.");
  const ipList = [...new Set(["127.0.0.1", ...WELL_KNOWN_HOTSPOT_IPS, ...ips.filter(isPrivateIPv4)])].slice(0, 24);
  const dns = [...new Set(["localhost", ...hostnames.map((h) => String(h).toLowerCase()).filter((h) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9-]+)*$/.test(h))])].slice(0, 8);
  const caCert = new (require("crypto").X509Certificate)(ca.certPem);
  const now = Date.now();
  const certPem = X.buildCertificate({
    subject: { cn: String(roomName).slice(0, 60) || "Exam room", o: "Doravo Core", ou: "Offline exam room" },
    issuer: subjectFields(caCert.subject),
    publicKey: pub, signingKey: ca.keyPem, issuerPublicKey: caCert.publicKey,
    notBefore: new Date(now - 3600000), notAfter: new Date(now + 397 * 86400000),
    dns, ips: ipList,
  });
  return { certPem, ips: ipList, dns };
}

/* ---------------- question images -> data URIs (the pack must work offline) ---------------- */
function makeImageLoader({ uploadsRoot, tenant, fetchImpl = globalThis.fetch } = {}) {
  const root = uploadsRoot || (() => {
    try { return require("../../utils/uploadPaths").UPLOADS_ROOT; } catch { return path.join(__dirname, "..", "..", "uploads"); }
  })();
  const mimeOf = (p) => ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml" })[path.extname(p).toLowerCase()] || "application/octet-stream";
  return async (url) => {
    if (!url) return null;
    const raw = String(url);
    try {
      if (/^data:image\//i.test(raw)) return raw.length < MAX_IMAGE_BYTES * 1.4 ? raw : null;
      if (/^https?:\/\//i.test(raw)) {
        if (!fetchImpl) return null;
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 8000);
        const r = await fetchImpl(raw, { signal: ctrl.signal }).finally(() => clearTimeout(t));
        if (!r.ok) return null;
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > MAX_IMAGE_BYTES) return null;
        const type = (r.headers.get("content-type") || mimeOf(raw)).split(";")[0];
        return `data:${type};base64,${buf.toString("base64")}`;
      }
      const parts = raw.split("?")[0].split("/").filter(Boolean);
      if (parts[0] !== "uploads" || parts.some((p) => p === ".." || p.startsWith("."))) return null;
      // /uploads/<tenant>/<kind>/<file> must belong to this school; legacy /uploads/<kind>/<file> is shared.
      if (parts.length === 4 && tenant && parts[1] !== String(tenant).toLowerCase()) return null;
      const abs = path.join(root, ...parts.slice(1));
      if (path.relative(root, abs).startsWith("..")) return null;
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > MAX_IMAGE_BYTES) return null;
      return `data:${mimeOf(abs)};base64,${fs.readFileSync(abs).toString("base64")}`;
    } catch {
      return null;
    }
  };
}

/* ---------------- encrypted paper pack (cached: PBKDF2 is deliberately slow) ---------------- */
const packCache = new Map();
const PACK_CACHE_MS = 5 * 60 * 1000;

async function buildPack(pool, repo, tenant, paper, { loadImage }) {
  const cacheKey = `${tenant}:${paper.id}`;
  const signature = `${paper.exam_password}|${paper.session_instructions || ""}|${paper.instructions || ""}|${paper.title}|${paper.duration_minutes}|${paper.question_count}|${paper.available_from}|${paper.available_until}`;
  const hit = packCache.get(cacheKey);
  if (hit && hit.signature === signature && Date.now() - hit.at < PACK_CACHE_MS) return hit.value;

  const questions = await repo.getQuestions(pool, paper.id);
  const missingImages = [];
  for (const q of questions) {
    for (const img of q.images) {
      img.src = await loadImage(img.image_url);
      if (!img.src) missingImages.push(img.image_url);
      delete img.image_url;
    }
  }
  const content = {
    id: paper.id,
    title: paper.title,
    subject: paper.subject,
    instructions: [paper.session_instructions, paper.instructions].filter((t) => t && String(t).trim()).map((t) => (/<[a-z][\s\S]*>/i.test(t) ? t : textToHtml(t))).join(""),
    duration_minutes: Number(paper.duration_minutes) || 0,
    total_marks: paper.total_marks,
    drawing_paper: !!(paper.music_paper || paper.art_paper),
    // Typing help in the essay box, switched per paper exactly like online (default on).
    auto_capitalize: paper.auto_capitalize == null ? true : !!paper.auto_capitalize,
    auto_fullstop: paper.auto_fullstop == null ? true : !!paper.auto_fullstop,
    questions: questions.map((q) => ({
      id: q.id,
      question_text: q.question_text,
      question_type: q.question_type,
      marks: q.marks,
      options: q.options,
      images: q.images.filter((i) => i.src).map((i) => ({ id: i.id, src: i.src })),
    })),
  };
  const value = { pack: C.encryptPack(content, paper.exam_password), missingImages };
  packCache.set(cacheKey, { at: Date.now(), signature, value });
  if (packCache.size > 500) packCache.clear();
  return value;
}

/* ---------------- school switch (default off) ----------------
   Offline exams are an option. Until the school turns them on (Invigilation > Setup)
   students see nothing new and every exam runs online exactly as before. Answers
   already written offline can always be uploaded, even after it is turned off. */
async function isEnabled(pool, repo) {
  const s = await repo.getSettings(pool);
  return s.enabled === "1";
}
/* School settings.
     enabled       offline exams on/off (default off)
     room_laptops  students also mirror answers to an invigilator laptop over exam-room Wi-Fi.
                   Unset: on when the school has an active invigilator laptop (how it worked before),
                   so schools without room Wi-Fi simply never add one.
     sync_after    "last"  students send answers after the last paper of the day (default)
                   "each"  students send answers after every paper
   With no room laptop the student laptop downloads straight from the school server and, when its
   papers are done, stays on the "connect to send" screen until every answer is received. */
const SYNC_AFTER = ["last", "each"];
async function getSchoolSettings(pool, repo) {
  const s = await repo.getSettings(pool);
  let roomLaptops;
  if (s.room_laptops === "1" || s.room_laptops === "0") roomLaptops = s.room_laptops === "1";
  else roomLaptops = (await repo.listRooms(pool)).some((r) => r.is_active);
  return {
    enabled: s.enabled === "1",
    // Safe Exam Browser blocks the internet during offline papers (E-Assessments > Safe Exam Browser).
    internet_lock: s.seb_block_internet === "1",
    room_laptops: roomLaptops,
    room_laptops_set: s.room_laptops === "1" || s.room_laptops === "0",
    sync_after: SYNC_AFTER.includes(s.sync_after) ? s.sync_after : "last",
  };
}
async function setSchoolEnabled(pool, repo, { enabled, userId }) {
  await repo.setSetting(pool, "enabled", enabled ? "1" : "0", userId);
  return getSchoolSettings(pool, repo);
}
async function setSchoolSettings(pool, repo, body, userId) {
  const b = body || {};
  let changed = 0;
  if (typeof b.enabled === "boolean") { await repo.setSetting(pool, "enabled", b.enabled ? "1" : "0", userId); changed++; }
  if (typeof b.room_laptops === "boolean") { await repo.setSetting(pool, "room_laptops", b.room_laptops ? "1" : "0", userId); changed++; }
  if (b.sync_after !== undefined) {
    if (!SYNC_AFTER.includes(b.sync_after)) throw new OfflineError(400, "BAD_SETTING", "sync_after must be \"last\" or \"each\".");
    await repo.setSetting(pool, "sync_after", b.sync_after, userId); changed++;
  }
  if (!changed) throw new OfflineError(400, "BAD_SETTING", "Nothing to change.");
  return getSchoolSettings(pool, repo);
}
const notEnabled = () => new OfflineError(409, "OFF", "Offline exams are not turned on for this school, so exams run online as usual. An administrator can turn them on in Invigilation, Setup.");

/* ---------------- student: today's papers + downloads ---------------- */
async function studentToday(pool, repo, { studentId, now = Date.now() }) {
  if (!(await isEnabled(pool, repo))) return { server_time: now, enabled: false, papers: [], rooms: [] };
  const labelled = schoolNow(now);
  const { dayEnd } = dayBounds(labelled);
  const rows = await repo.listStudentPapers(pool, studentId, { dayEnd, now: labelled });
  const settings = await getSchoolSettings(pool, repo);
  const rooms = !settings.room_laptops ? [] : (await repo.listRooms(pool))
    .filter((r) => r.is_active && r.address && r.address_at && now - new Date(r.address_at).getTime() < 20 * 3600000)
    .map((r) => ({ id: r.id, name: r.name, address: r.address }));
  let examRooms = [];
  try { examRooms = (await repo.listStudentGroups(pool, studentId)).map((g) => g.name); } catch { examRooms = []; }
  return {
    server_time: now,
    enabled: true,
    room_laptops: settings.room_laptops,
    sync_after: settings.sync_after,
    internet_lock: settings.internet_lock,
    exam_rooms: examRooms,
    papers: rows.map((p) => ({
      ...paperMeta(p),
      already_submitted: !!p.already_submitted,
      ready: !p.already_submitted && Number(p.password_length) >= MIN_PASSWORD_LENGTH && Number(p.question_count) > 0,
    })),
    rooms,
  };
}

/* Can this student download this paper now? Throws the reason as an OfflineError.
   Used by the morning download (studentPack) and by the one-click start from the
   student site (launch codes below), so both give the same answers. */
async function assertDownloadable(pool, repo, { assessmentId, studentId, now = Date.now() }) {
  if (!(await isEnabled(pool, repo))) throw notEnabled();
  const paper = await repo.getPaper(pool, assessmentId);
  if (!paper || !paper.offline_mode) throw new OfflineError(404, "NOT_OFFLINE", "This paper is not set up for offline exams.");
  // Same rule as online: an approved paper, or one the school has started by hand.
  if (paper.status !== "approved" && paper.active_status !== "Active") throw new OfflineError(409, "NOT_APPROVED", "This paper has not been approved yet.");
  const labelled = schoolNow(now);
  const { dayEnd } = dayBounds(labelled);
  if (paper.session_id && paper.session_status === "draft") throw new OfflineError(409, "NOT_PUBLISHED", "The timetable for this examination has not been published yet.");
  if (!paper.available_from || !paper.available_until) throw new OfflineError(409, "NO_WINDOW", "This paper has no scheduled time yet.");
  if (new Date(paper.available_until) <= labelled) throw new OfflineError(409, "CLOSED", "This paper's time has already ended.");
  if (new Date(paper.available_from) >= dayEnd) throw new OfflineError(409, "NOT_TODAY", "This paper is not scheduled for today. Download it on the day of the exam.");
  if (Number(paper.password_length) < MIN_PASSWORD_LENGTH) throw new OfflineError(409, "NO_PASSWORD", "This paper has no exam password yet. Ask the exams office.");
  if (Number(paper.question_count) <= 0) throw new OfflineError(409, "NO_QUESTIONS", "This paper has no questions yet. Ask the exams office.");
  if (!(await repo.isStudentEligible(pool, assessmentId, studentId))) throw new OfflineError(403, "NOT_ELIGIBLE", "You are not registered for this paper.");
  if (await repo.hasSubmission(pool, assessmentId, studentId)) throw new OfflineError(409, "ALREADY_SUBMITTED", "You have already submitted this paper.");
  return paper;
}

async function studentPack(pool, repo, { tenant, student, assessmentId, deviceId, platform, loadImage, now = Date.now() }) {
  const paper = await assertDownloadable(pool, repo, { assessmentId, studentId: student.id, now });
  const { pack, missingImages } = await buildPack(pool, repo, tenant, paper, { loadImage });
  const ca = await ensureCa(pool, repo, tenant);
  const untilMs = toRealMs(paper.available_until);
  const ticket = C.signTicket({ t: tenant, sid: student.id, aid: paper.id, exp: untilMs + TICKET_DAYS * 86400000 });
  const pass = C.signPass({
    t: tenant, sid: student.id, name: student.name || "", username: student.username || "",
    adm: student.admissionNo || "", cls: student.studentClass || "", exp: now + 3 * 86400000,
  }, ca.keyPem);
  await repo.recordDownload(pool, { assessmentId: paper.id, studentId: student.id, deviceId, platform });
  return { meta: paperMeta(paper), pack, ticket, pass, missing_images: missingImages.length, server_time: now };
}

/* ---------------- answers: validate + convert ---------------- */
const escapeHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// Plain text typed offline -> the paragraph HTML the online editor stores.
const textToHtml = (text) =>
  String(text).replace(/\r\n?/g, "\n").split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`).join("");

/* Essay answers: the offline page writes in the same ruled rich-text box as the online
   exam, so it sends HTML (paragraphs, bold, lists, tables). Older pages and the
   invigilator laptop's copies hold plain text. HTML is rebuilt from an allow-list
   (utils/lmsHtml.js); plain text becomes paragraphs as before. */
const { sanitizeHtml, htmlToText } = require("../../utils/lmsHtml");
// Rich text from the ruled box (its first line can be loose text before the first <p>,
// so a known tag anywhere counts). Older copies of the offline page sent plain text.
const looksHtml = (s) => /<\/?(p|div|br|table|tr|td|ul|ol|li|h[1-6]|blockquote|pre|b|strong|i|em|u|s|strike|sub|sup|span)\b[^>]*>/i.test(String(s));
const essayHtml = (val) => (looksHtml(val)
  ? sanitizeHtml(String(val).replace(/<(\/?)div\b/gi, "<$1p").replace(/<(\/?)strike\b/gi, "<$1s"))
  : textToHtml(val));
const essayFilled = (val) => (looksHtml(val) ? htmlToText(val) !== "" || /<table/i.test(String(val)) : String(val).trim() !== "");
function cleanAnswers(rawAnswers, questions) {
  const byId = new Map(questions.map((q) => [String(q.id), q]));
  const clean = {};
  const src = rawAnswers && typeof rawAnswers === "object" && !Array.isArray(rawAnswers) ? rawAnswers : {};
  for (const [qid, val] of Object.entries(src)) {
    const q = byId.get(String(qid));
    if (!q || val == null) continue;
    if (q.question_type !== "essay") {
      const label = String(val).trim();
      if (q.options.some((o) => String(o.option_label) === label)) clean[q.id] = label;
    } else {
      const text = String(val);
      if (essayFilled(text) && text.length <= MAX_TEXT_ANSWER) clean[q.id] = text;
    }
  }
  return clean;
}

function toSubmitArray(cleanMap, questions) {
  const out = [];
  for (const q of questions) {
    if (!(q.id in cleanMap)) continue;
    if (q.question_type !== "essay") out.push({ question_id: q.id, selected_option: cleanMap[q.id] });
    else out.push({ question_id: q.id, essay_answer: essayHtml(cleanMap[q.id]) });
  }
  return out;
}

/* Answers come from the laptop either encrypted with the exam password (normal: the
   laptop's store and the room copy never hold plain answers) or as a plain map. */
function answersFrom(item, paper) {
  if (item && item.enc && typeof item.enc === "object") {
    try { return C.decryptPack(item.enc, paper.exam_password); } catch { return null; }
  }
  return item && item.answers && typeof item.answers === "object" ? item.answers : {};
}

const parseCopyAnswers = (copy) => { try { return JSON.parse(copy.answers_json || "{}"); } catch { return {}; } };

/* Write the submission from the better of the student / room copies. */
async function finalizeCopies(pool, repo, { assessmentId, studentId, persist, prefer = "student" }) {
  const student = await repo.getCopy(pool, assessmentId, studentId, "student");
  const room = await repo.getCopy(pool, assessmentId, studentId, "room");
  const candidates = [student, room].filter((c) => c && c.status === "pending");
  if (!candidates.length) return { status: "nothing" };

  const existing = await repo.hasSubmission(pool, assessmentId, studentId);
  if (existing) {
    for (const c of candidates) await repo.setCopyStatus(pool, c.id, { status: "duplicate", submission_id: existing, note: "A submission already existed" });
    return { status: "already_submitted", submission_id: existing };
  }

  let chosen = prefer === "room" ? (room && room.status === "pending" ? room : student) : (student && student.status === "pending" ? student : room);
  let note = null;
  const other = chosen === student ? room : student;
  if (other && other.status === "pending" && Number(other.seq) > Number(chosen.seq)) {
    note = `Used the ${other.source} copy: it had more saved changes (${other.seq} vs ${chosen.seq}).`;
    chosen = other;
  }
  const questions = await repo.getQuestions(pool, assessmentId);
  const answers = toSubmitArray(cleanAnswers(parseCopyAnswers(chosen), questions), questions);
  const result = await persist(assessmentId, studentId, answers);
  if (!result || !result.ok) {
    const subId = result?.submissionId || null;
    for (const c of candidates) await repo.setCopyStatus(pool, c.id, { status: "duplicate", submission_id: subId, note: "A submission already existed" });
    return { status: "already_submitted", submission_id: subId };
  }
  await repo.setCopyStatus(pool, chosen.id, { status: "submitted", submission_id: result.submissionId, note });
  const loser = chosen === student ? room : student;
  if (loser && loser.status === "pending") await repo.setCopyStatus(pool, loser.id, { status: "superseded", submission_id: result.submissionId, note: `The ${chosen.source} copy was submitted.` });
  return { status: "submitted", submission_id: result.submissionId, source: chosen.source, note };
}

function cleanEvents(list, base) {
  const ALLOWED = new Set([
    "internet_on", "internet_off", "clock_changed", "paper_started", "paper_reopened", "paper_submitted",
    "time_up", "stopped_by_invigilator", "time_added", "reopen_allowed", "room_link_lost", "room_link_ok",
    "left_window", "storage_lost", "started_twice", "note",
  ]);
  return (Array.isArray(list) ? list : []).slice(0, 500)
    .filter((e) => e && ALLOWED.has(String(e.type)))
    .map((e) => ({
      ...base,
      assessment_id: base.assessment_id !== undefined ? base.assessment_id : (Number(e.assessment_id) || null),
      student_id: base.student_id !== undefined ? base.student_id : (Number(e.student_id) || null),
      device_id: base.device_id !== undefined ? base.device_id : (e.device_id ? String(e.device_id).slice(0, 100) : null),
      type: String(e.type),
      detail: e.detail ? String(e.detail).slice(0, 400) : null,
      at: Number.isFinite(Number(e.at)) && Number(e.at) > 0 ? new Date(Number(e.at)) : null,
      dedupe_key: e.id ? `${base.source || "x"}:${base.student_id ?? (Number(e.student_id) || "")}:${base.assessment_id ?? (Number(e.assessment_id) || "")}:${String(e.id).slice(0, 80)}` : null,
    }));
}

/* ---------------- student upload after the last paper ---------------- */
async function syncFromStudent(pool, repo, { tenant, body, persist, now = Date.now() }) {
  const papers = Array.isArray(body?.papers) ? body.papers.slice(0, 30) : [];
  if (!papers.length) throw new OfflineError(400, "NOTHING", "Nothing to upload.");
  const results = [];
  for (const p of papers) {
    const ticket = C.verifyTicket(p.ticket, now);
    if (!ticket || String(ticket.t) !== String(tenant) || Number(ticket.aid) !== Number(p.assessment_id)) {
      results.push({ assessment_id: p.assessment_id, status: "rejected", message: "The upload ticket is not valid for this paper." });
      continue;
    }
    const aid = Number(ticket.aid);
    const sid = Number(ticket.sid);
    const paper = await repo.getPaper(pool, aid);
    if (!paper) { results.push({ assessment_id: aid, status: "rejected", message: "Paper not found." }); continue; }
    const raw = answersFrom(p, paper);
    if (raw === null) { results.push({ assessment_id: aid, status: "rejected", message: "The answers could not be opened (the exam password was changed after the paper was downloaded). Ask the exams office." }); continue; }
    const questions = await repo.getQuestions(pool, aid);
    const answers = cleanAnswers(raw, questions);
    await repo.upsertCopy(pool, {
      assessment_id: aid, student_id: sid, source: "student", device_id: body.device_id,
      seq: Math.max(0, Math.floor(Number(p.seq) || 0)), answers, answered: Object.keys(answers).length,
      started_at: Number(p.started_at) || null, submitted_at: Number(p.submitted_at) || null,
      is_final: true, stopped: !!p.stopped, extra_minutes: Math.max(0, Math.min(600, Number(p.extra_minutes) || 0)),
    });
    await repo.insertEvents(pool, cleanEvents(p.events, { source: "student", assessment_id: aid, student_id: sid, device_id: body.device_id ? String(body.device_id) : null }));
    const fin = await finalizeCopies(pool, repo, { assessmentId: aid, studentId: sid, persist, prefer: "student" });
    results.push({ assessment_id: aid, status: fin.status === "nothing" ? "already_received" : fin.status, submission_id: fin.submission_id || null });
  }
  return { results };
}

/* ---------------- invigilator laptop ---------------- */
async function roomToday(pool, repo, { tenant, room, loadImage, now = Date.now() }) {
  if (!(await isEnabled(pool, repo))) throw notEnabled();
  const labelled = schoolNow(now);
  const { dayEnd } = dayBounds(labelled);
  const rows = await repo.listRoomPapers(pool, { dayEnd, now: labelled });
  const papers = [];
  for (const row of rows) {
    if (Number(row.password_length) < MIN_PASSWORD_LENGTH || Number(row.question_count) === 0) {
      papers.push({ ...paperMeta(row), ready: false, problem: Number(row.question_count) === 0 ? "No questions" : "No exam password" });
      continue;
    }
    const paper = await repo.getPaper(pool, row.id);
    const { pack } = await buildPack(pool, repo, tenant, paper, { loadImage });
    const students = (await repo.listEligibleStudents(pool, row.id)).map((s) => ({
      id: s.id, name: s.name, username: s.username, adm: s.admissionNo || "", cls: s.studentClass || "",
    }));
    papers.push({ ...paperMeta(row), ready: true, pack, students });
  }
  const ca = await ensureCa(pool, repo, tenant);
  await repo.updateRoom(pool, room.id, { seen: true });
  return { server_time: now, room: { id: room.id, name: room.name }, papers, ca_cert_pem: ca.certPem, allowed_origins: allowedOrigins() };
}

async function roomUpload(pool, repo, { room, body }) {
  const copies = Array.isArray(body?.copies) ? body.copies.slice(0, 5000) : [];
  let stored = 0;
  const skipped = [];
  const questionCache = new Map();
  for (const c of copies) {
    const aid = Number(c.assessment_id);
    const sid = Number(c.student_id);
    if (!aid || !sid) { skipped.push({ ...c, reason: "missing ids" }); continue; }
    const paper = await repo.getPaper(pool, aid);
    if (!paper || !paper.offline_mode) { skipped.push({ assessment_id: aid, student_id: sid, reason: "not an offline paper" }); continue; }
    if (!(await repo.isStudentEligible(pool, aid, sid))) { skipped.push({ assessment_id: aid, student_id: sid, reason: "student not registered" }); continue; }
    const raw = answersFrom(c, paper);
    if (raw === null) { skipped.push({ assessment_id: aid, student_id: sid, reason: "answers could not be opened (exam password changed)" }); continue; }
    if (!questionCache.has(aid)) questionCache.set(aid, await repo.getQuestions(pool, aid));
    const answers = cleanAnswers(raw, questionCache.get(aid));
    const saved = await repo.upsertCopy(pool, {
      assessment_id: aid, student_id: sid, source: "room", room_id: room.id, device_id: c.device_id,
      seq: Math.max(0, Math.floor(Number(c.seq) || 0)), answers, answered: Object.keys(answers).length,
      started_at: Number(c.started_at) || null, submitted_at: Number(c.submitted_at) || null,
      is_final: !!c.final, stopped: !!c.stopped, extra_minutes: Math.max(0, Math.min(600, Number(c.extra_minutes) || 0)),
    });
    const studentCopy = await repo.getCopy(pool, aid, sid, "student");
    if (saved && saved.status === "pending" && studentCopy && studentCopy.status === "submitted") {
      const more = Number(saved.seq) > Number(studentCopy.seq);
      await repo.setCopyStatus(pool, saved.id, {
        status: "superseded",
        note: more ? `Room copy has more saved changes (${saved.seq}) than the submitted student copy (${studentCopy.seq}). Review this student.` : "The student's own upload was already submitted.",
      });
    }
    stored++;
  }
  const events = cleanEvents(body?.events, { source: "room", room_id: room.id });
  const insertedEvents = await repo.insertEvents(pool, events);
  await repo.updateRoom(pool, room.id, { seen: true });
  return { stored, skipped, events: insertedEvents };
}

async function submitRoomCopy(pool, repo, { copyId, persist }) {
  const copy = await repo.getCopyById(pool, copyId);
  if (!copy || copy.source !== "room") throw new OfflineError(404, "NOT_FOUND", "Room copy not found.");
  if (copy.status !== "pending") throw new OfflineError(409, "NOT_PENDING", `This copy is already ${copy.status}.`);
  return finalizeCopies(pool, repo, { assessmentId: copy.assessment_id, studentId: copy.student_id, persist, prefer: "room" });
}

async function autoSubmitOldRoomCopies(pool, repo, { persist, now = Date.now() }) {
  const before = new Date(now - ROOM_COPY_AUTO_SUBMIT_HOURS * 3600000);
  const list = await repo.listCopies(pool, { status: "pending", source: "room", receivedBefore: before });
  let n = 0;
  for (const c of list) {
    try {
      const r = await finalizeCopies(pool, repo, { assessmentId: c.assessment_id, studentId: c.student_id, persist, prefer: "room" });
      if (r.status === "submitted") n++;
    } catch (err) {
      console.error(`[offline-exams] auto-submit of room copy #${c.id} failed:`, err.message);
    }
  }
  return n;
}

/* ---------------- staff ---------------- */
async function setOffline(pool, repo, { assessmentId, enabled }) {
  const paper = await repo.getPaper(pool, assessmentId);
  if (!paper) throw new OfflineError(404, "NOT_FOUND", "Paper not found.");
  const warnings = [];
  if (enabled && !(await isEnabled(pool, repo))) throw new OfflineError(409, "OFF", "Turn on offline exams for the school first (Invigilation, Setup).");
  if (enabled && !paper.available_from && paper.session_id) throw new OfflineError(409, "NO_WINDOW", "Set this paper's date and time in the main examination timetable first. Offline papers only open inside that time.");
  if (enabled) {
    if (Number(paper.password_length) < MIN_PASSWORD_LENGTH) throw new OfflineError(409, "NO_PASSWORD", `Set an exam password of at least ${MIN_PASSWORD_LENGTH} characters on this paper first (E-Assessments, Edit). It opens the paper offline.`);
    if (!paper.available_from || !paper.available_until) throw new OfflineError(409, "NO_WINDOW", "Set the paper's open and close time first (E-Assessments, Access). Offline papers only open inside that time.");
    if (paper.music_paper || paper.art_paper) warnings.push("The drawing pad is not available offline. Students type their answers.");
    if (Number(paper.password_length) < 8) warnings.push("Use 8 or more characters for the exam password. The password is what protects the downloaded paper.");
    if (paper.session_id && paper.session_status === "draft") warnings.push("The main examination timetable is not published yet. Students can download the paper once it is published.");
    if (!paper.require_seb) warnings.push("Safe Exam Browser is not required for this paper. Turn it on in E-Assessments so the paper can only be downloaded in SEB.");
  }
  await repo.setOfflineMode(pool, assessmentId, !!enabled);
  return { id: assessmentId, offline_mode: !!enabled, warnings };
}

async function staffOverview(pool, repo, { date }) {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(date || "")) ? new Date(`${date}T00:00:00Z`) : dayBounds(schoolNow()).dayStart;
  const from = new Date(day.getTime() - 7 * 86400000);
  const to = new Date(day.getTime() + 8 * 86400000);
  const papers = (await repo.listStaffPapers(pool, { from, to })).map((p) => ({
    ...paperMeta(p),
    status: p.status,
    offline_mode: !!p.offline_mode,
    password_ok: Number(p.password_length) >= MIN_PASSWORD_LENGTH,
    password_strong: Number(p.password_length) >= 8,
    downloaded: Number(p.downloaded) || 0,
    submitted: Number(p.submitted) || 0,
    room_pending: Number(p.room_pending) || 0,
    main_exam: p.main_examination_id ? { id: p.main_examination_id, name: p.main_exam_name || null, published: p.session_status !== "draft" } : null,
    on_day: p.available_from ? String(new Date(p.available_from).toISOString()).slice(0, 10) === day.toISOString().slice(0, 10) : false,
  }));
  const rooms = (await repo.listRooms(pool)).map((r) => ({
    id: r.id, name: r.name, is_active: !!r.is_active, last_seen_at: r.last_seen_at, address: r.address,
    address_at: r.address_at, cert_issued_at: r.cert_issued_at,
  }));
  const pending = await repo.listCopies(pool, { status: "pending", source: "room" });
  const flagged = (await repo.listCopies(pool, { source: "room", status: "superseded" })).filter((c) => /Review this student/.test(c.note || ""));
  const events = await repo.listEvents(pool, { since: new Date(day.getTime() - EAT_OFFSET_MS - 86400000), limit: 300 });
  const settings = await getSchoolSettings(pool, repo);
  return { date: day.toISOString().slice(0, 10), enabled: !!settings.enabled, settings, papers, rooms, pending_room_copies: pending, flagged_copies: flagged, events };
}

/* ---------------- staff: main examinations (generated timetable) ---------------- */
async function staffMainExams(pool, repo) {
  return { main_exams: await repo.listMainExams(pool) };
}

function sessionRow(r) {
  const has = !!r.e_assessment_id;
  const problems = [];
  if (!has) problems.push("No paper attached");
  else {
    if (!r.start_time || !r.end_time) problems.push("No date/time in the timetable");
    if (Number(r.password_length) < MIN_PASSWORD_LENGTH) problems.push("No exam password");
    if (Number(r.question_count) === 0) problems.push("No questions");
    if (r.status !== "approved") problems.push("Paper not approved");
  }
  return {
    session_id: r.session_id, subject: r.subject, class_name: r.session_class || null, venue: r.venue || null,
    session_status: r.session_status, from_ms: toRealMs(r.start_time), until_ms: toRealMs(r.end_time),
    from_label: wallLabel(r.start_time), until_label: wallLabel(r.end_time),
    duration_minutes: Number(r.session_duration) || null,
    paper: has ? {
      id: r.e_assessment_id, title: r.title, status: r.status, offline_mode: !!r.offline_mode,
      password_ok: Number(r.password_length) >= MIN_PASSWORD_LENGTH, password_strong: Number(r.password_length) >= 8,
      question_count: Number(r.question_count) || 0, require_seb: !!r.require_seb, drawing_paper: !!(r.music_paper || r.art_paper),
      downloaded: Number(r.downloaded) || 0, submitted: Number(r.submitted) || 0,
    } : null,
    problems,
  };
}

async function staffMainExam(pool, repo, { mainExamId }) {
  const exam = await repo.getMainExam(pool, mainExamId);
  if (!exam) throw new OfflineError(404, "NOT_FOUND", "Main examination not found.");
  const sessions = (await repo.listMainExamSessions(pool, mainExamId)).map(sessionRow);
  return { exam, published: exam.status === "published", sessions };
}

/* Turn offline on/off for every paper in a main examination's timetable. Papers that
   are not ready are skipped with the reason; nothing else about the exam changes. */
async function setMainExamOffline(pool, repo, { mainExamId, enabled }) {
  const { sessions } = await staffMainExam(pool, repo, { mainExamId });
  const results = [];
  for (const s of sessions) {
    if (!s.paper) { results.push({ session_id: s.session_id, subject: s.subject, ok: false, message: "No paper attached" }); continue; }
    if (s.paper.offline_mode === !!enabled) { results.push({ session_id: s.session_id, subject: s.subject, paper_id: s.paper.id, ok: true, unchanged: true }); continue; }
    try {
      const r = await setOffline(pool, repo, { assessmentId: s.paper.id, enabled });
      results.push({ session_id: s.session_id, subject: s.subject, paper_id: s.paper.id, ok: true, warnings: r.warnings });
    } catch (e) {
      if (!(e instanceof OfflineError)) throw e;
      results.push({ session_id: s.session_id, subject: s.subject, paper_id: s.paper.id, ok: false, message: e.message });
      if (e.code === "OFF") break;
    }
  }
  return { results, changed: results.filter((r) => r.ok && !r.unchanged).length, skipped: results.filter((r) => !r.ok).length };
}

/* ---------------- exam rooms: students grouped by the exams office, each with invigilators ---------------- */
const INVIGILATOR_ROLES = ["admin", "module_admin", "sub_admin", "sub_admin_2", "teacher"];
const OFFICE_ROLES = ["admin", "module_admin"];
/* Who is asking. Teachers live in Teachers, every other staff account in Users, so the kind is part of the id. */
function invigilatorOf(user) {
  const role = String(user?.role || "").toLowerCase().trim();
  const id = Number(user?.id);
  if (!INVIGILATOR_ROLES.includes(role) || !Number.isInteger(id) || id <= 0) return null;
  return { kind: role === "teacher" ? "teacher" : "staff", id, role };
}
/* The exams office sees every room: admin / module admin, and staff given the Invigilation page.
   Everybody else sees only the rooms they were assigned to. */
function isExamOffice(user) {
  const role = String(user?.role || "").toLowerCase().trim();
  if (OFFICE_ROLES.includes(role)) return true;
  const perms = Array.isArray(user?.permissions) ? user.permissions : [];
  return (role === "sub_admin" || role === "sub_admin_2") && perms.includes("Invigilator");
}

const cleanName = (v, max = 120) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
const idList = (v, max = 2000) => [...new Set((Array.isArray(v) ? v : []).map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0))].slice(0, max);

function groupRow(g, invigilators = []) {
  return {
    id: g.id, name: g.name, notes: g.notes || null, is_active: !!g.is_active, created_at: g.created_at || null,
    main_exam: g.main_examination_id ? { id: g.main_examination_id, name: g.main_exam_name || null } : null,
    student_count: Number(g.student_count) || 0,
    seats: g.seats != null ? Number(g.seats) || null : null, block_id: g.block_id || null,
    invigilator_count: g.invigilator_count != null ? Number(g.invigilator_count) || 0 : invigilators.length,
    invigilators: invigilators.map((i) => ({ kind: i.user_kind, id: i.user_id, name: i.name || i.username || `#${i.user_id}`, username: i.username || null, role: i.role || null })),
  };
}

async function staffGroups(pool, repo) {
  const [groups, invs] = await Promise.all([repo.listGroups(pool), repo.listGroupInvigilators(pool, null)]);
  return { groups: groups.map((g) => groupRow(g, invs.filter((i) => i.group_id === g.id))) };
}

async function staffGroup(pool, repo, { groupId }) {
  const g = await repo.getGroup(pool, groupId);
  if (!g) throw new OfflineError(404, "NOT_FOUND", "Exam room not found.");
  const [invs, students] = await Promise.all([repo.listGroupInvigilators(pool, groupId), repo.listGroupStudents(pool, groupId)]);
  return {
    group: groupRow({ ...g, student_count: students.length }, invs),
    students: students.map((s) => ({ id: s.id, name: s.name, username: s.username, adm: s.admissionNo || "", assessment: s.assessmentNumber || "", cls: s.studentClass || "", seat: s.seat_no != null ? Number(s.seat_no) : null, added_at: s.added_at || null })),
  };
}

async function checkMainExam(pool, repo, id) {
  if (id == null || id === "" || id === 0) return null;
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) throw new OfflineError(400, "BAD_EXAM", "Choose a main examination from the list.");
  if (!(await repo.getMainExam(pool, n))) throw new OfflineError(404, "NOT_FOUND", "Main examination not found.");
  return n;
}

async function createGroup(pool, repo, { body, userId }) {
  const name = cleanName(body?.name);
  if (!name) throw new OfflineError(400, "NO_NAME", "Give the exam room a name, e.g. Computer Lab 1.");
  const mainExamId = await checkMainExam(pool, repo, body?.main_examination_id);
  const seatsN = Number(body?.seats);
  const seats = Number.isInteger(seatsN) && seatsN > 0 && seatsN <= 2000 ? seatsN : null;
  const g = await repo.createGroup(pool, { name, main_examination_id: mainExamId, notes: cleanName(body?.notes, 400) || null, createdBy: userId, seats });
  return staffGroup(pool, repo, { groupId: g.id });
}

async function updateGroup(pool, repo, { groupId, body }) {
  const g = await repo.getGroup(pool, groupId);
  if (!g) throw new OfflineError(404, "NOT_FOUND", "Exam room not found.");
  const f = {};
  if (body?.name !== undefined) { const n = cleanName(body.name); if (!n) throw new OfflineError(400, "NO_NAME", "The room needs a name."); f.name = n; }
  if (body?.main_examination_id !== undefined) f.main_examination_id = await checkMainExam(pool, repo, body.main_examination_id);
  if (body?.notes !== undefined) f.notes = cleanName(body.notes, 400) || null;
  if (typeof body?.is_active === "boolean") f.is_active = body.is_active;
  if (body?.seats !== undefined) {
    const n = body.seats === null || body.seats === "" ? 0 : Number(body.seats);
    if (!Number.isInteger(n) || n < 0 || n > 2000) throw new OfflineError(400, "BAD_SEATS", "Seats must be a whole number from 0 to 2000.");
    f.seats = n || null;
  }
  if (f.main_examination_id !== undefined && (Number(f.main_examination_id) || null) !== (Number(g.main_examination_id) || null)) f.block_id = null; // blocks belong to one exam
  await repo.updateGroup(pool, groupId, f);
  return staffGroup(pool, repo, { groupId });
}

async function deleteGroup(pool, repo, { groupId }) {
  const g = await repo.getGroup(pool, groupId);
  if (!g) throw new OfflineError(404, "NOT_FOUND", "Exam room not found.");
  await repo.deleteGroup(pool, groupId);
  return { ok: true };
}

async function setGroupInvigilators(pool, repo, { groupId, list }) {
  const g = await repo.getGroup(pool, groupId);
  if (!g) throw new OfflineError(404, "NOT_FOUND", "Exam room not found.");
  const wanted = (Array.isArray(list) ? list : []).slice(0, 50)
    .map((x) => ({ kind: x && x.kind === "teacher" ? "teacher" : x && x.kind === "staff" ? "staff" : null, id: Number(x && x.id) }))
    .filter((x) => x.kind && Number.isInteger(x.id) && x.id > 0);
  const known = await repo.listInvigilatorCandidates(pool);
  const ok = wanted.filter((w) => known.some((k) => k.kind === w.kind && Number(k.id) === w.id));
  const unique = ok.filter((w, i) => ok.findIndex((x) => x.kind === w.kind && x.id === w.id) === i);
  await repo.setGroupInvigilators(pool, groupId, unique);
  return staffGroup(pool, repo, { groupId });
}

async function addGroupStudents(pool, repo, { groupId, studentIds }) {
  const g = await repo.getGroup(pool, groupId);
  if (!g) throw new OfflineError(404, "NOT_FOUND", "Exam room not found.");
  const ids = idList(studentIds);
  if (!ids.length) throw new OfflineError(400, "NO_STUDENTS", "Choose at least one student.");
  const r = await repo.addGroupStudents(pool, groupId, ids, { scopeExamId: g.main_examination_id || null });
  return { ...(await staffGroup(pool, repo, { groupId })), added: r.added, moved: r.moved };
}

async function removeGroupStudents(pool, repo, { groupId, studentIds }) {
  const g = await repo.getGroup(pool, groupId);
  if (!g) throw new OfflineError(404, "NOT_FOUND", "Exam room not found.");
  const removed = await repo.removeGroupStudents(pool, groupId, idList(studentIds));
  return { ...(await staffGroup(pool, repo, { groupId })), removed };
}

async function invigilatorCandidates(pool, repo) {
  return { people: await repo.listInvigilatorCandidates(pool) };
}

async function studentPicker(pool, repo, { className, q }) {
  const [classes, students] = await Promise.all([
    repo.listStudentClasses(pool),
    className || q ? repo.searchStudents(pool, { className: cleanName(className) || null, q: cleanName(q, 60) || null }) : Promise.resolve([]),
  ]);
  return { classes, students: students.map((s) => ({ id: s.id, name: s.name, username: s.username, adm: s.admissionNo || "", cls: s.studentClass || "" })) };
}

/* Rooms the signed-in person may open. */
async function invigilatorRooms(pool, repo, { user, now = Date.now() }) {
  const me = invigilatorOf(user);
  if (!me) throw new OfflineError(403, "NOT_INVIGILATOR", "Only staff and teachers can open exam rooms.");
  const office = isExamOffice(user);
  const PS = require("./planService");
  const today = dayBounds(schoolNow(now)).dayStart.toISOString().slice(0, 10);
  let rows;
  if (office) rows = (await repo.listGroups(pool)).filter((g) => g.is_active);
  else {
    // update 48: plus the rooms the invigilation schedule gives this person today (rotation),
    // and every room of a block they supervise
    const [mine, scheduled] = await Promise.all([repo.listGroupsForInvigilator(pool, me), PS.scheduledRoomIds(pool, repo, me, today)]);
    rows = mine.slice();
    if (scheduled.size) {
      for (const g of await repo.listGroups(pool)) if (g.is_active && scheduled.has(g.id) && !rows.some((x) => x.id === g.id)) rows.push(g);
    }
  }
  const invs = rows.length ? await repo.listGroupInvigilators(pool, null) : [];
  const duties = await PS.myDuties(pool, repo, me, today);
  return { office, enabled: await isEnabled(pool, repo), rooms: rows.map((g) => groupRow(g, invs.filter((i) => i.group_id === g.id))), duties };
}

const DANGER_EVENTS = new Set(["internet_on", "left_window", "started_twice", "stopped_by_invigilator", "clock_changed"]);

/* One room on one day: every student in it against every offline paper they sit that day.
   cell.state  not_downloaded | downloaded | received | not_registered
   A student laptop with no room Wi-Fi only reports after it reconnects, so "downloaded" means
   "has the paper, answers not received yet". */
async function invigilatorRoom(pool, repo, { user, groupId, date, now = Date.now() }) {
  const me = invigilatorOf(user);
  if (!me) throw new OfflineError(403, "NOT_INVIGILATOR", "Only staff and teachers can open exam rooms.");
  const g = await repo.getGroup(pool, groupId);
  if (!g) throw new OfflineError(404, "NOT_FOUND", "Exam room not found.");
  const office = isExamOffice(user);
  const dayStart = /^\d{4}-\d{2}-\d{2}$/.test(String(date || "")) ? new Date(`${date}T00:00:00Z`) : dayBounds(schoolNow(now)).dayStart;
  const dayIso = dayStart.toISOString().slice(0, 10);
  if (!office) {
    // update 48: a room assigned by hand, or by the invigilation schedule for that day (as invigilator or block supervisor)
    const ok = g.is_active && ((await repo.isGroupInvigilator(pool, groupId, me))
      || (await require("./planService").scheduledRoomIds(pool, repo, me, dayIso)).has(Number(groupId)));
    if (!ok) throw new OfflineError(403, "NOT_ASSIGNED", "You are not an invigilator for this exam room.");
  }
  const [students, invs, allPapers] = await Promise.all([
    repo.listGroupStudents(pool, groupId),
    repo.listGroupInvigilators(pool, groupId),
    repo.listStaffPapers(pool, { from: dayStart, to: new Date(dayStart.getTime() + 86400000) }),
  ]);
  const papers = allPapers
    .filter((p) => p.offline_mode && p.available_from && new Date(p.available_from).toISOString().slice(0, 10) === dayIso)
    .filter((p) => !g.main_examination_id || Number(p.main_examination_id) === Number(g.main_examination_id))
    .sort((a, b) => new Date(a.available_from) - new Date(b.available_from) || a.id - b.id);
  const inRoom = new Set(students.map((s) => s.id));
  const cells = new Map(); // `${sid}:${aid}` -> cell
  const events = [];
  const paperOut = [];
  for (const p of papers) {
    const [eligible, downloads, copies, subs, evs] = await Promise.all([
      repo.listEligibleStudents(pool, p.id), repo.listDownloads(pool, p.id), repo.listCopies(pool, { assessmentId: p.id }),
      repo.listSubmissions(pool, p.id), repo.listEvents(pool, { assessmentId: p.id, limit: 2000 }),
    ]);
    const elig = new Set(eligible.map((s) => s.id));
    const untilMs = toRealMs(p.available_until);
    const fromMs = toRealMs(p.available_from);
    const summary = { expected: 0, downloaded: 0, received: 0, flagged: 0 };
    for (const s of students) {
      const sid = s.id;
      const dl = downloads.filter((d) => Number(d.student_id ?? d.studentId) === sid)
        .sort((a, b) => new Date(b.downloaded_at || b.at || 0) - new Date(a.downloaded_at || a.at || 0))[0] || null;
      const sub = subs.find((x) => Number(x.student_id) === sid) || null;
      const own = copies.filter((c) => Number(c.student_id) === sid);
      const studentCopy = own.find((c) => c.source === "student") || null;
      const roomCopy = own.find((c) => c.source === "room") || null;
      const flags = evs.filter((e) => Number(e.student_id) === sid && DANGER_EVENTS.has(e.type));
      let state;
      if (!elig.has(sid) && !sub && !dl) state = "not_registered";
      else if (sub || (studentCopy && studentCopy.status !== "rejected")) state = "received";
      else if (dl) state = "downloaded";
      else state = "not_downloaded";
      const cell = {
        state,
        downloaded_at: dl ? (dl.downloaded_at || dl.at || null) : null,
        device: dl ? String(dl.device_id ?? dl.deviceId ?? "").slice(-6) || null : null,
        received_at: studentCopy?.received_at || sub?.submitted_at || null,
        answered: studentCopy ? Number(studentCopy.answered) || 0 : roomCopy ? Number(roomCopy.answered) || 0 : null,
        room_copy: roomCopy ? roomCopy.status : null,
        flags: flags.length,
        late: state === "downloaded" && untilMs != null && now > untilMs,
      };
      cells.set(`${sid}:${p.id}`, cell);
      if (state !== "not_registered") {
        summary.expected++;
        if (state === "downloaded" || state === "received") summary.downloaded++;
        if (state === "received") summary.received++;
        if (flags.length) summary.flagged++;
      }
    }
    for (const e of evs) if (inRoom.has(Number(e.student_id))) events.push({ ...e, paper_title: e.paper_title || p.title || null });
    paperOut.push({
      ...paperMeta(p), from_ms: fromMs, until_ms: untilMs,
      status: now < fromMs ? "upcoming" : now <= untilMs ? "running" : "ended",
      summary,
    });
  }
  const studentOut = students.map((s) => ({
    id: s.id, name: s.name, username: s.username, adm: s.admissionNo || "", cls: s.studentClass || "",
    cells: Object.fromEntries(papers.map((p) => [p.id, cells.get(`${s.id}:${p.id}`)])),
  }));
  const nameOf = new Map(students.map((s) => [s.id, s.name]));
  events.sort((a, b) => new Date(b.received_at || 0) - new Date(a.received_at || 0));
  return {
    date: dayIso, office, server_time: now,
    room: groupRow({ ...g, student_count: students.length }, invs),
    papers: paperOut, students: studentOut,
    events: events.slice(0, 300).map((e) => ({ id: e.id, assessment_id: e.assessment_id, student_id: e.student_id, student_name: e.student_name || nameOf.get(Number(e.student_id)) || null, paper_title: e.paper_title || null, type: e.type, detail: e.detail || null, at: e.at || null, received_at: e.received_at || null })),
  };
}

function allowedOrigins() {
  const split = (v) => String(v || "").split(/[\s,;]+/).flatMap((t) => t.split(/(?=https?:\/\/)/i))
    .map((t) => { t = t.trim().replace(/\/+$/, ""); try { return /^https?:\/\//i.test(t) ? new URL(t).origin : ""; } catch { return ""; } })
    .filter(Boolean);
  const list = [...split(process.env.FRONTEND_URL), ...split(process.env.SEB_ALLOWED_ORIGINS), ...split(process.env.OFFLINE_EXAMS_ORIGINS)];
  for (const pair of String(process.env.DB_TENANT_ORIGIN_MAP || "").split(",")) {
    const t = pair.trim();
    const i = t.lastIndexOf(":");
    const o = (i > 7 ? t.slice(0, i) : t).trim().replace(/\/+$/, "");
    try { if (/^https?:\/\//i.test(o)) list.push(new URL(o).origin); } catch { /* ignore */ }
  }
  const out = [...new Set(list)];
  // www / bare twins
  for (const o of [...out]) {
    try {
      const u = new URL(o);
      const twin = u.hostname.startsWith("www.") ? u.hostname.slice(4) : `www.${u.hostname}`;
      if (u.hostname.split(".").length >= 2 && !/localhost|vercel\.app|onrender\.com/.test(u.hostname)) out.push(`${u.protocol}//${twin}${u.port ? ":" + u.port : ""}`);
    } catch { /* ignore */ }
  }
  return [...new Set(out)];
}

function pickOrigin(asked) {
  const allowed = allowedOrigins();
  let o = "";
  try { o = /^https?:\/\//i.test(String(asked || "")) ? new URL(asked).origin : ""; } catch { o = ""; }
  if (o && allowed.includes(o)) return o;
  return allowed[0] || o || "http://localhost:5173";
}

/* ---------------- one-click start from the student site ----------------
   The student presses "Go to offline exams" on the student site (POST
   /e-assessments/public/offline-launch, or exam-login for an offline paper). That answers
   with a launch code. The code goes into the .seb file's start address, Safe Exam Browser
   opens the offline exams page with it, and the page swaps it (POST /offline-exams/launch)
   for the encrypted paper and the upload ticket, so the student does not sign in again.
   The exam password is NOT sent: the student types it on the offline page once the
   internet is off. Short-lived (15 minutes); one device per code. */
const LAUNCH_MINUTES = 15;
const launchUses = new Map(); // jti -> { device, exp }
const launchSecret = () => process.env.JWT_SECRET || "doravo_core_secret";
function signLaunch({ tenant, studentId, assessmentId }) {
  const jwt = require("jsonwebtoken");
  return jwt.sign({ typ: "oe-launch", t: String(tenant || "default"), sid: Number(studentId), aid: Number(assessmentId) },
    launchSecret(), { expiresIn: `${LAUNCH_MINUTES}m`, jwtid: require("crypto").randomBytes(9).toString("base64url") });
}
function verifyLaunch(code, deviceId, nowMs = Date.now()) {
  const jwt = require("jsonwebtoken");
  let c;
  try { c = jwt.verify(String(code || ""), launchSecret()); } catch (e) {
    throw new OfflineError(400, "LAUNCH_EXPIRED", e && e.name === "TokenExpiredError"
      ? "This start link has expired. Go back to the student site and press Go to offline exams again."
      : "This start link is not valid. Go back to the student site and press Go to offline exams again.");
  }
  if (!c || c.typ !== "oe-launch" || !c.sid || !c.aid) throw new OfflineError(400, "LAUNCH_INVALID", "This start link is not valid. Go back to the student site and press Go to offline exams again.");
  for (const [k, v] of launchUses) if (v.exp < nowMs) launchUses.delete(k);
  const used = c.jti && launchUses.get(c.jti);
  const dev = String(deviceId || "");
  if (used && used.device !== dev) throw new OfflineError(409, "LAUNCH_USED", "This start link was already used on another computer. Go back to the student site and press Go to offline exams again.");
  if (c.jti && !used) launchUses.set(c.jti, { device: dev, exp: (c.exp || 0) * 1000 });
  return c;
}
async function redeemLaunch(pool, repo, { tenant, claims, deviceId, platform, loadImage, now = Date.now() }) {
  if (String(claims.t) !== String(tenant || "default")) throw new OfflineError(400, "LAUNCH_INVALID", "This start link is for another school.");
  const student = await repo.getStudent(pool, claims.sid);
  if (!student) throw new OfflineError(404, "NO_STUDENT", "Your student account was not found.");
  const out = await studentPack(pool, repo, { tenant, student, assessmentId: claims.aid, deviceId, platform, loadImage, now });
  const settings = await getSchoolSettings(pool, repo);
  const rooms = !settings.room_laptops ? [] : (await repo.listRooms(pool))
    .filter((r) => r.is_active && r.address && r.address_at && now - new Date(r.address_at).getTime() < 20 * 3600000)
    .map((r) => ({ id: r.id, name: r.name, address: r.address }));
  let examRooms = [];
  try { examRooms = (await repo.listStudentGroups(pool, student.id)).map((g) => g.name); } catch { examRooms = []; }
  return {
    ...out,
    student: { id: student.id, name: student.name || student.username, adm: student.admissionNo || "", username: student.username },
    mode: { room_laptops: settings.room_laptops, sync_after: settings.sync_after, internet_lock: settings.internet_lock, exam_rooms: examRooms },
    rooms,
  };
}

const localIps = () => Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === "IPv4").map((i) => i.address);

module.exports = {
  OfflineError, MIN_PASSWORD_LENGTH, ROOM_COPY_AUTO_SUBMIT_HOURS, EAT_OFFSET_MS,
  schoolNow, toRealMs, dayBounds, paperMeta, ensureCa, issueRoomCertificate, isPrivateIPv4,
  makeImageLoader, buildPack, studentToday, studentPack, assertDownloadable, signLaunch, verifyLaunch, redeemLaunch, LAUNCH_MINUTES, cleanAnswers, toSubmitArray, textToHtml, essayHtml,
  finalizeCopies, syncFromStudent, roomToday, roomUpload, submitRoomCopy, autoSubmitOldRoomCopies,
  setOffline, staffOverview, allowedOrigins, pickOrigin, localIps,
  isEnabled, getSchoolSettings, setSchoolEnabled, setSchoolSettings, staffMainExams, staffMainExam, setMainExamOffline,
  invigilatorOf, isExamOffice, staffGroups, staffGroup, createGroup, updateGroup, deleteGroup, setGroupInvigilators,
  addGroupStudents, removeGroupStudents, invigilatorCandidates, studentPicker, invigilatorRooms, invigilatorRoom,
  _caches: { caCache, packCache },
};
