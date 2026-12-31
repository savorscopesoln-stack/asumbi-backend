const express = require("express");
const router = express.Router();
const { sql, poolPromise } = require("../config/db");
const { requirePage } = require("../middleware/authMiddleware");

/* Page-gated ("Gate"): premade gate accounts and teachers holding the
   Gate role work this desk; the leave itself still comes from the
   leave-out workflow. */

const getActorDisplayName = async (pool, user) => {
  try {
    const table = (user?.source === "Teachers" || String(user?.role || "").toLowerCase() === "teacher") ? "Teachers" : "Users";
    const r = await pool.request().input("id", sql.Int, user.id).query(`SELECT name, username FROM ${table} WHERE id=@id`);
    const row = r.recordset[0];
    return row?.name || row?.username || user.username || `${table === "Teachers" ? "Teacher" : "User"} ${user.id}`;
  } catch {
    return user?.username || "Unknown";
  }
};

/* =========================================================
   POST /api/gate/verify   { code }
   First scan of a code records exit_time. Second scan of the SAME
   code records reentry_time and closes the cycle out. A code that's
   already fully closed (both timestamps set) is rejected — it isn't
   reusable, so re-entering it again is treated as invalid rather than
   silently no-op'd, since that'd hide a real gate-desk mistake.

   Gate codes are now generated the moment a leave is SUBMITTED (not
   just on approval — see leaveOutRoutes.js), so a leave found by code
   here might still be pending, or even rejected. This route must
   confirm the leave is actually approved before recording anything;
   otherwise a student could exit before anyone signed off on their
   request just because they already have a code in hand.
========================================================= */
router.post("/verify", requirePage("Gate"), async (req, res) => {
  try {
    const pool = req.pool; // tenant-resolved by server.js DB middleware
    const code = String(req.body.code || "").trim();
    if (!code) return res.status(400).json({ message: "Code is required" });

    const result = await pool.request().input("code", sql.NVarChar, code).query(`
      SELECT lo.id, lo.student_id, lo.leave_type, lo.status, lo.reason, lo.duration,
             lo.exit_time, lo.reentry_time,
             lo.pickup_code_hash, lo.pickup_code_sent_at, lo.pickup_code_tries, lo.origin, lo.return_not_before,
             s.name AS student_name, s.admissionNo, s.studentClass,
             s.gender, s.phone, s.email, s.yearOfStudy, s.status AS studentStatus
      FROM leave_outs lo
      LEFT JOIN Students s ON s.id = lo.student_id
      WHERE lo.gate_code = @code
    `);

    if (!result.recordset.length) {
      return res.status(404).json({ message: "Invalid gate code" });
    }

    const leave = result.recordset[0];

    if (leave.reentry_time) {
      return res.status(409).json({
        message: `This code was already fully used — ${leave.student_name} already exited and returned.`,
      });
    }

    // update 88: a student who is OUT can always be scanned back in, even if the leave was expired or
    // revoked while they were away (before this they were turned away at the gate and stayed "out").
    // Going OUT still needs an approved leave.
    const isOut = !!leave.exit_time;
    if (!isOut && !["approved", "admin_granted"].includes(leave.status)) {
      const pending = String(leave.status || "").startsWith("pending");
      return res.status(400).json({
        message: pending
          ? `This leave has not been approved yet (currently ${leave.status}). The code isn't valid at the gate until it's approved.`
          : `This leave is ${leave.status}, so the code can't be used to go out.`,
      });
    }

    // update 90: safe pick-up check. When the school turned it on (Welfare settings), a student going OUT on
    // long-stay / emergency (or any) leave needs the parent's SMS code or the collector's ID details first.
    let pickup = null;
    if (!isOut) {
      const P = require("../services/gate/pickup");
      const { pickup_mode } = await require("../services/welfare/settings").getSettings(pool);
      if (P.needsPickup(pickup_mode, leave.leave_type)) {
        const chk = P.checkPickup(leave, req.body.pickup);
        if (!chk.ok) {
          if (chk.wrongCode) await P.countWrongTry(pool, leave.id);
          return res.status(chk.status).json({ message: chk.message, ...(await P.pickupInfo(pool, leave)) });
        }
        pickup = chk.fields;
      }
    }

    const actorName = await getActorDisplayName(pool, req.user);

    // Captured explicitly (instead of relying on GETDATE()) so the exact
    // same timestamp we just wrote to the DB is also what we hand back to
    // the frontend for the printable pass — no round trip / clock drift
    // between "what we saved" and "what we show".
    const now = new Date();

    if (!leave.exit_time) {
      const upd = await pool.request()
        .input("id", sql.Int, leave.id)
        .input("name", sql.NVarChar, actorName)
        .input("exitTime", sql.DateTime, now)
        .input("pm", sql.NVarChar(10), pickup ? pickup.method : null)
        .input("cn", sql.NVarChar(150), pickup ? pickup.name : null)
        .input("ci", sql.NVarChar(40), pickup ? pickup.id_no : null)
        .input("cr", sql.NVarChar(60), pickup ? pickup.relation : null)
        .input("cp", sql.NVarChar(30), pickup ? pickup.phone : null)
        .query(`
          UPDATE leave_outs
          SET exit_time = @exitTime, exit_verified_by_name = @name, gate_status = 'out',
              pickup_method = @pm, collected_by_name = @cn, collected_by_id_no = @ci, collected_by_relation = @cr, collected_by_phone = @cp
          WHERE id = @id AND exit_time IS NULL
        `);
      // Round 8: two desks scanning the same code at once — only the first scan records the exit.
      if (Array.isArray(upd.rowsAffected) && upd.rowsAffected[0] === 0) {
        return res.status(409).json({ message: `Exit for ${leave.student_name} was just recorded by another scan. Scan again to record re-entry.` });
      }

      // update 91: duration 0 = no return deadline (expulsion, hospital until discharged): no expected return on the pass
      const expectedReturn = Number(leave.duration) > 0 ? new Date(now.getTime() + leave.duration * 60000) : null;

      return res.json({
        action: "exit",
        message: `Exit recorded for ${leave.student_name}.`,
        student_name: leave.student_name,
        admissionNo: leave.admissionNo,
        studentClass: leave.studentClass,
        leave_type: leave.leave_type,
        leave: {
          id: leave.id,
          gate_code: code,
          reason: leave.reason,
          leave_type: leave.leave_type,
          duration: leave.duration,
          student_name: leave.student_name,
          admissionNo: leave.admissionNo,
          studentClass: leave.studentClass,
          gender: leave.gender,
          phone: leave.phone,
          email: leave.email,
          yearOfStudy: leave.yearOfStudy,
          studentStatus: leave.studentStatus,
          exit_time: now.toISOString(),
          expected_return: expectedReturn ? expectedReturn.toISOString() : null,
          return_not_before: leave.return_not_before ? new Date(leave.return_not_before).toISOString().slice(0, 10) : null,
          verified_by: actorName,
          // update 90: who collected the student (pick-up check), printed on the exit pass
          pickup: pickup ? { method: pickup.method, name: pickup.name, id_no: pickup.id_no, relation: pickup.relation, phone: pickup.phone } : null,
        },
      });
    }

    // update 91: a student sent home on suspension (or expelled) who comes back before the return date —
    // the gate is warned and must confirm (the principal agreed) before re-entry is recorded.
    const early = require("../services/care/gateCheck").earlyReturn(leave);
    if (early && !(req.body.confirm_early === true || req.body.confirm_early === "true")) {
      return res.status(409).json({ code: "EARLY_RETURN", message: early.message, student_name: leave.student_name, return_on: early.return_on, origin: leave.origin });
    }

    const upd2 = await pool.request()
      .input("id", sql.Int, leave.id)
      .input("name", sql.NVarChar, actorName)
      .input("reentryTime", sql.DateTime, now)
      .query(`
        UPDATE leave_outs
        SET reentry_time = @reentryTime, reentry_verified_by_name = @name, gate_status = 'returned',
            -- update 88: the leave is finished, so it no longer shows as an active permit (a revoked one stays revoked)
            status = CASE WHEN status IN ('approved','admin_granted','expired') THEN 'returned' ELSE status END
        WHERE id = @id AND reentry_time IS NULL
      `);
    if (Array.isArray(upd2.rowsAffected) && upd2.rowsAffected[0] === 0) {
      return res.status(409).json({ message: `Re-entry for ${leave.student_name} was just recorded by another scan.` });
    }

    const expectedReturn = leave.exit_time
      ? new Date(new Date(leave.exit_time).getTime() + (leave.duration || 0) * 60000)
      : null;

    // update 88: the parent was told the student was overdue, so tell them the student is back (SMS, best effort, not awaited).
    require("../services/leaveOut/overstay").tellParentReturned(pool, leave.id, { tenant: req.tenant || "default" }).catch(() => {});

    return res.json({
      action: "reentry",
      message: `Re-entry recorded for ${leave.student_name}.`,
      student_name: leave.student_name,
      admissionNo: leave.admissionNo,
      studentClass: leave.studentClass,
      leave_type: leave.leave_type,
      leave: {
        id: leave.id,
        gate_code: code,
        reason: leave.reason,
        leave_type: leave.leave_type,
        duration: leave.duration,
        student_name: leave.student_name,
        admissionNo: leave.admissionNo,
        studentClass: leave.studentClass,
        gender: leave.gender,
        phone: leave.phone,
        email: leave.email,
        yearOfStudy: leave.yearOfStudy,
        studentStatus: leave.studentStatus,
        exit_time: leave.exit_time,
        reentry_time: now.toISOString(),
        expected_return: expectedReturn ? expectedReturn.toISOString() : null,
        returned_late: expectedReturn ? now > expectedReturn : false,
        verified_by: actorName,
      },
    });
  } catch (err) {
    console.error("GATE VERIFY ERROR:", err);
    res.status(500).json({ message: "Verification failed" });
  }
});

