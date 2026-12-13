/* =========================================================================
   JOB SCOPE (update 57): background jobs only visit schools that use them.

   The notification, exam, AI-marking and fee-reminder jobs used to query EVERY school on every tick (each
   minute for notifications and exams). A school that never uses examinations was still asked about exam
   sessions every minute, so its database connection never went idle. With many small (shared) schools that
   cost more than their visitors did.

   Now each job asks this list for its schools. A school is skipped while the module or page the job serves is
   switched off for it (Finance > Modules & plan / Page access, or the pages picked for a shared school).
   What each school has on is read at most once every JOB_PLAN_MS (default 10 minutes) and again straight
   after Finance changes it. Unknown or unreadable = the job runs (fails open, like before this update).
========================================================================= */
const int = (v, d) => (v && !isNaN(parseInt(v, 10)) ? parseInt(v, 10) : d);

const on = (plan, mod, flag) => {
  const m = plan.mods && plan.mods[mod];
  if (!m) return true;
  return !!m.enabled && (!flag || (Array.isArray(m.flags) && m.flags.includes(flag)));
};
const pageOn = (plan, portal, key) => !((plan.off && plan.off[portal]) || []).includes(key);

/* job -> does this school need it? */
const JOBS = {
  notifications: (p) => pageOn(p, "admin", "Notifications"), // scheduled messages are made on that page
  exams: (p) => on(p, "exams"),                                // exam sessions, e-assessment windows, auto-submit
  aiMarking: (p) => on(p, "exams", "exams_ai"),                // AI marking add-on
  feeReminders: (p) => on(p, "fees"),
  offlineExams: (p) => on(p, "exams", "exams_offline"),        // room copies of offline exams
  leaveOverstay: (p) => on(p, "boarding"),                     // update 88: overdue leave-out notices
  dailySummary: (p) => on(p, "boarding"),                      // update 90: daily summary to the principal (Welfare settings)
};
// Not limited: the attendance photo cleaner keeps deleting old face photos even after Attendance is switched off.

async function defaultLoadPlan(pool, key) {
  const { listModules } = require("./tenantModules");
  const { getPageLocks } = require("./tenantPageAccess");
  const mods = await listModules(pool, key);
  const off = (await getPageLocks(pool, key)).disabled;
  return { mods, off };
}

function createJobScope({ getPool, listTenantKeys, loadPlan = defaultLoadPlan, now = () => Date.now(), env = process.env, log = console } = {}) {
  const plans = new Map(); // key -> { at, plan }
  let running = null;
  let lastRun = 0;
  const planMs = () => int(env.JOB_PLAN_MS, 600000);

  async function refreshDue() {
    for (const k of listTenantKeys()) {
      const e = plans.get(k);
      if (e && now() - e.at < planMs()) continue;
      try { plans.set(k, { at: now(), plan: await loadPlan(await getPool(k), k) }); }
      catch (err) { if (!e) plans.delete(k); log.warn?.(`[jobs] could not read what "${k}" uses:`, err.message); }
    }
    for (const k of [...plans.keys()]) if (!listTenantKeys().includes(k)) plans.delete(k);
  }
  function refreshSoon() {
    if (running || now() - lastRun < 30000) return running;
    lastRun = now();
    running = refreshDue().catch(() => {}).finally(() => { running = null; });
    return running;
  }
  const allowed = (job, key) => {
    const e = plans.get(key);
    if (!e || !JOBS[job]) return true;
    try { return !!JOBS[job](e.plan); } catch { return true; }
  };
  /* A listTenantKeys() replacement for one job. */
  const keysFor = (job) => () => { refreshSoon(); return listTenantKeys().filter((k) => allowed(job, k)); };
  const changed = (key) => { if (key) plans.delete(String(key).toLowerCase()); else plans.clear(); lastRun = 0; };
  return { keysFor, allowed, changed, refreshDue, refreshSoon, _plans: plans };
}

let singleton = null;
function startJobScope(deps) { singleton = createJobScope(deps); return singleton; }
/* Finance changed what a school has on: read it again before the next job tick. */
function changed(key) { if (singleton) singleton.changed(key); }

module.exports = { JOBS, createJobScope, startJobScope, changed };
