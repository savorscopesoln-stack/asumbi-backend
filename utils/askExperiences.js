/* =========================================================================
   ASK LEARNING EXPERIENCES (update 38). Pure functions, no database.

   CBE (KICD) and DTE schemes of work and lesson plans: every lesson has at least three
   learning experiences, at least one for each of
       Knowledge  what learners come to know and understand  (discuss, identify, explain, research ...)
       Skill      what learners practise and do              (practise, make, write, demonstrate, solve ...)
       Attitude   values and dispositions                    (appreciate, value, respect, care, work together ...)
   Update 44: the documents no longer print "Knowledge:", "Skill:" or "Attitude:". The activity
   speaks for itself (the order stays Knowledge, then Skill, then Attitude). Old labelled rows are
   read correctly and the label is dropped. Missing kinds come from the ASK library
   (utils/askLibrary.js) per learning area, seeded per design / sub strand / lesson and never
   repeated inside one document (p.used, a Set shared by the whole scheme).

   Where they come from, in order:
     1. the experiences the design gives this lesson (the proportional share, as before)
     2. other experiences of the same sub strand of the missing kind (rotated, so lessons differ)
     3. an experience written from the sub strand's outcome of that kind
        (KICD outcomes are usually knowledge, skill, attitude: "Identify ...", "Prepare ...", "Appreciate ...")
     4. a general experience for the sub strand
   Running it again on an already labelled list changes nothing.
========================================================================= */

const KINDS = ["K", "S", "A"];
const LABEL = { K: "Knowledge", S: "Skill", A: "Attitude" };
const LABEL_SW = { K: "Maarifa", S: "Ujuzi", A: "Mtazamo" };
const LABEL_RE = /^\s*(?:\(?\s*(knowledge|skills?|attitudes?|maarifa|ujuzi|stadi|mtazamo|mwelekeo|k|s|a)\s*\)?\s*[:\-–]\s*|\(\s*(k|s|a)\s*\)\s*)/i;
const MAX_EXP = 6;
const MIN_RICH = 4; // update 44: lessons carry at least 4 experiences (3 kinds + one more practice)
const LIB = require("./askLibrary");

