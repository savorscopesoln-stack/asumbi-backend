/* =========================================================================
   ADMISSIONS (round 7) — full student admission: personal details, IDs, class, residence + hostel bed,
   parents/guardians, health, and the admission number (auto-generated, typed, or left for later).

   Tables (all additive, created by ensureAdmissionsSchema on boot):
     student_admission_details  one row per student (student_id PK) — everything the Students table has no column for
     admission_settings         single row: default number mode + the auto-number pattern
     admission_counters         one running counter per number "scope" (prefix + year), so two admissions at the
                                same moment never get the same number
     hostels / hostel_rooms     hostels (boys / girls / mixed) and their rooms with a bed count
     hostel_allocations         who sleeps where; one ACTIVE row per student and per (room, bed)

   Students table (existing) gets: name, admissionNo, studentClass, gender, yearOfStudy, status, username,
   password, role, mustChangePassword, photoUrl, email, phone, assessmentNumber.
   Admission number left for later: Students.admissionNo is made NULL-able on boot when the database allows it;
   if it can't be (an index/constraint depends on it) a unique "PENDING-xxxxxxxx" placeholder is stored instead
   and admission_no_pending = 1, so the screens show "Not assigned" either way. The login username is then a
   generated login ID, switched to the admission number when it is assigned (if still unused).
========================================================================= */
const crypto = require("crypto");
const sql = require("mssql");

const ID_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const MODES = ["auto", "manual", "later"];
const HOSTEL_GENDERS = ["male", "female", "mixed"];

/* ------------------------------------------------------------------ schema */
const SCHEMA = [
  `IF OBJECT_ID(N'student_admission_details', N'U') IS NULL
   CREATE TABLE student_admission_details (
     student_id INT NOT NULL CONSTRAINT PK_student_admission_details PRIMARY KEY,
     admission_date DATE NULL,
     admission_no_pending BIT NOT NULL CONSTRAINT DF_sad_pending DEFAULT 0,
     temp_username NVARCHAR(60) NULL,
     date_of_birth DATE NULL,
     birth_cert_no NVARCHAR(40) NULL,
     national_id NVARCHAR(30) NULL,
     upi_no NVARCHAR(40) NULL,
     nationality NVARCHAR(60) NULL,
     religion NVARCHAR(60) NULL,
     previous_school NVARCHAR(200) NULL,
     entry_index_no NVARCHAR(40) NULL,
     entry_marks NVARCHAR(40) NULL,
     residence NVARCHAR(10) NULL,
     home_address NVARCHAR(300) NULL,
     county NVARCHAR(60) NULL,
     sub_county NVARCHAR(60) NULL,
     guardian1_name NVARCHAR(150) NULL,
     guardian1_relationship NVARCHAR(40) NULL,
     guardian1_phone NVARCHAR(30) NULL,
     guardian1_alt_phone NVARCHAR(30) NULL,
     guardian1_email NVARCHAR(150) NULL,
     guardian1_id_no NVARCHAR(30) NULL,
     guardian1_occupation NVARCHAR(100) NULL,
     guardian2_name NVARCHAR(150) NULL,
     guardian2_relationship NVARCHAR(40) NULL,
     guardian2_phone NVARCHAR(30) NULL,
     medical_conditions NVARCHAR(500) NULL,
     allergies NVARCHAR(300) NULL,
     special_needs NVARCHAR(300) NULL,
     blood_group NVARCHAR(5) NULL,
     notes NVARCHAR(1000) NULL,
     admitted_by NVARCHAR(100) NULL,
     created_at DATETIME2 NOT NULL CONSTRAINT DF_sad_created DEFAULT SYSUTCDATETIME(),
     updated_by NVARCHAR(100) NULL,
     updated_at DATETIME2 NULL
   )`,
  `IF OBJECT_ID(N'admission_settings', N'U') IS NULL
   CREATE TABLE admission_settings (
     id INT NOT NULL CONSTRAINT PK_admission_settings PRIMARY KEY CONSTRAINT CK_admission_settings_single CHECK (id = 1),
     default_mode NVARCHAR(10) NOT NULL CONSTRAINT DF_adm_settings_mode DEFAULT N'auto',
     prefix NVARCHAR(20) NULL,
     separator NVARCHAR(3) NULL,
     include_year BIT NOT NULL CONSTRAINT DF_adm_settings_year DEFAULT 1,
     digits INT NOT NULL CONSTRAINT DF_adm_settings_digits DEFAULT 4,
     start_number INT NOT NULL CONSTRAINT DF_adm_settings_start DEFAULT 1,
     updated_by NVARCHAR(100) NULL,
     updated_at DATETIME2 NULL
   )`,
  `IF NOT EXISTS (SELECT 1 FROM admission_settings WHERE id = 1)
   INSERT INTO admission_settings (id, default_mode, prefix, separator, include_year, digits, start_number) VALUES (1, N'auto', N'ADM', N'/', 1, 4, 1)`,
  `IF OBJECT_ID(N'admission_counters', N'U') IS NULL
   CREATE TABLE admission_counters (
     scope NVARCHAR(60) NOT NULL CONSTRAINT PK_admission_counters PRIMARY KEY,
     last_number INT NOT NULL
   )`,
  `IF OBJECT_ID(N'hostels', N'U') IS NULL
   CREATE TABLE hostels (
     id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_hostels PRIMARY KEY,
     name NVARCHAR(100) NOT NULL,
     gender NVARCHAR(10) NOT NULL CONSTRAINT DF_hostels_gender DEFAULT N'mixed',
     warden NVARCHAR(150) NULL,
     notes NVARCHAR(300) NULL,
     active BIT NOT NULL CONSTRAINT DF_hostels_active DEFAULT 1,
     created_at DATETIME2 NOT NULL CONSTRAINT DF_hostels_created DEFAULT SYSUTCDATETIME()
   )`,
  `IF OBJECT_ID(N'hostel_rooms', N'U') IS NULL
   CREATE TABLE hostel_rooms (
     id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_hostel_rooms PRIMARY KEY,
     hostel_id INT NOT NULL,
     name NVARCHAR(60) NOT NULL,
     beds INT NOT NULL,
     active BIT NOT NULL CONSTRAINT DF_hostel_rooms_active DEFAULT 1
   )`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'IX_hostel_rooms_hostel' AND object_id = OBJECT_ID(N'hostel_rooms'))
   CREATE INDEX IX_hostel_rooms_hostel ON hostel_rooms (hostel_id)`,
  `IF OBJECT_ID(N'hostel_allocations', N'U') IS NULL
   CREATE TABLE hostel_allocations (
     id INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_hostel_allocations PRIMARY KEY,
     student_id INT NOT NULL,
     hostel_id INT NOT NULL,
     room_id INT NOT NULL,
     bed_no INT NOT NULL,
     status NVARCHAR(10) NOT NULL CONSTRAINT DF_hostel_alloc_status DEFAULT N'active',
     allocated_by NVARCHAR(100) NULL,
     allocated_at DATETIME2 NOT NULL CONSTRAINT DF_hostel_alloc_at DEFAULT SYSUTCDATETIME(),
     vacated_by NVARCHAR(100) NULL,
     vacated_at DATETIME2 NULL,
     note NVARCHAR(300) NULL
   )`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'UX_hostel_alloc_bed' AND object_id = OBJECT_ID(N'hostel_allocations'))
   EXEC(N'CREATE UNIQUE INDEX UX_hostel_alloc_bed ON hostel_allocations (room_id, bed_no) WHERE status = N''active''')`,
  `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(QUOTENAME(OBJECT_NAME(object_id))) AND name = N'UX_hostel_alloc_student' AND object_id = OBJECT_ID(N'hostel_allocations'))
   EXEC(N'CREATE UNIQUE INDEX UX_hostel_alloc_student ON hostel_allocations (student_id) WHERE status = N''active''')`,
  // update 90: up to 3 guardians — an ID number for guardian 2 and a whole third guardian (safe pick-up checks IDs)
  ...[["guardian2_id_no", "NVARCHAR(30)"], ["guardian3_name", "NVARCHAR(150)"], ["guardian3_relationship", "NVARCHAR(40)"],
    ["guardian3_phone", "NVARCHAR(30)"], ["guardian3_id_no", "NVARCHAR(30)"],
    ["regular_medication", "NVARCHAR(300)"]].map(([c, t]) => `IF OBJECT_ID(N'student_admission_details', N'U') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'student_admission_details') AND name = N'${c}')
   ALTER TABLE student_admission_details ADD ${c} ${t} NULL`),
  // Admission number "left for later": make Students.admissionNo NULL-able when nothing depends on it.
  // Same type and length; any failure (index / constraint on the column) is ignored and the placeholder
  // fallback is used instead (see file header).
  `IF OBJECT_ID(N'Students', N'U') IS NOT NULL
   BEGIN
     DECLARE @t SYSNAME, @len INT, @def NVARCHAR(100);
     SELECT @t = TYPE_NAME(c.user_type_id), @len = c.max_length
       FROM sys.columns c WHERE c.object_id = OBJECT_ID(N'Students') AND c.name = N'admissionNo' AND c.is_nullable = 0;
     IF @t IS NOT NULL
     BEGIN
       SET @def = CASE WHEN @t IN (N'nvarchar', N'nchar') THEN @t + N'(' + CASE WHEN @len = -1 THEN N'MAX' ELSE CAST(@len / 2 AS NVARCHAR(10)) END + N')'
                       WHEN @t IN (N'varchar', N'char') THEN @t + N'(' + CASE WHEN @len = -1 THEN N'MAX' ELSE CAST(@len AS NVARCHAR(10)) END + N')'
                       ELSE NULL END;
       IF @def IS NOT NULL
       BEGIN TRY
         EXEC(N'ALTER TABLE Students ALTER COLUMN admissionNo ' + @def + N' NULL');
       END TRY
       BEGIN CATCH
         PRINT N'admissionNo stays NOT NULL: ' + ERROR_MESSAGE();
       END CATCH
     END
   END`,
];

