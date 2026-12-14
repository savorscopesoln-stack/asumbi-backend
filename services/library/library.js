/* =========================================================================
   LIBRARY (update 93) — the librarian's page ("Library" page key; the principal = admin).
     Catalogue   a title (book) with N copies; each copy gets an accession number LIB-00001… printed on a QR
                 sticker (services/library/stickers.js). A book can also be found by its ISBN barcode or by
                 typing the number (123, LIB-123 or LIB-00123).
     Lend        scan / type the copy (or the ISBN: the first copy on the shelf), pick the student (or type a
                 staff name). Due date = today + loan days. A student holds at most max_books (0 = no limit).
     Return      scan / type the copy; an ISBN with several copies out asks which borrower.
     Overdue     open loans past the due date. NO fines (school owner's decision).
     Lost/damaged the librarian confirms; the replacement price goes to the student's fees (studentFees
                 addCharges, category "Library"). Staff borrowers: recorded, never charged. 0 = no charge.
     Clearance   graduation candidates with no books out can be cleared for the library (grad_candidates.clear_library).
========================================================================= */
const sql = require("mssql");
const C = require("../care/common");

const CATEGORIES = [["textbook", "Textbook"], ["reader", "Set book / reader"], ["reference", "Reference"], ["revision", "Revision book"], ["fiction", "Story book"], ["activity", "Activity book"], ["other", "Other"]]; // update 99: activity books
const CATEGORY_LABEL = Object.fromEntries(CATEGORIES);
const CONDITIONS = [["new", "New"], ["good", "Good"], ["fair", "Fair"], ["poor", "Poor"]];
const CONDITION_LABEL = Object.fromEntries(CONDITIONS);
const COPY_STATUS = { in: "On the shelf", out: "On loan", lost: "Lost", damaged: "Damaged", withdrawn: "Withdrawn" };
const DEFAULTS = { loan_days: 14, max_books: 3 };
const MAX_COPIES_AT_ONCE = 200;

/* ---------------- pure helpers ---------------- */

/* Pure: 'LIB-00012' from 12. */
const accessionOf = (n) => `LIB-${String(n).padStart(5, "0")}`;

/* Pure: ISBN check. Returns the 13-digit form (ISBN-10 converted) or null. */
function normIsbn(v) {
  const s = String(v || "").toUpperCase().replace(/[\s-]/g, "");
  if (/^\d{9}[\dX]$/.test(s)) {
    let sum = 0;
    for (let i = 0; i < 10; i++) sum += (s[i] === "X" ? 10 : Number(s[i])) * (10 - i);
    if (sum % 11 !== 0) return null;
    const core = `978${s.slice(0, 9)}`;
    return core + ean13Check(core);
  }
  if (/^\d{13}$/.test(s)) return ean13Check(s.slice(0, 12)) === s[12] ? s : null;
  return null;
}
function ean13Check(twelve) {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(twelve[i]) * (i % 2 ? 3 : 1);
  return String((10 - (sum % 10)) % 10);
}

/* Pure: what a scanned or typed code means.
   { kind: "copy", accession } | { kind: "isbn", isbn } | { kind: "bad" } */
function parseCode(raw) {
  const s = String(raw || "").trim().toUpperCase();
  if (!s) return { kind: "bad" };
  const lib = s.match(/^LIB[\s-]*0*(\d{1,9})$/);
  if (lib) return { kind: "copy", accession: accessionOf(Number(lib[1])) };
  const isbn = normIsbn(s);
  if (isbn) return { kind: "isbn", isbn };
  const digits = s.replace(/[\s-]/g, "");
  if (/^\d{1,7}$/.test(digits) && Number(digits) > 0) return { kind: "copy", accession: accessionOf(Number(digits)) };
  return { kind: "bad" };
}

/* Pure: 'YYYY-MM-DD' + n days. */
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const money = (v) => {
  if (v === "" || v === null || v === undefined) return null;
  const n = Math.round(Number(String(v).replace(/,/g, "")) * 100) / 100;
  return Number.isFinite(n) ? n : NaN;
};

/* Pure: validate a title from the form. */
function validateTitle(body, { creating = true } = {}) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const isbnRaw = C.oneLine(b.isbn, 20);
  const v = {
    title: C.oneLine(b.title, 300),
    author: C.oneLine(b.author, 200) || null,
    isbn: isbnRaw ? normIsbn(isbnRaw) : null,
    publisher: C.oneLine(b.publisher, 150) || null,
    subject: C.oneLine(b.subject, 100) || null,
    level: C.oneLine(b.level, 60) || null,
    category: CATEGORY_LABEL[b.category] ? b.category : "textbook",
    shelf: C.oneLine(b.shelf, 40) || null,
    price: money(b.price),
    copies: creating ? Number.parseInt(b.copies === undefined || b.copies === "" ? 1 : b.copies, 10) : 0,
    condition: CONDITION_LABEL[b.condition] ? b.condition : "new",
  };
  const errors = [];
  if (v.title.length < 2) errors.push("the title");
  if (isbnRaw && !v.isbn) errors.push("a correct ISBN (10 or 13 digits, or leave it empty)");
  if (Number.isNaN(v.price) || (v.price !== null && (v.price < 0 || v.price > 1000000))) errors.push("a replacement price between 0 and 1,000,000 (or leave it empty)");
  if (creating && (!Number.isInteger(v.copies) || v.copies < 0 || v.copies > MAX_COPIES_AT_ONCE)) errors.push(`the number of copies (0 to ${MAX_COPIES_AT_ONCE})`);
  return errors.length ? { ok: false, message: `Fill in ${errors.join(", ")}.` } : { ok: true, value: v };
}

