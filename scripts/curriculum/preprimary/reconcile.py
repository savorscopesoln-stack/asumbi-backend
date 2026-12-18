#!/usr/bin/env python3
"""Stage 3 (u134): line up each draft (drafts/*.json, from the detailed tables) with the summary table
of the same design (scope-summary-reviewed.json, checked by eye against the scans earlier) and list
every place where the sub-strand number, title or lesson count disagree, or a field is empty."""
import json, re, sys, difflib
from pathlib import Path

BASE = Path(__file__).parent
SUM = json.loads((BASE / 'scope-summary-reviewed.json').read_text())['designs']
from parse_designs import DESIGNS

def norm(s):
    return re.sub(r'[^a-z0-9]+', ' ', (s or '').lower()).strip()

def align(summary, draft):
    a = [norm(t['title']) for t in summary]
    b = [norm(d['name']) for d in draft]
    sm = difflib.SequenceMatcher(None, a, b, autojunk=False)
    pairs = []
    for op, i1, i2, j1, j2 in sm.get_opcodes():
        if op == 'equal':
            pairs += list(zip(range(i1, i2), range(j1, j2)))
        else:
            # pair up by position inside a replaced block, extra ones unmatched
            n = max(i2 - i1, j2 - j1)
            for k in range(n):
                i = i1 + k if i1 + k < i2 else None
                j = j1 + k if j1 + k < j2 else None
                pairs.append((i, j))
    return pairs

def report(level, area, suffix, quiet=False):
    s = next(x for x in SUM if x['level'] == level and x['area'] == area)['topics']
    d = json.loads((BASE / 'drafts' / f'{level.lower()}-{suffix}.json').read_text())
    issues = []
    for i, j in align(s, d):
        t = s[i] if i is not None else None
        x = d[j] if j is not None else None
        if t is None:
            issues.append(f'  EXTRA in detail: {x["no"]} {x["name"]} ({x["lessons"]}) p{x["pages"]}'); continue
        if x is None:
            issues.append(f'  MISSING in detail: {t["printed_sub_strand_number"]} {t["title"]} ({t["suggested_lessons"]}) summary p{t["source_pdf_page"]}'); continue
        r = SequenceRatio = difflib.SequenceMatcher(None, norm(t['title']), norm(x['name'])).ratio()
        bits = []
        if x['no'] != t['printed_sub_strand_number']: bits.append(f'no {t["printed_sub_strand_number"]}!={x["no"]}')
        if r < 0.8: bits.append(f'title "{t["title"]}" vs "{x["name"]}"')
        if x['lessons'] != t['suggested_lessons']: bits.append(f'lessons {t["suggested_lessons"]}!={x["lessons"]}')
        for f in ('slo', 'exp', 'kiq', 'competencies', 'values', 'pcis', 'links'):
            if not x.get(f): bits.append(f'empty {f}')
        if bits:
            issues.append(f'  {t["printed_sub_strand_number"]} p{x["pages"]}: ' + '; '.join(bits))
    tot_s = sum(t['suggested_lessons'] or 0 for t in s); tot_d = sum(x['lessons'] or 0 for x in d)
    print(f'{level} {area}: summary {len(s)} subs/{tot_s} lessons, detail {len(d)} subs/{tot_d} lessons, {len(issues)} issues')
    if not quiet:
        print('\n'.join(issues))
    return issues

if __name__ == '__main__':
    only = sys.argv[1:]
    for level, area, suffix, *_ in DESIGNS:
        if only and f'{level}-{area}' not in only: continue
        if (BASE / 'drafts' / f'{level.lower()}-{suffix}.json').exists():
            report(level, area, suffix)
