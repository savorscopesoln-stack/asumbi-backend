/* =========================================================================
   ID CARDS (update 95) — student and staff identity cards.
   The cards themselves are drawn in the browser (pages/idcards/*: over 100 designs, PVC card printer PDF and
   A4 sheets). This service supplies the details and keeps the register:
     - people     students (admission no., class, gender, day/boarding, photo) and staff (teachers: staff no.,
                  subject, photo; office accounts) — or details typed in by hand ("manual")
     - settings   the default designs, expiry dates, back text, the signatory and signature image; update 98:
                  the security features (guilloche, microtext, hologram seal, ghost photo, watermark, stamp) and
                  an optional background picture (served by GET /background, never inside the settings reply)
     - issue      every printed card gets a verification code (the document registry, type "id-card"): the QR on
                  the back opens /verify/doc/:school/:code and shows "valid" with the masked name, class or
                  role and expiry. Printing the same card again reuses its code; a changed card (new expiry,
                  class or number) replaces the old one, whose code then answers "revoked".
     - cancel     a lost or stolen card is cancelled: its QR then answers "revoked".
   Never shown publicly: admission number, phone, ID number (the registry rule).
========================================================================= */
const sql = require("mssql");

const clean = (v, max) => String(v === undefined || v === null ? "" : v).replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const isDay = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`))
  && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const dayStr = (d) => (d ? (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10)) : null);
const iso = (d) => (d ? new Date(d).toISOString() : null);
const TEMPLATE_RE = /^[a-z0-9-]{2,40}$/;
const SIGNATURE_MAX = 250 * 1024; // a data URL; a signature scan is a few KB
/* update 98: a background picture for the cards (a data URL, scaled down in the browser to about 1400 px). Kept
   in the settings JSON but never sent with the settings: GET /id-cards/background serves it, the settings only
   say hasBackground + backgroundVersion (so a change shows at once and the summary stays small). */
const BACKGROUND_MAX = 900 * 1024;
const IMAGE_DATA_RE = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/;
/* update 98: the security features printed on every card (each can be switched off in the settings). */
const SECURITY_KEYS = ["secGuilloche", "secMicrotext", "secHologram", "secGhost", "secWatermark", "secStamp"];
const STATUSES = ["active", "replaced", "revoked"];

/* ---------------------------------------------------------------- settings */
const DEFAULT_SETTINGS = Object.freeze({
  studentTemplate: "classic-navy-waves",
  staffTemplate: "executive-charcoal-lines",
  studentExpiry: "",          // "" = no expiry printed
  staffExpiry: "",
  studentTitle: "STUDENT IDENTITY CARD",
  staffTitle: "STAFF IDENTITY CARD",
  returnText: "Please return this card to the school office, or hand it in at the nearest police station.",
  signatoryName: "",
  signatoryTitle: "Principal",
  signature: "",              // data:image/png;base64,... (drawn on the back)
  showGender: true,
  showResidence: true,
  printFormat: "pvc",         // pvc = one CR80 card per page; a4 = sheets of 10 (landscape) / 9 (portrait)
  mirrorBacks: true,          // A4: the back sheet is mirrored so it lines up when printed on both sides
  // update 98: security features (on unless switched off)
  secGuilloche: true,         // fine guilloche line-work (rosettes and waves) under the details
  secMicrotext: true,         // tiny repeated school-name text around the photo and on the back
  secHologram: true,          // a rainbow "hologram" seal over the corner of the photo
  secGhost: true,             // a small faded second copy of the photo on the back
  secWatermark: true,         // the school logo, very faint, behind the details
  secStamp: true,             // the school stamp (School settings) over the signature on the back
  // update 98: optional background picture
  backgroundImage: "",        // data:image/jpeg;base64,... ("" = none)
  backgroundStrength: 30,     // 10..60: how much of the picture shows through (the rest is a wash so text stays clear)
  backgroundSides: "front",   // front | both
  backgroundFor: "all",       // all | student | staff
});

/* Pure: settings from the stored JSON, with defaults for anything missing or wrong. */
function shapeSettings(raw) {
  let o = {};
  if (raw && typeof raw === "object") o = raw;
  else if (typeof raw === "string") { try { o = JSON.parse(raw) || {}; } catch { o = {}; } }
  const v = validateSettings(o, { ...DEFAULT_SETTINGS }, { lenient: true });
  return v.value;
}

/* Pure: missing keys keep `current`; with lenient a wrong value is dropped instead of refused. */
function validateSettings(body, current = { ...DEFAULT_SETTINGS }, { lenient = false } = {}) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const out = { ...current };
  const errors = [];
  const bad = (msg) => { if (!lenient) errors.push(msg); };
  for (const k of ["studentTemplate", "staffTemplate"]) {
    if (b[k] === undefined) continue;
    if (TEMPLATE_RE.test(String(b[k]))) out[k] = String(b[k]); else bad("Pick a design from the list.");
  }
  for (const k of ["studentExpiry", "staffExpiry"]) {
    if (b[k] === undefined) continue;
    if (b[k] === "" || b[k] === null) out[k] = "";
    else if (isDay(String(b[k]))) out[k] = String(b[k]); else bad("The expiry must be a date (or empty for none).");
  }
  const texts = { studentTitle: 40, staffTitle: 40, returnText: 200, signatoryName: 80, signatoryTitle: 60 };
  for (const [k, max] of Object.entries(texts)) if (b[k] !== undefined) out[k] = clean(b[k], max);
  if (!out.studentTitle) out.studentTitle = DEFAULT_SETTINGS.studentTitle;
  if (!out.staffTitle) out.staffTitle = DEFAULT_SETTINGS.staffTitle;
  if (b.signature !== undefined) {
    const s = String(b.signature || "");
    if (!s) out.signature = "";
    else if (IMAGE_DATA_RE.test(s) && s.length <= SIGNATURE_MAX) out.signature = s;
    else bad("The signature must be a PNG or JPG picture under 180 KB.");
  }
  if (b.backgroundImage !== undefined) {
    const s = String(b.backgroundImage || "");
    if (!s) out.backgroundImage = "";
    else if (IMAGE_DATA_RE.test(s) && s.length <= BACKGROUND_MAX) out.backgroundImage = s;
    else bad("The background must be a JPG or PNG picture under 650 KB.");
  }
  if (b.backgroundStrength !== undefined) {
    const n = Number(b.backgroundStrength);
    if (Number.isFinite(n) && n >= 10 && n <= 60) out.backgroundStrength = Math.round(n); else bad("The background strength is 10 to 60.");
  }
  if (b.backgroundSides !== undefined) {
    if (["front", "both"].includes(b.backgroundSides)) out.backgroundSides = b.backgroundSides; else bad("The background goes on the front or both sides.");
  }
  if (b.backgroundFor !== undefined) {
    if (["all", "student", "staff"].includes(b.backgroundFor)) out.backgroundFor = b.backgroundFor; else bad("The background is for all, student or staff cards.");
  }
  for (const k of ["showGender", "showResidence", "mirrorBacks", ...SECURITY_KEYS]) {
    if (b[k] === undefined) continue;
    if (typeof b[k] === "boolean") out[k] = b[k]; else bad(`${k} must be true or false.`);
  }
  if (b.printFormat !== undefined) {
    if (["pvc", "a4"].includes(b.printFormat)) out.printFormat = b.printFormat; else bad("The print format is pvc or a4.");
  }
  return errors.length ? { ok: false, errors, value: out } : { ok: true, value: out };
}

/* Pure (update 98): the settings as sent to the browser: the background picture itself is left out (it has its own
   route); hasBackground + backgroundVersion (changes with the picture) take its place. */
function publicSettings(s) {
  const { backgroundImage, ...rest } = s || {};
  const has = !!backgroundImage;
  return { ...rest, hasBackground: has, backgroundVersion: has ? require("crypto").createHash("sha1").update(backgroundImage).digest("hex").slice(0, 12) : "" };
}

/* full: true keeps the background data URL (only for saving and for GET /background). */
async function getSettings(pool, { full = false } = {}) {
  let out;
  try {
    const r = await pool.request().query(`SELECT TOP 1 settings_json, updated_at, updated_by_name FROM idcard_settings WHERE id = 1`);
    const row = (r.recordset || [])[0];
    out = { ...shapeSettings(row && row.settings_json), updatedAt: iso(row && row.updated_at), updatedBy: (row && row.updated_by_name) || null };
  } catch {
    out = { ...shapeSettings(null), updatedAt: null, updatedBy: null };
  }
  return full ? out : publicSettings(out);
}

/* The background picture as { mime, buf }, or null. */
async function backgroundImage(pool) {
  const s = await getSettings(pool, { full: true });
  const m = /^data:(image\/(?:png|jpeg));base64,(.+)$/.exec(s.backgroundImage || "");
  if (!m) return null;
  const buf = Buffer.from(m[2], "base64");
  return buf.length ? { mime: m[1], buf } : null;
}

async function saveSettings(pool, body, actorName) {
  const { updatedAt, updatedBy, ...current } = await getSettings(pool, { full: true }); // eslint-disable-line no-unused-vars
  const v = validateSettings(body, current);
  if (!v.ok) return { status: 400, body: { message: v.errors.join(" "), errors: v.errors } };
  await pool.request()
    .input("j", sql.NVarChar(sql.MAX), JSON.stringify(v.value))
    .input("by", sql.NVarChar(200), clean(actorName, 200) || null)
    .query(`
      UPDATE idcard_settings SET settings_json = @j, updated_at = GETDATE(), updated_by_name = @by WHERE id = 1;
      IF @@ROWCOUNT = 0 INSERT INTO idcard_settings (id, settings_json, updated_at, updated_by_name) VALUES (1, @j, GETDATE(), @by);`);
  return { status: 200, body: { message: "ID card settings saved", settings: await getSettings(pool) } };
}

/* ---------------------------------------------------------------- school */
async function school(pool) {
  try {
    const r = await pool.request().query(`SELECT TOP 1 * FROM SchoolSettings WHERE id = 1`);
    const s = (r.recordset || [])[0] || {};
    return {
      name: s.schoolName || "", motto: s.motto || "", address: s.address || "", phone: s.phone || "", email: s.email || "",
      website: s.website || "", hasLogo: !!s.logoUrl, logoUrl: s.logoUrl || null,
      hasStamp: !!s.stampUrl, stampUrl: s.stampUrl || null, // update 98: the school stamp goes over the signature
    };
  } catch {
    return { name: "", motto: "", address: "", phone: "", email: "", website: "", hasLogo: false, logoUrl: null, hasStamp: false, stampUrl: null };
  }
}

/* ---------------------------------------------------------------- people */
const CURRENT_OUT = /^(graduated|alumni|left|transferred|expelled|withdrawn|inactive|deceased|discontinued)$/i;
const isCurrent = (status) => !status || !CURRENT_OUT.test(String(status).trim());
const STAFF_OUT = /left|inactive|disabled|retired|resigned|suspended/i;
const OFFICE_ROLE_LABEL = { admin: "Administration", module_admin: "Administration", sub_admin: "Office", sub_admin_2: "Office" };

const residenceLabel = (r) => {
  const t = String(r || "").toLowerCase();
  if (!t) return "";
  if (/board/.test(t)) return "Boarder";
  if (/day/.test(t)) return "Day scholar";
  return clean(r, 30);
};
const genderLabel = (g) => {
  const t = String(g || "").trim().toLowerCase();
  if (t === "m" || t === "male") return "Male";
  if (t === "f" || t === "female") return "Female";
  return clean(g, 12);
};

/* Pure: a Students row as a card holder. */
function studentHolder(s) {
  return {
    key: `student:${s.id}`, type: "student", id: s.id, source: "student",
    name: clean(s.name, 200), number: clean(s.admissionNo, 60), classRole: clean(s.studentClass, 120),
    gender: genderLabel(s.gender), residence: residenceLabel(s.residence), extra: s.assessmentNumber ? clean(s.assessmentNumber, 40) : "",
    hasPhoto: !!s.photoUrl, photo: s.photoUrl ? `/id-cards/photo/student/${s.id}` : null,
  };
}
/* Pure: a Teachers row as a card holder. */
function teacherHolder(t) {
  const subject = clean(t.subject, 80);
  return {
    key: `teacher:${t.id}`, type: "staff", id: t.id, source: "teacher",
    name: clean(t.name, 200), number: clean(t.staffId || t.tscNo || "", 60), classRole: clean(t.title || t.designation || "Teacher", 120),
    gender: genderLabel(t.gender), residence: "", extra: subject && subject.toLowerCase() !== "general" ? subject : "",
    hasPhoto: !!t.photoUrl, photo: t.photoUrl ? `/id-cards/photo/teacher/${t.id}` : null,
  };
}
/* Pure: an office account (Users) as a card holder. */
function userHolder(u) {
  return {
    key: `user:${u.id}`, type: "staff", id: u.id, source: "user",
    name: clean(u.name || u.username, 200), number: "", classRole: OFFICE_ROLE_LABEL[String(u.role || "").toLowerCase()] || "Staff",
    gender: "", residence: "", extra: "", hasPhoto: !!u.photoUrl, photo: u.photoUrl ? `/id-cards/photo/user/${u.id}` : null,
  };
}

/* The active card of each holder in `keys`. */
async function activeCardsFor(pool, keys) {
  if (!keys.length) return new Map();
  const out = new Map();
  for (let i = 0; i < keys.length; i += 200) {
    const part = keys.slice(i, i + 200);
    const req = pool.request();
    const list = part.map((k, j) => { req.input(`k${j}`, sql.NVarChar(120), k); return `@k${j}`; }).join(", ");
    const r = await req.query(`SELECT id, holder_key, serial, expires_on, issued_at, template_id FROM idcard_cards WHERE status = 'active' AND holder_key IN (${list})`);
    for (const c of r.recordset || []) out.set(c.holder_key, { id: c.id, serial: c.serial, expiresOn: dayStr(c.expires_on), issuedAt: iso(c.issued_at), templateId: c.template_id || null });
  }
  return out;
}

/* type: student | staff. Students by class or name / admission no.; staff by name / staff no. */
async function listPeople(pool, { type = "student", search = "", className = "", limit = 400 } = {}) {
  const q = clean(search, 60);
  const max = Math.min(Math.max(Number(limit) || 400, 1), 1000);
  let people = [];
  if (type === "staff") {
    const tr = pool.request();
    let where = "1 = 1";
    if (q) { tr.input("q", sql.NVarChar(80), `%${q}%`); where = "(t.name LIKE @q OR t.staffId LIKE @q)"; }
    const teachers = ((await tr.query(`SELECT TOP 1000 t.* FROM Teachers t WHERE ${where} ORDER BY t.name`)).recordset || [])
      .filter((t) => !(t.status && STAFF_OUT.test(String(t.status))) && !(t.isActive === false || t.isActive === 0)).map(teacherHolder);
    let users = [];
    try {
      const ur = pool.request();
      let uw = "u.role IN ('admin','module_admin','sub_admin','sub_admin_2')";
      if (q) { ur.input("q", sql.NVarChar(80), `%${q}%`); uw += " AND (u.name LIKE @q OR u.username LIKE @q)"; }
      // update 97: office accounts' own photo (My photo, /api/me/photo) is used on their card too
      const pick = async (cols) => ((await ur.query(`SELECT TOP 300 ${cols} FROM Users u WHERE ${uw} ORDER BY u.name`)).recordset || []);
      let rows;
      try { rows = await pick("u.id, u.name, u.username, u.role, u.photoUrl"); } catch { rows = await pick("u.id, u.name, u.username, u.role"); } // older Users table
      users = rows.map(userHolder);
    } catch { users = []; }
    people = [...teachers, ...users];
  } else {
    const req = pool.request();
    const where = ["1 = 1"];
    if (q) { req.input("q", sql.NVarChar(80), `%${q}%`); where.push("(s.name LIKE @q OR s.admissionNo LIKE @q)"); }
    if (className) { req.input("cls", sql.NVarChar(100), clean(className, 100).toUpperCase()); where.push("UPPER(LTRIM(RTRIM(s.studentClass))) = @cls"); }
    const r = await req.query(`SELECT TOP 2000 s.* FROM Students s WHERE ${where.join(" AND ")} ORDER BY s.studentClass, s.name`);
    people = (r.recordset || []).filter((s) => isCurrent(s.status)).map(studentHolder);
  }
  people = people.slice(0, max);
  const cards = await activeCardsFor(pool, people.map((p) => p.key));
  return { people: people.map((p) => ({ ...p, card: cards.get(p.key) || null })), total: people.length };
}

async function classes(pool) {
  try {
    const r = await pool.request().query(`SELECT studentClass AS c, COUNT(*) AS n, MAX(status) AS st FROM Students WHERE studentClass IS NOT NULL AND LTRIM(RTRIM(studentClass)) <> '' GROUP BY studentClass ORDER BY studentClass`);
    return (r.recordset || []).map((x) => ({ name: String(x.c).trim(), count: x.n }));
  } catch { return []; }
}

/* One holder from a key ("student:12", "teacher:5", "user:3"). null when missing. */
async function holderByKey(pool, key) {
  const m = /^(student|teacher|user):(\d{1,9})$/.exec(String(key || ""));
  if (!m) return null;
  const id = Number(m[2]);
  const table = { student: "Students", teacher: "Teachers", user: "Users" }[m[1]];
  const one = (cols) => pool.request().input("id", sql.Int, id).query(`SELECT TOP 1 ${cols} FROM ${table} WHERE id = @id`);
  let r;
  if (m[1] === "user") {
    try { r = await one("id, name, username, role, photoUrl"); } catch { r = await one("id, name, username, role"); } // older Users table
  } else r = await one("*");
  const row = (r.recordset || [])[0];
  if (!row) return null;
  return m[1] === "student" ? studentHolder(row) : m[1] === "teacher" ? teacherHolder(row) : userHolder(row);
}

/* Pure: a card typed in by hand (visitors' badges, casual staff, a student not yet in the system...). */
function manualHolder(body) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const type = b.type === "staff" ? "staff" : "student";
  const h = {
    type, source: "manual", id: null,
    name: clean(b.name, 200), number: clean(b.number, 60), classRole: clean(b.classRole, 120),
    gender: genderLabel(b.gender), residence: clean(b.residence, 30), extra: clean(b.extra, 80), hasPhoto: false, photo: null,
  };
  if (h.name.length < 3) return { ok: false, message: "Type the full name for the card." };
  if (!h.classRole) return { ok: false, message: type === "staff" ? "Type the role (e.g. Driver, Matron)." : "Type the class." };
  const slug = `${type}:${(h.number || h.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`.slice(0, 100);
  return { ok: true, value: { ...h, key: `manual:${slug}` } };
}

/* Pure: what the public check shows for this card (masked name is added by the registry). Never the number. */
function verifyLines(h, { schoolName, expiresOn, serial }) {
  return [
    ["School", schoolName || null],
    [h.type === "staff" ? "Role" : "Class", h.classRole || null],
    ["Valid until", expiresOn || "No expiry"],
    ["Card", `No. ${serial}`],
  ];
}

/* Pure: is the active card still the same card (so a reprint keeps its code)? */
function sameCard(card, h, expiresOn) {
  return !!card && (card.expiresOn || null) === (expiresOn || null) && clean(card.number, 60) === clean(h.number, 60)
    && clean(card.classRole, 120) === clean(h.classRole, 120) && clean(card.name, 200) === clean(h.name, 200);
}

const shapeCard = (c) => {
  let extra = {};
  try { extra = c.extra_json ? JSON.parse(c.extra_json) : {}; } catch { extra = {}; }
  return {
    id: c.id, key: c.holder_key, type: c.holder_type, name: c.holder_name, number: c.number || "", classRole: c.class_role || "",
    templateId: c.template_id || null, serial: c.serial, expiresOn: dayStr(c.expires_on), code: c.doc_code ? String(c.doc_code).trim() : null,
    docNo: c.doc_no || null, verifyUrl: c.verify_url || null, status: c.status, issuedAt: iso(c.issued_at), issuedBy: c.issued_by_name || null,
    revokedAt: iso(c.revoked_at), revokeReason: c.revoke_reason || null, revokedBy: c.revoked_by_name || null,
    gender: extra.gender || "", residence: extra.residence || "", extra: extra.extra || "", source: extra.source || null,
    holderId: extra.holderId || null, photo: extra.photo || null,
  };
};

/* Issue (or reprint) the cards. holders: [{ key } | { manual: {...} }]. deps.register(spec) -> { docNo, code, url } | null
   (the registry, from the route), deps.revokeCode(code, reason). Returns the card data the browser draws. */
async function issueCards(pool, body, { actorName, register, revokeCode, now = new Date() } = {}) {
  const b = body && typeof body === "object" ? body : {};
  const list = Array.isArray(b.holders) ? b.holders.slice(0, 500) : [];
  if (!list.length) return { status: 400, body: { message: "Pick the people to print cards for." } };
  const settings = await getSettings(pool);
  const sch = await school(pool);
  const cards = [];
  const errors = [];
  for (const item of list) {
    let h = null;
    if (item && item.manual) {
      const v = manualHolder(item.manual);
      if (!v.ok) { errors.push({ name: clean(item.manual && item.manual.name, 80) || "(no name)", message: v.message }); continue; }
      h = v.value;
    } else {
      h = await holderByKey(pool, item && item.key);
      if (!h) { errors.push({ name: String((item && item.key) || ""), message: "Not found." }); continue; }
      // the office may correct what is printed (e.g. a short name) without changing the record
      const o = item.override && typeof item.override === "object" ? item.override : {};
      if (o.name && clean(o.name, 200).length >= 3) h.name = clean(o.name, 200);
      if (o.classRole) h.classRole = clean(o.classRole, 120);
      if (o.number !== undefined) h.number = clean(o.number, 60);
    }
    const wantExpiry = b.expiresOn !== undefined ? (isDay(String(b.expiresOn || "")) ? String(b.expiresOn) : null)
      : ((h.type === "staff" ? settings.staffExpiry : settings.studentExpiry) || null);
    const templateId = TEMPLATE_RE.test(String(b.templateId || "")) ? String(b.templateId)
      : (h.type === "staff" ? settings.staffTemplate : settings.studentTemplate);

    const prevR = await pool.request().input("k", sql.NVarChar(120), h.key)
      .query(`SELECT TOP 1 * FROM idcard_cards WHERE holder_key = @k AND status = 'active' ORDER BY id DESC`);
    const prev = (prevR.recordset || [])[0] ? shapeCard(prevR.recordset[0]) : null;
    const extra = { gender: h.gender, residence: h.residence, extra: h.extra, source: h.source, holderId: h.id, photo: h.photo };
    if (prev && sameCard(prev, h, wantExpiry)) {
      // a reprint: same card, same code (only the design may change)
      if (prev.templateId !== templateId) {
        await pool.request().input("id", sql.Int, prev.id).input("t", sql.NVarChar(40), templateId).query(`UPDATE idcard_cards SET template_id = @t WHERE id = @id`);
      }
      cards.push({ ...prev, ...extra, templateId, reprint: true });
      continue;
    }
    const maxR = await pool.request().input("k", sql.NVarChar(120), h.key).query(`SELECT MAX(serial) AS n FROM idcard_cards WHERE holder_key = @k`);
    const serial = (Number(((maxR.recordset || [])[0] || {}).n) || 0) + 1;
    if (prev) {
      await pool.request().input("id", sql.Int, prev.id).input("by", sql.NVarChar(200), clean(actorName, 200) || null)
        .query(`UPDATE idcard_cards SET status = 'replaced', revoked_at = GETDATE(), revoke_reason = N'Replaced by a new card', revoked_by_name = @by WHERE id = @id`);
      if (prev.code && revokeCode) { try { await revokeCode(prev.code, "Replaced by a new card"); } catch { /* the new card still prints */ } }
    }
    let reg = null;
    if (register) {
      reg = await register({
        type: "id-card", ref: `id-card:${h.key}:${serial}`, holderName: h.name,
        title: h.type === "staff" ? "Staff identity card" : "Student identity card",
        lines: verifyLines(h, { schoolName: sch.name, expiresOn: wantExpiry, serial }),
        content: { key: h.key, name: h.name, number: h.number, classRole: h.classRole, expiresOn: wantExpiry, serial },
      });
    }
    const ins = await pool.request()
      .input("k", sql.NVarChar(120), h.key).input("t", sql.NVarChar(10), h.type).input("n", sql.NVarChar(200), h.name)
      .input("num", sql.NVarChar(60), h.number || null).input("cr", sql.NVarChar(120), h.classRole || null)
      .input("tpl", sql.NVarChar(40), templateId).input("s", sql.Int, serial)
      .input("exp", sql.Date, wantExpiry ? new Date(`${wantExpiry}T00:00:00Z`) : null)
      .input("code", sql.NVarChar(20), reg ? reg.code : null).input("dno", sql.NVarChar(40), reg ? reg.docNo : null)
      .input("url", sql.NVarChar(400), reg ? String(reg.url || "").slice(0, 400) : null)
      .input("x", sql.NVarChar(sql.MAX), JSON.stringify(extra)).input("at", sql.DateTime, now)
      .input("by", sql.NVarChar(200), clean(actorName, 200) || null)
      .query(`INSERT INTO idcard_cards (holder_key, holder_type, holder_name, number, class_role, template_id, serial, expires_on, doc_code, doc_no, verify_url, status, extra_json, issued_at, issued_by_name)
              OUTPUT INSERTED.id VALUES (@k, @t, @n, @num, @cr, @tpl, @s, @exp, @code, @dno, @url, 'active', @x, @at, @by)`);
    const id = ((ins.recordset || [])[0] || {}).id || null;
    cards.push({
      id, key: h.key, type: h.type, name: h.name, number: h.number, classRole: h.classRole, templateId, serial, expiresOn: wantExpiry,
      code: reg ? reg.code : null, docNo: reg ? reg.docNo : null, verifyUrl: reg ? reg.url : null, status: "active",
      issuedAt: now.toISOString(), issuedBy: clean(actorName, 200) || null, ...extra, reprint: false, replaced: !!prev,
    });
  }
  const made = cards.filter((c) => !c.reprint).length;
  const message = !cards.length ? "No cards could be made." :
    `${cards.length} card${cards.length === 1 ? "" : "s"} ready${made < cards.length ? ` (${cards.length - made} reprinted with the same code)` : ""}.`;
  return { status: cards.length ? 200 : 400, body: { message, cards, errors, settings, school: sch } };
}

async function listCards(pool, { status = "active", search = "", type = "", limit = 300 } = {}) {
  const req = pool.request();
  const where = ["1 = 1"];
  if (STATUSES.includes(status)) { req.input("st", sql.NVarChar(10), status); where.push("status = @st"); }
  if (type === "student" || type === "staff") { req.input("ty", sql.NVarChar(10), type); where.push("holder_type = @ty"); }
  const q = clean(search, 60);
  if (q) { req.input("q", sql.NVarChar(80), `%${q}%`); where.push("(holder_name LIKE @q OR number LIKE @q OR class_role LIKE @q OR doc_code LIKE @q)"); }
  const n = Math.min(Math.max(Number(limit) || 300, 1), 1000);
  const r = await req.query(`SELECT TOP ${n} * FROM idcard_cards WHERE ${where.join(" AND ")} ORDER BY issued_at DESC, id DESC`);
  return { cards: (r.recordset || []).map(shapeCard) };
}

async function getCard(pool, id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n < 1) return null;
  const r = await pool.request().input("id", sql.Int, n).query(`SELECT TOP 1 * FROM idcard_cards WHERE id = @id`);
  return (r.recordset || [])[0] ? shapeCard(r.recordset[0]) : null;
}

/* Cancel a lost / stolen card: its QR answers "revoked". */
async function revokeCard(pool, id, body, { actorName, revokeCode } = {}) {
  const card = await getCard(pool, id);
  if (!card) return { status: 404, body: { message: "Card not found." } };
  if (card.status !== "active") return { status: 409, body: { message: "This card is already cancelled or replaced." } };
  const reason = clean(body && body.reason, 300);
  if (reason.length < 3) return { status: 400, body: { message: "Say why the card is cancelled (e.g. lost, stolen, left the school)." } };
  await pool.request().input("id", sql.Int, card.id).input("why", sql.NVarChar(300), reason).input("by", sql.NVarChar(200), clean(actorName, 200) || null)
    .query(`UPDATE idcard_cards SET status = 'revoked', revoked_at = GETDATE(), revoke_reason = @why, revoked_by_name = @by WHERE id = @id AND status = 'active'`);
  if (card.code && revokeCode) { try { await revokeCode(card.code, reason); } catch { /* the register still says cancelled */ } }
  return { status: 200, body: { message: "Card cancelled. Its QR code now shows it is not valid.", card: await getCard(pool, card.id) } };
}

async function summary(pool) {
  let counts = { active: 0, revoked: 0, replaced: 0, students: 0, staff: 0 };
  try {
    const r = await pool.request().query(`
      SELECT SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) AS active, SUM(CASE WHEN status='revoked' THEN 1 ELSE 0 END) AS revoked,
             SUM(CASE WHEN status='replaced' THEN 1 ELSE 0 END) AS replaced,
             SUM(CASE WHEN status='active' AND holder_type='student' THEN 1 ELSE 0 END) AS students,
             SUM(CASE WHEN status='active' AND holder_type='staff' THEN 1 ELSE 0 END) AS staff
      FROM idcard_cards`);
    const x = (r.recordset || [])[0] || {};
    counts = { active: Number(x.active) || 0, revoked: Number(x.revoked) || 0, replaced: Number(x.replaced) || 0, students: Number(x.students) || 0, staff: Number(x.staff) || 0 };
  } catch { /* table not made yet */ }
  const [settings, sch, cls] = await Promise.all([getSettings(pool), school(pool), classes(pool)]);
  return { counts, settings, school: sch, classes: cls };
}

/* Pure-ish: a stored picture address -> the file on disk (null when it is not one of our uploads).
   update 97: also takes a full address ("https://host/uploads/...") or "/api/uploads/...". */
function diskPathOf(url) {
  if (!url) return null;
  let u = String(url).trim().split("?")[0].split("#")[0];
  if (/^data:/i.test(u)) return null;
  u = u.replace(/^https?:\/\/[^/]+/i, "").replace(/^\/?api(?=\/uploads\/)/i, "");
  if (!/^\/?uploads\//i.test(u)) return null;
  return require("../../utils/reportExport").urlToDiskPath(u);
}

/* Where a holder's photo file is on disk (sent to the card designer). kind: student | teacher | user */
const PHOTO_TABLE = { student: "Students", teacher: "Teachers", user: "Users" };
async function photoPath(pool, kind, id) {
  const n = Number(id);
  if (!PHOTO_TABLE[kind] || !Number.isInteger(n) || n < 1) return null;
  let r;
  try { r = await pool.request().input("id", sql.Int, n).query(`SELECT TOP 1 photoUrl FROM ${PHOTO_TABLE[kind]} WHERE id = @id`); } catch { return null; }
  const url = ((r.recordset || [])[0] || {}).photoUrl;
  return diskPathOf(url);
}

module.exports = {
  DEFAULT_SETTINGS, STATUSES, TEMPLATE_RE, SECURITY_KEYS, BACKGROUND_MAX, shapeSettings, validateSettings, publicSettings, getSettings,
  saveSettings, backgroundImage, school,
  studentHolder, teacherHolder, userHolder, manualHolder, verifyLines, sameCard, shapeCard, isCurrent,
  listPeople, classes, holderByKey, activeCardsFor, issueCards, listCards, getCard, revokeCard, summary, photoPath, diskPathOf,
};
