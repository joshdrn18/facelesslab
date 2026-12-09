import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = source.indexOf("async function processPublishQueueMessage(");
const end = source.indexOf("\nasync function processYouTubeStatusMessage", start);
assert.ok(start >= 0 && end > start);
for (const scenario of ["lost claim", "missing media", "provider timeout", "confirmed ID D1 failure"]) {
 test(scenario, async () => {
  const writes = [], queues = [];
  let calls = 0, firstStore = true;
  const run = new Function("getFreshSocialAccessToken", "updateProductionScheduleForPublishJob", "fetch", "FixedLengthStream", "console", "encoder", source.slice(start,end)+"\nreturn processPublishQueueMessage;")(
   async () => "mock-token", async () => {},
   async () => {
    calls++;
    if (scenario === "provider timeout") throw Error("network timed out");
    if (calls === 1) return {ok:true,headers:{get:()=>"mock-location"}};
    return {ok:true,json:async()=>({id:"mockVideo01"})};
   },
   function(){this.writable={};this.readable={};},
   {log(){},error(){}}, new TextEncoder()
  );
  const env = {
   DB:{prepare(sql){
    let args=[];
    const q={
     bind(...values){args=values;return q;},
     async first(){
      if(sql.startsWith("SELECT * FROM publish_jobs"))return{id:"j1",connection_id:"c1",user_id:"u1",backup_id:"b1",platform:"youtube",title:"Test",privacy:"private"};
      if(sql.startsWith("SELECT * FROM social_connections"))return{id:"c1"};
      throw Error("Unexpected select");
     },
     async run(){
      if(sql.includes("AND status='queued' AND provider_post_id IS NULL"))return{meta:{changes:scenario==="lost claim"?0:1}};
      if(scenario==="confirmed ID D1 failure"&&sql.includes("status='processing',provider_post_id=?")&&firstStore){firstStore=false;throw Error("Mock D1 write failure");}
      writes.push({sql,args});return{meta:{changes:1}};
     }
    };return q;
   }},
   MEDIA:{async get(){return scenario==="missing media"?null:{size:100,body:{pipeTo:async()=>{}}};}},
   JOBS:{async send(body){queues.push(body);}}
  };
  const action=()=>run({body:{job_id:"j1"}},env);
  if(scenario==="missing media")await assert.rejects(action,/Cloud backup not found/);
  else await action();
  const failed=writes.some(w=>w.sql.includes("SET status='failed'"));
  if(scenario==="lost claim"){assert.equal(calls,0);assert.equal(writes.length,0);}
  if(scenario==="missing media"){assert.equal(calls,0);assert.ok(failed);}
  if(scenario==="provider timeout"){
   assert.equal(calls,1);assert.equal(failed,false);
   assert.ok(writes.some(w=>w.args.some(v=>typeof v==="string"&&v.includes("outcome uncertain"))));
  }
  if(scenario==="confirmed ID D1 failure"){
   assert.equal(calls,2);assert.equal(failed,false);
   assert.ok(writes.some(w=>w.sql.includes("SET status='processing'")&&w.args[0]==="mockVideo01"));
   assert.ok(queues.some(q=>q.type==="check_youtube_status"));
  }
 });
}

for(const scenario of ["matching channel","wrong channel","wrong privacy","lost status claim"]){
 test("YouTube confirmation: "+scenario,async()=>{
  const begin=source.indexOf("async function processYouTubeStatusMessage("),finish=source.indexOf("async function processTikTokStatusMessage(",begin);
  assert.ok(begin>=0&&finish>begin);
  const writes=[],schedules=[];
  const run=new Function("getFreshSocialAccessToken","fetch","updateProductionScheduleForPublishJob",source.slice(begin,finish)+"\nreturn processYouTubeStatusMessage;")(
   async()=>"test-token",async(url,options)=>{
    assert.match(url,/part=status,processingDetails,snippet/);
    assert.ok(options.signal);
    return {ok:true,json:async()=>({items:[{id:"video123",status:{uploadStatus:"processed",privacyStatus:scenario==="wrong privacy"?"private":"public"},snippet:{channelId:scenario==="wrong channel"?"other":"channel-a"}}]})};
   },async(...args)=>schedules.push(args));
  const env={DB:{prepare(sql){let args=[];const q={bind(...v){args=v;return q;},async first(){if(sql.includes("publish_jobs"))return {id:"j",provider_post_id:"video123",privacy:"public",connection_id:"c",user_id:"u"};return {id:"c",platform_user_id:"channel-a"};},async run(){writes.push({sql,args});return {meta:{changes:scenario==="lost status claim"?0:1}};}};return q;}},JOBS:{async send(){throw Error("Unexpected dispatch");}}};
  await run({body:{job_id:"j"}},env);
  assert.equal(schedules.length,scenario==="matching channel"?1:0);
  const publication=writes.find(w=>w.sql.includes("SET status='published'"));
  if(scenario==="matching channel"||scenario==="lost status claim"){assert.ok(publication);assert.match(publication.sql,/status='processing' AND provider_post_id=\?/);}
  else {assert.equal(publication,undefined);assert.ok(writes.some(w=>w.sql.includes("error_message")));}
 });
}
