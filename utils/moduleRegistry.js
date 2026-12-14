/* =========================================================================
   MODULE REGISTRY  (one list; menus, page locks, API gates and plans read it)

   Doravo is sold as Core + separately licensed modules (MODULES.md, decisions M1–M10):
     core        always on: people, notifications, settings, SMS with a quota (M9); academics left Core in update 95
     exams       Examinations: E-Assessments, Main Examinations, Marking Board, Examination Wallet
                 add-ons: exams_ai (AI Marking), exams_offline (Secure Offline Exams + Invigilation) (M3)
     lms         Learning (LMS) with its own tiers/add-ons (unchanged; fails CLOSED as before)
     attendance  Attendance (register, report, QR / passcode check-in)
     fees        Fees & Finance (fee LOCKS stay separate and are NOT switched off with it, M7)
     boarding    Boarding & Welfare (leave-out, gate, meals, kitchen)
     council     Student Council (M4)
     practicum   Practicum (M4)
     website     School Website (admin editing; the public site keeps working)
     academics   update 95: Academics & report cards (left Core so a school can buy a single module)
     parents     update 95: Parent portal        care      Student care (discipline, counselling, sick bay)
     library     update 95: Library              stores    Stores & assets
     visitors    update 95: Visitor book         idcards   ID cards (designs, printing, QR verification)
     timetable   Timetabling: class timetable generator, course bulletin + registration, paper exam timetable
     live        Live Classes (update 35): sold separately, defaultOn false (fails closed). Public classes sold by
                 creators do not need it; school classrooms do.
     guides      Interactive guides (update 11 / 12): the Guides button, the Guides pages and the Show me / Guide me
                 walk-throughs. In every plan and on by default; Finance can switch it off for one school.
                 No API to gate (the guides live in the frontend): the switch reaches the app through
                 GET /api/tenant/modules (useModules) and the student/teacher Guides pages below.

   `defaultOn: true` = a school with no row for that module has it ON (M5: every existing school keeps every
   page on deploy day; Finance then switches modules off per school or applies a plan). A read error also keeps
   these modules on: before licensing they had no gate at all, so a database hiccup must not lock a school
   out of attendance or fees. LMS keeps its original fail-closed rule.

   Page keys: admin = utils/pages.js keys; student/teacher = portal routes (same keys tenant_page_access uses).
   Keep in sync with frontend/src/modules.js.

   FEATURES (update 13): every module's pages are split into features that Finance can switch off one by
   one while the rest of the module keeps running (e.g. Boarding: Leave-outs, Gate, Meal cards, Kitchen).
     key, label, desc   shown in Finance -> Modules & plan under the module
     pages              the pages that make up the feature; switching it off switches these pages off for
                        that school (stored in tenant_page_access, so menus, links and Portal pages follow)
     api                API mounts that belong only to this feature: blocked with 403 FEATURE_OFF while it is
                        off (middleware/featureGate.js). Features whose data other pages also read have none:
                        their screens are hidden and blocked by link, their data stays readable.
     offNote            what else stops, shown before Finance confirms
   Every page of a module is in exactly one of its features (tests/modules.test.js).
========================================================================= */

