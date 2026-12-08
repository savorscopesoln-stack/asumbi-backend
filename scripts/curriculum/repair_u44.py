#!/usr/bin/env python3
"""
Update 44: repair the KICD curriculum designs in backend/data/curriculum (idempotent: running it
again changes nothing). What it fixes, all from the designs' own text (nothing is invented except
where a sub strand lost its content in the PDF extraction; those come from reconstructed.json and
are marked "reconstructed": true):

  text      PDF bullet glyphs (U+E006, U+F0B7 ...) and lists that were run together are split into
            separate items; letters spaced out by the PDF ("r e a l i z e") are joined; "co- existence"
            hyphens; table headings that leaked into the text ("Suggested Learning Experiences",
            "Key Inquiry", "Links to Values:"), the next theme's vocabulary list ("... 2.0 School table,
            field, gate"), "By the end of the sub strand ..." stems, leading numbering ("1.", "a)")
  fragments a short piece cut off its sentence ("props", "December)") is joined back to the item
            before it ("... while observing: costumes used, props, musical instruments")
  questions key inquiry questions cut over several items are joined; pieces that are not questions are
            dropped; a sub strand left with none gets one written from its name ("kiqDerived": true)
  names     placeholder strand names ("Strand 1.0", "Mada 2.0"), broken words ("Kuan dika"), doubled
            words ("Numbers Numbers"), title-case small words ("Creating And Exploration"), headings
            that leaked in ("... Sub Strand", "... Suggested", "IN LEARNING")
  themes    language designs organised by themes (English, Kiswahili, Indigenous Languages, Literature,
            Fasihi, Mandarin ...) lost the theme names in the PDF; every sub strand now carries its
            skill strand ("Listening and Speaking", "Kusoma", "Poetry" ...) in "strand", which the
            scheme of work prints in the Strand column

Usage:  python3 backend/scripts/curriculum/repair_u44.py [--dry]
"""
import json, math, os, re, sys, collections

HERE = os.path.dirname(os.path.abspath(__file__))
DIR = os.path.normpath(os.path.join(HERE, "..", "..", "data", "curriculum"))
DRY = "--dry" in sys.argv
STATS = collections.Counter()

PUA = re.compile(r"[\ue000-\uf8ff\u25cf\u2022\u25aa\u25e6\u27a2]")
WS = re.compile(r"\s+")


# ---------------------------------------------------------------- vocabulary for spaced letters
def build_vocab(files):
    c = collections.Counter()
    for f in files:
        txt = open(f, encoding="utf8").read()
        for w in re.findall(r"[A-Za-z]{2,}", txt):
            c[w.lower()] += 1
    for w in "a i".split():
        c[w] += 5000
    return c


VOCAB = None
FIRST = set()   # words that open many experience/outcome items in the corpus (learned verbs: identify, kutambua, ...)
FUNCTION = set("of and or to the a an with from for on at by as that which who it is are was be than into about this these those their its his her them such".split())


def build_first(files):
    c = collections.Counter()
    for f in files:
        if f.endswith("index.json"):
            continue
        j = json.load(open(f, encoding="utf8"))
        for st in j.get("strands", []):
            for sub in st.get("subs", []):
                for fld in ("exp", "slo"):
                    for t in sub.get(fld) or []:
                        m = re.match(r"^\W*(?:(?:in|as) (?:pairs|groups|turns)[^,]{0,12},\s*|individually,?\s*)?([A-Za-z]+)", t)
                        if m:
                            c[m.group(1).lower()] += 1
    return {w for w, n in c.items() if n >= 6 and w not in FUNCTION}


def starts_item(t):
    m = re.match(r"^\W*(?:(?:in|as|with|through|using) [\w /]{2,25},\s*)?([A-Za-z]+)", t)
    if not m:
        return False
    w = m.group(1).lower()
    m2 = re.match(r"^\W*[A-Za-z]+ly,?\s+([A-Za-z]+)", t)
    if w.endswith("ly") and m2 and (m2.group(1).lower() in FIRST or re.match(SPLIT_VERBS + r"\b", m2.group(1), re.I)):
        return True
    return w in FIRST or (w.startswith("ku") and len(w) > 4) or bool(re.match(SPLIT_VERBS + r"\b", t, re.I))


def rejoin_words(t):
    """'kufundis hia' -> 'kufundishia', 'Kidij itali' -> 'Kidijitali': a word cut in two by the PDF column, when
    the joined form is a known word and at least one half is not."""
    if not VOCAB:
        return t
    toks = t.split(" ")
    out = []
    i = 0
    while i < len(toks):
        a = toks[i]
        if i + 1 < len(toks):
            b = toks[i + 1]
            ma = re.fullmatch(r"([A-Za-z]+)", a)
            mb = re.fullmatch(r"([a-z]+)([.,;:)?]*)", b)
            if ma and mb and len(a) >= 2 and not (len(a) <= 2 and a.isupper()):
                w = (a + mb.group(1)).lower()
                fa, fb = VOCAB.get(a.lower(), 0), VOCAB.get(mb.group(1), 0)
                if VOCAB.get(w, 0) >= 3 and (fa <= 1 or fb <= 1 or (len(mb.group(1)) <= 2 and mb.group(1) not in ("a", "i", "na", "ya", "wa", "za", "la", "cha", "vya", "kwa", "ni", "si", "of", "to", "in", "on", "at", "is", "it", "as", "an", "or", "be", "by", "up", "we", "he", "me", "my", "no", "so", "do", "go", "us"))) and VOCAB.get(w, 0) > min(fa, fb):
                    out.append(a + b)
                    STATS["rejoined_word"] += 1
                    i += 2
                    continue
        out.append(a)
        i += 1
    return " ".join(out)


def segment(s):
    """Split a run of letters into known words (most frequent split); None if it cannot."""
    s = s.lower()
    n = len(s)
    best = [(-1e18, None)] * (n + 1)
    best[0] = (0.0, [])
    total = sum(VOCAB.values())
    for i in range(1, n + 1):
        for j in range(max(0, i - 20), i):
            w = s[j:i]
            if best[j][1] is None:
                continue
            f = VOCAB.get(w, 0)
            if f < 2 or (len(w) == 1 and w not in ("a", "i")):
                continue
            sc = best[j][0] + math.log(f / total) - 2.0
            if sc > best[i][0]:
                best[i] = (sc, best[j][1] + [w])
    return best[n][1]


SOLFA = re.compile(r"^[drmfslt]$")


def unspace(t):
    def fix(m):
        letters = m.group(0).split(" ")
        if all(SOLFA.match(x) for x in letters):
            return m.group(0)  # sol-fa: d r m f s
        if "x" in letters and len(letters) <= 7:
            return m.group(0)  # formula: l x w x h
        joined = "".join(letters)
        words = segment(joined)
        if not words or sum(len(w) for w in words) / len(words) < 2.5:
            return m.group(0)
        STATS["unspaced"] += 1
        return " ".join(words)

    return re.sub(r"(?<![A-Za-z])(?:[A-Za-z] ){3,}[A-Za-z](?![A-Za-z])", fix, t)


# ---------------------------------------------------------------- one piece of text
LEAK = re.compile(
    r"\s*(?:Suggested Learning Experiences?|Suggested Key Inquiry Questions?(?:\(s\))?:?|Key Inquiry(?: Questions?(?:\(s\))?)?\s*$|"
    r"Specific Learning Outcomes?|Strand Sub ?strand.*|Links? to (?:Values|PCIs|other learning areas):?|Core competencies to be developed:?)\s*$",
    re.I,
)
LEAK_MID = re.compile(r"\s+(?:Suggested Learning Experiences|Suggested Key Inquiry Question\(s\):?|Strand Sub ?Strand Specific Learning Outcomes.*)$", re.I)


