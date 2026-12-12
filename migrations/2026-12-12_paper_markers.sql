/* =========================================================================
   update 70 (V18.23) — paper-exam markers, "Request marks", one mark per row
   Safe to run more than once. The server makes the same changes at start-up
   (utils/ensureSchema.js), except STEP 3, which deletes data and is manual.
========================================================================= */

/* STEP 1: who types the marks of each paper in each class (one teacher per paper and class) */
IF OBJECT_ID(N'exam_paper_markers', N'U') IS NULL
CREATE TABLE exam_paper_markers (
  id INT IDENTITY(1,1) PRIMARY KEY,
  exam_subject_session_id INT NOT NULL,
  class_id INT NOT NULL,
  teacher_id INT NOT NULL,
  assigned_by INT NULL,
  assigned_at DATETIME NOT NULL DEFAULT GETDATE()
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'exam_paper_markers') AND name = N'UX_exam_paper_markers_paper_class')
CREATE UNIQUE INDEX UX_exam_paper_markers_paper_class ON exam_paper_markers (exam_subject_session_id, class_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'exam_paper_markers') AND name = N'IX_exam_paper_markers_teacher')
CREATE INDEX IX_exam_paper_markers_teacher ON exam_paper_markers (teacher_id);
GO

/* STEP 2: the office's "Request marks" switch on each exam */
IF COL_LENGTH(N'main_examinations', N'marks_requested_at') IS NULL
ALTER TABLE main_examinations ADD marks_requested_at DATETIME NULL;
GO
IF COL_LENGTH(N'main_examinations', N'marks_requested_by') IS NULL
ALTER TABLE main_examinations ADD marks_requested_by INT NULL;
GO

/* STEP 3 (manual): duplicate marks. First look at them: */
SELECT assessmentId, subjectId, studentId, COUNT(*) AS copies
FROM Marks GROUP BY assessmentId, subjectId, studentId HAVING COUNT(*) > 1;
GO
/* Then, after checking, keep the newest copy of each (remove the comment marks to run):
WITH d AS (
  SELECT id, ROW_NUMBER() OVER (PARTITION BY assessmentId, subjectId, studentId ORDER BY id DESC) AS n FROM Marks
)
DELETE FROM d WHERE n > 1;
*/

/* STEP 4: one mark per student, assessment and subject (only once there are no duplicates) */
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'Marks') AND name = N'UX_Marks_assessment_subject_student')
   AND NOT EXISTS (SELECT 1 FROM Marks GROUP BY assessmentId, subjectId, studentId HAVING COUNT(*) > 1)
CREATE UNIQUE NONCLUSTERED INDEX UX_Marks_assessment_subject_student ON Marks (assessmentId, subjectId, studentId);
GO
