/* =========================================================================
   PROFESSIONAL DOCUMENTS (update 27): schemes of work, lesson plans, records of work.
   Mounted at /api/prof-docs behind protect (Core: every school has it).

   Formats follow the school type (utils/profDocFormats.js): KICD CBE for primary / junior / senior,
   DTE for teacher training colleges, CDACC CBET learning + session plans for TVET, KNEC modular for
   technical institutes, Cambridge / Edexcel / IB MYP / American unit-based plans for international schools.
   Content: the built-in KICD curriculum library (Grades 1 to 12, utils/curriculumLibrary.js) plus the
   school's own designs (missing subjects, edited copies, every non-KICD syllabus).
   Workflow: teacher drafts -> submits -> the HoD / Deputy (office page "Professional Documents", or a
   teacher named a reviewer in the settings) comments, returns or approves -> the PDF carries the stamp.

   Everyone signed in (teachers and office):
     GET  /meta                         type, format, words, term weeks, my role here
     GET  /library                      designs for this school type (built-in + school)
     GET  /library/:key                 one design (school copy wins over the built-in one)
     GET  /docs                         ?kind&term&year&status&teacherId (teachers: own + those they review)
     GET  /docs/:id                     with comments
     GET  /docs/:id/export/:fmt         pdf | docx | excel (registered, QR on the PDF)
   Teachers:
     GET  /my/assignments               my subjects and classes, with the matching library design
     POST /generate/scheme              { designKey, subNos[], weeks, lessonsPerWeek, startWeek, breaks[], lessonsOverride } -> preview rows
     POST /docs                         { kind, subject, className, subjectId?, classId?, term, year, title?, header, rows, designKey? }
     PUT  /docs/:id                     owner, while draft or returned
     DELETE /docs/:id                   owner, while draft or returned (office: any)
     POST /docs/:id/record              a record of work from this scheme
     POST /docs/:id/lesson-plan         { rowIndex } a lesson plan from one scheme lesson
     POST /docs/:id/submit
   Reviewers (office page or named reviewer teachers, never their own documents):
     POST /docs/:id/comment             { text }   (owners can reply too)
     POST /docs/:id/return              { comment }
     POST /docs/:id/approve             { comment? }
     GET  /compliance                   ?term&year  who has / has not submitted, per teaching assignment
     GET  /compliance/:fmt              pdf | excel
   Office:
     GET/PUT /settings                  { reviewers: [{ teacherId, subjects[] }], reviewerTitle, termWeeks, breaks }
     POST /library                      a school design { subject, grade?, level?, lessonsPerWeek, edition?, strands[], baseKey? }
     PUT  /library/school/:id, DELETE /library/school/:id
========================================================================= */
const express = require("express");
const sql = require("mssql");
const F = require("../utils/profDocFormats");
const G = require("../utils/profDocsGen");
const CAM = require("../utils/cambridgePlanning");
const LIB = require("../utils/curriculumLibrary");
const X = require("../utils/profDocExport");
const P = require("../utils/pedagogy");

const router = express.Router();
const PAGE = "Professional Documents";
const KIND_SET = new Set(Object.keys(F.KINDS));
const STATUSES = new Set(["draft", "submitted", "returned", "approved"]);

const role = (req) => String(req.user?.role || "").toLowerCase().trim();
const uid = (req) => Number.parseInt(req.user?.id, 10);
const actor = (req) => String(req.user?.name || req.user?.username || "Staff").slice(0, 160);
const toInt = (v, d = null) => { const n = Number.parseInt(v, 10); return Number.isFinite(n) ? n : d; };
const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const fail = (res, tag, err, message) => { console.error(`PROF DOCS ${tag}:`, err && err.message); res.status(500).json({ message }); };
const clip = (v, n) => String(v == null ? "" : v).slice(0, n);
const lower = (s) => String(s || "").trim().toLowerCase();

/* ---------------- schema ---------------- */
async function ensureProfDocsSchema(pool) {
  try {
    await pool.request().query(`
      IF OBJECT_ID(N'prof_docs', N'U') IS NULL
      CREATE TABLE prof_docs (
        id INT IDENTITY(1,1) PRIMARY KEY,
        teacher_id INT NOT NULL,
        teacher_name NVARCHAR(160) NULL,
        kind NVARCHAR(20) NOT NULL,
        format NVARCHAR(20) NOT NULL,
        subject_id INT NULL,
        subject NVARCHAR(160) NOT NULL,
        class_id INT NULL,
        class_name NVARCHAR(120) NOT NULL,
        term INT NOT NULL,
        year INT NOT NULL,
        title NVARCHAR(200) NULL,
        design_key NVARCHAR(90) NULL,
        source_id INT NULL,
        header_json NVARCHAR(MAX) NULL,
        body_json NVARCHAR(MAX) NULL,
        status NVARCHAR(20) NOT NULL DEFAULT 'draft',
        submitted_at DATETIME NULL,
        reviewed_by INT NULL,
        reviewed_by_name NVARCHAR(160) NULL,
        reviewed_at DATETIME NULL,
        approved_at DATETIME NULL,
        created_at DATETIME NOT NULL DEFAULT GETDATE(),
        updated_at DATETIME NOT NULL DEFAULT GETDATE()
      );
      IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = 'IX_prof_docs_term' AND object_id = OBJECT_ID(N'prof_docs'))
      CREATE INDEX IX_prof_docs_term ON prof_docs (year, term, kind) INCLUDE (teacher_id, status);
      IF OBJECT_ID(N'prof_doc_comments', N'U') IS NULL
      CREATE TABLE prof_doc_comments (
        id INT IDENTITY(1,1) PRIMARY KEY,
        doc_id INT NOT NULL,
        author_id INT NULL,
        author_name NVARCHAR(160) NULL,
        action NVARCHAR(20) NOT NULL DEFAULT 'comment',
        body NVARCHAR(2000) NULL,
        created_at DATETIME NOT NULL DEFAULT GETDATE()
      );
      IF OBJECT_ID(N'prof_curriculum', N'U') IS NULL
      CREATE TABLE prof_curriculum (
        id INT IDENTITY(1,1) PRIMARY KEY,
        base_key NVARCHAR(90) NULL,
        subject NVARCHAR(160) NOT NULL,
        level NVARCHAR(80) NULL,
        grade INT NULL,
        lessons_per_week INT NULL,
        edition NVARCHAR(160) NULL,
        strands NVARCHAR(MAX) NOT NULL,
        updated_at DATETIME NOT NULL DEFAULT GETDATE(),
        updated_by NVARCHAR(160) NULL
      );
      IF OBJECT_ID(N'prof_settings', N'U') IS NULL
      CREATE TABLE prof_settings (
        store_key NVARCHAR(40) NOT NULL PRIMARY KEY,
        value NVARCHAR(MAX) NULL,
        updated_at DATETIME NOT NULL DEFAULT GETDATE()
      );
    `);
  } catch (err) {
    console.error("⚠️  Professional documents schema ensure failed:", err.message);
  }
}

/* ---------------- repositories ---------------- */
const SUMMARY_COLS = `id, teacher_id, teacher_name, kind, format, subject_id, subject, class_id, class_name, term, year, title, design_key, source_id,
  status, submitted_at, reviewed_by, reviewed_by_name, reviewed_at, approved_at, created_at, updated_at`;
