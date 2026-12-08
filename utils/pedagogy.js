/* =========================================================================
   BETTER APPROACHES FOR A LESSON (update 36, Professional Documents)
   suggestApproaches(ctx) -> up to 4 research-backed ways to teach THIS lesson, ranked for the subject,
   the topic, what the outcomes ask learners to do, the class level and the school's format. Each comes
   with why it fits, the evidence (source + link), how to organise the class, a quick check for
   understanding, differentiation, and a full procedure already timed to the lesson and written in the
   format's own step columns, so "Use this approach" can drop it into the plan.

   Evidence used (read November 2026):
     EEF Teaching and Learning Toolkit: metacognition +8 months (2025 update), oral language +6, feedback +6,
       collaborative learning +5, mastery learning +5 (higher in maths and science, and in primary), peer tutoring +5.
     Rosenshine (2012) Principles of Instruction: daily review, small steps, many questions to all, models and
       worked examples, guided practice, checks for understanding, about 80 % success.
     Polanin et al. (2024): meta-analysis of 61 RCTs of the 5E model, science outcomes g = 0.82.
     EEF Improving Mathematics guidance: manipulatives and representations as a temporary scaffold.
     Teaching at the Right Level: Kenyan RCT in 121 primary schools; Teach For Kenya pilot 2026.
     Tusome (Kenya): Class 2 learners meeting the reading benchmark roughly doubled (English and Kiswahili).
     KICD Basic Education Curriculum Framework: learner-centred, inquiry, experiential learning, key inquiry questions.
     KICD DTE Micro Teaching curriculum design (2024): plan, teach, critique, re-plan, re-teach.
========================================================================= */

const EVIDENCE = {
  rosenshine: { text: "Rosenshine's Principles of Instruction: short daily review, new material in small steps, many questions to every learner, worked examples and guided practice until about 80% of answers are right.", source: "Rosenshine (2012), American Educator", url: "https://aft.org/sites/default/files/Rosenshine.pdf" },
  metacognition: { text: "Teaching learners to plan, monitor and evaluate their own work adds about eight months' progress in a year, across subjects and ages.", source: "EEF Teaching and Learning Toolkit, metacognition (2025 update)", url: "https://educationendowmentfoundation.org.uk/news/updates-ten-strands-toolkit" },
  oral: { text: "Structured talk (questioning, discussion, thinking aloud) adds about six months' progress, and helps disadvantaged learners most.", source: "EEF Toolkit, oral language approaches", url: "https://educationendowmentfoundation.org.uk/education-evidence/teaching-learning-toolkit/oral-language-interventions" },
  collaborative: { text: "Well-structured group work and peer tutoring each add about five months' progress; every member needs a clear role.", source: "EEF Toolkit, collaborative learning and peer tutoring", url: "https://www.ase.org.uk/sites/default/files/Closing%20the%20Disadvantage%20Gap%20(EEF%20Toolkit)%20ASE%20IIS.pdf" },
  mastery: { text: "Mastery learning (secure each step before moving on, with extra support for those not there yet) adds about five months, more in primary, maths and science.", source: "EEF Toolkit, mastery learning", url: "https://educationendowmentfoundation.org.uk/education-evidence/teaching-learning-toolkit/mastery-learning" },
  fiveE: { text: "A meta-analysis of 61 randomised trials found the 5E inquiry cycle (engage, explore, explain, elaborate, evaluate) clearly improved science results (effect size 0.82).", source: "Polanin et al. (2024), AERA Open", url: "https://journals.sagepub.com/doi/10.1177/23328584241269866" },
  maths: { text: "Concrete objects and pictures, linked explicitly to the symbols and removed once learners are independent, build understanding; number lines and diagrams are especially effective.", source: "EEF guidance, Improving Mathematics", url: "https://d10a08pz293654.cloudfront.net/production/documents/EEF-Improving-Mathematics-in-Key-Stages-2-and-3-2022-Update_2025-05-13-083225_lvps.pdf" },
  tarl: { text: "Grouping learners by the level they have actually reached, and teaching each group from there, raised literacy and numeracy in a Kenyan trial of 121 primary schools.", source: "Teaching at the Right Level, Kenya", url: "https://teachforkenya.org/teaching-at-the-right-level-kenya/" },
  tusome: { text: "Kenya's Tusome programme (structured daily reading lessons with a clear model, guided and independent practice) roughly doubled the share of Class 2 learners reading at the benchmark.", source: "Tusome evaluation (CfEE summary)", url: "https://cfee.org.uk/node/298" },
  kicd: { text: "The KICD curriculum framework puts the learner at the centre: inquiry around the key inquiry question, experiential and project work, and formative assessment for and as learning.", source: "KICD Basic Education Curriculum Framework", url: "https://educationnews.co.ke/why-key-inquiry-questions-are-central-to-inquiry-based-learning-under-cbe/" },
  micro: { text: "The DTE Micro Teaching design sets the cycle: plan a short episode, teach it to peers, receive structured critique, re-plan and re-teach.", source: "KICD DTE Micro Teaching curriculum design (2024)", url: null },
};

