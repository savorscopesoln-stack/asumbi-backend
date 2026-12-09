/* =========================================================================
   ASK LIBRARY (update 44). Pure data + pure functions, no database.

   A bank of learning experiences written the KICD way (learner activities that start with an
   action verb) for each family of learning areas, sorted by what they build:
       K  knowledge and understanding   (discuss, identify, explain, research, observe ...)
       S  skills, practice and doing    (practise, make, write, carry out, demonstrate ...)
       A  attitudes and values          (appreciate, value, respect, show care, enjoy ...)
   The scheme / lesson-plan generator (utils/askExperiences.js) draws from it when a lesson has no
   experience of a kind in the design. Documents never print the K / S / A label: the activity
   speaks for itself.

   No repetition: `pick()` starts at a place chosen from a seed (design, sub strand, lesson, kind)
   and walks the bank, skipping statements already used in the same document (`used`, a Set the
   caller keeps for the whole scheme). Only when a bank is exhausted does a statement come back.

   Placeholders:  {pl} learners / teacher trainees   {Pl} the same, capitalised
                  {t}  the sub strand name             {o}  an outcome, verb first
   ========================================================================= */

const FAMILIES = ["language", "math", "science", "social", "religious", "creative", "technical", "generic"];

/** The family of a learning area from its subject name (or design key). */
function familyOf(subject, key) {
  const s = `${subject || ""} ${key || ""}`.toLowerCase();
  if (/religious|\bcre\b|\bire\b|\bhre\b|christian|islamic|hindu|-cre\b|-ire\b|-hre\b/.test(s)) return "religious";
  if (/math|numeracy|number work/.test(s)) return "math";
  if (/computer|technical|technolog|building|electric|wood|metal|aviation|media|drawing|engineering|power mech|construction|marine|fisheries|garment|leather|automotive/.test(s)) return "technical";
  if (/science|biology|chemistry|physics|agricultur|home science|health|nutrition|environmental|hygiene/.test(s)) return "science";
  if (/creative|\bart\b|arts|music|craft|physical education|sports|theatre|film|movement|play\b|psychomotor/.test(s)) return "creative";
  if (/social|history|geography|business|citizenship|life skills|economic/.test(s)) return "social";
  if (/english|literature|french|german|arabic|mandarin|chinese|indigenous|sign language|literacy|language|kiswahili|fasihi/.test(s)) return "language";
  return "generic";
}

