/* =========================================================================
   /api/welfare  (update 90)  — mounted with protect. Settings and the summary also need the Boarding module;
   contacts do not (the Call / WhatsApp buttons are on the admission record and fee statement too).
     GET  /settings                 staff: pick-up check mode, daily summary settings
     PUT  /settings                 admin: save them
     GET  /summary/preview          admin: today's summary text (nothing is sent)
     POST /summary/send-now         admin: send today's summary now (in-app + SMS phones)
     GET  /contacts/:studentId      staff with Students / Registration / Fees / Leave-out / Gate:
                                    phones + WhatsApp numbers for the Call / WhatsApp buttons
========================================================================= */
const express = require("express");
const { authorize } = require("../middleware/authMiddleware");

const STAFF = ["admin", "sub_admin", "sub_admin_2"];

const actorName = async (pool, user) => {
  try {
    const r = await pool.request().input("id", require("mssql").Int, user.id).query(`SELECT name, username FROM Users WHERE id = @id`);
    const row = r.recordset[0];
    return row?.name || row?.username || user.username || `User ${user.id}`;
  } catch {
    return user?.username || "Unknown";
  }
};

function createWelfareRouter() {
  const router = express.Router();
  const S = () => require("../services/welfare/settings");
  const D = () => require("../services/welfare/dailySummary");
  const boarding = (req, res, next) => require("../middleware/moduleGate").moduleGate("boarding")(req, res, next);

  router.get("/settings", boarding, authorize(...STAFF), async (req, res) => {
    try {
      res.json(await S().getSettings(req.pool));
    } catch (e) {
      res.status(500).json({ message: "Could not load the settings" });
    }
  });

  router.put("/settings", boarding, authorize("admin", "module_admin"), async (req, res) => {
    try {
      const out = await S().saveSettings(req.pool, req.body, await actorName(req.pool, req.user));
      res.status(out.status).json(out.body);
    } catch (e) {
      console.log("WELFARE SETTINGS ERROR:", e.message);
      res.status(500).json({ message: "Could not save the settings" });
    }
  });

  router.get("/summary/preview", boarding, authorize("admin", "module_admin"), async (req, res) => {
    try {
      const school = await require("../services/leaveOut/overstay").schoolContact(req.pool);
      const sum = await D().buildSummary(req.pool);
      res.json({ summary: sum, ...D().formatSummary(sum, school.name) });
    } catch (e) {
      res.status(500).json({ message: "Could not build the summary" });
    }
  });

  router.post("/summary/send-now", boarding, authorize("admin", "module_admin"), async (req, res) => {
    try {
      const out = await D().sendSummary(req.pool, { tenant: req.tenant || "default" });
      res.json({ message: `Summary sent: ${out.inApp} administrator${out.inApp === 1 ? "" : "s"} in the app${out.sms ? `, ${out.sms} SMS` : ""}.`, text: out.text, inApp: out.inApp, sms: out.sms });
    } catch (e) {
      console.log("WELFARE SUMMARY ERROR:", e.message);
      res.status(500).json({ message: "The summary could not be sent" });
    }
  });

  router.get("/contacts/:studentId", async (req, res) => {
    try {
      const C = require("../services/welfare/contacts");
      if (!C.canOpenContacts(req.user)) return res.status(403).json({ message: "Forbidden: no access to student contacts" });
      const out = await C.studentContacts(req.pool, req.params.studentId);
      if (!out) return res.status(404).json({ message: "Student not found" });
      res.setHeader("Cache-Control", "private, no-store");
      res.json(out);
    } catch (e) {
      res.status(500).json({ message: "Could not load the contacts" });
    }
  });

  return router;
}

module.exports = createWelfareRouter;
