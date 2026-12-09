import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { learningWeeklyReport,learningHistoryComparison,saveLearningSnapshot } from '../src/index.js';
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
