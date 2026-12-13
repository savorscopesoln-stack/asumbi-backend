/* =========================================================================
   STORES & ASSETS SCHEMA (update 93). Called from utils/ensureSchema.js. Safe to run on every start.
     store_items           what the store keeps (food, cleaning, stationery…): unit, balance, stock value
     store_moves           every delivery (+), issue (-), stock-count correction (+/-) and student issue (-)
     store_student_issues  uniform / textbook / equipment given to a student — a RECORD only, never a fees charge
     school_assets         the asset register: item, location, condition, value (a simple list)
========================================================================= */
const tableIfMissing = (name, body) => `
  IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='${name}' AND xtype='U')
  CREATE TABLE ${name} (${body})`;

const indexIfMissing = (table, index, cols) => `
  IF OBJECT_ID(N'${table}', N'U') IS NOT NULL AND NOT EXISTS (SELECT * FROM sys.indexes WHERE name = N'${index}' AND object_id = OBJECT_ID(QUOTENAME(N'${table}')))
  CREATE INDEX ${index} ON ${table} (${cols})`;

const SCHEMA = [
  tableIfMissing("store_items", `
    id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    name NVARCHAR(150) NOT NULL,
    category NVARCHAR(20) NOT NULL,
    unit NVARCHAR(20) NOT NULL,
    reorder_level DECIMAL(14,3) NULL,
    balance DECIMAL(14,3) NOT NULL CONSTRAINT DF_store_items_balance DEFAULT 0,
    stock_value DECIMAL(14,2) NOT NULL CONSTRAINT DF_store_items_value DEFAULT 0,
    last_cost DECIMAL(12,2) NULL,
    active BIT NOT NULL CONSTRAINT DF_store_items_active DEFAULT 1,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NULL`),

  tableIfMissing("store_moves", `
    id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    item_id INT NOT NULL,
    move_date DATE NOT NULL,
    kind NVARCHAR(12) NOT NULL,
    qty DECIMAL(14,3) NOT NULL,
    unit_cost DECIMAL(12,2) NULL,
    line_value DECIMAL(14,2) NOT NULL,
    balance_after DECIMAL(14,3) NOT NULL,
    supplier NVARCHAR(150) NULL,
    ref_no NVARCHAR(60) NULL,
    issued_to NVARCHAR(100) NULL,
    meal NVARCHAR(20) NULL,
    student_issue_id INT NULL,
    note NVARCHAR(300) NULL,
    by_name NVARCHAR(200) NULL,
    created_at DATETIME NOT NULL`),
  indexIfMissing("store_moves", "IX_store_moves_date", "move_date, kind"),
  indexIfMissing("store_moves", "IX_store_moves_item", "item_id, move_date"),

  tableIfMissing("store_student_issues", `
    id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    student_id INT NOT NULL,
    class_name NVARCHAR(100) NULL,
    item_id INT NULL,
    item_name NVARCHAR(150) NOT NULL,
    kind NVARCHAR(20) NOT NULL,
    qty DECIMAL(14,3) NOT NULL,
    issue_date DATE NOT NULL,
    note NVARCHAR(300) NULL,
    by_name NVARCHAR(200) NULL,
    created_at DATETIME NOT NULL`),
  indexIfMissing("store_student_issues", "IX_store_student_issues_student", "student_id, issue_date"),

  tableIfMissing("school_assets", `
    id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    name NVARCHAR(150) NOT NULL,
    category NVARCHAR(40) NULL,
    location NVARCHAR(100) NULL,
    condition NVARCHAR(12) NOT NULL,
    quantity INT NOT NULL CONSTRAINT DF_school_assets_qty DEFAULT 1,
    value_kes DECIMAL(14,2) NULL,
    serial_no NVARCHAR(80) NULL,
    acquired_on DATE NULL,
    note NVARCHAR(300) NULL,
    updated_by_name NVARCHAR(200) NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NULL`),
];

async function ensureStoresSchema(pool) {
  for (const q of SCHEMA) {
    try {
      await pool.request().query(q);
    } catch (e) {
      console.error("⚠️  Stores schema step failed:", e.message);
    }
  }
}

module.exports = { SCHEMA, ensureStoresSchema };
