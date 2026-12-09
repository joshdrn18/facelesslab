import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const source=readFileSync(new URL("../src/index.js",import.meta.url),"utf8");
const start=source.indexOf("const TEXT_PROVIDER_ALLOWED_ORIGIN");
const end=source.indexOf("async function callAiProvider",start);
assert.ok(start>=0&&end>start);
const make=call=>new Function("callAiProvider",source.slice(start,end)+"\nreturn {getTextProviderRegistry,providerSnapshot,runTextProvider,reserveTextRequest,writeProviderHealth,textBudgetPreflight};")(call);
const base={AI_API_KEY:"dummy",AI_BASE_URL:"https://api.groq.com/openai/v1",AI_MODEL:"openai/gpt-oss-20b"};
const fallback={AI_FALLBACK_API_KEY:"dummy",AI_FALLBACK_BASE_URL:base.AI_BASE_URL,AI_FALLBACK_MODEL:base.AI_MODEL};
function dbEnv(){
 const sql=new DatabaseSync(":memory:");
 sql.exec(readFileSync(new URL("../migrations/0010_text_provider_safety.sql",import.meta.url),"utf8"));
 return {...base,DB:{prepare(query){let args=[];const stmt=sql.prepare(query);const wrapper={
 bind(...values){args=values;return wrapper;},
 async first(){return stmt.get(...args)||null;},
 async run(){return {meta:{changes:Number(stmt.run(...args).changes)}};}
 };return wrapper;}},close:()=>sql.close()};
}
test("explicit endpoint and model policy",()=>{
 const {getTextProviderRegistry:r}=make(async()=>{});
 assert.equal(r(base)[0].state,"eligible");
 assert.equal(r({...base,AI_BASE_URL:undefined})[0].state,"not_configured");
 for(const endpoint of ["https://api.openai.com/v1","https://api.groq.com.example.org/openai/v1","http://api.groq.com/openai/v1","https://api.groq.com/openai/v1?x=1","https://user:pass@api.groq.com/openai/v1"]){
  assert.equal(r({...base,AI_BASE_URL:endpoint})[0].state,"blocked_endpoint");
 }
 assert.equal(r({...base,AI_MODEL:"unknown"})[0].state,"blocked_model");
 assert.equal(r({...base,...fallback})[1].state,"disabled");
 assert.equal(r({...base,...fallback,AI_FALLBACK_ENABLED:"true"})[1].state,"eligible");
});
test("health persists across independent engine instances, credentials omitted",async()=>{
 const env=dbEnv();
 try {
  const x=make(async()=>({ok:true}));
  await x.runTextProvider(env,x.getTextProviderRegistry(env)[0],"test");
  const y=make(async()=>{throw Error("No live request permitted");});
  const snapshot=await y.providerSnapshot(env);
  assert.equal(snapshot[0].health,"healthy");
  assert.ok(!JSON.stringify(snapshot).includes("dummy"));
 }finally{env.close();}
});
test("rate limit is sanitized and persistent cooldown blocks repeat call",async()=>{
 const env=dbEnv();
 let calls=0;
 try{
  const fail=async()=>{calls++;const e=Error("sensitive provider response");e.status=429;throw e;};
  const x=make(fail),y=make(fail),p=x.getTextProviderRegistry(env)[0];
  await assert.rejects(x.runTextProvider(env,p,"test"),e=>e.status===429&&!e.message.includes("sensitive"));
  await assert.rejects(y.runTextProvider(env,p,"test"),{code:"TEXT_PROVIDER_COOLDOWN",status:429});
  assert.equal(calls,1);
  assert.equal((await y.providerSnapshot(env))[0].health,"cooldown");
  await y.writeProviderHealth(env,"primary:"+base.AI_MODEL,"healthy",Date.now()+10,0,200);
  assert.equal((await y.providerSnapshot(env))[0].health,"cooldown");
 }finally{env.close();}
});
test("real SQL reservation enforces request cap",async()=>{
 const env=dbEnv();try{
  const x=make(async()=>{});
  const results=await Promise.allSettled(Array.from({length:35},()=>x.reserveTextRequest(env,1000)));
  assert.equal(results.filter(r=>r.status==="fulfilled").length,30);
  assert.equal(results.filter(r=>r.status==="rejected"&&r.reason.code==="TEXT_DAILY_BUDGET_STOP").length,5);
 }finally{env.close();}
});
test("real SQL reservation enforces completion token cap independently",async()=>{
 const env=dbEnv();try{
  const x=make(async()=>{});
  for(let i=0;i<15;i++)await x.reserveTextRequest(env,6000);
  await assert.rejects(x.reserveTextRequest(env,1),{code:"TEXT_DAILY_BUDGET_STOP"});
 }finally{env.close();}
});