/* Pure: validate the settings form. */
function validateSettings(body) {
  const b = body || {};
  const loan_days = Number.parseInt(b.loan_days, 10);
  const max_books = Number.parseInt(b.max_books, 10);
  if (!Number.isInteger(loan_days) || loan_days < 1 || loan_days > 180) return { ok: false, message: "Loan days must be between 1 and 180." };
  if (!Number.isInteger(max_books) || max_books < 0 || max_books > 50) return { ok: false, message: "Books per student must be between 0 (no limit) and 50." };
  return { ok: true, value: { loan_days, max_books } };
}

/* Pure: the shape the page reads for a loan row. */
function shapeLoan(r, today) {
  const due = C.dayStr(r.due_date);
  const open = !r.returned_at;
  return {
    id: r.id, copy_id: r.copy_id, title_id: r.title_id, accession_no: r.accession_no || null, title: r.title || null, author: r.author || null,
    borrower_type: r.borrower_type, student_id: r.student_id || null, student_name: r.student_name || null, admissionNo: r.admissionNo || null,
    class_name: r.studentClass || r.class_name || null, staff_name: r.staff_name || null,
    borrower: r.borrower_type === "staff" ? (r.staff_name || "Staff") : (r.student_name || `Student ${r.student_id}`),
    issued_at: C.iso(r.issued_at), due_date: due, returned_at: C.iso(r.returned_at), open,
    overdue: open && !!due && due < today, days_overdue: open && due && due < today ? C.daysBetween(due, today) : 0,
    outcome: r.outcome || (open ? null : "returned"), return_condition: r.return_condition || null,
    charge_amount: r.charge_amount === null || r.charge_amount === undefined ? null : Number(r.charge_amount),
    charge_batch: r.charge_batch || null, note: r.note || null, issued_by: r.issued_by_name || null, closed_by: r.closed_by_name || null,
    price: r.price === null || r.price === undefined ? null : Number(r.price),
  };
}

const shapeTitle = (r) => ({
  id: r.id, title: r.title, author: r.author || null, isbn: r.isbn || null, publisher: r.publisher || null, subject: r.subject || null,
  level: r.level || null, category: r.category, category_label: CATEGORY_LABEL[r.category] || r.category, shelf: r.shelf || null,
  price: r.price === null || r.price === undefined ? null : Number(r.price),
  copies: r.copies || 0, on_shelf: r.on_shelf || 0, on_loan: r.on_loan || 0, lost: r.lost || 0, damaged: r.damaged || 0,
});

const shapeCopy = (r) => ({
  id: r.id, title_id: r.title_id, accession_no: r.accession_no, status: r.status, status_label: COPY_STATUS[r.status] || r.status,
  condition: r.condition || null, note: r.note || null, added_at: C.iso(r.added_at), title: r.title || undefined,
  borrower: r.borrower || null, due_date: C.dayStr(r.due_date) || null,
});

/* ---------------- settings ---------------- */

async function getSettings(pool) {
  try {
    const r = await pool.request().query(`SELECT TOP 1 loan_days, max_books FROM library_settings WHERE id = 1`);
    const row = (r.recordset || [])[0];
    return row ? { loan_days: row.loan_days, max_books: row.max_books } : { ...DEFAULTS };
  } catch {
    return { ...DEFAULTS };
  }
}

async function saveSettings(pool, body, actor) {
  const v = validateSettings(body);
  if (!v.ok) return { status: 400, body: { message: v.message } };
  await pool.request().input("d", sql.Int, v.value.loan_days).input("m", sql.Int, v.value.max_books).input("by", sql.NVarChar(200), actor)
    .query(`IF EXISTS (SELECT 1 FROM library_settings WHERE id = 1)
              UPDATE library_settings SET loan_days = @d, max_books = @m, updated_at = GETDATE(), updated_by_name = @by WHERE id = 1
            ELSE INSERT INTO library_settings (id, loan_days, max_books, updated_at, updated_by_name) VALUES (1, @d, @m, GETDATE(), @by)`);
  return { message: "Library settings saved.", settings: v.value };
}

/* ---------------- catalogue ---------------- */

const TITLE_COUNTS = `
  SELECT t.*,
    (SELECT COUNT(*) FROM library_copies c WHERE c.title_id = t.id AND c.status <> 'withdrawn') AS copies,
    (SELECT COUNT(*) FROM library_copies c WHERE c.title_id = t.id AND c.status = 'in') AS on_shelf,
    (SELECT COUNT(*) FROM library_copies c WHERE c.title_id = t.id AND c.status = 'out') AS on_loan,
    (SELECT COUNT(*) FROM library_copies c WHERE c.title_id = t.id AND c.status = 'lost') AS lost,
    (SELECT COUNT(*) FROM library_copies c WHERE c.title_id = t.id AND c.status = 'damaged') AS damaged
  FROM library_titles t`;

