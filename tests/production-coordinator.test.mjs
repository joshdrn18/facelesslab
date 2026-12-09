import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectSavedAssets,validateProductionQuality,selectSavedSeriesEpisode,seriesEpisode,validatePublicPublishingHealth,inspectPublishingSlot,readBoundedMedia,planProductionBuffer,resolveRunnerAuthorization,inspectIntegratedReadiness,validateCheckpointDownload,validateCheckpointPresence,sumVerifiedResourceMetric,inspectResourceEvidence,inspectQueueUsageEvidence} from '../scripts/production-coordinator.mjs';
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
function fixture(){
 return [{status:'completed',generation_id:id(1),script:{scenes:[{scene:2},{scene:1}]}},{status:'completed',generation_id:id(2),voice:{generation_id:id(2),bytes:1024}},{visuals:[{scene_number:1,generation_id:id(3),bytes:2048},{scene_number:2,generation_id:id(4),bytes:2048}]},{generation_id:id(5),subtitles:{cues:[{start:0,end:2,text:'Original caption'}]}}];
}
test('saved assets coordinator verifies all departments without mutating input',()=>{
 const args=fixture(),before=JSON.stringify(args),r=inspectSavedAssets(...args);
 assert.equal(r.ready,true);assert.equal(r.inference_allowed,false);
 assert.equal(r.next_action,'validate_and_render');
 assert.deepEqual(r.departments,{script:'ready',voice:'ready',visuals:'ready',subtitles:'ready'});
 assert.deepEqual(r.blockers,[]);assert.equal(JSON.stringify(args),before);
});
test('missing and in-flight departments never authorize a regeneration',()=>{
 const args=fixture();args[1]={status:'processing'};args[2].visuals.pop();args[3]={};
 const r=inspectSavedAssets(...args);
 assert.equal(r.ready,false);assert.equal(r.inference_allowed,false);
 assert.equal(r.departments.voice,'in_progress');
 assert.deepEqual(r.missingScenes,[2]);assert.equal(r.departments.subtitles,'missing');
 assert.equal(r.next_action,'inspect_existing_assets');
});
test('rejects ambiguous visual scenes, repeated generation IDs and invalid script ordering',()=>{
 const args=fixture();args[2].visuals.push({...args[2].visuals[0]});
 assert.deepEqual(inspectSavedAssets(...args).ambiguousScenes,[1]);
 const second=fixture();second[2].visuals[1].generation_id=second[2].visuals[0].generation_id;
 assert.deepEqual(inspectSavedAssets(...second).ambiguousScenes,[2]);
 const third=fixture();third[0].script.scenes[0].scene=3;
 assert.equal(inspectSavedAssets(...third).scriptReady,false);
});
test('rejects stale voice identifiers, invalid asset byte counts and invalid subtitle timing',()=>{
 const args=fixture();args[1].voice.generation_id=id(9);args[2].visuals[0].bytes=0;args[3].subtitles.cues[0].end=0;
 const r=inspectSavedAssets(...args);
 assert.equal(r.ready,false);assert.equal(r.voiceReady,false);assert.equal(r.subtitleReady,false);assert.deepEqual(r.missingScenes,[1]);
});

test('production quality gate requires complete technical evidence before backup or upload',()=>{
 const good={passed:true,errors:[],quality_score:{complete:true,gate_passed:true},metrics:{temporal:{scan_passes:1}}};
 assert.equal(validateProductionQuality(good).accepted,true);
 for(const report of [null,{passed:true}, {...good,errors:['EXCESSIVE_MOTION_REVERSALS']},{...good,quality_score:{complete:false,gate_passed:true}},{...good,metrics:{temporal:{scan_passes:0}}}]){
  const r=validateProductionQuality(report);
  assert.equal(r.accepted,false);assert.equal(r.next_action,'reject_before_backup_or_upload');
 }
});

