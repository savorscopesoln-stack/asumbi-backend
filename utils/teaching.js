/* =========================================================================
   UPDATE 80: WHO TEACHES WHAT (and class teachers)
   One place for the admin to say which teacher teaches which subject in which class (TeacherSubjects) and
   who the class teacher of each class is (ClassTeachers, one per class). Everything else reads these:
     • the timetable generator ("Import teaching assignments"),
     • marks entry (routes/paperMarks.js) and e-assessment marking allocation,
     • a teacher's New assessment (only subjects they teach) and Students page (only their students),
     • report cards (class teacher's name and signature), attendance check-in, competencies.
   Removing a teacher from a class/subject behaves like the E-Assessments "Assign teachers" removal: it is kept in
   the undo history and their unmarked e-assessment work goes back to "unassigned".
========================================================================= */
const sql = require("mssql");
const assignmentEngine = require("./assignmentEngine");
const { notifyOne } = require("./notify");

const ints = (v) => [...new Set((Array.isArray(v) ? v : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
const nameKey = (v) => String(v || "").trim().toUpperCase();
const MAX_COMBOS = 20000;

/* Pure: rows already set for one class + subject, and the teachers wanted there -> what to add and remove. */
function diffCell(rows, wantedTeacherIds) {
  const wanted = new Set(ints(wantedTeacherIds));
  const have = new Map();
  for (const r of rows || []) {
    const t = Number(r.teacher_id);
    if (have.has(t)) continue; // a duplicate row is removed below
    have.set(t, Number(r.id));
  }
  const add = [...wanted].filter((t) => !have.has(t));
  const remove = (rows || []).filter((r, i, all) => !wanted.has(Number(r.teacher_id)) || all.findIndex((x) => Number(x.teacher_id) === Number(r.teacher_id)) !== i).map((r) => Number(r.id));
  return { add, remove };
}

/* Pure: the class's ClassTeachers rows and the teacher wanted (or null) -> one row per class.
   The first row (lowest sortOrder, then id) is kept so its stamp stays; the signature goes when the teacher changes. */
function classTeacherPlan(rows, teacherId) {
  const t = ints([teacherId])[0] || null;
  const sorted = [...(rows || [])].sort((a, b) => (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0) || Number(a.id) - Number(b.id));
  if (!t) return { action: sorted.length ? "remove" : "none", deleteIds: sorted.map((r) => Number(r.id)) };
  if (!sorted.length) return { action: "insert", teacherId: t, deleteIds: [] };
  const keep = sorted[0];
  return {
    action: Number(keep.teacherId) === t ? "same" : "update",
    keepId: Number(keep.id), teacherId: t, previousTeacherId: keep.teacherId ? Number(keep.teacherId) : null,
    deleteIds: sorted.slice(1).map((r) => Number(r.id)),
  };
}

/* Pure: a short "Mathematics in Form 2 East, Chemistry in Form 2 East" line for a notification. */
function pairsLine(pairs, max = 4) {
  const parts = (pairs || []).map((p) => `${p.subject || "a subject"} in ${p.class_name || "a class"}`);
  return parts.length > max ? `${parts.slice(0, max).join(", ")} and ${parts.length - max} more` : parts.join(", ");
}

async function overview(pool) {
  const q = async (text) => (await pool.request().query(text)).recordset || [];
  const safe = async (text) => { try { return await q(text); } catch { return []; } };
  const [classes, subjects, teachers, assignments, cts] = await Promise.all([
    q(`SELECT id, name FROM Classes ORDER BY name ASC`),
    q(`SELECT id, name FROM Subjects ORDER BY name ASC`),
    q(`SELECT id, name, staffId FROM Teachers ORDER BY name ASC`),
    q(`SELECT id, teacher_id, subject_id, class_id FROM TeacherSubjects`),
    safe(`SELECT id, className, teacherId, name, sortOrder FROM ClassTeachers`),
  ]);
  // one class teacher per class: the first row, like classTeacherPlan keeps
  const byClass = new Map();
  for (const r of [...cts].sort((a, b) => (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0) || a.id - b.id)) {
    const k = nameKey(r.className);
    if (!k || byClass.has(k)) continue;
    byClass.set(k, r);
  }
  const tName = new Map(teachers.map((t) => [t.id, t.name]));
  const class_teachers = classes.map((c) => {
    const r = byClass.get(nameKey(c.name));
    return { class_id: c.id, class_name: c.name, teacher_id: r?.teacherId || null, name: r ? (r.teacherId ? tName.get(r.teacherId) || r.name : r.name) || null : null };
  });
  return { classes, subjects, teachers, assignments, class_teachers };
}

async function namesFor(pool, rows) {
  if (!rows.length) return [];
  const s = ints(rows.map((r) => r.subject_id)), c = ints(rows.map((r) => r.class_id));
  const subj = new Map(((await pool.request().query(`SELECT id, name FROM Subjects WHERE id IN (${s.join(",")})`)).recordset || []).map((x) => [x.id, x.name]));
  const cls = new Map(((await pool.request().query(`SELECT id, name FROM Classes WHERE id IN (${c.join(",")})`)).recordset || []).map((x) => [x.id, x.name]));
  return rows.map((r) => ({ ...r, subject: subj.get(r.subject_id), class_name: cls.get(r.class_id) }));
}

async function tell(pool, rows, title, lead) {
  const by = new Map();
  for (const r of await namesFor(pool, rows)) {
    if (!by.has(r.teacher_id)) by.set(r.teacher_id, []);
    by.get(r.teacher_id).push(r);
  }
  for (const [tid, list] of by) {
    try {
      await notifyOne(pool, Number(tid), "Teachers", { title, message: `${lead} ${pairsLine(list)}.`, type: "allocation", link: "/teacher/students" });
    } catch { /* a notification never undoes the change */ }
  }
}

/* Add every teacher x subject x class combination that does not exist yet (only real ids are inserted). */
async function addAssignments(pool, { teacherIds, subjectIds, classIds }, userId) {
  const t = ints(teacherIds), s = ints(subjectIds), c = ints(classIds);
  if (!t.length || !s.length || !c.length) return { ok: false, status: 400, message: "Pick at least one teacher, one subject and one class." };
  const combos = t.length * s.length * c.length;
  if (combos > MAX_COMBOS) return { ok: false, status: 400, message: `That would make ${combos} entries. Pick fewer (at most ${MAX_COMBOS}).` };
  const r = await pool.request().query(`
    INSERT INTO TeacherSubjects (teacher_id, subject_id, class_id)
    OUTPUT inserted.id, inserted.teacher_id, inserted.subject_id, inserted.class_id
    SELECT t.id, s.id, c.id
    FROM Teachers t CROSS JOIN Subjects s CROSS JOIN Classes c
    WHERE t.id IN (${t.join(",")}) AND s.id IN (${s.join(",")}) AND c.id IN (${c.join(",")})
      AND NOT EXISTS (SELECT 1 FROM TeacherSubjects x WHERE x.teacher_id = t.id AND x.subject_id = s.id AND x.class_id = c.id)`);
  const added = r.recordset || [];
  if (added.length) {
    try {
      await assignmentEngine.recordBatch(pool, {
        kind: "teacher_subject", summary: `Who teaches what: added ${added.length} subject/class entr${added.length === 1 ? "y" : "ies"}`, userId,
        changes: added.map((x) => ({ kind: "ts_added", target_id: x.id, teacher_id: x.teacher_id, subject_id: x.subject_id, class_id: x.class_id })),
      });
    } catch (e) { console.error("TEACHING HISTORY ERROR:", e.message); }
    await tell(pool, added, "New teaching assignment", "You now teach");
  }
  return { ok: true, added: added.length, skipped: combos - added.length };
}

async function removeAssignments(pool, ids, userId) {
  const wanted = ints(ids);
  if (!wanted.length) return { ok: true, removed: 0 };
  const gone = [];
  for (let i = 0; i < wanted.length; i += 1000) {
    const part = wanted.slice(i, i + 1000);
    const r = await pool.request().query(`DELETE FROM TeacherSubjects OUTPUT deleted.id, deleted.teacher_id, deleted.subject_id, deleted.class_id WHERE id IN (${part.join(",")})`);
    gone.push(...(r.recordset || []));
  }
  if (gone.length) {
    try {
      await assignmentEngine.recordBatch(pool, {
        kind: "teacher_subject", summary: `Who teaches what: removed ${gone.length} subject/class entr${gone.length === 1 ? "y" : "ies"}`, userId,
        changes: gone.map((x) => ({ kind: "ts_removed", target_id: x.id, teacher_id: x.teacher_id, subject_id: x.subject_id, class_id: x.class_id })),
      });
    } catch (e) { console.error("TEACHING HISTORY ERROR:", e.message); }
    try { await assignmentEngine.unassignAfterRemoval(pool, gone); } catch (e) { console.error("TEACHING UNASSIGN ERROR:", e.message); }
    await tell(pool, gone, "Teaching assignment removed", "You no longer teach");
  }
  return { ok: true, removed: gone.length };
}

/* Set exactly these teachers for one class + subject (an empty list clears it). */
async function setCell(pool, { classId, subjectId, teacherIds }, userId) {
  const c = ints([classId])[0], s = ints([subjectId])[0];
  if (!c || !s) return { ok: false, status: 400, message: "Pick a class and a subject." };
  const rows = (await pool.request().input("c", sql.Int, c).input("s", sql.Int, s)
    .query(`SELECT id, teacher_id FROM TeacherSubjects WHERE class_id = @c AND subject_id = @s ORDER BY id`)).recordset || [];
  const { add, remove } = diffCell(rows, teacherIds);
  const out = { ok: true, added: 0, removed: 0 };
  if (remove.length) out.removed = (await removeAssignments(pool, remove, userId)).removed;
  if (add.length) {
    const r = await addAssignments(pool, { teacherIds: add, subjectIds: [s], classIds: [c] }, userId);
    if (!r.ok) return r;
    out.added = r.added;
  }
  return out;
}

/* One class teacher per class (ClassTeachers, matched by class name like the rest of the system). */
async function setClassTeacher(pool, { classId, teacherId }) {
  const c = ints([classId])[0];
  if (!c) return { ok: false, status: 400, message: "Pick a class." };
  const cls = (await pool.request().input("c", sql.Int, c).query(`SELECT id, name FROM Classes WHERE id = @c`)).recordset?.[0];
  if (!cls) return { ok: false, status: 404, message: "Class not found." };
  const t = ints([teacherId])[0] || null;
  let teacher = null;
  if (t) {
    teacher = (await pool.request().input("t", sql.Int, t).query(`SELECT id, name FROM Teachers WHERE id = @t`)).recordset?.[0];
    if (!teacher) return { ok: false, status: 404, message: "Teacher not found." };
  }
  const rows = (await pool.request().input("n", sql.NVarChar(200), nameKey(cls.name))
    .query(`SELECT id, teacherId, sortOrder FROM ClassTeachers WHERE UPPER(LTRIM(RTRIM(className))) = @n`)).recordset || [];
  const plan = classTeacherPlan(rows, t);
  for (const id of plan.deleteIds) await pool.request().input("id", sql.Int, id).query(`DELETE FROM ClassTeachers WHERE id = @id`);
  if (plan.action === "insert") {
    await pool.request().input("n", sql.NVarChar(100), cls.name).input("t", sql.Int, t)
      .query(`INSERT INTO ClassTeachers (className, name, teacherId, sortOrder) VALUES (@n, NULL, @t, 0)`);
  } else if (plan.action === "update") {
    // a new teacher signs for themself: the old signature goes, the class stamp stays
    await pool.request().input("id", sql.Int, plan.keepId).input("t", sql.Int, t)
      .query(`UPDATE ClassTeachers SET teacherId = @t, name = NULL, signatureUrl = NULL, updatedAt = GETDATE() WHERE id = @id`);
  }
  if (teacher && (plan.action === "insert" || plan.action === "update")) {
    try { await notifyOne(pool, teacher.id, "Teachers", { title: "Class teacher", message: `You are now the class teacher of ${cls.name}.`, type: "allocation", link: "/teacher/students" }); } catch { /* optional */ }
  }
  if (plan.previousTeacherId && plan.previousTeacherId !== t) {
    try { await notifyOne(pool, plan.previousTeacherId, "Teachers", { title: "Class teacher", message: `You are no longer the class teacher of ${cls.name}.`, type: "allocation" }); } catch { /* optional */ }
  }
  return { ok: true, action: plan.action, class_name: cls.name, teacher_name: teacher?.name || null };
}

module.exports = { ints, diffCell, classTeacherPlan, pairsLine, overview, addAssignments, removeAssignments, setCell, setClassTeacher, MAX_COMBOS };