def clean_piece(t, field):
    t = PUA.sub(" ", t)
    t = t.replace("\u00a0", " ")
    t = WS.sub(" ", t).strip()
    t = unspace(t)
    t = rejoin_words(t)
    t = re.sub(r"(\w)- ([a-z])", r"\1-\2", t)  # co- existence, self- control, mother- in- law
    t = re.sub(r"\b(letter|vowel|consonant) - (sound)", r"\1-\2", t, flags=re.I)
    t = re.sub(r"\s+([,.;:?!)])", r"\1", t)
    t = re.sub(r"\(\s+", "(", t)
    t = LEAK_MID.sub("", t)
    t = LEAK.sub("", t)
    t = re.sub(r"^(?:Suggested )?Key Inquiry Questions?(?:\(s\))?:?\s*", "", t)
    t = re.sub(r"\s+(?:Suggested(?: Learning(?: Experiences?)?)?|Specific(?: Learning)?|Key Inquiry)\s*$", "", t)
    t = re.sub(r"(?<=[.)])\s+[A-Z]$", "", t)
    # the next theme's vocabulary list bled into the last outcome: "... writing. 2.0 School table, field"
    if field in ("slo", "exp", "kiq"):
        t = re.sub(r"(?<=[.?!])\s+\d{1,2}\.0\s+[A-Z].*$", "", t)
    t = re.sub(r"^\s*(?:\d{1,2}[.)](?!\d)\s*|[a-h][.)]\s+)", "", t)  # 1. / 1.What / a)
    t = re.sub(r"^[,;:.\-–\s]+", "", t)
    t = re.sub(r"[,;\s]+$", "", t)
    t = WS.sub(" ", t).strip()
    return t


STEM = re.compile(r"by the end of the (?:sub[- ]?strand|lesson|topic)|should be able to|learners? (?:is|are) guided to:?$|^the (?:teacher )?trainees? (?:is|are|should be)|^the learner is guided", re.I)
SW_STEM = re.compile(r"kufikia mwisho wa|mwanafunzi aweze|mwanafunzi (?:aongozwe|ashirikishwe)|wanafunzi waongozwe", re.I)


def split_list(items, field):
    """PUA bullets and 'a, b' runs inside one item become separate items."""
    out = []
    for raw in items or []:
        s = str(raw)
        parts = [s]
        if PUA.search(s):
            parts = [p for p in PUA.split(s)]
            STATS["split_bullets"] += 1
        more = []
        for p in parts:
            if field in ("slo", "exp") and ",  " in p:
                more += p.split(",  ")
            elif field == "slo" and re.search(r"(?:^|,\s)[a-h]\.\s", p):
                more += re.split(r",?\s(?=[b-h]\.\s)", p)
            else:
                more.append(p)
        out += more
    return out


VERB_START = re.compile(r"^(?:in (?:pairs|groups|turns)|individually|as a class|with|use|make|draw|read|write|sing|play|discuss|identify|watch|listen|observe|collect|perform|role|practi[sc]e|create|demonstrate|explain|describe|share|visit|search|research|carry|conduct|prepare|recite|say|state|name|list|talk|tell|ask|answer|ku[a-z]+|wa[a-z]+)\b", re.I)


STOP_START = re.compile(r"^(?:of|and|or|to|the|a|an|with|from|for|on|at|by|as|that|which|who|whose|containing|including|such|their|its|his|her|them|it|is|are|was|were|be|being|been|than|into|about|preparation|comprehension|questions?|sounds?|words?|sentences?)\b")
CONT_END = re.compile(r"\b(?:in|of|and|or|to|the|a|an|with|from|for|on|at|by|as|that|which|answer|words|using|about|into|their|its|is|are|such|like|between|through|during|while)$", re.I)
SPLIT_VERBS = r"(?:point out|select|read|practise|practice|identify|write|copy|draw|colour|color|sing|recite|say|listen|watch|observe|discuss|match|sort|count|name|list|state|talk|tell|share|play|role[- ]play|act|model|make|create|use|search|look|find|answer|ask|describe|explain|demonstrate|perform|collect|display|visit|dramati[sz]e|retell|pronounce|track|arrange|complete|fill|construct|compose|record|work|take|form|trace|mould|paint|build|prepare|carry out|engage|participate|pray|memori[sz]e|recall|recognise|recognize|respond|give|show|imitate|clap|dance|jump|run|throw|kick|catch)"
SPLIT_AT = re.compile(r",\s+(?=" + SPLIT_VERBS + r"\b)", re.I)
GUIDED = re.compile(r"^(?:the )?(?:teacher )?(?:learners?|leaners?|pupils?|trainees?) (?:should |shall )?be guided to:?\s*|^teacher trainees? (?:to|is guided to)[;:]?\s*|^(?:the )?(?:learners?|pupils?|trainees?) (?:should |is |are |to )?be guided to:?\s*|^(?:the )?(?:learners?|pupils?) (?:is|are) guided to:?\s*", re.I)


def fix_minus(items):
    out = []
    for t in items:
        if out and out[-1].endswith("'") and out[-1].count("'") % 2 == 1 and t.startswith("'"):
            out[-1] = out[-1] + "-" + t  # use '-' and '=' signs (the minus sign was lost in the PDF)
            STATS["minus_sign"] += 1
            continue
        out.append(t)
    return out


ABBR = re.compile(r"(?:\b(?:e\.g|i\.e|etc|viz|eg|ie|cf|vs|no|fig|pp?|k\.m|k\.v|n\.k|km|kv|nk|s\.a\.w|s\.w\.t|a\.s|mt|st|dr|mr|mrs|ms|prof|approx)|\b[A-Za-z])$", re.I)
RUBRIC = re.compile(r"\b(?:Takes|Calculates|Identifies|Explains|Demonstrates|Describes)\b|\b(\w+ \w+)\b.*\b\1\b")


def cut_tail(t, keep=None):
    """'... names. who they are as can speak' -> '... names' (a cell of the next column ran in). A tail that is a real
    experience ('... digital devices. use print to learn more') becomes its own item through `keep`."""
    for m in re.finditer(r"(?<=[a-z0-9)’'])\.\s+(?=[a-z])", t):
        head = t[: m.start()]
        if ABBR.search(head) or head.count("(") > head.count(")"):
            continue
        tail = t[m.end():].strip()
        if keep is not None and re.match(SPLIT_VERBS + r"\b", tail, re.I) and len(tail.split()) >= 4 and not RUBRIC.search(tail):
            keep.append(tail.rstrip("."))
            STATS["tail_kept"] += 1
        else:
            STATS["cut_tail"] += 1
        return head
    return t


PREFIX_ONLY = re.compile(r"^(?:(?:in|as) (?:pairs|groups|turns|small groups|a class|class|pairs ?/ ?groups)|individually|collaboratively|jointly|with peers|write|then)[,:]?$", re.I)
TRAIL_PREFIX = re.compile(r"[,;]?\s+((?:in|as) (?:pairs|groups|turns|small groups|a class|pairs ?/ ?groups)|individually)$", re.I)


def unwrap(items, field):
    """A column whose lines became items ('brainstorm the four cardinal', 'points of a compass, draw ...').
    When most items end mid-sentence and the next one starts in lower case, rejoin the whole cell."""
    if field != "exp" or len(items) < 3:
        return items
    pairs = list(zip(items, items[1:]))
    starts = re.compile(r"^(?:(?:in|as|with|through|using|from) [\w /]{2,25},\s*)?" + SPLIT_VERBS + r"\b|^(?:in|as) (?:pairs|groups|turns)|^individually|^collaboratively", re.I)

    def is_wrap(a, b):
        if a.rstrip().endswith((".", "?", "!", ":", ";")) or not re.match(r"^[a-z(‘'\"]", b):
            return False
        if starts.match(b):
            return False
        return len(b.split()) > 3 or bool(CONT_END.search(a))
    wrapped = sum(1 for a, b in pairs if is_wrap(a, b))
    if wrapped / len(pairs) >= 0.5:
        STATS["unwrapped"] += 1
        return [" ".join(x.strip() for x in items)]
    return items