const ATTITUDE_ANYWHERE = /\b(appreciat\w*|respect\w*|car(e|ing) for|concern for|empath\w*|unity|patriot\w*|responsib\w*|integrity|toleran\w*|love for|positive attitude|show (care|concern|respect|love|kindness|empathy)|value (the|their|each|others|diversity)|courteous|kindness|honest\w*|peace\w*|self[- ]esteem|social justice)\b/i;
// verbs, matched as whole words anywhere in the sentence; the EARLIEST verb decides
const ATT_WORDS = "appreciat\\w*|value[sd]?|valuing|respect\\w*|acknowledg\\w*|embrac\\w*|desir\\w*|enjoy\\w*|cherish\\w*|celebrat\\w*|uphold\\w*|advocat\\w*|show (?:care|concern|respect|love|kindness|empathy|interest|patience|tolerance)|demonstrate (?:respect|concern|care|love|empathy|patience|integrity)|develop (?:a )?(?:positive|love|interest|respect)\\w*|empathi[sz]\\w*|be (?:proud|willing|responsible|kind)|care (?:for|about)";
const SKILL_WORDS = "practi[sc]\\w*|demonstrat\\w*|make|making|makes|prepar\\w*|collect\\w*|draw\\w*|writ\\w*|construct\\w*|build\\w*|design\\w*|creat\\w*|use|uses|using|apply\\w*|perform\\w*|play\\w*|sing\\w*|danc\\w*|model\\w*|measur\\w*|calculat\\w*|solv\\w*|comput\\w*|convert\\w*|work out|plant\\w*|carry out|carries out|conduct\\w*|role[- ]?play\\w*|dramati[sz]\\w*|compos\\w*|record\\w*|sketch\\w*|paint\\w*|mould\\w*|mold\\w*|weav\\w*|cook\\w*|experiment\\w*|investigat\\w*|operat\\w*|handl\\w*|present\\w*|simulat\\w*|micro-?teach\\w*|plan|plans|planning|compil\\w*|organi[sz]\\w*|sort\\w*|count\\w*|trac(?:e|es|ing)|colou?r\\w*|recit\\w*|pronounc\\w*|spell\\w*|typ(?:e|es|ing)|cod(?:e|es|ing)|program\\w*|produc\\w*|improvis\\w*|assembl\\w*|install\\w*|repair\\w*|fabricat\\w*|sew\\w*|knit\\w*|weld\\w*|manipulat\\w*|estimat\\w*|tabulat\\w*|plot\\w*|label\\w*|fill\\w*|undertak\\w*|teach\\w*|facilitat\\w*|deliver\\w*|generat\\w*|edit\\w*|draft\\w*|read aloud|act out|mim(?:e|ing)|fold\\w*|cut|cutting|join\\w*|mix\\w*|grow\\w*|rear\\w*|clean\\w*|arrang\\w*|decorat\\w*|print\\w*|photograph\\w*|film\\w*|search the internet|search online|navigat\\w*|display\\w*|exhibit\\w*|keep a|journal\\w*|role|dialogue|conversation";
const KNOW_WORDS = "discuss\\w*|identif\\w*|explain\\w*|describ\\w*|defin\\w*|state|states|list|lists|listing|name|names|naming|outlin\\w*|research\\w*|search\\w*|read|reads|reading|listen\\w*|watch\\w*|view\\w*|brainstorm\\w*|explor\\w*|distinguish\\w*|compar\\w*|examin\\w*|analy[sz]\\w*|recall\\w*|recogni[sz]\\w*|look up|find out|interpret\\w*|infer\\w*|talk\\w*|study|studies|studying|learn(?!ers?\\b)\\w*|observ\\w*|classif\\w*|categori[sz]\\w*|differentiat\\w*|evaluat\\w*|critiqu\\w*|assess\\w*|relat(?:e|es|ing)|summari[sz]\\w*|highlight\\w*|locat\\w*|match\\w*|answer\\w*|ask|asks|question\\w*|debat\\w*|narrat\\w*|retell\\w*|deduc\\w*|predict\\w*|reason\\w*|think\\w*|consider\\w*|review\\w*|revis\\w*|consult\\w*|determin\\w*|understand\\w*|reflect\\w*";
// Kiswahili designs (Kiswahili, KSL wording in Kiswahili): infinitives
const SW_ATT = "kuthamini|kufurahia|kuheshimu|kujali|kuonyesha (?:heshima|upendo|ukarimu|uzalendo|kujali|uvumilivu)|kudumisha|kuenzi|kupenda|uzalendo|umoja|upendo|uwajibikaji|heshima|uadilifu|amani|uvumilivu";
const SW_SKILL = "kuandika|kutunga|kuigiza|kutumia|kuchora|kukariri|kutamka|kutayarisha|kuunda|kubuni|kujaza|kusoma kwa sauti|kufanya|kucheza|kuimba|kuwasilisha|kunakili|kusimulia|kughani|kuendeleza|kupanga|kuchanganua|kutengeneza|kukusanya|kurekodi|kuhariri|kujizoeza|kufanyia mazoezi|kuunganisha|kuambatanisha|kuonyesha";
const SW_KNOW = "kujadili\\w*|kutambua|kueleza|kusoma|kusikiliza|kutaja|kufafanua|kutafiti|kulinganisha|kubainisha|kujibu|kutafuta|kuchunguza|kutofautisha|kuainisha|kudondoa|kufasiri|kuelewa|kusikiza|kutazama|kuuliza|kutathmini|kujadiliana";
const rx = (w) => new RegExp(`(^|[^a-z\\u00C0-\\u024F])(${w})(?=$|[^a-z\\u00C0-\\u024F])`, "i");
const RX = { A: rx(ATT_WORDS), S: rx(SKILL_WORDS), K: rx(KNOW_WORDS) };
const RX_SW = { A: rx(SW_ATT), S: rx(SW_SKILL), K: rx(SW_KNOW) };
const SWAHILI = /\b(ku[a-z]{3,}|na wenzake|wanafunzi|mwanafunzi|kwa kutumia|katika|kuhusu|ambapo|vikundi|kikundi)\b/gi;
const isSwahili = (t) => (String(t || "").match(SWAHILI) || []).length >= 2;
const LEAD_IN = /^\s*(?:(?:in|working in) (?:pairs|groups|small groups|turns)(?: or (?:pairs|groups|small groups))?[,\s]*|individually[,\s]*|as a class[,\s]*|with (?:the )?(?:help|guidance|support) of (?:the )?(?:teacher|tutor|trainer|parents?|guardians?|resource person)[,\s]*|(?:the )?(?:learners?|pupils?|students?|(?:teacher )?trainees?) (?:are|is) (?:guided|encouraged|assisted|helped|taken through|led) (?:to|through)\s*|(?:the )?(?:learners?|pupils?|students?|(?:teacher )?trainees?)(?: to| should| will| can| could)?\s+|(?:to\s+)|(?:guide|encourage|let|ask|have|assist|help) (?:the )?(?:learners?|pupils?|students?|(?:teacher )?trainees?) (?:to\s+)?|o\s+|[-•*·]\s*|\d+[.)]\s*|[a-z][.)]\s+)+/i;

