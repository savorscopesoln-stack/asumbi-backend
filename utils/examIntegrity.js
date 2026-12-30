/* =========================================================================
   EXAM INTEGRITY (kiosk / anti-cheat reporting) — pure rules + schema.

   The exam page already detects suspicious actions on the device (tab
   hidden, window blurred, fullscreen exited, blocked shortcuts) and
   counts them locally. This module is the server side of that: every
   event is recorded against the exam session, serious events are tallied
   by the server (not just the browser), and when the tally reaches the
   assessment's limit the server tells the device to submit at once.

   Event types (machine) the exam page and the native apps send:
     serious — left the exam tab / window / app, exited fullscreen,
               blocked shortcut, tried to leave the kiosk, minimised,
               tried to close, threshold reached, auto-submitted.
     minor   — copy / cut / paste / right-click attempts, window refocus.
   Seriousness is decided HERE, from the type, so a tampered page cannot
   talk its way out of a flag by relabelling an event.

   Per-assessment settings (e_assessments.integrity_max_serious +
   integrity_action):
     limit  NULL -> the default below; 0 -> record only (warn + flag,
            never act); 2..20 -> act at that many serious events.
     action 'submit' (default) -> the attempt submits itself at the limit
            and is flagged for review.
            'lock' -> the device locks at the limit; the invigilator
            unlocks it from Device locks when ready (the older behaviour).
   The older lock_on_violations switch still gates everything: OFF means
   record only, whatever the limit/action.
========================================================================= */

const DEFAULT_MAX_SERIOUS = 3;
const MAX_SERIOUS_CAP = 20;

const SERIOUS_TYPES = new Set([
  "tab_hidden",
  "window_blur",
  "fullscreen_exit",
  "blocked_shortcut",
  "app_backgrounded",
  "lock_escaped",
  "window_minimized",
  "close_attempted",
  "threshold_reached",
  "auto_submitted",
]);

const MINOR_TYPES = new Set([
  "copy_attempt",
  "paste_attempt",
  "cut_attempt",
  "context_menu",
  "window_focus",
  "exam_started",
  "other",
]);

/* Is this machine type one of the serious ones? Unknown types are minor. */
const isSeriousType = (type) => SERIOUS_TYPES.has(String(type || "").toLowerCase().trim());

/* Clean a teacher-supplied limit. null/undefined -> null (use default).
   Returns null for "not provided/invalid type", else an int 0..cap. */
function cleanThreshold(v) {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) return "BAD";
  return Math.min(n, MAX_SERIOUS_CAP);
}

/* The limit that actually applies for an assessment row. */
function effectiveThreshold(row) {
  const lockOn = !row || row.lock_on_violations == null ? true : !!row.lock_on_violations;
  if (!lockOn) return 0;
  const raw = row ? row.integrity_max_serious : null;
  if (raw == null) return DEFAULT_MAX_SERIOUS;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, MAX_SERIOUS_CAP) : DEFAULT_MAX_SERIOUS;
}

/* Clean a teacher-supplied action. null -> null (use default). */
function cleanAction(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).toLowerCase();
  return s === "submit" || s === "lock" ? s : "BAD";
}

/* What happens at the limit for an assessment row (default: submit). */
const effectiveAction = (row) => (row && row.integrity_action === "lock" ? "lock" : "submit");

/* What should happen after recording an event, given the session's serious
   tally (including the event just recorded), the effective limit and the
   assessment's chosen action: "submit" | "lock" | "record". */
function actionFor(seriousCount, threshold, action) {
  const t = Number(threshold) || 0;
  if (t > 0 && Number(seriousCount) >= t) return action === "lock" ? "lock" : "submit";
  return "record";
}

/* Human label for a type, when the client did not send one. */
const TYPE_LABELS = {
  tab_hidden: "Left the exam tab",
  window_blur: "Switched away from the exam window",
  fullscreen_exit: "Exited fullscreen",
  blocked_shortcut: "Attempted a blocked shortcut",
  app_backgrounded: "Left the exam app",
  lock_escaped: "Tried to leave the exam kiosk",
  window_minimized: "Minimised the exam window",
  close_attempted: "Tried to close the exam window",
  threshold_reached: "Serious-event limit reached",
  auto_submitted: "Exam submitted automatically",
  copy_attempt: "Tried to copy",
  paste_attempt: "Tried to paste",
  cut_attempt: "Tried to cut",
  context_menu: "Right-clicked during the exam",
  window_focus: "Returned to the exam window",
  exam_started: "Exam started",
  other: "Suspicious activity",
};
const labelFor = (type, given) => {
  const g = String(given || "").trim().slice(0, 300);
  if (g) return g;
  return TYPE_LABELS[String(type || "").toLowerCase().trim()] || TYPE_LABELS.other;
};

const cleanType = (v) => String(v || "other").toLowerCase().trim().slice(0, 60) || "other";

/* ------------------------------------------------------------------ schema
   Created on first use (the examMode routes' pattern). The events table is
   append-only evidence; the limit column sits on e_assessments. */
const ensureReady = new WeakSet();
async function ensure(pool) {
  if (!pool || ensureReady.has(pool)) return;
  await pool.request().query(`
    IF NOT EXISTS (SELECT * FROM sysobjects WHERE id = OBJECT_ID(N'exam_integrity_events') AND name = N'exam_integrity_events' AND xtype = 'U')
    CREATE TABLE exam_integrity_events (
      id INT IDENTITY(1,1) PRIMARY KEY,
      e_assessment_id INT NOT NULL,
      student_id INT NOT NULL,
      student_name NVARCHAR(200) NULL,
      session_id INT NULL,
      event_type NVARCHAR(60) NOT NULL,
      label NVARCHAR(300) NULL,
      serious BIT NOT NULL DEFAULT 0,
      submit_now BIT NOT NULL DEFAULT 0,
      created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
    );
    IF COL_LENGTH(N'e_assessments', N'integrity_max_serious') IS NULL
      ALTER TABLE e_assessments ADD integrity_max_serious INT NULL;
    IF COL_LENGTH(N'e_assessments', N'integrity_action') IS NULL
      ALTER TABLE e_assessments ADD integrity_action NVARCHAR(10) NULL;
    IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = N'IX_exam_integrity_assessment' AND object_id = OBJECT_ID(N'exam_integrity_events'))
    CREATE INDEX IX_exam_integrity_assessment ON exam_integrity_events (e_assessment_id, student_id, created_at);
  `);
  ensureReady.add(pool);
}

module.exports = {
  DEFAULT_MAX_SERIOUS,
  MAX_SERIOUS_CAP,
  SERIOUS_TYPES,
  MINOR_TYPES,
  isSeriousType,
  cleanThreshold,
  cleanAction,
  effectiveThreshold,
  effectiveAction,
  actionFor,
  labelFor,
  cleanType,
  TYPE_LABELS,
  ensure,
  __ensureReadyForTest: ensureReady,
};
