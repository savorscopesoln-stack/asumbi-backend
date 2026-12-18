#!/usr/bin/env python3
"""Stage 4 (u134): build the 14 PP1/PP2 designs in the app's curriculum schema from drafts/*.json.
 - repairs OCR letter slips with a dictionary check (thev -> they, cach -> each, ereetings -> greetings),
   never touching known words, British spellings or the religious/Kiswahili/Arabic terms in KEEP;
 - groups sub-strands into strands as printed (Language: 1.1 Listening and Speaking (theme ...));
 - adds the suggested learning resources and assessment methods from each design's appendix table;
 - applies the source decisions checked against the scans (OVERRIDES / ADDED) and records provenance.
Output: final/<key>.json and final/index-entries.json, plus final/unknown-words.txt for review."""
import json, re, collections
from pathlib import Path
from spellchecker import SpellChecker
from parse_designs import DESIGNS, CELLS, items, fix, cell_text, col_map, role_of

BASE = Path(__file__).parent
SUM = json.loads((BASE / 'scope-summary-reviewed.json').read_text())['designs']
SP = SpellChecker()

KEEP = set('''colour colours coloured colouring neighbourhood neighbourhoods neighbour neighbours neighbouring behaviour
behaviours favourite organise organised organising recognise recognising recognised categorise apologise apologising
dramatise dramatising dramatised emphasised familiarisation familiarising programme programmes practise practising
practised centre centres metre litre labour honour humour harmonious realia mould moulding moulded modelling modelled
travelling jewellery cheque grey storytelling roleplay roleplaying handwashing deskmates sufuria jembe matatu tuk
ksh mashujaa madaraka jamhuri ugali mandazi chapati sukuma kiondo kikoi lesso leso panga jiko
paramatma paramatma's shri sri ji jai om namo namah shivaay narayan narayana ramayan kalpasutra tipitaka
dhammapada guru granth sahib waheguru satnaam satnam bhajan bhajans shabad shabads stavan stavans dhun dhuns dholak
tabla manjira harmonium sewa seva asanas asana pranayama sukhasan padmasan padamasan tadasan vajrasan namaste namaskaar
aabhaar dhanyavaad shukriya shukrana asaante meharbaani bahut trimurti brahma vishnu mahesh shiva krishna ram rama
mahavir buddha nanak diwali holi navratri janmashtami paryushan vaisakhi gurpurab rakhi raksha bandhan sadachaar yoga
panchmahabhoot prithvi jal agni vayu akash aakash jinanam jinanaam namokar arihantanam hari ambe maa swami jika akaal
bhai aagya buddham saranam sharanam gacchami sharnam mamah hare
quran qur'an allah s.w.t s.a.w eid shaa insha alhamdulillah bismillah shukran jazakallah khayr anashid qasida nashid
shahadah swalah salah zakah swaum hajj iman islam islamic masjid madrasa dua duas audhu billahi minal shaytani shaytan
rajim isti'adha istiadha istinja wudhu takbir talbiya talbiyah ibadah akhlaq siirah sirah seerah kaaba makkah madina
madinah ramadhan ramadan arafah fitr adha harakaat fat-ha fatha kasra dhumma sukun tanween qaidah nourania alif
wassalaam assalaam alaykum warahmatullahi wabarakatuh amanillah salaam ma'a subhanahu ta'ala ahad wadud rahman rahim
swalallahu alayhi wasallam abdullahi mutalib amina aminah halima khadija abu talib amin al-amin ibn ilaha illallah
muhammad rasulullah ash'hadu laa anna kabir akbar allahu walillahil hamd mash ma
mungu mkuu ajabu kwamba hawezi kuonekana duniani mtoto watoto baba mama nyumbani shule
cre ire hre pp1 pp2 ict icts kicd sgr kenyan kenya bodaboda boda tv dvd cd ok aeiou
'''.split())
KEEP |= {w + 's' for w in list(KEEP)}

# Only the letter slips this scan + OCR actually makes (seen in the u134 review).
SUBS = [('v', 'y'), ('c', 'e'), ('e', 'g'), ('c', 'g'), ('e', 'c'), ('i', 'j'), ('j', 'i'), ('I', 'l'), ('l', 'I'),
        ('n', 'ri'), ('m', 'ri'), ('nn', 'm'), ('rn', 'm'), ('n', 'p'), ('cc', 'ee'), ('q', 'g'), ('g', 'q'),
        ('ln', 'in'), ('vv', 'w'), ('L', 'U'), ('a', 'q')]
