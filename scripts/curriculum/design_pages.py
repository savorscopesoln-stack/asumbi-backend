#!/usr/bin/env python3
"""Update 47: find the page of every sub-strand in the KICD curriculum design PDFs.

    pip install pdfplumber
    python3 scripts/curriculum/design_pages.py /path/to/design-pdfs [--write]

Name each PDF after its design key, e.g. g7-mathematics.pdf, g10-biology.pdf (same names as
data/curriculum/*.json). Without --write it only reports. With --write it stores `page` on each matched
sub-strand; the documents then print "KICD Curriculum Design, Grade 7 Mathematics, p. 23".

Rules (pages are NEVER guessed):
  * a sub-strand matches a page only when its number AND the start of its name appear on that page;
  * summary / contents pages (that list many sub-strands) are skipped;
  * matches must run in order through the design; anything out of order is left blank;
  * the page printed is the number printed on the page footer when the PDF has consistent footers,
    otherwise the PDF page number.
"""
import json, os, re, sys, collections

HERE = os.path.dirname(os.path.abspath(__file__))
CUR = os.path.normpath(os.path.join(HERE, "..", "..", "data", "curriculum"))


def norm(s):
    s = (s or "").lower().replace("\u2019", "'").replace("\u2013", "-").replace("\u2014", "-")
    return re.sub(r"[^a-z0-9.]+", " ", s).strip()


def printed_numbers(pages):
    """Return a function pdf_index -> printed page number (footer) when consistent, else pdf index + 1."""
    offsets = collections.Counter()
    seen = 0
    for i, t in enumerate(pages):
        lines = [l.strip() for l in t.strip().split("\n") if l.strip()]
        tail = lines[-2:] if lines else []
        for l in tail:
            m = re.search(r"(?:^|\s|page\s*|\|\s*)(\d{1,3})\s*$", l, re.I)
            if m and len(l) < 120:
                offsets[(i + 1) - int(m.group(1))] += 1
                seen += 1
                break
    if offsets:
        off, n = offsets.most_common(1)[0]
        if n >= max(5, 0.6 * seen):
            return lambda i: (i + 1) - off
    return lambda i: i + 1


def match_design(design, pages):
    subs = [(st, sb) for st in design.get("strands", []) for sb in st.get("subs", [])]
    texts = [norm(t) for t in pages]
    keys = []
    for st, sb in subs:
        name = norm(sb.get("name"))
        words = name.split()[:4]
        keys.append((str(sb.get("no", "")).strip(), " ".join(words)))
    # pages that list many sub-strand names are contents / summary pages
    summary = set()
    for i, t in enumerate(texts):
        hits = sum(1 for no, nm in keys if nm and nm in t)
        if hits >= 4:
            summary.add(i)
    found = {}
    last = -1
    for (st, sb), (no, nm) in zip(subs, keys):
        if not nm:
            continue
        cand = None
        for i, t in enumerate(texts):
            if i in summary or i < last:
                continue
            if nm in t and (not no or re.search(r"(^|\s)" + re.escape(no) + r"(\s|$)", t)):
                cand = i
                break
        if cand is not None:
            found[id(sb)] = cand
            last = cand
    return subs, found, summary


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    import pdfplumber  # noqa: E402
    folder = sys.argv[1]
    write = "--write" in sys.argv
    total = matched = 0
    for fn in sorted(os.listdir(folder)):
        if not fn.lower().endswith(".pdf"):
            continue
        key = fn[:-4]
        jp = os.path.join(CUR, key + ".json")
        if not os.path.exists(jp):
            print(f"skip {fn}: no data/curriculum/{key}.json")
            continue
        with pdfplumber.open(os.path.join(folder, fn)) as pdf:
            pages = [(p.extract_text() or "") for p in pdf.pages]
        design = json.load(open(jp, encoding="utf-8"))
        page_of = printed_numbers(pages)
        subs, found, summary = match_design(design, pages)
        n = 0
        for st, sb in subs:
            total += 1
            if id(sb) in found:
                sb["page"] = page_of(found[id(sb)])
                n += 1
            elif "page" in sb and write:
                del sb["page"]  # never keep a stale page
        matched += n
        print(f"{key}: {n}/{len(subs)} sub-strands matched (skipped {len(summary)} summary pages)")
        if write:
            with open(jp, "w", encoding="utf-8") as f:
                json.dump(design, f, ensure_ascii=False, indent=1)
    print(f"total {matched}/{total} matched{' and written' if write else ' (dry run; add --write to save)'}")


if __name__ == "__main__":
    main()
