/**
 * Bank / M-Pesa statement import — works for EVERY bank, no API needed.
 *
 * The bursar downloads the account statement (CSV or Excel) from internet banking or the
 * M-Pesa org portal and uploads it. We find the columns, keep only money coming in, and
 * suggest the student for each line from the admission number in the reference/narration.
 * Nothing is saved until the bursar reviews the list and confirms.
 */
const crypto = require("crypto");
const XLSX = require("xlsx");
const { toAmount } = require("./util");

const COLS = {
  date: /^(transaction\s*date|trans\.?\s*date|tran\s*date|value\s*date|posting\s*date|post\s*date|booking\s*date|completion\s*time|date(\s*&?\s*time)?|txn\s*date)$/i,
  narration: /(narrat|descr|details|particular|remark|memo|transaction\s*details)/i,
  credit: /^(credit(\s*amount)?|credits|cr|paid\s*in|deposits?|money\s*in|amount\s*in|receipts?)$/i,
  debit: /^(debit(\s*amount)?|debits|dr|withdrawn|withdrawals?|paid\s*out|money\s*out|amount\s*out|payments?)$/i,
  amount: /^(amount|transaction\s*amount|amt)$/i,
  reference: /^(receipt\s*no\.?|reference(\s*no\.?)?|ref(\s*no\.?)?|transaction\s*(id|ref(erence)?|no\.?)|trans\.?\s*(id|ref)|txn\s*(id|ref)|cheque\s*no\.?|bank\s*ref(erence)?)$/i,
  accountRef: /^(a\/c\s*no\.?|account\s*(no\.?|number|ref(erence)?)|bill\s*ref(erence)?(\s*number)?|customer\s*ref(erence)?|student\s*(no\.?|id)|adm(ission)?\s*(no\.?|number))$/i,
  payer: /^(other\s*party(\s*info)?|payer(\s*name)?|sender(\s*name)?|customer\s*name|depositor|paid\s*by|name)$/i,
  status: /^(transaction\s*status|status)$/i,
};

function detectColumns(header) {
  const found = {};
  header.forEach((raw, idx) => {
    const h = String(raw || "").trim().replace(/\s+/g, " ");
    if (!h) return;
    for (const [key, re] of Object.entries(COLS)) {
      if (found[key] === undefined && re.test(h)) {
        found[key] = idx;
        break;
      }
    }
  });
  return found;
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
/** Kenyan statements use day-first dates. Returns a Date (Kenyan time) or null. */
function parseStatementDate(v) {
  if (v === null || v === undefined || v === "") return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (typeof v === "number" && v > 20000 && v < 80000) {
    // Excel serial date
    const ms = Math.round((v - 25569) * 86400 * 1000);
    const d = new Date(ms - 3 * 3600 * 1000);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return mk(+m[1], +m[2], +m[3], m[4], m[5], m[6]);
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return mk(year(m[3]), +m[2], +m[1], m[4], m[5], m[6]);
  m = s.match(/^(\d{1,2})[\s/-]([A-Za-z]{3,4})[A-Za-z]*[\s/-](\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m && MONTHS[m[2].toLowerCase()]) return mk(year(m[3]), MONTHS[m[2].toLowerCase()], +m[1], m[4], m[5], m[6]);
  return null;
}
const year = (y) => (String(y).length === 2 ? 2000 + Number(y) : Number(y));
function mk(y, mo, d, h = "12", mi = "00", se = "00") {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const p = (n) => String(n).padStart(2, "0");
  const dt = new Date(`${y}-${p(mo)}-${p(d)}T${p(h || 12)}:${p(mi || 0)}:${p(se || 0)}+03:00`);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

/** "1,500.00", "(1,500.00)", "1,500.00 CR", "KES 1500" → number (negative for brackets / DR). */
function parseMoney(v) {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return v;
  let s = String(v).trim();
  let sign = 1;
  if (/^\(.*\)$/.test(s)) { sign = -1; s = s.slice(1, -1); }
  if (/\bDR\b/i.test(s)) sign = -1;
  s = s.replace(/\b(CR|DR|KES|KSH|KSHS)\b/gi, "").replace(/[^\d.-]/g, "");
  if (s.startsWith("-")) { sign *= -1; s = s.slice(1); }
  const n = toAmount(s);
  return n === null ? null : sign * n;
}

/**
 * Parses an uploaded statement. Returns { columns, rows, skipped, sheet }.
 * rows: [{ line, date, amount, reference, narration, accountRef, payer }] — credits only.
 */
function parseStatement(buffer, filename = "") {
  const wb = XLSX.read(buffer, { type: "buffer", cellDates: true, raw: false, dense: false });
  const sheetName = wb.SheetNames[0];
  const grid = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, raw: true, defval: "" });

  // Header = first row in the top 25 with a date column and something that looks like money in.
  let headerIdx = -1;
  let cols = null;
  for (let i = 0; i < Math.min(grid.length, 25); i++) {
    const c = detectColumns(grid[i]);
    if (c.date !== undefined && (c.credit !== undefined || c.amount !== undefined)) {
      headerIdx = i;
      cols = c;
      break;
    }
  }
  if (headerIdx < 0) {
    const e = new Error("Could not find the columns in this statement. It needs a date column and a credit / paid-in / amount column.");
    e.status = 400;
    throw e;
  }

  const rows = [];
  let skipped = 0;
  for (let i = headerIdx + 1; i < grid.length; i++) {
    const r = grid[i];
    if (!r || r.every((x) => x === "" || x === null)) continue;
    const date = parseStatementDate(r[cols.date]);
    let amount = null;
    if (cols.credit !== undefined) {
      amount = parseMoney(r[cols.credit]);
    } else {
      amount = parseMoney(r[cols.amount]);
    }
    if (cols.status !== undefined && r[cols.status] && !/complete|success|posted|^$/i.test(String(r[cols.status]))) { skipped++; continue; }
    if (!date || !amount || amount <= 0) { skipped++; continue; }
    const narration = cols.narration !== undefined ? String(r[cols.narration] || "").trim() : "";
    const accountRef = cols.accountRef !== undefined ? String(r[cols.accountRef] || "").trim() : "";
    const payer = cols.payer !== undefined ? String(r[cols.payer] || "").trim() : "";
    let reference = cols.reference !== undefined ? String(r[cols.reference] || "").trim() : "";
    if (!reference) {
      // No reference column: a stable fingerprint so importing the same statement twice can't double-count.
      reference = "H" + crypto.createHash("sha1").update(`${date.toISOString()}|${amount}|${narration}|${accountRef}`).digest("hex").slice(0, 20);
    }
    rows.push({ line: i + 1, date, amount: Math.round(amount * 100) / 100, reference, narration, accountRef, payer });
  }
  return { columns: Object.fromEntries(Object.entries(cols).map(([k, v]) => [k, String(grid[headerIdx][v])])), rows, skipped, sheet: sheetName, filename };
}

module.exports = { parseStatement, detectColumns, parseStatementDate, parseMoney };
