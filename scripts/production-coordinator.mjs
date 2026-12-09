// Read-only department coordinator. Never create or retry a provider job here.
const validId=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const positiveBytes=value=>value!==null&&value!==undefined&&value!==''&&Number.isSafeInteger(Number(value))&&Number(value)>0;
const stageStatus=(ready,reported)=>ready?'ready':['queued','processing'].includes(reported)?'in_progress':reported==='failed'?'failed':'missing';
export function inspectSavedAssets(scriptState,voice,visuals,subtitles){
 const scenes=Array.isArray(scriptState?.script?.scenes)?scriptState.script.scenes:[];
 const ids=scenes.map(s=>Number(s?.scene)).sort((a,b)=>a-b);
 const scriptReady=scriptState?.status==='completed'&&validId(scriptState.generation_id)&&ids.length>0&&ids.length<=20&&ids.every((id,i)=>id===i+1);
 const voiceReady=voice?.status==='completed'&&validId(voice?.voice?.generation_id)&&voice.generation_id===voice.voice.generation_id&&positiveBytes(voice.voice.bytes);
 const source=Array.isArray(visuals?.visuals)?visuals.visuals:[];
 const missingScenes=[],ambiguousScenes=[],generationIds=new Set();
 for(const id of ids){
  const rows=source.filter(v=>Number(v?.scene_number)===id);
  if(rows.length>1){ambiguousScenes.push(id);continue;}
  const row=rows[0];
  if(!row||!validId(row.generation_id)||!positiveBytes(row.bytes)){missingScenes.push(id);continue;}
  if(generationIds.has(row.generation_id))ambiguousScenes.push(id);
  generationIds.add(row.generation_id);
 }
 const cues=subtitles?.subtitles?.cues;
 const subtitleReady=validId(subtitles?.generation_id)&&Array.isArray(cues)&&cues.length>0&&cues.every(c=>Number.isFinite(Number(c?.start))&&Number.isFinite(Number(c?.end))&&Number(c.start)>=0&&Number(c.end)>Number(c.start)&&typeof c.text==='string'&&c.text.trim().length>0);
 const visualReady=scriptReady&&Array.isArray(visuals?.visuals)&&missingScenes.length===0&&ambiguousScenes.length===0;
 const departments={script:stageStatus(scriptReady,scriptState?.status),voice:stageStatus(voiceReady,voice?.status),visuals:ambiguousScenes.length?'ambiguous':visualReady?'ready':'missing',subtitles:subtitleReady?'ready':'missing'};
 const blockers=Object.entries(departments).filter(([,status])=>status!=='ready').map(([department,status])=>({department,status}));
 return {profile:'saved-asset-coordinator-v2',scriptReady,voiceReady,sceneCount:scenes.length,missingScenes,ambiguousScenes,subtitleReady,departments,blockers,ready:blockers.length===0,next_action:blockers.length?'inspect_existing_assets':'validate_and_render',inference_allowed:false};
}

export function validateProductionQuality(report){
 const reasons=[];
 if(report?.passed!==true)reasons.push('quality_gate_failed');
 if(!Array.isArray(report?.errors)||report.errors.length)reasons.push('unresolved_quality_errors');
 if(report?.quality_score?.complete!==true||report?.quality_score?.gate_passed!==true)reasons.push('incomplete_technical_evidence');
 if(report?.metrics?.temporal?.scan_passes!==1)reasons.push('missing_temporal_scan');
 return {accepted:reasons.length===0,reasons,next_action:reasons.length?'reject_before_backup_or_upload':'allow_next_safety_gate'};
}

