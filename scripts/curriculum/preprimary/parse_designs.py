#!/usr/bin/env python3
"""Stage 2 (u134): turn the per-cell OCR (cells/PPx/NNNN.json) into curriculum designs in the app schema.
Walks each design's page range, follows the 5-column learning tables (header row sets the columns,
sub-strand cells starting with a number open a new sub-strand, rows without one continue it across
pages) and attaches the full-width rows (core competencies, values, PCIs, links) to the open sub-strand.
Rubric tables ("Exceeds expectation" ...) and other pages close the table.
Output: drafts/<key>.json (+ the source pages of every sub-strand) for review against the scans."""
import json, re
from pathlib import Path

BASE = Path(__file__).parent
CELLS = BASE / 'cells'

# (level, area, key suffix, subject, lessonsPerWeek, first detail page, last page of the area)
DESIGNS = [
    ('PP1', 'language', 'language-activities', 'Language Activities', 5, 18, 105),
    ('PP1', 'math', 'mathematical-activities', 'Mathematical Activities', 5, 107, 147),
    ('PP1', 'creative', 'creative-activities', 'Creative Activities', 6, 149, 175),
    ('PP1', 'environmental', 'environmental-activities', 'Environmental Activities', 5, 177, 201),
    ('PP1', 'cre', 'christian-religious-education-activities', 'Christian Religious Education Activities', 3, 203, 223),
    ('PP1', 'hre', 'hindu-religious-education-activities', 'Hindu Religious Education Activities', 3, 225, 252),
    ('PP1', 'ire', 'islamic-religious-education-activities', 'Islamic Religious Education Activities', 3, 254, 296),
    ('PP2', 'language', 'language-activities', 'Language Activities', 5, 20, 118),
    ('PP2', 'math', 'mathematical-activities', 'Mathematical Activities', 5, 120, 172),
    ('PP2', 'creative', 'creative-activities', 'Creative Activities', 6, 174, 204),
    ('PP2', 'environmental', 'environmental-activities', 'Environmental Activities', 5, 206, 240),
    ('PP2', 'cre', 'christian-religious-education-activities', 'Christian Religious Education Activities', 3, 242, 267),
    ('PP2', 'hre', 'hindu-religious-education-activities', 'Hindu Religious Education Activities', 3, 269, 301),
    ('PP2', 'ire', 'islamic-religious-education-activities', 'Islamic Religious Education Activities', 3, 303, 346),
]

NUM = re.compile(r'^\s*(\d{1,2}(?:\s*\.\s*\d{1,2}){1,3})\.?\s*')
FIX = [  # common OCR slips in these scans
    (r'\blea?mers?\b', lambda m: m.group(0).replace('leamer', 'learner').replace('lemer', 'learner')),
    (r'\bleamer', 'learner'), (r'\bLeamer', 'Learner'), (r'\b1s\b', 'is'), (r'\bdowe\b', 'do we'),
    (r'\s+([,.;:?!])', r'\1'), (r'\s{2,}', ' '), (r'[‘’`]', "'"), (r'[“”]', '"'), (r'—', '-'),
]
BULLET_TOK = re.compile(r'^(?:[•●◦○▪■¢«»°©®@*·e¢o0O§>\-–]|ee|eo|oe|\+)$')
MARK = re.compile(r'^\(?(?:[a-zA-Z]|[ivx]{1,4}|\d{1,2})[.)][\s_]+')


def fix(s):
    for a, b in FIX:
        s = re.sub(a, b, s)
    return s.strip(' ;')


def cell_text(c):
    return ' '.join(l['text'] for l in c['lines']).strip()


