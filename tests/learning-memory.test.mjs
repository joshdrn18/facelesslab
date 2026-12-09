import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { learningWeeklyReport,learningHistoryComparison,adaptiveLearningStrategy,learningCycleStatus,saveLearningSnapshot } from '../src/index.js';
const now=Date.parse('2026-12-08T04:00:00Z'),observed_at=now/1000;
const report={available:true,eligible_videos:3,median_average_view_percentage:85,experiments:[]};
function dbAdapter(db){return {prepare(sql){const stmt=db.prepare(sql);let args=[];const q={bind(...v){args=v;return q;},async run(){return {meta:{changes:Number(stmt.run(...args).changes)}};},async first(){return stmt.get(...args)||null;}};return q;}};}
test('weekly summary selects recent 28-day snapshot and labels its actual reporting window',()=>{
 const row={range_days:28,start_date:'2026-11-10',end_date:'2026-12-07',observed_at,report_json:JSON.stringify(report)};
 const x=learningWeeklyReport([row],now);
 assert.equal(x.available,true);assert.equal(x.median_average_view_percentage,85);
 assert.match(x.note,/not a seven-day performance measurement/);
 assert.equal(learningWeeklyReport([{...row,observed_at:observed_at-8*86400}],now).available,false);
 assert.equal(learningWeeklyReport([{...row,range_days:7}],now).available,false);
});
test('snapshot persistence deduplicates the same owner/channel/window without overwriting evidence',async()=>{
 const db=new DatabaseSync(':memory:');
 try{
 db.exec("CREATE TABLE users(id TEXT PRIMARY KEY); CREATE TABLE social_connections(id TEXT PRIMARY KEY); INSERT INTO users VALUES ('u1'),('u2'); INSERT INTO social_connections VALUES ('c1'),('c2');");
 db.exec(readFileSync(new URL('../migrations/0014_learning_memory.sql',import.meta.url),'utf8'));
 const env={DB:dbAdapter(db)},input={userId:'u1',connectionId:'c1',days:28,startDate:'2026-11-10',endDate:'2026-12-07',report,now};
 const first=await saveLearningSnapshot(env,input),again=await saveLearningSnapshot(env,{...input,report:{...report,median_average_view_percentage:20}});
 assert.equal(first.created,true);assert.equal(again.created,false);assert.equal(first.id,again.id);
 assert.equal(JSON.parse(db.prepare('SELECT report_json FROM learning_snapshots WHERE id=?').get(first.id).report_json).median_average_view_percentage,85);
 assert.equal((await saveLearningSnapshot(env,{...input,userId:'u2',connectionId:'c2'})).created,true);
 assert.equal(await saveLearningSnapshot(env,{...input,report:{available:false}}),null);
 const insert=db.prepare("INSERT INTO learning_experiments(id,user_id,snapshot_id,proposal_index,proposal_json) VALUES (?,?,?,?,?)");
 insert.run('e1','u1',first.id,0,'{}');
 assert.throws(()=>insert.run('e2','u1',first.id,0,'{}'));
 }finally{db.close();}
});

