/**
 * Automatic fee reminders. Once an hour, for every school with reminders switched on in
 * Fees ▸ Locks & notices, sends the "fees overdue" notice when the chosen number of days has
 * passed since the last round. Same polling pattern as the notification / exam schedulers.
 * Turn the worker off on extra server instances with FEES_REMINDER_WORKER=false.
 */
const { createRepo } = require("./repo");
const { createFeesService } = require("./service");
const { createNotifier } = require("./notify");

function startFeeReminderScheduler(getPool, listTenantKeys, io) {
  if (String(process.env.FEES_REMINDER_WORKER || "true").toLowerCase() === "false") return null;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (const tenant of listTenantKeys()) {
        try {
          const pool = await getPool(tenant);
          const repo = createRepo(pool);
          const s = await repo.getSettings();
          if (!s.reminders_enabled) continue;
          const last = s.last_reminder_at ? new Date(s.last_reminder_at).getTime() : 0;
          if (Date.now() - last < s.reminder_every_days * 86400 * 1000) continue;
          const svc = createFeesService({ repo, tenant, notifier: createNotifier({ pool, tenant, io }) });
          const r = await svc.sendReminders({ filter: "overdue" }, "system:reminders");
          console.log(`[fees] reminders sent for ${tenant}: ${r.sent}`);
        } catch (e) {
          if (!/Invalid object name/i.test(e.message)) console.warn(`[fees] reminder run failed for ${tenant}:`, e.message);
        }
      }
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, 60 * 60 * 1000);
  timer.unref?.();
  setTimeout(tick, 2 * 60 * 1000).unref?.();
  return { stop: () => clearInterval(timer), tick };
}

module.exports = { startFeeReminderScheduler };
