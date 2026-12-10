const validId=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const positiveBytes=value=>value!==null&&value!==undefined&&value!==''&&Number.isSafeInteger(Number(value))&&Number(value)>0;
const validTime=v=>(typeof v==='number'||(typeof v==='string'&&v.trim()!==''))&&Number.isFinite(Number(v));
const stageStatus=(ready,reported)=>ready?'ready':['queued','processing'].includes(reported)?'in_progress':reported==='failed'?'failed':'missing';
export function inspectSavedAssets(scriptState,voice,visuals,subtitles){
 const scenes=Array.isArray(scriptState?.script?.scenes)?scriptState.script.scenes:[];
 const ids=scenes.map(s=>Number(s?.scene)).sort((a,b)=>a-b);
 const scriptReady=scriptState?.status==='completed'&&validId(scriptState.generation_id)&&ids.length>0&&ids.length<=20&&ids.every((id,i)=>id===i+1);
 const voiceReady=voice?.status==='completed'&&validId(voice?.voice?.generation_id)&&voice.generation_id===voice.voice.generation_id&&positiveBytes(voice.voice.bytes);
 const source=Array.isArray(visuals?.visuals)?visuals.visuals:[];
 const missingScenes=[],ambiguousScenes=[],generationIds=new Set();
 const unexpectedScenes=source.filter(v=>!ids.includes(Number(v?.scene_number))).length;
 for(const id of ids){
  const rows=source.filter(v=>Number(v?.scene_number)===id);
  if(rows.length>1){ambiguousScenes.push(id);continue;}
  const row=rows[0];
  if(!row||!validId(row.generation_id)||!positiveBytes(row.bytes)){missingScenes.push(id);continue;}
  if(generationIds.has(row.generation_id))ambiguousScenes.push(id);
  generationIds.add(row.generation_id);
 }
 const cues=subtitles?.subtitles?.cues;
 const subtitleReady=validId(subtitles?.generation_id)&&Array.isArray(cues)&&cues.length>0&&cues.every(c=>validTime(c?.start)&&validTime(c?.end)&&Number(c.start)>=0&&Number(c.end)>Number(c.start)&&typeof c.text==='string'&&c.text.trim().length>0);
 const visualReady=scriptReady&&Array.isArray(visuals?.visuals)&&missingScenes.length===0&&ambiguousScenes.length===0&&unexpectedScenes===0;
 const departments={script:stageStatus(scriptReady,scriptState?.status),voice:stageStatus(voiceReady,voice?.status),visuals:ambiguousScenes.length||unexpectedScenes?'ambiguous':visualReady?'ready':'missing',subtitles:subtitleReady?'ready':'missing'};
 const blockers=Object.entries(departments).filter(([,status])=>status!=='ready').map(([department,status])=>({department,status}));
 return {profile:'saved-asset-coordinator-v2',scriptReady,voiceReady,sceneCount:scenes.length,missingScenes,ambiguousScenes,unexpectedScenes,subtitleReady,departments,blockers,ready:blockers.length===0,next_action:blockers.length?'inspect_existing_assets':'validate_and_render',inference_allowed:false};
}

export function planProductionBuffer(projects,jobs,connections,anchor,limit=3){
 const fail=reason=>({complete:false,reason,lastConfirmed:null,candidates:[],publication_authorized:false});
 if(!Array.isArray(projects)||!Array.isArray(jobs)||!Array.isArray(connections)||projects.length>=100||jobs.length>=100||!Number.isInteger(limit)||limit<1||limit>3)return fail('incomplete_inventory');
 if(new Set(projects.map(p=>p?.id)).size!==projects.length||projects.some(p=>!p||!validId(p.id))||jobs.some(j=>!j||typeof j.platform!=='string')||connections.some(c=>!c||typeof c.platform!=='string'))return fail('invalid_inventory');
 const active=connections.filter(c=>c.platform==='youtube'&&c.status==='active');
 if(active.length!==1||typeof active[0].id!=='string'||!active[0].id)return fail('ambiguous_channel');
 const anchors=projects.filter(p=>p.id===anchor&&Number(p.episode_number)===20);
 if(anchors.length!==1)return fail(anchors.length?'ambiguous_anchor':'missing_anchor');
 let parent=anchors[0];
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


export const RELEASE_PROFILE='release-readiness-v3';
export const SERIES_ANCHOR='1e64e2f0-7d59-41b4-999b-1d992da26b0a';
// This helper is read-only. Even complete saved assets do not authorize publication.
export async function readReleaseSnapshot(read, {anchor=SERIES_ANCHOR, runnerEpisode=null}={}){
 const [projectData,jobData,connectionData,health]=await Promise.all(['/api/projects','/api/publishing/jobs','/api/publishing/connections','/api/admin/publishing/health'].map(read));
 const plan=planProductionBuffer(projectData?.projects,jobData?.jobs,connectionData?.connections,anchor);
 const episodes=[];
 for(const candidate of plan.candidates){
  try{
   const states=await Promise.all(['script','voice','visuals','subtitles'].map(stage=>read('/api/projects/'+candidate.projectId+'/'+stage)));
   const r=inspectSavedAssets(...states);
   episodes.push({episode:candidate.episode,asset_status:r.ready?'saved_assets_ready':'blocked',departments:r.departments,missing_scenes:r.missingScenes,ambiguous_scenes:r.ambiguousScenes,unexpected_scenes:r.unexpectedScenes,scene_count:r.sceneCount});
  }catch{episodes.push({episode:candidate.episode,asset_status:'audit_unavailable'});}
 }
 const next=plan.complete&&Number.isInteger(plan.lastConfirmed)&&plan.lastConfirmed<120?plan.lastConfirmed+1:null;
 const authorized=Number.isInteger(health?.authorized_episode)?health.authorized_episode:null;
 const blockers=[];
 if(!plan.complete)blockers.push('incomplete_inventory');
 if(next===null||episodes[0]?.episode!==next||episodes[0]?.asset_status!=='saved_assets_ready')blockers.push('next_saved_assets_not_ready');
 if(next===null||authorized!==next)blockers.push('worker_episode_not_next');
 if(runnerEpisode===null)blockers.push('runner_authorization_not_checked');
 else if(runnerEpisode!==next)blockers.push('runner_episode_not_next');
 if(health?.paused!==false)blockers.push('publishing_paused_or_unavailable');
 if(health?.pilot_deadline_protection!==true)blockers.push('deadline_protection_unavailable');
 if(health?.unknown_uploads!==0)blockers.push('uncertain_uploads_or_missing_status');
 if(plan.reason==='ambiguous_lineage'||plan.reason==='existing_job_requires_review')blockers.push(plan.reason);
 blockers.push('fresh_budget_not_verified','render_not_verified','visual_review_not_verified','publication_permission_not_verified');
 return {profile:RELEASE_PROFILE,checked_at:new Date().toISOString(),inventory_complete:plan.complete,stop_reason:plan.reason,last_confirmed:plan.lastConfirmed,next_episode:next,episodes,worker_episode:authorized,runner_episode:runnerEpisode,paused:health?.paused===false?false:health?.paused===true?true:null,unknown_uploads:Number.isSafeInteger(health?.unknown_uploads)?health.unknown_uploads:null,deadline_protection:health?.pilot_deadline_protection===true,blockers:[...new Set(blockers)],publication_authorized:false,budget_verified:false,render_verified:false,visual_review_verified:false,noInference:true,noBackupWrite:true,noPublishing:true};
}
