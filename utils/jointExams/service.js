/* =========================================================================
   JOINT EXAMS (update 85) — storage in the school's own database (req.pool).
   Tables (created on first use, IF NOT EXISTS):
     joint_exams            one exam the teachers set together
     joint_exam_papers      one row per subject paper of an exam
     joint_exam_questions   one row per question (JSON), with who wrote it — teachers work on
                            different questions at the same time without overwriting each other
     joint_exam_notes       the discussion under each subject paper
   Rules (who may do what, cleaning, progress) are in ./rules.js.
========================================================================= */
const sql = require("mssql");
const X = require("./rules");

const ensured = new WeakSet();
const STATEMENTS = [
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='joint_exams' AND xtype='U')
   CREATE TABLE joint_exams (
     id INT IDENTITY(1,1) PRIMARY KEY,
     title NVARCHAR(160) NOT NULL,
     level NVARCHAR(60) NULL,
     term INT NULL,
     year INT NULL,
     instructions NVARCHAR(2000) NULL,
     status NVARCHAR(12) NOT NULL CONSTRAINT DF_joint_exams_status DEFAULT 'open',
     created_by INT NULL,
     created_role NVARCHAR(20) NULL,
     created_name NVARCHAR(160) NULL,
     locked_name NVARCHAR(160) NULL,
     locked_at DATETIME NULL,
     created_at DATETIME NOT NULL CONSTRAINT DF_joint_exams_created DEFAULT GETDATE(),
     updated_at DATETIME NOT NULL CONSTRAINT DF_joint_exams_updated DEFAULT GETDATE(),
     deleted_at DATETIME NULL
   )`,
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='joint_exam_papers' AND xtype='U')
   CREATE TABLE joint_exam_papers (
     id INT IDENTITY(1,1) PRIMARY KEY,
     exam_id INT NOT NULL,
     subject NVARCHAR(80) NOT NULL,
     subject_id INT NULL,
     duration_min INT NULL,
     instructions NVARCHAR(2000) NULL,
     status NVARCHAR(12) NOT NULL CONSTRAINT DF_joint_exam_papers_status DEFAULT 'drafting',
     position INT NOT NULL CONSTRAINT DF_joint_exam_papers_pos DEFAULT 0,
     created_name NVARCHAR(160) NULL,
     updated_name NVARCHAR(160) NULL,
     created_at DATETIME NOT NULL CONSTRAINT DF_joint_exam_papers_created DEFAULT GETDATE(),
     updated_at DATETIME NOT NULL CONSTRAINT DF_joint_exam_papers_updated DEFAULT GETDATE()
   )`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_joint_exam_papers_exam' AND object_id=OBJECT_ID('joint_exam_papers'))
   CREATE INDEX IX_joint_exam_papers_exam ON joint_exam_papers (exam_id)`,
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='joint_exam_questions' AND xtype='U')
   CREATE TABLE joint_exam_questions (
     id INT IDENTITY(1,1) PRIMARY KEY,
     exam_id INT NOT NULL,
     paper_id INT NOT NULL,
     position INT NOT NULL CONSTRAINT DF_joint_exam_questions_pos DEFAULT 0,
     data NVARCHAR(MAX) NOT NULL,
     source NVARCHAR(40) NULL,
     author_id INT NULL,
     author_role NVARCHAR(20) NULL,
     author_name NVARCHAR(160) NULL,
     updated_name NVARCHAR(160) NULL,
     created_at DATETIME NOT NULL CONSTRAINT DF_joint_exam_questions_created DEFAULT GETDATE(),
     updated_at DATETIME NOT NULL CONSTRAINT DF_joint_exam_questions_updated DEFAULT GETDATE()
   )`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_joint_exam_questions_paper' AND object_id=OBJECT_ID('joint_exam_questions'))
   CREATE INDEX IX_joint_exam_questions_paper ON joint_exam_questions (paper_id, position)`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_joint_exam_questions_exam' AND object_id=OBJECT_ID('joint_exam_questions'))
   CREATE INDEX IX_joint_exam_questions_exam ON joint_exam_questions (exam_id)`,
  `IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='joint_exam_notes' AND xtype='U')
   CREATE TABLE joint_exam_notes (
     id INT IDENTITY(1,1) PRIMARY KEY,
     exam_id INT NOT NULL,
     paper_id INT NOT NULL,
     body NVARCHAR(1000) NOT NULL,
     author_id INT NULL,
     author_role NVARCHAR(20) NULL,
     author_name NVARCHAR(160) NULL,
     created_at DATETIME NOT NULL CONSTRAINT DF_joint_exam_notes_created DEFAULT GETDATE()
   )`,
  `IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_joint_exam_notes_exam' AND object_id=OBJECT_ID('joint_exam_notes'))
   CREATE INDEX IX_joint_exam_notes_exam ON joint_exam_notes (exam_id)`,
];
async function ensureSchema(pool) {
  if (ensured.has(pool)) return;
  for (const s of STATEMENTS) await pool.request().query(s);
  ensured.add(pool);
}

