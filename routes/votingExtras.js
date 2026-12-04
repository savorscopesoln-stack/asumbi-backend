/* =========================================================================
   VOTING — live streaming, blacklist and voter conditions.
   Mounted inside routes/studentCouncil.js (so under /api/student-council).

   Officer (page "Student Council", shown as "Voting"):
     PUT  /elections/:id/voting-settings     { live_mode, rules }
     GET  /elections/:id/live                full live count (always allowed for officers)
     GET  /elections/:id/barred              everyone barred now (blacklist + conditions)
     GET  /blacklist?election_id=            blacklist entries (active by default; ?all=1 for history)
     POST /blacklist                         { student_ids[], election_id|null, bar_vote, bar_view, reason, expires_at }
     DELETE /blacklist/:id                   lift an entry (kept in history)
   Student / candidate:
     GET  /student/elections/:id/eligibility { canVote, canView, reasons, live_mode }
     GET  /student/elections/:id/live        turnout / counts, as the election allows
========================================================================= */
const express = require("express");
const sql = require("mssql");
const { protect, requirePage, studentStrict } = require("../middleware/authMiddleware");
const { cleanLiveMode, cleanVotingRules, liveAccess, shapeTally } = require("../services/voting/rules");
const { electionSettings, voterStatus, barredList, liveTally, turnout, tableExists } = require("../services/voting/data");

const router = express.Router();
const officerOnly = requirePage("Student Council");
const toInt = (v) => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };
const actor = (req) => String(req.user?.name || req.user?.username || "officer").slice(0, 120);

async function getElection(pool, id) {
  const r = await pool.request().input("id", sql.Int, id).query(`SELECT * FROM election_elections WHERE id = @id`);
  return r.recordset[0] || null;
}
const noStore = (res) => res.set("Cache-Control", "no-store");

/* ---------------- officer ---------------- */
router.put("/elections/:id/voting-settings", protect, officerOnly, async (req, res) => {
  try {
    const e = await getElection(req.pool, toInt(req.params.id));
    if (!e) return res.status(404).json({ message: "Election not found" });
    const cur = electionSettings(e);
    const mode = req.body?.live_mode !== undefined ? cleanLiveMode(req.body.live_mode) : cur.live_mode;
    const rules = req.body?.rules !== undefined ? cleanVotingRules(req.body.rules) : cur.rules;
    await req.pool.request().input("id", sql.Int, e.id).input("m", sql.NVarChar(10), mode).input("r", sql.NVarChar(sql.MAX), JSON.stringify(rules))
      .query(`UPDATE election_elections SET live_mode = @m, voter_rules_json = @r, updatedAt = GETDATE() WHERE id = @id`);
    res.json({ live_mode: mode, rules });
  } catch (err) {
    console.error("VOTING SETTINGS:", err);
    res.status(500).json({ message: "Could not save the voting settings" });
  }
});

router.get("/elections/:id/live", protect, officerOnly, async (req, res) => {
  try {
    const e = await getElection(req.pool, toInt(req.params.id));
    if (!e) return res.status(404).json({ message: "Election not found" });
    const [t, data] = await Promise.all([turnout(req.pool, e.id), liveTally(req.pool, e.id)]);
    noStore(res);
    res.json({ status: e.status, live_mode: electionSettings(e).live_mode, turnout: t, posts: shapeTally(data.posts, data.candidates, data.tally), at: new Date().toISOString() });
  } catch (err) {
    console.error("VOTING LIVE (officer):", err);
    res.status(500).json({ message: "Could not load the live count" });
  }
});

router.get("/elections/:id/barred", protect, officerOnly, async (req, res) => {
  try {
    const e = await getElection(req.pool, toInt(req.params.id));
    if (!e) return res.status(404).json({ message: "Election not found" });
    noStore(res);
    res.json(await barredList(req.pool, e));
  } catch (err) {
    console.error("VOTING BARRED:", err);
    res.status(500).json({ message: "Could not work out who is barred" });
  }
});

router.get("/blacklist", protect, officerOnly, async (req, res) => {
  try {
    if (!(await tableExists(req.pool, "election_blacklist"))) return res.json({ entries: [] });
    const rq = req.pool.request();
    const where = [];
    if (req.query.all !== "1") where.push("b.active = 1 AND (b.expires_at IS NULL OR b.expires_at > GETDATE())");
    const eid = toInt(req.query.election_id);
    if (eid) { rq.input("e", sql.Int, eid); where.push("(b.election_id IS NULL OR b.election_id = @e)"); }
    const r = await rq.query(`
      SELECT TOP 1000 b.*, s.name, s.admissionNo, s.studentClass, el.title AS election_title
      FROM election_blacklist b JOIN Students s ON s.id = b.student_id
      LEFT JOIN election_elections el ON el.id = b.election_id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY b.active DESC, b.created_at DESC`);
    noStore(res);
    res.json({ entries: r.recordset });
  } catch (err) {
    console.error("BLACKLIST LIST:", err);
    res.status(500).json({ message: "Could not load the blacklist" });
  }
});

