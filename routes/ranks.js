/* =========================================================================
   RANKS — mounted at /api/ranks (server.js). Staff only.

   The admin keeps two lists of rank titles: teacher ranks (Principal,
   Deputy Principal, Head of Department …) and student ranks (School
   captain, Prefect …), and gives each person one rank through a form.
   Student council members are recognised automatically: the winner of
   every post in a published election is listed as a council member.

   Managing teacher ranks needs the "Teachers" page, student ranks the
   "Students" page (admin always). Reading is open to every staff account.
========================================================================= */
const express = require("express");
const sql = require("mssql");
const { protect } = require("../middleware/authMiddleware");

const router = express.Router();
const KINDS = new Set(["teacher", "student"]);
const PAGE_FOR = { teacher: "Teachers", student: "Students" };
const DEFAULTS = {
  teacher: ["Principal", "Deputy Principal", "Dean of Studies", "Senior Teacher", "Head of Department", "Class Teacher", "Teacher"],
  student: ["School Captain", "Deputy School Captain", "Prefect", "Class Representative", "Games Captain", "Dormitory Captain"],
};
const toInt = (v) => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };
const kindOf = (v) => (KINDS.has(String(v || "").toLowerCase()) ? String(v).toLowerCase() : null);
const actor = (req) => String(req.user?.name || req.user?.username || "admin").slice(0, 120);

const staffOnly = (req, res, next) => (String(req.user?.role || "").toLowerCase() === "student" || String(req.user?.role || "").toLowerCase() === "teacher"
  ? res.status(403).json({ message: "Admin staff only" }) : next());
function canManage(req, kind) {
  const role = String(req.user?.role || "").toLowerCase();
  if (role === "admin") return true;
  const perms = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
  return ["sub_admin", "sub_admin_2", "module_admin"].includes(role) && perms.includes(PAGE_FOR[kind]);
}
const manageGuard = (kindFrom) => (req, res, next) => {
  const kind = kindFrom(req);
  if (!kind) return res.status(400).json({ message: "Rank type must be teacher or student" });
  if (!canManage(req, kind)) return res.status(403).json({ message: `You need the ${PAGE_FOR[kind]} page to change ${kind} ranks` });
  req.rankKind = kind;
  next();
};