const MODULE_DEFS = {
  core: {
    label: "Core",
    desc: "People, academics and report cards, notifications, school settings. Always included.",
    always: true,
    tiers: { base: [] },
    addons: [],
    pages: {},
  },
  exams: {
    label: "Examinations",
    desc: "E-Assessments, Main Examinations, Marking Board and the Examination Wallet.",
    defaultOn: true,
    tiers: { base: ["exams_core"] },
    addons: ["exams_ai", "exams_offline"],
    addonLabels: { exams_ai: "AI Marking", exams_offline: "Secure Offline Exams and Invigilation" },
    pages: {
      admin: ["E-Assessments", "Wallet", "Invigilator"],
      student: ["/student/e-assessments", "/student/results", "/student/timetable"],
      teacher: ["/teacher/e-assessments", "/teacher/marking-leaderboard", "/teacher/exam-room"],
    },
    // Pages that also need an add-on.
    flagPages: { exams_offline: { admin: ["Invigilator"], teacher: ["/teacher/exam-room"] } },
    features: [
      { key: "online", label: "Online exams and main examinations", desc: "E-Assessments and main examinations for admins, teachers and students.",
        pages: { admin: ["E-Assessments"], student: ["/student/e-assessments"], teacher: ["/teacher/e-assessments"] },
        offNote: "Report cards that take marks from a main examination keep their saved marks, but no new exams can be set or sat." },
      { key: "results", label: "Student results summary", desc: "The students' results summary page.", pages: { student: ["/student/results"] } },
      { key: "exam-timetable", label: "Student exam timetable", desc: "The students' exam timetable page.", pages: { student: ["/student/timetable"] } },
      { key: "marking-board", label: "Marking board", desc: "The teachers' marking board.", pages: { teacher: ["/teacher/marking-leaderboard"] } },
      { key: "wallet", label: "Examination wallet", desc: "Exam and AI-marking credits for the school.", pages: { admin: ["Wallet"] } },
      { key: "invigilation", label: "Invigilation and exam rooms", desc: "Invigilation for admins and the teachers' exam room (also needs Secure Offline Exams).",
        pages: { admin: ["Invigilator"], teacher: ["/teacher/exam-room"] } },
    ],
  },
  lms: {
    label: "Learning (LMS)",
    desc: "Courses, lessons, assignments, quizzes, gradebook, planner and announcements.",
    defaultOn: false,
    tiers: {
      base: ["lms_core", "lms_assignments", "lms_quizzes", "lms_gradebook"],
      standard: ["lms_core", "lms_assignments", "lms_quizzes", "lms_gradebook",
        "lms_discussions", "lms_paths", "lms_competency", "lms_analytics"],
    },
    addons: ["lms_offline", "lms_guardian", "lms_live", "lms_scorm"],
    addonLabels: { lms_offline: "Offline use", lms_guardian: "Guardian view", lms_live: "Live classes", lms_scorm: "SCORM packages" },
    pages: {
      admin: ["LMS"],
      student: ["/student/learning", "/student/planner", "/student/announcements", "/student/courses"],
      teacher: ["/teacher/courses"],
    },
    features: [
      { key: "courses", label: "Courses and lessons", desc: "LMS administration, the teachers' courses and the students' learning pages.",
        pages: { admin: ["LMS"], student: ["/student/learning", "/student/courses"], teacher: ["/teacher/courses"] } },
      { key: "planner", label: "Student planner", desc: "The students' planner of due work.", pages: { student: ["/student/planner"] } },
      { key: "announcements", label: "Course announcements", desc: "The students' announcements page.", pages: { student: ["/student/announcements"] } },
    ],
  },
  attendance: {
    label: "Attendance",
    desc: "Class register, attendance report and QR / passcode check-in.",
    defaultOn: true,
    tiers: { base: [] },
    addons: [],
    pages: {
      admin: ["AttendanceReport"],
      student: ["/student/attendance"],
      teacher: ["/teacher/attendance", "/teacher/attendance-report", "/teacher/attendance-checkin"],
    },
    features: [
      { key: "register", label: "Class register", desc: "Teachers take the daily register.", pages: { teacher: ["/teacher/attendance"] },
        offNote: "No new registers are taken, so attendance reports stop growing." },
      { key: "reports", label: "Attendance reports", desc: "Attendance report for admins and teachers.", pages: { admin: ["AttendanceReport"], teacher: ["/teacher/attendance-report"] } },
      { key: "checkin", label: "QR and passcode check-in", desc: "Students check in by QR code or passcode.", pages: { teacher: ["/teacher/attendance-checkin"] } },
      { key: "student-view", label: "Student attendance page", desc: "Students see their own attendance.", pages: { student: ["/student/attendance"] } },
    ],
  },
  fees: {
    label: "Fees & Finance",
    desc: "Fee structures, invoices, M-Pesa / card payments, receipts and statements.",
    defaultOn: true,
    tiers: { base: [] },
    addons: [],
    pages: { admin: ["Fees"], student: ["/student/fees"] },
    features: [
      { key: "admin", label: "Fees administration", desc: "Fee structures, billing, payments, statements and fee locks for the school office.", pages: { admin: ["Fees"] } },
      { key: "student", label: "Student fees and online payment", desc: "Students see their fee statement and pay online.", pages: { student: ["/student/fees"] } },
    ],
  },
  boarding: {
    label: "Boarding & Welfare",
    desc: "Leave-out requests, gate passes, meals and the kitchen.",
    defaultOn: true,
    tiers: { base: [] },
    addons: [],
    pages: { admin: ["Leave-out", "Gate", "Meals", "Kitchen"], student: ["/student/meals", "/student/leave"] },
    features: [
      { key: "leave", label: "Leave-outs", desc: "Students ask for leave; staff approve it and give leave.",
        pages: { admin: ["Leave-out"], student: ["/student/leave"] }, api: ["/api/leave-outs"],
        offNote: "Students can't ask for leave and staff can't approve it. The gate still checks codes approved before." },
      { key: "gate", label: "Gate", desc: "Gate staff check leave-out codes and record students going out and coming back.",
        pages: { admin: ["Gate"] }, api: ["/api/gate"],
        offNote: "Nobody can check leave-out codes at the gate, and gate movements are no longer recorded." },
      { key: "meals", label: "Meal cards", desc: "Meal cards, meals left and the students' daily meal codes.",
        pages: { admin: ["Meals"], student: ["/student/meals"] }, api: ["/api/meals"],
        offNote: "Students lose their meal card and daily meal codes, so the kitchen has no new codes to serve." },
      { key: "kitchen", label: "Kitchen", desc: "Kitchen staff serve meals by meal code.",
        pages: { admin: ["Kitchen"] }, api: ["/api/kitchen"],
        offNote: "Meals can no longer be served by code; meal cards keep their balance." },
    ],
  },
  council: {
    label: "Voting",
    desc: "Student elections: applications, voting with live view, voter conditions and blacklist, results.",
    defaultOn: true,
    tiers: { base: [] },
    addons: [],
    pages: { admin: ["Student Council"], student: ["/student/council"] },
    features: [
      { key: "admin", label: "Election administration", desc: "Create elections, check applications and see results.", pages: { admin: ["Student Council"] } },
      { key: "voting", label: "Student voting", desc: "Students apply, vote and see results.", pages: { student: ["/student/council"] }, offNote: "Students cannot apply, vote or see results until it is switched on again." },
    ],
  },
  practicum: {
    label: "Practicum",
    desc: "Teaching practice and attachment: assignments and assessments.",
    defaultOn: true,
    tiers: { base: [] },
    addons: [],
    pages: { admin: ["Practicum"], teacher: ["/teacher/practicum"] },
    features: [
      { key: "admin", label: "Practicum administration", desc: "Regions, schools, placements and supervisors.", pages: { admin: ["Practicum"] } },
      { key: "teacher", label: "Supervisor assessments", desc: "Supervisors score their own trainees.", pages: { teacher: ["/teacher/practicum"] } },
    ],
  },
  timetable: {
    label: "Timetabling",
    desc: "Class timetable generator, course bulletin with student registration, paper examination timetable.",
    defaultOn: true,
    tiers: { base: [] },
    addons: [],
    pages: {
      admin: ["Timetable"],
      student: ["/student/my-timetable", "/student/course-registration"],
      teacher: ["/teacher/timetable"],
    },
    features: [
      { key: "timetables", label: "Class timetables", desc: "Timetable generator, course bulletin and the exam timetable, and everyone's own timetable.",
        pages: { admin: ["Timetable"], student: ["/student/my-timetable"], teacher: ["/teacher/timetable"] } },
      { key: "registration", label: "Course registration", desc: "Students register for courses from the bulletin.", pages: { student: ["/student/course-registration"] } },
    ],
  },
  live: {
    label: "Live Classes",
    desc: "Teach online: classrooms, live video and screen sharing, shared notes and whiteboard, chat, polls, hand-raising and automatic attendance. Sold separately (not part of Core or any plan).",
    soldSeparately: true, // not in any plan: a school buys it on its own (Finance → Modules & plan)
    defaultOn: false, // a school without a row does NOT have it (fails closed like the LMS) — Finance switches it on when the school buys it
    tiers: { base: ["live_core"] },
    addons: [],
    pages: { admin: ["Live Classes"], student: ["/student/live"], teacher: ["/teacher/live"] },
    features: [
      { key: "teach", label: "Teaching live", desc: "Teachers create classrooms and teach live; the office sees lessons and attendance.",
        pages: { admin: ["Live Classes"], teacher: ["/teacher/live"] },
        offNote: "Teachers can no longer start lessons for the school. Public classes they sell through a Doravo creator account are not affected." },
      { key: "learn", label: "Students joining live lessons", desc: "Students see their live lessons and join them.", pages: { student: ["/student/live"] } },
    ],
  },
  guides: {
    label: "Interactive guides",
    desc: "The Guides button and the Show me / Guide me walk-throughs that show staff, teachers and students each task on the real screens. In every plan.",
    defaultOn: true,
    tiers: { base: [] },
    addons: [],
    // The admin Guides page is open to every staff account, so it is not a sub-admin page key (utils/pages.js);
    // the admin portal reads the switch from useModules instead.
    pages: { student: ["/student/guides"], teacher: ["/teacher/guides"] },
    features: [
      { key: "student", label: "Student guides", desc: "Guides in the student portal.", pages: { student: ["/student/guides"] } },
      { key: "teacher", label: "Teacher guides", desc: "Guides in the teacher portal.", pages: { teacher: ["/teacher/guides"] } },
    ],
  },
  website: {
    label: "School Website",
    desc: "Edit the school's public website content.",
    defaultOn: true,
    tiers: { base: [] },
    addons: [],
    pages: { admin: ["Website"] },
    features: [
      { key: "editor", label: "Website editor", desc: "Edit the school's public website.", pages: { admin: ["Website"] } },
    ],
  },
  /* update 95: every module can be licensed on its own, and a school can buy just one ("stand-alone": core basics
     plus that module). Academics and report cards left Core for that, so a one-module school (e.g. ID cards only)
     sees nothing else. All of these are defaultOn: a school with no row keeps every page it had (M5). */
  academics: {
    label: "Academics & report cards",
    desc: "Marks entry, report cards, report centre, competencies, CBET mark sheet and professional documents (schemes, lesson plans, records of work).",
    defaultOn: true,
    tiers: { base: [] },
    addons: [],
    pages: {
      admin: ["Marks", "Reports", "Professional Documents"],
      student: ["/student/marks", "/student/report"],
      teacher: ["/teacher/marks", "/teacher/assessments", "/teacher/reports", "/teacher/competencies", "/teacher/cbet-marks", "/teacher/professional-documents"],
    },
    features: [
      { key: "marks", label: "Marks and report cards", desc: "Marks entry, report cards, the report centre, competencies and the CBET mark sheet.",
        pages: { admin: ["Marks", "Reports"], student: ["/student/marks", "/student/report"], teacher: ["/teacher/marks", "/teacher/assessments", "/teacher/reports", "/teacher/competencies", "/teacher/cbet-marks"] },
        offNote: "Teachers cannot enter marks and students lose their marks and report cards. Marks already entered are kept." },
      { key: "profdocs", label: "Professional documents", desc: "Schemes of work, lesson plans and records of work, with the review queue.",
        pages: { admin: ["Professional Documents"], teacher: ["/teacher/professional-documents"] }, api: ["/api/prof-docs"] },
    ],
  },
  parents: {
    label: "Parent portal",
    desc: "Parents sign in with their phone: fees, results, leave, conduct and health, notices and messages to the school.",
    defaultOn: true,
    tiers: { base: [] },
    addons: [],
    pages: { admin: ["Parents"], teacher: ["/teacher/parent-messages"] },
    features: [
      { key: "portal", label: "Parent portal and messages", desc: "The Parents page, the parent portal and messages from parents to the class teacher.",
        pages: { admin: ["Parents"], teacher: ["/teacher/parent-messages"] }, api: ["/api/parent-office"],
        offNote: "Parents can no longer sign in, and long-stay leave no longer waits for a parent." },
    ],
  },
  care: {
    label: "Student care",
    desc: "Discipline cases and suspensions, private counselling notes and the sick bay with health records.",
    defaultOn: true,
    tiers: { base: [] },
    addons: [],
    pages: { admin: ["Discipline", "Counselling", "Sick bay"], teacher: ["/teacher/discipline"] },
    features: [
      { key: "discipline", label: "Discipline", desc: "Incidents, actions and suspensions; class teachers and invigilators record cases.",
        pages: { admin: ["Discipline"], teacher: ["/teacher/discipline"] } },
      { key: "counselling", label: "Counselling", desc: "Private counselling notes for the counsellor and the principal.", pages: { admin: ["Counselling"] } },
      { key: "sickbay", label: "Sick bay", desc: "Clinic visits, health records, allergies and hospital referrals.", pages: { admin: ["Sick bay"] },
        offNote: "Sick bay visits can no longer be recorded. Allergy warnings already saved still show in the kitchen." },
    ],
  },
  library: {
    label: "Library",
    desc: "Book catalogue with QR stickers, lend and return by scan, overdue lists, lost books charged to fees, graduation clearance.",
    defaultOn: true,
    tiers: { base: [] },
    addons: [],
    pages: { admin: ["Library"], student: ["/student/library"], teacher: ["/teacher/library"] },
    features: [
      { key: "library", label: "Library", desc: "The librarian's Library page.", pages: { admin: ["Library"] }, api: ["/api/library"] },
      // update 99: free online story books, activities, past papers and open textbooks for teachers and students
      { key: "shelf", label: "Free resources", desc: "Teachers and students open free online books, activities and past papers picked for the school type.", pages: { student: ["/student/library"], teacher: ["/teacher/library"] }, api: ["/api/library-shelf"] },
    ],
  },
  stores: {
    label: "Stores & assets",
    desc: "Deliveries, issues to the kitchen and departments, stock counts, meal cost per student and the asset register.",
    defaultOn: true,
    tiers: { base: [] },
    addons: [],
    pages: { admin: ["Stores"] },
    features: [
      { key: "stores", label: "Stores & assets", desc: "The storekeeper's Stores page.", pages: { admin: ["Stores"] }, api: ["/api/stores"] },
    ],
  },
  visitors: {
    label: "Visitor book",
    desc: "Sign visitors in and out at the gate or reception, see who is still on site and print the day's list.",
    defaultOn: true,
    tiers: { base: [] },
    addons: [],
    pages: { admin: ["Visitors"] },
    features: [
      { key: "visitors", label: "Visitor book", desc: "The Visitors page (and the visitor book in the Gate page).", pages: { admin: ["Visitors"] }, api: ["/api/visitors"],
        offNote: "Visitors can no longer be signed in. The visitor records are kept." },
    ],
  },
  idcards: {
    label: "ID cards",
    desc: "Student and staff ID cards: over 100 designs, details from the system or typed in, QR verification, PVC printer and A4 sheets.",
    defaultOn: true,
    tiers: { base: [] },
    addons: [],
    pages: { admin: ["ID Cards"] },
    features: [
      { key: "cards", label: "ID cards", desc: "Design, print, reissue and cancel ID cards.", pages: { admin: ["ID Cards"] }, api: ["/api/id-cards"],
        offNote: "No new cards can be printed. Cards already printed still verify by their QR code." },
    ],
  },
};

