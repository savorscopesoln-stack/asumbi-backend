/* =========================================================================
   /api/me/photo  (update 32): the signed-in person's own profile photo, for the avatar in the
   sidebar / top bar of every portal (website and the Android / Windows apps).

   GET    /api/me/photo   any signed-in person  -> { photoUrl }   (null when there is none)
                           Students / Teachers / Users row of the token's own id; never anyone else's.
   PUT    /api/me/photo   office accounts (the Users table: admin, module admin, sub-admins)
                           multipart "photo" (JPG / PNG / WebP, 5 MB) -> { photoUrl }
   DELETE /api/me/photo   office accounts -> { photoUrl: null }

   Students and teachers keep their own upload routes (/api/student/profile/photo,
   /api/teacher/profile/photo) because the ID card uses the same photo; GET here reads theirs too.
========================================================================= */
const express = require("express");
const router = express.Router();

const deps = {
  sql: () => require("../config/db").sql,
  photo: () => require("../middleware/photoUpload"),
};

const TABLE_OF = { Users: "Users", Students: "Students", Teachers: "Teachers" };
const OFFICE_ROLES = new Set(["admin", "module_admin", "sub_admin", "sub_admin_2"]);

/* Which row belongs to this sign-in (null = nobody: finance env account, exam-only or report-link sessions). */
function ownRow(user) {
  if (!user || user.examOnly || user.reportLinkSession) return null;
  const table = TABLE_OF[String(user.source || "")];
  const id = Number(user.id);
  if (!table || !Number.isInteger(id) || id <= 0) return null;
  return { table, id };
}
const isOffice = (user) => !!user && String(user.source) === "Users" && OFFICE_ROLES.has(String(user.role || "").toLowerCase().trim());

async function readPhoto(pool, row) {
  const sql = deps.sql();
  const r = await pool.request().input("id", sql.Int, row.id).query(`SELECT photoUrl FROM ${row.table} WHERE id = @id`);
  return (r.recordset && r.recordset[0] && r.recordset[0].photoUrl) || null;
}

router.get("/", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const row = ownRow(req.user);
  if (!row) return res.json({ photoUrl: null });
  try {
    res.json({ photoUrl: await readPhoto(req.pool, row) });
  } catch (e) {
    // An older Users table without the photoUrl column (ensureSchema adds it at start-up) just means "no photo".
    res.json({ photoUrl: null });
  }
});

router.put("/", async (req, res) => {
  if (!isOffice(req.user)) return res.status(403).json({ message: "Students and teachers change their photo on their Profile page." });
  const row = ownRow(req.user);
  if (!row) return res.status(403).json({ message: "This sign-in cannot have a profile photo." });
  const { runPhotoUpload, photoUrlFor, deletePhotoByUrl } = deps.photo();
  let uploaded;
  try {
    await runPhotoUpload(req, res);
    uploaded = req.file;
  } catch (err) {
    return res.status(400).json({ message: err.message || "Photo upload failed" });
  }
  if (!uploaded) return res.status(400).json({ message: "No photo file received" });
  try {
    const sql = deps.sql();
    const old = await readPhoto(req.pool, row).catch(() => null);
    const photoUrl = photoUrlFor(uploaded.filename);
    await req.pool.request().input("id", sql.Int, row.id).input("photoUrl", sql.NVarChar, photoUrl)
      .query("UPDATE Users SET photoUrl = @photoUrl WHERE id = @id");
    if (old && old !== photoUrl) deletePhotoByUrl(old);
    res.json({ message: "Profile photo updated", photoUrl });
  } catch (err) {
    deletePhotoByUrl(uploaded.path);
    console.log("ACCOUNT PHOTO UPLOAD ERROR:", err.message);
    res.status(500).json({ message: "Photo upload failed" });
  }
});

router.delete("/", async (req, res) => {
  if (!isOffice(req.user)) return res.status(403).json({ message: "Students and teachers change their photo on their Profile page." });
  const row = ownRow(req.user);
  if (!row) return res.status(403).json({ message: "This sign-in cannot have a profile photo." });
  try {
    const sql = deps.sql();
    const old = await readPhoto(req.pool, row).catch(() => null);
    await req.pool.request().input("id", sql.Int, row.id).query("UPDATE Users SET photoUrl = NULL WHERE id = @id");
    if (old) deps.photo().deletePhotoByUrl(old);
    res.json({ message: "Profile photo removed", photoUrl: null });
  } catch (err) {
    console.log("ACCOUNT PHOTO REMOVE ERROR:", err.message);
    res.status(500).json({ message: "The photo could not be removed." });
  }
});

router._test = { ownRow, isOffice, deps };
module.exports = router;
