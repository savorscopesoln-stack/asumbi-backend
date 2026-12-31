/* =========================================================
   PREMADE STAFF ACCOUNT TEMPLATES
   One registry drives account creation (Registration), editing an
   existing account's page access (Users), and the extra roles a
   teacher can hold on their own teacher login. Each template has:
     - suggestedPages: the sensible starting tick-list
     - allowedPages:   the LIMIT — pages this kind of account may be
                       granted at all (the server intersects every
                       request with this list, UI or API)
   Keep keys/pages in sync with frontend/src/permissions.js.
========================================================= */
const { PAGE_KEYS } = require("./pages");

const TEMPLATES = [
  {
    key: "full_admin", label: "Full administrator",
    desc: "The school administrator: every page, every capability. Create sparingly.",
    defaultRole: "admin", suggestedPages: [], allowedPages: PAGE_KEYS,
    standalone: true, teacherOverlay: false, assignableOverlay: false,
  },
  {
    key: "custom", label: "Custom staff account",
    desc: "Start from a blank page list and tick exactly the pages this person needs.",
    defaultRole: "sub_admin", suggestedPages: [], allowedPages: PAGE_KEYS,
    standalone: true, teacherOverlay: false, assignableOverlay: false,
  },
  {
    key: "kitchen", label: "Kitchen",
    desc: "Meal-code scanning at the kitchen desk and the meals list. No approvals, no records.",
    defaultRole: "sub_admin", suggestedPages: ["Kitchen", "Meals"],
    allowedPages: ["Kitchen", "Meals", "Dashboard"],
    standalone: true, teacherOverlay: true, assignableOverlay: true, sectionPath: "/teacher/kitchen",
  },
  {
    key: "gate", label: "Gate",
    desc: "The gate desk: verify leave-out codes, pick-up checks and the visitor book.",
    defaultRole: "sub_admin", suggestedPages: ["Gate", "Visitors"],
    allowedPages: ["Gate", "Visitors", "Leave-out", "Dashboard"],
    standalone: true, teacherOverlay: true, assignableOverlay: true, sectionPath: "/teacher/gate",
  },
  {
    key: "tod_office", label: "TOD Office",
    desc: "The duty office: builds the duty roster and follows up leave-outs, gate and discipline day to day.",
    defaultRole: "sub_admin", suggestedPages: ["Duty Roster", "Discipline", "Leave-out", "Gate", "Visitors"],
    allowedPages: ["Duty Roster", "Discipline", "Leave-out", "Gate", "Visitors", "Notifications", "Dashboard", "Students"],
    standalone: true, teacherOverlay: true, assignableOverlay: true, sectionPath: "/teacher/duty-office",
  },
  {
    key: "tod", label: "Teacher on Duty (TOD)",
    desc: "Added automatically to a teacher's own login for the week they are on duty (see Duty Roster).",
    defaultRole: "sub_admin", suggestedPages: ["Duty Roster", "Discipline"],
    allowedPages: ["Duty Roster", "Discipline", "Leave-out", "Gate", "Notifications", "Dashboard"],
    standalone: false, teacherOverlay: true, assignableOverlay: false, sectionPath: "/teacher/duty",
  },
  {
    key: "nurse", label: "School Nurse",
    desc: "The sick bay and health records: visits, discharge, allergies and conditions.",
    defaultRole: "sub_admin", suggestedPages: ["Sick bay"],
    allowedPages: ["Sick bay", "Dashboard", "Students"],
    standalone: true, teacherOverlay: true, assignableOverlay: true, sectionPath: "/teacher/sick-bay",
  },
  {
    key: "counselling", label: "Guidance & Counselling",
    desc: "Private counselling notes and referrals. Nothing else — these notes stay private.",
    defaultRole: "sub_admin", suggestedPages: ["Counselling"],
    allowedPages: ["Counselling", "Discipline", "Dashboard", "Students"],
    standalone: true, teacherOverlay: true, assignableOverlay: true, sectionPath: "/teacher/counselling",
  },
  {
    key: "accountant", label: "Accountant / Bursar",
    desc: "Fees and the school wallet: billing, balances and reports. No records editing.",
    defaultRole: "sub_admin", suggestedPages: ["Fees", "Wallet"],
    allowedPages: ["Fees", "Wallet", "Reports", "Dashboard", "Students"],
    standalone: true, teacherOverlay: false, assignableOverlay: false,
  },
  {
    key: "librarian", label: "Librarian",
    desc: "The library: catalogue, lend and return by QR or ISBN, lost-book fees.",
    defaultRole: "sub_admin", suggestedPages: ["Library"],
    allowedPages: ["Library", "Dashboard", "Students"],
    standalone: true, teacherOverlay: true, assignableOverlay: true, sectionPath: "/teacher/library",
  },
  {
    key: "storekeeper", label: "Storekeeper",
    desc: "Stores and stock: school property, meal costs and assets.",
    defaultRole: "sub_admin", suggestedPages: ["Stores"],
    allowedPages: ["Stores", "Dashboard"],
    standalone: true, teacherOverlay: true, assignableOverlay: true, sectionPath: "/teacher/stores",
  },
  {
    key: "receptionist", label: "Receptionist / Front office",
    desc: "The front desk: visitor book, parent messages and school notices.",
    defaultRole: "sub_admin", suggestedPages: ["Visitors", "Notifications"],
    allowedPages: ["Visitors", "Notifications", "Parents", "Dashboard", "Students", "ID Cards"],
    standalone: true, teacherOverlay: false, assignableOverlay: false,
  },
  {
    key: "exam_officer", label: "Examinations officer",
    desc: "Exams and the exam timetable: e-assessments, exam mode, invigilation and results.",
    defaultRole: "sub_admin", suggestedPages: ["E-Assessments", "Timetable"],
    allowedPages: ["E-Assessments", "Timetable", "Marks", "Invigilator", "Dashboard", "Students"],
    standalone: true, teacherOverlay: false, assignableOverlay: false,
  },
  {
    key: "timetabler", label: "Timetabler",
    desc: "Builds and publishes the school timetable.",
    defaultRole: "sub_admin", suggestedPages: ["Timetable"],
    allowedPages: ["Timetable", "Dashboard", "Teachers", "Students"],
    standalone: true, teacherOverlay: false, assignableOverlay: false,
  },
  {
    key: "boarding_master", label: "Boarding master",
    desc: "Boarding and dormitories: leave-outs, meals, and who is in or out of school.",
    defaultRole: "sub_admin", suggestedPages: ["Leave-out", "Meals"],
    allowedPages: ["Leave-out", "Meals", "Kitchen", "Gate", "Notifications", "Dashboard", "Students"],
    standalone: true, teacherOverlay: true, assignableOverlay: true,
  },
  {
    key: "broadcaster", label: "Broadcaster (live events)",
    desc: "Can go live and stream school events into Doravo. Given to a teacher's own login or by nominating a student — never a separate password account.",
    defaultRole: "sub_admin", suggestedPages: ["Live Events"],
    allowedPages: ["Live Events", "Notifications", "Dashboard"],
    standalone: false, teacherOverlay: true, assignableOverlay: true, sectionPath: "/teacher/live-events",
  },
];

