/* =========================================================================
   PROFESSIONAL DOCUMENTS: FORMATS PER INSTITUTION TYPE (update 27)
   Schemes of work, lesson plans and records of work in the layout each kind of
   school is inspected against. Pure data + helpers, no database access.

     cbe        Primary, Junior and Senior School: KICD CBE formats (scheme columns as in the
                KICD facilitator manual: Week, Lesson, Strand, Sub strand, Specific learning
                outcomes, Key inquiry question, Learning experiences, Learning resources,
                Assessment, Reflection; lesson plan with introduction, development, conclusion)
     dte        Teacher Training College (Diploma in Teacher Education): the same CBE layout,
                worded for tutors and teacher trainees
     cbet       TVET (CDACC competency-based): learning plan (Session no., Session title, Learning
                outcome, Trainer / Trainee activities, Resources, Learning checks, Reflections),
                session plan (KSTVET: introduction, session delivery, review, follow-up), record of work
     knec       Technical Training Institute (KNEC modular) and 8-4-4 style: Topic / Sub-topic,
                Objectives, Teaching and learning activities, Resources, References, Remarks
     cambridge  Cambridge: medium-term plan with learning-objective codes; short-term (lesson) plan
                with starter, main activities and plenary
     edexcel    Pearson Edexcel: specification references, outcomes, activities, differentiation
     ib         IB: unit planner (key and related concepts, global context, statement of inquiry,
                inquiry questions, ATL), weekly overview and lesson plan
     american   American: pacing guide with standards, SWBAT objectives; lesson plan (warm-up,
                I do / We do / You do, closure and exit ticket)

   Every document stores its rows with the canonical keys of the generator
   (week, lesson, strand, subStrand, slo, exp, kiq, resources, assessment, reflection, ...);
   a format only decides the labels, the order, and a few extra columns.
========================================================================= */

const C = (key, label, width = 10, extra = {}) => ({ key, label, width, ...extra });

// Lesson-plan fields shared by most formats
const F = (key, label, extra = {}) => ({ key, label, ...extra });

const CBE_SCHEME = [
  C("week", "Week", 4), C("lesson", "Lesson", 4), C("strand", "Strand", 10), C("subStrand", "Sub strand", 11),
  C("slo", "Specific learning outcomes", 22, { list: true }), C("kiq", "Key inquiry question(s)", 12, { list: true }),
  C("exp", "Learning experiences", 22, { list: true }), C("resources", "Learning resources", 12),
  C("assessment", "Assessment", 10), C("reflection", "Reflection", 9),
];
const CBE_RECORD = [
  C("week", "Week", 5), C("date", "Date", 8, { date: true }), C("lesson", "Lesson", 5), C("strand", "Strand", 14),
  C("subStrand", "Sub strand", 14), C("workDone", "Work covered", 30), C("reflection", "Reflection", 18), C("sign", "Sign", 6, { sign: true }),
];
const CBE_LESSON = {
  fields: [F("date", "Date", { date: true }), F("time", "Time"), F("rollBoys", "Boys", { short: true }), F("rollGirls", "Girls", { short: true }), F("strand", "Strand"), F("subStrand", "Sub strand")],
  sections: [
    F("slo", "Specific learning outcomes", { hint: "By the end of the lesson, the learner should be able to:", list: true }),
    F("kiq", "Key inquiry question(s)", { list: true }),
    // update 38: ASK, at least one Knowledge, one Skill and one Attitude experience in every lesson
    F("exp", "Suggested learning experiences", { list: true }),
    F("resources", "Learning resources"),
    F("organisation", "Organisation of learning", { hint: "Individual, pairs or groups; where the lesson takes place." }),
    F("competencies", "Core competencies", { list: true }), F("values", "Values", { list: true }), F("pcis", "Pertinent and contemporary issues", { list: true }),
    F("links", "Link to other learning areas", { list: true }),
  ],
  steps: { label: "Lesson procedure", columns: [C("stage", "Stage", 14), C("time", "Time", 7), C("activity", "Activities", 60)],
    defaults: [{ stage: "Introduction", time: "5 min" }, { stage: "Lesson development: Step 1", time: "10 min" }, { stage: "Step 2", time: "10 min" }, { stage: "Step 3", time: "5 min" }, { stage: "Conclusion", time: "5 min" }] },
  closing: [F("extended", "Extended activity"), F("reflection", "Reflection on the lesson", { hint: "Were the outcomes achieved? What will you do differently?" })],
};

