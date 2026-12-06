/* =========================================================================
   GRADUATION CEREMONIES  — mounted at /api/graduation (server.js)
   protect + staff only + page "Graduation".

   Flow: create a ceremony → prospective graduates appear (final-year
   students; others can be added) → each is checked against the ceremony's
   requirements (fees, marks, clearance, holds …, see services/graduation/rules.js)
   → publish the TENTATIVE list → fix problems → publish the FINAL list
   (locked) → after the ceremony, "Complete" writes the graduate records.
   Gowns are issued and returned per candidate, with size, number and deposit.
========================================================================= */
const express = require("express");
const sql = require("mssql");
const { protect, requirePage } = require("../middleware/authMiddleware");
const { cleanRules, summariseMarks, evaluateCandidate, isIncluded, cleanDecision, RULE_LABELS } = require("../services/graduation/rules");
const { loadGradingSystem, getGradeForScore, getOverallResultForScore } = require("../utils/grading");
const { cleanFinalYear } = require("../utils/promoteYear");

const router = express.Router();
const staffOnly = (req, res, next) => (String(req.user?.role || "").toLowerCase() === "student"
  ? res.status(403).json({ message: "Not available to students" }) : next());
router.use(protect, staffOnly, requirePage("Graduation"));

const toInt = (v) => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };
const actor = (req) => String(req.user?.name || req.user?.username || "staff").slice(0, 120);
const clip = (v, n) => (v === undefined || v === null ? null : String(v).trim().slice(0, n) || null);
const OPEN = new Set(["draft", "tentative"]);
const STATUS_LABEL = { draft: "Draft", tentative: "Tentative list published", final: "Final list published", completed: "Completed" };

async function logEvent(pool, ceremonyId, studentId, action, detail, by) {
  try {
    await pool.request()
      .input("c", sql.Int, ceremonyId).input("s", sql.Int, studentId || null)
      .input("a", sql.NVarChar(40), action).input("d", sql.NVarChar(400), clip(detail, 400)).input("b", sql.NVarChar(120), by)
      .query(`INSERT INTO grad_events (ceremony_id, student_id, action, detail, by_name) VALUES (@c, @s, @a, @d, @b)`);
  } catch { /* the log never blocks the action */ }
}

async function getCeremony(pool, id) {
  const r = await pool.request().input("id", sql.Int, id).query(`SELECT * FROM grad_ceremonies WHERE id = @id`);
  const c = r.recordset[0];
  if (!c) return null;
  return { ...c, rules: cleanRules(c.rules_json), status_label: STATUS_LABEL[c.status] || c.status };
}

async function loadFinalYear(pool) {
  try {
    const r = await pool.request().query(`IF COL_LENGTH('SchoolSettings', 'finalYear') IS NOT NULL SELECT TOP 1 finalYear FROM SchoolSettings WHERE id = 1`);
    return cleanFinalYear(r.recordset?.[0]?.finalYear);
  } catch { return cleanFinalYear(null); }
}

/* Final-year students who are not yet in the pool join it (only while the lists are still open). */
async function syncPool(pool, ceremony, finalYear) {
  if (!OPEN.has(ceremony.status)) return;
  await pool.request().input("c", sql.Int, ceremony.id).input("fy", sql.Int, finalYear).query(`
    INSERT INTO grad_candidates (ceremony_id, student_id)
    SELECT @c, s.id FROM Students s
    WHERE s.yearOfStudy >= @fy AND ISNULL(s.status, '') <> 'graduated'
      AND NOT EXISTS (SELECT 1 FROM grad_candidates g WHERE g.ceremony_id = @c AND g.student_id = s.id)
  `);
}

async function loadBalances(pool, ceremonyId) {
  try {
    const exists = await pool.request().query(`SELECT CASE WHEN OBJECT_ID(N'dbo.fee_charges', N'U') IS NOT NULL AND OBJECT_ID(N'dbo.fee_payments', N'U') IS NOT NULL THEN 1 ELSE 0 END AS ok`);
    if (!exists.recordset?.[0]?.ok) return { known: false, map: new Map() };
    const r = await pool.request().input("c", sql.Int, ceremonyId).query(`
      SELECT g.student_id, ISNULL(c.charged, 0) AS charged, ISNULL(p.paid, 0) AS paid
      FROM grad_candidates g
      LEFT JOIN (SELECT student_id, SUM(amount) AS charged FROM dbo.fee_charges WHERE status = N'active' GROUP BY student_id) c ON c.student_id = g.student_id
      LEFT JOIN (SELECT student_id, SUM(amount) AS paid FROM dbo.fee_payments WHERE status = N'confirmed' AND student_id IS NOT NULL GROUP BY student_id) p ON p.student_id = g.student_id
      WHERE g.ceremony_id = @c
    `);
    const map = new Map();
    for (const x of r.recordset) map.set(Number(x.student_id), Math.round((Number(x.charged) - Number(x.paid)) * 100) / 100);
    return { known: true, map };
  } catch (err) {
    console.error("GRADUATION BALANCES:", err.message);
    return { known: false, map: new Map() };
  }
}

