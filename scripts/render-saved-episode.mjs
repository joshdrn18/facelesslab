import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { inspectSceneContinuity, CONTINUITY_QC_PROFILE, summarizeCharacterEvidence } from '../src/continuity-qc.js';
import { renderCinematic, RENDER_PROFILE } from './native-cinematic-render.mjs';

// Retry once with a static, frame-preserving edit, only for isolated severe jitter.
export async function renderWithCorrection(options,{render,inspect,canRetry=()=>true}){
 const started=performance.now();
 const initial=await render(options);
 const expected={width:options.quality,height:options.quality===480?854:options.quality===720?1280:1920,fps:options.fps};
 const first=await inspect(options.outputPath,expected);
 const eligible=first?.passed===false&&Array.isArray(first.errors)&&first.errors.length===1&&first.errors[0]==='EXCESSIVE_MOTION_REVERSALS';
 if(!eligible||!canRetry(Math.ceil(performance.now()-started)))return {...initial,media_quality:first,correction:{attempted:false,reason:eligible?'deadline-budget':'not-eligible'}};
 const safe={...options,motion:'off',atmosphere:false,scenes:options.scenes.map(s=>({...s,camera_direction:'hold',transition:'cut'}))};
 const corrected=await render(safe);
 const quality=await inspect(options.outputPath,expected);
 return {...corrected,media_quality:quality,correction:{attempted:true,profile:'static-safe-v1',initial_errors:first.errors,passed:quality.passed===true}};
}

export async function renderSavedEpisode({projectId,scriptState,voice,visuals,subtitles,workdir,outputPath,download,render=renderCinematic,soundDesign=false,inspect=null,canRetry=()=>true}){
 if(!/^[a-f0-9-]{36}$/i.test(projectId)||typeof download!=='function')throw Error('Invalid saved episode');
 const script=scriptState?.script;
 const ordered=Array.isArray(script?.scenes)?[...script.scenes].sort((a,b)=>Number(a.scene)-Number(b.scene)):[];
 if(!ordered.length||ordered.length>20||ordered.some((s,i)=>Number(s.scene)!==i+1))throw Error('Invalid scene order');
 const meta=Array.isArray(visuals?.visuals)?visuals.visuals:[];
 const audio=voice?.voice;
 const captions=subtitles?.subtitles?.cues;
 if(!audio?.generation_id||!Array.isArray(captions)||!captions.length)throw Error('Saved audio or captions missing');
 const sceneMeta=ordered.map(scene=>{
  const matches=meta.filter(m=>Number(m.scene_number)===Number(scene.scene));
  if(matches.length!==1||!/^[a-f0-9-]{36}$/i.test(matches[0].generation_id||''))throw Error('Missing or ambiguous scene visual '+scene.scene);
  return matches[0];
 });
 const continuity=[];
 for(let i=0;i<ordered.length;i++){
  const qc=await inspectSceneContinuity(script,ordered[i],sceneMeta[i]);
  continuity.push({scene:i+1,...qc});
  if(!qc.passed)throw Error('Character/world continuity gate rejected scene '+(i+1)+': '+qc.errors.join(', '));
 }
 const weights=ordered.map(s=>String(s.voiceover||'').trim().split(/\s+/).filter(Boolean).length);
 const chosen=weights.every(w=>w>0)?weights:ordered.map(s=>Number(s.duration_seconds));
 if(chosen.some(w=>!Number.isFinite(w)||w<=0))throw Error('Invalid scene duration weights');
 const root='/api/projects/'+projectId;
 const voicePath=join(workdir,'native-voice');
 await writeFile(voicePath,await download(root+'/voice/audio',20*1024*1024));
 const scenes=[],seenHashes=new Set();
 for(let i=0;i<ordered.length;i++){
  const imagePath=join(workdir,'native-scene-'+i);
  const bytes=await download(root+'/visuals/'+sceneMeta[i].generation_id+'/image',8*1024*1024);
  const digest=createHash('sha256').update(bytes).digest('hex');
  if(sceneMeta[i].content_sha256&&sceneMeta[i].content_sha256!==digest)throw Error('Saved scene image integrity mismatch: '+(i+1));
  if(seenHashes.has(digest))throw Error('Duplicate scene image bytes: '+(i+1)+'; no render started');
  seenHashes.add(digest);
  await writeFile(imagePath,bytes);
  scenes.push({imagePath,weight:chosen[i],voiceover:ordered[i].voiceover,camera_direction:ordered[i].camera_direction,visual_prompt:ordered[i].visual_prompt,transition:ordered[i].transition,lighting_mood:ordered[i].lighting_mood,atmosphere:ordered[i].atmosphere,shot_size:ordered[i].shot_size,focal_point:ordered[i].focal_point});
 }
 const options={scenes,voicePath,cues:captions.map(c=>({start:Number(c.start),end:Number(c.end),text:String(c.text||''),...(Array.isArray(c.words)?{words:c.words}:{})})),outputPath,quality:720,fps:30,motion:'cinematic',soundDesign:soundDesign===true};
 const result=typeof inspect==='function'?await renderWithCorrection(options,{render,inspect,canRetry}):await render(options);
 return {...result,continuity:{profile:CONTINUITY_QC_PROFILE,passed:true,visual_identity_verified:false,character_evidence:summarizeCharacterEvidence(continuity),scenes:continuity}};
}

export { RENDER_PROFILE };
