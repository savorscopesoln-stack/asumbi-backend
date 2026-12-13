/* =========================================================================
   GATE VISITOR LOG (update 90) — table gate_visitors.
   The gate signs visitors in (name, ID number, phone, whom they are visiting, why, vehicle, badge)
   and out again. "On site" = signed in and not out. Any day's log can be listed and exported.
========================================================================= */
const sql = require("mssql");

const clean = (v, max) => String(v === undefined || v === null ? "" : v).replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

/* Pure */
function validateVisitor(body) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const v = {
    name: clean(b.name, 150),
    id_no: clean(b.id_no, 40),
    phone: clean(b.phone, 30),
    visiting: clean(b.visiting, 150),
    purpose: clean(b.purpose, 200),
    vehicle: clean(b.vehicle, 20).toUpperCase(),
    badge: clean(b.badge, 20),
    people: Number.isInteger(Number(b.people)) && Number(b.people) >= 1 && Number(b.people) <= 50 ? Number(b.people) : 1,
  };
  const errors = [];
  if (v.name.length < 3) errors.push("the visitor's full name");
  if (!v.visiting) errors.push("whom they are visiting");
  if (!v.purpose) errors.push("the reason for the visit");
  if (v.phone) {
    const d = v.phone.replace(/[\s()-]/g, "");
    if (!/^\+?\d{9,15}$/.test(d)) errors.push("a valid phone number (or leave it empty)");
  }
  return errors.length ? { ok: false, message: `Fill in ${errors.join(", ")}.` } : { ok: true, value: v };
}

/* Pure: 'YYYY-MM-DD' for Nairobi today, or the given valid date. */
function dayOf(input, now = Date.now()) {
  if (input && /^\d{4}-\d{2}-\d{2}$/.test(String(input)) && !Number.isNaN(Date.parse(`${input}T00:00:00Z`))) return String(input);
  return new Date(now + 3 * 3600 * 1000).toISOString().slice(0, 10);
}

/* Pure: the UTC instants where a Nairobi day starts and ends (UTC+3, no daylight saving). */
const dayRange = (day) => { const from = new Date(Date.parse(`${day}T00:00:00Z`) - 3 * 3600 * 1000); return { from, to: new Date(from.getTime() + 86400000) }; };

const iso = (d) => (d ? new Date(d).toISOString() : null);
const shapeVisitor = (r) => ({
  id: r.id, name: r.name, id_no: r.id_no || null, phone: r.phone || null, visiting: r.visiting, purpose: r.purpose,
  vehicle: r.vehicle || null, badge: r.badge || null, people: r.people || 1,
  time_in: iso(r.time_in), time_out: iso(r.time_out), in_by: r.in_by_name || null, out_by: r.out_by_name || null,
});

async function listVisitors(pool, { date, now = Date.now() } = {}) {
  const day = dayOf(date, now);
  const { from, to } = dayRange(day);
  const r = await pool.request().input("from", sql.DateTime, from).input("to", sql.DateTime, to).query(`
    SELECT TOP 1000 * FROM gate_visitors
    WHERE (time_in >= @from AND time_in < @to) OR (time_out IS NULL AND time_in < @to)
    ORDER BY CASE WHEN time_out IS NULL THEN 0 ELSE 1 END, time_in DESC`);
  const rows = (r.recordset || []).map(shapeVisitor);
  return { date: day, rows, on_site: rows.filter((v) => !v.time_out).length, total: rows.filter((v) => v.time_in && dayOf(null, Date.parse(v.time_in)) === day).length };
}

async function signIn(pool, body, actorName, now = Date.now()) {
  const v = validateVisitor(body);
  if (!v.ok) return { status: 400, body: { message: v.message } };
  const x = v.value;
  const r = await pool.request()
    .input("name", sql.NVarChar(150), x.name).input("idno", sql.NVarChar(40), x.id_no || null).input("phone", sql.NVarChar(30), x.phone || null)
    .input("visiting", sql.NVarChar(150), x.visiting).input("purpose", sql.NVarChar(200), x.purpose)
    .input("vehicle", sql.NVarChar(20), x.vehicle || null).input("badge", sql.NVarChar(20), x.badge || null).input("people", sql.Int, x.people)
    .input("t", sql.DateTime, new Date(now)).input("by", sql.NVarChar(200), actorName || null)
    .query(`INSERT INTO gate_visitors (name, id_no, phone, visiting, purpose, vehicle, badge, people, time_in, in_by_name)
            OUTPUT INSERTED.* VALUES (@name, @idno, @phone, @visiting, @purpose, @vehicle, @badge, @people, @t, @by)`);
  return { status: 201, body: { message: `${x.name} signed in.`, visitor: shapeVisitor(r.recordset[0]) } };
}

async function signOut(pool, id, actorName, now = Date.now()) {
  const vid = Number.parseInt(id, 10);
  if (!Number.isInteger(vid) || vid <= 0) return { status: 400, body: { message: "Invalid visitor" } };
  const r = await pool.request().input("id", sql.Int, vid).input("t", sql.DateTime, new Date(now)).input("by", sql.NVarChar(200), actorName || null)
    .query(`UPDATE gate_visitors SET time_out = @t, out_by_name = @by OUTPUT INSERTED.* WHERE id = @id AND time_out IS NULL`);
  const row = (r.recordset || [])[0];
  if (!row) {
    const ex = (await pool.request().input("id", sql.Int, vid).query(`SELECT TOP 1 id, name FROM gate_visitors WHERE id = @id`)).recordset?.[0];
    return ex ? { status: 409, body: { message: `${ex.name} has already been signed out.` } } : { status: 404, body: { message: "Visitor not found" } };
  }
  return { status: 200, body: { message: `${row.name} signed out.`, visitor: shapeVisitor(row) } };
}

async function countToday(pool, now = Date.now()) {
  try {
    const { from, to } = dayRange(dayOf(null, now));
    const r = await pool.request().input("from", sql.DateTime, from).input("to", sql.DateTime, to)
      .query(`SELECT COUNT(*) AS n, SUM(CASE WHEN time_out IS NULL THEN 1 ELSE 0 END) AS on_site FROM gate_visitors WHERE time_in >= @from AND time_in < @to`);
    const x = (r.recordset || [])[0] || {};
    return { total: Number(x.n) || 0, on_site: Number(x.on_site) || 0 };
  } catch {
    return { total: 0, on_site: 0 };
  }
}

module.exports = { validateVisitor, dayOf, dayRange, shapeVisitor, listVisitors, signIn, signOut, countToday };
