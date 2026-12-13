/* =========================================================================
   STORES & ASSETS (update 93) — the storekeeper's page ("Stores" page key; the principal = admin).
     Items        what the store keeps, the unit, the reorder level; balance and stock value kept on the item.
     Deliveries   (+) quantity and unit cost from a supplier (invoice / delivery note number).
     Issues       (-) to the Kitchen (with the meal) or a department. Valued at the average cost in store.
     Stock count  the counted quantity; the difference is written as a correction.
     Meal cost    per day: food issued to the Kitchen ÷ students actually served (kitchen meal check:
                  meal_daily_codes rows scanned that day). Also per meal served.
     Students     uniform / textbook / equipment given to a student. A RECORD ONLY, never charged to fees
                  (school owner's decision). When it comes from a store item the stock goes down too.
     Assets       the asset register: item, location, condition, value (a simple list; no stickers).
   Balances: each change re-checks the item's balance and value it read (optimistic), so two desks never
   overwrite each other.
========================================================================= */
const sql = require("mssql");
const C = require("../care/common");

const CATEGORIES = [["food", "Food"], ["cleaning", "Cleaning"], ["stationery", "Stationery"], ["uniform", "Uniform"], ["books", "Books"], ["equipment", "Equipment"], ["fuel", "Fuel & gas"], ["other", "Other"]];
const CATEGORY_LABEL = Object.fromEntries(CATEGORIES);
const UNITS = ["kg", "g", "litre", "bag", "packet", "tin", "bottle", "piece", "pair", "set", "box", "carton", "dozen", "bale", "crate", "roll", "ream", "debe", "gorogoro"];
const MEALS = [["breakfast", "Breakfast"], ["lunch", "Lunch"], ["supper", "Supper"], ["snack", "Tea / snack"], ["other", "Other"]];
const MEAL_LABEL = Object.fromEntries(MEALS);
const KITCHEN = "Kitchen";
const STUDENT_KINDS = [["uniform", "Uniform"], ["textbook", "Textbook"], ["equipment", "Equipment"], ["other", "Other"]];
const STUDENT_KIND_LABEL = Object.fromEntries(STUDENT_KINDS);
const ASSET_CONDITIONS = [["good", "Good"], ["fair", "Fair"], ["poor", "Poor"], ["broken", "Broken"], ["disposed", "Disposed"]];
const ASSET_CONDITION_LABEL = Object.fromEntries(ASSET_CONDITIONS);
const MOVE_LABEL = { delivery: "Delivery", issue: "Issue", count: "Stock count", student: "To a student" };
const MAX_LINES = 60;

const r3 = (n) => Math.round(Number(n) * 1000) / 1000;
const r2 = (n) => Math.round(Number(n) * 100) / 100;
const num = (v) => {
  if (v === "" || v === null || v === undefined) return null;
  const n = Number(String(v).replace(/,/g, ""));
  return Number.isFinite(n) ? n : NaN;
};

/* Pure: average cost of one unit in store (the last cost when the store is empty). */
function avgCost(item) {
  const bal = Number(item.balance) || 0;
  const val = Number(item.stock_value) || 0;
  if (bal > 0 && val > 0) return val / bal;
  return Number(item.last_cost) || 0;
}

/* Pure: the effect of one move on an item.
   kind delivery: qty > 0, unitCost >= 0 · issue / student: 0 < qty <= balance · count: qty = the counted quantity >= 0
   → { ok, balance, stock_value, last_cost, delta, value, unit_cost } or { ok:false, message } */
