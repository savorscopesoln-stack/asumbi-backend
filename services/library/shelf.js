/* =========================================================================
   LIBRARY SHELF (update 99) — free reading and learning resources, and a suggested-books list, by school type.

     RESOURCES   free, legal online resources: story books, activity and play, questions and past papers,
                 open textbooks, curriculum and teacher guides, reference and classics, special needs.
                 Only links to the official sites (nothing is copied into Doravo). Each says who may open it:
                 "all" (students too) or "staff" (needs a school or teacher login, or is for teachers).
     SUGGESTED   physical books worth having on the shelf: set books (Ministry circular 23 Feb 2026 for Senior
                 School 2026-2030; the 2023-2026 KCSE list for the last 8-4-4 candidates), Grade 10 approved
                 course books (KICD Orange Book addendum, Dec 2025), readers and story books, activity books,
                 reference and revision books. The librarian adds the ones they have (or are buying) to the
                 catalogue in one go; the ISBN is left empty because it differs by edition (scan it later).

   School types are the institution types in utils/institutionProfiles.data.json (Finance sets the school's
   type). Sources checked 30 Nov 2026; see README-UPDATE-99.md.
========================================================================= */
const { DATA, normaliseType } = require("../../utils/institutionProfiles");

const TYPE_KEYS = Object.keys(DATA.types);
const KE_CBE = ["primary", "junior", "senior"];
const KENYA = [...KE_CBE, "ttc", "tvet", "tti"];
const TECH = ["tvet", "tti"];
const INTL = ["cambridge", "edexcel", "ib", "american"];
const SECONDARY = ["junior", "senior", ...INTL];
const ALL = [...TYPE_KEYS];

const KINDS = [
  ["stories", "Story books"],
  ["activity", "Activities & play"],
  ["questions", "Questions & past papers"],
  ["textbooks", "Open textbooks"],
  ["curriculum", "Curriculum & teacher guides"],
  ["reference", "Reference & classics"],
  ["special", "Special needs"],
];
const KIND_LABEL = Object.fromEntries(KINDS);

/* r(id, kind, title, by, url, types, levels, desc, extra) */
const r = (id, kind, title, by, url, types, levels, desc, x = {}) => ({
  id, kind, title, by, url, types, levels, desc,
  who: x.who || "all", langs: x.langs || ["English"], licence: x.licence || "Free", account: !!x.account, offline: !!x.offline,
});