test('saved series selection requires exact lineage and confirmed same-channel predecessors',()=>{
 const projects=[{id:'anchor',episode_number:20},{id:'p21',episode_number:21,parent_project_id:'anchor'},{id:'p22',episode_number:22,parent_project_id:'p21'}];
 const jobs=[{title:'Part 21: Original',platform:'youtube',connection_id:'c',status:'published',privacy:'public',provider_post_id:'vid'}];
 assert.equal(selectSavedSeriesEpisode(projects,jobs,'c','anchor',22).id,'p22');
 assert.throws(()=>selectSavedSeriesEpisode(projects,jobs,'other','anchor',22),/Predecessor/);
 assert.throws(()=>selectSavedSeriesEpisode(projects,[{...jobs[0],provider_post_id:null}],'c','anchor',22),/Predecessor/);
 assert.throws(()=>selectSavedSeriesEpisode(projects,[...jobs,{...jobs[0],title:'Part 22: Already uploaded',connection_id:'other'}],'c','anchor',22),/publishing record/);
 assert.throws(()=>selectSavedSeriesEpisode([...projects,{id:'duplicate',episode_number:22,parent_project_id:'other'}],jobs,'c','anchor',22),/ambiguous/);
 assert.throws(()=>selectSavedSeriesEpisode(Array.from({length:100},()=>projects[0]),jobs,'c','anchor',22),/truncated/);
 assert.equal(seriesEpisode('Not a Part 22: Original'),0);
});

test('public publishing health fails closed on stale authorization, pause or uncertain uploads',()=>{
 const good={authorized_episode:23,paused:false,pilot_deadline_protection:true,unknown_uploads:0};
 assert.deepEqual(validatePublicPublishingHealth(good,23),{accepted:true,reasons:[]});
 for(const bad of [null,{}, {...good,authorized_episode:24},{...good,authorized_episode:'23'},{...good,paused:true},{...good,paused:undefined},{...good,pilot_deadline_protection:false},{...good,unknown_uploads:1},{...good,unknown_uploads:null},{...good,unknown_uploads:undefined}])assert.equal(validatePublicPublishingHealth(bad,23).accepted,false);
 assert.equal(validatePublicPublishingHealth(good,121).accepted,false);
 assert.equal(validatePublicPublishingHealth(good,NaN).accepted,false);
});

test('production slot gate counts all public YouTube jobs and reserves occupied slots',()=>{
 const target=Date.parse('2026-12-10T05:00:00Z'), at=target/1000;
 const job=(offset,overrides={})=>({platform:'youtube',privacy:'public',title:'Unrelated short',scheduled_at:at+offset,created_at:at-3600,...overrides});
 assert.equal(inspectPublishingSlot([],target).accepted,true);
 assert.equal(inspectPublishingSlot([job(-3600)],target).accepted,true);
 assert.deepEqual(inspectPublishingSlot([job(-3600),job(3600)],target).reasons,['daily_cap_reached']);
 assert.deepEqual(inspectPublishingSlot([job(0,{privacy:'private'})],target).reasons,['slot_already_used']);
 assert.equal(inspectPublishingSlot([job(-6*3600)],target).publicCount,1);
 assert.equal(inspectPublishingSlot([job(-13*3600)],target).publicCount,0);
 assert.equal(inspectPublishingSlot([job(0,{platform:'tiktok'})],target).accepted,true);
 assert.equal(inspectPublishingSlot([job(3600,{scheduled_at:null,created_at:at-60})],target).publicCount,1);
 for(const invalid of [null,Array(100).fill(job(3600)),[null],[job(3600,{scheduled_at:'bad'})],[job(3600,{scheduled_at:null,created_at:null})]])assert.equal(inspectPublishingSlot(invalid,target).accepted,false);
});

test('bounded recovery validates streamed byte counts even without content-length',async()=>{
 const response=(bytes,headers={})=>new Response(Uint8Array.from(bytes),{headers});
 assert.deepEqual(await readBoundedMedia(response([1,2,3]),3,{expectedBytes:3}),Buffer.from([1,2,3]));
 assert.deepEqual(await readBoundedMedia(response([1,2,3],{'content-length':'3'}),5),Buffer.from([1,2,3]));
 await assert.rejects(readBoundedMedia(response([1,2,3,4]),3),/budget/);
 await assert.rejects(readBoundedMedia(response([1,2]),3,{expectedBytes:3}),/size mismatch/);
 await assert.rejects(readBoundedMedia(response([1,2],{'content-length':'100'}),3),/length/);
 await assert.rejects(readBoundedMedia(response([1,2],{'content-length':'2'}),3,{expectedBytes:3}),/length/);
 await assert.rejects(readBoundedMedia(response([]),3),/size mismatch/);
 let cancelled=false;
 const stream=new ReadableStream({pull(controller){controller.enqueue(new Uint8Array(4));},cancel(){cancelled=true;}});
 await assert.rejects(readBoundedMedia(new Response(stream),3),/budget/);assert.equal(cancelled,true);
});

