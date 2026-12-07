import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { researchInput,publicResearchRows,reserveResearchRun,runPublicResearch,researchQuotaDate } from '../src/index.js';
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
 assert.equal(result.videos.length,1);assert.ok(!JSON.stringify(result).includes('dummy'));
 }finally{e.db.close();}
});