const byKey = new Map(TEMPLATES.map((t) => [t.key, t]));
const getTemplate = (key) => byKey.get(String(key || "").trim().toLowerCase()) || null;
const templateLabel = (key) => (getTemplate(key) || {}).label || null;

/* The pages a template may actually be granted: the request intersected
   with the template's allowed limit (and the global page list), in
   canonical page order. No array supplied -> the suggested preset. */
function sanitizeForTemplate(key, pages) {
  const t = getTemplate(key);
  const allowed = new Set(t ? t.allowedPages : PAGE_KEYS);
  const input = Array.isArray(pages) ? pages : (t ? t.suggestedPages : []);
  const wanted = new Set(input.filter((p) => typeof p === "string" && allowed.has(p) && PAGE_KEYS.includes(p)));
  return PAGE_KEYS.filter((p) => wanted.has(p));
}

/* Effective pages for a teacher-account-role assignment: like above, but
   an empty tick-list falls back to the preset so an assignment always
   opens something. */
function overlayPagesFor(key, pages) {
  const out = sanitizeForTemplate(key, pages);
  if (out.length) return out;
  const t = getTemplate(key);
  return t ? sanitizeForTemplate(key, t.suggestedPages) : [];
}

module.exports = { TEMPLATES, getTemplate, templateLabel, sanitizeForTemplate, overlayPagesFor };
