"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), os = require("os"), path = require("path"), crypto = require("crypto");
const L = require("../license"), C = require("../contract"), sync = require("../sync");
const { Store } = require("../store"), { Model } = require("../model"), { createServer } = require("../server");
const now = Date.UTC(2026,11,25,7);
const binding = (tenant="school_a", extra={}) => ({ v:1, tenant_key:tenant, school_name:tenant==="school_a"?"School A":"School B", api_url:"https://cloud.example/api", sync_token:"a".repeat(48), operator_password:"operator-password-123", school_wide:true, device_id:7, download_id:"12345678-1234-1234-1234-123456789abc", issued_at:new Date(now).toISOString(), template_version:"1.0.0", ...extra });
const pkg = (tenant) => ({ package_format:1, ...(tenant?{tenant_key:tenant}:{}), assessment:{id:10,title:"Paper",exam_password:"Exam#2026",active_status:"Active",status:"approved",duration_minutes:30,desktop_only:false}, questions:[{id:101,question_text:"Question",question_type:"mcq",marks:1}], options:[{question_id:101,option_label:"A",option_text:"Answer"}], images:[], roster:[{id:1,username:"amina",name:"Amina",status:"active"}] });
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(),"doravo-binding-"));
const cleanup = (d) => fs.rmSync(d,{recursive:true,force:true});
const keys = () => { const k=crypto.generateKeyPairSync("ed25519"); return { seed:k.privateKey.export({type:"pkcs8",format:"der"}).subarray(-32).toString("hex"), pub:k.publicKey.export({type:"spki",format:"der"}).subarray(-32).toString("hex") }; };

test("signed executable configuration verifies, rejects tampering and refuses a second school",()=>{
  const k=keys(), b=binding(), e=L.sign(b,k.seed); assert.deepEqual(L.verify(e,k.pub),b); assert.throws(()=>L.verify({...e,signature:Buffer.alloc(64).toString("base64url")},k.pub),/signature/); const other=keys(); assert.throws(()=>L.verify(e,other.pub),/signature/); const raw=Buffer.from(JSON.stringify(e)); const exe=Buffer.concat([Buffer.from("MZ"),Buffer.alloc(120),raw,(()=>{const n=Buffer.alloc(8);n.writeBigUInt64BE(BigInt(raw.length));return n;})(),L.MAGIC]); assert.deepEqual(JSON.parse(L.read(exe)),e); assert.throws(()=>L.append(exe,e),/already configured/); assert.equal(L.read(Buffer.from("MZgeneric")),null);
});

test("Unicode school names are limited by characters, not UTF-16 code units",()=>{ const k=keys(), b=binding("school_a",{school_name:"🙂".repeat(200)}); assert.equal(L.verify(L.sign(b,k.seed),k.pub).school_name,b.school_name); assert.throws(()=>L.validate({...b,school_name:"🙂".repeat(201)}),/configuration/); });

test("configured store binds data, rejects another school and keeps credentials immutable",()=>{
  const d=temp(); try { const s=new Store(d,{binding:binding(),adminPassword:"operator-password-123",now:()=>now}); const m=new Model(s,{now:()=>now}); assert.throws(()=>m.import(pkg("school_b")),{code:"WRONG_SCHOOL"}); assert.throws(()=>m.import(pkg()),{code:"WRONG_SCHOOL"}); m.import(pkg("school_a")); assert.equal(m.paper(10).tenant_key,"school_a"); sync.config(s,{api:"https://cloud.example/api",tenant:"school_a",token:"a".repeat(48)},{signed:true}); assert.throws(()=>sync.config(s,{tenant:"school_b"}),{code:"WRONG_SCHOOL"}); assert.throws(()=>sync.config(s,{api:"https://evil.example/api"}),{code:"WRONG_SCHOOL"}); assert.throws(()=>sync.config(s,{token:"b".repeat(48)}),{code:"WRONG_SCHOOL"}); sync.config(s,{auto_sync:false}); assert.equal(s.state.config.auto_sync,false); assert.throws(()=>new Store(d,{binding:binding("school_b"),now:()=>now}),/belongs to school school_a/); const reopened=new Store(d,{now:()=>now}); assert.equal(reopened.binding.tenant_key,"school_a"); assert.throws(()=>new Model(reopened).import(pkg("school_b")),{code:"WRONG_SCHOOL"}); } finally { cleanup(d); }
});

test("whole-exam packages inherit and validate their school stamp",()=>{
  const root={tenant_key:"school_a",examination:{id:1,name:"Main"},subjects:[{session_id:2,package:pkg()}]}; const list=C.normalizePackage(root); assert.equal(list[0].tenant_key,"school_a"); assert.throws(()=>C.normalizePackage({...root,subjects:[{session_id:2,package:pkg("school_b")}]}),/different Doravo schools/);
});

test("configured HTTP exposes school identity but no token and rejects cross-school imports",async()=>{
  const d=temp(); const srv=createServer({dataDir:d,port:0,tls:false,host:"127.0.0.1",binding:binding(),autoSync:false,sweep:false,now:()=>now}); await srv.listen(); const base=`http://127.0.0.1:${srv.app.address().port}`; const call=async(url,body,token)=>{const r=await fetch(base+url,{method:body===undefined?"GET":"POST",headers:{"Content-Type":"application/json",...(token?{Authorization:`Bearer ${token}`}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:r.status,data:await r.json()};}; try { const school=await call("/api/school"); assert.equal(school.data.school.name,"School A"); assert.equal(school.data.school.key,"school_a"); const login=await call("/api/operator/login",{password:"operator-password-123"}); assert.equal(login.status,200); const token=login.data.token; const dash=await call("/api/operator/dashboard",undefined,token); assert.equal(dash.data.config.locked,true); assert.equal(dash.data.config.token,undefined); assert.equal((await call("/api/operator/import",pkg("school_b"),token)).status,403); assert.equal((await call("/api/operator/import",pkg("school_a"),token)).status,200); assert.equal((await call("/api/operator/config",{tenant:"school_b"},token)).status,403); } finally { await srv.close(); cleanup(d); }
});