async function ensureAdmissionsSchema(pool) {
  for (const stmt of SCHEMA) {
    try { await pool.request().batch(stmt); } catch (e) { console.error("⚠️ admissions schema:", e.message); }
  }
}

/* ------------------------------------------------------------------ pure helpers */
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const clean = (v, max = 200) => {
  if (v === null || v === undefined) return null;
  const s = String(v).replace(/[\u0000-\u001f]/g, " ").trim();
  return s ? s.slice(0, max) : null;
};
const isoDate = (v) => {
  const s = clean(v, 10);
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : s;
};

function settingsRow(r = {}) {
  const digits = Math.min(8, Math.max(0, Number.isInteger(r.digits) ? r.digits : parseInt(r.digits, 10) || 0));
  return {
    default_mode: MODES.includes(r.default_mode) ? r.default_mode : "auto",
    prefix: (r.prefix || "").toString().replace(/[^A-Za-z0-9-]/g, "").slice(0, 20),
    separator: ["/", "-", ".", ""].includes(r.separator) ? r.separator : "/",
    include_year: r.include_year === undefined ? true : !!r.include_year,
    digits,
    start_number: Math.max(1, parseInt(r.start_number, 10) || 1),
  };
}

/** The fixed part before the running number, e.g. "ADM/2026/" (or "" for plain numbers). */
function numberBase(s, year) {
  const parts = [s.prefix || null, s.include_year ? String(year) : null].filter(Boolean);
  return parts.length ? parts.join(s.separator) + s.separator : "";
}
function formatAdmissionNo(s, year, n) {
  return numberBase(s, year) + String(n).padStart(s.digits || 0, "0");
}

function newLoginId(year = new Date().getFullYear()) {
  const b = crypto.randomBytes(6);
  let out = "";
  for (let i = 0; i < 6; i++) out += ID_ALPHABET[b[i] % ID_ALPHABET.length];
  return `S${String(year).slice(-2)}${out}`;
}
const tempPassword = () => crypto.randomBytes(6).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, 8).padEnd(8, "x");

/** Validates the body of an admission (create or edit). Returns { student, details, numberMode, admissionNo, hostel }. */
function parseAdmission(body = {}, { requireAll = true } = {}) {
  const errs = [];
  const name = clean(body.name, 150);
  const gender = body.gender === "Male" || body.gender === "Female" ? body.gender : null;
  const studentClass = clean(body.studentClass, 100);
  const yearOfStudy = parseInt(body.yearOfStudy, 10);
  if (requireAll) {
    if (!name) errs.push("full name");
    if (!gender) errs.push("gender");
    if (!studentClass) errs.push("class");
    if (!Number.isInteger(yearOfStudy) || yearOfStudy < 1 || yearOfStudy > 12) errs.push("year of study (1 to 12)");
  }
  const residence = body.residence === "boarder" ? "boarder" : "day";
  const phone = clean(body.phone, 30);
  const email = clean(body.email, 150);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errs.push("a valid student email");
  const g1phone = clean(body.guardian1_phone, 30);
  if (requireAll && !clean(body.guardian1_name, 150)) errs.push("parent / guardian name");
  if (requireAll && !g1phone) errs.push("parent / guardian phone");
  const phoneOk = (p) => !p || /^(\+?254|0)[17]\d{8}$/.test(p.replace(/[\s-]/g, ""));
  if (!phoneOk(g1phone)) errs.push("a valid parent / guardian phone (07XX or 01XX)");
  if (!phoneOk(clean(body.guardian2_phone, 30))) errs.push("a valid guardian 2 phone");
  if (!phoneOk(clean(body.guardian3_phone, 30))) errs.push("a valid guardian 3 phone");
  if (!phoneOk(phone)) errs.push("a valid student phone");
  const dob = isoDate(body.date_of_birth);
  if (body.date_of_birth && !dob) errs.push("a valid date of birth");
  if (dob && dob > new Date().toISOString().slice(0, 10)) errs.push("a date of birth in the past");
  if (errs.length) throw httpError(400, `Please enter ${errs.join(", ")}.`, "VALIDATION");

  const numberMode = MODES.includes(body.number_mode) ? body.number_mode : "auto";
  const admissionNo = clean(body.admissionNo, 40);
  if (numberMode === "manual" && !admissionNo) throw httpError(400, "Type the admission number, or choose Auto / Later.", "VALIDATION");
  if (admissionNo && !/^[A-Za-z0-9/._-]+$/.test(admissionNo)) throw httpError(400, "Admission numbers may use letters, digits and / - . _ only.", "VALIDATION");

  const d = (k, max) => clean(body[k], max);
  const details = {
    admission_date: isoDate(body.admission_date) || new Date().toISOString().slice(0, 10),
    date_of_birth: dob,
    birth_cert_no: d("birth_cert_no", 40), national_id: d("national_id", 30), upi_no: d("upi_no", 40),
    nationality: d("nationality", 60), religion: d("religion", 60),
    previous_school: d("previous_school", 200), entry_index_no: d("entry_index_no", 40), entry_marks: d("entry_marks", 40),
    residence,
    home_address: d("home_address", 300), county: d("county", 60), sub_county: d("sub_county", 60),
    guardian1_name: d("guardian1_name", 150), guardian1_relationship: d("guardian1_relationship", 40), guardian1_phone: g1phone,
    guardian1_alt_phone: d("guardian1_alt_phone", 30), guardian1_email: d("guardian1_email", 150), guardian1_id_no: d("guardian1_id_no", 30),
    guardian1_occupation: d("guardian1_occupation", 100),
    guardian2_name: d("guardian2_name", 150), guardian2_relationship: d("guardian2_relationship", 40), guardian2_phone: d("guardian2_phone", 30),
    guardian2_id_no: d("guardian2_id_no", 30),
    guardian3_name: d("guardian3_name", 150), guardian3_relationship: d("guardian3_relationship", 40), guardian3_phone: d("guardian3_phone", 30),
    guardian3_id_no: d("guardian3_id_no", 30),
    medical_conditions: d("medical_conditions", 500), allergies: d("allergies", 300), special_needs: d("special_needs", 300),
    regular_medication: d("regular_medication", 300), // update 91: medicine the student takes (sick bay)
    blood_group: ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"].includes(body.blood_group) ? body.blood_group : null,
    notes: d("notes", 1000),
  };
  const hostelId = parseInt(body.hostel_id, 10) || null;
  const roomId = parseInt(body.room_id, 10) || null;
  const bedNo = parseInt(body.bed_no, 10) || null;
  return {
    student: { name, gender, studentClass, yearOfStudy, phone, email, assessmentNumber: clean(body.assessmentNumber, 100) },
    details, numberMode, admissionNo,
    hostel: residence === "boarder" && hostelId ? { hostelId, roomId, bedNo } : null,
  };
}