const iso = (d) => (d ? new Date(d).toISOString() : null);
const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

/* The name shown next to a teacher's work: their name on the Teachers list, else their username. */
async function actorOf(pool, user) {
  let name = user.name || user.username || "";
  if (String(user.role) === "teacher" && user.id) {
    try {
      const r = await pool.request().input("id", sql.Int, Number(user.id)).query("SELECT TOP 1 name FROM Teachers WHERE id = @id");
      if (r.recordset?.[0]?.name) name = String(r.recordset[0].name);
    } catch { /* keep the username */ }
  }
  return { id: Number(user.id) || null, role: String(user.role || "").toLowerCase(), name: String(name || user.role || "Staff").slice(0, 160) };
}

async function examRow(pool, id) {
  const r = await pool.request().input("id", sql.Int, id).query("SELECT TOP 1 * FROM joint_exams WHERE id = @id AND deleted_at IS NULL");
  return r.recordset?.[0] || null;
}
async function mustExam(pool, id) {
  const e = await examRow(pool, id);
  if (!e) throw X.bad("That exam was not found.", 404);
  return e;
}
async function mustPaper(pool, examId, paperId) {
  const r = await pool.request().input("id", sql.Int, paperId).input("e", sql.Int, examId).query("SELECT TOP 1 * FROM joint_exam_papers WHERE id = @id AND exam_id = @e");
  const p = r.recordset?.[0];
  if (!p) throw X.bad("That subject paper was not found.", 404);
  return p;
}
async function touch(pool, examId) {
  await pool.request().input("e", sql.Int, examId).query("UPDATE joint_exams SET updated_at = GETDATE() WHERE id = @e");
}

function examView(e, user, extra = {}) {
  return {
    id: e.id, title: e.title, level: e.level || "", term: e.term || null, year: e.year || null, instructions: e.instructions || "",
    status: e.status === "locked" ? "locked" : "open", statusLabel: X.EXAM_STATUS[e.status === "locked" ? "locked" : "open"],
    createdBy: e.created_name || "", lockedBy: e.locked_name || "", lockedAt: iso(e.locked_at),
    createdAt: iso(e.created_at), updatedAt: iso(e.updated_at), canManage: X.canManage(user, e), ...extra,
  };
}
const questionView = (q, user, exam) => ({
  id: q.id, position: q.position, ...parse(q.data, {}), source: q.source || "", author: q.author_name || "", updatedBy: q.updated_name || "",
  updatedAt: iso(q.updated_at), mine: X.sameUser(user, q.author_id, q.author_role), canEdit: exam.status !== "locked" && X.canEditQuestion(user, exam, q),
});

