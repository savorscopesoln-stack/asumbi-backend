/* Shared, dependency-free contract for Doravo's central LAN exam server. */
"use strict";
const crypto = require("crypto");
const EAT = 3 * 60 * 60 * 1000;
const SECURITY_FIELDS = ["require_camera", "require_screen_share", "require_fullscreen", "lock_on_violations"];
const MAX_ANSWER = 6 * 1024 * 1024;
const MAX_IMAGE = 8 * 1024 * 1024;
const id = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const bool = (v, fallback = false) => v == null || v === "" ? fallback : v === true || v === 1 || v === "1" || String(v).toLowerCase() === "true";
const activeStudent = (v) => !String(v ?? "").trim() || String(v).trim().toLowerCase() === "active";
const wallMs = (v) => { if (v == null || v === "") return null; const s = String(v); const bare = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(s); const d = new Date(bare ? `${s}Z` : s); return Number.isNaN(d.getTime()) ? null : d.getTime() - EAT; };
const realMs = (v) => { if (v == null || v === "") return null; const d = new Date(String(v)); return Number.isNaN(d.getTime()) ? null : d.getTime(); };
const sha = (v) => crypto.createHash("sha256").update(String(v || ""), "utf8").digest("hex");
const safeEqual = (a, b) => { const x = Buffer.from(String(a || "")); const y = Buffer.from(String(b || "")); return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y); };
const token = () => { const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; let s = ""; for (const b of crypto.randomBytes(12)) { if (s.length < 6) s += alphabet[b % alphabet.length]; } return s; };
const uuid = () => crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString("hex");