const DETAIL_COLS = [
  "admission_date", "date_of_birth", "birth_cert_no", "national_id", "upi_no", "nationality", "religion", "previous_school",
  "entry_index_no", "entry_marks", "residence", "home_address", "county", "sub_county",
  "guardian1_name", "guardian1_relationship", "guardian1_phone", "guardian1_alt_phone", "guardian1_email", "guardian1_id_no", "guardian1_occupation",
  "guardian2_name", "guardian2_relationship", "guardian2_phone", "guardian2_id_no",
  "guardian3_name", "guardian3_relationship", "guardian3_phone", "guardian3_id_no", "medical_conditions", "allergies", "special_needs", "blood_group", "notes",
  "regular_medication",
];
const DATE_COLS = new Set(["admission_date", "date_of_birth"]);

/* ------------------------------------------------------------------ db helpers */
// Runs fn(requestFactory) inside a transaction when the pool supports it (real mssql); tests pass a plain mock.
async function withTx(pool, fn) {
  if (typeof pool.transaction !== "function") return fn(() => pool.request());
  const tx = pool.transaction();
  await tx.begin();
  try {
    const out = await fn(() => new sql.Request(tx));
    await tx.commit();
    return out;
  } catch (e) {
    try { await tx.rollback(); } catch { /* already rolled back */ }
    throw e;
  }
}

async function getSettings(pool) {
  const r = await pool.request().query(`SELECT TOP 1 * FROM admission_settings WHERE id = 1`);
  return settingsRow(r.recordset[0] || {});
}
async function saveSettings(pool, body, by) {
  const s = settingsRow({ ...body, digits: body.digits === undefined ? 4 : body.digits });
  await pool.request()
    .input("m", sql.NVarChar(10), s.default_mode).input("p", sql.NVarChar(20), s.prefix || null)
    .input("sep", sql.NVarChar(3), s.separator).input("y", sql.Bit, s.include_year ? 1 : 0)
    .input("d", sql.Int, s.digits).input("st", sql.Int, s.start_number).input("by", sql.NVarChar(100), by || null)
    .query(`UPDATE admission_settings SET default_mode = @m, prefix = @p, separator = @sep, include_year = @y, digits = @d,
              start_number = @st, updated_by = @by, updated_at = SYSUTCDATETIME() WHERE id = 1`);
  return s;
}

/** Highest running number already used under this base, from the Students table. */
async function highestUsed(req, base) {
  const r = await req()
    .input("like", sql.NVarChar(80), base.replace(/[[\]%_]/g, (c) => `[${c}]`) + "%")
    .input("bl", sql.Int, base.length)
    .query(`SELECT MAX(TRY_CAST(SUBSTRING(admissionNo, @bl + 1, 20) AS BIGINT)) AS n FROM Students
            WHERE admissionNo LIKE @like AND LEN(admissionNo) > @bl AND LEN(admissionNo) <= @bl + 9
              AND SUBSTRING(admissionNo, @bl + 1, 20) NOT LIKE N'%[^0-9]%'`);
  return Number((r.recordset[0] || {}).n) || 0;
}

async function admissionNoTaken(req, no, exceptId = null) {
  const r = await req().input("a", sql.NVarChar(40), no).input("x", sql.Int, exceptId || 0)
    .query(`SELECT TOP 1 id FROM Students WHERE admissionNo = @a AND id <> @x`);
  return r.recordset.length > 0;
}
async function usernameTaken(req, u, exceptStudentId = null) {
  const r = await req().input("u", sql.NVarChar(100), u).input("x", sql.Int, exceptStudentId || 0).query(`
    SELECT (SELECT COUNT(*) FROM Students WHERE username = @u AND id <> @x)
         + (SELECT COUNT(*) FROM Teachers WHERE username = @u)
         + (SELECT COUNT(*) FROM Users WHERE username = @u) AS n`);
  return Number((r.recordset[0] || {}).n) > 0;
}

/** Next number WITHOUT using it up (for the form preview). */
async function previewNextNumber(pool, year = new Date().getFullYear()) {
  const s = await getSettings(pool);
  const base = numberBase(s, year);
  const req = () => pool.request();
  const [used, c] = await Promise.all([
    highestUsed(req, base),
    pool.request().input("s", sql.NVarChar(60), base || "#plain").query(`SELECT last_number FROM admission_counters WHERE scope = @s`),
  ]);
  const last = Math.max(used, Number((c.recordset[0] || {}).last_number) || 0, s.start_number - 1);
  return { next: formatAdmissionNo(s, year, last + 1), settings: s };
}