const FORMATS = {
  cbe: {
    key: "cbe", label: "KICD competency-based (CBE)", authority: "Kenya Institute of Curriculum Development",
    words: { strand: "Strand", subStrand: "Sub strand", lesson: "Lesson", subject: "Learning area", className: "Grade", learner: "learner", teacher: "Teacher" },
    scheme: { title: "Scheme of Work", columns: CBE_SCHEME, header: [] },
    lesson: { title: "Lesson Plan", ...CBE_LESSON },
    record: { title: "Record of Work Covered", columns: CBE_RECORD },
    defaults: { resources: "Learner's book, teacher's guide, charts, realia, digital devices", assessment: "Observation, oral questions, written exercise", lessonMinutes: 40 },
  },
  dte: {
    key: "dte", label: "Diploma in Teacher Education (CBE)", authority: "KICD Diploma in Teacher Education",
    words: { strand: "Strand", subStrand: "Sub strand", lesson: "Lesson", subject: "Learning area", className: "Class", learner: "teacher trainee", teacher: "Tutor" },
    scheme: { title: "Scheme of Work", columns: CBE_SCHEME, header: [] },
    lesson: { title: "Lesson Plan", ...CBE_LESSON, fields: CBE_LESSON.fields.map((f) => (f.key === "rollBoys" ? { ...f, label: "Male" } : f.key === "rollGirls" ? { ...f, label: "Female" } : f)),
      sections: CBE_LESSON.sections.map((f) => (f.key === "slo" ? { ...f, hint: "By the end of the lesson, the teacher trainee should be able to:" } : f)) },
    record: { title: "Record of Work Covered", columns: CBE_RECORD },
    defaults: { resources: "Course book, curriculum design, charts, digital devices", assessment: "Observation, oral questions, microteaching, written task", lessonMinutes: 60 },
  },
  cbet: {
    key: "cbet", label: "TVET CDACC competency-based (CBET)", authority: "TVET CDACC",
    words: { strand: "Learning outcome", subStrand: "Session title", lesson: "Session", subject: "Unit of competency", className: "Class", learner: "trainee", teacher: "Trainer" },
    scheme: {
      title: "Learning Plan (Scheme of Work)",
      header: [F("unitCode", "Unit code"), F("level", "Level / module"), F("department", "Department"), F("trainees", "Number of trainees"),
        F("skill", "Skill or job task"), F("references", "References"), F("benchmark", "Benchmark / criteria to be used")],
      columns: [C("week", "Week", 4), C("lesson", "Session no.", 5), C("subStrand", "Session title", 13), C("strand", "Learning outcome (element)", 13),
        C("slo", "Session outcomes", 20, { list: true }), C("trainer", "Trainer activities", 14), C("exp", "Trainee activities", 18, { list: true }),
        C("resources", "Resources and references", 12), C("assessment", "Learning checks", 11), C("reflection", "Reflections and date", 10)],
    },
    lesson: {
      title: "Session Plan",
      fields: [F("date", "Date", { date: true }), F("time", "Time"), F("duration", "Duration"), F("unitCode", "Unit code"), F("level", "Level / module"), F("trainees", "Number of trainees", { short: true }),
        F("strand", "Learning outcome"), F("subStrand", "Session title")],
      sections: [
        F("slo", "Session learning outcomes", { hint: "By the end of the session, the trainee should be able to:", list: true }),
        F("resources", "Learning aids, tools, equipment and materials"),
        F("safety", "Safety requirements"),
        F("references", "References"),
      ],
      steps: { label: "Session delivery", columns: [C("stage", "Stage", 13), C("time", "Time", 6), C("trainer", "Trainer activity", 28), C("trainee", "Trainee activity", 28), C("aids", "Learning aids", 14)],
        defaults: [{ stage: "Introduction (bridge-in, outcomes)", time: "10 min" }, { stage: "Session delivery: Step 1", time: "30 min" }, { stage: "Step 2", time: "30 min" }, { stage: "Session review (learning checks)", time: "15 min" }, { stage: "Summary and follow-up", time: "10 min" }] },
      closing: [F("assignment", "Assignment / follow-up"), F("reflection", "Trainer's reflection")],
    },
    record: { title: "Record of Work Covered", columns: [C("week", "Week", 5), C("date", "Date", 8, { date: true }), C("lesson", "Session", 5), C("strand", "Learning outcome (element)", 15), C("subStrand", "Session title", 15), C("workDone", "Work covered", 26), C("reflection", "Remarks", 16), C("sign", "Sign", 6, { sign: true })] },
    defaults: { resources: "Workshop tools and equipment, learning guide, charts", assessment: "Oral questions, practical observation with checklist", trainer: "Demonstrates, guides practice, gives feedback", lessonMinutes: 120 },
  },
  knec: {
    key: "knec", label: "KNEC modular / topic-based", authority: "Kenya National Examinations Council syllabus",
    words: { strand: "Topic", subStrand: "Sub-topic", lesson: "Lesson", subject: "Subject / unit", className: "Class", learner: "trainee", teacher: "Lecturer" },
    scheme: { title: "Scheme of Work", header: [F("references", "Main references")],
      columns: [C("week", "Week", 4), C("lesson", "Lesson", 4), C("strand", "Topic", 12), C("subStrand", "Sub-topic", 13), C("slo", "Objectives", 22, { list: true }),
        C("exp", "Teaching and learning activities", 22, { list: true }), C("resources", "Teaching and learning resources", 13), C("references", "References", 10), C("reflection", "Remarks", 9)] },
    lesson: {
      title: "Lesson Plan",
      fields: [F("date", "Date", { date: true }), F("time", "Time"), F("roll", "Number of learners", { short: true }), F("strand", "Topic"), F("subStrand", "Sub-topic")],
      sections: [F("slo", "Objectives", { hint: "By the end of the lesson, the learner should be able to:", list: true }), F("resources", "Teaching and learning resources"), F("references", "References")],
      steps: { label: "Lesson presentation", columns: [C("stage", "Stage", 13), C("time", "Time", 6), C("content", "Content", 24), C("teacher", "Teacher activity", 20), C("learner", "Learner activity", 20), C("aids", "Resources", 12)],
        defaults: [{ stage: "Introduction", time: "5 min" }, { stage: "Development: Step 1", time: "10 min" }, { stage: "Step 2", time: "10 min" }, { stage: "Step 3", time: "10 min" }, { stage: "Conclusion", time: "5 min" }] },
      closing: [F("reflection", "Self-evaluation / remarks")],
    },
    record: { title: "Record of Work Covered", columns: [C("week", "Week", 5), C("date", "Date", 8, { date: true }), C("lesson", "Lesson", 5), C("strand", "Topic", 15), C("subStrand", "Sub-topic", 15), C("workDone", "Work covered", 28), C("reflection", "Remarks", 16), C("sign", "Sign", 6, { sign: true })] },
    defaults: { resources: "Textbooks, charts, models, chalkboard", assessment: "Oral questions, exercise", references: "Approved course text", lessonMinutes: 40 },
  },
  cambridge: {
    key: "cambridge", label: "Cambridge schemes of work", authority: "Cambridge International curriculum framework / syllabus",
    words: { strand: "Unit", subStrand: "Topic", lesson: "Lesson", subject: "Subject", className: "Year / stage", learner: "learner", teacher: "Teacher" },
    scheme: { title: "Scheme of Work (Medium-term Plan)", header: [F("syllabusCode", "Syllabus / framework code"), F("stage", "Stage / year")],
      columns: [C("week", "Week", 4), C("lesson", "Lesson", 4), C("strand", "Unit", 11), C("subStrand", "Topic", 12), C("subNo", "Syllabus ref. / PDF page", 8), C("slo", "Suggested learning objectives", 22, { list: true }),
        C("exp", "Suggested teaching activities", 24, { list: true }), C("resources", "Resources", 12), C("assessment", "Assessment for learning", 11), C("reflection", "Notes", 8)] },
    lesson: {
      title: "Lesson Plan (Short-term Plan)",
      fields: [F("date", "Date", { date: true }), F("time", "Time"), F("strand", "Unit"), F("subStrand", "Topic"), F("sourceRef", "Syllabus ref. / PDF page")],
      sections: [F("slo", "Suggested learning objectives", { list: true }), F("objectives", "Lesson objectives"), F("success", "Success criteria"), F("vocabulary", "Vocabulary / key terms"), F("prior", "Previous learning"), F("resources", "Teaching and learning resources")],
      steps: { label: "Plan", columns: [C("stage", "Stage", 12), C("time", "Time", 6), C("teacher", "Planned activities", 34), C("learner", "Learner activities", 24), C("aids", "Resources", 12)],
        defaults: [{ stage: "Starter", time: "10 min" }, { stage: "Main activities", time: "25 min" }, { stage: "Plenary", time: "5 min" }] },
      closing: [F("differentiation", "Differentiation"), F("assessment", "Assessment for learning"), F("reflection", "Reflection")],
    },
    record: { title: "Record of Work Covered", columns: [C("week", "Week", 4), C("date", "Date", 8, { date: true }), C("lesson", "Lesson", 4), C("strand", "Unit", 10), C("subStrand", "Topic", 12), C("subNo", "Syllabus ref. / PDF page", 8), C("slo", "Planned objectives (reference only)", 18, { list: true }), C("workDone", "Work actually covered", 22), C("reflection", "Notes", 10), C("sign", "Covered / sign", 6, { sign: true })] },
    defaults: { resources: "Coursebook, workbook, digital resources", assessment: "Questioning, mini whiteboards, exit ticket", lessonMinutes: 40 },
  },
  edexcel: {
    key: "edexcel", label: "Pearson Edexcel schemes of work", authority: "Pearson Edexcel specification",
    words: { strand: "Topic", subStrand: "Sub-topic", lesson: "Lesson", subject: "Subject", className: "Year", learner: "student", teacher: "Teacher" },
    scheme: { title: "Scheme of Work", header: [F("specCode", "Specification code"), F("stage", "Year / qualification")],
      columns: [C("week", "Week", 4), C("lesson", "Lesson", 4), C("strand", "Topic", 11), C("subNo", "Spec. ref.", 6), C("subStrand", "Sub-topic", 11), C("slo", "Learning outcomes", 21, { list: true }),
        C("exp", "Teaching activities", 21, { list: true }), C("resources", "Resources", 11), C("assessment", "Assessment opportunities", 10), C("differentiation", "Differentiation", 9)] },
    lesson: {
      title: "Lesson Plan",
      fields: [F("date", "Date", { date: true }), F("time", "Time"), F("strand", "Topic"), F("subStrand", "Sub-topic"), F("subNo", "Specification reference")],
      sections: [F("slo", "Learning outcomes", { list: true }), F("success", "Success criteria"), F("prior", "Prior knowledge")],
      steps: { label: "Lesson structure", columns: [C("stage", "Stage", 12), C("time", "Time", 6), C("teacher", "Teacher activity", 32), C("learner", "Student activity", 26), C("aids", "Resources", 12)],
        defaults: [{ stage: "Starter", time: "10 min" }, { stage: "Main", time: "25 min" }, { stage: "Plenary", time: "5 min" }] },
      closing: [F("differentiation", "Differentiation"), F("assessment", "Assessment"), F("homework", "Homework"), F("reflection", "Evaluation")],
    },
    record: { title: "Record of Work Covered", columns: [C("week", "Week", 5), C("date", "Date", 8, { date: true }), C("lesson", "Lesson", 5), C("strand", "Topic", 15), C("subStrand", "Sub-topic", 15), C("workDone", "Outcomes covered", 28), C("reflection", "Notes", 16), C("sign", "Sign", 6, { sign: true })] },
    defaults: { resources: "Student book, practice papers, digital resources", assessment: "Questioning, past-paper questions, quiz", differentiation: "Support and stretch tasks", lessonMinutes: 40 },
  },
  ib: {
    key: "ib", label: "IB unit planner", authority: "International Baccalaureate",
    words: { strand: "Unit", subStrand: "Focus", lesson: "Lesson", subject: "Subject", className: "Grade / year", learner: "student", teacher: "Teacher" },
    scheme: {
      title: "Unit Planner and Weekly Overview",
      header: [F("keyConcept", "Key concept"), F("relatedConcepts", "Related concept(s)"), F("globalContext", "Global context"), F("statementOfInquiry", "Statement of inquiry"),
        F("factual", "Inquiry questions: factual"), F("conceptual", "Inquiry questions: conceptual"), F("debatable", "Inquiry questions: debatable"),
        F("objectives", "Subject-group objectives / criteria"), F("summative", "Summative assessment"), F("atl", "Approaches to learning (ATL)")],
      columns: [C("week", "Week", 4), C("lesson", "Lesson", 4), C("strand", "Unit", 11), C("subStrand", "Focus", 12), C("kiq", "Inquiry question", 14, { list: true }),
        C("slo", "Learning objectives", 18, { list: true }), C("exp", "Learning experiences", 20, { list: true }), C("atl", "ATL skills", 9), C("assessment", "Formative assessment", 10), C("reflection", "Reflection", 8)],
    },
    lesson: {
      title: "Lesson Plan",
      fields: [F("date", "Date", { date: true }), F("time", "Time"), F("strand", "Unit"), F("subStrand", "Focus")],
      sections: [F("kiq", "Inquiry question", { list: true }), F("slo", "Learning objectives", { list: true }), F("atl", "ATL skills"), F("profile", "Learner profile attributes")],
      steps: { label: "Learning experiences", columns: [C("stage", "Stage", 12), C("time", "Time", 6), C("teacher", "Teacher", 30), C("learner", "Students", 28), C("aids", "Resources", 12)],
        defaults: [{ stage: "Provocation / starter", time: "10 min" }, { stage: "Inquiry", time: "25 min" }, { stage: "Reflection", time: "5 min" }] },
      closing: [F("differentiation", "Differentiation"), F("assessment", "Formative assessment"), F("reflection", "Teacher reflection")],
    },
    record: { title: "Record of Work Covered", columns: [C("week", "Week", 5), C("date", "Date", 8, { date: true }), C("lesson", "Lesson", 5), C("strand", "Unit", 15), C("subStrand", "Focus", 15), C("workDone", "Work covered", 28), C("reflection", "Reflection", 16), C("sign", "Sign", 6, { sign: true })] },
    defaults: { resources: "Texts, digital resources, inquiry materials", assessment: "Observation, discussion, exit ticket", atl: "Thinking, communication", lessonMinutes: 45 },
  },
  american: {
    key: "american", label: "American unit plan and pacing guide", authority: "State / Common Core standards",
    words: { strand: "Unit", subStrand: "Topic", lesson: "Lesson", subject: "Course", className: "Grade", learner: "student", teacher: "Teacher" },
    scheme: {
      title: "Unit Plan and Pacing Guide",
      header: [F("standards", "Standards addressed"), F("understandings", "Enduring understandings"), F("essential", "Essential questions"), F("performance", "Performance task")],
      columns: [C("week", "Week", 4), C("lesson", "Lesson", 4), C("strand", "Unit", 11), C("subStrand", "Topic", 12), C("subNo", "Standard", 7), C("slo", "Objectives (SWBAT)", 20, { list: true }),
        C("exp", "Activities", 20, { list: true }), C("resources", "Materials", 10), C("assessment", "Assessment", 10), C("differentiation", "Differentiation", 9)],
    },
    lesson: {
      title: "Lesson Plan",
      fields: [F("date", "Date", { date: true }), F("time", "Period / time"), F("strand", "Unit"), F("subStrand", "Topic"), F("subNo", "Standard(s)")],
      sections: [F("slo", "Objective (students will be able to)", { list: true }), F("essential", "Essential question"), F("resources", "Materials")],
      steps: { label: "Lesson sequence", columns: [C("stage", "Stage", 14), C("time", "Time", 6), C("activity", "Activity", 60)],
        defaults: [{ stage: "Warm-up / Do now", time: "5 min" }, { stage: "Direct instruction (I do)", time: "10 min" }, { stage: "Guided practice (We do)", time: "10 min" }, { stage: "Independent practice (You do)", time: "15 min" }, { stage: "Closure / exit ticket", time: "5 min" }] },
      closing: [F("differentiation", "Differentiation / accommodations"), F("assessment", "Assessment"), F("homework", "Homework"), F("reflection", "Reflection")],
    },
    record: { title: "Record of Work Covered", columns: [C("week", "Week", 5), C("date", "Date", 8, { date: true }), C("lesson", "Lesson", 5), C("strand", "Unit", 15), C("subStrand", "Topic", 15), C("workDone", "Objectives taught", 28), C("reflection", "Notes", 16), C("sign", "Sign", 6, { sign: true })] },
    defaults: { resources: "Textbook, slides, manipulatives", assessment: "Exit ticket, checks for understanding", differentiation: "Scaffolds and extension", lessonMinutes: 50 },
  },
};

