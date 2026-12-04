/* SQL Server refuses AVG / SUM / MIN / MAX / COUNT / STDEV over an expression that contains a subquery
   ("Cannot perform an aggregate function on an expression containing an aggregate or a subquery", error 130).
   The mock pool used by these tests can't see that, and it broke the main examination dashboard and its reports
   in production (effScoreSql holds a subquery for the LMS mark). This scans the server code for the pattern.
   Fix a failure by selecting the expression in a derived table / CTE first and aggregating that column. */
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
suite("sqlAggregateSubquery.test.js");

const ROOT = path.join(__dirname, "..");
const DIRS = ["controllers", "utils", "routes", "services", "middleware", "jobs", "lib"];
const AGG = /\b(AVG|SUM|MIN|MAX|COUNT|STDEV|STDEVP|VAR|VARP)\s*\(/g;
// Helpers that return SQL containing a subquery. Add new ones here.
const SUBQUERY_HELPERS = ["effScoreSql"];

function files(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "node_modules") out.push(...files(p)); }
    else if (e.name.endsWith(".js")) out.push(p);
  }
  return out;
}

function offenders(src) {
  const found = [];
  let m;
  AGG.lastIndex = 0;
  while ((m = AGG.exec(src))) {
    let depth = 1, j = m.index + m[0].length;
    const start = j;
    while (j < src.length && depth > 0 && j - start < 4000) {
      if (src[j] === "(") depth++;
      else if (src[j] === ")") depth--;
      j++;
    }
    const inner = src.slice(start, j - 1);
    if (/\bSELECT\b/.test(inner) || SUBQUERY_HELPERS.some((h) => inner.includes(h + "("))) {
      found.push({ line: src.slice(0, m.index).split("\n").length, fn: m[1], text: inner.trim().slice(0, 90) });
    }
  }
  return found;
}

test("the scanner catches an aggregate over a subquery or over effScoreSql, and passes a derived table", () => {
  assert.strictEqual(offenders("SELECT AVG((SELECT TOP 1 x FROM t)) FROM s").length, 1);
  assert.strictEqual(offenders("SELECT SUM(CASE WHEN ${effScoreSql(\"s\", \"ea\")} > 1 THEN 1 END) FROM s").length, 1);
  assert.strictEqual(offenders("SELECT AVG(x.p) FROM (SELECT ${effScoreSql(\"s\", \"ea\")} AS p FROM s) x").length, 0);
  assert.strictEqual(offenders("SELECT COUNT(*) FROM t WHERE EXISTS (SELECT 1 FROM u)").length, 0);
});

test("no server SQL aggregates an expression that contains a subquery (SQL Server error 130)", () => {
  const bad = [];
  for (const d of DIRS) {
    for (const f of files(path.join(ROOT, d))) {
      for (const o of offenders(fs.readFileSync(f, "utf8"))) bad.push(`${path.relative(ROOT, f)}:${o.line} ${o.fn}(${o.text}`);
    }
  }
  assert.deepStrictEqual(bad, [], "Aggregate over a subquery:\n" + bad.join("\n"));
});