function applyMove(item, kind, qty, unitCost = null) {
  const bal = r3(Number(item.balance) || 0);
  const val = r2(Number(item.stock_value) || 0);
  const q = r3(qty);
  if (!Number.isFinite(q)) return { ok: false, message: "Give a quantity." };
  if (kind === "delivery") {
    if (q <= 0) return { ok: false, message: "The quantity delivered must be more than 0." };
    const cost = unitCost === null || unitCost === undefined ? Number(item.last_cost) || 0 : r2(unitCost);
    if (!Number.isFinite(cost) || cost < 0) return { ok: false, message: "The unit cost cannot be below 0." };
    const value = r2(q * cost);
    return { ok: true, balance: r3(bal + q), stock_value: r2(val + value), last_cost: cost, delta: q, value, unit_cost: cost };
  }
  if (kind === "issue" || kind === "student") {
    if (q <= 0) return { ok: false, message: "The quantity issued must be more than 0." };
    if (q > bal) return { ok: false, message: `Only ${bal} ${item.unit || ""} of ${item.name || "this item"} in store.`.replace(/\s+/g, " ") };
    const each = avgCost(item);
    const left = r3(bal - q);
    const value = left === 0 ? val : r2(q * each);
    return { ok: true, balance: left, stock_value: left === 0 ? 0 : Math.max(0, r2(val - value)), last_cost: item.last_cost === undefined ? null : item.last_cost, delta: -q, value: -value, unit_cost: r2(each) };
  }
  if (kind === "count") {
    if (q < 0) return { ok: false, message: "The counted quantity cannot be below 0." };
    const each = avgCost(item);
    const delta = r3(q - bal);
    const newVal = q === 0 ? 0 : r2(q * each);
    return { ok: true, balance: q, stock_value: newVal, last_cost: item.last_cost === undefined ? null : item.last_cost, delta, value: r2(newVal - val), unit_cost: r2(each) };
  }
  return { ok: false, message: "Unknown stock move." };
}

/* Pure: meal cost rows. issues: [{ day, value }] (food to the Kitchen, value > 0); served: [{ day, students, meals }]. */
function mealCostRows(issues, served) {
  const days = new Map();
  const at = (d) => { if (!days.has(d)) days.set(d, { day: d, food_value: 0, students: 0, meals: 0 }); return days.get(d); };
  for (const x of issues || []) { const d = C.dayStr(x.day); if (d) at(d).food_value = r2(at(d).food_value + Math.abs(Number(x.value) || 0)); }
  for (const x of served || []) { const d = C.dayStr(x.day); if (d) { at(d).students = Number(x.students) || 0; at(d).meals = Number(x.meals) || 0; } }
  const rows = [...days.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).map((r) => ({
    ...r,
    per_student: r.students > 0 ? r2(r.food_value / r.students) : null,
    per_meal: r.meals > 0 ? r2(r.food_value / r.meals) : null,
  }));
  const tot = rows.reduce((a, r) => ({ food_value: r2(a.food_value + r.food_value), students: a.students + r.students, meals: a.meals + r.meals }), { food_value: 0, students: 0, meals: 0 });
  const both = rows.filter((r) => r.students > 0 && r.food_value > 0);
  const totals = {
    ...tot,
    // the average of the days that had both food issued and students served
    per_student: both.length ? r2(both.reduce((a, r) => a + r.food_value, 0) / both.reduce((a, r) => a + r.students, 0)) : null,
    days_counted: both.length,
  };
  return { rows, totals };
}

/* Pure */
function validateItem(body) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const v = {
    name: C.oneLine(b.name, 150),
    category: CATEGORY_LABEL[b.category] ? b.category : "other",
    unit: C.oneLine(b.unit, 20).toLowerCase(),
    reorder_level: num(b.reorder_level),
    active: b.active === undefined ? true : !!b.active,
  };
  const errors = [];
  if (v.name.length < 2) errors.push("the item name");
  if (!v.unit) errors.push("the unit (kg, bag, litre…)");
  if (Number.isNaN(v.reorder_level) || (v.reorder_level !== null && v.reorder_level < 0)) errors.push("a reorder level of 0 or more (or leave it empty)");
  return errors.length ? { ok: false, message: `Fill in ${errors.join(", ")}.` } : { ok: true, value: v };
}

/* Pure */
function validateAsset(body) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const qty = b.quantity === undefined || b.quantity === "" ? 1 : Number.parseInt(b.quantity, 10);
  const v = {
    name: C.oneLine(b.name, 150),
    category: C.oneLine(b.category, 40) || null,
    location: C.oneLine(b.location, 100) || null,
    condition: ASSET_CONDITION_LABEL[b.condition] ? b.condition : "good",
    quantity: qty,
    value: num(b.value),
    serial_no: C.oneLine(b.serial_no, 80) || null,
    acquired_on: b.acquired_on ? C.dateOrNull(b.acquired_on) : null,
    note: C.oneLine(b.note, 300) || null,
  };
  const errors = [];
  if (v.name.length < 2) errors.push("the item");
  if (!Number.isInteger(v.quantity) || v.quantity < 1 || v.quantity > 100000) errors.push("a quantity of 1 or more");
  if (Number.isNaN(v.value) || (v.value !== null && (v.value < 0 || v.value > 1e11))) errors.push("a value of 0 or more (or leave it empty)");
  if (b.acquired_on && !v.acquired_on) errors.push("a correct date acquired");
  return errors.length ? { ok: false, message: `Fill in ${errors.join(", ")}.` } : { ok: true, value: v };
}