router.post("/blacklist", protect, officerOnly, async (req, res) => {
  try {
    const b = req.body || {};
    const ids = [...new Set((Array.isArray(b.student_ids) ? b.student_ids : [b.student_id]).map(toInt).filter(Boolean))].slice(0, 500);
    if (!ids.length) return res.status(400).json({ message: "Pick at least one student" });
    const barVote = b.bar_vote !== false; const barView = !!b.bar_view;
    if (!barVote && !barView) return res.status(400).json({ message: "Choose what to bar: voting, viewing, or both" });
    const reason = String(b.reason || "").trim().slice(0, 400);
    if (!reason) return res.status(400).json({ message: "Give the reason (it is shown to the student)" });
    const eid = b.election_id ? toInt(b.election_id) : null;
    if (b.election_id && !eid) return res.status(400).json({ message: "Unknown election" });
    let exp = null;
    if (b.expires_at) { exp = new Date(b.expires_at); if (Number.isNaN(exp.getTime())) return res.status(400).json({ message: "The end date is not valid" }); }
    let added = 0;
    for (const sid of ids) {
      const r = await req.pool.request().input("s", sql.Int, sid).input("e", sql.Int, eid).input("bv", sql.Bit, barVote ? 1 : 0).input("bw", sql.Bit, barView ? 1 : 0)
        .input("r", sql.NVarChar(400), reason).input("x", sql.DateTime, exp).input("by", sql.NVarChar(120), actor(req))
        .query(`IF EXISTS (SELECT 1 FROM Students WHERE id = @s)
                INSERT INTO election_blacklist (election_id, student_id, bar_vote, bar_view, reason, expires_at, added_by) VALUES (@e, @s, @bv, @bw, @r, @x, @by)`);
      if ((r.rowsAffected || []).some((n) => n > 0)) added++;
    }
    res.status(201).json({ added });
  } catch (err) {
    console.error("BLACKLIST ADD:", err);
    res.status(500).json({ message: "Could not add to the blacklist" });
  }
});

router.delete("/blacklist/:id", protect, officerOnly, async (req, res) => {
  try {
    const r = await req.pool.request().input("id", sql.Int, toInt(req.params.id)).input("by", sql.NVarChar(120), actor(req))
      .query(`UPDATE election_blacklist SET active = 0, removed_by = @by, removed_at = GETDATE() WHERE id = @id AND active = 1`);
    if (!r.rowsAffected?.[0]) return res.status(404).json({ message: "Entry not found or already lifted" });
    res.json({ ok: true });
  } catch (err) {
    console.error("BLACKLIST REMOVE:", err);
    res.status(500).json({ message: "Could not lift the entry" });
  }
});

/* ---------------- student / candidate ---------------- */
router.get("/student/elections/:id/eligibility", protect, studentStrict, async (req, res) => {
  try {
    const e = await getElection(req.pool, toInt(req.params.id));
    if (!e || e.status === "DRAFT") return res.status(404).json({ message: "Election not found" });
    const v = await voterStatus(req.pool, e, req.user.id);
    noStore(res);
    res.json({ ...v, live_mode: electionSettings(e).live_mode, status: e.status });
  } catch (err) {
    console.error("VOTER ELIGIBILITY:", err);
    res.status(500).json({ message: "Could not check your eligibility" });
  }
});

router.get("/student/elections/:id/live", protect, studentStrict, async (req, res) => {
  try {
    const e = await getElection(req.pool, toInt(req.params.id));
    if (!e || e.status === "DRAFT") return res.status(404).json({ message: "Election not found" });
    const v = await voterStatus(req.pool, e, req.user.id);
    const access = liveAccess({ liveMode: electionSettings(e).live_mode, status: e.status, canView: v.canView });
    noStore(res);
    if (access.show === "none") {
      const msg = { barred: "You are not allowed to view this election's count.", off: "The count will be shown when results are published.", not_started: "Voting has not started yet." }[access.why];
      return res.status(access.why === "barred" ? 403 : 200).json({ show: "none", why: access.why, message: msg, status: e.status, reasons: access.why === "barred" ? v.reasons.filter((r) => r.view) : [] });
    }
    const t = await turnout(req.pool, e.id);
    if (access.show === "turnout") return res.json({ show: "turnout", status: e.status, turnout: t, at: new Date().toISOString() });
    const data = await liveTally(req.pool, e.id);
    res.json({ show: "counts", status: e.status, turnout: t, posts: shapeTally(data.posts, data.candidates, data.tally), at: new Date().toISOString() });
  } catch (err) {
    console.error("VOTING LIVE (student):", err);
    res.status(500).json({ message: "Could not load the live count" });
  }
});

module.exports = router;