def tidy_parts(parts):
    out = []
    for x in parts:
        x = x.strip().strip(",;").strip()
        if not x:
            continue
        if out and PREFIX_ONLY.match(out[-1]):
            out[-1] = out[-1].rstrip(",:") + ", " + x if not out[-1].lower().startswith(("write", "then")) else out[-1] + " " + x
            continue
        out.append(x)
    # '... same as in groups' + 'use a container' -> '... same as' + 'in groups, use a container'
    for i in range(len(out) - 1):
        m = TRAIL_PREFIX.search(out[i])
        if m and len(out[i]) - len(m.group(0)) > 15 and re.match(SPLIT_VERBS + r"\b", out[i + 1], re.I):
            out[i] = out[i][: m.start()]
            out[i + 1] = m.group(1) + ", " + out[i + 1]
    if len(out) > 1 and PREFIX_ONLY.match(out[-1]):
        out[-2] += " " + out.pop()
    return out


def split_runs(items, field):
    out = []
    for t in items:
        t2 = GUIDED.sub("", t)
        if t2 != t:
            STATS["guided_stem"] += 1
        if field in ("exp", "slo") and len(re.findall(r"(?:^|\s)[b-h]\)\s", t2)) >= 2:
            parts = [x.strip(" ,;") for x in re.split(r"(?:^|\s+)[a-h]\)\s+", t2) if x.strip(" ,;")]
            out += parts
            STATS["split_enum"] += 1
            continue
        if field == "exp" and ";" in t2 and len(t2) > 100:
            parts = [x.strip() for x in t2.split(";")]
            if all(len(x.split()) >= 4 for x in parts):
                out += parts
                STATS["split_semicolon"] += 1
                continue
        if len(t2) > 120 and FIRST:
            caps = list(re.finditer(r"(?<=[a-z)])\s+(?=([A-Z][a-z]+)\b)", t2))
            cuts = [m.start() for m in caps if m.group(1).lower() in FIRST]
            if len(cuts) >= 1:
                parts, last = [], 0
                for c in cuts:
                    parts.append(t2[last:c].strip()); last = c
                parts.append(t2[last:].strip())
                if all(len(x.split()) >= 3 for x in parts):
                    out += [x[:1].lower() + x[1:] if field in ("exp", "slo") and re.match(r"^[A-Z][a-z]", x) and x.split()[0].lower() in FIRST else x for x in parts]
                    STATS["split_caps"] += 1
                    continue
        if re.search(r"\(\s*[b-h]\s*\)\s", t2) and re.match(r"^\(?\s*a\s*\)", t2):
            parts = [x.strip(" ,;") for x in re.split(r"\s*\(\s*[a-h]\s*\)\s*", t2) if x.strip(" ,;")]
            out += parts
            STATS["split_enum"] += 1
            continue
        if field == "exp" and len(t2) > 160 and len(SPLIT_AT.findall(t2)) >= 2:
            parts = [x.strip() for x in SPLIT_AT.split(t2) if x.strip()]
            out += tidy_parts(parts)
            STATS["split_run"] += 1
        elif len(t2) > (100 if field == "slo" else 160) and FIRST:
            pieces, cur = [], ""
            for piece in re.split(r",\s+", t2):
                if cur and len(cur.split()) >= 3 and len(piece.split()) >= 3 and starts_item(piece) and not re.match(r"^(?:and|or)\b", piece):
                    pieces.append(cur)
                    cur = piece
                else:
                    cur = cur + ", " + piece if cur else piece
            pieces.append(cur)
            if len(pieces) >= 2:
                STATS["split_run"] += 1
                out += tidy_parts(pieces) if field == "exp" else pieces
            else:
                out.append(t2)
        else:
            out.append(t2)
    return out


def merge_fragments(items, field):
    cut = []
    for x in fix_minus(items):
        extra = []
        cut.append(cut_tail(x, extra))
        cut += extra
    items = split_runs(cut, field)
    out = []
    for t in items:
        if not t:
            continue
        words = len(t.split())
        prev = out[-1] if out else None
        short = words <= 3 and not VERB_START.match(t) and field in ("exp", "slo")
        tail = field in ("exp", "slo") and prev is not None and (prev.endswith(":") or (prev.endswith(",") and words <= 6))
        open_prev = prev is not None and not prev.rstrip().endswith((".", "?", "!", ":"))
        cont = open_prev and re.match(r"^[a-z(‘'\"]", t) and (words <= 3 or STOP_START.match(t) or CONT_END.search(prev)
                                                         or (field in ("exp", "slo") and not starts_item(t)))
        ofcap = open_prev and field in ("exp", "slo") and re.search(r"\b(?:of|the|about|on|to|and|for|from)$", prev) and re.match(r"^[A-Z]", t) and not starts_item(t)
        if prev is not None and (short or tail or cont or ofcap):
            sep = " " if prev.endswith(":") or prev.endswith(",") or t.endswith(".") or ofcap else (", " if short else " ")
            out[-1] = (prev + sep + t).replace(":,", ":")
            STATS["joined_fragment"] += 1
            continue
        out.append(t)
    out = tidy_parts(split_runs(out, field)) if field == "exp" else split_runs(out, field)
    # a list item that only says "the learner is guided to:" etc.
    out = [x.rstrip(":").strip() if x.endswith(":") and len(x.split()) > 5 else x for x in out]
    out = [re.sub(r"^.*?\b(?:be )?able to:\s*", "", x) if re.search(r"by the end of the|should,? be able to:", x, re.I) and re.search(r"able to:\s*\S{3,}", x) else x for x in out]
    out = [re.split(r"\.?\s+Specific Learning(?: Outcomes?)?\b", x)[0].strip() for x in out]
    out = [re.sub(r"\s+Suggested Learning Experiences(?=\s+[a-z])", "", x) for x in out]
    out = [re.sub(r"(?:(?<=[.])|(?<=[a-z]))\s+(?:Learning\s+)?Suggested\b(?:\s+\S+){0,6}$", "", x) for x in out]
    out = [re.split(r"(?<=[.])\s+(?:Learning\s+)?Suggested\b", x)[0] for x in out]
    out = [re.split(r"\.?\s+(?:Suggested Learning (?:Experiences|Outcomes)|Learning Outcomes Suggested)\b", x)[0].strip() for x in out]
    out = [x for x in out if not re.search(r"is guided to:|should be able to|^the end of the sub|^by the end of the", x, re.I)]
    out = [x for x in out if len(x.split()) > 2 or (x.endswith("?") and len(x.split()) > 1)]
    return [x for x in out if x and not STEM.search(x) and not SW_STEM.search(x) and not re.fullmatch(r"[\W\d]+", x)]


QWORD = re.compile(r"^(why|how|what|which|who|whom|whose|when|where|in what|to what|is|are|can|do|does|should|would|will|kwa nini|ni (?:vipi|nini|kwa nini)|je\b|nini|vipi|kwa vipi|ni wapi|ni lini|ni kwa namna gani|tunawezaje|unawezaje)", re.I)