// Pure text helpers are called thousands of times per scheme on the same library lines; a small cache
// (cleared when it grows past 20,000 entries) keeps scheme generation fast. Output is unchanged.
const memo = (fn) => { const m = new Map(); return (s) => { const k = s == null ? "" : String(s); let v = m.get(k); if (v === undefined) { if (m.size > 20000) m.clear(); v = fn(k); m.set(k, v); } return v; }; };
const KEY_OF = memo((t) => t.toLowerCase().replace(/[^a-z0-9\u00C0-\u024F]+/g, " ").trim());
const clean = memo((s) => s.replace(/\s+/g, " ").trim());
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const lowFirst = (s) => (s && !/^[A-Z]{2}/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);
const noStop = (s) => clean(s).replace(/[.;,:]+$/, "");

/** Split a stored experience into { kind, text } when it already has an ASK label. */
function parseLabel(s) {
  const t = clean(s);
  const m = t.match(LABEL_RE);
  if (!m) return { kind: null, text: t };
  const w = (m[1] || m[2] || "").toLowerCase();
  const kind = /^(k|maarifa)/.test(w) ? "K" : /^(s|ujuzi|stadi)/.test(w) ? "S" : /^(a|mtazamo|mwelekeo)/.test(w) ? "A" : null;
  return { kind, text: clean(t.slice(m[0].length)) };
}

/** Position and length of the earliest verb of each kind: { K: [index, length] | null, ... } */
function firstHits(t, set) {
  const out = {};
  for (const k of KINDS) {
    const m = set[k].exec(t);
    out[k] = m ? [m.index + m[1].length, m[2].length] : null;
  }
  return out;
}

/** "K" | "S" | "A" for one experience or outcome. Unclear ones count as Knowledge. */
const classify = memo(classifyText); // cached: same text, same answer
function classifyText(s) {
  const p = parseLabel(s);
  if (p.kind) return p.kind;
  const raw = p.text;
  const t = raw.replace(LEAD_IN, "").trim();
  let sw = isSwahili(raw);
  let hits = firstHits(t, sw ? RX_SW : RX);
  if (!sw && !hits.K && !hits.S && !hits.A) { const h2 = firstHits(t, RX_SW); if (h2.K || h2.S || h2.A) { sw = true; hits = h2; } }
  // earliest verb wins; at the same place the longer phrase wins ("read aloud" over "read")
  let best = null;
  for (const k of ["A", "S", "K"]) {
    const h = hits[k];
    if (h && (!best || h[0] < best[1][0] || (h[0] === best[1][0] && h[1] > best[1][1]))) best = [k, h];
  }
  // attitude words elsewhere in the sentence ("... care for the environment and unity while working together")
  // beat a knowledge verb or a very general start (develop, engage, share, work ...), not a clear skill
  const weak = /^(develop|engag|participat|take part|share|work|interact|cooperat|collaborat)/i.test(t);
  // update 44: a capitalised name inside the sentence ("Our Rights and Responsibilities", a sub strand
  // title) is not an attitude word
  const plain = raw.replace(/(?!^)\b[A-Z][a-z\u00C0-\u024F]+/g, "X");
  if (!sw && ATTITUDE_ANYWHERE.test(plain) && (!best || best[0] === "K" || weak)) return "A";
  return best ? best[0] : "K";
}