/* ---------------- the bank (English) ---------------- */
const BANK = {
  language: {
    K: [
      "{Pl} listen to a model text on {t} and identify its key features",
      "In pairs, {pl} discuss examples of {t} picked from a passage, poem or conversation",
      "{Pl} read a short text and pick out words and structures related to {t}",
      "{Pl} watch or listen to a recording and answer questions on {t}",
      "In groups, {pl} explain the rules or features of {t} with the help of charts and examples",
      "{Pl} compare correct and incorrect examples of {t} and say what makes them different",
      "{Pl} look up new words met in {t} in print or digital dictionaries and note their meanings",
      "{Pl} brainstorm what they already know about {t} and build a word web on the board",
      "{Pl} identify examples of {t} in newspapers, storybooks or digital texts",
      "In groups, {pl} analyse a sample text to find out how {t} is used",
    ],
    S: [
      "{Pl} practise {t} through a language game, song or tongue twister",
      "In pairs, {pl} role-play a conversation that applies {t}",
      "{Pl} write sentences or a short paragraph applying {t} and read them to a partner",
      "{Pl} complete a gap-filling or matching exercise on {t}",
      "In groups, {pl} prepare and present a short dialogue, poem or story that uses {t}",
      "{Pl} record themselves on a digital device practising {t} and play it back to improve",
      "{Pl} make flash cards or a word wall on {t} for the class language corner",
      "{Pl} construct their own examples of {t} and exchange them for peer correction",
      "{Pl} edit a short passage, correcting errors related to {t}",
      "{Pl} perform a short skit or reader's theatre that brings out {t}",
    ],
    A: [
      "{Pl} appreciate the importance of {t} in clear and confident communication",
      "{Pl} show respect by taking turns and listening attentively as peers share their work on {t}",
      "{Pl} value one another's efforts by giving kind and helpful feedback on {t}",
      "{Pl} appreciate the use of polite and respectful language as they practise {t}",
      "{Pl} develop a love for reading by choosing a text related to {t} to enjoy at home",
      "{Pl} celebrate one another's progress in {t} through a class display",
      "{Pl} enjoy using {t} in conversations with family and friends",
    ],
  },
  math: {
    K: [
      "{Pl} discuss real-life situations at home, in the market or on the farm where {t} is used",
      "In groups, {pl} explore patterns and relationships in {t} using concrete objects or charts",
      "{Pl} observe a worked example on {t} and explain each step to a partner",
      "{Pl} identify the correct method for a problem on {t} and give reasons",
      "{Pl} brainstorm what they already know about {t} and list the key terms",
      "{Pl} compare different methods of working out problems on {t}",
      "{Pl} watch a demonstration or video clip on {t} and answer questions",
      "{Pl} discuss common errors in {t} and how to avoid them",
    ],
    S: [
      "In pairs, {pl} work out problems on {t} and check each other's answers",
      "{Pl} use concrete objects, number cards or charts to model {t}",
      "{Pl} solve word problems on {t} drawn from shopping, farming, transport and sports",
      "{Pl} make and use a simple chart or model to show {t}",
      "{Pl} play a mathematical or digital game involving {t}",
      "{Pl} create their own problems on {t} and exchange them for a partner to solve",
      "{Pl} carry out a short class activity that applies {t} and record the results",
      "Individually, {pl} practise a graded set of exercises on {t}",
    ],
    A: [
      "{Pl} appreciate the use of {t} in solving problems in daily life",
      "{Pl} show patience and accuracy as they work through problems on {t} together",
      "{Pl} value honest work by checking their own answers on {t} before sharing them",
      "{Pl} develop interest in mathematics by sharing where they have seen {t} at home or in the community",
      "{Pl} respect the different ways peers solve problems on {t}",
      "{Pl} appreciate the role of {t} in careers such as trade, engineering and farming",
    ],
  },
  science: {
    K: [
      "{Pl} observe specimens, models or pictures related to {t} and record what they see",
      "In groups, {pl} discuss the key ideas of {t} and relate them to things around them",
      "{Pl} research {t} from print and digital resources and share their findings",
      "{Pl} predict the outcome of a simple investigation on {t} and give reasons",
      "{Pl} watch a demonstration or video on {t} and explain what happens",
      "{Pl} classify examples from the local environment using features studied in {t}",
      "{Pl} brainstorm questions they would like to answer about {t}",
      "{Pl} discuss the effects of {t} on health, food security or the environment in their community",
    ],
    S: [
      "In groups, {pl} carry out a simple experiment or investigation on {t} and record the results",
      "{Pl} draw and label diagrams related to {t}",
      "{Pl} make a model or chart that illustrates {t} using locally available materials",
      "{Pl} collect and organise data on {t} in a table and present it",
      "{Pl} handle apparatus and materials for {t} safely, following given instructions",
      "{Pl} conduct a walk in the school compound to observe {t} and write a short report",
      "{Pl} demonstrate a practical skill related to {t} as peers observe and give feedback",
      "{Pl} keep a simple journal of observations made during {t}",
    ],
    A: [
      "{Pl} appreciate the role of {t} in health, food security and the environment",
      "{Pl} show care for living things and the environment while studying {t}",
      "{Pl} value safety by following the rules when handling materials in {t}",
      "{Pl} respect evidence by reporting their observations on {t} honestly",
      "{Pl} develop interest in science by sharing one question about {t} to explore at home",
      "{Pl} appreciate the contribution of {t} to better living in the community",
    ],
  },
  social: {
    K: [
      "{Pl} research {t} from print and digital resources and make notes",
      "In groups, {pl} discuss the main issues in {t} and present their views",
      "{Pl} study maps, pictures or documents related to {t} and answer questions",
      "{Pl} listen to a resource person or watch a video clip on {t}",
      "{Pl} compare examples of {t} in their county, in Kenya and in other parts of the world",
      "{Pl} debate a question arising from {t}",
      "{Pl} brainstorm what they know about {t} and identify what they need to find out",
      "{Pl} examine case studies on {t} and draw conclusions",
    ],
    S: [
      "{Pl} draw a map, timeline, chart or diagram to summarise {t}",
      "In groups, {pl} role-play a situation related to {t}",
      "{Pl} carry out a short survey or interview in the community on {t} and present the findings",
      "{Pl} prepare a poster or digital presentation on {t}",
      "{Pl} write a short report or essay on {t}",
      "{Pl} organise a class debate or panel discussion on {t}",
      "{Pl} make a scrapbook of newspaper cuttings and pictures on {t}",
    ],
    A: [
      "{Pl} appreciate the contribution of {t} to national unity and development",
      "{Pl} respect different views and cultures as they discuss {t}",
      "{Pl} show concern for the community by suggesting one action related to {t}",
      "{Pl} value good citizenship by relating {t} to their responsibilities at home and in school",
      "{Pl} appreciate Kenya's diversity and heritage as reflected in {t}",
      "{Pl} embrace honesty and fairness in matters related to {t}",
    ],
  },
  religious: {
    K: [
      "{Pl} read the relevant scripture or text on {t} and discuss its meaning",
      "In groups, {pl} narrate or retell the story or teaching on {t}",
      "{Pl} identify lessons learnt from {t}",
      "{Pl} listen to a resource person or watch a video clip on {t}",
      "{Pl} discuss how the teaching on {t} applies to life today",
      "{Pl} explain key terms and teachings related to {t}",
      "{Pl} brainstorm real-life situations where the teaching on {t} is needed",
    ],
    S: [
      "{Pl} role-play or dramatise the story or teaching on {t}",
      "{Pl} memorise and recite a key verse related to {t}",
      "{Pl} write a key verse or teaching on {t} on flash cards and display it",
      "{Pl} compose and sing a song or poem on {t}",
      "{Pl} draw and colour pictures that illustrate {t}",
      "{Pl} make a simple chart of lessons learnt from {t}",
      "{Pl} write a short prayer or reflection inspired by {t}",
    ],
    A: [
      "{Pl} appreciate the teaching on {t} and how it guides their daily conduct",
      "{Pl} show love, kindness and respect to others in line with the teaching on {t}",
      "{Pl} desire to live out the lessons of {t} at home, in school and in the community",
      "{Pl} respect the beliefs of others as they share their reflections on {t}",
      "{Pl} value prayer and reflection by sharing one way {t} will guide their actions",
      "{Pl} uphold integrity and responsibility as taught in {t}",
    ],
  },
  creative: {
    K: [
      "{Pl} watch a live or recorded performance or display on {t} and talk about what they observe",
      "In groups, {pl} discuss the elements, techniques and materials used in {t}",
      "{Pl} identify safety measures to observe during {t}",
      "{Pl} explore different ways of performing or creating {t}",
      "{Pl} listen to or view samples of {t} and describe them",
      "{Pl} research the cultural background of {t} from resource persons or digital media",
    ],
    S: [
      "{Pl} practise the skills of {t} individually, in pairs and in groups",
      "{Pl} create an item or a short piece on {t} using locally available materials",
      "{Pl} perform {t} for peers and receive feedback",
      "{Pl} improvise costumes, props or instruments for {t}",
      "{Pl} demonstrate a technique in {t} as peers observe",
      "{Pl} keep a portfolio of their work on {t}",
      "{Pl} practise and refine their work on {t} for a class showcase",
    ],
    A: [
      "{Pl} appreciate their own and others' work in {t}",
      "{Pl} show respect and fair play while taking part in {t}",
      "{Pl} enjoy taking part in {t} as a way of expressing themselves",
      "{Pl} value the cultural heritage expressed through {t}",
      "{Pl} celebrate creativity by displaying their work on {t} in the class corner",
      "{Pl} show care for the materials, instruments and equipment used in {t}",
    ],
  },
  technical: {
    K: [
      "{Pl} identify the tools, equipment and materials used in {t} and state their uses",
      "In groups, {pl} discuss the procedure and safety precautions for {t}",
      "{Pl} watch a demonstration or video on {t} and outline the steps",
      "{Pl} research current applications of {t} in industry and the community",
      "{Pl} examine samples or models related to {t} and describe their features",
      "{Pl} explain the key terms and concepts of {t} using charts and examples",
    ],
    S: [
      "{Pl} carry out a practical task on {t} following the correct procedure",
      "{Pl} make a simple project or item that applies {t}",
      "{Pl} use the appropriate tools and equipment for {t} safely",
      "{Pl} draw or sketch plans and diagrams for {t}",
      "{Pl} repair any faults found when they test their work on {t}",
      "{Pl} record the steps they followed in {t} in a practical journal",
    ],
    A: [
      "{Pl} value safety by observing workshop and laboratory rules throughout {t}",
      "{Pl} appreciate the role of {t} in creating jobs and solving problems in the community",
      "{Pl} show care for the tools, equipment and materials used in {t}",
      "{Pl} respect the work of others and share tools responsibly during {t}",
      "{Pl} embrace accuracy and good workmanship in {t}",
    ],
  },
  generic: {
    K: [
      "In groups, {pl} discuss the key ideas of {t} using the learning resources and explain them to the class",
      "{Pl} read about {t} and answer questions on the main points",
      "{Pl} research {t} from print and digital resources and share their findings",
      "{Pl} brainstorm what they already know about {t} and list questions to explore",
      "{Pl} watch a video clip or demonstration on {t} and discuss it",
      "{Pl} compare examples related to {t} and explain the differences",
    ],
    S: [
      "{Pl} carry out a practical task, exercise or role play that applies {t}",
      "In pairs, {pl} practise what they have learnt about {t} and present their work",
      "{Pl} prepare a chart, poster or digital presentation on {t}",
      "{Pl} write a short summary of {t} in their own words",
      "{Pl} demonstrate what they have learnt about {t} to their peers",
    ],
    A: [
      "{Pl} appreciate the place of {t} in daily life, working together and respecting each other's views",
      "{Pl} value teamwork by sharing tasks fairly during activities on {t}",
      "{Pl} show respect for each other's ideas while discussing {t}",
      "{Pl} appreciate the value of {t} in caring for themselves, others and the environment",
    ],
  },
};