test('series-only cap counts private episode records even without public jobs',()=>{
 const target=Date.parse('2026-12-10T05:00:00Z'), at=target/1000;
 const jobs=[21,22].map((part,i)=>({platform:'youtube',privacy:'private',title:'Part '+part+': Saved',scheduled_at:at+3600*(i+1),created_at:at-3600}));
 const result=inspectPublishingSlot(jobs,target);
 assert.equal(result.publicCount,0);
 assert.deepEqual(result.reasons,['daily_cap_reached']);
});

test('production buffer is bounded, contiguous and never grants publication permission',()=>{
 const projects=Array.from({length:6},(_,i)=>({id:id(20+i),episode_number:20+i,parent_project_id:i?id(19+i):null}));
 const connections=[{id:'c',platform:'youtube',status:'active'}];
 const jobs=[{title:'Part 21: Previous',platform:'youtube',connection_id:'c',status:'published',privacy:'public',provider_post_id:'vid'}];
 const good=planProductionBuffer(projects,jobs,connections,id(20));
 assert.equal(good.lastConfirmed,21);
 assert.deepEqual(good.candidates.map(x=>x.episode),[22,23,24]);
 assert.equal(good.publication_authorized,false);
 const blocked=planProductionBuffer(projects,[...jobs,{...jobs[0],title:'Part 23: Pending',status:'uploading'}],connections,id(20));
 assert.deepEqual(blocked.candidates.map(x=>x.episode),[22]);assert.equal(blocked.reason,'existing_job_requires_review');
 const broken=planProductionBuffer(projects.filter(p=>p.episode_number!==23),jobs,connections,id(20));
 assert.deepEqual(broken.candidates.map(x=>x.episode),[22]);assert.equal(broken.reason,'missing_project');
 assert.equal(planProductionBuffer(projects,jobs,[...connections,...connections],id(20)).complete,false);
 assert.equal(planProductionBuffer(projects,Array(100).fill(jobs[0]),connections,id(20)).complete,false);
 assert.equal(planProductionBuffer(projects,jobs,connections,id(20),4).complete,false);
});

test('resource preflight is deferred until saved assets and checkpoint inventory are checked',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../scripts/auto-produce.mjs',import.meta.url),'utf8');
 const audit=source.indexOf("if(mode==='budget-audit'){await runResourcePreflight();returnAudit=true;}");
 const slot=source.indexOf('const slotGate=');
 const assets=source.indexOf('const checkpoint=inspectSavedAssets(');
 const backup=source.indexOf('recoveredBackup=findCheckpoint(');
 const preflight=source.indexOf('await runResourcePreflight();',backup);
 const window=source.indexOf('const remaining=publishingWindow(',preflight);
 const render=source.indexOf('workdir=await mkdtemp(');
 assert.ok(audit>=0&&audit<slot&&slot<assets&&assets<backup&&backup<preflight&&preflight<window&&window<render);
});

test('Wrangler deployment preserves operator-managed runtime controls',async()=>{
 const {readFile}=await import('node:fs/promises');
 const config=await readFile(new URL('../wrangler.toml',import.meta.url),'utf8');
 const top=config.split('\n[')[0];
 assert.ok(top.split('\n').some(line=>line.trim()==='keep_vars = true'));
});

test('integrated readiness distinguishes synchronized authorization from actual publication permission',()=>{
 const plan={complete:true,lastConfirmed:23},episodes=[{episode:24,asset_status:'saved_assets_ready'}],health={authorized_episode:24,paused:false,pilot_deadline_protection:true,unknown_uploads:0};
 const env={FACELESSLAB_CONTINUATION_ENABLED:'true',FACELESSLAB_AUTHORIZED_EPISODE:'24'};
 const result=inspectIntegratedReadiness({plan,episodes,health,env});
 assert.equal(result.configuration_aligned,true);assert.equal(result.publication_authorized,false);assert.equal(result.budget_verified,false);
 assert.equal(resolveRunnerAuthorization({FACELESSLAB_AUTHORIZED_EPISODE:'24'}),21);
 assert.equal(resolveRunnerAuthorization({...env,FACELESSLAB_AUTHORIZED_EPISODE:'bad'}),21);
 assert.ok(inspectIntegratedReadiness({plan,episodes,health,env:{}}).blockers.includes('runner_episode_not_next'));
 assert.ok(inspectIntegratedReadiness({plan,episodes,health:{...health,authorized_episode:21},env}).blockers.includes('worker_episode_not_next'));
 assert.ok(inspectIntegratedReadiness({plan,episodes,health,env:{...env,FACELESSLAB_PAUSE:'true'}}).blockers.includes('runner_paused'));
 assert.equal(inspectIntegratedReadiness({plan,episodes:[],health,env}).configuration_aligned,false);
});