# Repairs decided by hand from the scans (context checked), applied before the dictionary step.
EXPLICIT = {
    'Keading': 'Reading', 'lables': 'Tables', 'usc': 'use',
    'ina': 'in a', 'ona': 'on a', 'asa': 'as a',
    'leaming': 'learning', 'Leaming': 'Learning', 'Allahumma': 'Allahumma', 'accountabilityenhanced': 'accountability enhanced',
    'amone': 'among', 'howing': 'bowing', 'hasket': 'basket', 'audibilitv': 'audibility', 'collaborativelv': 'collaboratively',
    'appropniate': 'appropriate', 'appropniately': 'appropriately', 'svilables': 'syllables', 'svilable': 'syllable',
    'smail': 'small', 'memorisc': 'memorise', 'ncighbours': 'neighbours', 'carn': 'learn', 'erent': 'different',
    'concer': 'concern', 'thats': "that's", 'wom': 'worn', 'wor': 'worn', 'chards': 'charts', 'LInitv': 'Unity',
    'oving': 'loving', 'Howare': 'How are', 'Howis': 'How is', 'Whois': 'Who is', 'watcha': 'watch a', 'trom': 'from',
    'tur': 'turn', 'modellin': 'modelling', 'svlilables': 'syllables', 'ofa': 'of a', 'froma': 'from a', 'im': 'in',
    'bv': 'by', 'mght': 'right', 'nght': 'right', 'disnlavine': 'displaying', 'disnlav': 'display', 'prolectine': 'projecting',
    'whnite': 'write', 'wrile': 'write', 'turmms': 'turns', 'appropnately': 'appropriately', 'appropnatelv': 'appropriately',
    'matenals': 'materials', 'acauired': 'acquired', 'neigbourhood': 'neighbourhood', 'neigbbourhood': 'neighbourhood',
    'Dzigital': 'Digital', 'Divcital': 'Digital', 'Scmptures': 'Scriptures', 'annuual': 'annual', 'nicture': 'picture',
    'worshin': 'worship', 'voza': 'yoga', 'skils': 'skills', 'ffective': 'effective', 'nerform': 'perform',
    'Keading': 'Reading', 'rhnvmes': 'rhymes', 'travellin': 'travelling', 'plavinge': 'playing', 'ecniovment': 'enjoyment',
    'etalk': 'talk', 'dramatisce': 'dramatise', 'technoloegy': 'technology', 'hbhajan': 'bhajan', 'cooncration': 'cooperation',
    'Kalpasutr': 'Kalpasutra', 'Dhammap': 'Dhammapada', 'Dhammapa': 'Dhammapada', 'Dhanvaad': 'Dhanyavaad',
    'Aarakaat': 'Harakaat', 'ibadaah': 'ibadah', 'qgasida': 'qasida', 'gasida': 'qasida', 'istinia': 'istinja',
    'somconce': 'someone', 'Kenvan': 'Kenyan', 'Kenva': 'Kenya', 'crouns': 'groups', 'pilav': 'play', 'tvne': 'type',
    'tyres': 'tyres', 'mache': 'mache', 'Leaners': 'Learners', 'lIcarning': 'learning', 'Halimatu': 'Halimatu',
    'Alhamdulillahi': 'Alhamdulillahi', 'ladhi': 'ladhi', 'bint': 'bint', 'isti': 'isti', 'nameall': 'name all',
    'ctc': 'etc', 'Anccdotal': 'Anecdotal', 'Akhlag': 'Akhlaq', 'Beliefin': 'Belief in', 'SriGuru': 'Sri Guru',
    'Enlichtened': 'Enlightened', 'Beines': 'Beings', 'Wearine': 'Wearing', 'Relicious': 'Religious', 'pmnting': 'printing',
    'eradually': 'gradually', 'versa': 'versa', 'isa': 'is a', 'iat': 'at', 'tra': 'tra', 'ary': 'ary', 'caand': 'ca and', 'peand': 'pe and', 'poandt': 'po and t', 'murror': 'mirror', 'Moncey': 'Money',
    'utensi': 'utensils', 'obiects': 'objects', 'obiccts': 'objects', 'expenences': 'experiences', 'Inteeritv': 'Integrity',
    'Ietter': 'letter', 'Ictters': 'letters', 'lcarn': 'learn', 'Sawm': 'Sawm', 'Fateh': 'Fateh', 'Gita': 'Gita',
    'Tassa': 'Tassa', 'Dev': 'Dev', 'Banteji': 'Banteji', 'Panch': 'Panch', 'DRR': 'DRR', 'tus': 'tus', 'Sith': 'Sith',
    'hadu': 'hadu', 'illallahu': 'illallahu', 'lahumma': 'lahumma', 'bika': 'bika', 'innii': 'innii', 'Faizin': 'Faizin',
    'wasagana': 'wasagana', 'Yogasanas': 'Yogasanas', 'wellbeing': 'wellbeing', 'Socio': 'Socio', 'socio': 'socio',
    'pre': 'pre', 'Pre': 'Pre', 'etc': 'etc', 'handprint': 'handprint', 'handprints': 'handprints', 'Wallcharts': 'Wall charts',
    'Akal': 'Akal', 'Khalsa': 'Khalsa', 'Kirtan': 'Kirtan', 'Bhagwad': 'Bhagwad', 'Jinendra': 'Jinendra', 'Hadith': 'Hadith',
    'Zakat': 'Zakat', 'Qaida': 'Qaida', 'surahs': 'surahs', 'dhikr': 'dhikr', 'kayambas': 'kayambas', 'jerricans': 'jerricans',
    'aeroplane': 'aeroplane', 'aeroplanes': 'aeroplanes', 'inclusivity': 'inclusivity', 'Percussions': 'Percussions',
    'percussions': 'percussions', 'furnitures': 'furniture', 'Muslimin': 'Muslimin', 'Wahhab': 'Wahhab', 'abad': 'abad',
    'Nouraniyah': 'Nouraniyah', 'Nouranivah': 'Nouraniyah', 'mahabhoot': 'mahabhoot', 'Etiquettes': 'Etiquettes',
    'khubuthi': 'khubuthi', 'khabaith': 'khabaith', 'Ghufranaka': 'Ghufranaka', 'Yarhamukallah': 'Yarhamukallah',
    'Muhamaddan': 'Muhamaddan', 'Saadiya': 'Saadiya', 'ilallah': 'ilallah', 'lilahil': 'lilahil', 'hamdulillah': 'hamdulillah',
    'Alhamdullillahi': 'Alhamdulillahi', 'Gitaa': 'Gita', 'Wa': 'Wa', 'wa': 'wa', 'valuee': 'values', 'skils.': 'skills.'}