const SUBJECT_FAMILY = [
  ["maths", /math|numer|arithmetic|algebra|geometry|statistic/i],
  ["science", /science|biology|chemistry|physics|agricultur|home science|health|environment|nutrition/i],
  ["language", /english|kiswahili|french|german|arabic|mandarin|chinese|language|literacy|reading|literature|fasihi|lugha|sign language|ksl/i],
  ["humanities", /social|history|geography|citizenship|religious|\bcre\b|\bire\b|\bhre\b|business|economics|life skills|philosoph|sociolog|foundations/i],
  ["creative", /art|craft|music|creative|drama|theatre|film|design|pre-?technical|technical|computer|ict|digital|woodwork|metal|electric|install|plumb|mason|motor|mechanic|weld|carpentr|hair|beauty|catering|tailor|fashion|building|automotive/i],
  ["physical", /physical|sport|\bpe\b|games|athletics|swimming|gymnastic/i],
  ["professional", /curriculum studies|assessment|educational resources|inclusive|leadership|management|research|psychology|child development|micro ?teaching|pedagogy/i],
];

const TOPIC = {
  inquiry: /water|soil|plant|animal|living|energy|force|matter|weather|air|light|sound|heat|magnet|electric|health|disease|food|nutrition|crop|environment|pollution|human body|cell|ecosystem|experiment|investigat/i,
  number: /number|count|fraction|decimal|percent|ratio|addition|subtraction|multiplication|division|measure|length|area|volume|capacity|mass|money|time|angle|shape|geometry|data|graph|algebra|equation|place value/i,
  reading: /read|phonic|letter|sound|syllable|word|fluency|comprehension|vocabulary|kusoma|herufi|silabi|spelling|handwriting|writing/i,
  talk: /listening|speaking|oral|discuss|debate|conversation|kusikiliza|kuzungumza|story|poem|narrat/i,
  making: /craft|draw|paint|model|song|sing|dance|drama|perform|cook|sew|garden|project|construct|weav|print|instrument|ball|game|skill/i,
  partsy: /causes|effects|types|factors|characteristics|roles|functions|stages|components|categories|systems|principles/i,
  play: /rote|counting|number recognition|sorting|matching|pattern|sequenc|pre-?number|play|rhyme/i,
  pedagogy: /teach|facilitat|lesson|micro|learner|classroom|instruction|plan|pedagog|assessment|curriculum|resources/i,
};

const VERBS = {
  inquiry: /\b(investigat|observ|experiment|explor|examin|find out|predict|test|measur|collect)/i,
  practise: /\b(identif|writ|read|calculat|work out|solv|use|apply|perform|demonstrat|count|add|subtract|multiply|divide|convert|spell|pronounc)/i,
  talk: /\b(discuss|explain|describ|narrat|retell|debat|express|share|present|argue|justify)/i,
  analyse: /\b(compar|analys|evaluat|classif|distinguish|differentiat|categor|appraise|critique|interrogat|assess)/i,
  make: /\b(make|mak|creat|design|compos|construct|model|draw|paint|sing|play|prepar|improvis|produc|build|install|assembl|repair|service|fabricat|weld|sew|cook)/i,
  value: /\b(appreciat|value|recogni[sz]e the importance|respect|enjoy)/i,
};

/* A procedure step: share of the lesson time, what the teacher does, what learners do, and teaching aids. */
const S = (stage, share, teacher, learner, aids = "") => ({ stage, share, teacher, learner, aids });