async function listTitles(pool, q = {}) {
  const req = pool.request();
  const where = ["1 = 1"];
  const term = C.oneLine(q.search, 80);
  if (term) {
    req.input("q", sql.NVarChar(100), `%${term}%`);
    const isbn = normIsbn(term);
    if (isbn) req.input("isbn", sql.NVarChar(20), isbn);
    where.push(`(t.title LIKE @q OR t.author LIKE @q OR t.subject LIKE @q OR t.publisher LIKE @q${isbn ? " OR t.isbn = @isbn" : ""})`);
  }
  if (q.category && CATEGORY_LABEL[q.category]) { req.input("cat", sql.NVarChar(20), q.category); where.push("t.category = @cat"); }
  const r = await req.query(`${TITLE_COUNTS} WHERE ${where.join(" AND ")} ORDER BY t.title`);
  return { rows: (r.recordset || []).map(shapeTitle) };
}

/* Adds `count` copies of title `titleId`; accession number = LIB- + the copy id (unique, never reused). */
async function addCopies(pool, titleId, count, condition = "new") {
  const n = Math.min(Math.max(Number.parseInt(count, 10) || 0, 0), MAX_COPIES_AT_ONCE);
  if (!n) return [];
  const r = await pool.request().input("t", sql.Int, titleId).input("n", sql.Int, n).input("cond", sql.NVarChar(12), CONDITION_LABEL[condition] ? condition : "new")
    .query(`
      DECLARE @made TABLE (id INT);
      DECLARE @i INT = 0;
      WHILE @i < @n
      BEGIN
        INSERT INTO library_copies (title_id, status, condition, added_at) OUTPUT INSERTED.id INTO @made VALUES (@t, 'in', @cond, GETDATE());
        SET @i = @i + 1;
      END;
      UPDATE c SET accession_no = CONCAT('LIB-', REPLICATE('0', 5 - LEN(CAST(c.id AS NVARCHAR(12)))), c.id)
        FROM library_copies c JOIN @made m ON m.id = c.id;
      SELECT c.id, c.accession_no FROM library_copies c JOIN @made m ON m.id = c.id ORDER BY c.id;`);
  return (r.recordset || []).map((x) => ({ id: x.id, accession_no: x.accession_no || accessionOf(x.id) }));
}

async function createTitle(pool, body, actor) {
  const v = validateTitle(body);
  if (!v.ok) return { status: 400, body: { message: v.message } };
  const t = v.value;
  if (t.isbn) {
    const dup = await pool.request().input("isbn", sql.NVarChar(20), t.isbn).query(`SELECT TOP 1 id, title FROM library_titles WHERE isbn = @isbn`);
    const d = (dup.recordset || [])[0];
    if (d) return { status: 409, body: { message: `"${d.title}" already has this ISBN. Add copies to it instead.`, title_id: d.id } };
  }
  const r = await pool.request()
    .input("title", sql.NVarChar(300), t.title).input("author", sql.NVarChar(200), t.author).input("isbn", sql.NVarChar(20), t.isbn)
    .input("pub", sql.NVarChar(150), t.publisher).input("subj", sql.NVarChar(100), t.subject).input("lvl", sql.NVarChar(60), t.level)
    .input("cat", sql.NVarChar(20), t.category).input("shelf", sql.NVarChar(40), t.shelf).input("price", sql.Decimal(12, 2), t.price)
    .input("by", sql.NVarChar(200), actor)
    .query(`INSERT INTO library_titles (title, author, isbn, publisher, subject, level, category, shelf, price, created_by_name, created_at)
            OUTPUT INSERTED.id VALUES (@title, @author, @isbn, @pub, @subj, @lvl, @cat, @shelf, @price, @by, GETDATE())`);
  const id = r.recordset && r.recordset[0] && r.recordset[0].id;
  if (!id) return { status: 500, body: { message: "Could not save the book. Try again." } };
  const copies = await addCopies(pool, id, t.copies, t.condition);
  return { id, copies, message: copies.length ? `Book added with ${copies.length} cop${copies.length === 1 ? "y" : "ies"} (${copies[0].accession_no}${copies.length > 1 ? ` to ${copies[copies.length - 1].accession_no}` : ""}). Print the stickers.` : "Book added. Add copies to lend it." };
}

async function updateTitle(pool, id, body) {
  const tid = Number.parseInt(id, 10);
  const v = validateTitle(body, { creating: false });
  if (!v.ok) return { status: 400, body: { message: v.message } };
  const t = v.value;
  if (t.isbn) {
    const dup = await pool.request().input("isbn", sql.NVarChar(20), t.isbn).input("id", sql.Int, tid).query(`SELECT TOP 1 id, title FROM library_titles WHERE isbn = @isbn AND id <> @id`);
    const d = (dup.recordset || [])[0];
    if (d) return { status: 409, body: { message: `"${d.title}" already has this ISBN.` } };
  }
  const r = await pool.request().input("id", sql.Int, tid)
    .input("title", sql.NVarChar(300), t.title).input("author", sql.NVarChar(200), t.author).input("isbn", sql.NVarChar(20), t.isbn)
    .input("pub", sql.NVarChar(150), t.publisher).input("subj", sql.NVarChar(100), t.subject).input("lvl", sql.NVarChar(60), t.level)
    .input("cat", sql.NVarChar(20), t.category).input("shelf", sql.NVarChar(40), t.shelf).input("price", sql.Decimal(12, 2), t.price)
    .query(`UPDATE library_titles SET title = @title, author = @author, isbn = @isbn, publisher = @pub, subject = @subj, level = @lvl,
              category = @cat, shelf = @shelf, price = @price, updated_at = GETDATE() OUTPUT INSERTED.id WHERE id = @id`);
  if (!(r.recordset || []).length) return { status: 404, body: { message: "Book not found." } };
  return { message: "Book saved." };
}

