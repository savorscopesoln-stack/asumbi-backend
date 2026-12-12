const express = require("express");
const router = express.Router();
const { sql, poolPromise } = require("../config/db");
const { requirePage } = require("../middleware/authMiddleware");

/* Access. Mounted behind protect only, so every route below was open to any signed-in account:
   a student could assign/suspend cards, DELETE /delete-all, or read another student's daily meal
   codes. Now: a student may only GET their own card (/my/:id, /my/:id/daily-codes); everything
   else follows the admin "Meals" screen rule (admin, or a sub/module admin with the Meals page). */

/* update 34: tell the student when their meal card changes (best-effort) */
async function tellCardOwner(req, cardId, title, message) {
  try {
    const r = await req.pool.request().input("id", sql.Int, parseInt(cardId, 10) || 0).query(`SELECT student_id FROM meal_cards WHERE id = @id`);
    const sid = r.recordset && r.recordset[0] && r.recordset[0].student_id;
    if (sid) await require("../utils/notify").notifyOne(req.pool, sid, "Students", { title, message, type: "meals", link: "/student/meals", createdBy: req.user?.id || null, createdBySource: req.user?.source || null, createdByName: req.user?.name || req.user?.username || null });
  } catch (e) { console.log("MEAL NOTIFY:", e.message); }
}
const mealsAdmin = requirePage("Meals");
router.use((req, res, next) => {
  const role = String(req.user?.role || "").toLowerCase().trim();
  // update 70: the card PDF too (it fell through to the Meals-staff check, so students got 403)
  const own = req.method === "GET" && req.path.match(/^\/my\/([^/]+)(?:\/daily-codes|\/card\.pdf)?\/?$/);
  if (own && role === "student") {
    if (String(req.user.id) === String(own[1])) return next();
    return res.status(403).json({ message: "You can only open your own meal card." });
  }
  return mealsAdmin(req, res, next);
});


/* ================= GET POOL ================= */
const getPool = async () => {
  return await poolPromise;
};

