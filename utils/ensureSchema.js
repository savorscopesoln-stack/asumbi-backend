/* =========================================================
   ENSURE SCHEMA
   Idempotent startup checks so the app works whether these
   tables/columns already exist in the DB or not. Safe to run
   on every server boot.
========================================================= */

const { ensureElectionSchema } = require("./electionSchema");

// `tenantKey` (added for Doravo Core multi-tenancy — see server.js's
// per-tenant boot loop) defaults to "default" so every pre-multi-tenant
// call site that doesn't pass it keeps behaving exactly as before.
// It exists ONLY to gate the Asumbi-specific SEED DATA below (real
// school name/address/website copy) — every CREATE TABLE / ALTER
// TABLE / structural migration above still runs unconditionally for
// every tenant, same as always. Seeding Asumbi's actual identity into
// a brand-new tenant's database was the bug: those blocks used to run
// against every tenant with no tenant-awareness at all, so a fresh
// tenant DB's very first boot (tables empty, IF NOT EXISTS seeds all
// firing) got real Asumbi rows written into its own SchoolSettings /
// website_content / SchoolOfficials tables instead of staying empty
// for that school's own admin to fill in.
async function ensureSchema(pool, sql, tenantKey = "default") {
  try {
    // Gates every Asumbi-specific SEED (not structural/CREATE TABLE)
    // statement below — see the note on the function signature above.
    const isDefaultTenant = tenantKey === "default";

    // Student Council Voting System — its own file since it owns a
    // self-contained set of tables; kept as a separate module so it's
    // easy to find/maintain without wading through the rest of this file.
    await ensureElectionSchema(pool, sql);
    // Round 10 modules: voting extras (live mode, conditions, blacklist), graduation, ranks, report notes.
    await require("../services/voting/data").ensureVotingSchema(pool);
    await require("../services/graduation/schema").ensureGraduationSchema(pool);
    await require("../routes/ranks").ensureRanksSchema(pool);
    await require("../routes/reportNotes").ensureReportNotesSchema(pool);
    await require("../routes/competencies").ensureCompetencySchema(pool);
    await require("../routes/cbetMarks").ensureCbetSchema(pool);
    await require("../routes/timetable").ensureTimetableSchema(pool);
    await require("../routes/profDocs").ensureProfDocsSchema(pool);

    /* ---------------- question-level allocation + undo history ----------------
       e_assessment_answer_assignments: when there are more teachers than
         submissions the work is split by ANSWERED QUESTION; one row = one
         answer handed to one teacher (see utils/assignmentEngine.js).
       e_assessment_assignment_batches / _changes: a history of every
         assignment/allocation with what each item looked like BEFORE, so any
         of them can be undone from the admin screen. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_answer_assignments' AND xtype='U')
      CREATE TABLE e_assessment_answer_assignments (
        id INT IDENTITY(1,1) PRIMARY KEY,
        e_assessment_id INT NOT NULL,
        answer_id INT NOT NULL,
        teacher_id INT NOT NULL,
        assigned_at DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_answer_assignments' AND xtype='U')
      AND NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'UX_answer_assignments_answer' AND object_id = Object_ID(N'e_assessment_answer_assignments'))
      CREATE UNIQUE INDEX UX_answer_assignments_answer ON e_assessment_answer_assignments (answer_id)
    `);
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_answer_assignments' AND xtype='U')
      AND NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'IX_answer_assignments_teacher' AND object_id = Object_ID(N'e_assessment_answer_assignments'))
      CREATE INDEX IX_answer_assignments_teacher ON e_assessment_answer_assignments (teacher_id, e_assessment_id)
    `);
    // manual split marking: which teacher marks which question (utils/questionSplit.js)
    await require("./questionSplit").ensureTable(pool);
    // per-teacher marking option 1 / 2 (controllers/markingOption.controller.js)
    await require("../controllers/markingOption.controller").ensureTable(pool);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_assignment_batches' AND xtype='U')
      CREATE TABLE e_assessment_assignment_batches (
        id INT IDENTITY(1,1) PRIMARY KEY,
        kind NVARCHAR(20) NOT NULL,
        summary NVARCHAR(300) NULL,
        created_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT GETDATE(),
        undone_at DATETIME NULL,
        undone_by INT NULL
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_assignment_changes' AND xtype='U')
      CREATE TABLE e_assessment_assignment_changes (
        id INT IDENTITY(1,1) PRIMARY KEY,
        batch_id INT NOT NULL,
        kind NVARCHAR(12) NOT NULL,
        target_id INT NULL,
        teacher_id INT NULL,
        subject_id INT NULL,
        class_id INT NULL,
        prev_teacher_id INT NULL,
        new_teacher_id INT NULL
      )
    `);
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_assignment_changes' AND xtype='U')
      AND NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'IX_assignment_changes_batch' AND object_id = Object_ID(N'e_assessment_assignment_changes'))
      CREATE INDEX IX_assignment_changes_batch ON e_assessment_assignment_changes (batch_id)
    `);

    /* ---------------- e_assessment_device_access ----------------
       One row per (assessment, student, device) that the "Desktop only"
       switch REJECTED (phones/tablets), so the admin can see who tried
       from which device (Android, iPhone, ...) on the Device Locks tab —
       and click "Allow" to let that one device through. The same row is the
       allow-list: status 'allowed' makes utils/deviceRestriction.js let
       that device in even while Desktop-only is ON. student_id 0 = the
       student couldn't be identified. device_key is the browser's own
       exam_device_id (falls back to a hash of its User-Agent). */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_device_access' AND xtype='U')
      CREATE TABLE e_assessment_device_access (
        id INT IDENTITY(1,1) PRIMARY KEY,
        e_assessment_id INT NOT NULL,
        student_id INT NOT NULL DEFAULT 0,
        device_key NVARCHAR(100) NOT NULL,
        platform NVARCHAR(30) NULL,
        user_agent NVARCHAR(400) NULL,
        ip NVARCHAR(64) NULL,
        reason NVARCHAR(200) NULL,
        attempts INT NOT NULL DEFAULT 1,
        first_seen DATETIME NOT NULL DEFAULT GETDATE(),
        last_seen DATETIME NOT NULL DEFAULT GETDATE(),
        status NVARCHAR(10) NOT NULL DEFAULT 'blocked',
        allowed_by INT NULL,
        allowed_at DATETIME NULL
      )
    `);
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_device_access' AND xtype='U')
      AND NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'UX_e_assessment_device_access' AND object_id = Object_ID(N'e_assessment_device_access'))
      CREATE UNIQUE INDEX UX_e_assessment_device_access ON e_assessment_device_access (e_assessment_id, student_id, device_key)
    `);

    /* ---------------- e_assessment_activity_log ----------------
       "Who did what, and when" for the E-Assessment exam module, across the
       student, teacher and admin portals (see utils/eAssessmentActivityLog.js).
       Append-only. details is a small sanitized JSON string — never
       passwords, tokens or students' answers. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_activity_log' AND xtype='U')
      CREATE TABLE e_assessment_activity_log (
        id BIGINT IDENTITY(1,1) PRIMARY KEY,
        created_at DATETIME NOT NULL DEFAULT GETDATE(),
        actor_id INT NULL,
        actor_role NVARCHAR(30) NULL,
        actor_username NVARCHAR(150) NULL,
        portal NVARCHAR(20) NULL,
        action NVARCHAR(60) NOT NULL,
        outcome NVARCHAR(20) NOT NULL DEFAULT 'success',
        http_status INT NULL,
        assessment_id INT NULL,
        student_id INT NULL,
        target_id INT NULL,
        ip NVARCHAR(64) NULL,
        device NVARCHAR(400) NULL,
        details NVARCHAR(MAX) NULL
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_ea_activity_created' AND object_id=OBJECT_ID('e_assessment_activity_log'))
        CREATE INDEX IX_ea_activity_created ON e_assessment_activity_log (created_at DESC);
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_ea_activity_assessment' AND object_id=OBJECT_ID('e_assessment_activity_log'))
        CREATE INDEX IX_ea_activity_assessment ON e_assessment_activity_log (assessment_id, created_at DESC);
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_ea_activity_actor' AND object_id=OBJECT_ID('e_assessment_activity_log'))
        CREATE INDEX IX_ea_activity_actor ON e_assessment_activity_log (actor_id, actor_role, created_at DESC);
    `);

    /* ---------------- e_assessments.desktop_only ----------------
       Admin switch: when 1, only Windows / macOS laptops and desktops may
       take this assessment — phones and tablets are rejected (see
       utils/deviceRestriction.js). Can be flipped at any time, even while
       the exam is running. Defaults to 0 (off) so nothing changes for
       existing assessments. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessments' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'desktop_only' AND Object_ID = Object_ID(N'e_assessments')
      )
      ALTER TABLE e_assessments ADD desktop_only BIT NOT NULL CONSTRAINT DF_e_assessments_desktop_only DEFAULT 0
    `);

    /* ---------------- e_assessments: who can sit + open/close times ----------------
       restrict_students: 0 (default) = every ACTIVE student in the
       assessment's class / year of study may sit it. 1 = only the students
       listed in e_assessment_allowed_students. So nothing changes for
       existing assessments.
       available_from / available_until: optional window. Stored as the East
       Africa Time wall-clock digits the admin typed (same "labelled UTC"
       convention as main-exam start_time / end_time — see utils/examAccess.js).
       schedule_opened_at / schedule_closed_at: markers so the scheduler flips
       active_status once per window edge and never fights a manual Start/Stop.
       They are reset whenever the window is edited. */
    for (const [col, ddl] of [
      ["restrict_students", "BIT NOT NULL CONSTRAINT DF_e_assessments_restrict_students DEFAULT 0"],
      ["available_from", "DATETIME NULL"],
      ["available_until", "DATETIME NULL"],
      ["schedule_opened_at", "DATETIME NULL"],
      ["schedule_closed_at", "DATETIME NULL"],
      ["started_at", "DATETIME NULL"], // real timestamp the paper opened — the exam clock runs from here (utils/examClock.js)
    ]) {
      await pool.request().query(`
        IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessments' AND xtype='U')
        AND NOT EXISTS (
          SELECT * FROM sys.columns
          WHERE Name = N'${col}' AND Object_ID = Object_ID(N'e_assessments')
        )
        ALTER TABLE e_assessments ADD ${col} ${ddl}
      `);
    }
    /* ---------------- e_assessments: LMS coursework share ----------------
       lms_weight: % of the final mark that comes from the LMS course total (empty = off).
       lms_course_ids: JSON list of the linked lms_courses.id. lms_pulled_at: when the LMS marks
       were last copied into e_assessment_lms_marks. Rules: utils/lmsExamShare.js. Nothing changes
       for existing assessments (all NULL = off). */
    for (const [col, ddl] of [
      ["lms_weight", "DECIMAL(5,2) NULL"],
      ["lms_course_ids", "NVARCHAR(1000) NULL"],
      ["lms_pulled_at", "DATETIME2 NULL"],
    ]) {
      await pool.request().query(`
        IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessments' AND xtype='U')
        AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'${col}' AND Object_ID = Object_ID(N'e_assessments'))
        ALTER TABLE e_assessments ADD ${col} ${ddl}
      `);
    }
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_lms_marks' AND xtype='U')
      CREATE TABLE e_assessment_lms_marks (
        id INT IDENTITY(1,1) PRIMARY KEY,
        e_assessment_id INT NOT NULL,
        student_id INT NOT NULL,
        course_id INT NULL,
        lms_percent DECIMAL(6,2) NULL,
        pulled_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='UX_e_assessment_lms_marks' AND object_id=OBJECT_ID('e_assessment_lms_marks'))
        CREATE UNIQUE INDEX UX_e_assessment_lms_marks ON e_assessment_lms_marks (e_assessment_id, student_id);
    `);
    /* ---------------- e_assessments: counts towards a Main Examination (update 79) ----------------
       counts_to_exam_id: the main_examinations.id this assessment counts in (empty = it does not count).
       counts_to_weight: N, the marks out of 100 it is worth in that exam's paper(s) of the same subject.
       e_assessment_exam_cat_marks: the copied assessment % per paper and student it was set for.
       Rules: utils/catExamShare.js. Nothing changes for existing assessments (all NULL = does not count). */
    for (const [col, ddl] of [
      ["counts_to_exam_id", "INT NULL"],
      ["counts_to_weight", "DECIMAL(5,2) NULL"],
    ]) {
      await pool.request().query(`
        IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessments' AND xtype='U')
        AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'${col}' AND Object_ID = Object_ID(N'e_assessments'))
        ALTER TABLE e_assessments ADD ${col} ${ddl}
      `);
    }
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_exam_cat_marks' AND xtype='U')
      CREATE TABLE e_assessment_exam_cat_marks (
        id INT IDENTITY(1,1) PRIMARY KEY,
        cat_id INT NOT NULL,
        paper_id INT NOT NULL,
        student_id INT NOT NULL,
        cat_percent DECIMAL(6,2) NULL,
        weight DECIMAL(5,2) NOT NULL,
        pulled_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_e_assessment_exam_cat_marks_paper' AND object_id=OBJECT_ID('e_assessment_exam_cat_marks'))
        CREATE INDEX IX_e_assessment_exam_cat_marks_paper ON e_assessment_exam_cat_marks (paper_id, student_id) INCLUDE (weight, cat_percent);
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_e_assessment_exam_cat_marks_cat' AND object_id=OBJECT_ID('e_assessment_exam_cat_marks'))
        CREATE INDEX IX_e_assessment_exam_cat_marks_cat ON e_assessment_exam_cat_marks (cat_id);
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_allowed_students' AND xtype='U')
      CREATE TABLE e_assessment_allowed_students (
        id INT IDENTITY(1,1) PRIMARY KEY,
        e_assessment_id INT NOT NULL,
        student_id INT NOT NULL,
        created_at DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);
    /* DEACTIVATED students (admin E-Assessments > Students tab). A student
       listed here cannot see, log in to or start ANY e-assessment; their
       portal account itself is untouched. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_blocked_students' AND xtype='U')
      CREATE TABLE e_assessment_blocked_students (
        id INT IDENTITY(1,1) PRIMARY KEY,
        student_id INT NOT NULL,
        deactivated_by INT NULL,
        created_at DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'UX_ea_blocked_students' AND object_id = Object_ID(N'e_assessment_blocked_students'))
      CREATE UNIQUE INDEX UX_ea_blocked_students ON e_assessment_blocked_students (student_id)
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'UX_ea_allowed_students' AND object_id = Object_ID(N'e_assessment_allowed_students'))
      CREATE UNIQUE INDEX UX_ea_allowed_students ON e_assessment_allowed_students (e_assessment_id, student_id)
    `);

    /* ---------------- e_assessments security switches ----------------
       Per-assessment on/off switches for the exam-security features. All
       default to 1 (ON = required). An admin/teacher can turn one OFF for a
       particular assessment (e.g. students with no webcam, or a lab where
       screen sharing is impractical). */
    for (const col of ["require_camera", "require_screen_share", "require_fullscreen", "lock_on_violations", "use_device_cache"]) {
      await pool.request().query(`
        IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessments' AND xtype='U')
        AND NOT EXISTS (
          SELECT * FROM sys.columns
          WHERE Name = N'${col}' AND Object_ID = Object_ID(N'e_assessments')
        )
        ALTER TABLE e_assessments ADD ${col} BIT NOT NULL CONSTRAINT DF_e_assessments_${col} DEFAULT 1
      `);
    }

    /* ---------------- e_assessments.require_seb / seb_keys ----------------
       "Require Safe Exam Browser" switch (default OFF so nothing changes for
       existing assessments) plus the allowed SEB Config Key(s) / Browser Exam
       Key(s), one per line. See utils/sebRestriction.js. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessments' AND xtype='U')
      AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'require_seb' AND Object_ID = Object_ID(N'e_assessments'))
      ALTER TABLE e_assessments ADD require_seb BIT NOT NULL CONSTRAINT DF_e_assessments_require_seb DEFAULT 0
    `);
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessments' AND xtype='U')
      AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'seb_keys' AND Object_ID = Object_ID(N'e_assessments'))
      ALTER TABLE e_assessments ADD seb_keys NVARCHAR(MAX) NULL
    `);

    /* ---------------- e_assessments.seb_quit_password ----------------
       Password that SEB asks for when a student presses Quit. Only its SHA-256
       goes into the generated .seb file; never sent to students. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessments' AND xtype='U')
      AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'seb_quit_password' AND Object_ID = Object_ID(N'e_assessments'))
      ALTER TABLE e_assessments ADD seb_quit_password NVARCHAR(100) NULL
    `);

    /* ---------------- e_assessments.integrity_max_serious / integrity_action
       Anti-cheat reporting: act after this many serious integrity events
       (NULL = default 3, 0 = record only); at the limit either submit the
       attempt ('submit', default) or lock the device for the invigilator
       ('lock'). See utils/examIntegrity.js. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessments' AND xtype='U')
      AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'integrity_max_serious' AND Object_ID = Object_ID(N'e_assessments'))
      ALTER TABLE e_assessments ADD integrity_max_serious INT NULL
    `);
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessments' AND xtype='U')
      AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'integrity_action' AND Object_ID = Object_ID(N'e_assessments'))
      ALTER TABLE e_assessments ADD integrity_action NVARCHAR(10) NULL
    `);

    /* ---------------- e_assessment_seb_configs ----------------
       Optional admin-uploaded .seb file per assessment (kept out of
       e_assessments so SELECT ea.* never drags the binary into list queries). */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_seb_configs' AND xtype='U')
      CREATE TABLE e_assessment_seb_configs (
        assessment_id INT NOT NULL PRIMARY KEY,
        file_name NVARCHAR(255) NOT NULL,
        data VARBINARY(MAX) NOT NULL,
        uploaded_at DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);

    /* ---------------- e_assessments.music_paper ----------------
       Marks an assessment as a Music paper (or any paper whose answers need
       drawing: staves, notes, rests, diagrams). When 1, the student exam page
       unlocks the drawing pad on essay questions and the answer is stored as
       a small PNG inside the essay answer HTML. Set automatically when the
       subject contains "music" at creation, and can be switched by the
       teacher/admin at any time. Defaults to 0 so nothing changes for
       existing assessments. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessments' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'music_paper' AND Object_ID = Object_ID(N'e_assessments')
      )
      ALTER TABLE e_assessments ADD music_paper BIT NOT NULL CONSTRAINT DF_e_assessments_music_paper DEFAULT 0
    `);

    /* ---------------- e_assessments.art_paper ----------------
       Art & Craft paper: same mechanism as music_paper (drawing pad on essay
       questions, drawing stored as a PNG inside the answer, red-pen marking
       on top). Set automatically when the subject looks like Art / Craft at
       creation and switchable by the teacher/admin at any time. Defaults to
       0 so nothing changes for existing assessments. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessments' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'art_paper' AND Object_ID = Object_ID(N'e_assessments')
      )
      ALTER TABLE e_assessments ADD art_paper BIT NOT NULL CONSTRAINT DF_e_assessments_art_paper DEFAULT 0
    `);

    /* ---------------- e_assessments.auto_capitalize / auto_fullstop ----------
       Typing helps in the student's essay box (exercise-book style):
         auto_capitalize - first letter of every sentence becomes a capital
         auto_fullstop   - Enter adds the full stop to an unfinished line
       Both default to 1 (on); the teacher/admin can switch either off per paper. */
    for (const col of ["auto_capitalize", "auto_fullstop"]) {
      await pool.request().query(`
        IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessments' AND xtype='U')
        AND NOT EXISTS (
          SELECT * FROM sys.columns
          WHERE Name = N'${col}' AND Object_ID = Object_ID(N'e_assessments')
        )
        ALTER TABLE e_assessments ADD ${col} BIT NOT NULL CONSTRAINT DF_e_assessments_${col} DEFAULT 1
      `);
    }

    /* ---------------- music paper: marker annotations + model answer ----------
       e_assessment_answers.music_annotations: JSON array of transparent PNG
         overlays (the marker's red pen / ticks / crosses / notes), one per
         drawing sheet in the student's answer. Kept SEPARATE from essay_answer
         so the student's original drawing is never altered.
       e_assessment_questions.model_answer_sheet: the question setter's model
         answer drawing (same <img data-music-sheet> format as an answer), shown
         beside the student's sheet when marking and on the marked paper. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_answers' AND xtype='U')
      AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'music_annotations' AND Object_ID = Object_ID(N'e_assessment_answers'))
      ALTER TABLE e_assessment_answers ADD music_annotations NVARCHAR(MAX) NULL
    `);
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_questions' AND xtype='U')
      AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'model_answer_sheet' AND Object_ID = Object_ID(N'e_assessment_questions'))
      ALTER TABLE e_assessment_questions ADD model_answer_sheet NVARCHAR(MAX) NULL
    `);

    /* ---------------- e_assessments.exam_password ----------------
       Lets a student join a single assessment via the standalone
       /take-assessment/:id page (no portal account login) using
       their username + this per-assessment password, set by the
       admin/teacher when creating or editing the assessment. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessments' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'exam_password' AND Object_ID = Object_ID(N'e_assessments')
      )
      ALTER TABLE e_assessments ADD exam_password NVARCHAR(50) NULL
    `);

    /* ---------------- e_assessment_answers.highlights / .highlighted_html ----
       Persists the actual highlight-to-mark selections a teacher makes on
       the essay-marking screen (Marking.jsx / AllQuestionsMarking.jsx):
       `highlights` is a JSON array of { id, text, mark, ... } (drives the
       "Marked points" list + score total), `highlighted_html` is the
       marked-up essay HTML itself (the <mark class="hl-mark"> spans) so
       reopening an already-marked answer shows the highlights in place
       rather than plain text. Previously only the *computed total*
       (marks_awarded) was saved, so once a submission was finalized the
       highlighted spans were lost for good. Both nullable: an answer
       marked via the plain "Override score" box never gets a value here. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_answers' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'highlights' AND Object_ID = Object_ID(N'e_assessment_answers')
      )
      ALTER TABLE e_assessment_answers ADD highlights NVARCHAR(MAX) NULL
    `);
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_answers' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'highlighted_html' AND Object_ID = Object_ID(N'e_assessment_answers')
      )
      ALTER TABLE e_assessment_answers ADD highlighted_html NVARCHAR(MAX) NULL
    `);

    /* ---------------- marking stats (leaderboard) + query indexes ----------------
       Who marked what, and WHEN, so the Marking leaderboard can show progress,
       speed and who finished first. All nullable: rows marked before this
       existed simply have no timestamp and are counted without a speed. */
    for (const [tbl, col, ddl] of [
      ["e_assessment_answers", "marked_by", "INT NULL"],
      ["e_assessment_answers", "marked_at", "DATETIME NULL"],
      ["e_assessment_submissions", "marking_completed_at", "DATETIME NULL"],
      ["e_assessment_submissions", "marking_completed_by", "INT NULL"],
      // Suggested Remarks: a 0-marked answer the admin pushed back to the teacher who marked it
      ["e_assessment_answers", "return_status", "NVARCHAR(12) NULL"],   // 'pending' → 'done'
      ["e_assessment_answers", "return_note", "NVARCHAR(500) NULL"],
      ["e_assessment_answers", "returned_at", "DATETIME NULL"],
      ["e_assessment_answers", "returned_by", "INT NULL"],
      ["e_assessment_answers", "returned_to", "INT NULL"],
      // D16: who asked for a remark (a student, or the marking teacher), so the outcome goes back to them
      ["e_assessment_submissions", "remark_requested_by", "INT NULL"],
      ["e_assessment_submissions", "remark_requested_role", "NVARCHAR(12) NULL"],
    ]) {
      await pool.request().query(`
        IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='${tbl}' AND xtype='U')
        AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'${col}' AND Object_ID = Object_ID(N'${tbl}'))
        ALTER TABLE ${tbl} ADD ${col} ${ddl}
      `);
    }
    // Indexes the Device Locks / Marking queries rely on. Created here (not only
    // in a hand-run migration) so a database that never had the migration applied
    // doesn't time out. Each is guarded, and a failure never blocks startup.
    for (const [name, tbl, def] of [
      ["IX_ea_violation_photos_session", "e_assessment_violation_photos", "(session_id)"],
      ["IX_ea_sessions_status_assessment", "e_assessment_exam_sessions", "(status, e_assessment_id) INCLUDE (student_id, last_heartbeat, ended_at, issued_at)"],
      ["IX_ea_sub_assign_teacher", "e_assessment_submission_assignments", "(teacher_id) INCLUDE (submission_id, assigned_at)"],
      // update 83: the per-assessment submissions list (GET /submissions/:id) timed out at 45 s without these
      ["IX_ea_violation_photos_assess_student", "e_assessment_violation_photos", "(e_assessment_id, student_id)"],
      ["IX_ea_submissions_assessment", "e_assessment_submissions", "(e_assessment_id) INCLUDE (student_id, status, score)"],
      ["IX_ea_answers_return_status", "e_assessment_answers", "(return_status) INCLUDE (submission_id, returned_to)"],
      ["IX_ea_sub_assign_submission", "e_assessment_submission_assignments", "(submission_id) INCLUDE (teacher_id)"],
    ]) {
      try {
        await pool.request().query(`
          IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='${tbl}' AND xtype='U')
          AND NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'${name}' AND object_id = Object_ID(N'${tbl}'))
          CREATE NONCLUSTERED INDEX ${name} ON ${tbl} ${def}
        `);
      } catch (e) {
        console.warn(`[ensureSchema] index ${name} skipped:`, e.message);
      }
    }
    // The marking leaderboard reads marks_awarded, marked_at and question_id for every answer of
    // every allocated script. The older IX_ea_answers_submission_cover lacks marked_at, forcing a
    // key lookup into the (wide, essay-text) answers table per row. Build the wider covering index
    // and only then drop the narrower one it fully replaces (same leading key, same includes + more).
    try {
      await pool.request().query(`
        IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_answers' AND xtype='U')
        AND COL_LENGTH(N'e_assessment_answers', N'marked_at') IS NOT NULL
        AND COL_LENGTH(N'e_assessment_answers', N'marked_by') IS NOT NULL
        AND NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'IX_ea_answers_submission_marking' AND object_id = Object_ID(N'e_assessment_answers'))
        BEGIN
          CREATE NONCLUSTERED INDEX IX_ea_answers_submission_marking ON e_assessment_answers (submission_id)
            INCLUDE (question_id, selected_answer, marks_awarded, marked_at, marked_by);
          IF EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'IX_ea_answers_submission_cover' AND object_id = Object_ID(N'e_assessment_answers'))
            DROP INDEX IX_ea_answers_submission_cover ON e_assessment_answers;
        END
      `);
    } catch (e) {
      console.warn("[ensureSchema] index IX_ea_answers_submission_marking skipped:", e.message);
    }

    /* ---------------- exam autosave + resit support ----------------
       e_assessment_drafts: the student's answers, saved to the DB every
       30 seconds while they sit the exam (one row per student per
       assessment, overwritten each save). If time runs out before they
       submit, the server submits from this row (see utils/examAttempts).
       e_assessment_exam_sessions gains resit_allowed / attempt_no (an
       admin can grant another attempt), and e_assessment_attempt_history
       keeps the replaced attempt(s) as JSON snapshots. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_drafts' AND xtype='U')
      CREATE TABLE e_assessment_drafts (
        id INT IDENTITY(1,1) PRIMARY KEY,
        e_assessment_id INT NOT NULL,
        student_id INT NOT NULL,
        answers_json NVARCHAR(MAX) NOT NULL,
        answered_count INT NOT NULL DEFAULT 0,
        saved_at DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT UQ_e_assessment_drafts UNIQUE (e_assessment_id, student_id)
      )
    `);
    /* e_assessment_drafts.client_saved_at: the exam page caches answers on the
       student's own device and syncs them every 30s. Each sync carries the
       device-side timestamp (ms since epoch) of the answers it holds, so a
       slow/retried request that arrives AFTER a newer one can never overwrite
       the newer answers (see autosaveExamAnswers). */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_drafts' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'client_saved_at' AND Object_ID = Object_ID(N'e_assessment_drafts')
      )
      ALTER TABLE e_assessment_drafts ADD client_saved_at BIGINT NULL
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_attempt_history' AND xtype='U')
      CREATE TABLE e_assessment_attempt_history (
        id INT IDENTITY(1,1) PRIMARY KEY,
        e_assessment_id INT NOT NULL,
        student_id INT NOT NULL,
        attempt_no INT NOT NULL DEFAULT 1,
        score INT NULL,
        status NVARCHAR(30) NULL,
        submitted_at DATETIME NULL,
        submission_json NVARCHAR(MAX) NULL,
        answers_json NVARCHAR(MAX) NULL,
        archived_reason NVARCHAR(200) NULL,
        archived_at DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);
    for (const [col, ddl] of [
      ["resit_allowed", "BIT NOT NULL CONSTRAINT DF_eaes_resit_allowed DEFAULT 0"],
      ["attempt_no", "INT NOT NULL CONSTRAINT DF_eaes_attempt_no DEFAULT 1"],
      ["resit_granted_at", "DATETIME NULL"],
      ["resit_granted_by", "INT NULL"],
      ["resit_starts_at", "DATETIME2(3) NULL"],
      ["resit_expires_at", "DATETIME2(3) NULL"],
      ["resit_expired_at", "DATETIME2(3) NULL"],
      ["auto_submitted", "BIT NOT NULL CONSTRAINT DF_eaes_auto_submitted DEFAULT 0"],
      ["resit_policy", "NVARCHAR(20) NOT NULL CONSTRAINT DF_eaes_resit_policy DEFAULT 'replace'"],
    ]) {
      await pool.request().query(`
        IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_exam_sessions' AND xtype='U')
        AND NOT EXISTS (
          SELECT * FROM sys.columns
          WHERE Name = N'${col}' AND Object_ID = Object_ID(N'e_assessment_exam_sessions')
        )
        ALTER TABLE e_assessment_exam_sessions ADD ${col} ${ddl}
      `);
    }
    await pool.request().query(`
      IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'e_assessment_exam_sessions') AND name = N'IX_eaes_resit_expiry')
        AND COL_LENGTH(N'e_assessment_exam_sessions', N'resit_expires_at') IS NOT NULL
        CREATE NONCLUSTERED INDEX IX_eaes_resit_expiry ON e_assessment_exam_sessions (resit_expires_at, status)
          INCLUDE (e_assessment_id, student_id) WHERE resit_allowed = 1 AND resit_expires_at IS NOT NULL
    `);

    /* ---------------- e_assessment_question_setters ----------------
       Admin picks, at create/edit time, exactly which teacher(s) are
       allowed to add/edit/delete questions on an assessment — separate
       from e_assessments.teacher_id (whoever's account created the row,
       which for admin-created assessments is the admin's own id and
       isn't a teacher at all). Enforced in addEAssessmentQuestion /
       updateQuestion / deleteQuestion, and used to decide which teachers
       see the assessment on their E-Assessments page. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_question_setters' AND xtype='U')
      CREATE TABLE e_assessment_question_setters (
        id INT IDENTITY(1,1) PRIMARY KEY,
        e_assessment_id INT NOT NULL,
        teacher_id INT NOT NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);

    /* ---------------- e_assessments.questions_deadline ----------------
       Admin-set cutoff for when a teacher can still add/edit questions
       on an assessment. NULL = no deadline (always open), matching prior
       behavior for existing rows. Enforced server-side in
       addEAssessmentQuestion; the frontend also disables the "Add
       Questions" button once this has passed. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessments' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'questions_deadline' AND Object_ID = Object_ID(N'e_assessments')
      )
      ALTER TABLE e_assessments ADD questions_deadline DATETIME NULL
    `);

    /* ---------------- e_assessments.year_of_study ----------------
       Lets ONE assessment target every class in a year of study (1/2/3)
       instead of needing one row per class. NULL (the default, and what
       every pre-existing row has) means "targets exactly its class_id"
       — unchanged old behavior. When set, class_id is still populated
       with one representative class (so every existing query/join that
       reads ea.class_id keeps working for display), but student
       eligibility/notification is decided by Students.yearOfStudy
       matching this value instead of a single class — see
       toggleEAssessmentActive below. Kept as a plain INT (1/2/3) rather
       than a class-name-parsing scheme, since Students.yearOfStudy is
       already the school's authoritative year field. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessments' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'year_of_study' AND Object_ID = Object_ID(N'e_assessments')
      )
      ALTER TABLE e_assessments ADD year_of_study INT NULL
    `);

    /* ---------------- Notifications table ---------------- */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='Notifications' AND xtype='U')
      CREATE TABLE Notifications (
        id INT IDENTITY(1,1) PRIMARY KEY,
        recipientId INT NOT NULL,
        recipientSource NVARCHAR(20) NOT NULL,
        title NVARCHAR(200) NULL,
        message NVARCHAR(MAX) NOT NULL,
        type NVARCHAR(50) NULL,
        isRead BIT NOT NULL DEFAULT 0,
        createdBy INT NULL,
        createdBySource NVARCHAR(20) NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);

    // In case an older/partial "Notifications" table already existed
    // (e.g. only had the columns the old TOP-10 endpoint used),
    // patch in any columns we now depend on.
    const notifColumns = [
      ["recipientId", "INT NULL"],
      ["recipientSource", "NVARCHAR(20) NULL"],
      ["title", "NVARCHAR(200) NULL"],
      ["message", "NVARCHAR(MAX) NULL"],
      ["type", "NVARCHAR(50) NULL"],
      ["isRead", "BIT NOT NULL DEFAULT 0"],
      ["createdBy", "INT NULL"],
      ["createdBySource", "NVARCHAR(20) NULL"],
      // Human-readable name/username of whoever sent this (or NULL for
      // system-generated notifications) — so the recipient's inbox can
      // show "From: Jane Admin" instead of just a source/id pair.
      ["createdByName", "NVARCHAR(200) NULL"],
      ["createdAt", "DATETIME NULL DEFAULT GETDATE()"],
      // When the notification was archived. Set automatically the moment it is
      // marked read (see routes/notifications.js); NULL = still in the inbox.
      ["archivedAt", "DATETIME NULL"],
    ];

    for (const [name, type] of notifColumns) {
      await pool.request().query(`
        IF NOT EXISTS (
          SELECT * FROM sys.columns
          WHERE Name = N'${name}' AND Object_ID = Object_ID(N'Notifications')
        )
        ALTER TABLE Notifications ADD ${name} ${type}
      `);
    }

    // One-time-ish backfill for the "read notifications are archived" feature:
    // anything already read before archivedAt existed goes straight to the
    // archive. Separate batch so archivedAt is resolvable; after the first boot
    // every read sets archivedAt itself, so this matches no rows. Never blocks boot.
    try {
      await pool.request().query(`
        IF EXISTS (SELECT * FROM sys.columns WHERE Name = N'archivedAt' AND Object_ID = Object_ID(N'Notifications'))
        UPDATE Notifications SET archivedAt = ISNULL(createdAt, GETDATE())
        WHERE isRead = 1 AND archivedAt IS NULL
      `);
    } catch (e) {
      console.warn("[ensureSchema] Notifications.archivedAt backfill skipped:", e.message);
    }

    /* ---------------- leave_outs table ---------------- */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='leave_outs' AND xtype='U')
      CREATE TABLE leave_outs (
        id INT IDENTITY(1,1) PRIMARY KEY,
        student_id INT NOT NULL,
        reason NVARCHAR(500) NULL,
        leave_type NVARCHAR(20) NOT NULL DEFAULT 'short_stay',
        request_date DATETIME NULL,
        duration INT NULL DEFAULT 120,
        status NVARCHAR(20) NOT NULL DEFAULT 'pending',
        approved_at DATETIME NULL,
        deny_reason NVARCHAR(500) NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);

    // Add leave_type to a pre-existing leave_outs table that predates
    // the short_stay / long / emergency feature.
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='leave_outs' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'leave_type' AND Object_ID = Object_ID(N'leave_outs')
      )
      ALTER TABLE leave_outs ADD leave_type NVARCHAR(20) NOT NULL CONSTRAINT DF_leave_outs_leave_type DEFAULT 'short_stay'
    `);

    /* ---------------- leave_outs: multi-stage approval workflow ----------------
       Emergency Leave: Student -> Sub-Admin 2 (stage 1) -> Sub-Admin 1 OR Admin
       (final stage). Long-Stay Leave: Student -> Admin only, never touches the
       sub-admin queues. Admin can also "force grant" a leave directly (no
       workflow at all). Every actor identity below is captured at the moment
       of the action (id + source + resolved display name), so notifications
       and history never have to guess who did what. */
    const leaveOutColumns = [
      ["subadmin2_approver_id", "INT NULL"],
      ["subadmin2_approver_source", "NVARCHAR(20) NULL"],
      ["subadmin2_approver_name", "NVARCHAR(200) NULL"],
      ["subadmin2_approved_at", "DATETIME NULL"],

      ["final_approver_id", "INT NULL"],
      ["final_approver_source", "NVARCHAR(20) NULL"],
      ["final_approver_name", "NVARCHAR(200) NULL"],
      ["final_approved_at", "DATETIME NULL"],

      ["rejected_by_id", "INT NULL"],
      ["rejected_by_source", "NVARCHAR(20) NULL"],
      ["rejected_by_name", "NVARCHAR(200) NULL"],
      ["rejected_at", "DATETIME NULL"],
      ["reject_stage", "NVARCHAR(30) NULL"],

      ["is_admin_granted", "BIT NOT NULL CONSTRAINT DF_leave_outs_is_admin_granted DEFAULT 0"],
      ["granted_by_id", "INT NULL"],
      ["granted_by_source", "NVARCHAR(20) NULL"],
      ["granted_by_name", "NVARCHAR(200) NULL"],
      ["granted_at", "DATETIME NULL"],

      ["submitted_by_name", "NVARCHAR(200) NULL"],
      ["end_date", "DATETIME NULL"],

      // Flags a leave that bypassed the entire approval workflow because
      // the student was on the Sub-Admin 2 auto-approve list at submit
      // time — see leave_auto_approve below. subadmin2_approver_name /
      // final_approver_name are still populated (with an "Auto-Approved"
      // label) so the existing ApprovalHistory UI needs no changes; this
      // flag is just for a clear badge on the request itself.
      ["subadmin2_auto_approved", "BIT NOT NULL CONSTRAINT DF_leave_outs_subadmin2_auto_approved DEFAULT 0"],
    ];

    for (const [name, type] of leaveOutColumns) {
      await pool.request().query(`
        IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='leave_outs' AND xtype='U')
        AND NOT EXISTS (
          SELECT * FROM sys.columns
          WHERE Name = N'${name}' AND Object_ID = Object_ID(N'leave_outs')
        )
        ALTER TABLE leave_outs ADD ${name} ${type}
      `);
    }

    /* ---------------- Users.name ----------------
       Display name for admin / sub_admin / sub_admin_2 accounts, used
       any time a notification needs to name the actual authenticated
       account that performed an action (never a role label, never
       hard-coded). Falls back to username wherever this is NULL, so
       existing accounts keep working immediately without needing to be
       edited first. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='Users' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'name' AND Object_ID = Object_ID(N'Users')
      )
      ALTER TABLE Users ADD name NVARCHAR(200) NULL
    `);

    /* ---------------- Notifications.link ----------------
       Optional in-app route the notification should take the user to
       when clicked (e.g. the Leave-out page for a leave-related
       notification). NULL for notifications with nothing to link to. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='Notifications' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'link' AND Object_ID = Object_ID(N'Notifications')
      )
      ALTER TABLE Notifications ADD link NVARCHAR(300) NULL
    `);

    /* ---------------- PortalPageSettings ----------------
       Admin-controlled on/off switch for individual pages inside the
       Student and Teacher portals. Keyed by (portal, page_key) where
       page_key is just that page's route (e.g. "/student/meals") —
       an open key/value store, not a fixed enum, so any page added
       to a portal's nav array in the future is automatically
       controllable here with zero backend changes. A page with no
       row yet is treated as enabled by default (see the route
       handler) — only explicit rows turn a page off. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='PortalPageSettings' AND xtype='U')
      CREATE TABLE PortalPageSettings (
        portal NVARCHAR(20) NOT NULL,
        page_key NVARCHAR(200) NOT NULL,
        enabled BIT NOT NULL DEFAULT 1,
        updated_by_id INT NULL,
        updated_by_name NVARCHAR(200) NULL,
        updated_at DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT PK_PortalPageSettings PRIMARY KEY (portal, page_key)
      )
    `);

    /* ---------------- mustChangePassword (Users / Students / Teachers) ----------------
       Drives the "must change password on next login" flow: set to 1 whenever an
       admin creates an account or resets a password to the default, cleared back
       to 0 the moment that account successfully changes its own password. */
    for (const table of ["Users", "Students", "Teachers"]) {
      await pool.request().query(`
        IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='${table}' AND xtype='U')
        AND NOT EXISTS (
          SELECT * FROM sys.columns
          WHERE Name = N'mustChangePassword' AND Object_ID = Object_ID(N'${table}')
        )
        ALTER TABLE ${table} ADD mustChangePassword BIT NOT NULL CONSTRAINT DF_${table}_mustChangePassword DEFAULT 0
      `);
    }

    /* ---------------- Users.permissions (sub-admin page access) ----------------
       Stores a JSON array of page keys (see backend/utils/pages.js) that a
       "sub_admin" account is allowed to open. NULL/empty for a plain "admin"
       account, which always has full access regardless of this column. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='Users' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'permissions' AND Object_ID = Object_ID(N'Users')
      )
      ALTER TABLE Users ADD permissions NVARCHAR(MAX) NULL
    `);

    /* ---------------- Users.account_template ----------------
       The premade template this account was created from (kitchen, gate,
       tod_office, nurse, counselling, custom, full_admin) — see
       utils/accountTemplates.js. NULL on accounts created before templates. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='Users' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'account_template' AND Object_ID = Object_ID(N'Users')
      )
      ALTER TABLE Users ADD account_template NVARCHAR(50) NULL
    `);

    /* ---------------- Retire the old "staff" role ----------------
       The system used to have a flat "staff" role with no configurable
       access. Any existing accounts of that role become "sub_admin"
       with no pages granted yet — an admin should open Users/Registration
       and assign the pages that account needs. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='Users' AND xtype='U')
      UPDATE Users SET role = 'sub_admin' WHERE LOWER(role) = 'staff'
    `);

    /* ---------------- ScheduledNotifications table ----------------
       Backs the admin "Notifications" broadcast page: pick a set of
       recipients (everyone / all students / all teachers / admins /
       one class / hand-picked accounts), a message, which channels to
       fan it out over (in-app, email, SMS, WhatsApp), and either send
       right away or schedule it for later. A background tick in
       utils/notificationScheduler.js sweeps for due rows. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ScheduledNotifications' AND xtype='U')
      CREATE TABLE ScheduledNotifications (
        id INT IDENTITY(1,1) PRIMARY KEY,
        title NVARCHAR(200) NULL,
        message NVARCHAR(MAX) NOT NULL,
        channels NVARCHAR(200) NOT NULL DEFAULT '["in_app"]',
        recipientType NVARCHAR(30) NOT NULL,
        recipientIds NVARCHAR(MAX) NULL,
        studentClass NVARCHAR(50) NULL,
        scheduledFor DATETIME NULL,
        status NVARCHAR(20) NOT NULL DEFAULT 'pending',
        recipientCount INT NULL,
        resultSummary NVARCHAR(MAX) NULL,
        createdBy INT NULL,
        createdBySource NVARCHAR(20) NULL,
        createdByName NVARCHAR(200) NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE(),
        sentAt DATETIME NULL
      )
    `);

    // Patch createdByName onto a pre-existing ScheduledNotifications table
    // (same reasoning as the Notifications table above — the sender's
    // display name so both the broadcast history and every recipient's
    // in-app notification can show who sent it).
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ScheduledNotifications' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'createdByName' AND Object_ID = Object_ID(N'ScheduledNotifications')
      )
      ALTER TABLE ScheduledNotifications ADD createdByName NVARCHAR(200) NULL
    `);

    /* ---------------- NotificationContacts + DirectSmsLog ----------------
       Back the "Direct SMS" tab on the admin Notifications page:
       NotificationContacts is a small address book for people who have no
       Student/Teacher/User account; DirectSmsLog records every SMS sent
       straight to a typed number or contact (one row per recipient). */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='NotificationContacts' AND xtype='U')
      CREATE TABLE NotificationContacts (
        id INT IDENTITY(1,1) PRIMARY KEY,
        name NVARCHAR(150) NOT NULL,
        phone NVARCHAR(30) NOT NULL,
        note NVARCHAR(300) NULL,
        createdBy INT NULL,
        createdByName NVARCHAR(200) NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='NotificationContacts' AND xtype='U')
      AND NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='UX_NotificationContacts_phone' AND object_id = OBJECT_ID(N'NotificationContacts'))
      CREATE UNIQUE INDEX UX_NotificationContacts_phone ON NotificationContacts (phone)
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='DirectSmsLog' AND xtype='U')
      CREATE TABLE DirectSmsLog (
        id INT IDENTITY(1,1) PRIMARY KEY,
        recipientName NVARCHAR(150) NULL,
        phone NVARCHAR(30) NOT NULL,
        message NVARCHAR(MAX) NOT NULL,
        status NVARCHAR(20) NOT NULL,
        reason NVARCHAR(500) NULL,
        createdBy INT NULL,
        createdByName NVARCHAR(200) NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);

    /* ---------------- NotificationSettings table ----------------
       Single-row table holding the API credentials for the outbound
       notification channels (email/SMTP, SMS + WhatsApp via Twilio),
       so an admin can wire these up from the "Notification Settings"
       config page instead of needing server/.env access. Secret
       columns (passwords/tokens) are only ever written here, never
       read back to the browser in plain text — see
       controllers/notificationSettings.controller.js.
       backend/services/notificationChannels.js falls back to the
       equivalent environment variable whenever a column is NULL, so
       nothing already relying on .env breaks. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='NotificationSettings' AND xtype='U')
      CREATE TABLE NotificationSettings (
        id INT NOT NULL PRIMARY KEY DEFAULT 1,
        emailHost NVARCHAR(200) NULL,
        emailPort INT NULL,
        emailSecure BIT NULL,
        emailUser NVARCHAR(200) NULL,
        emailPassword NVARCHAR(500) NULL,
        emailFrom NVARCHAR(200) NULL,
        twilioAccountSid NVARCHAR(200) NULL,
        twilioAuthToken NVARCHAR(500) NULL,
        twilioSmsFrom NVARCHAR(50) NULL,
        twilioWhatsappFrom NVARCHAR(50) NULL,
        smsProvider NVARCHAR(20) NULL,
        atUsername NVARCHAR(100) NULL,
        atApiKey NVARCHAR(500) NULL,
        atSenderId NVARCHAR(20) NULL,
        atSandbox BIT NULL,
        updatedAt DATETIME NULL,
        updatedByName NVARCHAR(200) NULL,
        CONSTRAINT CK_NotificationSettings_singleton CHECK (id = 1)
      )
    `);

    /* Africa's Talking columns, patched onto a NotificationSettings table
       that already existed before AT support was added. */
    for (const [col, type] of [
      ["smsProvider", "NVARCHAR(20)"],
      ["atUsername", "NVARCHAR(100)"],
      ["atApiKey", "NVARCHAR(500)"],
      ["atSenderId", "NVARCHAR(20)"],
      ["atSandbox", "BIT"],
    ]) {
      await pool.request().query(`
        IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='NotificationSettings' AND xtype='U')
        AND NOT EXISTS (
          SELECT * FROM sys.columns
          WHERE Name = N'${col}' AND Object_ID = Object_ID(N'NotificationSettings')
        )
        ALTER TABLE NotificationSettings ADD ${col} ${type} NULL
      `);
    }

    /* ---------------- Students.photoUrl / Teachers.photoUrl ----------------
       Profile photo, required at registration time for both portals (see
       backend/routes/register.js) and replaceable later from the
       student/teacher's own profile page. Stores the relative URL path
       returned by the photo upload middleware (e.g. /uploads/photos/xyz.jpg),
       not the file itself. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='Students' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'photoUrl' AND Object_ID = Object_ID(N'Students')
      )
      ALTER TABLE Students ADD photoUrl NVARCHAR(500) NULL
    `);

    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='Teachers' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'photoUrl' AND Object_ID = Object_ID(N'Teachers')
      )
      ALTER TABLE Teachers ADD photoUrl NVARCHAR(500) NULL
    `);

    /* ---------------- leave_outs gate-verification columns ----------------
       Once a leave reaches 'approved' or 'admin_granted', the approving
       route generates a one-time gate_code. The Gate page (security desk)
       verifies that code: first scan records exit_time, second scan
       (same code) records reentry_time. gate_status tracks where in that
       cycle the leave currently sits, purely for the Gate report/list —
       the authoritative state is still exit_time/reentry_time being
       null or not. */
    const leaveGateColumns = [
      ["gate_code", "NVARCHAR(12) NULL"],
      ["gate_status", "NVARCHAR(20) NULL"], // 'not_out' | 'out' | 'returned'
      ["exit_time", "DATETIME NULL"],
      ["exit_verified_by_name", "NVARCHAR(200) NULL"],
      ["reentry_time", "DATETIME NULL"],
      ["reentry_verified_by_name", "NVARCHAR(200) NULL"],
      // update 88: overstay notices (services/leaveOut/overstay.js), each sent once
      ["overstay_student_at", "DATETIME NULL"],
      ["overstay_admin_at", "DATETIME NULL"],
      ["overstay_parent_at", "DATETIME NULL"],
      // update 89: manual SMS reminders from the Students outside panel
      ["reminder_count", "INT NULL"],
      ["last_reminder_at", "DATETIME NULL"],
      ["last_reminder_by_name", "NVARCHAR(200) NULL"],
      // update 90: safe pick-up check at the gate (services/gate/pickup.js)
      ["pickup_code_hash", "NVARCHAR(64) NULL"],
      ["pickup_code_sent_at", "DATETIME NULL"],
      ["pickup_code_tries", "INT NULL"],
      ["pickup_method", "NVARCHAR(10) NULL"],
      ["collected_by_name", "NVARCHAR(150) NULL"],
      ["collected_by_id_no", "NVARCHAR(40) NULL"],
      ["collected_by_relation", "NVARCHAR(60) NULL"],
      ["collected_by_phone", "NVARCHAR(30) NULL"],
    ];
    for (const [name, type] of leaveGateColumns) {
      await pool.request().query(`
        IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='leave_outs' AND xtype='U')
        AND NOT EXISTS (
          SELECT * FROM sys.columns
          WHERE Name = N'${name}' AND Object_ID = Object_ID(N'leave_outs')
        )
        ALTER TABLE leave_outs ADD ${name} ${type}
      `);
    }
    /* update 90: Welfare settings (pick-up check, daily summary; services/welfare/settings.js) and the
       gate's visitor log (services/gate/visitors.js). */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='welfare_settings' AND xtype='U')
      CREATE TABLE welfare_settings (
        id INT NOT NULL PRIMARY KEY,
        pickup_mode NVARCHAR(20) NULL,
        summary_on BIT NULL,
        summary_hour INT NULL,
        summary_phones NVARCHAR(200) NULL,
        summary_last_date NVARCHAR(10) NULL,
        updated_at DATETIME NULL,
        updated_by_name NVARCHAR(200) NULL
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='gate_visitors' AND xtype='U')
      CREATE TABLE gate_visitors (
        id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        name NVARCHAR(150) NOT NULL,
        id_no NVARCHAR(40) NULL,
        phone NVARCHAR(30) NULL,
        visiting NVARCHAR(150) NOT NULL,
        purpose NVARCHAR(200) NOT NULL,
        vehicle NVARCHAR(20) NULL,
        badge NVARCHAR(20) NULL,
        people INT NULL,
        time_in DATETIME NOT NULL,
        time_out DATETIME NULL,
        in_by_name NVARCHAR(200) NULL,
        out_by_name NVARCHAR(200) NULL
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'IX_gate_visitors_time_in' AND object_id = OBJECT_ID(QUOTENAME(N'gate_visitors')))
      CREATE INDEX IX_gate_visitors_time_in ON gate_visitors (time_in)
    `);
    /* update 90: THE PARENT PORTAL (services/parents/*, routes/parentPortal.js, routes/parentOffice.js).
       A parent is a guardian phone on the admission record; parent_accounts holds one row per phone that has
       signed in (keyed by the last 9 digits). */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='parent_settings' AND xtype='U')
      CREATE TABLE parent_settings (
        id INT NOT NULL PRIMARY KEY,
        portal_on BIT NULL,
        messages_on BIT NULL,
        leave_approval BIT NULL,
        app_first BIT NULL,
        updated_at DATETIME NULL,
        updated_by_name NVARCHAR(200) NULL
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='parent_accounts' AND xtype='U')
      CREATE TABLE parent_accounts (
        id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        phone9 NVARCHAR(9) NOT NULL,
        name NVARCHAR(150) NULL,
        created_at DATETIME NOT NULL,
        last_seen_at DATETIME NULL,
        notices_seen_at DATETIME NULL,
        revoked_at DATETIME NULL
      )
    `);
    await pool.request().query(`
      IF OBJECT_ID(N'parent_accounts', N'U') IS NOT NULL AND NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'UX_parent_accounts_phone9' AND object_id = OBJECT_ID(QUOTENAME(N'parent_accounts')))
      CREATE UNIQUE INDEX UX_parent_accounts_phone9 ON parent_accounts (phone9)
    `);
    // update 92: parents sign in on the normal sign-in page with their phone + password (services/parents/password.js).
    // password_hash NULL = still the default 1234; must_change = they must choose a new one before anything else.
    for (const [name, type] of [["password_hash", "NVARCHAR(200) NULL"], ["must_change", "BIT NULL"], ["password_set_at", "DATETIME NULL"], ["fail_count", "INT NULL"], ["locked_until", "DATETIME NULL"]]) {
      await pool.request().query(`
        IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='parent_accounts' AND xtype='U')
        AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'${name}' AND Object_ID = Object_ID(N'parent_accounts'))
        ALTER TABLE parent_accounts ADD ${name} ${type}
      `);
    }
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='parent_login_codes' AND xtype='U')
      CREATE TABLE parent_login_codes (
        id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        phone9 NVARCHAR(9) NOT NULL,
        code_hash NVARCHAR(64) NOT NULL,
        sent_at DATETIME NOT NULL,
        tries INT NULL,
        used_at DATETIME NULL,
        purpose NVARCHAR(40) NULL,
        code_plain NVARCHAR(6) NULL
      )
    `);
    // purpose 'leave:<id>' = SMS code to approve / decline that leave. purpose NULL = the old sign-in code (update 90; no longer used
    // since update 92, parents sign in with phone + password). parent_code_students below is no longer written either.
    // code_plain: the sign-in code, kept only until it is used so the child's account can show it (never for leave codes).
    for (const [name, type] of [["purpose", "NVARCHAR(40) NULL"], ["code_plain", "NVARCHAR(6) NULL"]]) {
      await pool.request().query(`
        IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='parent_login_codes' AND xtype='U')
        AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'${name}' AND Object_ID = Object_ID(N'parent_login_codes'))
        ALTER TABLE parent_login_codes ADD ${name} ${type}
      `);
    }
    // Which children's student accounts show a parent's sign-in code.
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='parent_code_students' AND xtype='U')
      CREATE TABLE parent_code_students (
        id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        code_id INT NOT NULL,
        student_id INT NOT NULL,
        parent_label NVARCHAR(200) NULL,
        created_at DATETIME NOT NULL DEFAULT GETDATE(),
        hidden_at DATETIME NULL
      )
    `);
    await pool.request().query(`
      IF OBJECT_ID(N'parent_code_students', N'U') IS NOT NULL AND NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'IX_parent_code_students_student' AND object_id = OBJECT_ID(QUOTENAME(N'parent_code_students')))
      CREATE INDEX IX_parent_code_students_student ON parent_code_students (student_id, id)
    `);
    await pool.request().query(`
      IF OBJECT_ID(N'parent_login_codes', N'U') IS NOT NULL AND NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'IX_parent_login_codes_phone9' AND object_id = OBJECT_ID(QUOTENAME(N'parent_login_codes')))
      CREATE INDEX IX_parent_login_codes_phone9 ON parent_login_codes (phone9, id)
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='parent_notices' AND xtype='U')
      CREATE TABLE parent_notices (
        id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        title NVARCHAR(150) NOT NULL,
        body NVARCHAR(MAX) NOT NULL,
        audience NVARCHAR(10) NOT NULL,
        class_name NVARCHAR(100) NULL,
        created_at DATETIME NOT NULL,
        created_by_name NVARCHAR(200) NULL,
        sms_sent INT NULL,
        deleted_at DATETIME NULL
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='parent_threads' AND xtype='U')
      CREATE TABLE parent_threads (
        id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        parent_id INT NOT NULL,
        student_id INT NOT NULL,
        topic NVARCHAR(20) NOT NULL,
        class_name NVARCHAR(100) NULL,
        subject NVARCHAR(150) NULL,
        status NVARCHAR(10) NOT NULL,
        created_at DATETIME NOT NULL,
        last_at DATETIME NOT NULL,
        staff_unread BIT NULL,
        parent_unread BIT NULL
      )
    `);
    await pool.request().query(`
      IF OBJECT_ID(N'parent_threads', N'U') IS NOT NULL AND NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'IX_parent_threads_parent' AND object_id = OBJECT_ID(QUOTENAME(N'parent_threads')))
      CREATE INDEX IX_parent_threads_parent ON parent_threads (parent_id, last_at)
    `);
    await pool.request().query(`
      IF OBJECT_ID(N'parent_threads', N'U') IS NOT NULL AND NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'IX_parent_threads_last' AND object_id = OBJECT_ID(QUOTENAME(N'parent_threads')))
      CREATE INDEX IX_parent_threads_last ON parent_threads (last_at)
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='parent_thread_messages' AND xtype='U')
      CREATE TABLE parent_thread_messages (
        id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        thread_id INT NOT NULL,
        sender NVARCHAR(10) NOT NULL,
        sender_name NVARCHAR(150) NULL,
        body NVARCHAR(MAX) NOT NULL,
        created_at DATETIME NOT NULL
      )
    `);
    await pool.request().query(`
      IF OBJECT_ID(N'parent_thread_messages', N'U') IS NOT NULL AND NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'IX_parent_thread_messages_thread' AND object_id = OBJECT_ID(QUOTENAME(N'parent_thread_messages')))
      CREATE INDEX IX_parent_thread_messages_thread ON parent_thread_messages (thread_id, id)
    `);
    // The parent's say on a long-stay leave (status pending_parent → pending_admin / rejected).
    for (const [name, type] of [
      ["parent_decision", "NVARCHAR(10) NULL"],
      ["parent_decided_at", "DATETIME NULL"],
      ["parent_decision_by", "NVARCHAR(150) NULL"],
      ["parent_note", "NVARCHAR(300) NULL"],
    ]) {
      await pool.request().query(`
        IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='leave_outs' AND xtype='U')
        AND NOT EXISTS (
          SELECT * FROM sys.columns
          WHERE Name = N'${name}' AND Object_ID = Object_ID(N'leave_outs')
        )
        ALTER TABLE leave_outs ADD ${name} ${type}
      `);
    }
    /* update 89: WhatsApp numbers for a student and their parent, set from the Students outside panel
       (services/leaveOut/outside.js). Used for "Chat on WhatsApp" links; one row per student. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='student_whatsapp' AND xtype='U')
      CREATE TABLE student_whatsapp (
        student_id INT NOT NULL PRIMARY KEY,
        student_number NVARCHAR(30) NULL,
        parent_number NVARCHAR(30) NULL,
        parent_label NVARCHAR(60) NULL,
        updated_at DATETIME NULL,
        updated_by_name NVARCHAR(200) NULL
      )
    `);
    /* update 91: discipline, counselling and the sick bay (services/care/schema.js). */
    await require("../services/care/schema").ensureCareSchema(pool);
    /* update 93: the library and stores & assets (services/library/schema.js, services/stores/schema.js). */
    await require("../services/library/schema").ensureLibrarySchema(pool);
    await require("../services/stores/schema").ensureStoresSchema(pool);
    /* update 95: ID cards (services/idcards/schema.js). */
    await require("../services/idcards/schema").ensureIdCardSchema(pool);
    /* update 88: a leave whose student was scanned back in is finished ('returned'). Before this the
       gate only wrote reentry_time and the leave kept showing as an active permit. Closes the old ones;
       touches nothing once they are all closed. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='leave_outs' AND xtype='U')
      UPDATE leave_outs SET status = 'returned', gate_status = 'returned'
      WHERE reentry_time IS NOT NULL AND status IN ('approved','admin_granted','expired')
    `);

    /* ---------------- leave_outs code-verification columns (Sub-Admin 1 gate) ----------------
       gate_code is now generated the moment a leave is SUBMITTED, not
       just on approval (see leaveOutRoutes.js) — the student hands that
       same code to Sub-Admin 1 in person. Sub-Admin 1 can't see a
       request's reason or act on it until they've entered the correct
       code via PUT /:id/verify-code, which flips code_verified to 1
       permanently for that one request. Admin is never subject to this
       gate (GET / never redacts anything for admin), and once verified
       a request stays unlocked — there's no need to re-enter the code. */
    const leaveCodeGateColumns = [
      ["code_verified", "BIT NOT NULL CONSTRAINT DF_leave_outs_code_verified DEFAULT 0"],
      ["code_verified_by_name", "NVARCHAR(200) NULL"],
      ["code_verified_at", "DATETIME NULL"],
    ];
    for (const [name, type] of leaveCodeGateColumns) {
      await pool.request().query(`
        IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='leave_outs' AND xtype='U')
        AND NOT EXISTS (
          SELECT * FROM sys.columns
          WHERE Name = N'${name}' AND Object_ID = Object_ID(N'leave_outs')
        )
        ALTER TABLE leave_outs ADD ${name} ${type}
      `);
    }

    /* ---------------- meal_daily_codes table ----------------
       3 single-use codes generated per student per calendar day
       (breakfast/lunch/supper), shown on the student's meal card page
       and typed in at the Kitchen page to verify + decrement the
       student's meal_cards balance. A code can never be reused once
       usedAt is set, and is unique across ALL students for that day so
       kitchen staff can verify by code alone without also needing to
       know whose it is. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='meal_daily_codes' AND xtype='U')
      CREATE TABLE meal_daily_codes (
        id INT IDENTITY(1,1) PRIMARY KEY,
        student_id INT NOT NULL,
        meal_card_id INT NULL,
        slot NVARCHAR(20) NOT NULL,
        code NVARCHAR(10) NOT NULL,
        code_date DATE NOT NULL,
        usedAt DATETIME NULL,
        usedByName NVARCHAR(200) NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT UQ_meal_daily_codes_student_day_slot UNIQUE (student_id, code_date, slot)
      )
    `);

    /* ---------------- leave_auto_approve table ----------------
       Sub-Admin 2's pre-approved list (Admin can manage it too). A
       student_id in this table has any Emergency Leave they submit
       bypass the entire approval workflow — created already fully
       'approved', gate code active immediately, no manual step
       needed from Sub-Admin 2, Sub-Admin 1, or Admin. See
       leaveOutRoutes.js for where this is read/written. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='leave_auto_approve' AND xtype='U')
      CREATE TABLE leave_auto_approve (
        id INT IDENTITY(1,1) PRIMARY KEY,
        student_id INT NOT NULL,
        added_by_id INT NULL,
        added_by_name NVARCHAR(200) NULL,
        added_at DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT UQ_leave_auto_approve_student UNIQUE (student_id)
      )
    `);

    /* ---------------- teacher_account_roles + duty roster ----------------
       Extra premade roles held ON a teacher's own login (no separate
       account): one row per teacher + template, with its own page subset.
       The duty roster puts a small team on duty for a whole week plus week
       supervisors; a teacher inside their roster week gains the TOD role
       automatically (services/staffRoles/service.js). */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='teacher_account_roles' AND xtype='U')
      CREATE TABLE teacher_account_roles (
        id INT IDENTITY(1,1) PRIMARY KEY,
        teacher_id INT NOT NULL,
        template_key NVARCHAR(50) NOT NULL,
        pages_json NVARCHAR(MAX) NULL,
        starts_on DATE NULL,
        ends_on DATE NULL,
        is_active BIT NOT NULL DEFAULT 1,
        assigned_by_id INT NULL,
        assigned_by_name NVARCHAR(200) NULL,
        created_at DATETIME NOT NULL DEFAULT GETDATE(),
        updated_at DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT UQ_teacher_account_roles_teacher_template UNIQUE (teacher_id, template_key)
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='duty_roster_weeks' AND xtype='U')
      CREATE TABLE duty_roster_weeks (
        id INT IDENTITY(1,1) PRIMARY KEY,
        week_start DATE NOT NULL,
        week_end DATE NOT NULL,
        created_by_id INT NULL,
        created_by_name NVARCHAR(200) NULL,
        created_at DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT UQ_duty_roster_weeks_start UNIQUE (week_start)
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='duty_roster_assignments' AND xtype='U')
      CREATE TABLE duty_roster_assignments (
        id INT IDENTITY(1,1) PRIMARY KEY,
        week_id INT NOT NULL,
        teacher_id INT NOT NULL,
        teacher_name NVARCHAR(200) NULL,
        staff_id NVARCHAR(50) NULL,
        subject NVARCHAR(200) NULL,
        role_type NVARCHAR(20) NOT NULL,
        sort_order INT NOT NULL DEFAULT 0,
        created_at DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);

    /* ---------------- live_broadcasts + live_nominations ----------------
       Live event streaming: nominated teachers/students broadcast (the
       browser records short chunks that are uploaded here), everyone
       signed in watches. Segments live on disk under
       uploads/<tenant>/livestreams/<broadcast id>/; the row is the index. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='live_broadcasts' AND xtype='U')
      CREATE TABLE live_broadcasts (
        id INT IDENTITY(1,1) PRIMARY KEY,
        title NVARCHAR(200) NOT NULL,
        host_source NVARCHAR(20) NOT NULL,
        host_id INT NOT NULL,
        host_name NVARCHAR(200) NULL,
        status NVARCHAR(20) NOT NULL DEFAULT 'live',
        mime NVARCHAR(120) NULL,
        segment_count INT NOT NULL DEFAULT 0,
        created_at DATETIME NOT NULL DEFAULT GETDATE(),
        ended_at DATETIME NULL
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='live_nominations' AND xtype='U')
      CREATE TABLE live_nominations (
        id INT IDENTITY(1,1) PRIMARY KEY,
        user_source NVARCHAR(20) NOT NULL,
        user_id INT NOT NULL,
        user_name NVARCHAR(200) NULL,
        is_active BIT NOT NULL DEFAULT 1,
        nominated_by_name NVARCHAR(200) NULL,
        created_at DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT UQ_live_nominations_user UNIQUE (user_source, user_id)
      )
    `);

    /* ---------------- Students.profileCompleted ----------------
       Drives the "complete your profile" step shown right after a
       student's first (forced) password change — see
       ForcePasswordChange.jsx and CompleteProfile.jsx on the
       frontend. Set to 1 the moment PUT /api/student/profile is
       saved successfully.

       Backfill on first creation of the column: any student who has
       *already* changed their password (mustChangePassword = 0) is
       treated as already onboarded, so existing/active students are
       never suddenly interrupted by this new step — only brand-new
       accounts (mustChangePassword still 1, meaning they've never
       even logged in yet) start with profileCompleted = 0. */
    const studentsTableExists = await pool.request().query(`
      SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='Students' AND xtype='U'
    `);

    if (studentsTableExists.recordset.length > 0) {
      const hasProfileCompleted = await pool.request().query(`
        SELECT * FROM sys.columns
        WHERE Name = N'profileCompleted' AND Object_ID = Object_ID(N'Students')
      `);

      if (hasProfileCompleted.recordset.length === 0) {
        await pool.request().query(`
          ALTER TABLE Students ADD profileCompleted BIT NOT NULL CONSTRAINT DF_Students_profileCompleted DEFAULT 0
        `);

        await pool.request().query(`
          UPDATE Students SET profileCompleted = 1 WHERE mustChangePassword = 0
        `);
      }
    }

    /* ---------------- student_profile_change_requests table ----------------
       After a student's very first profile save (right after their
       forced password change), every later edit is queued here for
       admin approval instead of being applied immediately — see
       backend/routes/profileChangeRequests.js and
       PUT /api/student/profile's profileCompleted check. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='student_profile_change_requests' AND xtype='U')
      CREATE TABLE student_profile_change_requests (
        id INT IDENTITY(1,1) PRIMARY KEY,
        student_id INT NOT NULL,
        requested_studentClass NVARCHAR(100) NULL,
        requested_gender NVARCHAR(20) NULL,
        requested_email NVARCHAR(200) NULL,
        requested_phone NVARCHAR(30) NULL,
        requested_assessmentNumber NVARCHAR(100) NULL,
        status NVARCHAR(20) NOT NULL DEFAULT 'pending',
        requested_at DATETIME NOT NULL DEFAULT GETDATE(),
        reviewed_by_id INT NULL,
        reviewed_by_name NVARCHAR(200) NULL,
        reviewed_at DATETIME NULL,
        rejection_reason NVARCHAR(500) NULL
      )
    `);

    /* ---------------- website_content table ----------------
       Backs the public marketing website's editable sections (see
       routes/website.js + frontend Website.jsx admin page). One row
       per named section ("hero", "announcements", "principal",
       "stats", "milestones", "news", "testimonials", "faqs"); the
       actual content is stored as a JSON blob per row so new fields
       can be added on either side without a migration. Seeded with
       the same defaults the public site ships with, so the site
       renders identically before an admin ever touches this page. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='website_content' AND xtype='U')
      CREATE TABLE website_content (
        id INT IDENTITY(1,1) PRIMARY KEY,
        section_key NVARCHAR(50) NOT NULL UNIQUE,
        content_json NVARCHAR(MAX) NOT NULL,
        updated_by_id INT NULL,
        updated_by_name NVARCHAR(200) NULL,
        updated_at DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);

    /* ---------------- website_content_history ----------------
       Version history + audit trail for the website CMS (master
       instructions §49/§50): every successful save of a section
       appends a snapshot here, in addition to updating the live row
       in website_content above. Lets an admin see who changed a
       section and when, and roll back to an earlier version. Never
       pruned automatically — see the trim step in the PUT handler
       for how it's kept bounded per section instead. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='website_content_history' AND xtype='U')
      CREATE TABLE website_content_history (
        id INT IDENTITY(1,1) PRIMARY KEY,
        section_key NVARCHAR(50) NOT NULL,
        content_json NVARCHAR(MAX) NOT NULL,
        updated_by_id INT NULL,
        updated_by_name NVARCHAR(200) NULL,
        updated_at DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name='IX_website_content_history_section')
      CREATE INDEX IX_website_content_history_section ON website_content_history (section_key, updated_at DESC)
    `);

    const websiteDefaults = {
      announcements: [
        "2027 intake applications are now open — apply before 15 September",
        "Founders' Day & Graduation Ceremony holds 14 November 2026",
        "New ICT Resource Centre now open to all students",
      ],
      hero: {
        kicker: "Karibu — welcome to Asumbi",
        eyebrow: "Asumbi Teachers Training College · Est. 1968",
        headline: "Forming the teachers\nwho form the nation.",
        subtitle:
          "A rigorous, faith-rooted college in Homa Bay County preparing Kenya's next generation of primary and ECDE teachers — in classroom craft, character, and calling.",
        backgroundImage: null,
      },
      principal: {
        name: "Dr. [Principal's Name]",
        title: "Principal, Asumbi Teachers Training College · PhD Education Administration",
        yearsLabel: "15 yrs",
        quote: "We do not simply teach subjects. We form teachers.",
        photo: null,
        bio: [
          "Welcome to Asumbi Teachers Training College. For over five decades, this institution has held to one conviction: that the quality of a nation's classrooms depends entirely on the quality of its teachers' preparation. Every tutor, every timetable, and every teaching-practice placement here is built around that conviction.",
          "Our graduates leave not only with sound pedagogical technique, but with the discipline, empathy, and moral seriousness that the profession demands. I invite you to explore what we do, visit our campus, and consider joining a college that takes the formation of teachers as seriously as you do.",
        ],
      },
      stats: [
        { label: "Years Forming Teachers", value: 58 },
        { label: "Students in Training", value: 1400 },
        { label: "Graduates Serving Kenya", value: 6200 },
        { label: "Teaching & Support Staff", value: 74 },
        { label: "Academic Departments", value: 9 },
      ],
      milestones: [
        { year: "1968", text: "Founded by the Diocese of Homa Bay as a teacher-training centre for the region." },
        { year: "1985", text: "Awarded full Teachers Training College status by the Ministry of Education." },
        { year: "2003", text: "Introduced the Diploma in Teacher Education alongside the founding Certificate track." },
        { year: "2015", text: "Opened the ICT Resource Centre, bringing digital pedagogy into every department." },
        { year: "2021", text: "Introduced the Certificate in Early Childhood Development & Education (ECDE)." },
        { year: "2024", text: "TVETA accreditation renewed following an institutional quality audit." },
        { year: "2026", text: "Over 6,200 graduates now teaching in classrooms across Kenya.", current: true },
      ],
      news: [
        {
          slug: "2027-intake-applications-now-open",
          tag: "Admissions",
          tagColor: "maroon",
          title: "2027 intake applications now open",
          excerpt: "Prospective students can now apply for the Diploma in Teacher Education and Certificate in ECDE for the January 2027 intake.",
          body: "Prospective students can now apply for the Diploma in Teacher Education and Certificate in ECDE for the January 2027 intake. See the Admissions page for entry requirements and how to reach the official admissions channel.",
          date: "24 July 2026",
          image: null,
        },
        {
          slug: "founders-day-graduation-set-for-november",
          tag: "Events",
          tagColor: "green",
          title: "Founders' Day & graduation set for November",
          excerpt: "The College will mark 58 years of service alongside this year's graduating class on 14 November 2026.",
          body: "The College will mark 58 years of service alongside this year's graduating class on 14 November 2026. Further details on the programme of events will be published closer to the date.",
          date: "18 July 2026",
          image: null,
        },
        {
          slug: "new-ict-resource-centre-now-open",
          tag: "Facilities",
          tagColor: "gold",
          title: "New ICT Resource Centre now open",
          excerpt: "A fully equipped computer lab and digital learning space is now available to all students and staff.",
          body: "A fully equipped computer lab and digital learning space is now available to all students and staff, supporting digital literacy and ICT integration across every department.",
          date: "2 July 2026",
          image: null,
        },
      ],
      testimonials: [
        {
          initials: "GA",
          quote: "Teaching practice at Asumbi wasn't a formality — it's where I actually learned to run a classroom. I walked into my first posting already confident.",
          name: "Grace A.",
          detail: "Diploma in Teacher Education, 2022",
          photo: null,
        },
        {
          initials: "BO",
          quote: "The tutors know your name and your weaknesses, and they don't let you graduate until both are addressed. That is rare, and it matters.",
          name: "Brian O.",
          detail: "Diploma in Teacher Education, 2021",
          photo: null,
        },
        {
          initials: "FM",
          quote: "I came in unsure if teaching was really for me. I left certain of it, and with the classroom management skills to prove it.",
          name: "Faith M.",
          detail: "Certificate in ECDE, 2023",
          photo: null,
        },
      ],
      faqs: [
        {
          q: "What qualifications do I need to apply?",
          a: "A minimum KCSE mean grade of C- (minus) for the Diploma programme, or D+ for Certificate programmes, meeting the specific subject requirements listed on our Admissions page.",
        },
        {
          q: "When does the next intake begin?",
          a: "Our next intake begins in January 2027. Applications close on 15 September 2026, and early application is strongly encouraged as placements are limited.",
        },
        {
          q: "Is accommodation available on campus?",
          a: "Yes. On-campus hostels are available for both male and female students on a first-come, first-served basis, with day-scholar options also available.",
        },
        {
          q: "How long is the teaching practice placement?",
          a: "Teaching practice runs for 12 weeks in a supervised primary school placement, with a tutor visiting and assessing each student multiple times during the term.",
        },
      ],
      accreditations: [
        "TVETA Accredited",
        "Ministry of Education Registered",
        "Sponsored by the Diocese of Homa Bay",
        "KNEC Examination Centre",
      ],
      // All 9 departments in one list — the homepage preview shows the
      // first 6, the full Academics page shows all 9. Editing here
      // updates both.
      departments: [
        { index: "01", slug: "languages-literature", name: "Languages & Literature", description: "English and Kiswahili methodology, literature, and communication skills for the primary classroom.", overview: "English and Kiswahili methodology, literature, and communication skills for the primary classroom." },
        { index: "02", slug: "sciences-mathematics", name: "Sciences & Mathematics", description: "Integrated science, mathematics pedagogy, and practical laboratory-based teaching methods.", overview: "Integrated science, mathematics pedagogy, and practical laboratory-based teaching methods." },
        { index: "03", slug: "education-foundations", name: "Education Foundations", description: "Educational psychology, philosophy, curriculum studies, and professional ethics.", overview: "Educational psychology, philosophy, curriculum studies, and professional ethics." },
        { index: "04", slug: "ict-innovation", name: "ICT & Innovation", description: "Digital literacy, ICT integration in teaching, and modern classroom technology.", overview: "Digital literacy, ICT integration in teaching, and modern classroom technology." },
        { index: "05", slug: "home-science-creative-arts", name: "Home Science & Creative Arts", description: "Practical life skills, art, music, and creative pedagogy for holistic learner development.", overview: "Practical life skills, art, music, and creative pedagogy for holistic learner development." },
        { index: "06", slug: "guidance-counseling", name: "Guidance & Counseling", description: "Learner support, pastoral care methods, and counseling skills for the classroom teacher.", overview: "Learner support, pastoral care methods, and counseling skills for the classroom teacher." },
        { index: "07", slug: "physical-education", name: "Physical Education", description: "Sports pedagogy, games coaching, and health education for the primary curriculum.", overview: "Sports pedagogy, games coaching, and health education for the primary curriculum." },
        { index: "08", slug: "library-information-science", name: "Library & Information Science", description: "Information literacy and library-based learning support for trainee teachers.", overview: "Information literacy and library-based learning support for trainee teachers." },
        { index: "09", slug: "student-affairs-administration", name: "Student Affairs & Administration", description: "Pastoral care, discipline, and welfare structures supporting student life.", overview: "Pastoral care, discipline, and welfare structures supporting student life." },
      ],
      academicsIntro: {
        kicker: "Academic Excellence",
        heading: "Departments built around the classroom",
        intro: "Every department exists to answer one question: what does a first-year teacher actually need on day one in front of a class?",
      },
      quickLinks: [
        { icon: "Compass", title: "Our Vision", text: "To be a centre of excellence in teacher education, recognised nationally for the quality, character, and competence of its graduates.", linkHref: "", linkLabel: "" },
        { icon: "FileText", title: "Our Mission", text: "To train, mentor, and form competent, ethical, and reflective teachers equipped to serve Kenya's learners with skill and integrity.", linkHref: "", linkLabel: "" },
        { icon: "Users", title: "Principal's Office", text: "A message on our history, our standards, and where the College is headed next.", linkHref: "/about#principal", linkLabel: "Read the message" },
      ],
      whyUs: {
        kicker: "Why Asumbi TTC",
        heading: "What sets our formation apart",
        items: [
          { num: "58", title: "Years of consistent formation", text: "A long, unbroken record of preparing teachers for Kenyan classrooms since 1968." },
          { num: "12", title: "Weeks of supervised teaching practice", text: "Real classroom placements with structured supervision, not simulated practice alone." },
          { num: "1:14", title: "Tutor-to-student ratio", text: "Small enough that no student passes through unnoticed or unmentored." },
          { num: "92%", title: "Graduate placement rate", text: "Most graduates are teaching within a year of completing the programme." },
        ],
      },
      gallery: [
        { label: "Campus aerial view", image: null, tall: true, video: null },
        { label: "Teaching practice session", image: null, tall: false, video: null },
        { label: "Library reading hall", image: null, tall: false, video: null },
        { label: "Graduation ceremony", image: null, tall: true, video: null },
        { label: "ICT resource centre", image: null, tall: false, video: null },
        { label: "Student sports day", image: null, tall: false, video: null },
      ],
      partners: ["Ministry of Education", "TSC Kenya", "Diocese of Homa Bay", "KICD", "TVETA", "County Government"],
      visit: {
        kicker: "Plan Your Visit",
        heading: "Come see the campus for yourself",
        intro: "Prospective students and parents are welcome on campus on weekdays — no appointment needed for a walking tour, though booking ahead means a tutor can meet you.",
        mapImage: null,
      },
      finalCta: {
        kicker: "2027 Intake Now Open",
        heading: "Your classroom is waiting for you to be ready for it.",
        // "Prospective Students", not "Apply Now" — Asumbi doesn't
        // process applications directly (see admissionsExternal).
        primaryLabel: "Prospective Students",
        secondaryLabel: "Visit Campus",
      },
      // Shared by the Header (logo/name) and Footer (address/contact/social)
      // so both stay in sync from one place instead of duplicated fields.
      siteMeta: {
        schoolName: "Asumbi TTC",
        tagline: "Teachers Training College",
        logoUrl: null,
        addressLine1: "Asumbi Teachers Training College, Asumbi, Homa Bay County, Kenya",
        addressLine2: "P.O. Box 000, Homa Bay County, Kenya",
        officeHours: "Monday – Friday, 8:00 AM – 5:00 PM",
        phone: "+254 700 000 000",
        email: "info@asumbittc.ac.ke",
        copyrightText: "© 2026 Asumbi Teachers Training College. All rights reserved.",
        socialLinks: [
          { platform: "F", url: "#" },
          { platform: "X", url: "#" },
          { platform: "Y", url: "#" },
          { platform: "I", url: "#" },
        ],
      },
      aboutIntro: {
        visionHeading: "Our Vision",
        visionText: "To be a centre of excellence in teacher education, recognised nationally for the quality, character, and competence of its graduates.",
        missionHeading: "Our Mission",
        missionText: "To train, mentor, and form competent, ethical, and reflective teachers equipped to serve Kenya's learners with skill and integrity.",
      },
      coreValues: [
        { title: "Integrity", text: "We hold ourselves and our students to a consistent standard of honesty and professional ethics." },
        { title: "Excellence", text: "We pursue rigorous academic and pedagogical standards in everything we teach." },
        { title: "Service", text: "We form teachers who see the classroom as a place of vocation, not just employment." },
        { title: "Community", text: "We build a close-knit college where staff and students know and support one another." },
      ],
      // Deliberately informational, not transactional — Asumbi does not
      // process applications directly (see admissionsExternal below).
      // No "submit application" / "pay application fee" steps here.
      admissionSteps: [
        { step: "1", title: "Check requirements", text: "Confirm your KCSE grade meets the minimum for your chosen programme." },
        { step: "2", title: "Prepare your documents", text: "Gather your KCSE certificate, result slip, ID/birth certificate, and passport photos ahead of applying." },
        { step: "3", title: "Apply through the official channel", text: "Applications and placement are handled by the relevant official admissions authority — use the link below to apply." },
        { step: "4", title: "Await your admission outcome", text: "Successful applicants receive an official admission letter with reporting date from the admissions authority." },
      ],
      admissionRequirements: [
        "Diploma in Teacher Education: KCSE mean grade C- (minus) or above",
        "Certificate in ECDE: KCSE mean grade D+ (plus) or above",
        "Certified copies of KCSE certificate and result slip",
        "National ID or birth certificate",
        "Two passport-size photographs",
        "Completed medical examination form",
      ],
      programmes: [
        {
          slug: "diploma-in-teacher-education",
          name: "Diploma in Teacher Education",
          duration: "2 years",
          entry: "KCSE mean grade C- (minus)",
          overview: "A two-year programme preparing primary-school teachers in classroom craft, pedagogy, and professional practice.",
          subjects: "",
          careerPathways: "",
          entryRequirements: "KCSE mean grade C- (minus) or above",
        },
        {
          slug: "certificate-in-ecde",
          name: "Certificate in ECDE",
          duration: "2 years",
          entry: "KCSE mean grade D+ (plus)",
          overview: "A two-year programme in Early Childhood Development & Education, preparing teachers for the pre-primary classroom.",
          subjects: "",
          careerPathways: "",
          entryRequirements: "KCSE mean grade D+ (plus) or above",
        },
        {
          slug: "teaching-practice",
          name: "Teaching Practice",
          duration: "12 weeks (embedded)",
          entry: "Enrolled Diploma/Certificate students",
          overview: "A supervised classroom placement embedded within the Diploma and Certificate programmes.",
          subjects: "",
          careerPathways: "",
          entryRequirements: "Enrolled Diploma/Certificate students",
        },
        {
          slug: "professional-development-short-courses",
          name: "Professional Development (Short Courses)",
          duration: "1–4 weeks",
          entry: "Serving teachers, open enrolment",
          overview: "Short, focused courses for serving teachers looking to update their classroom skills.",
          subjects: "",
          careerPathways: "",
          entryRequirements: "Open enrolment for serving teachers",
        },
      ],
      // One eyebrow/title/lead/background per inner page's banner (PageHero).
      // background is optional (null by default) and accepts either a photo
      // or a short video clip — same upload pipeline as every other media
      // field on this page (see middleware/websitePhotoUpload.js).
      pageHeroes: {
        about: { eyebrow: "About Asumbi TTC", title: "Fifty-eight years of forming teachers with purpose", lead: "A faith-rooted institution in Homa Bay County, built on one conviction: the quality of a nation's classrooms depends on the quality of its teachers' preparation.", background: null },
        academics: { eyebrow: "Academics", title: "Nine departments, one classroom-first standard", lead: "Every course of study is built around what a first-year teacher actually needs on day one in front of a class.", background: null },
        admissions: { eyebrow: "2027 Intake Now Open", title: "Start your journey to becoming a teacher", lead: "Applications for the January 2027 intake close on 15 September 2026. Early application is strongly encouraged.", background: null },
        contact: { eyebrow: "Contact Us", title: "We'd love to hear from you", lead: "", background: null },
        news: { eyebrow: "News & Events", title: "What's happening at Asumbi TTC", lead: "", background: null },
        programmes: { eyebrow: "Academic Programmes", title: "Choose your path", lead: "Every course of study is built around what a first-year teacher actually needs on day one in front of a class.", background: null },
        departments: { eyebrow: "Academic Departments", title: "Nine departments, one classroom-first standard", lead: "Every department exists to answer one question: what does a first-year teacher actually need on day one in front of a class?", background: null },
        gallery: { eyebrow: "Campus Life", title: "Campus Gallery", lead: "A look at life on campus — teaching practice, facilities, and student activities.", background: null },
        events: { eyebrow: "Events", title: "What's on at Asumbi TTC", lead: "Upcoming college events, ceremonies, and open days.", background: null },
        downloads: { eyebrow: "Resources", title: "Downloads & Documents", lead: "Prospectuses, forms, policies, and other official documents.", background: null },
        leadership: { eyebrow: "Leadership", title: "College Leadership", lead: "The people leading Asumbi Teachers Training College.", background: null },
        faqs: { eyebrow: "Common Questions", title: "Frequently Asked Questions", lead: "", background: null },
      },
      // Empty by default — real, dated events are entered by an admin
      // rather than fabricated. The public Events page simply shows
      // nothing until one is added.
      events: [],
      // Asumbi does not process applications directly (see master
      // instructions). `url` starts blank rather than pointing at an
      // invented admissions body — the Admissions page hides the
      // button (shows only the note) until an admin sets a real URL.
      admissionsExternal: {
        url: "",
        label: "Official Admissions Information",
        note: "Applications and placement are handled through the relevant official admissions authority. Please use the official admissions channel for current application and placement information.",
      },
      // Both empty by default — real files/profiles are added by an
      // admin rather than fabricated.
      downloads: [],
      leadership: [],
      // Department teaching staff — kept as its own flat section
      // (rather than nested inside each department) so each profile
      // can have its own photo; `department` matches a department's
      // name to group them on that department's page.
      staff: [],
      // Which of the presets in asumbi-website-main/lib/theme-presets.ts
      // is currently applied to the public site. "default" is the
      // original Maroon & Gold look — the admin's Theme editor's
      // "Reset to Default" button just writes this value back.
      theme: { presetKey: "default" },
    };

    // Same tenant gate as SchoolSettings above: this entire block is
    // Asumbi's actual public-website copy (hero text, testimonials,
    // contact details, etc.), so it's only meaningful — and only
    // seeded — for the "default" tenant. A new tenant gets no
    // website_content rows at all rather than inheriting Asumbi's
    // marketing copy; the website_content additive-migration step
    // further below safely no-ops on a tenant with no rows yet
    // (it only patches existing rows, never creates new ones), so
    // nothing else needs to change to keep this scoped correctly.
    if (isDefaultTenant) {
      for (const [sectionKey, defaultContent] of Object.entries(websiteDefaults)) {
        await pool.request()
          .input("sectionKey", sql.NVarChar, sectionKey)
          .input("contentJson", sql.NVarChar(sql.MAX), JSON.stringify(defaultContent))
          .query(`
            IF NOT EXISTS (SELECT 1 FROM website_content WHERE section_key = @sectionKey)
            INSERT INTO website_content (section_key, content_json, updated_by_name, updated_at)
            VALUES (@sectionKey, @contentJson, 'System (default)', GETDATE())
          `);
      }
    }

    /* ---------------- website_content additive migration ----------------
       "programmes", "departments" and "news" gained new fields (slug,
       overview, subjects, careerPathways, entryRequirements, body) for
       the detail pages. The seed loop above only inserts a section that
       doesn't exist at all — a DB that already had these sections from
       before keeps its old shape forever otherwise. This patches ONLY
       the missing keys onto each existing item, so anything an admin
       already edited is left exactly as they left it. Runs every boot
       but is a no-op once every row has caught up. */
    const slugify = (s) =>
      String(s || "").toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");

    const patchMissingFields = async (sectionKey, defaultsFor) => {
      try {
        const existing = await pool.request()
          .input("sectionKey", sql.NVarChar, sectionKey)
          .query(`SELECT content_json FROM website_content WHERE section_key=@sectionKey`);
        const row = existing.recordset[0];
        if (!row) return;

        let items;
        try { items = JSON.parse(row.content_json); } catch { return; }
        if (!Array.isArray(items)) return;

        let changed = false;
        const patched = items.map((item) => {
          const merged = { ...defaultsFor(item), ...item }; // existing fields always win
          if (JSON.stringify(merged) !== JSON.stringify(item)) changed = true;
          return merged;
        });
        if (!changed) return;

        await pool.request()
          .input("sectionKey", sql.NVarChar, sectionKey)
          .input("contentJson", sql.NVarChar(sql.MAX), JSON.stringify(patched))
          .query(`UPDATE website_content SET content_json=@contentJson WHERE section_key=@sectionKey`);
      } catch (err) {
        console.log(`WEBSITE CONTENT MIGRATION (${sectionKey}) ERROR:`, err.message);
      }
    };

    await patchMissingFields("programmes", (p) => ({
      slug: slugify(p.name),
      overview: "",
      subjects: "",
      careerPathways: "",
      entryRequirements: p.entry || "",
    }));
    await patchMissingFields("departments", (d) => ({
      slug: slugify(d.name),
      overview: d.description || "",
      staff: "",
    }));
    await patchMissingFields("news", (n) => ({
      slug: slugify(n.title),
      body: n.excerpt || "",
    }));
    await patchMissingFields("events", () => ({
      images: [],
    }));
    await patchMissingFields("leadership", () => ({
      size: "medium",
    }));
    await patchMissingFields("staff", () => ({
      size: "medium",
    }));

    // pageHeroes is a single object (not an array of items), so it
    // needs its own patcher: fill in only the new page keys that
    // don't exist yet on an already-deployed DB, leaving any edited
    // existing page heroes untouched.
    const patchMissingObjectKeys = async (sectionKey, extraKeys) => {
      try {
        const existing = await pool.request()
          .input("sectionKey", sql.NVarChar, sectionKey)
          .query(`SELECT content_json FROM website_content WHERE section_key=@sectionKey`);
        const row = existing.recordset[0];
        if (!row) return;

        let content;
        try { content = JSON.parse(row.content_json); } catch { return; }
        if (!content || typeof content !== "object" || Array.isArray(content)) return;

        const merged = { ...extraKeys, ...content };
        if (JSON.stringify(merged) === JSON.stringify(content)) return;

        await pool.request()
          .input("sectionKey", sql.NVarChar, sectionKey)
          .input("contentJson", sql.NVarChar(sql.MAX), JSON.stringify(merged))
          .query(`UPDATE website_content SET content_json=@contentJson WHERE section_key=@sectionKey`);
      } catch (err) {
        console.log(`WEBSITE CONTENT MIGRATION (${sectionKey}) ERROR:`, err.message);
      }
    };

    await patchMissingObjectKeys("pageHeroes", {
      programmes: { eyebrow: "Academic Programmes", title: "Choose your path", lead: "Every course of study is built around what a first-year teacher actually needs on day one in front of a class." },
      departments: { eyebrow: "Academic Departments", title: "Nine departments, one classroom-first standard", lead: "Every department exists to answer one question: what does a first-year teacher actually need on day one in front of a class?" },
      gallery: { eyebrow: "Campus Life", title: "Campus Gallery", lead: "A look at life on campus — teaching practice, facilities, and student activities." },
      events: { eyebrow: "Events", title: "What's on at Asumbi TTC", lead: "Upcoming college events, ceremonies, and open days." },
      downloads: { eyebrow: "Resources", title: "Downloads & Documents", lead: "Prospectuses, forms, policies, and other official documents." },
      leadership: { eyebrow: "Leadership", title: "College Leadership", lead: "The people leading Asumbi Teachers Training College." },
      faqs: { eyebrow: "Common Questions", title: "Frequently Asked Questions", lead: "" },
    });

    /* ---------------- contact_messages table ----------------
       Backs POST /api/contact (public) — submissions from the public
       marketing website's Contact page form. That form used to be a
       client-side-only stub with no backend at all (see routes/contact.js);
       this is where those submissions now actually land so an admin can
       read them, instead of silently vanishing on every page refresh. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='contact_messages' AND xtype='U')
      CREATE TABLE contact_messages (
        id INT IDENTITY(1,1) PRIMARY KEY,
        name NVARCHAR(200) NOT NULL,
        email NVARCHAR(200) NOT NULL,
        phone NVARCHAR(50) NULL,
        message NVARCHAR(MAX) NOT NULL,
        isRead BIT NOT NULL DEFAULT 0,
        createdAt DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);

    /* ---------------- e_assessments.cover_page_url ----------------
       Lets each exam carry its own unique cover page — a PDF uploaded
       by the admin/teacher (title page, instructions sheet, letterhead,
       etc.) that students see before starting the exam. NULL = no
       cover page (existing behavior, unchanged). Set/cleared via
       POST and DELETE /e-assessments/:id/cover-page. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessments' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'cover_page_url' AND Object_ID = Object_ID(N'e_assessments')
      )
      ALTER TABLE e_assessments ADD cover_page_url NVARCHAR(500) NULL
    `);

    /* ---------------- e_assessments.cover_page_width/height ----------------
       The cover page's own PDF page size (in points, read straight off
       page 1 with pdf-lib at upload time — see uploadCoverPage). Lets
       the student-facing preview box match each exam's actual cover
       page shape (portrait letterhead, landscape sheet, etc.) instead
       of forcing every one into a fixed generic box — see the
       "cover-preview" block in StudentEAssessments.jsx / TakeAssessmentPicker.jsx.
       NULL for cover pages uploaded before this column existed, or if
       dimension-reading ever fails — the frontend falls back to a
       standard A4-portrait ratio in that case. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessments' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'cover_page_width' AND Object_ID = Object_ID(N'e_assessments')
      )
      ALTER TABLE e_assessments ADD cover_page_width FLOAT NULL
    `);
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessments' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'cover_page_height' AND Object_ID = Object_ID(N'e_assessments')
      )
      ALTER TABLE e_assessments ADD cover_page_height FLOAT NULL
    `);

    /* ---------------- e_assessment_question_images ----------------
       Diagrams/photos attached to a question — either uploaded one at
       a time by a teacher while setting a question by hand, or pulled
       out automatically when a question is imported from a Word
       document (see parseQuestionsDocx). A question can have zero or
       more images, shown to students inline with the question text.
       No FK constraint, matching e_assessment_question_setters above —
       this codebase doesn't enforce FKs on these support tables. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_question_images' AND xtype='U')
      CREATE TABLE e_assessment_question_images (
        id INT IDENTITY(1,1) PRIMARY KEY,
        question_id INT NOT NULL,
        image_url NVARCHAR(500) NOT NULL,
        sort_order INT NOT NULL DEFAULT 0,
        createdAt DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);

    /* ---------------- e_assessment_violation_photos ----------------
       Evidence photos from TakeEAssessment.jsx's webcam eye/gaze check.
       That check no longer locks the exam by itself (see the HONEST
       SCOPE NOTE at the top of that file) — instead it continuously
       uploads a timestamped, captioned snapshot from the student's own
       camera every time their eyes are off the screen, for an admin/
       invigilator to review afterward via getViolationPhotos. One row
       per photo, not per session — a single session can (and often
       will) have several. No FK constraint, same as the other
       e_assessment_* support tables in this file. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_violation_photos' AND xtype='U')
      CREATE TABLE e_assessment_violation_photos (
        id INT IDENTITY(1,1) PRIMARY KEY,
        session_id INT NOT NULL,
        e_assessment_id INT NOT NULL,
        student_id INT NOT NULL,
        device_id NVARCHAR(200) NULL,
        reason NVARCHAR(300) NULL,
        photo_url NVARCHAR(500) NOT NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = 'IX_e_assessment_violation_photos_session'
        AND object_id = OBJECT_ID('e_assessment_violation_photos')
      )
      CREATE INDEX IX_e_assessment_violation_photos_session
      ON e_assessment_violation_photos (session_id, createdAt DESC)
    `);

    /* Context captured with each photo: which question the student was on,
       what they had typed/selected at that moment, and a full-screen
       screenshot taken at the same time as the webcam frame. All nullable —
       older rows and students who decline screen sharing simply have none. */
    for (const [col, type] of [
      ["question_id", "INT"],
      ["question_number", "INT"],
      ["question_text", "NVARCHAR(MAX)"],
      ["answer_text", "NVARCHAR(MAX)"],
      ["screenshot_url", "NVARCHAR(500)"],
    ]) {
      await pool.request().query(`
        IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_violation_photos' AND xtype='U')
        AND NOT EXISTS (
          SELECT * FROM sys.columns
          WHERE Name = N'${col}' AND Object_ID = Object_ID(N'e_assessment_violation_photos')
        )
        ALTER TABLE e_assessment_violation_photos ADD ${col} ${type} NULL
      `);
    }

    /* ---------------- newsletter_subscribers table ----------------
       Backs POST /api/contact/newsletter (public) — the email field in
       the public website's Footer, same "used to go nowhere" gap as
       contact_messages above. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='newsletter_subscribers' AND xtype='U')
      CREATE TABLE newsletter_subscribers (
        id INT IDENTITY(1,1) PRIMARY KEY,
        email NVARCHAR(200) NOT NULL UNIQUE,
        createdAt DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);

    /* ---------------- Marking session cache ----------------
       Lets a teacher's in-progress essay marking — scores, remarks,
       highlights, flags, which questions are dismissed, and where they
       were in the queue — survive a refresh, a closed tab, or logging in
       on a different device. The frontend (AllQuestionsMarking.jsx) pushes
       a JSON snapshot here roughly every 60s and on unload, and pulls it
       back the next time the marking screen is opened. One row per
       (assessment, teacher) — a fresh push overwrites the last one, so
       whichever device pushed most recently wins. This table is never
       touched by the real "Save marks" commit path (saveMarking /
       e_assessment_answers), so autosave can't accidentally finalize a
       score the teacher hasn't actually awarded yet. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_marking_sessions' AND xtype='U')
      CREATE TABLE e_assessment_marking_sessions (
        id INT IDENTITY(1,1) PRIMARY KEY,
        e_assessment_id INT NOT NULL,
        teacher_id INT NOT NULL,
        state NVARCHAR(MAX) NOT NULL,
        updatedAt DATETIME NOT NULL DEFAULT GETDATE(),
        createdAt DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT UQ_marking_session UNIQUE (e_assessment_id, teacher_id)
      )
    `);

    /* ---------------- Local Sync (offline exam server) ----------------
       Lets a lightweight local exam server register as a "sync device",
       pull an assessment package while it has internet, and push
       collected results back once connectivity returns. See
       routes/localSync.js + controllers/syncController.js. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_sync_devices' AND xtype='U')
      CREATE TABLE e_assessment_sync_devices (
        id INT IDENTITY(1,1) PRIMARY KEY,
        device_name NVARCHAR(200) NOT NULL,
        token_hash NVARCHAR(128) NOT NULL,
        tenant_key NVARCHAR(50) NOT NULL DEFAULT 'default',
        created_by INT NULL,
        is_active BIT NOT NULL DEFAULT 1,
        last_pull_at DATETIME NULL,
        last_push_at DATETIME NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);
    await pool.request().query(`
      IF COL_LENGTH(N'e_assessment_sync_devices', N'school_server') IS NULL
        AND OBJECT_ID(N'e_assessment_sync_devices', N'U') IS NOT NULL
        ALTER TABLE e_assessment_sync_devices ADD school_server BIT NOT NULL DEFAULT 0
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_sync_device_assessments' AND xtype='U')
      CREATE TABLE e_assessment_sync_device_assessments (
        id INT IDENTITY(1,1) PRIMARY KEY,
        device_id INT NOT NULL,
        e_assessment_id INT NOT NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT UQ_sync_device_assessment UNIQUE (device_id, e_assessment_id)
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_sync_logs' AND xtype='U')
      CREATE TABLE e_assessment_sync_logs (
        id INT IDENTITY(1,1) PRIMARY KEY,
        device_id INT NOT NULL,
        e_assessment_id INT NULL,
        direction NVARCHAR(10) NOT NULL,
        batch_id NVARCHAR(64) NULL,
        record_count INT NOT NULL DEFAULT 0,
        status NVARCHAR(20) NOT NULL DEFAULT 'ok',
        message NVARCHAR(500) NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='e_assessment_submissions' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'sync_batch_id' AND Object_ID = Object_ID(N'e_assessment_submissions')
      )
      ALTER TABLE e_assessment_submissions ADD sync_batch_id NVARCHAR(64) NULL
    `);

    // Central LAN sync receipts: empty/duplicate-only batches and evidence
    // remain idempotent even when no submission row exists to mark a batch.
    await pool.request().query(`
      IF OBJECT_ID(N'e_assessment_sync_receipts', N'U') IS NULL
      CREATE TABLE e_assessment_sync_receipts (device_id INT NOT NULL, e_assessment_id INT NOT NULL, batch_id NVARCHAR(64) NOT NULL, payload_hash NVARCHAR(64) NOT NULL, inserted_count INT NOT NULL DEFAULT 0, created_at DATETIME NOT NULL DEFAULT GETDATE(), CONSTRAINT PK_e_assessment_sync_receipts PRIMARY KEY (device_id,e_assessment_id,batch_id));
      IF OBJECT_ID(N'e_assessment_sync_evidence', N'U') IS NULL
      CREATE TABLE e_assessment_sync_evidence (evidence_id NVARCHAR(64) NOT NULL PRIMARY KEY, e_assessment_id INT NOT NULL, student_id INT NOT NULL, device_id INT NOT NULL, created_at DATETIME NOT NULL DEFAULT GETDATE());
      IF OBJECT_ID(N'e_assessment_sync_events', N'U') IS NULL
      CREATE TABLE e_assessment_sync_events (event_id NVARCHAR(64) NOT NULL PRIMARY KEY, created_at DATETIME NOT NULL DEFAULT GETDATE());
      IF OBJECT_ID(N'e_assessment_submissions', N'U') IS NOT NULL AND COL_LENGTH(N'e_assessment_submissions', N'sync_batch_id') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(N'e_assessment_submissions') AND name='IX_ea_sync_batch')
      CREATE INDEX IX_ea_sync_batch ON e_assessment_submissions(sync_batch_id) WHERE sync_batch_id IS NOT NULL;
    `);

    // tenant_key patch for DBs that already had this table before this
    // fix. Device-token requests (X-Sync-Token) carry no JWT, so the
    // global tenant-resolving middleware in server.js can't tell which
    // tenant's DB to use for them — it always fell back to "default",
    // which silently broke local sync for every non-default tenant
    // (their device rows live in THEIR db, never found via the default
    // pool). authenticateSyncDevice now resolves the pool from this
    // column (via an X-Tenant-Key header the local exam server sends)
    // instead of trusting that middleware's guess.
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'tenant_key' AND Object_ID = Object_ID(N'e_assessment_sync_devices')
      )
      ALTER TABLE e_assessment_sync_devices ADD tenant_key NVARCHAR(50) NOT NULL DEFAULT 'default'
    `);
    // Backfill: the ALTER above defaults every existing row to
    // 'default'. Every device that was already registered while
    // running against THIS tenant's own pool actually belongs to this
    // tenant, so correct that guess for any tenant that isn't literally
    // "default" — otherwise those pre-existing devices would still be
    // permanently unreachable even after upgrading.
    if (tenantKey && tenantKey !== "default") {
      await pool.request()
        .input("tenantKey", sql.NVarChar(50), tenantKey)
        .query(`UPDATE e_assessment_sync_devices SET tenant_key = @tenantKey WHERE tenant_key = 'default'`);
    }

    /* ---------------- SchoolSettings table ----------------
       Doravo Core is a white-label platform: the software itself is
       no longer tied to any one school's name/branding, so every
       school-specific fact that used to be hand-typed into report
       cards, result slips, and certificates (school name, address,
       phone/email, KNEC/exam-body centre code, number of classes)
       now lives here instead — one row, id=1. Every download/report
       reads it via GET /api/school-settings (public) rather than a
       literal string baked into the JSX. Seeded once, on first
       creation, with this deployment's actual current details so
       nothing changes on existing downloads until an admin edits
       something from the new School Settings page. */
    // Only the "default" tenant (the original single-tenant Asumbi
    // deployment) gets seeded with Asumbi's real identity — any other
    // tenant gets this row seeded blank (NOT NULL columns get '',
    // nullable ones get NULL) so a brand-new school's database doesn't
    // silently inherit Asumbi's name/address/phone. Their own admin
    // fills this in once from the School Settings page; the UI already
    // treats a blank schoolName as "not configured yet" rather than
    // erroring, so this is a safe default.
    await pool.request()
      .input("seedSchoolName", sql.NVarChar, isDefaultTenant ? "Asumbi Teachers Training College" : "")
      .input("seedShortName", sql.NVarChar, isDefaultTenant ? "ASUMBI TTC" : "")
      .input("seedCentreCode", sql.NVarChar, isDefaultTenant ? "ASB-214" : null)
      .input("seedAddress", sql.NVarChar, isDefaultTenant ? "P.O. Box 22 – 40305, Asumbi" : null)
      .input("seedPhone", sql.NVarChar, isDefaultTenant ? "059-22001" : null)
      .input("seedEmail", sql.NVarChar, isDefaultTenant ? "knec@asumbi.ac.ke" : null)
      .query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='SchoolSettings' AND xtype='U')
      BEGIN
        CREATE TABLE SchoolSettings (
          id INT PRIMARY KEY,
          schoolName NVARCHAR(200) NOT NULL DEFAULT '',
          shortName NVARCHAR(50) NOT NULL DEFAULT '',
          motto NVARCHAR(300) NULL,
          centreCode NVARCHAR(50) NULL,
          address NVARCHAR(300) NULL,
          phone NVARCHAR(100) NULL,
          email NVARCHAR(150) NULL,
          website NVARCHAR(200) NULL,
          numberOfClasses INT NULL,
          logoUrl NVARCHAR(500) NULL,
          governmentLogoUrl NVARCHAR(500) NULL,
          updatedAt DATETIME NOT NULL DEFAULT GETDATE(),
          updatedBy INT NULL
        )

        INSERT INTO SchoolSettings
          (id, schoolName, shortName, centreCode, address, phone, email, numberOfClasses)
        VALUES
          (1, @seedSchoolName, @seedShortName, @seedCentreCode,
           @seedAddress, @seedPhone, @seedEmail, NULL)
      END
    `);

    /* ---------------- SchoolSettings.reportTheme ----------------
       Which color palette every downloaded PDF report (Main Examination
       Summary, Subject Results, Grade Distribution, Timetable, etc. —
       see utils/reportExport.js's buildReportPdf, the one shared PDF
       engine every report export goes through, §33/§51) is drawn in.
       Stores a theme KEY (e.g. "slate", "navy") from the fixed catalog
       in utils/reportThemes.js, not raw colors — keeps every school on
       one of a small set of vetted, readable palettes rather than a
       free-form color picker that could produce an unreadable report
       (white text on white, etc.). NULL/unrecognized = the original
       slate/charcoal look every report already had, so nothing changes
       for a school that never opens the new "Report Theme" picker on
       the School Settings page. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='SchoolSettings' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'reportTheme' AND Object_ID = Object_ID(N'SchoolSettings')
      )
      ALTER TABLE SchoolSettings ADD reportTheme NVARCHAR(30) NULL
    `);

    /* ---------------- SchoolSettings.stampUrl ----------------
       The official college/school stamp image, embedded at the bottom
       of a downloaded transcript (utils/transcriptPdf.js) next to the
       signing officials pulled from SchoolOfficials below. Same
       upload pipeline and URL shape as logoUrl (served path like
       "/uploads/website/<file>") — see POST /api/school-settings/stamp
       in routes/schoolSettings.js. NULL = no stamp uploaded yet, in
       which case the transcript falls back to a plain "Official Stamp"
       placeholder box, the same convention StudentReport.jsx already
       uses on screen. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='SchoolSettings' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'stampUrl' AND Object_ID = Object_ID(N'SchoolSettings')
      )
      ALTER TABLE SchoolSettings ADD stampUrl NVARCHAR(500) NULL
    `);

    /* SchoolSettings.governmentLogoUrl — government / ministry emblem uploaded in
       School Settings; printed top-right on downloadable documents, opposite the
       school logo (top-left). NULL = none uploaded, headers look as before. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='SchoolSettings' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'governmentLogoUrl' AND Object_ID = Object_ID(N'SchoolSettings')
      )
      ALTER TABLE SchoolSettings ADD governmentLogoUrl NVARCHAR(500) NULL
    `);

    /* ---------------- SchoolSettings.reportSubjects ----------------
       Which subjects are allowed to appear on a student's report card
       (StudentReport.jsx) — set from the "Subjects shown on report
       cards" picker on the School Settings page. Stored as a JSON array
       of subject ids (e.g. "[3,7,12]") since this is a variable-length
       multi-select, not a single value — routes/schoolSettings.js
       JSON.stringifies on save and JSON.parses back to an array on
       read. NULL/'[]' = no restriction, i.e. show every subject, which
       is the same behaviour a school had before this column existed. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='SchoolSettings' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'reportSubjects' AND Object_ID = Object_ID(N'SchoolSettings')
      )
      ALTER TABLE SchoolSettings ADD reportSubjects NVARCHAR(MAX) NULL
    `);

    /* ---------------- SchoolSettings.assessmentMode ----------------
       How the school runs its exams: 'online' | 'paper' | 'blend' (utils/assessmentMode.js),
       picked during the school setup and changeable in School Settings. It only sets the
       starting delivery of a new main examination — NULL (not picked yet) behaves as blend. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='SchoolSettings' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'assessmentMode' AND Object_ID = Object_ID(N'SchoolSettings')
      )
      ALTER TABLE SchoolSettings ADD assessmentMode NVARCHAR(20) NULL
    `);

    /* ---------------- SchoolOfficials table ----------------
       Replaces the hand-typed "Dean of Curriculum" / "Chief Principal"
       names/titles that used to be scattered across result slips and
       exam reports. Any number of officials, shown in sortOrder (this
       also doubles as their signing rank — 1 signs first, 2 second,
       etc.); isSignatory marks EVERY official whose name should appear
       on the signature line of a certificate/result slip — more than
       one may be flagged at once, unlike the old single-signatory
       design. An official's name can either be typed by hand (name
       column) or linked live to an existing staff record via
       teacherId, in which case the current Teachers.name is used
       instead so the report stays correct if that teacher's name is
       ever corrected. Managed from the School Settings page. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='SchoolOfficials' AND xtype='U')
      BEGIN
        CREATE TABLE SchoolOfficials (
          id INT IDENTITY(1,1) PRIMARY KEY,
          title NVARCHAR(150) NOT NULL,
          name NVARCHAR(150) NULL,
          teacherId INT NULL,
          sortOrder INT NOT NULL DEFAULT 0,
          isSignatory BIT NOT NULL DEFAULT 0,
          createdAt DATETIME NOT NULL DEFAULT GETDATE(),
          updatedAt DATETIME NOT NULL DEFAULT GETDATE()
        )

        INSERT INTO SchoolOfficials (title, name, sortOrder, isSignatory) VALUES
          ('Dean of Curriculum', NULL, 1, 0),
          ('Chief Principal', NULL, 2, 1)
      END
    `);

    // Existing installs: add teacherId to link an official to a Teachers
    // record instead of (or as well as) a hand-typed name — see above.
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='SchoolOfficials' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'teacherId' AND Object_ID = Object_ID(N'SchoolOfficials')
      )
      ALTER TABLE SchoolOfficials ADD teacherId INT NULL
    `);

    /* ---------------- SchoolOfficials.signatureUrl ----------------
       This official's own personalised signature image (a scanned or
       photographed signature, uploaded from the School Settings page —
       see POST /api/school-settings/officials/signature), embedded on
       the student report card's "Approved By" signature line in place
       of the blank hand-signed line. Same upload pipeline/URL shape as
       logoUrl/stampUrl. NULL = no signature uploaded yet, in which case
       the report falls back to the blank line it always used. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='SchoolOfficials' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'signatureUrl' AND Object_ID = Object_ID(N'SchoolOfficials')
      )
      ALTER TABLE SchoolOfficials ADD signatureUrl NVARCHAR(500) NULL
    `);

    /* ---------------- SchoolOfficials.stampUrl ----------------
       This official's own personalised stamp image (their individual
       rubber/ink stamp, uploaded from the School Settings page — see
       POST /api/school-settings/officials/stamp), shown next to their
       signature on the student report card's "Approved By" block
       instead of the one shared, school-wide SchoolSettings.stampUrl.
       Same upload pipeline/URL shape as signatureUrl above. NULL = no
       stamp uploaded yet, in which case the report shows the dashed
       placeholder box it always used for a missing stamp. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='SchoolOfficials' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'stampUrl' AND Object_ID = Object_ID(N'SchoolOfficials')
      )
      ALTER TABLE SchoolOfficials ADD stampUrl NVARCHAR(500) NULL
    `);

    /* ---------------- ClassTeachers table ----------------
       Unlike SchoolOfficials (one school-wide list of Principal/Dean/etc.
       signatories), a Class Teacher / Lecturer is assigned per CLASS —
       every class (studentClass, see /api/meta/classes) can have its own
       named teacher, plus an optional co-rank (e.g. an Assistant Class
       Teacher) via sortOrder. Consumed by StudentReport.jsx's "Class
       Teacher / Lecturer's Remarks" box, which used to be a blank line
       the teacher had to hand-sign with no name printed — it now looks
       up the assignment for the student's own class and prints it, the
       same way SchoolOfficials already does for Principal/Dean.
       `title` is the RANK shown against the name (defaults to "Class
       Teacher / Lecturer" but a school can relabel it "Form Tutor",
       "Lecturer", "Class Prefect-in-Charge", etc.). `name` mirrors
       SchoolOfficials' hand-typed-vs-linked-teacher pattern exactly. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ClassTeachers' AND xtype='U')
      BEGIN
        CREATE TABLE ClassTeachers (
          id INT IDENTITY(1,1) PRIMARY KEY,
          className NVARCHAR(100) NOT NULL,
          title NVARCHAR(150) NOT NULL DEFAULT 'Class Teacher / Lecturer',
          name NVARCHAR(150) NULL,
          teacherId INT NULL,
          sortOrder INT NOT NULL DEFAULT 0,
          createdAt DATETIME NOT NULL DEFAULT GETDATE(),
          updatedAt DATETIME NOT NULL DEFAULT GETDATE()
        )
      END
    `);

    /* ---------------- ClassTeachers.signatureUrl ----------------
       Same personalised-signature-image feature as
       SchoolOfficials.signatureUrl above, but for a Class Teacher /
       Lecturer — embedded on the report card's "Class Teacher /
       Lecturer's Remarks" sign-off line. See POST
       /api/school-settings/class-teachers/signature. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ClassTeachers' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'signatureUrl' AND Object_ID = Object_ID(N'ClassTeachers')
      )
      ALTER TABLE ClassTeachers ADD signatureUrl NVARCHAR(500) NULL
    `);

    /* ---------------- ClassTeachers.stampUrl ----------------
       Same personalised-stamp-image feature as SchoolOfficials.stampUrl
       above, but for a Class Teacher / Lecturer — shown next to their
       signature on the report card's "Class Teacher / Lecturer's
       Remarks" sign-off block. See POST
       /api/school-settings/class-teachers/stamp. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ClassTeachers' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'stampUrl' AND Object_ID = Object_ID(N'ClassTeachers')
      )
      ALTER TABLE ClassTeachers ADD stampUrl NVARCHAR(500) NULL
    `);

    /* ---------------- GradingSystem table ----------------
       Replaces the grading scale that used to be hard-coded three
       different ways (reports.jsx's getKnecGrade/getOverallResult/
       getRemark, StudentReport.jsx's own CBC-style scale,
       TeacherReports.jsx's own three-band scale) — every report
       screen now reads ONE shared scale from here instead. Single
       row, id=1, like SchoolSettings. Edited from Admin →
       E-Assessments → "Grading System" tab (PUT
       /api/e-assessments/admin/grading-system, gated by the same
       "E-Assessments" grantable page). Read side is public (same
       reasoning as SchoolSettings: the student/teacher/admin report
       pages all need it and shouldn't each require a fresh login
       just to render a grade).

       gradeBandsJson / overallBandsJson are JSON arrays kept in
       highest-score-first order:
         gradeBands:   [{ minScore, grade, label, remark }, ...]
         overallBands: [{ minScore, label }, ...]
       A score is matched to the first band whose minScore it meets
       or exceeds (falls through to the last/lowest band otherwise).

       Seeded with the exact numbers reports.jsx's old
       getKnecGrade/getRemark/getOverallResult used, so behavior is
       byte-for-byte unchanged until an admin edits something. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='GradingSystem' AND xtype='U')
      BEGIN
        CREATE TABLE GradingSystem (
          id INT PRIMARY KEY,
          systemName NVARCHAR(100) NOT NULL DEFAULT 'Standard Grading',
          passMark INT NOT NULL DEFAULT 40,
          gradeBandsJson NVARCHAR(MAX) NOT NULL,
          overallBandsJson NVARCHAR(MAX) NOT NULL,
          updatedAt DATETIME NOT NULL DEFAULT GETDATE(),
          updatedBy INT NULL
        )

        INSERT INTO GradingSystem (id, systemName, passMark, gradeBandsJson, overallBandsJson)
        VALUES (
          1,
          'KNEC Standard',
          40,
          N'[
            {"minScore":80,"grade":"1","label":"Distinction","remark":"Excellent Performance"},
            {"minScore":75,"grade":"2","label":"Distinction","remark":"Good Performance"},
            {"minScore":70,"grade":"3","label":"Credit","remark":"Good Performance"},
            {"minScore":60,"grade":"4","label":"Credit","remark":"Fair Performance"},
            {"minScore":50,"grade":"5","label":"Pass","remark":"Weak Performance"},
            {"minScore":40,"grade":"6","label":"Pass","remark":"Needs Improvement"},
            {"minScore":0,"grade":"7","label":"Fail","remark":"Needs Improvement"}
          ]',
          N'[
            {"minScore":75,"label":"DISTINCTION"},
            {"minScore":60,"label":"CREDIT"},
            {"minScore":40,"label":"PASS"},
            {"minScore":0,"label":"REFERRED"}
          ]'
        )
      END
    `);

    /* GradingSystem.totalMarks — the total number of marks that can be
       achieved on a report (e.g. 1700). NULL = not set: reports fall back
       to (counted subjects x 100), exactly as before. */
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'totalMarks' AND Object_ID = Object_ID(N'GradingSystem')
      )
      ALTER TABLE GradingSystem ADD totalMarks INT NULL
    `);

    /* GradingSystem.minFailsForOverallFail / failOverallLabel — "if a student fails
       this many subjects (below the pass mark) the overall result becomes
       failOverallLabel" (e.g. 4 → FAIL). NULL / 0 = rule switched off. */
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'minFailsForOverallFail' AND Object_ID = Object_ID(N'GradingSystem')
      )
      ALTER TABLE GradingSystem ADD minFailsForOverallFail INT NULL
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'failOverallLabel' AND Object_ID = Object_ID(N'GradingSystem')
      )
      ALTER TABLE GradingSystem ADD failOverallLabel NVARCHAR(50) NULL
    `);

    /* =========================================================
       MAIN EXAMINATIONS — parent "2026 Second Year Final
       Examination"-style container that groups several existing
       e_assessments into one scheduled, timetabled event. See
       controllers/mainExam.controller.js. Deliberately NOT a
       replacement for e_assessments — a main_examinations row never
       holds questions/submissions itself; it only groups and
       schedules existing e_assessments rows via
       exam_subject_sessions below (§35/§36 of the spec: "a subject
       examination should REFERENCE an existing assessment rather
       than duplicate its questions").
    ========================================================= */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='main_examinations' AND xtype='U')
      CREATE TABLE main_examinations (
        id INT IDENTITY(1,1) PRIMARY KEY,
        name NVARCHAR(200) NOT NULL,
        academic_year NVARCHAR(20) NULL,
        cohort_year INT NULL,           -- year of study (1/2/3...), same convention as e_assessments.year_of_study
        programme NVARCHAR(150) NULL,
        department NVARCHAR(150) NULL,
        term NVARCHAR(100) NULL,
        description NVARCHAR(MAX) NULL,
        start_date DATE NULL,
        end_date DATE NULL,
        -- lifecycle status for the whole examination event (draft while
        -- subjects are still being scheduled, published once the
        -- timetable is finalized, archived instead of hard-deleted once
        -- it has subjects/candidates attached — see §41 "safe archival").
        status NVARCHAR(30) NOT NULL DEFAULT 'draft',
        created_by INT NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE(),
        updatedAt DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);

    // exam_code patch: a short, human-typeable code an admin can hand to
    // an invigilator so the local exam server can pull the WHOLE main
    // examination (every subject's questions/roster + the timetable) in
    // one shot, instead of authorizing/pulling each subject's assessment
    // one at a time. Nullable/unique so existing rows are unaffected
    // until someone actually generates one (see generateExamCode() in
    // mainExam.controller.js). See modules/sync/routes.js on the local
    // exam server + GET /local-sync/pull-exam/:examCode below for how
    // it's consumed.
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'exam_code' AND Object_ID = Object_ID(N'main_examinations')
      )
      ALTER TABLE main_examinations ADD exam_code NVARCHAR(20) NULL
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'UQ_main_examinations_exam_code' AND object_id = Object_ID(N'main_examinations')
      )
      CREATE UNIQUE NONCLUSTERED INDEX UQ_main_examinations_exam_code
      ON main_examinations(exam_code) WHERE exam_code IS NOT NULL
    `);

    /* ---------------- exam_subject_sessions ----------------
       One row per subject/learning-area sitting inside a Main
       Examination (§4). Holds ONLY the scheduling/venue metadata —
       the actual questions, submissions and marking stay entirely
       inside the referenced e_assessments row (e_assessment_id),
       exactly like every existing CAT/Assignment. start_time/end_time
       are full DATETIME (not just TIME) so the automatic-activation
       scheduler (§7/§37/§38 — next phase) can compare directly
       against GETDATE() with no separate date+time join logic.
       e_assessment_id is nullable because §3 explicitly allows the
       admin to schedule a subject slot before an assessment has been
       attached to it yet. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='exam_subject_sessions' AND xtype='U')
      CREATE TABLE exam_subject_sessions (
        id INT IDENTITY(1,1) PRIMARY KEY,
        main_examination_id INT NOT NULL,
        e_assessment_id INT NULL,
        subject NVARCHAR(150) NOT NULL,
        class_id INT NULL,
        exam_date DATE NULL,
        start_time DATETIME NULL,
        end_time DATETIME NULL,
        duration_minutes INT NULL,
        venue NVARCHAR(150) NULL,
        max_marks INT NULL,
        instructions NVARCHAR(MAX) NULL,
        -- DRAFT / SCHEDULED / WAITING / ACTIVE / ENDED / MARKING / COMPLETED (§7).
        -- Stored for audit/display, but the backend scheduler (next phase)
        -- is the source of truth, not this column alone (§37).
        status NVARCHAR(30) NOT NULL DEFAULT 'draft',
        activated_at DATETIME NULL,
        ended_at DATETIME NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE(),
        updatedAt DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT FK_exam_subject_sessions_main_exam FOREIGN KEY (main_examination_id)
          REFERENCES main_examinations(id)
      )
    `);

    /* ---------------- exam_subject_sessions.report_code / report_key ----------------
       Admin-editable overrides for the short subject code and the "key"
       wording printed on the Main Examination reports (Nominal Roll
       column headers + "Subject Code Key", on screen, Excel and PDF).
       NULL = fall back to the generated code / the subject name. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'report_code' AND Object_ID = Object_ID(N'exam_subject_sessions'))
      ALTER TABLE exam_subject_sessions ADD report_code NVARCHAR(20) NULL
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'report_key' AND Object_ID = Object_ID(N'exam_subject_sessions'))
      ALTER TABLE exam_subject_sessions ADD report_key NVARCHAR(150) NULL
    `);

    /* ---------------- exam_subject_sessions.report_combine_with ----------------
       Combined subjects: a subject can be merged INTO another one (the id of
       the main subject's session). On every report the two then appear as ONE
       subject, and that one subject is what the total and the average use.
       NULL = not combined. Mirrors migrations/2026-11-12_add_report_combine_to_subject_sessions.sql */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'report_combine_with' AND Object_ID = Object_ID(N'exam_subject_sessions'))
      ALTER TABLE exam_subject_sessions ADD report_combine_with INT NULL
    `);

    /* ---------------- exam_subject_sessions.paper_label / allow_concurrent ----------------
       Split / concurrent papers: one subject may have several papers at the
       same time (Paper 1, Paper 2...). Mirrors migrations/2026-10-08_add_split_paper_columns.sql
       so a fresh or older database gets the columns without a manual step. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'paper_label' AND Object_ID = Object_ID(N'exam_subject_sessions'))
      ALTER TABLE exam_subject_sessions ADD paper_label NVARCHAR(100) NULL
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'allow_concurrent' AND Object_ID = Object_ID(N'exam_subject_sessions'))
      ALTER TABLE exam_subject_sessions ADD allow_concurrent BIT NOT NULL DEFAULT 0
    `);

    /* ---------------- paper-and-pen main examinations ----------------
       main_examinations.delivery_mode: 'online' (default, as before) or 'paper'. In a paper exam
       every paper is still scheduled like an online one (date, time, venue: the exam timetable),
       but students write on paper and the subject teachers type the marks in (routes/paperMarks.js).
       exam_subject_sessions.marks_due: the last day teachers may enter or change marks for a paper.
       e_assessments.delivery = 'paper': the record behind a paper so its marks follow the normal
       marked -> released protocol; it has no questions and is never opened to students. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'delivery_mode' AND Object_ID = Object_ID(N'main_examinations'))
      ALTER TABLE main_examinations ADD delivery_mode NVARCHAR(20) NOT NULL DEFAULT 'online'
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'marks_due' AND Object_ID = Object_ID(N'exam_subject_sessions'))
      ALTER TABLE exam_subject_sessions ADD marks_due DATETIME NULL
    `);
    // update 70: who types the marks of each paper in each class, and the office's "Request marks" switch
    for (const q of require("./paperExam").MARKER_SCHEMA) await pool.request().query(q);
    await pool.request().query(`
      IF OBJECT_ID(N'e_assessments') IS NOT NULL
        AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'delivery' AND Object_ID = Object_ID(N'e_assessments'))
      ALTER TABLE e_assessments ADD delivery NVARCHAR(20) NULL
    `);
    await pool.request().query(`
      IF OBJECT_ID(N'e_assessment_submissions') IS NOT NULL
        AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'entered_by' AND Object_ID = Object_ID(N'e_assessment_submissions'))
      ALTER TABLE e_assessment_submissions ADD entered_by INT NULL
    `);
    /* Subjects.initials: the short form of a subject (MAT, ENG, CHEM). Set by the school in the
       Subjects table; only the class timetable uses it. */
    await pool.request().query(`
      IF OBJECT_ID(N'Subjects') IS NOT NULL
        AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'initials' AND Object_ID = Object_ID(N'Subjects'))
      ALTER TABLE Subjects ADD initials NVARCHAR(10) NULL
    `);

    /* ---------------- exam_audit_log ----------------
       Factual event trail for Main Examination actions (§53) —
       created/scheduled/activated/ended/results-published/etc.
       details is a small JSON string (not parsed here) so new event
       types never need a schema change. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='exam_audit_log' AND xtype='U')
      CREATE TABLE exam_audit_log (
        id INT IDENTITY(1,1) PRIMARY KEY,
        main_examination_id INT NULL,
        exam_subject_session_id INT NULL,
        action NVARCHAR(100) NOT NULL,
        actor_id INT NULL,
        actor_role NVARCHAR(30) NULL,
        details NVARCHAR(MAX) NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);

    /* ---------------- main_examinations.is_report_exam ----------------
       Flags exactly one Main Examination as "the one students see on
       their report card" (E-Assessments → Main Examinations → a "Show
       on Report Cards" button per exam — see mainExam.controller.js's
       setReportCardExam()). GET /api/student/marks (routes/marks.js)
       reads this flag to both label the report card with this exam's
       name and restrict the marks it shows to just this exam's subject
       papers, via Marks.assessmentId → Assessments (sourceSystem=
       'e_assessment', sourceRefId=e_assessments.id) → exam_subject_
       sessions.e_assessment_id → main_examinations.id. Defaults to 0 for
       every existing exam so nothing changes until an admin picks one. */
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'is_report_exam' AND Object_ID = Object_ID(N'main_examinations')
      )
      ALTER TABLE main_examinations ADD is_report_exam BIT NOT NULL DEFAULT 0
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'IX_main_examinations_is_report_exam' AND object_id = Object_ID(N'main_examinations')
      )
      CREATE NONCLUSTERED INDEX IX_main_examinations_is_report_exam
      ON main_examinations(is_report_exam)
    `);

    /* ---------------- Assessments: examScope / sourceSystem / sourceRefId ----------------
       Labels each Assessments row so Marks (which already carries
       assessmentId + subjectId per row — see routes/marks.js /
       server.js "MARKS" section) can be grouped and filtered
       meaningfully when generating reports/transcripts:

       - examScope: 'main' = a combined, whole-cohort event that spans
         many subjects at once (an Endterm/Midterm exam series — one
         Assessments row per subject paper, all sharing the same
         name/term/year). 'subject' = a one-off, single-subject
         assessment (a CAT, an assignment) with no sibling papers.
         Nothing here auto-detects which is which for existing rows
         beyond the AssessmentSubjects-count heuristic below; staff can
         relabel individual assessments after this migration runs.

       - sourceSystem / sourceRefId: which subsystem actually produced
         this assessment record. 'manual' = created directly via
         POST /api/assessments (routes/assessments.js), the normal
         teacher/admin flow — sourceRefId stays NULL. 'e_assessment' =
         auto-provisioned so an online e_assessments exam has a proper
         Assessments row to hang its released Marks off of (see
         ensureAssessmentForEAssessment() in eAssessment.controller.js);
         sourceRefId is that e_assessments.id.

         This directly fixes a real bug: releaseMarks()/bulkReleaseMarks()
         in eAssessment.controller.js used to INSERT INTO Marks with
         assessmentId = e_assessments.id, while every manually-entered
         mark uses assessmentId = Assessments.id. Same column, two
         unrelated id spaces, silently. From now on Marks.assessmentId
         ALWAYS points at Assessments.id — e_assessment-sourced marks
         included — via the ensure-or-create helper. */
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'examScope' AND Object_ID = Object_ID(N'Assessments')
      )
      ALTER TABLE Assessments ADD examScope NVARCHAR(20) NOT NULL DEFAULT 'subject'
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'sourceSystem' AND Object_ID = Object_ID(N'Assessments')
      )
      ALTER TABLE Assessments ADD sourceSystem NVARCHAR(20) NOT NULL DEFAULT 'manual'
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'sourceRefId' AND Object_ID = Object_ID(N'Assessments')
      )
      ALTER TABLE Assessments ADD sourceRefId INT NULL
    `);

    // One-time backfill, guarded so it only ever runs against rows still
    // sitting on the DEFAULT 'subject' label (i.e. never touches anything
    // staff have since relabeled by hand): any Assessments row entered
    // for more than one subject (AssessmentSubjects) is almost certainly
    // a combined main-exam paper series rather than a single-subject
    // assessment, so flip those to 'main'.
    await pool.request().query(`
      UPDATE a SET a.examScope = 'main'
      FROM Assessments a
      WHERE a.examScope = 'subject'
        AND (SELECT COUNT(*) FROM AssessmentSubjects ast WHERE ast.assessmentId = a.id) > 1
    `);

    // Lets a report/transcript query pull "marks for these N assessments,
    // for this student/subject" without a table scan on Marks.
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'IX_Marks_assessmentId_subjectId_studentId' AND object_id = Object_ID(N'Marks')
      )
      CREATE NONCLUSTERED INDEX IX_Marks_assessmentId_subjectId_studentId
      ON Marks(assessmentId, subjectId, studentId)
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'IX_Marks_studentId' AND object_id = Object_ID(N'Marks')
      )
      CREATE NONCLUSTERED INDEX IX_Marks_studentId
      ON Marks(studentId)
    `);
    // update 70: one mark per student, assessment and subject. Made only when the table has no
    // duplicates already (marks are never deleted automatically; migrations/2026-12-12_paper_markers.sql
    // shows the duplicates and keeps the newest of each, for the office to run by hand).
    await pool.request().query(`
      IF OBJECT_ID(N'Marks', N'U') IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'Marks') AND name = N'UX_Marks_assessment_subject_student')
        AND NOT EXISTS (SELECT 1 FROM Marks GROUP BY assessmentId, subjectId, studentId HAVING COUNT(*) > 1)
      CREATE UNIQUE NONCLUSTERED INDEX UX_Marks_assessment_subject_student
      ON Marks(assessmentId, subjectId, studentId)
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'IX_Assessments_sourceSystem_sourceRefId' AND object_id = Object_ID(N'Assessments')
      )
      CREATE NONCLUSTERED INDEX IX_Assessments_sourceSystem_sourceRefId
      ON Assessments(sourceSystem, sourceRefId)
    `);

    /* =========================================================================
       WALLET / CREDIT LEDGER — Doravo institution-wallet examination
       credit & billing system, Phase 2 of the wallet spec.

       Design constraints carried over from the Phase 1 audit:
       - Additive only; nothing here touches e_assessments, Assessments,
         Marks, or any existing exam/marking/reporting table.
       - Institutions request credits by EMAIL/WhatsApp only — there is
         deliberately no "credit request" table here; requests never
         become data, only a verified deposit does.
       - Finance is a per-tenant role (role='finance' on the existing
         Users table — see the MFA columns added below), not a new
         central identity store, matching the Phase 1 Option A decision:
         this codebase has no control database / cross-tenant identity
         system to hook into today, so Finance accounts live in each
         tenant DB exactly like every other role already does.
       - Money is always DECIMAL(18,2) with a currency column; credit
         QUANTITIES (what actually gates exam creation) are plain INT —
         the wallet counts credits, not currency, once issued.
       - Every balance mutation is written through
         services/walletLedger.service.js (Phase 3+), never directly by
         a controller, so wallet_ledger stays the single source of
         truth an available/reserved balance can always be recomputed
         from. The columns here support that: an idempotency_key so a
         retried request can never double-apply, and a running
         available_after/reserved_after snapshot per row so balance
         history/audits never need to replay the whole ledger.
    ========================================================================= */

    /* ---------------- institution_wallets ----------------
       One row per tenant DB (id fixed at 1, same singleton convention
       as SchoolSettings above — there is exactly one wallet per
       institution/tenant). available_credits is what exam creation
       checks against; reserved_credits is credits already committed to
       a funded-but-not-yet-fully-consumed examination (see
       student_exam_entitlements below) — reserved credits are NOT
       available for a new examination, but are also never returned to
       "available" just because the wallet later hits zero (§ "Zero
       available credits must NEVER interrupt previously funded
       examinations"). CHECK constraints make a negative balance a hard
       DB-level impossibility, not just an application-level one. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='institution_wallets' AND xtype='U')
      BEGIN
        CREATE TABLE institution_wallets (
          id INT PRIMARY KEY,
          available_credits INT NOT NULL DEFAULT 0,
          reserved_credits INT NOT NULL DEFAULT 0,
          total_purchased INT NOT NULL DEFAULT 0,
          total_allocated INT NOT NULL DEFAULT 0,
          updatedAt DATETIME NOT NULL DEFAULT GETDATE(),
          CONSTRAINT CK_institution_wallets_available_nonneg CHECK (available_credits >= 0),
          CONSTRAINT CK_institution_wallets_reserved_nonneg CHECK (reserved_credits >= 0)
        )
        INSERT INTO institution_wallets (id, available_credits, reserved_credits, total_purchased, total_allocated)
        VALUES (1, 0, 0, 0, 0)
      END
    `);
    // Seed the singleton row even when the table already existed. The seed above
    // only runs on table creation, so a table that exists without id=1 would
    // otherwise never get its wallet (=> lockWallet returned undefined).
    await pool.request().query(`
      IF NOT EXISTS (SELECT 1 FROM institution_wallets WHERE id = 1)
        INSERT INTO institution_wallets (id, available_credits, reserved_credits, total_purchased, total_allocated)
        VALUES (1, 0, 0, 0, 0)
    `);

    /* ---------------- wallet_ledger ----------------
       Immutable, append-only. Never UPDATEd or DELETEd by application
       code (reversals are new compensating rows, per spec — see
       entry_type='reverse'). One row per balance-affecting event:
       'issue' (Finance deposits credits), 'reserve' (exam creation
       commits credits to a student+exam), 'consume' (a reserved credit
       is realized — e.g. the exam actually runs/completes; kept
       distinct from 'reserve' so reserved-vs-consumed reporting is
       possible later without re-deriving it from exam state),
       'release' (an unused reservation is freed — student removed
       before the exam ran, exam cancelled pre-funding-lock, etc.),
       'reverse' (Finance reverses unused issued credits — a
       compensating entry, never a deletion of the original 'issue').
       credit_delta is signed (+ for issue/release, - for
       reserve/consume/reverse) so SUM(credit_delta) always reconciles
       to the wallet's current available_credits by construction.
       idempotency_key guards the exact failure mode called out in the
       spec ("Finance deposit interrupted between control and tenant
       databases" / "duplicate payment verification and callback/retry
       handling") — retrying the same logical operation with the same
       key is a no-op, enforced by the unique filtered index below. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='wallet_ledger' AND xtype='U')
      CREATE TABLE wallet_ledger (
        id INT IDENTITY(1,1) PRIMARY KEY,
        entry_type NVARCHAR(30) NOT NULL,
        credit_delta INT NOT NULL,
        available_after INT NOT NULL,
        reserved_after INT NOT NULL,
        main_examination_id INT NULL,
        student_id INT NULL,
        credit_issuance_id INT NULL,
        actor_id INT NULL,
        actor_role NVARCHAR(30) NULL,
        reason NVARCHAR(500) NULL,
        idempotency_key NVARCHAR(100) NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'UQ_wallet_ledger_idempotency_key' AND object_id = Object_ID(N'wallet_ledger')
      )
      CREATE UNIQUE NONCLUSTERED INDEX UQ_wallet_ledger_idempotency_key
      ON wallet_ledger(idempotency_key) WHERE idempotency_key IS NOT NULL
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'IX_wallet_ledger_main_examination_id' AND object_id = Object_ID(N'wallet_ledger')
      )
      CREATE NONCLUSTERED INDEX IX_wallet_ledger_main_examination_id
      ON wallet_ledger(main_examination_id)
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'IX_wallet_ledger_student_id' AND object_id = Object_ID(N'wallet_ledger')
      )
      CREATE NONCLUSTERED INDEX IX_wallet_ledger_student_id
      ON wallet_ledger(student_id)
    `);

    /* ---------------- institution_payments ----------------
       A Doravo Finance officer's manually-verified record of money
       received (outside this system — bank/mobile-money reconciled by
       hand, per spec). payment_reference is finance-entered (bank
       transaction ref, M-Pesa code, etc.) and must be unique, which is
       the DB-level backstop for "duplicate payment verification"
       (§56 test 5/6) — a second attempt to verify the same real-world
       payment fails at the unique index, not just in application
       logic. verified_by/verified_at are set the moment this row is
       created (there is deliberately no separate
       "pending verification" state here — unlike credit_issuances
       below, a payment row only ever gets created once already
       verified, since verification is the manual step finance did
       before touching this system at all). */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='institution_payments' AND xtype='U')
      CREATE TABLE institution_payments (
        id INT IDENTITY(1,1) PRIMARY KEY,
        payment_reference NVARCHAR(80) NOT NULL,
        amount DECIMAL(18,2) NOT NULL,
        currency NVARCHAR(3) NOT NULL DEFAULT 'KES',
        method NVARCHAR(50) NULL,
        notes NVARCHAR(500) NULL,
        verified_by INT NULL,
        verified_at DATETIME NOT NULL DEFAULT GETDATE(),
        createdAt DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT CK_institution_payments_amount_positive CHECK (amount > 0)
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'UQ_institution_payments_reference' AND object_id = Object_ID(N'institution_payments')
      )
      CREATE UNIQUE NONCLUSTERED INDEX UQ_institution_payments_reference
      ON institution_payments(payment_reference)
    `);

    /* ---------------- credit_issuances ----------------
       One row per Finance "deposit credits" action. issuance_reference
       is a globally-unique, crypto-random reference (same generation
       pattern as main_examinations.exam_code — see
       controllers/mainExam.controller.js's randomExamCode/EXAM_CODE_
       ALPHABET, reused rather than reinvented in
       services/walletLedger.service.js) shown to the institution as
       their deposit receipt. unit_price/currency are an immutable
       snapshot of Doravo's wholesale credit price AT THE TIME of this
       issuance (spec: "Store currency and immutable transaction-time
       price snapshots") — never recomputed later even if Doravo's
       pricing changes. state models the issuance as a small state
       machine per the spec's "central-to-tenant credit issuance ...
       idempotent delivery with reconciliation" requirement, since a
       control-side "record this issuance happened" step and the
       tenant-side "actually credit the wallet" step can't be one
       distributed SQL transaction across two independent databases:
         pending    -> issuance row exists, not yet applied to the wallet
         delivered  -> wallet_ledger 'issue' row written, wallet balance
                       updated (this is the only state exam creation/
                       wallet balance ever reflects)
         failed     -> delivery attempt errored; safe to retry, since
                       retrying re-uses the same issuance_reference as
                       the wallet_ledger idempotency_key
         reconciled -> finance has confirmed post-hoc that a 'failed' or
                       long-'pending' row's true state matches the wallet
       reversed_quantity tracks partial/full reversals of THIS
       issuance's unused credits without ever deleting or rewriting the
       original issuance row (spec: "Never delete financial ledger
       entries; use compensating transactions for reversals"). */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='credit_issuances' AND xtype='U')
      CREATE TABLE credit_issuances (
        id INT IDENTITY(1,1) PRIMARY KEY,
        issuance_reference NVARCHAR(40) NOT NULL,
        institution_payment_id INT NULL,
        credit_quantity INT NOT NULL,
        unit_price DECIMAL(18,2) NULL,
        currency NVARCHAR(3) NOT NULL DEFAULT 'KES',
        state NVARCHAR(20) NOT NULL DEFAULT 'pending',
        reversed_quantity INT NOT NULL DEFAULT 0,
        issued_by INT NULL,
        issued_at DATETIME NOT NULL DEFAULT GETDATE(),
        delivered_at DATETIME NULL,
        notes NVARCHAR(500) NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT CK_credit_issuances_quantity_positive CHECK (credit_quantity > 0),
        CONSTRAINT CK_credit_issuances_reversed_valid CHECK (reversed_quantity >= 0 AND reversed_quantity <= credit_quantity),
        CONSTRAINT CK_credit_issuances_state CHECK (state IN ('pending','delivered','failed','reconciled')),
        CONSTRAINT FK_credit_issuances_payment FOREIGN KEY (institution_payment_id)
          REFERENCES institution_payments(id)
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'UQ_credit_issuances_reference' AND object_id = Object_ID(N'credit_issuances')
      )
      CREATE UNIQUE NONCLUSTERED INDEX UQ_credit_issuances_reference
      ON credit_issuances(issuance_reference)
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'IX_credit_issuances_payment_id' AND object_id = Object_ID(N'credit_issuances')
      )
      CREATE NONCLUSTERED INDEX IX_credit_issuances_payment_id
      ON credit_issuances(institution_payment_id)
    `);

    /* ---------------- student_exam_entitlements ----------------
       THE core new concept the Phase 1 audit flagged as missing: a
       stored record of exactly which student is funded for exactly
       which Main Examination — the join between "a wallet credit" and
       "a real candidate." Nothing in the existing Main Examination
       schema tracked this before (audience was computed implicitly by
       class/year match at read time — see
       controllers/mainExamStudent.controller.js's loadMySessions,
       which Phase 5 will reconcile against this table, not replace).
       One credit funds one student for one COMPLETE main examination
       (every subject paper) — so this is deliberately scoped to
       (student_id, main_examination_id), never to an individual
       exam_subject_sessions row; a subject paper is never billed
       separately (spec: "Individual subject papers inside a funded
       main examination must never consume additional credits").
       status: 'reserved' (credit committed, exam not yet fully
       consumed/completed), 'consumed' (the funded examination ran/
       completed — see main_examinations lifecycle, Phase 5),
       'released' (freed without ever being consumed — student removed
       before the exam, or the whole examination was cancelled pre-
       funding-lock; the credit returns to available_credits, see
       walletLedger.service.js). The filtered unique index enforces
       "duplicate active student-exam entitlements" can never exist at
       the DB level: a student can only have ONE non-released row per
       main_examination_id at a time, but a NEW entitlement can be
       created after a prior one was released (e.g. re-admitted after
       being removed), since the filter excludes released rows. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='student_exam_entitlements' AND xtype='U')
      CREATE TABLE student_exam_entitlements (
        id INT IDENTITY(1,1) PRIMARY KEY,
        student_id INT NOT NULL,
        main_examination_id INT NOT NULL,
        status NVARCHAR(20) NOT NULL DEFAULT 'reserved',
        allocated_by INT NULL,
        allocated_at DATETIME NOT NULL DEFAULT GETDATE(),
        consumed_at DATETIME NULL,
        released_at DATETIME NULL,
        release_reason NVARCHAR(300) NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE(),
        updatedAt DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT CK_student_exam_entitlements_status CHECK (status IN ('reserved','consumed','released')),
        CONSTRAINT FK_student_exam_entitlements_main_exam FOREIGN KEY (main_examination_id)
          REFERENCES main_examinations(id)
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'UQ_student_exam_entitlements_active' AND object_id = Object_ID(N'student_exam_entitlements')
      )
      CREATE UNIQUE NONCLUSTERED INDEX UQ_student_exam_entitlements_active
      ON student_exam_entitlements(student_id, main_examination_id)
      WHERE status <> 'released'
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'IX_student_exam_entitlements_main_exam' AND object_id = Object_ID(N'student_exam_entitlements')
      )
      CREATE NONCLUSTERED INDEX IX_student_exam_entitlements_main_exam
      ON student_exam_entitlements(main_examination_id, status)
    `);

    /* ---------------- institution_exam_billing_settings ----------------
       The admin-defined STUDENT FEE (spec: "separate accounting
       concept" from Doravo's wholesale credit price above — this
       table never touches institution_wallets/wallet_ledger).
       main_examination_id NULL = the institution's standing default
       fee; a specific exam's row (if present) overrides it. Exactly
       one default row (main_examination_id IS NULL) and at most one
       override per exam, both enforced by filtered unique indexes. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='institution_exam_billing_settings' AND xtype='U')
      CREATE TABLE institution_exam_billing_settings (
        id INT IDENTITY(1,1) PRIMARY KEY,
        main_examination_id INT NULL,
        student_fee_amount DECIMAL(18,2) NULL,
        currency NVARCHAR(3) NOT NULL DEFAULT 'KES',
        updated_by INT NULL,
        updatedAt DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT FK_institution_exam_billing_main_exam FOREIGN KEY (main_examination_id)
          REFERENCES main_examinations(id)
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'UQ_institution_billing_default' AND object_id = Object_ID(N'institution_exam_billing_settings')
      )
      CREATE UNIQUE NONCLUSTERED INDEX UQ_institution_billing_default
      ON institution_exam_billing_settings(main_examination_id)
      WHERE main_examination_id IS NULL
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'UQ_institution_billing_per_exam' AND object_id = Object_ID(N'institution_exam_billing_settings')
      )
      CREATE UNIQUE NONCLUSTERED INDEX UQ_institution_billing_per_exam
      ON institution_exam_billing_settings(main_examination_id)
      WHERE main_examination_id IS NOT NULL
    `);

    /* ---------------- student_exam_payments ----------------
       Tracks whether a student actually paid the institution's own
       exam fee (institution_exam_billing_settings above) — separate
       again from wallet credits, which the institution paid Doravo
       for, not the student. Not previously implemented anywhere in
       fees.js/routes/fees.js (that module is general school fees, has
       no exam-specific or wallet-related table). One row per
       (student_id, main_examination_id); status defaults to 'unpaid'
       so a row can be created at allocation time and updated as the
       institution collects the fee, or 'waived' if the institution
       chooses not to charge a specific student. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='student_exam_payments' AND xtype='U')
      CREATE TABLE student_exam_payments (
        id INT IDENTITY(1,1) PRIMARY KEY,
        student_id INT NOT NULL,
        main_examination_id INT NOT NULL,
        amount DECIMAL(18,2) NULL,
        currency NVARCHAR(3) NOT NULL DEFAULT 'KES',
        status NVARCHAR(20) NOT NULL DEFAULT 'unpaid',
        payment_reference NVARCHAR(80) NULL,
        recorded_by INT NULL,
        recordedAt DATETIME NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE(),
        updatedAt DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT CK_student_exam_payments_status CHECK (status IN ('unpaid','paid','waived')),
        CONSTRAINT FK_student_exam_payments_main_exam FOREIGN KEY (main_examination_id)
          REFERENCES main_examinations(id)
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'UQ_student_exam_payments_student_exam' AND object_id = Object_ID(N'student_exam_payments')
      )
      CREATE UNIQUE NONCLUSTERED INDEX UQ_student_exam_payments_student_exam
      ON student_exam_payments(student_id, main_examination_id)
    `);

    /* ---------------- finance_audit_log ----------------
       Same convention as exam_audit_log (utils/examAuditLog.js) —
       factual event trail, never throws on write failure, small JSON
       details blob so new event types never need a schema change.
       Kept as its own table rather than reusing exam_audit_log since
       finance actions (payment verification, issuance, reversal) are
       a distinct audit domain from exam-lifecycle actions, and the
       spec calls for finance audit records explicitly. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='finance_audit_log' AND xtype='U')
      CREATE TABLE finance_audit_log (
        id INT IDENTITY(1,1) PRIMARY KEY,
        action NVARCHAR(100) NOT NULL,
        institution_payment_id INT NULL,
        credit_issuance_id INT NULL,
        wallet_ledger_id INT NULL,
        actor_id INT NULL,
        actor_role NVARCHAR(30) NULL,
        details NVARCHAR(MAX) NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE()
      )
    `);

    /* ---------------- doravo_link_audit ----------------
       Platform-wide "who clicked the Doravo link / who logged in" trail,
       read by the Finance desk (GET /finance/link-audit). The live rows
       are written to the Finance HOME tenant only (utils/linkAudit.js),
       but the table is created in every tenant so any deployment has it.
       Paths are generalised (no shared-link secrets), visitor ids are
       first-party random ids, and login events are server-written. */
    await pool.request().query(require("./linkAudit").SCHEMA_SQL);

    /* ---------------- finance_invoices ----------------
       Invoices Doravo Finance raises against an institution for a
       purchase of examination credits. One invoice = one credit
       quantity at one unit price. Lifecycle: issued -> paid, or
       issued -> void. A PAID invoice is never voided or edited (a
       refund is a credit reversal + a fresh document, never a rewrite
       of history), and an invoice is never deleted.
       bill_to_* is a SNAPSHOT of the institution's details at issue
       time so the PDF re-renders identically later even if the
       school's profile changes. invoice_number is assigned from the
       identity id inside the creating transaction (INV-YYYY-NNNNN). */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='finance_invoices' AND xtype='U')
      CREATE TABLE finance_invoices (
        id INT IDENTITY(1,1) PRIMARY KEY,
        invoice_number NVARCHAR(40) NULL,
        credit_quantity INT NOT NULL,
        unit_price DECIMAL(18,2) NOT NULL,
        currency NVARCHAR(3) NOT NULL DEFAULT 'KES',
        subtotal DECIMAL(18,2) NOT NULL,
        tax_rate DECIMAL(5,2) NOT NULL DEFAULT 0,
        tax_amount DECIMAL(18,2) NOT NULL DEFAULT 0,
        total_amount DECIMAL(18,2) NOT NULL,
        status NVARCHAR(20) NOT NULL DEFAULT 'issued',
        issue_date DATETIME NOT NULL DEFAULT GETDATE(),
        due_date DATE NULL,
        notes NVARCHAR(500) NULL,
        bill_to_name NVARCHAR(200) NULL,
        bill_to_email NVARCHAR(200) NULL,
        bill_to_phone NVARCHAR(50) NULL,
        institution_payment_id INT NULL,
        paid_at DATETIME NULL,
        voided_at DATETIME NULL,
        void_reason NVARCHAR(500) NULL,
        issued_by INT NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT CK_finance_invoices_quantity CHECK (credit_quantity > 0),
        CONSTRAINT CK_finance_invoices_amounts CHECK (unit_price > 0 AND total_amount > 0),
        CONSTRAINT CK_finance_invoices_status CHECK (status IN ('issued','paid','void')),
        CONSTRAINT FK_finance_invoices_payment FOREIGN KEY (institution_payment_id)
          REFERENCES institution_payments(id)
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'UQ_finance_invoices_number' AND object_id = Object_ID(N'finance_invoices')
      )
      CREATE UNIQUE NONCLUSTERED INDEX UQ_finance_invoices_number
      ON finance_invoices(invoice_number) WHERE invoice_number IS NOT NULL
    `);

    /* ---------------- finance_invoices: "other charges" invoices ----------------
       An invoice is either 'credits' (exam credits: quantity x unit price, the
       original shape) or 'custom' (anything else Finance charges for: the
       lines are typed in by Finance and stored as JSON in items_json).
       Custom invoices carry credit_quantity = 0 and unit_price = their
       subtotal, so every existing report/total keeps working. The old
       "quantity > 0" CHECK is replaced by one that allows 0 for custom. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='finance_invoices' AND xtype='U')
      AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'invoice_type' AND Object_ID = Object_ID(N'finance_invoices'))
      ALTER TABLE finance_invoices ADD invoice_type NVARCHAR(20) NOT NULL CONSTRAINT DF_finance_invoices_type DEFAULT 'credits'
    `);
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='finance_invoices' AND xtype='U')
      AND NOT EXISTS (SELECT * FROM sys.columns WHERE Name = N'items_json' AND Object_ID = Object_ID(N'finance_invoices'))
      ALTER TABLE finance_invoices ADD items_json NVARCHAR(MAX) NULL
    `);
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sys.check_constraints WHERE name = N'CK_finance_invoices_quantity' AND parent_object_id = OBJECT_ID(N'finance_invoices'))
      ALTER TABLE finance_invoices DROP CONSTRAINT CK_finance_invoices_quantity
    `);
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='finance_invoices' AND xtype='U')
      AND NOT EXISTS (SELECT * FROM sys.check_constraints WHERE name = N'CK_finance_invoices_quantity_v2' AND parent_object_id = OBJECT_ID(N'finance_invoices'))
      ALTER TABLE finance_invoices ADD CONSTRAINT CK_finance_invoices_quantity_v2
        CHECK (credit_quantity > 0 OR (invoice_type = 'custom' AND credit_quantity = 0))
    `);

    /* ---------------- finance_receipts ----------------
       One receipt per confirmed payment (unique index on
       institution_payment_id makes generation idempotent — a retry or
       a double-click can never mint a second receipt for the same
       payment). Amount/currency/reference/method are snapshotted from
       the payment; invoice_id is set when the payment settled an
       invoice. Never edited or deleted. */
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='finance_receipts' AND xtype='U')
      CREATE TABLE finance_receipts (
        id INT IDENTITY(1,1) PRIMARY KEY,
        receipt_number NVARCHAR(40) NULL,
        institution_payment_id INT NOT NULL,
        invoice_id INT NULL,
        amount DECIMAL(18,2) NOT NULL,
        currency NVARCHAR(3) NOT NULL DEFAULT 'KES',
        payment_reference NVARCHAR(80) NOT NULL,
        payment_method NVARCHAR(50) NULL,
        received_from NVARCHAR(200) NULL,
        issued_by INT NULL,
        issued_at DATETIME NOT NULL DEFAULT GETDATE(),
        createdAt DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT FK_finance_receipts_payment FOREIGN KEY (institution_payment_id)
          REFERENCES institution_payments(id),
        CONSTRAINT FK_finance_receipts_invoice FOREIGN KEY (invoice_id)
          REFERENCES finance_invoices(id)
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'UQ_finance_receipts_payment' AND object_id = Object_ID(N'finance_receipts')
      )
      CREATE UNIQUE NONCLUSTERED INDEX UQ_finance_receipts_payment
      ON finance_receipts(institution_payment_id)
    `);
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT * FROM sys.indexes
        WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'UQ_finance_receipts_number' AND object_id = Object_ID(N'finance_receipts')
      )
      CREATE UNIQUE NONCLUSTERED INDEX UQ_finance_receipts_number
      ON finance_receipts(receipt_number) WHERE receipt_number IS NOT NULL
    `);

    /* ---------------- Users: finance role support ----------------
       Finance accounts are Users rows with role='finance' (Phase 1
       Option A — no new central identity store exists to hook into
       yet). mfaSecret/mfaEnabled follow the same nullable-ALTER
       pattern as every other optional Users column added above
       (mustChangePassword, permissions, name) — NULL/0 for every
       existing account, so nothing changes for admin/teacher/student
       logins. Enforced by middleware/authMiddleware.js's financeOnly
       (Phase 3), never by the frontend. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='Users' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'mfaSecret' AND Object_ID = Object_ID(N'Users')
      )
      ALTER TABLE Users ADD mfaSecret NVARCHAR(100) NULL
    `);
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='Users' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'mfaEnabled' AND Object_ID = Object_ID(N'Users')
      )
      ALTER TABLE Users ADD mfaEnabled BIT NOT NULL DEFAULT 0
    `);
    /* update 32: office accounts (admin / module admin / sub-admins) can have a profile photo too; it shows
       in the sidebar avatar instead of initials. Students and Teachers already have photoUrl. */
    await pool.request().query(`
      IF EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='Users' AND xtype='U')
      AND NOT EXISTS (
        SELECT * FROM sys.columns
        WHERE Name = N'photoUrl' AND Object_ID = Object_ID(N'Users')
      )
      ALTER TABLE Users ADD photoUrl NVARCHAR(500) NULL
    `);

    /* ================= AI-ASSISTED ESSAY MARKING WALLET/BILLING =================
       Master Implementation Prompt, Phase 2. See
       migrations/2026-09-30_add_ai_marking_wallet.sql for the full
       design rationale (why this is a SEPARATE table family from
       institution_wallets/wallet_ledger above, why balances are
       DECIMAL not INT, why e_assessment_* references below have no
       FOREIGN KEY, and the owner_type='teacher' groundwork). Applied
       here the same way every other block above is: additive,
       idempotent CREATE TABLE statements, safe to run against a
       database that already has some or all of them. */

    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ai_marking_wallets' AND xtype='U')
      CREATE TABLE ai_marking_wallets (
        id INT IDENTITY(1,1) PRIMARY KEY,
        owner_type NVARCHAR(20) NOT NULL,
        owner_id INT NULL,
        available_balance DECIMAL(18,4) NOT NULL DEFAULT 0,
        reserved_balance DECIMAL(18,4) NOT NULL DEFAULT 0,
        currency NVARCHAR(10) NOT NULL DEFAULT 'KES',
        createdAt DATETIME NOT NULL DEFAULT GETDATE(),
        updatedAt DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT CK_ai_marking_wallets_owner_type CHECK (owner_type IN ('institution','teacher')),
        CONSTRAINT CK_ai_marking_wallets_owner_id_teacher CHECK (owner_type <> 'teacher' OR owner_id IS NOT NULL),
        CONSTRAINT CK_ai_marking_wallets_available_nonneg CHECK (available_balance >= 0),
        CONSTRAINT CK_ai_marking_wallets_reserved_nonneg CHECK (reserved_balance >= 0)
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = 'UQ_ai_marking_wallets_institution')
      AND EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ai_marking_wallets' AND xtype='U')
      CREATE UNIQUE NONCLUSTERED INDEX UQ_ai_marking_wallets_institution
        ON ai_marking_wallets(owner_type) WHERE owner_type = 'institution'
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = 'UQ_ai_marking_wallets_teacher')
      AND EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ai_marking_wallets' AND xtype='U')
      CREATE UNIQUE NONCLUSTERED INDEX UQ_ai_marking_wallets_teacher
        ON ai_marking_wallets(owner_id) WHERE owner_type = 'teacher'
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT 1 FROM ai_marking_wallets WHERE owner_type = 'institution')
      INSERT INTO ai_marking_wallets (owner_type, owner_id, available_balance, reserved_balance)
      VALUES ('institution', NULL, 0, 0)
    `);

    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ai_marking_ledger' AND xtype='U')
      CREATE TABLE ai_marking_ledger (
        id INT IDENTITY(1,1) PRIMARY KEY,
        wallet_id INT NOT NULL,
        entry_type NVARCHAR(30) NOT NULL,
        amount_delta DECIMAL(18,4) NOT NULL,
        available_after DECIMAL(18,4) NOT NULL,
        reserved_after DECIMAL(18,4) NOT NULL,
        ai_marking_job_id INT NULL,
        finance_reference NVARCHAR(100) NULL,
        actor_id INT NULL,
        actor_role NVARCHAR(30) NULL,
        reason NVARCHAR(500) NULL,
        idempotency_key NVARCHAR(100) NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT CK_ai_marking_ledger_entry_type CHECK (entry_type IN ('topup','reserve','release','consume','reverse')),
        CONSTRAINT FK_ai_marking_ledger_wallet FOREIGN KEY (wallet_id) REFERENCES ai_marking_wallets(id)
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = 'UQ_ai_marking_ledger_idempotency_key')
      AND EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ai_marking_ledger' AND xtype='U')
      CREATE UNIQUE NONCLUSTERED INDEX UQ_ai_marking_ledger_idempotency_key
        ON ai_marking_ledger(idempotency_key) WHERE idempotency_key IS NOT NULL
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = 'IX_ai_marking_ledger_wallet_id')
      AND EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ai_marking_ledger' AND xtype='U')
      CREATE NONCLUSTERED INDEX IX_ai_marking_ledger_wallet_id ON ai_marking_ledger(wallet_id)
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = 'IX_ai_marking_ledger_job_id')
      AND EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ai_marking_ledger' AND xtype='U')
      CREATE NONCLUSTERED INDEX IX_ai_marking_ledger_job_id ON ai_marking_ledger(ai_marking_job_id)
    `);

    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ai_marking_pricing' AND xtype='U')
      CREATE TABLE ai_marking_pricing (
        id INT IDENTITY(1,1) PRIMARY KEY,
        price_per_answer DECIMAL(18,4) NOT NULL,
        currency NVARCHAR(10) NOT NULL DEFAULT 'KES',
        volume_discount_json NVARCHAR(MAX) NULL,
        institution_wallets_enabled BIT NOT NULL DEFAULT 1,
        teacher_wallets_enabled BIT NOT NULL DEFAULT 0,
        effective_from DATETIME NOT NULL DEFAULT GETDATE(),
        set_by INT NULL,
        notes NVARCHAR(500) NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT CK_ai_marking_pricing_price_nonneg CHECK (price_per_answer >= 0)
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = 'IX_ai_marking_pricing_effective')
      AND EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ai_marking_pricing' AND xtype='U')
      CREATE NONCLUSTERED INDEX IX_ai_marking_pricing_effective ON ai_marking_pricing(effective_from DESC)
    `);

    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ai_marking_jobs' AND xtype='U')
      AND EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='main_examinations' AND xtype='U')
      CREATE TABLE ai_marking_jobs (
        id INT IDENTITY(1,1) PRIMARY KEY,
        e_assessment_id INT NULL,
        main_examination_id INT NULL,
        teacher_id INT NOT NULL,
        selection_criteria NVARCHAR(MAX) NULL,
        wallet_id INT NOT NULL,
        pricing_id INT NULL,
        eligible_count INT NOT NULL DEFAULT 0,
        reserved_count INT NOT NULL DEFAULT 0,
        processed_count INT NOT NULL DEFAULT 0,
        failed_count INT NOT NULL DEFAULT 0,
        cancelled_count INT NOT NULL DEFAULT 0,
        unit_price DECIMAL(18,4) NOT NULL,
        quoted_total DECIMAL(18,4) NOT NULL,
        actual_total DECIMAL(18,4) NOT NULL DEFAULT 0,
        currency NVARCHAR(10) NOT NULL DEFAULT 'KES',
        model NVARCHAR(100) NULL,
        provider NVARCHAR(50) NULL,
        status NVARCHAR(20) NOT NULL DEFAULT 'pending',
        idempotency_key NVARCHAR(100) NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE(),
        completedAt DATETIME NULL,
        CONSTRAINT CK_ai_marking_jobs_status CHECK (status IN ('pending','reserved','processing','completed','failed','cancelled')),
        CONSTRAINT CK_ai_marking_jobs_counts_nonneg CHECK (eligible_count >= 0 AND reserved_count >= 0 AND processed_count >= 0 AND failed_count >= 0 AND cancelled_count >= 0),
        CONSTRAINT FK_ai_marking_jobs_wallet FOREIGN KEY (wallet_id) REFERENCES ai_marking_wallets(id),
        CONSTRAINT FK_ai_marking_jobs_pricing FOREIGN KEY (pricing_id) REFERENCES ai_marking_pricing(id),
        CONSTRAINT FK_ai_marking_jobs_main_exam FOREIGN KEY (main_examination_id) REFERENCES main_examinations(id)
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = 'UQ_ai_marking_jobs_idempotency_key')
      AND EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ai_marking_jobs' AND xtype='U')
      CREATE UNIQUE NONCLUSTERED INDEX UQ_ai_marking_jobs_idempotency_key
        ON ai_marking_jobs(idempotency_key) WHERE idempotency_key IS NOT NULL
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = 'IX_ai_marking_jobs_status')
      AND EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ai_marking_jobs' AND xtype='U')
      CREATE NONCLUSTERED INDEX IX_ai_marking_jobs_status ON ai_marking_jobs(status)
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = 'IX_ai_marking_jobs_teacher')
      AND EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ai_marking_jobs' AND xtype='U')
      CREATE NONCLUSTERED INDEX IX_ai_marking_jobs_teacher ON ai_marking_jobs(teacher_id)
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = 'IX_ai_marking_jobs_assessment')
      AND EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ai_marking_jobs' AND xtype='U')
      CREATE NONCLUSTERED INDEX IX_ai_marking_jobs_assessment ON ai_marking_jobs(e_assessment_id)
    `);

    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ai_marking_evaluations' AND xtype='U')
      AND EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ai_marking_jobs' AND xtype='U')
      CREATE TABLE ai_marking_evaluations (
        id INT IDENTITY(1,1) PRIMARY KEY,
        ai_marking_job_id INT NOT NULL,
        submission_id INT NOT NULL,
        question_id INT NOT NULL,
        answer_id INT NULL,
        answer_content_hash CHAR(64) NOT NULL,
        marking_guide_hash CHAR(64) NULL,
        model NVARCHAR(100) NOT NULL,
        prompt_version NVARCHAR(30) NOT NULL,
        criteria_json NVARCHAR(MAX) NULL,
        suggested_total DECIMAL(6,2) NOT NULL,
        max_marks DECIMAL(6,2) NOT NULL,
        review_flags NVARCHAR(MAX) NULL,
        token_usage_json NVARCHAR(MAX) NULL,
        processing_cost DECIMAL(10,4) NULL,
        status NVARCHAR(20) NOT NULL DEFAULT 'pending',
        teacher_final_mark DECIMAL(6,2) NULL,
        teacher_approved_by INT NULL,
        teacher_approved_at DATETIME NULL,
        createdAt DATETIME NOT NULL DEFAULT GETDATE(),
        CONSTRAINT CK_ai_marking_evaluations_status CHECK (status IN ('pending','success','failed','needs_review')),
        CONSTRAINT CK_ai_marking_evaluations_marks_bounds CHECK (suggested_total >= 0 AND suggested_total <= max_marks),
        CONSTRAINT FK_ai_marking_evaluations_job FOREIGN KEY (ai_marking_job_id) REFERENCES ai_marking_jobs(id)
      )
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = 'IX_ai_marking_evaluations_job')
      AND EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ai_marking_evaluations' AND xtype='U')
      CREATE NONCLUSTERED INDEX IX_ai_marking_evaluations_job ON ai_marking_evaluations(ai_marking_job_id)
    `);
    await pool.request().query(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = 'UQ_ai_marking_evaluations_job_submission_question')
      AND EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='ai_marking_evaluations' AND xtype='U')
      CREATE UNIQUE NONCLUSTERED INDEX UQ_ai_marking_evaluations_job_submission_question
        ON ai_marking_evaluations(ai_marking_job_id, submission_id, question_id)
    `);

    // AI marking Phase-2 fixes (reserved_delta, append-only triggers, scheme
    // versions, adjustment log, ...). Kept in its own module so this
    // already-huge function stays readable; never throws.
    await require("./aiMarkingSchema").ensureAiMarkingSchemaUpgrades(pool);

    // update 83: the e-assessment markers list (not Who teaches what) and the setter-marks-own-assessment columns
    // (late in the run, so e_assessments.delivery already exists for the backfill)
    try { await require("./eaMarkers").ensureTable(pool); } catch (e) { console.error("EA MARKERS TABLE:", e.message); }
    try { await require("./eaSetterMarking").ensureColumns(pool); } catch (e) { console.error("EA SETTER MARKING COLUMNS:", e.message); }

    // Missing non-clustered indexes across the app (see utils/indexSpecs.js and
    // migrations/2026-10-19_add_missing_indexes.sql). Runs LAST so every table
    // and column created/altered above already exists. Never throws.
    await require("./indexSpecs").ensureIndexes(pool);

    console.log("✅ Schema check complete (election_* Student Council tables, Notifications, Notifications.link, Notifications.archivedAt, Notifications/ScheduledNotifications.createdByName, ScheduledNotifications, NotificationSettings, PortalPageSettings, e_assessment_question_setters, questions_deadline, leave_outs.leave_type, leave_outs approval-workflow columns, leave_outs gate-verification columns, leave_outs code-verification columns, meal_daily_codes, leave_auto_approve, mustChangePassword, Users.permissions, Users.name, staff→sub_admin migration, Students/Teachers.photoUrl, Students.profileCompleted, student_profile_change_requests, website_content, contact_messages, newsletter_subscribers, e_assessments.cover_page_url, e_assessments.cover_page_width/height, e_assessment_question_images, e_assessment_violation_photos, e_assessment_sync_devices, e_assessment_sync_devices.tenant_key, e_assessment_sync_device_assessments, e_assessment_sync_logs, e_assessment_submissions.sync_batch_id, SchoolSettings, SchoolOfficials, SchoolOfficials.stampUrl, ClassTeachers.stampUrl, GradingSystem, main_examinations, exam_subject_sessions, exam_audit_log, Assessments.examScope/sourceSystem/sourceRefId, Marks indexes, main_examinations.is_report_exam, institution_wallets, wallet_ledger, institution_payments, credit_issuances, student_exam_entitlements, institution_exam_billing_settings, student_exam_payments, finance_audit_log, finance_invoices, finance_receipts, Users.mfaSecret/mfaEnabled, ai_marking_wallets, ai_marking_ledger, ai_marking_pricing, ai_marking_jobs, ai_marking_evaluations, ai_marking_scheme_versions, ai_marking_adjustments)");
  } catch (err) {
    console.error("⚠️  Schema ensure failed:", err.message);
  }
}

module.exports = { ensureSchema };