const APPROACHES = [
  {
    key: "explicit", name: "Explicit teaching with daily review (I do, we do, you do)",
    summary: "Start with a quick review, teach in small steps with a worked example, guide practice until most answers are right, then let learners work alone.",
    evidence: ["rosenshine", "mastery"],
    organisation: "Whole class for the review and the model; pairs for guided practice; individual work to finish.",
    assessment: "Check every learner, not volunteers: slates or mini-whiteboards held up, or no-hands-up questioning. If fewer than 8 in 10 are right, re-teach before moving on.",
    differentiation: "Keep a small group with you for more guided practice; give fast finishers a harder example of the same idea.",
    score: () => 1,
    steps: (c) => [
      S("Review", 0.12, `Asks 3 to 4 quick questions on the last lesson and links them to today's ${c.topicWord}.`, `Answer on slates; correct their own work.`, "Slates or exercise books"),
      S("Teach (I do)", 0.22, `Models ${c.slo1} step by step, thinking aloud; shows a fully worked example.`, `Watch, listen and note the steps.`, c.aids),
      S("Guided practice (we do)", 0.28, `Works through similar examples with the class, asking every learner; corrects errors at once.`, `${c.exp1Cap}; check each other's answers in pairs.`, c.aids),
      S("Independent practice (you do)", 0.26, `Moves round, helps those stuck and notes common errors.`, `Work alone on ${c.slo2 || "a short set of tasks"}.`, "Exercise books"),
      S("Check and close", 0.12, `Asks a final check question${c.kiq ? `: ${c.kiq}` : ""}; previews the next lesson.`, `Answer the check question; say one thing they learnt.`, ""),
    ],
  },
  {
    key: "inquiry5e", name: "Inquiry with the 5E cycle (engage, explore, explain, elaborate, evaluate)",
    summary: "Learners meet the idea through a hands-on investigation before the teacher names and explains it, then apply it to a new case.",
    evidence: ["fiveE", "kicd"],
    organisation: "Groups of 4 to 5 with roles (leader, recorder, materials, reporter); whole class for the explain stage.",
    assessment: "Read each group's record of observations; a hinge question after the explain stage shows who still holds a misconception.",
    differentiation: "Give a group that struggles a prediction sheet with sentence starters; ask a strong group to design their own fair test.",
    score: (c) => (c.family === "science" ? 4 : c.family === "humanities" ? 1 : 0) + (TOPIC.inquiry.test(c.text) ? 2 : 0) + c.verbHits.inquiry * 2,
    steps: (c) => [
      S("Engage", 0.12, `Poses the key inquiry question${c.kiq ? `: ${c.kiq}` : ""}; shows a real object, picture or short clip.`, `Share what they already know and predict an answer.`, c.aids),
      S("Explore", 0.3, `Gives each group the materials and a clear task; moves round asking "what do you notice?"`, `${c.exp1Cap}; record observations in a table.`, `${c.aids}; observation sheet`),
      S("Explain", 0.2, `Takes groups' findings, then names the idea correctly and links it to ${c.slo1}.`, `Report findings; correct their own records with the right terms.`, "Chalkboard summary"),
      S("Elaborate", 0.24, `Sets a new situation where the idea applies (home, farm, community).`, `${c.exp2Cap}.`, ""),
      S("Evaluate", 0.14, `Asks a check question and collects one written answer from each learner.`, `Answer individually; groups say what they would test next.`, ""),
    ],
  },
  {
    key: "cpa", name: "Concrete, pictorial, abstract with worked examples",
    summary: "Build the idea with real objects first, then pictures or a number line, then symbols, and remove the objects once learners manage without them.",
    evidence: ["maths", "mastery"],
    organisation: "Pairs sharing a set of counters, bottle tops or sticks; whole class for the worked example.",
    assessment: "Each pair shows the answer with objects, then draws it, then writes it; spot who can do the first step but not the last.",
    differentiation: "Learners who need it keep the objects longer; others move straight to pictures and symbols, then to word problems.",
    score: (c) => (c.family === "maths" ? 5 : c.family === "science" ? 1 : 0) + (TOPIC.number.test(c.text) ? 2 : 0) + (c.verbHits.practise ? 1 : 0),
    steps: (c) => [
      S("Review", 0.1, `Quick mental-maths or recall questions from the last lesson.`, `Answer on slates.`, "Slates"),
      S("Concrete", 0.24, `Demonstrates ${c.slo1} with real objects, saying each step.`, `Repeat it with counters, bottle tops or sticks in pairs.`, "Counters, bottle tops, sticks, measuring items"),
      S("Pictorial", 0.22, `Draws the same example as a picture, bar model or number line and links each part to the objects.`, `Draw the next example themselves.`, "Chalkboard drawings, number line"),
      S("Abstract", 0.28, `Writes it in symbols beside the picture; works one example fully, then gives a similar one with steps missing.`, `${c.exp1Cap}; finish the part-done example, then try two alone.`, "Exercise books"),
      S("Apply and check", 0.16, `Gives a real-life problem (shop, market, farm) and checks every answer.`, `Solve it and explain their method to a partner.`, ""),
    ],
  },
  {
    key: "dialogic", name: "Think, pair, share and structured talk",
    summary: "Every learner thinks alone, rehearses the answer with a partner, then pairs share with the class, so all learners talk and reason, not just a few.",
    evidence: ["oral", "kicd"],
    organisation: "Fixed talk partners; whole class for sharing. Sentence starters on the board.",
    assessment: "Cold-call pairs (not volunteers) and listen in on pair talk; note who uses the new vocabulary correctly.",
    differentiation: "Give sentence starters and a word bank to learners who need them; ask others to build on or challenge a classmate's answer.",
    score: (c) => (c.family === "language" ? 3 : c.family === "humanities" ? 3 : c.family === "professional" ? 2 : 0) + (TOPIC.talk.test(c.text) ? 2 : 0) + c.verbHits.talk * 2 + (c.verbHits.value ? 1 : 0),
    steps: (c) => [
      S("Hook", 0.12, `Poses the key inquiry question${c.kiq ? `: ${c.kiq}` : ""} with a picture, story or real case.`, `Think quietly for a minute and jot an answer.`, c.aids),
      S("Think and pair", 0.22, `Gives a clear prompt and sentence starters; listens in on pairs.`, `Discuss with a partner and agree a best answer.`, "Sentence starters on the board"),
      S("Share and build", 0.26, `Calls on pairs, asks "who can add to that?" and records ideas; corrects misconceptions.`, `Share, build on or challenge other answers with reasons.`, "Chalkboard"),
      S("Apply", 0.26, `Sets a task that uses the ideas (${c.slo2 || c.slo1}).`, `${c.exp1Cap}.`, ""),
      S("Reflect", 0.14, `Asks learners to sum up in one sentence what they now think and why.`, `Say or write a one-sentence summary.`, ""),
    ],
  },
  {
    key: "jigsaw", name: "Jigsaw groups (each learner becomes the expert on one part)",
    summary: "Split the topic into parts; expert groups master one part each, then return to home groups and teach it, so every learner both learns and teaches.",
    evidence: ["collaborative"],
    organisation: "Home groups of 4; each member joins an expert group for one part, then returns home to teach it.",
    assessment: "A short quiz on all parts at the end shows whether the teaching worked; listen to each expert group before they go home.",
    differentiation: "Give the hardest part to learners ready for it; give a fact card with key points to those who need support.",
    score: (c) => (c.family === "humanities" ? 3 : c.family === "professional" ? 3 : c.family === "science" ? 1 : 0) + (TOPIC.partsy.test(c.text) ? 2 : 0) + c.verbHits.analyse + (c.sloCount >= 4 ? 1 : 0) + (c.level === "lower" ? -3 : 0),
    steps: (c) => [
      S("Introduce", 0.1, `States the outcomes and splits the topic into parts${c.parts ? ` (${c.parts})` : ""}; forms home groups.`, `Note their part.`, ""),
      S("Expert groups", 0.3, `Gives each expert group a source or fact card; checks their understanding.`, `Read, discuss and agree the key points of their part.`, "Fact cards, textbook pages"),
      S("Teach the home group", 0.3, `Moves round, listens and corrects.`, `Each expert teaches their part; the group completes a summary chart.`, "Summary chart"),
      S("Whole-class check", 0.16, `Asks questions across all parts${c.kiq ? `, ending with: ${c.kiq}` : ""}.`, `Answer for their group.`, ""),
      S("Quiz and close", 0.14, `Gives a 3 to 5 question quiz on every part.`, `Answer individually; mark with a partner.`, ""),
    ],
  },
  {
    key: "project", name: "Experiential and project work (learn by making or doing)",
    summary: "Learners plan and make or perform something real, with the teacher demonstrating key techniques and giving feedback as they work.",
    evidence: ["kicd", "collaborative"],
    organisation: "Small groups or individuals at work stations; materials laid out before the lesson; safety rules on the board.",
    assessment: "Use a simple checklist (process, quality, safety, teamwork) while learners work; a short gallery walk for peer feedback.",
    differentiation: "Offer a simpler and a more demanding version of the product; pair a confident learner with one who needs support.",
    score: (c) => (c.family === "creative" ? 4 : c.family === "physical" ? 4 : c.family === "science" ? 1 : 0) + (TOPIC.making.test(c.text) ? 2 : 0) + c.verbHits.make * 2,
    steps: (c) => [
      S("Introduce", 0.12, `Shows a finished example and states the outcome (${c.slo1}); goes over safety.`, `Ask questions about the example.`, c.aids),
      S("Demonstrate", 0.18, `Demonstrates the key technique slowly, step by step.`, `Watch, then try the first step.`, `${c.aids}; tools and materials`),
      S("Make or practise", 0.4, `Circulates with a checklist, gives feedback and re-demonstrates where needed.`, `${c.exp1Cap}.`, "Tools and materials"),
      S("Show and review", 0.18, `Runs a short gallery walk or performance.`, `Give one strength and one improvement to another group.`, ""),
      S("Clean up and reflect", 0.12, `Asks what they would do differently next time.`, `Tidy up; say one thing they learnt.`, ""),
    ],
  },
  {
    key: "tarl", name: "Teach at the right level (group by level, not by age)",
    summary: "Check quickly what each learner can already do, group learners by that level, and give each group the next step they need.",
    evidence: ["tarl", "mastery"],
    organisation: "Three level groups (beginning, developing, secure), each with its own task; the teacher rotates, starting with the beginning group.",
    assessment: "A one-minute oral check (read a word list, or solve two sums) places learners; re-check at the end to move learners up.",
    differentiation: "Built in: each group works at its own level; move learners up as soon as they are secure.",
    score: (c) => (c.level === "lower" ? 3 : c.level === "upper" ? 1 : -6) + ((c.family === "language" || c.family === "maths") ? 2 : -2) + (TOPIC.reading.test(c.text) || TOPIC.number.test(c.text) ? 1 : 0),
    steps: (c) => [
      S("Quick check", 0.14, `Gives a one-minute oral check of ${c.slo1} and places learners in level groups.`, `Do the quick check.`, "Word or sum cards"),
      S("Beginning group", 0.26, `Works directly with this group on the first step, using objects or letter cards.`, `Practise the basic step with the teacher.`, "Letter cards or counters"),
      S("Developing and secure groups", 0.32, `Sets the other two groups practice tasks and harder challenges, then rotates to them.`, `${c.exp1Cap}; secure learners help or take a harder task.`, "Task cards"),
      S("Whole-class game", 0.16, `Runs a short game that everyone can join at their level.`, `Play and answer at their level.`, ""),
      S("Re-check", 0.12, `Re-checks two or three learners from each group and moves those ready.`, `Show what they can now do.`, ""),
    ],
  },
  {
    key: "reading", name: "Structured literacy lesson (model, guided, independent)",
    summary: "A short, predictable sequence: revise sounds or words, the teacher models, the class practises together, then learners read or write alone, with lots of practice for each learner.",
    evidence: ["tusome", "oral"],
    organisation: "Whole class for the model and choral practice; pairs for paired reading; individual reading or writing.",
    assessment: "Listen to 3 to 4 learners read aloud each lesson (rotate through the class) and record words correct; check written work against the target sounds or words.",
    differentiation: "Decodable text at each learner's level; a strong reader paired with a learner who needs support (peer tutoring).",
    score: (c) => (c.family === "language" ? 3 : -4) + (TOPIC.reading.test(c.text) ? 3 : 0) + (c.level === "lower" ? 2 : c.level === "upper" ? 1 : 0) + (c.verbHits.practise ? 1 : 0),
    steps: (c) => [
      S("Revise", 0.12, `Revises known sounds, letters or words with flash cards.`, `Say them aloud, in chorus and individually.`, "Flash cards"),
      S("Model (I do)", 0.18, `Introduces the new sound, word or skill (${c.slo1}) and models reading or writing it.`, `Watch and listen.`, "Chalkboard, big book"),
      S("Guided (we do)", 0.26, `Leads the class through examples; asks rows and individuals.`, `Read or write with the teacher; then read in pairs.`, "Reader or word cards"),
      S("Independent (you do)", 0.3, `Listens to individual readers and records their progress.`, `${c.exp1Cap}.`, "Readers, exercise books"),
      S("Wrap up", 0.14, `Asks a comprehension or spelling check${c.kiq ? `, or: ${c.kiq}` : ""}.`, `Answer; read one sentence aloud.`, ""),
    ],
  },
  {
    key: "metacognition", name: "Plan, monitor, evaluate (teach learners to manage their own learning)",
    summary: "Model how an expert plans, checks and reviews a task out loud, then have learners use the same questions on their own work.",
    evidence: ["metacognition", "rosenshine"],
    organisation: "Whole class for the modelled thinking; individuals or pairs for the task, with a plan, monitor, evaluate prompt card.",
    assessment: "Learners mark their work against success criteria and say what they would change; compare their judgement with yours.",
    differentiation: "Prompt cards with more steps for learners who need them; fewer prompts for those who are ready.",
    score: (c) => (c.level === "junior" ? 2 : c.level === "senior" ? 3 : c.level === "college" ? 3 : c.level === "upper" ? 1 : -2) + c.verbHits.analyse + (c.verbHits.make ? 1 : 0) + (/research|problem|essay|composition|insha|project/i.test(c.text) ? 2 : 0),
    steps: (c) => [
      S("Set the goal", 0.12, `Shares the outcome (${c.slo1}) and the success criteria.`, `Restate the goal and criteria in their own words.`, "Success criteria on the board"),
      S("Model the thinking", 0.22, `Does a similar task aloud: "How will I start? Is this working? How do I know it is right?"`, `Note the questions the teacher used.`, c.aids),
      S("Plan", 0.14, `Hands out the prompt card and checks plans quickly.`, `Plan their own approach with the prompt card.`, "Plan, monitor, evaluate card"),
      S("Do and monitor", 0.36, `Prompts with questions rather than answers.`, `${c.exp1Cap}; stop halfway to check against the criteria.`, ""),
      S("Evaluate", 0.16, `Asks what worked, what did not and what they will do next time.`, `Self-assess against the criteria; set one target.`, ""),
    ],
  },
  {
    key: "play", name: "Learning through play, songs and movement",
    summary: "Young learners practise the concept through games, songs, rhymes and handling objects, with the teacher drawing out the learning as they play.",
    evidence: ["kicd", "oral"],
    organisation: "Circle time for songs; small play stations with real objects; outdoors where possible.",
    assessment: "Observe each child at the stations against one or two indicators and note it on a checklist.",
    differentiation: "Simpler and harder versions of the same game; extra turns with the teacher for children who need them.",
    score: (c) => (c.level === "lower" ? 3 : c.level === "pre" ? 5 : c.format === "dte" && TOPIC.play.test(c.text) ? 2 : -6) + (TOPIC.play.test(c.text) ? 3 : 0) + (c.family === "maths" || c.family === "language" || c.family === "creative" ? 1 : 0),
    steps: (c) => [
      S("Song or rhyme", 0.15, `Leads a song or rhyme linked to ${c.topicWord}.`, `Sing and act it out.`, "Song chart"),
      S("Play stations", 0.4, `Sets up stations with objects; plays alongside, asking "how many?", "which is bigger?", "what comes next?"`, `${c.exp1Cap}.`, "Real objects, cards, bottle tops"),
      S("Talk about it", 0.2, `Gathers the class and asks children to show and say what they did.`, `Show and tell.`, ""),
      S("Game check", 0.15, `Plays a quick whole-class game that shows who has the idea.`, `Play the game.`, ""),
      S("Close", 0.1, `Repeats the song; praises effort.`, `Sing; tidy up.`, ""),
    ],
  },
  {
    key: "micro", name: "Model, practise, reflect (microteaching cycle)",
    summary: "The tutor models the teaching skill, trainees plan and teach a short episode to peers, receive structured critique, then re-plan and re-teach.",
    evidence: ["micro", "collaborative"],
    organisation: "Groups of 5 to 6 trainees: one teaches a 5 to 10 minute episode, peers act as learners and observers with a checklist; roles rotate.",
    assessment: "Observation checklist on the target skill; each trainee writes a short reflection and a re-plan.",
    differentiation: "Trainees choose a pre-primary, lower or upper primary class to teach to; stronger trainees model first.",
    score: (c) => (c.format === "dte" ? 4 : -8) + (TOPIC.pedagogy.test(c.text) ? 2 : 0) + (/\b(model|teach|facilitat|plan|develop activit|demonstrat)/i.test(c.sloText) ? 2 : 0),
    steps: (c) => [
      S("Focus", 0.1, `States the teaching skill and the outcome (${c.slo1}); shares the observation checklist.`, `Read the checklist.`, "Observation checklist"),
      S("Tutor models", 0.18, `Models a short episode, thinking aloud about choices.`, `Observe and note examples on the checklist.`, c.aids),
      S("Plan the episode", 0.2, `Guides groups as they plan.`, `Plan a 5 to 10 minute episode using the primary curriculum design.`, "Curriculum designs, plan template"),
      S("Teach and critique", 0.36, `Moves between groups, keeping critique specific and kind.`, `${c.exp1Cap}; one trainee teaches, peers observe and give feedback.`, "Learning resources made by trainees"),
      S("Reflect and re-plan", 0.16, `Asks each trainee what they will change when they re-teach.`, `Write a reflection and a re-plan.`, "Reflection log"),
    ],
  },
];

