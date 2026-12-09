import test from 'node:test';
import assert from 'node:assert/strict';
import {runLearningCollection} from '../scripts/weekly-learning-collector.mjs';
const id='11111111-1111-4111-8111-111111111111',channel={id,platform:'youtube',status:'active',scopes:'https://www.googleapis.com/auth/yt-analytics.readonly'};
const fake=({channels=[channel],due=true,available=true,persisted=true}={})=>{
 const calls=[];let collected=false;
 return {calls,api:async(path,method='GET')=>{
  calls.push({path,method});
  if(path==='/api/publishing/connections')return {connections:channels};
  if(path.startsWith('/api/content/learning?'))return {learning_cycle:{profile:'learning-cycle-v2',due,next_review_at:'2026-12-16T00:00:00Z'},snapshots:collected&&persisted?[{id:'saved',range_days:28}]:[],adaptive_strategy:{available:true}};
  if(path.startsWith('/api/publishing/youtube/learning-snapshot?')&&method==='POST'){collected=true;return {performance_learning:{available,eligible_videos:3},learning_snapshot:{id:'saved',observed_at:1234,created:true}};}
  throw Error('Unexpected request');
 }};
};
test('disabled collection and retried runs never call any endpoint',async()=>{
 const f=fake();
 assert.equal((await runLearningCollection(f.api,{dryRun:false})).status,'disabled');
 assert.equal((await runLearningCollection(f.api,{enabled:true,dryRun:false,attempt:2})).status,'retry_blocked');
 assert.equal(f.calls.length,0);
});
test('dry run checks readiness without provider collection or writes',async()=>{
 const f=fake();
 assert.equal((await runLearningCollection(f.api)).status,'ready_for_collection');
 assert.ok(f.calls.every(c=>c.method==='GET'));
});
test('one due eligible channel can collect once and confirm saved snapshot',async()=>{
 const f=fake();
 const r=await runLearningCollection(f.api,{enabled:true,dryRun:false});
 assert.equal(r.status,'collected');assert.equal(r.noPublishing,true);
 assert.equal(f.calls.filter(c=>c.method==='POST').length,1);
});
test('not due, missing scopes, or multiple active channels block collection',async()=>{
 for(const [config,status] of [[{due:false},'not_due'],[{channels:[{...channel,scopes:''}]},'analytics_permission_missing'],[{channels:[channel,{...channel,id:'22222222-2222-4222-8222-222222222222'}]},'requires_one_active_channel']]){
  const f=fake(config);assert.equal((await runLearningCollection(f.api,{enabled:true,dryRun:false})).status,status);assert.ok(f.calls.every(c=>c.method==='GET'));
 }
});
test('insufficient evidence does not cause retries; unconfirmed persistence fails closed',async()=>{
 const f=fake({available:false});assert.equal((await runLearningCollection(f.api,{enabled:true,dryRun:false})).status,'insufficient_evidence');assert.equal(f.calls.filter(c=>c.method==='POST').length,1);
 const g=fake({persisted:false});await assert.rejects(()=>runLearningCollection(g.api,{enabled:true,dryRun:false}),/readback not confirmed/);assert.equal(g.calls.filter(c=>c.method==='POST').length,1);
});
