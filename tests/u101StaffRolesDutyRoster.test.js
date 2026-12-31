/* Premade staff account templates + teacher-held roles + duty roster.
   - Templates carry a suggested page preset inside a HARD limit (enforced server-side).
   - A teacher can hold Kitchen/Gate/TOD Office/Nurse/Counselling on their own login
     (secondaryRoles), with no separate account.
   - The roster assigns a weekly duty TEAM (rotation) and week supervisors from the
     senior teachers automatically; inside their week the TOD role appears the same day. */
process.env.DB_USER ||= "x"; process.env.DB_PASSWORD ||= "x";
process.env.DB_SERVER ||= "localhost"; process.env.DB_NAME ||= "x";
const fs = require("fs");
const path = require("path");
const { suite, test, assert } = require("./helpers/tinytest");
suite("u101StaffRolesDutyRoster.test.js");

const readBack = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const readFront = (rel) => fs.readFileSync(path.join(__dirname, "..", "..", "frontend/src", rel), "utf8");

const T = require("../utils/accountTemplates");
const S = require("../services/staffRoles/service");
const A = require("../services/care/access");

test("templates: premade five + custom/full admin, with limits", () => {
  const keys = T.TEMPLATES.map((t) => t.key);
  for (const k of ["kitchen", "gate", "tod_office", "nurse", "counselling", "custom", "full_admin", "tod"]) {
    assert(keys.includes(k), `template ${k} exists`);
  }
  assert.deepStrictEqual(T.getTemplate("nurse").suggestedPages, ["Sick bay"]);
  assert.strictEqual(T.getTemplate("tod").standalone, false, "TOD is roster-added, never a standalone login");
  assert.strictEqual(T.getTemplate("nurse").assignableOverlay, true, "nurse can sit on a teacher login");
});

test("template page limits are enforced by the sanitizer", () => {
  // A tampered request cannot smuggle pages outside the template limit.
  assert.deepStrictEqual(T.sanitizeForTemplate("nurse", ["Sick bay", "Fees", "Users"]), ["Sick bay"]);
  assert.deepStrictEqual(T.sanitizeForTemplate("kitchen", ["Meals", "Kitchen", "Counselling"]), ["Meals", "Kitchen"], "canonical page order, limit enforced");
  assert.deepStrictEqual(T.sanitizeForTemplate("gate", undefined), ["Gate", "Visitors"], "no list -> preset");
  assert.deepStrictEqual(T.overlayPagesFor("counselling", []), ["Counselling"], "empty assignment falls back to preset");
});

test("roster plan: weekly teams rotate, senior supervisors rotate, no overlap in a week", () => {
  assert.strictEqual(S.mondayOf("2026-01-04"), "2025-12-29", "Sunday belongs to the week starting the Monday before");
  assert.strictEqual(S.mondayOf("2026-01-05"), "2026-01-05", "Monday stays Monday");
  const teachers = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, name: `T${i + 1}` }));
  const plan = S.buildRosterPlan({ teachers, startMonday: "2026-01-04", weeks: 3, teamSize: 2, supervisorsPerWeek: 1 });
  assert.deepStrictEqual(plan.weeks.map((w) => w.weekStart), ["2025-12-29", "2026-01-05", "2026-01-12"]);
  assert.deepStrictEqual(plan.weeks.map((w) => w.weekEnd), ["2026-01-04", "2026-01-11", "2026-01-18"]);
  assert.deepStrictEqual(plan.weeks.map((w) => w.supervisors), [[1], [2], [1]], "senior pool (earliest teachers) rotates as supervisors");
  for (const w of plan.weeks) {
    assert.strictEqual(w.dutyTeam.length, 2);
    assert(!w.dutyTeam.some((id) => w.supervisors.includes(id)), "supervisor is not also on the duty team that week");
  }
  assert.deepStrictEqual(plan.weeks[0].dutyTeam, [2, 3]);
  assert.deepStrictEqual(plan.weeks[1].dutyTeam, [4, 5], "next team is the next teachers in rotation");
});