/* ---------------- helpers ---------------- */
const lc = (s) => String(s || "").trim();
const cap = (s) => { const t = lc(s).replace(/[.;,]+$/, ""); return t ? t[0].toUpperCase() + t.slice(1) : t; };
const listOf = (v) => (Array.isArray(v) ? v : String(v || "").split(/\n|;\s+/)).map(lc).filter(Boolean);

function levelOf({ grade, format }) {
  if (format === "dte") return "college";
  if (format === "cbet" || format === "knec") return "college";
  const g = Number(grade);
  if (!g) return "unknown";
  if (g <= 0) return "pre";
  if (g <= 3) return "lower";
  if (g <= 6) return "upper";
  if (g <= 9) return "junior";
  return "senior";
}

function familyOf(subject) {
  for (const [k, re] of SUBJECT_FAMILY) if (re.test(subject || "")) return k;
  return "other";
}

function context(p) {
  // update 38: ASK labels ("Knowledge: ...") are for the reader; the procedure uses the plain activity
  const slo = listOf(p.slo); const exp = listOf(p.exp).map((x) => require("./askExperiences").parseLabel(x).text).filter(Boolean); const kiq = listOf(p.kiq);
  const subject = lc(p.subject); const topic = lc(p.subStrand) || lc(p.topic) || lc(p.strand);
  const text = `${subject} ${lc(p.strand)} ${topic} ${slo.join(" ")}`;
  const sloText = slo.join(" ");
  const verbHits = Object.fromEntries(Object.entries(VERBS).map(([k, re]) => [k, slo.filter((x) => re.test(x)).length + exp.filter((x) => re.test(x)).length * 0.5]));
  for (const k of Object.keys(verbHits)) verbHits[k] = Math.min(3, Math.round(verbHits[k]));
  const learner = (p.words && p.words.learner) || "learner";
  return {
    subject, topic, text, sloText, slo, exp, kiq: kiq[0] || "", verbHits, sloCount: slo.length,
    family: familyOf(`${subject} ${p.strand || ""}`), level: levelOf({ grade: p.grade, format: p.format }), format: p.format || "cbe",
    learner, learners: learner.endsWith("s") ? learner : `${learner}s`,
    topicWord: topic ? `topic (${topic})` : "topic",
    slo1: slo[0] ? slo[0].replace(/[.;,]+$/, "") : (topic ? `the main idea of ${topic}` : "the main idea"),
    slo2: slo[1] ? slo[1].replace(/[.;,]+$/, "") : "",
    exp1Cap: cap(exp[0]) || "Practise in pairs", exp2Cap: cap(exp[1] || exp[0]) || "Apply the idea to a new example",
    aids: lc(p.resources).split(/,\s*/).slice(0, 3).join(", ") || "Real objects, charts, digital device",
    parts: slo.length >= 3 ? slo.slice(0, 4).map((x) => x.split(/\s+/).slice(0, 4).join(" ")).join("; ") : "",
  };
}