def items(lines, kind):
    """Split a cell's OCR lines into list items using the hanging indent (markers sit left of the text)."""
    if not lines:
        return []
    xs = [l['x'] for l in lines]
    lo = min(xs)
    hanging = any(x > lo + 12 for x in xs)
    out, cur = [], None
    marked = sum(1 for l in lines if MARK.match(l['text'].strip()) or
                 (BULLET_TOK.match(l['text'].strip().split(' ', 1)[0]) and ' ' in l['text'].strip()))
    for l in lines:
        t = l['text'].strip()
        toks = t.split(' ', 1)
        is_bullet_tok = bool(BULLET_TOK.match(toks[0])) and len(toks) > 1
        has_mark = is_bullet_tok or bool(MARK.match(t))
        start = (l['x'] <= lo + 9 and hanging) or has_mark
        if start and not has_mark and marked >= 2 and cur and not cur[-1].rstrip().endswith((',', '.', ';', ':', '?')):
            start = False
        if is_bullet_tok:
            t = toks[1]
        t = MARK.sub('', t, count=1) if MARK.match(t) else t
        if start or cur is None:
            cur = [t]; out.append(cur)
        else:
            cur.append(t)
    res = [fix(' '.join(x)) for x in out]
    # intro lines ("By the end of the sub strand ... able to:", "The learner is guided to:")
    joined = []
    for r in res:
        if joined and re.search(r'(able to|guided to|should be|the learner|learner should|sub[- ]?strand,?)$', joined[-1], re.I) and not joined[-1].endswith(('.', '?')):
            joined[-1] += ' ' + r
        else:
            joined.append(r)
    for i in range(min(4, len(joined))):
        if joined[i].rstrip().endswith(':'):
            head = ' '.join(joined[:i + 1])
            if re.search(r'by the end|guided|learner should|able to', head, re.I):
                joined = joined[i + 1:]
            break
    res = []
    for r in joined:
        m = re.match(r'^(by the end of the (sub[- ]?strand|lesson)[^:]*:|the learner (is|should be) guided to:?|learners? (is|are) guided to:?)\s*', r, re.I)
        if m:
            r = r[m.end():].strip()
        if r:
            res.append(r)
    if kind == 'kiq':
        flat = []
        for r in res:
            parts = [p.strip() for p in re.split(r'(?<=\?)\s+', r) if p.strip()]
            flat.extend(parts)
        res = flat
    return [r[:1].lower() + r[1:] if kind in ('slo', 'exp') and r[:2] != r[:2].upper() else r for r in res]


LABELS = [('competencies', r'^(core\s*)?c?o?mpe?tenc'), ('values', r'^values?\b'),
          ('pcis', r'^(link\s+to\s+)?(.?ertinent|contemporary|pcis?\b|emerging issues)'),
          ('links', r'^link'), ('resources', r'^(suggested\s+)?(learning\s+)?resources'),
          ('assessment', r'^(suggested\s+)?(formative\s+)?assessment'), ('nonformal', r'^suggested\s+non')]


def full_row(cell):
    """(field, [items]) of a full-width row such as 'Values:' with its entries."""
    lines = [dict(l) for l in cell['lines']]
    if not lines:
        return None, []
    first = re.sub(r'^\W+', '', lines[0]['text'])
    for field, pat in LABELS:
        if re.match(pat, first, re.I):
            break
    else:
        return None, []
    # drop the label (up to the first colon on the first line)
    t = lines[0]['text']
    if ':' in t:
        rest = t.split(':', 1)[1].strip()
    else:
        rest = ''
    lines = ([dict(lines[0], text=rest)] if rest else []) + lines[1:]
    if not lines:
        return field, []
    xs = [l['x'] for l in lines]
    if any(x > min(xs) + 12 for x in xs) or any(BULLET_TOK.match(l['text'].split(' ', 1)[0]) for l in lines):
        its = items(lines, field)
    else:
        # no bullets: a new entry starts on a line that begins "Name:" after a full stop
        its, cur = [], []
        for l in lines:
            t = l['text'].strip()
            if cur and re.match(r"^[A-Z][A-Za-z'&/,\- ()]{2,60}:\s", t) and ' '.join(cur).rstrip().endswith(('.', ';')):
                its.append(' '.join(cur)); cur = [t]
            else:
                cur.append(t)
        if cur:
            its.append(' '.join(cur))
        its = [fix(x) for x in its]
    return field, [x for x in its if len(x) > 2]


def is_header(cells):
    t = ' '.join(cell_text(c) for c in cells).lower()
    return ('outcome' in t and ('experience' in t or 'suggested' in t)) and len(t) < 260


def is_rubric(cells):
    t = ' '.join(cell_text(c) for c in cells).lower()
    return 'expectation' in t or 'indicator' in t or re.search(r'\blevel\b.*\bscore', t)


def col_map(header):
    """Column roles from the header cell texts."""
    roles = []
    for c in header:
        t = cell_text(c).lower()
        if 'sub' in t and 'strand' in t: r = 'sub'
        elif 'strand' in t or 'theme' in t: r = 'strand'
        elif 'outcome' in t: r = 'slo'
        elif 'experience' in t: r = 'exp'
        elif re.search(r'inq|ques|ouest|key', t): r = 'kiq'
        elif 'resource' in t: r = 'resources'
        elif 'assessment' in t: r = 'assessment'
        else: r = 'other'
        roles.append((c['x0'], c['x1'], r))
    return roles