/* Bundled plans (M10). Applying a plan writes one row per module; Finance can still adjust single modules
   afterwards ("Custom"). smsMonthlyQuota: SMS messages per calendar month (M9); null = no limit. */
const PLANS = {
  basic: {
    label: "Basic",
    desc: "Core (students, staff, notifications) plus Academics and report cards, Attendance, Fees and the interactive guides.",
    modules: { academics: {}, attendance: {}, fees: {}, guides: {} },
    smsMonthlyQuota: 1000,
  },
  standard: {
    label: "Standard",
    desc: "Basic plus Examinations, Learning (LMS base), Boarding & Welfare, Timetabling, Voting, the Website, the Parent portal, Student care and the Visitor book.",
    modules: { academics: {}, attendance: {}, fees: {}, guides: {}, exams: {}, lms: { tier: "base" }, boarding: {}, council: {}, website: {}, timetable: {},
      parents: {}, care: {}, visitors: {} },
    smsMonthlyQuota: 5000,
  },
  premium: {
    label: "Premium",
    desc: "Everything: Standard plus AI Marking, Secure Offline Exams, Practicum, LMS standard with all add-ons, the Library, Stores & assets and ID cards.",
    modules: {
      attendance: {}, fees: {}, guides: {}, boarding: {}, council: {}, website: {}, practicum: {}, timetable: {},
      academics: {}, parents: {}, care: {}, library: {}, stores: {}, visitors: {}, idcards: {},
      exams: { addons: ["exams_ai", "exams_offline"] },
      lms: { tier: "standard", addons: ["lms_offline", "lms_guardian", "lms_live", "lms_scorm"] },
    },
    smsMonthlyQuota: 20000,
  },
};