/* Teacher trainees (DTE): professional experiences added to every family */
const TRAINEE = {
  K: [
    "{Pl} study the learners' curriculum design for {t} and analyse its outcomes, experiences and assessment",
    "{Pl} research approaches and resources suitable for teaching {t} to young learners",
    "{Pl} discuss misconceptions learners commonly have about {t} and how to address them",
    "{Pl} examine how {t} links to the competencies, values and pertinent issues in the learners' designs",
  ],
  S: [
    "{Pl} plan and microteach a short lesson on {t}, then receive peer feedback",
    "{Pl} improvise teaching and learning resources for {t} from locally available materials",
    "{Pl} design an assessment tool (checklist, rating scale or rubric) for {t}",
    "{Pl} prepare a lesson plan on {t} for a learner-centred lesson",
  ],
  A: [
    "{Pl} appreciate the need to make lessons on {t} inclusive for learners with diverse needs",
    "{Pl} value reflective practice by noting one way to improve their own teaching of {t}",
    "{Pl} show patience and care when supporting learners who find {t} difficult",
    "{Pl} reflect on and share the place of {t} in their own teaching, respecting each other's views",
  ],
};

/* Kiswahili (infinitives, the KICD style of Kiswahili designs) */
const BANK_SW = {
  K: [
    "kujadili na wenzake mawazo makuu kuhusu {t} kwa kutumia vifaa vya kujifunzia",
    "kusikiliza au kusoma kifungu kuhusu {t} na kujibu maswali katika kikundi",
    "kutambua vipengele muhimu vya {t} katika matini mbalimbali akishirikiana na wenzake",
    "kutafiti kuhusu {t} vitabuni au mtandaoni na kuwasilisha matokeo katika kikundi",
    "kulinganisha mifano sahihi na isiyo sahihi ya {t} akiwa katika kikundi",
    "kutazama video au picha kuhusu {t} na kueleza alichojifunza katika kikundi",
    "kuchunguza matumizi ya {t} katika magazeti, vitabu au vifaa vya kidijitali",
  ],
  S: [
    "kutunga sentensi au kifungu kifupi kuhusu {t} na kuwasomea wenzake katika kikundi",
    "kuigiza mazungumzo yanayohusu {t} akiwa na mwenzake katika jozi",
    "kujaza mapengo au kufanya zoezi la kuoanisha kuhusu {t} katika daftari",
    "kuandika kwa hati nadhifu kazi inayohusu {t} na kuwasilisha kwa wenzake",
    "kutumia kifaa cha kidijitali kurekodi akijizoeza {t} na kujisikiliza",
    "kucheza mchezo wa lugha unaohusu {t} katika kikundi",
    "kuunda kadi za maneno au chati kuhusu {t} kwa ajili ya kona ya lugha",
  ],
  A: [
    "kuthamini umuhimu wa {t} katika mawasiliano ya kila siku",
    "kuheshimu maoni ya wenzake katika kikundi wanapojadili {t}",
    "kufurahia kushiriki katika shughuli za {t} pamoja na wenzake",
    "kuonyesha upendo na ushirikiano katika kikundi wanapofanya kazi ya {t}",
    "kujali kazi ya wenzake kwa kutoa maoni ya kujenga kuhusu {t} katika kikundi",
    "kudumisha matumizi ya lugha ya adabu katika shughuli za {t}",
  ],
};
const TRAINEE_SW = {
  K: ["kutathmini muundo wa mtaala wa wanafunzi kuhusu {t} katika kikundi", "kutafiti mbinu za kufundishia {t} katika shule za msingi"],
  S: ["kutayarisha na kufundisha kipindi kifupi cha {t} katika ufundishaji kielelezo na kupokea maoni ya wenzake", "kubuni zana za kufundishia {t} kwa kutumia vifaa vinavyopatikana katika mazingira"],
  A: ["kuthamini mahitaji ya wanafunzi wote katika ufundishaji wa {t}", "kujali wanafunzi wanaopata changamoto katika kujifunza {t}"],
};