const observation=(start_date,end_date,observed_at,values)=>({range_days:28,start_date,end_date,observed_at,report_json:JSON.stringify({available:true,videos:values.map(([video_id,average_view_percentage,engaged_views=200])=>({video_id,average_view_percentage,engaged_views}))})});
const recent=observation('2026-11-10','2026-12-07',now/1000,[['a',110],['b',88],['c',70],['d',90]]);
const previous=observation('2026-10-13','2026-11-09',Date.parse('2026-11-10T04:00:00Z')/1000,[['a',100],['b',80],['c',80],['e',90]]);
test('learning history compares shared videos over distinct 28-day windows only',()=>{
 const x=learningHistoryComparison([previous,recent],now);
 assert.equal(x.available,true);
 assert.equal(x.shared_videos,3);
 assert.equal(x.median_paired_delta_percentage_points,8);
 assert.equal(x.direction,'higher');
 assert.equal(x.review_only,true);
 assert.match(x.limitations,/Not a causal experiment/);
});
test('overlap, sparse evidence, stale observations and duplicated IDs do not authorize learning conclusions',()=>{
 const overlap=observation('2026-11-09','2026-12-06',Date.parse('2026-12-07T04:00:00Z')/1000,[['a',100],['b',80],['c',80]]);
 const sparse=observation('2026-10-13','2026-11-09',previous.observed_at,[['a',100],['b',80],['c',80,99],['d',80],['d',80]]);
 assert.equal(learningHistoryComparison([recent,overlap],now).available,false);
 assert.equal(learningHistoryComparison([recent,sparse],now).available,false);
 assert.equal(learningHistoryComparison([recent,previous],now+8*86400000).available,false);
 assert.equal(learningHistoryComparison([{...recent,end_date:'2026-11-31'},previous],now).available,false);
});

const adaptiveRows=()=>Array.from({length:6},(_,i)=>({video_id:'v'+i,title:'Original '+i,engaged_views:200,average_view_percentage:80+i*4,average_view_duration:28,duration_seconds:i<3?28:46}));
const adaptiveSnapshot=(overrides={})=>({id:'snapshot1',range_days:28,start_date:'2026-11-10',end_date:'2026-12-07',observed_at:now/1000,report_json:JSON.stringify({available:true,videos:adaptiveRows()}),...overrides});
test('adaptive strategy derives review-only experiments from fresh eligible evidence',()=>{
 const r=adaptiveLearningStrategy([adaptiveSnapshot()],[],now);
 assert.equal(r.available,true);
 assert.equal(r.automatic_changes,false);
 assert.equal(r.next_action,'review_proposed_experiment');
 assert.ok(r.recommendations.some(x=>x.factor==='duration'));
 assert.ok(r.recommendations.some(x=>x.factor==='hook'));
 assert.ok(r.recommendations.every(x=>x.plan.review_only&&!x.plan.reserved));
});
test('adaptive strategy prioritizes pending reviews and rejects stale or invalid data',()=>{
 const r=adaptiveLearningStrategy([adaptiveSnapshot()],[{status:'planned'}],now);
 assert.equal(r.next_action,'review_existing_experiments');
 assert.deepEqual(r.recommendations,[]);
 assert.equal(adaptiveLearningStrategy([adaptiveSnapshot()],[],now+8*86400000).available,false);
 assert.equal(adaptiveLearningStrategy([adaptiveSnapshot({report_json:'{invalid'})],[],now).available,false);
 assert.equal(adaptiveLearningStrategy([adaptiveSnapshot({report_json:JSON.stringify({available:true,videos:Array(6).fill(adaptiveRows()[0])})})],[],now).available,false);
 assert.equal(adaptiveLearningStrategy([adaptiveSnapshot({observed_at:now/1000-86400})],[],now).available,false);
});
test('learning cycle exposes exact weekly due state without collecting provider data',()=>{
 assert.equal(learningCycleStatus([],now).due,true);
 const row=adaptiveSnapshot();
 const r=learningCycleStatus([row],now);
 assert.equal(r.due,false);
 assert.equal(r.automatic_collection_enabled,false);
 assert.equal(r.next_review_at,new Date(now+7*86400000).toISOString());
 assert.equal(learningCycleStatus([row],now+7*86400000).due,true);
 assert.equal(learningCycleStatus([{...row,observed_at:now/1000+1}],now).due,true);
});

