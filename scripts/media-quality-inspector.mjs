import { execFileSync, spawnSync } from 'node:child_process';

import {inspectCadence,inspectVisualSamples} from './visual-temporal-qc.mjs';

export const QUALITY_PROFILE='media-qc-v5';
export function parseAudioLoudness(log){
 const summaries=[...String(log).matchAll(/Integrated loudness:\s*I:\s*(-?(?:\d+(?:\.\d+)?|inf))\s*LUFS[\s\S]*?Loudness range:\s*LRA:\s*(-?(?:\d+(?:\.\d+)?|inf))\s*LU[\s\S]*?True peak:\s*Peak:\s*(-?(?:\d+(?:\.\d+)?|inf))\s*dBFS/gi)];
 const last=summaries.at(-1);
 if(!last)return null;
 const parse=v=>v.toLowerCase()==='-inf'?null:Number(v);
 return {integrated_lufs:parse(last[1]),loudness_range_lu:parse(last[2]),true_peak_dbfs:parse(last[3])};
}
export function evaluateAudioLoudness(measured){
 const errors=[],warnings=[];
 if(!measured||!Number.isFinite(measured.integrated_lufs)||!Number.isFinite(measured.true_peak_dbfs)||!Number.isFinite(measured.loudness_range_lu)||measured.loudness_range_lu<0){errors.push('AUDIO_LOUDNESS_UNAVAILABLE');return {errors,warnings};}
 if(measured.integrated_lufs< -30)errors.push('NARRATION_TOO_QUIET');
 else if(measured.integrated_lufs< -20)warnings.push('NARRATION_BELOW_TARGET');
 if(measured.integrated_lufs> -9)errors.push('NARRATION_TOO_LOUD');
 else if(measured.integrated_lufs> -12)warnings.push('NARRATION_ABOVE_TARGET');
 if(measured.true_peak_dbfs> .5)errors.push('AUDIO_TRUE_PEAK_EXCEEDED');
 else if(measured.true_peak_dbfs> -0.5)warnings.push('AUDIO_PEAK_NEAR_CLIPPING');
 if(measured.loudness_range_lu>12)warnings.push('HIGH_AUDIO_DYNAMIC_RANGE');
 return {errors,warnings};
}
const thresholds=Object.freeze({blackMinSeconds:.6,silenceMinSeconds:1.5,freezeMinSeconds:2.5,blackPixelThreshold:.10,blackRatio:.98,silenceDb:-45,blackFailRatio:.25,silenceFailRatio:.40});
function number(value){const n=Number(value);return Number.isFinite(n)?n:null;}
function normalizeIntervals(ranges,duration){
 const sorted=ranges.map(([a,b])=>[Math.max(0,Math.min(duration,a)),Math.max(0,Math.min(duration,b))]).filter(([a,b])=>b>a).sort((a,b)=>a[0]-b[0]);
 const merged=[];
 for(const range of sorted){const last=merged.at(-1);if(last&&range[0]<=last[1]+.001)last[1]=Math.max(last[1],range[1]);else merged.push(range);}
 const seconds=merged.reduce((sum,[a,b])=>sum+b-a,0),longest=Math.max(0,...merged.map(([a,b])=>b-a));
 return {count:merged.length,seconds:Number(seconds.toFixed(3)),longest:Number(longest.toFixed(3)),ratio:Number((seconds/duration).toFixed(4))};
}
export function inspectScanLog(log,duration){
 if(!Number.isFinite(duration)||duration<=0)throw Error('Invalid media scan duration');
 const buckets={black:[],silence:[],freeze:[]};
 const open={black:null,silence:null,freeze:null};
 for(const line of String(log).split(/\r?\n/)){
  for(const [kind,prefix] of [['black','black'],['silence','silence'],['freeze','freeze']]){
   const start=line.match(new RegExp('\\b'+prefix+'_start:\\s*(-?\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?)','i'));
   const end=line.match(new RegExp('\\b'+prefix+'_end:\\s*(-?\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?)','i'));
   if(start){const n=number(start[1]);if(n!==null)open[kind]=n;}
   if(end){const n=number(end[1]);if(n!==null&&open[kind]!==null){buckets[kind].push([open[kind],n]);open[kind]=null;}}
  }
 }
 for(const kind of Object.keys(buckets))if(open[kind]!==null)buckets[kind].push([open[kind],duration]);
 return Object.fromEntries(Object.entries(buckets).map(([kind,ranges])=>[kind,normalizeIntervals(ranges,duration)]));
}
export function scoreMediaQuality({errors=[],warnings=[],scan,temporal,audioLoudness}){
 // Diagnostics only: never override the mandatory pass/fail gate.
 const clamp=n=>Math.round(Math.max(0,Math.min(100,n)));
 const available={picture:!!scan&&Number.isFinite(scan.black?.ratio)&&Number.isFinite(scan.freeze?.ratio),motion:temporal?.cadence?.passed!==undefined&&Number.isFinite(temporal?.visual?.motion_reversals)&&Number.isFinite(temporal?.visual?.frames)&&temporal.visual.frames>0,audio:Number.isFinite(audioLoudness?.integrated_lufs)&&Number.isFinite(audioLoudness?.true_peak_dbfs)&&Number.isFinite(scan?.silence?.ratio)};
 const picture=available.picture?clamp(100-160*scan.black.ratio-18*scan.freeze.ratio-(warnings.includes('SUSTAINED_LOW_EXPOSURE')?10:0)-(warnings.includes('SUSTAINED_HIGH_EXPOSURE')?10:0)):null;
 const motion=available.motion?clamp((temporal.cadence.passed?100:35)-Math.min(65,temporal.visual.motion_reversals/temporal.visual.frames*300)):null;
 const audio=available.audio?clamp(100-Math.abs(audioLoudness.integrated_lufs+16)*3-Math.max(0,audioLoudness.true_peak_dbfs+1.5)*12-scan.silence.ratio*80):null;
 const tracked=temporal?.visual?.reliable_motion_pairs,frames=temporal?.visual?.frames;
 const coverage=Number.isFinite(tracked)&&Number.isFinite(frames)&&frames>1?Math.max(0,Math.min(1,tracked/(frames-1))):null;
 const motion_evidence={reliable_pairs:Number.isFinite(tracked)?tracked:null,coverage:coverage===null?null:Number(coverage.toFixed(4)),status:coverage===null?'unavailable':coverage<.05?'limited':'measured',note:'Cadence and detected reversals are technical indicators, not proof of smooth cinematic motion.'};
 const multi=temporal?.visual?.multiscale_motion;
 const slow_motion_evidence=multi&&Number.isInteger(multi.windows)&&multi.windows>0&&Number.isInteger(multi.reliable_pairs)&&multi.reliable_pairs>=0&&multi.reliable_pairs<=multi.windows&&Number.isInteger(multi.reversals)&&multi.reversals>=0?{lag_frames:multi.lag_frames,windows:multi.windows,reliable_pairs:multi.reliable_pairs,reversals:multi.reversals,coverage:Number((multi.reliable_pairs/multi.windows).toFixed(4)),status:multi.reliable_pairs/multi.windows<.05?'limited':'measured'}:null;
 const complete=Object.values(available).every(Boolean);
 const score=complete?clamp(picture*.35+motion*.30+audio*.35):null;
 return {profile:'technical-score-v1',complete,score,components:{picture,motion,audio},motion_evidence,slow_motion_evidence,grade:errors.length?'rejected':!complete?'unrated':score>=90?'excellent':score>=75?'good':score>=60?'review':'poor',gate_passed:errors.length===0};
}
export function evaluateMediaQuality({duration,video,audio,format,scan,expected,temporal=null,audioLoudness=undefined}){
 const errors=[],warnings=[];
 if(!video||!audio)errors.push('MISSING_VIDEO_OR_AUDIO');
 if(video&&(video.width!==expected.width||video.height!==expected.height))errors.push('RESOLUTION_MISMATCH');
 if(video?.codec_name!=='h264'||video?.pix_fmt!=='yuv420p')errors.push('VIDEO_CODEC_OR_PIXEL_FORMAT');
 if(audio?.codec_name!=='aac')errors.push('AUDIO_CODEC');
 const fpsParts=String(video?.avg_frame_rate||'').split('/').map(Number);
 const fps=fpsParts.length===2&&fpsParts[1]>0?fpsParts[0]/fpsParts[1]:0;
 if(!Number.isFinite(fps)||Math.abs(fps-expected.fps)>.05)errors.push('FRAME_RATE_MISMATCH');
 const vd=number(video?.duration),ad=number(audio?.duration);
 if(vd===null||ad===null||vd<=0||ad<=0||Math.abs(vd-ad)>.25||Math.abs(vd-duration)>.25||Math.abs(ad-duration)>.25)errors.push('AUDIO_VIDEO_DURATION_MISMATCH');
 const size=number(format?.size);
 if(size===null||size<1000||size>85*1024*1024)errors.push('INVALID_MEDIA_SIZE');
 if(!scan||!['black','silence','freeze'].every(k=>Number.isFinite(scan[k]?.ratio)&&Number.isFinite(scan[k]?.longest)))errors.push('SCAN_RESULT_UNAVAILABLE');
 else{
  if(scan.black.ratio>=thresholds.blackFailRatio||scan.black.longest>=3)errors.push('EXCESSIVE_BLACK_FRAMES');
  else if(scan.black.count)warnings.push('BLACK_SEGMENTS');
  if(scan.silence.ratio>=thresholds.silenceFailRatio||scan.silence.longest>=6)errors.push('EXCESSIVE_AUDIO_SILENCE');
  else if(scan.silence.count)warnings.push('AUDIO_PAUSES');
  // Still-image storytelling can legitimately contain static shots.
  if(scan.freeze.count)warnings.push('STATIC_OR_FROZEN_SEGMENTS');
 }
 if(audioLoudness!==undefined){const signal=evaluateAudioLoudness(audioLoudness);errors.push(...signal.errors);warnings.push(...signal.warnings);}
 if(temporal){
  if(temporal.cadence?.passed!==true)errors.push('IRREGULAR_FRAME_CADENCE');
  const visual=temporal.visual;
  if(!visual||!Array.isArray(visual.warnings)||!Number.isInteger(visual.frames)||visual.frames!==temporal.cadence?.frames)errors.push('VISUAL_TEMPORAL_SCAN_UNAVAILABLE');
  else{
   warnings.push(...visual.warnings);
   // Sustained high-confidence reversals block; isolated uncertain motion only warns.
   if(visual.longest_reversal_run>=6&&visual.motion_reversals>=8)errors.push('EXCESSIVE_MOTION_REVERSALS');
  }
 }
 return {profile:QUALITY_PROFILE,passed:errors.length===0,errors,warnings,quality_score:scoreMediaQuality({errors,warnings,scan,temporal,audioLoudness}),metrics:{duration,fps,size,...scan,...(temporal?{temporal}:{}),...(audioLoudness!==undefined?{audio_loudness:audioLoudness}:{})}};
}
export function inspectMedia(path,{width=720,height=1280,fps=30}={}){
 const data=JSON.parse(execFileSync('ffprobe',['-v','error','-show_streams','-show_format','-of','json',path],{encoding:'utf8',timeout:30000,maxBuffer:1024*1024}));
 const video=data.streams?.find(s=>s.codec_type==='video'),audio=data.streams?.find(s=>s.codec_type==='audio');
 const duration=number(data.format?.duration);
 if(duration===null||duration<1||duration>181)throw Error('Media QC: invalid duration');
 if(!video||!audio)return evaluateMediaQuality({duration,video,audio,format:data.format,scan:null,expected:{width,height,fps}});
 const filters='blackdetect=d='+thresholds.blackMinSeconds+':pic_th='+thresholds.blackRatio+':pix_th='+thresholds.blackPixelThreshold+',freezedetect=n=-60dB:d='+thresholds.freezeMinSeconds;
 const started=performance.now();
 // Single decode: full-resolution black/freeze detection, frame timestamps,
 // low-resolution visual samples and audio silence detection in one process.
 const result=spawnSync('ffmpeg',['-hide_banner','-nostdin','-loglevel','info','-nostats','-xerror','-i',path,'-filter_threads','1','-map','0:v:0','-an','-vf',filters+',scale=54:96:flags=area,format=gray,showinfo','-fps_mode','passthrough','-threads','1','-f','rawvideo','-pix_fmt','gray','pipe:1','-map','0:a:0','-vn','-af','silencedetect=n='+thresholds.silenceDb+'dB:d='+thresholds.silenceMinSeconds+',ebur128=peak=true:framelog=verbose','-f','null','-'],{timeout:180000,maxBuffer:32*1024*1024,stdio:['ignore','pipe','pipe']});
 if(result.error||result.status!==0)throw Error('Media QC: full decode or signal scan failed');
 const log=result.stderr.toString('utf8');
 const scan=inspectScanLog(log,duration);
 const timestamps=[...log.matchAll(/\[Parsed_showinfo_[^\]]+\][^\n]*\bn:\s*\d+\s+pts:\s*-?\d+\s+pts_time:\s*(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/gi)].map(m=>Number(m[1]));
 const cadence=inspectCadence(timestamps,fps,duration);
 const visual=inspectVisualSamples(result.stdout,{fps});
 if(visual.frames!==cadence.frames)throw Error('Visual analysis frame count mismatch');
 const temporal={cadence,visual,scan_passes:1,scan_elapsed_ms:Math.round(performance.now()-started)};
 return evaluateMediaQuality({duration,video,audio,format:data.format,scan,expected:{width,height,fps},temporal,audioLoudness:parseAudioLoudness(log)});
}
