/* =========================================================================
   JOINT EXAMS (update 85) — /api/joint-exams (Examinations module; staff only).
   Teachers of the school set one main exam together: one paper per subject, every teacher adds
   questions with marking guides, notes under each paper, then the whole exam downloads with the
   marking schemes as SEPARATE documents.
     GET    /                                   exams (newest activity first)
     POST   /                                   { title, level, term, year, instructions, subjects:[{name, subjectId}] }
     GET    /subjects                           the school's subjects (for "Add subject papers")
     GET    /:id                                exam + papers + questions + notes + what is still missing
     PUT    /:id                                details (manager)
     POST   /:id/status                         { status: "locked" | "open" } (manager)
     DELETE /:id                                (manager)
     POST   /:id/papers                         { subjects:[{name, subjectId}] }
     PUT    /:id/papers/:pid                    { durationMin, instructions, status: drafting|ready }
     DELETE /:id/papers/:pid                    (manager)
     POST   /:id/papers/:pid/questions          one question, or { questions:[…] }
     PUT    /:id/papers/:pid/questions/:qid     (author or manager)
     DELETE /:id/papers/:pid/questions/:qid     (author or manager)
     POST   /:id/papers/:pid/questions/:qid/move { dir: "up" | "down" }
     POST   /:id/papers/:pid/import             Word (.docx) in the marketplace / e-assessment layout
     POST   /:id/papers/:pid/notes              { body }
     GET    /:id/papers/:pid/download?doc=questions|scheme&format=pdf|docx
     GET    /:id/download?format=pdf|docx|both&docs=all|questions|scheme   -> ZIP:
              Question papers/<Subject>.pdf   and   Marking schemes/<Subject> - marking scheme.pdf
   A marketplace item the school owns goes into a paper from the marketplace library
   (POST /api/market/shop/library/:id/deliver { target: "joint-exam", examId, paperId }).
========================================================================= */
const express = require("express");
const multer = require("multer");
const X = require("../utils/jointExams/rules");
const S = require("../utils/jointExams/service");
const P = require("../utils/market/paper");
const B = require("../utils/market/bundle");
const MR = require("../utils/market/rules");

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const docxUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });

function toId(v) {
  const n = Number.parseInt(v, 10);
  if (!Number.isInteger(n) || n <= 0) throw X.bad("Not found.", 404);
  return n;
}

