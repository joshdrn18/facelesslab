import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { inspectSceneSimilarity } from './scene-similarity.mjs';
import { validatedCueWords,speechAlignedWeights } from './speech-timeline.mjs';

import {parallaxGraph,validateForeground} from './scene-parallax.mjs';

import {planSceneGrades,gradingFilter,measureSourceExposure,protectSourceGrade} from './scene-grading.mjs';

import {atmospherePlan,atmosphereFilter} from './scene-atmosphere.mjs';

import {planTransitions,transitionGraph} from './scene-transitions.mjs';

import {planComposition,compositionFilter} from './scene-composition.mjs';
import {planSoundDesign,synthesizeSoundWav} from './sound-design.mjs';

export const RENDER_PROFILE = 'native-cinematic-v25';
// Resolve a bounded camera vocabulary from the storyboard, never raw filter text.
export function sceneDirection(scene,index){
 const hint=String(scene?.camera_direction||'').toLowerCase().trim();
 const text=String(scene?.visual_prompt||'').toLowerCase();
 const allowed=['push','track-left','pull','track-right','hold'];
 let shot=allowed.includes(hint)?hint:null;
 if(!shot){
  if(/\b(static camera|locked.off|still camera|hold shot)\b/.test(text))shot='hold';
  else if(/\b(wide shot|establishing shot|panorama|aerial|bird.s.eye)\b/.test(text))shot='pull';
  else if(/\b(close.up|macro|extreme close)\b/.test(text))shot='push';
  else if(/\b(tracking|chase|running|sprint)\b/.test(text))shot=index%2?'track-left':'track-right';
  else shot=['push','track-left','pull','track-right'][index%4];
 }
 const transition=String(scene?.transition||'').toLowerCase().trim();
 return {shot,transition:/^(dip to black|fade to black|fade out|fade)$/i.test(transition)?'dip':'cut'};
}
export function transitionFrames(frames,fps){
 if(!Number.isInteger(frames)||frames<1||![24,30].includes(fps))throw Error('Invalid transition timing');
 return Math.max(0,Math.min(Math.round(fps*.16),Math.floor((frames-1)/4)));
}
export function sceneGrade(style){
 return style==='anime'?'eq=contrast=1.025:saturation=1.035:brightness=0.0': 'eq=contrast=1.015:saturation=1.015:brightness=0.0';
}
// Adjust the speed of the camera, not the spoken scene timing.
export function sceneMotion(scene,frames,fps,mode){
 if(mode==='off'||mode==='gentle')return mode;
 const seconds=frames/fps,text=String(scene?.visual_prompt||'').toLowerCase();
 if(seconds<2.5||/\b(quiet|intimate|stillness|contemplative)\b/.test(text))return 'gentle';
 if(seconds>=4&&/\b(chase|sprint|explosion|running|pursuit)\b/.test(text))return 'dynamic';
 return mode;
}
export function planEditorialPacing(scenes,frames,fps,motion){
 if(!Array.isArray(scenes)||!Array.isArray(frames)||scenes.length!==frames.length||!scenes.length||![24,30].includes(fps)||frames.some(n=>!Number.isInteger(n)||n<1)||!['off','gentle','cinematic','dynamic'].includes(motion))throw Error('Invalid editorial timeline');
 let cursor=0,previousShot=null;
 return scenes.map((scene,i)=>{
  const original=sceneDirection(scene,i),seconds=frames[i]/fps;
  const explicit=['push','track-left','pull','track-right','hold'].includes(String(scene?.camera_direction||'').trim().toLowerCase());
  const text=String(scene?.visual_prompt||'').toLowerCase();
  const quiet=/\b(quiet|intimate|stillness|contemplative|grief|mourning|meditation)\b/.test(text);
  const action=/\b(chase|sprint|explosion|running|pursuit|battle|escape)\b/.test(text);
  const role=i===0?'hook':i===scenes.length-1?'closing':quiet?'breather':action?'action':'development';
  let shot=original.shot,mode=sceneMotion(scene,frames[i],fps,motion);
  const constrained=/\b(static camera|locked.off|still camera|hold shot|wide shot|establishing shot|panorama|aerial|bird.s.eye|close.up|macro|extreme close)\b/.test(text);
  let reason='storyboard';
  if(motion==='off'){shot='hold';mode='off';reason='motion-disabled';}
  else if(!explicit&&!constrained){
   if(quiet){shot='hold';mode='gentle';reason='quiet-beat';}
   else if(i===0&&seconds>=2.5&&!action){shot='push';reason='opening-focus';}
   else if(i===scenes.length-1&&seconds>=3&&!action){shot='pull';reason='closing-release';}
   else if(shot===previousShot&&seconds>=2.5){shot=shot==='push'?'pull':'push';reason='shot-variety';}
  }
  const row={scene:i+1,role,start_frame:cursor,frames:frames[i],shot,motion:mode,reason};
  cursor+=frames[i];previousShot=shot;return row;
 });
}
export const AUDIO_MASTER_FILTER='loudnorm=I=-16:TP=-1.5:LRA=7,aresample=48000';
// Remove low-frequency rumble before mixing, without modifying narration timing.
export const NARRATION_FILTER='highpass=f=65:p=2';
export function allocateSceneFrames(weights, seconds, fps=30) {
  if(!Array.isArray(weights)||!weights.length||weights.length>20||weights.some(w=>!Number.isFinite(w)||w<=0))throw Error('Invalid scene weights');
  if(!Number.isFinite(seconds)||seconds<1||seconds>181||![24,30].includes(fps))throw Error('Invalid render duration or FPS');
  const total=Math.round(seconds*fps);
  if(total<weights.length)throw Error('Insufficient frames');
  const sum=weights.reduce((a,b)=>a+b,0);
  if(!Number.isFinite(sum))throw Error('Invalid total weight');
  let cumulative=0,prev=0;
  return weights.map((w,i)=>{
    cumulative+=w;
    const end=i===weights.length-1?total:Math.min(total-(weights.length-i-1),Math.max(prev+1,Math.round(total*cumulative/sum)));
    const count=end-prev;prev=end;return count;
  });
}