const shapeItem = (r) => {
  const balance = Number(r.balance) || 0;
  const reorder = r.reorder_level === null || r.reorder_level === undefined ? null : Number(r.reorder_level);
  return {
    id: r.id, name: r.name, category: r.category, category_label: CATEGORY_LABEL[r.category] || r.category, unit: r.unit,
    reorder_level: reorder, balance, stock_value: Number(r.stock_value) || 0, last_cost: r.last_cost === null || r.last_cost === undefined ? null : Number(r.last_cost),
    avg_cost: r2(avgCost(r)), active: r.active === undefined ? true : !!r.active, low: reorder !== null && balance <= reorder,
  };
};

const shapeMove = (r) => ({
  id: r.id, item_id: r.item_id, item_name: r.item_name || null, unit: r.unit || null, move_date: C.dayStr(r.move_date), kind: r.kind, kind_label: MOVE_LABEL[r.kind] || r.kind,
  qty: Number(r.qty), unit_cost: r.unit_cost === null || r.unit_cost === undefined ? null : Number(r.unit_cost), value: Number(r.line_value), balance_after: Number(r.balance_after),
  supplier: r.supplier || null, ref_no: r.ref_no || null, issued_to: r.issued_to || null, meal: r.meal || null, meal_label: MEAL_LABEL[r.meal] || null,
  note: r.note || null, by: r.by_name || null, created_at: C.iso(r.created_at),
});

/* ---------------- items ---------------- */

async function listItems(pool, q = {}) {
  const req = pool.request();
  const where = [q.all === "1" || q.all === true ? "1 = 1" : "active = 1"];
  if (q.category && CATEGORY_LABEL[q.category]) { req.input("cat", sql.NVarChar(20), q.category); where.push("category = @cat"); }
  const r = await req.query(`SELECT * FROM store_items WHERE ${where.join(" AND ")} ORDER BY name`);
  return { rows: (r.recordset || []).map(shapeItem) };
}

async function createItem(pool, body) {
  const v = validateItem(body);
  if (!v.ok) return { status: 400, body: { message: v.message } };
  const dup = await pool.request().input("n", sql.NVarChar(150), v.value.name).query(`SELECT TOP 1 id FROM store_items WHERE LOWER(name) = LOWER(@n)`);
  if ((dup.recordset || []).length) return { status: 409, body: { message: `"${v.value.name}" is already in the store list.` } };
  const r = await pool.request().input("n", sql.NVarChar(150), v.value.name).input("cat", sql.NVarChar(20), v.value.category).input("u", sql.NVarChar(20), v.value.unit)
    .input("re", sql.Decimal(14, 3), v.value.reorder_level)
    .query(`INSERT INTO store_items (name, category, unit, reorder_level, balance, stock_value, active, created_at) OUTPUT INSERTED.id VALUES (@n, @cat, @u, @re, 0, 0, 1, GETDATE())`);
  return { id: r.recordset && r.recordset[0] && r.recordset[0].id, message: `${v.value.name} added. Record a delivery or a stock count to put a balance on it.` };
}

async function updateItem(pool, id, body) {
  const v = validateItem(body);
  if (!v.ok) return { status: 400, body: { message: v.message } };
  const r = await pool.request().input("id", sql.Int, Number.parseInt(id, 10)).input("n", sql.NVarChar(150), v.value.name).input("cat", sql.NVarChar(20), v.value.category)
    .input("u", sql.NVarChar(20), v.value.unit).input("re", sql.Decimal(14, 3), v.value.reorder_level).input("a", sql.Bit, v.value.active ? 1 : 0)
    .query(`UPDATE store_items SET name = @n, category = @cat, unit = @u, reorder_level = @re, active = @a, updated_at = GETDATE() OUTPUT INSERTED.id WHERE id = @id`);
  if (!(r.recordset || []).length) return { status: 404, body: { message: "Item not found." } };
  return { message: "Item saved." };
}

