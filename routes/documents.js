/* =========================================================================
   SERVER-DRAWN DOCUMENTS (update 17, report overhaul Phases 2-5)

   Every printable document in the Savannah house style, drawn by the server
   (vector, embedded fonts, security features, registered verification code).
   Replaces the browser screenshots (html2canvas) of report cards, merit lists,
   analysis sheets and teacher reports.

   POST /api/documents/report-card       one learner's report card or result slip
        body { card, layout: "card"|"slip", studentId? }
        Students: always their own (id from the login). Marks are checked
        against the database and positions come from the server, so the
        printed QR code only vouches for true figures.
   POST /api/documents/report-cards      staff: a class pack, one registered card per learner
        body { cards: [{ studentId, card }], layout, kind: "report"|"transcript" }
   POST /api/documents/render            staff: any table / figures / chart document
        body { type, title, subtitle, examinationName, academicYear, landscape, meta,
               sections: [{ heading, aside, text, stats, fields, columns, rows, totals,
                            signatures, bars, podium, pageBreakBefore }], lines, holderName, ref }
   GET  /api/documents/issued            admin: the register of issued documents
   GET  /api/documents/issued/summary    admin: valid / revoked totals, per type (update 22)
   POST /api/documents/issued/:code/revoke  admin: revoke one (the online check then says "revoked"; who revoked it is kept)

   Every response is a PDF with headers X-Doc-No / X-Doc-Code (single documents).
========================================================================= */
const { wholeNum } = require("../utils/scoreRound"); // update 77
const express = require("express");
const crypto = require("crypto");
const { protect, adminOnly } = require("../middleware/authMiddleware");
const { requireFeesCleared } = require("../middleware/feeLock");
const reg = require("../utils/docKit/registry");
const { normaliseCard, buildReportCardsPdf } = require("../utils/docKit/reportCard");
const { getInstitutionHeader, buildReportPdf, urlToDiskPath } = require("../utils/reportExport");
const truth = require("../utils/reportCardTruth");
const { loadGradingSystem, getGradeForScore } = require("../utils/grading");

const router = express.Router();

/* Injectable for tests. */
const deps = {
  institution: (pool) => getInstitutionHeader(pool),
  issue: (req, spec) => reg.issueForRequest(req, spec),
  repo: (pool) => reg.sqlRepo(pool),
  truth,
  grading: (pool) => loadGradingSystem(pool),
  protect: () => process.env.DOC_PROTECT !== "0",
};
router._deps = deps;

const role = (req) => String((req.user && req.user.role) || "").toLowerCase();
const isStudent = (req) => role(req) === "student";
const NOT_STAFF = new Set(["student", "guardian", "parent", ""]);
const isStaff = (req) => !NOT_STAFF.has(role(req));
const toInt = (v) => { const n = Number.parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };
const s = (v, n) => (v === null || v === undefined ? "" : String(v).replace(/[\u0000-\u001f]/g, " ").slice(0, n));
const safeFile = (v) => s(v, 80).replace(/[^A-Za-z0-9 _.-]+/g, "_").trim() || "document";
const staffOnly = (req, res, next) => (isStaff(req) ? next() : res.status(403).json({ message: "Staff only." }));