// Institution type (utils/institutionProfiles.js) -> format
// Dedicated 8-4-4 teacher-facing format, based on the topic-based layout.
FORMATS.eight44 = { ...FORMATS.knec, key: "eight44", label: "Kenya 8-4-4", authority: "Kenya 8-4-4 syllabus supplied by the teacher", words: { ...FORMATS.knec.words, learner: "learner", teacher: "Teacher" } };
const TYPE_FORMAT = { eight44: "eight44", primary: "cbe", junior: "cbe", senior: "cbe", ttc: "dte", tvet: "cbet", tti: "knec", cambridge: "cambridge", edexcel: "edexcel", ib: "ib", american: "american" };
// Built-in curriculum libraries: KICD CBE/DTE, plus the archived Cambridge IGCSE and AS/A Level syllabuses.
// Other types continue to bring their own syllabus (school library).
const LIBRARY_TYPES = new Set(["primary", "junior", "senior", "ttc", "cambridge"]);
// Which built-in designs each library type sees; Cambridge remains separate from KICD.
const TYPE_SYSTEM = { primary: "cbe", junior: "cbe", senior: "cbe", ttc: "dte", cambridge: "cambridge" };
// Library grade bands a type uses
// Internal numeric identifiers: -1 = PP1, 0 = PP2. They are labels, not actual grade numbers.
const TYPE_GRADES = { primary: [-1, 6], junior: [7, 9], senior: [10, 12] };