async function getItem(pool, id) {
  const r = await pool.request().input("id", sql.Int, Number.parseInt(id, 10)).query(`SELECT TOP 1 * FROM store_items WHERE id = @id`);
  return (r.recordset || [])[0] || null;
}

/* ---------------- moves ---------------- */

/* One move on one item, with the optimistic balance check (3 tries). */
async function moveOne(pool, itemId, kind, qty, meta, actor, unitCost = null) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const item = await getItem(pool, itemId);
    if (!item) return { ok: false, message: "Item not found." };
    const m = applyMove(item, kind, qty, unitCost);
    if (!m.ok) return m;
    if (kind === "count" && m.delta === 0 && r2(m.stock_value) === r2(item.stock_value)) return { ok: true, item, move: null, unchanged: true };
    const upd = await pool.request().input("id", sql.Int, item.id)
      .input("ob", sql.Decimal(14, 3), Number(item.balance) || 0).input("ov", sql.Decimal(14, 2), Number(item.stock_value) || 0)
      .input("nb", sql.Decimal(14, 3), m.balance).input("nv", sql.Decimal(14, 2), m.stock_value).input("lc", sql.Decimal(12, 2), m.last_cost === undefined ? null : m.last_cost)
      .query(`UPDATE store_items SET balance = @nb, stock_value = @nv, last_cost = @lc, updated_at = GETDATE()
              OUTPUT INSERTED.id WHERE id = @id AND balance = @ob AND stock_value = @ov`);
    if (!(upd.recordset || []).length) continue; // someone else changed it — read again
    const ins = await pool.request().input("item", sql.Int, item.id).input("d", sql.Date, new Date(`${meta.date}T00:00:00Z`)).input("k", sql.NVarChar(12), kind)
      .input("q", sql.Decimal(14, 3), m.delta).input("uc", sql.Decimal(12, 2), m.unit_cost).input("v", sql.Decimal(14, 2), m.value).input("bal", sql.Decimal(14, 3), m.balance)
      .input("sup", sql.NVarChar(150), meta.supplier || null).input("ref", sql.NVarChar(60), meta.ref_no || null).input("to", sql.NVarChar(100), meta.issued_to || null)
      .input("meal", sql.NVarChar(20), meta.meal || null).input("si", sql.Int, meta.student_issue_id || null).input("note", sql.NVarChar(300), meta.note || null).input("by", sql.NVarChar(200), actor)
      .query(`INSERT INTO store_moves (item_id, move_date, kind, qty, unit_cost, line_value, balance_after, supplier, ref_no, issued_to, meal, student_issue_id, note, by_name, created_at)
              OUTPUT INSERTED.id VALUES (@item, @d, @k, @q, @uc, @v, @bal, @sup, @ref, @to, @meal, @si, @note, @by, GETDATE())`);
    const reorder = item.reorder_level === null || item.reorder_level === undefined ? null : Number(item.reorder_level);
    const nowLow = reorder !== null && m.balance <= reorder && !(Number(item.balance) <= reorder);
    return { ok: true, item, move: { id: ins.recordset && ins.recordset[0] && ins.recordset[0].id, ...m }, nowLow };
  }
  return { ok: false, message: "The balance changed while saving. Try again." };
}