/** Takes the next number (inside the admission transaction). Skips numbers typed in by hand. */
async function takeNextNumber(req, s, year = new Date().getFullYear()) {
  const base = numberBase(s, year);
  const scope = base || "#plain";
  let floor = Math.max(await highestUsed(req, base), s.start_number - 1);
  for (let i = 0; i < 20; i++) {
    const r = await req().input("s", sql.NVarChar(60), scope).input("f", sql.Int, floor).query(`
      IF NOT EXISTS (SELECT 1 FROM admission_counters WITH (UPDLOCK, HOLDLOCK) WHERE scope = @s)
        INSERT INTO admission_counters (scope, last_number) VALUES (@s, 0);
      UPDATE admission_counters SET last_number = CASE WHEN last_number < @f THEN @f ELSE last_number END + 1
      OUTPUT inserted.last_number AS n WHERE scope = @s;`);
    const n = Number((r.recordset[0] || {}).n);
    if (!n) throw httpError(500, "Could not generate an admission number.");
    const no = formatAdmissionNo(s, year, n);
    if (!(await admissionNoTaken(req, no))) return no;
    floor = n;
  }
  throw httpError(409, "Could not find a free admission number. Check the number settings.");
}

let nullableCache = new WeakMap();
async function admissionNoNullable(req, pool) {
  if (nullableCache.has(pool)) return nullableCache.get(pool);
  const r = await req().query(`SELECT COLUMNPROPERTY(OBJECT_ID(N'Students'), N'admissionNo', N'AllowsNull') AS n`);
  const v = Number((r.recordset[0] || {}).n) === 1;
  nullableCache.set(pool, v);
  return v;
}

/* ------------------------------------------------------------------ hostels */
async function hostelsWithRooms(pool) {
  const [h, r, a] = await Promise.all([
    pool.request().query(`SELECT id, name, gender, warden, notes, active FROM hostels ORDER BY active DESC, name`),
    pool.request().query(`SELECT id, hostel_id, name, beds, active FROM hostel_rooms ORDER BY hostel_id, LEN(name), name`),
    pool.request().query(`SELECT room_id, bed_no FROM hostel_allocations WHERE status = N'active'`),
  ]);
  const takenBy = new Map();
  for (const x of a.recordset) { if (!takenBy.has(x.room_id)) takenBy.set(x.room_id, new Set()); takenBy.get(x.room_id).add(Number(x.bed_no)); }
  const rooms = r.recordset.map((x) => {
    const taken = takenBy.get(x.id) || new Set();
    const free = [];
    for (let b = 1; b <= x.beds; b++) if (!taken.has(b)) free.push(b);
    return { id: x.id, hostel_id: x.hostel_id, name: x.name, beds: x.beds, active: !!x.active, occupied: taken.size, freeBeds: free };
  });
  return h.recordset.map((x) => {
    const own = rooms.filter((rm) => rm.hostel_id === x.id);
    const act = own.filter((rm) => rm.active);
    return {
      id: x.id, name: x.name, gender: x.gender, warden: x.warden, notes: x.notes, active: !!x.active,
      rooms: own,
      capacity: act.reduce((a, rm) => a + rm.beds, 0),
      occupied: own.reduce((a, rm) => a + rm.occupied, 0),
    };
  });
}

function genderFits(hostelGender, studentGender) {
  if (hostelGender === "mixed") return true;
  return (hostelGender === "male" && studentGender === "Male") || (hostelGender === "female" && studentGender === "Female");
}

/** Picks/validates a bed and writes the active allocation (vacating any previous one). */
async function allocateBed(req, { studentId, gender, hostelId, roomId, bedNo, by }) {
  const h = (await req().input("h", sql.Int, hostelId).query(`SELECT id, name, gender, active FROM hostels WHERE id = @h`)).recordset[0];
  if (!h || !h.active) throw httpError(400, "That hostel does not exist or is closed.");
  if (gender && !genderFits(h.gender, gender)) throw httpError(400, `${h.name} is a ${h.gender === "male" ? "boys'" : "girls'"} hostel.`);
  const rooms = (await req().input("h", sql.Int, hostelId).query(`
    SELECT r.id, r.name, r.beds FROM hostel_rooms r WHERE r.hostel_id = @h AND r.active = 1 ORDER BY LEN(r.name), r.name`)).recordset;
  // Locks this hostel's active allocations until the transaction ends, so two admissions can't pick the same bed.
  const occ = (await req().input("h", sql.Int, hostelId).input("s", sql.Int, studentId).query(`
    SELECT room_id, bed_no FROM hostel_allocations WITH (UPDLOCK, HOLDLOCK)
    WHERE hostel_id = @h AND status = N'active' AND student_id <> @s`)).recordset;
  let room = null, bed = null;
  for (const rm of rooms) {
    if (roomId && rm.id !== roomId) continue;
    const taken = occ.filter((o) => o.room_id === rm.id).map((o) => Number(o.bed_no));
    if (bedNo) {
      if (bedNo < 1 || bedNo > rm.beds) throw httpError(400, `${rm.name} has beds 1 to ${rm.beds}.`);
      if (taken.includes(bedNo)) throw httpError(409, `Bed ${bedNo} in ${rm.name} is already taken.`);
      room = rm; bed = bedNo; break;
    }
    for (let b = 1; b <= rm.beds; b++) if (!taken.includes(b)) { room = rm; bed = b; break; }
    if (room) break;
  }
  if (!room) throw httpError(409, roomId ? "That room is full or closed." : `${h.name} has no free beds.`);
  await req().input("s", sql.Int, studentId).input("by", sql.NVarChar(100), by || null).query(`
    UPDATE hostel_allocations SET status = N'vacated', vacated_by = @by, vacated_at = SYSUTCDATETIME()
    WHERE student_id = @s AND status = N'active'`);
  await req().input("s", sql.Int, studentId).input("h", sql.Int, hostelId).input("r", sql.Int, room.id).input("b", sql.Int, bed).input("by", sql.NVarChar(100), by || null)
    .query(`INSERT INTO hostel_allocations (student_id, hostel_id, room_id, bed_no, status, allocated_by) VALUES (@s, @h, @r, @b, N'active', @by)`);
  return { hostel_id: h.id, hostel: h.name, room_id: room.id, room: room.name, bed_no: bed };
}

async function vacateBed(pool, studentId, by) {
  const r = await pool.request().input("s", sql.Int, studentId).input("by", sql.NVarChar(100), by || null).query(`
    UPDATE hostel_allocations SET status = N'vacated', vacated_by = @by, vacated_at = SYSUTCDATETIME()
    OUTPUT inserted.id WHERE student_id = @s AND status = N'active'`);
  return r.recordset.length;
}

/* ------------------------------------------------------------------ admit */
/**
 * Admits one student. `photoUrl` must already be saved. Returns { id, admissionNo, pending, username, password, allocation }.
 * opts.hostelsAllowed=false ignores any hostel choice (Boarding module not licensed).
 */
