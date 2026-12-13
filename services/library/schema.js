/* =========================================================================
   LIBRARY SCHEMA (update 93). Called from utils/ensureSchema.js. Every statement is safe to run on every start.
     library_titles    one row per book (title, author, ISBN, subject, shelf, replacement price)
     library_copies    one row per physical copy; accession number LIB-00001… (printed on the QR sticker)
     library_loans     who has which copy, due date, returned / lost / damaged (+ the fees charge)
     library_settings  loan days and the most books a student may hold (one row, id = 1)
   No daily late fines (decided with the school owner): a lost or damaged book is charged to fees once,
   after the librarian confirms it.
========================================================================= */
const tableIfMissing = (name, body) => `
  IF NOT EXISTS (SELECT * FROM sysobjects WHERE id=OBJECT_ID(QUOTENAME(name)) AND name='${name}' AND xtype='U')
  CREATE TABLE ${name} (${body})`;

const indexIfMissing = (table, index, cols, extra = "") => `
  IF OBJECT_ID(N'${table}', N'U') IS NOT NULL AND NOT EXISTS (SELECT * FROM sys.indexes WHERE name = N'${index}' AND object_id = OBJECT_ID(QUOTENAME(N'${table}')))
  CREATE ${extra} INDEX ${index} ON ${table} (${cols})`;

const SCHEMA = [
  tableIfMissing("library_titles", `
    id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    title NVARCHAR(300) NOT NULL,
    author NVARCHAR(200) NULL,
    isbn NVARCHAR(20) NULL,
    publisher NVARCHAR(150) NULL,
    subject NVARCHAR(100) NULL,
    level NVARCHAR(60) NULL,
    category NVARCHAR(20) NOT NULL,
    shelf NVARCHAR(40) NULL,
    price DECIMAL(12,2) NULL,
    created_by_name NVARCHAR(200) NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NULL`),
  indexIfMissing("library_titles", "IX_library_titles_isbn", "isbn"),

  tableIfMissing("library_copies", `
    id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    title_id INT NOT NULL,
    accession_no NVARCHAR(20) NULL,
    status NVARCHAR(12) NOT NULL,
    condition NVARCHAR(12) NULL,
    note NVARCHAR(300) NULL,
    added_at DATETIME NOT NULL,
    updated_at DATETIME NULL`),
  indexIfMissing("library_copies", "UX_library_copies_accession", "accession_no", "UNIQUE") + " WHERE accession_no IS NOT NULL",
  indexIfMissing("library_copies", "IX_library_copies_title", "title_id, status"),

  tableIfMissing("library_loans", `
    id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    copy_id INT NOT NULL,
    title_id INT NOT NULL,
    borrower_type NVARCHAR(10) NOT NULL,
    student_id INT NULL,
    class_name NVARCHAR(100) NULL,
    staff_name NVARCHAR(200) NULL,
    issued_at DATETIME NOT NULL,
    due_date DATE NOT NULL,
    returned_at DATETIME NULL,
    outcome NVARCHAR(12) NULL,
    return_condition NVARCHAR(12) NULL,
    charge_amount DECIMAL(12,2) NULL,
    charge_batch NVARCHAR(40) NULL,
    note NVARCHAR(300) NULL,
    issued_by_name NVARCHAR(200) NULL,
    closed_by_name NVARCHAR(200) NULL`),
  indexIfMissing("library_loans", "IX_library_loans_open", "returned_at, due_date"),
  indexIfMissing("library_loans", "IX_library_loans_student", "student_id, returned_at"),
  indexIfMissing("library_loans", "IX_library_loans_copy", "copy_id, returned_at"),

  tableIfMissing("library_settings", `
    id INT NOT NULL PRIMARY KEY,
    loan_days INT NOT NULL,
    max_books INT NOT NULL,
    updated_at DATETIME NULL,
    updated_by_name NVARCHAR(200) NULL`),
];

async function ensureLibrarySchema(pool) {
  for (const q of SCHEMA) {
    try {
      await pool.request().query(q);
    } catch (e) {
      console.error("⚠️  Library schema step failed:", e.message);
    }
  }
}

module.exports = { SCHEMA, ensureLibrarySchema };
