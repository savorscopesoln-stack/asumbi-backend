-- School-personalized Windows EXE downloads. Additive and idempotent.
-- Existing manually registered local-sync devices remain explicitly scoped.
IF OBJECT_ID(N'e_assessment_sync_devices', N'U') IS NOT NULL
  AND COL_LENGTH(N'e_assessment_sync_devices', N'school_server') IS NULL
  ALTER TABLE e_assessment_sync_devices ADD school_server BIT NOT NULL DEFAULT 0;
