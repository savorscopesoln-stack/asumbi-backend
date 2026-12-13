const express = require("express");
const router = express.Router();
const { sql, poolPromise } = require("../config/db");
const { authorize } = require("../middleware/authMiddleware");

// Same staff group that already manages the leave-out workflow this
// gate code comes from — Gate is just the physical checkpoint side of
// that same feature, so it shares its access list.
const GATE_STAFF_ROLES = ["admin", "sub_admin", "sub_admin_2"];

const getActorDisplayName = async (pool, user) => {
  try {
    const r = await pool.request().input("id", sql.Int, user.id).query(`SELECT name, username FROM Users WHERE id=@id`);
    const row = r.recordset[0];
    return row?.name || row?.username || user.username || `User ${user.id}`;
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
router.post("/verify", authorize(...GATE_STAFF_ROLES), async (req, res) => {
  try {
    const pool = req.pool; // tenant-resolved by server.js DB middleware
    const code = String(req.body.code || "").trim();
    if (!code) return res.status(400).json({ message: "Code is required" });

    const result = await pool.request().input("code", sql.NVarChar, code).query(`
      SELECT lo.id, lo.student_id, lo.leave_type, lo.status, lo.reason, lo.duration,
             lo.exit_time, lo.reentry_time,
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
        .query(`
          UPDATE leave_outs
          SET exit_time = @exitTime, exit_verified_by_name = @name, gate_status = 'out'
          WHERE id = @id AND exit_time IS NULL
        `);
      // Round 8: two desks scanning the same code at once — only the first scan records the exit.
      if (Array.isArray(upd.rowsAffected) && upd.rowsAffected[0] === 0) {
        return res.status(409).json({ message: `Exit for ${leave.student_name} was just recorded by another scan. Scan again to record re-entry.` });
      }

      const expectedReturn = new Date(now.getTime() + (leave.duration || 0) * 60000);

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
          expected_return: expectedReturn.toISOString(),
          verified_by: actorName,
        },
      });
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
router.get("/report", authorize(...GATE_STAFF_ROLES), async (req, res) => {
  try {
    const pool = req.pool; // tenant-resolved by server.js DB middleware
    const date = req.query.date || new Date().toISOString().slice(0, 10);

    const result = await pool.request().input("date", sql.Date, date).query(`
      SELECT lo.id, lo.leave_type, lo.reason, lo.duration, lo.gate_code, lo.gate_status,
             lo.exit_time, lo.exit_verified_by_name,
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

module.exports = router;