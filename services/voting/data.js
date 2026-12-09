/* Voting: schema additions + the database reads behind services/voting/rules.js. */
const sql = require("mssql");
const { cleanVotingRules, evaluateVoter, cleanLiveMode } = require("./rules");

async function ensureVotingSchema(pool) {
  const run = (q) => pool.request().query(q);
  try {
    await run(`
      IF OBJECT_ID(N'election_elections', N'U') IS NOT NULL AND COL_LENGTH('election_elections', 'live_mode') IS NULL
        ALTER TABLE election_elections ADD live_mode NVARCHAR(10) NOT NULL CONSTRAINT DF_election_live_mode DEFAULT 'off'
    `);
    await run(`
      IF OBJECT_ID(N'election_elections', N'U') IS NOT NULL AND COL_LENGTH('election_elections', 'voter_rules_json') IS NULL
        ALTER TABLE election_elections ADD voter_rules_json NVARCHAR(MAX) NULL
    `);
    await run(`
      IF OBJECT_ID(N'election_blacklist', N'U') IS NULL
      CREATE TABLE election_blacklist (
        id INT IDENTITY(1,1) PRIMARY KEY,
        election_id INT NULL,
        student_id INT NOT NULL,
        bar_vote BIT NOT NULL DEFAULT 1,
        bar_view BIT NOT NULL DEFAULT 0,
        reason NVARCHAR(400) NULL,
        expires_at DATETIME NULL,
        active BIT NOT NULL DEFAULT 1,
        added_by NVARCHAR(120) NULL,
        created_at DATETIME NOT NULL DEFAULT GETDATE(),
        removed_by NVARCHAR(120) NULL,
        removed_at DATETIME NULL
      )
    `);
    await run(`
      IF OBJECT_ID(N'election_blacklist', N'U') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE OBJECT_SCHEMA_NAME(object_id) = SCHEMA_NAME() AND name = N'IX_election_blacklist_student' AND object_id = OBJECT_ID(N'election_blacklist'))
      CREATE INDEX IX_election_blacklist_student ON election_blacklist (student_id, active)
    `);
  } catch (err) {
    console.error("⚠️  Voting schema ensure failed:", err.message);
  }
}

const ACTIVE_BL = `active = 1 AND (expires_at IS NULL OR expires_at > GETDATE())`;

async function tableExists(pool, name) {
  try {
    const r = await pool.request().input("n", sql.NVarChar(128), name).query(`SELECT CASE WHEN OBJECT_ID(@n, N'U') IS NULL THEN 0 ELSE 1 END AS ok`);
    return !!r.recordset?.[0]?.ok;
  } catch { return false; }
}

function electionSettings(election) {
  return { live_mode: cleanLiveMode(election?.live_mode), rules: cleanVotingRules(election?.voter_rules_json) };
}

/* Everything needed to decide for ONE student. */
async function voterFacts(pool, electionId, studentId) {
  const facts = { blacklist: [], status: "active", balance: 0, feesKnown: false, activeLeave: false, offCampus: false };
  const st = await pool.request().input("s", sql.Int, studentId).query(`SELECT status FROM Students WHERE id = @s`);
  facts.status = st.recordset?.[0]?.status || "active";
  if (await tableExists(pool, "election_blacklist")) {
    const bl = await pool.request().input("s", sql.Int, studentId).input("e", sql.Int, electionId).query(`
      SELECT id, election_id, bar_vote, bar_view, reason, expires_at FROM election_blacklist
      WHERE student_id = @s AND (election_id IS NULL OR election_id = @e) AND ${ACTIVE_BL}`);
    facts.blacklist = bl.recordset;
  }
  if ((await tableExists(pool, "fee_charges")) && (await tableExists(pool, "fee_payments"))) {
    try {
      const f = await pool.request().input("s", sql.Int, studentId).query(`
        SELECT (SELECT ISNULL(SUM(amount), 0) FROM fee_charges WHERE student_id = @s AND status = N'active')
             - (SELECT ISNULL(SUM(amount), 0) FROM fee_payments WHERE student_id = @s AND status = N'confirmed') AS balance`);
      facts.balance = Number(f.recordset?.[0]?.balance) || 0;
      facts.feesKnown = true;
    } catch { /* fees unknown → check skipped */ }
  }
  if (await tableExists(pool, "leave_outs")) {
    try {
      const l = await pool.request().input("s", sql.Int, studentId).query(`
        SELECT
          (SELECT COUNT(*) FROM leave_outs WHERE student_id = @s AND status IN ('approved','admin_granted') AND reentry_time IS NULL
             AND (exit_time IS NOT NULL OR request_date >= DATEADD(DAY, -1, CAST(GETDATE() AS DATE)))) AS on_leave,
          (SELECT COUNT(*) FROM leave_outs WHERE student_id = @s AND exit_time IS NOT NULL AND reentry_time IS NULL) AS out_now`);
      facts.activeLeave = Number(l.recordset?.[0]?.on_leave) > 0;
      facts.offCampus = Number(l.recordset?.[0]?.out_now) > 0;
    } catch { /* leave-out columns missing → treated as in school */ }
  }
  return facts;
}

async function voterStatus(pool, election, studentId) {
  const { rules } = electionSettings(election);
  const facts = await voterFacts(pool, election.id, studentId);
  return evaluateVoter(facts, rules);
}