/* Experiences written from one of the sub strand's outcomes ({o}: "identify the parts of a flower") */
const OUTCOME = {
  K: [
    "In groups, {pl} read and discuss, then {o}",
    "{Pl} use the learning resources to find out and {o}, then share their findings",
    "Guided by questions from the teacher, {pl} {o}",
    "{Pl} observe a demonstration or pictures, then {o}",
  ],
  S: [
    "In pairs or groups, {pl} {o}, and present their work",
    "{Pl} carry out a task in which they {o}, then check each other's work",
    "Individually, {pl} apply what they have learnt to {o}",
    "{Pl} demonstrate to their peers how to {o}",
  ],
  A: [
    "{Pl} talk about why they {o}, listening to and respecting each other's views",
    "In groups, {pl} give examples from home, school or the community of how people {o}",
    "{Pl} share how they will {o} at home and in school, respecting each other's views",
  ],
};
const OUTCOME_SW = {
  K: ["kujadili na wenzake katika kikundi jinsi ya {o}", "kutafuta katika vifaa vya kujifunzia jinsi ya {o} na kuwaeleza wenzake"],
  S: ["kufanya zoezi la {o} katika jozi na kuwasilisha kazi yake", "kutumia alichojifunza ili {o} na kukaguliwa na wenzake"],
  A: ["kuthamini juhudi za {o} katika maisha ya kila siku", "kuonyesha upendo na ushirikiano katika kikundi wanapojizoeza {o}"],
};