test("roster plan: explicit supervisor picks rotate instead of auto seniors", () => {
  const teachers = Array.from({ length: 8 }, (_, i) => ({ id: i + 1, name: `T${i + 1}` }));
  const plan = S.buildRosterPlan({ teachers, startMonday: "2026-01-05", weeks: 2, teamSize: 2, supervisorsPerWeek: 1, supervisorIds: [8, 7] });
  assert.deepStrictEqual(plan.weeks.map((w) => w.supervisors), [[8], [7]]);
});

test("teacher overlays open exactly their care sections (canSickBay / canCounsel)", () => {
  const nurseTeacher = { id: 9, role: "teacher", source: "Teachers", permissions: ["Sick bay"], secondaryRoles: ["nurse"] };
  const counsellorTeacher = { id: 10, role: "teacher", source: "Teachers", permissions: ["Counselling"], secondaryRoles: ["counselling"] };
  const plainTeacher = { id: 11, role: "teacher", source: "Teachers", permissions: [], secondaryRoles: [] };
  const nurseNoPage = { id: 12, role: "teacher", source: "Teachers", permissions: [], secondaryRoles: ["nurse"] };
  assert.strictEqual(A.canSickBay(nurseTeacher), true, "nurse overlay opens the sick bay on a teacher login");
  assert.strictEqual(A.canSickBay(counsellorTeacher), false, "counselling overlay does not open the sick bay");
  assert.strictEqual(A.canCounsel(counsellorTeacher), true, "counselling overlay opens counselling");
  assert.strictEqual(A.canSickBay(plainTeacher), false, "plain teacher: no sick bay");
  assert.strictEqual(A.canSickBay(nurseNoPage), false, "role without its page ticked stays shut");
});

test("wiring: templates on accounts, roster service + routes, TOD auto-role, teacher sections", () => {
  const reg = readBack("routes/register.js");
  assert(reg.includes("account_template") && reg.includes("sanitizeForTemplate"), "account creation stores the template and enforces its limit");
  const routes = readBack("routes/staffRoles.js");
  for (const needle of ["/teacher-roles", "/duty-roster/generate", "/duty-roster/:id", '"/me"', "/users/:id/access"]) {
    assert(routes.includes(needle), `staff-roles route ${needle}`);
  }
  const server = readBack("server.js");
  assert(server.includes('app.use("/api/staff-roles", protect'), "staff-roles mounted behind protect");
  assert(server.includes("account_template"), "/api/users returns the template");
  const schema = readBack("utils/ensureSchema.js");
  for (const needle of ["account_template", "teacher_account_roles", "duty_roster_weeks", "duty_roster_assignments"]) {
    assert(schema.includes(needle), `schema has ${needle}`);
  }
  const auth = readBack("routes/auth.js");
  assert(auth.includes("activeRolesForTeacher") && auth.includes("secondaryRoles"), "login/refresh recompute teacher roles (TOD week included)");
  const kitchen = readBack("routes/kitchen.js");
  const gate = readBack("routes/gate.js");
  assert(kitchen.includes('requirePage("Kitchen")'), "kitchen desk is page-gated (teacher Kitchen role works)");
  assert(gate.includes('requirePage("Gate")'), "gate desk is page-gated (teacher Gate role works)");

  const dutyPage = readFront("pages/DutyRoster.jsx");
  assert(dutyPage.includes("/staff-roles/duty-roster/generate"), "Duty Roster page generates rosters");
  const layout = readFront("pages/teacher/TeacherLayout.jsx");
  assert(layout.includes("Added roles") && layout.includes("/staff-roles/me"), "teacher portal gains an Added roles section, refreshed from the server");
  const app = readFront("App.jsx");
  assert(app.includes('roleKey="tod"') && app.includes('roleKey="nurse"') && app.includes('roleKey="counselling"'), "teacher role sections routed + guarded");
  const regPage = readFront("pages/RegistrationPage.jsx");
  assert(regPage.includes("Add role to a teacher") && regPage.includes("/staff-roles/teacher-roles"), "Registration can add a premade role to a teacher (no new login)");
  const users = readFront("pages/Users.jsx");
  assert(users.includes("Edit pages") && users.includes("/staff-roles/users/"), "Users can redo an account's page access");
});