const RESOURCES = [
  // ---------------------------------------------------------------- story books
  r("asb", "stories", "African Storybook", "Saide (African Storybook initiative)", "https://www.africanstorybook.org",
    ["primary", "junior", "ttc"], "PP1 to Grade 6",
    "Over 1,500 picture story books for early reading, in 5 levels from First Words to Read Aloud. Kenyan languages include Kiswahili, Dholuo, Ekegusii, Lubukusu, Kikamba and Maa. Free Reader app keeps books offline.",
    { langs: ["English", "Kiswahili", "Dholuo", "Ekegusii", "Lubukusu", "Kikamba", "Maa"], licence: "CC BY", offline: true }),
  r("storyweaver", "stories", "StoryWeaver", "Pratham Books", "https://storyweaver.org.in",
    ["primary", "junior", "ttc", "cambridge", "edexcel", "ib", "american"], "Grades 1 to 8",
    "Nearly 20,000 illustrated story books in over 200 languages, in 4 reading levels, with read-along audio books. About 260 are in Kiswahili. Download as PDF or ePub.",
    { langs: ["English", "Kiswahili", "Kikuyu", "Maa"], licence: "CC BY 4.0", offline: true }),
  r("gdl", "stories", "Global Digital Library", "Global Book Alliance", "https://digitallibrary.io",
    ["primary", "ttc", "cambridge", "edexcel", "ib", "american"], "Pre-primary to Grade 4",
    "Thousands of early-grade readers in over 80 languages, plus early mathematics books. Read online, print or download.",
    { langs: ["English", "Kiswahili"], licence: "CC BY", offline: true }),
  r("bloom", "stories", "Bloom Library: Kiswahili books", "SIL International", "https://bloomlibrary.org/language:swh",
    ["primary", "junior", "ttc"], "PP1 to Grade 6",
    "More than 300 free books in Kiswahili (and hundreds of other languages), many with English side by side. Read on the web or in the free Bloom Reader app.",
    { langs: ["Kiswahili", "English"], licence: "Creative Commons", offline: true }),
  r("bookdash", "stories", "Book Dash", "Book Dash (South Africa)", "https://bookdash.org/books/",
    ["primary", "cambridge", "edexcel", "ib", "american"], "Ages 2 to 8",
    "Beautiful African picture books made by volunteer writers and artists, some with audio. Free to read, download and print.",
    { licence: "CC BY 4.0", offline: true }),
  r("literacycloud", "stories", "Literacy Cloud", "Room to Read", "https://literacycloud.org",
    ["primary", "junior", "cambridge", "edexcel", "ib", "american"], "Grades 1 to 6",
    "Thousands of children's books and read-aloud videos in over 40 languages, searchable by age, level and topic.",
    { langs: ["English", "Kiswahili"] }),
  r("storyberries", "stories", "Storyberries", "Storyberries", "https://www.storyberries.com",
    ["primary", "cambridge", "edexcel", "ib", "american"], "Ages 3 to 12",
    "Free bedtime stories, fairy tales, early readers, poems and short chapter books to read online."),
  r("worldreader", "stories", "Worldreader BookSmart", "Worldreader", "https://www.worldreader.org",
    ["primary", "junior"], "Ages 2 to 12",
    "Free digital picture books and early readers with reading activities, built for phones and low data."),
  r("nalibali", "stories", "Nal'ibali stories", "Nal'ibali (South Africa)", "https://www.nalibali.org",
    ["primary", "ttc"], "Ages 3 to 12",
    "Reading-for-enjoyment stories with tips and activity sheets for reading clubs and story time."),

  // ---------------------------------------------------------------- activities & play
  r("kec-idc", "activity", "Kenya Education Cloud: interactive lessons", "KICD", "https://kec.ac.ke",
    ["primary", "junior", "senior", "ttc"], "PP1 to Grade 9 (some Senior School)",
    "KICD's own CBC-aligned interactive digital content, EduTV lessons and downloads, grade by grade. Free to use; zero-rated on Airtel since October 2025.",
    { langs: ["English", "Kiswahili"] }),
  r("kec-foundation", "activity", "Foundation and stage-based content", "KICD (Kenya Education Cloud)", "https://lms.kec.ac.ke/course/index.php?categoryid=522",
    ["primary", "junior"], "Foundation and stage-based pathway",
    "Digital activities for foundational literacy and numeracy and for learners on the stage-based pathway."),
  r("kec-labs", "activity", "Virtual laboratory simulations", "KICD (Kenya Education Cloud)", "https://lms.kec.ac.ke/course/index.php?categoryid=76",
    ["junior", "senior"], "Grades 7 to 12",
    "KICD's virtual science labs: practise experiments before (or instead of) the real lab."),
  r("phet", "activity", "PhET interactive simulations", "University of Colorado Boulder", "https://phet.colorado.edu",
    [...SECONDARY, "primary", ...TECH, "ttc"], "Grade 4 to college",
    "Research-based simulations for physics, chemistry, biology, earth science and mathematics. Run in a browser or download them to use offline.",
    { licence: "CC BY", offline: true }),
  r("khankids", "activity", "Khan Academy Kids", "Khan Academy", "https://learn.khanacademy.org/khan-academy-kids/",
    ["primary", "cambridge", "edexcel", "ib", "american"], "Ages 2 to 8",
    "Free app with games, books and activities for early reading, writing and numbers. No adverts."),
  r("starfall", "activity", "Starfall", "Starfall Education", "https://www.starfall.com",
    ["primary", "american", "cambridge", "edexcel"], "Pre-primary to Grade 3",
    "Phonics, reading and maths games for young children. Much of it is free; the rest needs a membership."),

  // ---------------------------------------------------------------- questions & past papers
  r("knec-cba", "questions", "KNEC CBA portal: KPSEA and KJSEA sample papers", "Kenya National Examinations Council", "https://cba.knec.ac.ke",
    ["primary", "junior"], "Grade 6 and Grades 7 to 9",
    "KNEC's own sample assessment papers and instructions. Signed in with the school's assessment-centre login (Grade 8 portal > Instructions & Sample Papers).",
    { who: "staff", account: true }),
  r("commonlit", "questions", "CommonLit", "CommonLit", "https://www.commonlit.org",
    [...SECONDARY, "primary"], "Grades 3 to 12",
    "Fiction, non-fiction and poems with reading questions, assessment questions and answer keys. Free teacher account; print or assign online.",
    { who: "staff", account: true }),
  r("readworks", "questions", "ReadWorks", "ReadWorks", "https://www.readworks.org",
    ["primary", "junior", "cambridge", "edexcel", "ib", "american"], "Grades K to 12",
    "Reading passages with comprehension and vocabulary questions, filtered by grade and topic, many with audio. Free teacher account.",
    { who: "staff", account: true }),
  r("siyavula", "questions", "Siyavula practice and textbooks", "Siyavula", "https://www.siyavula.com",
    ["junior", "senior", ...TECH, "cambridge", "edexcel"], "Grades 7 to 12",
    "Mathematics and physical sciences practice questions with full worked solutions and instant feedback, plus free textbooks to download.",
    { licence: "CC BY-ND (books)", account: true, offline: true }),
  r("khan", "questions", "Khan Academy", "Khan Academy", "https://www.khanacademy.org",
    [...SECONDARY, "primary", ...TECH, "ttc"], "Grade 1 to college",
    "Free video lessons and practice questions for mathematics, science, computing and economics, with PhET simulations built in.",
    { account: true }),
  r("cambridge-pp", "questions", "Cambridge past papers and specimen papers", "Cambridge University Press & Assessment", "https://www.cambridgeinternational.org",
    ["cambridge"], "Primary to A Level",
    "Each syllabus page has a public selection of recent question papers, mark schemes, examiner reports and specimen papers (Syllabus page > Past papers)."),
  r("cambridge-hub", "questions", "Cambridge School Support Hub", "Cambridge University Press & Assessment", "https://schoolsupporthub.cambridgeinternational.org",
    ["cambridge"], "Primary to A Level",
    "The full archive of past papers, schemes of work and teacher support for registered Cambridge schools. Teachers may print papers for their own students.",
    { who: "staff", account: true }),
  r("pearson-pp", "questions", "Pearson Edexcel past papers", "Pearson", "https://qualifications.pearson.com/en/support/support-topics/exams/past-papers.html",
    ["edexcel"], "International Primary to A Level",
    "Free past papers and mark schemes for students and teachers. Papers from the last 12 months open only with the school's Edexcel Online login."),
  r("ap-central", "questions", "AP Central: past free-response questions", "College Board", "https://apcentral.collegeboard.org",
    ["american"], "Grades 9 to 12",
    "Past AP free-response questions with scoring guidelines, by subject (AP course page > Exam).", { who: "staff" }),

  // ---------------------------------------------------------------- open textbooks
  r("kec-textbooks", "textbooks", "Accessible digital textbooks", "KICD (Kenya Education Cloud)", "https://lms.kec.ac.ke/course/index.php?categoryid=344",
    ["primary", "junior"], "Grades 1 to 9",
    "KICD's digital textbooks, made accessible for screen readers and learners with special needs."),
  r("openstax", "textbooks", "OpenStax", "Rice University", "https://openstax.org",
    ["senior", ...TECH, "ttc", "cambridge", "edexcel", "ib", "american"], "Grade 10 to college",
    "Peer-reviewed textbooks for biology, chemistry, physics, mathematics, statistics, economics, accounting and business. Read online or download the PDF.",
    { licence: "CC BY 4.0", offline: true }),
  r("ck12", "textbooks", "CK-12 FlexBooks", "CK-12 Foundation", "https://www.ck12.org",
    [...SECONDARY, "primary"], "Grades 4 to 12",
    "Free digital textbooks for mathematics and science with videos, simulations and adaptive practice.",
    { licence: "CC BY-NC", account: true, offline: true }),
  r("mit-ocw", "textbooks", "MIT OpenCourseWare", "Massachusetts Institute of Technology", "https://ocw.mit.edu",
    [...TECH, "ib", "american"], "Diploma and college",
    "Lecture notes, problem sets with solutions and videos from over 2,500 MIT courses in engineering, computing, mathematics and business.",
    { licence: "CC BY-NC-SA", offline: true }),
  r("saylor", "textbooks", "Saylor Academy", "Saylor Academy", "https://www.saylor.org",
    [...TECH, "ttc"], "Certificate to degree",
    "Free self-paced courses with open textbooks and final exams in business, computer science, economics and more.",
    { account: true }),
  r("openlearn", "textbooks", "OpenLearn free courses", "The Open University", "https://www.open.edu/openlearn/",
    [...TECH, "ttc", "senior"], "Diploma and adult learners",
    "Hundreds of short free courses from the Open University, from study skills to science, with free statements of participation.",
    { account: true }),

  // ---------------------------------------------------------------- curriculum & teacher guides
  r("kicd-designs", "curriculum", "KICD curriculum designs", "KICD", "https://kicd.ac.ke/cbc-materials/curriculum-designs/regular-curriculum-designs/",
    ["primary", "junior", "senior", "ttc"], "PP1 to Grade 12, and Teacher Education",
    "The official designs for every learning area: learning outcomes, suggested experiences and assessment rubrics. Free PDFs.",
    { who: "staff", offline: true }),
  r("kicd-dte", "curriculum", "KICD: Diploma in Teacher Education designs", "KICD", "https://kicd.ac.ke/cbc-materials/curriculum-designs/regular-curriculum-designs/",
    ["ttc"], "DPTE and DSTE",
    "The curriculum designs for teacher trainees (Regular Curriculum Designs > Professional Teacher Preparation).",
    { offline: true }),
  r("elimika", "curriculum", "Elimika teacher courses", "KICD", "https://elimika.kec.ac.ke",
    ["primary", "junior", "senior", "ttc"], "Teachers and trainees",
    "KICD's free online courses for teachers: CBC orientation, ICT integration and inclusive education.",
    { who: "staff", account: true }),
  r("tessa", "curriculum", "TESSA: Teacher Education in Sub-Saharan Africa", "The Open University with KICD and KISE", "https://www.open.edu/openlearncreate/course/index.php?categoryid=568",
    ["ttc", "primary", "junior"], "Teachers and trainees",
    "Around 100 classroom activity guides and case studies for active learning, 75 of them also in Kiswahili, plus 10 free courses.",
    { langs: ["English", "Kiswahili"], licence: "CC BY-SA", offline: true }),
  r("cdacc", "curriculum", "TVET CDACC curricula and learning guides", "TVET CDACC", "https://tvetcdacc.go.ke/downloads/",
    TECH, "Levels 3 to 6",
    "Approved CBET curricula, occupational standards, learning guides for common units and the assessment guidelines.",
    { offline: true }),
  r("ib-prc", "curriculum", "IB Programme Resource Centre", "International Baccalaureate", "https://resources.ibo.org",
    ["ib"], "PYP, MYP and DP",
    "Subject guides, teacher support material and specimen papers for IB World Schools. Teacher login.",
    { who: "staff", account: true }),

  // ---------------------------------------------------------------- reference & classics
  r("gutenberg", "reference", "Project Gutenberg", "Project Gutenberg", "https://www.gutenberg.org",
    [...SECONDARY, ...TECH, "ttc"], "Grade 7 and up",
    "Over 70,000 free classic e-books whose copyright has ended, including Ibsen's A Doll's House, Shakespeare and Dickens. Download as ePub or Kindle.",
    { licence: "Public domain", offline: true }),
  r("openlibrary", "reference", "Open Library", "Internet Archive", "https://openlibrary.org",
    ALL, "All ages",
    "Search millions of books and borrow many of them free as e-books for a short time, like a library card.",
    { account: true }),
  r("knls", "reference", "Kenya National Library Service", "KNLS", "https://knls.ac.ke",
    KENYA, "All ages",
    "The public library service, with libraries in the counties and reading programmes for schools. Ask about school membership."),

  // ---------------------------------------------------------------- special needs
  r("kec-sne", "special", "Adapted digital content for special needs", "KICD (Kenya Education Cloud)", "https://lms.kec.ac.ke/course/index.php?categoryid=337",
    ["primary", "junior", "ttc"], "Grades 1 to 6",
    "Lessons adapted for learners with hearing, visual and physical impairments."),
  r("kise", "special", "Kenya Institute of Special Education", "KISE", "https://kise.ac.ke",
    KENYA, "Teachers and parents",
    "Assessment, training and resources for teaching learners with disabilities and special needs.", { who: "staff" }),
];

