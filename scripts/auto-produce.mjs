import { publishingWindow } from './publishing-window.mjs';
import { inspectSavedAssets, validateProductionQuality, seriesEpisode, selectSavedSeriesEpisode, validatePublicPublishingHealth, inspectPublishingSlot, readBoundedMedia, resolveRunnerAuthorization, validateCheckpointDownload, validateCheckpointPresence, sumVerifiedResourceMetric, inspectResourceEvidence, inspectQueueUsageEvidence, planPart25Draft, inspectBufferScriptGate } from './production-coordinator.mjs';
import { renderSavedEpisode, RENDER_PROFILE } from './render-saved-episode.mjs';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { inspectMedia } from './media-quality-inspector.mjs';
const BASE='https://facelesslab-api.joshdrn18.workers.dev', SITE='https://facelesslab.pages.dev/';
const email=process.env.FACELESSLAB_EMAIL,password=process.env.FACELESSLAB_PASSWORD;
const mode=process.env.FACELESSLAB_MODE||'private';
if(!email||!password||!['public','private','render-only','budget-audit','preview-only','buffer-draft-only','buffer-script-only'].includes(mode))throw new Error('Missing or invalid configuration');
const anchor='1e64e2f0-7d59-41b4-999b-1d992da26b0a';
const pilotOnly=process.env.FACELESSLAB_PILOT_ONLY==='true';
const authorizedEpisode=resolveRunnerAuthorization(process.env);
const previewOnly=mode==='preview-only';
const bufferDraftOnly=mode==='buffer-draft-only';
const bufferScriptOnly=mode==='buffer-script-only';
if(bufferScriptOnly&&(!pilotOnly||process.env.FACELESSLAB_BUFFER_SCRIPT_EPISODE!=='25'))throw Error('Explicit Part 25 script target required');
if(bufferDraftOnly&&(!pilotOnly||process.env.FACELESSLAB_BUFFER_DRAFT_EPISODE!=='25'))throw Error('Explicit Part 25 draft target required');
let allowedDraftPath=null,draftPosted=false;
if(previewOnly&&(!pilotOnly||process.env.FACELESSLAB_PREVIEW_EPISODE!=='24'))throw Error('Private preview requires the explicit saved Part 24 target');
const reuseOnly=previewOnly||mode==='render-only'||(mode==='public'&&pilotOnly);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const slot=process.env.FACELESSLAB_PUBLISH_SLOT||'';
let publishAt=null;
if(mode==='public'){
 if(!['12','20'].includes(slot))throw new Error('Public run requires an explicit WIB publishing slot');
 const window=publishingWindow({slot,minimumMinutes:2});publishAt=new Date(window.target);
 const remainingMs=window.remainingMs;
 if(!window.eligible){
  console.log('::notice::Production skipped: outside authorized publishing window; target='+publishAt.toISOString()+' remainingMs='+remainingMs+'. No upload queued.');
  process.exit(0);
 }
}
let token,browser,workdir,returnAudit=false;
async function api(path,method='GET',body){
 if((bufferDraftOnly||bufferScriptOnly)&&method!=='GET'&&!(method==='POST'&&['/api/auth/login','/api/auth/logout'].includes(path))){
  if(method!=='POST'||path!==allowedDraftPath||draftPosted)throw Error('Buffer draft blocks unauthorized mutation');
  draftPosted=true;
 }
 if(previewOnly&&method!=='GET'&&!(method==='POST'&&['/api/auth/login','/api/auth/logout'].includes(path)))throw Error('Private preview blocks API mutation');
 const res=await fetch(BASE+path,{method,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(30000)});
 const data=await res.json().catch(()=>({}));
 if(!res.ok)throw new Error('API '+path.split('/').slice(0,4).join('/')+' HTTP '+res.status);
 return data;
}
const episode=t=>Number(String(t||'').match(/\bPart\s+(\d+)\b/i)?.[1]||0);
function checkpointIdentity(projectId, scriptState, voice, visuals, subtitles) {
 const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
 const sceneNumbers=new Set((scriptState.script?.scenes||[]).map(s=>Number(s.scene)));
 const frames=(visuals.visuals||[]).filter(v=>sceneNumbers.has(Number(v.scene_number))).map(v=>({scene:Number(v.scene_number),generation:v.generation_id,bytes:Number(v.bytes)})).sort((a,b)=>a.scene-b.scene);
 if(!scriptState.generation_id||!voice.voice?.generation_id||!subtitles.generation_id||frames.length!==sceneNumbers.size||new Set(frames.map(v=>v.scene)).size!==frames.length)throw Error('Incomplete or ambiguous render checkpoint identity');
 return JSON.stringify(canonical({profile:RENDER_PROFILE+'-720-en-burn',projectId,scriptGeneration:scriptState.generation_id,script:scriptState.script,voiceGeneration:voice.voice.generation_id,frames,subtitleGeneration:subtitles.generation_id,captions:subtitles.subtitles.cues}));
}
function findCheckpoint(list,title){
 if(list?.truncated!==false||!Array.isArray(list.backups))throw Error('Backup listing incomplete; refusing ambiguous checkpoint recovery');
 const matches=list.backups.filter(b=>b.title===title);
 if(matches.length>1)throw Error('Multiple matching render checkpoints; inspect before retry');
 if(!matches.length)return null;
 const b=matches[0];
 if(!/^[a-f0-9-]{36}$/i.test(b.id)||!Number.isInteger(b.size)||b.size<10000||b.size>85*1024*1024||Number(b.quality)!==720||!Number.isFinite(Number(b.duration))||Number(b.duration)<10||Number(b.duration)>181)throw Error('Stored checkpoint metadata invalid; no automatic re-render');
 return b;
}
async function runResourcePreflight(){
  const b=await api('/api/admin/cloudflare-billing');
  const bill=b.billable_usage||{}, ai=b.ai_analytics||{}, today=ai.today||{};
  const summary={billingAvailable:bill.success===true,billedCost:bill.success?bill.total_billed_cost:null,currency:bill.currency||null,billingRecords:bill.record_count??null,usagePeriodTo:bill.period_to||null,aiAnalyticsAvailable:ai.success===true,neurons:today.neurons??null,remainingNeurons:today.remaining_neurons??null};
  console.log('Budget audit: '+JSON.stringify(summary));
  const subs=b.subscriptions||{};
  console.log('Account plan audit: '+JSON.stringify({available:subs.success===true,plans:Array.isArray(subs.plans)?subs.plans:[],httpStatus:subs.http_status??null}));
  const latestPeriod=String(bill.period_to||'').slice(0,10);
  const records=Array.isArray(bill.records)?bill.records:[];
  console.log('Resource billing audit: '+JSON.stringify({period:latestPeriod,services:bill.services||[],latestUsage:(bill.daily_usage||[]).slice(-2),recordUnits:[...new Set(records.map(r=>r.unit))]}));
  // All-account limits, with conservative buffers. Treat missing/malformed metrics
  // as a hard stop for production. Aggregate all R2 operations against the smaller
  // Class A allowance, rather than risking a classification error.
  let resourceAudit;
  try{resourceAudit=await api('/api/admin/production-resource-audit');}
  catch(error){resourceAudit={ok:false,error:String(error.message||error)};}
  const sumMetric=sumVerifiedResourceMetric;
  const s2=resourceAudit.r2_storage?.result;
  const byteFields=['payloadSize','metadataSize'];
  const buckets=[s2?.standard?.published,s2?.standard?.uploaded,s2?.infrequentAccess?.published,s2?.infrequentAccess?.uploaded];
  const storageBytes=resourceAudit.r2_storage?.success===true&&buckets.every(x=>x&&byteFields.every(k=>typeof x[k]==='number'&&Number.isFinite(x[k])&&x[k]>=0))?buckets.reduce((total,x)=>total+x.payloadSize+x.metadataSize,0):null;
  const infrequentBytes=storageBytes===null?null:buckets.slice(2).reduce((total,x)=>total+x.payloadSize+x.metadataSize,0);
  const queueEvidence=inspectQueueUsageEvidence(resourceAudit);
  const metrics={r2StorageBytes:storageBytes,r2InfrequentBytes:infrequentBytes,r2MonthlyOperations:sumMetric(resourceAudit.r2_month_operations,'requests'),workersRequests:sumMetric(resourceAudit.workers_daily,'requests'),d1RowsRead:sumMetric(resourceAudit.d1_daily,'rowsRead'),d1RowsWritten:sumMetric(resourceAudit.d1_daily,'rowsWritten'),queueOperations:queueEvidence.value};
  const metricErrors=Object.fromEntries(Object.entries(resourceAudit).filter(([,value])=>value&&typeof value==='object'&&value.success===false).map(([key,value])=>[key,value.error||'unavailable']));
  const plans=Array.isArray(subs.plans)?subs.plans:[];
  const planSafe=subs.success===true&&plans.length===1&&plans[0].name==='R2 Paid'&&plans[0].price===0;
  const limits={r2StorageBytes:7000000000,r2MonthlyOperations:700000,workersRequests:70000,d1RowsRead:3500000,d1RowsWritten:70000,queueOperations:7000};
  const headroomSafe=Object.entries(limits).every(([key,max])=>Number.isFinite(metrics[key])&&metrics[key]<max)&&metrics.r2InfrequentBytes===0;
  const evidence=inspectResourceEvidence(b,resourceAudit);
  console.log('Production resource preflight: '+JSON.stringify({metrics,limits,metricErrors,planSafe,headroomSafe,evidence,queueEvidence,checkedAt:resourceAudit.checked_at||null}));
  if((mode==='public'||previewOnly||bufferDraftOnly||bufferScriptOnly)&&(!planSafe||!headroomSafe||!evidence.accepted||resourceAudit.ok!==true))throw Error('Production resource audit incomplete or safety buffer reached; no production started');
  if((mode==='public'||previewOnly||bufferDraftOnly||bufferScriptOnly)&&(!summary.billingAvailable||!summary.aiAnalyticsAvailable||!Number.isSafeInteger(summary.billingRecords)||summary.billingRecords<=0||summary.billedCost!==0||!Number.isFinite(summary.neurons)||summary.neurons<0||summary.neurons>=6000))throw new Error('Budget data unavailable or safety threshold reached; production blocked');
 }