const KINDS = { scheme: "Scheme of work", lesson_plan: "Lesson plan", record: "Record of work" };

function formatForType(type) {
  return FORMATS[TYPE_FORMAT[type] || "dte"];
}

/* Labels as the UI and the exports use them. */
function kindTitle(format, kind) {
  if (kind === "scheme") return format.scheme.title;
  if (kind === "lesson_plan") return format.lesson.title;
  return format.record.title;
}

/* Lesson-plan field and section keys a scheme row fills (stored as canonical keys). */
const LESSON_FROM_ROW = ["strand", "subStrand", "subNo", "sourceRef", "slo", "kiq", "resources", "competencies", "values", "pcis", "links"];

/* Default term weeks (Kenyan school calendar; schools edit them). */
const TERM_WEEKS = { 1: 13, 2: 14, 3: 9 };
/* Update 84: a teacher training college (DTE) numbers its terms across the whole course, Term 1 to Term 9
   (three years of three terms). The weeks repeat the school pattern each year; colleges edit them in Settings. */
const MAX_TERM = 9;
const TTC_TERM_WEEKS = Object.freeze(Object.fromEntries(Array.from({ length: MAX_TERM }, (_, i) => [i + 1, TERM_WEEKS[(i % 3) + 1]])));
const termWeeksForType = (type) => (String(type || "") === "ttc" ? { ...TTC_TERM_WEEKS } : { ...TERM_WEEKS });
const maxTermForType = (type) => (String(type || "") === "ttc" ? MAX_TERM : 4);
const termsForType = (type) => Object.keys(termWeeksForType(type)).map(Number).sort((a, b) => a - b);