/* ---------------- exams ---------------- */
async function listExams(pool, user) {
  await ensureSchema(pool);
  const r = await pool.request().query(`
    SELECT e.*,
      (SELECT COUNT(*) FROM joint_exam_papers p WHERE p.exam_id = e.id) AS paper_count,
      (SELECT COUNT(*) FROM joint_exam_questions q WHERE q.exam_id = e.id) AS question_count
    FROM joint_exams e WHERE e.deleted_at IS NULL ORDER BY e.updated_at DESC`);
  return (r.recordset || []).map((e) => examView(e, user, { papers: e.paper_count || 0, questions: e.question_count || 0 }));
}
async function createExam(pool, user, body) {
  await ensureSchema(pool);
  const v = X.cleanExam(body);
  const a = await actorOf(pool, user);
  const r = await pool.request()
    .input("t", sql.NVarChar(160), v.title).input("l", sql.NVarChar(60), v.level).input("tm", sql.Int, v.term).input("y", sql.Int, v.year)
    .input("i", sql.NVarChar(2000), v.instructions).input("cb", sql.Int, a.id).input("cr", sql.NVarChar(20), a.role).input("cn", sql.NVarChar(160), a.name)
    .query(`INSERT INTO joint_exams (title, level, term, year, instructions, created_by, created_role, created_name)
            OUTPUT INSERTED.id VALUES (@t, @l, @tm, @y, @i, @cb, @cr, @cn)`);
  const id = r.recordset[0].id;
  const subjects = X.cleanSubjects(body && body.subjects);
  if (subjects.length) await addPapers(pool, user, id, { subjects });
  return { id };
}
async function getExam(pool, user, id) {
  await ensureSchema(pool);
  const e = await mustExam(pool, id);
  const [p, q, n] = await Promise.all([
    pool.request().input("e", sql.Int, id).query("SELECT * FROM joint_exam_papers WHERE exam_id = @e ORDER BY position ASC, id ASC"),
    pool.request().input("e", sql.Int, id).query("SELECT * FROM joint_exam_questions WHERE exam_id = @e ORDER BY paper_id ASC, position ASC, id ASC"),
    pool.request().input("e", sql.Int, id).query("SELECT TOP 500 * FROM joint_exam_notes WHERE exam_id = @e ORDER BY id ASC"),
  ]);
  const questions = q.recordset || [];
  const notes = n.recordset || [];
  const papers = (p.recordset || []).map((x) => {
    const mine = questions.filter((y) => y.paper_id === x.id).map((y) => ({ ...y, data: parse(y.data, {}) }));
    return {
      id: x.id, subject: x.subject, subjectId: x.subject_id || null, durationMin: x.duration_min || null, instructions: x.instructions || "",
      status: X.PAPER_STATUS[x.status] ? x.status : "drafting", updatedBy: x.updated_name || x.created_name || "", updatedAt: iso(x.updated_at),
      progress: X.paperProgress(mine),
      questions: questions.filter((y) => y.paper_id === x.id).map((y) => questionView(y, user, e)),
      notes: notes.filter((y) => y.paper_id === x.id).map((y) => ({ id: y.id, body: y.body, author: y.author_name || "", at: iso(y.created_at), mine: X.sameUser(user, y.author_id, y.author_role) })),
    };
  });
  return { exam: examView(e, user), papers, problems: X.examProblems(papers) };
}
async function updateExam(pool, user, id, body) {
  await ensureSchema(pool);
  const e = await mustExam(pool, id);
  if (!X.canManage(user, e)) throw X.bad("Only the office or the teacher who started this exam can change its details.", 403);
  X.assertOpen(e);
  const v = X.cleanExam({ ...e, ...body });
  await pool.request().input("id", sql.Int, id)
    .input("t", sql.NVarChar(160), v.title).input("l", sql.NVarChar(60), v.level).input("tm", sql.Int, v.term).input("y", sql.Int, v.year).input("i", sql.NVarChar(2000), v.instructions)
    .query("UPDATE joint_exams SET title = @t, level = @l, term = @tm, year = @y, instructions = @i, updated_at = GETDATE() WHERE id = @id");
  return { ok: true };
}
async function setStatus(pool, user, id, status) {
  await ensureSchema(pool);
  const e = await mustExam(pool, id);
  if (!X.canManage(user, e)) throw X.bad("Only the office or the teacher who started this exam can lock or unlock it.", 403);
  const locked = status === "locked";
  const a = await actorOf(pool, user);
  await pool.request().input("id", sql.Int, id).input("s", sql.NVarChar(12), locked ? "locked" : "open").input("n", sql.NVarChar(160), locked ? a.name : null)
    .query(`UPDATE joint_exams SET status = @s, locked_name = @n, locked_at = ${locked ? "GETDATE()" : "NULL"}, updated_at = GETDATE() WHERE id = @id`);
  return { ok: true, status: locked ? "locked" : "open" };
}
async function deleteExam(pool, user, id) {
  await ensureSchema(pool);
  const e = await mustExam(pool, id);
  if (!X.canManage(user, e)) throw X.bad("Only the office or the teacher who started this exam can delete it.", 403);
  await pool.request().input("id", sql.Int, id).query("UPDATE joint_exams SET deleted_at = GETDATE() WHERE id = @id");
  return { ok: true };
}