/* ---------------------------------------------------------------- suggested books (physical) */
const CAT = { textbook: "textbook", reader: "reader", reference: "reference", revision: "revision", fiction: "fiction", activity: "activity" };
/* b(id, category, title, author, publisher, subject, level, types, note) */
const b = (id, category, title, author, publisher, subject, level, types, note = "") => ({ id, category, title, author, publisher, subject, level, types, note });
const SET26 = "Senior School set book 2026-2030 (Ministry circular, 23 Feb 2026)";
const REF26 = "Senior School reference text 2026-2030 (Ministry circular, 23 Feb 2026)";
const KCSE = "KCSE set book 2023-2026 (for the last 8-4-4 candidates)";
const G10 = "KICD-approved Grade 10 learner's book (Orange Book addendum, Dec 2025)";

const SUGGESTED = [
  // Senior School (CBE) set books 2026-2030
  b("s-dreams-denied", CAT.reader, "Dreams Denied", "James Karuga", "Storymoja", "Literature in English", "Grade 10 (play)", ["senior"], SET26),
  b("s-dear-mama", CAT.reader, "Dear Mama", "Kinyanjui Kombani", "Oxford University Press", "Literature in English", "Grades 10-12 (autobiography)", ["senior"], SET26),
  b("s-gold-coin", CAT.reader, "The Gold Coin and Other Stories", "Henry Indangasi, Charles Gecaga, Anna Kula, Muchiri Mukunga, Larry Ndivo", "Kenya Literature Bureau", "Literature in English", "Grades 10-12 (short stories)", ["senior"], SET26),
  b("s-voices-woods", CAT.reader, "Voices from the Woods", "Christopher Okemwa", "East African Educational Publishers", "Literature in English", "Grades 10-12 (poems)", ["senior"], SET26),
  b("s-parting-clouds", CAT.reader, "The Parting Clouds", "Ken Kamoche", "East African Educational Publishers", "Literature in English", "Grades 10-12 (novel)", ["senior"], SET26),
  b("s-master-poetry", CAT.reference, "Master Poetry", "Abigail Kinya, Lucas Wafula, Otunga Oloo", "Booklyst Press", "Literature in English", "Grades 10-12", ["senior"], REF26),
  b("s-oral-lit", CAT.reference, "Oral Literature for Senior School", "Mark Chitambe, Juvenalis Mwairumba, Judith Onywany", "Moran (E.A.) Publishers", "Literature in English", "Grades 10-12", ["senior"], REF26),
  b("s-mlemavu", CAT.reader, "Mlemavu? Sio Mimi", "Godfrey Ipalei", "Oxford University Press", "Fasihi ya Kiswahili", "Gredi 10-12 (tawasifu)", ["senior"], SET26),
  b("s-fumbo", CAT.reader, "Fumbo la Baba", "Kenna Wasike", "Hummingbird Publishers", "Fasihi ya Kiswahili", "Gredi 10-12 (riwaya)", ["senior"], SET26),
  b("s-jahazi", CAT.reader, "Jahazi la Mchongoma", "George Okach", "Mountain Top Publishers", "Fasihi ya Kiswahili", "Gredi 10 (tamthilia)", ["senior"], SET26),
  b("s-dila", CAT.reader, "Dila ya Ushairi", "Timothy Arege", "Access Publishers", "Fasihi ya Kiswahili", "Gredi 10-12 (ushairi)", ["senior"], SET26),
  b("s-kichaa", CAT.reader, "Kichaa cha Mlungula na Hadithi Nyingine", "Hamisi Babusa, Clara Momanyi, Kenna Wasike na wengine", "Storymoja", "Fasihi ya Kiswahili", "Gredi 10-12 (hadithi fupi)", ["senior"], SET26),
  b("s-dunia-washairi", CAT.reader, "Dunia ya Washairi", "Timothy Arege, Mwalala M. Nyanje, Joseph S. Kiponda, Naima M. Abdallah, Boukheit Amana", "Access Publishers", "Fasihi ya Kiswahili", "Gredi 10-12 (diwani)", ["senior"], SET26),
  b("s-upeo", CAT.reference, "Upeo wa Marejeleo ya Fasihi Simulizi", "Mziwanda Banda, Dan Bobea, Ben Mandila na wengine", "East African Educational Publishers", "Fasihi ya Kiswahili", "Gredi 10-12", ["senior"], REF26),
  // KCSE 2023-2026 set books
  b("k-fathers", CAT.reader, "Fathers of Nations", "Paul B. Vitta", "Oxford University Press", "Literature in English", "Form 3-4 (compulsory novel)", ["senior"], KCSE),
  b("k-samaritan", CAT.reader, "The Samaritan", "John Lara", "Kenya Literature Bureau", "Literature in English", "Form 3-4 (compulsory play)", ["senior"], KCSE),
  b("k-artist", CAT.reader, "An Artist of the Floating World", "Kazuo Ishiguro", "Longhorn Publishers", "Literature in English", "Form 3-4 (optional novel)", ["senior"], KCSE),
  b("k-silent-song", CAT.reader, "A Silent Song and Other Stories", "Godwin Siundu (editor)", "Spotlight Publishers", "Literature in English", "Form 3-4 (optional short stories)", ["senior"], KCSE),
  b("k-owls", CAT.reader, "A Parliament of Owls", "Adipo Sidang", "East African Educational Publishers", "Literature in English", "Form 3-4 (optional play)", ["senior"], KCSE),
  b("k-bembea", CAT.reader, "Bembea ya Maisha", "Timothy M. Arege", "", "Fasihi ya Kiswahili", "Kidato 3-4 (tamthilia)", ["senior"], KCSE),
  b("k-mapambazuko", CAT.reader, "Mapambazuko ya Machweo na Hadithi Nyingine", "Waandishi mbalimbali", "Mountain Top Publishers", "Fasihi ya Kiswahili", "Kidato 3-4 (hadithi fupi)", ["senior"], KCSE),
  b("k-nguu", CAT.reader, "Nguu za Jadi", "Clara Momanyi", "Queenex Publishers", "Fasihi ya Kiswahili", "Kidato 3-4 (riwaya)", ["senior"], KCSE),
  // Grade 10 approved course books (a selection; the school picks from the Orange Book)
  b("g10-eng-moran", CAT.textbook, "Moran Skills in English Learner's Book Grade 10", "", "Moran (E.A.) Publishers", "English", "Grade 10", ["senior"], G10),
  b("g10-eng-klb", CAT.textbook, "Excelling in English Learner's Book Grade 10", "", "Kenya Literature Bureau", "English", "Grade 10", ["senior"], G10),
  b("g10-kis-oxford", CAT.textbook, "Kiswahili Fasaha Kitabu cha Mwanafunzi Gredi ya 10", "", "Oxford University Press", "Kiswahili", "Grade 10", ["senior"], G10),
  b("g10-kis-longhorn", CAT.textbook, "Chemchemi za Kiswahili Gredi ya 10", "", "Longhorn Publishers", "Kiswahili", "Grade 10", ["senior"], G10),
  b("g10-math-mentor", CAT.textbook, "Mentor Essential Mathematics Learner's Book Grade 10", "", "Mentor Publishers", "Mathematics", "Grade 10", ["senior"], G10),
  b("g10-csl-oxford", CAT.textbook, "Essential Community Service Learning Learner's Book Grade 10", "", "Oxford University Press", "Community Service Learning", "Grade 10", ["senior"], G10),
  b("g10-chem-oxford", CAT.textbook, "Chemistry Today Learner's Book Grade 10", "", "Oxford University Press", "Chemistry", "Grade 10", ["senior"], G10),
  b("g10-phy-spotlight", CAT.textbook, "Spotlight Physics Learner's Book Grade 10", "", "Spotlight Publishers", "Physics", "Grade 10", ["senior"], G10),
  b("g10-geo-oxford", CAT.textbook, "Active Geography Learner's Book Grade 10", "", "Oxford University Press", "Geography", "Grade 10", ["senior"], G10),
  b("g10-hist-moran", CAT.textbook, "Moran History and Citizenship Learner's Book Grade 10", "", "Moran (E.A.) Publishers", "History and Citizenship", "Grade 10", ["senior"], G10),
  b("g10-comp", CAT.textbook, "Modern Technology Computer Studies Learner's Book Grade 10", "Stephen Mburu, Charles W. George", "", "Computer Studies", "Grade 10", ["senior"], G10),

  // Kenyan and African readers
  b("f-blossoms", CAT.reader, "Blossoms of the Savannah", "Henry R. Ole Kulet", "Longhorn Publishers", "Literature in English", "Grade 9 and up", ["junior", "senior", "ttc"], "Former KCSE set book; a favourite Kenyan novel"),
  b("f-dolls-house", CAT.reader, "A Doll's House", "Henrik Ibsen", "East African Educational Publishers", "Literature in English", "Grade 10 and up", ["senior", "ttc", "ib"], "Former KCSE set book; also free on Project Gutenberg"),
  b("f-river-source", CAT.fiction, "The River and the Source", "Margaret A. Ogola", "Focus Publishers", "Literature in English", "Grade 9 and up", ["junior", "senior", "ttc"]),
  b("f-coming-birth", CAT.fiction, "Coming to Birth", "Marjorie Oludhe Macgoye", "East African Educational Publishers", "Literature in English", "Grade 10 and up", ["senior", "ttc"], "Set in Kisumu and Nairobi"),
  b("f-weep-not", CAT.fiction, "Weep Not, Child", "Ngũgĩ wa Thiong'o", "East African Educational Publishers", "Literature in English", "Grade 8 and up", ["junior", "senior", "ttc"]),
  b("f-river-between", CAT.fiction, "The River Between", "Ngũgĩ wa Thiong'o", "East African Educational Publishers", "Literature in English", "Grade 9 and up", ["junior", "senior", "ttc"]),
  b("f-things-fall", CAT.fiction, "Things Fall Apart", "Chinua Achebe", "Penguin / Heinemann", "Literature in English", "Grade 10 and up", ["senior", "ttc", ...INTL]),
  b("f-purple-hibiscus", CAT.fiction, "Purple Hibiscus", "Chimamanda Ngozi Adichie", "Fourth Estate", "Literature in English", "Grade 10 and up", ["senior", ...INTL]),
  b("f-unbowed", CAT.fiction, "Unbowed: A Memoir", "Wangari Maathai", "Anchor Books", "Biography", "Grade 10 and up", ["senior", "ttc", ...TECH, ...INTL]),
  b("f-long-walk", CAT.fiction, "Long Walk to Freedom", "Nelson Mandela", "Abacus", "Biography", "Grade 10 and up", ["senior", "ttc", ...TECH, ...INTL]),
  b("f-harnessed-wind", CAT.fiction, "The Boy Who Harnessed the Wind (Young Readers Edition)", "William Kamkwamba, Bryan Mealer", "Puffin", "Biography", "Grades 6 to 9", ["primary", "junior", ...INTL], "True story of a Malawian boy who built a windmill: great for science clubs"),
  b("f-little-white-man", CAT.fiction, "Little White Man", "Meja Mwangi", "Longhorn Publishers", "Literature in English", "Grades 6 to 9", ["primary", "junior"]),
  b("f-moses-kidnappers", CAT.fiction, "Moses and the Kidnappers", "Barbara Kimenye", "Oxford University Press East Africa", "Literature in English", "Grades 4 to 7", ["primary", "junior"], "From the Moses series: get several titles"),
  b("f-wangari-trees", CAT.fiction, "Wangari's Trees of Peace", "Jeanette Winter", "Harcourt", "Picture book", "Grades 1 to 4", ["primary", ...INTL]),
  b("f-handa", CAT.fiction, "Handa's Surprise", "Eileen Browne", "Walker Books", "Picture book", "PP1 to Grade 2", ["primary", ...INTL], "Set in a Kenyan village; good for counting and fruit names"),
  b("f-mama-panya", CAT.fiction, "Mama Panya's Pancakes", "Mary and Rich Chamberlin", "Barefoot Books", "Picture book", "PP2 to Grade 3", ["primary", ...INTL], "A market day in Kenya; about sharing"),
  b("f-anna-hibiscus", CAT.fiction, "Anna Hibiscus", "Atinuke", "Walker Books", "Story book", "Grades 1 to 4", ["primary", ...INTL]),
  // Kiswahili readers
  b("f-kifo-kisimani", CAT.reader, "Kifo Kisimani", "Kithaka wa Mberia", "Marimba Publications", "Fasihi ya Kiswahili", "Gredi 9 na kuendelea", ["junior", "senior", "ttc"], "Tamthilia iliyowahi kuwa kitabu teule cha KCSE"),
  b("f-kidagaa", CAT.reader, "Kidagaa Kimemwozea", "Ken Walibora, Said A. Mohamed", "Target Publications", "Fasihi ya Kiswahili", "Gredi 9 na kuendelea", ["junior", "senior", "ttc"], "Riwaya iliyowahi kuwa kitabu teule cha KCSE"),
  b("f-siku-njema", CAT.fiction, "Siku Njema", "Ken Walibora", "Longhorn Publishers", "Fasihi ya Kiswahili", "Gredi 7 na kuendelea", ["junior", "senior", "ttc"]),
  b("f-chozi-heri", CAT.reader, "Chozi la Heri", "Assumpta K. Matei", "One Planet Publishers", "Fasihi ya Kiswahili", "Gredi 9 na kuendelea", ["junior", "senior", "ttc"], "Riwaya iliyowahi kuwa kitabu teule cha KCSE"),
  b("f-kigogo", CAT.reader, "Kigogo", "Pauline Kea", "Storymoja", "Fasihi ya Kiswahili", "Gredi 9 na kuendelea", ["junior", "senior", "ttc"], "Tamthilia iliyowahi kuwa kitabu teule cha KCSE"),
  b("f-tumbo", CAT.reader, "Tumbo Lisiloshiba na Hadithi Nyingine", "Alifa Chokocho, Dumu Kayanda (wahariri)", "Longhorn Publishers", "Fasihi ya Kiswahili", "Gredi 9 na kuendelea", ["junior", "senior", "ttc"], "Hadithi fupi; kitabu teule cha zamani"),
  // World classics and favourites
  b("f-very-hungry", CAT.fiction, "The Very Hungry Caterpillar", "Eric Carle", "Puffin", "Picture book", "PP1 to Grade 1", ["primary", ...INTL]),
  b("f-charlottes-web", CAT.fiction, "Charlotte's Web", "E. B. White", "HarperCollins", "Story book", "Grades 3 to 6", ["primary", "junior", ...INTL]),
  b("f-matilda", CAT.fiction, "Matilda", "Roald Dahl", "Puffin", "Story book", "Grades 3 to 6", ["primary", "junior", ...INTL]),
  b("f-charlie", CAT.fiction, "Charlie and the Chocolate Factory", "Roald Dahl", "Puffin", "Story book", "Grades 3 to 6", ["primary", "junior", ...INTL]),
  b("f-narnia", CAT.fiction, "The Lion, the Witch and the Wardrobe", "C. S. Lewis", "HarperCollins", "Story book", "Grades 4 to 8", ["primary", "junior", ...INTL]),
  b("f-wonder", CAT.fiction, "Wonder", "R. J. Palacio", "Corgi", "Story book", "Grades 5 to 9", ["primary", "junior", ...INTL]),
  b("f-wimpy-kid", CAT.fiction, "Diary of a Wimpy Kid", "Jeff Kinney", "Puffin", "Story book", "Grades 4 to 8", ["primary", "junior", ...INTL]),
  b("f-holes", CAT.fiction, "Holes", "Louis Sachar", "Bloomsbury", "Story book", "Grades 6 to 9", ["junior", ...INTL]),
  b("f-harry-potter", CAT.fiction, "Harry Potter and the Philosopher's Stone", "J. K. Rowling", "Bloomsbury", "Story book", "Grades 5 to 9", ["primary", "junior", ...INTL]),
  b("f-animal-farm", CAT.fiction, "Animal Farm", "George Orwell", "Penguin", "Literature in English", "Grade 9 and up", ["junior", "senior", "ttc", ...INTL]),
  b("f-pearl", CAT.fiction, "The Pearl", "John Steinbeck", "Penguin", "Literature in English", "Grade 9 and up", ["junior", "senior", ...INTL], "Former KCSE optional set book"),
  b("f-mice-men", CAT.fiction, "Of Mice and Men", "John Steinbeck", "Penguin", "Literature in English", "Grade 10 and up", ["senior", ...INTL]),
  b("f-mockingbird", CAT.fiction, "To Kill a Mockingbird", "Harper Lee", "Arrow", "Literature in English", "Grade 10 and up", ["senior", ...INTL]),
  b("f-lord-flies", CAT.fiction, "Lord of the Flies", "William Golding", "Faber & Faber", "Literature in English", "Grade 10 and up", ["senior", ...INTL]),

  // Activity books
  b("a-wally", CAT.activity, "Where's Wally?", "Martin Handford", "Walker Books", "Seek and find", "Grades 1 to 6", ["primary", ...INTL]),
  b("a-kumon-tracing", CAT.activity, "My First Book of Tracing", "Kumon", "Kumon Publishing", "Pre-writing", "PP1 to PP2", ["primary", ...INTL]),
  b("a-kumon-numbers", CAT.activity, "My Book of Numbers 1-30", "Kumon", "Kumon Publishing", "Numbers", "PP1 to Grade 1", ["primary", ...INTL]),
  b("a-hidden-pictures", CAT.activity, "Highlights Hidden Pictures", "Highlights for Children", "Highlights Press", "Puzzles", "Grades 1 to 5", ["primary", ...INTL]),
  b("a-big-experiments", CAT.activity, "The Usborne Big Book of Experiments", "", "Usborne", "Science", "Grades 3 to 8", ["primary", "junior", ...INTL], "Safe experiments for science and STEM clubs"),
  b("a-brain-quest", CAT.activity, "Brain Quest Workbook: Grade 3", "", "Workman Publishing", "Mixed subjects", "Grade 3", ["american", "cambridge", "edexcel", "ib"], "There is one for each grade"),

  // Reference
  b("r-oald", CAT.reference, "Oxford Advanced Learner's Dictionary", "A. S. Hornby", "Oxford University Press", "English", "Grade 7 and up", ["junior", "senior", "ttc", ...TECH, ...INTL]),
  b("r-oxford-primary", CAT.reference, "Oxford Primary Dictionary", "", "Oxford University Press", "English", "Grades 3 to 6", ["primary", ...INTL]),
  b("r-kamusi", CAT.reference, "Kamusi ya Kiswahili Sanifu", "TUKI (Taasisi ya Uchunguzi wa Kiswahili)", "Oxford University Press", "Kiswahili", "Gredi 4 na kuendelea", ["primary", "junior", "senior", "ttc", ...TECH]),
  b("r-atlas", CAT.reference, "Philip's Modern School Atlas", "", "Philip's", "Geography", "Grade 7 and up", ["junior", "senior", "ttc", ...INTL]),
  b("r-dk-encyclopedia", CAT.reference, "Children's Encyclopedia", "", "DK", "General knowledge", "Grades 3 to 8", ["primary", "junior", ...INTL]),
  b("r-way-things", CAT.reference, "The Way Things Work Now", "David Macaulay", "DK", "Science and technology", "Grade 5 and up", ["primary", "junior", "senior", ...TECH, ...INTL]),
  b("r-constitution", CAT.reference, "The Constitution of Kenya, 2010", "", "National Council for Law Reporting (Kenya Law)", "Civics", "Grade 7 and up", ["junior", "senior", "ttc", ...TECH]),
  b("r-guinness", CAT.reference, "Guinness World Records", "", "Guinness World Records", "General knowledge", "All ages", ["primary", "junior", "senior", ...INTL], "New edition every year: a reading magnet"),
  b("r-merriam", CAT.reference, "Merriam-Webster's Collegiate Dictionary", "", "Merriam-Webster", "English", "Grade 9 and up", ["american"]),

  // Technical, teacher training and international course books
  b("t-stroud", CAT.textbook, "Engineering Mathematics", "K. A. Stroud, Dexter J. Booth", "Bloomsbury", "Mathematics", "Certificate and diploma", TECH),
  b("t-frank-wood", CAT.textbook, "Frank Wood's Business Accounting 1", "Frank Wood, Alan Sangster", "Pearson", "Accounting", "Certificate and diploma", [...TECH, "senior"]),
  b("t-hughes", CAT.textbook, "Hughes Electrical and Electronic Technology", "Edward Hughes", "Pearson", "Electrical engineering", "Certificate and diploma", TECH),
  b("t-kurose", CAT.textbook, "Computer Networking: A Top-Down Approach", "James F. Kurose, Keith W. Ross", "Pearson", "ICT", "Diploma", TECH),
  b("t-practical-electronics", CAT.activity, "Practical Electronics for Inventors", "Paul Scherz, Simon Monk", "McGraw-Hill", "Electronics", "Certificate and diploma", [...TECH, "senior"], "Hands-on projects for the workshop"),
  b("ttc-woolfolk", CAT.textbook, "Educational Psychology", "Anita Woolfolk", "Pearson", "Education", "Teacher trainees", ["ttc"]),
  b("ttc-freire", CAT.reference, "Pedagogy of the Oppressed", "Paulo Freire", "Bloomsbury", "Education", "Teacher trainees", ["ttc"]),
  b("c-igcse-maths", CAT.textbook, "Cambridge IGCSE Mathematics Core and Extended Coursebook", "Karen Morrison, Nick Hamshaw", "Cambridge University Press", "Mathematics", "IGCSE", ["cambridge"]),
  b("c-igcse-maths-wb", CAT.revision, "Cambridge IGCSE Mathematics Core and Extended Workbook", "Karen Morrison, Nick Hamshaw", "Cambridge University Press", "Mathematics", "IGCSE", ["cambridge"], "Practice questions to go with the coursebook"),
  b("c-igcse-bio", CAT.textbook, "Cambridge IGCSE Biology Coursebook", "Mary Jones, Geoff Jones", "Cambridge University Press", "Biology", "IGCSE", ["cambridge"]),
  b("e-igcse-maths-a", CAT.textbook, "Pearson Edexcel International GCSE (9-1) Mathematics A Student Book 1", "D. A. Turner, I. A. Potts", "Pearson", "Mathematics", "International GCSE", ["edexcel"]),
  b("e-cgp-maths", CAT.revision, "GCSE Maths Revision Guide (Higher)", "CGP Books", "CGP", "Mathematics", "GCSE", ["edexcel", "cambridge"]),
  b("ib-bio", CAT.textbook, "Oxford IB Diploma Programme: Biology Course Companion", "Andrew Allott, David Mindorff", "Oxford University Press", "Biology", "IB Diploma", ["ib"]),
  b("us-sat", CAT.revision, "The Official SAT Study Guide", "College Board", "College Board", "SAT", "Grades 10 to 12", ["american", "ib", "cambridge", "edexcel"], "Real practice tests from the makers of the SAT"),
  b("us-barrons-bio", CAT.revision, "Barron's AP Biology", "Deborah T. Goldberg", "Barron's (Kaplan)", "Biology", "AP", ["american"]),
];