/** Text for an outcome turned into an experience of that kind. */
function fromOutcome(kind, slo, words, index = 0) {
  const o = lowFirst(noStop(slo).replace(LEAD_IN, ""));
  if (!o) return "";
  const pl = words.learners;
  const pick = (arr) => arr[index % arr.length];
  if (words.sw) {
    const w = words.trainee ? "walimu wanafunzi" : "wanafunzi";
    if (kind === "K") return pick([`Kwa vikundi, ${w} wajadili na kueleza jinsi ya ${o}`, `${cap(w)} watumie vifaa vya kujifunzia kutafuta jinsi ya ${o} na kuwaeleza wenzao`]);
    if (kind === "S") return pick([`Kwa jozi au vikundi, ${w} wafanye zoezi la ${o} na kuwasilisha kazi yao`, `Kila mmoja afanye kazi inayohusu ${o}, kisha wakaguane`]);
    return pick([`${cap(w)} watafakari na kueleza darasani jinsi wanavyoweza ${o}`, `Kwa vikundi, ${w} watoe mifano ya nyumbani, shuleni au katika jamii inayoonyesha jinsi ya ${o}`]);
  }
  if (kind === "K") return pick([
    `In groups, ${pl} read and discuss, then ${o}`,
    `${cap(pl)} use the learning resources to find out and ${o}, then share their findings`,
    `Guided by questions from the teacher, ${pl} ${o}`,
  ]);
  if (kind === "S") return pick([
    `In pairs or groups, ${pl} ${o}, and present their work`,
    `${cap(pl)} carry out a task in which they ${o}, then check each other's work`,
    `Individually, ${pl} apply what they have learnt to ${o}`,
  ]);
  // "appreciate importance of X" -> "appreciate the importance of X"
  const oa = o.replace(/^((?:\w+\s+){0,2}?)(importance|role|value|need|use|uses|benefits?|contribution|significance)\s+of\b/i,
    (m, pre, noun) => (/\b(the|a|an|its|their|our|his|her)\s+$/i.test(pre) ? m : `${pre}the ${noun} of`));
  return pick([
    `${cap(pl)} talk about why they ${oa}, listening to and respecting each other's views`,
    `In groups, ${pl} give examples from home, school or the community of how people ${oa}`,
    `${cap(pl)} write or say one thing they will do to show they ${oa}`,
  ]);
}

/** A general experience for a sub strand with no design text of that kind. */
function general(kind, topic, words, index = 0) {
  const t = topic ? noStop(topic) : "the topic"; // the design's own name, as written (proper nouns stay right)
  const pl = words.learners;
  const pick = (arr) => arr[index % arr.length];
  if (words.sw) {
    const w = words.trainee ? "walimu wanafunzi" : "wanafunzi";
    const tt = topic ? noStop(topic) : "mada hii";
    if (kind === "K") return pick([`Kwa vikundi, ${w} wajadili mawazo makuu ya ${tt} kwa kutumia vifaa vya kujifunzia`, `${cap(w)} wasome kuhusu ${tt} na kujibu maswali`]);
    if (kind === "S") return pick([`${cap(w)} wafanye zoezi, maigizo au kazi ya vitendo inayohusu ${tt}`, `Kwa jozi, ${w} wajizoeze walichojifunza kuhusu ${tt} na kuwasilisha kazi yao`]);
    return words.trainee
      ? pick([`${cap(w)} watafakari umuhimu wa ${tt} katika ufundishaji wao huku wakiheshimu maoni ya wenzao`, `${cap(w)} wajadili jinsi watakavyoonyesha upendo, haki na uvumilivu kwa wanafunzi wanapofundisha ${tt}`])
      : pick([`${cap(w)} waeleze umuhimu wa ${tt} katika maisha ya kila siku huku wakishirikiana na kuheshimu maoni ya wenzao`, `Kwa vikundi, ${w} wajadili jinsi ${tt} inavyowasaidia kujali nafsi zao, wenzao na mazingira`]);
  }
  if (kind === "K") return pick([
    `In groups, ${pl} discuss the key ideas of ${t} using the learning resources and explain them to the class`,
    `${cap(pl)} read about ${t} and answer questions on the main points`,
  ]);
  if (kind === "S") return pick([
    `${cap(pl)} carry out a practical task, exercise or role play that applies ${t}`,
    `In pairs, ${pl} practise what they have learnt about ${t} and present their work`,
  ]);
  return words.trainee
    ? pick([
      `${cap(pl)} reflect on and share why ${t} matters in their own teaching, listening to and respecting each other's views`,
      `${cap(pl)} discuss how they will show care, fairness and patience to learners when teaching ${t}`,
    ])
    : pick([
      `${cap(pl)} share why ${t} matters in daily life, working together and respecting each other's views`,
      `In groups, ${pl} talk about how ${t} helps them care for themselves, others and the environment`,
    ]);
}

