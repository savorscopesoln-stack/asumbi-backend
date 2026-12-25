const assert = require('node:assert/strict');
const LIB = require('../utils/curriculumLibrary');
const F = require('../utils/profDocFormats');
const R = require('../utils/docShop/rules');
const G = require('../utils/profDocsGen');
const CAM = require('../utils/cambridgePlanning');
const S = require('../utils/docShop/service');
const ST = require('../utils/docShop/store');
const X = require('../utils/profDocExport');

async function main() {
  const index = LIB.builtinForSystem('cambridge');
  assert.equal(index.length, 24);
  assert.equal(index.filter(d => d.level === 'IGCSE').length, 13);
  assert.equal(index.filter(d => d.level === 'AS and A Level').length, 11);
  assert.equal(index.reduce((n, d) => n + d.subStrands, 0), 439);
  assert.equal(F.TYPE_SYSTEM.cambridge, 'cambridge');
  assert.equal(F.LIBRARY_TYPES.has('cambridge'), true);
  assert.equal(R.typeOf('cambridge').library, true);
  assert.equal(R.typeOf('cambridge').system, 'cambridge');
  assert.ok(LIB.builtinForSystem('cbe').length > 0);
  assert.ok(LIB.builtinForSystem('dte').length > 0);
  for (const row of index) {
    const d = LIB.builtinDesign(row.key);
    assert.ok(d, row.key);
    assert.equal(d.system, 'cambridge');
    assert.equal(d.status, 'historical');
    assert.ok(d.sourceUrl && d.driveUrl && d.sourceNote);
    assert.ok(d.strands.length > 0);
    const ids = new Set();
    for (const strand of d.strands) for (const sub of strand.subs) {
      assert.ok(!ids.has(String(sub.no)), `${row.key}: duplicate ${sub.no}`);
      ids.add(String(sub.no));
      assert.equal(sub.lessons, 1);
      assert.ok(sub.source.pages.length && sub.source.pages[0] > 0);
      assert.ok(Array.isArray(sub.slo) && sub.slo.length);
      assert.match(CAM.sourceReference(sub), /PDF p/);
    }
    assert.equal(ids.size, row.subStrands);
    const first = d.strands[0].subs[0];
    const out = G.generateScheme({ design: d, subNos: [first.no], weeks: 1, lessonsPerWeek: 1, format: F.FORMATS.cambridge });
    assert.equal(out.placedLessons, 1, row.key);
    assert.equal(out.rows[0].sourceRef, CAM.sourceReference(first));
  }

  assert.equal(G.matchDesign(index, { subject: 'Mathematics', className: 'Year 10' }).syllabusCode, '0580');
  assert.equal(G.matchDesign(index, { subject: 'Maths', className: 'Year 12' }).syllabusCode, '9709');
  assert.equal(G.matchDesign(index, { subject: 'Mathematics' }), null, 'ambiguous subject must not silently choose a level');
  assert.equal(G.matchDesign(index, { subject: 'Mathematics', syllabusCode: '9709' }).syllabusCode, '9709');
  assert.equal(G.matchDesign(index, { subject: 'ICT', className: 'IGCSE' }).syllabusCode, '0417');
  assert.equal(G.matchDesign(index, { subject: 'English Language', className: 'AS Level' }).syllabusCode, '9093');
  assert.equal(G.matchDesign(index, { subject: 'Literature', className: 'AS Level' }).syllabusCode, '9695');
  const economics = LIB.builtinDesign('cambridge-as-a-9708');
  const econTopic = economics.strands[0].subs[0];
  assert.equal(econTopic.syllabusReference, '(a)');
  assert.match(CAM.sourceReference(econTopic), /\(a\) · library ID AS1\(a\) · PDF p\. 16/);

  const store = ST.memoryStore();
  const customer = await store.insertCustomer({ phone: '254700000001', name: 'Cambridge Teacher', school_name: 'Test School', school_type: 'cambridge', password_hash: '', plan_credits: 0 });
  const settings = R.mergeSettings({ prices: { scheme: 0, record: 0, lesson_plan: 0 }, previewRows: 1 });
  const body = { type: 'cambridge', subject: 'Mathematics', className: 'Year 10', term: 1, year: 2027, weeks: 1, lessonsPerWeek: 3, designKey: 'cambridge-igcse-0580', subNos: ['1','2','3'] };
  const preview = await S.generateScheme(store, customer, body, settings);
  assert.equal(preview.preview, true);
  assert.equal(preview.rows[1].locked, true);
  assert.match(preview.rows[1].sourceRef, /PDF p/);
  const scheme = await S.generateScheme(store, customer, { ...body, save: true }, settings);
  const doc = await store.getDoc(scheme.id);
  assert.equal(doc.header.syllabusCode, '0580');
  assert.match(doc.header.edition, /2023/);
  assert.ok(doc.header.driveUrl && doc.header.sourceUrl && doc.header.sourceNote);
  assert.equal(doc.rows[0].sourceRef, 'C1 / E1 · PDF p. 12');
  assert.ok(doc.rows[0].slo.length && doc.rows[0].exp.length && doc.rows[0].resources && doc.rows[0].assessment);

  const rec = await S.recordFromScheme(store, customer, scheme.id, settings);
  assert.equal((await S.recordFromScheme(store, customer, scheme.id, settings)).id, rec.id, 'record creation is idempotent');
  const record = await store.getDoc(rec.id);
  assert.equal(record.rows.length, 3);
  assert.equal(record.rows[0].workDone, '', 'suggested objectives must not be recorded as actual work');
  assert.equal(record.rows[0].covered, false);
  assert.ok(record.rows[0].slo.length);
  assert.equal(record.rows[0].sourceRef, doc.rows[0].sourceRef);
  assert.equal(R.lessonCount(record.rows), 3);
  await S.startPayment(store, customer, rec.id, '', settings, {});
  const edited = record.rows.map((r, i) => i === 0 ? { ...r, date: '2027-01-11', workDone: 'Modelled a worked example; learners explained their reasoning.', reflection: 'Two learners need a follow-up.', covered: true } : r);
  await S.updateDoc(store, customer, rec.id, { rows: edited });
  const saved = await store.getDoc(rec.id);
  assert.equal(saved.rows[0].covered, true);
  assert.equal(saved.rows[0].date, '2027-01-11');
  assert.match(saved.rows[0].workDone, /reasoning/);
  assert.equal(saved.rows[0].sourceRef, doc.rows[0].sourceRef);
  assert.equal(X.tableRows(saved, F.FORMATS.cambridge)[0].subNo, 'C1 / E1 · PDF p. 12');
  assert.ok(X.headerFields(saved, F.FORMATS.cambridge).some(([k]) => k === 'Record guidance'));
  assert.ok(X.workbookSheets(saved, F.FORMATS.cambridge)[0].rows[0].subNo.includes('PDF p. 12'));
  assert.ok(X.pdfSections(saved, F.FORMATS.cambridge).some((s) => (s.fields || []).some(([k]) => k === 'Record guidance')));
  const zip = await require('jszip').loadAsync(await X.buildDocx(saved, F.FORMATS.cambridge));
  const xml = await zip.file('word/document.xml').async('string');
  assert.match(xml, /Work actually covered/);
  assert.match(xml, /C1 \/ E1/);
  assert.match(xml, /2027-01-11/);

  const plan = await S.planFromScheme(store, customer, scheme.id, 0);
  const planDoc = await store.getDoc(plan.id);
  assert.equal(planDoc.rows.fields.sourceRef, doc.rows[0].sourceRef);
  assert.ok(planDoc.rows.sections.resources && planDoc.rows.sections.assessment && planDoc.rows.steps.length >= 3);
  assert.equal(planDoc.header.syllabusCode, '0580');
  const standalone = await S.createLessonPlan(store, customer, { type: 'cambridge', subject: 'Mathematics', className: 'Year 10', term: 1, year: 2027, designKey: body.designKey, subNo: '2' });
  const standaloneDoc = await store.getDoc(standalone.id);
  assert.match(standaloneDoc.rows.fields.sourceRef, /PDF p/);
  assert.ok(standaloneDoc.rows.sections.resources && standaloneDoc.rows.sections.assessment);
  assert.equal(standaloneDoc.header.syllabusCode, '0580');
  assert.equal(G.recordFromScheme([{ subStrand: 'Topic', slo: ['planned'] }], F.FORMATS.cbe)[0].workDone, 'planned');

  const router = require('../routes/profDocs');
  const P = require('../utils/institutionProfiles');
  const repo = router.memoryRepo({ assignments: [{ teacherId: 7, teacher: 'School Teacher', subjectId: 1, subject: 'Mathematics', classId: 1, className: 'Year 10' }], teachers: [{ id: 7, name: 'School Teacher' }], settings: {} });
  Object.assign(router._deps, {
    repo: () => repo,
    institution: async () => ({ schoolName: 'Cambridge Test School', profile: P.profileFromSettings({ institutionType: 'cambridge' }) }),
    issue: async () => ({ docNo: 'TEST-1', code: 'TEST-CODE', url: 'https://example.test/verify' }), protect: () => false,
    notifyUsers: async () => {}, officeRecipients: async () => [],
  });
  const teacher = { id: 7, role: 'teacher', name: 'School Teacher' };
  async function call(method, path, { params = {}, query = {}, body = {} } = {}) {
    const layer = router.stack.find((x) => x.route && x.route.path === path && x.route.methods[method]);
    assert.ok(layer, `${method} ${path}`);
    const res = { statusCode: 200, headers: {}, body: null };
    res.status = (n) => { res.statusCode = n; return res; }; res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; }; res.set = res.setHeader;
    res.json = (b) => { res.body = b; return res; }; res.send = (b) => { res.body = b; return res; };
    await layer.route.stack[layer.route.stack.length - 1].handle({ user: teacher, params, query, body, pool: {}, get: () => 'example.test', protocol: 'https' }, res);
    return res;
  }
  const lib = await call('get', '/library');
  assert.equal(lib.statusCode, 200);
  assert.equal(lib.body.designs.filter((d) => d.origin === 'cambridge').length, 24);
  const assignments = await call('get', '/my/assignments');
  assert.equal(assignments.body.assignments[0].designKey, body.designKey);
  const generated = await call('post', '/generate/scheme', { body: { designKey: body.designKey, subNos: ['1','2'], term: 1, weeks: 1, lessonsPerWeek: 2 } });
  assert.equal(generated.statusCode, 200);
  const schoolScheme = await call('post', '/docs', { body: { kind: 'scheme', subject: 'Mathematics', className: 'Year 10', term: 1, year: 2027, designKey: body.designKey, rows: generated.body.rows } });
  assert.equal(schoolScheme.statusCode, 201);
  const schoolDoc = await repo.getDoc(schoolScheme.body.id);
  assert.equal(schoolDoc.header.syllabusCode, '0580');
  assert.ok(schoolDoc.header.driveUrl && schoolDoc.header.sourceNote);
  const schoolRecord = await call('post', '/docs/:id/record', { params: { id: schoolScheme.body.id } });
  assert.equal(schoolRecord.statusCode, 201);
  const schoolRecordDoc = await repo.getDoc(schoolRecord.body.id);
  assert.equal(schoolRecordDoc.rows[0].workDone, '');
  assert.ok(schoolRecordDoc.rows[0].slo.length);
  const schoolEdit = await call('put', '/docs/:id', { params: { id: schoolRecord.body.id }, body: { rows: schoolRecordDoc.rows.map((r, i) => i ? r : { ...r, date: '2027-01-11', workDone: 'Learners explained the method.', covered: true }) } });
  assert.equal(schoolEdit.statusCode, 200);
  const schoolPlan = await call('post', '/docs/:id/lesson-plan', { params: { id: schoolScheme.body.id }, body: { rowIndex: 0 } });
  assert.equal(schoolPlan.statusCode, 201);
  assert.equal((await repo.getDoc(schoolPlan.body.id)).rows.fields.sourceRef, 'C1 / E1 · PDF p. 12');
  const schoolStandalone = await call('post', '/docs', { body: { kind: 'lesson_plan', subject: 'Mathematics', className: 'Year 10', term: 1, year: 2027, designKey: body.designKey, subNo: '2' } });
  assert.equal(schoolStandalone.statusCode, 201);
  assert.match((await repo.getDoc(schoolStandalone.body.id)).rows.fields.sourceRef, /PDF p/);
  for (const fmt of ['pdf', 'docx', 'excel']) {
    const out = await call('get', '/docs/:id/export/:fmt', { params: { id: schoolRecord.body.id, fmt } });
    assert.equal(out.statusCode, 200, fmt);
    assert.ok(Buffer.isBuffer(out.body) && out.body.length > 100, fmt);
  }
  console.log('Cambridge workflows OK: 24 designs, 439 topics; public and school schemes, lesson plans, records, provenance, edits and exports; CBE/DTE unchanged.');
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