function rowToDoc(r, full) {
  if (!r) return null;
  const d = { ...r };
  if (full) { d.header = parse(r.header_json, {}); d.rows = parse(r.body_json, r.kind === "lesson_plan" ? {} : []); }
  delete d.header_json; delete d.body_json;
  return d;
}
function sqlRepo(pool) {
  const q = () => pool.request();
  return {
    async getSettings() {
      const r = await q().input("k", sql.NVarChar(40), "settings").query(`SELECT value FROM prof_settings WHERE store_key = @k`);
      return parse(r.recordset[0] && r.recordset[0].value, {});
    },
    async saveSettings(v) {
      await q().input("k", sql.NVarChar(40), "settings").input("v", sql.NVarChar(sql.MAX), JSON.stringify(v)).query(`
        IF EXISTS (SELECT 1 FROM prof_settings WHERE store_key = @k) UPDATE prof_settings SET value = @v, updated_at = GETDATE() WHERE store_key = @k
        ELSE INSERT INTO prof_settings (store_key, value) VALUES (@k, @v)`);
    },
    async listDocs(f) {
      const r = q(); const w = [];
      if (f.teacherId != null) { r.input("t", sql.Int, f.teacherId); w.push("teacher_id = @t"); }
      if (f.kind) { r.input("k", sql.NVarChar(20), f.kind); w.push("kind = @k"); }
      if (f.term) { r.input("term", sql.Int, f.term); w.push("term = @term"); }
      if (f.year) { r.input("y", sql.Int, f.year); w.push("year = @y"); }
      if (f.status) { r.input("s", sql.NVarChar(20), f.status); w.push("status = @s"); }
      if (f.sourceId) { r.input("src", sql.Int, f.sourceId); w.push("source_id = @src"); }
      const res = await r.query(`SELECT TOP 3000 ${SUMMARY_COLS} FROM prof_docs ${w.length ? `WHERE ${w.join(" AND ")}` : ""} ORDER BY updated_at DESC, id DESC`);
      return res.recordset.map((x) => rowToDoc(x, false));
    },
    async getDoc(id) {
      const r = await q().input("id", sql.Int, id).query(`SELECT * FROM prof_docs WHERE id = @id`);
      return rowToDoc(r.recordset[0], true);
    },
    async insertDoc(d) {
      const r = await q()
        .input("teacher_id", sql.Int, d.teacher_id).input("teacher_name", sql.NVarChar(160), d.teacher_name)
        .input("kind", sql.NVarChar(20), d.kind).input("format", sql.NVarChar(20), d.format)
        .input("subject_id", sql.Int, d.subject_id).input("subject", sql.NVarChar(160), d.subject)
        .input("class_id", sql.Int, d.class_id).input("class_name", sql.NVarChar(120), d.class_name)
        .input("term", sql.Int, d.term).input("year", sql.Int, d.year).input("title", sql.NVarChar(200), d.title)
        .input("design_key", sql.NVarChar(90), d.design_key).input("source_id", sql.Int, d.source_id)
        .input("h", sql.NVarChar(sql.MAX), JSON.stringify(d.header || {})).input("b", sql.NVarChar(sql.MAX), JSON.stringify(d.rows ?? []))
        .query(`INSERT INTO prof_docs (teacher_id, teacher_name, kind, format, subject_id, subject, class_id, class_name, term, year, title, design_key, source_id, header_json, body_json)
                OUTPUT INSERTED.id VALUES (@teacher_id, @teacher_name, @kind, @format, @subject_id, @subject, @class_id, @class_name, @term, @year, @title, @design_key, @source_id, @h, @b)`);
      return r.recordset[0].id;
    },
    async updateDoc(id, p) {
      const r = q().input("id", sql.Int, id); const set = ["updated_at = GETDATE()"];
      const map = { title: ["title", sql.NVarChar(200)], status: ["status", sql.NVarChar(20)], reviewed_by: ["reviewed_by", sql.Int], reviewed_by_name: ["reviewed_by_name", sql.NVarChar(160)],
        submitted_at: ["submitted_at", sql.DateTime], reviewed_at: ["reviewed_at", sql.DateTime], approved_at: ["approved_at", sql.DateTime], term: ["term", sql.Int], year: ["year", sql.Int],
        subject: ["subject", sql.NVarChar(160)], class_name: ["class_name", sql.NVarChar(120)] };
      for (const [k, [col, type]] of Object.entries(map)) if (k in p) { r.input(k, type, p[k]); set.push(`${col} = @${k}`); }
      if ("header" in p) { r.input("h", sql.NVarChar(sql.MAX), JSON.stringify(p.header)); set.push("header_json = @h"); }
      if ("rows" in p) { r.input("b", sql.NVarChar(sql.MAX), JSON.stringify(p.rows)); set.push("body_json = @b"); }
      await r.query(`UPDATE prof_docs SET ${set.join(", ")} WHERE id = @id`);
    },
    async deleteDoc(id) {
      await q().input("id", sql.Int, id).query(`DELETE FROM prof_doc_comments WHERE doc_id = @id; DELETE FROM prof_docs WHERE id = @id`);
    },
    async addComment(c) {
      await q().input("d", sql.Int, c.doc_id).input("a", sql.Int, c.author_id).input("n", sql.NVarChar(160), c.author_name).input("act", sql.NVarChar(20), c.action).input("b", sql.NVarChar(2000), c.body)
        .query(`INSERT INTO prof_doc_comments (doc_id, author_id, author_name, action, body) VALUES (@d, @a, @n, @act, @b)`);
    },
    async listComments(docId) {
      const r = await q().input("d", sql.Int, docId).query(`SELECT id, author_id, author_name, action, body, created_at FROM prof_doc_comments WHERE doc_id = @d ORDER BY created_at, id`);
      return r.recordset;
    },
    async listSchoolDesigns() {
      const r = await q().query(`SELECT id, base_key, subject, level, grade, lessons_per_week, edition, strands, updated_at, updated_by FROM prof_curriculum ORDER BY grade, subject`);
      return r.recordset.map((x) => ({ ...x, strands: parse(x.strands, []) }));
    },
    async saveSchoolDesign(d) {
      const r = q().input("base", sql.NVarChar(90), d.base_key).input("s", sql.NVarChar(160), d.subject).input("l", sql.NVarChar(80), d.level).input("g", sql.Int, d.grade)
        .input("lpw", sql.Int, d.lessons_per_week).input("e", sql.NVarChar(160), d.edition).input("st", sql.NVarChar(sql.MAX), JSON.stringify(d.strands)).input("by", sql.NVarChar(160), d.updated_by);
      if (d.id) {
        await r.input("id", sql.Int, d.id).query(`UPDATE prof_curriculum SET base_key=@base, subject=@s, level=@l, grade=@g, lessons_per_week=@lpw, edition=@e, strands=@st, updated_by=@by, updated_at=GETDATE() WHERE id=@id`);
        return d.id;
      }
      const res = await r.query(`INSERT INTO prof_curriculum (base_key, subject, level, grade, lessons_per_week, edition, strands, updated_by) OUTPUT INSERTED.id VALUES (@base, @s, @l, @g, @lpw, @e, @st, @by)`);
      return res.recordset[0].id;
    },
    async deleteSchoolDesign(id) { await q().input("id", sql.Int, id).query(`DELETE FROM prof_curriculum WHERE id = @id`); },
    async assignments(teacherId) {
      const r = q();
      if (teacherId != null) r.input("t", sql.Int, teacherId);
      try {
        const res = await r.query(`
          SELECT ts.teacher_id AS teacherId, t.name AS teacher, ts.subject_id AS subjectId, s.name AS subject, ts.class_id AS classId, c.name AS className
          FROM TeacherSubjects ts JOIN Subjects s ON s.id = ts.subject_id JOIN Classes c ON c.id = ts.class_id LEFT JOIN Teachers t ON t.id = ts.teacher_id
          ${teacherId != null ? "WHERE ts.teacher_id = @t" : ""}`);
        return res.recordset;
      } catch (err) {
        if (/Invalid object name|Invalid column/i.test(String(err.message))) return [];
        throw err;
      }
    },
    async teachers() {
      try { return (await q().query(`SELECT id, name FROM Teachers ORDER BY name`)).recordset; } catch { return []; }
    },
  };
}