def known(w):
    w = w.lower()
    if w in KEEP or w in SP:
        return True
    # British spellings the (American) word list lacks
    for a, b in (('our', 'or'), ('ise', 'ize'), ('isation', 'ization'), ('ising', 'izing'), ('ised', 'ized'),
                 ('tre', 'ter'), ('ogue', 'og'), ('ll', 'l'), ('yse', 'yze'), ('ence', 'ense')):
        if a in w and w.replace(a, b) in SP:
            return True
    return False


def freq(w):
    return SP.word_usage_frequency(w.lower()) or 0


def candidates(w):
    out = set()
    lw = w
    for a, b in SUBS:
        i = lw.find(a)
        while i >= 0:
            c = lw[:i] + b + lw[i + len(a):]
            out.add(c.lower())
            for a2, b2 in SUBS:
                j = c.find(a2)
                while j >= 0:
                    out.add((c[:j] + b2 + c[j + len(a2):]).lower())
                    j = c.find(a2, j + 1)
            i = lw.find(a, i + 1)
    return out


def splits(w):
    """Run-together words: 'howdowe' -> 'how do we', 'froma' -> 'from a' (every part must be a common word)."""
    lw = w.lower()
    best = None
    for i in range(1, len(lw)):
        a, b = lw[:i], lw[i:]
        ok = lambda x: (len(x) >= 2 or x in ('a', 'i')) and known(x) and (freq(x) > 1e-6 or x in KEEP)
        if ok(a) and ok(b):
            sc = min(freq(a), freq(b))
            if not best or sc > best[0]:
                best = (sc, a + ' ' + b)
        if ok(a) and len(b) > 3:
            for j in range(1, len(b)):
                c, d = b[:j], b[j:]
                if ok(c) and ok(d):
                    sc = min(freq(a), freq(c), freq(d)) / 10
                    if not best or sc > best[0]:
                        best = (sc, f'{a} {c} {d}')
    return best[1] if best else None


CACHE, UNKNOWN, FIXED = {}, collections.Counter(), collections.Counter()


