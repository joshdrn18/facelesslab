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

test('resource dashboard rejects unavailable, malformed and truncated metrics without declaring safe headroom',()=>{
 const start=script.indexOf('function flResourceMetrics('),end=script.indexOf('let flResourceEpoch=',start);
 assert.ok(start>=0&&end>start);
 const ctx=vm.createContext({});vm.runInContext(script.slice(start,end),ctx);
 const z={payloadSize:0,metadataSize:0},m=(key,n)=>({success:true,rows:[{sum:{[key]:n}}]});
 const data={ok:true,r2_storage:{success:true,result:{standard:{published:{payloadSize:2600000000,metadataSize:1000},uploaded:z},infrequentAccess:{published:z,uploaded:z}}},r2_month_operations:m('requests',100),workers_daily:m('requests',200),d1_daily:{success:true,rows:[{sum:{rowsRead:100,rowsWritten:50}}]},queues_daily:m('billableOperations',0)};
 assert.equal(ctx.flResourceMetrics(data).within,true);
 assert.equal(ctx.flResourceMetrics(data).metrics[0][1],2600001000);
 assert.equal(ctx.flResourceMetrics({...data,r2_storage:{success:false}}).complete,false);
 assert.equal(ctx.flResourceMetrics({...data,workers_daily:m('requests',70000)}).within,false);
 assert.equal(ctx.flResourceMetrics({...data,workers_daily:m('requests',-1)}).complete,false);
 assert.equal(ctx.flResourceMetrics({...data,workers_daily:{success:true,rows:Array(100).fill({sum:{requests:1}})}}).complete,false);
 assert.equal(ctx.flResourceMetrics({...data,r2_storage:{...data.r2_storage,result:{...data.r2_storage.result,infrequentAccess:{published:{payloadSize:1,metadataSize:0},uploaded:z}}}}).within,false);
 assert.equal(ctx.flResourceMetrics({...data,r2_storage:{...data.r2_storage,source:'cloudflare_account_connector'}}).storage_source,'Short-lived connector snapshot');
});
test('retention explorer requires full finite curve and preserves repeat plays',()=>{
 const start=script.indexOf('function flRetentionPoints('),end=script.indexOf('let flRetentionEpoch=',start);
 const ctx=vm.createContext({});vm.runInContext(script.slice(start,end),ctx);
 const curve=Array.from({length:100},(_,i)=>({elapsed_ratio:(i+1)/100,watch_ratio:i<10?1.25:.7}));
 assert.equal(ctx.flRetentionPoints(curve)[0],1.25);
 assert.equal(ctx.flRetentionPoints(curve.slice(1)),null);
 assert.equal(ctx.flRetentionPoints([{...curve[0],watch_ratio:null},...curve.slice(1)]),null);
 assert.equal(ctx.flRetentionPoints([{...curve[0],elapsed_ratio:0},...curve.slice(1)]),null);
 for(const id of ['flResourceTitle','flResourceRefresh','flResourceNotice','flResourceGrid','flRetentionTitle','flRetentionVideo','flRetentionLoad','flRetentionNotice','flRetentionChart'])assert.equal([...html.matchAll(new RegExp('id="'+id+'"','g'))].length,1);
});

test('recovery UI never recommends re-upload and channel counts preserve unknowns',()=>{
 const ctx=vm.createContext({});
 for(const [start,end] of [['function flRecoveryAction(','let flRecoveryEpoch='],['function flChannelCounts(','let flChannelEpoch=']]){const i=script.indexOf(start),j=script.indexOf(end,i);assert.ok(i>=0&&j>i);vm.runInContext(script.slice(i,j),ctx);}
 assert.equal(ctx.flRecoveryAction({provider_known:1,platform:'youtube',action:'status_check_only'}),'Status check only');
 for(const r of [{provider_known:0,platform:'youtube',action:'status_check_only'},{provider_known:1,platform:'unknown',action:'status_check_only'},null])assert.match(ctx.flRecoveryAction(r),/do not re-upload/);
 assert.equal(ctx.flChannelCounts(null),'Unavailable');
 assert.equal(ctx.flChannelCounts([{status:'queued',count:-1}]),'Unavailable');
 assert.equal(ctx.flChannelCounts([]),'No records');
 assert.equal(ctx.flChannelCounts([{status:'published',count:2}]),'published 2');
 for(const id of ['flRecoveryTitle','flRecoveryRefresh','flRecoveryNotice','flRecoveryItems','flChannelRefresh','flChannelNotice'])assert.equal([...html.matchAll(new RegExp('id="'+id+'"','g'))].length,1);
});

test('private cloud preview links are strict, consumed only after login, and never expose a public media URL',()=>{
 const start=script.indexOf('function parseFlCloudPreviewRoute('),end=script.indexOf('window.addEventListener("hashchange"',start);
 assert.ok(start>=0&&end>start);
 const id='64279ff7-5e8d-47ee-bacd-bb534ac1fe11',hash='#library/preview/'+id,calls=[],location={hash};
 const ctx=vm.createContext({location,currentUser:null,token:'',navigateTo:(view,replace)=>{calls.push(['navigate',view,replace]);location.hash='#'+view;},previewFlMedia:(id,cloud)=>calls.push(['preview',id,cloud])});
 vm.runInContext(script.slice(start,end),ctx);
 assert.equal(ctx.parseFlCloudPreviewRoute(hash),id);
 for(const value of ['#library/preview/../../secret','#library/preview/'+id+'?token=x','#library/preview/'+'-'.repeat(36),'#library','https://example.test',null])assert.equal(ctx.parseFlCloudPreviewRoute(value),null);
 assert.equal(ctx.openFlCloudPreviewRoute(),false);
 assert.equal(location.hash,hash);
 assert.deepEqual(calls,[]);
 ctx.currentUser={role:'user'};
 assert.equal(ctx.openFlCloudPreviewRoute(),false);
 ctx.token='session';
 assert.equal(ctx.openFlCloudPreviewRoute(),true);
 assert.deepEqual(calls,[['navigate','library',true],['preview',id,true]]);
 assert.equal(ctx.openFlCloudPreviewRoute(),false);
 assert.ok(html.includes('id="flMediaReviewGuide"'));
 assert.ok(!/<video[^>]+id="flMediaVideo"[^>]*autoplay/i.test(html));
 assert.ok(script.includes('if(!openFlCloudPreviewRoute())navigateTo("overview",false)'));
});