async function getTitle(pool, id, now = Date.now()) {
  const tid = Number.parseInt(id, 10);
  if (!Number.isInteger(tid) || tid <= 0) return { status: 404, body: { message: "Book not found." } };
  const r = await pool.request().input("id", sql.Int, tid).query(`${TITLE_COUNTS} WHERE t.id = @id`);
  const row = (r.recordset || [])[0];
  if (!row) return { status: 404, body: { message: "Book not found." } };
  const [copies, loans] = await Promise.all([
    pool.request().input("id", sql.Int, tid).query(`
      SELECT c.*, COALESCE(s.name, l.staff_name) AS borrower, l.due_date
      FROM library_copies c
      LEFT JOIN library_loans l ON l.copy_id = c.id AND l.returned_at IS NULL
      LEFT JOIN Students s ON s.id = l.student_id
      WHERE c.title_id = @id ORDER BY c.id`),
    pool.request().input("id", sql.Int, tid).query(`${LOAN_SELECT} WHERE l.title_id = @id ORDER BY l.issued_at DESC`),
  ]);
  const today = C.todayKe(now);
  return { title: shapeTitle(row), copies: (copies.recordset || []).map(shapeCopy), loans: (loans.recordset || []).slice(0, 100).map((x) => shapeLoan(x, today)) };
}

async function addCopiesTo(pool, id, body) {
  const tid = Number.parseInt(id, 10);
  const n = Number.parseInt(body && body.count, 10);
  if (!Number.isInteger(n) || n < 1 || n > MAX_COPIES_AT_ONCE) return { status: 400, body: { message: `Give the number of copies (1 to ${MAX_COPIES_AT_ONCE}).` } };
  const t = await pool.request().input("id", sql.Int, tid).query(`SELECT TOP 1 id FROM library_titles WHERE id = @id`);
  if (!(t.recordset || []).length) return { status: 404, body: { message: "Book not found." } };
  const copies = await addCopies(pool, tid, n, body.condition);
  return { copies, message: `${copies.length} cop${copies.length === 1 ? "y" : "ies"} added. Print the stickers.` };
}

/* The librarian changes a copy: back on the shelf (found / repaired), damaged, withdrawn; condition; note.
   A copy on loan is changed only by returning it. */
async function updateCopy(pool, id, body) {
  const cid = Number.parseInt(id, 10);
  const b = body || {};
  const status = ["in", "damaged", "withdrawn"].includes(b.status) ? b.status : null;
  const r0 = await pool.request().input("id", sql.Int, cid).query(`SELECT TOP 1 id, status FROM library_copies WHERE id = @id`);
  const copy = (r0.recordset || [])[0];
  if (!copy) return { status: 404, body: { message: "Copy not found." } };
  if (copy.status === "out") return { status: 409, body: { message: "This copy is on loan. Return it first." } };
  await pool.request().input("id", sql.Int, cid).input("st", sql.NVarChar(12), status || copy.status)
    .input("cond", sql.NVarChar(12), CONDITION_LABEL[b.condition] ? b.condition : null).input("note", sql.NVarChar(300), C.oneLine(b.note, 300) || null)
    .query(`UPDATE library_copies SET status = @st, condition = COALESCE(@cond, condition), note = @note, updated_at = GETDATE() WHERE id = @id AND status <> 'out'`);
  const found = copy.status === "lost" && status === "in";
  return { message: found ? "Copy back on the shelf. A replacement charge already on the student's fees stays until the fees office removes it." : "Copy saved." };
}

/* ---------------- finding a copy from a scan ---------------- */

const COPY_SELECT = `SELECT c.*, t.title, t.author, t.isbn, t.price FROM library_copies c JOIN library_titles t ON t.id = c.title_id`;

/* What a code points at: { kind:"copy", copy } | { kind:"title", title, copies } | { kind:"none", message } */
async function lookup(pool, raw) {
  const code = parseCode(raw);
  if (code.kind === "bad") return { kind: "none", message: "That is not a library number or an ISBN." };
  if (code.kind === "copy") {
    const r = await pool.request().input("a", sql.NVarChar(20), code.accession).query(`${COPY_SELECT} WHERE c.accession_no = @a`);
    const c = (r.recordset || [])[0];
    return c ? { kind: "copy", copy: { ...shapeCopy(c), title: c.title, author: c.author || null, price: c.price === null ? null : Number(c.price) } }
      : { kind: "none", message: `No copy ${code.accession} in the library.` };
  }
  const r = await pool.request().input("isbn", sql.NVarChar(20), code.isbn).query(`${TITLE_COUNTS} WHERE t.isbn = @isbn`);
  const t = (r.recordset || [])[0];
  return t ? { kind: "title", isbn: code.isbn, title: shapeTitle(t) } : { kind: "none", isbn: code.isbn, message: "No book with this ISBN yet. Add it to the catalogue." };
}