/* ---------------- papers ---------------- */
async function addPapers(pool, user, examId, body) {
  await ensureSchema(pool);
  const e = await mustExam(pool, examId);
  X.assertOpen(e);
  const wanted = X.cleanSubjects(body && body.subjects);
  if (!wanted.length) throw X.bad("Choose or type at least one subject.");
  const cur = (await pool.request().input("e", sql.Int, examId).query("SELECT subject, position FROM joint_exam_papers WHERE exam_id = @e")).recordset || [];
  const have = new Set(cur.map((x) => String(x.subject).toLowerCase()));
  const add = wanted.filter((s) => !have.has(s.name.toLowerCase()));
  if (cur.length + add.length > X.LIMITS.papers) throw X.bad(`An exam can have at most ${X.LIMITS.papers} subject papers.`);
  const a = await actorOf(pool, user);
  let pos = cur.reduce((m, x) => Math.max(m, x.position || 0), 0);
  for (const s of add) {
    pos += 1;
    await pool.request().input("e", sql.Int, examId).input("s", sql.NVarChar(80), s.name).input("sid", sql.Int, s.subjectId).input("p", sql.Int, pos).input("n", sql.NVarChar(160), a.name)
      .query("INSERT INTO joint_exam_papers (exam_id, subject, subject_id, position, created_name, updated_name) VALUES (@e, @s, @sid, @p, @n, @n)");
  }
  if (add.length) await touch(pool, examId);
  return { added: add.length, skipped: wanted.length - add.length };
}
async function updatePaper(pool, user, examId, paperId, body) {
  await ensureSchema(pool);
  const e = await mustExam(pool, examId);
  X.assertOpen(e);
  const p = await mustPaper(pool, examId, paperId);
  const v = X.cleanPaper(body);
  const a = await actorOf(pool, user);
  await pool.request().input("id", sql.Int, p.id)
    .input("d", sql.Int, "durationMin" in v ? v.durationMin : p.duration_min)
    .input("i", sql.NVarChar(2000), "instructions" in v ? v.instructions : p.instructions)
    .input("s", sql.NVarChar(12), "status" in v ? v.status : p.status)
    .input("n", sql.NVarChar(160), a.name)
    .query("UPDATE joint_exam_papers SET duration_min = @d, instructions = @i, status = @s, updated_name = @n, updated_at = GETDATE() WHERE id = @id");
  await touch(pool, examId);
  return { ok: true };
}
async function removePaper(pool, user, examId, paperId) {
  await ensureSchema(pool);
  const e = await mustExam(pool, examId);
  if (!X.canManage(user, e)) throw X.bad("Only the office or the teacher who started this exam can remove a subject paper.", 403);
  X.assertOpen(e);
  const p = await mustPaper(pool, examId, paperId);
  await pool.request().input("id", sql.Int, p.id).query(`DELETE FROM joint_exam_questions WHERE paper_id = @id;
    DELETE FROM joint_exam_notes WHERE paper_id = @id;
    DELETE FROM joint_exam_papers WHERE id = @id;`);
  await touch(pool, examId);
  return { ok: true };
}