/* In-memory repository with the same interface (tests). */
function memoryRepo(seed = {}) {
  const st = { settings: seed.settings || {}, docs: [], comments: [], designs: [], assignments: seed.assignments || [], teachers: seed.teachers || [], nextId: 1 };
  const now = () => new Date();
  const copy = (x) => JSON.parse(JSON.stringify(x));
  return {
    _state: st,
    async getSettings() { return copy(st.settings); },
    async saveSettings(v) { st.settings = copy(v); },
    async listDocs(f) {
      return st.docs.filter((d) => (f.teacherId == null || d.teacher_id === f.teacherId) && (!f.kind || d.kind === f.kind) && (!f.term || d.term === f.term) && (!f.year || d.year === f.year)
        && (!f.status || d.status === f.status) && (!f.sourceId || d.source_id === f.sourceId)).map((d) => { const o = copy(d); delete o.header; delete o.rows; return o; });
    },
    async getDoc(id) { const d = st.docs.find((x) => x.id === id); return d ? copy(d) : null; },
    async insertDoc(d) { const id = st.nextId++; st.docs.push({ ...copy(d), id, status: "draft", created_at: now(), updated_at: now() }); return id; },
    async updateDoc(id, p) { const d = st.docs.find((x) => x.id === id); if (d) Object.assign(d, copy(p), { updated_at: now() }); },
    async deleteDoc(id) { st.docs = st.docs.filter((x) => x.id !== id); st.comments = st.comments.filter((c) => c.doc_id !== id); },
    async addComment(c) { st.comments.push({ ...c, id: st.comments.length + 1, created_at: now() }); },
    async listComments(docId) { return st.comments.filter((c) => c.doc_id === docId); },
    async listSchoolDesigns() { return copy(st.designs); },
    async saveSchoolDesign(d) {
      if (d.id) { const i = st.designs.findIndex((x) => x.id === d.id); if (i >= 0) st.designs[i] = copy(d); return d.id; }
      const id = st.nextId++; st.designs.push({ ...copy(d), id }); return id;
    },
    async deleteSchoolDesign(id) { st.designs = st.designs.filter((x) => x.id !== id); },
    async assignments(teacherId) { return st.assignments.filter((a) => teacherId == null || Number(a.teacherId) === teacherId); },
    async teachers() { return st.teachers; },
  };
}

/* Injectable for tests. */
const deps = {
  repo: (req) => sqlRepo(req.pool),
  institution: (pool) => require("../utils/reportExport").getInstitutionHeader(pool),
  issue: (req, spec) => require("../utils/docKit/registry").issueForRequest(req, spec),
  protect: (req) => require("../utils/docKit/registry").protectFor(req),
  // update 34: in-app notifications (best-effort, never throw)
  notifyUsers: (pool, recipients, opts) => require("../utils/notify").notifyUsers(pool, recipients, opts),
  officeRecipients: (pool, page) => require("../utils/notify").officeRecipients(pool, page),
};

/* update 34: who hears about a document.
   Submitted  -> the reviewer teachers for that subject (HoD / Deputy), or the office when no teacher reviews it.
   Returned / approved / commented by someone else -> the teacher who prepared it. */
const KIND_WORD = { scheme: "scheme of work", lesson_plan: "lesson plan", record: "record of work" };
async function tellReviewers(req, ctx, doc, title, message) {
  try {
    const subj = lower(doc.subject);
    let recips = (ctx.settings.reviewers || [])
      .filter((x) => Number(x.teacherId) !== doc.teacher_id && (!(x.subjects || []).length || (x.subjects || []).map(lower).includes(subj)))
      .map((x) => ({ id: Number(x.teacherId), source: "Teachers" }));
    const office = !recips.length ? await deps.officeRecipients(req.pool, PAGE) : [];
    const common = { title, message, type: "prof_docs", createdBy: uid(req) || null, createdBySource: req.user?.source || null, createdByName: actor(req) };
    if (recips.length) await deps.notifyUsers(req.pool, recips, { ...common, link: "/teacher/professional-documents" });
    if (office.length) await deps.notifyUsers(req.pool, office, { ...common, link: "/professional-documents" });
  } catch (e) { console.log("PROF DOCS NOTIFY:", e.message); }
}
async function tellTeacher(req, doc, title, message) {
  try {
    if (!doc.teacher_id || (role(req) === "teacher" && uid(req) === doc.teacher_id)) return;
    await deps.notifyUsers(req.pool, [{ id: doc.teacher_id, source: "Teachers" }], {
      title, message, type: "prof_docs", link: "/teacher/professional-documents",
      createdBy: uid(req) || null, createdBySource: req.user?.source || null, createdByName: actor(req),
    });
  } catch (e) { console.log("PROF DOCS NOTIFY:", e.message); }
}
const docLabel = (doc) => `${KIND_WORD[doc.kind] || "document"} for ${doc.subject}, ${doc.class_name}`;

/* ---------------- context: type, format, my role ---------------- */
async function context(req) {
  const repo = deps.repo(req);
  const inst = await deps.institution(req.pool);
  const profile = inst.profile || { key: "senior", terms: {} };
  const type = profile.key || "senior";
  const base = F.formatForType(type);
  const terms = profile.terms || {};
  const words = { ...base.words, teacher: terms.teacher || base.words.teacher, subject: terms.subject || base.words.subject, className: String(terms.className || base.words.className).split(" / ")[0] };
  const format = { ...base, words };
  const settings = await repo.getSettings();
  const r = role(req);
  const me = uid(req);
  const office = r === "admin" || ((r === "sub_admin" || r === "sub_admin_2" || r === "module_admin") && Array.isArray(req.user?.permissions) && req.user.permissions.includes(PAGE));
  const reviewerEntry = r === "teacher" ? (settings.reviewers || []).find((x) => Number(x.teacherId) === me) : null;
  const semester = /semester/i.test(terms.period || "");
  // update 84: a TTC has Term 1 to Term 9; saved weeks win, the terms it has not set yet get the default weeks
  const typeWeeks = F.termWeeksForType(type);
  const saved = settings.termWeeks && typeof settings.termWeeks === "object" ? settings.termWeeks : null;
  const termWeeks = type === "ttc" ? { ...typeWeeks, ...(saved || {}) } : saved || (semester ? { 1: 18, 2: 18 } : typeWeeks);
  const maxTerm = F.maxTermForType(type);
  return {
    repo, inst, type, format, settings, office, isTeacher: r === "teacher", me,
    reviewer: !!reviewerEntry, reviewSubjects: reviewerEntry ? (reviewerEntry.subjects || []).map(lower).filter(Boolean) : [],
    termWord: terms.period || "Term", termWeeks, maxTerm, terms: Object.keys(termWeeks).map(Number).filter((n) => n > 0 && n <= maxTerm).sort((a, c) => a - c),
    reviewerTitle: clip(settings.reviewerTitle || "Head of department", 60),
  };
}
const canReviewDoc = (ctx, doc) => {
  if (!doc || doc.teacher_id === ctx.me && ctx.isTeacher) return false;
  if (ctx.office) return true;
  if (!ctx.reviewer) return false;
  return !ctx.reviewSubjects.length || ctx.reviewSubjects.includes(lower(doc.subject));
};
// a draft is the teacher's own work: reviewer teachers see it once submitted (the office sees every status)
const canSee = (ctx, doc) => !!doc && (ctx.office || (ctx.isTeacher && doc.teacher_id === ctx.me) || (doc.status !== "draft" && canReviewDoc(ctx, doc)));
const editable = (doc) => doc.status === "draft" || doc.status === "returned";

