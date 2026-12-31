/* Emergency leave list (health-desk logic):
   - The list is kept by accounts that can access the HEALTH RECORDS (the Sick bay page —
     canSickBay: principal, or an office account granted the "Sick bay" page), not by Sub-Admin 2.
   - Only students on the list see the special auto-approved Emergency option in their own
     account; the server refuses an emergency submission from anyone else.
   - Everyone else keeps the normal leave types (short stay / long). */
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
suite("u100EmergencyLeaveList.test.js");

const readBack = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const readFront = (rel) => fs.readFileSync(path.join(__dirname, "..", "..", "frontend/src", rel), "utf8");
const A = require("../services/care/access");

const admin = { id: 1, role: "admin" };
const nurse = { id: 3, role: "sub_admin_2", permissions: ["Sick bay"] };
const modNurse = { id: 5, role: "module_admin", permissions: ["Sick bay"] };
const officeNoHealth = { id: 2, role: "sub_admin", permissions: ["Discipline"] };
const subAdmin2Plain = { id: 6, role: "sub_admin_2" };
const teacher = { id: 7, role: "teacher" };

test("list managers = health-records (sick-bay) accounts only", () => {
  assert.strictEqual(A.canSickBay(admin), true, "admin (principal) always");
  assert.strictEqual(A.canSickBay(nurse), true, "office account with the Sick bay page");
  assert.strictEqual(A.canSickBay(modNurse), true, "module admin with the Sick bay page");
  assert.strictEqual(A.canSickBay(officeNoHealth), false, "office account without the Sick bay page");
  assert.strictEqual(A.canSickBay(subAdmin2Plain), false, "Sub-Admin 2 without the Sick bay page no longer manages the list");
  assert.strictEqual(A.canSickBay(teacher), false, "teacher never");
});

test("backend: list endpoints guarded by healthDesk; emergency refused for non-listed students", () => {
  const src = readBack("routes/leaveOutRoutes.js");
  assert(src.includes("canSickBay(req.user)"), "healthDesk guard uses canSickBay");
  assert(src.includes('router.get("/auto-approve-list", healthDesk'), "GET list -> healthDesk");
  assert(src.includes('router.post("/auto-approve-list", healthDesk'), "POST list -> healthDesk");
  assert(src.includes('router.delete("/auto-approve-list/:studentId", healthDesk'), "DELETE list -> healthDesk");
  assert(!src.includes('authorize("sub_admin_2", "admin")'), "Sub-Admin 2/Admin role guard replaced");
  assert(src.includes('type === "emergency" && !onEmergencyList'), "server refuses emergency for non-listed students");
  assert(src.includes("Emergency leave is not available on your account"), "clear refusal message");
  assert(src.includes('"/emergency-eligibility"'), "student eligibility endpoint exists");
  assert(src.includes("emergencyAutoApprove: ok"), "eligibility returns the flag the student UI needs");
});

test("frontend: health desk manages the list in Sick Bay; student sees emergency only when listed; Leave-out page no longer manages it", () => {
  const sick = readFront("pages/care/SickBay.jsx");
  assert(sick.includes("Emergency leave auto-approve list"), "Sick Bay has the emergency list panel");
  assert(sick.includes('API.post("/leave-outs/auto-approve-list"'), "Sick Bay can add students");
  assert(sick.includes("auto-approve-list/${studentId}"), "Sick Bay can remove students");
  assert(sick.includes("Emergency auto-approve"), "listed students are badged in the health records table");

  const student = readFront("pages/Student/StudentLeaveOut.jsx");
  assert(student.includes("/leave-outs/emergency-eligibility"), "student page asks about its own eligibility");
  assert(student.includes('t.value !== "emergency"'), "emergency option filtered out for non-listed students");
  assert(student.includes("Emergency leave (auto-approved)"), "listed students see the special auto-approved option");

  const adminPage = readFront("pages/LeaveOut.jsx");
  assert(!adminPage.includes("canManageAutoApprove"), "Leave-out page management flag removed");
  assert(!adminPage.includes('"/leave-outs/auto-approve-list"'), "Leave-out page no longer calls the list endpoints");
  assert(adminPage.includes("subadmin2_auto_approved"), "auto-approved badge still shown on requests");

  const guide = readFront("guides/guides.js");
  assert(guide.includes("health desk (Sick bay"), "guide points at the health desk list");
});