/* ---------------- questions ---------------- */
/** Add one or many questions at the end of a paper. questions: raw question objects. */
async function addQuestions(pool, user, examId, paperId, questions, { source = null } = {}) {
  await ensureSchema(pool);
  const e = await mustExam(pool, examId);
  X.assertOpen(e);
  const p = await mustPaper(pool, examId, paperId);
  const list = (Array.isArray(questions) ? questions : [questions]).map((q) => X.cleanQuestion(q));
  if (!list.length) throw X.bad("There are no questions to add.");
  const r = await pool.request().input("p", sql.Int, p.id).query("SELECT COUNT(*) AS n, ISNULL(MAX(position), 0) AS mx FROM joint_exam_questions WHERE paper_id = @p");
  const n = r.recordset?.[0]?.n || 0;
  let pos = r.recordset?.[0]?.mx || 0;
  if (n + list.length > X.LIMITS.questionsPerPaper) throw X.bad(`A paper can have at most ${X.LIMITS.questionsPerPaper} questions.`);
  const a = await actorOf(pool, user);
  const ids = [];
  for (const q of list) {
    pos += 1;
    const ins = await pool.request().input("e", sql.Int, examId).input("p", sql.Int, p.id).input("pos", sql.Int, pos).input("d", sql.NVarChar(sql.MAX), JSON.stringify(q))
      .input("src", sql.NVarChar(40), source).input("ai", sql.Int, a.id).input("ar", sql.NVarChar(20), a.role).input("an", sql.NVarChar(160), a.name)
      .query(`INSERT INTO joint_exam_questions (exam_id, paper_id, position, data, source, author_id, author_role, author_name, updated_name)
              OUTPUT INSERTED.id VALUES (@e, @p, @pos, @d, @src, @ai, @ar, @an, @an)`);
    ids.push(ins.recordset[0].id);
  }
  await touch(pool, examId);
  return { added: ids.length, ids };
}
async function questionRow(pool, examId, paperId, qid) {
  const r = await pool.request().input("id", sql.Int, qid).input("p", sql.Int, paperId).input("e", sql.Int, examId)
    .query("SELECT TOP 1 * FROM joint_exam_questions WHERE id = @id AND paper_id = @p AND exam_id = @e");
  const q = r.recordset?.[0];
  if (!q) throw X.bad("That question was not found. Someone may have removed it — refresh the page.", 404);
  return q;
}
async function editQuestion(pool, user, examId, paperId, qid, body) {
  await ensureSchema(pool);
  const e = await mustExam(pool, examId);
  X.assertOpen(e);
  const q = await questionRow(pool, examId, paperId, qid);
  if (!X.canEditQuestion(user, e, q)) throw X.bad(`Only ${q.author_name || "the teacher who wrote it"} or the person managing this exam can change this question. Add a note under the paper instead.`, 403);
  const v = X.cleanQuestion(body);
  const a = await actorOf(pool, user);
  await pool.request().input("id", sql.Int, q.id).input("d", sql.NVarChar(sql.MAX), JSON.stringify(v)).input("n", sql.NVarChar(160), a.name)
    .query("UPDATE joint_exam_questions SET data = @d, updated_name = @n, updated_at = GETDATE() WHERE id = @id");
  await touch(pool, examId);
  return { ok: true };
}
async function deleteQuestion(pool, user, examId, paperId, qid) {
  await ensureSchema(pool);
  const e = await mustExam(pool, examId);
  X.assertOpen(e);
  const q = await questionRow(pool, examId, paperId, qid);
  if (!X.canEditQuestion(user, e, q)) throw X.bad(`Only ${q.author_name || "the teacher who wrote it"} or the person managing this exam can remove this question.`, 403);
  await pool.request().input("id", sql.Int, q.id).query("DELETE FROM joint_exam_questions WHERE id = @id");
  await touch(pool, examId);
  return { ok: true };
}
/* Swap a question with the one above / below it. */
async function moveQuestion(pool, user, examId, paperId, qid, dir) {
  await ensureSchema(pool);
  const e = await mustExam(pool, examId);
  X.assertOpen(e);
  const q = await questionRow(pool, examId, paperId, qid);
  if (!X.canEditQuestion(user, e, q)) throw X.bad("Only the teacher who wrote this question or the person managing this exam can move it.", 403);
  const up = dir === "up";
  const r = await pool.request().input("p", sql.Int, paperId).input("pos", sql.Int, q.position).input("id", sql.Int, q.id)
    .query(`SELECT TOP 1 id, position FROM joint_exam_questions WHERE paper_id = @p AND id <> @id AND
            ${up ? "(position < @pos OR (position = @pos AND id < @id)) ORDER BY position DESC, id DESC" : "(position > @pos OR (position = @pos AND id > @id)) ORDER BY position ASC, id ASC"}`);
  const other = r.recordset?.[0];
  if (!other) return { ok: true, moved: false };
  const a = q.position === other.position ? (up ? other.position + 1 : other.position - 1) : other.position;
  await pool.request().input("q", sql.Int, q.id).input("o", sql.Int, other.id).input("qp", sql.Int, a).input("op", sql.Int, q.position)
    .query("UPDATE joint_exam_questions SET position = @qp WHERE id = @q; UPDATE joint_exam_questions SET position = @op WHERE id = @o;");
  return { ok: true, moved: true };
}