export function seriesEpisode(title){
 const n=Number(String(title||'').match(/^Part\s+(\d{1,4})\s*:/i)?.[1]||0);
 return Number.isSafeInteger(n)&&n>=20?n:0;
}
export function selectSavedSeriesEpisode(projects,jobs,connectionId,anchor,authorizedEpisode){
 if(!Array.isArray(projects)||!Array.isArray(jobs)||projects.length>=100||jobs.length>=100)throw Error('Series inventory incomplete or possibly truncated');
 if(!connectionId||!Number.isInteger(authorizedEpisode)||authorizedEpisode<21||authorizedEpisode>120)throw Error('Invalid series authorization');
 let parent=projects.find(p=>p.id===anchor&&Number(p.episode_number)===20);
 if(!parent)throw Error('Part 20 source project not found');
 const relevant=jobs.filter(j=>j.platform==='youtube'&&j.connection_id===connectionId);
 for(let n=21;n<=authorizedEpisode;n++){
  const candidates=projects.filter(p=>Number(p.episode_number)===n);
  if(candidates.length!==1||candidates[0].parent_project_id!==parent.id)throw Error('Series lineage missing or ambiguous at Part '+n);
  parent=candidates[0];
  const records=relevant.filter(j=>seriesEpisode(j.title)===n);
  if(n===authorizedEpisode){
   if(jobs.some(j=>j.platform==='youtube'&&seriesEpisode(j.title)===n))throw Error('Episode already has a publishing record; do not duplicate');
   return parent;
  }
  if(records.length!==1||records[0].status!=='published'||records[0].privacy!=='public'||!records[0].provider_post_id)throw Error('Predecessor publication unverified at Part '+n);
 }
 throw Error('Series selection failed');
}

// Fail closed on a changed authorization or uncertain provider state.
export function validatePublicPublishingHealth(health,authorizedEpisode){
 const reasons=[];
 if(!Number.isInteger(authorizedEpisode)||authorizedEpisode<21||authorizedEpisode>120||health?.authorized_episode!==authorizedEpisode)reasons.push('authorization_mismatch');
 if(health?.paused!==false)reasons.push('paused_or_unavailable');
 if(health?.pilot_deadline_protection!==true)reasons.push('deadline_protection_unavailable');
 if(health?.unknown_uploads!==0)reasons.push('uncertain_uploads_or_missing_status');
 return {accepted:reasons.length===0,reasons};
}

// Mirror the server-side public daily cap and slot collision guard before expensive work.
export function inspectPublishingSlot(jobs,targetMs){
 const reasons=[];
 if(!Array.isArray(jobs)||jobs.length>=100||!Number.isSafeInteger(targetMs)||targetMs<=0||targetMs%1000!==0)return {accepted:false,reasons:['incomplete_slot_inventory'],publicCount:null};
 const day=ms=>Math.floor((ms+7*3600000)/86400000);
 const seconds=v=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0&&v<=8640000000000?v:null;
 let publicCount=0,seriesCount=0;
 for(const job of jobs){
  if(!job||typeof job.platform!=='string'){reasons.push('invalid_job_record');continue;}
  if(job.platform!=='youtube')continue;
  const part=Number(String(job.title||'').match(/\bPart\s+(\d+)\b/i)?.[1]||0);
  const scheduled=job.scheduled_at==null?null:seconds(job.scheduled_at);
  if(job.scheduled_at!=null&&scheduled===null){reasons.push('invalid_job_timestamp');continue;}
  const at=scheduled??seconds(job.created_at);
  if((job.privacy==='public'||part>20)&&at===null){reasons.push('invalid_job_timestamp');continue;}
  if(at!==null&&day(at*1000)===day(targetMs)){
   if(job.privacy==='public')publicCount++;
   if(part>20)seriesCount++;
  }
  if(scheduled!==null&&Math.abs(scheduled*1000-targetMs)<60000)reasons.push('slot_already_used');
 }
 if(publicCount>=2||seriesCount>=2)reasons.push('daily_cap_reached');
 return {accepted:reasons.length===0,reasons:[...new Set(reasons)],publicCount};
}