/* =========================================================
   GET /api/gate/report?date=YYYY-MM-DD
   Every leave with a gate code whose exit or reentry fell on the
   given date (defaults to today) — this is both the live "today" list
   and the printable end-of-day report for any past day; the frontend
   just points the date picker at whichever day it wants.
========================================================= */
router.get("/report", requirePage("Gate"), async (req, res) => {
  try {
    const pool = req.pool; // tenant-resolved by server.js DB middleware
    const date = req.query.date || new Date().toISOString().slice(0, 10);

    const result = await pool.request().input("date", sql.Date, date).query(`
      SELECT lo.id, lo.leave_type, lo.reason, lo.duration, lo.gate_code, lo.gate_status,
             lo.exit_time, lo.exit_verified_by_name,
             lo.pickup_method, lo.collected_by_name, lo.collected_by_id_no, lo.collected_by_relation,
             lo.reentry_time, lo.reentry_verified_by_name,
             s.name AS student_name, s.admissionNo, s.studentClass,
             s.gender, s.phone, s.email, s.yearOfStudy, s.status AS studentStatus
      FROM leave_outs lo
      LEFT JOIN Students s ON s.id = lo.student_id
      WHERE lo.gate_code IS NOT NULL
        AND (
          CAST(lo.exit_time AS DATE) = @date
          OR CAST(lo.reentry_time AS DATE) = @date
        )
      ORDER BY lo.exit_time ASC
    `);

    res.json({ date, rows: result.recordset || [] });
  } catch (err) {
    console.error("GATE REPORT ERROR:", err);
    res.status(500).json({ date: req.query.date, rows: [] });
  }
});

