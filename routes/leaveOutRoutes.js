const express = require("express");
const router = express.Router();
const { authorize, studentStrict } = require("../middleware/authMiddleware");
const { notifyUsers } = require("../utils/notify");

const VALID_LEAVE_TYPES = ["short_stay", "long", "emergency"];

// Sensible default durations (minutes) per leave type, used whenever
// the caller doesn't supply an explicit duration.
const DEFAULT_DURATION_BY_TYPE = {
  short_stay: 120,   // 2 hours
  long: 2880,        // 2 days
  emergency: 60,     // 1 hour — fast turnaround
};

const LEAVE_TYPE_LABEL = {
  short_stay: "Short Stay",
  long: "Long-Stay Leave",
  emergency: "Emergency Leave",
};

// Roles allowed to open the Leave-out admin dashboard at all.
const LEAVE_STAFF_ROLES = ["admin", "sub_admin", "sub_admin_2"];

// The specific (status, leave_type) combinations where Sub-Admin 1
// ("sub_admin") is the one expected to act next — this is exactly
// where the code-gate applies. Once a leave has moved past this
// stage, there's nothing left to gate: the review already happened.
const isSubAdmin1GateStage = (row) =>
  (row.leave_type !== "long") &&
  ((row.status === "pending" && row.leave_type === "short_stay") ||
   (row.status === "pending_final" && row.leave_type === "emergency"));

// The in-app route the notification's "click through" should land on.
// Every role has its own leave page, so pick the right one per source.
const LEAVE_LINK_BY_SOURCE = {
  Students: "/student/leave",
  Users: "/leave-out",
};

