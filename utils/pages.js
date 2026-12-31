/* =========================================================
   PAGE KEYS
   Canonical list of the pages a "sub_admin" account can be
   granted access to. Kept in one place so registration
   (granting access) and the route middleware (enforcing it)
   can never drift apart.

   NOTE: keep these keys in sync with
   frontend/src/permissions.js — the frontend uses the exact
   same strings so a page granted here shows up in that
   account's sidebar and routes.
========================================================= */
const PAGE_KEYS = [
  "Dashboard",
  "Students",
  "Teachers",
  "Marks",
  // "Assessments" retired (D12): the admin Assessments page was removed in commit 89b4bc8. Teachers keep
  // their own Assessments screen (role-based, not a page key). Old grants are dropped by sanitizePermissions.
  "E-Assessments",
  "Practicum",
  "Timetable",
  "Duty Roster", // premade TOD-office / teacher-on-duty roster
  "Professional Documents",
  "Registration",
  "Users",
  "Password Reset",
  "Leave-out",
  "Meals",
  "AttendanceReport",
  "Reports",
  "Graduation",
  "Notifications",
  "Student Council",
  "Gate",
  "Kitchen",
  "Profile Change Requests",
  "Website",
  "School Settings",
  "Wallet",
  "LMS",
  "Fees",
  "Invigilator",
  "Marketplace", // update 33: buy exams, assignments and question sets from Doravo contributors
  "Live Classes", // update 35: the school's live classrooms, lessons and attendance (Live Classes module)
  "Live Events", // nominated teachers/students stream events; everyone signed in can watch
  "Parents", // update 90: the parent portal — parent messages, notices to parents and portal settings
  // update 91: student care — discipline cases, private counselling notes (counsellor + principal only), the sick bay
  "Discipline",
  "Counselling",
  "Sick bay",
  // update 93: the librarian (catalogue, lend/return by QR or ISBN, lost books to fees) and the storekeeper (stores, meal cost, assets)
  "Library",
  "Stores",
  // update 95: the visitor book on its own page (reception / gate) and the ID cards module
  "Visitors",
  "ID Cards",
];

/* Keep only valid, de-duplicated page keys from whatever was submitted. */
const sanitizePermissions = (input) => {
  if (!Array.isArray(input)) return [];
  const unique = new Set(
    input.filter((p) => typeof p === "string" && PAGE_KEYS.includes(p))
  );
  return Array.from(unique);
};

module.exports = { PAGE_KEYS, sanitizePermissions };