/* Marks per candidate: one main examination (combined results), or every mark on record. */
async function loadMarks(pool, ceremony, passMark) {
  const out = new Map();
  if (ceremony.marks_exam_id) {
    try {
      const { buildCombinedResults } = require("../utils/mainExamCombined");
      const data = await buildCombinedResults(pool, ceremony.marks_exam_id);
      const cols = new Map((data?.columns || []).map((c) => [c.key, c]));
      for (const row of data?.rows || []) {
        const items = [];
        for (const cell of row.cells || []) {
          const col = cols.get(cell.key);
          if (!col || ["optional", "spare", "n/a"].includes(cell.status)) continue;
          const has = cell.status === "sat" || cell.status === "sat_not_counted";
          items.push({ subject: col.subject, pct: has && cell.percentage != null ? Number(cell.percentage) : null });
        }
        out.set(Number(row.student_id), summariseMarks(items, passMark));
      }
      return out;
    } catch (err) {
      console.error("GRADUATION MARKS (exam):", err.message);
      return out;
    }
  }
  try {
    const r = await pool.request().input("c", sql.Int, ceremony.id).query(`
      SELECT m.studentId, COALESCE(sub.name, a.name) AS subject, m.score, m.percentage, a.totalMarks
      FROM Marks m
      JOIN grad_candidates g ON g.student_id = m.studentId AND g.ceremony_id = @c
      LEFT JOIN Assessments a ON a.id = m.assessmentId
      LEFT JOIN Subjects sub ON sub.id = m.subjectId
    `);
    const per = new Map();
    for (const m of r.recordset) {
      const pct = m.percentage != null ? Number(m.percentage)
        : (Number(m.totalMarks) > 0 ? (Number(m.score) * 100) / Number(m.totalMarks) : Number(m.score));
      const sid = Number(m.studentId);
      if (!per.has(sid)) per.set(sid, []);
      per.get(sid).push({ subject: m.subject, pct: Number.isFinite(pct) ? pct : null });
    }
    for (const [sid, items] of per) out.set(sid, summariseMarks(items, passMark));
  } catch (err) {
    console.error("GRADUATION MARKS:", err.message);
  }
  return out;
}