function sendPdf(res, buffer, filename, sec) {
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${safeFile(filename).replace(/"/g, "")}.pdf"`);
  res.setHeader("Cache-Control", "no-store");
  reg.setDocHeaders(res, sec); // header-safe: an odd character in the verify address can never block the download
  res.send(buffer);
}

/* What the registry hashes and shows for a report card. */
function cardFacts(card, gradeLabel) {
  const scores = card.subjects.map((x) => `${(x.code || x.name).slice(0, 12)} ${x.score === null ? (x.note || "-") : wholeNum(x.score)}`);
  const line1 = scores.slice(0, 10).join(" · ");
  const line2 = scores.slice(10, 20).join(" · ");
  const p = card.positions || {};
  return {
    lines: [
      ["Learner", null], // filled by the registry with the masked holder name
      ["Class", card.learner.className || null],
      ["Examination", [card.exam.name, card.exam.year].filter(Boolean).join(" · ") || null],
      ["Mean", card.summary.mean !== null ? `${card.summary.mean}%${gradeLabel ? ` (${gradeLabel})` : ""}` : null],
      ["Class position", card.showPositions && p.classPosition ? `${p.classPosition}${p.classRankedCount ? ` of ${p.classRankedCount}` : ""}` : null],
      ["Marks", line1 || null],
      ["Marks (cont.)", line2 || null],
    ].filter((l) => l[1]),
    content: {
      l: card.learner.name, a: card.learner.admissionNo, c: card.learner.className, e: card.exam,
      sub: card.subjects.map((x) => [x.name, x.score, x.grade, x.note]), m: card.summary.mean, g: card.summary.grade, r: card.summary.result,
      p: card.showPositions ? [p.classPosition || null, p.overallPosition || null] : null, t: card.title,
    },
  };
}

function photoPath(url) {
  if (!url) return null;
  try { return urlToDiskPath(url) || null; } catch { return null; }
}

/* ------------------------------------------------------------------ report card (one learner) */
router.post("/report-card", protect, requireFeesCleared("results"), async (req, res) => {
  try {
    const body = req.body || {};
    const studentId = isStudent(req) ? toInt(req.user.id) : toInt(body.studentId);
    if (!studentId) return res.status(400).json({ message: "studentId required" });
    if (!isStudent(req) && !isStaff(req)) return res.status(403).json({ message: "Not allowed." });
    const card = normaliseCard(body.card);
    const layout = body.layout === "slip" ? "slip" : "card";
    const pool = req.pool;

    const st = await deps.truth.studentRow(pool, studentId);
    if (!st) return res.status(404).json({ message: "Learner not found" });
    if (isStudent(req)) {
      // a learner's own card: every printed mark must match the record
      const { marks } = await deps.truth.scopedMarks(pool, studentId);
      const chk = deps.truth.checkCard(card, marks);
      if (!chk.ok) return res.status(409).json({ code: "MARKS_CHANGED", message: "Your marks have changed since the page was opened. Reload the page and download again.", problems: chk.problems.slice(0, 5) });
    }
    // identity and positions always come from the server
    card.learner.name = st.name || card.learner.name;
    card.learner.className = st.className || card.learner.className;
    if (st.admissionNo) card.learner.admissionNo = String(st.admissionNo).slice(0, 30);
    card.positions = await deps.truth.positionsFor(pool, studentId).catch(() => ({}));
    card.photoDiskPath = photoPath(st.photoUrl || card.photoUrl);

    let gradeLabel = card.summary.grade;
    try { if (card.summary.mean !== null) gradeLabel = getGradeForScore(card.summary.mean, await deps.grading(pool)).grade || gradeLabel; } catch { /* keep the card's own grade */ }
    const facts = cardFacts(card, gradeLabel);
    const type = layout === "slip" ? "result-slip" : "report-card";
    const sec = await deps.issue(req, {
      type, ref: `student:${studentId}:${s(card.exam.name, 60)}:${s(card.exam.year, 10)}`, title: `${layout === "slip" ? "Result Slip" : card.title}: ${s(card.exam.name, 100) || "Examination"}`,
      holderName: card.learner.name, lines: facts.lines.filter((l) => l[0] !== "Learner"), content: facts.content,
    });
    card.security = sec;
    const inst = await deps.institution(pool);
    const pdf = await buildReportCardsPdf({ institution: inst, cards: [card], layout, protect: deps.protect() });
    sendPdf(res, pdf, `${card.learner.name || "learner"} - ${layout === "slip" ? "Result Slip" : card.title}`, sec);
  } catch (err) {
    console.error("REPORT CARD PDF ERROR:", err);
    res.status(500).json({ message: "Could not create the report card PDF" });
  }
});

/* ------------------------------------------------------------------ class pack (staff) */
router.post("/report-cards", protect, staffOnly, async (req, res) => {
  try {
    const body = req.body || {};
    const list = (Array.isArray(body.cards) ? body.cards : []).slice(0, 400);
    if (!list.length) return res.status(400).json({ message: "No report cards to print." });
    const layout = body.layout === "slip" ? "slip" : "card";
    const kind = body.kind === "transcript" ? "transcript" : "report";
    const pool = req.pool;
    const cards = [];
    for (const item of list) {
      const card = normaliseCard(item && item.card);
      if (kind === "transcript" && (!item.card?.title || card.title === "Report Form")) card.title = "Transcript";
      // staff rank within the assessment they are printing; bounded whole numbers only
      const rp = (item && item.card && item.card.positions) || {};
      const pos = {};
      for (const k of ["classPosition", "classRankedCount", "overallPosition", "overallRankedCount"]) { const v = toInt(rp[k]); if (v && v > 0 && v < 100000) pos[k] = v; }
      card.positions = pos;
      const sid = toInt(item && item.studentId);
      if (sid) {
        const st = await deps.truth.studentRow(pool, sid).catch(() => null);
        if (st) { card.learner.name = st.name || card.learner.name; card.photoDiskPath = photoPath(st.photoUrl); }
      }
      const facts = cardFacts(card, card.summary.grade);
      card.security = await deps.issue(req, {
        type: layout === "slip" ? "result-slip" : kind === "transcript" ? "transcript" : "report-card",
        ref: `${sid ? `student:${sid}` : `name:${s(card.learner.name, 60)}`}:${s(card.exam.name, 60)}:${s(card.exam.year, 10)}`,
        title: `${layout === "slip" ? "Result Slip" : card.title}: ${s(card.exam.name, 100) || "Examination"}`,
        holderName: card.learner.name, lines: facts.lines.filter((l) => l[0] !== "Learner"), content: facts.content,
      });
      cards.push(card);
    }
    const inst = await deps.institution(pool);
    const pdf = await buildReportCardsPdf({ institution: inst, cards, layout, protect: deps.protect() });
    const label = s(body.filename, 60) || `${layout === "slip" ? "Result slips" : kind === "transcript" ? "Transcripts" : "Report forms"} (${cards.length})`;
    sendPdf(res, pdf, label, cards.length === 1 ? cards[0].security : null);
  } catch (err) {
    console.error("REPORT CARD PACK ERROR:", err);
    res.status(500).json({ message: "Could not create the report card PDF" });
  }
});

/* ------------------------------------------------------------------ generic document (staff) */
const KEY_RE = /^[A-Za-z0-9_.-]{1,40}$/;
const cell = (v) => (typeof v === "number" ? (Number.isFinite(v) ? v : null) : v === null || v === undefined ? null : s(v, 240));
const pairs = (list, max) => (Array.isArray(list) ? list : []).slice(0, max).filter((p) => Array.isArray(p) && p.length >= 2).map(([k, v]) => [s(k, 50), s(v, 160)]);

/* Pure. Bounds and cleans a document description from the browser. Throws on nothing; drops what is invalid. */
const MAX_SECTIONS = 600;
function cleanSpec(b = {}) {
  let cells = 0;
  // Update 19: cap raised 200 -> 600 (about 200 practicum letters) and never silently truncated.
  if (Array.isArray(b.sections) && b.sections.length > MAX_SECTIONS) {
    const e = new Error(`This document has ${b.sections.length} parts; the most one PDF can hold is ${MAX_SECTIONS}. Filter it (for example by region or class) and download it in parts.`);
    e.status = 413; throw e;
  }
  const sections = (Array.isArray(b.sections) ? b.sections : []).slice(0, MAX_SECTIONS).map((x) => {
    const sec = {};
    if (!x || typeof x !== "object") return sec;
    if (x.heading) sec.heading = s(x.heading, 140);
    if (x.aside) sec.aside = s(x.aside, 80);
    if (x.text) sec.text = String(x.text).replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f]/g, " ").replace(/\n{3,}/g, "\n\n").slice(0, 2000); // keeps line breaks
    if (x.pageBreakBefore) sec.pageBreakBefore = true;
    if (Array.isArray(x.stats)) sec.stats = x.stats.slice(0, 12).filter((t) => t && typeof t === "object").map((t) => ({ label: s(t.label, 40), value: s(t.value, 40), sub: t.sub ? s(t.sub, 60) : undefined }));
    if (Array.isArray(x.fields)) { sec.fields = pairs(x.fields, 24); sec.fieldColumns = Math.max(1, Math.min(4, toInt(x.fieldColumns) || 2)); }
    if (Number.isInteger(x.statsPerRow)) sec.statsPerRow = Math.max(1, Math.min(6, x.statsPerRow));
    if (Array.isArray(x.columns) && x.columns.length) {
      const cols = x.columns.slice(0, 30).filter((c) => c && KEY_RE.test(String(c.key))).map((c) => ({ key: String(c.key), header: s(c.header ?? c.key, 60), ...(["left", "center", "right"].includes(c.align) ? { align: c.align } : {}), ...(c.percent ? { percent: true } : {}) }));
      if (cols.length) {
        sec.columns = cols;
        const keys = cols.map((c) => c.key);
        const pick = (r) => { const o = {}; keys.forEach((k) => { if (r && Object.prototype.hasOwnProperty.call(r, k)) o[k] = cell(r[k]); }); return o; };
        const room = Math.max(0, Math.floor((80000 - cells) / cols.length));
        sec.rows = (Array.isArray(x.rows) ? x.rows : []).slice(0, Math.min(6000, room)).map(pick);
        cells += sec.rows.length * cols.length;
        if (x.totals && typeof x.totals === "object") sec.totals = pick(x.totals);
      }
    }
    if (Array.isArray(x.signatures)) sec.signatures = x.signatures.slice(0, 6).map((t) => s(t, 60)).filter(Boolean);
    if (x.bars && Array.isArray(x.bars.items)) {
      sec.bars = { items: x.bars.items.slice(0, 80).filter((i) => i && Number.isFinite(Number(i.value))).map((i) => ({ label: s(i.label, 80), value: Number(i.value), sub: i.sub ? s(i.sub, 30) : undefined })), max: Number(x.bars.max) > 0 ? Number(x.bars.max) : undefined, unit: x.bars.unit === undefined ? "%" : s(x.bars.unit, 4), mark: Number.isFinite(Number(x.bars.mark)) && x.bars.mark !== null && x.bars.mark !== "" ? Number(x.bars.mark) : null, ...(x.bars.markLabel ? { markLabel: s(x.bars.markLabel, 30) } : {}) };
    }
    if (Array.isArray(x.podium)) sec.podium = x.podium.slice(0, 3).filter((p) => p && p.name).map((p) => ({ name: s(p.name, 60), value: s(p.value, 30), sub: p.sub ? s(p.sub, 40) : "" }));
    return sec;
  }).filter((x) => Object.keys(x).length);
  return {
    type: reg.TYPES[b.type] ? b.type : "document",
    title: s(b.title, 120) || "Report",
    subtitle: s(b.subtitle, 220),
    examinationName: s(b.examinationName, 140),
    academicYear: s(b.academicYear, 30),
    landscape: b.landscape !== false,
    meta: pairs(b.meta, 6),
    sections,
    lines: pairs(b.lines, 8),
    holderName: b.holderName ? s(b.holderName, 80) : null,
    ref: s(b.ref, 120),
    filename: s(b.filename, 80),
  };
}
router._cleanSpec = cleanSpec;

router.post("/render", protect, staffOnly, async (req, res) => {
  try {
    const spec = cleanSpec(req.body || {});
    if (!spec.sections.length) return res.status(400).json({ message: "Nothing to print." });
    const digest = crypto.createHash("sha1").update(`${spec.title}|${spec.subtitle}|${spec.examinationName}`).digest("hex").slice(0, 16);
    const rowsCount = spec.sections.reduce((a, x) => a + ((x.rows && x.rows.length) || 0), 0);
    const sec = await deps.issue(req, {
      type: spec.type,
      ref: spec.ref || `render:${digest}`,
      title: [spec.title, spec.examinationName].filter(Boolean).join(": ").slice(0, 200),
      holderName: spec.holderName,
      lines: [...spec.lines, ["Rows", rowsCount ? String(rowsCount) : null], ["Issued by", req.user && req.user.role ? String(req.user.role).replace(/_/g, " ") : null]].slice(0, 10),
      content: spec.sections,
    });
    const inst = await deps.institution(req.pool);
    const pdf = await buildReportPdf({
      institution: inst, reportTitle: spec.title, examinationName: spec.examinationName, academicYear: spec.academicYear,
      subtitle: spec.subtitle, sections: spec.sections, landscape: spec.landscape, meta: spec.meta,
      security: sec ? { ...sec, protect: deps.protect() } : (deps.protect() ? null : { protect: false }),
    });
    sendPdf(res, pdf, spec.filename || spec.title, sec);
  } catch (err) {
    if (err && err.status === 413) return res.status(413).json({ code: "TOO_LARGE", message: err.message });
    console.error("DOCUMENT RENDER ERROR:", err);
    res.status(500).json({ message: "Could not create the PDF" });
  }
});

/* ------------------------------------------------------------------ register + revoke (admin) */
/* Update 22: a clear record of valid and revoked documents.
   GET /issued?type=&q=&status=valid|revoked&from=&to=&limit=&offset=  -> { rows, total }
   GET /issued/summary?q=&from=&to=                                    -> { total, valid, revoked, revoked30, issued30, byType: [{ type, total, valid, revoked }] } */
const dateOf = (v) => { if (!v) return null; const d = new Date(String(v)); return Number.isNaN(d.getTime()) ? null : d; };
const issuedFilters = (q = {}) => {
  const to = dateOf(q.to);
  return {
    type: s(q.type, 40) || null, q: s(q.q, 60) || null,
    status: q.status === "valid" || q.status === "revoked" ? q.status : null,
    from: dateOf(q.from), to: to ? new Date(to.getTime() + (/^\d{4}-\d{2}-\d{2}$/.test(String(q.to)) ? 86400000 : 0)) : null, // a plain date includes that whole day
  };
};
const issuedRow = (r) => ({
  docNo: r.doc_no, code: String(r.code).trim(), type: r.doc_type, title: r.title, holder: r.holder, issuedAt: r.issued_at,
  status: r.revoked_at ? "revoked" : "valid", revokedAt: r.revoked_at || null, revokeReason: r.revoke_reason || null, revokedBy: r.revoked_by_name || null,
});
router.get("/issued/summary", protect, adminOnly, async (req, res) => {
  try {
    const f = issuedFilters(req.query);
    const repo = deps.repo(req.pool);
    const sum = repo.summary ? await repo.summary({ q: f.q, from: f.from, to: f.to }) : null;
    res.json({ success: true, ...(sum || { total: 0, valid: 0, revoked: 0, revoked30: 0, issued30: 0, byType: [] }) });
  } catch (err) {
    console.error("ISSUED DOCUMENTS SUMMARY ERROR:", err);
    res.status(500).json({ success: false, message: "Could not load the register totals" });
  }
});
router.get("/issued", protect, adminOnly, async (req, res) => {
  try {
    const repo = deps.repo(req.pool);
    const f = issuedFilters(req.query);
    const rows = await repo.list({ ...f, limit: Math.min(500, toInt(req.query.limit) || 50), offset: Math.max(0, Number.parseInt(req.query.offset, 10) || 0) });
    res.json({ success: true, total: rows.total != null ? rows.total : rows.length, rows: rows.map(issuedRow) });
  } catch (err) {
    console.error("ISSUED DOCUMENTS LIST ERROR:", err);
    res.status(500).json({ success: false, rows: [] });
  }
});

router.post("/issued/:code/revoke", protect, adminOnly, async (req, res) => {
  const code = reg.normaliseCode(req.params.code);
  if (!code) return res.status(400).json({ message: "Invalid verification code" });
  const reason = s(req.body && req.body.reason, 300).trim();
  if (!reason) return res.status(400).json({ message: "Give a reason for revoking the document" });
  try {
    const u = req.user || {};
    const by = { id: toInt(u.id), name: s(u.name || u.username || u.email || (u.role ? String(u.role).replace(/_/g, " ") : ""), 120) || null };
    const ok = await deps.repo(req.pool).revoke(code, reason, by);
    if (!ok) return res.status(404).json({ message: "No active document with that code" });
    res.json({ success: true, code, revoked: true, revokedBy: by.name });
  } catch (err) {
    console.error("REVOKE DOCUMENT ERROR:", err);
    res.status(500).json({ message: "Could not revoke the document" });
  }
});

router._issuedFilters = issuedFilters;
router._issuedRow = issuedRow;

module.exports = router;
