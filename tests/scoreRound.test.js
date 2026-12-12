/* Update 77 — every score, percentage, total, average and mean is the NEAREST whole number (was rounded down). */
const { suite, test, assert } = require("./helpers/tinytest");
const fs = require("fs");
const path = require("path");
const { whole, wholeNum } = require("../utils/scoreRound");

suite("scoreRound.test.js");

test("nearest whole number, halves up", () => {
  assert.strictEqual(whole(66.67), 67);
  assert.strictEqual(whole(66.5), 67);
  assert.strictEqual(whole(66.4999), 66);
  assert.strictEqual(whole(0.665 * 100), 67);
  assert.strictEqual(whole(70.99), 71);
  assert.strictEqual(whole(70), 70);
  assert.strictEqual(whole(null), null);
  assert.strictEqual(whole("x"), null);
  assert.strictEqual(wholeNum("37.5"), 38);
});

test("the school's percentage helpers round to the nearest whole number", () => {
  assert.strictEqual(require("../utils/examPercentages").round2(66.67), 67);
  assert.strictEqual(require("../utils/examReportExtras").floor(66.67), 67);
  assert.strictEqual(require("../utils/progressCompare").floor(49.5), 50);
});

test("no score is rounded down any more", () => {
  const files = ["utils/examPercentages.js", "utils/examReportExtras.js", "utils/progressCompare.js", "utils/learnerPerformance.js", "utils/generalRemarks.js",
    "utils/transcriptPdf.js", "utils/reportExport.js", "utils/docKit/reportCard.js", "controllers/transcript.controller.js",
    "controllers/mainExamAnalytics.controller.js", "controllers/mainExamReports.controller.js", "controllers/mainExam.controller.js", "routes/documents.js"];
  for (const f of files) {
    const src = fs.readFileSync(path.join(__dirname, "..", f), "utf8");
    assert.ok(!/Math\.floor\((Number\()?[\w.]*\)? ?\+ ?1e-9\)/.test(src), `${f}: Math.floor(... + 1e-9)`);
    assert.ok(!/Math\.floor\((s\.score|x\.score|card\.summary\.totalMarks)\)/.test(src), `${f}: floored score`);
  }
});

test("released e-assessment marks keep half marks", () => {
  const src = fs.readFileSync(path.join(__dirname, "../controllers/eAssessment.controller.js"), "utf8");
  const i = src.indexOf("const writeReleasedMark");
  const block = src.slice(i, src.indexOf("const releaseMarks", i));
  assert.ok(!/input\("score", sql\.Int/.test(block));
});