/* Everything the screen needs for one ceremony, with every candidate checked live. */
async function buildCeremonyView(pool, ceremony) {
  const finalYear = await loadFinalYear(pool);
  await syncPool(pool, ceremony, finalYear);
  const gs = await loadGradingSystem(pool);
  const passMark = Number.isFinite(Number(gs?.passMark)) ? Number(gs.passMark) : 40;
  const rows = (await pool.request().input("c", sql.Int, ceremony.id).query(`
    SELECT g.*, s.name, s.admissionNo, s.studentClass, s.yearOfStudy, s.status AS studentStatus, s.gender
    FROM grad_candidates g JOIN Students s ON s.id = g.student_id
    WHERE g.ceremony_id = @c
    ORDER BY s.studentClass, s.name
  `)).recordset;
  const fees = await loadBalances(pool, ceremony.id);
  const marks = await loadMarks(pool, ceremony, passMark);

  const candidates = rows.map((g) => {
    const sid = Number(g.student_id);
    const m = marks.get(sid) || null;
    const balance = fees.map.has(sid) ? fees.map.get(sid) : 0;
    const ev = evaluateCandidate({
      yearOfStudy: g.yearOfStudy, status: g.studentStatus, finalYear,
      balance, feesKnown: fees.known, marks: m,
      clear_library: !!g.clear_library, clear_property: !!g.clear_property, clear_deposit: !!g.clear_deposit,
      hold: !!g.hold, hold_reason: g.hold_reason,
    }, ceremony.rules);
    const included = isIncluded(g.decision, ev.eligible);
    const grade = m && m.mean != null ? getGradeForScore(m.mean, gs) : null;
    return {
      student_id: sid, name: g.name, admission_no: g.admissionNo, student_class: g.studentClass, year_of_study: g.yearOfStudy,
      gender: g.gender, student_status: g.studentStatus, added_manually: !!g.added_manually,
      balance: fees.known ? balance : null,
      marks: m ? { mean: m.mean, subjects: m.subjects, failed: m.failed, missing: m.missing, grade: grade?.grade || null, grade_label: grade?.label || null, result: m.mean != null ? getOverallResultForScore(m.mean, gs) : null } : null,
      checks: ev.checks, eligible: ev.eligible, failing: ev.failing,
      decision: g.decision || "auto", decision_reason: g.decision_reason, included,
      clear_library: !!g.clear_library, clear_property: !!g.clear_property, clear_deposit: !!g.clear_deposit,
      hold: !!g.hold, hold_reason: g.hold_reason,
      on_tentative: !!g.on_tentative, on_final: !!g.on_final,
      gown: {
        size: g.gown_size, number: g.gown_number, deposit: g.gown_deposit == null ? null : Number(g.gown_deposit),
        issued_at: g.gown_issued_at, issued_by: g.gown_issued_by, returned_at: g.gown_returned_at,
        condition: g.gown_condition, deposit_refunded: !!g.gown_deposit_refunded,
        state: g.gown_returned_at ? "returned" : g.gown_issued_at ? "issued" : "not_issued",
      },
    };
  });

  const count = (f) => candidates.filter(f).length;
  return {
    ceremony: { ...ceremony, rules_json: undefined },
    final_year: finalYear, pass_mark: passMark, fees_known: fees.known, rule_labels: RULE_LABELS,
    counts: {
      prospective: candidates.length,
      eligible: count((c) => c.eligible),
      included: count((c) => c.included),
      blocked: count((c) => !c.included),
      overridden: count((c) => c.decision !== "auto"),
      on_tentative: count((c) => c.on_tentative),
      on_final: count((c) => c.on_final),
      gowns_issued: count((c) => c.gown.state === "issued"),
      gowns_returned: count((c) => c.gown.state === "returned"),
      by_check: Object.fromEntries(Object.keys(RULE_LABELS).map((k) => [k, count((c) => c.failing.includes(k))])),
    },
    candidates,
  };
}

const fail = (res, err, label) => {
  console.error(`GRADUATION ${label}:`, err);
  res.status(500).json({ message: `Could not ${label.toLowerCase()}` });
};

/* ---------------- ceremonies ---------------- */
/* ================= COMPLETION CERTIFICATES (update 19, report overhaul Phase 5) =================
   Replaces the completion letters the browser used to print. Drawn by the server from the Graduations
   records (never from what the page sends), one Savannah certificate per graduate, each registered on
   its own (CT-) with its own QR code, so anyone can check one online and one can be revoked alone.
   Body: { ids: [Graduations.id, ...] } (at most 400). */