/* The term a teacher is most likely preparing for on `date`: from November it is Term 1 of next year. */
function defaultTerm(date = new Date()) {
  const m = date.getMonth() + 1;
  const y = date.getFullYear();
  if (m >= 11) return { term: 1, year: y + 1 };
  if (m <= 3) return { term: 1, year: y };
  if (m <= 7) return { term: 2, year: y };
  return { term: 3, year: y };
}

/* Update 47: outcomes can start with the format's opener ("By the end of the lesson, the learner should be able to:").
   A switch per document (header.sloOpener), ON unless set to "off". Formats without an opener (IGCSE codes, IB, ...)
   print their outcomes as before. */
const OPENER_OFF = /^(off|0|false|no)$/i;
const sloOpenerOn = (header) => !OPENER_OFF.test(String((header && header.sloOpener) ?? "").trim());
function sloOpener(format) {
  const s = (format && format.lesson && format.lesson.sections || []).find((x) => x.key === "slo");
  return s && s.hint ? s.hint : "";
}
/* "a) …\nb) …" under the opener, for a table cell. */
function withOpener(list, opener) {
  const items = (Array.isArray(list) ? list : list ? [list] : []).map((x) => String(x || "").trim()).filter(Boolean);
  if (!items.length || !opener) return null;
  const letter = (i) => (i < 26 ? String.fromCharCode(97 + i) : `${String.fromCharCode(97 + Math.floor(i / 26) - 1)}${String.fromCharCode(97 + (i % 26))}`);
  // "…should be able to: a) identify …": a capitalised first word (not an acronym such as "ICT") becomes lower case
  const verb = (x) => x.replace(/[.;]+$/, "").replace(/^([A-Z])(?=[a-z])/, (c) => c.toLowerCase());
  return `${opener}\n${items.map((x, i) => `${letter(i)}) ${verb(x)}`).join("\n")}`;
}

module.exports = { FORMATS, TYPE_FORMAT, LIBRARY_TYPES, TYPE_SYSTEM, TYPE_GRADES, KINDS, TERM_WEEKS, MAX_TERM, TTC_TERM_WEEKS, termWeeksForType, maxTermForType, termsForType, LESSON_FROM_ROW, formatForType, kindTitle, defaultTerm, sloOpenerOn, sloOpener, withOpener };