const PORTALS = ["admin", "student", "teacher"];

/* Pure: which pages are unavailable because their module (or add-on) is not licensed.
   statuses = { moduleKey: { enabled, flags } } with defaults already applied. */
function unlicensedPages(statuses) {
  const out = { admin: [], student: [], teacher: [] };
  for (const [key, def] of Object.entries(MODULE_DEFS)) {
    if (def.always) continue;
    const st = statuses[key] || { enabled: false, flags: [] };
    if (!st.enabled) {
      for (const p of PORTALS) out[p].push(...((def.pages || {})[p] || []));
      continue;
    }
    for (const [flag, pages] of Object.entries(def.flagPages || {})) {
      if (!(st.flags || []).includes(flag)) for (const p of PORTALS) out[p].push(...(pages[p] || []));
    }
  }
  for (const p of PORTALS) out[p] = [...new Set(out[p])];
  return out;
}

/* Pure: which module (if any) a page belongs to. */
function moduleForPage(portal, pageKey) {
  for (const [key, def] of Object.entries(MODULE_DEFS)) {
    if (((def.pages || {})[portal] || []).includes(pageKey)) return key;
  }
  return null;
}

/* ---- features (update 13) ---- */
const PORTAL_LIST = ["admin", "student", "teacher"];
const featuresOf = (moduleKey) => (MODULE_DEFS[moduleKey] && MODULE_DEFS[moduleKey].features) || [];
function findFeature(moduleKey, featureKey) {
  return featuresOf(moduleKey).find((f) => f.key === featureKey) || null;
}
/* Pure: [{ portal, key }] for every page of a feature. */
function featurePages(feature) {
  const out = [];
  for (const p of PORTAL_LIST) for (const k of ((feature && feature.pages) || {})[p] || []) out.push({ portal: p, key: k });
  return out;
}
/* Pure: "on" | "off" | "partly" from Finance's switched-off pages ({ admin: [...], student: [...], teacher: [...] }).
   off = every page of the feature is switched off; partly = some (switched one by one in Page access). */
function featureState(feature, financeOff) {
  const pages = featurePages(feature);
  const offCount = pages.filter(({ portal, key }) => ((financeOff || {})[portal] || []).includes(key)).length;
  if (!pages.length || offCount === 0) return "on";
  return offCount === pages.length ? "off" : "partly";
}
/* Pure: { moduleKey: { featureKey: state } } for every module that has features. */
function featureStates(financeOff) {
  const out = {};
  for (const key of Object.keys(MODULE_DEFS)) {
    const list = featuresOf(key);
    if (list.length) out[key] = Object.fromEntries(list.map((f) => [f.key, featureState(f, financeOff)]));
  }
  return out;
}
/* Pure: the feature that owns an API mount ("/api/gate"), if any. */
function featureForApi(mount) {
  for (const [moduleKey, def] of Object.entries(MODULE_DEFS)) {
    for (const f of def.features || []) if ((f.api || []).includes(mount)) return { moduleKey, feature: f };
  }
  return null;
}

module.exports = { MODULE_DEFS, PLANS, unlicensedPages, moduleForPage, featuresOf, findFeature, featurePages, featureState, featureStates, featureForApi };
