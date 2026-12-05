/* =========================================================================
   MODULE REGISTRY  (one list; menus, page locks, API gates and plans read it)

   Doravo is sold as Core + separately licensed modules (MODULES.md, decisions M1–M10):
     core        always on: people, academics & report cards (M2), notifications, SMS with a quota (M9)
     exams       Examinations: E-Assessments, Main Examinations, Marking Board, Examination Wallet
                 add-ons: exams_ai (AI Marking), exams_offline (Secure Offline Exams + Invigilation) (M3)
     lms         Learning (LMS) with its own tiers/add-ons (unchanged; fails CLOSED as before)
     attendance  Attendance (register, report, QR / passcode check-in)
     fees        Fees & Finance (fee LOCKS stay separate and are NOT switched off with it, M7)
     boarding    Boarding & Welfare (leave-out, gate, meals, kitchen)
     council     Student Council (M4)
     practicum   Practicum (M4)
     website     School Website (admin editing; the public site keeps working)
     timetable   Timetabling: class timetable generator, course bulletin + registration, paper exam timetable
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
  },
  fees: {
    label: "Fees & Finance",
    desc: "Fee structures, invoices, M-Pesa / card payments, receipts and statements.",
    defaultOn: true,
    tiers: { base: [] },
    addons: [],
    pages: { admin: ["Fees"], student: ["/student/fees"] },
  },
  boarding: {
    label: "Boarding & Welfare",
    desc: "Leave-out requests, gate passes, meals and the kitchen.",
    defaultOn: true,
    tiers: { base: [] },
    addons: [],
    pages: { admin: ["Leave-out", "Gate", "Meals", "Kitchen"], student: ["/student/meals", "/student/leave"] },
  },
  council: {
    label: "Voting",
    desc: "Student elections: applications, voting with live view, voter conditions and blacklist, results.",
    defaultOn: true,
    tiers: { base: [] },
    addons: [],
    pages: { admin: ["Student Council"], student: ["/student/council"] },
  },
  practicum: {
    label: "Practicum",
    desc: "Teaching practice and attachment: assignments and assessments.",
    defaultOn: true,
    tiers: { base: [] },
    addons: [],
    pages: { admin: ["Practicum"], teacher: ["/teacher/practicum"] },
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
  },
  website: {
    label: "School Website",
    desc: "Edit the school's public website content.",
    defaultOn: true,
    tiers: { base: [] },
    addons: [],
    pages: { admin: ["Website"] },
  },
};

/* Bundled plans (M10). Applying a plan writes one row per module; Finance can still adjust single modules
   afterwards ("Custom"). smsMonthlyQuota: SMS messages per calendar month (M9); null = no limit. */
const PLANS = {
  basic: {
    label: "Basic",
    desc: "Core (students, staff, academics and report cards, notifications) plus Attendance, Fees and the interactive guides.",
    modules: { attendance: {}, fees: {}, guides: {} },
    smsMonthlyQuota: 1000,
  },
  standard: {
    label: "Standard",
    desc: "Basic plus Examinations, Learning (LMS base), Boarding & Welfare, Timetabling, Voting and the Website.",
    modules: { attendance: {}, fees: {}, guides: {}, exams: {}, lms: { tier: "base" }, boarding: {}, council: {}, website: {}, timetable: {} },
    smsMonthlyQuota: 5000,
  },
  premium: {
    label: "Premium",
    desc: "Everything: Standard plus AI Marking, Secure Offline Exams, Practicum and LMS standard with all add-ons.",
    modules: {
      attendance: {}, fees: {}, guides: {}, boarding: {}, council: {}, website: {}, practicum: {}, timetable: {},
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

module.exports = { MODULE_DEFS, PLANS, unlicensedPages, moduleForPage };