test('recovery rejects a checkpoint with changed or malformed download metadata',()=>{
 const backup={id:id(1),title:'FL-CP-test',size:10000,duration:36.101,quality:720};
 const headers={'content-type':'video/mp4','content-length':'10000','x-video-title':encodeURIComponent(backup.title),'x-video-quality':'720','x-video-duration':'36.101'};
 const response=patch=>new Response(null,{headers:{...headers,...patch}});
 assert.doesNotThrow(()=>validateCheckpointDownload(response({}),backup));
 for(const patch of [{'x-video-title':'wrong'},{'x-video-title':'%'},{'content-length':'10001'},{'content-length':'1e4'},{'x-video-duration':'37'},{'x-video-duration':'NaN'},{'x-video-quality':'480'},{'content-type':'text/html'}])assert.throws(()=>validateCheckpointDownload(response(patch),backup),/Checkpoint/);
});
test('final checkpoint presence requires the same unique verified record and probed duration',()=>{
 const backup={id:id(1),title:'FL-CP-test',size:10000,duration:36.101,quality:720};
 const expected={title:backup.title,size:10000,duration:36.101};
 assert.equal(validateCheckpointPresence({...backup},backup,expected),true);
 for(const current of [null,{...backup,id:id(2)},{...backup,title:'changed'},{...backup,size:10001},{...backup,duration:37},{...backup,quality:480}])assert.throws(()=>validateCheckpointPresence(current,backup,expected),/no upload queued/);
});
test('final source and checkpoint gates occur before the single queue request',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../scripts/auto-produce.mjs',import.meta.url),'utf8');
 const checkpoint=source.indexOf("validateCheckpointPresence(findCheckpoint(await api('/api/video-backups')");
 const final=source.indexOf('const finalTitle=',checkpoint);
 const queue=source.indexOf("api('/api/publishing/jobs','POST'",final);
 assert.ok(checkpoint>=0&&final>checkpoint&&queue>final);
 assert.equal(source.split("api('/api/publishing/jobs','POST'").length,2);
});

import {inspectBilledCostEvidence} from '../src/index.js';

test('raw billing evidence rejects missing, malformed, offsetting and tiny charges',()=>{
 const row=BilledCost=>({BilledCost,BillingCurrency:'USD'});
 assert.equal(inspectBilledCostEvidence([row('0.000'),row(0)]).all_zero,true);
 for(const values of [[],[row(null)],[row('')],[row('invalid')],[row(false)],[row(0.00000001)],[row(1),row(-1)],[{BilledCost:0,BillingCurrency:'EUR'}],[{EffectiveCost:0,BillingCurrency:'USD'}]])assert.equal(inspectBilledCostEvidence(values).all_zero,false);
});
test('resource sum fails closed on empty, capped and malformed telemetry',()=>{
 const metric=rows=>({success:true,rows});
 assert.equal(sumVerifiedResourceMetric(metric([{sum:{requests:0}}]),'requests'),0);
 assert.equal(sumVerifiedResourceMetric(metric([{sum:{requests:3}},{sum:{requests:5}}]),'requests'),8);
 for(const rows of [[],Array(100).fill({sum:{requests:0}}),[null],[{sum:{requests:'0'}}],[{sum:{requests:-1}}],[{sum:{requests:Infinity}}]])assert.equal(sumVerifiedResourceMetric(metric(rows),'requests'),null);
});
test('resource evidence requires fresh timestamps, current AI day and explicit USD zero cost',()=>{
 const now=Date.parse('2026-12-10T05:00:00Z'),at=new Date(now).toISOString(),bill={checked_at:at,billable_usage:{period_to:'2026-12-09T00:00:00Z',currency:'USD',record_count:1,cost_evidence:inspectBilledCostEvidence([{BilledCost:0,BillingCurrency:'USD'}])},ai_analytics:{checked_at:at,today:{date:'2026-12-10'},period_to:'2026-12-10'}},audit={checked_at:at,r2_storage:{source:'cloudflare_account_connector',checked_at:at}};
 assert.equal(inspectResourceEvidence(bill,audit,now).accepted,true);
 assert.equal(inspectResourceEvidence({...bill,checked_at:'2026-12-09T00:00:00Z'},audit,now).accepted,false);
 assert.equal(inspectResourceEvidence({...bill,billable_usage:{...bill.billable_usage,cost_evidence:null}},audit,now).accepted,false);
 assert.equal(inspectResourceEvidence({...bill,billable_usage:{...bill.billable_usage,period_to:'2026-12-01'}},audit,now).accepted,false);
 assert.equal(inspectResourceEvidence({...bill,ai_analytics:{...bill.ai_analytics,period_to:'2026-12-09'}},audit,now).accepted,false);
 assert.equal(inspectResourceEvidence(bill,{...audit,r2_storage:{...audit.r2_storage,checked_at:'2026-12-10T03:00:00Z'}},now).accepted,false);
 assert.equal(inspectResourceEvidence(bill,{...audit,checked_at:null},now).accepted,false);
});