def repair_word(w):
    if w in CACHE:
        return CACHE[w]
    core = w
    r = core
    if core in EXPLICIT:
        r = EXPLICIT[core]
        if r != core:
            FIXED[(core, r)] += 1
        CACHE[w] = r
        return r
    if not known(core) and len(core) > 3 and not re.search(r'\d', core):
        cands = [c for c in candidates(core) if c != core.lower() and known(c) and freq(c) > 1e-7]
        best = max(cands, key=freq) if cands else None
        sp = splits(core)
        if sp and (not best or min(freq(x) for x in sp.split()) > freq(best)):
            r = sp
        elif best:
            r = best
        if r != core:
            if core[0].isupper():
                r = r[0].upper() + r[1:]
            if core.isupper() and len(core) > 1:
                r = r.upper()
            FIXED[(core, r)] += 1
        else:
            UNKNOWN[core] += 1
    CACHE[w] = r
    return r


JUNK = re.compile(r'(?:(?<=\s)|^)(?:e@|@|=|¢|©|®|«|»|°|\||~|e(?=\s+[a-zA-Z(])|ee|eo|oe|o(?=\s+[A-Z])|\*)(?=\s|$)')


def clean(t):
    if not t:
        return t
    t = t.replace('ﬁ', 'fi').replace('ﬂ', 'fl').replace('’', "'").replace('‘', "'")
    t = t.strip()
    for _ in range(3):
        t = re.sub(r'^(?:e?[¢©®@=]+|f\}®|=©|¢c?\)|e¢)\s*', '', t)
        t = re.sub(r'^[^A-Za-z0-9(]+', '', t)
    t = re.sub(r'\s(?:e¢|e@|e©|¢|©|®)\s', '; ', t)
    t = JUNK.sub(' ', t)
    for a_, b_ in (('Kalpasutr a', 'Kalpasutra'), ('Dhammap ada', 'Dhammapada'), ('Dhammapa da', 'Dhammapada'),
                   ('Neighbourhoo d', 'Neighbourhood'), ('environme nt', 'environment'), ('Al/lahumma', 'Allahumma'), ('ary {a public', '(a public'), ('|carn', 'learn'),
                   ('py iat =e songs on erent means of transport', 'appreciate singing songs on different means of transport'),
                   ('S.W.T_)', 'S.W.T.)'), ('S.W.T7_)', 'S.W.T.)'), ('chants~', 'chants -'), ('Ksh_1', 'Ksh. 1'),
                   ('|-shilling', '1-shilling'), ('(f-})', '(f-j)'), ('(f, g, h, 1, j)', '(f, g, h, i, j)'),
                   ('f.¢.h.i.j', 'f, g, h, i, j'), ('How 1s_ the', 'How is the'), ('Za-zu', 'za-zu'), ('Why ts it', 'Why is it'), ('Ksh.!', 'Ksh.1'), ('lab les', 'Tables'), ('‘lables', 'Tables'), ('va-Vu, Za-Zzu', 'va-vu, za-zu'), ('Za-Zzu', 'za-zu'),
                   ('tra rt sector Sith', 'transport sector with'), ('(k- r)', '(k-r)'), (' ga ge gt go ', ' ga ge gi go ')):
        t = t.replace(a_, b_)
    t = re.sub(r'\bLearmer|\blearmer', lambda m: 'Learner' if m.group(0)[0] == 'L' else 'learner', t)
    t = re.sub(r"[A-Za-z][A-Za-z']*", lambda m: repair_word(m.group(0)) if "'" not in m.group(0) else m.group(0), t)
    t = re.sub(r'\s+([,.;:?!)])', r'\1', t)
    t = re.sub(r'\(\s+', '(', t)
    t = re.sub(r'\s{2,}', ' ', t).strip()
    return t


SKILLS = ['Listening and Speaking', 'Reading', 'Writing']


def summary_of(level, area):
    return next(x for x in SUM if x['level'] == level and x['area'] == area)['topics']


def norm(s):
    return re.sub(r'[^a-z0-9]+', ' ', (s or '').lower()).strip()


MARKISH = re.compile(r'^\s*(?:[•●¢«°©®@*]|e@|e¢|e\s)')


