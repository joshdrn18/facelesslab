import test from 'node:test';
import assert from 'node:assert/strict';
import { buildContentIntelligence } from '../src/index.js';
const video=(id,views,likes=0,title='Original story '+id)=>({video_id:id,title,views,likes,comments:0,shares:0,subscribers_gained:0});
test('no reported evidence means no invented opportunities',()=>{
 const x=buildContentIntelligence([video('a',0),video('b',null),video('c',100,0,'YouTube video')],[],'2026-12-07');
 assert.deepEqual(x.ideas,[]);assert.equal(x.momentum,null);assert.equal(x.median_views,null);
});
test('deduplicates sources and ranks observed performance',()=>{
 const x=buildContentIntelligence([video('a',5000,100),video('b',2000,40),video('c',1000,20),video('a',10000,200)],[],'2026-12-07');
 assert.equal(x.cohort_size,3);assert.equal(x.ideas[0].source_video_id,'a');
 assert.equal(x.ideas[0].confidence,'limited');
 assert.ok(x.ideas.every(i=>i.score>=0&&i.score<=100));
});
test('missing interaction data stays unavailable',()=>{
 const x=buildContentIntelligence([{...video('a',1000),likes:null}],[],'2026-12-07');
 assert.equal(x.ideas[0].engagement_rate,null);
});
test('serial ideas preserve continuity without inventing an episode number',()=>{
 const x=buildContentIntelligence([video('a',1000,20,'Part 21: Awakening')],[],'2026-12-07');
 assert.match(x.ideas[0].brief,/newest approved episode/);
 assert.match(x.ideas[0].brief,/do not repeat the source episode or invent an episode number/);
});
test('momentum needs two complete seven-day windows',()=>{
 const end='2026-12-07';
 const daily=Array.from({length:14},(_,i)=>({date:new Date(Date.parse(end+'T00:00:00Z')-(13-i)*86400000).toISOString().slice(0,10),views:i<7?10:20}));
 assert.equal(buildContentIntelligence([],daily,end).momentum.change_percent,100);
 assert.equal(buildContentIntelligence([],daily.slice(1),end).momentum,null);
 assert.equal(buildContentIntelligence([],daily.map((d,i)=>({...d,views:i<7?0:20})),end).momentum.change_percent,null);
});

test('opportunity ranking incorporates observed retention with sufficient samples',()=>{
 const watched=(id,pct,engaged=200)=>({...video(id,1000,20),average_view_percentage:pct,engaged_views:engaged});
 const x=buildContentIntelligence([watched('a',40),watched('b',80),watched('c',120)],[],'2026-12-07');
 assert.equal(x.version,'channel-opportunity-v2');
 assert.equal(x.retention_cohort_size,3);
 assert.equal(x.median_average_view_percentage,80);
 assert.equal(x.ideas[0].source_video_id,'c');
 assert.equal(x.ideas[0].evidence.average_view_percentage,120);
 assert.deepEqual(x.ideas[0].evidence.available_signals,['views','engagement','retention']);
});
test('missing or low-sample retention is not imputed',()=>{
 const x=buildContentIntelligence([{...video('a',1000),average_view_percentage:90,engaged_views:99},{...video('b',1000),average_view_percentage:70,engaged_views:200},video('c',1000)],[],'2026-12-07');
 assert.equal(x.retention_cohort_size,1);
 assert.equal(x.median_average_view_percentage,null);
 assert.ok(x.ideas.every(i=>i.evidence.retention_score===null&&i.confidence==='limited'));
});

test('editorial strategy requests evidence before recommending a controlled experiment',()=>{
 const sparse=buildContentIntelligence([video('a',1000)],[],'2026-12-07');
 assert.equal(sparse.strategy.actions[0].kind,'collect_evidence');
 const cohort=Array.from({length:5},(_,i)=>({...video(String(i),1000+i*100,20),engaged_views:300,average_view_percentage:70+i*5}));
 const end='2026-12-07',daily=Array.from({length:14},(_,i)=>({date:new Date(Date.parse(end+'T00:00:00Z')-(13-i)*86400000).toISOString().slice(0,10),views:i<7?100:50}));
 const x=buildContentIntelligence(cohort,daily,end);
 assert.equal(x.strategy.review_only,true);
 assert.equal(x.strategy.actions[0].kind,'controlled_experiment');
 assert.equal(x.strategy.actions[0].source_video_id,x.ideas[0].source_video_id);
 assert.ok(x.strategy.actions.some(a=>a.kind==='diagnose_decline'));
 assert.ok(x.strategy.actions.some(a=>a.kind==='diversify'));
});