test("failover only permits explicitly transient provider HTTP errors",async()=>{
 const {textFailureDisposition}=await import("../src/index.js");
 for(const status of [500,502,503,504])assert.equal(textFailureDisposition({code:"TEXT_PROVIDER_FAILED",status}),"transient");
 for(const status of [401,402,403,429])assert.equal(textFailureDisposition({code:"TEXT_PROVIDER_FAILED",status}),"stop");
 for(const code of ["TEXT_DAILY_BUDGET_STOP","SCRIPT_QUALITY_REJECTED","TEXT_PROVIDER_NOT_ELIGIBLE"])assert.equal(textFailureDisposition({code,status:503}),"stop");
 assert.equal(textFailureDisposition({code:"TEXT_PROVIDER_FAILED",status:0}),"review");
 assert.equal(textFailureDisposition(new Error("database error")),"review");
 assert.equal(textFailureDisposition({code:"TEXT_PROVIDER_FAILED",status:400}),"review");
});
test("atomic script claim rejects duplicates, wrong owners, stages and terminal states",async()=>{
 const {claimScriptGeneration}=await import("../src/index.js");
 const db=new DatabaseSync(":memory:");
 try{
  db.exec("CREATE TABLE generations(id TEXT PRIMARY KEY,user_id TEXT,stage TEXT,status TEXT,updated_at INTEGER); INSERT INTO generations VALUES ('g1','u1','script','queued',0),('g2','u1','voice','queued',0),('g3','u1','script','completed',0)");
  const env={DB:{prepare(sql){const stmt=db.prepare(sql);return {bind(...args){return {async run(){return {meta:{changes:Number(stmt.run(...args).changes)}};}};}};}}};
  assert.equal(await claimScriptGeneration(env,"g1","u2"),false);
  assert.equal(await claimScriptGeneration(env,"g2","u1"),false);
  assert.equal(await claimScriptGeneration(env,"g3","u1"),false);
  assert.deepEqual(await Promise.all([claimScriptGeneration(env,"g1","u1"),claimScriptGeneration(env,"g1","u1")]),[true,false]);
  assert.equal(db.prepare("SELECT status FROM generations WHERE id='g1'").get().status,"processing");
 }finally{db.close();}
});

test("budget preflight prevents a model call when the daily token allowance is insufficient",async()=>{
 const env=dbEnv();let calls=0;try{
  const x=make(async()=>{calls++;return {ok:true};});
  const initial=await x.textBudgetPreflight(env);
  assert.equal(initial.allowed,true);assert.equal(initial.remaining_tokens,90000);
  for(let i=0;i<14;i++)await x.reserveTextRequest(env,6000);
  await x.reserveTextRequest(env,3000);
  const before=await x.textBudgetPreflight(env);
  assert.equal(before.remaining_tokens,3000);assert.equal(before.allowed,false);
  await assert.rejects(x.runTextProvider(env,x.getTextProviderRegistry(env)[0],"test"),{code:"TEXT_DAILY_BUDGET_STOP"});
  assert.equal(calls,0);
  assert.deepEqual(await x.textBudgetPreflight(env),before);
 }finally{env.close();}
});
