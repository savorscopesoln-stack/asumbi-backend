/* D4: student self-service routes refuse admins (whose Users id would be read as a Students id). */
const fs = require("fs"); const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
suite("studentStrict.test.js");
const { studentStrict } = require("../middleware/authMiddleware");
const run = (user) => { let code = null, nexted = false; const res = { status(c) { code = c; return this; }, json() { return this; } }; studentStrict({ user }, res, () => { nexted = true; }); return { code, nexted }; };
test("only a signed-in student passes; admin and module_admin get no bypass", () => {
  assert.ok(run({ id: 1, role: "student" }).nexted);
  assert.ok(run({ id: 1, role: "Student " }).nexted);
  for (const role of ["admin", "module_admin", "teacher", "sub_admin"]) { const r = run({ id: 1, role }); assert.ok(!r.nexted && r.code === 403, role); }
  assert.strictEqual(run(undefined).code, 401);
});
test("the student self-service routes use it", () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
  assert.ok(!/authorize\("student"\)\s*,/.test(read("routes/eAssessments.js")));
  assert.ok(/router\.use\(protect, studentStrict\)/.test(read("routes/mainExamsStudent.js")));
  assert.ok(/const studentOnly = studentStrict;/.test(read("routes/studentCouncil.js")));
  for (const f of ["routes/attendanceCheckin.js", "routes/studentFees.js"]) assert.ok(/const student = \[auth\.protect, studentStrict\]/.test(read(f)) && /auth\.studentStrict \|\|/.test(read(f)), f);
  for (const f of ["routes/leaveOutRoutes.js", "routes/profileChangeRequests.js"]) assert.ok(!/authorize\("student"\)/.test(read(f)), f);
  assert.ok(/app\.put\("\/api\/student\/profile", protect, studentStrict,/.test(read("server.js")));
});