module.exports = (poolPromise, sql, deps = {}) => {

  /* ================= NAME RESOLUTION HELPER =================
     Every notification / history entry must show the *actual*
     authenticated account name, never a role label and never a
     hard-coded string. Resolved fresh from the DB using the actor's
     id + source (never trusted purely off the JWT), per instruction
     to "use that ID to retrieve the actual account/display name."
  */
  const getActorDisplayName = async (pool, user) => {
    try {
      if (!user || !user.id) return "Unknown";
      const source = user.source || (user.role === "student" ? "Students" : user.role === "teacher" ? "Teachers" : "Users");

      if (source === "Students") {
        const r = await pool.request().input("id", sql.Int, user.id).query(`SELECT name FROM Students WHERE id=@id`);
        return r.recordset[0]?.name || user.username || `Student ${user.id}`;
      }

      if (source === "Teachers") {
        const r = await pool.request().input("id", sql.Int, user.id).query(`SELECT name FROM Teachers WHERE id=@id`);
        return r.recordset[0]?.name || user.username || `Teacher ${user.id}`;
      }

      // Users table: admin / sub_admin / sub_admin_2
      const r = await pool.request().input("id", sql.Int, user.id).query(`SELECT name, username FROM Users WHERE id=@id`);
      const row = r.recordset[0];
      if (!row) return user.username || `User ${user.id}`;
      return row.name || row.username || user.username || `User ${user.id}`;
    } catch (err) {
      console.log("GET ACTOR NAME ERROR:", err.message);
      return user?.username || "Unknown";
    }
  };

  /* Every Users-table account (admin/sub_admin/sub_admin_2) currently
     holding a given role, for fanning a notification out to "everyone
     who can act on this next". */
  const getUsersByRole = async (pool, role) => {
    try {
      const r = await pool.request()
        .input("role", sql.NVarChar, role)
        .query(`SELECT id, COALESCE(NULLIF(name, ''), username) AS name FROM Users WHERE LOWER(role) = LOWER(@role) AND ISNULL(isMaster, 0) = 0`);
      return (r.recordset || []).map((u) => ({ id: u.id, source: "Users" }));
    } catch (err) {
      console.log("GET USERS BY ROLE ERROR:", err.message);
      return [];
    }
  };

  const getStudentName = async (pool, studentId) => {
    try {
      const r = await pool.request().input("id", sql.Int, studentId).query(`SELECT name FROM Students WHERE id=@id`);
      return r.recordset[0]?.name || `Student ${studentId}`;
    } catch {
      return `Student ${studentId}`;
    }
  };

  /* ================= AUTO-APPROVE LIST HELPER =================
     Is this student on the health desk's emergency list — the only
     students whose accounts even show the Emergency leave option, and
     whose emergency requests are auto-approved on submission?
     Checked at Emergency Leave submission time only — see POST /. */
  const isAutoApproveStudent = async (pool, studentId) => {
    try {
      const r = await pool.request().input("id", sql.Int, studentId)
        .query(`SELECT id FROM leave_auto_approve WHERE student_id = @id`);
      return r.recordset.length > 0;
    } catch (err) {
      console.log("AUTO-APPROVE CHECK ERROR:", err.message);
      return false;
    }
  };

  /* ================= CODE GENERATION =================
     Generated the moment a leave is SUBMITTED (not on approval) —
     this one code now serves three purposes end-to-end:
       1. The student shares it with Sub-Admin 1 in person; Sub-Admin 1
          must enter it correctly before they can see the request's
          reason or act on it (see isSubAdmin1GateStage / the
          /verify-code route / the GET / redaction below).
       2. It's the same code shown on the approved permit.
       3. It's the code the Gate page verifies for exit/reentry —
          gate.js's /verify route reads this exact gate_code column
          unchanged, so nothing there needed to change; it now just
          additionally requires the leave to be approved first (see
          the note in DEBUG_REPORT / gate.js).
     6 digits, retried on the rare collision against any other
     currently-unresolved code (a leave whose reentry_time is still
     null), since only unresolved codes are ever looked up at the gate.
  */
  const generateGateCode = async (pool, leaveId) => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const code = String(Math.floor(100000 + Math.random() * 900000));
      const clash = await pool.request().input("code", sql.NVarChar, code).query(`
        SELECT id FROM leave_outs WHERE gate_code = @code AND reentry_time IS NULL
      `);
      if (clash.recordset.length === 0) {
        await pool.request()
          .input("id", sql.Int, leaveId)
          .input("code", sql.NVarChar, code)
          .query(`UPDATE leave_outs SET gate_code = @code, gate_status = 'not_out' WHERE id = @id`);
        return code;
      }
    }
    return null;
  };

  // Fallback for any leave that somehow doesn't have a code yet (rows
  // created before this feature existed) — approve/force-grant call
  // this instead of unconditionally generating a fresh one, since the
  // code normally already exists from submission time.
  const ensureGateCode = async (pool, leaveId, existingCode) => {
    if (existingCode) return existingCode;
    return generateGateCode(pool, leaveId);
  };

  /* ================= CREATE LEAVE =================
     Student-only. The workflow's starting stage depends entirely on
     leave_type — this is the one place that decides it, so it can
     never be skipped or forged from the client:
       short_stay -> pending            (unchanged single-stage flow)
       emergency  -> pending_subadmin2  (Sub-Admin 2 first)
       long       -> pending_admin      (Admin only, bypasses sub-admins)
  */
  router.post("/", studentStrict, async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware

      const { reason, request_date, duration, leave_type } = req.body;
      // The requester is always the authenticated student — never
      // trust a student_id supplied in the body.
      const student_id = req.user.id;

      if (!reason) {
        return res.status(400).json({ message: "reason is required" });
      }

      const type = VALID_LEAVE_TYPES.includes(leave_type) ? leave_type : "short_stay";
      const finalDuration = duration || DEFAULT_DURATION_BY_TYPE[type];

      // Emergency leave is the special option shown ONLY in the accounts
      // of students on the health desk's emergency list (accounts with
      // health-records / sick-bay access keep that list — see the
      // AUTO-APPROVE LIST section below). A listed student's emergency
      // request bypasses the review workflow entirely: created already
      // fully 'approved', gate code active immediately, no manual step
      // for anyone. Every other student gets the normal leave types
      // (short stay / long) — an emergency submission from them is
      // refused here on the server, not just hidden in the UI.
      const onEmergencyList = type === "emergency" && await isAutoApproveStudent(pool, student_id);
      if (type === "emergency" && !onEmergencyList) {
        return res.status(403).json({ message: "Emergency leave is not available on your account. Please choose Short stay or Long leave instead." });
      }
      const autoApproved = onEmergencyList;

      // Update 90: with "Parents approve long-stay leave first" on (Parents ▸ Settings) and a guardian phone on
      // the admission record, a long-stay request first waits for the parent in the parent portal.
      let parentGate = { wait: false, phones: [] };
      if (type === "long") {
        try { parentGate = await (deps.parentGate || require("../services/parents/portal").parentGateForNewLeave)(pool, student_id, req.tenant || "default"); }
        catch { parentGate = { wait: false, phones: [] }; }
      }

      const initialStatus =
        autoApproved ? "approved" :
        type === "emergency" ? "pending_subadmin2" :
        type === "long" ? (parentGate.wait ? "pending_parent" : "pending_admin") :
        "pending";

      const studentName = await getActorDisplayName(pool, req.user);

      const inserted = await pool.request()
        .input("student_id", sql.Int, student_id)
        .input("reason", sql.NVarChar, reason)
        .input("request_date", sql.Date, request_date)
        .input("duration", sql.Int, finalDuration)
        .input("leave_type", sql.NVarChar, type)
        .input("status", sql.NVarChar, initialStatus)
        .input("submitted_by_name", sql.NVarChar, studentName)
        .query(`
          INSERT INTO leave_outs
          (student_id, reason, request_date, duration, status, leave_type, submitted_by_name)
          OUTPUT INSERTED.id
          VALUES
          (@student_id, @reason, @request_date, @duration, @status, @leave_type, @submitted_by_name)
        `);

      const newId = inserted.recordset[0]?.id;

      // Generate the code right away — this is what the student will
      // hand to Sub-Admin 1 in person, and later use at the gate.
      const code = await generateGateCode(pool, newId);

      if (autoApproved) {
        await pool.request()
          .input("id", sql.Int, newId)
          .input("approvedAt", sql.DateTime, new Date())
          .query(`
            UPDATE leave_outs
            SET subadmin2_auto_approved = 1,
                subadmin2_approver_name = 'Auto-Approved (Pre-Approved List)',
                subadmin2_approved_at = GETDATE(),
                final_approver_name = 'Auto-Approved (Pre-Approved List)',
                final_approved_at = GETDATE(),
                approved_at = @approvedAt
            WHERE id = @id
          `);
      }

      // Notify whoever owns the next approval stage. Short-stay keeps
      // its existing (no-notification-on-submit) behavior — Sub-Admin 1
      // finds it in their list and unlocks it with the code directly.
      if (type === "emergency" && autoApproved) {
        // Fully auto-approved — nothing for staff to act on, so only
        // the student is notified, same as a normal approval.
        await notifyUsers(pool, [{ id: student_id, source: "Students" }], {
          title: "Emergency Leave Approved",
          message: `Your Emergency Leave was automatically approved (pre-approved list).${code ? ` Your code ${code} is now valid at the gate.` : ""}`,
          type: "leave",
          createdBy: student_id,
          createdBySource: "Students",
          link: LEAVE_LINK_BY_SOURCE.Students,
        });
      } else if (type === "emergency") {
        const recipients = await getUsersByRole(pool, "sub_admin_2");
        await notifyUsers(pool, recipients, {
          title: "New Emergency Leave Request",
          message: `New Emergency Leave request from ${studentName} requires your approval.`,
          type: "leave_emergency_new",
          createdBy: student_id,
          createdBySource: "Students",
          link: LEAVE_LINK_BY_SOURCE.Users,
        });
      } else if (type === "long" && initialStatus === "pending_parent") {
        // The parent decides first; the admins are told when the parent approves (services/parents/portal.js).
        const tellParents = deps.tellParents || require("../services/parents/portal").tellParentsOfNewLeave;
        Promise.resolve(tellParents(pool, { tenant: req.tenant || "default", studentName, duration: finalDuration, reason, phones: parentGate.phones }))
          .catch((e) => console.log("[parents] long-stay SMS failed:", e.message));
      } else if (type === "long") {
        const recipients = await getUsersByRole(pool, "admin");
        await notifyUsers(pool, recipients, {
          title: "New Long-Stay Leave Request",
          message: `New Long-Stay Leave request from ${studentName} requires your approval.`,
          type: "leave_long_new",
          createdBy: student_id,
          createdBySource: "Students",
          link: LEAVE_LINK_BY_SOURCE.Users,
        });
      }

      res.json({ message: "Leave request submitted", id: newId, status: initialStatus, code });

    } catch (err) {
      console.log(err);
      res.status(500).json({ message: "Failed to submit leave" });
    }
  });

  /* ================= AUTO-APPROVE LIST (health desk) =================
     The emergency leave list is kept by accounts that can access the
     HEALTH RECORDS — the Sick bay page (canSickBay: the principal, or an
     office account granted the "Sick bay" page). It is managed from the
     Sick Bay page's Health records tab. Students on this list are the
     only ones whose accounts show the Emergency leave option, and their
     emergency requests are auto-approved on submission (see
     isAutoApproveStudent in POST / above). Resolved against Students
     here so the frontend gets a ready-to-render name/admissionNo. */
  const { canSickBay } = require("../services/care/access");
  const healthDesk = (req, res, next) =>
    canSickBay(req.user)
      ? next()
      : res.status(403).json({ message: "Only accounts with health-records (sick bay) access can manage the emergency leave list." });

  router.get("/auto-approve-list", healthDesk, async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware
      const result = await pool.request().query(`
        SELECT l.student_id, l.added_by_name, l.added_at,
               s.name AS student_name, s.admissionNo, s.studentClass
        FROM leave_auto_approve l
        LEFT JOIN Students s ON s.id = l.student_id
        ORDER BY l.added_at DESC
      `);
      res.json(result.recordset || []);
    } catch (err) {
      console.log("AUTO-APPROVE LIST ERROR:", err.message);
      res.status(500).json([]);
    }
  });

  router.post("/auto-approve-list", healthDesk, async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware
      const studentId = Number(req.body.student_id);
      if (!studentId) {
        return res.status(400).json({ message: "student_id is required" });
      }

      const already = await pool.request().input("id", sql.Int, studentId)
        .query(`SELECT id FROM leave_auto_approve WHERE student_id = @id`);
      if (already.recordset.length) {
        return res.status(409).json({ message: "This student is already on the auto-approve list." });
      }

      const actorName = await getActorDisplayName(pool, req.user);

      await pool.request()
        .input("studentId", sql.Int, studentId)
        .input("addedById", sql.Int, req.user.id)
        .input("addedByName", sql.NVarChar, actorName)
        .query(`
          INSERT INTO leave_auto_approve (student_id, added_by_id, added_by_name)
          VALUES (@studentId, @addedById, @addedByName)
        `);

      res.json({ message: "Added to auto-approve list" });
    } catch (err) {
      console.log("AUTO-APPROVE ADD ERROR:", err.message);
      res.status(500).json({ message: "Failed to add to auto-approve list" });
    }
  });

  router.delete("/auto-approve-list/:studentId", healthDesk, async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware
      await pool.request()
        .input("id", sql.Int, req.params.studentId)
        .query(`DELETE FROM leave_auto_approve WHERE student_id = @id`);
      res.json({ message: "Removed from auto-approve list" });
    } catch (err) {
      console.log("AUTO-APPROVE REMOVE ERROR:", err.message);
      res.status(500).json({ message: "Failed to remove from auto-approve list" });
    }
  });

  /* ================= EMERGENCY ELIGIBILITY (student) =================
     Tells the signed-in student's own account whether to show the
     special Emergency leave (auto-approved) option at all. Only
     students on the health desk's list get `true`; everyone else keeps
     the normal leave types. */
  router.get("/emergency-eligibility", studentStrict, async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware
      const ok = await isAutoApproveStudent(pool, req.user.id);
      res.setHeader("Cache-Control", "no-store");
      res.json({ emergencyAutoApprove: ok });
    } catch (err) {
      console.log("EMERGENCY ELIGIBILITY ERROR:", err.message);
      res.json({ emergencyAutoApprove: false });
    }
  });

  /* ================= STUDENT LEAVES ================= */
  router.get("/student", async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware

      // A student may only ever read their own leave history — the
      // query param is honored only for staff roles.
      const studentId = req.user.role === "student" ? req.user.id : req.query.studentId;

      if (!studentId) {
        return res.status(400).json({ message: "studentId is required" });
      }

      const result = await pool.request()
        .input("studentId", sql.Int, studentId)
        .query(`
          SELECT *
          FROM leave_outs
          WHERE student_id = @studentId
          ORDER BY id DESC
        `);

      res.json(result.recordset || []);

    } catch (err) {
      console.log(err);
      res.status(500).json([]);
    }
  });

  /* ================= PERMIT PDF (update 19) =================
     The learner's own approved permit, or any permit for leave staff. Drawn by the server from the
     record and registered (LO-), so the QR code / verification code can be checked online. */
  const PERMIT_STAFF = new Set([...LEAVE_STAFF_ROLES, "module_admin"]);
  router.get("/:id/permit.pdf", async (req, res) => {
    try {
      const id = Number.parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "Invalid permit" });
      const role = String(req.user?.role || "").toLowerCase();
      const isStudent = role === "student";
      if (!isStudent && !PERMIT_STAFF.has(role)) return res.status(403).json({ message: "Not allowed" });
      const r = await req.pool.request().input("id", sql.Int, id).query(`
        SELECT lo.*, s.name AS student_name, s.admissionNo, s.studentClass
        FROM leave_outs lo LEFT JOIN Students s ON s.id = lo.student_id
        WHERE lo.id = @id`);
      const leave = r.recordset && r.recordset[0];
      // a learner asking for someone else's permit gets the same answer as a missing one
      if (!leave || (isStudent && Number(leave.student_id) !== Number(req.user.id))) return res.status(404).json({ message: "Permit not found" });
      const { buildLeavePermitPdf, permitFacts, VALID } = require("../services/leaveOut/permitPdf");
      if (String(leave.status || "") === "returned") return res.status(409).json({ message: "This leave is finished (the student has returned), so the permit is no longer valid." });
      if (!VALID.has(String(leave.status || ""))) return res.status(409).json({ message: "This leave is not approved, so there is no permit to print." });
      const facts = permitFacts(leave);
      const reg = require("../utils/docKit/registry");
      const security = await reg.issueForRequest(req, {
        type: "leave-out", ref: `leave:${leave.id}`, holderName: leave.student_name || null,
        title: `Leave-out permit LP-${leave.id}`,
        lines: [["Leave type", facts.type], ["Leaves from", facts.from], ["Must return by", facts.until], ["Class", leave.studentClass || null]],
        content: { id: leave.id, student: leave.student_id, type: leave.leave_type, from: facts.from, until: facts.until, status: leave.status },
      });
      const { getInstitutionHeader } = require("../utils/reportExport");
      const institution = await getInstitutionHeader(req.pool);
      const pdf = await buildLeavePermitPdf({ leave, institution, security: security ? { ...security, protect: reg.protectFor(req) } : null });
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="Leave-permit-LP-${leave.id}.pdf"`);
      res.setHeader("Cache-Control", "private, no-store");
      reg.setDocHeaders(res, security);
      res.send(pdf);
    } catch (err) {
      console.error("LEAVE PERMIT PDF ERROR:", err);
      res.status(500).json({ message: "Could not create the permit" });
    }
  });

  /* ================= ADMIN GET ALL =================
     admin sees every leave, fully. sub_admin never sees Long-Stay
     Leave. sub_admin_2 is scoped even tighter — Emergency-only.

     Sub-Admin 1 ("sub_admin") additionally gets its "reason" field
     (and student_id, so the row can't be reasoned-out) blanked out —
     replaced with `locked: true` — for any request still sitting at
     the stage where sub_admin is expected to act, until they've
     entered that leave's code via /:id/verify-code. Everything else
     (student name isn't sent here at all — the frontend resolves it
     from its own /students list — status, leave type) stays visible
     so the row is still findable in the list; only the sensitive
     "why" and the ability to approve/reject are gated.
  */
  router.get("/", authorize(...LEAVE_STAFF_ROLES), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware

      const role = req.user.role;
      let where = "";
      if (role === "sub_admin_2") where = "WHERE leave_type = 'emergency'";
      else if (role === "sub_admin") where = "WHERE leave_type <> 'long'";

      const result = await pool.request().query(`
        SELECT *
        FROM leave_outs
        ${where}
        ORDER BY id DESC
      `);

      let rows = result.recordset || [];

      if (role === "sub_admin") {
        rows = rows.map((row) => {
          if (isSubAdmin1GateStage(row) && !row.code_verified) {
            return { ...row, reason: null, locked: true };
          }
          return { ...row, locked: false };
        });
      }

      res.json(rows);

    } catch (err) {
      console.log(err);
      res.status(500).json([]);
    }
  });

  /* ================= VERIFY CODE (Sub-Admin 1 unlock) =================
     Sub-Admin 1 enters the code the student handed them. Correct code
     permanently unlocks this one request for every sub_admin from
     then on (no need to re-enter it) — the check is per-leave, not
     per-session, matching "can only see a leave after they have typed
     in the approval code". Admin can also call this (harmless no-op
     for them since GET / never redacts anything for admin anyway).
  */
  router.put("/:id/verify-code", authorize("sub_admin", "admin"), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware
      const code = String(req.body.code || "").trim();
      if (!code) return res.status(400).json({ message: "Code is required" });

      const existing = await pool.request().input("id", sql.Int, req.params.id)
        .query(`SELECT * FROM leave_outs WHERE id=@id`);

      if (!existing.recordset.length) {
        return res.status(404).json({ message: "Leave not found" });
      }

      const row = existing.recordset[0];

      if (!row.gate_code) {
        return res.status(400).json({ message: "No code has been generated for this request." });
      }
      if (String(row.gate_code) !== code) {
        return res.status(400).json({ message: "Incorrect code." });
      }

      const actorName = await getActorDisplayName(pool, req.user);

      await pool.request()
        .input("id", sql.Int, req.params.id)
        .input("name", sql.NVarChar, actorName)
        .query(`
          UPDATE leave_outs
          SET code_verified = 1, code_verified_by_name = @name, code_verified_at = GETDATE()
          WHERE id = @id
        `);

      res.json({ message: "Code verified", leave: { ...row, reason: row.reason, locked: false, code_verified: true } });

    } catch (err) {
      console.log(err);
      res.status(500).json({ message: "Verification failed" });
    }
  });

  /* ================= APPROVE =================
     Stage- and role-aware. Every transition is a single conditional
     UPDATE keyed on the exact status it must be leaving, so a
     duplicate/racing approval simply affects 0 rows instead of
     silently re-approving or skipping a stage.
  */
  router.put("/:id/approve", authorize(...LEAVE_STAFF_ROLES), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware
      const role = req.user.role;
      const { approvedAt, duration } = req.body;

      const existing = await pool.request()
        .input("id", sql.Int, req.params.id)
        .query(`SELECT student_id, leave_type, status, gate_code, code_verified FROM leave_outs WHERE id=@id`);

      if (!existing.recordset.length) {
        return res.status(404).json({ message: "Leave not found" });
      }

      const { student_id, leave_type, status, gate_code, code_verified } = existing.recordset[0];
      const actorName = await getActorDisplayName(pool, req.user);
      const finalDuration = duration || DEFAULT_DURATION_BY_TYPE[leave_type] || 120;

      // Sub-Admin 1 must have unlocked this specific request with its
      // code before they can approve it — mirrors the GET / redaction
      // so the API can't be called directly to skip the gate.
      if (role === "sub_admin" && isSubAdmin1GateStage({ leave_type, status }) && !code_verified) {
        return res.status(403).json({ message: "Enter this request's code before approving it." });
      }

      /* ---------- LONG-STAY: Admin only, single stage ---------- */
      if (leave_type === "long") {
        if (status !== "pending_admin") {
          return res.status(409).json({ message: `This request is already ${status}.` });
        }
        if (role !== "admin" && role !== "module_admin") {
          return res.status(403).json({ message: "Only Admin can approve Long-Stay Leave." });
        }

        const upd = await pool.request()
          .input("id", sql.Int, req.params.id)
          .input("approvedAt", sql.DateTime, approvedAt || new Date())
          .input("duration", sql.Int, finalDuration)
          .input("finalApproverId", sql.Int, req.user.id)
          .input("finalApproverSource", sql.NVarChar, "Users")
          .input("finalApproverName", sql.NVarChar, actorName)
          .query(`
            UPDATE leave_outs
            SET status='approved', approved_at=@approvedAt, duration=@duration,
                final_approver_id=@finalApproverId, final_approver_source=@finalApproverSource,
                final_approver_name=@finalApproverName, final_approved_at=GETDATE()
            WHERE id=@id AND status='pending_admin'
          `);

        if (upd.rowsAffected[0] === 0) {
          return res.status(409).json({ message: "This request was already processed." });
        }

        const code = await ensureGateCode(pool, req.params.id, gate_code);

        await notifyUsers(pool, [{ id: student_id, source: "Students" }], {
          title: "Long-Stay Leave Approved",
          message: `Your Long-Stay Leave has been approved by ${actorName}.${code ? ` Your code ${code} is now valid at the gate.` : ""}`,
          type: "leave",
          createdBy: req.user.id,
          createdBySource: "Users",
          link: LEAVE_LINK_BY_SOURCE.Students,
        });

        return res.json({ message: "Approved", gate_code: code });
      }

      /* ---------- EMERGENCY: Sub-Admin 2 (stage 1) then Sub-Admin 1 OR Admin (final) ---------- */
      if (leave_type === "emergency") {

        if (status === "pending_subadmin2") {
          if (!["sub_admin_2", "admin", "module_admin"].includes(role)) {
            return res.status(403).json({ message: "Only Sub-Admin 2 (or Admin) can process this stage of Emergency Leave." });
          }

          const upd = await pool.request()
            .input("id", sql.Int, req.params.id)
            .input("subId", sql.Int, req.user.id)
            .input("subSource", sql.NVarChar, "Users")
            .input("subName", sql.NVarChar, actorName)
            .query(`
              UPDATE leave_outs
              SET status='pending_final',
                  subadmin2_approver_id=@subId, subadmin2_approver_source=@subSource,
                  subadmin2_approver_name=@subName, subadmin2_approved_at=GETDATE()
              WHERE id=@id AND status='pending_subadmin2'
            `);

          if (upd.rowsAffected[0] === 0) {
            return res.status(409).json({ message: "This request was already processed." });
          }

          const studentName = await getStudentName(pool, student_id);
          const recipients = [
            ...(await getUsersByRole(pool, "sub_admin")),
            ...(await getUsersByRole(pool, "admin")),
          ];
          await notifyUsers(pool, recipients, {
            title: "Emergency Leave Awaiting Final Approval",
            message: `Emergency Leave for ${studentName} was approved by ${actorName} and is awaiting final approval.`,
            type: "leave_emergency_stage2",
            createdBy: req.user.id,
            createdBySource: "Users",
            link: LEAVE_LINK_BY_SOURCE.Users,
          });

          return res.json({ message: "Approved — awaiting final approval" });
        }

        if (status === "pending_final") {
          if (!["sub_admin", "admin", "module_admin"].includes(role)) {
            return res.status(403).json({ message: "Only Sub-Admin 1 (or Admin) can give final approval for Emergency Leave." });
          }

          const upd = await pool.request()
            .input("id", sql.Int, req.params.id)
            .input("approvedAt", sql.DateTime, approvedAt || new Date())
            .input("duration", sql.Int, finalDuration)
            .input("finalApproverId", sql.Int, req.user.id)
            .input("finalApproverSource", sql.NVarChar, "Users")
            .input("finalApproverName", sql.NVarChar, actorName)
            .query(`
              UPDATE leave_outs
              SET status='approved', approved_at=@approvedAt, duration=@duration,
                  final_approver_id=@finalApproverId, final_approver_source=@finalApproverSource,
                  final_approver_name=@finalApproverName, final_approved_at=GETDATE()
              WHERE id=@id AND status='pending_final'
            `);

          if (upd.rowsAffected[0] === 0) {
            return res.status(409).json({ message: "This request was already processed." });
          }

          const code = await ensureGateCode(pool, req.params.id, gate_code);

          await notifyUsers(pool, [{ id: student_id, source: "Students" }], {
            title: "Emergency Leave Approved",
            message: `Your Emergency Leave has been approved by ${actorName}.${code ? ` Your code ${code} is now valid at the gate.` : ""}`,
            type: "leave",
            createdBy: req.user.id,
            createdBySource: "Users",
            link: LEAVE_LINK_BY_SOURCE.Students,
          });

          return res.json({ message: "Approved", gate_code: code });
        }

        return res.status(409).json({ message: `This request is already ${status}.` });
      }

      /* ---------- SHORT STAY (and any legacy type): unchanged single stage ---------- */
      if (status !== "pending") {
        return res.status(409).json({ message: `This request is already ${status}.` });
      }

      const upd = await pool.request()
        .input("id", sql.Int, req.params.id)
        .input("approvedAt", sql.DateTime, approvedAt || new Date())
        .input("duration", sql.Int, finalDuration)
        .input("finalApproverId", sql.Int, req.user.id)
        .input("finalApproverSource", sql.NVarChar, "Users")
        .input("finalApproverName", sql.NVarChar, actorName)
        .query(`
          UPDATE leave_outs
          SET status='approved', approved_at=@approvedAt, duration=@duration,
              final_approver_id=@finalApproverId, final_approver_source=@finalApproverSource,
              final_approver_name=@finalApproverName, final_approved_at=GETDATE()
          WHERE id=@id AND status='pending'
        `);

      if (upd.rowsAffected[0] === 0) {
        return res.status(409).json({ message: "This request was already processed." });
      }

      const code = await ensureGateCode(pool, req.params.id, gate_code);

      await notifyUsers(pool, [{ id: student_id, source: "Students" }], {
        title: "Leave Request Approved",
        message: `Your ${LEAVE_TYPE_LABEL[leave_type] || "leave"} request has been approved by ${actorName}.${code ? ` Your code ${code} is now valid at the gate.` : ""} You may print your leave permit from the Leave & Gate Pass page.`,
        type: "leave",
        createdBy: req.user.id,
        createdBySource: "Users",
        link: LEAVE_LINK_BY_SOURCE.Students,
      });

      res.json({ message: "Approved", gate_code: code });

    } catch (err) {
      console.log(err);
      res.status(500).json({ message: "Approve failed" });
    }
  });

  /* ================= DENY / REJECT =================
     Same stage/role gating as approve, so a request can be rejected
     from whichever stage it currently sits at but never from the
     wrong one.
  */
  router.put("/:id/deny", authorize(...LEAVE_STAFF_ROLES), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware
      const role = req.user.role;
      const { reason } = req.body;
      const denyReason = reason || "No reason provided";

      const existing = await pool.request()
        .input("id", sql.Int, req.params.id)
        .query(`SELECT student_id, leave_type, status, code_verified FROM leave_outs WHERE id=@id`);

      if (!existing.recordset.length) {
        return res.status(404).json({ message: "Leave not found" });
      }

      const { student_id, leave_type, status, code_verified } = existing.recordset[0];

      if (role === "sub_admin" && isSubAdmin1GateStage({ leave_type, status }) && !code_verified) {
        return res.status(403).json({ message: "Enter this request's code before rejecting it." });
      }

      // Which stages this leave_type can currently be rejected from, and
      // who's allowed to reject at that stage.
      const REJECTABLE_STAGES = {
        long: { pending_parent: ["admin", "module_admin"], pending_admin: ["admin", "module_admin"] },
        emergency: { pending_subadmin2: ["sub_admin_2", "admin", "module_admin"], pending_final: ["sub_admin", "admin", "module_admin"] },
        short_stay: { pending: ["admin", "sub_admin", "sub_admin_2", "module_admin"] },
      };
      const stages = REJECTABLE_STAGES[leave_type] || REJECTABLE_STAGES.short_stay;
      const allowedRoles = stages[status];

      if (!allowedRoles) {
        return res.status(409).json({ message: `This request is already ${status}.` });
      }
      if (!allowedRoles.includes(role)) {
        return res.status(403).json({ message: "You are not authorized to reject this request at its current stage." });
      }

      const actorName = await getActorDisplayName(pool, req.user);

      const upd = await pool.request()
        .input("id", sql.Int, req.params.id)
        .input("reason", sql.NVarChar, denyReason)
        .input("rejectedById", sql.Int, req.user.id)
        .input("rejectedBySource", sql.NVarChar, "Users")
        .input("rejectedByName", sql.NVarChar, actorName)
        .input("rejectStage", sql.NVarChar, status)
        .input("status", sql.NVarChar, status)
        .query(`
          UPDATE leave_outs
          SET status='rejected',
              deny_reason=@reason,
              rejected_by_id=@rejectedById, rejected_by_source=@rejectedBySource,
              rejected_by_name=@rejectedByName, rejected_at=GETDATE(), reject_stage=@rejectStage
          WHERE id=@id AND status=@status
        `);

      if (upd.rowsAffected[0] === 0) {
        return res.status(409).json({ message: "This request was already processed." });
      }

      await notifyUsers(pool, [{ id: student_id, source: "Students" }], {
        title: "Leave Request Rejected",
        message: `Your ${LEAVE_TYPE_LABEL[leave_type] || "leave"} request was rejected by ${actorName}. Reason: ${denyReason}`,
        type: "leave",
        createdBy: req.user.id,
        createdBySource: "Users",
        link: LEAVE_LINK_BY_SOURCE.Students,
      });

      res.json({ message: "Rejected" });

    } catch (err) {
      console.log(err);
      res.status(500).json({ message: "Deny failed" });
    }
  });

  /* ================= SKIP THE PARENT (update 90) =================
     A long-stay request waiting for the parent (pending_parent) — the parent cannot be reached, or has
     already said yes on the phone. An admin moves it on to their own approval; it is recorded.
  */
  router.post("/:id/skip-parent", authorize("admin", "module_admin"), async (req, res) => {
    try {
      const pool = req.pool;
      const note = String((req.body && req.body.note) || "").trim().slice(0, 300);
      const actorName = await getActorDisplayName(pool, req.user);
      const upd = await pool.request()
        .input("id", sql.Int, req.params.id)
        .input("by", sql.NVarChar(150), actorName)
        .input("note", sql.NVarChar(300), note || null)
        .query(`
          UPDATE leave_outs
          SET status = 'pending_admin', parent_decision = 'skipped', parent_decided_at = GETDATE(),
              parent_decision_by = CONCAT(N'School: ', @by), parent_note = @note
          WHERE id = @id AND status = 'pending_parent'
        `);
      if (upd.rowsAffected[0] === 0) return res.status(409).json({ message: "This request is no longer waiting for the parent." });
      res.json({ message: "Moved on without the parent. It is now waiting for your approval.", status: "pending_admin" });
    } catch (err) {
      console.log(err);
      res.status(500).json({ message: "Could not move the request on" });
    }
  });

  /* ================= STUDENT CANCEL =================
     A student may cancel only their own, still-pending request.
  */
  router.put("/:id/cancel", studentStrict, async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware

      const existing = await pool.request()
        .input("id", sql.Int, req.params.id)
        .query(`SELECT student_id, status FROM leave_outs WHERE id=@id`);

      if (!existing.recordset.length) {
        return res.status(404).json({ message: "Leave not found" });
      }

      const { student_id, status } = existing.recordset[0];

      if (student_id !== req.user.id) {
        return res.status(403).json({ message: "You can only cancel your own leave requests." });
      }

      const CANCELLABLE = ["pending", "pending_parent", "pending_subadmin2", "pending_final", "pending_admin"];
      if (!CANCELLABLE.includes(status)) {
        return res.status(409).json({ message: `This request can no longer be cancelled (currently ${status}).` });
      }

      const upd = await pool.request()
        .input("id", sql.Int, req.params.id)
        .input("status", sql.NVarChar, status)
        .query(`UPDATE leave_outs SET status='cancelled' WHERE id=@id AND status=@status`);

      if (upd.rowsAffected[0] === 0) {
        return res.status(409).json({ message: "This request was already processed." });
      }

      res.json({ message: "Cancelled" });

    } catch (err) {
      console.log(err);
      res.status(500).json({ message: "Cancel failed" });
    }
  });

  /* ================= ADMIN FORCE GRANT =================
     Admin-only, enforced on the backend (authorize("admin")) — a
     Sub-Admin or Student hitting this endpoint directly gets a 403
     regardless of what the UI shows them. Leave becomes Approved /
     Admin Granted immediately; no approval workflow runs at all.
  */
  router.post("/force-grant", authorize("admin"), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware

      const { student_id, leave_type, request_date, duration, end_date, reason } = req.body;

      if (!student_id) {
        return res.status(400).json({ message: "student_id is required" });
      }

      const type = VALID_LEAVE_TYPES.includes(leave_type) ? leave_type : "short_stay";
      const startDate = request_date ? new Date(request_date) : new Date();

      let finalDuration = duration || DEFAULT_DURATION_BY_TYPE[type];
      if (!duration && end_date) {
        const end = new Date(end_date);
        const diffMinutes = Math.round((end.getTime() - startDate.getTime()) / 60000);
        if (diffMinutes > 0) finalDuration = diffMinutes;
      }

      const adminName = await getActorDisplayName(pool, req.user);

      const inserted = await pool.request()
        .input("student_id", sql.Int, student_id)
        .input("reason", sql.NVarChar, reason || "Granted by Admin")
        .input("request_date", sql.Date, startDate)
        .input("duration", sql.Int, finalDuration)
        .input("end_date", sql.DateTime, end_date ? new Date(end_date) : null)
        .input("leave_type", sql.NVarChar, type)
        .input("grantedById", sql.Int, req.user.id)
        .input("grantedBySource", sql.NVarChar, "Users")
        .input("grantedByName", sql.NVarChar, adminName)
        .query(`
          INSERT INTO leave_outs
            (student_id, reason, request_date, duration, end_date, status, leave_type,
             is_admin_granted, granted_by_id, granted_by_source, granted_by_name, granted_at, approved_at,
             code_verified, code_verified_by_name, code_verified_at)
          OUTPUT INSERTED.id
          VALUES
            (@student_id, @reason, @request_date, @duration, @end_date, 'admin_granted', @leave_type,
             1, @grantedById, @grantedBySource, @grantedByName, GETDATE(), GETDATE(),
             1, @grantedByName, GETDATE())
        `);

      const newId = inserted.recordset[0]?.id;
      const code = await generateGateCode(pool, newId);

      await notifyUsers(pool, [{ id: student_id, source: "Students" }], {
        title: "Leave Granted by Admin",
        message: `You have been granted ${LEAVE_TYPE_LABEL[type] || "leave"} by ${adminName}.${reason ? ` Reason: ${reason}` : ""}${code ? ` Your gate code: ${code}.` : ""}`,
        type: "leave_admin_granted",
        createdBy: req.user.id,
        createdBySource: "Users",
        link: LEAVE_LINK_BY_SOURCE.Students,
      });

      res.json({ message: "Leave granted", id: newId, gate_code: code });

    } catch (err) {
      console.log(err);
      res.status(500).json({ message: "Force grant failed" });
    }
  });

  /* ================= REVOKE ================= */
  router.put("/:id/revoke", authorize(...LEAVE_STAFF_ROLES), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware

      // Get student info first (for WhatsApp + in-app notification)
      const leave = await pool.request()
        .input("id", sql.Int, req.params.id)
        .query(`
          SELECT student_id, reason, status, leave_type
          FROM leave_outs
          WHERE id=@id
        `);

      if (!leave.recordset.length) {
        return res.status(404).json({ message: "Leave not found" });
      }

      const data = leave.recordset[0];

      // Prevent double revoke
      if (data.status === "revoked") {
        return res.status(400).json({ message: "Already revoked" });
      }
      // update 88: the student already went out and came back; nothing is left to revoke.
      if (data.status === "returned") {
        return res.status(409).json({ message: "This leave is finished: the student has returned." });
      }

      // Sub-admins may never revoke a Long-Stay Leave (same rule as
      // approve/deny) — only Admin (and module_admin, full admin
      // capabilities) manages that workflow end-to-end.
      if (data.leave_type === "long" && req.user.role !== "admin" && req.user.role !== "module_admin") {
        return res.status(403).json({ message: "Only Admin can manage Long-Stay Leave." });
      }

      // Update status
      await pool.request()
        .input("id", sql.Int, req.params.id)
        .query(`
          UPDATE leave_outs
          SET status='revoked'
          WHERE id=@id
        `);

      /* ================= WHATSAPP HOOK =================
         Replace this with real WhatsApp API (Twilio / Meta Cloud API)
      */
      console.log(`📲 WhatsApp to Student ${data.student_id}:`);
      console.log(`Your leave has been REVOKED. Please report back immediately.`);

      await notifyUsers(pool, [{ id: data.student_id, source: "Students" }], {
        title: "Leave Revoked",
        message: "Your leave has been revoked by the administration. Please report back to the institution immediately.",
        type: "leave_urgent",
        createdBy: req.user.id,
        createdBySource: "Users",
        link: LEAVE_LINK_BY_SOURCE.Students,
      });

      res.json({ message: "Leave revoked & student notified" });

    } catch (err) {
      console.log(err);
      res.status(500).json({ message: "Revoke failed" });
    }
  });

  /* ================= EXPIRE ================= */
  router.put("/:id/expire", authorize(...LEAVE_STAFF_ROLES), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware

      const existing = await pool.request()
        .input("id", sql.Int, req.params.id)
        .query(`SELECT student_id, status FROM leave_outs WHERE id=@id`);

      // update 88: a finished leave (student back through the gate) is not expired afterwards.
      if (existing.recordset.length && existing.recordset[0].status === "returned") {
        return res.status(409).json({ message: "This leave is finished: the student has returned." });
      }

      await pool.request()
        .input("id", sql.Int, req.params.id)
        .query(`
          UPDATE leave_outs
          SET status='expired'
          WHERE id=@id AND status <> 'returned'
        `);

      if (existing.recordset.length) {
        await notifyUsers(pool, [{ id: existing.recordset[0].student_id, source: "Students" }], {
          title: "Leave Expired",
          message: "Your approved leave duration has expired. Please report back to the institution.",
          type: "leave_urgent",
          link: LEAVE_LINK_BY_SOURCE.Students,
        });
      }

      res.json({ message: "Expired" });

    } catch (err) {
      console.log(err);
      res.status(500).json({ message: "Expire failed" });
    }
  });

  /* ================= STUDENTS OUTSIDE (update 89) =================
     Live countdown list for the office, manual SMS reminders and WhatsApp numbers.
     See services/leaveOut/outside.js. Same role scoping as GET /. */
  router.get("/outside", authorize(...LEAVE_STAFF_ROLES), async (req, res) => {
    try {
      const { listOutside } = require("../services/leaveOut/outside");
      res.setHeader("Cache-Control", "no-store");
      res.json(await listOutside(req.pool, { role: req.user.role }));
    } catch (err) {
      console.log("LEAVE OUTSIDE ERROR:", err.message);
      res.status(500).json({ message: "Could not load the students outside", rows: [] });
    }
  });

  router.put("/contacts/:studentId", authorize(...LEAVE_STAFF_ROLES), async (req, res) => {
    try {
      const { saveContacts } = require("../services/leaveOut/outside");
      const actorName = await getActorDisplayName(req.pool, req.user);
      const out = await saveContacts(req.pool, req.params.studentId, req.body, actorName);
      res.status(out.status).json(out.body);
    } catch (err) {
      console.log("LEAVE CONTACTS ERROR:", err.message);
      res.status(500).json({ message: "Could not save the WhatsApp numbers" });
    }
  });

  // update 90: one click reminds every overdue student (same rules as one reminder each)
  router.post("/outside/remind-overdue", authorize(...LEAVE_STAFF_ROLES), async (req, res) => {
    try {
      const { remindAllOverdue } = require("../services/leaveOut/outside");
      const actorName = await getActorDisplayName(req.pool, req.user);
      const out = await remindAllOverdue(req.pool, {
        to: req.body && req.body.to, role: req.user.role, actorName, actorId: req.user.id, tenant: req.tenant || "default",
      });
      res.status(out.status).json(out.body);
    } catch (err) {
      console.log("LEAVE REMIND ALL ERROR:", err.message);
      res.status(500).json({ message: "The reminders could not be sent" });
    }
  });

  router.post("/:id/remind", authorize(...LEAVE_STAFF_ROLES), async (req, res) => {
    try {
      const { sendReminder } = require("../services/leaveOut/outside");
      const actorName = await getActorDisplayName(req.pool, req.user);
      const out = await sendReminder(req.pool, {
        leaveId: req.params.id, to: req.body && req.body.to, message: req.body && req.body.message,
        role: req.user.role, actorName, actorId: req.user.id, tenant: req.tenant || "default",
      });
      res.status(out.status).json(out.body);
    } catch (err) {
      console.log("LEAVE REMIND ERROR:", err.message);
      res.status(500).json({ message: "The reminder could not be sent" });
    }
  });

  /* ================= APPROVED LEAVES (report / download) =================
     Every approved / admin_granted leave, resolved to student name +
     admission number server-side so the frontend's CSV export doesn't
     need a second round trip against /students to fill those in.
     Same role/type scoping as GET / (sub_admin never sees Long-Stay;
     sub_admin_2 sees Emergency only) — but never redacted, since these
     are already-resolved records, not pending review.
  */
  router.get("/approved", authorize(...LEAVE_STAFF_ROLES), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware
      const role = req.user.role;

      // update 88: 'returned' = approved, used and the student scanned back in; still an approved record.
      let where = "WHERE lo.status IN ('approved','admin_granted','returned')";
      if (role === "sub_admin_2") where += " AND lo.leave_type = 'emergency'";
      else if (role === "sub_admin") where += " AND lo.leave_type <> 'long'";

      const result = await pool.request().query(`
        SELECT lo.*, s.name AS student_name, s.admissionNo, s.studentClass
        FROM leave_outs lo
        LEFT JOIN Students s ON s.id = lo.student_id
        ${where}
        ORDER BY lo.approved_at DESC
      `);

      res.json(result.recordset || []);

    } catch (err) {
      console.log(err);
      res.status(500).json([]);
    }
  });

  /* ================= ANALYTICS ================= */
  /* sub_admin_2 is intentionally excluded here (admin / sub_admin only).
     That role can only ever see a raw list of Emergency requests, never
     totals/counts/analytics of any kind — see LeaveOut.jsx, which also
     never calls this endpoint for that role. Enforced here too so it
     can't be reached by calling the API directly. */
  router.get("/analytics", authorize("admin", "sub_admin"), async (req, res) => {
    try {
      const pool = req.pool; // tenant-resolved by server.js DB middleware

      const role = req.user.role;
      const excludeLong = role === "sub_admin";

      const result = await pool.request().query(`
        SELECT 
          student_id,
          COUNT(*) AS totalLeaves,
          SUM(CASE WHEN status IN ('approved','admin_granted','returned') THEN 1 ELSE 0 END) AS approvedLeaves,
          SUM(CASE WHEN status='returned' THEN 1 ELSE 0 END) AS returnedLeaves,
          SUM(CASE WHEN status IN ('pending','pending_parent','pending_subadmin2','pending_final','pending_admin') THEN 1 ELSE 0 END) AS pendingLeaves,
          SUM(CASE WHEN status IN ('denied','rejected') THEN 1 ELSE 0 END) AS deniedLeaves,
          SUM(CASE WHEN status='expired' THEN 1 ELSE 0 END) AS expiredLeaves,
          SUM(CASE WHEN status='revoked' THEN 1 ELSE 0 END) AS revokedLeaves
        FROM leave_outs
        ${excludeLong ? "WHERE leave_type <> 'long'" : ""}
        GROUP BY student_id
        ORDER BY totalLeaves DESC
      `);

      res.json(result.recordset || []);

    } catch (err) {
      console.log(err);
      res.status(500).json([]);
    }
  });

  return router;
};