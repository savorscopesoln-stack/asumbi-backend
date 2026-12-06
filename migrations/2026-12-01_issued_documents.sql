-- Update 16: document registry for printed-document verification (utils/docKit/registry.js).
-- Also created on first use by registry.ensureTable(); this script is for DBAs who pre-create schema.
IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='issued_documents' AND xtype='U')
BEGIN
  CREATE TABLE issued_documents (
    id INT IDENTITY(1,1) PRIMARY KEY,
    doc_no NVARCHAR(40) NOT NULL,
    code CHAR(14) NOT NULL,
    doc_type NVARCHAR(40) NOT NULL,
    ref_key NVARCHAR(160) NOT NULL,
    title NVARCHAR(200) NOT NULL,
    holder NVARCHAR(120) NULL,
    facts NVARCHAR(MAX) NULL,
    content_hash CHAR(64) NOT NULL,
    issued_by INT NULL,
    issued_at DATETIME2 NOT NULL CONSTRAINT DF_issued_documents_at DEFAULT SYSUTCDATETIME(),
    revoked_at DATETIME2 NULL,
    revoke_reason NVARCHAR(300) NULL
  );
  CREATE UNIQUE INDEX UX_issued_documents_code ON issued_documents(code);
  CREATE INDEX IX_issued_documents_ref ON issued_documents(doc_type, ref_key, content_hash);
END
GO

-- Update 22: who revoked a document (the Issued documents register shows it). Also added on first use by registry.ensureTable().
IF COL_LENGTH('issued_documents', 'revoked_by') IS NULL ALTER TABLE issued_documents ADD revoked_by INT NULL;
IF COL_LENGTH('issued_documents', 'revoked_by_name') IS NULL ALTER TABLE issued_documents ADD revoked_by_name NVARCHAR(120) NULL;
GO

-- Update 22: which individual reports the report download link offers (NULL = progress and performance, '' = none).
-- Also added on first use by downloadAccess.ensureTable().
IF OBJECT_ID('ReportDownloadAccess', 'U') IS NOT NULL AND COL_LENGTH('ReportDownloadAccess', 'personalReports') IS NULL
  ALTER TABLE ReportDownloadAccess ADD personalReports NVARCHAR(60) NULL;
GO
