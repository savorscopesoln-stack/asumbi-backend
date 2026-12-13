/* =========================================================================
   JOINT EXAMS (update 85) — teachers of one school set ONE main exam together.
   An exam (e.g. "End of Term 1 2027 — Grade 9") has one paper per subject; any teacher adds
   questions with their marking guide to any subject paper while the exam is open. Each question
   remembers who wrote it. The office (or the teacher who started the exam) locks it, then
   downloads every subject paper and, as SEPARATE documents, every marking scheme.
   This file is pure (no database): limits, cleaning, who may do what, progress and the paper
   document handed to the shared paper builder (utils/market/paper.js).
========================================================================= */
const MR = require("../market/rules");

const STAFF_ROLES = Object.freeze(["teacher", "admin", "module_admin", "sub_admin", "sub_admin_2"]);
const LIMITS = Object.freeze({ title: [3, 160], level: 60, subject: [2, 80], instructions: 2000, note: 1000, papers: 40, questionsPerPaper: 200, duration: [5, 600] });
const EXAM_STATUS = Object.freeze({ open: "Open — teachers are adding questions", locked: "Locked — ready to print" });
const PAPER_STATUS = Object.freeze({ drafting: "Drafting", ready: "Ready" });

const str = (v) => (v == null ? "" : String(v)).replace(/\u0000/g, "").trim();
const clip = (v, n) => str(v).slice(0, n);
const int = (v, d = null) => { const n = Number.parseInt(v, 10); return Number.isFinite(n) ? n : d; };
const bad = (message, status = 400) => Object.assign(new Error(message), { status });

/* ---------------- who may do what ---------------- */
const isStaff = (u) => !!u && !u.examOnly && STAFF_ROLES.includes(String(u.role || "").toLowerCase());
/* The office: the admin, or a module admin / sub-admin with the E-Assessments page (the page that runs exams). */
function isOffice(u) {
  if (!u || u.examOnly) return false;
  const role = String(u.role || "").toLowerCase();
  if (role === "admin") return true;
  return ["module_admin", "sub_admin", "sub_admin_2"].includes(role) && Array.isArray(u.permissions) && u.permissions.includes("E-Assessments");
}
/* Teacher ids and office ids come from different tables, so a person is (role, id). */
const sameUser = (u, id, role) => !!u && id != null && Number(u.id) === Number(id) && String(u.role || "").toLowerCase() === String(role || "").toLowerCase();
/* Manage = change the exam's details, lock / unlock, remove papers, delete it. */
const canManage = (u, exam) => isOffice(u) || (!!exam && sameUser(u, exam.created_by, exam.created_role));
/* A question can be changed by the teacher who wrote it, or by whoever manages the exam. */
const canEditQuestion = (u, exam, q) => canManage(u, exam) || (!!q && sameUser(u, q.author_id, q.author_role));
function assertOpen(exam) {
  if (!exam) throw bad("That exam was not found.", 404);
  if (exam.status === "locked") throw bad("This exam is locked. Ask the person who manages it to unlock it first.", 409);
}

/* ---------------- cleaning ---------------- */
function cleanExam(body) {
  const b = body && typeof body === "object" ? body : {};
  const title = clip(b.title, LIMITS.title[1]);
  if (title.length < LIMITS.title[0]) throw bad("Give the exam a name, e.g. \"End of Term 1 2027 — Grade 9\".");
  const term = int(b.term);
  const year = int(b.year);
  return {
    title,
    level: clip(b.level, LIMITS.level) || null,
    term: term >= 1 && term <= 9 ? term : null,
    year: year >= 2000 && year <= 2100 ? year : null,
    instructions: clip(b.instructions, LIMITS.instructions) || null,
  };
}
function cleanSubjects(list) {
  const out = [];
  const seen = new Set();
  for (const s of Array.isArray(list) ? list : []) {
    const name = clip(s && typeof s === "object" ? s.name : s, LIMITS.subject[1]);
    if (name.length < LIMITS.subject[0] || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const id = int(s && s.subjectId);
    out.push({ name, subjectId: id > 0 ? id : null });
  }
  return out.slice(0, LIMITS.papers);
}
function cleanPaper(body) {
  const b = body && typeof body === "object" ? body : {};
  const out = {};
  if ("durationMin" in b) {
    const d = b.durationMin === "" || b.durationMin == null ? null : int(b.durationMin);
    out.durationMin = d == null ? null : Math.min(LIMITS.duration[1], Math.max(LIMITS.duration[0], d));
  }
  if ("instructions" in b) out.instructions = clip(b.instructions, LIMITS.instructions) || null;
  if ("status" in b) out.status = PAPER_STATUS[b.status] ? b.status : "drafting";
  return out;
}
/* Same question shape as the marketplace (mcq / short / structured / essay, marks, marking guide). */
function cleanQuestion(q) {
  const c = MR.cleanQuestion(q, 0);
  delete c.id;
  if (!c.text) throw bad("Type the question.");
  if (c.type === "mcq") {
    const filled = (c.options || []).filter((o) => o.text);
    if (filled.length < 2) throw bad("A multiple-choice question needs at least two answer choices.");
  }
  return c;
}
function cleanNote(body) {
  const t = clip(body && body.body, LIMITS.note);
  if (!t) throw bad("Type your note.");
  return t;
}

/* ---------------- progress ---------------- */
const hasAnswer = (q) => (q.type === "mcq" ? !!q.answer : !!str(q.guide));
/** questions: [{ data }] (or plain question objects) -> { questions, marks, missingScheme, contributors:[name] } */
function paperProgress(questions = []) {
  const qs = questions.map((x) => (x && x.data ? x.data : x));
  const names = [];
  for (const x of questions) { const n = x && x.author_name; if (n && !names.includes(n)) names.push(n); }
  return {
    questions: qs.length,
    marks: qs.reduce((s, q) => s + (Number(q.marks) || 0), 0),
    missingScheme: qs.filter((q) => !hasAnswer(q)).length,
    contributors: names,
  };
}
/** What still needs doing before the exam is printed (shown on the exam page and when locking). */
function examProblems(papers = []) {
  const p = [];
  if (!papers.length) p.push("Add the subject papers.");
  for (const x of papers) {
    const g = x.progress || paperProgress(x.questions || []);
    if (!g.questions) p.push(`${x.subject}: no questions yet.`);
    else if (g.missingScheme) p.push(`${x.subject}: ${g.missingScheme} question${g.missingScheme === 1 ? " has" : "s have"} no answer or marking guide.`);
  }
  return p;
}

/* ---------------- the document ---------------- */
/** -> { meta, content } for buildPaperPdf / buildPaperDocx (scheme printed when asked) */
function paperDoc(exam, paper, questions = []) {
  const qs = questions.map((x) => (x && x.data ? x.data : x));
  return {
    meta: { title: exam.title, subject: paper.subject, level: exam.level || "", term: exam.term || null, year: exam.year || null, durationMin: paper.duration_min || paper.durationMin || null },
    content: { instructions: paper.instructions || exam.instructions || "", questions: qs },
  };
}
const footerFor = (schoolName) => `${schoolName ? `${schoolName} · ` : ""}Joint exam set by the school's teachers · Doravo Core`;

module.exports = {
  STAFF_ROLES, LIMITS, EXAM_STATUS, PAPER_STATUS,
  isStaff, isOffice, sameUser, canManage, canEditQuestion, assertOpen,
  cleanExam, cleanSubjects, cleanPaper, cleanQuestion, cleanNote,
  hasAnswer, paperProgress, examProblems, paperDoc, footerFor, bad,
};
