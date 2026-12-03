/**
 * Deletes check-in face photos once they are older than the school's retention period
 * (default 7 days). The attendance rows stay; only the image file goes and photo_path is cleared.
 * Runs hourly for every school. Turn it off on extra server instances with ATTENDANCE_PHOTO_WORKER=false.
 */
const { createRepo } = require("./repo");
const { createCheckinService } = require("./service");

function startAttendancePhotoCleaner(getPool, listTenantKeys) {
  if (String(process.env.ATTENDANCE_PHOTO_WORKER || "true").toLowerCase() === "false") return null;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (const tenant of listTenantKeys()) {
        try {
          const pool = await getPool(tenant);
          const svc = createCheckinService({ repo: createRepo(pool), tenant });
          const r = await svc.purgePhotos();
          if (r.removed) console.log(`[attendance-checkin] ${tenant}: deleted ${r.removed} photo(s) older than ${r.days} days`);
        } catch (e) {
          if (!/Invalid object name/i.test(e.message)) console.warn(`[attendance-checkin] photo cleanup failed for ${tenant}:`, e.message);
        }
      }
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, 60 * 60 * 1000);
  timer.unref?.();
  setTimeout(tick, 90 * 1000).unref?.();
  return { stop: () => clearInterval(timer), tick };
}

module.exports = { startAttendancePhotoCleaner };