/* ---------------- notes ---------------- */
async function addNote(pool, user, examId, paperId, body) {
  await ensureSchema(pool);
  await mustExam(pool, examId);
  const p = await mustPaper(pool, examId, paperId);
  const text = X.cleanNote(body);
  const a = await actorOf(pool, user);
  await pool.request().input("e", sql.Int, examId).input("p", sql.Int, p.id).input("b", sql.NVarChar(1000), text)
    .input("ai", sql.Int, a.id).input("ar", sql.NVarChar(20), a.role).input("an", sql.NVarChar(160), a.name)
    .query("INSERT INTO joint_exam_notes (exam_id, paper_id, body, author_id, author_role, author_name) VALUES (@e, @p, @b, @ai, @ar, @an)");
  return { ok: true };
}

/* ---------------- for downloads ---------------- */
/** -> { exam, papers:[{ paper row, questions:[question objects] }] } ; paperId limits it to one paper */
async function papersForPrint(pool, examId, paperId = null) {
  await ensureSchema(pool);
  const e = await mustExam(pool, examId);
  if (paperId) await mustPaper(pool, examId, paperId);
  const [p, q] = await Promise.all([
    pool.request().input("e", sql.Int, examId).query("SELECT * FROM joint_exam_papers WHERE exam_id = @e ORDER BY position ASC, id ASC"),
    pool.request().input("e", sql.Int, examId).query("SELECT id, paper_id, data FROM joint_exam_questions WHERE exam_id = @e ORDER BY paper_id ASC, position ASC, id ASC"),
  ]);
  const qs = q.recordset || [];
  const papers = (p.recordset || []).filter((x) => !paperId || x.id === paperId)
    .map((x) => ({ paper: x, questions: qs.filter((y) => y.paper_id === x.id).map((y) => parse(y.data, null)).filter(Boolean) }));
  return { exam: e, papers };
}

module.exports = {
  STATEMENTS, ensureSchema, actorOf,
  listExams, createExam, getExam, updateExam, setStatus, deleteExam,
  addPapers, updatePaper, removePaper,
  addQuestions, editQuestion, deleteQuestion, moveQuestion, addNote, papersForPrint,
};
