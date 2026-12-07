import test from 'node:test';
import assert from 'node:assert/strict';
import { commandCenterSnapshot } from '../src/index.js';
function environment(failBudget=false){
 const queries=[];
 const env={PUBLISHING_PAUSED:'true',DB:{prepare(sql){queries.push(sql);const q={bind(){return q;},async all(){return {results:sql.includes('FROM generations')?[{stage:'voice',status:'completed',count:3}]:[]};},async first(){if(sql.includes('ai_usage_daily_counters')){if(failBudget)throw Error('migration unavailable');return {analytics_neurons:1000,faceless_requests:10,tts_characters:500,updated_at:100};}if(sql.includes('ai_text_daily_budget'))return null;if(sql.includes('COUNT(*)'))return {count:2};return null;}};return q;}}};
 return {env,queries};
}
test('command snapshot exposes controls and local counters without provider probes',async()=>{
 const {env,queries}=environment();
 const s=await commandCenterSnapshot(env,Date.parse('2026-12-08T04:00:00Z'));
 assert.equal(s.controls.publishing_paused,true);
 assert.equal(s.production.available,true);
 assert.equal(s.publishing.uncertain,2);
 assert.equal(s.budget.workers_ai.requests,10);
 assert.equal(s.budget.text_ai,null);
 assert.equal(s.budget.utc_date,'2026-12-08');
 assert.ok(s.providers.items.every(p=>!Object.hasOwn(p,'apiKey')));
 assert.ok(queries.every(q=>q.startsWith('SELECT')));
});
test('database section failure stays unavailable without hiding other sections',async()=>{
 const {env}=environment(true);
 const s=await commandCenterSnapshot(env,Date.parse('2026-12-08T04:00:00Z'));
 assert.deepEqual(s.budget,{available:false});
 assert.equal(s.production.available,true);
 assert.equal(s.publishing.available,true);
});
