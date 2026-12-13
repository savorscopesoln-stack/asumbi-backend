/* =========================================================================
   /api/admissions (round 7) — full student admission + hostels. Logic: utils/admissions.js.
   Access: admins, and sub/module admins given the "Registration" page (same rule as /api/register).
   Hostel features need the Boarding & Welfare module; without it hostel choices are refused (403
   MODULE_NOT_LICENSED on the hostel endpoints, ignored on admission) and /meta reports boarding: false.

   GET    /meta                      settings, next-number preview, classes, boarding flag, hostels (+ free beds)
   PUT    /settings                  default number mode + auto-number pattern
   GET    /next-number               preview of the next auto number (not used up)
   POST   /                          admit (multipart, photo required) -> credentials shown once
   GET    /                          register (?search=&class=&pending=1&hostel=)
   GET    /:id                       one student's full admission record
   PUT    /:id                       edit details (not the number / photo)
   POST   /:id/admission-number      { mode: auto|manual, admissionNo?, useAsUsername? } for "assign later"
   PUT    /:id/allocation            { hostel_id, room_id?, bed_no? } allocate / move (empty room/bed = first free)
   DELETE /:id/allocation            vacate the bed
   GET    /hostels/list              hostels with rooms, capacity, occupancy
   POST   /hostels/list              add hostel        PUT /hostels/:hid   edit hostel
   POST   /hostels/:hid/rooms        add one room or a numbered run of rooms
   GET    /hostels/:hid/occupants    who is in each room
   PUT    /rooms/:rid                rename / change beds / close      DELETE /rooms/:rid  (only when empty)
========================================================================= */
const express = require("express");
const bcrypt = require("bcrypt");
const adm = require("../utils/admissions");

