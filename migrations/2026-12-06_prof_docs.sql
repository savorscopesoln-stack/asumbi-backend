-- Update 27: Professional Documents (routes/profDocs.js). Also created on start-up by ensureProfDocsSchema();
-- this script is for DBAs who pre-create schema.
IF OBJECT_ID(N'prof_docs', N'U') IS NULL
CREATE TABLE prof_docs (
  id INT IDENTITY(1,1) PRIMARY KEY,
  teacher_id INT NOT NULL,
  teacher_name NVARCHAR(160) NULL,
  kind NVARCHAR(20) NOT NULL,
  format NVARCHAR(20) NOT NULL,
  subject_id INT NULL,
  subject NVARCHAR(160) NOT NULL,
  class_id INT NULL,
  class_name NVARCHAR(120) NOT NULL,
  term INT NOT NULL,
  year INT NOT NULL,
  title NVARCHAR(200) NULL,
  design_key NVARCHAR(90) NULL,
  source_id INT NULL,
  header_json NVARCHAR(MAX) NULL,
  body_json NVARCHAR(MAX) NULL,
  status NVARCHAR(20) NOT NULL DEFAULT 'draft',
  submitted_at DATETIME NULL,
  reviewed_by INT NULL,
  reviewed_by_name NVARCHAR(160) NULL,
  reviewed_at DATETIME NULL,
  approved_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT GETDATE(),
  updated_at DATETIME NOT NULL DEFAULT GETDATE()
);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_prof_docs_term' AND object_id = OBJECT_ID(N'prof_docs'))
CREATE INDEX IX_prof_docs_term ON prof_docs (year, term, kind) INCLUDE (teacher_id, status);
IF OBJECT_ID(N'prof_doc_comments', N'U') IS NULL
CREATE TABLE prof_doc_comments (
  id INT IDENTITY(1,1) PRIMARY KEY,
  doc_id INT NOT NULL,
  author_id INT NULL,
  author_name NVARCHAR(160) NULL,
  action NVARCHAR(20) NOT NULL DEFAULT 'comment',
  body NVARCHAR(2000) NULL,
  created_at DATETIME NOT NULL DEFAULT GETDATE()
);
IF OBJECT_ID(N'prof_curriculum', N'U') IS NULL
CREATE TABLE prof_curriculum (
  id INT IDENTITY(1,1) PRIMARY KEY,
  base_key NVARCHAR(90) NULL,
  subject NVARCHAR(160) NOT NULL,
  level NVARCHAR(80) NULL,
  grade INT NULL,
  lessons_per_week INT NULL,
  edition NVARCHAR(160) NULL,
  strands NVARCHAR(MAX) NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT GETDATE(),
  updated_by NVARCHAR(160) NULL
);
IF OBJECT_ID(N'prof_settings', N'U') IS NULL
CREATE TABLE prof_settings (
  store_key NVARCHAR(40) NOT NULL PRIMARY KEY,
  value NVARCHAR(MAX) NULL,
  updated_at DATETIME NOT NULL DEFAULT GETDATE()
);
