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