/* Pure: validate the header + lines of a delivery / issue / count. */
function validateBatch(kind, body, today) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const date = b.date ? C.dateOrNull(b.date) : today;
  const lines = (Array.isArray(b.lines) ? b.lines : []).slice(0, MAX_LINES + 1).map((l) => ({
    item_id: Number.parseInt(l && l.item_id, 10),
    qty: num(kind === "count" ? l && l.counted : l && l.qty),
    unit_cost: kind === "delivery" ? num(l && l.unit_cost) : null,
  })).filter((l) => Number.isInteger(l.item_id) && l.item_id > 0 && l.qty !== null);
  const v = {
    date,
    supplier: C.oneLine(b.supplier, 150) || null,
    ref_no: C.oneLine(b.ref_no, 60) || null,
    issued_to: kind === "issue" ? (C.oneLine(b.issued_to, 100) || null) : null,
    meal: kind === "issue" && MEAL_LABEL[b.meal] ? b.meal : null,
    note: C.oneLine(b.note, 300) || null,
    lines,
  };
  const errors = [];
  if (!date) errors.push("a correct date");
  if (date && date > today) errors.push("a date that is not in the future");
  if (!lines.length) errors.push("at least one item with a quantity");
  if (lines.length > MAX_LINES) errors.push(`at most ${MAX_LINES} items at once`);
  if (new Set(lines.map((l) => l.item_id)).size !== lines.length) errors.push("each item once");
  if (lines.some((l) => Number.isNaN(l.qty) || Number.isNaN(l.unit_cost))) errors.push("numbers only for quantities and costs");
  if (kind === "delivery" && !v.supplier) errors.push("the supplier");
  if (kind === "issue" && !v.issued_to) errors.push("who it is issued to (Kitchen or a department)");
  if (kind === "issue" && v.issued_to && v.issued_to.toLowerCase() === KITCHEN.toLowerCase()) v.issued_to = KITCHEN;
  return errors.length ? { ok: false, message: `Fill in ${errors.join(", ")}.` } : { ok: true, value: v };
}

async function recordBatch(pool, kind, body, actor, { notifyOffice, now = Date.now() } = {}) {
  const today = C.todayKe(now);
  const v = validateBatch(kind, body, today);
  if (!v.ok) return { status: 400, body: { message: v.message } };
  const b = v.value;
  // check every line against the current balances first, so a short item stops the whole issue
  if (kind !== "delivery") {
    for (const l of b.lines) {
      const item = await getItem(pool, l.item_id);
      if (!item) return { status: 400, body: { message: "One of the items is no longer in the store list." } };
      const m = applyMove(item, kind, l.qty);
      if (!m.ok) return { status: 400, body: { message: m.message } };
    }
  }
  const done = [];
  const failed = [];
  const low = [];
  for (const l of b.lines) {
    const out = await moveOne(pool, l.item_id, kind, l.qty, b, actor, l.unit_cost);
    if (out.ok) { if (!out.unchanged) done.push({ item_id: l.item_id, name: out.item.name, value: out.move.value }); if (out.nowLow) low.push(out.item.name); }
    else failed.push({ item_id: l.item_id, message: out.message });
  }
  if (low.length && notifyOffice) {
    try {
      await notifyOffice(pool, "Stores", { title: "Store items running low", message: `At or below the reorder level: ${low.join(", ")}.`, type: "general", link: "/stores" });
    } catch { /* never blocks */ }
  }
  const total = r2(done.reduce((a, d) => a + Math.abs(d.value), 0));
  const what = { delivery: "Delivery recorded", issue: `Issue to ${b.issued_to} recorded`, count: "Stock count saved" }[kind];
  const message = `${what}: ${done.length} item${done.length === 1 ? "" : "s"}${kind === "count" ? "" : `, KES ${total.toLocaleString("en-KE")}`}.${failed.length ? ` ${failed.length} not saved: ${failed.map((f) => f.message).join(" ")}` : ""}${low.length ? ` Running low: ${low.join(", ")}.` : ""}`;
  return { status: failed.length && !done.length ? 409 : 200, body: { done, failed, low, total, message } };
}

async function listMoves(pool, q = {}, now = Date.now()) {
  const req = pool.request();
  const where = ["1 = 1"];
  const iid = Number.parseInt(q.item_id, 10);
  if (Number.isInteger(iid) && iid > 0) { req.input("iid", sql.Int, iid); where.push("m.item_id = @iid"); }
  if (MOVE_LABEL[q.kind]) { req.input("k", sql.NVarChar(12), q.kind); where.push("m.kind = @k"); }
  const to = C.dateOrNull(q.to) || C.todayKe(now);
  const from = C.dateOrNull(q.from) || C.todayKe(now - 30 * 86400000);
  req.input("from", sql.Date, new Date(`${from}T00:00:00Z`)).input("to", sql.Date, new Date(`${to}T00:00:00Z`));
  where.push("m.move_date >= @from AND m.move_date <= @to");
  const r = await req.query(`SELECT TOP 3000 m.*, i.name AS item_name, i.unit FROM store_moves m JOIN store_items i ON i.id = m.item_id WHERE ${where.join(" AND ")} ORDER BY m.move_date DESC, m.id DESC`);
  return { from, to, rows: (r.recordset || []).map(shapeMove) };
}