/* ---------------------------------------------------------------- pure helpers */
const typeLabel = (key) => (DATA.types[key] && DATA.types[key].label) || key;
const typeList = () => TYPE_KEYS.map((k) => ({ key: k, label: typeLabel(k) }));
const pickType = (key, fallback) => (key && Object.prototype.hasOwnProperty.call(DATA.types, key) ? key : normaliseType(fallback));

/* Which resources a person sees: their school type; students only the ones open to all. */
function resourcesFor(type, role) {
  const student = String(role || "").toLowerCase() === "student";
  return RESOURCES.filter((x) => x.types.includes(type) && (!student || x.who === "all"))
    .map((x) => ({ ...x, kind_label: KIND_LABEL[x.kind] }));
}

const keyOf = (title) => String(title || "").toLowerCase().replace(/[^a-z0-9\u00c0-\u024f]+/g, " ").trim();

function suggestionsFor(type, catalogueTitles = []) {
  const have = new Set(catalogueTitles.map(keyOf));
  return SUGGESTED.filter((x) => x.types.includes(type)).map((x) => ({ ...x, in_catalogue: have.has(keyOf(x.title)) }));
}

/* ---------------------------------------------------------------- database */
async function schoolType(pool) {
  try {
    const q = await pool.request().query(`SELECT TOP 1 institutionType FROM SchoolSettings WHERE id = 1`);
    return normaliseType(q.recordset && q.recordset[0] && q.recordset[0].institutionType);
  } catch {
    return normaliseType(null);
  }
}

