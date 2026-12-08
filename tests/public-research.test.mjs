import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { researchInput,publicResearchRows,summarizePublicResearch,reserveResearchRun,runPublicResearch,researchQuotaDate } from '../src/index.js';
const now=new Date('2026-12-08T03:00:00Z');
function env(){
 const db=new DatabaseSync(':memory:');
 db.exec(readFileSync(new URL('../migrations/0011_youtube_research_budget.sql',import.meta.url),'utf8'));
 return {db,YOUTUBE_RESEARCH_ENABLED:'true',YOUTUBE_RESEARCH_API_KEY:'dummy',DB:{prepare(sql){let args=[];const stmt=db.prepare(sql);const wrapper={bind(...v){args=v;return wrapper;},async run(){return {meta:{changes:Number(stmt.run(...args).changes)}};}};return wrapper;}}};
}
const sample={id:'abcdefghijk',snippet:{title:'Original story',channelId:'channel',channelTitle:'Example',publishedAt:'2026-12-06T00:00:00Z'},statistics:{viewCount:'120',likeCount:'8'},contentDetails:{duration:'PT1M20S'}};
test('validates input and uses Pacific quota date',()=>{
 assert.deepEqual(researchInput({query:' anime   story ',days:14}),{query:'anime story',days:14});
 assert.equal(researchInput({query:'abc',days:1}),null);
 assert.equal(researchQuotaDate(now),'2026-12-07');
});
test('short duration filter preserves unknown public metrics',()=>{
 const rows=publicResearchRows([sample,sample,{...sample,id:'abcdefghij2',contentDetails:{duration:'PT4M'}}],now.getTime());
 assert.equal(rows.length,1);assert.equal(rows[0].duration_seconds,80);assert.equal(rows[0].views,120);assert.equal(rows[0].comments,null);
});
test('five daily attempts are reserved atomically; sixth stops',async()=>{
 const e=env();try{
 const results=await Promise.allSettled(Array.from({length:6},()=>reserveResearchRun(e,now)));
 assert.equal(results.filter(x=>x.status==='fulfilled').length,5);
 assert.equal(results.filter(x=>x.status==='rejected'&&x.reason.code==='RESEARCH_BUDGET_STOP').length,1);
 }finally{e.db.close();}
});
test('disabled configuration never calls external service',async()=>{
 await assert.rejects(runPublicResearch({}, {query:'anime',days:7},async()=>{throw Error('unexpected fetch');},now),{code:'RESEARCH_DISABLED'});
});
test('one search plus one metadata request only, with no credentials in result',async()=>{
 const e=env(),calls=[];
 try{
 const result=await runPublicResearch(e,{query:'anime',days:7},async(url,options)=>{
  calls.push(url.pathname);
  assert.equal(options.method,'GET');
  assert.equal(url.hostname,'www.googleapis.com');
  return {ok:true,json:async()=>({items:url.pathname.endsWith('/search')?[{id:{videoId:sample.id}}]:[sample]})};
 },now);
 assert.deepEqual(calls,['/youtube/v3/search','/youtube/v3/videos']);
 assert.equal(result.videos.length,1);assert.equal(result.signals.eligible_videos,1);assert.equal(result.signals.profile,'public-research-signals-v2');assert.ok(!JSON.stringify(result).includes('dummy'));
 }finally{e.db.close();}
});

test('research signals normalize lifetime counts by age, not imaginary recent velocity',()=>{
 const day=86400000, t=now.getTime();
 const row=(id,channel,age,views,title)=>({video_id:id,channel_id:channel,published_at:new Date(t-age*day).toISOString(),views,title});
 const rows=[row('a','c1',10,1000,'Hidden dungeon dungeon'),row('b','c2',2,800,'Dungeon awakening'),row('c','c1',4,800,'Hidden dungeon'),row('young','c3',.5,999999,'Dungeon'),row('unknown','c3',2,null,'Dungeon')];
 const r=summarizePublicResearch([...rows,rows[0]],t);
 assert.equal(r.eligible_videos,3);
 assert.equal(r.excluded_videos,3);
 assert.equal(r.distinct_channels,2);
 assert.equal(r.median_views_per_day,200);
 assert.equal(r.ranked_videos[0].video_id,'b');
 assert.equal(r.ranked_videos[0].relative_to_sample,2);
 assert.deepEqual(r.recurring_title_terms.map(x=>x.term),['dungeon']);
 assert.equal(r.recurring_title_terms[0].sample_videos,3);
 assert.equal(r.channel_samples[0].sample_videos,2);
 assert.equal(r.confidence,'limited');
});
test('insufficient sample produces no unsupported comparative trend signal',()=>{
 const r=summarizePublicResearch([],now.getTime());
 assert.equal(r.median_views_per_day,null);
 assert.deepEqual(r.ranked_videos,[]);
 assert.deepEqual(r.recurring_title_terms,[]);
 assert.equal(r.confidence,'limited');
});