router.post("/completion-certificates.pdf", async (req, res) => {
  try {
    const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(toInt).filter(Boolean))];
    if (!ids.length) return res.status(400).json({ message: "Select at least one graduate" });
    if (ids.length > 400) return res.status(413).json({ message: "At most 400 certificates at a time. Filter by class or year and print in parts." });
    const r = req.pool.request();
    ids.forEach((id, i) => r.input(`g${i}`, sql.Int, id));
    const rows = (await r.query(`SELECT id, studentId, name, admissionNo, studentClass, graduationYear FROM Graduations WHERE id IN (${ids.map((_, i) => `@g${i}`).join(",")}) ORDER BY studentClass, name`)).recordset || [];
    if (!rows.length) return res.status(404).json({ message: "None of the selected graduates were found" });
    const { getInstitutionHeader, getSigningOfficials } = require("../utils/reportExport");
    const [institution, officials] = await Promise.all([getInstitutionHeader(req.pool), getSigningOfficials(req.pool)]);
    const principal = officials.find((o) => /principal|head ?teacher/i.test(o.title || "")) || null;
    const second = officials.find((o) => o !== principal && /dean|registrar|deputy|academic/i.test(o.title || "")) || null;
    const signatures = [principal ? { title: principal.title, name: principal.name } : { title: "Principal" }, ...(second ? [{ title: second.title, name: second.name }] : [])];
    const reg = require("../utils/docKit/registry");
    const school = institution.schoolName || "the institution";
    const certificates = [];
    for (const g of rows) {
      const year = g.graduationYear ? String(g.graduationYear) : null;
      const security = await reg.issueForRequest(req, {
        type: "certificate", ref: `graduation:${g.id}`, holderName: g.name || null,
        title: `Certificate of completion${year ? ` ${year}` : ""}`,
        lines: [["Year of completion", year], ["Class", g.studentClass || null]],
        content: { graduation: g.id, student: g.studentId, name: g.name, year: g.graduationYear, cls: g.studentClass },
      });
      certificates.push({
        kicker: "Certificate of completion", title: "Completion of studies", holder: g.name || "—",
        body: `was a registered student of ${school} under the approved academic programme and has completed all required academic units, teaching practice and institutional assessments prescribed by the curriculum, meeting every academic and administrative requirement${year ? `, in the year ${year}` : ""}. The college congratulates the graduate and wishes them every success.`,
        details: [["Year", year], ["Admission no.", g.admissionNo || null], ["Class", g.studentClass || null]],
        signatures, security,
      });
    }
    const { buildCertificatePdf } = require("../utils/docKit/certificate");
    const pdf = await buildCertificatePdf({ institution, certificates, title: "Certificates of completion", protect: reg.protectFor(req) });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="Completion-certificates-${certificates.length}.pdf"`);
    res.setHeader("Cache-Control", "private, no-store");
    if (certificates.length === 1 && certificates[0].security) { res.setHeader("X-Doc-No", certificates[0].security.docNo); res.setHeader("X-Doc-Code", certificates[0].security.code); }
    res.send(pdf);
  } catch (err) {
    console.error("COMPLETION CERTIFICATES ERROR:", err);
    res.status(500).json({ message: "Could not create the certificates" });
  }
});

router.get("/ceremonies", async (req, res) => {
  try {
    const r = await req.pool.request().query(`
      SELECT c.id, c.name, c.graduation_year, c.ceremony_date, c.venue, c.status, c.created_at,
             c.tentative_published_at, c.final_published_at, c.completed_at,
             (SELECT COUNT(*) FROM grad_candidates g WHERE g.ceremony_id = c.id) AS candidates,
             (SELECT COUNT(*) FROM grad_candidates g WHERE g.ceremony_id = c.id AND g.on_final = 1) AS on_final
      FROM grad_ceremonies c ORDER BY c.graduation_year DESC, c.id DESC
    `);
    res.set("Cache-Control", "no-store");
    res.json({ ceremonies: r.recordset.map((c) => ({ ...c, status_label: STATUS_LABEL[c.status] || c.status })) });
  } catch (err) { fail(res, err, "Load ceremonies"); }
});

router.post("/ceremonies", async (req, res) => {
  try {
    const name = clip(req.body?.name, 150);
    const year = toInt(req.body?.graduation_year) || new Date().getFullYear();
    if (!name) return res.status(400).json({ message: "Give the ceremony a name" });
    const r = await req.pool.request()
      .input("n", sql.NVarChar(150), name).input("y", sql.Int, year)
      .input("d", sql.Date, req.body?.ceremony_date || null).input("v", sql.NVarChar(200), clip(req.body?.venue, 200))
      .input("r", sql.NVarChar(sql.MAX), JSON.stringify(cleanRules(req.body?.rules)))
      .input("b", sql.NVarChar(120), actor(req))
      .query(`INSERT INTO grad_ceremonies (name, graduation_year, ceremony_date, venue, rules_json, created_by)
              OUTPUT INSERTED.id VALUES (@n, @y, @d, @v, @r, @b)`);
    const id = r.recordset[0].id;
    await logEvent(req.pool, id, null, "created", name, actor(req));
    res.status(201).json({ id });
  } catch (err) { fail(res, err, "Create ceremony"); }
});

router.get("/ceremonies/:id", async (req, res) => {
  try {
    const c = await getCeremony(req.pool, toInt(req.params.id));
    if (!c) return res.status(404).json({ message: "Ceremony not found" });
    res.set("Cache-Control", "no-store");
    res.json(await buildCeremonyView(req.pool, c));
  } catch (err) { fail(res, err, "Load ceremony"); }
});

router.put("/ceremonies/:id", async (req, res) => {
  try {
    const c = await getCeremony(req.pool, toInt(req.params.id));
    if (!c) return res.status(404).json({ message: "Ceremony not found" });
    if (c.status === "completed") return res.status(409).json({ message: "This ceremony is completed and can no longer change" });
    const b = req.body || {};
    // Requirements and the marks source decide who is on the list: locked once the final list is out.
    const rulesChanged = b.rules !== undefined || b.marks_exam_id !== undefined;
    if (rulesChanged && c.status === "final") return res.status(409).json({ message: "Reopen the lists before changing the requirements" });
    await req.pool.request()
      .input("id", sql.Int, c.id)
      .input("n", sql.NVarChar(150), clip(b.name, 150) || c.name)
      .input("y", sql.Int, toInt(b.graduation_year) || c.graduation_year)
      .input("d", sql.Date, b.ceremony_date !== undefined ? (b.ceremony_date || null) : c.ceremony_date)
      .input("v", sql.NVarChar(200), b.venue !== undefined ? clip(b.venue, 200) : c.venue)
      .input("r", sql.NVarChar(sql.MAX), JSON.stringify(b.rules !== undefined ? cleanRules(b.rules) : c.rules))
      .input("m", sql.Int, b.marks_exam_id !== undefined ? toInt(b.marks_exam_id) : c.marks_exam_id)
      .query(`UPDATE grad_ceremonies SET name = @n, graduation_year = @y, ceremony_date = @d, venue = @v,
              rules_json = @r, marks_exam_id = @m, updated_at = GETDATE() WHERE id = @id`);
    if (rulesChanged) await logEvent(req.pool, c.id, null, "requirements", "Requirements or marks source changed", actor(req));
    res.json({ ok: true });
  } catch (err) { fail(res, err, "Save ceremony"); }
});

router.delete("/ceremonies/:id", async (req, res) => {
  try {
    const c = await getCeremony(req.pool, toInt(req.params.id));
    if (!c) return res.status(404).json({ message: "Ceremony not found" });
    if (c.status !== "draft") return res.status(409).json({ message: "Only a draft ceremony (no list published yet) can be deleted" });
    await req.pool.request().input("id", sql.Int, c.id).query(`
      DELETE FROM grad_candidates WHERE ceremony_id = @id;
      DELETE FROM grad_events WHERE ceremony_id = @id;
      DELETE FROM grad_ceremonies WHERE id = @id;`);
    res.json({ ok: true });
  } catch (err) { fail(res, err, "Delete ceremony"); }
});

/* ---------------- candidates ---------------- */
router.post("/ceremonies/:id/candidates", async (req, res) => {
  try {
    const c = await getCeremony(req.pool, toInt(req.params.id));
    if (!c) return res.status(404).json({ message: "Ceremony not found" });
    if (!OPEN.has(c.status)) return res.status(409).json({ message: "Reopen the lists to add students" });
    const ids = [...new Set((Array.isArray(req.body?.student_ids) ? req.body.student_ids : []).map(toInt).filter(Boolean))].slice(0, 500);
    if (!ids.length) return res.status(400).json({ message: "Pick at least one student" });
    let added = 0;
    for (const sid of ids) {
      const r = await req.pool.request().input("c", sql.Int, c.id).input("s", sql.Int, sid).query(`
        IF EXISTS (SELECT 1 FROM Students WHERE id = @s) AND NOT EXISTS (SELECT 1 FROM grad_candidates WHERE ceremony_id = @c AND student_id = @s)
          INSERT INTO grad_candidates (ceremony_id, student_id, added_manually) VALUES (@c, @s, 1)`);
      added += (r.rowsAffected || []).reduce((a, n) => a + (n || 0), 0) ? 1 : 0;
    }
    await logEvent(req.pool, c.id, null, "added", `${added} student(s) added by hand`, actor(req));
    res.json({ added });
  } catch (err) { fail(res, err, "Add students"); }
});

router.delete("/ceremonies/:id/candidates/:studentId", async (req, res) => {
  try {
    const c = await getCeremony(req.pool, toInt(req.params.id));
    if (!c) return res.status(404).json({ message: "Ceremony not found" });
    if (!OPEN.has(c.status)) return res.status(409).json({ message: "Reopen the lists to remove students" });
    const r = await req.pool.request().input("c", sql.Int, c.id).input("s", sql.Int, toInt(req.params.studentId))
      .query(`DELETE FROM grad_candidates WHERE ceremony_id = @c AND student_id = @s AND added_manually = 1`);
    if (!r.rowsAffected?.[0]) return res.status(409).json({ message: "Only students added by hand can be removed. Use Exclude for a final-year student." });
    await logEvent(req.pool, c.id, toInt(req.params.studentId), "removed", null, actor(req));
    res.json({ ok: true });
  } catch (err) { fail(res, err, "Remove student"); }
});

/* Decision (include / exclude / automatic), hold and clearance for one candidate. */
router.put("/ceremonies/:id/candidates/:studentId", async (req, res) => {
  try {
    const c = await getCeremony(req.pool, toInt(req.params.id));
    if (!c) return res.status(404).json({ message: "Ceremony not found" });
    if (c.status === "completed") return res.status(409).json({ message: "This ceremony is completed" });
    const sid = toInt(req.params.studentId);
    const b = req.body || {};
    const sets = [];
    const rq = req.pool.request().input("c", sql.Int, c.id).input("s", sql.Int, sid).input("by", sql.NVarChar(120), actor(req));
    const notes = [];
    if (b.decision !== undefined || b.hold !== undefined) {
      if (!OPEN.has(c.status)) return res.status(409).json({ message: "The final list is published. Reopen the lists to change who is on it." });
    }
    if (b.decision !== undefined) {
      const d = cleanDecision(b.decision);
      const reason = clip(b.decision_reason, 400);
      if (d !== "auto" && !reason) return res.status(400).json({ message: "Give a reason when you include or exclude someone by hand" });
      rq.input("d", sql.NVarChar(10), d).input("dr", sql.NVarChar(400), d === "auto" ? null : reason);
      sets.push("decision = @d", "decision_reason = @dr");
      notes.push(`decision ${d}${reason && d !== "auto" ? `: ${reason}` : ""}`);
    }
    if (b.hold !== undefined) {
      const on = !!b.hold;
      const hr = clip(b.hold_reason, 400);
      if (on && !hr) return res.status(400).json({ message: "Give the reason for the hold" });
      rq.input("h", sql.Bit, on ? 1 : 0).input("hr", sql.NVarChar(400), on ? hr : null);
      sets.push("hold = @h", "hold_reason = @hr");
      notes.push(on ? `hold: ${hr}` : "hold lifted");
    }
    for (const f of ["clear_library", "clear_property", "clear_deposit"]) {
      if (b[f] !== undefined) { rq.input(f, sql.Bit, b[f] ? 1 : 0); sets.push(`${f} = @${f}`); notes.push(`${f.replace("clear_", "")} ${b[f] ? "cleared" : "not cleared"}`); }
    }
    if (!sets.length) return res.status(400).json({ message: "Nothing to change" });
    const r = await rq.query(`UPDATE grad_candidates SET ${sets.join(", ")}, updated_at = GETDATE(), updated_by = @by WHERE ceremony_id = @c AND student_id = @s`);
    if (!r.rowsAffected?.[0]) return res.status(404).json({ message: "This student is not in the ceremony" });
    await logEvent(req.pool, c.id, sid, "updated", notes.join("; "), actor(req));
    res.json({ ok: true });
  } catch (err) { fail(res, err, "Update candidate"); }
});

/* Clearance for many candidates at once. */
router.post("/ceremonies/:id/clearance", async (req, res) => {
  try {
    const c = await getCeremony(req.pool, toInt(req.params.id));
    if (!c) return res.status(404).json({ message: "Ceremony not found" });
    if (c.status === "completed") return res.status(409).json({ message: "This ceremony is completed" });
    const field = { library: "clear_library", property: "clear_property", deposit: "clear_deposit" }[String(req.body?.item || "")];
    if (!field) return res.status(400).json({ message: "Unknown clearance item" });
    const ids = [...new Set((Array.isArray(req.body?.student_ids) ? req.body.student_ids : []).map(toInt).filter(Boolean))].slice(0, 1000);
    if (!ids.length) return res.status(400).json({ message: "Pick at least one student" });
    const rq = req.pool.request().input("c", sql.Int, c.id).input("v", sql.Bit, req.body?.value === false ? 0 : 1).input("by", sql.NVarChar(120), actor(req));
    const ph = ids.map((id, i) => { rq.input(`s${i}`, sql.Int, id); return `@s${i}`; });
    const r = await rq.query(`UPDATE grad_candidates SET ${field} = @v, updated_at = GETDATE(), updated_by = @by WHERE ceremony_id = @c AND student_id IN (${ph.join(",")})`);
    await logEvent(req.pool, c.id, null, "clearance", `${field.replace("clear_", "")} ${req.body?.value === false ? "unset" : "set"} for ${r.rowsAffected?.[0] || 0}`, actor(req));
    res.json({ updated: r.rowsAffected?.[0] || 0 });
  } catch (err) { fail(res, err, "Save clearance"); }
});

/* Gowns: issue, return, or undo. */
router.put("/ceremonies/:id/candidates/:studentId/gown", async (req, res) => {
  try {
    const c = await getCeremony(req.pool, toInt(req.params.id));
    if (!c) return res.status(404).json({ message: "Ceremony not found" });
    const sid = toInt(req.params.studentId);
    const b = req.body || {};
    const rq = req.pool.request().input("c", sql.Int, c.id).input("s", sql.Int, sid).input("by", sql.NVarChar(120), actor(req));
    let q; let note;
    if (b.action === "issue") {
      const size = clip(b.size, 10);
      if (!size) return res.status(400).json({ message: "Pick the gown size" });
      const dep = b.deposit === "" || b.deposit === null || b.deposit === undefined ? null : Number(b.deposit);
      if (dep !== null && (!Number.isFinite(dep) || dep < 0)) return res.status(400).json({ message: "Deposit must be a number" });
      rq.input("size", sql.NVarChar(10), size).input("num", sql.NVarChar(30), clip(b.number, 30)).input("dep", sql.Decimal(12, 2), dep);
      q = `UPDATE grad_candidates SET gown_size = @size, gown_number = @num, gown_deposit = @dep, gown_issued_at = GETDATE(), gown_issued_by = @by,
             gown_returned_at = NULL, gown_condition = NULL, gown_deposit_refunded = 0, clear_deposit = CASE WHEN @dep IS NOT NULL AND @dep > 0 THEN 1 ELSE clear_deposit END,
             updated_at = GETDATE(), updated_by = @by WHERE ceremony_id = @c AND student_id = @s`;
      note = `gown ${size}${b.number ? ` #${b.number}` : ""} issued${dep ? `, deposit ${dep}` : ""}`;
    } else if (b.action === "return") {
      rq.input("cond", sql.NVarChar(120), clip(b.condition, 120) || "Good").input("ref", sql.Bit, b.deposit_refunded ? 1 : 0);
      q = `UPDATE grad_candidates SET gown_returned_at = GETDATE(), gown_condition = @cond, gown_deposit_refunded = @ref, updated_at = GETDATE(), updated_by = @by
           WHERE ceremony_id = @c AND student_id = @s AND gown_issued_at IS NOT NULL`;
      note = `gown returned (${clip(b.condition, 120) || "Good"})${b.deposit_refunded ? ", deposit refunded" : ""}`;
    } else if (b.action === "reset") {
      q = `UPDATE grad_candidates SET gown_size = NULL, gown_number = NULL, gown_deposit = NULL, gown_issued_at = NULL, gown_issued_by = NULL,
             gown_returned_at = NULL, gown_condition = NULL, gown_deposit_refunded = 0, updated_at = GETDATE(), updated_by = @by
           WHERE ceremony_id = @c AND student_id = @s`;
      note = "gown record cleared";
    } else return res.status(400).json({ message: "Unknown gown action" });
    const r = await rq.query(q);
    if (!r.rowsAffected?.[0]) return res.status(409).json({ message: b.action === "return" ? "No gown was issued to this student" : "This student is not in the ceremony" });
    await logEvent(req.pool, c.id, sid, "gown", note, actor(req));
    res.json({ ok: true });
  } catch (err) { fail(res, err, "Save gown"); }
});

/* ---------------- lists ---------------- */
router.post("/ceremonies/:id/publish", async (req, res) => {
  try {
    const c = await getCeremony(req.pool, toInt(req.params.id));
    if (!c) return res.status(404).json({ message: "Ceremony not found" });
    const which = req.body?.list === "final" ? "final" : "tentative";
    if (!OPEN.has(c.status)) return res.status(409).json({ message: "The final list is already published. Reopen the lists first." });
    const view = await buildCeremonyView(req.pool, c);
    const col = which === "final" ? "on_final" : "on_tentative";
    const included = view.candidates.filter((x) => x.included);
    if (!included.length) return res.status(400).json({ message: "Nobody is on the list yet" });
    const tx = req.pool.transaction();
    await tx.begin();
    try {
      await tx.request().input("c", sql.Int, c.id).query(`UPDATE grad_candidates SET ${col} = 0, snapshot_json = NULL WHERE ceremony_id = @c`);
      for (const x of view.candidates) {
        await tx.request().input("c", sql.Int, c.id).input("s", sql.Int, x.student_id).input("on", sql.Bit, x.included ? 1 : 0)
          .input("snap", sql.NVarChar(sql.MAX), JSON.stringify({ mean: x.marks?.mean ?? null, grade: x.marks?.grade ?? null, result: x.marks?.result ?? null, balance: x.balance, failing: x.failing, decision: x.decision, decision_reason: x.decision_reason }))
          .query(`UPDATE grad_candidates SET ${col} = @on, snapshot_json = @snap WHERE ceremony_id = @c AND student_id = @s`);
      }
      await tx.request().input("c", sql.Int, c.id).input("st", sql.NVarChar(20), which)
        .query(`UPDATE grad_ceremonies SET status = @st, ${which === "final" ? "final_published_at" : "tentative_published_at"} = GETDATE(), updated_at = GETDATE() WHERE id = @c`);
      await tx.commit();
    } catch (e) { try { await tx.rollback(); } catch { /* */ } throw e; }
    await logEvent(req.pool, c.id, null, `publish_${which}`, `${included.length} on the ${which} list`, actor(req));
    res.json({ ok: true, on_list: included.length });
  } catch (err) { fail(res, err, "Publish list"); }
});

router.post("/ceremonies/:id/reopen", async (req, res) => {
  try {
    const c = await getCeremony(req.pool, toInt(req.params.id));
    if (!c) return res.status(404).json({ message: "Ceremony not found" });
    if (c.status !== "final") return res.status(409).json({ message: "Only a published final list can be reopened" });
    await req.pool.request().input("c", sql.Int, c.id).query(`
      UPDATE grad_candidates SET on_final = 0 WHERE ceremony_id = @c;
      UPDATE grad_ceremonies SET status = 'tentative', final_published_at = NULL, updated_at = GETDATE() WHERE id = @c;`);
    await logEvent(req.pool, c.id, null, "reopen", clip(req.body?.reason, 400), actor(req));
    res.json({ ok: true });
  } catch (err) { fail(res, err, "Reopen lists"); }
});

/* After the ceremony: graduate records for everyone on the final list. */
router.post("/ceremonies/:id/complete", async (req, res) => {
  try {
    const c = await getCeremony(req.pool, toInt(req.params.id));
    if (!c) return res.status(404).json({ message: "Ceremony not found" });
    if (c.status !== "final") return res.status(409).json({ message: "Publish the final list first" });
    const markGraduated = req.body?.mark_graduated !== false;
    const list = (await req.pool.request().input("c", sql.Int, c.id).query(`
      SELECT s.id, s.name, s.admissionNo, s.studentClass FROM grad_candidates g JOIN Students s ON s.id = g.student_id
      WHERE g.ceremony_id = @c AND g.on_final = 1`)).recordset;
    const tx = req.pool.transaction();
    await tx.begin();
    try {
      for (const s of list) {
        await tx.request().input("id", sql.Int, s.id).input("n", sql.NVarChar(200), s.name).input("a", sql.NVarChar(100), s.admissionNo)
          .input("cl", sql.NVarChar(100), s.studentClass).input("y", sql.Int, c.graduation_year).input("mg", sql.Bit, markGraduated ? 1 : 0)
          .query(`
            IF NOT EXISTS (SELECT 1 FROM Graduations WHERE studentId = @id)
              INSERT INTO Graduations (studentId, name, admissionNo, studentClass, graduationYear) VALUES (@id, @n, @a, @cl, @y);
            IF @mg = 1 UPDATE Students SET status = 'graduated' WHERE id = @id;`);
      }
      await tx.request().input("c", sql.Int, c.id).query(`UPDATE grad_ceremonies SET status = 'completed', completed_at = GETDATE(), updated_at = GETDATE() WHERE id = @c`);
      await tx.commit();
    } catch (e) { try { await tx.rollback(); } catch { /* */ } throw e; }
    await logEvent(req.pool, c.id, null, "completed", `${list.length} graduate record(s) written${markGraduated ? ", students marked graduated" : ""}`, actor(req));
    res.json({ graduated: list.length });
  } catch (err) { fail(res, err, "Complete ceremony"); }
});

router.get("/ceremonies/:id/events", async (req, res) => {
  try {
    const r = await req.pool.request().input("c", sql.Int, toInt(req.params.id)).query(`
      SELECT TOP 300 e.id, e.student_id, s.name AS student_name, e.action, e.detail, e.by_name, e.at
      FROM grad_events e LEFT JOIN Students s ON s.id = e.student_id
      WHERE e.ceremony_id = @c ORDER BY e.at DESC, e.id DESC`);
    res.set("Cache-Control", "no-store");
    res.json({ events: r.recordset });
  } catch (err) { fail(res, err, "Load activity"); }
});

module.exports = router;
module.exports.buildCeremonyView = buildCeremonyView;