test('queue usage only accepts an explicit current-day metric or a complete wider reported aggregate',()=>{
 const now=Date.parse('2026-12-10T05:00:00Z'),at=new Date(now).toISOString(),metric=n=>({success:true,rows:[{sum:{billableOperations:n}}]}),empty={success:true,rows:[]};
 const wider={...metric(42),profile:'queue-reported-seven-day-v4',period_from:'2026-12-04T00:00:00.000Z',period_to:at,scope:'account',includes_current_utc_day:true};
 const audit={checked_at:at,queues_daily:empty,queues_lookback:wider};
 assert.deepEqual(inspectQueueUsageEvidence(audit,now),{value:42,basis:'reported_seven_day_total_against_daily_limit',reason:null});
 assert.equal(inspectQueueUsageEvidence({...audit,queues_daily:metric(0)},now).value,0);
 assert.equal(inspectQueueUsageEvidence({...audit,queues_daily:metric(7000)},now).value,7000);
 assert.equal(inspectQueueUsageEvidence({...audit,queues_lookback:{...wider,...metric(8000)}},now).value,8000);
 for(const patch of [{queues_daily:{success:false}},{queues_daily:metric(-1)},{queues_lookback:null},{queues_lookback:{...wider,rows:[]}},{queues_lookback:{...wider,scope:'single_queue'}},{queues_lookback:{...wider,period_from:'2026-12-05T00:00:00.000Z'}},{queues_lookback:{...wider,period_to:'2026-12-10T04:59:00.000Z'}},{checked_at:'2026-12-10T04:00:00.000Z'}])assert.equal(inspectQueueUsageEvidence({...audit,...patch},now).value,null);
});

test('private preview is pinned to Part 24, saved assets, budget and no publishing',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../scripts/auto-produce.mjs',import.meta.url),'utf8');
 assert.ok(source.includes("if(previewOnly&&(!pilotOnly||process.env.FACELESSLAB_PREVIEW_EPISODE!=='24'))"));
 assert.ok(source.includes("const reuseOnly=previewOnly||"));
 assert.ok(source.includes("Private preview blocks API mutation"));
 assert.ok(source.includes("if(previewOnly&&next!==24)"));
 const render=source.indexOf("workdir=await mkdtemp(");
 const preflight=source.lastIndexOf("if(previewOnly)await runResourcePreflight();",render);
 const backup=source.indexOf("const backupResponse=await fetch(");
 const finalBudget=source.lastIndexOf("if(previewOnly)await runResourcePreflight();",backup);
 const preview=source.indexOf("Authenticated private preview ready:");
 const queue=source.indexOf("api('/api/publishing/jobs','POST'");
 assert.ok(preflight>=0&&preflight<render&&render<finalBudget&&finalBudget<backup&&backup<preview&&preview<queue);
 const workflow=await readFile(new URL('../.github/workflows/private-preview.yml',import.meta.url),'utf8');
 assert.ok(workflow.includes('FACELESSLAB_MODE: preview-only'));
 assert.ok(workflow.includes("FACELESSLAB_PREVIEW_EPISODE: '24'"));
 assert.ok(!workflow.includes('upload-artifact'));
 assert.ok(workflow.includes('group: facelesslab-auto-production'));
});

