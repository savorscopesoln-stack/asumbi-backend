/* Update 93: the library and stores & assets.
   Decisions from the school owner: the librarian (Library page) and the storekeeper (Stores page) plus the principal;
   copies found by a Doravo QR sticker (LIB-00123) AND by ISBN / typed number; lost or damaged books charged to fees
   once after the librarian confirms, NO daily fines; meal cost = food issued to the Kitchen ÷ students served that day;
   items given to students are a record only (never fees); the asset register is a simple list. */
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
const { makeMockPool } = require("./helpers/mockPool");
suite("libraryStores.test.js");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const L = require("../services/library/library");
const S = require("../services/stores/stores");
const A = require("../services/care/access");
const { PAGE_KEYS } = require("../utils/pages");

const NOW = Date.UTC(2026, 11, 13, 9, 0); // Sun 13 Dec 2026, 12:00 Nairobi
const student = (over = {}) => ({ id: 9, name: "Brian Otieno", admissionNo: "ADM-9", studentClass: "Form 2 East", status: "active", ...over });

/* ---------------- access + registration ---------------- */
test("access: Library and Stores pages for office accounts with the page and the principal only", () => {
  assert.ok(PAGE_KEYS.includes("Library") && PAGE_KEYS.includes("Stores"));
  assert.strictEqual(A.officeHasPage({ id: 1, role: "admin" }, "Library"), true);
  assert.strictEqual(A.officeHasPage({ id: 2, role: "sub_admin", permissions: ["Library"] }, "Library"), true);
  assert.strictEqual(A.officeHasPage({ id: 2, role: "sub_admin", permissions: ["Library"] }, "Stores"), false);
  assert.strictEqual(A.officeHasPage({ id: 3, role: "teacher", permissions: ["Library"] }, "Library"), false);
  const server = read("server.js");
  // update 95: Library and Stores & assets are licensed modules of their own
  assert.ok(/app\.use\("\/api\/library", protect, moduleGate\("library"\), featureGate\("library", "library"\), require\("\.\/routes\/library"\)\(\)\)/.test(server));
  assert.ok(/app\.use\("\/api\/stores", protect, moduleGate\("stores"\), featureGate\("stores", "stores"\), require\("\.\/routes\/stores"\)\(\)\)/.test(server));
  const schema = read("utils/ensureSchema.js");
  assert.ok(schema.includes('require("../services/library/schema").ensureLibrarySchema(pool)'));
  assert.ok(schema.includes('require("../services/stores/schema").ensureStoresSchema(pool)'));
});

test("schema: every table is created only when missing; no dbo.; no fines column", () => {
  const all = [...require("../services/library/schema").SCHEMA, ...require("../services/stores/schema").SCHEMA].join("\n");
  for (const t of ["library_titles", "library_copies", "library_loans", "library_settings", "store_items", "store_moves", "store_student_issues", "school_assets"]) {
    assert.ok(all.includes(`name='${t}'`), t);
  }
  assert.ok(!/dbo\./.test(all));
  assert.ok(!/fine/i.test(all), "no fines anywhere in the library tables");
  assert.ok(/UNIQUE INDEX UX_library_copies_accession ON library_copies \(accession_no\) WHERE accession_no IS NOT NULL/.test(all.replace(/\s+/g, " ")));
});

/* ---------------- library: codes ---------------- */
test("library: accession numbers and codes — sticker, typed number, ISBN-13, ISBN-10 converted", () => {
  assert.strictEqual(L.accessionOf(12), "LIB-00012");
  assert.strictEqual(L.accessionOf(123456), "LIB-123456");
  assert.deepStrictEqual(L.parseCode("LIB-00123"), { kind: "copy", accession: "LIB-00123" });
  assert.deepStrictEqual(L.parseCode(" lib 123 "), { kind: "copy", accession: "LIB-00123" });
  assert.deepStrictEqual(L.parseCode("123"), { kind: "copy", accession: "LIB-00123" });
  assert.deepStrictEqual(L.parseCode("978-0-306-40615-7"), { kind: "isbn", isbn: "9780306406157" });
  assert.deepStrictEqual(L.parseCode("0306406152"), { kind: "isbn", isbn: "9780306406157" });
  assert.deepStrictEqual(L.parseCode("9780306406158"), { kind: "bad" }); // wrong check digit
  assert.deepStrictEqual(L.parseCode(""), { kind: "bad" });
  assert.deepStrictEqual(L.parseCode("hello"), { kind: "bad" });
  assert.strictEqual(L.normIsbn("080442957X"), "9780804429573");
});