async function loadDoc(req, res, ctx) {
  const id = toInt(req.params.id);
  if (!id || id < 1) { res.status(400).json({ message: "Invalid document" }); return null; }
  const doc = await ctx.repo.getDoc(id);
  if (!canSee(ctx, doc)) { res.status(404).json({ message: "Document not found" }); return null; }
  return doc;
}

/* ---------------- library ---------------- */
function schoolKey(id) { return `school-${id}`; }
async function libraryList(ctx) {
  const system = F.TYPE_SYSTEM[ctx.type];
  const builtin = F.LIBRARY_TYPES.has(ctx.type) && system ? LIB.builtinForSystem(system) : [];
  const band = F.TYPE_GRADES[ctx.type];
  const school = await ctx.repo.listSchoolDesigns();
  // update 41: a copy of a retired key (g10-mathematics) still replaces its successor (g10-core-mathematics)
  const replaced = new Set(school.map((d) => d.base_key).filter(Boolean).map(LIB.canonicalKey));
  const out = builtin.filter((d) => !replaced.has(d.key)).map((d) => ({ ...LIB.summarise(d), origin: system === "cambridge" ? "cambridge" : "kicd", recommended: system === "cbe" ? !!band && d.grade != null && d.grade >= band[0] && d.grade <= band[1] : true }));
  for (const d of school) {
    const base = d.base_key ? LIB.builtinDesign(d.base_key) : null;
    out.push({ ...LIB.summarise({ key: schoolKey(d.id), grade: d.grade, level: d.level, subject: d.subject, category: base ? base.category : "", lessonsPerWeek: d.lessons_per_week, edition: d.edition || "School design", strands: d.strands }),
      origin: "school", id: d.id, baseKey: d.base_key || null, updatedBy: d.updated_by || null, recommended: true });
  }
  out.sort((a, b) => (b.recommended - a.recommended) || ((a.grade ?? 99) - (b.grade ?? 99)) || String(a.category || "").localeCompare(String(b.category || "")) || a.subject.localeCompare(b.subject));
  return out;
}
async function designFor(ctx, key) {
  const k = String(key || "");
  const m = k.match(/^school-(\d+)$/);
  const school = await ctx.repo.listSchoolDesigns();
  if (m) {
    const d = school.find((x) => x.id === Number(m[1]));
    return d ? { key: k, origin: "school", id: d.id, baseKey: d.base_key, grade: d.grade, level: d.level, subject: d.subject, lessonsPerWeek: d.lessons_per_week, edition: d.edition || "School design", strands: d.strands } : null;
  }
  const copyOf = school.find((x) => x.base_key && LIB.canonicalKey(x.base_key) === LIB.canonicalKey(k));
  if (copyOf) return designFor(ctx, schoolKey(copyOf.id));
  if (!F.LIBRARY_TYPES.has(ctx.type)) return null;
  const d = LIB.builtinDesign(k);
  if (!d || LIB.systemOf(d) !== F.TYPE_SYSTEM[ctx.type]) return null;
  return { ...d, origin: F.TYPE_SYSTEM[ctx.type] === "cambridge" ? "cambridge" : "kicd" };
}

/** Lesson length: the design's (KICD: 30 min lower primary ... 60 min DTE), else the format's default. */
function lessonMinutesOf(ctx, design) {
  const m = toInt(design && design.lessonMinutes, 0);
  return m >= 10 && m <= 240 ? m : ctx.format.defaults.lessonMinutes;
}

/* update 36: better approaches for a lesson plan (research-backed, timed, in the format's step columns) */
router.post("/approaches", async (req, res) => {
  try {
    const ctx = await context(req);
    const b = req.body || {};
    let design = null;
    if (b.designKey) {
      design = await designFor(ctx, clip(b.designKey, 90));
      if (!design) return res.status(404).json({ message: "Curriculum design not found." });
    }
    const list = (v) => (Array.isArray(v) ? v : []).map((x) => clip(x, 400)).filter(Boolean).slice(0, 20);
    const lessonP = {
      subject: clip(b.subject, 160), strand: clip(b.strand, 200), subStrand: clip(b.subStrand || b.topic, 200),
      slo: list(b.slo), exp: list(b.exp), kiq: list(b.kiq), resources: clip(b.resources, 400),
      grade: toInt(b.grade) ?? (design && design.grade) ?? G.gradeOf(clip(b.className, 120)) ?? null,
    };
    // a plan with no outcomes yet: use the design's sub strand
    if (design && b.subNo && !lessonP.slo.length) {
      for (const st of design.strands || []) for (const sb of st.subs || []) if (String(sb.no) === String(b.subNo)) Object.assign(lessonP, { strand: st.name, subStrand: sb.name, slo: sb.slo || [], exp: sb.exp || [], kiq: sb.kiq || [] });
    }
    if (!lessonP.subject && !lessonP.subStrand && !lessonP.slo.length) return res.status(400).json({ message: "Add the topic or the learning outcomes first." });
    const minutes = toInt(b.minutes, 0) || lessonMinutesOf(ctx, design);
    res.json({ minutes, approaches: P.suggestApproaches(lessonP, ctx.format, minutes, 4) });
  } catch (err) { fail(res, "APPROACHES", err, "Could not suggest approaches"); }
});

router.get("/meta", async (req, res) => {
  try {
    const ctx = await context(req);
    const def = F.defaultTerm(new Date());
    if (!ctx.terms.includes(def.term)) def.term = ctx.terms[0] || 1;
    res.json({
      type: ctx.type, formatKey: ctx.format.key, format: ctx.format, kinds: Object.fromEntries(Object.keys(F.KINDS).map((k) => [k, F.kindTitle(ctx.format, k)])),
      termWord: ctx.termWord, termWeeks: ctx.termWeeks, terms: ctx.terms, breaks: ctx.settings.breaks || [], defaultTerm: def,
      library: F.LIBRARY_TYPES.has(ctx.type), office: ctx.office, reviewer: ctx.reviewer, canReview: ctx.office || ctx.reviewer, isTeacher: ctx.isTeacher, isAdmin: role(req) === "admin", reviewerTitle: ctx.reviewerTitle,
      schoolName: ctx.inst.schoolName || "",
    });
  } catch (err) { fail(res, "META", err, "Could not load professional documents"); }
});

router.get("/library", async (req, res) => {
  try { const ctx = await context(req); res.json({ designs: await libraryList(ctx), builtIn: F.LIBRARY_TYPES.has(ctx.type) }); } catch (err) { fail(res, "LIBRARY", err, "Could not load the curriculum library"); }
});
router.get("/library/:key", async (req, res) => {
  try {
    const ctx = await context(req);
    const d = await designFor(ctx, req.params.key);
    if (!d) return res.status(404).json({ message: "Curriculum design not found" });
    res.json({ design: d });
  } catch (err) { fail(res, "DESIGN", err, "Could not load the curriculum design"); }
});