async function ensureRanksSchema(pool) {
  const run = (q) => pool.request().query(q);
  try {
    await run(`
      IF OBJECT_ID(N'rank_titles', N'U') IS NULL
      CREATE TABLE rank_titles (
        id INT IDENTITY(1,1) PRIMARY KEY,
        kind NVARCHAR(10) NOT NULL,
        name NVARCHAR(80) NOT NULL,
        sort_order INT NOT NULL DEFAULT 0,
        active BIT NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);
    await run(`
      IF OBJECT_ID(N'person_ranks', N'U') IS NULL
      CREATE TABLE person_ranks (
        id INT IDENTITY(1,1) PRIMARY KEY,
        kind NVARCHAR(10) NOT NULL,
        person_id INT NOT NULL,
        rank_id INT NOT NULL,
        note NVARCHAR(200) NULL,
        assigned_by NVARCHAR(120) NULL,
        assigned_at DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);
    await run(`
      IF OBJECT_ID(N'person_ranks', N'U') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'UX_person_ranks' AND object_id = OBJECT_ID(N'person_ranks'))
      CREATE UNIQUE INDEX UX_person_ranks ON person_ranks (kind, person_id)
    `);
    // Starter titles the first time only; the admin edits them freely afterwards.
    for (const kind of Object.keys(DEFAULTS)) {
      const has = await pool.request().input("k", sql.NVarChar(10), kind).query(`SELECT COUNT(*) AS c FROM rank_titles WHERE kind = @k`);
      if (Number(has.recordset?.[0]?.c) > 0) continue;
      for (const [i, name] of DEFAULTS[kind].entries()) {
        await pool.request().input("k", sql.NVarChar(10), kind).input("n", sql.NVarChar(80), name).input("o", sql.Int, (i + 1) * 10)
          .query(`INSERT INTO rank_titles (kind, name, sort_order) VALUES (@k, @n, @o)`);
      }
    }
  } catch (err) {
    console.error("⚠️  Ranks schema ensure failed:", err.message);
  }
}

/* Winner of every post in every published election (ties: every joint leader is listed). */
async function councilMembers(pool) {
  try {
    const exists = await pool.request().query(`SELECT CASE WHEN OBJECT_ID(N'election_elections', N'U') IS NULL THEN 0 ELSE 1 END AS ok`);
    if (!exists.recordset?.[0]?.ok) return [];
    const r = await pool.request().query(`
      SELECT el.id AS election_id, el.title AS election_title, el.resultsPublishedAt AS published_at,
             p.id AS post_id, p.title AS post_title, p.displayOrder,
             c.studentId AS student_id, s.name, s.admissionNo, s.studentClass, s.photoUrl,
             COUNT(vi.id) AS votes
      FROM election_elections el
      JOIN election_posts p ON p.electionId = el.id
      JOIN election_candidates c ON c.postId = p.id AND c.electionId = el.id AND c.isFinalized = 1 AND ISNULL(c.status, 'active') = 'active'
      JOIN Students s ON s.id = c.studentId
      LEFT JOIN election_vote_items vi ON vi.candidateId = c.id AND vi.postId = p.id
      WHERE el.status = 'RESULTS'
      GROUP BY el.id, el.title, el.resultsPublishedAt, p.id, p.title, p.displayOrder, c.studentId, s.name, s.admissionNo, s.studentClass, s.photoUrl
    `);
    const byPost = new Map();
    for (const x of r.recordset) {
      const k = `${x.election_id}:${x.post_id}`;
      if (!byPost.has(k)) byPost.set(k, []);
      byPost.get(k).push({ ...x, votes: Number(x.votes) || 0 });
    }
    const out = [];
    for (const list of byPost.values()) {
      const top = Math.max(...list.map((x) => x.votes));
      if (top <= 0) continue;
      const leaders = list.filter((x) => x.votes === top);
      for (const w of leaders) out.push({ ...w, tie: leaders.length > 1 });
    }
    // Latest election first, then the ballot order of the posts.
    out.sort((a, b) => new Date(b.published_at || 0) - new Date(a.published_at || 0) || (a.displayOrder || 0) - (b.displayOrder || 0) || String(a.post_title).localeCompare(String(b.post_title)));
    return out;
  } catch (err) {
    console.error("RANKS COUNCIL:", err.message);
    return [];
  }
}

router.use(protect, staffOnly);

router.get("/titles", async (req, res) => {
  try {
    const kind = kindOf(req.query.kind);
    const rq = req.pool.request();
    if (kind) rq.input("k", sql.NVarChar(10), kind);
    const r = await rq.query(`
      SELECT t.id, t.kind, t.name, t.sort_order, t.active, (SELECT COUNT(*) FROM person_ranks pr WHERE pr.rank_id = t.id) AS holders
      FROM rank_titles t ${kind ? "WHERE t.kind = @k" : ""} ORDER BY t.kind, t.sort_order, t.name`);
    res.set("Cache-Control", "no-store");
    res.json({ titles: r.recordset });
  } catch (err) { console.error("RANK TITLES:", err); res.status(500).json({ message: "Could not load the rank list" }); }
});

router.post("/titles", manageGuard((req) => kindOf(req.body?.kind)), async (req, res) => {
  try {
    const name = String(req.body?.name || "").trim().slice(0, 80);
    if (!name) return res.status(400).json({ message: "Type the rank title" });
    const dup = await req.pool.request().input("k", sql.NVarChar(10), req.rankKind).input("n", sql.NVarChar(80), name)
      .query(`SELECT TOP 1 id FROM rank_titles WHERE kind = @k AND LOWER(name) = LOWER(@n)`);
    if (dup.recordset.length) return res.status(409).json({ message: "That rank is already on the list" });
    const r = await req.pool.request().input("k", sql.NVarChar(10), req.rankKind).input("n", sql.NVarChar(80), name)
      .query(`INSERT INTO rank_titles (kind, name, sort_order) OUTPUT INSERTED.id
              VALUES (@k, @n, (SELECT ISNULL(MAX(sort_order), 0) + 10 FROM rank_titles WHERE kind = @k))`);
    res.status(201).json({ id: r.recordset[0].id });
  } catch (err) { console.error("RANK TITLE ADD:", err); res.status(500).json({ message: "Could not add the rank" }); }
});

async function titleKind(req) {
  const r = await req.pool.request().input("id", sql.Int, toInt(req.params.id)).query(`SELECT kind FROM rank_titles WHERE id = @id`);
  return r.recordset?.[0]?.kind || null;
}
const titleGuard = async (req, res, next) => {
  try {
    const kind = await titleKind(req);
    if (!kind) return res.status(404).json({ message: "Rank not found" });
    return manageGuard(() => kind)(req, res, next);
  } catch (err) { console.error("RANK TITLE GUARD:", err); res.status(500).json({ message: "Could not check the rank" }); }
};

router.put("/titles/:id", titleGuard, async (req, res) => {
  try {
    const b = req.body || {};
    const name = b.name !== undefined ? String(b.name || "").trim().slice(0, 80) : null;
    if (b.name !== undefined && !name) return res.status(400).json({ message: "The rank title cannot be empty" });
    await req.pool.request().input("id", sql.Int, toInt(req.params.id))
      .input("n", sql.NVarChar(80), name).input("o", sql.Int, Number.isInteger(b.sort_order) ? b.sort_order : null)
      .input("a", sql.Bit, b.active === undefined ? null : (b.active ? 1 : 0))
      .query(`UPDATE rank_titles SET name = ISNULL(@n, name), sort_order = ISNULL(@o, sort_order), active = ISNULL(@a, active) WHERE id = @id`);
    res.json({ ok: true });
  } catch (err) { console.error("RANK TITLE SAVE:", err); res.status(500).json({ message: "Could not save the rank" }); }
});

router.delete("/titles/:id", titleGuard, async (req, res) => {
  try {
    const id = toInt(req.params.id);
    const used = await req.pool.request().input("id", sql.Int, id).query(`SELECT COUNT(*) AS c FROM person_ranks WHERE rank_id = @id`);
    if (Number(used.recordset?.[0]?.c) > 0) {
      await req.pool.request().input("id", sql.Int, id).query(`UPDATE rank_titles SET active = 0 WHERE id = @id`);
      return res.json({ ok: true, deactivated: true, message: "Someone holds this rank, so it was hidden from the list instead of deleted" });
    }
    await req.pool.request().input("id", sql.Int, id).query(`DELETE FROM rank_titles WHERE id = @id`);
    res.json({ ok: true });
  } catch (err) { console.error("RANK TITLE DELETE:", err); res.status(500).json({ message: "Could not delete the rank" }); }
});

/* Everyone who holds a rank (one kind), plus elected council members for students. */
router.get("/holders", async (req, res) => {
  try {
    const kind = kindOf(req.query.kind);
    if (!kind) return res.status(400).json({ message: "Rank type must be teacher or student" });
    const person = kind === "teacher"
      ? `JOIN Teachers p ON p.id = pr.person_id`
      : `JOIN Students p ON p.id = pr.person_id`;
    const cols = kind === "teacher" ? "p.name, p.staffId AS number, NULL AS studentClass" : "p.name, p.admissionNo AS number, p.studentClass";
    const r = await req.pool.request().input("k", sql.NVarChar(10), kind).query(`
      SELECT pr.id, pr.person_id, pr.rank_id, t.name AS rank_name, t.sort_order, pr.note, pr.assigned_by, pr.assigned_at, ${cols}
      FROM person_ranks pr JOIN rank_titles t ON t.id = pr.rank_id ${person}
      WHERE pr.kind = @k ORDER BY t.sort_order, p.name`);
    res.set("Cache-Control", "no-store");
    res.json({ holders: r.recordset, council: kind === "student" ? await councilMembers(req.pool) : [], can_manage: canManage(req, kind) });
  } catch (err) { console.error("RANK HOLDERS:", err); res.status(500).json({ message: "Could not load rank holders" }); }
});

/* The form: give one person a rank (or clear it with rank_id null). */
router.put("/assign", manageGuard((req) => kindOf(req.body?.kind)), async (req, res) => {
  try {
    const kind = req.rankKind;
    const personId = toInt(req.body?.person_id);
    if (!personId) return res.status(400).json({ message: kind === "teacher" ? "Pick the teacher" : "Pick the student" });
    const table = kind === "teacher" ? "Teachers" : "Students";
    const p = await req.pool.request().input("id", sql.Int, personId).query(`SELECT TOP 1 id FROM ${table} WHERE id = @id`);
    if (!p.recordset.length) return res.status(404).json({ message: `${kind === "teacher" ? "Teacher" : "Student"} not found` });
    const rankId = req.body?.rank_id ? toInt(req.body.rank_id) : null;
    if (!rankId) {
      await req.pool.request().input("k", sql.NVarChar(10), kind).input("p", sql.Int, personId).query(`DELETE FROM person_ranks WHERE kind = @k AND person_id = @p`);
      return res.json({ ok: true, cleared: true });
    }
    const t = await req.pool.request().input("id", sql.Int, rankId).input("k", sql.NVarChar(10), kind).query(`SELECT TOP 1 id FROM rank_titles WHERE id = @id AND kind = @k AND active = 1`);
    if (!t.recordset.length) return res.status(400).json({ message: "Pick a rank from the list" });
    const note = req.body?.note ? String(req.body.note).trim().slice(0, 200) : null;
    await req.pool.request().input("k", sql.NVarChar(10), kind).input("p", sql.Int, personId).input("r", sql.Int, rankId)
      .input("n", sql.NVarChar(200), note).input("b", sql.NVarChar(120), actor(req))
      .query(`
        IF EXISTS (SELECT 1 FROM person_ranks WHERE kind = @k AND person_id = @p)
          UPDATE person_ranks SET rank_id = @r, note = @n, assigned_by = @b, assigned_at = GETDATE() WHERE kind = @k AND person_id = @p
        ELSE
          INSERT INTO person_ranks (kind, person_id, rank_id, note, assigned_by) VALUES (@k, @p, @r, @n, @b)`);
    res.json({ ok: true });
  } catch (err) { console.error("RANK ASSIGN:", err); res.status(500).json({ message: "Could not save the rank" }); }
});

module.exports = router;
module.exports.ensureRanksSchema = ensureRanksSchema;
module.exports.councilMembers = councilMembers;
