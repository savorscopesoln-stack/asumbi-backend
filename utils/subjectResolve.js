/* =========================================================================
   SUBJECT RESOLVER (update 21) — renamed subjects on transcripts and reports

   The bug: after a subject was renamed, the transcript showed the OLD name
   with no mark (AB / 0) next to (or instead of) the real result.

   Why: an e-assessment and an exam session store their subject as TEXT
   (e_assessments.subject, exam_subject_sessions.subject), while a released
   mark stores the subject's ID (Marks.subjectId, looked up by that text at
   release time). Editing a session's subject only changed the session text
   (the paper kept its old text), and renaming a Subjects row changed neither,
   so:
     • mark rows came out under one name, the "absent" check matched the
       session by another name, and a second, empty row appeared;
     • a release after the rename could not find the subject by its old text
       and saved the mark without a subject at all.

   The fix: a paper (e-assessment) is matched by its ID, never by name, and
   its subject is resolved to ONE current Subjects row:
     1. the session's text, when a subject with that name exists (the latest choice);
     2. the paper's own text, when a subject with that name exists;
     3. the subject id its released marks already carry (survives a rename);
     4. otherwise the text as written (no Subjects row: still listed).
   The name shown is always the current Subjects.name.

   healSubjectText() also writes the resolved name back to the stale text
   columns, so every other screen that still compares names (analytics,
   exports, merit lists) agrees, and future releases find the subject.
========================================================================= */
const sql = require("mssql");

const norm = (v) => String(v || "").replace(/\(\s*optional\s*\)/gi, "").replace(/\s+/g, " ").trim().toLowerCase();
const toInt = (v) => { const n = Number.parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };

/** All subjects, indexed by id and by normalised name. Never throws. */
async function loadSubjectIndex(pool) {
  let rows = [];
  try { rows = (await pool.request().query(`SELECT id, name, code FROM Subjects`)).recordset || []; } catch (_) { rows = []; }
  const byId = new Map();
  const byName = new Map();
  rows.forEach((r) => {
    if (r == null || r.id == null) return;
    byId.set(Number(r.id), r);
    const k = norm(r.name);
    if (k && !byName.has(k)) byName.set(k, r);
  });
  return { rows, byId, byName };
}

/** e-assessment id -> the subject id its Assessments row / released marks carry (most used). Never throws. */
async function linkedSubjectIds(pool, eaIds) {
  const out = new Map();
  const ids = [...new Set((eaIds || []).map(toInt).filter(Boolean))];
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    try {
      const r = await pool.request().query(`
        SELECT asm.sourceRefId AS eid,
               (SELECT TOP 1 mk.subjectId FROM Marks mk WHERE mk.assessmentId = asm.id AND mk.subjectId IS NOT NULL
                GROUP BY mk.subjectId ORDER BY COUNT(*) DESC) AS markSubjectId,
               (SELECT TOP 1 asj.subjectId FROM AssessmentSubjects asj WHERE asj.assessmentId = asm.id) AS linkSubjectId
        FROM Assessments asm
        WHERE asm.sourceSystem = 'e_assessment' AND asm.sourceRefId IN (${chunk.join(",")})`); // integers only
      (r.recordset || []).forEach((row) => {
        const sid = toInt(row.markSubjectId) || toInt(row.linkSubjectId);
        if (sid && !out.has(Number(row.eid))) out.set(Number(row.eid), sid);
      });
    } catch (err) {
      console.error("SUBJECT RESOLVE (linked ids) skipped:", err.message);
    }
  }
  return out;
}

/**
 * items: [{ eaId, texts: [sessionText, paperText, …] }]   (texts in priority order)
 * returns Map(eaId -> { id, name, code, from })   from: "name" | "linked" | "text"
 */
async function resolvePaperSubjects(pool, items, opts = {}) {
  const index = opts.index || await loadSubjectIndex(pool);
  const linked = opts.linked || await linkedSubjectIds(pool, (items || []).map((x) => x.eaId));
  const out = new Map();
  (items || []).forEach((it) => {
    const eaId = toInt(it.eaId);
    if (!eaId || out.has(eaId)) return;
    const texts = (it.texts || []).map((t) => String(t || "").trim()).filter(Boolean);
    let hit = null, from = "text";
    for (const t of texts) { const s = index.byName.get(norm(t)); if (s) { hit = s; from = "name"; break; } }
    if (!hit && linked.has(eaId)) { const s = index.byId.get(linked.get(eaId)); if (s) { hit = s; from = "linked"; } }
    out.set(eaId, hit ? { id: Number(hit.id), name: hit.name, code: hit.code || null, from } : { id: null, name: texts[0] || "Subject", code: null, from });
  });
  return out;
}

/** Subject id for a paper at release time (inside the release transaction). Tries the session text, the
    paper text, then the subject an earlier release of the same paper used. Returns null when nothing matches. */