async function catalogueTitles(pool) {
  try {
    const q = await pool.request().query(`SELECT title FROM library_titles`);
    return (q.recordset || []).map((x) => x.title);
  } catch {
    return [];
  }
}

async function freeShelf(pool, { type, role } = {}) {
  const own = await schoolType(pool);
  const t = pickType(type, own);
  return { type: t, type_label: typeLabel(t), own_type: own, types: typeList(), kinds: KINDS.map(([key, label]) => ({ key, label })), rows: resourcesFor(t, role) };
}

async function suggested(pool, { type } = {}) {
  const own = await schoolType(pool);
  const t = pickType(type, own);
  return { type: t, type_label: typeLabel(t), own_type: own, types: typeList(), rows: suggestionsFor(t, await catalogueTitles(pool)) };
}

/* Add picked suggestions to the catalogue: [{ id, copies, shelf? }]. Books already there (same title) are skipped. */
async function addSuggested(pool, body, actor, { createTitle } = {}) {
  const items = Array.isArray(body && body.items) ? body.items.slice(0, 120) : [];
  if (!items.length) return { status: 400, body: { message: "Pick at least one book." } };
  const make = createTitle || require("./library").createTitle;
  const have = new Set((await catalogueTitles(pool)).map(keyOf));
  const added = [];
  const skipped = [];
  for (const it of items) {
    const s = SUGGESTED.find((x) => x.id === (it && it.id));
    if (!s) { skipped.push({ id: it && it.id, reason: "not on the list" }); continue; }
    if (have.has(keyOf(s.title))) { skipped.push({ id: s.id, title: s.title, reason: "already in the catalogue" }); continue; }
    const copies = Number.parseInt(it.copies === undefined || it.copies === "" ? 1 : it.copies, 10);
    const out = await make(pool, {
      title: s.title, author: s.author || null, publisher: s.publisher || null, subject: s.subject || null, level: s.level || null,
      category: s.category, shelf: it.shelf || null, copies: Number.isInteger(copies) ? copies : 1,
    }, actor);
    if (out && out.status && out.status >= 400) { skipped.push({ id: s.id, title: s.title, reason: (out.body && out.body.message) || "could not be added" }); continue; }
    have.add(keyOf(s.title));
    added.push({ id: s.id, title: s.title, title_id: out.id, copies: (out.copies || []).length, first: out.copies && out.copies[0] ? out.copies[0].accession_no : null });
  }
  const n = added.length;
  const copies = added.reduce((a, x) => a + x.copies, 0);
  const message = n
    ? `${n} book${n === 1 ? "" : "s"} added with ${copies} cop${copies === 1 ? "y" : "ies"}.${skipped.length ? ` ${skipped.length} skipped.` : ""} Print the stickers from the Catalogue.`
    : `Nothing added: ${skipped.map((x) => `${x.title || x.id} (${x.reason})`).join(", ")}.`;
  return { status: n ? 200 : 400, body: { added, skipped, message } };
}

module.exports = {
  KINDS, KIND_LABEL, RESOURCES, SUGGESTED, TYPE_KEYS,
  resourcesFor, suggestionsFor, keyOf, typeList, pickType,
  schoolType, freeShelf, suggested, addSuggested,
};
