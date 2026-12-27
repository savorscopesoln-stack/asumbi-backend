/* Resit windows are real UTC instants in DATETIME2 columns. The admin's bare
   datetime-local values are explicitly East Africa Time (UTC+3); ISO values
   with Z or an offset are already absolute. Legacy grants with NULL columns
   remain available; all new grants have an expiry (24h default for old API
   callers which do not send a window). */
const EAT_OFFSET = 3 * 60 * 60 * 1000;
const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;
const pad = (n) => String(n).padStart(2, "0");

function parseDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== "string" || !value.trim()) return null;
  const text = value.trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.test(text);
  const parts = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?)?$/i.exec(text);
  if (!parts) return null;
  const [, y, m, d, h = "0", min = "0", sec = "0", ms = "0", zone] = parts;
  const check = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d), Number(h), Number(min), Number(sec), Number(ms.padEnd(3, "0"))));
  if (check.getUTCFullYear() !== Number(y) || check.getUTCMonth() !== Number(m) - 1 || check.getUTCDate() !== Number(d)
    || check.getUTCHours() !== Number(h) || check.getUTCMinutes() !== Number(min) || check.getUTCSeconds() !== Number(sec)) return null;
  if (dateOnly || !zone) return new Date(check.getTime() - EAT_OFFSET);
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseResitSchedule(body = {}, now = new Date()) {
  const startRaw = body.starts_at ?? body.resit_starts_at;
  const endRaw = body.expires_at ?? body.resit_expires_at;
  const starts = startRaw == null || startRaw === "" ? new Date(now) : parseDate(startRaw);
  if (!starts) return { error: "Enter a valid resit start date and time." };
  if (starts.getTime() < now.getTime() - 60_000) return { error: "The resit start time cannot be in the past." };
  const expires = endRaw == null || endRaw === "" ? new Date(starts.getTime() + DEFAULT_WINDOW_MS) : parseDate(endRaw);
  if (!expires) return { error: "Enter a valid resit expiry date and time." };
  if (expires.getTime() <= now.getTime()) return { error: "The resit expiry must be in the future." };
  if (expires.getTime() <= starts.getTime()) return { error: "The resit expiry must be after its start time." };
  return { starts, expires };
}

function formatEAT(value) {
  const d = value instanceof Date ? value : parseDate(value);
  if (!d) return "";
  const wall = new Date(d.getTime() + EAT_OFFSET);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${wall.getUTCDate()} ${months[wall.getUTCMonth()]} ${wall.getUTCFullYear()}, ${pad(wall.getUTCHours())}:${pad(wall.getUTCMinutes())} (EAT)`;
}

function resitState(row, now = new Date()) {
  if (!row) return null;
  if (row.resit_expired_at) return "expired";
  if (!row.resit_allowed) return null;
  const expires = row.resit_expires_at && (row.resit_expires_at instanceof Date ? row.resit_expires_at : parseDate(row.resit_expires_at));
  if (expires && expires.getTime() <= now.getTime()) return "expired";
  const starts = row.resit_starts_at && (row.resit_starts_at instanceof Date ? row.resit_starts_at : parseDate(row.resit_starts_at));
  if (starts && starts.getTime() > now.getTime()) return "scheduled";
  return "open";
}

function resitAccessError(row, now = new Date()) {
  const state = resitState(row, now);
  if (state === "scheduled") return { status: 409, code: "RESIT_NOT_STARTED", message: `Your resit opens on ${formatEAT(row.resit_starts_at)}.` };
  if (state === "expired") return { status: 410, code: "RESIT_EXPIRED", message: "This resit has expired. Please contact your teacher or the school office if you need another opportunity." };
  return null;
}

// SQL conditions deliberately use UTC, independently of SQL Server's local timezone.
const resitNotExpiredSql = (es = "es") => `(${es}.resit_expires_at IS NULL OR ${es}.resit_expires_at > GETUTCDATE())`;
const resitStartedSql = (es = "es") => `(${es}.resit_starts_at IS NULL OR ${es}.resit_starts_at <= GETUTCDATE())`;
const resitVisibleSql = (es = "es") => `(${es}.resit_allowed = 1 AND ${es}.status IN ('issued','active','locked') AND ${resitNotExpiredSql(es)})`;
// Expired grants stay on the student's list for explanation, but never count as open access.
const resitListedSql = (es = "es") => `(${resitVisibleSql(es)} OR ${es}.resit_expired_at IS NOT NULL
  OR (${es}.resit_allowed = 1 AND ${es}.status IN ('issued','active','locked') AND ${es}.resit_expires_at IS NOT NULL AND ${es}.resit_expires_at <= GETUTCDATE()))`;
const resitOpenSql = (es = "es") => `(${resitVisibleSql(es)} AND ${resitStartedSql(es)})`;

module.exports = { DEFAULT_WINDOW_MS, parseDate, parseResitSchedule, formatEAT, resitState, resitAccessError, resitNotExpiredSql, resitStartedSql, resitVisibleSql, resitListedSql, resitOpenSql };