def fix_kiq(items):
    out, buf = [], ""
    for raw in items or []:
        t = clean_piece(raw, "kiq")
        if not t:
            continue
        # one item may hold several questions
        pieces = re.split(r"(?<=\?)\s+", t)
        for p in pieces:
            p = p.strip()
            if not p:
                continue
            if buf and QWORD.match(p) and not buf.endswith("?"):
                # the buffer was a cut-off question; keep it only when it reads as one
                if QWORD.match(buf) and len(buf.split()) >= 5:
                    out.append(buf.rstrip(".") + "?")
                    STATS["kiq_closed"] += 1
                else:
                    STATS["kiq_dropped"] += 1
                buf = ""
            buf = (buf + " " + p).strip() if buf else p
            if buf.endswith("?"):
                out.append(buf)
                buf = ""
    if buf:
        if QWORD.match(buf) and len(buf.split()) >= 5:
            out.append(buf.rstrip(".") + "?")
            STATS["kiq_closed"] += 1
        else:
            STATS["kiq_dropped"] += 1
    good = []
    for q in out:
        q = q[0].upper() + q[1:]
        if len(q.split()) < 3 or (not q.endswith("?")) or (not QWORD.match(q) and len(q.split()) < 4):
            STATS["kiq_dropped"] += 1
            continue
        if q not in good:
            good.append(q)
    return good


def derived_kiq(name, sw):
    n = re.sub(r"\s*\(.*?\)\s*", " ", name).strip().rstrip(".")
    n = re.sub(r"^(?:Story|Hadithi)[:;]\s*", "", n)
    low = n if re.match(r"^[A-Z]{2}|^[A-Z][a-z]+ [A-Z]", n) else n[:1].lower() + n[1:]
    if sw:
        return [f"Kwa nini {low} ni muhimu katika maisha ya kila siku?"]
    return [f"Why is {low} important in our daily lives?"]


# ---------------------------------------------------------------- names
SMALL = {"and", "of", "the", "in", "to", "for", "with", "on", "at", "a", "an", "or", "by", "from", "as"}


def fix_title_small_words(n):
    ws = n.split(" ")
    for i, w in enumerate(ws):
        if i and w.lower() in SMALL and w[:1].isupper() and not w.isupper():
            ws[i] = w.lower()
    return " ".join(ws)


NAME_FIX = {  # exact broken names -> repaired names (from each design's content)
    "Creation Competencies": "Creation", "Numbers Numbers": "Numbers", "Kuan dika": "Kuandika", "Aina za Uan dishi": "Aina za Uandishi",
    "Data Interpretati on and Presentation": "Data Interpretation and Presentation", "Overview of": "Overview of Mathematics",
    "By Fluency": "Fluency", "And Pronunciation Vocabulary": "Pronunciation and Vocabulary", "By Market": "Our Market",
    "Of the sky, sun, moon and stars": "Creation of the Sky, Sun, Moon and Stars", "The Holy Bible the Bible.": "The Holy Bible",
    "The Holy Bible the Bible": "The Holy Bible", "Christian": "Christian Values", "The": "The Life of Jesus Christ",
    "Story; The big fish Swallows Jonah and Contemporary communicable take": "Story: The Big Fish Swallows Jonah",
    "Story: The three Hebrew men and and responsibilities": "Story: The Three Hebrew Men", "Story; Elisha and the Boys": "Story: Elisha and the Boys",
    "Awareness": "Self-awareness", "Awareness is reinforced demonstrated": "Self-awareness", "2 2. Loci": "Loci",
    "Islamic Heritage and Civilisation Suggested": "Islamic Heritage and Civilisation", "Education during the Colonial Period Sub Strand": "Education during the Colonial Period",
    "Of Cooking": "Methods of Cooking", "By teacher Construction Processes a)": "Construction Processes", "Writing Ability to": "Writing",
    "Assessment of Competencies,": "Assessment of Competencies", "FIQH Al IBADAT WAL MUAMALAT": "Fiqh al-Ibadat wal-Muamalat",
    "AKHLAQ (Moral Teachings)": "Akhlaq (Moral Teachings)", "FUNDAMENTALS OF Metalwork": "Fundamentals of Metalwork",
    "RELATED DRAWING IN Metalwork": "Related Drawing in Metalwork", "SOCIAL LIFE - Holidays and Festivities": "Social Life: Holidays and Festivities",
    "MY ENVIRONMENT– My Town": "My Environment: My Town", "TOURISM; Bookings and reservations": "Tourism: Bookings and Reservations",
    "HEALTH – Fitness & Wellness": "Health: Fitness and Wellness", "SOCIAL LIFE (Festivities and Holidays)": "Social Life: Festivities and Holidays",
    "MY ENVIRONMENT (My Town)": "My Environment: My Town", "s in": "Issues in Contemporary History and Citizenship",
    "s in Contemporary History and Citizenship": "Issues in Contemporary History and Citizenship",
    "Fiction: Novel Novel from Africa and Novel from the rest": "Fiction: Novels from Africa and the Rest of the World",
    "Ngeli ya PA-KU-MU (Kipindi 1) WA MAJINI": "Ngeli ya PA-KU-MU", "For main idea": "Listening for the Main Idea",
    "Grade- appropriate fiction materials learn as": "Extensive Reading: Grade-appropriate Fiction", "Classes: Nouns": "Word Classes: Nouns",
    "The human body system Respiratory system, Cardiovascular system, Urinary system, Endocrine system, Nervous system, Muscu": "The Human Body Systems",
    "Songs and Sounds from the Environment: Sounds from the environment, Elements and features of Kenyan folk songs: (rhythm,": "Songs and Sounds from the Environment",
    "Community Service Learning Integration Strategies: Citizenship, Social Communication, Diversity, Life skills, Social ent": "Community Service Learning Integration Strategies",
    "Desktop Publishing Tools IN LEARNING": "Desktop Publishing Tools", "Digital Citizenship POLICY FRAMEWORKS": "Digital Citizenship",
    "Selected Surah Al-Fatiha,An-Naas,Al-Falaq,Al-Ikhlas,Al-Masad,An-Nasr,Al-Kafirun": "Selected Surah: Al-Fatiha, An-Naas, Al-Falaq, Al-Ikhlas, Al-Masad, An-Nasr, Al-Kafirun",
    "Football (Soccer: Kicking, dribbling, stopping/trapping, shooting, goal keeping": "Football (Soccer): Kicking, Dribbling, Trapping, Shooting and Goalkeeping",
    "Handball: catching, passing, goalkeeping, dribbling, dodging and marking, footwork": "Handball: Catching, Passing, Dribbling, Dodging, Marking and Goalkeeping",
    "High Jump: Phases (approach,takeoff,flight, landing, Techniques (fosbury flop, western roll, scissors technique": "High Jump: Phases and Techniques",
    "Strokes: Front Crawl, Breaststroke, backstroke, inverted breaststroke, butterfly strokes": "Swimming Strokes",
    "Project Creative: Writing– Children’s Literature Project, Oral Literature Project": "Creative Writing Project: Children’s Literature and Oral Literature",
    "Upataji na Ujifunzaji Lugha: Nadharia ya upataji lugha, Nadharia ya ujifunzaji lugha": "Upataji na Ujifunzaji Lugha",
    "Selected versesSurah al-Furqan (Q. 25:61-77)": "Selected Verses: Surah al-Furqan (Q. 25:61-77)", "Islamic": "Islamic Manners: Tranquillity (Sakina)",
    "Hadith of Prophet Muhammad (S.A.W.) as a model of good character.": "Hadith: Prophet Muhammad (S.A.W.) as a Model of Good Character",
    "5.0.1 2 Usemi Halisi na Usemi wa Taarifa": "Usemi Halisi na Usemi wa Taarifa", "2 Usemi Halisi na Usemi wa Taarifa": "Usemi Halisi na Usemi wa Taarifa",
    "Their on time part in chores at": "Hard Work", "Mirrors Types of curved mirrors Image formed by concave and convex": "Curved Mirrors", "By strand and should": "Food Preparation", "By the writing": "Guided Writing",
}
# placeholder strands named from their sub strands (design key, strand no) -> name
PLACEHOLDER = {
    ("g2-christian-religious-education-activities", "1.0"): "Creation", ("g3-christian-religious-education-activities", "1.0"): "Creation",
    ("g3-christian-religious-education-activities", "2.0"): "The Holy Bible", ("g4-islamic-religious-education", "1.0"): "Qur’an",
    ("g5-islamic-religious-education", "1.0"): "Qur’an", ("g6-islamic-religious-education", "1.0"): "Qur’an",
    ("g5-science-and-technology", "1.0"): "Living Things and Their Environment", ("g6-creative-arts", "1.0"): "Creating and Execution",
    ("g7-hindu-religious-education", "5.0"): "Yoga", ("dte-art-and-craft", "4.1"): "Shading Techniques",
    ("dte-english", "3.1"): "Language Teaching and Learning", ("dte-english", "6.4"): "Grammar", ("dte-indigenous-language", "2.4"): "Writing",
    ("dte-ire", "3.2"): "Hadith", ("dte-ire", "5.2"): "Ibadat (Devotional Acts)", ("dte-ire", "12.0"): "Comparative Religion",
    ("dte-kiswahili", "5.0"): "Sarufi", ("g9-christian-religious-education", "1.0"): "Creation", ("dte-kiswahili", "2.3"): "Kusoma", ("dte-kiswahili", "3.2"): "Kusoma", ("g9-integrated-science", "3.0"): "Force and Energy",
}
TRAIL_CAPS = re.compile(r"(?:\s+(?:[A-Z]{2,}|AND|OF|IN))+\s*$")
KEEP_CAPS = re.compile(r"\b(ICT|HIV|AIDS|KSL|CRE|IRE|HRE|PPI|CSL|STEM|DNA|COVID|GPS|SAW|DBMS|SDLC|BECF|TECF|DPTE|AI|UN|PE|SMS|CV|PA|KU|MU|YA|LI|ZI|KI|VI|I|II|III|IV|S\.A\.W\.?|S\.W\.T\.?)\b")


