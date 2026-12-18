#!/usr/bin/env python3
"""Stage 1 (u134): find the table grid on every page of the PP1/PP2 curriculum design scans and OCR each
cell separately (tesseract psm 6, 3x upscale). Bullet positions are found from the image (small round
blobs at the left of a cell), because OCR reads "•" as random letters.
Input: page images extracted to /tmp/pp/PP1/0001.jpeg ... (see README in PROGRESS.md).
Output: cells/PP1/0001.json ... = [{row, y0, y1, cells:[{x0,x1,lines:[{y,x,text,bullet}]}]}]
"""
import cv2, numpy as np, subprocess, json, sys, os
from pathlib import Path
from concurrent.futures import ProcessPoolExecutor

SRC = Path('/tmp/pp'); OUT = Path(__file__).parent / 'cells'
SCALE = 3

def lines_of(binv, horiz):
    h, w = binv.shape
    k = cv2.getStructuringElement(cv2.MORPH_RECT, (60, 1) if horiz else (1, 25))
    m = cv2.morphologyEx(binv, cv2.MORPH_OPEN, k)
    n, lab, st, _ = cv2.connectedComponentsWithStats(m)
    segs = []
    for i in range(1, n):
        x, y, ww, hh, a = st[i]
        if horiz: segs.append((y + hh / 2, x, x + ww))
        else: segs.append((x + ww / 2, y, y + hh))
    # merge segments on the same coordinate
    segs.sort()
    out = []
    for c, a, b in segs:
        if out and abs(out[-1][0] - c) <= 3 and a <= out[-1][2] + 15:
            o = out[-1]; out[-1] = ((o[0] + c) / 2, min(o[1], a), max(o[2], b))
        else: out.append((c, a, b))
    return out

def bullets_in(binv_cell):
    """y-centres (cell coords, original scale) of round filled blobs in the left 30px of the cell."""
    h, w = binv_cell.shape
    reg = binv_cell[:, :min(34, w)]
    n, lab, st, cen = cv2.connectedComponentsWithStats(reg)
    ys = []
    for i in range(1, n):
        x, y, ww, hh, a = st[i]
        if 3 <= ww <= 8 and 3 <= hh <= 8 and abs(ww - hh) <= 2 and a >= 0.6 * ww * hh:
            ys.append(y + hh / 2)
    return ys

def ocr(img):
    big = cv2.resize(img, None, fx=SCALE, fy=SCALE, interpolation=cv2.INTER_CUBIC)
    ok, png = cv2.imencode('.png', big)
    p = subprocess.run(['tesseract', 'stdin', 'stdout', '--psm', '6', '-c', 'preserve_interword_spaces=0', 'tsv'],
                       input=png.tobytes(), capture_output=True, env=dict(os.environ, OMP_THREAD_LIMIT='1'), timeout=120)
    rows = [r.split('\t') for r in p.stdout.decode('utf8', 'replace').splitlines()[1:]]
    lines = {}
    for r in rows:
        if len(r) < 12 or r[0] != '5' or not r[11].strip(): continue
        key = (int(r[2]), int(r[3]), int(r[4]))
        x, y, w, h = (int(v) / SCALE for v in r[6:10])
        L = lines.setdefault(key, {'x': x, 'y0': y, 'y1': y + h, 'words': []})
        L['x'] = min(L['x'], x); L['y0'] = min(L['y0'], y); L['y1'] = max(L['y1'], y + h)
        L['words'].append((x, r[11]))
    out = []
    for L in sorted(lines.values(), key=lambda l: (l['y0'] + l['y1']) / 2):
        L['words'].sort()
        out.append({'y': round((L['y0'] + L['y1']) / 2, 1), 'x': round(L['x'], 1),
                    'text': ' '.join(w for _, w in L['words'])})
    return out

def page(job):
    lv, f = job
    dst = OUT / lv / (f.stem + '.json')
    if dst.exists(): return
    img = cv2.imread(str(f), cv2.IMREAD_GRAYSCALE)
    binv = cv2.threshold(img, 0, 255, cv2.THRESH_BINARY_INV | cv2.THRESH_OTSU)[1]
    H = [s for s in lines_of(binv, True) if s[2] - s[1] > 150]
    V = [s for s in lines_of(binv, False) if s[2] - s[1] > 12]
    rows = []
    for i in range(len(H) - 1):
        y0, y1 = H[i][0], H[i + 1][0]
        if y1 - y0 < 8: continue
        mid = (y0 + y1) / 2
        xs = sorted(v[0] for v in V if v[1] <= mid <= v[2] and v[1] <= y0 + 6 and v[2] >= y1 - 6)
        xs2 = []
        for x in xs:
            if not xs2 or x - xs2[-1] > 10: xs2.append(x)
        if len(xs2) < 2: continue
        cells = []
        for a, b in zip(xs2, xs2[1:]):
            cx0, cx1, cy0, cy1 = int(a) + 3, int(b) - 2, int(y0) + 3, int(y1) - 2
            if cx1 - cx0 < 10 or cy1 - cy0 < 6: continue
            crop = img[cy0:cy1, cx0:cx1]
            ls = ocr(crop)
            bys = bullets_in(binv[cy0:cy1, cx0:cx1])
            for L in ls:
                L['bullet'] = any(abs(by - L['y']) <= 5 for by in bys)
            cells.append({'x0': round(a), 'x1': round(b), 'lines': ls})
        rows.append({'y0': round(y0), 'y1': round(y1), 'cells': cells})
    # text outside the table (page titles such as "ASSESSMENT RUBRIC", "STRAND 2.0")
    top = int(H[0][0]) if H else img.shape[0]
    head = ocr(img[0:max(top - 2, 10), :]) if top > 40 else []
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_text(json.dumps({'rows': rows, 'above': head}, ensure_ascii=False))

if __name__ == '__main__':
    jobs = []
    for lv in ['PP1', 'PP2']:
        lo, hi = (int(sys.argv[1]), int(sys.argv[2])) if len(sys.argv) > 2 else (1, 9999)
        for f in sorted((SRC / lv).glob('*.jpeg')):
            if lo <= int(f.stem) <= hi: jobs.append((lv, f))
    with ProcessPoolExecutor(2) as ex:
        for i, _ in enumerate(ex.map(page, jobs), 1):
            if i % 20 == 0: print(i, '/', len(jobs), flush=True)
    print('done', len(jobs))
