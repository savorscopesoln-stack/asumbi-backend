/* Festive themes (update 51): the calendar of Kenyan public holidays and festivals, Doravo Finance's
   settings for them, and which one is on today (Africa/Nairobi).

   Fixed days: New Year, Labour Day, Madaraka, World Teachers' Day, Mazingira, Mashujaa, Jamhuri, Christmas.
   Easter is computed (Good Friday to Easter Monday). Eid al-Fitr, Eid al-Adha and Diwali follow the moon:
   the table below holds the expected dates (the Kenya Gazette confirms the Eid days a few days before),
   and Finance can type the confirmed date for any year. */

const DAY = 86400000;
const NAIROBI_OFFSET = 3 * 3600000; // EAT, UTC+3, no daylight saving

/* Expected dates. 2026 and 2027 are from the published Kenyan calendars; later years are astronomical estimates. */
const TABLES = {
  eidFitr: { 2026: "2026-03-20", 2027: "2027-03-10", 2028: "2028-02-27", 2029: "2029-02-15", 2030: "2030-02-05" },
  eidAdha: { 2026: "2026-05-27", 2027: "2027-05-17", 2028: "2028-05-05", 2029: "2029-04-24", 2030: "2030-04-13" },
  diwali: { 2026: "2026-11-08", 2027: "2027-10-29", 2028: "2028-11-17", 2029: "2029-11-05", 2030: "2030-10-26" },
};

/* before / after: days the theme shows before and after the day itself. */
const FESTIVALS = [
  { id: "newyear", name: "New Year", kind: "fixed", month: 1, day: 1, before: 1, after: 2, holiday: true,
    greeting: "Happy New Year {year}", sub: "Wishing you a bright and successful year ahead." },
  { id: "eid-fitr", name: "Eid al-Fitr (Idd-ul-Fitr)", kind: "table", table: "eidFitr", before: 1, after: 2, holiday: true,
    greeting: "Eid Mubarak", sub: "Peace, joy and blessings to you and your family." },
  { id: "easter", name: "Easter", kind: "easter", before: 2, after: 1, holiday: true,
    greeting: "Happy Easter", sub: "Wishing you hope, peace and renewal this Easter." },
  { id: "labour", name: "Labour Day", kind: "fixed", month: 5, day: 1, before: 1, after: 0, holiday: true,
    greeting: "Happy Labour Day", sub: "Celebrating every hand that builds our nation." },
  { id: "eid-adha", name: "Eid al-Adha (Idd-ul-Azha)", kind: "table", table: "eidAdha", before: 1, after: 2, holiday: true,
    greeting: "Eid al-Adha Mubarak", sub: "May this blessed day bring peace and togetherness." },
  { id: "madaraka", name: "Madaraka Day", kind: "fixed", month: 6, day: 1, before: 1, after: 0, holiday: true,
    greeting: "Happy Madaraka Day", sub: "Celebrating Kenya's self-rule since 1963." },
  { id: "teachers", name: "World Teachers' Day", kind: "fixed", month: 10, day: 5, before: 0, after: 0, holiday: false,
    greeting: "Happy World Teachers' Day", sub: "Thank you to every teacher shaping Kenya's future." },
  { id: "mazingira", name: "Mazingira Day", kind: "fixed", month: 10, day: 10, before: 1, after: 0, holiday: true,
    greeting: "Happy Mazingira Day", sub: "Let us care for our environment together." },
  { id: "mashujaa", name: "Mashujaa Day", kind: "fixed", month: 10, day: 20, before: 1, after: 0, holiday: true,
    greeting: "Happy Mashujaa Day", sub: "Honouring the heroes who built our nation." },
  { id: "diwali", name: "Diwali", kind: "table", table: "diwali", before: 1, after: 1, holiday: true,
    greeting: "Happy Diwali", sub: "May the festival of lights brighten your home." },
  { id: "jamhuri", name: "Jamhuri Day", kind: "fixed", month: 12, day: 12, before: 1, after: 0, holiday: true,
    greeting: "Happy Jamhuri Day", sub: "Celebrating Kenya's independence and our republic." },
  { id: "christmas", name: "Christmas", kind: "fixed", month: 12, day: 25, before: 24, after: 2, holiday: true,
    greeting: "Merry Christmas", sub: "Wishing you joy, peace and a happy new year." },
];
const BY_ID = Object.fromEntries(FESTIVALS.map((f) => [f.id, f]));
const LOOKS = FESTIVALS.map((f) => f.id);

/* ---------------- dates (all as YYYY-MM-DD strings in Nairobi time) ---------------- */
const pad = (n) => String(n).padStart(2, "0");
const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const toMs = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
const fromMs = (ms) => { const d = new Date(ms); return ymd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()); };
const addDays = (s, n) => fromMs(toMs(s) + n * DAY);
const isDay = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && fromMs(toMs(s)) === s;
const nairobiDay = (nowMs = Date.now()) => fromMs(nowMs + NAIROBI_OFFSET);

/* Easter Sunday (anonymous Gregorian algorithm). */
function easterSunday(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return ymd(y, month, day);
}

/* ---------------- settings ---------------- */
const clampInt = (v, lo, hi, dflt) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; };
const text = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