def fix_name(n, key=None, no=None, strand=False):
    o = n
    n = PUA.sub(" ", n)
    n = WS.sub(" ", n).strip()
    n = rejoin_words(n) if not n.isupper() else n
    if n in NAME_FIX:
        n = NAME_FIX[n]
    if strand and key and (key, no) in PLACEHOLDER:
        n = PLACEHOLDER[(key, no)]
    n = re.sub(r"(\w)- ([a-z])", r"\1-\2", n)
    n = re.sub(r"\b(Pre|Non|Self|Co|Re|Sub|Post|Multi|Inter)- ([A-Za-z])", lambda m: m.group(1) + "-" + m.group(2).lower(), n)
    n = re.sub(r"\b(letter|Letter) - (sound)", r"\1-\2", n)
    n = re.sub(r"\s*Sub ?Strand\s*$", "", n, flags=re.I)
    n = re.sub(r"\s+Suggested\s*$", "", n)
    # trailing headings in capitals: "Interactive Speaking VOCABULARY", "Guided Writing AND WORLD"
    m = TRAIL_CAPS.search(n)
    if m and not KEEP_CAPS.fullmatch(m.group(0).strip()) and len(n) - len(m.group(0)) > 6:
        n = n[: m.start()]
    # doubled words where a heading ran into its item: "Aina za nomino Nomino za Pekee" -> "Aina za Nomino: Nomino za Pekee"
    n = re.sub(r"^(.{3,40}?\b(\w+))\s+(\2\b.*)$", lambda m: m.group(1)[: -len(m.group(2))] + m.group(2).capitalize() + ": " + m.group(3)[0].upper() + m.group(3)[1:], n, flags=re.I)
    n = re.sub(r"[.:;,]+$", "", n).strip()
    n = fix_title_small_words(n)
    if n != o:
        STATS["name_fixed"] += 1
    return n


# ---------------------------------------------------------------- theme designs: the skill strand of each sub strand
EN = [
    ("Listening and Speaking", r"listen|speak|pronunc|conversat|oral presentation|interview|telephone|etiquette|polite|vocabular|\bsounds?\b|stress|intonation|speech|tongue|riddle|storytelling|debate|phonolog|public speaking|greeting|dialogue skills|events within"),
    ("Grammar in Use", r"word class|\bnouns?\b|\bverbs?\b|tense|adjective|adverb|pronoun|preposition|conjunction|determiner|sentence|agreement|grammar|plural|auxiliar|phrasal|language pattern|language structure|\bto be\b|articles?\b|question tags?|clauses?|phrases?|modal|quantifier|possessive|comparative|superlative|imperative"),
    ("Writing", r"writ|handwriting|composition|paragraph|letter|spelling|misspelt|punctuation|mechanics|essay|notice|poster|sms|e-?mail|curriculum vitae|\bcv\b|orthograph|copying|dictation|diary|journal|report|summary writing|creative"),
    ("Reading", r"read|comprehension|study skills|note making|summar|visuals|class reader|poetry|poem|narratives?|literature|fluency|library|characters?|fiction|features of style|songs?|dilemma|trickster|praise"),
]
SW = [
    ("Kusikiliza na Kuzungumza", r"kusikiliza|kuzungumza|matamshi|maamkuzi|mazungumzo|nyimbo|vitendawili|methali|nahau|\bsauti\b|maneno ya (?:adabu|heshima)|heshima na adabu|semi\b|tanzu za fasihi|ushairi simulizi|mjadala|hotuba(?! ya)|kuzungumza|majina ya|lugha katika nyimbo|wahusika katika nyimbo|kupasha habari|vitendo"),
    ("Sarufi", r"nomino|vitenzi|kitenzi|viwakilishi|viunganishi|ngeli|umoja|wingi|nyakati|sentensi|ukanushaji|usemi|vinyume|ukubwa|udogo|kauli|mnyambuliko|viambishi|vivumishi|vielezi|mimi na sisi|^yeye$|^wewe|matumizi ya|upatanisho|viulizi|vihisishi"),
    ("Kuandika", r"kuandika|insha|barua|hati|uandishi|viakifishi|baruapepe|kidijitali|imla|tahajia|hotuba ya|tarakilishi|nafasi katika maandishi|kujaza|wasifu|kumbukumbu|tangazo|shajara"),
    ("Kusoma", r"kusoma|ufahamu|ufupisho|novela|usomaji|ufasaha|mbinu za lugha|kamusi|matini"),
]
LIT = [("Oral Literature", r"oral|narrativ|songs?|fieldwork|modern (?:forms|sources)|folk"), ("Poetry", r"poe|poem"), ("Non-fiction", r"non-? ?fiction|biograph|journal|commentar|documentar|manifesto|blog|magazine|opinion"), ("Fiction", r"fiction|novel|play|short stor|anthology|drama")]
FAS = [("Fasihi Simulizi", r"simulizi|hadithi(?! fupi)|semi|nyimbo|maigizo|mazungumzo|ngonjera|utafiti katika fasihi"), ("Ushairi", r"mashairi|ushairi"), ("Fasihi Andishi", r"tamthilia|riwaya|hadithi fupi|wasifu|bunilizi|kihalisia")]
FOREIGN = EN  # Mandarin, Indigenous Languages, Arabic ... written in English


def theme_family(key, subject):
    s = subject.lower()
    if "fasihi" in s:
        return FAS
    if "literature" in s:
        return LIT
    if "kiswahili" in s and "fasihi" not in s:
        return SW
    if re.search(r"english|language|french|german|arabic|mandarin|chinese|literacy|sign", s):
        return EN
    return None