function reasonsFor(a, c) {
  const r = [];
  const fam = { maths: "a mathematics lesson", science: "a science topic", language: "a language lesson", humanities: "a humanities topic", creative: "a creative or technical subject", physical: "a physical education lesson", professional: "a professional course" }[c.family];
  if (a.key === "inquiry5e" && c.verbHits.inquiry) r.push("the outcomes ask learners to investigate or observe");
  if (a.key === "dialogic" && c.verbHits.talk) r.push("the outcomes ask learners to discuss, explain or describe");
  if (a.key === "jigsaw" && (c.verbHits.analyse || c.sloCount >= 4)) r.push(c.sloCount >= 4 ? `the topic has ${c.sloCount} outcomes that split well between groups` : "the outcomes ask learners to compare or analyse");
  if (a.key === "project" && c.verbHits.make) r.push("the outcomes ask learners to make, create or perform");
  if (a.key === "cpa" && c.family === "maths") r.push("new maths ideas stick best when built from objects to pictures to symbols");
  if (a.key === "tarl" && (c.level === "lower" || c.level === "upper")) r.push("a primary class usually holds learners at very different levels");
  if (a.key === "reading" && TOPIC.reading.test(c.text)) r.push("the topic builds reading or writing skill, which needs a lot of guided practice");
  if (a.key === "metacognition" && ["junior", "senior", "college"].includes(c.level)) r.push("older learners gain most from learning to plan and check their own work");
  if (a.key === "play" && ["pre", "lower"].includes(c.level)) r.push("young learners learn through play, songs and handling objects");
  if (a.key === "play" && TOPIC.play.test(c.text) && c.level === "college") r.push("trainees should model play-based activities for pre-primary learners");
  if (a.key === "micro") r.push("teacher trainees build skill by teaching, being observed and re-teaching");
  if (a.key === "explicit") r.push("it suits any new skill or concept and makes sure no learner is left behind");
  if (!r.length && fam) r.push(`it suits ${fam}`);
  return r;
}