function createAdmissionsRouter(deps = {}) {
  const auth = deps.auth || require("../middleware/authMiddleware");
  const photos = deps.photos || require("../middleware/photoUpload");
  const boardingOn = deps.boardingOn || (async (req) => {
    try { return await require("../utils/tenantModules").isModuleActive(req.pool, req.tenant || "default", "boarding"); } catch { return false; }
  });
  const classesOf = deps.classes || (async (pool) => {
    try { return (await pool.request().query(`SELECT id, name FROM Classes ORDER BY name`)).recordset; } catch { return []; }
  });
  const hashPassword = deps.hashPassword || ((pw) => bcrypt.hash(pw, 10));
  const lib = deps.lib || adm;

  const router = express.Router();
  const staff = [auth.protect, auth.requirePage("Registration")];
  const actor = (req) => (req.user && (req.user.username || req.user.name || `${req.user.role}:${req.user.id}`)) || "unknown";
  const wrap = (fn) => async (req, res) => {
    try {
      const out = await fn(req, res);
      if (out !== undefined && !res.headersSent) res.json(out);
    } catch (e) {
      const dup = e && (e.number === 2627 || e.number === 2601);
      const status = dup ? 409 : e.status && e.status >= 400 && e.status < 600 ? e.status : 500;
      if (status >= 500) console.error("[admissions]", req.method, req.originalUrl, e);
      if (!res.headersSent) {
        res.status(status).json({
          message: dup ? "That record already exists (duplicate admission number, login or bed). Refresh and try again."
            : status >= 500 && !e.status ? "Something went wrong on the server." : e.message,
          code: e.code || undefined,
        });
      }
    }
  };
  const id = (v) => {
    const n = parseInt(v, 10);
    if (!Number.isInteger(n) || n <= 0 || String(n) !== String(v)) throw lib.httpError(400, "Invalid id");
    return n;
  };
  const needBoarding = async (req) => {
    if (!(await boardingOn(req))) {
      throw Object.assign(new Error("Hostels are part of the Boarding & Welfare module, which is not included in your plan."), { status: 403, code: "MODULE_NOT_LICENSED" });
    }
  };

  /* ---------------- setup ---------------- */
  router.get("/meta", ...staff, wrap(async (req) => {
    const boarding = await boardingOn(req);
    const [preview, classes, hostels] = await Promise.all([
      lib.previewNextNumber(req.pool), classesOf(req.pool), boarding ? lib.hostelsWithRooms(req.pool) : Promise.resolve([]),
    ]);
    return { settings: preview.settings, nextNumber: preview.next, classes, boarding, hostels };
  }));
  router.put("/settings", ...staff, wrap(async (req) => {
    const settings = await lib.saveSettings(req.pool, req.body || {}, actor(req));
    const preview = await lib.previewNextNumber(req.pool);
    return { settings, nextNumber: preview.next };
  }));
  router.get("/next-number", ...staff, wrap(async (req) => ({ nextNumber: (await lib.previewNextNumber(req.pool)).next })));

  /* ---------------- hostels ---------------- */
  router.get("/hostels/list", ...staff, wrap(async (req) => { await needBoarding(req); return { hostels: await lib.hostelsWithRooms(req.pool) }; }));
  router.post("/hostels/list", ...staff, wrap(async (req) => { await needBoarding(req); return lib.saveHostel(req.pool, null, req.body || {}); }));
  router.put("/hostels/:hid", ...staff, wrap(async (req) => { await needBoarding(req); return lib.saveHostel(req.pool, id(req.params.hid), req.body || {}); }));
  router.delete("/hostels/:hid", ...staff, wrap(async (req) => { await needBoarding(req); return lib.deleteHostel(req.pool, id(req.params.hid)); }));
  router.post("/hostels/:hid/rooms", ...staff, wrap(async (req) => { await needBoarding(req); return lib.addRooms(req.pool, id(req.params.hid), req.body || {}); }));
  router.get("/hostels/:hid/occupants", ...staff, wrap(async (req) => { await needBoarding(req); return { occupants: await lib.hostelOccupants(req.pool, id(req.params.hid)) }; }));
  router.put("/rooms/:rid", ...staff, wrap(async (req) => { await needBoarding(req); return lib.updateRoom(req.pool, id(req.params.rid), req.body || {}); }));
  router.delete("/rooms/:rid", ...staff, wrap(async (req) => { await needBoarding(req); return lib.deleteRoom(req.pool, id(req.params.rid)); }));

  /* ---------------- admit ---------------- */
  router.post("/", ...staff, async (req, res) => {
    try {
      await photos.runPhotoUpload(req, res);
    } catch (err) {
      return res.status(400).json({ message: err.message || "Photo upload failed" });
    }
    const photoUrl = req.file ? photos.photoUrlFor(req.file.filename) : null;
    await wrap(async () => {
      if (!photoUrl) throw lib.httpError(400, "A passport photo is required.");
      const parsed = lib.parseAdmission(req.body || {});
      const hostelsAllowed = parsed.hostel ? await boardingOn(req) : false;
      if (parsed.hostel && !hostelsAllowed) throw Object.assign(new Error("Hostels are part of the Boarding & Welfare module, which is not included in your plan."), { status: 403, code: "MODULE_NOT_LICENSED" });
      const out = await lib.admitStudent(req.pool, parsed, { photoUrl, by: actor(req), hashPassword, hostelsAllowed });
      res.status(201);
      return {
        message: "Student admitted",
        student: { id: out.id, name: parsed.student.name, admissionNo: out.admissionNo, pending: out.pending, studentClass: parsed.student.studentClass },
        allocation: out.allocation,
        credentials: { username: out.username, password: out.password },
      };
    })(req, res);
    if (res.statusCode >= 400 && photoUrl) { try { photos.deletePhotoByUrl(photoUrl); } catch { /* best effort */ } }
  });

  /* ---------------- missing details (update 90: Students page ▸ Missing details) ----------------
     Same people as the Students page (page key "Students"); saves only the fields sent. */
  const studentsStaff = [auth.protect, auth.requirePage("Students")];
  router.get("/missing/list", ...studentsStaff, wrap(async (req) => lib.listMissing(req.pool, {
    studentClass: String(req.query.class || "").trim(), search: String(req.query.search || "").trim(),
  })));
  router.patch("/:id/details", ...studentsStaff, wrap(async (req) => {
    const sid = id(req.params.id);
    const r = await lib.patchMissing(req.pool, sid, req.body || {}, actor(req));
    return { ...r, message: `Saved ${r.saved.length} detail${r.saved.length === 1 ? "" : "s"}.` };
  }));

  /* ---------------- register / record ---------------- */
  router.get("/", ...staff, wrap(async (req) => ({
    students: await lib.listAdmissions(req.pool, {
      search: String(req.query.search || "").trim(),
      studentClass: String(req.query.class || "").trim(),
      pending: req.query.pending === "1" || req.query.pending === "true",
      hostelId: parseInt(req.query.hostel, 10) || null,
    }),
  })));
  router.get("/:id", ...staff, wrap(async (req) => {
    const s = await lib.getAdmission(req.pool, id(req.params.id));
    if (!s) throw lib.httpError(404, "Student not found.");
    return { student: s };
  }));
  router.put("/:id", ...staff, wrap(async (req) => {
    const sid = id(req.params.id);
    const parsed = lib.parseAdmission(req.body || {});
    await lib.updateAdmission(req.pool, sid, parsed, actor(req));
    if (parsed.details.residence === "day") await lib.vacateBed(req.pool, sid, actor(req)); // now a day scholar: free the bed
    return { student: await lib.getAdmission(req.pool, sid) };
  }));
  router.post("/:id/admission-number", ...staff, wrap(async (req) => {
    const b = req.body || {};
    return lib.assignAdmissionNumber(req.pool, id(req.params.id), { mode: b.mode === "manual" ? "manual" : "auto", admissionNo: b.admissionNo, useAsUsername: b.useAsUsername !== false }, actor(req));
  }));
  router.put("/:id/allocation", ...staff, wrap(async (req) => {
    await needBoarding(req);
    const sid = id(req.params.id);
    const b = req.body || {};
    const s = await lib.getAdmission(req.pool, sid);
    if (!s) throw lib.httpError(404, "Student not found.");
    const hostelId = parseInt(b.hostel_id, 10);
    if (!hostelId) throw lib.httpError(400, "Choose a hostel.");
    const allocation = await lib.withTx(req.pool, (r) => lib.allocateBed(r, {
      studentId: sid, gender: s.gender, hostelId, roomId: parseInt(b.room_id, 10) || null, bedNo: parseInt(b.bed_no, 10) || null, by: actor(req),
    }));
    return { allocation };
  }));
  router.delete("/:id/allocation", ...staff, wrap(async (req) => {
    await needBoarding(req);
    return { vacated: await lib.vacateBed(req.pool, id(req.params.id), actor(req)) };
  }));

  return router;
}

module.exports = createAdmissionsRouter;