test('weekly growth recomputes actual evidence and reports paired watch guardrail',()=>{
 const rows=adaptiveRows();
 const current=adaptiveSnapshot({report_json:JSON.stringify({available:true,eligible_videos:999,median_average_view_percentage:999,videos:rows})});
 const prior=adaptiveSnapshot({start_date:'2026-10-13',end_date:'2026-11-09',observed_at:previous.observed_at,report_json:JSON.stringify({available:true,videos:rows.map(v=>({...v,average_view_percentage:v.average_view_percentage+10,average_view_duration:v.average_view_duration+4}))})});
 const x=learningWeeklyReport([current,prior],now).growth_intelligence;
 assert.equal(x.available,true);assert.equal(x.eligible_videos,6);assert.equal(x.median_view_percentage,90);
 assert.equal(x.median_watch_seconds,28);assert.equal(x.review_window_days,28);
 assert.equal(x.trend.available,true);assert.equal(x.trend.median_retention_change_pp,-10);
 assert.equal(x.trend.watch_guardrail.median_paired_watch_seconds,-4);
 assert.ok(x.review_focus.includes('review_opening_and_pacing'));assert.ok(x.review_focus.includes('review_watch_time'));
 assert.equal(x.automatic_changes,false);
 const missing=learningWeeklyReport([current],now).growth_intelligence;
 assert.equal(missing.trend.available,false);assert.ok(missing.review_focus.includes('collect_comparable_history'));
});
test('weekly growth refuses incomplete, duplicate, legacy or misaligned evidence',()=>{
 const current=adaptiveSnapshot();
 const legacy={...current,report_json:JSON.stringify(report)};
 assert.equal(learningWeeklyReport([legacy],now).growth_intelligence.available,false);
 assert.equal(learningWeeklyReport([{...current,end_date:'2026-12-06'}],now).growth_intelligence.available,false);
 assert.equal(learningWeeklyReport([{...current,report_json:JSON.stringify({available:true,videos:Array(6).fill(adaptiveRows()[0])})}],now).growth_intelligence.available,false);
 assert.equal(learningHistoryComparison([previous,recent],now).watch_guardrail.available,false);
});

test('adaptive review prioritizes aligned declining watch-time evidence and defers other factors',()=>{
 const rows=adaptiveRows();
 const current=adaptiveSnapshot();
 const prior=adaptiveSnapshot({start_date:'2026-10-13',end_date:'2026-11-09',observed_at:previous.observed_at,report_json:JSON.stringify({available:true,videos:rows.map(v=>({...v,average_view_duration:v.average_view_duration+4}))})});
 const r=adaptiveLearningStrategy([current,prior],[],now);
 assert.equal(r.strategy_v3.evidence_status.history,'aligned');
 assert.equal(r.strategy_v3.primary_review.factor,'hook');
 assert.equal(r.strategy_v3.primary_review.priority,'review');
 assert.equal(r.strategy_v3.primary_review.evidence.watch_guardrail.direction,'lower');
 assert.ok(r.strategy_v3.deferred_factors.includes('duration'));
 assert.equal(r.strategy_v3.evidence_status.hook_curve,'not_in_saved_snapshot');
 assert.equal(r.strategy_v3.automatic_changes,false);
 const pending=adaptiveLearningStrategy([current,prior],[{status:'planned'}],now);
 assert.equal(pending.strategy_v3.primary_review,null);
 assert.deepEqual(pending.strategy_v3.deferred_factors,[]);
});
test('adaptive review cannot borrow a historical trend from a different reporting window',()=>{
 const rows=adaptiveRows();
 const current=adaptiveSnapshot({start_date:'2026-11-09',end_date:'2026-12-06'});
 const laterWindow=adaptiveSnapshot({observed_at:now/1000-3600,report_json:JSON.stringify({available:true,videos:rows.map(v=>({...v,average_view_percentage:v.average_view_percentage-20}))})});
 const prior=adaptiveSnapshot({start_date:'2026-10-12',end_date:'2026-11-08',observed_at:previous.observed_at});
 const r=adaptiveLearningStrategy([current,laterWindow,prior],[],now);
 assert.equal(r.available,true);assert.equal(r.strategy_v3.evidence_status.history,'unavailable');
 assert.match(r.strategy_v3.history_reason,/does not align/);
 assert.ok(!r.recommendations.some(x=>x.priority==='review'));
});