/* Map a generic procedure onto the format's step columns, timed to the lesson. */
function toFormatSteps(steps, format, minutes) {
  const teacherWord = cap((format && format.words && format.words.teacher) || "Teacher");
  const cols = ((format && format.lesson && format.lesson.steps && format.lesson.steps.columns) || []).map((c) => c.key);
  const total = Math.max(10, Math.min(240, Number(minutes) || (format && format.defaults && format.defaults.lessonMinutes) || 40));
  const mins = steps.map((s) => Math.max(1, Math.round(s.share * total)));
  mins[mins.length - 1] += total - mins.reduce((a, b) => a + b, 0);
  if (mins[mins.length - 1] < 1) mins[mins.length - 1] = 1;
  return steps.map((s, i) => {
    const out = { stage: s.stage, time: `${mins[i]} min` };
    if (cols.includes("activity")) out.activity = `${s.learner} ${teacherWord}: ${s.teacher}`.trim();
    if (cols.includes("trainer")) { out.trainer = s.teacher; out.trainee = s.learner; }
    if (cols.includes("teacher")) out.teacher = s.teacher;
    if (cols.includes("learner")) out.learner = s.learner;
    if (cols.includes("content")) out.content = s.stage;
    if (cols.includes("aids")) out.aids = s.aids || "";
    // a key inquiry question ends with "?": no "?;" or "?." after it
    for (const k of Object.keys(out)) if (typeof out[k] === "string") out[k] = out[k].replace(/([?!])\s*;\s*/g, "$1 Then ").replace(/([?!.])\s*\./g, "$1");
    return out;
  });
}

