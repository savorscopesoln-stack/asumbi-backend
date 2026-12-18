/* PP identifiers and matching. Does not assert that curriculum content is complete. */
const {suite,test,assert}=require('./helpers/tinytest');
const G=require('../utils/profDocsGen');
const F=require('../utils/profDocFormats');
const fs=require('fs');
const path=require('path');
suite('u106PrePrimaryLevels.test.js');
test('PP1 and PP2 class names match their internal IDs without confusing other levels',()=>{
 for (const [name, expected] of [['PP1 East',-1],['PP1A',-1],['PP2',0],['PP2B',0],['Pre-Primary One',-1],['Pre primary two West',0],['Grade 1',1],['G7',7],['Form 2',null]]) assert.strictEqual(G.gradeOf(name),expected,name);
});
test('PP2 is not lost as a falsy identifier; grade matching stays separate',()=>{
 const index=[{key:'pp1',grade:-1,subject:'Mathematical Activities'},{key:'pp2',grade:0,subject:'Mathematical Activities'},{key:'grade1',grade:1,subject:'Mathematical Activities'}];
 for (const [name,key] of [['PP1','pp1'],['PP2','pp2'],['Grade 1','grade1']]) assert.strictEqual(G.matchDesign(index,{className:name,subject:'Mathematics'}).key,key);
 assert.strictEqual(G.matchDesign(index,{grade:0,className:'Grade 1',subject:'Mathematics'}).key,'pp2');
 assert.strictEqual(G.matchDesign(index,{grade:'',className:'PP2',subject:'Mathematics'}).key,'pp2');
 assert.deepStrictEqual(F.TYPE_GRADES.primary,[-1,6]);
});
test('PP1 and PP2 schemes and plans keep age-appropriate source experiences without older-learner filler',()=>{
 const format=F.formatForType('primary');
 for (const grade of [-1,0]) {
  const design={key:`pp-test-${grade+1}`,system:'cbe',grade,level:grade===0?'PP2':'PP1',subject:'Environmental Activities',strands:[{name:'Myself',subs:[{no:'1.1',name:'Body parts',lessons:2,slo:['Name body parts'],exp:['Sing a body-parts song'],kiq:['Which body parts do you have?']}]}]};
  const scheme=G.generateScheme({design,weeks:1,lessonsPerWeek:2,format,defaults:format.defaults});
  assert.deepStrictEqual(scheme.rows.map(x=>x.exp),[['Sing a body-parts song'],['Sing a body-parts song']]);
  assert.ok(scheme.rows[0].resources.includes('Pictures and locally available objects'));
  assert.ok(!/Grade -1|Grade 0|dictionary|essay|research/i.test(JSON.stringify(scheme.rows)));
  assert.strictEqual(scheme.rows[0].assessment,'Observation and oral questions');
  const plan=G.lessonPlanFromRow(scheme.rows[0],format,{design});
  assert.deepStrictEqual(plan.sections.exp,['Sing a body-parts song']);
  assert.ok(!/essay|dictionary|research/i.test(JSON.stringify(plan)));
 }
});
test('PP custom topic detection uses class name but explicit school grades take precedence',()=>{
 const format=F.formatForType('primary');
 const row={subStrand:'Greeting',exp:['Sing a greeting song']};
 const pp=G.lessonPlanFromRow(row,format,{className:'PP2 West'});
 assert.deepStrictEqual(pp.sections.exp,['Sing a greeting song']);
 const normal=G.lessonPlanFromRow(row,format,{className:'PP2',design:{grade:3}});
 assert.ok(normal.sections.exp.length>=3);
});
test('curriculum references use PP1 and PP2 when explicit labels are missing',()=>{
 const books=require('../utils/coursebooks');
 assert.ok(books.designRef({key:'pp1-test',grade:-1,subject:'Language Activities'},null,false).includes('PP1 Language Activities'));
 assert.ok(books.designRef({key:'pp2-test',grade:0,subject:'Language Activities'},null,false).includes('PP2 Language Activities'));
});

