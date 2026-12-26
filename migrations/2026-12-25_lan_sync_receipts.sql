-- Central school LAN sync: durable receipts and evidence de-duplication.
-- Additive; safe to run once per tenant database. No production data is changed.
IF OBJECT_ID(N'e_assessment_sync_devices', N'U') IS NOT NULL
  AND COL_LENGTH(N'e_assessment_sync_devices', N'school_server') IS NULL
  ALTER TABLE e_assessment_sync_devices ADD school_server BIT NOT NULL DEFAULT 0;
IF OBJECT_ID(N'e_assessment_sync_receipts', N'U') IS NULL
BEGIN
  CREATE TABLE e_assessment_sync_receipts (
    device_id INT NOT NULL,
    e_assessment_id INT NOT NULL,
    batch_id NVARCHAR(64) NOT NULL,
    payload_hash NVARCHAR(64) NOT NULL,
    inserted_count INT NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL DEFAULT GETDATE(),
    CONSTRAINT PK_e_assessment_sync_receipts PRIMARY KEY (device_id,e_assessment_id,batch_id)
  );
END;
IF OBJECT_ID(N'e_assessment_sync_evidence', N'U') IS NULL
BEGIN
  CREATE TABLE e_assessment_sync_evidence (
    evidence_id NVARCHAR(64) NOT NULL PRIMARY KEY,
    e_assessment_id INT NOT NULL,
    student_id INT NOT NULL,
    device_id INT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT GETDATE()
  );
END;
IF OBJECT_ID(N'e_assessment_sync_events', N'U') IS NULL
BEGIN
  CREATE TABLE e_assessment_sync_events (event_id NVARCHAR(64) NOT NULL PRIMARY KEY, created_at DATETIME NOT NULL DEFAULT GETDATE());
END;
IF COL_LENGTH(N'e_assessment_submissions', N'sync_batch_id') IS NULL
  AND OBJECT_ID(N'e_assessment_submissions', N'U') IS NOT NULL
  ALTER TABLE e_assessment_submissions ADD sync_batch_id NVARCHAR(64) NULL;
IF OBJECT_ID(N'e_assessment_submissions', N'U') IS NOT NULL
  AND COL_LENGTH(N'e_assessment_submissions', N'sync_batch_id') IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(N'e_assessment_submissions') AND name='IX_ea_sync_batch')
  CREATE INDEX IX_ea_sync_batch ON e_assessment_submissions(sync_batch_id) WHERE sync_batch_id IS NOT NULL;
IF OBJECT_ID(N'e_assessment_violation_photos', N'U') IS NOT NULL
BEGIN
  IF COL_LENGTH(N'e_assessment_violation_photos', N'question_id') IS NULL ALTER TABLE e_assessment_violation_photos ADD question_id INT NULL;
  IF COL_LENGTH(N'e_assessment_violation_photos', N'question_number') IS NULL ALTER TABLE e_assessment_violation_photos ADD question_number INT NULL;
  IF COL_LENGTH(N'e_assessment_violation_photos', N'question_text') IS NULL ALTER TABLE e_assessment_violation_photos ADD question_text NVARCHAR(MAX) NULL;
  IF COL_LENGTH(N'e_assessment_violation_photos', N'answer_text') IS NULL ALTER TABLE e_assessment_violation_photos ADD answer_text NVARCHAR(MAX) NULL;
  IF COL_LENGTH(N'e_assessment_violation_photos', N'screenshot_url') IS NULL ALTER TABLE e_assessment_violation_photos ADD screenshot_url NVARCHAR(500) NULL;
END;