/* ---------------- loans ---------------- */

const LOAN_SELECT = `
  SELECT l.*, c.accession_no, t.title, t.author, t.price, s.name AS student_name, s.admissionNo, s.studentClass
  FROM library_loans l
  JOIN library_copies c ON c.id = l.copy_id
  JOIN library_titles t ON t.id = l.title_id
  LEFT JOIN Students s ON s.id = l.student_id`;

async function listLoans(pool, q = {}, now = Date.now()) {
  const today = C.todayKe(now);
  const req = pool.request().input("today", sql.Date, new Date(`${today}T00:00:00Z`));
  const where = ["1 = 1"];
  const status = ["open", "overdue", "closed", "all"].includes(q.status) ? q.status : "open";
  if (status === "open") where.push("l.returned_at IS NULL");
  if (status === "overdue") where.push("l.returned_at IS NULL AND l.due_date < @today");
  if (status === "closed") where.push("l.returned_at IS NOT NULL");
  const sid = Number.parseInt(q.student_id, 10);
  if (Number.isInteger(sid) && sid > 0) { req.input("sid", sql.Int, sid); where.push("l.student_id = @sid"); }
  const term = C.oneLine(q.search, 80);
  if (term) { req.input("q", sql.NVarChar(100), `%${term}%`); where.push("(s.name LIKE @q OR s.admissionNo LIKE @q OR l.staff_name LIKE @q OR t.title LIKE @q OR c.accession_no LIKE @q)"); }
  if (q.class) { req.input("cls", sql.NVarChar(100), C.oneLine(q.class, 100).toUpperCase()); where.push("UPPER(LTRIM(RTRIM(COALESCE(s.studentClass, l.class_name)))) = @cls"); }
  const order = status === "closed" ? "l.returned_at DESC" : "l.due_date, l.issued_at";
  const r = await req.query(`${LOAN_SELECT} WHERE ${where.join(" AND ")} ORDER BY ${order}`);
  return { rows: (r.recordset || []).slice(0, 2000).map((x) => shapeLoan(x, today)) };
}

/* Lend a copy. body: { code, student_id | staff_name, due_date? } */
async function lend(pool, body, actor, now = Date.now()) {
  const b = body || {};
  const today = C.todayKe(now);
  const settings = await getSettings(pool);
  const staffName = C.oneLine(b.staff_name, 200);
  const sid = Number.parseInt(b.student_id, 10);
  const forStaff = !!staffName && !(Number.isInteger(sid) && sid > 0);
  let student = null;
  if (!forStaff) {
    student = await C.getStudent(pool, sid);
    if (!student || !C.isCurrent(student.status)) return { status: 400, body: { message: "Pick a current student (or type a staff name)." } };
  }
  const due = b.due_date ? C.dateOrNull(b.due_date) : addDays(today, settings.loan_days);
  if (!due || due < today) return { status: 400, body: { message: "The due date must be today or later." } };

  const found = await lookup(pool, b.code);
  let copy = null;
  if (found.kind === "none") return { status: 404, body: { message: found.message } };
  if (found.kind === "copy") {
    copy = found.copy;
    if (copy.status !== "in") return { status: 409, body: { message: `${copy.accession_no} is ${COPY_STATUS[copy.status].toLowerCase()}${copy.status === "out" ? ". Return it first" : ""}.` } };
  } else {
    const r = await pool.request().input("t", sql.Int, found.title.id).query(`SELECT TOP 1 * FROM library_copies WHERE title_id = @t AND status = 'in' ORDER BY id`);
    const c = (r.recordset || [])[0];
    if (!c) return { status: 409, body: { message: `No copy of "${found.title.title}" is on the shelf.` } };
    copy = { ...shapeCopy(c), title: found.title.title };
  }

  if (student && settings.max_books > 0) {
    const r = await pool.request().input("sid", sql.Int, student.id).query(`SELECT COUNT(*) AS n FROM library_loans WHERE student_id = @sid AND returned_at IS NULL`);
    const n = ((r.recordset || [])[0] || {}).n || 0;
    if (n >= settings.max_books) return { status: 409, body: { message: `${student.name} already has ${n} book${n === 1 ? "" : "s"} (the most is ${settings.max_books}). Return one first.` } };
  }

  // claim the copy (two desks lending the same copy: only one wins)
  const claim = await pool.request().input("id", sql.Int, copy.id).query(`UPDATE library_copies SET status = 'out', updated_at = GETDATE() OUTPUT INSERTED.id WHERE id = @id AND status = 'in'`);
  if (!(claim.recordset || []).length) return { status: 409, body: { message: `${copy.accession_no} was just lent out. Scan another copy.` } };
  const r = await pool.request()
    .input("copy", sql.Int, copy.id).input("title", sql.Int, copy.title_id)
    .input("type", sql.NVarChar(10), forStaff ? "staff" : "student")
    .input("sid", sql.Int, student ? student.id : null).input("cls", sql.NVarChar(100), student ? student.studentClass || null : null)
    .input("staff", sql.NVarChar(200), forStaff ? staffName : null)
    .input("due", sql.Date, new Date(`${due}T00:00:00Z`)).input("by", sql.NVarChar(200), actor)
    .query(`INSERT INTO library_loans (copy_id, title_id, borrower_type, student_id, class_name, staff_name, issued_at, due_date, issued_by_name)
            OUTPUT INSERTED.id VALUES (@copy, @title, @type, @sid, @cls, @staff, GETDATE(), @due, @by)`);
  const id = r.recordset && r.recordset[0] && r.recordset[0].id;
  if (!id) {
    await pool.request().input("id", sql.Int, copy.id).query(`UPDATE library_copies SET status = 'in' WHERE id = @id AND status = 'out'`);
    return { status: 500, body: { message: "Could not save the loan. Try again." } };
  }
  const who = forStaff ? staffName : student.name;
  return { id, accession_no: copy.accession_no, title: copy.title, due_date: due, message: `${copy.title} (${copy.accession_no}) lent to ${who}. Due ${C.fmtDay(due)}.` };
}

