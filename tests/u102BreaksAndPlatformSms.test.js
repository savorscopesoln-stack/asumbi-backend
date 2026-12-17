const { suite, test, assert } = require('./helpers/tinytest');
const SCH = require('../utils/docShop/schedule');
const S = require('../utils/docShop/service');
const P = require('../services/passwordReset/platform');
const { platformSms } = require('../utils/signup/sms');
suite('u102BreaksAndPlatformSms.test.js');
const base = { weeks:3, perWeek:4, startWeek:1, startLesson:1, endWeek:3, endLesson:4,
  weekOneMonday:'2027-01-04', lessonDays:[0,1,1,4], doubleLessons:[] };
test('date-only breaks use each lesson weekday, including multiple on same day', () => {
  const o=SCH.makeSchedule({...base, breaks:[{basis:'date', label:'Midweek', startDate:'2027-01-12',endDate:'2027-01-12'}]});
  assert.equal(o.capacity,10);
  assert.equal(o.slots.filter(r=>r.break).length,1);
  assert.deepEqual(o.slots.filter(r=>r.week===2&&!r.break).map(r=>r.lesson),[1,4]);
  assert.match(o.slots.find(r=>r.break).break,/Midweek.*2027-01-12/);
});
test('lesson-only or both modes support first and last interrupted numbers', () => {
  const b={basis:'lesson',week:2,fromLesson:2,toWeek:2,toLesson:3,label:'Midweek'};
  const only=SCH.makeSchedule({...base,breaks:[b]}); assert.equal(only.capacity,10);
  const both=SCH.makeSchedule({...base,breaks:[{...b,basis:'both',startDate:'2027-01-12',endDate:'2027-01-12'}]});
  assert.equal(both.capacity,10); assert.match(both.slots.find(r=>r.break).break,/2027-01-12/);
  assert.throws(()=>SCH.makeSchedule({...base,breaks:[{...b,basis:'both',startDate:'2027-01-11',endDate:'2027-01-11'}]}), /different lessons/);
});
test('calendar validates Monday, ordered weekdays, overlapping breaks, and keeps zero-lesson date breaks labelled', () => {
  const b={basis:'date',label:'Holiday',startDate:'2027-01-06',endDate:'2027-01-06'};
  assert.equal(SCH.makeSchedule({...base,breaks:[b]}).capacity,12);
  assert.ok(SCH.makeSchedule({...base,breaks:[b]}).slots.some(r=>r.break && /Holiday/.test(r.break)));
  assert.throws(()=>SCH.makeSchedule({...base,weekOneMonday:'2027-01-05',breaks:[b]}),/Monday/);
  assert.throws(()=>SCH.makeSchedule({...base,lessonDays:[2,1,2,3],breaks:[b]}),/weekdays/);
  assert.throws(()=>SCH.makeSchedule({...base,breaks:[{...b,startDate:'2027-01-04',endDate:'2027-01-04'},{...b,startDate:'2027-01-04',endDate:'2027-01-04'}]}),/overlap/);
});
test('date-based breaks reach generated blank schemes and respect start and end lesson', () => {
  const o=S.buildScheme('eight44',{...base,lessonsPerWeek:4,blank:true, startLesson:2,endWeek:2,endLesson:3,
    breaks:[{basis:'date',label:'Exam',startDate:'2027-01-12',endDate:'2027-01-12'}]});
  assert.equal(o.out.capacity,4); assert.ok(o.out.rows.some(x=>x.break && /Exam/.test(x.break)));
});
test('server credentials are selected as a pair, never mixed with stored Finance keys or silently replaced', () => {
  const e={DORAVO_SMS_USERNAME:' sandbox ',DORAVO_SMS_API_KEY:' key123 ',DORAVO_SMS_SANDBOX:'true'};
  const s={smsCredentialSource:'server',atUsername:'old',atApiKey:'oldkey'};
  const cfg=P.toCfg(s,e).sms; assert.equal(cfg.atUsername,'sandbox'); assert.equal(cfg.atApiKey,'key123'); assert.equal(cfg.atSandbox,true); assert.equal(cfg.fromServer,true);
  assert.equal(P.toCfg(s,{DORAVO_SMS_USERNAME:'x'}).sms,null);
  assert.equal(P.toCfg({smsCredentialSource:'finance'},e).sms,null);
  assert.equal(P.toCfg({atUsername:'old',atApiKey:'oldkey'},e).sms.atApiKey,'oldkey');
  const view=P.view(s); assert.ok(!JSON.stringify(view).includes('oldkey'));
  const c=P.clean({smsCredentialSource:'server',demoSmsOn:false,billingSmsOn:false},{}); assert.deepEqual(c.problems,[]); assert.equal(c.value.demoSmsOn,false); assert.equal(c.value.billingSmsOn,false);
});
test('demo and billing Finance switches gate sends independently and use selected environment', async () => {
  const calls=[], env={DORAVO_SMS_USERNAME:'sandbox',DORAVO_SMS_API_KEY:'TEST-KEY',DORAVO_SMS_SANDBOX:'true'};
  const channels={normalizePhone:x=>x, sendSmsWith:async x=>{calls.push(x); return {ok:true};}};
  const mk=(category,settings)=>platformSms(env,{channels,category,getSettings:async()=>settings});
  let x=await mk('demo',{smsCredentialSource:'server',demoSmsOn:false}).send('0712345678','hello'); assert.equal(x.skipped,true);
  x=await mk('billing',{smsCredentialSource:'server',billingSmsOn:true}).send('0712345678','hello'); assert.equal(x.ok,true); assert.equal(calls.length,1); assert.equal(calls[0].cfg.atApiKey,'TEST-KEY');
  x=await mk('billing',{smsCredentialSource:'server',billingSmsOn:false}).send('0712345678','hello'); assert.equal(x.skipped,true);
  x=await platformSms(env,{channels,category:'demo',getSettings:async()=>{throw Error('offline');}}).send('0712345678','hello'); assert.equal(x.skipped,true);
});
test('automatic mode preserves the original environment account for demo messages', async () => {
  const sent=[]; const env={DORAVO_SMS_USERNAME:'env-user',DORAVO_SMS_API_KEY:'env-key'};
  const sms=platformSms(env,{category:'demo',getSettings:async()=>({smsCredentialSource:'auto',atUsername:'finance',atApiKey:'stored'}),channels:{normalizePhone:x=>x,sendSmsWith:async x=>{sent.push(x);return {ok:true}}}});
  assert.equal(await sms.ready(),true); assert.equal((await sms.send('0712345678','Hi')).ok,true); assert.equal(sent[0].cfg.atApiKey,'env-key');
});
test('AT sender validates environment, sends the chosen key and redacts provider errors', () => {
  // The suite runs tests concurrently; isolate the fetch mock from unrelated HTTP tests.
  const { spawnSync }=require('child_process');
  const script = `
    const assert=require('assert'), nc=require('./services/notificationChannels');
    (async()=>{
      let calls=[];
      global.fetch=async (url,opts)=>{calls.push({url,opts});return {ok:false,status:401,text:async()=> 'bad SECRETKEY'};};
      let r=await nc.atSendRaw({to:'+254712345678',message:'Hi',cfg:{atUsername:'sandbox',atApiKey:'SECRETKEY',atSandbox:true}});
      assert.equal(r.ok,false); assert.match(r.reason,/sandbox/); assert.ok(!r.reason.includes('SECRETKEY'));
      assert.ok(calls[0].url.includes('api.sandbox.africastalking.com')); assert.equal(calls[0].opts.headers.apiKey,'SECRETKEY');
      r=await nc.atSendRaw({to:'+254712345678',message:'Hi',cfg:{atUsername:'sandbox',atApiKey:'SECRETKEY',atSandbox:false}});
      assert.match(r.reason,/sandbox/); assert.equal(calls.length,1);
      global.fetch=async()=>({ok:false,status:500,text:async()=> 'provider echoed SECRETKEY'});
      r=await nc.atSendRaw({to:'+254712345678',message:'Hi',cfg:{atUsername:'live',atApiKey:'SECRETKEY',atSandbox:false}});
      assert.ok(!r.reason.includes('SECRETKEY')); assert.match(r.reason,/redacted/);
    })().catch(e=>{console.error(e);process.exit(1)});`;
  const result=spawnSync(process.execPath,['-e',script],{cwd:require('path').resolve(__dirname,'..'),encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
});