test("library: title validation — ISBN checked, copies 0..200, price optional", () => {
  assert.strictEqual(L.validateTitle({ title: "A" }).ok, false);
  const ok = L.validateTitle({ title: "Spotlight Maths 8", isbn: "0306406152", copies: "5", price: "650" });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.value.isbn, "9780306406157");
  assert.strictEqual(ok.value.copies, 5);
  assert.strictEqual(ok.value.price, 650);
  assert.strictEqual(L.validateTitle({ title: "X book", isbn: "12345" }).ok, false);
  assert.strictEqual(L.validateTitle({ title: "X book", copies: 201 }).ok, false);
  assert.strictEqual(L.validateTitle({ title: "X book", price: -1 }).ok, false);
  assert.strictEqual(L.validateTitle({ title: "X book" }).value.copies, 1);
  assert.strictEqual(L.validateSettings({ loan_days: 0, max_books: 3 }).ok, false);
  assert.deepStrictEqual(L.validateSettings({ loan_days: "21", max_books: "0" }).value, { loan_days: 21, max_books: 0 });
});

test("library: a loan row shows overdue days and never a fine", () => {
  const s = L.shapeLoan({ id: 1, copy_id: 2, title_id: 3, borrower_type: "student", student_id: 9, student_name: "Brian", due_date: "2026-12-10", issued_at: new Date(), returned_at: null }, "2026-12-13");
  assert.strictEqual(s.overdue, true);
  assert.strictEqual(s.days_overdue, 3);
  assert.ok(!("fine" in s));
  const back = L.shapeLoan({ id: 1, borrower_type: "staff", staff_name: "Mr Okoth", due_date: "2026-12-10", returned_at: new Date() }, "2026-12-13");
  assert.strictEqual(back.overdue, false);
  assert.strictEqual(back.borrower, "Mr Okoth");
});

/* ---------------- library: lend / return ---------------- */
function libPool(over = {}) {
  const state = { copyStatus: "in", loans: 0, inserted: null, ...over };
  const { pool, log } = makeMockPool([
    ["FROM library_settings", () => [{ loan_days: 14, max_books: 2 }]],
    ["FROM Students WHERE id = @id", () => [student(over.student || {})]],
    ["WHERE c.accession_no = @a", (i) => (i.a === "LIB-00007" ? [{ id: 7, title_id: 3, accession_no: "LIB-00007", status: state.copyStatus, title: "Blossoms of the Savannah", price: 800 }] : [])],
    ["WHERE t.isbn = @isbn", () => [{ id: 3, title: "Blossoms of the Savannah", isbn: "9780306406157", copies: 3, on_shelf: 1 }]],
    ["FROM library_copies WHERE title_id = @t AND status = 'in'", () => [{ id: 8, title_id: 3, accession_no: "LIB-00008", status: "in" }]],
    ["SELECT COUNT(*) AS n FROM library_loans", () => [{ n: state.loans }]],
    ["UPDATE library_copies SET status = 'out'", (i) => (state.copyStatus === "in" || i.id === 8 ? [{ id: i.id }] : [])],
    ["INSERT INTO library_loans", (i) => { state.inserted = i; return [{ id: 55 }]; }],
    ["WHERE l.returned_at IS NULL AND l.copy_id = @v", () => (state.open || [])],
    ["WHERE l.returned_at IS NULL AND l.title_id = @v", () => (state.openTitle || [])],
    ["UPDATE library_loans SET returned_at = GETDATE(), outcome = 'returned'", (i) => [{ id: i.id }]],
    ["UPDATE library_copies SET status = 'in'", () => []],
  ]);
  return { pool, log, state };
}