/* Learning resources and assessment, by family (rotated per lesson) */
const RESOURCES = {
  language: ["learner's book and teacher's guide", "charts and flash cards", "audio and video recordings", "storybooks and graded readers", "print and digital dictionaries", "newspapers and magazines", "digital devices", "word puzzles and language games"],
  math: ["learner's book and teacher's guide", "counters, number cards and abacus", "place value and number charts", "rulers, measuring tapes and containers", "geometrical instruments", "graph paper", "calculators and digital devices", "real objects from the environment"],
  science: ["learner's book and teacher's guide", "specimens and real objects from the environment", "laboratory apparatus and chemicals", "charts, models and pictures", "digital devices and video clips", "hand lenses and measuring instruments", "the school garden or compound", "locally available materials"],
  social: ["learner's book and teacher's guide", "atlas and wall maps", "pictures and photographs", "newspaper cuttings", "resource persons", "digital devices and video clips", "the Constitution of Kenya and other documents", "the local environment"],
  religious: ["the Bible / Qur'an / Hindu scriptures", "learner's book and teacher's guide", "pictures and flash cards", "audio and video clips", "resource persons", "charts", "songs and hymn books"],
  creative: ["learner's book and teacher's guide", "locally available materials", "musical instruments", "costumes and props", "audio and video recordings", "the playing field and sports equipment", "art materials (paper, crayons, paint, clay)", "digital devices"],
  technical: ["learner's book and teacher's guide", "tools and equipment", "workshop or laboratory materials", "charts, drawings and models", "computers and digital devices", "manufacturers' manuals", "safety gear", "samples and specimens"],
  generic: ["learner's book and teacher's guide", "charts and pictures", "digital devices", "resource persons", "realia from the environment", "print materials"],
};
const RESOURCES_SW = ["kitabu cha mwanafunzi na mwongozo wa mwalimu", "kadi za maneno na chati", "vifaa vya kidijitali", "kapu maneno na mti maneno", "magazeti na majarida", "kamusi", "rekodi za sauti na video", "vitabu vya hadithi"];
const ASSESS = {
  first: ["Oral questions; observation", "Question and answer; observation of group work"],
  middle: ["Observation checklist; peer assessment", "Written exercise; oral questions", "Practical task with a rating scale", "Oral questions; portfolio entry", "Observation; self-assessment", "Project work with a rubric; observation"],
  last: ["Written exercise; oral questions", "Short quiz; self-assessment", "Assignment marked with feedback; observation"],
};
const ASSESS_SW = {
  first: ["Maswali ya mdomo; uchunguzi"],
  middle: ["Orodha hakiki; tathmini ya wenzake", "Zoezi la kuandika; maswali ya mdomo", "Kazi ya vitendo; kipimo cha ukadiriaji", "Uchunguzi; kujitathmini"],
  last: ["Zoezi la kuandika; maswali ya mdomo", "Jaribio fupi; kujitathmini"],
};