async function openLoansFor(pool, field, value) {
  const req = pool.request();
  req.input("v", sql.Int, value);
  const r = await req.query(`${LOAN_SELECT} WHERE l.returned_at IS NULL AND l.${field} = @v ORDER BY l.issued_at`);
  return r.recordset || [];
}

/* Return a copy. body: { code } or { loan_id }, condition? note? */
async function giveBack(pool, body, actor, now = Date.now()) {
  const b = body || {};
  const today = C.todayKe(now);
  let loan = null;
  const lid = Number.parseInt(b.loan_id, 10);
  if (Number.isInteger(lid) && lid > 0) {
    const r = await pool.request().input("id", sql.Int, lid).query(`${LOAN_SELECT} WHERE l.id = @id AND l.returned_at IS NULL`);
    loan = (r.recordset || [])[0];
    if (!loan) return { status: 404, body: { message: "This loan is already closed." } };
  } else {
    const found = await lookup(pool, b.code);
    if (found.kind === "none") return { status: 404, body: { message: found.message } };
    const open = found.kind === "copy" ? await openLoansFor(pool, "copy_id", found.copy.id) : await openLoansFor(pool, "title_id", found.title.id);
    if (!open.length) return { status: 404, body: { message: found.kind === "copy" ? `${found.copy.accession_no} is not on loan.` : `No copy of "${found.title.title}" is on loan.` } };
    if (open.length > 1) return { status: 409, body: { message: "Several copies of this book are out. Pick the borrower (or scan the copy's sticker).", choose: open.map((x) => shapeLoan(x, today)) } };
    loan = open[0];
  }
  const cond = CONDITION_LABEL[b.condition] ? b.condition : null;
  const r = await pool.request().input("id", sql.Int, loan.id).input("by", sql.NVarChar(200), actor).input("cond", sql.NVarChar(12), cond).input("note", sql.NVarChar(300), C.oneLine(b.note, 300) || null)
    .query(`UPDATE library_loans SET returned_at = GETDATE(), outcome = 'returned', return_condition = @cond, note = COALESCE(@note, note), closed_by_name = @by
            OUTPUT INSERTED.id WHERE id = @id AND returned_at IS NULL`);
  if (!(r.recordset || []).length) return { status: 409, body: { message: "This loan was just closed." } };
  await pool.request().input("id", sql.Int, loan.copy_id).input("cond", sql.NVarChar(12), cond)
    .query(`UPDATE library_copies SET status = 'in', condition = COALESCE(@cond, condition), updated_at = GETDATE() WHERE id = @id`);
  const s = shapeLoan(loan, today);
  return { id: loan.id, message: `${s.title} (${s.accession_no}) returned by ${s.borrower}${s.overdue ? `, ${s.days_overdue} day${s.days_overdue === 1 ? "" : "s"} late (no fine)` : ""}.` };
}

/* Lost or damaged, confirmed by the librarian. body: { kind: "lost"|"damaged", amount, note, confirm: true }
   Students: the amount (default the book's price) goes to fees via deps.chargeFees. 0 = recorded, no charge.
   The loan is closed first (so two presses never charge twice) and re-opened if the fees charge fails. */