const wordsOf = (format, sw) => {
  const w = (format && format.words && format.words.learner) || "learner";
  return { learners: w.endsWith("s") ? w : `${w}s`, trainee: /trainee/i.test(w), sw: !!sw };
};

// update 44: no "Knowledge:" / "Skill:" / "Attitude:" label any more; the text speaks for itself
const label = (kind, text) => `${cap(noStop(parseLabel(text).text))}.`;

/* "appreciate importance of X" -> "appreciate the importance of X" */
const fixArticle = (o) => o.replace(/^((?:\w+\s+){0,2}?)(importance|role|value|need|use|uses|benefits?|contribution|significance)\s+of\b/i,
  (m, pre, noun) => (/\b(the|a|an|its|their|our|his|her)\s+$/i.test(pre) ? m : `${pre}the ${noun} of`));

/**
 * Make one lesson's learning experiences ASK-complete.
 * @param {object} p
 * @param {string[]} p.exp     the experiences this lesson already has (labelled or not)
 * @param {string[]} [p.pool]  all experiences of the sub strand (to borrow a missing kind from)
 * @param {string[]} [p.slo]   the sub strand's (or lesson's) outcomes
 * @param {string}   [p.topic] the sub strand name
 * @param {number}   [p.index] the lesson number inside the sub strand (0-based), to rotate borrowed items
 * @param {object}   [format]  the FORMATS entry (learner word)
 * @returns {string[]} at least 3 labelled experiences, Knowledge first, then Skill, then Attitude
 */
