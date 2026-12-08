/* Update 45: database connection settings that affect speed (no dependencies, so tests can load it). */

// mssql 12 runs "SELECT 1" on a connection every time a query borrows it (validateConnection: true), so every
// query costs two trips to the database. "socket" checks the connection without a query.
// DB_VALIDATE_CONNECTION: unset / "socket" -> "socket"; "sql" / "true" -> true (old behaviour); "off" -> false.
function validateMode(v) {
  const m = String(v || "").trim().toLowerCase();
  if (m === "sql" || m === "true") return true;
  if (m === "off" || m === "false" || m === "0") return false;
  return "socket";
}

module.exports = { validateMode };