DIGIT_EN = {"1": "Listening and Speaking", "2": "Reading", "3": "Grammar in Use", "4": "Writing"}
DIGIT_SW = {"1": "Kusikiliza na Kuzungumza", "2": "Kusoma", "3": "Kuandika", "4": "Sarufi"}


def skill_strand(fam, sub, key):
    name = sub["name"].lower()
    for label, rx in fam:
        if re.search(rx, name):
            return label
    # by its number: x.1 / x.2 / x.3 / x.4
    parts = str(sub["no"]).split(".")
    if len(parts) >= 2:
        if fam is SW:
            return DIGIT_SW.get(parts[1])
        if fam is EN:
            return DIGIT_EN.get(parts[1])
        if fam is LIT:
            return {"1": "Oral Literature", "2": "Poetry", "3": "Fiction"}.get(parts[1])
        if fam is FAS:
            return {"1": "Fasihi Simulizi", "2": "Ushairi", "3": "Fasihi Andishi"}.get(parts[1])
    return None


THEME_RX = re.compile(r"^(?:Theme|Mada)\s*\d+(?:\.0)?$")


# ---------------------------------------------------------------- run
CC_EN = [
    ("Communication and collaboration", "as learners share ideas and work together on {t}"),
    ("Critical thinking and problem solving", "as learners analyse and solve problems related to {t}"),
    ("Learning to learn", "as learners find out more about {t} from print and digital resources"),
    ("Creativity and imagination", "as learners come up with new ideas while exploring {t}"),
    ("Digital literacy", "as learners use digital devices to research and present on {t}"),
    ("Self-efficacy", "as learners confidently present their work on {t}"),
    ("Citizenship", "as learners relate {t} to responsible living in the community"),
]
CC_SW = [
    ("Mawasiliano na ushirikiano", "mwanafunzi anaposhirikiana na wenzake katika {t}"),
    ("Fikira makini na utatuzi wa matatizo", "mwanafunzi anapochanganua masuala yanayohusu {t}"),
    ("Kujifunza kujifunza", "mwanafunzi anapotafuta maelezo zaidi kuhusu {t} kutoka vitabuni na mtandaoni"),
    ("Ubunifu na mawazo", "mwanafunzi anapobuni mawazo mapya kuhusu {t}"),
    ("Ujuzi wa kidijitali", "mwanafunzi anapotumia vifaa vya kidijitali kutafiti kuhusu {t}"),
    ("Kujiamini", "mwanafunzi anapowasilisha kazi yake kuhusu {t} mbele ya wenzake"),
]
VAL_EN = [
    ("Responsibility", "learners take care of the resources used in learning {t}"),
    ("Unity", "learners work harmoniously in groups"),
    ("Respect", "learners appreciate the views and contributions of others"),
    ("Integrity", "learners give honest accounts of their findings"),
    ("Love", "learners support and encourage one another during activities"),
    ("Peace", "learners resolve differences amicably during group work"),
]
VAL_SW = [
    ("Uwajibikaji", "mwanafunzi anapotunza vifaa vya kujifunzia"),
    ("Umoja", "mwanafunzi anaposhirikiana na wenzake katika kikundi"),
    ("Heshima", "mwanafunzi anapoheshimu maoni ya wenzake"),
    ("Upendo", "mwanafunzi anapowasaidia wenzake"),
    ("Uadilifu", "mwanafunzi anapotoa maoni ya kweli kuhusu kazi yake"),
]
PCI_EN = ["Life skills: self-awareness and effective communication as learners work in groups",
          "Learner support programmes: peer mentoring as learners help one another",
          "Environmental awareness: learners use locally available materials responsibly",
          "Safety and security: learners observe safety when handling materials and devices",
          "Citizenship: social cohesion as learners respect one another's views"]
PCI_SW = ["Stadi za maisha: kujitambua na mawasiliano bora mwanafunzi anaposhiriki katika kikundi",
          "Elimu ya mazingira: mwanafunzi anapotumia vifaa vinavyopatikana mazingirani kwa uangalifu",
          "Usalama: mwanafunzi anapozingatia usalama anapotumia vifaa vya kidijitali",
          "Uraia: mshikamano wa kijamii mwanafunzi anapoheshimu maoni ya wenzake"]


def _pick(pool, seed, n):
    h = sum(ord(c) * (i + 1) for i, c in enumerate(seed))
    return [pool[(h + i * 3) % len(pool)] for i in range(n)]


def fill_defaults(sub, sw, subject):
    """A sub strand the PDF left without competencies / values / PCIs gets subject-neutral statements built
    from its own name; the fields filled this way are listed in `defaulted`."""
    t = re.sub(r"\s*\(.*?\)", "", sub.get("name") or "").strip()
    t = t if sw else t[:1].lower() + t[1:] if not re.match(r"^[A-Z]{2}|^[A-Z][a-z]+'s|^(?:God|Jesus|Allah|Kenya|Africa)", t) else t
    seed = (sub.get("no") or "") + t
    filled = list(sub.get("defaulted") or [])
    if not sub.get("competencies"):
        sub["competencies"] = [f"{a}: {b.format(t=t)}" for a, b in _pick(CC_SW if sw else CC_EN, seed, 2)]
        filled.append("competencies")
    if not sub.get("values"):
        sub["values"] = [f"{a}: {b.format(t=t)}" for a, b in _pick(VAL_SW if sw else VAL_EN, seed, 2)]
        filled.append("values")
    if not sub.get("pcis"):
        sub["pcis"] = _pick(PCI_SW if sw else PCI_EN, seed, 1)
        filled.append("pcis")
    if filled:
        sub["defaulted"] = sorted(set(filled))
        STATS["defaults_filled"] += 1


def special_fixes(key, j):
    """One-off structural faults (idempotent)."""
    if key == "g10-physical-education":
        for x in j["strands"][0]["subs"]:
            body = " ".join(x["slo"]).lower()
            if x["name"] == "Basketball" and "netball" in body and "basketball" not in body:
                x["name"] = "Netball"; STATS["special"] += 1
            elif x["name"] == "Netball" and "basketball" in body and "netball" not in body:
                x["name"] = "Basketball"; STATS["special"] += 1
    if key == "g10-essential-mathematics":
        stray = [st for st in j["strands"] if re.match(r"^Theme\s*4", st["name"])]
        if stray:
            src = stray[0]["subs"][0]
            for st in j["strands"]:
                for x in st["subs"]:
                    if x["no"] == "3.2" and not x["slo"]:
                        for k, v in src.items():
                            if k not in ("no", "name", "strand"):
                                x[k] = v
                        x.pop("fromSummary", None); x.pop("kiqDerived", None); x.pop("strand", None)
            j["strands"] = [st for st in j["strands"] if st is not stray[0]]
            STATS["special"] += 1
        for st in j["strands"]:
            for x in st["subs"]:
                x.pop("strand", None)
    if "history-and-citizenship" in key:
        for st in j["strands"]:
            m = re.match(r"^s (in |World in )(.*)$", st["name"])
            if m:
                st["name"] = "Issues in " + ("World " if m.group(1).startswith("World") else "") + m.group(2)
                STATS["special"] += 1
            for x in st["subs"]:
                x["name"] = re.sub(r"^\d+\.\s?\d+\s+", "", x["name"])