// Shared bounded reader for saved source media and durable render recovery.
export async function readBoundedMedia(response,maxBytes,{expectedBytes=null}={}){
 if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>85*1024*1024)throw Error('Invalid media download budget');
 if(expectedBytes!==null&&(!Number.isSafeInteger(expectedBytes)||expectedBytes<1||expectedBytes>maxBytes))throw Error('Invalid expected media size');
 if(!response?.ok||!response.body)throw Error('Saved media download failed: HTTP '+(response?.status??'unknown'));
 const raw=response.headers.get('content-length');
 const announced=raw===null?null:Number(raw);
 if(raw!==null&&(!/^\d+$/.test(raw)||!Number.isSafeInteger(announced)||announced<1||announced>maxBytes||(expectedBytes!==null&&announced!==expectedBytes))){await response.body.cancel().catch(()=>{});throw Error('Saved media content length invalid or exceeds budget');}
 const reader=response.body.getReader(),chunks=[];let size=0;
 try{
  for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>maxBytes||(expectedBytes!==null&&size>expectedBytes)){await reader.cancel().catch(()=>{});throw Error('Saved media exceeds download budget');}chunks.push(Buffer.from(value));}
 }finally{reader.releaseLock();}
 if(!size||(announced!==null&&announced!==size)||(expectedBytes!==null&&expectedBytes!==size))throw Error('Saved media size mismatch');
 return Buffer.concat(chunks,size);
}

// Inventory preview only: never authorize a new publication or generate assets.
export function planProductionBuffer(projects,jobs,connections,anchor,limit=3){
 const fail=reason=>({complete:false,reason,lastConfirmed:null,candidates:[],publication_authorized:false});
 if(!Array.isArray(projects)||!Array.isArray(jobs)||!Array.isArray(connections)||projects.length>=100||jobs.length>=100||!Number.isInteger(limit)||limit<1||limit>3)return fail('incomplete_inventory');
 if(projects.some(p=>!p||!validId(p.id))||jobs.some(j=>!j||typeof j.platform!=='string')||connections.some(c=>!c||typeof c.platform!=='string'))return fail('invalid_inventory');
 const active=connections.filter(c=>c.platform==='youtube'&&c.status==='active');
 if(active.length!==1||!active[0].id)return fail('ambiguous_channel');
 let parent=projects.find(p=>p.id===anchor&&Number(p.episode_number)===20);
 if(!parent)return fail('missing_anchor');
 let lastConfirmed=20;
 const candidates=[];
 let reason='buffer_limit';
 for(let n=21;n<=120;n++){
  const rows=projects.filter(p=>Number(p.episode_number)===n);
  const records=jobs.filter(j=>j.platform==='youtube'&&Number(String(j.title||'').match(/\bPart\s+(\d+)\b/i)?.[1])===n);
  if(rows.length!==1||rows[0].parent_project_id!==parent.id){reason=rows.length===0?'missing_project':'ambiguous_lineage';break;}
  parent=rows[0];
  if(records.length){
   if(!candidates.length&&records.length===1&&records[0].connection_id===active[0].id&&records[0].status==='published'&&records[0].privacy==='public'&&records[0].provider_post_id){lastConfirmed=n;continue;}
   reason='existing_job_requires_review';break;
  }
  candidates.push({episode:n,projectId:parent.id});
  if(candidates.length===limit)break;
  if(n===120)reason='series_limit';
 }
 return {complete:true,reason,lastConfirmed,candidates,publication_authorized:false};
}

// Resolve the runner's effective authorization exactly as the scheduled job does.
export function resolveRunnerAuthorization(env){
 const raw=String(env?.FACELESSLAB_AUTHORIZED_EPISODE||'');
 return env?.FACELESSLAB_CONTINUATION_ENABLED==='true'&&/^\d{2,4}$/.test(raw)&&Number(raw)>=23?Number(raw):21;
}
export function inspectIntegratedReadiness({plan,episodes,health,env}={}){
 const runnerEpisode=resolveRunnerAuthorization(env);
 const next=plan?.complete===true&&Number.isInteger(plan.lastConfirmed)?plan.lastConfirmed+1:null;
 const reasons=[];
 if(next===null)reasons.push('incomplete_inventory');
 if(!Array.isArray(episodes)||episodes[0]?.episode!==next||episodes[0]?.asset_status!=='saved_assets_ready')reasons.push('next_saved_assets_not_ready');
 if(next!==runnerEpisode)reasons.push('runner_episode_not_next');
 if(next!==health?.authorized_episode)reasons.push('worker_episode_not_next');
 if(env?.FACELESSLAB_PAUSE==='true')reasons.push('runner_paused');
 const gate=validatePublicPublishingHealth(health,runnerEpisode);
 reasons.push(...gate.reasons);
 return {next_episode:next,runner_episode:runnerEpisode,worker_episode:Number.isInteger(health?.authorized_episode)?health.authorized_episode:null,configuration_aligned:reasons.length===0,blockers:[...new Set(reasons)],publication_authorized:false,render_verified:false,budget_verified:false};
}