function security(row = {}) {
  const out = {};
  for (const f of SECURITY_FIELDS) out[f] = bool(row[f], true);
  if (row.accessibility_mode != null) out.accessibility_mode = bool(row.accessibility_mode);
  return out;
}
function fields(a = {}) {
  const out = {};
  for (const k of ["id", "title", "subject", "class_id", "class_name", "year_of_study", "duration_minutes", "total_marks", "instructions", "status", "active_status", "available_from", "available_until", "started_at", "schedule_opened_at", "schedule_closed_at", "music_paper", "art_paper", "auto_capitalize", "auto_fullstop", "use_device_cache", "desktop_only", "require_seb", "restrict_students", "offline_mode", "venue", "session_status", "session_id", "main_examination_id", "main_exam_name"]) if (a[k] !== undefined) out[k] = a[k];
  Object.assign(out, security(a));
  if (typeof a.cover_page_url === "string" && (safeImage(a.cover_page_url) || /^data:application\/pdf;base64,[A-Za-z0-9+/=]+$/i.test(a.cover_page_url))) out.cover_page_url = `/api/e-assessments/${a.id}/cover`;
  return out;
}
function effective(p) {
  const a = p.assessment || {};
  const s = p.session || {};
  const from = s.from_ms ?? wallMs(s.start_time) ?? a.available_from_ms ?? wallMs(a.available_from);
  const until = s.until_ms ?? wallMs(s.end_time) ?? a.available_until_ms ?? wallMs(a.available_until);
  const start = a.started_at_ms ?? realMs(a.started_at);
  return { from, until, start, duration: Number(a.duration_minutes || s.duration_minutes || 30), active: a.active_status === undefined ? true : String(a.active_status).toLowerCase() === "active", status: a.status || "", sessionStatus: s.status || a.session_status || "" };
}
function rosterRow(row = {}) {
  return { id: id(row.id), username: String(row.username || ""), name: String(row.name || ""), status: row.status ?? "", is_allowed: bool(row.is_allowed), is_deactivated: bool(row.is_deactivated), has_submission: bool(row.has_submission), resit_allowed: bool(row.resit_allowed), attempt_no: Number(row.attempt_no) || 1, resit_policy: row.resit_policy || null, session_status: row.session_status || null, accessibility_mode: bool(row.accessibility_mode) };
}
function eligible(p, student) {
  if (!student) return { allowed: false, code: "NOT_FOUND", message: "No student account found with that assessment number." };
  if (!activeStudent(student.status)) return { allowed: false, code: "STUDENT_INACTIVE", message: "Your account isn't active, so you can't take this assessment. Please contact the school office." };
  if (student.is_deactivated) return { allowed: false, code: "DEACTIVATED", message: "Your e-assessment access has been deactivated. Please contact your teacher or the school office." };
  if (bool((p.assessment || {}).restrict_students) && !student.is_allowed) return { allowed: false, code: "NOT_ALLOWED", message: "You haven't been permitted to sit this assessment. Please contact your teacher or the school office." };
  return { allowed: true };
}
function windowCheck(p, now = Date.now(), skip = false) {
  const e = effective(p);
  if (skip) return { allowed: true };
  if (e.from && now < e.from) return { allowed: false, code: "NOT_OPEN_YET", message: "This assessment has not opened yet." };
  if (e.until && now >= e.until) return { allowed: false, code: "CLOSED", message: "This assessment has closed." };
  if (e.sessionStatus === "draft") return { allowed: false, code: "NOT_OPEN_YET", message: "This timetable has not been published." };
  if (["ended", "completed", "cancelled", "canceled"].includes(e.sessionStatus)) return { allowed: false, code: "CLOSED", message: "This timetable session has ended." };
  return { allowed: true };
}
function isOpen(p, now = Date.now()) {
  if (p.local_active === false) return false;
  if (p.local_active === true) return true;
  const e = effective(p);
  if (e.sessionStatus && !["scheduled", "active", "published"].includes(e.sessionStatus)) return false;
  if (e.active) return true;
  if (p.assessment?.schedule_opened_at || p.assessment?.schedule_closed_at) return false;
  if (e.status && e.status !== "approved") return false;
  return !!(e.from && now >= e.from && (!e.until || now < e.until));
}
function clockAnchor(p, session, now = Date.now()) {
  if (!session?.activated_at) return null;
  const e = effective(p); let anchor = session.activated_at;
  if ((session.attempt_no || 1) <= 1) for (const v of [e.start, p.local_started_at, e.from]) if (v && v <= now && v < anchor) anchor = v;
  return anchor;
}
function secondsLeft(p, session, now = Date.now()) {
  if (!session?.activated_at) return effective(p).duration * 60;
  const e = effective(p); const anchor = clockAnchor(p, session, now);
  return Math.max(0, Math.ceil((anchor + (e.duration + (session.extra_minutes || 0)) * 60000 - now) / 1000));
}
function safeImage(v) { return typeof v === "string" && /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(v) && v.length <= MAX_IMAGE * 1.4 ? v : null; }
function publicPaper(p) {
  const a = p.assessment || {};
  const questions = (p.questions || []).map((q) => ({
    id: id(q.id), question_text: q.question_text || "", question_type: q.question_type || "mcq", marks: q.marks || 0,
    options: (p.options || []).filter((o) => id(o.question_id) === id(q.id)).map((o) => ({ option_label: o.option_label, option_text: o.option_text })),
    images: (p.images || []).filter((i) => id(i.question_id) === id(q.id)).map((i) => ({ id: i.id, image_url: safeImage(i.src) || safeImage(i.image_url) })).filter((i) => i.image_url),
  }));
  return { assessment: fields(a), questions };
}
function cleanEssay(text) {
  const src = String(text || "");
  if (src.length > MAX_ANSWER) return null;
  const allowed = new Set(["p", "div", "br", "b", "strong", "i", "em", "u", "s", "strike", "sub", "sup", "ul", "ol", "li", "table", "thead", "tbody", "tr", "td", "th", "img"]);
  const attr = (s, n) => { const m = new RegExp(`(?:^|\\s)${n}=["']([^"']*)["']`, "i").exec(s); return m ? m[1] : ""; };
  let out = src.replace(/<!--[^]*?-->|<(script|style|iframe|object|embed|svg|math)\b[^>]*>[^]*?<\/\1\s*>/gi, "");
  out = out.replace(/<\/?([a-z][a-z0-9]*)\b([^>]*)>/gi, (whole, name, attrs) => {
    const tag = name.toLowerCase(); if (!allowed.has(tag)) return "";
    if (whole.startsWith("</")) return tag === "br" || tag === "img" ? "" : `</${tag}>`;
    if (tag === "br") return "<br>";
    if (tag === "img") {
      const src = attr(attrs, "src"); if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/i.test(src) || attr(attrs, "data-music-sheet") !== "1") return "";
      const tpl = attr(attrs, "data-tpl"); return `<img data-music-sheet="1" data-tpl="${/^[\w-]{1,24}$/.test(tpl) ? tpl : "blank"}" src="${src}" alt="Music sheet">`;
    }
    if (tag === "td" || tag === "th") { const a = []; for (const k of ["colspan", "rowspan"]) { const v = attr(attrs, k); if (/^[1-9]\d?$/.test(v)) a.push(`${k}="${v}"`); } return `<${tag}${a.length ? " " + a.join(" ") : ""}>`; }
    return `<${tag}>`;
  });
  return out;
}
function cleanAnswers(raw, p) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const q of p.questions || []) {
    const v = src[q.id]; if (v == null) continue;
    if (q.question_type === "essay" || q.question_type === "descriptive") {
      const t = cleanEssay(v); if (t !== null && t.trim()) out[q.id] = t;
    } else {
      const val = String(v).trim(); if ((p.options || []).some((o) => id(o.question_id) === id(q.id) && String(o.option_label) === val)) out[q.id] = val;
    }
  }
  return out;
}
function submitArray(raw, p) {
  const qBy = new Map((p.questions || []).map((q) => [String(q.id), q]));
  return Object.entries(cleanAnswers(raw, p)).map(([qid, v]) => ({ question_id: Number(qid), ...(["essay", "descriptive"].includes(qBy.get(qid)?.question_type) ? { essay_answer: v } : { selected_answer: v }) }));
}
function normalizePackage(raw) {
  if (!raw || typeof raw !== "object") throw new Error("The school did not return a package.");
  if (Array.isArray(raw)) return raw.flatMap((v) => normalizePackage(v));
  const p = raw.package ? { ...(raw.tenant_key && !raw.package.tenant_key ? { tenant_key: raw.tenant_key } : {}), ...raw.package } : raw;
  if (p.examination || Array.isArray(p.subjects)) {
    const out = [];
    for (const subject of p.subjects || []) { if (subject.package) { const child = normalizePackage(subject.package)[0]; if (p.tenant_key && !child.tenant_key) child.tenant_key = String(p.tenant_key).toLowerCase(); if (p.tenant_key && child.tenant_key && String(child.tenant_key).toLowerCase() !== String(p.tenant_key).toLowerCase()) throw new Error("This exam package contains papers from different Doravo schools."); const t = (p.timetable || []).find((x) => id(x.id) === id(subject.session_id)); if (t) { child.session = { ...t, from_ms: t.from_ms ?? wallMs(t.start_time), until_ms: t.until_ms ?? wallMs(t.end_time) }; if (t.instructions && !String(child.assessment.instructions || "").includes(t.instructions)) child.assessment.instructions = [t.instructions, child.assessment.instructions].filter(Boolean).join("\n"); } if (subject.session_id) child.assessment.session_id = subject.session_id; if (p.examination) { child.assessment.main_examination_id = p.examination.id; child.assessment.main_exam_name = p.examination.name; } out.push(child); } }
    return out;
  }
  if (!id(p.assessment?.id) || !Array.isArray(p.questions) || !Array.isArray(p.roster)) throw new Error("This package is not a Doravo assessment package (assessment, questions and roster are required).");
  const session = p.session ? { ...p.session, from_ms: p.session.from_ms ?? wallMs(p.session.start_time), until_ms: p.session.until_ms ?? wallMs(p.session.end_time) } : undefined;
  const assessment = { ...p.assessment, id: id(p.assessment.id) };
  if (session?.instructions && !String(assessment.instructions || "").includes(session.instructions)) assessment.instructions = [session.instructions, assessment.instructions].filter(Boolean).join("\n");
  return [{ ...p, ...(p.tenant_key ? { tenant_key: String(p.tenant_key).toLowerCase() } : {}), assessment, ...(session ? { session } : {}), roster: p.roster.map(rosterRow), questions: p.questions.map((q) => ({ ...q, id: id(q.id) })), options: p.options || [], images: p.images || [] }];
}
module.exports = { EAT, SECURITY_FIELDS, MAX_ANSWER, MAX_IMAGE, id, bool, activeStudent, wallMs, realMs, sha, safeEqual, token, uuid, security, fields, effective, rosterRow, eligible, windowCheck, isOpen, clockAnchor, secondsLeft, safeImage, publicPaper, cleanEssay, cleanAnswers, submitArray, normalizePackage };