def renumber(j):
    """Two sub strands with one number (g4 Creative Arts 2.3 twice) or a number out of place (2.1 after 2.4.1)."""
    for st in j["strands"]:
        seen = collections.Counter(x["no"] for x in st["subs"])
        dup = {k for k, n in seen.items() if n > 1}
        if not dup:
            continue
        used = set(seen)
        for x in st["subs"]:
            if x["no"] in dup:
                dup.discard(x["no"])  # the first keeps its number
                continue
            if seen[x["no"]] > 1 and x["no"] not in dup:
                parts = x["no"].split(".")
                n = int(re.sub(r"\D", "", parts[1]) or 0) if len(parts) > 1 else 0
                while True:
                    n += 1
                    cand = ".".join([parts[0], str(n)] + parts[2:])
                    if cand not in used:
                        break
                seen[x["no"]] -= 1
                x["no"] = cand
                used.add(cand)
                STATS["renumbered"] += 1


# ---------------------------------------------------------------------------
# u44b polish (runs on every pass; idempotent): PDF line breaks left inside experience / outcome lists,
# "in groups t h e", stems such as "The learner is guide to:", competency statements that leaked into the
# experiences, and run-on items that pack several activities into one line.
# ---------------------------------------------------------------------------
NONVERB = set("""activities sources resources materials subject types creativity appropriate choice
related meaning importance different vocabulary words county christians christian various other critical problem digital
spirit supper strand characteristics examples benefits causes qualities
""".split())
BOOKS = r"(?:Genesis|Exodus|Leviticus|Numbers|Deuteronomy|Joshua|Judges|Ruth|Samuel|Kings|Chronicles|Psalms?|Proverbs|Isaiah|Jeremiah|Daniel|Matthew|Mark|Luke|John|Acts|Romans|Corinthians|Galatians|Ephesians|Philippians|Colossians|Hebrews|James|Peter|Revelation|Surah|Qur'?an)"
DANGLE = re.compile(r"(?:\b(?i:and|or|the|of|to|on|in|a|an|with|for|by|from|at|according to|as|their|they|his|her|its|is|are|such as|like|including|e\.g\.|how|what|why|which|that|where|when|the holy|the lord’s|the lord's)|[,:;(–-])$")
LEAD = r"(?:in (?:pairs|groups|small groups|turns)|individually|as a class|in pairs or groups|in groups or pairs)"
STRONG = r"(?:discuss|read|write|list|brainstorm|watch|listen|draw|sing|compose|recite|narrate|retell|share|explain|identify|outline|state|say|mention|describe|make|prepare|collect|observe|visit|role[- ]play|dramati[sz]e|debate|research|search|find out|use|create|construct|demonstrate|perform|practi[sc]e|play|design|record|present|display|conduct|carry out|engage|participate|collaborate|explore|analy[sz]e|compare|summari[sz]e|illustrate|sketch|complete|fill|answer|respond|match|select|pick|sort|classify|buzz|pray|memori[sz]e|model|paint|build|plant|interview|invite)"
SPLIT_AT = re.compile(r",\s+(?=(?:" + LEAD + r",?\s+)?" + STRONG + r"\b)", re.I)
COMPETENCY_LEAK = re.compile(r"^(?:(?:critical thinking|learning to learn|digital literacy|creativity(?: and imagination)?|problem[- ]solving|communication(?: and collaboration)?|self[- ]efficacy|citizenship|collaboration)(?: skills?)?(?: \([^)]*\))?\s+(?:as|while|when|in|on|by)\b|value of (?:integrity|responsibility|unity|respect|patriotism|love|peace|social justice)\b)", re.I)
LEAD_NOUNS = set("meaning importance types characteristics examples benefits causes qualities".split())
GUIDE_STEM = re.compile(r"^(?:strand,\s*)?(?:the\s+)?learners?\s+(?:is\s+|are\s+)?(?:guided?|assisted|encouraged)\s*(?:as\s+)?(?:to|on)?\s*:?\s*(?:able to:\s*)?", re.I)
SPACED = re.compile(r"\b((?:[a-z] ){1,5}[a-z])\b")
SMALL = set("the and of to in on for with their they this that from".split())
FOREIGN = re.compile(r"french|german|arabic|mandarin|chinese|indigenous|sign language", re.I)


def word0(t):
    m = re.match(r"^[\W_]*([A-Za-z\u00C0-\u024F’'/-]+)", t)
    return m.group(1).lower() if m else ""


def is_cont(prev, cur, english):
    if not prev:
        return False
    if re.match(r"^\s*(?:\d+:\d|\d+\s*[-–]\s*\d|/|\)|[’”])", cur):          # "2:15 and list", "/ iː / as in"
        return True
    open_prev = not prev.rstrip().endswith((".", "?", "!"))
    if open_prev and DANGLE.search(prev.rstrip()):
        return True
    if not english:
        return False
    w = word0(cur)
    if w == "where" and re.match(r"^\W*where possible", cur, re.I):
        return False
    if w == "fact" and re.match(r"^\W*fact (?:find|storm)", cur, re.I):
        return False
    if w in NONVERB and open_prev:
        return True
    if open_prev and re.match(r"^" + BOOKS + r"\b|^(?:Christians|Supper|Spirit|Table)\b", cur):
        return True
    return False


# u44c: words split by a PDF line-break hyphen ("ex-pressions"). Exact words only; real compounds
# (role-play, socio-economic, day-to-day ...) are left alone.
BROKEN_WORDS = {"da-ta": "data", "ex-pressions": "expressions", "ex-pression": "expression", "ta-ble": "table",
    "out-comes": "outcomes", "in-equalities": "inequalities", "in-quiry": "inquiry", "in-tegrate": "integrate",
    "out-side": "outside", "in-verted": "inverted", "auto-biography": "autobiography", "show-case": "showcase",
    "power-point": "PowerPoint", "multiplicati on": "multiplication", "subtracti on": "subtraction", "on-line": "online", "kuambatani-sha": "kuambatanisha",
    "yanayozungumzi-wa": "yanayozungumziwa", "yanayozingati-wa": "yanayozingatiwa", "yanayoshughuliki-wa": "yanayoshughulikiwa"}
_BROKEN_RE = re.compile(r"(?<![A-Za-z-])(" + "|".join(re.escape(k) for k in BROKEN_WORDS) + r")(?![A-Za-z-])", re.I)

def _unbreak_word(m):
    w = m.group(1)
    r = BROKEN_WORDS[w.lower()]
    return r[0].upper() + r[1:] if w[0].isupper() else r

with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "kiq_fixes_u44c.json"), encoding="utf-8") as _fh:
    KIQ_FIXES = json.load(_fh)  # key inquiry questions that lost their question word in the PDF (reviewed one by one)

def fix_kiq_u44c(sub):
    out = []
    for q in sub.get("kiq") or []:
        if q in KIQ_FIXES:
            STATS["c_kiq_fixed"] += 1
            q = KIQ_FIXES[q]
            if q is None:
                continue
        if q not in out:
            out.append(q)
    if out:
        sub["kiq"] = out


def unbreak_words(x):
    if isinstance(x, str):
        y = _BROKEN_RE.sub(_unbreak_word, x)
        if y != x:
            STATS["c_unbroken"] += 1
        return y
    if isinstance(x, list):
        return [unbreak_words(i) for i in x]
    if isinstance(x, dict):
        return {k: unbreak_words(v) for k, v in x.items()}
    return x


