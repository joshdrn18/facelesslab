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