function designBody(b, by) {
  const subject = clip(b.subject, 160).trim();
  const strands = G.cleanDesign(b);
  if (!subject) return { error: "Name the subject." };
  if (!strands.length || !strands.some((s) => s.subs.length)) return { error: "Add at least one strand with a sub strand (topic)." };
  return { design: { subject, level: clip(b.level, 80) || null, grade: toInt(b.grade), lessons_per_week: Math.max(1, Math.min(15, toInt(b.lessonsPerWeek, 5))), edition: clip(b.edition, 160) || null, base_key: b.baseKey && LIB.KEY_RE.test(String(b.baseKey)) ? String(b.baseKey) : null, strands, updated_by: by } };
}
const officeOrReviewer = async (req, res) => {
  const ctx = await context(req);
  if (!ctx.office && !ctx.reviewer) { res.status(403).json({ message: "Only the office or a head of department can change the school's curriculum designs." }); return null; }
  return ctx;
};
router.post("/library", async (req, res) => {
  try {
    const ctx = await officeOrReviewer(req, res); if (!ctx) return;
    const { design, error } = designBody(req.body || {}, actor(req));
    if (error) return res.status(400).json({ message: error });
    const id = await ctx.repo.saveSchoolDesign(design);
    res.status(201).json({ id, key: schoolKey(id) });
  } catch (err) { fail(res, "LIBRARY ADD", err, "Could not save the curriculum design"); }
});
router.put("/library/school/:id", async (req, res) => {
  try {
    const ctx = await officeOrReviewer(req, res); if (!ctx) return;
    const id = toInt(req.params.id);
    if (!(await ctx.repo.listSchoolDesigns()).some((d) => d.id === id)) return res.status(404).json({ message: "Curriculum design not found" });
    const { design, error } = designBody(req.body || {}, actor(req));
    if (error) return res.status(400).json({ message: error });
    await ctx.repo.saveSchoolDesign({ ...design, id });
    res.json({ id, key: schoolKey(id) });
  } catch (err) { fail(res, "LIBRARY EDIT", err, "Could not save the curriculum design"); }
});
router.delete("/library/school/:id", async (req, res) => {
  try {
    const ctx = await officeOrReviewer(req, res); if (!ctx) return;
    await ctx.repo.deleteSchoolDesign(toInt(req.params.id));
    res.json({ ok: true });
  } catch (err) { fail(res, "LIBRARY DELETE", err, "Could not delete the curriculum design"); }
});

/* ---------------- settings ---------------- */
router.get("/settings", async (req, res) => {
  try {
    const ctx = await context(req);
    if (!ctx.office) return res.status(403).json({ message: "Office only" });
    res.json({ settings: { reviewers: ctx.settings.reviewers || [], reviewerTitle: ctx.reviewerTitle, termWeeks: ctx.termWeeks, breaks: ctx.settings.breaks || [] }, teachers: await ctx.repo.teachers() });
  } catch (err) { fail(res, "SETTINGS", err, "Could not load the settings"); }
});
router.put("/settings", async (req, res) => {
  try {
    const ctx = await context(req);
    if (!ctx.office) return res.status(403).json({ message: "Office only" });
    const b = req.body || {};
    const reviewers = (Array.isArray(b.reviewers) ? b.reviewers : []).slice(0, 100).map((r) => ({ teacherId: toInt(r.teacherId), subjects: (Array.isArray(r.subjects) ? r.subjects : []).slice(0, 40).map((s) => clip(s, 160).trim()).filter(Boolean) })).filter((r) => r.teacherId > 0);
    const termWeeks = {};
    for (const [k, v] of Object.entries(b.termWeeks && typeof b.termWeeks === "object" ? b.termWeeks : ctx.termWeeks).slice(0, ctx.maxTerm)) { const t = toInt(k); const w = toInt(v); if (t >= 1 && t <= ctx.maxTerm && w >= 1 && w <= 20) termWeeks[t] = w; }
    const breaks = (Array.isArray(b.breaks) ? b.breaks : []).slice(0, 20).map((x) => ({ term: toInt(x.term), week: toInt(x.week), label: clip(x.label || "Half-term break", 80) })).filter((x) => x.term >= 1 && x.term <= ctx.maxTerm && x.week >= 1 && x.week <= 20);
    const next = { reviewers, reviewerTitle: clip(b.reviewerTitle || "Head of department", 60), termWeeks: Object.keys(termWeeks).length ? termWeeks : F.termWeeksForType(ctx.type), breaks };
    await ctx.repo.saveSettings(next);
    res.json({ settings: next });
  } catch (err) { fail(res, "SETTINGS SAVE", err, "Could not save the settings"); }
});

/* ---------------- teacher: assignments + generation ---------------- */
router.get("/my/assignments", async (req, res) => {
  try {
    const ctx = await context(req);
    const tid = ctx.isTeacher ? ctx.me : toInt(req.query.teacherId);
    if (!ctx.isTeacher && !ctx.office) return res.status(403).json({ message: "Teachers only" });
    const list = await ctx.repo.assignments(tid ?? null);
    const lib = await libraryList(ctx);
    const out = list.map((a) => {
      const m = G.matchDesign(lib, { className: a.className, subject: a.subject, syllabusCode: a.syllabusCode, system: F.TYPE_SYSTEM[ctx.type] });
      return { ...a, designKey: m ? m.key : null, designLabel: m ? `${m.subject} · ${m.grade === -1 ? "PP1" : m.grade === 0 ? "PP2" : m.grade != null ? `Grade ${m.grade}` : m.system === "dte" ? "DTE (KICD)" : m.level || "School design"}` : null };
    });
    res.json({ assignments: out });
  } catch (err) { fail(res, "ASSIGNMENTS", err, "Could not load your subjects"); }
});

/* update 47: KICD-approved course books for a curriculum design (names only; never page numbers) */
router.get("/coursebooks", async (req, res) => {
  try {
    await context(req);
    res.json({ designKey: String(req.query.designKey || ""), ...require("../utils/coursebooks").forDesign(req.query.designKey) });
  } catch (err) { fail(res, "COURSEBOOKS", err, "Could not load the course books"); }
});

router.post("/generate/scheme", async (req, res) => {
  try {
    const ctx = await context(req);
    const b = req.body || {};
    const design = await designFor(ctx, b.designKey);
    if (!design) return res.status(404).json({ message: "Pick a curriculum design first." });
    const term = toInt(b.term, 1);
    const weeks = toInt(b.weeks, ctx.termWeeks[term] || 13);
    const breaks = Array.isArray(b.breaks) ? b.breaks : (ctx.settings.breaks || []).filter((x) => x.term === term);
    const out = G.generateScheme({
      design, subNos: Array.isArray(b.subNos) ? b.subNos.slice(0, 200).map(String) : null, lessonsOverride: b.lessonsOverride,
      weeks, lessonsPerWeek: toInt(b.lessonsPerWeek, design.lessonsPerWeek || 5), startWeek: toInt(b.startWeek, 1), breaks, defaults: ctx.format.defaults, format: ctx.format, className: clip(b.className, 120),
      coursebook: String((b.header && b.header.coursebook) || b.coursebook || "").slice(0, 300), // update 47
    });
    res.json({ ...out, design: { key: design.key, subject: design.subject, grade: design.grade, edition: design.edition, lessonsPerWeek: design.lessonsPerWeek } });
  } catch (err) { fail(res, "GENERATE", err, "Could not prepare the scheme"); }
});

/* ---------------- documents ---------------- */
router.get("/docs", async (req, res) => {
  try {
    const ctx = await context(req);
    const f = { kind: KIND_SET.has(req.query.kind) ? req.query.kind : null, term: toInt(req.query.term), year: toInt(req.query.year), status: STATUSES.has(req.query.status) ? req.query.status : null };
    const scope = String(req.query.scope || "mine");
    let docs;
    if (ctx.isTeacher && scope !== "review") docs = await ctx.repo.listDocs({ ...f, teacherId: ctx.me });
    else if (ctx.office || ctx.reviewer) {
      docs = await ctx.repo.listDocs({ ...f, teacherId: toInt(req.query.teacherId) });
      docs = docs.filter((d) => canReviewDoc(ctx, d) && (scope !== "review" || d.status !== "draft"));
    } else return res.status(403).json({ message: "Not allowed" });
    res.json({ docs });
  } catch (err) { fail(res, "LIST", err, "Could not load the documents"); }
});

