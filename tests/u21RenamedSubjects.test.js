/* Update 21: a renamed subject on the transcript and the report card, and the download headers.
   Before: the transcript listed the OLD name with no mark (AB) beside the real result, and a verify address
   with an invisible character crashed every report-card download (ERR_INVALID_CHAR on X-Doc-Url). */
const { suite, test, assert } = require("./helpers/tinytest");
suite("u21RenamedSubjects.test.js");
const http = require("http");
const { makeMockPool } = require("./helpers/mockPool");
const { buildTranscripts } = require("../controllers/transcript.controller");
const subjectResolve = require("../utils/subjectResolve");
const reg = require("../utils/docKit/registry");
const { attachment } = require("../utils/contentDisposition");

const STUDENT = { id: 1, name: "Jane Otieno", admissionNo: "A1", username: "KHS041", email: "", studentClass: "F3E", gender: "F", assessmentNumber: null, yearOfStudy: 3, photoUrl: "/p.jpg" };
const EXAM = { mainExaminationId: 5, examName: "End of Term 1", academic_year: "2026", term: "1", start_date: "2026-03-01" };

/* subjects: the Subjects table; papers: e-assessments with their session text; marks: released marks (subjectId = what release saved) */
function scenario({ subjects, papers, marks }) {
  const byId = new Map(subjects.map((s) => [s.id, s]));
  return makeMockPool([
    ["FROM Students", () => [STUDENT]],
    ["FROM main_examinations WHERE id = @id", () => [{ id: 5, name: "End of Term 1" }]],
    ["FROM e_assessments ea LEFT JOIN exam_subject_sessions ess ON ess.e_assessment_id = ea.id", () => papers.map((p) => ({ eaId: p.eaId, paperText: p.paperText, sessionId: p.eaId + 1000, sessionText: p.sessionText }))],
    ["SELECT id, name, code FROM Subjects", () => subjects],
    ["FROM Assessments asm", () => papers.filter((p) => marks.some((m) => m.eaId === p.eaId)).map((p) => ({ eid: p.eaId, markSubjectId: (marks.find((m) => m.eaId === p.eaId) || {}).subjectId ?? null, linkSubjectId: null }))],
    ["INNER JOIN exam_subject_sessions ess ON ess.e_assessment_id = ea.id", () => marks.map((m) => {
      const p = papers.find((x) => x.eaId === m.eaId);
      const sub = byId.get(m.subjectId);
      return { studentId: 1, ...EXAM, subjectId: m.subjectId ?? null, subjectName: sub ? sub.name : null, subjectCode: sub ? sub.code : null, allow_concurrent: 0, paper_label: null, eaId: m.eaId, sessionSubject: p.sessionText, paperSubject: p.paperText, percentage: m.percentage };
    })],
    ["JOIN e_assessments ea ON ea.id = ess.e_assessment_id LEFT JOIN Classes c ON c.id = ea.class_id WHERE ess.main_examination_id IN", () => papers.map((p) => ({ examId: 5, subject: p.sessionText, paper_label: null, allow_concurrent: 0, session_status: "done", className: "F3E", year_of_study: null, eaId: p.eaId }))],
    ["SELECT DISTINCT x.sourceRefId AS eid", () => papers.map((p) => ({ eid: p.eaId }))],
    ["FROM main_examinations me WHERE", () => [EXAM]],
  ]);
}
const rows = async (pool) => {
  const out = await buildTranscripts(pool, { scope: "student", studentId: 1, examId: 5, view: true });
  assert.ok(out.ok, `transcript built: ${out.message || ""}`);
  return out.view.students[0].exams[0].subjects.map((s) => ({ name: s.subjectName, pct: s.percentage, absent: !!s.absent }));
};