try{
 token=(await api('/api/auth/login','POST',{email,password})).token;
 if(!token)throw new Error('Login failed');
 if(mode==='public'){
  if(!pilotOnly)throw Error('Automatic publication requires the saved-asset authorization mode');
  const health=await api('/api/admin/publishing/health');
  const gate=validatePublicPublishingHealth(health,authorizedEpisode);
  if(!gate.accepted)throw Error('Publishing safety gate: '+gate.reasons.join(', ')+'; no upload queued');
 }
 if(mode==='budget-audit'){await runResourcePreflight();returnAudit=true;}
 if(bufferDraftOnly){
  const inspect=async()=>{
   const [p,j,c]=await Promise.all(['/api/projects','/api/publishing/jobs','/api/publishing/connections'].map(path=>api(path)));
   const plan=planPart25Draft(p.projects,j.jobs,c.connections,anchor);
   if(!plan.accepted)throw Error('Part 25 buffer blocked: '+plan.reason);
   return plan;
  };
  const initial=await inspect(),root='/api/projects/'+initial.parentId;
  const [script,voice,visuals,subtitles]=await Promise.all(['script','voice','visuals','subtitles'].map(stage=>api(root+'/'+stage)));
  const assets=inspectSavedAssets(script,voice,visuals,subtitles);
  if(!assets.ready)throw Error('Part 24 saved assets incomplete; no draft created');
  if(initial.action==='reuse'){
   console.log('Part 25 buffer draft exists; no mutation.');
  }else{
   await runResourcePreflight();
   const fresh=await inspect();
   if(fresh.action!=='create_draft'||fresh.parentId!==initial.parentId)throw Error('Part 25 draft inventory changed; inspect next run');
   allowedDraftPath=root+'/continue';
   const created=(await api(allowedDraftPath,'POST',{})).project;
   allowedDraftPath=null;
   if(!created?.id||created.status!=='draft'||Number(created.episode_number)!==25||created.parent_project_id!==initial.parentId)throw Error('Part 25 creation outcome unverified; do not retry blindly');
   const final=await inspect();
   if(final.action!=='reuse'||final.projectId!==created.id)throw Error('Part 25 final inventory changed; do not retry blindly');
   console.log('Part 25 buffer draft verified: '+JSON.stringify({episode:25,status:created.status,noInference:true,noPublishing:true,projectId:created.id}));
  }
  returnAudit=true;
 }
 if(bufferScriptOnly){
  const inspect=async()=>{
   const [p,j,c]=await Promise.all(['/api/projects','/api/publishing/jobs','/api/publishing/connections'].map(path=>api(path)));
   const plan=planPart25Draft(p.projects,j.jobs,c.connections,anchor);
   if(!plan.accepted||plan.action!=='reuse')throw Error('Exact Part 25 draft lineage unavailable');
   return plan;
  };
  const plan=await inspect(),root='/api/projects/'+plan.projectId,parent='/api/projects/'+plan.parentId;
  const parentAssets=await Promise.all(['script','voice','visuals','subtitles'].map(stage=>api(parent+'/'+stage)));
  if(!inspectSavedAssets(...parentAssets).ready)throw Error('Part 24 assets incomplete');
  const existing=await api(root+'/script');
  if(existing.status==='completed'&&existing.generation_id&&existing.script){
   console.log('Part 25 script already saved; no inference requested.');
  }else{
   if(existing.status!=='empty'||existing.generation_id||existing.script)throw Error('Existing script attempt requires review; no automatic retry');
   await runResourcePreflight();
   const current=await inspect();
   if(current.projectId!==plan.projectId||current.parentId!==plan.parentId)throw Error('Part 25 lineage changed');
   const fresh=await api(root+'/script');
   if(fresh.status!=='empty'||fresh.generation_id||fresh.script)throw Error('Part 25 script state changed');
   const gate=inspectBufferScriptGate(await api('/api/admin/ai-providers'),process.env.FACELESSLAB_GROQ_FREE_PLAN_CONFIRMED==='true');
   console.log('Part 25 script gate: '+JSON.stringify(gate));
   if(!gate.accepted)throw Error('Script generation blocked: '+gate.reasons.join(', '));
   allowedDraftPath=root+'/generate-script';
   const queued=await api(allowedDraftPath,'POST',{});
   allowedDraftPath=null;
   if(!queued.generation_id||!['queued','processing','completed'].includes(queued.status))throw Error('Script request outcome unverified; do not retry');
   for(let n=0;n<24;n++){
    const state=await api(root+'/script');
    if(state.generation_id!==queued.generation_id)throw Error('Script generation identity changed');
    if(state.status==='completed'&&state.script){console.log('Part 25 script saved: '+JSON.stringify({episode:25,generationId:state.generation_id,noPublishing:true}));break;}
    if(!['queued','processing'].includes(state.status))throw Error('Script generation did not complete; manual inspection required');
    if(n===23)throw Error('Script still pending; do not submit a duplicate');
    await sleep(5000);
   }
  }
  returnAudit=true;
 }
 if(!returnAudit){
 const con=(await api('/api/publishing/connections')).connections||[];
 const activeYouTube=con.filter(c=>c.platform==='youtube'&&c.status==='active');
 if(activeYouTube.length!==1)throw Error('Automatic series runner requires exactly one active YouTube channel; no upload queued');
 const connectionId=activeYouTube[0].id;
 if(!connectionId)throw Error('YouTube connection identity unavailable');
 const initialJobs=(await api('/api/publishing/jobs')).jobs;
 if((mode==='public'||previewOnly)&&(!Array.isArray(initialJobs)||initialJobs.length>=100))throw Error('Publishing inventory incomplete or possibly truncated');
 let jobs=initialJobs||[];
 const publicParts=jobs.filter(j=>j.platform==='youtube'&&j.connection_id===connectionId&&j.privacy==='public'&&j.status==='published'&&j.provider_post_id&&seriesEpisode(j.title)>=20);
 const latest=Math.max(...publicParts.map(j=>seriesEpisode(j.title)),20);
 const slotGate=mode==='public'?inspectPublishingSlot(jobs,publishAt.getTime()):{accepted:true};
 if(!slotGate.accepted){console.log('::notice::Publishing slot blocked: '+slotGate.reasons.join(', '));}
 else{
 const next=mode==='public'?authorizedEpisode:latest+1;
 if(previewOnly&&next!==24)throw Error('Part 24 is not the exact next saved episode; preview blocked');
 if(mode==='public'&&latest+1!==authorizedEpisode)throw Error('Next episode does not match explicit authorization; no upload queued');
 const existingJobs=jobs.filter(j=>j.platform==='youtube'&&episode(j.title)===next);
 if(existingJobs.some(j=>['queued','uploading','processing','draft','failed'].includes(j.status))){throw new Error('Existing next-episode publishing job requires inspection; no duplicate will be made');}
 if(existingJobs.some(j=>j.status==='published')){throw new Error('Episode already uploaded with different visibility; inspect before publishing');}
 const projectData=await api('/api/projects');
 const projects=projectData.projects||[];
 const selectedPublic=mode==='public'||previewOnly?selectSavedSeriesEpisode(projectData.projects,jobs,connectionId,anchor,next):null;
 let parent=projects.find(p=>p.id===anchor);
 if(!parent)throw new Error('Part 20 source project not found');
 for(let n=21;n<=latest;n++){
  const candidates=projects.filter(p=>p.parent_project_id===parent.id&&Number(p.episode_number)===n);
  if(candidates.length!==1)throw new Error('Series lineage ambiguous or missing at Part '+n);
  parent=candidates[0];
 }
 let children=projects.filter(p=>p.parent_project_id===parent.id&&Number(p.episode_number)===next);
 if(children.length>1)throw new Error('Multiple candidate continuation projects; no duplicate created');
 if(reuseOnly&&!children.length)throw new Error('Render-only pilot requires existing episode assets');
 const project=selectedPublic||children[0]||(await api('/api/projects/'+parent.id+'/continue','POST',{})).project;
 if(!project?.id||Number(project.episode_number)!==next)throw new Error('Continuation project invalid');
 const id=project.id;
 console.log('Continuing existing series: Part '+next);
 let scriptState=await api('/api/projects/'+id+'/script');
 if(!reuseOnly&&!scriptState.script&&!['queued','processing'].includes(scriptState.status))await api('/api/projects/'+id+'/generate-script','POST',{});
 let checkpointTitle=null,recoveredBackup=null,savedAssets=null;
 if(reuseOnly){
  const [voice,visuals,subtitles]=await Promise.all(['voice','visuals','subtitles'].map(stage=>api('/api/projects/'+id+'/'+stage)));
  const checkpoint=inspectSavedAssets(scriptState,voice,visuals,subtitles);
  console.log('Saved asset checkpoint: '+JSON.stringify(checkpoint));
  if(!checkpoint.ready)throw new Error('Saved asset checkpoint blocked: '+checkpoint.blockers.map(b=>b.department+':'+b.status).join(', ')+'; no generation or render started.');
  savedAssets={scriptState,voice,visuals,subtitles};
  if(mode==='public'||previewOnly){
   checkpointTitle='FL-CP-'+RENDER_PROFILE+'-'+id+'-'+createHash('sha256').update(checkpointIdentity(id,scriptState,voice,visuals,subtitles)).digest('hex');
   recoveredBackup=findCheckpoint(await api('/api/video-backups'),checkpointTitle);
  }
 }
 if(mode==='public'){
  // Only query account-wide billing after confirming a valid slot, lineage and saved assets.
  await runResourcePreflight();
  const remaining=publishingWindow({slot,minimumMinutes:2});
  if(!remaining.eligible||remaining.target!==publishAt.toISOString())throw Error('Publishing window expired during resource preflight; no render or backup started');
 }
 if(previewOnly)await runResourcePreflight();
 workdir=await mkdtemp(join(tmpdir(),'facelesslab-'));
 const file=join(workdir,'episode.mp4');
 let nativeQuality=null;
 if(recoveredBackup){
  const saved=await fetch(BASE+'/api/video-backups/'+recoveredBackup.id,{headers:{authorization:'Bearer '+token},signal:AbortSignal.timeout(120000)});
  try{validateCheckpointDownload(saved,recoveredBackup);}catch(error){await saved.body?.cancel().catch(()=>{});throw error;}
  const bytes=await readBoundedMedia(saved,recoveredBackup.size,{expectedBytes:recoveredBackup.size});
  await writeFile(file,bytes);
  console.log('Recovered saved render checkpoint; skipping browser rendering.');
 }else if(reuseOnly){
  const download=async(path,maxBytes)=>{
   const response=await fetch(BASE+path,{headers:{authorization:'Bearer '+token},signal:AbortSignal.timeout(90000)});
   return readBoundedMedia(response,maxBytes);
  };
  const nativeResult=await renderSavedEpisode({projectId:id,...savedAssets,workdir,outputPath:file,download,soundDesign:mode==='render-only'&&process.env.FACELESSLAB_SOUND_DESIGN==='true',inspect:inspectMedia,canRetry:elapsed=>!publishAt||publishAt.getTime()-Date.now()>Math.max(180000,elapsed*2+120000)});
  nativeQuality=nativeResult.media_quality;
  console.log('Native cinematic render: '+JSON.stringify(nativeResult));
 }else{
 const {chromium}=await import('playwright');
 browser=await chromium.launch({headless:true,args:['--disable-dev-shm-usage','--autoplay-policy=no-user-gesture-required']});
 const context=await browser.newContext({viewport:{width:1440,height:900},serviceWorkers:'block'});
 await context.addInitScript(session=>{if(location.origin==='https://facelesslab.pages.dev')localStorage.setItem('facelesslab_token',session)},token);
 const page=await context.newPage();
 await page.route(BASE+'/**',route=>{const req=route.request();const mutating=!['GET','HEAD','OPTIONS'].includes(req.method());return (reuseOnly&&mutating)||(req.method()==='POST'&&req.url()===BASE+'/api/video-backups')?route.abort():route.continue();});
 await page.goto(SITE,{waitUntil:'domcontentloaded',timeout:60000});
 await page.waitForFunction(()=>typeof refreshProjects==='function'&&!!document.getElementById('appScreen')&&!document.getElementById('appScreen').classList.contains('hidden'),{},{timeout:90000});
 await page.evaluate(async ({id,reuseOnly})=>{
  await waitForScheduledScript(id); await refreshProjects(); await loadSavedScript(id);
  const voice=await api('/api/projects/'+id+'/voice');
  if(!voice.voice&&reuseOnly)throw new Error('Saved voice unavailable; no inference allowed during pilot');
  if(!voice.voice&&!['queued','processing'].includes(voice.status))await api('/api/projects/'+id+'/generate-voice',{method:'POST',body:'{}'});
  await waitForScheduledVoice(id);await loadSavedVoice(id);
  const visual=await api('/api/projects/'+id+'/visuals');
  for(const v of visual.visuals||[])await showSceneVisual(id,v.scene_number,v);
  const button=$('visual-all-btn-'+id);if(!button)throw new Error('Visual editor unavailable');
  if(!reuseOnly)await generateAllSceneVisuals(id,button);
  const sub=await api('/api/projects/'+id+'/subtitles');
  if(!sub.subtitles?.cues?.length){if(reuseOnly)throw new Error('Saved captions unavailable; no inference allowed during pilot');await requestProjectSubtitles(id);}
  else renderSubtitleResult(id,sub.subtitles);
 },{id,reuseOnly});
 console.log('Assets ready');
 await page.evaluate(async id=>{
  const q=$('editor-quality-'+id);if(q)q.value='720';
  const lang=$('editor-subtitle-language-'+id);if(lang)lang.value='en';
  const captions=$('editor-captions-'+id);if(captions)captions.value='burn';
  const button=$('editor-btn-'+id);if(!button)throw new Error('Render editor unavailable');
  await renderProjectVideo(id,button);
 },id);
 const bytes=await page.evaluate(async id=>{
  const url=window.facelessRenderedUrls?.[id];if(!url)throw new Error('No rendered video');
  const blob=await (await fetch(url)).blob();
  if(blob.size<10000||blob.size>85*1024*1024)throw new Error('Unexpected render size');
  return await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]);reader.onerror=()=>reject(new Error('Read render failed'));reader.readAsDataURL(blob);});
 },id);
 await writeFile(file,Buffer.from(bytes,'base64'));
 }
 const result=JSON.parse(execFileSync('ffprobe',['-v','error','-show_streams','-show_format','-of','json',file],{encoding:'utf8'}));
 const video=result.streams.find(s=>s.codec_type==='video'),audio=result.streams.find(s=>s.codec_type==='audio'),duration=Number(result.format.duration);
 if(!video||!audio||video.height<=video.width||!Number.isFinite(Number(result.format.size))||Number(result.format.size)<10000||Number(result.format.size)>85*1024*1024||!Number.isFinite(duration)||duration<10||duration>181||video.codec_name!=='h264')throw new Error('Rendered file failed video/audio validation');
 if(Math.abs(Number(audio.duration||duration)-duration)>2)throw new Error('Audio/video duration mismatch');
 const quality=nativeQuality??inspectMedia(file,{width:720,height:1280,fps:30});
 console.log('Media quality gate: '+JSON.stringify(quality));
 const decision=validateProductionQuality(quality);
 console.log('Production quality decision: '+JSON.stringify(decision));
 if(!decision.accepted)throw Error('Media quality gate rejected video: '+decision.reasons.join(', ')+'; no backup or upload queued');
 console.log('Native media verification: '+JSON.stringify({width:video.width,height:video.height,duration,audio:audio.codec_name,video:video.codec_name,size:Number(result.format.size)}));
 if(mode==='render-only'){
  console.log('Render-only pilot passed; no new AI, backup or publishing requests allowed.');
 }else{
 let backup=recoveredBackup;
 if(checkpointTitle){
  const [freshScript,voice,visuals,subtitles]=await Promise.all(['script','voice','visuals','subtitles'].map(stage=>api('/api/projects/'+id+'/'+stage)));
  const freshTitle='FL-CP-'+RENDER_PROFILE+'-'+id+'-'+createHash('sha256').update(checkpointIdentity(id,freshScript,voice,visuals,subtitles)).digest('hex');
  if(freshTitle!==checkpointTitle)throw Error('Source assets changed during rendering; do not reuse or publish stale checkpoint');
  if(!recoveredBackup&&findCheckpoint(await api('/api/video-backups'),checkpointTitle))throw Error('Matching checkpoint appeared during rendering; inspect and recover next run instead of writing another');
 }
 if(!backup){
  if(previewOnly)await runResourcePreflight();
  if(!checkpointTitle&&publishAt&&publishAt.getTime()-Date.now()<120000)throw new Error('Render finished too late for requested slot; no upload queued');
  const data=await readFile(file);
  const scriptForBackup=(await api('/api/projects/'+id+'/script')).script;
  const backupResponse=await fetch(BASE+'/api/video-backups',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'video/mp4','x-video-title':encodeURIComponent(checkpointTitle||String(scriptForBackup?.title||'FacelessLab episode').slice(0,160)),'x-video-duration':String(duration),'x-video-quality':'720'},body:data,signal:AbortSignal.timeout(120000)});
  if(!backupResponse.ok)throw new Error('Cloud backup rejected: HTTP '+backupResponse.status);
  backup=(await backupResponse.json()).backup;
  if(!backup?.id||Number(backup.size)!==data.length)throw new Error('R2 backup missing or size mismatch');
  if(checkpointTitle)console.log('Durable render checkpoint saved.');
 }
 if(previewOnly){
  validateCheckpointPresence(findCheckpoint(await api('/api/video-backups'),checkpointTitle),backup,{title:checkpointTitle,size:Number(result.format.size),duration});
  console.log('Authenticated private preview ready: '+JSON.stringify({episode:next,backup_id:backup.id,size:Number(result.format.size),duration,reused:Boolean(recoveredBackup),noInference:true,noPublishing:true}));
 }else if(publishAt&&publishAt.getTime()-Date.now()<120000){
  console.log('::notice::Publishing window missed after media verification. Checkpoint retained; no upload queued.');
  returnAudit=true;
 }else{
 const script=(await api('/api/projects/'+id+'/script')).script;
 if(!script)throw new Error('Script missing');
 const rawTitle=String(script.title||script.youtube_title_options?.[0]||'').replace(/^Part\s+\d+\s*[:—–-]?\s*/i,'');
 const title=('Part '+next+': '+(rawTitle||'Kenji’s story continues')).slice(0,100);
 const tags=[];let length=0;
 for(const raw of (Array.isArray(script.youtube_tags)?script.youtube_tags:[])){const tag=String(raw).trim().replace(/^#+/,'');if(tag&&!tags.includes(tag)&&tags.length<30&&length+Buffer.byteLength(tag)+1<=480){tags.push(tag);length+=Buffer.byteLength(tag)+1;}}
 const freshJobs=(await api('/api/publishing/jobs')).jobs;
 if(mode==='public'&&(!Array.isArray(freshJobs)||freshJobs.length>=100))throw Error('Publishing inventory incomplete or possibly truncated before upload');
 jobs=freshJobs||[];
 if(jobs.some(j=>j.platform==='youtube'&&episode(j.title)===next))throw new Error('Duplicate publishing job detected before upload');
 const previous=jobs.find(j=>j.platform==='youtube'&&j.connection_id===connectionId&&episode(j.title)===next-1&&j.status==='published'&&j.privacy==='public');
 const description=String(script.youtube_description||script.hook||'Kenji protects Neo-Tokyo.').trim()+(previous?.provider_url?'\n\nPrevious episode: '+previous.provider_url:'')+'\n\nSubscribe for the next chapter.';
 if(mode==='public'){
  const finalHealth=validatePublicPublishingHealth(await api('/api/admin/publishing/health'),authorizedEpisode);
  if(!finalHealth.accepted)throw Error('Final publishing safety gate: '+finalHealth.reasons.join(', ')+'; checkpoint retained');
  const freshConnections=(await api('/api/publishing/connections')).connections;
  const active=Array.isArray(freshConnections)?freshConnections.filter(c=>c.platform==='youtube'&&c.status==='active'):[];
  if(active.length!==1||active[0].id!==connectionId)throw Error('YouTube channel changed during rendering; checkpoint retained');
  const finalSlot=inspectPublishingSlot(jobs,publishAt.getTime());
  if(!finalSlot.accepted)throw Error('Publishing slot changed: '+finalSlot.reasons.join(', ')+'; checkpoint retained');
  const freshProjects=(await api('/api/projects')).projects;
  const freshProject=selectSavedSeriesEpisode(freshProjects,jobs,connectionId,anchor,authorizedEpisode);
  if(freshProject.id!==id)throw Error('Series lineage changed during rendering; checkpoint retained');
  // Revalidate both the unique durable checkpoint and the exact source identity
  // after all other read-only gates, immediately before the single queue write.
  validateCheckpointPresence(findCheckpoint(await api('/api/video-backups'),checkpointTitle),backup,{title:checkpointTitle,size:Number(result.format.size),duration});
  const [finalScript,finalVoice,finalVisuals,finalSubtitles]=await Promise.all(['script','voice','visuals','subtitles'].map(stage=>api('/api/projects/'+id+'/'+stage)));
  const finalTitle='FL-CP-'+RENDER_PROFILE+'-'+id+'-'+createHash('sha256').update(checkpointIdentity(id,finalScript,finalVoice,finalVisuals,finalSubtitles)).digest('hex');
  if(finalTitle!==checkpointTitle||JSON.stringify(finalScript.script)!==JSON.stringify(script))throw Error('Saved source or publication metadata changed before queue request; checkpoint retained');
 }
 if(publishAt&&publishAt.getTime()-Date.now()<120000)throw Error('Publishing window expired before queue request; checkpoint retained');
 const job=(await api('/api/publishing/jobs','POST',{backup_id:backup.id,platform:'youtube',connection_id:connectionId,title,description,hashtags:(Array.isArray(script.hashtags)?script.hashtags:[]).join(' '),tags,privacy:mode,scheduled_at:(publishAt||new Date(Date.now()+90000)).toISOString(),...(mode==='public'?{production_key:'facelesslab:kenji:part:'+authorizedEpisode,project_id:id,publish_deadline_at:new Date(publishAt.getTime()+300000).toISOString()}: {})})).job;
 if(!job?.id)throw new Error('Publish job missing');
 console.log('Upload queued: Part '+next+' at '+(publishAt?.toISOString()||'next available time'));
 if(!publishAt)for(let i=0;i<40;i++){await sleep(15000);const current=(await api('/api/publishing/jobs')).jobs?.find(j=>j.id===job.id);if(current?.status==='published'){console.log('Published '+current.provider_url);break;}if(['failed','cancelled'].includes(current?.status))throw new Error('Publishing failed; inspect dashboard');if(i===39)throw new Error('Publishing pending; do not duplicate');}
 }
 }
 }
}
}finally{if(workdir)await rm(workdir,{recursive:true,force:true});if(browser)await browser.close();if(token)await api('/api/auth/logout','POST',{}).catch(()=>{});}