test("library: lend by sticker — due in loan days, copy claimed, student's class kept", async () => {
  const { pool, state } = libPool();
  const out = await L.lend(pool, { code: "LIB-00007", student_id: 9 }, "Librarian Mary", NOW);
  assert.strictEqual(out.id, 55);
  assert.strictEqual(out.due_date, "2026-12-27");
  assert.ok(/lent to Brian Otieno/.test(out.message));
  assert.strictEqual(state.inserted.type, "student");
  assert.strictEqual(state.inserted.cls, "Form 2 East");
  assert.strictEqual(state.inserted.copy, 7);
});

test("library: lend by ISBN takes the first copy on the shelf; staff borrowers by name", async () => {
  const { pool, state } = libPool();
  const out = await L.lend(pool, { code: "9780306406157", staff_name: "Mr. J. Okoth" }, "Mary", NOW);
  assert.strictEqual(out.accession_no, "LIB-00008");
  assert.strictEqual(state.inserted.type, "staff");
  assert.strictEqual(state.inserted.sid, null);
  assert.strictEqual(state.inserted.staff, "Mr. J. Okoth");
});

test("library: lend refuses a copy already out, the book limit, a past due date and a gone student", async () => {
  assert.strictEqual((await L.lend(libPool({ copyStatus: "out" }).pool, { code: "LIB-7", student_id: 9 }, "M", NOW)).status, 409);
  const limit = await L.lend(libPool({ loans: 2 }).pool, { code: "LIB-7", student_id: 9 }, "M", NOW);
  assert.strictEqual(limit.status, 409);
  assert.ok(/the most is 2/.test(limit.body.message));
  assert.strictEqual((await L.lend(libPool().pool, { code: "LIB-7", student_id: 9, due_date: "2026-12-01" }, "M", NOW)).status, 400);
  assert.strictEqual((await L.lend(libPool({ student: { status: "graduated" } }).pool, { code: "LIB-7", student_id: 9 }, "M", NOW)).status, 400);
  assert.strictEqual((await L.lend(libPool().pool, { code: "LIB-99", student_id: 9 }, "M", NOW)).status, 404);
});

test("library: return by sticker; an ISBN with several copies out asks which borrower", async () => {
  const loan = { id: 70, copy_id: 7, title_id: 3, accession_no: "LIB-00007", title: "Blossoms", borrower_type: "student", student_id: 9, student_name: "Brian", due_date: "2026-12-10", issued_at: new Date() };
  const one = libPool({ open: [loan] });
  const out = await L.giveBack(one.pool, { code: "LIB-00007" }, "Mary", NOW);
  assert.strictEqual(out.id, 70);
  assert.ok(/3 days late \(no fine\)/.test(out.message));
  const many = libPool({ openTitle: [loan, { ...loan, id: 71, copy_id: 8, accession_no: "LIB-00008", student_name: "Achieng" }] });
  const ask = await L.giveBack(many.pool, { code: "9780306406157" }, "Mary", NOW);
  assert.strictEqual(ask.status, 409);
  assert.strictEqual(ask.body.choose.length, 2);
  assert.strictEqual((await L.giveBack(libPool({ open: [] }).pool, { code: "LIB-00007" }, "Mary", NOW)).status, 404);
});

/* ---------------- library: lost / damaged → fees ---------------- */
function lostPool(loan, claimed = true) {
  const calls = [];
  const { pool, log } = makeMockPool([
    ["WHERE l.id = @id", () => [loan]],
    ["SET returned_at = GETDATE(), outcome = @kind", (i) => { calls.push(["claim", i]); return claimed ? [{ id: i.id }] : []; }],
    ["SET returned_at = NULL, outcome = NULL", (i) => { calls.push(["reopen", i]); return []; }],
    ["SET charge_batch = @b", (i) => { calls.push(["batch", i]); return []; }],
    ["UPDATE library_copies SET status = @st", (i) => { calls.push(["copy", i]); return []; }],
  ]);
  return { pool, log, calls };
}
const openLoan = { id: 70, copy_id: 7, title_id: 3, accession_no: "LIB-00007", title: "Blossoms of the Savannah", price: 800, borrower_type: "student", student_id: 9, student_name: "Brian Otieno", due_date: "2026-12-10", issued_at: new Date(), returned_at: null };

