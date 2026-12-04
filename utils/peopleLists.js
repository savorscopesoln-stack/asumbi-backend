/* =========================================================================
   PEOPLE LISTS  (GET /api/students in server.js)

   GET /api/students runs SELECT * FROM Students and was open to ANY logged-in
   user: a student could download every learner's name, phone, email and
   password hash. The student report only needs the student's own row.

   - stripSecrets: credentials / secrets never leave the server in a list.
   - studentsSelfOnly: a student gets only their own row. It answers BEFORE
     cacheResponse({ shared: true }) on purpose: one shared cache entry serves
     every user of a role, so a per-student answer must never be stored there.
========================================================================= */
const sql = require("mssql");

const SECRET_COL = /^(password(_?hash)?|pass_?code|pin(_?code)?|otp\w*|mfa\w*|\w*secret\w*|\w*token\w*|reset_?(code|token)\w*)$/i;

const stripSecrets = (rows) => (rows || []).map((r) => {
  const o = {};
  for (const k of Object.keys(r || {})) if (!SECRET_COL.test(k)) o[k] = r[k];
  return o;
});

const studentsSelfOnly = async (req, res, next) => {
  if (String(req.user?.role || "").toLowerCase() !== "student") return next();
  try {
    const id = Number.parseInt(req.user.id, 10);
    if (!(id > 0)) return res.json([]);
    const r = await req.pool.request().input("id", sql.Int, id).query(`SELECT * FROM Students WHERE id = @id`);
    res.json(stripSecrets(r.recordset));
  } catch (err) {
    console.log("STUDENTS (self) ERROR:", err);
    res.status(500).json({ message: "Failed students" });
  }
};

module.exports = { SECRET_COL, stripSecrets, studentsSelfOnly };

/* A student reading their own results must not be able to read anyone else's by changing ?studentId=.
   /api/student/marks, /api/student/positions, /api/report-card-source and GET /api/student/profile took
   the id straight from the URL. For a student the id now ALWAYS comes from their login token (every
   student screen already sends its own id, so nothing changes for them). Staff keep ?studentId=. */
const ownStudentIdForStudents = (req, _res, next) => {
  if (String(req.user?.role || "").toLowerCase() === "student") {
    req.query = { ...(req.query || {}), studentId: String(req.user.id) };
  }
  next();
};
/* GET /api/marks/:assessmentId lists every learner's marks. Students have no screen that needs it; if a
   student calls it they get only their own rows. */
const marksScopeForStudents = (req, _res, next) => {
  req.marksOnlyStudentId = String(req.user?.role || "").toLowerCase() === "student" ? (Number.parseInt(req.user.id, 10) || -1) : null;
  next();
};

module.exports.ownStudentIdForStudents = ownStudentIdForStudents;
module.exports.marksScopeForStudents = marksScopeForStudents;

/* Class / school-wide lists that no student screen uses (GET /api/marks/filter, /api/marks/report,
   /api/graduations) and the teacher profile lookup (which, with no ?teacherId=, fell back to the
   caller's own id and so showed a student whichever TEACHER had the same id number). */
const denyStudents = (req, res, next) => {
  if (String(req.user?.role || "").toLowerCase() === "student") return res.status(403).json({ message: "Not available to students." });
  next();
};
module.exports.denyStudents = denyStudents;