/* ---------------- meal cost ---------------- */

async function mealCost(pool, q = {}, now = Date.now()) {
  const to = C.dateOrNull(q.to) || C.todayKe(now);
  const from = C.dateOrNull(q.from) || C.todayKe(Date.parse(`${to}T12:00:00Z`) - 13 * 86400000);
  if (from > to) return { status: 400, body: { message: "The start date is after the end date." } };
  if (C.daysBetween(from, to) > 366) return { status: 400, body: { message: "Pick at most one year." } };
  const d = (s) => new Date(`${s}T00:00:00Z`);
  const issues = await pool.request().input("from", sql.Date, d(from)).input("to", sql.Date, d(to)).input("k", sql.NVarChar(100), KITCHEN).query(`
    SELECT m.move_date AS day, SUM(-m.line_value) AS value FROM store_moves m JOIN store_items i ON i.id = m.item_id
    WHERE m.kind = 'issue' AND m.issued_to = @k AND i.category = 'food' AND m.move_date >= @from AND m.move_date <= @to
    GROUP BY m.move_date`);
  let served = [];
  let kitchenLog = true;
  try {
    const r = await pool.request().input("from", sql.Date, d(from)).input("to", sql.Date, d(to)).query(`
      IF OBJECT_ID(N'meal_daily_codes', N'U') IS NOT NULL
      SELECT code_date AS day, COUNT(DISTINCT student_id) AS students, COUNT(*) AS meals FROM meal_daily_codes
      WHERE usedAt IS NOT NULL AND code_date >= @from AND code_date <= @to GROUP BY code_date`);
    served = r.recordset || [];
  } catch {
    kitchenLog = false;
  }
  return { from, to, kitchen_log: kitchenLog, ...mealCostRows(issues.recordset || [], served) };
}

/* ---------------- student issues (record only) ---------------- */

async function listStudentIssues(pool, q = {}) {
  const req = pool.request();
  const where = ["1 = 1"];
  const sid = Number.parseInt(q.student_id, 10);
  if (Number.isInteger(sid) && sid > 0) { req.input("sid", sql.Int, sid); where.push("si.student_id = @sid"); }
  if (STUDENT_KIND_LABEL[q.kind]) { req.input("k", sql.NVarChar(20), q.kind); where.push("si.kind = @k"); }
  const term = C.oneLine(q.search, 80);
  if (term) { req.input("q", sql.NVarChar(100), `%${term}%`); where.push("(s.name LIKE @q OR s.admissionNo LIKE @q OR si.item_name LIKE @q)"); }
  const r = await req.query(`SELECT TOP 2000 si.*, s.name AS student_name, s.admissionNo, s.studentClass FROM store_student_issues si LEFT JOIN Students s ON s.id = si.student_id WHERE ${where.join(" AND ")} ORDER BY si.issue_date DESC, si.id DESC`);
  return {
    rows: (r.recordset || []).map((x) => ({
      id: x.id, student_id: x.student_id, student_name: x.student_name || `Student ${x.student_id}`, admissionNo: x.admissionNo || null, class_name: x.studentClass || x.class_name || null,
      item_id: x.item_id || null, item_name: x.item_name, kind: x.kind, kind_label: STUDENT_KIND_LABEL[x.kind] || x.kind, qty: Number(x.qty),
      issue_date: C.dayStr(x.issue_date), note: x.note || null, by: x.by_name || null,
    })),
  };
}