def appendix(level, first, last):
    """Rows of the design's resources/assessment appendix: [{nos, sub, strand, res, ass}]. Rows are keyed by
    sub-strand numbers, sub-strand names, strand names, or apply to the whole design (no key column)."""
    rows_out, roles = [], None
    for p in range(first, last + 1):
        f = CELLS / level / f'{p:04}.json'
        if not f.exists():
            continue
        for row in json.loads(f.read_text())['rows']:
            cells = row['cells']
            t = ' '.join(cell_text(c) for c in cells).lower()
            if len(cells) >= 2 and len(t) < 160 and re.search(r'^strands?\b', t) and 'resource' not in t and 'assessment' not in t:
                roles = None          # another appendix table (e.g. non-formal activities) starts
                continue
            if roles and re.search(r'activity area|lessons per week|number of lessons|time ?table', t):
                roles = None          # the timetable that follows some appendices
                continue
            if len(cells) == 1 and roles and rows_out and re.match(r'^\W*assessment tools?\b', t):
                ls = [l for l in cells[0]['lines'] if not re.match(r'^\W*assessment tools?\W*$', l['text'], re.I)]
                if ls and re.match(r'^\W*assessment tools?\b', ls[0]['text'], re.I):
                    ls[0] = dict(ls[0], text=re.sub(r'^\W*assessment tools?\s*', '', ls[0]['text'], flags=re.I))
                tools = [clean(x).rstrip(',.;') for x in items(ls, 'ass')]
                rows_out[-1]['ass'] += [x for x in tools if re.search(r'[A-Za-z]{3}', x)]
                continue
            if len(cells) == 1 and roles and cell_text(cells[0]).count('|') >= 2:
                bits = [b.strip() for b in cell_text(cells[0]).split('|') if b.strip()]
                if len(bits) == 2 and re.match(r'^\d{1,2}\.\d', bits[0]) and [r[2] for r in roles][-1] == 'res':
                    rows_out.append({'nos': re.findall(r'^(\d{1,2}\.\d{1,2})', bits[0]), 'subs': [], 'strand': '', 'strand_no': None,
                                     'res': [clean(bits[1]).rstrip(',.;')], 'ass': []})
                continue
            if len(cells) >= 2 and 'resource' in t and len(t) < 260 and not re.search(r'\b(ability|learner)\b', t) \
                    and all(len(cell_text(c)) < 48 for c in cells) and re.search(r'suggested|resources\s*$|^strand', t):
                roles = []
                for c in cells:
                    ct = cell_text(c).lower()
                    r = 'sub' if 'sub' in ct and 'strand' in ct else 'strand' if 'strand' in ct or 'theme' in ct else \
                        'res' if 'resource' in ct else 'tools' if 'tool' in ct else 'ass' if 'assessment' in ct else 'other'
                    roles.append((c['x0'], c['x1'], r))
                continue
            if roles is None:
                continue
            if ('outcome' in t and 'experience' in t) or 'expectation' in t:
                roles = None
                continue
            if len(cells) < 2:
                continue
            by = {}
            for c in cells:
                by.setdefault(role_of(c, roles), []).append(c)
            sub_t = fix(' '.join(cell_text(c) for c in by.get('sub', [])))
            st_t = fix(' '.join(cell_text(c) for c in by.get('strand', [])))
            def listed(cs, kind):
                out = []
                for c in cs:
                    ls = c['lines']
                    if not ls:
                        continue
                    marks = any(MARKISH.match(l['text']) for l in ls)
                    caps = sum(1 for l in ls if l['text'][:1].isupper()) / len(ls)
                    if not marks and caps >= 0.8 and all(len(l['text']) < 28 for l in ls) and not any(l['text'].rstrip().endswith(',') for l in ls):
                        out += [clean(l['text']).rstrip(',.;') for l in ls]       # one item per line
                    elif not marks:
                        out.append(clean(' '.join(l['text'] for l in ls)).rstrip(',.;'))  # running text
                    else:
                        out += [clean(x).rstrip(',.;') for x in items(ls, kind)]
                return out
            res = [re.sub(r'(?<=[a-z])\. (?=[a-z])', ', ', x) for x in listed(by.get('res', []), 'res')]   # OCR '.' for ','
            ass = listed(by.get('ass', []) + by.get('tools', []), 'ass')
            res = [x for x in res if re.search(r'[A-Za-z]{3}', x)]
            ass = [x for x in ass if re.search(r'[A-Za-z]{3}', x)]
            nos = re.findall(r'\b(\d{1,2}(?:\.\d{1,2}){1,2})\b', re.sub(r'^[§S](?=\.)', '5', sub_t))
            names = [clean(n).strip(' .,') for n in re.split(r'\s*\d{1,2}(?:\.\d{1,2}){1,2}\s*', sub_t) if len(n.strip()) > 2]
            key_text = bool(sub_t.strip() or re.search(r'[A-Za-z]{3}', st_t))
            if not key_text and rows_out and ('sub' in [r[2] for r in roles] or 'strand' in [r[2] for r in roles]):
                rows_out[-1]['res'] += res; rows_out[-1]['ass'] += ass   # continues on the next page
                continue
            rows_out.append({'nos': nos, 'subs': names if not nos else [], 'strand': clean(re.sub(r'^\W*\d{1,2}\s*\.\s*0\s*', '', st_t)),
                             'strand_no': (re.match(r'^\s*(\d{1,2})\s*\.\s*0', st_t) or [None, None])[1], 'res': res, 'ass': ass})
    last = ''
    for r in rows_out:           # a blank strand cell belongs to the strand above
        if r['strand'] and re.search(r'[A-Za-z]{3}', r['strand']):
            last = r['strand']
        elif r['subs'] or r['nos']:
            r['strand'] = last
    return rows_out