function askExperiences(p, format) {
  // a Kiswahili design (or subject) gets Kiswahili wording
  const sample = [...(p.pool || []), ...(p.exp || []), ...(p.slo || [])].join(" ");
  const sw = /kiswahili/i.test(p.subject || "") || isSwahili(sample);
  const words = wordsOf(format, sw);
  const index = Math.max(0, Number(p.index) || 0);
  const family = LIB.familyOf(p.subject, p.designKey || "") || "generic";
  const topic = p.topic ? LIB.topicPhrase(noStop(p.topic), sw) : "";
  const used = p.used instanceof Set ? p.used : null;
  const seedBase = `${p.designKey || p.subject || ""}|${topic}`;
  const own = (Array.isArray(p.exp) ? p.exp : []).map(clean).filter(Boolean);
  const seen = new Set();
  const keyOf = KEY_OF;
  const items = []; // { kind, text }
  const add = (kind, text) => {
    const tx = clean(text); const key = keyOf(tx);
    if (!tx || seen.has(key)) return false;
    seen.add(key); items.push({ kind, text: tx }); return true;
  };
  for (const e of own) { const pr = parseLabel(e); add(pr.kind || classify(e), pr.text); }

  const pool = (Array.isArray(p.pool) ? p.pool : []).map(clean).filter(Boolean).map((e) => ({ kind: classify(e), text: parseLabel(e).text }));
  const slo = (Array.isArray(p.slo) ? p.slo : []).map(clean).filter(Boolean);
  // a written experience must read as the kind it stands for (no label any more to say so)
  const opt = (k, salt) => ({
    family, sw, trainee: words.trainee, pl: sw ? "" : words.learners, topic: topic || (sw ? "mada hii" : "the topic"),
    seed: `${seedBase}|${index}|${salt || ""}`, used, accept: (t) => classify(t) === k && !seen.has(keyOf(t)),
  });
  const outcomeText = (k, o, salt) => {
    let oo = lowFirst(noStop(o).replace(LEAD_IN, ""));
    if (!oo) return "";
    if (k === "A") oo = fixArticle(oo);
    return LIB.fromOutcomeLib(k, oo, opt(k, salt));
  };
  const fresh = (k, salt) => {
    const outs = slo.filter((x) => classify(x) === k);
    for (let j = 0; j < outs.length; j++) {
      const t = outcomeText(k, outs[(index + j) % outs.length], salt);
      if (t) return t;
    }
    return LIB.pick(k, opt(k, salt));
  };
  for (const k of KINDS) {
    if (items.some((x) => x.kind === k)) continue;
    const fromPool = pool.filter((x) => x.kind === k);
    let done = false;
    for (let j = 0; j < fromPool.length && !done; j++) done = add(k, fromPool[(index + j) % fromPool.length].text);
    if (done) continue;
    done = add(k, fresh(k));
    if (done) continue;
    const g = general(k, p.topic, words, index);
    if (classify(g) === k) done = add(k, g);
    if (!done) done = add(k, LIB.pick(k, { ...opt(k, "x"), used: null }));
    // the sub strand name itself reads as another kind ("Virtues: honesty"): name it plainly
    if (!done) done = add(k, LIB.pick(k, { ...opt(k, "y"), topic: sw ? "mada hii" : "this topic", used: null }));
    if (!done) add(k, g);
  }
  // variety across a scheme (p.vary): an activity already printed in an earlier lesson of this document
  // gives way to an unused design activity of that kind, then to a fresh one from the library
  if (p.vary && index >= 1) {
    for (const it of [...items]) {
      const key = `d|${keyOf(it.text)}`;
      if (!used || !used.has(key)) continue;
      const k = it.kind;
      const spare = pool.find((x) => x.kind === k && !seen.has(keyOf(x.text)) && !used.has(`d|${keyOf(x.text)}`));
      const alt = spare ? spare.text : fresh(k, `v${items.indexOf(it)}`);
      if (alt && !seen.has(keyOf(alt)) && !used.has(`d|${keyOf(alt)}`)) { items.splice(items.indexOf(it), 1, { kind: k, text: clean(alt) }); seen.add(keyOf(alt)); }
    }
  } else if (p.vary && !used && index >= 1) {
    for (const k of KINDS) {
      const ofKind = pool.filter((x) => x.kind === k);
      const mine = items.filter((x) => x.kind === k);
      if (ofKind.length !== 1 || mine.length !== 1 || keyOf(mine[0].text) !== keyOf(ofKind[0].text)) continue;
      const alt = fresh(k, "v");
      if (alt) { items.splice(items.indexOf(mine[0]), 1); seen.delete(keyOf(mine[0].text)); add(k, alt); }
    }
  }
  // richer lessons (scheme generation): one more practical activity when a lesson has only three
  if (p.vary && items.length < MIN_RICH) {
    const extra = LIB.pick("S", opt("S", "rich"));
    if (extra) add("S", extra);
  }
  // Knowledge, Skill, Attitude order; keep the first of each kind, then extras up to MAX_EXP
  const firsts = KINDS.map((k) => items.find((x) => x.kind === k)).filter(Boolean);
  const extras = items.filter((x) => !firsts.includes(x));
  const chosen = [...firsts, ...extras.slice(0, Math.max(0, MAX_EXP - firsts.length))];
  chosen.sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind));
  if (used) for (const x of chosen) used.add(`d|${keyOf(x.text)}`);
  return chosen.map((x) => label(x.kind, x.text));
}

/** { K, S, A, total, ok } for a list of experiences (ok: at least 3, one of each kind). */
function askBalance(exp) {
  const list = (Array.isArray(exp) ? exp : []).map(clean).filter(Boolean);
  const c = { K: 0, S: 0, A: 0 };
  for (const e of list) c[classify(e)]++;
  return { ...c, total: list.length, ok: list.length >= 3 && c.K > 0 && c.S > 0 && c.A > 0 };
}

/** Formats where every lesson must carry ASK experiences. */
const ASK_FORMATS = new Set(["cbe", "dte"]);
const usesAsk = (format) => !!(format && ASK_FORMATS.has(format.key));

module.exports = { askExperiences, askBalance, classify, parseLabel, usesAsk, isSwahili, ASK_FORMATS, LABEL, LABEL_SW };