/* Another way of doing the same activity, for long sub strands that have used every frame */
const TAILS = {
  K: [", then share their findings with the class", " and note the main points in their exercise books", ", using print and digital resources", " and present a summary to another group", ", guided by questions from the teacher"],
  S: [", working in small groups", ", then display their work in a gallery walk", " and assess each other's work using a simple checklist", ", as the teacher gives individual support", " and keep the work in their portfolios", ", using locally available materials"],
  A: [" and share their reflections with the class", ", giving examples from their own lives", ", in a short class circle", " and write one personal commitment in their journals"],
};
const TAILS_SW = {
  K: [" kisha kuwaeleza wenzake darasani", " na kuandika hoja kuu daftarini"],
  S: [" kisha kuonyesha kazi darasani", " na kuhifadhi kazi katika jalada lake"],
  A: [" na kutoa mifano ya maisha yake", " katika mduara wa darasa"],
};

/* Extended activity (after the lesson: home, school, community) */
const EXTENDED = {
  language: ["At home, {pl} use what they learnt about {t} in a conversation with a family member and report back", "{Pl} find two examples of {t} in a newspaper, storybook or on the radio and share them in the next lesson", "{Pl} write a short paragraph on a topic of their choice applying {t}"],
  math: ["{Pl} find and solve two real-life problems on {t} at home or in the market", "{Pl} make a simple chart or model on {t} to display in the class corner", "{Pl} explain to a family member how they worked out a problem on {t}"],
  science: ["{Pl} observe {t} at home or in the community and write down what they find", "With the help of a parent or guardian, {pl} carry out a simple safe activity on {t} and report back", "{Pl} collect pictures or materials related to {t} for the class nature corner"],
  social: ["{Pl} interview a parent, guardian or elder on {t} and share the findings in class", "{Pl} collect newspaper cuttings or pictures on {t} for a class scrapbook", "{Pl} identify one way to apply what they learnt about {t} in their community"],
  religious: ["{Pl} share the teaching on {t} with their family and note one way to live it out during the week", "{Pl} memorise a key verse or saying related to {t}", "{Pl} do one act of kindness at home in line with the teaching on {t} and report back"],
  creative: ["{Pl} practise {t} at home and showcase it in the next lesson", "{Pl} collect locally available materials for the next activity on {t}", "{Pl} watch or listen to a performance related to {t} in the community and talk about it in class"],
  technical: ["{Pl} identify where {t} is applied in their home or community and report back", "{Pl} sketch a simple plan for a small project on {t}", "{Pl} research a career related to {t} and share their findings"],
  generic: ["{Pl} share what they learnt about {t} with a family member and report back", "{Pl} find out more about {t} from print or digital resources for the next lesson"],
};
const EXTENDED_TRAINEE = ["{Pl} prepare a short lesson plan on {t} for a learner-centred lesson and share it with a peer for feedback", "{Pl} improvise one teaching and learning resource on {t} for their portfolio", "{Pl} observe a lesson on {t} during school experience and write a short reflection"];
const EXTENDED_SW = ["Nyumbani, kutumia alichojifunza kuhusu {t} katika mazungumzo na mwanafamilia na kuwaeleza wenzake darasani", "kutafuta mifano ya {t} katika magazeti, vitabu au redio na kuiwasilisha katika kipindi kijacho", "kuandika kifungu kifupi kinachohusu {t} na kumsomea mzazi au mlezi"];

/* ---------------- functions ---------------- */
// Pure text helpers are called thousands of times per scheme on the same library lines; a small cache
// (cleared when it grows past 20,000 entries) keeps scheme generation fast. Output is unchanged.
const memo = (fn) => { const m = new Map(); return (s) => { const k = s == null ? "" : String(s); let v = m.get(k); if (v === undefined) { if (m.size > 20000) m.clear(); v = fn(k); m.set(k, v); } return v; }; };
const clean = memo((s) => s.replace(/\s+/g, " ").trim());
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
const keyOf = memo((t) => t.toLowerCase().replace(/[^a-z0-9\u00C0-\u024F]+/g, " ").trim());

/* The sub strand name as it reads inside a sentence: the focus after a colon ("Extensive Reading:
   Independent Reading" -> "independent reading"), in lower case unless it holds a proper noun. */
