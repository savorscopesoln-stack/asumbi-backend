/**
 * Fee structures — one table (additive; never throws from server start-up).
 *
 *   fee_structures   a school's published fee structure for some classes and an academic year:
 *                    vote heads x terms (items_json), due date per term, notes, who it applies to
 *                    (all / boarders / day scholars), draft or published, the short public link
 *                    code, and which terms were already billed from it.
 */
const STATEMENTS = [
  `IF OBJECT_ID(N'fee_structures', N'U') IS NULL
   CREATE TABLE fee_structures (
     id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_fee_structures PRIMARY KEY,
     name NVARCHAR(120) NOT NULL,
     academic_year NVARCHAR(20) NOT NULL,
     classes_json NVARCHAR(MAX) NOT NULL,
     residence NVARCHAR(10) NOT NULL CONSTRAINT DF_fee_structures_residence DEFAULT N'all',
     terms_json NVARCHAR(MAX) NOT NULL,
     items_json NVARCHAR(MAX) NOT NULL,
     due_dates_json NVARCHAR(MAX) NULL,
     notes NVARCHAR(2000) NULL,
     status NVARCHAR(16) NOT NULL CONSTRAINT DF_fee_structures_status DEFAULT N'draft',
     share_code NVARCHAR(16) NULL,
     billed_json NVARCHAR(MAX) NULL,
     published_at DATETIME2 NULL,
     last_sent_at DATETIME2 NULL,
     created_by NVARCHAR(100) NULL,
     created_at DATETIME2 NOT NULL CONSTRAINT DF_fee_structures_created DEFAULT SYSUTCDATETIME(),
     updated_by NVARCHAR(100) NULL,
     updated_at DATETIME2 NULL
   )`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE OBJECT_SCHEMA_NAME(object_id) = SCHEMA_NAME() AND name = N'UX_fee_structures_share_code' AND object_id = OBJECT_ID(N'fee_structures'))
   EXEC(N'CREATE UNIQUE INDEX UX_fee_structures_share_code ON fee_structures (share_code) WHERE share_code IS NOT NULL')`,
];

async function ensureFeeStructuresSchema(pool) {
  for (const stmt of STATEMENTS) {
    try {
      await pool.request().batch(stmt);
    } catch (e) {
      console.warn("[fee-structures] schema step skipped:", e.message);
    }
  }
}

module.exports = { ensureFeeStructuresSchema, STATEMENTS };
