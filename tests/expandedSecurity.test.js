/* Expanded security regression: DOCX import ignores untrusted embedded style maps. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
process.env.DB_USER ||= 'x'; process.env.DB_PASSWORD ||= 'x'; process.env.DB_SERVER ||= 'localhost'; process.env.DB_NAME ||= 'x';
const mammoth = require('mammoth');
const { parseQuestionsDocx } = require('../controllers/eAssessment.controller');

async function main() {
  const original = mammoth.convertToHtml;
  let captured;
  mammoth.convertToHtml = async (input, options) => {
    captured = { input, options };
    return { value: '<p>Q1: Synthetic question? (2 marks)</p><p>[Essay]</p>' };
  };
  try {
    const req = { pool: {}, user: { id: 1, role: 'admin' }, tenant: 'security-test', params: { id: '7' }, file: { buffer: Buffer.from('synthetic') } };
    const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await parseQuestionsDocx(req, res);
    assert.equal(res.code, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.questions[0].question_text, 'Synthetic question?');
    assert.equal(res.body.questions[0].marks, 2);
    assert.equal(captured.options.includeEmbeddedStyleMap, false);
    assert.equal(typeof captured.options.convertImage, 'function');
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(__dirname, '../package-lock.json'), 'utf8'));
    assert.equal(pkg.dependencies.mammoth, '^1.12.3');
    assert.equal(lock.packages['node_modules/mammoth'].version, '1.12.3');
    console.log('expanded security: 3 checks passed');
  } finally {
    mammoth.convertToHtml = original;
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
