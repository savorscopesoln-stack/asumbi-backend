const { suite, test, assert } = require('./helpers/tinytest');
const S = require('../utils/docShop/service'), R = require('../utils/docShop/rules'), ST = require('../utils/docShop/store');
const SCH = require('../utils/docShop/schedule'), G = require('../utils/profDocsGen'), X = require('../utils/profDocExport');
suite('u101TeacherStructure.test.js');
const opts = { term:1, weeks:4, lessonsPerWeek:4, startWeek:1, startLesson:2, endWeek:4, endLesson:3, breaks:[{mode:'range', week:2, fromLesson:3, toWeek:3, toLesson:2, label:'Exams'}], doubleLessons:[1,3], blank:true };
test('schedule respects partial endpoints, multi-week interruption and double periods', () => {
 const out = S.buildScheme('eight44', opts); const rows=out.out.rows;
 assert.equal(out.out.capacity, 10); assert.equal(rows.filter(x=>x.break).length,1);
 assert.match(rows.find(x=>x.break).break,/week 2 lesson 3 to week 3 lesson 2/);
 assert.equal(rows[0].week,'1'); assert.equal(rows[0].lesson,'2');
 assert.equal(rows.at(-1).week,'4'); assert.equal(rows.at(-1).lesson,'3');
 assert.ok(rows.find(r=>r.week==='1' && r.lesson==='3–4' && r.periods===2));
 assert.ok(rows.find(r=>r.week==='2' && r.lesson==='1–2' && r.periods===2));
 assert.ok(!rows.find(r=>r.week==='3' && r.lesson==='1–2'));
 assert.equal(rows.reduce((n,r)=>n+(r.break?0:r.periods||1),0),10);
 assert.equal(out.format.key,'eight44'); assert.equal(out.format.words.teacher,'Teacher');
});
test('overlapping breaks and doubles, invalid ends and impossible calendar inputs are rejected', () => {
 const inputs=[{doubleLessons:[1,2]}, {doubleLessons:[4]}, {startLesson:4,endWeek:1,endLesson:2},
 {breaks:[{week:2},{mode:'range',week:2,fromLesson:2,toWeek:3,toLesson:1}]},
 {breaks:[{mode:'range',week:2,fromLesson:4,toWeek:2,toLesson:1}]},
 {breaks:[{week:2,startDate:'2027-03-02'}]}, {doubleLessons:{bad:1}}];
 inputs.forEach(x=>assert.throws(()=>S.buildScheme('eight44',{...opts,...x}), e=>e.status===400));
});
test('merged teaching content, records, exports and preview preserve both periods', () => {
 const design={subject:'Maths',strands:[{name:'Topic',subs:[{no:'1.1',name:'First',lessons:1,slo:['one']},{no:'1.2',name:'Second',lessons:1,slo:['two']}]}]};
 const o=S.buildScheme('eight44',{...opts, weeks:1, startLesson:1,endWeek:1,endLesson:2,breaks:[],doubleLessons:[1],blank:false,design});
 const r=o.out.rows[0]; assert.equal(r.periods,2); assert.equal(r.teachingPeriods,2); assert.match(r.subStrand,/First.*Second/); assert.deepEqual(r.slo,['one','two']);
 assert.equal(R.lessonCount(o.out.rows),2); assert.equal(G.cleanRows(o.out.rows)[0].periods,2);
 const rec=G.recordFromScheme(o.out.rows); assert.equal(rec[0].lesson,'1–2'); assert.equal(rec[0].periods,2);
 assert.match(X.tableRows({kind:'scheme',rows:o.out.rows,header:{}},o.format)[0].lesson,/1–2/);
 const mask=R.maskRows(o.out.rows,0); assert.equal(mask[0].lesson,'1–2'); assert.ok(!JSON.stringify(mask).includes('one')); assert.ok(R.maskRows(o.out.rows,1)[0].locked, 'a two-period block cannot exceed the preview allowance');
});
test('a double row with only one real teaching period does not over-count', () => {
 const design={subject:'Maths',strands:[{name:'Topic',subs:[{no:'1.1',name:'First',lessons:1,slo:['one']}]}]};
 const o=S.buildScheme('eight44',{...opts,weeks:1,startLesson:1,endWeek:1,endLesson:2,breaks:[],doubleLessons:[1],blank:false,design});
 assert.equal(o.out.rows[0].teachingPeriods,1); assert.equal(R.lessonCount(o.out.rows),1);
});
test('8-4-4 type can create saved teacher-authored schemes and lesson plans', async () => {
 const store=ST.memoryStore(); const customer=await S.signup(store,{name:'Jane Teacher',phone:'0712345699',password:'secret123',schoolType:'eight44',terms:true});
 const design={subject:'Math',strands:[{name:'Algebra',subs:[{no:'1.1',name:'Linear equations',lessons:2,slo:['Solve equations']}]}]};
 const s=await S.generateScheme(store,customer,{type:'eight44',subject:'Math',className:'Form 4',term:1,year:2027,weeks:1,lessonsPerWeek:2,doubleLessons:[1],design,save:true},R.DEFAULT_SETTINGS);
 const stored=await store.getDoc(s.id); assert.equal(stored.school_type,'eight44'); assert.equal(stored.rows[0].lesson,'1–2');
 const plan=await S.planFromScheme(store,customer,s.id,0,R.DEFAULT_SETTINGS);
 const saved=await store.getDoc(plan.id); assert.equal(saved.format,'eight44');
});