async function admitStudent(pool, parsed, { photoUrl, by, hashPassword, hostelsAllowed = true, year = new Date().getFullYear() }) {
  const { student, details, numberMode, hostel } = parsed;
  let admissionNo = numberMode === "manual" ? parsed.admissionNo : null;
  const password = tempPassword();
  const hash = await hashPassword(password);

  return withTx(pool, async (req) => {
    if (numberMode === "manual" && (await admissionNoTaken(req, admissionNo))) throw httpError(409, `Admission number ${admissionNo} is already in use.`, "DUPLICATE");
    if (numberMode === "auto") admissionNo = await takeNextNumber(req, await getSettings(pool), year);

    let username = admissionNo;
    let tempUsername = null;
    if (!username || (await usernameTaken(req, username))) {
      if (username) throw httpError(409, `The login name ${username} is already used by another account.`, "DUPLICATE");
      for (let i = 0; i < 8 && !username; i++) {
        const c = newLoginId(year);
        if (!(await usernameTaken(req, c))) username = c;
      }
      if (!username) throw httpError(500, "Could not create a login ID.");
      tempUsername = username;
    }
    let storedNo = admissionNo, pending = false;
    if (!admissionNo) {
      pending = true;
      storedNo = (await admissionNoNullable(req, pool)) ? null : `PENDING-${username}`;
    }

    const ins = await req()
      .input("name", sql.NVarChar(150), student.name).input("adm", sql.NVarChar(40), storedNo)
      .input("cls", sql.NVarChar(100), student.studentClass).input("g", sql.NVarChar(20), student.gender)
      .input("y", sql.Int, student.yearOfStudy).input("u", sql.NVarChar(100), username).input("pw", sql.NVarChar(200), hash)
      .input("photo", sql.NVarChar(500), photoUrl).input("email", sql.NVarChar(150), student.email)
      .input("phone", sql.NVarChar(30), student.phone).input("an", sql.NVarChar(100), student.assessmentNumber)
      .query(`INSERT INTO Students (name, admissionNo, studentClass, gender, yearOfStudy, status, username, password, role, mustChangePassword, photoUrl, email, phone, assessmentNumber)
              OUTPUT inserted.id
              VALUES (@name, @adm, @cls, @g, @y, 'active', @u, @pw, 'student', 1, @photo, @email, @phone, @an)`);
    const id = ins.recordset[0] && ins.recordset[0].id;
    if (!id) throw httpError(500, "The student could not be saved.");

    const r = req().input("sid", sql.Int, id).input("pend", sql.Bit, pending ? 1 : 0).input("tu", sql.NVarChar(60), tempUsername).input("by", sql.NVarChar(100), by || null);
    for (const c of DETAIL_COLS) r.input(c, DATE_COLS.has(c) ? sql.Date : sql.NVarChar(1000), details[c]);
    await r.query(`INSERT INTO student_admission_details (student_id, admission_no_pending, temp_username, admitted_by, ${DETAIL_COLS.join(", ")})
                   VALUES (@sid, @pend, @tu, @by, ${DETAIL_COLS.map((c) => "@" + c).join(", ")})`);

    let allocation = null;
    if (hostel && hostelsAllowed) {
      allocation = await allocateBed(req, { studentId: id, gender: student.gender, hostelId: hostel.hostelId, roomId: hostel.roomId, bedNo: hostel.bedNo, by });
    }
    return { id, admissionNo: admissionNo || null, pending, username, password, allocation };
  });
}

/* ------------------------------------------------------------------ assign a number later */
async function assignAdmissionNumber(pool, studentId, { mode, admissionNo, useAsUsername = true }, by, year = new Date().getFullYear()) {
  return withTx(pool, async (req) => {
    const st = (await req().input("id", sql.Int, studentId).query(`
      SELECT s.id, s.username, s.admissionNo, d.admission_no_pending, d.temp_username
      FROM Students s LEFT JOIN student_admission_details d ON d.student_id = s.id WHERE s.id = @id`)).recordset[0];
    if (!st) throw httpError(404, "Student not found.");
    const isPending = !st.admissionNo || !!st.admission_no_pending;
    if (!isPending) throw httpError(409, "This student already has an admission number.");
    let no;
    if (mode === "manual") {
      no = clean(admissionNo, 40);
      if (!no || !/^[A-Za-z0-9/._-]+$/.test(no)) throw httpError(400, "Type a valid admission number.");
      if (await admissionNoTaken(req, no, studentId)) throw httpError(409, `Admission number ${no} is already in use.`);
    } else {
      no = await takeNextNumber(req, await getSettings(pool), year);
    }
    let username = st.username, renamed = false;
    const generated = st.temp_username && st.username === st.temp_username;
    if (useAsUsername && generated && !(await usernameTaken(req, no, studentId))) { username = no; renamed = true; }
    await req().input("id", sql.Int, studentId).input("a", sql.NVarChar(40), no).input("u", sql.NVarChar(100), username)
      .query(`UPDATE Students SET admissionNo = @a, username = @u WHERE id = @id`);
    await req().input("id", sql.Int, studentId).input("by", sql.NVarChar(100), by || null).query(`
      IF EXISTS (SELECT 1 FROM student_admission_details WHERE student_id = @id)
        UPDATE student_admission_details SET admission_no_pending = 0, updated_by = @by, updated_at = SYSUTCDATETIME() WHERE student_id = @id
      ELSE INSERT INTO student_admission_details (student_id, admission_no_pending, admitted_by) VALUES (@id, 0, @by)`);
    return { id: studentId, admissionNo: no, username, usernameChanged: renamed };
  });
}

/* ------------------------------------------------------------------ read / edit */
const LIST_SQL = `
  SELECT s.id, s.name, s.admissionNo, s.studentClass, s.gender, s.yearOfStudy, s.status, s.username, s.photoUrl,
         d.admission_date, d.residence, d.guardian1_name, d.guardian1_phone, d.admission_no_pending,
         a.bed_no, r.name AS room_name, h.name AS hostel_name
  FROM Students s
  LEFT JOIN student_admission_details d ON d.student_id = s.id
  LEFT JOIN hostel_allocations a ON a.student_id = s.id AND a.status = N'active'
  LEFT JOIN hostel_rooms r ON r.id = a.room_id
  LEFT JOIN hostels h ON h.id = a.hostel_id`;

const pendingOf = (row) => !row.admissionNo || !!row.admission_no_pending;
const publicRow = (x) => ({
  id: x.id, name: x.name, admissionNo: pendingOf(x) ? null : x.admissionNo, pending: pendingOf(x),
  studentClass: x.studentClass, gender: x.gender, yearOfStudy: x.yearOfStudy, status: x.status, username: x.username, photoUrl: x.photoUrl,
  admission_date: x.admission_date ? new Date(x.admission_date).toISOString().slice(0, 10) : null,
  residence: x.residence || null, guardian1_name: x.guardian1_name || null, guardian1_phone: x.guardian1_phone || null,
  hostel: x.hostel_name || null, room: x.room_name || null, bed_no: x.bed_no || null,
});

async function listAdmissions(pool, { search = "", studentClass = "", pending = false, hostelId = null, limit = 2000 } = {}) {
  const where = ["1 = 1"];
  const r = pool.request();
  if (search) { r.input("q", sql.NVarChar(120), `%${String(search).slice(0, 100).replace(/[[\]%_]/g, (c) => `[${c}]`)}%`); where.push("(s.name LIKE @q OR s.admissionNo LIKE @q OR s.username LIKE @q OR d.guardian1_phone LIKE @q)"); }
  if (studentClass) { r.input("c", sql.NVarChar(100), studentClass); where.push("s.studentClass = @c"); }
  if (pending) where.push("(s.admissionNo IS NULL OR d.admission_no_pending = 1)");
  if (hostelId) { r.input("h", sql.Int, hostelId); where.push("a.hostel_id = @h"); }
  r.input("lim", sql.Int, Math.min(5000, Math.max(1, limit)));
  const res = await r.query(`SELECT TOP (@lim) * FROM (${LIST_SQL} WHERE ${where.join(" AND ")}) x
    ORDER BY CASE WHEN x.admission_date IS NULL THEN 1 ELSE 0 END, x.admission_date DESC, x.id DESC`);
  return res.recordset.map(publicRow);
}

