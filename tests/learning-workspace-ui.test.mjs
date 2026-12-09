import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
const script=html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
test('dashboard inline script parses and learning workspace IDs are unique',()=>{
 assert.ok(script);assert.doesNotThrow(()=>new vm.Script(script));
 for(const id of ['flLearnHeading','flLearnEvidence','flLearnDuration','flLearnSlots','flLearnStrategy','flLearnFactor','flLearnPreview','flLearnPlan'])assert.equal([...html.matchAll(new RegExp('id="'+id+'"','g'))].length,1);
});
const nodes=new Map(),$=id=>{if(!nodes.has(id))nodes.set(id,{innerHTML:'',textContent:'',value:'',addEventListener(){}});return nodes.get(id);};
const escapeHtml=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const context=vm.createContext({$,escapeHtml});
const start=script.indexOf('function flLearnMetric('),end=script.indexOf('function renderPerformanceLearning(',start);
assert.ok(start>=0&&end>start);
vm.runInContext(script.slice(start,end),context);
test('missing evidence is unavailable, never fake zero, and stale watch display can reset',()=>{
 context.renderFlLearnHistory(null);context.renderFlLearnWatch(null);
 assert.match($('flLearnEvidence').innerHTML,/Unavailable/);
 assert.match($('flLearnEvidence').innerHTML,/Unknown/);
 assert.match($('flLearnDuration').innerHTML,/Analyze watch metrics/);
 assert.match($('flLearnSlots').innerHTML,/No slot evidence/);
 assert.equal(context.flLearnMetric(null,'%'),'Unavailable');
 assert.equal(context.flLearnMetric(0,'%'),'0.0%');
});
test('real metrics render and provider strings are escaped',()=>{
 context.renderFlLearnHistory({weekly:{available:true,median_average_view_percentage:120,start_date:'<img src=x>',end_date:'2026-12-08'},learning_cycle:{due:true},adaptive_strategy:{available:true,next_action:'review_proposed_experiment',recommendations:[{factor:'hook',priority:'review',reason:'<script>bad</script>'}]}});
 assert.match($('flLearnEvidence').innerHTML,/120.0%/);
 assert.match($('flLearnEvidence').innerHTML,/&lt;img/);
 assert.doesNotMatch($('flLearnStrategy').innerHTML,/<script>/);
 context.renderFlLearnWatch({duration_learning:{available:false,groups:[{label:'15–29s',video_count:2,median_view_percentage:null,median_watch_seconds:null}]},publishing_time_learning:{available:false,matched_pairs:1,median_evening_minus_noon_retention_pp:null}});
 assert.match($('flLearnDuration').innerHTML,/2 videos/);
 assert.match($('flLearnDuration').innerHTML,/Unavailable/);
 assert.match($('flLearnSlots').innerHTML,/Not enough matched evidence/);
});

test('AI Office overview keeps one set of IDs and uses honest inventory counts',()=>{
 for(const id of ['flOffice','flOfficeTitle','flOfficeScope','flOfficeRefresh','flOfficeMetrics','flOfficeDepartments','flOfficeRecent','flOfficeAdmin'])assert.equal([...html.matchAll(new RegExp('id="'+id+'"','g'))].length,1);
 const start=script.indexOf('function flOfficeInventory('),end=script.indexOf('async function refreshProjects()',start);
 assert.ok(start>=0&&end>start);
 const ctx=vm.createContext({$,escapeHtml,currentUser:{role:'member'}});
 vm.runInContext(script.slice(start,end),ctx);
 const id='11111111-1111-4111-8111-111111111111';
 assert.equal(ctx.flOfficeInventory(null),null);
 const r=ctx.flOfficeInventory([{id,status:'completed'},{id,status:'failed'},{id,status:'unrecognized'},{id:'bad',status:'completed'}]);
 assert.equal(r.total,3);assert.equal(r.counts.completed,1);assert.equal(r.counts.failed,1);assert.equal(r.counts.unknown,1);assert.equal(r.invalid,1);
 assert.equal(ctx.flOfficeInventory(Array(100).fill({id,status:'draft'})).truncated,true);
});

test('pipeline inspector validates reported rows and does not infer asset readiness',()=>{
 for(const id of ['flPipelineProject','flPipelineRefresh','flPipelineNotice','flPipelineStages','flMediaDialog','flMediaTitle','flMediaClose','flMediaNotice','flMediaVideo'])assert.equal([...html.matchAll(new RegExp('id="'+id+'"','g'))].length,1);
 const start=script.indexOf('function flPipelineRecords('),end=script.indexOf('function resetFlPipeline(',start);
 assert.ok(start>=0&&end>start);
 const ctx=vm.createContext({});
 vm.runInContext(script.slice(start,end),ctx);
 assert.equal(ctx.flPipelineRecords(null),null);
 assert.equal(ctx.flPipelineRecords([{stage:'voice',status:'completed',count:-1}]),null);
 assert.equal(ctx.flPipelineRecords([{stage:'voice',status:'completed',count:1},{stage:'voice',status:'completed',count:2}]),null);
 const rows=ctx.flPipelineRecords([{stage:'visuals',status:'completed',count:9},{stage:'visuals',status:'failed',count:1}]);
 assert.equal(rows.length,4);assert.equal(rows[2].counts.completed,9);assert.equal(rows[2].counts.failed,1);
 assert.equal(Object.keys(rows[0].counts).length,0);
});