import {planPart25Draft} from '../scripts/production-coordinator.mjs';
test('draft buffer creates only one Part 25 with exact published lineage and completed Part 24',()=>{
 const anchor=id(20),projects=[{id:anchor,episode_number:20}];
 const jobs=[],connections=[{id:id(99),platform:'youtube',status:'active'}];
 for(let n=21;n<=24;n++){
  projects.push({id:id(n),parent_project_id:id(n-1),episode_number:n,status:'completed'});
  if(n<=23)jobs.push({platform:'youtube',title:'Part '+n+': fixture',connection_id:id(99),status:'published',privacy:'public',provider_post_id:'fixture'+n});
 }
 assert.deepEqual(planPart25Draft(projects,jobs,connections,anchor),{accepted:true,action:'create_draft',parentId:id(24),episode:25});
 const draft={id:id(25),parent_project_id:id(24),episode_number:25,status:'draft'};
 assert.equal(planPart25Draft([...projects,draft],jobs,connections,anchor).action,'reuse');
 for(const p of [[...projects,{...draft,parent_project_id:id(23)}],[...projects,draft,{...draft,id:id(26)}],[...projects,{id:id(26),episode_number:26}],projects.map(x=>x.episode_number===24?{...x,status:'draft'}:x)])assert.equal(planPart25Draft(p,jobs,connections,anchor).accepted,false);
 for(const title of ['Part 25','Part 25: fixture','Kenji — Part 26'])assert.equal(planPart25Draft(projects,[...jobs,{platform:'youtube',title,status:'queued'}],connections,anchor).accepted,false);
 assert.equal(planPart25Draft(projects,jobs,[],anchor).accepted,false);
});
test('draft-only route has one guarded continuation call, fresh budget, and bypasses production',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../scripts/auto-produce.mjs',import.meta.url),'utf8');
 const start=source.indexOf(' if(bufferDraftOnly){\n  const inspect=async');
 const end=source.indexOf(' if(bufferScriptOnly){\n  const inspect=async',start);
 assert.ok(start>=0&&end>start);
 const isolated=source.slice(start,end);
 assert.ok(isolated.indexOf('await runResourcePreflight()')<isolated.indexOf("api(allowedDraftPath,'POST',{})"));
 assert.ok(isolated.includes('returnAudit=true;'));
 assert.ok(source.includes("path!==allowedDraftPath||draftPosted"));
 assert.ok(!/generate-|publishing\/jobs','POST|video-backups','POST/.test(isolated));
});

import {inspectBufferScriptGate} from '../scripts/production-coordinator.mjs';
test('Part 25 script gate requires explicit free plan, eligible primary, disabled fallback and full bounded retry headroom',()=>{
 const now=Date.parse('2026-12-10T05:00:00Z'),primary={name:'primary',model:'openai/gpt-oss-20b',configuration:'eligible',health:'healthy',cooldown_until:null},fallback={name:'fallback',configuration:'disabled'};
 const fixture={ok:true,providers:[primary,fallback],budget:{utc_date:'2026-12-10',requests:0,request_cap:30,reserved_completion_tokens:0,completion_token_cap:90000}};
 assert.equal(inspectBufferScriptGate(fixture,true,now).accepted,true);
 assert.equal(inspectBufferScriptGate(fixture,false,now).accepted,false);
 for(const patch of [{providers:[primary]},{providers:[primary,{...fallback,configuration:'eligible'}]},{providers:[{...primary,health:'cooldown'},fallback]},{budget:{...fixture.budget,requests:29}},{budget:{...fixture.budget,reserved_completion_tokens:80501}},{budget:{...fixture.budget,utc_date:'2026-12-09'}}])assert.equal(inspectBufferScriptGate({...fixture,...patch},true,now).accepted,false);
});
test('script-only runner verifies both budgets before the single allowed script request',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../scripts/auto-produce.mjs',import.meta.url),'utf8');
 const start=source.indexOf(' if(bufferScriptOnly){\n  const inspect=async'),end=source.indexOf(' if(!returnAudit){',start);
 assert.ok(start>=0&&end>start);
 const block=source.slice(start,end);
 assert.ok(block.indexOf('await runResourcePreflight()')<block.indexOf('const gate=inspectBufferScriptGate('));
 assert.ok(block.indexOf('if(!gate.accepted)throw Error(')<block.indexOf("allowedDraftPath=root+'/generate-script'"));
 assert.ok(block.includes("if(existing.status!=='empty'"));
 assert.ok(block.includes('returnAudit=true;'));
 assert.ok(!block.includes("'/api/publishing/jobs','POST'"));
});