router.get("/docs/:id", async (req, res) => {
  try {
    const ctx = await context(req);
    const doc = await loadDoc(req, res, ctx); if (!doc) return;
    res.json({ doc, comments: await ctx.repo.listComments(doc.id), canEdit: ctx.isTeacher && doc.teacher_id === ctx.me && editable(doc), canReview: canReviewDoc(ctx, doc) && doc.status !== "draft" });
  } catch (err) { fail(res, "GET", err, "Could not load the document"); }
});

function cleanBody(kind, rows) { return kind === "lesson_plan" ? G.cleanPlan(rows) : G.cleanRows(rows); }
function cleanHeader(h, format) {
  const allowed = new Set(["teacher", "subject", "className", "lessonsPerWeek", "weeks", "startWeek", "edition", "designKey", "date", "sloOpener", "coursebook", ...(format.key === "cambridge" ? ["sourceUrl", "mirrorUrl", "driveUrl", "sourceNote"] : []), ...(format.scheme.header || []).map((x) => x.key)]);  // update 47: sloOpener on/off
  const out = {};
  for (const [k, v] of Object.entries(h && typeof h === "object" ? h : {})) if (allowed.has(k)) out[k] = clip(v, 600);
  return out;
}

router.post("/docs", async (req, res) => {
  try {
    const ctx = await context(req);
    if (!ctx.isTeacher) return res.status(403).json({ message: "Teachers prepare professional documents." });
    const b = req.body || {};
    if (!KIND_SET.has(b.kind)) return res.status(400).json({ message: "Choose the document type." });
    const subject = clip(b.subject, 160).trim(); const className = clip(b.className, 120).trim();
    if (!subject || !className) return res.status(400).json({ message: "Choose the subject and the class." });
    const term = toInt(b.term); const year = toInt(b.year);
    if (!(term >= 1 && term <= ctx.maxTerm) || !(year >= 2000 && year <= 2100)) return res.status(400).json({ message: "Choose the term and year." });
    let rows = cleanBody(b.kind, b.rows);
    let autoTitle = null;
    // update 34: a lesson plan can start on its own (no scheme needed) — blank in the school's format, or
    // filled from one sub strand (topic) of a curriculum design: outcomes, inquiry questions, experiences, values...
    let designHeader = {};
    if (b.designKey && ctx.format.key === "cambridge") { const d = await designFor(ctx, b.designKey); if (d) designHeader = CAM.designHeader(d); }
    if (b.kind === "lesson_plan" && !(rows.sections && Object.values(rows.sections).some((v) => (Array.isArray(v) ? v.length : String(v || "").trim())))) {
      let seed = {};
      let seedMinutes = 0;
      let seedDesign = null; // update 47: for the course-book and design reference
      const subNo = clip(b.subNo, 16).trim();
      if (b.designKey && subNo) {
        const design = await designFor(ctx, b.designKey);
        if (!design) return res.status(404).json({ message: "Curriculum design not found." });
        seedMinutes = lessonMinutesOf(ctx, design);
        seedDesign = design;
        for (const st of design.strands || []) {
          const sb = (st.subs || []).find((x) => String(x.no) === subNo);
          if (sb) { seed = { strand: sb.strand || st.name, subStrand: sb.name, subNo: sb.no, slo: sb.slo, exp: sb.exp, kiq: sb.kiq, competencies: sb.competencies, values: sb.values, pcis: sb.pcis, links: sb.links,
            ...(CAM.isCambridge(design) ? { sourceRef: CAM.sourceReference(sb), resources: sb.resources, assessment: sb.assessment } : {}) }; break; }
        }
        if (!seed.subStrand) return res.status(400).json({ message: "That sub strand is not in the design." });
      } else if (b.topic) seed = { subStrand: clip(b.topic, 200) };
      rows = G.cleanPlan(G.lessonPlanFromRow(seed, ctx.format, { minutes: seedMinutes, subject, className, designKey: b.designKey ? String(b.designKey) : "", design: seedDesign, coursebook: clip((b.header && b.header.coursebook) || b.coursebook || "", 200) }));
      if (seed.subStrand) autoTitle = `${F.kindTitle(ctx.format, "lesson_plan")}: ${seed.subStrand} (${className})`;
    }
    const header = { ...cleanHeader(b.header, ctx.format), ...designHeader, teacher: actor(req), subject, className };
    const id = await ctx.repo.insertDoc({
      teacher_id: ctx.me, teacher_name: actor(req), kind: b.kind, format: ctx.format.key, subject_id: toInt(b.subjectId), subject, class_id: toInt(b.classId), class_name: className,
      term, year, title: clip(b.title, 200) || (autoTitle && autoTitle.slice(0, 200)) || `${F.kindTitle(ctx.format, b.kind)}: ${subject}, ${className}`, design_key: b.designKey ? clip(b.designKey, 90) : null, source_id: toInt(b.sourceId), header, rows,
    });
    res.status(201).json({ id });
  } catch (err) { fail(res, "CREATE", err, "Could not save the document"); }
});

router.put("/docs/:id", async (req, res) => {
  try {
    const ctx = await context(req);
    const doc = await loadDoc(req, res, ctx); if (!doc) return;
    if (!(ctx.isTeacher && doc.teacher_id === ctx.me)) return res.status(403).json({ message: "Only the teacher who prepared it can edit it." });
    if (!editable(doc)) return res.status(409).json({ message: doc.status === "approved" ? "This document is approved. Ask the reviewer to return it for changes." : "This document is with the reviewer. You can edit it again if it is returned." });
    const b = req.body || {};
    const patch = {};
    if (b.rows !== undefined) patch.rows = cleanBody(doc.kind, b.rows);
    if (b.header !== undefined) patch.header = { ...doc.header, ...cleanHeader(b.header, ctx.format), teacher: doc.header.teacher || doc.teacher_name };
    if (b.title !== undefined) patch.title = clip(b.title, 200) || doc.title;
    await ctx.repo.updateDoc(doc.id, patch);
    res.json({ ok: true });
  } catch (err) { fail(res, "UPDATE", err, "Could not save the document"); }
});

router.delete("/docs/:id", async (req, res) => {
  try {
    const ctx = await context(req);
    const doc = await loadDoc(req, res, ctx); if (!doc) return;
    const owner = ctx.isTeacher && doc.teacher_id === ctx.me;
    if (!(owner && editable(doc)) && role(req) !== "admin") return res.status(403).json({ message: "Only a draft or returned document can be deleted by its teacher." });
    await ctx.repo.deleteDoc(doc.id);
    res.json({ ok: true });
  } catch (err) { fail(res, "DELETE", err, "Could not delete the document"); }
});