async function getAdmission(pool, id) {
  const r = await pool.request().input("id", sql.Int, id).query(`
    SELECT s.id, s.name, s.admissionNo, s.studentClass, s.gender, s.yearOfStudy, s.status, s.username, s.photoUrl, s.email, s.phone, s.assessmentNumber,
           d.*, a.hostel_id, a.room_id, a.bed_no, r.name AS room_name, h.name AS hostel_name
    FROM Students s
    LEFT JOIN student_admission_details d ON d.student_id = s.id
    LEFT JOIN hostel_allocations a ON a.student_id = s.id AND a.status = N'active'
    LEFT JOIN hostel_rooms r ON r.id = a.room_id
    LEFT JOIN hostels h ON h.id = a.hostel_id
    WHERE s.id = @id`);
  const x = r.recordset[0];
  if (!x) return null;
  const out = {
    id: x.id, name: x.name, admissionNo: pendingOf(x) ? null : x.admissionNo, pending: pendingOf(x),
    studentClass: x.studentClass, gender: x.gender, yearOfStudy: x.yearOfStudy, status: x.status, username: x.username, photoUrl: x.photoUrl,
    email: x.email || "", phone: x.phone || "", assessmentNumber: x.assessmentNumber || "",
    allocation: x.room_id ? { hostel_id: x.hostel_id, hostel: x.hostel_name, room_id: x.room_id, room: x.room_name, bed_no: x.bed_no } : null,
    admitted_by: x.admitted_by || null, created_at: x.created_at || null,
  };
  for (const c of DETAIL_COLS) out[c] = DATE_COLS.has(c) ? (x[c] ? new Date(x[c]).toISOString().slice(0, 10) : "") : (x[c] || "");
  if (!out.residence) out.residence = "day";
  return out;
}

async function updateAdmission(pool, id, parsed, by) {
  const { student, details } = parsed;
  return withTx(pool, async (req) => {
    const ex = await req().input("id", sql.Int, id).query(`SELECT id FROM Students WHERE id = @id`);
    if (!ex.recordset.length) throw httpError(404, "Student not found.");
    await req().input("id", sql.Int, id)
      .input("name", sql.NVarChar(150), student.name).input("cls", sql.NVarChar(100), student.studentClass).input("g", sql.NVarChar(20), student.gender)
      .input("y", sql.Int, student.yearOfStudy).input("email", sql.NVarChar(150), student.email).input("phone", sql.NVarChar(30), student.phone)
      .input("an", sql.NVarChar(100), student.assessmentNumber)
      .query(`UPDATE Students SET name = @name, studentClass = @cls, gender = @g, yearOfStudy = @y, email = @email, phone = @phone, assessmentNumber = @an WHERE id = @id`);
    const r = req().input("sid", sql.Int, id).input("by", sql.NVarChar(100), by || null);
    for (const c of DETAIL_COLS) r.input(c, DATE_COLS.has(c) ? sql.Date : sql.NVarChar(1000), details[c]);
    await r.query(`
      IF EXISTS (SELECT 1 FROM student_admission_details WHERE student_id = @sid)
        UPDATE student_admission_details SET ${DETAIL_COLS.map((c) => `${c} = @${c}`).join(", ")}, updated_by = @by, updated_at = SYSUTCDATETIME() WHERE student_id = @sid
      ELSE
        INSERT INTO student_admission_details (student_id, admitted_by, ${DETAIL_COLS.join(", ")}) VALUES (@sid, @by, ${DETAIL_COLS.map((c) => "@" + c).join(", ")})`);
    return { id };
  });
}

/* ------------------------------------------------------------------ missing details (update 90)
   Students page ▸ Missing details: every field of the admission form, which current students have it empty, and a
   small save that fills ONLY the fields sent (nothing else on the record changes). Photo and admission number have
   their own flows (record page), so they are listed but not saved here. */
const MISSING_FIELDS = [
  // [group, key, label, kind] — kind: s = Students column, d = admission details column, x = listed only
  ["Student", "photoUrl", "Photo", "x"], ["Student", "admissionNo", "Admission number", "x"],
  ["Student", "gender", "Gender", "s"], ["Student", "studentClass", "Class", "s"], ["Student", "yearOfStudy", "Year of study", "s"],
  ["Student", "date_of_birth", "Date of birth", "d"], ["Student", "birth_cert_no", "Birth certificate no.", "d"],
  ["Student", "upi_no", "UPI / NEMIS no.", "d"], ["Student", "national_id", "National ID", "d"], ["Student", "assessmentNumber", "Assessment number", "s"],
  ["Student", "nationality", "Nationality", "d"], ["Student", "religion", "Religion", "d"],
  ["Student", "phone", "Student phone", "s"], ["Student", "email", "Student email", "s"],
  ["Admission", "admission_date", "Admission date", "d"], ["Admission", "previous_school", "Previous school", "d"],
  ["Admission", "entry_index_no", "Entry index no.", "d"], ["Admission", "entry_marks", "Entry marks", "d"],
  ["Admission", "residence", "Boarder or day", "d"],
  ["Home", "county", "County", "d"], ["Home", "sub_county", "Sub-county", "d"], ["Home", "home_address", "Address / location", "d"],
  ["Guardian 1", "guardian1_name", "Guardian 1 name", "d"], ["Guardian 1", "guardian1_relationship", "Guardian 1 relationship", "d"],
  ["Guardian 1", "guardian1_phone", "Guardian 1 phone", "d"], ["Guardian 1", "guardian1_alt_phone", "Guardian 1 alt. phone", "d"],
  ["Guardian 1", "guardian1_email", "Guardian 1 email", "d"], ["Guardian 1", "guardian1_id_no", "Guardian 1 ID no.", "d"],
  ["Guardian 1", "guardian1_occupation", "Guardian 1 occupation", "d"],
  ["Guardian 2", "guardian2_name", "Guardian 2 name", "d"], ["Guardian 2", "guardian2_relationship", "Guardian 2 relationship", "d"],
  ["Guardian 2", "guardian2_phone", "Guardian 2 phone", "d"], ["Guardian 2", "guardian2_id_no", "Guardian 2 ID no.", "d"],
  ["Guardian 3", "guardian3_name", "Guardian 3 name", "d"], ["Guardian 3", "guardian3_relationship", "Guardian 3 relationship", "d"],
  ["Guardian 3", "guardian3_phone", "Guardian 3 phone", "d"], ["Guardian 3", "guardian3_id_no", "Guardian 3 ID no.", "d"],
  ["Health", "blood_group", "Blood group", "d"], ["Health", "allergies", "Allergies", "d"],
  ["Health", "medical_conditions", "Medical conditions", "d"], ["Health", "special_needs", "Special needs", "d"],
  ["Health", "regular_medication", "Regular medicine", "d"],
].map(([group, key, label, kind]) => ({ group, key, label, kind }));
const LEFT_SCHOOL = ["graduated", "alumni", "left", "transferred", "expelled", "withdrawn", "inactive", "deleted"];
const BLOOD = ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"];