/** Where the "how to organise / check / differentiate" text goes in this format's plan. */
function sectionTargets(format) {
  const keys = new Set([...(format.lesson.sections || []), ...(format.lesson.closing || [])].map((f) => f.key));
  return {
    organisation: keys.has("organisation") ? "organisation" : null,
    assessment: keys.has("assessment") ? "assessment" : null,
    differentiation: keys.has("differentiation") ? "differentiation" : null,
  };
}

/**
 * @param {object} p  { subject, strand, subStrand, slo[], exp[], kiq[], resources, grade, format (key), words }
 * @param {object} format  the FORMATS entry of the school type
 * @param {number} minutes lesson length
 * @param {number} [limit=4]
 */
function suggestApproaches(p, format, minutes, limit = 4) {
  const c = context({ ...p, format: format && format.key, words: format && format.words });
  const words = (format && format.words) || {};
  const learnerWord = words.learner && words.learner !== "learner" ? words.learner : null;
  const ranked = APPROACHES.map((a) => ({ a, score: a.score(c) })).filter((x) => x.score > 0 || x.a.key === "explicit")
    .sort((x, y) => y.score - x.score || APPROACHES.indexOf(x.a) - APPROACHES.indexOf(y.a));
  const pick = ranked.slice(0, limit);
  if (!pick.some((x) => x.a.key === "explicit")) pick[pick.length - 1] = ranked.find((x) => x.a.key === "explicit");
  const targets = format ? sectionTargets(format) : {};
  const swap = (t) => (learnerWord ? String(t).replace(/\blearners\b/g, `${learnerWord}s`).replace(/\blearner\b/g, learnerWord).replace(/\bLearners\b/g, cap(`${learnerWord}s`)) : t);
  return pick.map(({ a, score }) => {
    const steps = a.steps(c).map((s) => ({ ...s, teacher: swap(s.teacher), learner: swap(s.learner) }));
    return {
      key: a.key, name: a.name, summary: swap(a.summary), score,
      why: reasonsFor(a, c).map(swap),
      evidence: a.evidence.map((k) => EVIDENCE[k]).filter(Boolean),
      organisation: swap(a.organisation), assessment: swap(a.assessment), differentiation: swap(a.differentiation),
      targets, steps: format ? toFormatSteps(steps, format, minutes) : steps,
    };
  });
}

/** Re-time a plan's steps so they add up to the lesson length (the formats' templates assume one length). */
function scaleStepTimes(steps, minutes) {
  const m = Number(minutes);
  if (!Array.isArray(steps) || !steps.length || !(m > 0)) return steps;
  const t = steps.map((s) => parseInt(String(s.time || ""), 10) || 0);
  const total = t.reduce((a, b) => a + b, 0);
  if (!total || total === m) return steps;
  const out = t.map((x) => (x ? Math.max(1, Math.round((x * m) / total)) : 0));
  const diff = m - out.reduce((a, b) => a + b, 0);
  // put the rounding difference on the longest step
  const big = out.indexOf(Math.max(...out));
  out[big] = Math.max(1, out[big] + diff);
  return steps.map((s, i) => (t[i] ? { ...s, time: `${out[i]} min` } : s));
}

module.exports = { suggestApproaches, scaleStepTimes, levelOf, familyOf, APPROACHES, EVIDENCE };