test("subject renamed in the Subjects table: one row under the NEW name with its mark, no AB row under the old name", async () => {
  const { pool, log } = scenario({
    subjects: [{ id: 3, name: "English", code: "101" }, { id: 7, name: "Kiswahili Lugha", code: "102" }],
    papers: [{ eaId: 11, paperText: "English", sessionText: "English" }, { eaId: 12, paperText: "Kiswahili", sessionText: "Kiswahili" }],
    marks: [{ eaId: 11, subjectId: 3, percentage: 61 }, { eaId: 12, subjectId: 7, percentage: 70 }],
  });
  const r = await rows(pool);
  assert.deepStrictEqual(r.map((x) => x.name).sort(), ["English", "Kiswahili Lugha"]);
  assert.strictEqual(r.find((x) => x.name === "Kiswahili Lugha").pct, 70);
  assert.ok(!r.some((x) => x.absent), "no AB row");
  assert.ok(!r.some((x) => x.name === "Kiswahili"), "the old name is gone");
  const renames = log.filter((l) => /UPDATE e_assessments SET subject = @name|UPDATE exam_subject_sessions SET subject = @name/.test(l.sql));
  assert.ok(renames.some((l) => l.inputs.name === "Kiswahili Lugha"), "stale text healed to the new name");
});

test("session edited to another existing subject: marks saved under the old subject show (and move) under the session's subject", async () => {
  const { pool, log } = scenario({
    subjects: [{ id: 7, name: "Kiswahili", code: "102" }, { id: 9, name: "Kiswahili Lugha", code: "102L" }],
    papers: [{ eaId: 12, paperText: "Kiswahili", sessionText: "Kiswahili Lugha" }],
    marks: [{ eaId: 12, subjectId: 7, percentage: 70 }],
  });
  await subjectResolve.healSubjectText(pool, { force: true });
  const r = await rows(pool);
  assert.deepStrictEqual(r, [{ name: "Kiswahili Lugha", pct: 70, absent: false }]);
  assert.ok(log.some((l) => /UPDATE Marks SET subjectId = @sid/.test(l.sql) && l.inputs.sid === 9 && l.inputs.eid === 12), "released marks moved to the session's subject");
});

test("a paper with no mark for the student is still AB, under its current subject name", async () => {
  const { pool } = scenario({
    subjects: [{ id: 3, name: "English", code: "101" }, { id: 8, name: "Biology Science", code: "231" }],
    papers: [{ eaId: 11, paperText: "English", sessionText: "English" }, { eaId: 13, paperText: "Biology", sessionText: "Biology" }],
    marks: [{ eaId: 11, subjectId: 3, percentage: 61 }, { eaId: 13, subjectId: 8, percentage: null }].filter((m) => m.percentage != null),
  });
  const r = await rows(pool);
  // no released marks for paper 13 at all -> linked id unknown, its text matches no subject: listed as written
  assert.ok(r.some((x) => x.name === "English" && x.pct === 61));
  assert.ok(r.some((x) => x.absent && x.name === "Biology"), "AB kept for a paper the student did not sit");
});

test("release finds the subject through the session text, then the paper text, then an earlier release", async () => {
  const { pool, log } = makeMockPool([["UNION ALL", () => [{ id: 9 }]]]);
  const id = await subjectResolve.subjectIdForRelease(pool.request(), 12, "Kiswahili");
  assert.strictEqual(id, 9);
  assert.ok(/ORDER BY x.pri/.test(log[0].sql) && log[0].inputs.rsEaId === 12);
});

test("download headers: an invisible character in the verify address can never block the PDF", () => {
  const saved = process.env.DOC_VERIFY_URL;
  process.env.DOC_VERIFY_URL = "\u201chttps://www.doravocore.co.ke\u200b/\u00a0\r\n";
  try {
    const url = reg.verifyUrlFor(null, "default", "ABCD-1234");
    assert.strictEqual(url, "https://www.doravocore.co.ke/verify/doc/default/ABCD-1234");
    const res = new http.ServerResponse({ method: "GET" });
    reg.setDocHeaders(res, { docNo: "RC-2026-000001-E", code: "ABCD-1234", url: "https://x.ke/v\u200b/é" });
    assert.strictEqual(res.getHeader("x-doc-url"), "https://x.ke/v%E2%80%8B/%C3%A9");
    const cd = attachment("End of Term 1 — 2026 – Zoë.pdf");
    res.setHeader("Content-Disposition", cd); // must not throw
    assert.ok(/filename="End of Term 1 - 2026 - Zoe.pdf"/.test(cd) && /filename\*=UTF-8''/.test(cd));
  } finally {
    if (saved === undefined) delete process.env.DOC_VERIFY_URL; else process.env.DOC_VERIFY_URL = saved;
  }
});
