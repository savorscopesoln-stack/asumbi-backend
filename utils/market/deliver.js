/* =========================================================================
   CONTRIBUTORS MARKETPLACE — putting a bought item into the school's own system (update 33)
     • E-Assessments: a new e-assessment (status pending, Inactive) with every question,
       its answer choices / correct answer / marking guide and its diagrams, ready for the
       school to review, set a date and start like any paper it typed itself;
     • LMS question bank: one school-wide question per item question (multiple choice stays
       auto-marked, written questions become essay questions with the marking guide).
   Both write ONLY to the buying school's database (req.pool), never to another school.
========================================================================= */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const sql = require("mssql");
const R = require("./rules");
const { UPLOADS_ROOT, uploadDir, uploadUrl } = require("../uploadPaths");

const MARKET_IMG_DIR = path.join(UPLOADS_ROOT, "_market", "images");
function marketImagePath(name) {
  const n = String(name || "");
  if (!R.IMG_NAME_RE.test(n)) return null;
  const abs = path.join(MARKET_IMG_DIR, n);
  return fs.existsSync(abs) ? abs : null;
}

/* Copy the market diagrams into this school's question-images folder; returns school URLs. */
function copyImages(names, req) {
  const out = [];
  for (const n of names || []) {
    const abs = marketImagePath(n);
    if (!abs) continue;
    const ext = path.extname(n).toLowerCase();
    const file = `${Date.now()}-mkt-${crypto.randomBytes(5).toString("hex")}${ext}`;
    fs.copyFileSync(abs, path.join(uploadDir("question-images", req), file));
    out.push(uploadUrl("question-images", file, req));
  }
  return out;
}

async function deliverToEAssessment({ pool, req, meta, content, classId, teacherId, title, licence, deps = {} }) {
  const insertQuestionRow = deps.insertQuestionRow || require("../../controllers/eAssessment.controller").insertQuestionRow;
  const cls = Number.parseInt(classId, 10);
  if (!cls) throw Object.assign(new Error("Choose the class that sits this paper."), { status: 400 });
  const c = await pool.request().input("id", sql.Int, cls).query(`SELECT TOP 1 id, name FROM Classes WHERE id = @id`);
  if (!c.recordset?.length) throw Object.assign(new Error("That class was not found."), { status: 400 });
  const tid = teacherId ? Number.parseInt(teacherId, 10) || null : null;
  const name = R.clip(title || meta.title, 200) || "Marketplace paper";
  const total = R.totalMarks(content);
  const instructions = [content.instructions, `Source: Doravo Contributors Marketplace (licence ${licence.code}).`].filter(Boolean).join("\n\n");
  const ins = await pool.request()
    .input("title", sql.NVarChar, name).input("subject", sql.NVarChar, meta.subject || "General").input("class_id", sql.Int, cls)
    .input("teacher_id", sql.Int, tid).input("duration_minutes", sql.Int, meta.durationMin || 60).input("total_marks", sql.Int, total || 100)
    .input("instructions", sql.NVarChar, instructions)
    .query(`INSERT INTO e_assessments (title, subject, class_id, year_of_study, teacher_id, duration_minutes, total_marks, instructions, status, active_status)
      OUTPUT INSERTED.id VALUES (@title, @subject, @class_id, NULL, @teacher_id, @duration_minutes, @total_marks, @instructions, 'pending', 'Inactive')`);
  const assessmentId = ins.recordset?.[0]?.id;
  try {
    for (const q of content.questions || []) {
      const urls = copyImages(q.images, req);
      await insertQuestionRow(pool, assessmentId, R.toEAssessmentQuestion(q, urls));
    }
  } catch (e) {
    // do not leave half a paper behind
    try {
      await pool.request().input("id", sql.Int, assessmentId).query(`
        DELETE FROM e_assessment_question_images WHERE question_id IN (SELECT id FROM e_assessment_questions WHERE e_assessment_id = @id);
        DELETE FROM e_assessment_options WHERE question_id IN (SELECT id FROM e_assessment_questions WHERE e_assessment_id = @id);
        DELETE FROM e_assessment_questions WHERE e_assessment_id = @id;
        DELETE FROM e_assessments WHERE id = @id;`);
    } catch { /* best effort */ }
    throw e;
  }
  return { assessmentId, questions: (content.questions || []).length, totalMarks: total, className: c.recordset[0].name };
}

async function deliverToQuestionBank({ pool, user, meta, content, licence, deps = {} }) {
  const qbank = deps.qbank || require("../lmsQuestionBank");
  let created = 0;
  const failed = [];
  for (const [i, q] of (content.questions || []).entries()) {
    const body = { ...R.toBankQuestion(q, meta), scope: "school" };
    if ((q.images || []).length) body.stem = `${body.stem}\n[Diagram: see the PDF copy of "${meta.title}"]`.slice(0, 4000);
    try {
      const r = await qbank.createQuestion(pool, user, body, { source: "market", ref: licence.id });
      if (r && r.ok === false) failed.push({ n: i + 1, error: (r.errors || [])[0] || "Not accepted" });
      else created += 1;
    } catch (e) {
      if (/Invalid object name 'lms_questions'/i.test(e.message || "")) throw Object.assign(new Error("Your school does not have the LMS question bank. Use E-Assessments instead."), { status: 409 });
      failed.push({ n: i + 1, error: e.message });
    }
  }
  return { created, failed };
}

module.exports = { MARKET_IMG_DIR, marketImagePath, copyImages, deliverToEAssessment, deliverToQuestionBank };