// Quintic easing reaches peak speed at 1.875 times average speed.
export function cameraTravel({fps,frames,mode='cinematic',direction='push',baseZoom=1.04,maxZoom=1.18,motionScale=1,panScale=.16,contain=false}){
 if(![24,30].includes(fps)||!Number.isSafeInteger(frames)||frames<1||frames>181*fps||!['off','gentle','cinematic','dynamic'].includes(mode)||!['push','pull','track-left','track-right','hold'].includes(direction))throw Error('Invalid camera travel');
 if(![baseZoom,maxZoom,motionScale,panScale].every(Number.isFinite)||baseZoom<1||maxZoom<baseZoom||maxZoom>1.18||motionScale<.4||motionScale>1||panScale<.05||panScale>.16)throw Error('Invalid travel bounds');
 const seconds=(frames-1)/fps;
 const hold=mode==='off'||direction==='hold'||seconds<.5;
 const strength={off:0,gentle:.035,cinematic:.065,dynamic:.10}[mode];
 const speed={off:0,gentle:.020,cinematic:.034,dynamic:.044}[mode];
 const amount=hold?0:Math.min(maxZoom-baseZoom,strength*motionScale,seconds*.018*motionScale,seconds*speed/1.875);
 const trackZoom=Math.min(maxZoom,1.08+amount*.35);
 const nominal=contain?.08:panScale;
 const modeScale={off:0,gentle:.60,cinematic:1,dynamic:1}[mode];
 // Crop travel expressed as a fraction of the final frame, after magnification.
 const travelFraction=Math.max(0,trackZoom-1);
 const pan=hold||travelFraction===0?0:Math.min(nominal*modeScale*Math.min(1,seconds/1.75),seconds*speed/(1.875*travelFraction));
 return {hold,seconds,amount,trackZoom,pan,vertical:pan*.4375,peakTrackSpeed:seconds>0?1.875*travelFraction*pan/seconds:0,peakZoomSpeed:seconds>0?1.875*amount/seconds:0};
}
export function cameraFilter(width,height,fps,frames,index,mode='cinematic',direction=null,composition=null){
  if(![480,720,1080].includes(width)||!Number.isInteger(height)||height%2||height<width||![24,30].includes(fps)||!Number.isSafeInteger(frames)||frames<1||!Number.isSafeInteger(index)||index<0)throw Error('Invalid camera settings');
  const contain=composition?.fit==='contain';
  const motionSafe=contain&&mode!=='off'&&direction!=='hold'&&(frames-1)/fps>=.5;
  const base=composition?compositionFilter(width,height,composition,{motionSafe}):'scale='+width+':'+height+':force_original_aspect_ratio=increase:flags=lanczos,crop='+width+':'+height+',setsar=1';
  if(mode==='off'||direction==='hold'||(frames-1)/fps<.5)return base+',fps='+fps;
  if(composition&&(!Number.isFinite(composition.maxZoom)||composition.maxZoom<1.035||composition.maxZoom>1.12||!Number.isFinite(composition.motionScale)||composition.motionScale<.4||composition.motionScale>1||!Number.isFinite(composition.panScale)||composition.panScale<.05||composition.panScale>.16))throw Error('Invalid composition motion');
  if(!['gentle','cinematic','dynamic'].includes(mode))throw Error('Unsupported motion mode');
  const p='min(1,max(0,on/'+Math.max(1,frames-1)+'))';
  // Quintic easing with zero acceleration and velocity at both endpoints.
  const ease='('+p+'*'+p+'*'+p+'*(10-15*'+p+'+6*'+p+'*'+p+'))';
  const shot=({push:0,'track-left':1,pull:2,'track-right':3})[direction]??index%4;
  const baseZoom=composition?1.02:1.04;
  const maxZoom=contain?Math.min(1.045,composition.maxZoom):composition?.maxZoom??1.18;
  const {amount,trackZoom,pan,vertical}=cameraTravel({fps,frames,mode,direction:['push','track-left','pull','track-right'][shot],baseZoom,maxZoom,motionScale:composition?.motionScale??1,panScale:composition?.panScale??.16,contain});
  const z=shot===0?'('+baseZoom+'+'+amount+'*'+ease+')':shot===2?'('+(baseZoom+amount)+'-'+amount+'*'+ease+')':String(trackZoom);
  const ax=contain?.5:composition?.anchorX??.5,ay=contain?.5:composition?.anchorY??.5;
  const x='(W-W/'+z+')*('+ax+(shot===1?'-'+pan+'*'+ease:shot===3?'+'+pan+'*'+ease:'')+')';
  const y='(H-H/'+z+')*('+ay+(shot===1?'+'+vertical+'*'+ease:shot===3?'-'+vertical+'*'+ease:'')+')';
  const right='('+x+'+W/'+z+')',bottom='('+y+'+H/'+z+')';
  // Continuous fractional source coordinates, cubic interpolation. Unlike zoompan,
  // the crop window is not rounded to an integer pixel before resampling.
  return base+',format=yuv444p'+
    ",perspective=x0='"+x+"':y0='"+y+"':x1='"+right+"':y1='"+y+"':x2='"+x+"':y2='"+bottom+"':x3='"+right+"':y3='"+bottom+"':sense=source:eval=frame:interpolation=cubic,setsar=1,fps="+fps;
}
function assTime(seconds){
  const ticks=Math.max(0,Math.round(seconds*100));
  return Math.floor(ticks/360000)+':'+String(Math.floor(ticks/6000)%60).padStart(2,'0')+':'+String(Math.floor(ticks/100)%60).padStart(2,'0')+'.'+String(ticks%100).padStart(2,'0');
}
export function captionLayout(words, maxColumns=26){
 const safe=words.map(w=>String(w).replace(/[{}\\]/g,' ').replace(/\s+/g,' ').trim());
 const length=s=>[...s].reduce((n,ch)=>n+(/[MW@%]/.test(ch)?1.4:/[ilI.,'!]/.test(ch)?.55:1),0);
 const total=length(safe.join(' '));
 let split=-1,best=Infinity;
 if(total>maxColumns&&safe.length>1){
  for(let i=1;i<safe.length;i++){
   const left=length(safe.slice(0,i).join(' ')),right=length(safe.slice(i).join(' '));
   const score=Math.max(left,right)+Math.abs(left-right)*.2;
   if(score<best){best=score;split=i;}
  }
 }
 const maxLine=split<0?total:Math.max(length(safe.slice(0,split).join(' ')),length(safe.slice(split).join(' ')));
 const scale=Math.max(55,Math.min(100,Math.floor(100*maxColumns/Math.max(1,maxLine))));
 return {words:safe,split,scale};
}
export function formatCaptionLayout(layout,active=-1){
 const chunks=layout.words.map((word,i)=>{
  const formatted=i===active?'{\\c&H00D7FF&}'+word+'{\\c&HFFFFFF&}':word;
  return (i===0?'':i===layout.split?'\\N':' ')+formatted;
 });
 return (layout.scale<100?'{\\fscx'+layout.scale+'\\fscy'+layout.scale+'}':'')+chunks.join('');
}
export function buildCaptionAss(cues,duration,width,height){
  if(!Array.isArray(cues)||!cues.length||cues.length>500)throw Error('Invalid caption cues');
  const font=Math.round(width*.053),margin=Math.round(height*.20);
  const header='[Script Info]\nScriptType: v4.00+\nPlayResX: '+width+'\nPlayResY: '+height+'\nWrapStyle: 0\nScaledBorderAndShadow: yes\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,DejaVu Sans,'+font+',&H00FFFFFF,&H0000D7FF,&H00101010,&H80000000,-1,0,0,0,100,100,0,0,1,3,1,2,'+Math.round(width*.10)+','+Math.round(width*.16)+','+margin+',1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
  const rows=cues.flatMap(c=>{
    const start=Math.max(0,Number(c.start)),end=Math.min(duration,Number(c.end));
    if(!Number.isFinite(start)||!Number.isFinite(end)||end-start<.04)return null;
    // Prevent ASS override or escape injection from arbitrary subtitle text.
    const text=String(c.text||'').replace(/[{}\\]/g,' ').replace(/\r?\n/g,' ').replace(/\s+/g,' ').trim().slice(0,220);
    if(!text)return null;
    const fade=Math.min(70,Math.floor((end-start)*1000/5));
    const line=(a,b,body)=>'Dialogue: 0,'+assTime(a)+','+assTime(b)+',Default,,0,0,0,,'+body;
    const words=validatedCueWords(c,duration);
    if(words){
      const cleaned=words.map(w=>w.text.replace(/[{}\\]/g,' ').replace(/\s+/g,' ').trim());
      // Stable phrase layout throughout the cue; only the current word changes color.
      const layout=captionLayout(cleaned),plain=formatCaptionLayout(layout);
      const events=[];let cursor=start;
      for(let i=0;i<words.length;i++){
        const a=Math.max(cursor,words[i].start),b=Math.min(end,words[i].end);
        if(a-cursor>=.01)events.push(line(cursor,a,plain));
        if(b-a>=.01)events.push(line(a,b,formatCaptionLayout(layout,i)));
        cursor=Math.max(cursor,b);
      }
      if(end-cursor>=.01)events.push(line(cursor,end,plain));
      if(events.length)return events;
    }
    const animation=fade>=15?'{\\fad('+fade+','+fade+')}':'';
    const parts=text.split(' ');
    const emphasis=parts.length>=3?parts.findIndex(w=>w.length>=6):-1;
    return line(start,end,animation+formatCaptionLayout(captionLayout(parts),emphasis));
  }).filter(Boolean);
  if(!rows.length)throw Error('No usable caption cues');
  return header+rows.join('\n')+'\n';
}
function probe(path){
  return JSON.parse(execFileSync('ffprobe',['-v','error','-show_streams','-show_format','-of','json',path],{encoding:'utf8',timeout:30000}));
}
function ffmpeg(args,cwd){
  execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-y',...args],{cwd,timeout:180000,maxBuffer:2*1024*1024,stdio:['ignore','pipe','pipe']});
}
export async function renderCinematic({scenes,voicePath,cues,outputPath,quality=720,fps=30,motion='cinematic',style='anime',atmosphere=true,soundDesign=false}){
  if(!Array.isArray(scenes)||!scenes.length||scenes.length>20)throw Error('Invalid scenes');
  if(![480,720,1080].includes(quality)||![24,30].includes(fps))throw Error('Unsupported render profile');
  const width=quality,height=quality===480?854:quality===720?1280:1920;
  const voice=resolve(voicePath),output=resolve(outputPath);
  const images=scenes.map(s=>resolve(s.imagePath));
  const foregrounds=scenes.map(s=>s.foregroundPath?resolve(s.foregroundPath):null);
  if(output===voice||images.includes(output)||foregrounds.includes(output))throw Error('Output must not overwrite input assets');
  const started=performance.now();
  const timings=[];
  const depthReport=[];
  const compositionReport=[];
  const atmosphereReport=[];
  const grades=planSceneGrades(scenes,style);
  const tonalReport=[];
  const similarity=inspectSceneSimilarity(images);
  const voiceMeta=probe(voice);
  const seconds=Number(voiceMeta.format?.duration);
  if(!voiceMeta.streams?.some(s=>s.codec_type==='audio'))throw Error('Voice asset has no audio stream');
  const aligned=speechAlignedWeights(scenes,cues,seconds);
  const frames=allocateSceneFrames(aligned||scenes.map(s=>Number(s.weight)),seconds,fps);
  const editorial=planEditorialPacing(scenes,frames,fps,motion);
  const transitions=planTransitions(scenes,frames,fps);
  const soundPlan=soundDesign===true?planSoundDesign(scenes,frames,fps,cues):{profile:'procedural-sfx-v3',events:[],speech_timing:'disabled'};
  const work=await mkdtemp(join(tmpdir(),'faceless-native-'));
  try{
    const list=[];
    for(let i=0;i<scenes.length;i++){
      const sceneStarted=performance.now();
      const image=images[i];
      if((await stat(image)).size<=0)throw Error('Empty scene image '+(i+1));
      const segment='scene-'+String(i).padStart(3,'0')+'.mp4';
      const direction=editorial[i];
      const sceneMode=direction.motion;
      const source=probe(image).streams?.find(s=>s.codec_type==='video');
      const composition=planComposition(scenes[i],{sourceWidth:source?.width,sourceHeight:source?.height,width,height});
      compositionReport.push({scene:i+1,...composition,applied:!foregrounds[i]});
      let tone=null;
      try{
        const sample=execFileSync('ffmpeg',['-v','error','-nostdin','-i',image,'-vf','scale=64:96:flags=area,format=gray','-frames:v','1','-threads','1','-f','rawvideo','-pix_fmt','gray','pipe:1'],{timeout:15000,maxBuffer:65536});
        if(sample.length===64*96)tone=measureSourceExposure(sample);
      }catch{/* Tone refinement is optional; the normal render and mandatory QC still run. */}
      const refined=protectSourceGrade(grades[i],tone);
      tonalReport.push({scene:i+1,mood:grades[i].mood,adjustment:refined.adjustment,exposure_protection:refined.exposure_protection,tone});
      let filter=gradingFilter(refined.grade);
      const ambient=atmospherePlan({scene:scenes[i],index:i,width,height,fps,frames:frames[i],enabled:atmosphere===true&&motion!=='off'});
      const effect=atmosphereFilter(ambient);
      if(effect)filter+=','+effect;
      atmosphereReport.push({scene:i+1,mood:ambient.mood,particles:ambient.particles.length,detail_protection:ambient.detail_protection===true});
      const incoming=transitions[i-1],outgoing=transitions[i];
      if(incoming?.kind==='dip')filter+=',fade=t=in:s=0:n='+incoming.frames;
      if(outgoing?.kind==='dip')filter+=',fade=t=out:s='+(frames[i]-outgoing.frames-1)+':n='+outgoing.frames;
      const args=['-threads','1','-loop','1','-framerate',String(fps)];
      args.push('-i',image);
      if(foregrounds[i]){
        if(foregrounds[i]===image||scenes[i].layeredBackground!==true)throw Error('Parallax requires independent clean background and foreground assets');
        const alpha=validateForeground(foregrounds[i],width,height);
        const shot=direction.shot==='hold'?'hold':direction.shot==='track-right'?'track-right':direction.shot==='track-left'?'track-left':i%2?'track-right':'track-left';
        const graph=parallaxGraph({width,height,fps,frames:frames[i],mode:sceneMode,direction:shot});
        args.push('-loop','1','-framerate',String(fps),'-i',foregrounds[i],'-filter_complex_threads','1','-filter_complex',graph+','+filter+'[v]','-map','[v]');
        depthReport.push({scene:i+1,mode:'two-plane',...alpha});
      }else{
        args.push('-vf',cameraFilter(width,height,fps,frames[i],i,sceneMode,direction.shot,composition)+','+filter,'-filter_threads','1');
      }
      args.push('-frames:v',String(frames[i]),'-an','-c:v','libx264','-threads','2','-preset','fast','-crf','19','-pix_fmt','yuv420p','-r',String(fps),segment);
      ffmpeg(args,work);
      let edited=segment;
      if(incoming&&['dissolve','reveal'].includes(incoming.kind)){
        const previous='scene-'+String(i-1).padStart(3,'0')+'.mp4';
        edited='transition-'+String(i).padStart(3,'0')+'.mp4';
        const graph=transitionGraph({...incoming,previousFrames:frames[i-1],currentFrames:frames[i],fps});
        ffmpeg(['-i',previous,'-i',segment,'-filter_complex_threads','1','-filter_complex',graph,'-map','[v]','-frames:v',String(frames[i]),'-an','-c:v','libx264','-threads','2','-preset','fast','-crf','19','-pix_fmt','yuv420p','-r',String(fps),edited],work);
      }
      list.push("file '"+edited+"'");
      timings.push({scene:i+1,frames:frames[i],elapsed_ms:Math.round(performance.now()-sceneStarted)});
      // Only the most recent source segment is needed for the next transition.
      // Keep edited segments for the final concat; discard superseded originals.
      if(i>0){const prev='scene-'+String(i-1).padStart(3,'0')+'.mp4';if(!list.includes("file '"+prev+"'"))await rm(join(work,prev),{force:true});}
    }
    await writeFile(join(work,'scenes.txt'),list.join('\n')+'\n');
    const args=['-f','concat','-safe','0','-i','scenes.txt','-i',voice];
    const mixed=soundPlan.events.length>0;
    if(mixed){
      await writeFile(join(work,'foley.wav'),synthesizeSoundWav(soundPlan));
      const graph='[1:a]'+NARRATION_FILTER+',aresample=48000,aformat=channel_layouts=stereo,asplit=2[narration][key];[2:a]aformat=channel_layouts=stereo,highpass=f=85,lowpass=f=6000[fx];[fx][key]sidechaincompress=threshold=0.025:ratio=6:attack=15:release=180[ducked];[narration][ducked]amix=inputs=2:duration=first:normalize=0,'+AUDIO_MASTER_FILTER+'[master]';
      args.push('-i','foley.wav','-filter_complex',graph,'-map','0:v:0','-map','[master]');
    }else args.push('-map','0:v:0','-map','1:a:0');
    if(cues?.length){
      await writeFile(join(work,'captions.ass'),buildCaptionAss(cues,seconds,width,height));
      // Burn captions AFTER camera motion so subtitle positions stay stable.
      args.push('-vf','ass=captions.ass','-filter_threads','1','-c:v','libx264','-threads','2','-preset','fast','-crf','20');
    }else args.push('-c:v','copy');
    args.push('-c:a','aac','-b:a','160k');
    if(!mixed)args.push('-af',NARRATION_FILTER+','+AUDIO_MASTER_FILTER);
    args.push('-t',String(seconds),'-movflags','+faststart',output);
    ffmpeg(args,work);
    const rendered=probe(output),v=rendered.streams?.find(s=>s.codec_type==='video'),a=rendered.streams?.find(s=>s.codec_type==='audio');
    if(!v||!a||v.width!==width||v.height!==height||v.codec_name!=='h264'||Math.abs(Number(rendered.format.duration)-seconds)>.15)throw Error('Native render validation failed');
    ffmpeg(['-xerror','-i',output,'-f','null','-'],work);
    return {profile:RENDER_PROFILE,width,height,fps,performance:{elapsed_ms:Math.round(performance.now()-started),scene_timings:timings,render_speed:Number((seconds*1000/Math.max(1,performance.now()-started)).toFixed(3))},grading:{profile:'source-aware-color-v3',moods:grades.map(g=>g.mood),source_tones:tonalReport},atmosphere:{profile:'restrained-atmosphere-v3',scenes:atmosphereReport},transitions:{profile:'frame-preserving-v3',processing:'bounded-prefix',boundaries:transitions},composition:{profile:'shot-aware-crop-budget-v3',scenes:compositionReport},depth:{layered_scenes:depthReport.length,flat_scenes:scenes.length-depthReport.length,details:depthReport},similarity,editorial:{profile:'editorial-pacing-v1',scenes:editorial},scene_timing:aligned?'verified-word-timestamps':'weighted-estimate',audio_mastering:{profile:'narration-first-v3',target_lufs:-16,true_peak_target_db:-1.5,rumble_highpass_hz:65},sound_design:{profile:soundPlan.profile,enabled:soundDesign===true,mixed,ducking:mixed?'speech-sidechain':null,speech_timing:soundPlan.speech_timing,events:soundPlan.events},frames:frames.reduce((a,b)=>a+b,0),duration:Number(rendered.format.duration),bytes:(await stat(output)).size};
  }finally{await rm(work,{recursive:true,force:true});}
}