const PROPER = /\b(God|Jesus|Christ|Allah|Prophet|Muhammad|Bible|Qur'?an|Hadith|Sunnah|Christian\w*|Islam\w*|Muslim\w*|Hindu\w*|Kenya\w*|Africa\w*|East|English|Kiswahili|French|German|Arabic|Mandarin|Chinese|KSL|ICT|CBC|CBE|KICD|PP\d|[A-Z]{2,}|Mount|Lake|River|Holy|Spirit|Lord|Church|Torah|Vedas?|Gita|Ramayana|Mahabharata|Abraham|Moses|Noah|David|Daniel|Joseph|Ruth|Esther|Elijah|Paul|Peter|Mary|John|Jerusalem|Israel\w*|Egypt|Sabbath|Easter|Christmas|Ramadhan|Ramadan|Eid|Diwali|Hajj|Zakat|Swahili|Bantu|Nilot\w*|Cushit\w*|Covid\w*|HIV|AIDS|Internet|Microsoft|Excel|Word|Python|Scratch)\b/;
function topicPhrase(name, sw) {
  let t = clean(name).replace(/[.;:,]+$/, "");
  const m = t.match(/^[^:]{3,80}:\s*(.{3,})$/);
  if (m) t = m[1];
  t = t.replace(/^\d+(\.\d+)*\s+/, "");
  if (!t) return clean(name);
  if (!sw && PROPER.test(t)) return t;
  if (sw && /\b[A-Z]{2,}\b/.test(t)) return t;
  return t.split(" ").map((w) => (/^[A-Z][a-z\u00C0-\u024F'’-]*$/.test(w) ? w.toLowerCase() : w)).join(" ");
}

function fill(tpl, v) {
  return clean(tpl
    .replace(/\{Pl\}/g, cap(v.pl || "learners"))
    .replace(/\{pl\}/g, v.pl || "learners")
    .replace(/\{t\}/g, v.t || "the topic")
    .replace(/\{o\}/g, v.o || ""));
}

/** The statements of one family and kind (trainee extras first for DTE, so professional work shows). */
function bankFor(kind, opt) {
  if (opt.sw) return [...(opt.trainee ? TRAINEE_SW[kind] : []), ...BANK_SW[kind]];
  const fam = BANK[opt.family] || BANK.generic;
  return [...(opt.trainee ? TRAINEE[kind] : []), ...fam[kind], ...(opt.family !== "generic" ? BANK.generic[kind] : [])];
}

/**
 * One statement of `kind` for the topic, not yet used in this document.
 * @param {"K"|"S"|"A"} kind
 * @param {object} opt { family, sw, trainee, pl, topic, seed, used:Set, accept:(text)=>boolean }
 * @returns {string} "" if nothing fits
 */
function pick(kind, opt) {
  const list = bankFor(kind, opt);
  if (!list.length) return "";
  const proSet = new Set(opt.trainee ? (opt.sw ? TRAINEE_SW : TRAINEE)[kind] : []);
  const genSet = new Set(!opt.sw && opt.family !== "generic" ? BANK.generic[kind] : []);
  const start = hash(`${opt.seed || ""}|${kind}`) % list.length;
  const v = { pl: opt.pl, t: opt.topic };
  const cands = [];
  for (let j = 0; j < list.length; j++) {
    const tpl = list[(start + j) % list.length];
    const text = fill(tpl, v);
    if (opt.accept && !opt.accept(text)) continue;
    cands.push({ tpl: `t|${keyOf(tpl)}`, pair: `p|${keyOf(tpl)}|${keyOf(v.t || "")}`, text, rank: proSet.has(tpl) ? 0 : genSet.has(tpl) ? 2 : 1 });
  }
  // teacher trainees: the professional (teaching) experiences first; then the learning area's own; general last
  cands.sort((a, b) => a.rank - b.rank);
  if (!cands.length) return "";
  const u = opt.used;
  // 1. a sentence frame not used anywhere in the document yet; 2. not used for this sub strand;
  // 3. a long sub strand that has used every frame: the same frame done another way (a fresh tail)
  let c = u && (cands.find((x) => !u.has(x.tpl)) || cands.find((x) => !u.has(x.pair)));
  if (!c && u) {
    const tails = (opt.sw ? TAILS_SW : TAILS)[kind] || [];
    outer: for (const tl of tails) {
      for (const x of cands) {
        const text = `${x.text}${tl}`;
        const pair = `${x.pair}|${keyOf(tl)}`;
        if (u.has(pair) || (opt.accept && !opt.accept(text))) continue;
        c = { ...x, pair, text }; break outer;
      }
    }
  }
  c = c || cands[0];
  if (u) { u.add(c.tpl); u.add(c.pair); }
  return c.text;
}

/** An experience written from an outcome; tries the templates from a seeded start. */
function fromOutcomeLib(kind, outcome, opt) {
  const list = (opt.sw ? OUTCOME_SW : OUTCOME)[kind] || [];
  if (!list.length || !outcome) return "";
  const start = hash(`${opt.seed || ""}|o|${kind}`) % list.length;
  const verb = (outcome.match(/^[a-z\u00C0-\u024F]+/i) || [""])[0].toLowerCase();
  for (let j = 0; j < list.length; j++) {
    const tpl = list[(start + j) % list.length];
    if (verb && new RegExp(`\\b${verb}\\b`, "i").test(tpl.split("{o}")[0])) continue; // "apply ... to apply"
    const text = fill(tpl, { pl: opt.pl, o: outcome });
    if (opt.accept && !opt.accept(text)) continue;
    const k = `o|${keyOf(text)}`;
    if (opt.used && opt.used.has(k)) continue;
    if (opt.used) opt.used.add(k);
    return text;
  }
  return "";
}

/** "Learner's book and teacher's guide, charts and flash cards, digital devices" for one lesson. */
function resourcesFor(family, seed, sw, trainee, opts = {}) {
  const list = sw ? RESOURCES_SW : (RESOURCES[family] || RESOURCES.generic);
  // update 47: when the row already names the KICD-approved book and guide, skip the generic "learner's book" item
  const first = opts.namedBooks ? null : trainee ? (sw ? "Mitaala ya wanafunzi, kitabu cha kozi na mwongozo wa mkufunzi" : "Learners' curriculum designs, course book and tutor's guide") : list[0];
  const rest = list.slice(1);
  const start = hash(`${seed}|r`) % rest.length;
  const chosen = [first, rest[start % rest.length], rest[(start + 2) % rest.length], rest[(start + 4) % rest.length]];
  const out = [...new Set(chosen.filter(Boolean))].join(", ");
  return cap(out);
}

/** Assessment for a lesson by its place in the sub strand: start, middle, last. */
function assessmentFor(index, count, seed, sw) {
  const A = sw ? ASSESS_SW : ASSESS;
  const part = count <= 1 ? "last" : index === 0 ? "first" : index === count - 1 ? "last" : "middle";
  const list = A[part];
  return list[hash(`${seed}|a|${index}`) % list.length];
}

/** An extended activity for a lesson plan. */
function extendedFor(family, opt) {
  const list = opt.sw ? EXTENDED_SW : opt.trainee ? [...EXTENDED_TRAINEE, ...(EXTENDED[family] || EXTENDED.generic)] : (EXTENDED[family] || EXTENDED.generic);
  const t = list[hash(`${opt.seed || ""}|x`) % list.length];
  return cap(fill(t, { pl: opt.pl, t: opt.topic }));
}

/** How the lesson is organised, read from its learning experiences. */
function organisationFor(exp, opt) {
  const all = (exp || []).join(" ").toLowerCase();
  const modes = [];
  if (/individual/.test(all)) modes.push(opt.sw ? "kila mmoja" : "individually");
  if (/\bpairs?\b|partner|jozi/.test(all)) modes.push(opt.sw ? "katika jozi" : "in pairs");
  if (/group|vikundi|kikundi/.test(all)) modes.push(opt.sw ? "katika vikundi vidogo" : "in small groups");
  if (/class|plenary|darasa/.test(all) || !modes.length) modes.push(opt.sw ? "darasa zima" : "as a whole class");
  const where = /field|garden|compound|outside|walk|trip|nje|uwanja/.test(all) ? (opt.sw ? "darasani na nje ya darasa" : "in the classroom and outside (school compound or field)")
    : /laborator|workshop|apparatus|maabara|karakana/.test(all) ? (opt.sw ? "maabara au karakana" : "in the laboratory or workshop") : (opt.sw ? "darasani" : "in the classroom");
  if (opt.sw) return cap(`Wanafunzi wanafanya kazi ${modes.join(", ")}; ${where}. Mahitaji maalum yazingatiwe katika upangaji wa vikundi.`);
  const who = cap(opt.pl || "learners");
  return `${who} work ${modes.join(", ")}, ${where}. Groups are mixed in ability, and learners with special needs are seated and supported to take part fully.`;
}

/** Every statement in the bank (for tests and the size report). */
function allStatements() {
  const out = [];
  for (const fam of FAMILIES) for (const k of ["K", "S", "A"]) for (const t of BANK[fam][k]) out.push({ family: fam, kind: k, text: t, sw: false });
  for (const k of ["K", "S", "A"]) for (const t of TRAINEE[k]) out.push({ family: "trainee", kind: k, text: t, sw: false });
  for (const k of ["K", "S", "A"]) for (const t of BANK_SW[k]) out.push({ family: "kiswahili", kind: k, text: t, sw: true });
  for (const k of ["K", "S", "A"]) for (const t of TRAINEE_SW[k]) out.push({ family: "kiswahili-trainee", kind: k, text: t, sw: true });
  return out;
}

module.exports = { extendedFor, organisationFor, topicPhrase, familyOf, pick, fromOutcomeLib, resourcesFor, assessmentFor, allStatements, fill, FAMILIES, BANK, BANK_SW, TRAINEE, OUTCOME, OUTCOME_SW, hash };