/* ================= GET ACTIVE STUDENTS ================= */
router.get("/students/active", async (req, res) => {
  try {
    const pool = req.pool; // tenant-resolved by server.js DB middleware

    const result = await pool.request().query(`
      SELECT 
        id,
        name,
        admissionNo,
        studentClass,
        gender,
        status,
        yearOfStudy,
        phone
      FROM Students
      WHERE status = 'active'
    `);

    res.json(result.recordset);
  } catch (err) {
    console.log("ACTIVE STUDENTS ERROR:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ================= SEARCH STUDENTS ================= */
router.get("/students/search", async (req, res) => {
  const { q } = req.query;

  try {
    const pool = req.pool; // tenant-resolved by server.js DB middleware

    if (!q) return res.json([]);

    const result = await pool
      .request()
      .input("q", sql.VarChar, `%${q}%`)
      .query(`
        SELECT 
          id,
          name,
          admissionNo,
          studentClass,
          gender,
          status
        FROM Students
        WHERE status = 'active'
        AND (
          name LIKE @q OR
          admissionNo LIKE @q OR
          studentClass LIKE @q
        )
      `);

    res.json(result.recordset);
  } catch (err) {
    console.log("SEARCH STUDENTS ERROR:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ================= ASSIGN MEAL CARD ================= */
/* ================= ASSIGN MEAL CARD ================= */
router.post("/assign", async (req, res) => {
  const {
    student_id,
    meals_per_day,
    number_of_days,
  } = req.body;

  try {
    const pool = req.pool; // tenant-resolved by server.js DB middleware

    const check = await pool
      .request()
      .input("student_id", sql.Int, student_id)
      .query(`
        SELECT id 
        FROM meal_cards 
        WHERE student_id = @student_id
        AND status IN ('active', 'suspended')
      `);

    if (check.recordset.length > 0) {
      return res.status(400).json({
        message: "Meal card already assigned for this student",
      });
    }

    const totalMeals =
      Number(meals_per_day) * Number(number_of_days);

    const cardNumber = `MC-${Date.now()}-${student_id}`;

    await pool
      .request()
      .input("student_id", sql.Int, student_id)
      .input("card_number", sql.VarChar, cardNumber)
      .input("meals_per_day", sql.Int, meals_per_day)
      .input("number_of_days", sql.Int, number_of_days)
      .input("meals_remaining", sql.Int, totalMeals)
      .query(`
        INSERT INTO meal_cards 
        (
          student_id,
          card_number,
          meals_per_day,
          number_of_days,
          meals_remaining,
          status
        )
        VALUES 
        (
          @student_id,
          @card_number,
          @meals_per_day,
          @number_of_days,
          @meals_remaining,
          'active'
        )
      `);

    await require("../utils/notify").notifyOne(pool, parseInt(student_id, 10), "Students", {
      title: "Meal card issued", message: `You have a new meal card: ${meals_per_day} meal(s) a day for ${number_of_days} day(s).`,
      type: "meals", link: "/student/meals", createdBy: req.user?.id || null, createdBySource: req.user?.source || null, createdByName: req.user?.name || req.user?.username || null,
    });
    res.json({
      message: "Meal card assigned successfully",
    });

  } catch (err) {
    console.log("ASSIGN ERROR:", err.message);

    res.status(500).json({
      error: err.message,
    });
  }
});
/* ================= GET ALL MEAL CARDS ================= */
router.get("/all", async (req, res) => {
  try {
    const pool = req.pool; // tenant-resolved by server.js DB middleware

    const result = await pool.request().query(`
      SELECT 
        mc.id,
        mc.card_number,
        mc.meals_per_day,
        mc.meals_remaining,
        mc.status,

        s.id AS student_id,
        s.name,
        s.admissionNo,
        s.studentClass,
        s.gender,
        s.phone

      FROM meal_cards mc
      JOIN Students s ON mc.student_id = s.id
      ORDER BY mc.id DESC
    `);

    res.json(result.recordset);
  } catch (err) {
    console.log("GET CARDS ERROR:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ================= UPDATE CARD ================= */
/* The Meals admin "Edit" form (components/MealAdmin.jsx) sends { meals_per_day, meals_remaining, status }.
   This route used to read only number_of_days and compute remaining = per_day x days, so every edit gave
   NaN and failed (or would have wiped the balance). Now: an explicit meals_remaining wins; otherwise
   per_day x number_of_days as before. number_of_days / status keep their stored value when not sent. */
const wholeOrNull = (v) => (v === undefined || v === null || v === "" ? null : (Number.isInteger(Number(v)) ? Number(v) : NaN));
router.put("/update/:id", async (req, res) => {
  const id = wholeOrNull(req.params.id);
  const perDay = wholeOrNull(req.body && req.body.meals_per_day);
  const days = wholeOrNull(req.body && req.body.number_of_days);
  const explicitRemaining = wholeOrNull(req.body && req.body.meals_remaining);
  const status = req.body && typeof req.body.status === "string" && req.body.status.trim() ? req.body.status.trim() : null;
  const remaining = explicitRemaining !== null ? explicitRemaining : (perDay !== null && days !== null ? perDay * days : null);

  if (!(id > 0)) return res.status(400).json({ error: "Invalid card." });
  if (!(perDay >= 1)) return res.status(400).json({ error: "Meals per day must be a whole number, 1 or more." });
  if (Number.isNaN(days) || (days !== null && days < 0)) return res.status(400).json({ error: "Number of days must be a whole number, 0 or more." });
  if (remaining === null || Number.isNaN(remaining) || remaining < 0) return res.status(400).json({ error: "Meals remaining must be a whole number, 0 or more." });

  try {
    const pool = req.pool; // tenant-resolved by server.js DB middleware

    const r = await pool
      .request()
      .input("id", sql.Int, id)
      .input("meals_per_day", sql.Int, perDay)
      .input("number_of_days", sql.Int, days)
      .input("meals_remaining", sql.Int, remaining)
      .input("status", sql.VarChar, status)
      .query(`
        UPDATE meal_cards
        SET
          meals_per_day = @meals_per_day,
          number_of_days = COALESCE(@number_of_days, number_of_days),
          meals_remaining = @meals_remaining,
          status = COALESCE(@status, status)
        WHERE id = @id
      `);

    if (!(r && r.rowsAffected && r.rowsAffected[0])) return res.status(404).json({ error: "Card not found." });
    res.json({
      message: "Updated successfully",
    });

  } catch (err) {
    console.log("UPDATE ERROR:", err.message);

    res.status(500).json({
      error: err.message,
    });
  }
});
/* ================= SUSPEND ================= */
router.put("/suspend/:id", async (req, res) => {
  try {
    const pool = req.pool; // tenant-resolved by server.js DB middleware

    await pool
      .request()
      .input("id", sql.Int, req.params.id)
      .query(`
        UPDATE meal_cards
        SET status = 'suspended'
        WHERE id = @id
      `);

    await tellCardOwner(req, req.params.id, "Meal card suspended", "Your meal card has been suspended. Visit the office if you think this is a mistake.");
    res.json({ message: "Suspended" });

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ================= DISABLE ================= */
router.put("/disable/:id", async (req, res) => {
  try {
    const pool = req.pool; // tenant-resolved by server.js DB middleware

    await pool
      .request()
      .input("id", sql.Int, req.params.id)
      .query(`
        UPDATE meal_cards
        SET status = 'inactive'
        WHERE id = @id
      `);

    await tellCardOwner(req, req.params.id, "Meal card disabled", "Your meal card has been disabled.");
    res.json({ message: "Disabled" });

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ================= ACTIVATE ================= */
router.put("/activate/:id", async (req, res) => {
  try {
    const pool = req.pool; // tenant-resolved by server.js DB middleware

    await pool
      .request()
      .input("id", sql.Int, req.params.id)
      .query(`
        UPDATE meal_cards
        SET status = 'active'
        WHERE id = @id
      `);

    await tellCardOwner(req, req.params.id, "Meal card active", "Your meal card is active again. You can use it at the kitchen.");
    res.json({ message: "Activated" });

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ================= GET STUDENT MEAL CARD ================= */
router.get("/my/:id", async (req, res) => {
  const studentId = req.params.id;

  try {
    const pool = req.pool; // tenant-resolved by server.js DB middleware

    const result = await pool
      .request()
      .input("id", sql.Int, studentId)
      .query(`
        SELECT 
          mc.id,
          mc.card_number,
          mc.meals_per_day,
          mc.meals_remaining,
          mc.status,

          s.id AS student_id,
          s.name,
          s.admissionNo,
          s.studentClass

        FROM meal_cards mc
        JOIN Students s ON mc.student_id = s.id
        WHERE mc.student_id = @id
      `);

    if (result.recordset.length === 0) {
      return res.json(null);
    }

    res.json(result.recordset[0]);

  } catch (err) {
    console.log("MY MEAL CARD ERROR:", err.message);
    res.status(500).json({ error: err.message });
  }
});
/* ================= MEAL CARD PDF (update 19) =================
   A learner's own card (or any card for Meals staff), drawn by the server in the house style and
   registered (ID-) so kitchen staff can scan the QR code to check it is genuine. Replaces printing
   the web page. Daily meal codes are NOT printed: they change every day and are single-use. */
router.get("/my/:id/card.pdf", (req, res, next) => (String(req.user?.role || "").toLowerCase() === "student" ? next() : mealsAdmin(req, res, next)), async (req, res) => {
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "Invalid learner" });
    const isStudent = String(req.user?.role || "").toLowerCase() === "student";
    if (isStudent && Number(req.user.id) !== id) return res.status(404).json({ message: "Meal card not found" });
    const r = await req.pool.request().input("id", sql.Int, id).query(`
      SELECT mc.id, mc.card_number, mc.meals_per_day, mc.meals_remaining, mc.status,
             s.id AS student_id, s.name, s.admissionNo, s.studentClass
      FROM meal_cards mc JOIN Students s ON mc.student_id = s.id WHERE mc.student_id = @id`);
    const card = r.recordset && r.recordset[0];
    if (!card) return res.status(404).json({ message: "Meal card not found" });
    const reg = require("../utils/docKit/registry");
    const status = card.status === "active" ? "Active" : String(card.status || "Restricted").replace(/^./, (c) => c.toUpperCase());
    const security = await reg.issueForRequest(req, {
      type: "id-card", ref: `meal-card:${card.id}`, holderName: card.name || null,
      title: `Meal card ${card.card_number || card.id}`,
      lines: [["Card number", card.card_number || String(card.id)], ["Class", card.studentClass || null], ["Meals per day", card.meals_per_day != null ? String(card.meals_per_day) : null], ["Status when issued", status]],
      content: { card: card.id, number: card.card_number, student: card.student_id, perDay: card.meals_per_day, status: card.status },
    });
    const { buildReportPdf, getInstitutionHeader } = require("../utils/reportExport");
    const institution = await getInstitutionHeader(req.pool);
    const pdf = await buildReportPdf({
      institution, reportTitle: "Meal card", subtitle: `${card.name || ""} · ${card.card_number || ""}`.trim(), landscape: false,
      security: security ? { ...security, protect: reg.protectFor(req) } : null,
      sections: [
        { heading: "Card holder", fields: [["Name", card.name || "—"], ["Admission no.", card.admissionNo || "—"], ["Class", card.studentClass || "—"], ["Card number", card.card_number || "—"]], fieldColumns: 2 },
        { stats: [{ label: "Meals per day", value: String(card.meals_per_day ?? "—") }, { label: "Meals remaining", value: String(card.meals_remaining ?? "—") }, { label: "Status", value: status }], statsPerRow: 3 },
        { text: "Present this card at the dining hall together with the day's meal code from the portal. Meal codes are single-use and change daily, so they are not printed here. The balance shown is as at printing; the kitchen checks the live balance. Scan the QR code to confirm the card is genuine." },
        { signatures: ["Card holder", "Catering officer"] },
      ],
    });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="Meal-card-${String(card.card_number || card.id).replace(/[^\w.-]+/g, "_")}.pdf"`);
    res.setHeader("Cache-Control", "private, no-store");
    reg.setDocHeaders(res, security);
    res.send(pdf);
  } catch (err) {
    console.error("MEAL CARD PDF ERROR:", err);
    res.status(500).json({ message: "Could not create the meal card" });
  }
});
/* ================= DELETE ALL MEAL CARDS ================= */
router.delete("/delete-all", async (req, res) => {
  try {
    const pool = req.pool; // tenant-resolved by server.js DB middleware

    await pool.request().query(`
      DELETE FROM meal_cards
    `);

    res.json({
      success: true,
      message: "All meal cards deleted successfully",
    });

  } catch (err) {
    console.log("DELETE ALL ERROR:", err.message);

    res.status(500).json({
      success: false,
      error: err.message,
    });
  }
});
/* ================= DAILY MEAL CODES (Kitchen verification) =================
   3 single-use codes per student per day — breakfast/lunch/supper.
   Called by the student's meal card page; generates today's 3 codes
   the first time they're requested each day (idempotent afterwards —
   calling this again the same day just returns the same codes, it
   never regenerates ones already issued), then returns them along
   with whether each has been used yet.
================================================================= */
router.get("/my/:studentId/daily-codes", async (req, res) => {
  const studentId = Number(req.params.studentId);
  const SLOTS = ["breakfast", "lunch", "supper"];

  try {
    const pool = req.pool; // tenant-resolved by server.js DB middleware
    const today = new Date().toISOString().slice(0, 10);

    const cardRes = await pool.request().input("sid", sql.Int, studentId).query(`
      SELECT id, status FROM meal_cards WHERE student_id = @sid
    `);
    const card = cardRes.recordset[0];
    if (!card || card.status !== "active") {
      return res.status(400).json({ message: "No active meal card for this student" });
    }

    const existing = await pool.request()
      .input("sid", sql.Int, studentId)
      .input("today", sql.Date, today)
      .query(`
        SELECT slot, code, usedAt FROM meal_daily_codes
        WHERE student_id = @sid AND code_date = @today
      `);

    const bySlot = {};
    (existing.recordset || []).forEach((r) => { bySlot[r.slot] = r; });

    for (const slot of SLOTS) {
      if (bySlot[slot]) continue;

      let code = null;
      for (let attempt = 0; attempt < 8 && !code; attempt++) {
        const candidate = String(Math.floor(100000 + Math.random() * 900000));
        const clash = await pool.request()
          .input("code", sql.NVarChar, candidate)
          .input("today", sql.Date, today)
          .query(`SELECT id FROM meal_daily_codes WHERE code = @code AND code_date = @today`);
        if (clash.recordset.length === 0) code = candidate;
      }
      if (!code) continue; // extremely unlikely; that slot just won't have a code today

      await pool.request()
        .input("sid", sql.Int, studentId)
        .input("cardId", sql.Int, card.id)
        .input("slot", sql.NVarChar, slot)
        .input("code", sql.NVarChar, code)
        .input("today", sql.Date, today)
        .query(`
          INSERT INTO meal_daily_codes (student_id, meal_card_id, slot, code, code_date)
          VALUES (@sid, @cardId, @slot, @code, @today)
        `);

      bySlot[slot] = { slot, code, usedAt: null };
    }

    res.json({
      date: today,
      codes: SLOTS.map((slot) => ({
        slot,
        code: bySlot[slot]?.code || null,
        used: !!bySlot[slot]?.usedAt,
      })),
    });
  } catch (err) {
    console.log("DAILY CODES ERROR:", err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;