"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("module");
const { currentTenant } = require("../utils/uploadPaths");
const state = { receipts: new Map(), submissions: [], answers: [], evidence: [], events: [], logs: [], sessions: new Map(), photos: [], marking: [], linked: [] };
const assessment = { id:10,title:"LAN Mathematics",subject:"Mathematics",class_id:1,duration_minutes:60,exam_password:"secret",status:"approved",active_status:"Active",require_camera:false,require_screen_share:true,require_fullscreen:false,lock_on_violations:true };
const questions = [{id:101,question_text:"Pick",question_type:"mcq",marks:2,correct_answer:"B"},{id:102,question_text:"Explain",question_type:"descriptive",marks:8,correct_answer:null}];
const png = "data:image/png;base64,iVBORw0KGgo=";
const key = (device,aid,batch) => `${device}:${aid}:${batch}`;
function query(q,p={}) { const s=q.replace(/\s+/g," ").trim(); const result=(recordset=[])=>({recordset,recordsets:[recordset],rowsAffected:[recordset.length]});
  if(s.includes("sp_getapplock")) return result();
  if(s.includes("FROM e_assessment_sync_device_assessments") && s.startsWith("SELECT 1")) return result([1,10,11].includes(p.assessment_id || p.aid) && (p.device_id || p.device)===7?[{x:1}]:[]);
  if(s.startsWith("SELECT 1 FROM e_assessments WHERE id")) return result([10,11,12].includes(p.aid)?[{x:1}]:[]);
  if(s.startsWith("SELECT * FROM e_assessments")) return result([10,11,12].includes(p.id)?[{...assessment,id:p.id}]:[]);
  if(s.startsWith("SELECT id, title, active_status, status FROM e_assessments")) return result([10,11,12].map((id)=>({id,title:`Paper ${id}`,active_status:"Active",status:"approved"})));
  if(s.startsWith("SELECT name FROM Classes")) return result([{name:"Form 3A"}]);
  if(s.startsWith("SELECT TOP 1 ess.id, ess.main_examination_id")) return result(state.linked);
  if(s.startsWith("SELECT file_name, data FROM e_assessment_seb_configs")) return result();
  if(s.startsWith("SELECT id, question_text, question_type, marks, time_limit")) return result(questions);
  if(s.startsWith("SELECT question_id, option_label, option_text")) return result([{question_id:101,option_label:"A",option_text:"3"},{question_id:101,option_label:"B",option_text:"4"}]);
  if(s.startsWith("SELECT id, question_id, image_url, sort_order")) return result([{id:1,question_id:101,image_url:png,sort_order:0}]);
  if(s.startsWith("SELECT DISTINCT st.id")) return result([{id:1,username:"amina",name:"Amina",status:"active"}]);
  if(s.startsWith("SELECT student_id FROM e_assessment_allowed_students")) return result([{student_id:1}]);
  if(s.startsWith("SELECT student_id FROM e_assessment_blocked_students") || s.startsWith("SELECT student_id FROM e_assessment_submissions")) return result();
  if(s.startsWith("SELECT student_id, resit_allowed, attempt_no, resit_policy, status")) return result([]);
  if(s.startsWith("SELECT payload_hash, inserted_count FROM e_assessment_sync_receipts")) { const r=state.receipts.get(key(p.device,p.aid,p.batch));return result(r?[r]:[]); }
  if(s.startsWith("INSERT INTO e_assessment_sync_receipts")) { state.receipts.set(key(p.device,p.aid,p.batch),{payload_hash:p.hash,inserted_count:p.n});return result(); }
  if(s.startsWith("SELECT id, correct_answer, marks, question_type")) return result(questions);
  if(s.startsWith("SELECT TOP 1 id FROM e_assessment_submissions WHERE sync_batch_id")) return result(state.submissions.filter((x)=>x.batch===p.batch&&x.aid===p.aid).map((x)=>({id:x.id})));
  if(s.startsWith("SELECT TOP 1 id, sync_batch_id FROM e_assessment_submissions")) return result(state.submissions.filter((x)=>x.aid===p.aid&&x.sid===p.sid).slice(-1));
  if(s.startsWith("SELECT id FROM Students")) return result(p.sid===1?[{id:1}]:[]);
  if(s.startsWith("SELECT TOP 1 id, token, status, resit_allowed")) { const r=state.sessions.get(`${p.aid}:${p.sid}`);return result(r?[r]:[]); }
  if(s.startsWith("INSERT INTO e_assessment_exam_sessions")) { const r={id:state.sessions.size+1,token:p.token,status:p.status,resit_allowed:false,attempt_no:1,resit_policy:"replace"};state.sessions.set(`${p.aid}:${p.sid}`,r);return result([r]); }
  if(s.startsWith("INSERT INTO e_assessment_submissions")) { const id=state.submissions.length+1;state.submissions.push({id,aid:p.aid,sid:p.sid,batch:p.batch});return result([{id}]); }
  if(s.startsWith("INSERT INTO e_assessment_answers")) { state.answers.push({...p});return result(); }
  if(s.startsWith("SELECT ISNULL(SUM(marks_awarded)")) return result([{total:2}]);
  if(s.startsWith("UPDATE e_assessment_submissions SET score")) return result();
  if(s.startsWith("UPDATE e_assessment_exam_sessions SET status")) return result();
  if(s.startsWith("SELECT 1 AS x FROM e_assessment_sync_evidence")) return result(state.evidence.some((x)=>x.id===p.id)?[{x:1}]:[]);
  if(s.startsWith("SELECT id, question_text FROM e_assessment_questions")) return result(questions.filter((x)=>x.id===p.qid));
  if(s.startsWith("INSERT INTO e_assessment_violation_photos")) { state.evidence.push({...p});return result(); }
  if(s.startsWith("INSERT INTO e_assessment_sync_evidence")) return result();
  if(s.startsWith("SELECT 1 AS x FROM e_assessment_sync_events")) return result(state.events.includes(p.key)?[{x:1}]:[]);
  if(s.startsWith("INSERT INTO e_assessment_sync_events")) { state.events.push(p.key);return result(); }
  if(s.startsWith("INSERT INTO e_assessment_activity_log") || s.startsWith("INSERT INTO e_assessment_sync_logs") || s.startsWith("UPDATE e_assessment_sync_devices")) return result();
  throw new Error(`Unhandled SQL: ${s}`);
}
class Request { constructor(){this.p={};} input(k,t,v){this.p[k]=v;return this;} async query(q){return query(q,this.p);} }
class Transaction { async begin(){} async commit(){} async rollback(){} }
const type=()=>({});const fakeSql={Int:type,NVarChar:type,Char:type,Bit:type,DateTime:type,MAX:6,Request,Transaction};
const original=Module._load;
Module._load=function(id,parent,isMain){if(id==="mssql")return fakeSql;if(id.endsWith("/syncDeviceAuth"))return {hashToken:(v)=>require("crypto").createHash("sha256").update(String(v)).digest("hex")};if(id.endsWith("/questionSplit"))return {applyRulesToSubmission:async(_,id)=>state.marking.push(["split",id])};if(id.endsWith("/eaSetterMarking"))return {allocateToSetter:async(_,v)=>state.marking.push(["setter",v.submissionId])};if(id.endsWith("/violationPhotoUpload"))return {saveViolationPhoto:(v)=>{const t=currentTenant();state.photos.push([t,v]);return `${t}-${state.photos.length}.png`;},violationPhotoUrlFor:(f)=>`/uploads/${currentTenant()}/violation-photos/${f}`};return original.call(this,id,parent,isMain);};
const controller=require("../controllers/syncController");
const cloud=require("../utils/lanSyncPush");
const pool={request:()=>new Request()};
const res=()=>({statusCode:200,status(n){this.statusCode=n;return this;},json(v){this.value=v;return this;}});
const req=(body)=>({pool,tenant:"school",syncDevice:{id:7},body,params:{assessmentId:10}});