/* Officer view: every student who is barred right now, and why. */
async function barredList(pool, election) {
  const { rules } = electionSettings(election);
  const students = (await pool.request().query(`SELECT id, name, admissionNo, studentClass, status FROM Students WHERE ISNULL(status, '') <> 'graduated'`)).recordset;
  const bl = new Map();
  if (await tableExists(pool, "election_blacklist")) {
    const r = await pool.request().input("e", sql.Int, election.id).query(`
      SELECT id, election_id, student_id, bar_vote, bar_view, reason, expires_at FROM election_blacklist
      WHERE (election_id IS NULL OR election_id = @e) AND ${ACTIVE_BL}`);
    for (const b of r.recordset) { const k = Number(b.student_id); if (!bl.has(k)) bl.set(k, []); bl.get(k).push(b); }
  }
  const bal = new Map(); let feesKnown = false;
  if (rules.fees.enabled && (await tableExists(pool, "fee_charges")) && (await tableExists(pool, "fee_payments"))) {
    try {
      const r = await pool.request().query(`
        SELECT s.id, ISNULL(c.charged, 0) - ISNULL(p.paid, 0) AS balance FROM Students s
        LEFT JOIN (SELECT student_id, SUM(amount) AS charged FROM fee_charges WHERE status = N'active' GROUP BY student_id) c ON c.student_id = s.id
        LEFT JOIN (SELECT student_id, SUM(amount) AS paid FROM fee_payments WHERE status = N'confirmed' AND student_id IS NOT NULL GROUP BY student_id) p ON p.student_id = s.id`);
      for (const x of r.recordset) bal.set(Number(x.id), Number(x.balance) || 0);
      feesKnown = true;
    } catch { /* */ }
  }
  const onLeave = new Set(); const outNow = new Set();
  if ((rules.leave_out.enabled || rules.off_campus.enabled) && (await tableExists(pool, "leave_outs"))) {
    try {
      const r = await pool.request().query(`
        SELECT student_id,
          MAX(CASE WHEN status IN ('approved','admin_granted') AND reentry_time IS NULL
                    AND (exit_time IS NOT NULL OR request_date >= DATEADD(DAY, -1, CAST(GETDATE() AS DATE))) THEN 1 ELSE 0 END) AS on_leave,
          MAX(CASE WHEN exit_time IS NOT NULL AND reentry_time IS NULL THEN 1 ELSE 0 END) AS out_now
        FROM leave_outs GROUP BY student_id`);
      for (const x of r.recordset) { if (x.on_leave) onLeave.add(Number(x.student_id)); if (x.out_now) outNow.add(Number(x.student_id)); }
    } catch { /* */ }
  }
  const out = [];
  for (const s of students) {
    const id = Number(s.id);
    const ev = evaluateVoter({ blacklist: bl.get(id) || [], status: s.status, balance: bal.get(id) || 0, feesKnown, activeLeave: onLeave.has(id), offCampus: outNow.has(id) }, rules);
    if (ev.reasons.length) out.push({ studentId: id, name: s.name, admissionNo: s.admissionNo, studentClass: s.studentClass, canVote: ev.canVote, canView: ev.canView, reasons: ev.reasons });
  }
  out.sort((a, b) => String(a.studentClass || "").localeCompare(String(b.studentClass || "")) || String(a.name).localeCompare(String(b.name)));
  return { rules, feesKnown, barred: out };
}

/* Live tally for one election. */
async function liveTally(pool, electionId) {
  const posts = (await pool.request().input("e", sql.Int, electionId).query(`SELECT id, title, scope, studentClass, displayOrder FROM election_posts WHERE electionId = @e ORDER BY displayOrder, id`)).recordset;
  const candidates = (await pool.request().input("e", sql.Int, electionId).query(`
    SELECT c.id, c.postId, c.studentId, s.name, s.studentClass, s.photoUrl, party.name AS partyName, party.colorHex AS partyColorHex
    FROM election_candidates c JOIN Students s ON s.id = c.studentId LEFT JOIN election_parties party ON party.id = c.partyId
    WHERE c.electionId = @e AND c.isFinalized = 1 AND ISNULL(c.status, 'active') = 'active'`)).recordset;
  const tally = (await pool.request().input("e", sql.Int, electionId).query(`
    SELECT postId, candidateId, COUNT(*) AS votes FROM election_vote_items WHERE electionId = @e GROUP BY postId, candidateId`)).recordset;
  return { posts, candidates, tally };
}

async function turnout(pool, electionId) {
  const r = await pool.request().input("e", sql.Int, electionId).query(`
    SELECT (SELECT COUNT(*) FROM Students WHERE status = 'active') AS registered,
           (SELECT COUNT(*) FROM election_votes WHERE electionId = @e) AS voted,
           (SELECT MAX(submittedAt) FROM election_votes WHERE electionId = @e) AS last_vote_at`);
  const x = r.recordset?.[0] || {};
  const registered = Number(x.registered) || 0; const voted = Number(x.voted) || 0;
  return { registered, voted, remaining: Math.max(0, registered - voted), pct: registered ? Math.round((voted / registered) * 1000) / 10 : 0, last_vote_at: x.last_vote_at || null };
}

module.exports = { ensureVotingSchema, electionSettings, voterFacts, voterStatus, barredList, liveTally, turnout, tableExists };
