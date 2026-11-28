/* =========================================================================
   Archived (Past) examinations — one shared definition.

   Archiving a main examination (main_examinations.status = 'archived') files
   EVERYTHING about it out of sight: its papers, submissions, device locks,
   exam sessions, marking sessions/allocations, remark requests, released-marks
   list, deadlines and stats. The only places that still show its marks are the
   Marks table and the report form / report card (they read the Marks table,
   which archiving never touches).

   notArchived(col) → an SQL predicate that is true when the e_assessment id in
   `col` does NOT belong to an archived examination. AND it into any admin or
   teacher query that lists exam-related records.
========================================================================= */
const notArchived = (col) => `NOT EXISTS (
    SELECT 1 FROM exam_subject_sessions xs_arc
    INNER JOIN main_examinations xm_arc ON xm_arc.id = xs_arc.main_examination_id
    WHERE xs_arc.e_assessment_id = ${col} AND xm_arc.status = 'archived')`;

module.exports = { notArchived };
