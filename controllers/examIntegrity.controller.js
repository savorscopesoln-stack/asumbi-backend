/* =========================================================================
   EXAM INTEGRITY — recording and reporting of anti-cheat events.

   POST /e-assessments/exam-session/integrity   (student, exam-session token)
     The exam page (and the native kiosk apps through it) report every
     suspicious action here. The server decides seriousness from the type,
     stores the event against the exam session, tallies the session's
     serious events and answers the assessment's chosen action once the
     limit is reached — "submit" (the page submits the attempt at once,
     marked system-submitted for the teacher) or "lock" (the page locks
     the device for the invigilator to unlock).

   GET /e-assessments/admin/:id/integrity       (E-Assessments page)
     Per-student tallies + the full event timeline for one assessment.
   GET /e-assessments/admin/integrity-recent    (E-Assessments page)
     School-wide flagged students in the last N hours (default 24), for
     the Exam Mode panel and the submissions list badges.
   Rules + schema: utils/examIntegrity.js.
========================================================================= */
const { sql } = require("../config/db");
const EI = require("../utils/examIntegrity");

const toInt = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : 0;
};

/* ------------------------------------------------------------ record one */
const recordIntegrityEvent = async (req, res) => {
  try {
    const pool = req.pool;
    const { token } = req.body || {};
    if (!token) return res.status(400).json({ message: "token is required", recorded: false });
    await EI.ensure(pool);

    const type = EI.cleanType(req.body?.type);
    const serious = EI.isSeriousType(type);
    const label = EI.labelFor(type, req.body?.label);

    const sess = await pool.request()
      .input("token", sql.Char(6), token)
      .query(`SELECT TOP 1 id, e_assessment_id, student_id, status FROM e_assessment_exam_sessions WHERE token = @token`);
    const session = sess.recordset[0];
    if (!session) return res.status(404).json({ message: "Session not found", recorded: false });
    const uid = req.user?.id;
    if (uid != null && String(session.student_id) !== String(uid)) {
      return res.status(403).json({ message: "This exam session belongs to another student.", recorded: false });
    }
    if (session.status === "ended") return res.json({ recorded: false, ended: true });

    const sec = await pool.request()
      .input("id", sql.Int, session.e_assessment_id)
      .query(`SELECT lock_on_violations, integrity_max_serious, integrity_action FROM e_assessments WHERE id = @id`);
    const threshold = EI.effectiveThreshold(sec.recordset[0]);
    const limitAction = EI.effectiveAction(sec.recordset[0]);

    const name = String(req.user?.name || req.user?.username || "").slice(0, 200) || null;
    const ins = await pool.request()
      .input("aid", sql.Int, session.e_assessment_id)
      .input("sid", sql.Int, session.student_id)
      .input("sname", sql.NVarChar(200), name)
      .input("sess", sql.Int, session.id)
      .input("type", sql.NVarChar(60), type)
      .input("label", sql.NVarChar(300), label)
      .input("serious", sql.Bit, serious ? 1 : 0)
      .query(`INSERT INTO exam_integrity_events (e_assessment_id, student_id, student_name, session_id, event_type, label, serious, submit_now)
              OUTPUT INSERTED.id
              VALUES (@aid, @sid, @sname, @sess, @type, @label, @serious, 0)`);
    const eventId = ins.recordset[0]?.id;

    let tally = 0;
    if (serious) {
      const c = await pool.request()
        .input("sess", sql.Int, session.id)
        .query(`SELECT COUNT(*) AS n FROM exam_integrity_events WHERE session_id = @sess AND serious = 1`);
      tally = Number(c.recordset[0]?.n) || 0;
    }
    const action = actionForSession(session.status, serious, tally, threshold, limitAction);
    if (action !== "record" && eventId) {
      // submit_now marks "the limit event" (whichever action the exam chose).
      await pool.request()
        .input("id", sql.Int, eventId)
        .query(`UPDATE exam_integrity_events SET submit_now = 1 WHERE id = @id`);
    }
    return res.json({ recorded: true, serious, seriousCount: tally, threshold, action });
  } catch (err) {
    console.error("EXAM INTEGRITY RECORD ERROR:", err);
    return res.status(500).json({ message: "The event could not be recorded.", recorded: false });
  }
};

/* A locked session only records (the message is: you are already stopped);
   an active one acts at the limit (submit or lock, per the assessment);
   minor events never act. */