async function lostOrDamaged(pool, id, body, actor, { chargeFees, now = Date.now() } = {}) {
  const b = body || {};
  const kind = ["lost", "damaged"].includes(b.kind) ? b.kind : null;
  if (!kind) return { status: 400, body: { message: "Choose lost or damaged." } };
  if (b.confirm !== true) return { status: 400, body: { message: "Confirm before the book is marked and charged." } };
  const lid = Number.parseInt(id, 10);
  const r0 = await pool.request().input("id", sql.Int, lid).query(`${LOAN_SELECT} WHERE l.id = @id`);
  const loan = (r0.recordset || [])[0];
  if (!loan) return { status: 404, body: { message: "Loan not found." } };
  if (loan.returned_at) return { status: 409, body: { message: "This loan is already closed." } };
  const isStudent = loan.borrower_type === "student" && loan.student_id;
  let amount = b.amount === undefined || b.amount === null || b.amount === "" ? (loan.price === null || loan.price === undefined ? null : Number(loan.price)) : money(b.amount);
  if (!isStudent) amount = 0;
  if (amount === null || Number.isNaN(amount) || amount < 0 || amount > 1000000) return { status: 400, body: { message: "Give the replacement amount (0 = no charge)." } };
  const note = C.oneLine(b.note, 300) || null;

  const claim = await pool.request().input("id", sql.Int, lid).input("kind", sql.NVarChar(12), kind).input("by", sql.NVarChar(200), actor)
    .input("amt", sql.Decimal(12, 2), amount || null).input("note", sql.NVarChar(300), note)
    .query(`UPDATE library_loans SET returned_at = GETDATE(), outcome = @kind, charge_amount = @amt, note = COALESCE(@note, note), closed_by_name = @by
            OUTPUT INSERTED.id WHERE id = @id AND returned_at IS NULL`);
  if (!(claim.recordset || []).length) return { status: 409, body: { message: "This loan was just closed." } };

  let batch = null;
  if (isStudent && amount > 0) {
    try {
      const out = await chargeFees({
        studentId: loan.student_id,
        description: `Library: ${kind === "lost" ? "lost" : "damaged"} book ${loan.accession_no} – ${String(loan.title || "").slice(0, 120)}`,
        amount,
      });
      batch = (out && out.batchId) || null;
    } catch (e) {
      await pool.request().input("id", sql.Int, lid)
        .query(`UPDATE library_loans SET returned_at = NULL, outcome = NULL, charge_amount = NULL, closed_by_name = NULL WHERE id = @id`);
      return { status: e && e.status === 400 ? 400 : 500, body: { message: `Could not add the charge to fees${e && e.message ? `: ${e.message}` : ""}. The book is still on loan.` } };
    }
    if (batch) await pool.request().input("id", sql.Int, lid).input("b", sql.NVarChar(40), batch).query(`UPDATE library_loans SET charge_batch = @b WHERE id = @id`);
  }
  await pool.request().input("id", sql.Int, loan.copy_id).input("st", sql.NVarChar(12), kind).query(`UPDATE library_copies SET status = @st, updated_at = GETDATE() WHERE id = @id`);
  const s = shapeLoan(loan, C.todayKe(now));
  const charged = isStudent && amount > 0 ? ` KES ${amount.toLocaleString("en-KE")} added to ${s.borrower}'s fees.` : isStudent ? " No charge." : " Staff borrower: recorded, not charged.";
  return { id: lid, charge_batch: batch, message: `${s.title} (${s.accession_no}) marked ${kind}.${charged}` };
}

/* ---------------- students ---------------- */

async function studentBooks(pool, studentId, now = Date.now()) {
  const st = await C.getStudent(pool, studentId);
  if (!st) return { status: 404, body: { message: "Student not found." } };
  const r = await pool.request().input("sid", sql.Int, st.id).query(`${LOAN_SELECT} WHERE l.student_id = @sid ORDER BY l.issued_at DESC`);
  const today = C.todayKe(now);
  const rows = (r.recordset || []).map((x) => shapeLoan(x, today));
  return { student: { id: st.id, name: st.name, admissionNo: st.admissionNo || null, studentClass: st.studentClass || null }, open: rows.filter((x) => x.open), history: rows.filter((x) => !x.open).slice(0, 50) };
}

/* ---------------- graduation clearance ---------------- */

async function clearanceList(pool) {
  try {
    const cer = await pool.request().query(`SELECT id, name, graduation_year, status FROM grad_ceremonies WHERE status <> 'completed' ORDER BY graduation_year DESC, id DESC`);
    const ceremonies = cer.recordset || [];
    if (!ceremonies.length) return { ceremonies: [], rows: [] };
    const req = pool.request();
    const ph = ceremonies.map((c, i) => { req.input(`c${i}`, sql.Int, c.id); return `@c${i}`; });
    const r = await req.query(`
      SELECT g.ceremony_id, g.student_id, g.clear_library, s.name, s.admissionNo, s.studentClass,
        (SELECT COUNT(*) FROM library_loans l WHERE l.student_id = g.student_id AND l.returned_at IS NULL) AS books_out
      FROM grad_candidates g LEFT JOIN Students s ON s.id = g.student_id
      WHERE g.ceremony_id IN (${ph.join(",")}) ORDER BY s.name`);
    return {
      ceremonies: ceremonies.map((c) => ({ id: c.id, name: c.name, year: c.graduation_year, status: c.status })),
      rows: (r.recordset || []).map((x) => ({ ceremony_id: x.ceremony_id, student_id: x.student_id, name: x.name || `Student ${x.student_id}`, admissionNo: x.admissionNo || null, studentClass: x.studentClass || null, books_out: x.books_out || 0, cleared: !!x.clear_library })),
    };
  } catch {
    return { ceremonies: [], rows: [] };
  }
}

