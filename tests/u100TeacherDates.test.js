const { suite, test, assert } = require('./helpers/tinytest');
const S = require('../utils/docShop/service');
const R = require('../utils/docShop/rules');
const G = require('../utils/profDocsGen');
const X = require('../utils/profDocExport');
suite('u100TeacherDates.test.js');
const opts = { term: 1, weeks: 3, lessonsPerWeek: 2, startWeek: 1, blank: true,
  breaks: [{ week: 2, label: 'Half term', startDate: '2027-02-08', endDate: '2027-02-12' }],
  firstLastWeekDate: '2027-02-15', lastLastWeekDate: '2027-02-19' };
test('blank scheme: full break reduces capacity; last-week dates are visible and survive editing and exports', () => {
  const o = S.buildScheme('junior', opts); const rows = o.out.rows;
  assert.strictEqual(o.out.capacity, 4);
  assert.strictEqual(rows.length, 5);
  assert.strictEqual(rows[2].break, 'Half term (2027-02-08 to 2027-02-12)');
  assert.match(rows[3].lessonMarker, /First lesson.*2027-02-15/);
  assert.match(rows[4].lessonMarker, /Last lesson.*2027-02-19/);
  assert.deepStrictEqual(G.cleanRows(rows), rows.map(r => ({...r, week: String(r.week), ...(r.lesson ? {lesson: String(r.lesson)} : {})})));
  assert.match(R.maskRows(rows, 0)[4].lessonMarker, /2027-02-19/);
  const doc = { kind: 'scheme', rows, header: {} };
  assert.match(X.tableRows(doc, o.format)[4].lesson, /2027-02-19/);
  const record = G.recordFromScheme(rows);
  assert.match(record[4].lessonMarker, /2027-02-19/);
  assert.match(X.tableRows({ kind: 'record', rows: record, header: {} }, o.format)[4].lesson, /2027-02-19/);
});
test('curriculum scheme keeps labelled dates and single-lesson weeks show both markers', () => {
  const design = { subject: 'Math', strands: [{ name: 'Math', subs: [{ no: '1.1', name: 'Numbers', lessons: 2 }] }] };
  const o = S.buildScheme('junior', { ...opts, blank: false, design, lessonsPerWeek: 1 });
  assert.strictEqual(o.out.capacity, 2);
  assert.strictEqual(o.out.rows[1].break, 'Half term (2027-02-08 to 2027-02-12)');
  assert.match(o.out.rows[2].lessonMarker, /First lesson.*2027-02-15.*Last lesson.*2027-02-19/);
});
test('reject bad ranges, duplicate break weeks and lesson markers on a break', () => {
  const bad = [
    {breaks: [{week: 2, startDate: '2027-02-13', endDate: '2027-02-12'}]},
    {breaks: [{week: 2, startDate: '2027-02-30', endDate: '2027-03-01'}]},
    {breaks: [{week: 2}, {week: 2}]},
    {breaks: [{week: 3}]},
    {firstLastWeekDate: '2027-03-01', lastLastWeekDate: '2027-02-01'}
  ];
  bad.forEach(x => assert.throws(() => S.buildScheme('junior', {...opts, ...x}), e => e.status === 400));
});