test("library: lost book needs the librarian's confirmation, then the price goes to fees once (category Library)", async () => {
  const charged = [];
  const chargeFees = async (x) => { charged.push(x); return { batchId: "B1" }; };
  const p0 = lostPool(openLoan);
  assert.strictEqual((await L.lostOrDamaged(p0.pool, 70, { kind: "lost" }, "Mary", { chargeFees, now: NOW })).status, 400);
  assert.strictEqual(charged.length, 0);
  const p = lostPool(openLoan);
  const out = await L.lostOrDamaged(p.pool, 70, { kind: "lost", confirm: true }, "Mary", { chargeFees, now: NOW });
  assert.strictEqual(out.charge_batch, "B1");
  assert.strictEqual(charged.length, 1);
  assert.strictEqual(charged[0].studentId, 9);
  assert.strictEqual(charged[0].amount, 800);
  assert.ok(/Library: lost book LIB-00007/.test(charged[0].description));
  assert.deepStrictEqual(p.calls.map((c) => c[0]), ["claim", "batch", "copy"]);
  assert.strictEqual(p.calls[2][1].st, "lost");
  assert.ok(/KES 800 added to Brian Otieno's fees/.test(out.message));
});

test("library: a second press never charges twice; a fees failure re-opens the loan", async () => {
  let n = 0;
  const twice = lostPool(openLoan, false);
  assert.strictEqual((await L.lostOrDamaged(twice.pool, 70, { kind: "damaged", confirm: true }, "M", { chargeFees: async () => { n++; return {}; }, now: NOW })).status, 409);
  assert.strictEqual(n, 0);
  const fail = lostPool(openLoan);
  const out = await L.lostOrDamaged(fail.pool, 70, { kind: "lost", confirm: true, amount: 500 }, "M", { chargeFees: async () => { throw new Error("db down"); }, now: NOW });
  assert.strictEqual(out.status, 500);
  assert.ok(/still on loan/.test(out.body.message));
  assert.deepStrictEqual(fail.calls.map((c) => c[0]), ["claim", "reopen"]);
});

test("library: 0 = no charge; staff borrowers are never charged", async () => {
  let n = 0;
  const chargeFees = async () => { n++; return {}; };
  const zero = await L.lostOrDamaged(lostPool(openLoan).pool, 70, { kind: "damaged", confirm: true, amount: 0 }, "M", { chargeFees, now: NOW });
  assert.ok(/No charge/.test(zero.message));
  const staff = await L.lostOrDamaged(lostPool({ ...openLoan, borrower_type: "staff", student_id: null, staff_name: "Mr Okoth" }).pool, 70, { kind: "lost", confirm: true, amount: 900 }, "M", { chargeFees, now: NOW });
  assert.ok(/not charged/.test(staff.message));
  assert.strictEqual(n, 0);
});

/* ---------------- library: clearance ---------------- */
test("library: clearance only for students with no books out", async () => {
  let updatedIds = null;
  const { pool } = makeMockPool([
    ["FROM grad_ceremonies WHERE id = @c", () => [{ id: 4, status: "draft" }]],
    ["SELECT DISTINCT student_id FROM library_loans", () => [{ student_id: 11 }]],
    ["UPDATE grad_candidates SET clear_library", (i) => { updatedIds = Object.keys(i).filter((k) => /^s\d+$/.test(k)).map((k) => i[k]); return updatedIds.map((s) => ({ student_id: s })); }],
  ]);
  const out = await L.setClearance(pool, { ceremony_id: 4, student_ids: [10, 11, 12] }, "Mary");
  assert.deepStrictEqual(updatedIds, [10, 12]);
  assert.deepStrictEqual(out.blocked, [11]);
  assert.ok(/2 students cleared/.test(out.message) && /1 still has books out/.test(out.message));
  const { pool: p2 } = makeMockPool([["FROM grad_ceremonies WHERE id = @c", () => [{ id: 4, status: "completed" }]]]);
  assert.strictEqual((await L.setClearance(p2, { ceremony_id: 4, student_ids: [10] }, "M")).status, 409);
});

test("library: the sticker sheet is a real PDF (3 x 8 on A4)", async () => {
  const St = require("../services/library/stickers");
  assert.strictEqual(St.COLS * St.ROWS, 24);
  assert.deepStrictEqual(St.slot(24).page, 1);
  assert.ok(St.slot(2).x > St.slot(1).x && St.slot(3).y > St.slot(0).y);
  const pdf = await St.buildStickerPdf([{ accession_no: "LIB-00001", title: "Blossoms of the Savannah", shelf: "B3" }, { accession_no: "LIB-00002", title: "Kifo Kisimani" }], { school: "Kisumu Boys", skip: 3 });
  assert.ok(Buffer.isBuffer(pdf) && pdf.slice(0, 5).toString() === "%PDF-");
});

/* ---------------- stores: stock maths ---------------- */
test("stores: deliveries add at cost; issues use the average cost; emptying the store clears its value", () => {
  let item = { name: "Maize flour", unit: "kg", balance: 0, stock_value: 0, last_cost: null };
  const d1 = S.applyMove(item, "delivery", 100, 60);
  assert.deepStrictEqual([d1.balance, d1.stock_value, d1.value], [100, 6000, 6000]);
  item = { ...item, balance: d1.balance, stock_value: d1.stock_value, last_cost: d1.last_cost };
  const d2 = S.applyMove(item, "delivery", 100, 70);
  item = { ...item, balance: d2.balance, stock_value: d2.stock_value, last_cost: d2.last_cost };
  assert.strictEqual(S.avgCost(item), 65);
  const iss = S.applyMove(item, "issue", 50);
  assert.deepStrictEqual([iss.balance, iss.stock_value, iss.value, iss.delta], [150, 9750, -3250, -50]);
  const all = S.applyMove({ ...item, balance: 150, stock_value: 9750 }, "issue", 150);
  assert.deepStrictEqual([all.balance, all.stock_value, all.value], [0, 0, -9750]);
  const short = S.applyMove({ ...item, balance: 10 }, "issue", 11);
  assert.strictEqual(short.ok, false);
  assert.ok(/Only 10 kg of Maize flour/.test(short.message));
  assert.strictEqual(S.applyMove(item, "delivery", 0, 5).ok, false);
});

test("stores: a stock count writes the difference as a correction at the average cost", () => {
  const item = { balance: 150, stock_value: 9750, last_cost: 70 };
  const c = S.applyMove(item, "count", 140);
  assert.deepStrictEqual([c.balance, c.delta, c.stock_value, c.value], [140, -10, 9100, -650]);
  const up = S.applyMove(item, "count", 155);
  assert.strictEqual(up.delta, 5);
  assert.strictEqual(S.applyMove(item, "count", -1).ok, false);
});

test("stores: batch validation — supplier for deliveries, Kitchen spelled once, no future dates, each item once", () => {
  const today = "2026-12-13";
  assert.strictEqual(S.validateBatch("delivery", { lines: [{ item_id: 1, qty: 5, unit_cost: 10 }] }, today).ok, false);
  const k = S.validateBatch("issue", { issued_to: "kitchen", lines: [{ item_id: 1, qty: 5 }] }, today);
  assert.strictEqual(k.value.issued_to, "Kitchen");
  assert.strictEqual(S.validateBatch("issue", { issued_to: "Kitchen", date: "2026-12-14", lines: [{ item_id: 1, qty: 5 }] }, today).ok, false);
  assert.strictEqual(S.validateBatch("issue", { issued_to: "Kitchen", lines: [{ item_id: 1, qty: 5 }, { item_id: 1, qty: 2 }] }, today).ok, false);
  assert.strictEqual(S.validateBatch("count", { lines: [{ item_id: 1, counted: 0 }] }, today).value.lines[0].qty, 0);
});

test("stores: meal cost = food issued to the Kitchen ÷ students served that day", () => {
  const out = S.mealCostRows(
    [{ day: "2026-12-11", value: 30000 }, { day: "2026-12-12", value: 24000 }, { day: "2026-12-13", value: 5000 }],
    [{ day: "2026-12-11", students: 600, meals: 1700 }, { day: "2026-12-12", students: 400, meals: 1150 }],
  );
  const by = Object.fromEntries(out.rows.map((r) => [r.day, r]));
  assert.strictEqual(by["2026-12-11"].per_student, 50);
  assert.strictEqual(by["2026-12-12"].per_student, 60);
  assert.strictEqual(by["2026-12-13"].per_student, null); // food issued, nobody scanned yet
  assert.strictEqual(by["2026-12-11"].per_meal, 17.65);
  assert.strictEqual(out.totals.per_student, 54); // (30000 + 24000) / (600 + 400)
  assert.strictEqual(out.totals.days_counted, 2);
  assert.strictEqual(out.rows[0].day, "2026-12-13");
});

test("stores: meal cost reads only Food issued to the Kitchen and students whose code was scanned", async () => {
  const { pool, log } = makeMockPool([
    ["FROM store_moves m JOIN store_items i", () => [{ day: "2026-12-12", value: 12000 }]],
    ["FROM meal_daily_codes", () => [{ day: "2026-12-12", students: 300, meals: 800 }]],
  ]);
  const out = await S.mealCost(pool, { from: "2026-12-01", to: "2026-12-13" }, NOW);
  assert.strictEqual(out.rows.find((r) => r.day === "2026-12-12").per_student, 40);
  const issueSql = log.find((x) => x.matched === "FROM store_moves m JOIN store_items i").sql;
  assert.ok(issueSql.includes("m.kind = 'issue'") && issueSql.includes("m.issued_to = @k") && issueSql.includes("i.category = 'food'"));
  const servedSql = log.find((x) => x.matched === "FROM meal_daily_codes").sql;
  assert.ok(servedSql.includes("usedAt IS NOT NULL") && servedSql.includes("COUNT(DISTINCT student_id)"));
});

test("stores: an issue is checked in full first — one short item stops the whole issue", async () => {
  const items = { 1: { id: 1, name: "Rice", unit: "kg", balance: 50, stock_value: 5000 }, 2: { id: 2, name: "Beans", unit: "kg", balance: 5, stock_value: 750 } };
  const { pool, log } = makeMockPool([["SELECT TOP 1 * FROM store_items WHERE id = @id", (i) => [items[i.id]]]]);
  const out = await S.recordBatch(pool, "issue", { issued_to: "Kitchen", lines: [{ item_id: 1, qty: 10 }, { item_id: 2, qty: 8 }] }, "Store", { now: NOW });
  assert.strictEqual(out.status, 400);
  assert.ok(/Only 5 kg of Beans/.test(out.body.message));
  assert.ok(!log.some((x) => /UPDATE store_items|INSERT INTO store_moves/.test(x.sql)));
});

test("stores: a move re-checks the balance it read (optimistic) and tells the storekeeper when an item runs low", async () => {
  let reads = 0;
  const notices = [];
  const { pool, log } = makeMockPool([
    ["SELECT TOP 1 * FROM store_items WHERE id = @id", () => { reads++; return [{ id: 1, name: "Rice", unit: "kg", balance: 50, stock_value: 5000, reorder_level: 45 }]; }],
    ["UPDATE store_items SET balance = @nb", (i, n) => (n === 1 ? [] : [{ id: 1 }])], // first try loses the race
    ["INSERT INTO store_moves", () => [{ id: 900 }]],
  ]);
  const out = await S.recordBatch(pool, "issue", { issued_to: "Kitchen", meal: "lunch", lines: [{ item_id: 1, qty: 10 }] }, "Store", { now: NOW, notifyOffice: async (p, page, opts) => notices.push({ page, opts }) });
  assert.strictEqual(out.status, 200);
  assert.ok(reads >= 3);
  const ins = log.find((x) => x.matched === "INSERT INTO store_moves").inputs;
  assert.deepStrictEqual([ins.k, ins.q, ins.v, ins.bal, ins.to, ins.meal], ["issue", -10, -1000, 40, "Kitchen", "lunch"]);
  assert.strictEqual(notices.length, 1);
  assert.strictEqual(notices[0].page, "Stores");
  assert.ok(/Rice/.test(notices[0].opts.message));
});

test("stores: items given to students are a record only — no fees service anywhere in stores", async () => {
  const src = read("services/stores/stores.js") + read("routes/stores.js");
  assert.ok(!/studentFees|addCharges|chargeFees/.test(src));
  const { pool, log } = makeMockPool([
    ["FROM Students WHERE id = @id", () => [student()]],
    ["INSERT INTO store_student_issues", () => [{ id: 31 }]],
  ]);
  const out = await S.createStudentIssue(pool, { student_id: 9, kind: "uniform", item_name: "Sweater size 32", qty: 1 }, "Store", NOW);
  assert.strictEqual(out.id, 31);
  assert.ok(/not charged to fees/.test(out.message));
  assert.ok(!log.some((x) => /store_moves/.test(x.sql)), "not from a store item: stock untouched");
});

test("stores: assets — a simple list with validation", () => {
  assert.strictEqual(S.validateAsset({ name: "P" }).ok, false);
  const a = S.validateAsset({ name: "Projector", location: "Lab 1", condition: "fair", value: "45,000" });
  assert.deepStrictEqual([a.value.condition, a.value.value, a.value.quantity], ["fair", 45000, 1]);
  assert.strictEqual(S.validateAsset({ name: "Desk", quantity: 0 }).ok, false);
  assert.strictEqual(S.validateAsset({ name: "Desk", condition: "weird" }).value.condition, "good");
});

/* ---------------- routes ---------------- */
async function call(router, method, url, { user, body, pool } = {}) {
  const layer = router.stack;
  return new Promise((resolve) => {
    const req = { method, url, originalUrl: url, path: url.split("?")[0], query: {}, body: body || {}, user, pool: pool || makeMockPool([]).pool, headers: {}, app: { get: () => null } };
    const res = {
      statusCode: 200, headers: {}, headersSent: false,
      setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; this.headersSent = true; resolve(this); return this; }, end(b) { this.body = b; this.headersSent = true; resolve(this); },
    };
    router.handle(req, res, () => resolve({ statusCode: 404 }));
    void layer;
  });
}

test("routes: a teacher or an office account without the page is refused; the librarian is let in", async () => {
  const lib = require("../routes/library")({ actorName: async () => "Mary" });
  const st = require("../routes/stores")({ actorName: async () => "Otieno" });
  assert.strictEqual((await call(lib, "GET", "/options", { user: { id: 77, role: "teacher" } })).statusCode, 403);
  assert.strictEqual((await call(lib, "GET", "/options", { user: { id: 2, role: "sub_admin", permissions: ["Stores"] } })).statusCode, 403);
  const ok = await call(lib, "GET", "/options", { user: { id: 2, role: "sub_admin", permissions: ["Library"] } });
  assert.strictEqual(ok.statusCode, 200);
  assert.ok(ok.body.categories.length >= 5);
  assert.strictEqual((await call(st, "GET", "/options", { user: { id: 2, role: "sub_admin", permissions: ["Library"] } })).statusCode, 403);
  const so = await call(st, "GET", "/options", { user: { id: 1, role: "admin" } });
  assert.strictEqual(so.statusCode, 200);
  assert.deepStrictEqual(so.body.departments, ["Kitchen"]);
});