/* Clear (or un-clear) candidates. Only students with no books out can be cleared. */
async function setClearance(pool, body, actor) {
  const b = body || {};
  const cid = Number.parseInt(b.ceremony_id, 10);
  const value = b.value !== false;
  const ids = [...new Set((Array.isArray(b.student_ids) ? b.student_ids : []).map((x) => Number.parseInt(x, 10)).filter((x) => Number.isInteger(x) && x > 0))].slice(0, 1000);
  if (!Number.isInteger(cid) || cid <= 0) return { status: 400, body: { message: "Pick the graduation." } };
  if (!ids.length) return { status: 400, body: { message: "Pick at least one student." } };
  const cer = await pool.request().input("c", sql.Int, cid).query(`SELECT TOP 1 id, status FROM grad_ceremonies WHERE id = @c`);
  const c = (cer.recordset || [])[0];
  if (!c) return { status: 404, body: { message: "Graduation not found." } };
  if (c.status === "completed") return { status: 409, body: { message: "This graduation is completed." } };
  let ok = ids;
  let blocked = [];
  if (value) {
    const req = pool.request();
    const ph = ids.map((id, i) => { req.input(`s${i}`, sql.Int, id); return `@s${i}`; });
    const r = await req.query(`SELECT DISTINCT student_id FROM library_loans WHERE returned_at IS NULL AND student_id IN (${ph.join(",")})`);
    const out = new Set((r.recordset || []).map((x) => x.student_id));
    blocked = ids.filter((id) => out.has(id));
    ok = ids.filter((id) => !out.has(id));
  }
  let updated = 0;
  if (ok.length) {
    const req = pool.request().input("c", sql.Int, cid).input("v", sql.Bit, value ? 1 : 0).input("by", sql.NVarChar(120), String(actor || "Library").slice(0, 120));
    const ph = ok.map((id, i) => { req.input(`s${i}`, sql.Int, id); return `@s${i}`; });
    const r = await req.query(`UPDATE grad_candidates SET clear_library = @v, updated_at = GETDATE(), updated_by = @by OUTPUT INSERTED.student_id WHERE ceremony_id = @c AND student_id IN (${ph.join(",")})`);
    updated = (r.recordset || []).length;
    try {
      await pool.request().input("c", sql.Int, cid).input("d", sql.NVarChar(400), `library ${value ? "set" : "unset"} for ${updated} (Library page)`).input("b", sql.NVarChar(120), String(actor || "Library").slice(0, 120))
        .query(`INSERT INTO grad_events (ceremony_id, student_id, action, detail, by_name) VALUES (@c, NULL, 'clearance', @d, @b)`);
    } catch { /* the log never blocks */ }
  }
  const msg = value
    ? `${updated} student${updated === 1 ? "" : "s"} cleared for the library.${blocked.length ? ` ${blocked.length} still ha${blocked.length === 1 ? "s" : "ve"} books out.` : ""}`
    : `${updated} student${updated === 1 ? "" : "s"} no longer cleared.`;
  return { updated, blocked, message: msg };
}

/* ---------------- summary ---------------- */

async function summary(pool, now = Date.now()) {
  const today = C.todayKe(now);
  const r = await pool.request().input("today", sql.Date, new Date(`${today}T00:00:00Z`)).query(`
    SELECT
      (SELECT COUNT(*) FROM library_titles) AS titles,
      (SELECT COUNT(*) FROM library_copies WHERE status <> 'withdrawn') AS copies,
      (SELECT COUNT(*) FROM library_loans WHERE returned_at IS NULL) AS on_loan,
      (SELECT COUNT(*) FROM library_loans WHERE returned_at IS NULL AND due_date < @today) AS overdue,
      (SELECT COUNT(*) FROM library_copies WHERE status IN ('lost', 'damaged')) AS lost_damaged`);
  const x = (r.recordset || [])[0] || {};
  return { titles: x.titles || 0, copies: x.copies || 0, on_loan: x.on_loan || 0, overdue: x.overdue || 0, lost_damaged: x.lost_damaged || 0, settings: await getSettings(pool) };
}

/* Copies for a sticker sheet: by ids, by title, or every copy added since a number. */
async function stickerCopies(pool, q = {}) {
  const req = pool.request();
  const where = ["c.accession_no IS NOT NULL", "c.status <> 'withdrawn'"];
  const ids = String(q.ids || "").split(",").map((x) => Number.parseInt(x, 10)).filter((x) => Number.isInteger(x) && x > 0).slice(0, 600);
  const tid = Number.parseInt(q.title_id, 10);
  const from = parseCode(q.from);
  const to = parseCode(q.to);
  if (ids.length) where.push(`c.id IN (${ids.map((id, i) => { req.input(`i${i}`, sql.Int, id); return `@i${i}`; }).join(",")})`);
  else if (Number.isInteger(tid) && tid > 0) { req.input("t", sql.Int, tid); where.push("c.title_id = @t"); }
  else if (from.kind === "copy") {
    req.input("from", sql.Int, Number(from.accession.slice(4)));
    where.push("c.id >= @from");
    if (to.kind === "copy") { req.input("to", sql.Int, Number(to.accession.slice(4))); where.push("c.id <= @to"); }
  } else return [];
  const r = await req.query(`SELECT TOP 600 c.id, c.accession_no, t.title, t.shelf FROM library_copies c JOIN library_titles t ON t.id = c.title_id WHERE ${where.join(" AND ")} ORDER BY c.id`);
  return (r.recordset || []).map((x) => ({ id: x.id, accession_no: x.accession_no, title: x.title, shelf: x.shelf || null }));
}

module.exports = {
  CATEGORIES, CONDITIONS, COPY_STATUS, DEFAULTS, MAX_COPIES_AT_ONCE,
  accessionOf, normIsbn, parseCode, addDays, validateTitle, validateSettings, shapeLoan,
  getSettings, saveSettings, listTitles, addCopies, createTitle, updateTitle, getTitle, addCopiesTo, updateCopy,
  lookup, listLoans, lend, giveBack, lostOrDamaged, studentBooks, clearanceList, setClearance, summary, stickerCopies,
};