STOP = set('the a an of and in on for to with my our their own as by at is are s w t a w'.split())


def words(s):
    return {w for w in norm(s).split() if w not in STOP and len(w) > 1}


def appendix_for(rows, sub_no, sub_name, strand_name, theme):
    """Resources and assessment for one sub-strand (most specific appendix row first)."""
    import difflib
    n = norm(sub_name)
    for r in rows:
        if sub_no in r['nos']:
            return r
    best = None
    for r in rows:
        for nm in r['subs']:
            sc = difflib.SequenceMatcher(None, norm(nm), n).ratio()
            if norm(nm) and (norm(nm) in n or n in norm(nm)):
                sc = max(sc, 0.9)
            A, B = words(nm), words(sub_name)
            if A and B:
                sc = max(sc, len(A & B) / min(len(A), len(B)) * 0.85)
            if sc >= 0.72 and (not best or sc > best[0]):
                best = (sc, r)
    if best:
        return best[1]
    top = sub_no.split('.')[0] if sub_no else None
    for r in rows:
        if r['strand'] and (r['subs'] or r['nos']) and norm(theme or '') and (norm(r['strand']) in norm(theme) or norm(theme) in norm(r['strand'])):
            return r
    for r in rows:
        if not r['nos'] and not r['subs'] and r['strand'] and (norm(r['strand']) in (norm(strand_name), norm(theme or '')) or
                                                              norm(r['strand']) in norm(strand_name)):
            return r
    for r in rows:
        if not r['nos'] and not r['subs'] and r['strand_no'] and r['strand_no'] == top:
            return r
    alls = [r for r in rows if not r['nos'] and not r['subs'] and not r['strand']]
    if alls:
        return {'res': [x for r in alls for x in r['res']], 'ass': [x for r in alls for x in r['ass']]}
    return None


# Decisions checked against the scans (u134). The detailed tables are followed where they differ from the summary.
ADDED = {  # sub-strands listed in a summary table with no detailed table in the printed design
    ('PP2', 'creative'): [dict(after='3.1', no='3.2', name='Musical Rhymes', lessons=15,
        note='Listed in the summary of strands (15 lessons) but the printed design has no detailed table for it; add your own outcomes and experiences.')],
}
TITLE = {  # cleaner titles where the OCR title joins a heading and its topic
    ('PP1', 'environmental', '5.3'): 'Cleanliness and Toileting',
}
PREFIXES = ['Belief in Allah (S.W.T.)', 'Belief in Allah', 'Pillars of Islam', 'Islamic Etiquette', 'Islamic etiquette',
            'Islamic phrases', 'Islamic Phrases', 'Bible Story', 'Prophet Muhammad (S.A.W.)', 'General Etiquettes']


def title_for(level, area, x, srow):
    if (level, area, x['no']) in TITLE:
        return TITLE[(level, area, x['no'])]
    name = clean(x['name']).strip(' .,:;')
    if srow:
        import difflib
        r = difflib.SequenceMatcher(None, norm(srow['title']), norm(name)).ratio()
        if r >= 0.8:
            return srow['title'].replace('’', "'")
    for p in PREFIXES:
        if name.lower().startswith(p.lower() + ' ') and not name[len(p):].lstrip().startswith(('(', ':')):
            return p + ': ' + name[len(p):].strip(' :')
    return name