async function ownScheme(req, res, ctx) {
  const doc = await loadDoc(req, res, ctx); if (!doc) return null;
  if (!(ctx.isTeacher && doc.teacher_id === ctx.me)) { res.status(403).json({ message: "Use your own scheme of work." }); return null; }
  if (doc.kind !== "scheme") { res.status(400).json({ message: "This needs a scheme of work." }); return null; }
  return doc;
}
router.post("/docs/:id/record", async (req, res) => {
  try {
    const ctx = await context(req);
    const s = await ownScheme(req, res, ctx); if (!s) return;
    const existing = (await ctx.repo.listDocs({ teacherId: ctx.me, kind: "record", sourceId: s.id }))[0];
    if (existing) return res.json({ id: existing.id, existing: true });
    const id = await ctx.repo.insertDoc({
      teacher_id: ctx.me, teacher_name: actor(req), kind: "record", format: s.format, subject_id: s.subject_id, subject: s.subject, class_id: s.class_id, class_name: s.class_name,
      term: s.term, year: s.year, title: `${F.kindTitle(ctx.format, "record")}: ${s.subject}, ${s.class_name}`, design_key: s.design_key, source_id: s.id,
      header: { ...s.header }, rows: G.recordFromScheme(s.rows, ctx.format),
    });
    res.status(201).json({ id });
  } catch (err) { fail(res, "RECORD", err, "Could not start the record of work"); }
});
router.post("/docs/:id/lesson-plan", async (req, res) => {
  try {
    const ctx = await context(req);
    const s = await ownScheme(req, res, ctx); if (!s) return;
    const i = toInt((req.body || {}).rowIndex, -1);
    const row = Array.isArray(s.rows) ? s.rows[i] : null;
    if (!row || row.break) return res.status(400).json({ message: "Pick a lesson from the scheme." });
    // competencies, values, issues and links come from the design's sub-strand
    let extra = {};
    const design = s.design_key ? await designFor(ctx, s.design_key) : null;
    if (design) for (const st of design.strands || []) for (const sb of st.subs || []) if (String(sb.no) === String(row.subNo)) extra = { competencies: sb.competencies, values: sb.values, pcis: sb.pcis, links: sb.links, pool: sb.exp, sloAll: sb.slo,
      ...(CAM.isCambridge(design) ? { sourceRef: CAM.sourceReference(sb) } : {}) };
    const plan = G.lessonPlanFromRow({ ...row, ...extra }, ctx.format, { minutes: lessonMinutesOf(ctx, design), subject: (design && design.subject) || s.subject, design, className: s.class_name, designKey: s.design_key || "" });
    plan.fields.week = String(row.week || ""); plan.fields.lessonNo = String(row.lesson || "");
    const id = await ctx.repo.insertDoc({
      teacher_id: ctx.me, teacher_name: actor(req), kind: "lesson_plan", format: s.format, subject_id: s.subject_id, subject: s.subject, class_id: s.class_id, class_name: s.class_name,
      term: s.term, year: s.year, title: `${F.kindTitle(ctx.format, "lesson_plan")}: ${row.subStrand || s.subject} (week ${row.week}, ${ctx.format.words.lesson.toLowerCase()} ${row.lesson})`.slice(0, 200),
      design_key: s.design_key, source_id: s.id, header: { ...s.header }, rows: G.cleanPlan(plan),
    });
    res.status(201).json({ id });
  } catch (err) { fail(res, "LESSON", err, "Could not start the lesson plan"); }
});

/* ---------------- workflow ---------------- */
router.post("/docs/:id/submit", async (req, res) => {
  try {
    const ctx = await context(req);
    const doc = await loadDoc(req, res, ctx); if (!doc) return;
    if (!(ctx.isTeacher && doc.teacher_id === ctx.me)) return res.status(403).json({ message: "Only the teacher who prepared it can submit it." });
    if (!editable(doc)) return res.status(409).json({ message: "Already submitted." });
    const empty = doc.kind === "lesson_plan" ? !(doc.rows && doc.rows.sections && (doc.rows.sections.slo || []).length) : !(Array.isArray(doc.rows) && doc.rows.some((r) => !r.break && (r.subStrand || r.workDone)));
    if (empty) return res.status(400).json({ message: doc.kind === "lesson_plan" ? "Add the learning outcomes before submitting." : "The document has no lessons yet." });
    await ctx.repo.updateDoc(doc.id, { status: "submitted", submitted_at: new Date() });
    await ctx.repo.addComment({ doc_id: doc.id, author_id: ctx.me, author_name: actor(req), action: "submitted", body: clip((req.body || {}).note, 2000) || null });
    await tellReviewers(req, ctx, doc, "Document submitted for review", `${actor(req)} submitted the ${docLabel(doc)} (term ${doc.term}, ${doc.year}). Please review it.`);
    res.json({ ok: true, status: "submitted" });
  } catch (err) { fail(res, "SUBMIT", err, "Could not submit the document"); }
});
router.post("/docs/:id/comment", async (req, res) => {
  try {
    const ctx = await context(req);
    const doc = await loadDoc(req, res, ctx); if (!doc) return;
    const text = clip((req.body || {}).text, 2000).trim();
    if (!text) return res.status(400).json({ message: "Write a comment." });
    await ctx.repo.addComment({ doc_id: doc.id, author_id: uid(req) || null, author_name: actor(req), action: "comment", body: text });
    if (ctx.isTeacher && doc.teacher_id === ctx.me && doc.status !== "draft") await tellReviewers(req, ctx, doc, "Teacher replied on a document", `${actor(req)} replied on the ${docLabel(doc)}: "${text.slice(0, 140)}${text.length > 140 ? "…" : ""}"`);
    await tellTeacher(req, doc, "New comment on your document", `${actor(req)} commented on your ${docLabel(doc)}: "${text.slice(0, 140)}${text.length > 140 ? "…" : ""}"`);
    res.status(201).json({ ok: true });
  } catch (err) { fail(res, "COMMENT", err, "Could not add the comment"); }
});
async function review(req, res, action) {
  const ctx = await context(req);
  const doc = await loadDoc(req, res, ctx); if (!doc) return;
  if (!canReviewDoc(ctx, doc)) return res.status(403).json({ message: doc.teacher_id === ctx.me ? "You cannot review your own document." : "You do not review this subject." });
  if (doc.status === "draft") return res.status(409).json({ message: "The teacher has not submitted this document yet." });
  const comment = clip((req.body || {}).comment, 2000).trim();
  if (action === "returned" && !comment) return res.status(400).json({ message: "Say what needs to change." });
  if (action === "approved" && doc.status === "approved") return res.status(409).json({ message: "Already approved." });
  const now = new Date();
  await ctx.repo.updateDoc(doc.id, { status: action, reviewed_by: uid(req) || null, reviewed_by_name: actor(req), reviewed_at: now, approved_at: action === "approved" ? now : null });
  await ctx.repo.addComment({ doc_id: doc.id, author_id: uid(req) || null, author_name: actor(req), action, body: comment || null });
  if (action === "approved") await tellTeacher(req, doc, "Document approved", `Your ${docLabel(doc)} was approved by ${actor(req)}.${comment ? ` Note: "${comment.slice(0, 140)}"` : ""}`);
  else await tellTeacher(req, doc, "Document returned for changes", `${actor(req)} returned your ${docLabel(doc)}: "${comment.slice(0, 160)}${comment.length > 160 ? "…" : ""}"`);
  res.json({ ok: true, status: action });
}
router.post("/docs/:id/return", async (req, res) => { try { await review(req, res, "returned"); } catch (err) { fail(res, "RETURN", err, "Could not return the document"); } });
router.post("/docs/:id/approve", async (req, res) => { try { await review(req, res, "approved"); } catch (err) { fail(res, "APPROVE", err, "Could not approve the document"); } });