async function subjectIdForRelease(request, eaId, paperText) {
  const id = toInt(eaId);
  try {
    const r = await request.input("rsEaId", sql.Int, id).input("rsText", sql.NVarChar, String(paperText || "")).query(`
      SELECT TOP 1 x.id FROM (
        SELECT s.id, 1 AS pri FROM Subjects s
          WHERE s.name IN (SELECT ess.subject FROM exam_subject_sessions ess WHERE ess.e_assessment_id = @rsEaId)
        UNION ALL SELECT s.id, 2 FROM Subjects s WHERE s.name = @rsText
        UNION ALL SELECT asj.subjectId, 3 FROM AssessmentSubjects asj
          JOIN Assessments asm ON asm.id = asj.assessmentId AND asm.sourceSystem = 'e_assessment' AND asm.sourceRefId = @rsEaId
      ) x WHERE x.id IS NOT NULL ORDER BY x.pri`);
    return toInt(r.recordset && r.recordset[0] && r.recordset[0].id);
  } catch (err) {
    console.error("SUBJECT RESOLVE (release) fell back to the name only:", err.message);
    return null;
  }
}

/* ------------------------------------------------------------------ healing */
const lastHeal = new WeakMap();
const HEAL_EVERY_MS = 5 * 60 * 1000;

/**
 * Brings the text copies of each paper's subject in line with the resolved subject:
 *   • a paper whose session text names an existing subject gets that text, and its released marks are
 *     moved to that subject (the mark was saved under the old subject before the session was edited);
 *   • a paper whose subject was renamed (found only through its marks) gets the new name in both texts.
 * Idempotent, throttled per pool (force: true skips the throttle), never throws.
 * Returns { checked, renamed, marksMoved }.
 */
async function healSubjectText(pool, { force = false } = {}) {
  const stats = { checked: 0, renamed: 0, marksMoved: 0 };
  try {
    if (!pool || typeof pool.request !== "function") return stats;
    const now = Date.now();
    if (!force && lastHeal.has(pool) && now - lastHeal.get(pool) < HEAL_EVERY_MS) return stats;
    lastHeal.set(pool, now);

    const papers = (await pool.request().query(`
      SELECT ea.id AS eaId, ea.subject AS paperText, ess.id AS sessionId, ess.subject AS sessionText
      FROM e_assessments ea
      LEFT JOIN exam_subject_sessions ess ON ess.e_assessment_id = ea.id`)).recordset || [];
    if (!papers.length) return stats;
    const index = await loadSubjectIndex(pool);
    if (!index.rows.length) return stats;
    const linked = await linkedSubjectIds(pool, papers.map((p) => p.eaId));
    const resolved = await resolvePaperSubjects(pool, papers.map((p) => ({ eaId: p.eaId, texts: [p.sessionText, p.paperText] })), { index, linked });

    for (const p of papers) {
      stats.checked += 1;
      const r = resolved.get(Number(p.eaId));
      if (!r || !r.id) continue;
      const name = String(r.name || "").trim();
      if (!name) continue;
      // 1) stale text -> the current subject name
      if (String(p.paperText || "").trim() !== name) {
        await pool.request().input("id", sql.Int, p.eaId).input("name", sql.NVarChar, name).query(`UPDATE e_assessments SET subject = @name WHERE id = @id`);
        stats.renamed += 1;
      }
      if (p.sessionId && String(p.sessionText || "").trim() !== name) {
        await pool.request().input("id", sql.Int, p.sessionId).input("name", sql.NVarChar, name).query(`UPDATE exam_subject_sessions SET subject = @name WHERE id = @id`);
        stats.renamed += 1;
      }
      // 2) marks saved under another (or no) subject -> the paper's subject
      const old = linked.get(Number(p.eaId));
      if (old !== undefined && old !== r.id) { // only papers that already have released marks
        const moved = await pool.request().input("eid", sql.Int, p.eaId).input("sid", sql.Int, r.id).query(`
          UPDATE Marks SET subjectId = @sid
          WHERE assessmentId IN (SELECT asm.id FROM Assessments asm WHERE asm.sourceSystem = 'e_assessment' AND asm.sourceRefId = @eid)
            AND (subjectId IS NULL OR subjectId <> @sid);
          UPDATE AssessmentSubjects SET subjectId = @sid
          WHERE assessmentId IN (SELECT asm.id FROM Assessments asm WHERE asm.sourceSystem = 'e_assessment' AND asm.sourceRefId = @eid)
            AND subjectId <> @sid;`);
        const n = Array.isArray(moved.rowsAffected) ? Number(moved.rowsAffected[0] || 0) : 0;
        stats.marksMoved += n;
        linked.set(Number(p.eaId), r.id);
      }
    }
    if (stats.renamed || stats.marksMoved) console.log(`SUBJECT TEXT HEALED: ${stats.renamed} text field(s) renamed, ${stats.marksMoved} mark(s) moved to their paper's subject.`);
  } catch (err) {
    console.error("SUBJECT TEXT HEAL skipped:", err.message);
  }
  return stats;
}

module.exports = { norm, loadSubjectIndex, linkedSubjectIds, resolvePaperSubjects, subjectIdForRelease, healSubjectText };
