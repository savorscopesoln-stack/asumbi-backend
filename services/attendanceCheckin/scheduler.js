/**
 * Deletes check-in face photos once they are older than the school's retention period
 * (default 7 days). The attendance rows stay; only the image file goes and photo_path is cleared.
 * Runs hourly for every school. Turn it off on extra server instances with ATTENDANCE_PHOTO_WORKER=false.
 */
const { createRepo } = require("./repo");
const { createCheckinService } = require("./service");
const U = require("./util");

function startAttendancePhotoCleaner(getPool, listTenantKeys) {
  // One line in the Render logs on every start, so it is easy to confirm photos land on the disk.
  const where = U.photoBase("default");
  console.log(`[attendance-checkin] face photos are saved in ${where.dir}/<school> (${where.source})`);
  if (where.source.startsWith("local") && process.env.RENDER) {
    console.warn(`[attendance-checkin] WARNING: no disk at ${process.env.UPLOADS_DISK_DIR || U.RENDER_DISK_UPLOADS}. Photos will be lost on the next deploy. Check the disk mount path or set UPLOADS_DISK_DIR.`);
  }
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