/* body: { student_id, kind, item_id? | item_name, qty, date?, note? } — never touches fees. */
async function createStudentIssue(pool, body, actor, now = Date.now()) {
  const b = body || {};
  const today = C.todayKe(now);
  const student = await C.getStudent(pool, b.student_id);
  if (!student || !C.isCurrent(student.status)) return { status: 400, body: { message: "Pick a current student." } };
  const kind = STUDENT_KIND_LABEL[b.kind] ? b.kind : "other";
  const qty = num(b.qty === undefined || b.qty === "" ? 1 : b.qty);
  if (Number.isNaN(qty) || qty === null || qty <= 0 || qty > 10000) return { status: 400, body: { message: "Give the quantity (more than 0)." } };
  const date = b.date ? C.dateOrNull(b.date) : today;
  if (!date || date > today) return { status: 400, body: { message: "Give a correct date (not in the future)." } };
  const iid = Number.parseInt(b.item_id, 10);
  let item = null;
  if (Number.isInteger(iid) && iid > 0) {
    item = await getItem(pool, iid);
    if (!item) return { status: 400, body: { message: "That store item is no longer in the list." } };
    const m = applyMove(item, "student", qty);
    if (!m.ok) return { status: 400, body: { message: m.message } };
  }
  const name = item ? item.name : C.oneLine(b.item_name, 150);
  if (!name || name.length < 2) return { status: 400, body: { message: "Pick a store item or type what was given." } };
  const note = C.oneLine(b.note, 300) || null;
  const r = await pool.request().input("sid", sql.Int, student.id).input("cls", sql.NVarChar(100), student.studentClass || null).input("iid", sql.Int, item ? item.id : null)
    .input("n", sql.NVarChar(150), name).input("k", sql.NVarChar(20), kind).input("q", sql.Decimal(14, 3), r3(qty)).input("d", sql.Date, new Date(`${date}T00:00:00Z`))
    .input("note", sql.NVarChar(300), note).input("by", sql.NVarChar(200), actor)
    .query(`INSERT INTO store_student_issues (student_id, class_name, item_id, item_name, kind, qty, issue_date, note, by_name, created_at)
            OUTPUT INSERTED.id VALUES (@sid, @cls, @iid, @n, @k, @q, @d, @note, @by, GETDATE())`);
  const id = r.recordset && r.recordset[0] && r.recordset[0].id;
  let stockNote = "";
  if (item) {
    const out = await moveOne(pool, item.id, "student", qty, { date, issued_to: `Student: ${student.name}`.slice(0, 100), student_issue_id: id, note }, actor);
    stockNote = out.ok ? ` Store balance now ${out.move.balance} ${item.unit}.` : ` The store balance was not changed: ${out.message}`;
  }
  return { id, message: `${name} given to ${student.name} recorded (not charged to fees).${stockNote}` };
}

/* ---------------- assets ---------------- */

const shapeAsset = (r) => ({
  id: r.id, name: r.name, category: r.category || null, location: r.location || null, condition: r.condition, condition_label: ASSET_CONDITION_LABEL[r.condition] || r.condition,
  quantity: r.quantity || 1, value: r.value_kes === null || r.value_kes === undefined ? null : Number(r.value_kes), serial_no: r.serial_no || null,
  acquired_on: C.dayStr(r.acquired_on), note: r.note || null, updated_by: r.updated_by_name || null, updated_at: C.iso(r.updated_at || r.created_at),
});

async function listAssets(pool, q = {}) {
  const req = pool.request();
  const where = ["1 = 1"];
  const term = C.oneLine(q.search, 80);
  if (term) { req.input("q", sql.NVarChar(100), `%${term}%`); where.push("(name LIKE @q OR location LIKE @q OR category LIKE @q OR serial_no LIKE @q)"); }
  if (ASSET_CONDITION_LABEL[q.condition]) { req.input("c", sql.NVarChar(12), q.condition); where.push("condition = @c"); }
  if (q.location) { req.input("loc", sql.NVarChar(100), C.oneLine(q.location, 100)); where.push("location = @loc"); }
  const r = await req.query(`SELECT * FROM school_assets WHERE ${where.join(" AND ")} ORDER BY location, name`);
  const rows = (r.recordset || []).map(shapeAsset);
  const inUse = rows.filter((a) => a.condition !== "disposed");
  return { rows, total_value: r2(inUse.reduce((a, x) => a + (x.value || 0), 0)), locations: [...new Set(rows.map((a) => a.location).filter(Boolean))].sort() };
}

