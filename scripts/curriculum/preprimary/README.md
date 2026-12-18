# Pre-primary (PP1 / PP2) curriculum designs: how they were built (update 106)

Source: the KICD Pre-Primary 1 and Pre-Primary 2 curriculum designs (revised 2024) supplied by the school
as image-only PDFs (PP1: 296 pages, PP2: 346 pages). The school stated it has written permission to use them.

Pipeline (run from a work folder that holds the page images and `cells/`):

1. `extract_cells.py`: finds table cells on every page image and OCRs each cell (tesseract 5) into
   `cells/<PP1|PP2>/NNNN.json` (rows, cells, lines with indentation).
2. `parse_designs.py`: reads the detailed tables (Strand | Sub strand | SLO | Experiences | KIQ, then the
   full-width competencies / values / PCIs / links rows) into `drafts/<key>.json`, repairing OCR slips in
   numbers ("§" for 5, "J" for 7, "43" for 4.3, swapped digits).
3. `reconcile.py`: compares every draft with `scope-summary-reviewed.json` (the summary-of-strands tables,
   263 rows checked by eye) and lists every difference in titles, numbers and lessons.
4. `assemble.py`: writes the app designs (`final/<key>.json` + index entries). It applies hand-checked
   spelling repairs only (`EXPLICIT`, a short list of OCR slips and strict dictionary rules) and maps the
   appendix tables (resources, assessment methods and tools) to each sub strand.

Decisions (each checked against the scanned pages):

* Where the summary of strands and the detailed table differ, the detailed table is followed; the summary
  number / lessons are kept in the sub strand's `source` (`summaryNo`, `summaryLessons`).
* PP2 Language: the print numbers "Time-related greetings" 1.2.1 (strand 1.2 Listening and Speaking) and
  "Reading readiness" 1.2.2 (strand 1.2 Reading); the summary's 1.1.2 and 1.2.1 are used, the printed
  numbers are kept in `source.printedNo`.
* PP2 Creative 3.2 Musical Rhymes (15 lessons) appears only in the summary table: there is no detailed table
  and no appendix row, so it is kept with its title and lessons and empty outcomes for the teacher to fill.
* PP1 HRE 4.2 has no key inquiry question in the print.
* Maths appendices list resources only (no assessment column).
* Key inquiry questions wrapped over two lines are joined; a question that opens with How/What/Why... and has
  no question mark in the print (e.g. PP2 Maths 2.6) gets one.
* `sub.page` is the printed page number (PDF page - 10 in both books).