/* ---- update 106: the built-in PP1 / PP2 library (read from the KICD pre-primary designs) ---- */
const LIB=require('../utils/curriculumLibrary');
const PP_COUNTS={ // key: [strands, sub strands, lessons] as installed (detailed tables of the KICD designs)
 'pp1-language-activities':[18,37,151],'pp1-mathematical-activities':[4,17,150],'pp1-creative-activities':[4,9,180],'pp1-environmental-activities':[5,14,154],
 'pp1-christian-religious-education-activities':[5,12,90],'pp1-hindu-religious-education-activities':[6,16,87],'pp1-islamic-religious-education-activities':[6,16,90],
 'pp2-language-activities':[27,56,151],'pp2-mathematical-activities':[4,20,150],'pp2-creative-activities':[6,11,180],'pp2-environmental-activities':[5,17,160],
 'pp2-christian-religious-education-activities':[5,10,90],'pp2-hindu-religious-education-activities':[6,17,90],'pp2-islamic-religious-education-activities':[6,14,89]};
const ppRows=()=>LIB.builtinIndex().filter(d=>d.band==='pre-primary');
test('library: all 14 PP1 and PP2 designs are installed with their KICD counts and load from disk',()=>{
 const rows=ppRows();
 assert.deepStrictEqual(rows.map(d=>d.key).sort(),Object.keys(PP_COUNTS).sort());
 for (const row of rows) {
  const d=LIB.builtinDesign(row.key);
  assert.ok(d,row.key);
  const subs=d.strands.flatMap(s=>s.subs);
  assert.deepStrictEqual([d.strands.length,subs.length,subs.reduce((n,s)=>n+s.lessons,0)],PP_COUNTS[row.key],row.key);
  assert.deepStrictEqual([row.strands,row.subStrands,row.lessons],PP_COUNTS[row.key],`${row.key} index`);
  assert.strictEqual(d.grade,row.key.startsWith('pp1')?-1:0);
  assert.strictEqual(d.level,row.key.startsWith('pp1')?'PP1':'PP2');
  assert.strictEqual(d.lessonMinutes,30);
  assert.strictEqual(d.built,'u106-pp');
 }
});
test('library: PP lessons per week follow the pre-primary timetable (5, 5, 6, 5, religious 3)',()=>{
 const want={'Language Activities':5,'Mathematical Activities':5,'Creative Activities':6,'Environmental Activities':5};
 for (const row of ppRows()) assert.strictEqual(row.lessonsPerWeek,want[row.subject]||3,row.key);
});
test('library: every PP sub strand is complete except the two gaps that are in the print',()=>{
 const gaps=[];
 for (const row of ppRows()) for (const st of LIB.builtinDesign(row.key).strands) {
  assert.ok(st.name&&st.no,row.key);
  for (const sb of st.subs) {
   const miss=['slo','exp','kiq','competencies','values','pcis','links'].filter(k=>!(Array.isArray(sb[k])&&sb[k].length));
   if (!(sb.lessons>=1)) miss.push('lessons');
   if ((sb.kiq||[]).some(q=>!/\?\s*$/.test(q))) miss.push('kiq?');
   if (miss.length) gaps.push(`${row.key} ${sb.no}: ${miss.join(',')}`);
  }
 }
 assert.deepStrictEqual(gaps,['pp1-hindu-religious-education-activities 4.2: kiq','pp2-creative-activities 3.2: slo,exp,kiq,competencies,values,pcis,links']);
});
test('library: PP text is clean (no OCR bullets, stems or stray symbols) and numbers sit under their strands',()=>{
 const bad=[];
 for (const row of ppRows()) for (const st of LIB.builtinDesign(row.key).strands) for (const sb of st.subs) {
  if (!sb.no.startsWith(st.no.replace(/\.0$/,'')+'.')) bad.push(`${row.key} ${sb.no} under ${st.no}`);
  for (const t of [sb.name,...sb.slo,...sb.exp,...sb.kiq,...sb.competencies,...sb.values,...sb.pcis,...sb.links,sb.resources||'',sb.assessment||'']) {
   if (/[|{}_~§¢©®«»]|\be[¢@©]|(?:^|\s)[=@](?:\s|$)/.test(t)) bad.push(`${row.key} ${sb.no} symbol: ${t.slice(0,60)}`);
   if (/by the end of the|should be able to|is guided to:/i.test(t)) bad.push(`${row.key} ${sb.no} stem: ${t.slice(0,60)}`);
  }
 }
 assert.deepStrictEqual(bad.slice(0,8),[],`${bad.length} problems`);
});
test('library: PP schemes use the design appendix resources and assessment, and cite the printed page',()=>{
 const format=F.formatForType('primary');
 const d=LIB.builtinDesign('pp1-environmental-activities');
 const sub=d.strands[0].subs[0];
 assert.ok(/Approved curriculum support materials/.test(sub.resources)&&/Observation/.test(sub.assessment));
 assert.ok(sub.page>0&&sub.page===sub.source.pages[0]-10);
 const scheme=G.generateScheme({design:d,weeks:1,lessonsPerWeek:5,format,defaults:format.defaults});
 const r=scheme.rows[0];
 assert.ok(r.resources.includes('Approved curriculum support materials'),r.resources);
 assert.ok(r.resources.includes(`KICD Curriculum Design, PP1 Environmental Activities, p. ${sub.page}`),r.resources);
 assert.ok(!r.resources.includes('Pictures and locally available objects'));
 assert.ok(r.assessment.startsWith('Observation'),r.assessment);
 assert.ok(!/Grade -1|Grade 0|dictionary|essay|research/i.test(JSON.stringify(scheme.rows)));
 assert.deepStrictEqual(r.exp,G.spread(sub.exp,sub.lessons,0));
});
test('library: primary schools see the PP designs and PP classes match them by learning area',()=>{
 const keys=LIB.builtinFor('primary',F.TYPE_GRADES).map(d=>d.key);
 for (const k of Object.keys(PP_COUNTS)) assert.ok(keys.includes(k),k);
 assert.ok(!LIB.builtinFor('junior',F.TYPE_GRADES).some(d=>d.band==='pre-primary'));
 const idx=LIB.builtinForSystem('cbe');   // what the route passes for a primary school (CBE designs, no DTE)
 for (const [cls,subject,key] of [['PP1 East','Language Activities','pp1-language-activities'],['PP2B','Mathematical Activities','pp2-mathematical-activities'],
   ['Pre-Primary One','Environmental Activities','pp1-environmental-activities'],['PP2','Christian Religious Education Activities','pp2-christian-religious-education-activities'],
   ['PP1','Islamic Religious Education Activities','pp1-islamic-religious-education-activities'],['PP2 West','Creative Activities','pp2-creative-activities']])
  assert.strictEqual((G.matchDesign(idx,{className:cls,subject})||{}).key,key,`${cls} ${subject}`);
 assert.notStrictEqual((G.matchDesign(idx,{className:'Grade 1',subject:'Mathematical Activities'})||{}).band,'pre-primary');
});
test('library: the summary/detail decisions are recorded on the sub strands',()=>{
 const pp2l=LIB.builtinDesign('pp2-language-activities');
 const s112=pp2l.strands[0].subs.find(s=>s.no==='1.1.2');
 assert.ok(s112&&/time-related/i.test(s112.name)&&s112.source.printedNo==='1.2.1');
 const c=LIB.builtinDesign('pp2-creative-activities').strands.flatMap(s=>s.subs).find(s=>s.no==='3.2');
 assert.ok(c&&/musical rhymes/i.test(c.name)&&c.lessons===15&&c.slo.length===0);
 assert.ok(fs.existsSync(path.join(__dirname,'..','scripts','curriculum','preprimary','assemble.py')));
});