function mergeSettings(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const out = {
    mode: ["auto", "off", "manual"].includes(r.mode) ? r.mode : "auto",
    manualId: BY_ID[r.manualId] || r.manualId === "custom" ? r.manualId : "christmas",
    overlay: r.overlay !== false,
    banner: r.banner !== false,
    intensity: ["light", "normal"].includes(r.intensity) ? r.intensity : "light",
    festivals: {},
    custom: null,
  };
  const fs = r.festivals && typeof r.festivals === "object" ? r.festivals : {};
  for (const f of FESTIVALS) {
    const o = fs[f.id] && typeof fs[f.id] === "object" ? fs[f.id] : {};
    const dates = {};
    if (f.kind === "table" && o.dates && typeof o.dates === "object") {
      for (const [y, d] of Object.entries(o.dates)) if (/^\d{4}$/.test(y) && isDay(d) && d.startsWith(y)) dates[y] = d;
    }
    out.festivals[f.id] = {
      on: o.on !== false,
      greeting: text(o.greeting, 60) || f.greeting,
      sub: text(o.sub, 120) || f.sub,
      before: clampInt(o.before, 0, 31, f.before),
      after: clampInt(o.after, 0, 14, f.after),
      dates,
    };
  }
  const c = r.custom && typeof r.custom === "object" ? r.custom : null;
  if (c && text(c.greeting, 60) && isDay(c.start) && isDay(c.end) && c.end >= c.start) {
    out.custom = {
      on: c.on !== false,
      name: text(c.name, 60) || "Custom celebration",
      greeting: text(c.greeting, 60),
      sub: text(c.sub, 120),
      look: LOOKS.includes(c.look) ? c.look : "christmas",
      start: c.start,
      end: c.end,
    };
  }
  return out;
}

/* The day itself for one festival in one year (null when unknown). */
function dayOf(f, year, s) {
  if (f.kind === "fixed") return ymd(year, f.month, f.day);
  if (f.kind === "easter") return easterSunday(year);
  const own = s && s.festivals[f.id] && s.festivals[f.id].dates[String(year)];
  return own || TABLES[f.table][year] || null;
}

function windowOf(f, year, s) {
  const day = dayOf(f, year, s);
  if (!day) return null;
  const o = s.festivals[f.id];
  return { day, from: addDays(day, -o.before), to: addDays(day, o.after) };
}

const fill = (str, year) => String(str || "").replace(/\{year\}/g, String(year));

function describe(f, year, w, s, source) {
  const o = s.festivals[f.id];
  return { id: f.id, look: f.id, name: f.name, greeting: fill(o.greeting, year), sub: fill(o.sub, year), day: w ? w.day : null, from: w ? w.from : null, to: w ? w.to : null, year, source };
}

/* Which theme is on at nowMs (null when none). Overlapping windows: the shortest wins, so Jamhuri Day
   (2 days) shows inside the Christmas season. */
function resolve(raw, nowMs = Date.now()) {
  const s = raw && raw.festivals ? raw : mergeSettings(raw);
  if (s.mode === "off") return null;
  const today = nairobiDay(nowMs);
  const year = +today.slice(0, 4);
  const extra = { overlay: s.overlay, banner: s.banner, intensity: s.intensity };
  if (s.mode === "manual") {
    if (s.manualId === "custom" && s.custom) return { ...customOut(s.custom), source: "manual", ...extra };
    const f = BY_ID[s.manualId] || BY_ID.christmas;
    const w = windowOf(f, year, s) || null;
    return { ...describe(f, year, w, s, "manual"), ...extra };
  }
  const hits = [];
  for (const f of FESTIVALS) {
    if (!s.festivals[f.id].on) continue;
    for (const y of [year - 1, year, year + 1]) {
      const w = windowOf(f, y, s);
      if (w && w.from <= today && today <= w.to) hits.push({ len: toMs(w.to) - toMs(w.from), out: describe(f, y, w, s, "auto") });
    }
  }
  if (s.custom && s.custom.on && s.custom.start <= today && today <= s.custom.end) {
    hits.push({ len: toMs(s.custom.end) - toMs(s.custom.start) - 1, out: { ...customOut(s.custom), source: "auto" } });
  }
  if (!hits.length) return null;
  hits.sort((a, b) => a.len - b.len);
  return { ...hits[0].out, ...extra };
}

function customOut(c) {
  return { id: "custom", look: c.look, name: c.name, greeting: c.greeting, sub: c.sub, day: c.start, from: c.start, to: c.end, year: +c.start.slice(0, 4) };
}

/* Every festival of one year with its dates, for the Finance calendar. */
function calendar(raw, year) {
  const s = raw && raw.festivals ? raw : mergeSettings(raw);
  return FESTIVALS.map((f) => {
    const w = windowOf(f, year, s);
    const o = s.festivals[f.id];
    return {
      id: f.id, name: f.name, holiday: f.holiday, kind: f.kind, on: o.on,
      greeting: fill(o.greeting, year), sub: fill(o.sub, year), rawGreeting: o.greeting, rawSub: o.sub,
      before: o.before, after: o.after,
      day: w ? w.day : null, from: w ? w.from : null, to: w ? w.to : null,
      moon: f.kind === "table", confirmed: f.kind !== "table" || !!o.dates[String(year)],
    };
  }).sort((a, b) => String(a.day || "9").localeCompare(String(b.day || "9")));
}

/* The next theme to come (for "Coming up" in Finance). */
function upcoming(raw, nowMs = Date.now()) {
  const s = raw && raw.festivals ? raw : mergeSettings(raw);
  const today = nairobiDay(nowMs);
  const year = +today.slice(0, 4);
  const all = [];
  for (const y of [year, year + 1]) for (const c of calendar(s, y)) if (c.on && c.from && c.from > today) all.push({ ...c, year: y });
  all.sort((a, b) => a.from.localeCompare(b.from));
  return all.slice(0, 3);
}

module.exports = { FESTIVALS, BY_ID, LOOKS, TABLES, mergeSettings, resolve, calendar, upcoming, easterSunday, nairobiDay, addDays, isDay };