/* ---------------- exports ---------------- */
const fileSafe = (s) => String(s || "document").replace(/[^\w.-]+/g, "_").replace(/_+/g, "_").slice(0, 90);
router.get("/docs/:id/export/:fmt", async (req, res) => {
  try {
    const ctx = await context(req);
    const doc = await loadDoc(req, res, ctx); if (!doc) return;
    const fmt = String(req.params.fmt);
    if (!["pdf", "docx", "excel"].includes(fmt)) return res.status(400).json({ message: "Unknown format" });
    const format = { ...F.FORMATS[doc.format] || ctx.format, words: ctx.format.words };
    const title = F.kindTitle(format, doc.kind);
    doc.header = { ...doc.header, termWord: ctx.termWord };
    const comments = await ctx.repo.listComments(doc.id);
    const lastReturn = [...comments].reverse().find((c) => c.action === "returned");
    const xctx = { reviewerTitle: ctx.reviewerTitle, lastComment: lastReturn && lastReturn.body, institution: ctx.inst, title };
    const base = fileSafe(`${title}-${doc.subject}-${doc.class_name}-${ctx.termWord}${doc.term}-${doc.year}`);
    const R = require("../utils/reportExport");
    if (fmt === "excel") {
      const buf = await R.buildReportWorkbook(X.workbookSheets(doc, format, title), { schoolName: ctx.inst.schoolName, examinationName: `${ctx.termWord} ${doc.term}, ${doc.year}` });
      return R.sendExcelBuffer(res, buf, `${base}.xlsx`);
    }
    const security = await deps.issue(req, {
      type: "prof-doc", ref: `prof-doc:${doc.id}:${doc.status}`, holderName: doc.teacher_name || null, title: `${title}: ${doc.subject}, ${doc.class_name}`,
      lines: [[ctx.format.words.teacher, doc.teacher_name], [ctx.format.words.subject, doc.subject], [ctx.format.words.className, doc.class_name], [ctx.termWord, `${doc.term}, ${doc.year}`], ["Status when issued", X.approvalBlock(doc, xctx).status], ["Approved", doc.approved_at ? X.fmtDate(doc.approved_at) : null]],
      content: { id: doc.id, kind: doc.kind, status: doc.status, approvedAt: doc.approved_at || null, updatedAt: doc.updated_at || null },
    });
    const reg = require("../utils/docKit/registry");
    if (fmt === "docx") {
      const buf = await X.buildDocx(doc, format, { ...xctx, security });
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
      res.setHeader("Content-Disposition", require("../utils/contentDisposition").attachment(`${base}.docx`, "document"));
      res.setHeader("Cache-Control", "private, no-store");
      reg.setDocHeaders(res, security);
      return res.send(buf);
    }
    const pdf = await R.buildReportPdf({
      institution: ctx.inst, reportTitle: title, examinationName: `${doc.subject} · ${doc.class_name} · ${ctx.termWord} ${doc.term}, ${doc.year}`,
      subtitle: doc.kind === "lesson_plan" ? doc.title : `${format.label}`, landscape: doc.kind !== "lesson_plan",
      sections: X.pdfSections(doc, format, xctx), security: security ? { ...security, protect: deps.protect(req) } : null,
    });
    res.setHeader("Cache-Control", "private, no-store");
    reg.setDocHeaders(res, security);
    R.sendPdfBuffer(res, pdf, `${base}.pdf`);
  } catch (err) { fail(res, "EXPORT", err, "Could not create the file"); }
});

/* ---------------- compliance ---------------- */
async function complianceData(req, ctx) {
  const term = toInt(req.query.term) || F.defaultTerm().term;
  const year = toInt(req.query.year) || F.defaultTerm().year;
  let assignments = await ctx.repo.assignments(null);
  if (!ctx.office) assignments = assignments.filter((a) => !ctx.reviewSubjects.length || ctx.reviewSubjects.includes(lower(a.subject)));
  const docs = await ctx.repo.listDocs({ year });
  return { term, year, ...G.compliance({ assignments, docs: docs.map((d) => ({ ...d, teacher_id: Number(d.teacher_id) })), term, year }) };
}
router.get("/compliance", async (req, res) => {
  try {
    const ctx = await context(req);
    if (!ctx.office && !ctx.reviewer) return res.status(403).json({ message: "Office or heads of department only" });
    res.json(await complianceData(req, ctx));
  } catch (err) { fail(res, "COMPLIANCE", err, "Could not load the submission report"); }
});
/* "Scheme of Work" -> "Schemes of Work", "Session Plan" -> "Session Plans" */
const plural = (t) => { const x = String(t || ""); return / of /i.test(x) ? x.replace(/^(\S+)/, "$1s") : `${x}s`; };
const STATUS_WORD = { missing: "Not started", draft: "Draft (not submitted)", submitted: "Submitted", returned: "Returned", approved: "Approved" };
router.get("/compliance/:fmt", async (req, res) => {
  try {
    const ctx = await context(req);
    if (!ctx.office && !ctx.reviewer) return res.status(403).json({ message: "Office or heads of department only" });
    const fmt = String(req.params.fmt);
    if (!["pdf", "excel"].includes(fmt)) return res.status(400).json({ message: "Unknown format" });
    const data = await complianceData(req, ctx);
    const w = ctx.format.words;
    const cols = [{ key: "teacher", header: w.teacher }, { key: "subject", header: w.subject }, { key: "className", header: w.className }, { key: "scheme", header: F.kindTitle(ctx.format, "scheme") }, { key: "record", header: F.kindTitle(ctx.format, "record") }, { key: "lessonPlans", header: plural(F.kindTitle(ctx.format, "lesson_plan")) }];
    const schemeWord = plural(F.kindTitle(ctx.format, "scheme").split(" (")[0]);
    const rows = data.rows.map((r) => ({ ...r, scheme: STATUS_WORD[r.scheme] || r.scheme, record: STATUS_WORD[r.record] || r.record }));
    const missing = data.notSubmitted.map((r) => ({ ...r, scheme: STATUS_WORD[r.scheme] || r.scheme, record: STATUS_WORD[r.record] || r.record }));
    const title = "Professional documents: submission report";
    const period = `${ctx.termWord} ${data.term}, ${data.year}`;
    const base = fileSafe(`Professional-documents-submission-${ctx.termWord}${data.term}-${data.year}`);
    const R = require("../utils/reportExport");
    if (fmt === "excel") {
      const xc = cols.map((c) => ({ key: c.key, header: c.header, width: c.key === "teacher" ? 28 : 20 }));
      const buf = await R.buildReportWorkbook([{ name: "Not submitted", title: `${title} (not submitted)`, subtitle: period, columns: xc, rows: missing }, { name: "All assignments", title, subtitle: period, columns: xc, rows }], { schoolName: ctx.inst.schoolName });
      return R.sendExcelBuffer(res, buf, `${base}.xlsx`);
    }
    const s = data.summary;
    const security = await deps.issue(req, { type: "list", ref: `prof-docs-compliance:${data.year}:${data.term}`, title, lines: [["Period", period], ["Assignments", String(s.assignments)], ["Schemes submitted", String(s.schemesSubmitted)]], content: { term: data.term, year: data.year, summary: s } });
    const pdf = await R.buildReportPdf({
      institution: ctx.inst, reportTitle: title, examinationName: period, subtitle: `${s.teachersMissing} ${w.teacher.toLowerCase()}(s) with ${schemeWord.toLowerCase()} outstanding`,
      sections: [
        { stats: [{ label: "Teaching assignments", value: String(s.assignments) }, { label: `${schemeWord} submitted`, value: String(s.schemesSubmitted) }, { label: `${schemeWord} approved`, value: String(s.schemesApproved) }, { label: "Records submitted", value: String(s.recordsSubmitted) }], statsPerRow: 4 },
        { heading: `Not submitted (${missing.length})`, columns: cols, rows: missing.length ? missing : [{ teacher: `Every ${F.kindTitle(ctx.format, "scheme").split(" (")[0].toLowerCase()} is in.` }] },
        { heading: "All teaching assignments", columns: cols, rows, pageBreakBefore: rows.length > 12 },
        { signatures: [ctx.reviewerTitle, "Deputy / Principal"] },
      ],
      security: security ? { ...security, protect: deps.protect(req) } : null,
    });
    require("../utils/docKit/registry").setDocHeaders(res, security);
    R.sendPdfBuffer(res, pdf, `${base}.pdf`);
  } catch (err) { fail(res, "COMPLIANCE EXPORT", err, "Could not create the submission report"); }
});

module.exports = router;
module.exports.ensureProfDocsSchema = ensureProfDocsSchema;
module.exports.sqlRepo = sqlRepo;
module.exports.memoryRepo = memoryRepo;
module.exports._deps = deps;