function jointExamsRouter(deps = {}) {
  const protect = deps.protect || require("../middleware/authMiddleware").protect;
  const service = deps.service || S;
  const institutionOf = deps.institutionOf || (async (pool) => require("../utils/reportExport").getInstitutionHeader(pool));
  const imagePath = deps.imagePath || require("../utils/market/deliver").marketImagePath;
  const router = express.Router();

  const staffOnly = (req, res, next) => (X.isStaff(req.user) ? next() : res.status(403).json({ message: "Joint exams are for teachers and the school office." }));
  router.use(protect, staffOnly, (req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  const json = express.json({ limit: "2mb" });
  const wrap = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (e) {
      const st = e && e.status >= 400 && e.status < 600 ? e.status : 500;
      if (st === 500) console.error("[joint-exams]", req.method, req.originalUrl, e);
      if (!res.headersSent) res.status(st).json({ message: st === 500 ? "Something went wrong with the joint exam. Nothing was changed — try again." : e.message });
    }
  };
  const send = (res, buf, type, filename) => {
    res.setHeader("Content-Type", type);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", require("../utils/contentDisposition").attachment(filename, "exam"));
    res.send(buf);
  };
  const build = async (pool) => {
    const inst = await institutionOf(pool).catch(() => ({}));
    const footer = X.footerFor(inst.schoolName);
    return (doc, { scheme, ext }) => (ext === "docx"
      ? P.buildPaperDocx({ meta: doc.meta, content: doc.content, institution: inst, scheme, footer })
      : P.buildPaperPdf({ meta: doc.meta, content: doc.content, institution: inst, scheme, footer, imagePath }));
  };

  router.get("/", wrap(async (req, res) => res.json({ exams: await service.listExams(req.pool, req.user), canStart: true, office: X.isOffice(req.user) })));
  router.post("/", json, wrap(async (req, res) => res.status(201).json(await service.createExam(req.pool, req.user, req.body || {}))));
  router.get("/subjects", wrap(async (req, res) => {
    const r = await req.pool.request().query("SELECT id, name FROM Subjects WHERE name IS NOT NULL ORDER BY name ASC");
    res.json({ subjects: (r.recordset || []).map((s) => ({ id: s.id, name: String(s.name).trim() })).filter((s) => s.name) });
  }));
  router.get("/:id", wrap(async (req, res) => res.json(await service.getExam(req.pool, req.user, toId(req.params.id)))));
  router.put("/:id", json, wrap(async (req, res) => res.json(await service.updateExam(req.pool, req.user, toId(req.params.id), req.body || {}))));
  router.post("/:id/status", json, wrap(async (req, res) => res.json(await service.setStatus(req.pool, req.user, toId(req.params.id), req.body && req.body.status))));
  router.delete("/:id", wrap(async (req, res) => res.json(await service.deleteExam(req.pool, req.user, toId(req.params.id)))));

  router.post("/:id/papers", json, wrap(async (req, res) => res.status(201).json(await service.addPapers(req.pool, req.user, toId(req.params.id), req.body || {}))));
  router.put("/:id/papers/:pid", json, wrap(async (req, res) => res.json(await service.updatePaper(req.pool, req.user, toId(req.params.id), toId(req.params.pid), req.body || {}))));
  router.delete("/:id/papers/:pid", wrap(async (req, res) => res.json(await service.removePaper(req.pool, req.user, toId(req.params.id), toId(req.params.pid)))));

  router.post("/:id/papers/:pid/questions", json, wrap(async (req, res) => {
    const b = req.body || {};
    res.status(201).json(await service.addQuestions(req.pool, req.user, toId(req.params.id), toId(req.params.pid), Array.isArray(b.questions) ? b.questions : [b]));
  }));
  router.put("/:id/papers/:pid/questions/:qid", json, wrap(async (req, res) => res.json(await service.editQuestion(req.pool, req.user, toId(req.params.id), toId(req.params.pid), toId(req.params.qid), req.body || {}))));
  router.delete("/:id/papers/:pid/questions/:qid", wrap(async (req, res) => res.json(await service.deleteQuestion(req.pool, req.user, toId(req.params.id), toId(req.params.pid), toId(req.params.qid)))));
  router.post("/:id/papers/:pid/questions/:qid/move", json, wrap(async (req, res) => res.json(await service.moveQuestion(req.pool, req.user, toId(req.params.id), toId(req.params.pid), toId(req.params.qid), req.body && req.body.dir))));
  router.post("/:id/papers/:pid/import", wrap(async (req, res) => {
    await new Promise((resolve, reject) => docxUpload.single("file")(req, res, (e) => (e ? reject(Object.assign(e, { status: 400 })) : resolve())));
    if (!req.file) return res.status(400).json({ message: "Choose a Word (.docx) file." });
    let text = "";
    try { text = (await require("mammoth").extractRawText({ buffer: req.file.buffer })).value || ""; } catch { return res.status(400).json({ message: "That file could not be read. Save it as a Word .docx file and try again." }); }
    const content = MR.parseQuestionLines(text.split(/\r?\n/));
    if (!content.questions.length) return res.status(400).json({ message: "No questions were found. Start each question with Q1., Q2. … and put the answer under \"Marking guide:\"." });
    res.status(201).json(await service.addQuestions(req.pool, req.user, toId(req.params.id), toId(req.params.pid), content.questions, { source: "word" }));
  }));
  router.post("/:id/papers/:pid/notes", json, wrap(async (req, res) => res.status(201).json(await service.addNote(req.pool, req.user, toId(req.params.id), toId(req.params.pid), req.body || {}))));

  // One subject paper: the questions OR the marking scheme (always separate documents).
  router.get("/:id/papers/:pid/download", wrap(async (req, res) => {
    const pid = toId(req.params.pid);
    const { exam, papers } = await service.papersForPrint(req.pool, toId(req.params.id), pid);
    const x = papers[0];
    if (!x || !x.questions.length) return res.status(400).json({ message: "This paper has no questions yet." });
    const scheme = req.query.doc === "scheme";
    const ext = req.query.format === "docx" ? "docx" : "pdf";
    const buf = await (await build(req.pool))(X.paperDoc(exam, x.paper, x.questions), { scheme, ext });
    send(res, buf, ext === "docx" ? DOCX : "application/pdf", `${P.fileSafe(`${exam.title} - ${x.paper.subject}`)}${scheme ? " - marking scheme" : ""}.${ext}`);
  }));
  // The whole exam: every subject paper and, in a separate folder, every marking scheme.
  router.get("/:id/download", wrap(async (req, res) => {
    const { exam, papers } = await service.papersForPrint(req.pool, toId(req.params.id));
    const ready = papers.filter((x) => x.questions.length);
    if (!ready.length) return res.status(400).json({ message: "No subject paper has questions yet." });
    const skipped = papers.filter((x) => !x.questions.length).map((x) => x.paper.subject);
    const entries = ready.map((x) => ({ name: x.paper.subject, ...X.paperDoc(exam, x.paper, x.questions) }));
    const readme = [
      exam.title, "",
      "Question papers/  — one document per subject, ready to print for learners.",
      "Marking schemes/  — the answers and marking guides, one document per subject. Keep these apart from the papers.",
      ...(skipped.length ? ["", `Not included (no questions yet): ${skipped.join(", ")}.`] : []),
      ...(exam.status !== "locked" ? ["", "This exam was still open when downloaded — teachers may still be changing questions."] : []),
    ].join("\n");
    const buf = await B.buildBundle(entries, { format: B.cleanFormat(req.query.format), docs: B.cleanDocs(req.query.docs), layout: "split", build: await build(req.pool), readme });
    send(res, buf, "application/zip", `${P.fileSafe(exam.title)}.zip`);
  }));

  return router;
}

module.exports = jointExamsRouter;
module.exports._test = { toId };