const isBlank = (v) => v === null || v === undefined || (typeof v === "string" && !v.trim());
/* Pure: which fields of one student row (Students + admission details joined) are empty. */
function missingOf(row) {
  const out = [];
  for (const f of MISSING_FIELDS) {
    if (f.key === "admissionNo") { if (pendingOf(row)) out.push(f.key); continue; }
    if (f.key === "yearOfStudy") { if (!(Number(row.yearOfStudy) > 0)) out.push(f.key); continue; }
    if (isBlank(row[f.key])) out.push(f.key);
  }
  return out;
}

async function listMissing(pool, { studentClass = "", search = "" } = {}) {
  const r = pool.request();
  const where = [`LOWER(ISNULL(s.status, N'active')) NOT IN (${LEFT_SCHOOL.map((x) => `N'${x}'`).join(", ")})`];
  if (studentClass) { r.input("c", sql.NVarChar(100), studentClass); where.push("s.studentClass = @c"); }
  if (search) { r.input("q", sql.NVarChar(120), `%${String(search).slice(0, 100).replace(/[[\]%_]/g, (c) => `[${c}]`)}%`); where.push("(s.name LIKE @q OR s.admissionNo LIKE @q OR s.username LIKE @q)"); }
  const dCols = MISSING_FIELDS.filter((f) => f.kind === "d").map((f) => `d.${f.key}`).join(", ");
  const res = await r.query(`
    SELECT TOP 5000 s.id, s.name, s.admissionNo, s.studentClass, s.gender, s.yearOfStudy, s.phone, s.email, s.assessmentNumber, s.photoUrl,
           d.admission_no_pending, ${dCols}
    FROM Students s LEFT JOIN student_admission_details d ON d.student_id = s.id
    WHERE ${where.join(" AND ")}
    ORDER BY s.studentClass, s.name`);
  const counts = Object.fromEntries(MISSING_FIELDS.map((f) => [f.key, 0]));
  const rows = [];
  for (const x of res.recordset || []) {
    const missing = missingOf(x);
    for (const k of missing) counts[k] += 1;
    rows.push({ id: x.id, name: x.name, admissionNo: pendingOf(x) ? null : x.admissionNo, studentClass: x.studentClass || null, photoUrl: x.photoUrl || null, missing });
  }
  return { fields: MISSING_FIELDS.map((f) => ({ ...f, editable: f.kind !== "x", missing: counts[f.key] })), total: rows.length, rows };
}

/* Pure: the fields sent by the Missing details form -> { student: {col: value}, details: {col: value} } (blank ones dropped). */
function parseMissingPatch(body = {}) {
  const errs = [];
  const student = {}, details = {};
  const phoneOk = (p) => /^(\+?254|0)[17]\d{8}$/.test(String(p).replace(/[\s-]/g, ""));
  const maxOf = { name: 150, relationship: 40, phone: 30, email: 150, id_no: 30, occupation: 100, home_address: 300, previous_school: 200,
    medical_conditions: 500, allergies: 300, special_needs: 300, regular_medication: 300 };
  const lenFor = (k) => maxOf[k] || maxOf[k.replace(/^guardian\d_/, "")] || (k === "studentClass" ? 100 : 60);
  for (const f of MISSING_FIELDS) {
    if (f.kind === "x" || !(f.key in body)) continue;
    let v = clean(body[f.key], lenFor(f.key));
    if (v === null) continue;
    if (f.key === "gender") { if (!["Male", "Female"].includes(v)) { errs.push("gender (Male or Female)"); continue; } }
    else if (f.key === "yearOfStudy") { v = parseInt(v, 10); if (!Number.isInteger(v) || v < 1 || v > 12) { errs.push("year of study (1 to 12)"); continue; } }
    else if (f.key === "date_of_birth" || f.key === "admission_date") {
      const iso = isoDate(v);
      if (!iso || (f.key === "date_of_birth" && iso > new Date().toISOString().slice(0, 10))) { errs.push(`a valid ${f.label.toLowerCase()}`); continue; }
      v = iso;
    } else if (f.key === "residence") { if (!["boarder", "day"].includes(v)) { errs.push("boarder or day"); continue; } }
    else if (f.key === "blood_group") { if (!BLOOD.includes(v)) { errs.push("a blood group like O+"); continue; } }
    else if (/phone$/.test(f.key)) { if (!phoneOk(v)) { errs.push(`a valid ${f.label.toLowerCase()} (07XX or 01XX)`); continue; } }
    else if (/email$/.test(f.key)) { if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) { errs.push(`a valid ${f.label.toLowerCase()}`); continue; } }
    (f.kind === "s" ? student : details)[f.key] = v;
  }
  if (errs.length) throw httpError(400, `Please enter ${errs.join(", ")}.`, "VALIDATION");
  if (!Object.keys(student).length && !Object.keys(details).length) throw httpError(400, "Fill in at least one detail.", "VALIDATION");
  return { student, details };
}

async function patchMissing(pool, id, body, by) {
  const { student, details } = parseMissingPatch(body);
  const TYPES = { yearOfStudy: sql.Int, date_of_birth: sql.Date, admission_date: sql.Date };
  return withTx(pool, async (req) => {
    const ex = await req().input("id", sql.Int, id).query(`SELECT id FROM Students WHERE id = @id`);
    if (!ex.recordset.length) throw httpError(404, "Student not found.");
    const sk = Object.keys(student);
    if (sk.length) {
      const q = req().input("id", sql.Int, id);
      for (const k of sk) q.input(k, TYPES[k] || sql.NVarChar(150), student[k]);
      await q.query(`UPDATE Students SET ${sk.map((k) => `${k} = @${k}`).join(", ")} WHERE id = @id`);
    }
    const dk = Object.keys(details);
    if (dk.length) {
      const q = req().input("sid", sql.Int, id).input("by", sql.NVarChar(100), by || null);
      for (const k of dk) q.input(k, TYPES[k] || sql.NVarChar(1000), details[k]);
      await q.query(`
        IF NOT EXISTS (SELECT 1 FROM student_admission_details WHERE student_id = @sid)
          INSERT INTO student_admission_details (student_id, admitted_by) VALUES (@sid, @by);
        UPDATE student_admission_details SET ${dk.map((k) => `${k} = @${k}`).join(", ")}, updated_by = @by, updated_at = SYSUTCDATETIME() WHERE student_id = @sid`);
    }
    return { id, saved: [...sk, ...dk] };
  });
}

/* ------------------------------------------------------------------ hostel admin */
function parseHostel(body = {}) {
  const name = clean(body.name, 100);
  if (!name) throw httpError(400, "Enter the hostel name.");
  return {
    name, gender: HOSTEL_GENDERS.includes(body.gender) ? body.gender : "mixed",
    warden: clean(body.warden, 150), notes: clean(body.notes, 300), active: body.active === undefined ? true : !!body.active,
  };
}
async function saveHostel(pool, id, body) {
  const h = parseHostel(body);
  const r = pool.request().input("n", sql.NVarChar(100), h.name).input("g", sql.NVarChar(10), h.gender)
    .input("w", sql.NVarChar(150), h.warden).input("no", sql.NVarChar(300), h.notes).input("a", sql.Bit, h.active ? 1 : 0);
  if (id) {
    const out = await r.input("id", sql.Int, id).query(`UPDATE hostels SET name = @n, gender = @g, warden = @w, notes = @no, active = @a OUTPUT inserted.id WHERE id = @id`);
    if (!out.recordset.length) throw httpError(404, "Hostel not found.");
    return { id };
  }
  const out = await r.query(`INSERT INTO hostels (name, gender, warden, notes, active) OUTPUT inserted.id VALUES (@n, @g, @w, @no, @a)`);
  return { id: out.recordset[0].id };
}