def role_of(c, roles):
    mid = (c['x0'] + c['x1']) / 2
    best = min(roles, key=lambda r: abs((r[0] + r[1]) / 2 - mid))
    return best[2]


LESSONS = re.compile(r'\(?\s*(\d{1,3})\s*(?:lessons?|lesson s|Lessons?)\s*\)?', re.I)


def norm_no(t):
    """Sub-strand number at the start of a cell, repairing OCR slips (§ for 5, missing dots, 'il' for 1.1)."""
    t = t.strip()
    t = re.sub(r'^[§S$](?=\s*\.?\s*\d)', '5', t)
    t = re.sub(r'^[J](?=\s*\.\s*\d)', '7', t)
    t = re.sub(r'^(?:il|Il|I\.l|l\.l|1\.l|l\.1|i\.l)\b', '1.1', t)
    m = NUM.match(t)
    if m:
        return re.sub(r'\s+', '', m.group(1)), t[m.end():]
    m = re.match(r'^(\d)(\d)(\d)?\.?\s+(?=[A-Z(])', t)
    if m:
        return '.'.join(g for g in m.groups() if g), t[m.end():]
    return None, t


def parse_sub_lines(lines):
    """(number, name, lessons, details) of a sub-strand cell. Example lists (bulleted or indented) and
    text after the lesson count go to details."""
    if not lines:
        return None, '', None, ''
    lo = min(l['x'] for l in lines)
    name, extra, lessons, in_name = [], [], None, True
    for i, l in enumerate(lines):
        t = l['text'].strip()
        tok = t.split(' ', 1)
        lm = LESSONS.search(t)
        if lm:
            lessons = int(lm.group(1))
            before, after = t[:lm.start()].strip(), t[lm.end():].strip()
            (name if in_name else extra).append(before) if before else None
            if after: extra.append(after)
            in_name = False
            continue
        bullet = bool(BULLET_TOK.match(tok[0])) and len(tok) > 1
        if i > 0 and (bullet or l['x'] > lo + 8):
            in_name = False
        if bullet: t = tok[1]
        if not in_name and extra and not bullet and not lm:
            extra[-1] = extra[-1] + ' ' + t        # wrapped example line
            continue
        (name if in_name else extra).append(t)
    first = fix(' '.join(name))
    no, rest = norm_no(first)
    rest = re.sub(r'\s*\.$', '', rest.strip())
    return no, fix(rest), lessons, fix(', '.join(x.strip(' ,.') for x in extra if x.strip(' ,.')))


def run(level, area, first, last):
    subs, strand, cur, roles, state = [], None, None, None, False
    block, closed = [], False
    for p in range(first, last + 1):
        f = CELLS / level / f'{p:04}.json'
        if not f.exists():
            continue
        page = json.loads(f.read_text())
        above = ' '.join(l['text'] for l in page.get('above', [])).lower()
        if re.search(r'assessment rubric|essence statement|general learning outcomes|activity area outcomes|introduction', above):
            state = False
        for row in page['rows']:
            cells = row['cells']
            if not cells:
                continue
            if len(cells) >= 4 and is_header(cells):
                roles, state = col_map(cells), True
                continue
            if len(cells) >= 3 and is_rubric(cells):
                state = False
                continue
            if len(cells) == 1 or (len(cells) == 2 and cells[0]['x1'] - cells[0]['x0'] > 500):
                field, its = full_row(cells[0])
                if field and cur is not None and (state or field in ('competencies', 'values', 'pcis', 'links')):
                    if field in ('competencies', 'values', 'pcis', 'links', 'resources', 'assessment'):
                        for sub in (block or [cur]):
                            if sub is cur or not sub.get(field):
                                sub.setdefault(field, []).extend(its)
                                if sub is not cur:
                                    sub['shared'] = sorted(set(sub.get('shared', []) + [field]))
                        cur['pages'].add(p)
                        closed = True
                continue
            if not state or roles is None or len(cells) < 3:
                continue
            by = {}
            for c in cells:
                by.setdefault(role_of(c, roles), []).append(c)
            sc = by.get('sub', [])
            stc = by.get('strand', [])
            st_text = fix(' '.join(cell_text(c) for c in stc))
            st_text = re.sub(r'^[§S$](?=\.\d)', '5', st_text)
            st_text = re.sub(r'^(\d)(\d)(?=\s+(?:Listening|Reading|Keading|Writing)\b)', r'\1.\2', st_text)   # "43 Writing"
            st_text = re.sub(r'\bKeading\b', 'Reading', st_text)
            if st_text and NUM.match(st_text):
                strand = st_text
            sub_lines = [l for c in sc for l in c['lines']]
            sub_text = ' '.join(l['text'] for l in sub_lines)
            no, name, lessons, after = parse_sub_lines(sub_lines)
            starts = bool(sub_text.strip()) and (lessons is not None or (no and len(name) > 2))
            if starts and not no and cur is not None and cur['lessons'] is None and len(name) < 25:
                starts = False  # the lesson count of the open sub-strand spilled onto this row/page
                cur['lessons'] = lessons
            if starts and cur is not None and (no or None) == cur['no'] and name.lower()[:12] == cur['name'].lower()[:12]:
                starts = False
            if starts:
                if closed:
                    block, closed = [], False
                cur = {'no': no, 'name': name, 'lessons': lessons, 'strand': strand, 'detail': after,
                       'slo': [], 'exp': [], 'kiq': [], 'pages': {p}}
                subs.append(cur)
                block.append(cur)
            elif cur is None:
                continue
            elif sub_text.strip():
                cur['detail'] = (cur['detail'] + ' ' + fix(sub_text)).strip()
            cur['pages'].add(p)
            for key in ('slo', 'exp', 'kiq', 'resources', 'assessment'):
                for c in by.get(key, []):
                    cur.setdefault(key, []).extend(items(c['lines'], key))
    renumber(subs)
    return subs