/* =========================================================
   update 90: SAFE PICK-UP — POST /api/gate/pickup-code { code }
   Sends a 6-digit pick-up code by SMS to the parent phones recorded at admission.
========================================================= */
router.post("/pickup-code", requirePage("Gate"), async (req, res) => {
  try {
    const out = await require("../services/gate/pickup").sendPickupCode(req.pool, { gateCode: req.body && req.body.code, tenant: req.tenant || "default" });
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error("GATE PICKUP CODE ERROR:", err.message);
    res.status(500).json({ message: "The pick-up code could not be sent" });
  }
});

/* =========================================================
   update 90: VISITOR LOG
   GET  /api/gate/visitors?date=YYYY-MM-DD   that day's visitors + everyone still on site
   POST /api/gate/visitors                    sign a visitor in
   PUT  /api/gate/visitors/:id/out            sign them out
========================================================= */
// update 95: the visitor book is its own licensed module ("visitors"); the Gate page keeps it only while it is licensed
router.use("/visitors", (req, res, next) => require("../middleware/moduleGate").moduleGate("visitors")(req, res, next));

router.get("/visitors", requirePage("Gate"), async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.json(await require("../services/gate/visitors").listVisitors(req.pool, { date: req.query.date }));
  } catch (err) {
    console.error("GATE VISITORS ERROR:", err.message);
    res.status(500).json({ message: "Could not load the visitors", rows: [] });
  }
});

router.post("/visitors", requirePage("Gate"), async (req, res) => {
  try {
    const out = await require("../services/gate/visitors").signIn(req.pool, req.body, await getActorDisplayName(req.pool, req.user));
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error("GATE VISITOR IN ERROR:", err.message);
    res.status(500).json({ message: "The visitor could not be signed in" });
  }
});

router.put("/visitors/:id/out", requirePage("Gate"), async (req, res) => {
  try {
    const out = await require("../services/gate/visitors").signOut(req.pool, req.params.id, await getActorDisplayName(req.pool, req.user));
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error("GATE VISITOR OUT ERROR:", err.message);
    res.status(500).json({ message: "The visitor could not be signed out" });
  }
});

module.exports = router;