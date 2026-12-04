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
async function getSchoolSettings(pool, repo) {
  const s = await repo.getSettings(pool);
  return { enabled: s.enabled === "1" };
}
async function setSchoolEnabled(pool, repo, { enabled, userId }) {
  await repo.setSetting(pool, "enabled", enabled ? "1" : "0", userId);
  return getSchoolSettings(pool, repo);
}
const notEnabled = () => new OfflineError(409, "OFF", "Offline exams are not turned on for this school, so exams run online as usual. An administrator can turn them on in Invigilation, Setup.");

/* ---------------- student: today's papers + downloads ---------------- */
async function studentToday(pool, repo, { studentId, now = Date.now() }) {
  if (!(await isEnabled(pool, repo))) return { server_time: now, enabled: false, papers: [], rooms: [] };
  const labelled = schoolNow(now);
  const { dayEnd } = dayBounds(labelled);
  const rows = await repo.listStudentPapers(pool, studentId, { dayEnd, now: labelled });
  const rooms = (await repo.listRooms(pool))
    .filter((r) => r.is_active && r.address && r.address_at && now - new Date(r.address_at).getTime() < 20 * 3600000)
    .map((r) => ({ id: r.id, name: r.name, address: r.address }));
  return {
    server_time: now,
    enabled: true,
    papers: rows.map((p) => ({
      ...paperMeta(p),
      already_submitted: !!p.already_submitted,
      ready: !p.already_submitted && Number(p.password_length) >= MIN_PASSWORD_LENGTH && Number(p.question_count) > 0,
    })),
    rooms,
  };
}

async function studentPack(pool, repo, { tenant, student, assessmentId, deviceId, platform, loadImage, now = Date.now() }) {
  if (!(await isEnabled(pool, repo))) throw notEnabled();
  const paper = await repo.getPaper(pool, assessmentId);
  if (!paper || !paper.offline_mode) throw new OfflineError(404, "NOT_OFFLINE", "This paper is not set up for offline exams.");
  if (paper.status !== "approved") throw new OfflineError(409, "NOT_APPROVED", "This paper has not been approved yet.");
  const labelled = schoolNow(now);
  const { dayEnd } = dayBounds(labelled);
  if (paper.session_id && paper.session_status === "draft") throw new OfflineError(409, "NOT_PUBLISHED", "The timetable for this examination has not been published yet.");
  if (!paper.available_from || !paper.available_until) throw new OfflineError(409, "NO_WINDOW", "This paper has no scheduled time yet.");
  if (new Date(paper.available_until) <= labelled) throw new OfflineError(409, "CLOSED", "This paper's time has already ended.");
  if (new Date(paper.available_from) >= dayEnd) throw new OfflineError(409, "NOT_TODAY", "This paper is not scheduled for today. Download it on the day of the exam.");
  if (Number(paper.password_length) < MIN_PASSWORD_LENGTH) throw new OfflineError(409, "NO_PASSWORD", "This paper has no exam password yet. Ask the exams office.");
  if (!(await repo.isStudentEligible(pool, assessmentId, student.id))) throw new OfflineError(403, "NOT_ELIGIBLE", "You are not registered for this paper.");
  if (await repo.hasSubmission(pool, assessmentId, student.id)) throw new OfflineError(409, "ALREADY_SUBMITTED", "You have already submitted this paper.");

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
      if (text.trim() && text.length <= MAX_TEXT_ANSWER) clean[q.id] = text;
    }
  }
  return clean;
}

function toSubmitArray(cleanMap, questions) {
  const out = [];
  for (const q of questions) {
    if (!(q.id in cleanMap)) continue;
    if (q.question_type !== "essay") out.push({ question_id: q.id, selected_option: cleanMap[q.id] });
    else out.push({ question_id: q.id, essay_answer: textToHtml(cleanMap[q.id]) });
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
  return { date: day.toISOString().slice(0, 10), enabled: await isEnabled(pool, repo), papers, rooms, pending_room_copies: pending, flagged_copies: flagged, events };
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

const localIps = () => Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === "IPv4").map((i) => i.address);

module.exports = {
  OfflineError, MIN_PASSWORD_LENGTH, ROOM_COPY_AUTO_SUBMIT_HOURS, EAT_OFFSET_MS,
  schoolNow, toRealMs, dayBounds, paperMeta, ensureCa, issueRoomCertificate, isPrivateIPv4,
  makeImageLoader, buildPack, studentToday, studentPack, cleanAnswers, toSubmitArray, textToHtml,
  finalizeCopies, syncFromStudent, roomToday, roomUpload, submitRoomCopy, autoSubmitOldRoomCopies,
  setOffline, staffOverview, allowedOrigins, pickOrigin, localIps,
  isEnabled, getSchoolSettings, setSchoolEnabled, staffMainExams, staffMainExam, setMainExamOffline,
  _caches: { caCache, packCache },
};