function actionForSession(status, serious, tally, threshold, action) {
  if (status !== "active" || !serious) return "record";
  return EI.actionFor(tally, threshold, action);
}

/* ------------------------------------------------------------ admin views */
const getIntegrityReport = async (req, res) => {
  try {
    const pool = req.pool;
    const aid = toInt(req.params.id);
    if (!aid) return res.status(400).json({ message: "Invalid assessment ID" });
    await EI.ensure(pool);

    const sec = await pool.request()
      .input("id", sql.Int, aid)
      .query(`SELECT lock_on_violations, integrity_max_serious, integrity_action FROM e_assessments WHERE id = @id`);
    if (!sec.recordset.length) return res.status(404).json({ message: "Assessment not found" });

    const sum = await pool.request()
      .input("aid", sql.Int, aid)
      .query(`
        SELECT e.student_id, e.student_name,
               SUM(CASE WHEN e.serious = 1 THEN 1 ELSE 0 END) AS serious,
               SUM(CASE WHEN e.serious = 0 THEN 1 ELSE 0 END) AS minor,
               COUNT(*) AS events,
               MAX(e.created_at) AS last_at,
               MAX(CASE WHEN e.event_type = 'auto_submitted' THEN 1 ELSE 0 END) AS system_submitted,
               MAX(CASE WHEN e.event_type = 'threshold_reached' THEN 1 ELSE 0 END) AS limit_reached
        FROM exam_integrity_events e
        WHERE e.e_assessment_id = @aid
        GROUP BY e.student_id, e.student_name
        ORDER BY serious DESC, last_at DESC`);
    const evs = await pool.request()
      .input("aid", sql.Int, aid)
      .query(`
        SELECT TOP 500 id, student_id, student_name, session_id, event_type, label, serious, submit_now, created_at
        FROM exam_integrity_events
        WHERE e_assessment_id = @aid
        ORDER BY id DESC`);

    res.json({
      success: true,
      assessment_id: aid,
      threshold: EI.effectiveThreshold(sec.recordset[0]),
      action: EI.effectiveAction(sec.recordset[0]),
      lock_on_violations: sec.recordset[0].lock_on_violations == null ? true : !!sec.recordset[0].lock_on_violations,
      students: sum.recordset.map((r) => ({
        student_id: r.student_id,
        student_name: r.student_name || `Student #${r.student_id}`,
        serious: Number(r.serious) || 0,
        minor: Number(r.minor) || 0,
        events: Number(r.events) || 0,
        last_at: r.last_at || null,
        system_submitted: !!Number(r.system_submitted),
        limit_reached: !!Number(r.limit_reached),
      })),
      events: evs.recordset,
    });
  } catch (err) {
    console.error("EXAM INTEGRITY REPORT ERROR:", err);
    res.status(500).json({ message: "The integrity report could not be loaded." });
  }
};

const getRecentIntegrity = async (req, res) => {
  try {
    const pool = req.pool;
    await EI.ensure(pool);
    const hours = Math.max(1, Math.min(720, Number(req.query?.hours) || 24));

    const r = await pool.request()
      .input("h", sql.Int, hours)
      .query(`
        SELECT e.e_assessment_id, e.student_id, e.student_name,
               SUM(CASE WHEN e.serious = 1 THEN 1 ELSE 0 END) AS serious,
               SUM(CASE WHEN e.serious = 0 THEN 1 ELSE 0 END) AS minor,
               MAX(e.created_at) AS last_at
        FROM exam_integrity_events e
        WHERE e.created_at >= DATEADD(hour, -@h, SYSUTCDATETIME())
        GROUP BY e.e_assessment_id, e.student_id, e.student_name
        ORDER BY serious DESC, last_at DESC`);
    const students = r.recordset.map((x) => ({
      e_assessment_id: x.e_assessment_id,
      student_id: x.student_id,
      student_name: x.student_name || `Student #${x.student_id}`,
      serious: Number(x.serious) || 0,
      minor: Number(x.minor) || 0,
      last_at: x.last_at || null,
    }));
    res.json({
      success: true,
      hours,
      flaggedStudents: students.filter((s) => s.serious > 0).length,
      seriousEvents: students.reduce((a, s) => a + s.serious, 0),
      students,
    });
  } catch (err) {
    console.error("EXAM INTEGRITY RECENT ERROR:", err);
    res.status(500).json({ message: "Could not load recent exam flags." });
  }
};

module.exports = { recordIntegrityEvent, getIntegrityReport, getRecentIntegrity, actionForSession };