// Validate identity independently of the streamed byte count. Do not consume
// or repair an ambiguous checkpoint, and never retry a mutating request.
export function validateCheckpointDownload(response,backup){
 const h=response?.headers;
 if(!response?.ok||!h||!backup||typeof backup.title!=="string"||!backup.title)throw Error('Checkpoint download metadata unavailable');
 let title;try{title=decodeURIComponent(h.get('x-video-title')||'');}catch{throw Error('Checkpoint title encoding invalid');}
 const size=h.get('content-length'),quality=h.get('x-video-quality'),duration=h.get('x-video-duration');
 if(title!==backup.title||h.get('content-type')!=='video/mp4'||!size||!/^\d+$/.test(size)||Number(size)!==backup.size||quality===null||Number(quality)!==720||duration===null||!Number.isFinite(Number(duration))||Math.abs(Number(duration)-Number(backup.duration))>0.001)throw Error('Checkpoint download metadata changed; manual review required');
}
export function validateCheckpointPresence(current,verified,{title,size,duration}){
 if(!current||!verified||current.id!==verified.id||current.title!==title||verified.title!==title||current.size!==size||verified.size!==size||Number(current.quality)!==720||Number(verified.quality)!==720||!Number.isFinite(duration)||!Number.isFinite(Number(current.duration))||!Number.isFinite(Number(verified.duration))||Math.abs(Number(current.duration)-duration)>0.01||Math.abs(Number(verified.duration)-duration)>0.01)throw Error('Verified checkpoint changed or disappeared; no upload queued');
 return true;
}

// Resource evidence is deliberately conservative. An empty adaptive result
// may mean zero activity, but cannot establish verified usage for this gate.
export function sumVerifiedResourceMetric(metric,key){
 if(metric?.success!==true||!Array.isArray(metric.rows)||!metric.rows.length||metric.rows.length>=100)return null;
 let total=0;
 for(const row of metric.rows){
  const value=row?.sum?.[key];
  if(!Number.isFinite(value)||value<0)return null;
  total+=value;
  if(!Number.isFinite(total)||total>Number.MAX_SAFE_INTEGER)return null;
 }
 return total;
}
export function inspectResourceEvidence(billing,audit,now=Date.now()){
 const reasons=[],fresh=(value,maxAge)=>{const t=typeof value==="string"?Date.parse(value):NaN;return Number.isFinite(t)&&t<=now+5000&&t>=now-maxAge;};
 const today=new Date(now).toISOString().slice(0,10),bill=billing?.billable_usage,ai=billing?.ai_analytics,e=bill?.cost_evidence;
 if(!fresh(billing?.checked_at,5*60000))reasons.push('billing_snapshot_stale');
 if(!fresh(ai?.checked_at,5*60000)||ai?.today?.date!==today||ai?.period_to!==today)reasons.push('ai_snapshot_stale');
 if(!fresh(bill?.period_to,3*86400000))reasons.push('billing_period_stale');
 if(e?.profile!=='explicit-billed-cost-v3'||e.complete!==true||e.all_zero!==true||!Number.isSafeInteger(e.record_count)||e.record_count<=0||e.record_count!==bill?.record_count||e.invalid_records!==0||e.nonzero_records!==0||bill?.currency!=='USD')reasons.push('explicit_zero_cost_unverified');
 if(!fresh(audit?.checked_at,5*60000))reasons.push('resource_snapshot_stale');
 if(audit?.r2_storage?.source==='cloudflare_account_connector'&&!fresh(audit.r2_storage.checked_at,75*60000))reasons.push('r2_connector_snapshot_stale');
 return {profile:'resource-evidence-v3',accepted:reasons.length===0,reasons};
}

