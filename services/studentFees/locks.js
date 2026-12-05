/**
 * Fee locks: which student features close when fees are not paid.
 *
 * The admin picks the features and the rule in Fees ▸ Locks. Whether a student is
 * locked is worked out live from their balance (no nightly job), so a payment unlocks
 * them the moment it is confirmed.
 */
const { todayISO } = require("./util");

/** Features an admin can lock. `key` is what requireFeesCleared("<key>") is given on the backend route. */
const LOCKABLE_FEATURES = [
  { key: "results", label: "Results & report cards", hint: "Report forms, result slips and the results page" },
  { key: "transcripts", label: "Transcripts & documents", hint: "Transcript and official document downloads" },
  { key: "exams", label: "E-assessments & main exams", hint: "Sitting online assessments and main examinations" },
  { key: "lms", label: "Online learning (LMS)", hint: "Courses, lessons and assignments" },
  { key: "meals", label: "Meal card", hint: "Using the meal card at the kitchen" },
  { key: "leave", label: "Leave-out requests", hint: "Requesting a leave-out / exeat" },
  { key: "council", label: "Student council voting", hint: "Voting in student council elections" },
  { key: "practicum", label: "Practicum", hint: "Practicum / teaching practice pages" },
  { key: "registration", label: "Course registration", hint: "Registering for courses in the academic bulletin (Timetabling). Can open at a set percentage paid." },
];
const FEATURE_KEYS = new Set(LOCKABLE_FEATURES.map((f) => f.key));

const cleanFeatures = (list) =>
  Array.from(new Set((Array.isArray(list) ? list : []).map(String).filter((k) => FEATURE_KEYS.has(k))));

const DEFAULT_MESSAGE =
  "Some features are paused because your fees balance is overdue. Pay on the Fees page; access returns as soon as the payment is confirmed.";

/**
 * Pure decision. Inputs come from the repo:
 *   settings  { lock_enabled, lock_features[], lock_mode "amount"|"percent", lock_threshold, lock_message,
 *               registration_min_percent }  — course registration opens once this % of all charged fees is paid
 *               (0 = course registration follows the general rule above)
 *   totals    { charged, paid, dueCharged }  — dueCharged = charges already past due + grace
 *   override  { mode "lock"|"unlock", until_date "YYYY-MM-DD"|null } | null
 */
function evaluateLock({ settings, totals, override, today = todayISO() }) {
  const s = settings || {};
  const charged = Number(totals?.charged) || 0;
  const paid = Number(totals?.paid) || 0;
  const dueCharged = Number(totals?.dueCharged) || 0;
  const balance = round2(charged - paid);
  const overdue = round2(Math.max(0, dueCharged - paid));
  const features = cleanFeatures(s.lock_features);
  const message = s.lock_message || DEFAULT_MESSAGE;
  const base = { balance, overdue, features: [], message, reason: null, locked: false };

  const activeOverride = override && (!override.until_date || String(override.until_date).slice(0, 10) >= today) ? override : null;

  if (activeOverride?.mode === "lock") {
    return { ...base, locked: features.length > 0, features, reason: "manual", until: activeOverride.until_date || null };
  }
  if (activeOverride?.mode === "unlock") {
    return { ...base, reason: "unlocked_by_admin", until: activeOverride.until_date || null };
  }
  if (!s.lock_enabled || features.length === 0) return base;

  const threshold = Number(s.lock_threshold) || 0;
  let locked = false;
  if (s.lock_mode === "percent") {
    // Locked while less than <threshold>% of what is already due has been paid.
    locked = dueCharged > 0 && (paid / dueCharged) * 100 < threshold;
  } else {
    // Locked while the overdue amount is above <threshold> (0 = any overdue amount).
    locked = overdue > threshold;
  }
  let result = locked ? { ...base, locked: true, features, reason: "overdue" } : base;

  // Course registration may have its own rule: it opens once <registration_min_percent>% of everything
  // charged so far has been paid, whatever the general rule says.
  const regPct = Math.min(100, Math.max(0, Number(s.registration_min_percent) || 0));
  if (features.includes("registration") && regPct > 0) {
    const paidPercent = charged > 0 ? Math.min(100, (paid / charged) * 100) : 100;
    const regLocked = paidPercent < regPct;
    const list = result.features.filter((k) => k !== "registration").concat(regLocked ? ["registration"] : []);
    result = {
      ...result,
      features: list,
      locked: list.length > 0,
      reason: list.length ? (result.reason || "registration_percent") : null,
      registration: { minPercent: regPct, paidPercent: round2(paidPercent), toPay: regLocked ? round2(Math.max(0, (charged * regPct) / 100 - paid)) : 0 },
    };
  }
  return result;
}

const round2 = (n) => Math.round(n * 100) / 100;

/* ---------------- tiny per-process cache so every guarded request isn't 3 queries ---------------- */
const CACHE_MS = 30 * 1000;
const cache = new Map();
const cacheKey = (tenant, studentId) => `${tenant || "default"}:${studentId}`;
function cacheGet(tenant, studentId) {
  const hit = cache.get(cacheKey(tenant, studentId));
  if (hit && hit.exp > Date.now()) return hit.value;
  return null;
}
function cacheSet(tenant, studentId, value) {
  if (cache.size > 5000) cache.clear();
  cache.set(cacheKey(tenant, studentId), { value, exp: Date.now() + CACHE_MS });
}
function invalidate(tenant, studentId) {
  if (studentId === undefined || studentId === null) {
    for (const k of cache.keys()) if (k.startsWith(`${tenant || "default"}:`)) cache.delete(k);
  } else cache.delete(cacheKey(tenant, studentId));
}

module.exports = {
  LOCKABLE_FEATURES,
  FEATURE_KEYS,
  cleanFeatures,
  evaluateLock,
  DEFAULT_MESSAGE,
  cacheGet,
  cacheSet,
  invalidate,
};