async function saveAsset(pool, id, body, actor) {
  const v = validateAsset(body);
  if (!v.ok) return { status: 400, body: { message: v.message } };
  const a = v.value;
  const req = pool.request().input("n", sql.NVarChar(150), a.name).input("cat", sql.NVarChar(40), a.category).input("loc", sql.NVarChar(100), a.location)
    .input("cond", sql.NVarChar(12), a.condition).input("q", sql.Int, a.quantity).input("v", sql.Decimal(14, 2), a.value).input("sn", sql.NVarChar(80), a.serial_no)
    .input("acq", sql.Date, a.acquired_on ? new Date(`${a.acquired_on}T00:00:00Z`) : null).input("note", sql.NVarChar(300), a.note).input("by", sql.NVarChar(200), actor);
  if (id) {
    const r = await req.input("id", sql.Int, Number.parseInt(id, 10)).query(`UPDATE school_assets SET name = @n, category = @cat, location = @loc, condition = @cond, quantity = @q, value_kes = @v,
      serial_no = @sn, acquired_on = @acq, note = @note, updated_by_name = @by, updated_at = GETDATE() OUTPUT INSERTED.id WHERE id = @id`);
    if (!(r.recordset || []).length) return { status: 404, body: { message: "Asset not found." } };
    return { id: Number.parseInt(id, 10), message: `${a.name} saved.` };
  }
  const r = await req.query(`INSERT INTO school_assets (name, category, location, condition, quantity, value_kes, serial_no, acquired_on, note, updated_by_name, created_at)
    OUTPUT INSERTED.id VALUES (@n, @cat, @loc, @cond, @q, @v, @sn, @acq, @note, @by, GETDATE())`);
  return { id: r.recordset && r.recordset[0] && r.recordset[0].id, message: `${a.name} added to the asset register.` };
}

async function deleteAsset(pool, id) {
  const r = await pool.request().input("id", sql.Int, Number.parseInt(id, 10)).query(`DELETE FROM school_assets OUTPUT DELETED.id WHERE id = @id`);
  if (!(r.recordset || []).length) return { status: 404, body: { message: "Asset not found." } };
  return { message: "Removed from the asset register." };
}

/* ---------------- summary ---------------- */

async function summary(pool, now = Date.now()) {
  const today = C.todayKe(now);
  const r = await pool.request().input("today", sql.Date, new Date(`${today}T00:00:00Z`)).input("k", sql.NVarChar(100), KITCHEN).query(`
    SELECT
      (SELECT COUNT(*) FROM store_items WHERE active = 1) AS items,
      (SELECT ISNULL(SUM(stock_value), 0) FROM store_items WHERE active = 1) AS stock_value,
      (SELECT COUNT(*) FROM store_items WHERE active = 1 AND reorder_level IS NOT NULL AND balance <= reorder_level) AS low,
      (SELECT ISNULL(SUM(-line_value), 0) FROM store_moves WHERE kind = 'issue' AND issued_to = @k AND move_date = @today) AS kitchen_today,
      (SELECT ISNULL(SUM(value_kes), 0) FROM school_assets WHERE condition <> 'disposed') AS asset_value`);
  const x = (r.recordset || [])[0] || {};
  return { items: x.items || 0, stock_value: Number(x.stock_value) || 0, low: x.low || 0, kitchen_today: Number(x.kitchen_today) || 0, asset_value: Number(x.asset_value) || 0 };
}

/* Departments used before (for the issue form's suggestions). */
async function departments(pool) {
  try {
    const r = await pool.request().input("k", sql.NVarChar(100), KITCHEN).query(`SELECT DISTINCT TOP 50 issued_to FROM store_moves WHERE kind = 'issue' AND issued_to IS NOT NULL AND issued_to <> @k`);
    return [KITCHEN, ...(r.recordset || []).map((x) => x.issued_to).filter(Boolean).sort()];
  } catch {
    return [KITCHEN];
  }
}

module.exports = {
  CATEGORIES, UNITS, MEALS, KITCHEN, STUDENT_KINDS, ASSET_CONDITIONS, MOVE_LABEL, MAX_LINES,
  avgCost, applyMove, mealCostRows, validateItem, validateAsset, validateBatch,
  listItems, createItem, updateItem, recordBatch, listMoves, mealCost, listStudentIssues, createStudentIssue,
  listAssets, saveAsset, deleteAsset, summary, departments,
};
