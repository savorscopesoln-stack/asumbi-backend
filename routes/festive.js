/* Festive themes (update 51).
   GET  /api/festive/public   no login: the theme on today (or null). Every page of every portal reads it.
                              Cached 5 minutes in the browser / proxy and 60 s in memory here.
   GET  /api/festive/desk     Doravo Finance: settings, this year's and next year's calendar, what is on, audit.
   PUT  /api/festive/desk     Doravo Finance: save the settings.
   A failure never breaks a page: /public answers { active: null } when the database cannot be reached. */
const express = require("express");
const C = require("../utils/festive/catalogue");
const ST = require("../utils/festive/store");

function createFestiveRouter(deps = {}) {
  const db = () => deps.db || require("../config/db");
  const protect = deps.protect || require("../middleware/authMiddleware").protect;
  const financeOnly = deps.financeOnly || require("../middleware/financeAuth").financeOnly;
  const now = deps.now || (() => Date.now());
  const tenant = () => String(process.env.FESTIVE_DB_TENANT || process.env.DOCSHOP_DB_TENANT || process.env.MARKET_DB_TENANT || "default").toLowerCase();
  const getStore = deps.store
    ? async () => deps.store
    : async () => { const pool = await db().getPool(tenant()); await ST.ensureFestiveSchema(pool); return ST.sqlStore(pool); };
  const router = express.Router();
  const json = express.json({ limit: "64kb" });

  let cache = null; // { at, settings }
  const CACHE_MS = deps.cacheMs ?? 60000;
  async function settings(fresh) {
    if (!fresh && cache && now() - cache.at < CACHE_MS) return cache.settings;
    const s = C.mergeSettings(await (await getStore()).getSettings());
    cache = { at: now(), settings: s };
    return s;
  }

  const wrap = (fn) => async (req, res, next) => {
    try { await fn(req, res, next); } catch (e) {
      console.error("[festive]", req.method, req.originalUrl, e && e.message);
      if (!res.headersSent) res.status(500).json({ message: "Something went wrong. Try again." });
    }
  };

  router.get("/public", async (req, res) => {
    try {
      const active = C.resolve(await settings(false), now());
      res.set("Cache-Control", "public, max-age=300, s-maxage=300");
      res.json({ active, today: C.nairobiDay(now()) });
    } catch (e) {
      console.warn("[festive] public read failed:", e && e.message);
      res.set("Cache-Control", "public, max-age=60");
      res.json({ active: null, today: C.nairobiDay(now()) });
    }
  });

  const desk = [protect, financeOnly];
  async function deskView(s, previewDay) {
    const t = now();
    const year = +C.nairobiDay(t).slice(0, 4);
    const at = previewDay && C.isDay(previewDay) ? Date.parse(`${previewDay}T09:00:00Z`) : null;
    return {
      settings: s,
      festivals: C.FESTIVALS.map(({ id, name, kind, holiday }) => ({ id, name, kind, holiday })),
      today: C.nairobiDay(t),
      active: C.resolve(s, t),
      preview: at ? { day: previewDay, active: C.resolve(s, at) } : null,
      upcoming: C.upcoming(s, t),
      calendar: { [year]: C.calendar(s, year), [year + 1]: C.calendar(s, year + 1) },
      audit: (await (await getStore()).getAudit()).slice(0, 20),
    };
  }

  router.get("/desk", ...desk, wrap(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await deskView(await settings(true), String(req.query.date || "")));
  }));

  router.put("/desk", ...desk, json, wrap(async (req, res) => {
    const store = await getStore();
    const before = C.mergeSettings(await store.getSettings());
    const next = C.mergeSettings(req.body && req.body.settings);
    await store.saveSettings(next);
    const who = String(req.user?.name || req.user?.username || req.user?.id || "finance").slice(0, 80);
    const what = next.mode === "off" ? "Switched festive themes off"
      : next.mode === "manual" ? `Showing ${next.manualId === "custom" ? (next.custom?.name || "the custom theme") : C.BY_ID[next.manualId].name} now`
      : before.mode !== "auto" ? "Switched to automatic" : "Saved festive settings";
    const audit = [{ at: new Date(now()).toISOString(), by: who, what }, ...(await store.getAudit())].slice(0, 50);
    await store.saveAudit(audit);
    cache = { at: now(), settings: next };
    res.set("Cache-Control", "no-store");
    res.json(await deskView(next));
  }));

  return router;
}

module.exports = createFestiveRouter;