test("cloud pull preserves package v1, security flags, roster and embedded media",async()=>{const r=res();await controller.pullPackage(req(),r);assert.equal(r.statusCode,200);assert.equal(r.value.package.package_format,1);assert.equal(r.value.package.tenant_key,"school");assert.equal(r.value.package.assessment.require_camera,false);assert.equal(r.value.package.assessment.require_screen_share,true);assert.equal(r.value.package.assessment.require_fullscreen,false);assert.equal(r.value.package.roster[0].is_allowed,true);assert.equal(r.value.package.images[0].id,1);assert.equal(r.value.package.images[0].src,png);state.linked=[{id:50,main_examination_id:5,main_exam_name:"Main exam",start_time:"2026-12-25T10:00:00.000Z",end_time:"2026-12-25T11:00:00.000Z",duration_minutes:60,venue:"Hall",instructions:"Write index",status:"scheduled"}];const linked=res();await controller.pullPackage(req(),linked);assert.equal(linked.value.package.session.id,50);assert.equal(linked.value.package.assessment.main_exam_name,"Main exam");state.linked=[];});

test("cloud push is transactional, idempotent, scoped and stores tenant evidence",async()=>{const body={assessment_id:10,batch_id:"batch-1",submissions:[{student_id:1,submitted_at:"2026-12-25T07:00:00Z",answers:[{question_id:101,selected_answer:"B"},{question_id:102,essay_answer:"My explanation"}],events:[{id:"12345678-1234-1234-1234-123456789abc",type:"note",detail:"LAN"}]}],evidence:[{id:"a".repeat(40),student_id:1,image:png,reason:"Camera",question_id:101}]};const r=res();await cloud.pushResults(req(body),r);assert.equal(r.statusCode,200);assert.equal(r.value.inserted,1);assert.equal(r.value.evidence_inserted,1);assert.equal(state.answers.find((x)=>x.question_id===102).essay_answer,"My explanation");assert.equal(state.photos[0][0],"school");assert.ok(state.evidence[0].photo.startsWith("/uploads/school/"));assert.deepEqual(state.marking,[["split",1],["setter",1]]);const dup=res();await cloud.pushResults(req(body),dup);assert.equal(dup.value.duplicate,true);assert.equal(state.submissions.length,1);const changed=res();await cloud.pushResults(req({...body,submissions:[]}),changed);assert.equal(changed.statusCode,409);const second=res();await cloud.pushResults(req({...body,assessment_id:11}),second);assert.equal(second.statusCode,200);assert.equal(second.value.inserted,1);assert.equal(state.submissions.length,2);});

test("cloud push refuses an unassigned assessment and malformed batch IDs",async()=>{const r=res();await cloud.pushResults(req({assessment_id:99,batch_id:"bad",submissions:[]}),r);assert.equal(r.statusCode,403);const x=res();await cloud.pushResults(req({assessment_id:10,batch_id:"bad batch",submissions:[]}),x);assert.equal(x.statusCode,400);});

test("school-wide Windows devices pull all own papers but never another tenant database",async()=>{const r=res();const q={...req(),syncDevice:{id:7,school_server:1},params:{assessmentId:12}};await controller.pullPackage(q,r);assert.equal(r.statusCode,200);assert.equal(r.value.package.tenant_key,"school");const list=res();await controller.getMyAssessments(q,list);assert.equal(list.value.school_wide,true);assert.equal(list.value.assessments.length,3);const push=res();await cloud.pushResults({...req({assessment_id:12,batch_id:"school-wide",submissions:[]}),syncDevice:{id:7,school_server:1}},push);assert.equal(push.statusCode,200);const wrong=res();await cloud.pushResults({...req({assessment_id:99,batch_id:"wrong-school",submissions:[]}),syncDevice:{id:7,school_server:1}},wrong);assert.equal(wrong.statusCode,403);});