/** Adds rooms: either one { name, beds } or a run { prefix, from, to, beds } e.g. "Room " 1..12 with 4 beds. */
async function addRooms(pool, hostelId, body = {}) {
  const beds = parseInt(body.beds, 10);
  if (!Number.isInteger(beds) || beds < 1 || beds > 100) throw httpError(400, "Beds per room must be 1 to 100.");
  const h = await pool.request().input("h", sql.Int, hostelId).query(`SELECT id FROM hostels WHERE id = @h`);
  if (!h.recordset.length) throw httpError(404, "Hostel not found.");
  let names;
  if (body.name) names = [clean(body.name, 60)];
  else {
    const from = parseInt(body.from, 10), to = parseInt(body.to, 10);
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from || to - from > 199) throw httpError(400, "Room numbers: from must be at most 'to', up to 200 rooms at a time.");
    const prefix = (clean(body.prefix, 40) || "").replace(/\s+$/, "");
    names = [];
    for (let n = from; n <= to; n++) names.push(prefix ? `${prefix} ${n}` : String(n));
  }
  const existing = new Set((await pool.request().input("h", sql.Int, hostelId).query(`SELECT name FROM hostel_rooms WHERE hostel_id = @h`)).recordset.map((r) => String(r.name).toLowerCase()));
  const fresh = names.filter((n) => n && !existing.has(n.toLowerCase()));
  if (!fresh.length) throw httpError(409, "Those rooms already exist.");
  const r = pool.request().input("h", sql.Int, hostelId).input("b", sql.Int, beds).input("names", sql.NVarChar(sql.MAX), JSON.stringify(fresh));
  await r.query(`INSERT INTO hostel_rooms (hostel_id, name, beds) SELECT @h, j.[value], @b FROM OPENJSON(@names) j`);
  return { added: fresh.length, skipped: names.length - fresh.length };
}

async function updateRoom(pool, roomId, body = {}) {
  const beds = parseInt(body.beds, 10);
  const name = clean(body.name, 60);
  if (!name) throw httpError(400, "Enter the room name.");
  if (!Number.isInteger(beds) || beds < 1 || beds > 100) throw httpError(400, "Beds per room must be 1 to 100.");
  const top = await pool.request().input("r", sql.Int, roomId).query(`SELECT MAX(bed_no) AS m FROM hostel_allocations WHERE room_id = @r AND status = N'active'`);
  const maxTaken = Number((top.recordset[0] || {}).m) || 0;
  if (beds < maxTaken) throw httpError(409, `Bed ${maxTaken} is occupied. Move that student before reducing the room to ${beds} beds.`);
  const out = await pool.request().input("r", sql.Int, roomId).input("n", sql.NVarChar(60), name).input("b", sql.Int, beds).input("a", sql.Bit, body.active === false ? 0 : 1)
    .query(`UPDATE hostel_rooms SET name = @n, beds = @b, active = @a OUTPUT inserted.id WHERE id = @r`);
  if (!out.recordset.length) throw httpError(404, "Room not found.");
  return { id: roomId };
}

async function deleteRoom(pool, roomId) {
  const occ = await pool.request().input("r", sql.Int, roomId).query(`SELECT COUNT(*) AS n FROM hostel_allocations WHERE room_id = @r AND status = N'active'`);
  if (Number((occ.recordset[0] || {}).n) > 0) throw httpError(409, "Students are allocated to this room. Move them first.");
  const hist = await pool.request().input("r", sql.Int, roomId).query(`SELECT COUNT(*) AS n FROM hostel_allocations WHERE room_id = @r`);
  if (Number((hist.recordset[0] || {}).n) > 0) {
    await pool.request().input("r", sql.Int, roomId).query(`UPDATE hostel_rooms SET active = 0 WHERE id = @r`);
    return { closed: true };
  }
  await pool.request().input("r", sql.Int, roomId).query(`DELETE FROM hostel_rooms WHERE id = @r`);
  return { deleted: true };
}

/* update 86: delete a hostel. Refused while students live in it; closed (kept for records) when it has past allocations. */
async function deleteHostel(pool, hostelId) {
  const h = await pool.request().input("h", sql.Int, hostelId).query(`SELECT id FROM hostels WHERE id = @h`);
  if (!h.recordset.length) throw httpError(404, "Hostel not found.");
  const occ = await pool.request().input("h", sql.Int, hostelId).query(`SELECT COUNT(*) AS n FROM hostel_allocations WHERE hostel_id = @h AND status = N'active'`);
  const n = Number((occ.recordset[0] || {}).n) || 0;
  if (n > 0) throw httpError(409, `${n} student${n === 1 ? " is" : "s are"} allocated to this hostel. Move them first.`);
  const hist = await pool.request().input("h", sql.Int, hostelId).query(`SELECT COUNT(*) AS n FROM hostel_allocations WHERE hostel_id = @h`);
  if (Number((hist.recordset[0] || {}).n) > 0) {
    await pool.request().input("h", sql.Int, hostelId).query(`UPDATE hostel_rooms SET active = 0 WHERE hostel_id = @h; UPDATE hostels SET active = 0 WHERE id = @h;`);
    return { closed: true };
  }
  await pool.request().input("h", sql.Int, hostelId).query(`DELETE FROM hostel_rooms WHERE hostel_id = @h; DELETE FROM hostels WHERE id = @h;`);
  return { deleted: true };
}

async function hostelOccupants(pool, hostelId) {
  const r = await pool.request().input("h", sql.Int, hostelId).query(`
    SELECT a.student_id, a.bed_no, a.allocated_at, r.id AS room_id, r.name AS room, s.name, s.admissionNo, s.studentClass, s.gender
    FROM hostel_allocations a JOIN hostel_rooms r ON r.id = a.room_id JOIN Students s ON s.id = a.student_id
    WHERE a.hostel_id = @h AND a.status = N'active' ORDER BY LEN(r.name), r.name, a.bed_no`);
  return r.recordset.map((x) => ({ ...x, admissionNo: x.admissionNo && !String(x.admissionNo).startsWith("PENDING-") ? x.admissionNo : null }));
}

function resetCaches() { nullableCache = new WeakMap(); }

module.exports = {
  MISSING_FIELDS, missingOf, listMissing, parseMissingPatch, patchMissing,
  ensureAdmissionsSchema, MODES, HOSTEL_GENDERS,
  settingsRow, numberBase, formatAdmissionNo, newLoginId, parseAdmission, genderFits,
  getSettings, saveSettings, previewNextNumber, takeNextNumber, admitStudent, assignAdmissionNumber,
  listAdmissions, getAdmission, updateAdmission,
  hostelsWithRooms, allocateBed, vacateBed, saveHostel, deleteHostel, addRooms, updateRoom, deleteRoom, hostelOccupants,
  withTx, httpError, resetCaches, DETAIL_COLS, SCHEMA,
};