// A seven-day reported total includes the current UTC day. Using the full
// nonnegative aggregate for a daily threshold is intentionally conservative.
// Adaptive telemetry may be delayed or estimated; this is not a billing guarantee.
export function inspectQueueUsageEvidence(audit,now=Date.now()){
 const unavailable=reason=>({value:null,basis:'unavailable',reason});
 const checked=Date.parse(audit?.checked_at||'');
 if(!Number.isFinite(checked)||checked>now+5000||now-checked>300000||new Date(checked).toISOString().slice(0,10)!==new Date(now).toISOString().slice(0,10))return unavailable('stale_or_wrong_utc_day');
 const daily=audit?.queues_daily;
 const value=sumVerifiedResourceMetric(daily,'billableOperations');
 if(value!==null)return {value,basis:'reported_current_utc_day',reason:null};
 if(daily?.success!==true||!Array.isArray(daily.rows)||daily.rows.length!==0)return unavailable('daily_metric_failed_or_malformed');
 const wider=audit.queues_lookback;
 const start=new Date(Date.parse(new Date(checked).toISOString().slice(0,10)+'T00:00:00Z')-6*86400000).toISOString();
 if(wider?.profile!=='queue-reported-seven-day-v4'||wider.scope!=='account'||wider.includes_current_utc_day!==true||wider.period_from!==start||Date.parse(wider.period_to)!==checked)return unavailable('lookback_scope_unverified');
 const total=sumVerifiedResourceMetric(wider,'billableOperations');
 if(total===null)return unavailable('lookback_empty_or_invalid');
 return {value:total,basis:'reported_seven_day_total_against_daily_limit',reason:null};
}

/** One draft, anchored to the exact completed unpublished Part 24. */
export function planPart25Draft(projects,jobs,connections,anchor){
 const blocked=reason=>({accepted:false,action:'none',reason});
 const plan=planProductionBuffer(projects,jobs,connections,anchor,3);
 if(!plan.complete||plan.lastConfirmed!==23||plan.candidates[0]?.episode!==24)return blocked('part24_lineage_unverified');
 const parentId=plan.candidates[0].projectId;
 const parents=projects.filter(p=>p.id===parentId);
 if(parents.length!==1||parents[0].status!=='completed')return blocked('parent_not_completed');
 if(jobs.some(j=>j.platform==='youtube'&&Number(String(j.title||'').match(/\bPart\s+(\d+)\b/i)?.[1]||0)>=24))return blocked('existing_series_job_requires_review');
 const target=projects.filter(p=>Number(p.episode_number)===25);
 if(target.length===1&&target[0].parent_project_id===parentId&&plan.candidates[1]?.projectId===target[0].id)return {accepted:true,action:'reuse',parentId,projectId:target[0].id};
 if(target.length!==0||plan.reason!=='missing_project'||plan.candidates.length!==1||projects.some(p=>Number(p.episode_number)>25))return blocked('target_or_future_lineage_ambiguous');
 return {accepted:true,action:'create_draft',parentId,episode:25};
}

/** Local reservations are not evidence of a free provider account. */
export function inspectBufferScriptGate(snapshot,confirmedFreePlan,now=Date.now()){
 const reasons=[],providers=snapshot?.providers,b=snapshot?.budget;
 if(confirmedFreePlan!==true)reasons.push('external_provider_free_plan_unverified');
 const primary=Array.isArray(providers)?providers.filter(p=>p?.name==='primary'):[];
 const fallback=Array.isArray(providers)?providers.filter(p=>p?.name==='fallback'):[];
 if(snapshot?.ok!==true||primary.length!==1||fallback.length!==1||providers.length!==2||primary[0].configuration!=='eligible'||primary[0].model!=='openai/gpt-oss-20b'||primary[0].health!=='healthy'||primary[0].cooldown_until!==null||fallback[0].configuration!=='disabled')reasons.push('provider_not_ready');
 if(!b||b.utc_date!==new Date(now).toISOString().slice(0,10)||b.request_cap!==30||b.completion_token_cap!==90000||!Number.isSafeInteger(b.requests)||b.requests<0||b.requests+2>30||!Number.isSafeInteger(b.reserved_completion_tokens)||b.reserved_completion_tokens<0||b.reserved_completion_tokens+9500>90000)reasons.push('text_reservation_headroom_unverified');
 return {accepted:reasons.length===0,reasons};
}