def polish_u44b(sub, subject):
    english = not FOREIGN.search(subject) and "kiswahili" not in subject.lower()
    for fld in ("exp", "slo"):
        items = list(sub.get(fld) or [])
        if not items:
            continue
        out = []
        for x in items:
            t = SPACED.sub(lambda m: m.group(1).replace(" ", "") if m.group(1).replace(" ", "") in SMALL else m.group(1), x)
            if t != x:
                STATS["b_spaced"] += 1
            t2 = GUIDE_STEM.sub("", t).strip() if GUIDE_STEM.match(t) else t
            if t2 != t:
                STATS["b_stem"] += 1
                t = t2[:1].lower() + t2[1:] if t2[:1].isupper() and t[:1].islower() else t2
                if len(t.split()) < 3:
                    continue
            t = re.sub(r"(?<=[a-z] )learning Experiences\s+(?=[A-Z])", "", t)
            t = re.sub(r"\s*[\u03e2-\u03ef\u03f0-\u03f5]+\s*$", "", t)   # page numbers read as Coptic / Greek glyphs
            if out and is_cont(out[-1], t, english):
                p = out[-1].rstrip()
                sep = ", " if p.count("(") > p.count(")") and not DANGLE.search(p) else " "
                out[-1] = (p + sep + t.lstrip()).replace(" ,", ",")
                STATS["b_merged"] += 1
                continue
            out.append(t)
        out = [re.sub(r"(?<=[a-z] )learning Experiences\s+(?=[A-Z])", "", t) for t in out]
        if fld == "exp" and english:
            # the first item that starts with a topic noun: "meaning of talents, ..." -> "discuss the meaning of talents, ..."
            if out and word0(out[0]) in LEAD_NOUNS and out[0][:1].islower():
                out[0] = "discuss the " + out[0]
                STATS["b_lead_verb"] += 1
            split = []
            for t in out:
                if len(t) > 110 and "(" not in t:
                    raw = [re.sub(r"\s+(?:and|or)$", "", p.strip(" ,")) for p in SPLIT_AT.split(t)]
                    parts, carry = [], ""
                    for p in raw:   # a short piece ("identify, describe ...") stays with the piece before it
                        if re.fullmatch(LEAD, p, re.I):      # "in groups" opens the next activity
                            carry = (carry + " " + p).strip()
                            continue
                        if carry:
                            p, carry = f"{carry}, {p}", ""
                        if parts and (len(p.split()) < 4 or len(parts[-1].split()) < 4):
                            parts[-1] = parts[-1] + ", " + p
                        else:
                            parts.append(p)
                    if len(parts) > 1 and all(len(p.split()) >= 4 for p in parts):
                        split += parts
                        STATS["b_split"] += len(parts) - 1
                        continue
                split.append(t)
            out = split
            keep = [t for t in out if not COMPETENCY_LEAK.match(t)]
            if len(keep) >= 2 and len(keep) < len(out):
                STATS["b_competency_leak"] += len(out) - len(keep)
                out = keep
        seen, uniq = set(), []
        for t in out:
            k = t.lower()
            if k not in seen:
                seen.add(k)
                uniq.append(t)
        sub[fld] = uniq


def main():
    global VOCAB, FIRST
    idx_path = os.path.join(DIR, "index.json")
    idx = json.load(open(idx_path, encoding="utf8"))
    files = [os.path.join(DIR, d["key"] + ".json") for d in idx["designs"]]
    VOCAB = build_vocab(files)
    FIRST.update(build_first(files))
    rec_path = os.path.join(HERE, "reconstructed.json")
    REC = json.load(open(rec_path, encoding="utf8")) if os.path.exists(rec_path) else {}
    for d in idx["designs"]:
        f = os.path.join(DIR, d["key"] + ".json")
        j = json.load(open(f, encoding="utf8"))
        before = json.dumps(j, ensure_ascii=False, sort_keys=True)
        sw_design = "kiswahili" in j["subject"].lower()
        themed = any(THEME_RX.match(PUA.sub("", s["name"]).strip()) for s in j["strands"])
        fam = theme_family(d["key"], j["subject"]) if themed else None
        done = j.get("repaired") == "u44"   # text clean-up runs once; a second run only re-applies the idempotent steps
        for s in j["strands"]:
            s["name"] = fix_name(s["name"], d["key"], s["no"], strand=True)
            if THEME_RX.match(s["name"]):
                s["name"] = re.sub(r"^Mada\s*(\d+)(?:\.0)?$", r"Mada \1", re.sub(r"^Theme\s*(\d+)(?:\.0)?$", r"Theme \1", s["name"]))
            for sub in s["subs"]:
                sub["name"] = fix_name(sub["name"])
                rk = f'{d["key"]}|{sub["no"]}'
                if not done:
                    for fld in ("slo", "exp", "competencies", "values", "pcis", "links"):
                        items = [clean_piece(x, fld) for x in split_list(sub.get(fld) or [], fld)]
                        if fld not in ("slo", "exp"):
                            more = []
                            for x in items:
                                more += [y.strip() for y in re.split(r"(?<=[.])\s+(?=[A-Z][\w’'\- ()]{2,45}:\s)", x) if y.strip()] if len(x) > 300 else [x]
                            items = [x for x in more if not re.search(r"should be able to|learner should|Map out the targeted", x, re.I)]
                        if fld in ("slo", "exp"):
                            items = merge_fragments(items, fld)
                        else:
                            items = [x for x in items if len(x.split()) >= 3 or not items]
                            # pieces of a statement split by the PDF: join a lowercase start to the item before
                            joined = []
                            for x in items:
                                if joined and re.match(r"^[a-z]", x) and not joined[-1].endswith((".", "?", "!")):
                                    joined[-1] = joined[-1] + " " + x
                                else:
                                    joined.append(x)
                            items = [x for x in joined if not re.search(r"\d+ lessons?|Strand Sub|Specific Learning Outcomes", x, re.I)]
                        seen, uniq = set(), []
                        for x in items:
                            k2 = x.lower()
                            if k2 not in seen:
                                seen.add(k2)
                                uniq.append(x)
                        sub[fld] = uniq
                    if not sub.get("kiqDerived"):
                        sub["kiq"] = fix_kiq(sub.get("kiq") or [])
                    if not sub["kiq"]:
                        sub["kiq"] = derived_kiq(sub["name"], sw_design)
                        sub["kiqDerived"] = True
                        STATS["kiq_derived"] += 1
                if rk in REC:
                    r = REC[rk]
                    for k in ("name", "no", "slo", "exp", "kiq", "competencies", "values", "pcis", "links", "lessons", "strand"):
                        if k in r:
                            sub[k] = r[k]
                    sub["reconstructed"] = True
                    if "kiq" in r:
                        sub.pop("kiqDerived", None)
                    STATS["reconstructed"] += 1
                if not sub.get("reconstructed"):
                    polish_u44b(sub, j["subject"])
                fill_defaults(sub, sw_design, j["subject"])
                if fam:
                    st = skill_strand(fam, sub, d["key"])
                    if st:
                        sub["strand"] = st
                        STATS["skill_strand"] += 1
        j["repaired"] = "u44"
        special_fixes(d["key"], j)
        for st_ in j["strands"]:
            st_["subs"] = unbreak_words(st_["subs"])
            for sb_ in st_["subs"]:
                fix_kiq_u44c(sb_)
        renumber(j)
        after = json.dumps(j, ensure_ascii=False, sort_keys=True)
        if after != before:
            STATS["files_changed"] += 1
            if not DRY:
                with open(f, "w", encoding="utf8") as fh:
                    json.dump(j, fh, ensure_ascii=False, separators=(",", ":"))
    # keep index.json counts in step with the files (a stray strand was folded in)
    changed_idx = False
    for d in idx["designs"]:
        j = json.load(open(os.path.join(DIR, d["key"] + ".json"), encoding="utf8"))
        ns, nb = len(j["strands"]), sum(len(st["subs"]) for st in j["strands"])
        if d.get("strands") != ns or d.get("subStrands") != nb:
            d["strands"], d["subStrands"] = ns, nb
            changed_idx = True
    if changed_idx and not DRY:
        with open(idx_path, "w", encoding="utf8") as fh:
            json.dump(idx, fh, ensure_ascii=False, indent=1)
        STATS["index_updated"] += 1
    print(json.dumps(STATS, indent=1))


if __name__ == "__main__":
    main()