# printed detail numbers that contradict the design's own structure (checked on the scans): -> (number, strand cell)
RENUMBER = {('PP2', 'language', '1.2.1'): ('1.1.2', '1.1 Listening and Speaking'),
            ('PP2', 'language', '1.2.2'): ('1.2.1', '1.2 Reading')}


def build(level, area, suffix, subject, lpw, first, last):
    drafts = json.loads((BASE / 'drafts' / f'{level.lower()}-{suffix}.json').read_text())
    summ = summary_of(level, area)
    by_no = {t['printed_sub_strand_number']: t for t in summ}
    by_title = {norm(t['title']): t for t in summ}
    group = {}
    for t in summ:
        g = t['printed_sub_strand_number'].split('.')[0]
        group.setdefault(g, t.get('printed_group'))
    app = appendix(level, first, last)
    strands, notes = [], []
    for x in drafts:
        fixno = RENUMBER.get((level, area, x['no']))
        if fixno:
            x = dict(x, no=fixno[0], strand=fixno[1], _printed=x['no'])
        def titled(name, no=x['no']):
            same = [t for t in summ if norm(t['title']) == norm(name)]
            top = (no or '').split('.')[0]
            return next((t for t in same if t['printed_sub_strand_number'].split('.')[0] == top), same[0] if same else None)
        srow = by_no.get(x['no']) or titled(x['name'])
        if srow and norm(srow['title'])[:10] != norm(x['name'])[:10] and titled(x['name']):
            srow = titled(x['name'])
        parts = x['no'].split('.') if x['no'] else []
        theme = group.get(parts[0]) if parts else None
        if area == 'language' and len(parts) == 3:
            st_txt = clean(x.get('strand') or '')
            skill = next((s for s in SKILLS if s.lower() in st_txt.lower()), None) or (srow or {}).get('skill_strand') or ''
            m = re.match(r'^(\d{1,2}\.\d{1,2})\b', st_txt)
            sno = '.'.join(parts[:2])     # the sub strand number is reconciled with the summary; strand cells misread 3 as 5
            sname = f'{skill} ({theme})' if theme else skill
        else:
            sno = f'{parts[0]}.0' if parts else ''
            st_txt = clean(re.sub(r'^\W*\d{1,2}\s*\.\s*\d?\s*', '', x.get('strand') or ''))
            sname = theme or st_txt
        if not strands or strands[-1]['no'] != sno:
            strands.append({'no': sno, 'name': (sname or '').replace('’', "'"), 'subs': []})
        sub = {'no': x['no'], 'name': title_for(level, area, x, srow), 'lessons': x['lessons']}
        for f in ('slo', 'exp', 'kiq', 'competencies', 'values', 'pcis', 'links'):
            vals = []
            raw = []
            for v in x.get(f, []):
                raw += [p for p in re.split(r'\s(?:e¢|e@|e©|¢|•|®)\s+(?=[A-Za-z])', v) if p.strip()]
            for v in raw:
                v = clean(v).strip(' ;')
                if not re.search(r'[A-Za-z]{3}', v):
                    continue
                if f in ('slo', 'exp') and v.endswith(('.', ',', ';')) and not v.endswith('etc.'):
                    v = v.rstrip('.,;')
                if vals and re.match(r'^[a-z]{1,3} and [a-z]{1,2} for [a-z]{2,5}$', v):
                    vals[-1] = vals[-1].rstrip() + (' ' if vals[-1].endswith(':') else ', ') + v   # worked examples
                    continue
                if len(v) > 2:
                    vals.append(v)
            vals = [v for v in vals if not re.match(r'^(?:by the end of the|the learner should|should be able to|learner is guided to)', v, re.I)]
            if f == 'kiq':
                joined = []
                for v in vals:            # a question wrapped over two lines in a narrow cell
                    if joined and not joined[-1].rstrip().endswith('?') and (v[:1].islower() or not re.match(r'^(?:How|What|Why|Which|Who|When|Where|In what|Is|Are|Do|Does|Can|Should)\b', v)):
                        joined[-1] = joined[-1].rstrip() + ' ' + v
                    else:
                        joined.append(v)
                vals = [v.rstrip(' .') + '?' if not v.rstrip().endswith('?') and re.match(r'^(?:How|What|Why|Which|Who|When|Where|In what|Is|Are|Do|Does|Can|Should)\b', v) else v for v in joined]
            sub[f] = vals
        det = clean(x.get('detail') or '').strip(' ,.;')
        if det:
            sub['examples'] = det
        skill = next((k for k in SKILLS if k.lower() in (sname or '').lower()), sname)
        hit = appendix_for(app, x['no'], sub['name'], skill, theme)
        if hit:
            if hit['res']: sub['resources'] = '; '.join(dict.fromkeys(hit['res']))[:600]
            if hit['ass']: sub['assessment'] = '; '.join(dict.fromkeys(hit['ass']))[:400]
        src = {'pages': x['pages'], 'pageBase': 'pdf'}
        if x.get('_printed'):
            src['printedNo'] = x['_printed']
            src['renumberNote'] = 'Printed number conflicts with its strand; the summary table number is used.'
        if x['pages']:
            sub['page'] = x['pages'][0] - 10          # printed page number (file page - 10 in both PDFs; checked on 6 footers)
        if srow:
            if srow['printed_sub_strand_number'] != x['no']:
                src['summaryNo'] = srow['printed_sub_strand_number']
            if srow['suggested_lessons'] != x['lessons']:
                src['summaryLessons'] = srow['suggested_lessons']
        else:
            src['note'] = 'Not listed in the printed summary of strands; taken from the detailed table.'
        if x.get('shared'):
            src['sharedFromStrand'] = x['shared']
        prev = strands[-1]['subs'][-1] if strands[-1]['subs'] else None
        if prev is not None:
            for k in ('resources', 'assessment'):
                if not sub.get(k) and prev.get(k):
                    sub[k] = prev[k]
        sub['source'] = src
        strands[-1]['subs'].append(sub)
    for a in ADDED.get((level, area), []):
        for st in strands:
            idx = next((i for i, s in enumerate(st['subs']) if s['no'] == a['after']), None)
            if idx is not None:
                st['subs'].insert(idx + 1, {'no': a['no'], 'name': a['name'], 'lessons': a['lessons'], 'slo': [], 'exp': [],
                                            'kiq': [], 'competencies': [], 'values': [], 'pcis': [], 'links': [],
                                            'source': {'note': a['note'], 'summaryOnly': True}})
                break
    grade = -1 if level == 'PP1' else 0
    key = f'{level.lower()}-{suffix}'
    design = {'key': key, 'system': 'cbe', 'grade': grade, 'level': level, 'band': 'pre-primary', 'subject': subject,
              'lessonsPerWeek': lpw, 'lessonMinutes': 30,
              'edition': 'Pre-Primary curriculum design (revised 2024)', 'source': 'KICD curriculum design',
              'built': 'u106-pp',
              'sourceNote': ('Read from the KICD Pre-Primary ' + ('1' if level == 'PP1' else '2') +
                             ' curriculum design (revised 2024) supplied by the school. Where the summary of strands and '
                             'the detailed tables differ, the detailed tables are followed; the summary value is kept in each '
                             "sub-strand's source."),
              'strands': strands}
    n = sum(len(s['subs']) for s in strands)
    les = sum(sub['lessons'] or 0 for s in strands for sub in s['subs'])
    entry = {k: design[k] for k in ('key', 'system', 'grade', 'level', 'band', 'subject', 'lessonsPerWeek', 'lessonMinutes', 'edition', 'source')}
    entry.update(strands=len(strands), subStrands=n, lessons=les)
    return design, entry


if __name__ == '__main__':
    out = BASE / 'final'
    out.mkdir(exist_ok=True)
    entries = []
    for d in DESIGNS:
        design, entry = build(*d)
        (out / f"{design['key']}.json").write_text(json.dumps(design, indent=1, ensure_ascii=False) + '\n')
        entries.append(entry)
        print(entry['key'], entry['strands'], 'strands', entry['subStrands'], 'subs', entry['lessons'], 'lessons')
    (out / 'index-entries.json').write_text(json.dumps(entries, indent=1, ensure_ascii=False) + '\n')
    with open(out / 'unknown-words.txt', 'w') as fh:
        fh.write('# words left as read (not in the dictionary, no safe repair)\n')
        for w, c in UNKNOWN.most_common():
            fh.write(f'{c}\t{w}\n')
    with open(out / 'repairs.txt', 'w') as fh:
        for (a, b), c in FIXED.most_common():
            fh.write(f'{c}\t{a}\t->\t{b}\n')
    print('repairs', sum(FIXED.values()), 'distinct', len(FIXED), '| unknown distinct', len(UNKNOWN))