CONFUSE = {'3': '58', '5': '38', '8': '35', '1': '7l', '7': '1', '6': '5', '0': '8'}


def renumber(subs):
    """Repair OCR digit slips in sub-strand numbers: the first part must match the strand (5.0 -> 5.x) and the
    last part normally follows on from the previous sub-strand. Repairs are recorded in `renumbered`."""
    prev = None
    # a strand whose name repeats the previous strand's keeps that number (OCR "3.0 My School" after "5.0 My School")
    last = None
    for s in subs:
        m = re.match(r'^(\d{1,2}(?:\.\d{1,2})?)\s*(.*)$', s.get('strand') or '')
        if m and last and m.group(2).lower() == last[1].lower() and m.group(1) != last[0]:
            s['strand'] = f'{last[0]} {m.group(2)}'
        elif m:
            last = (m.group(1), m.group(2))
    for s in subs:
        st = re.match(r'^(\d{1,2})\s*\.', s.get('strand') or '')
        st2 = re.match(r'^(\d{1,2})\.(\d{1,2})\b', s.get('strand') or '')
        no = s['no']
        if no:
            parts = no.split('.')
            if st and parts[0] != st.group(1) and parts[0] in CONFUSE.get(st.group(1), '') + st.group(1):
                parts[0] = st.group(1)
            if prev and len(parts) == 3 and len(prev.split('.')) == 3:
                pp = prev.split('.')
                if pp[0] == parts[0] and parts[1] not in (pp[1], str(int(pp[1]) + 1)):
                    nxt = str(int(pp[1]) + 1)
                    if parts[1] in CONFUSE.get(nxt, '') or parts[1] in CONFUSE.get(pp[1], ''):
                        parts[1] = nxt if parts[2] == '1' else pp[1]
            if prev:
                pp = prev.split('.')
                if len(pp) == len(parts) and pp[:-1] == parts[:-1]:
                    exp = str(int(pp[-1]) + 1)
                    if parts[-1] != exp and parts[-1] in CONFUSE.get(exp, ''):
                        parts[-1] = exp
            new = '.'.join(parts)
        elif prev:
            pp = prev.split('.')
            new = '.'.join(pp[:-1] + [str(int(pp[-1]) + 1)])
            s['renumbered'] = 'number unreadable, follows ' + prev
            s['no'] = new
            prev = new
            continue
        if no:
            if new != no:
                s['renumbered'] = f'OCR {no}'
                s['no'] = new
        prev = s['no'] or prev


if __name__ == '__main__':
    import sys
    only = sys.argv[1:] or None
    out = BASE / 'drafts'
    out.mkdir(exist_ok=True)
    for level, area, suffix, subject, lpw, first, last in DESIGNS:
        if only and f'{level}-{area}' not in only:
            continue
        subs = run(level, area, first, last)
        for s in subs:
            s['pages'] = sorted(s['pages'])
        (out / f'{level.lower()}-{suffix}.json').write_text(json.dumps(subs, indent=1, ensure_ascii=False))
        print(level, area, len(subs), 'sub-strands', sum(s['lessons'] or 0 for s in subs), 'lessons')
