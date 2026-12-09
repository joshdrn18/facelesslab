import {execFileSync} from 'node:child_process';

export const VISUAL_QC_PROFILE='visual-temporal-v3';
const W=54,H=96,PIXELS=W*H;
export function inspectCadence(timestamps,fps,duration){
 if(![24,30].includes(fps)||!Number.isFinite(duration)||duration<1||!Array.isArray(timestamps)||timestamps.length<2||timestamps.length>181*30+4||timestamps.some(t=>!Number.isFinite(t)))throw Error('Invalid decoded timestamps');
 const interval=1/fps,expected=Math.round(duration*fps);
 let bad=0,maxDeviation=0;
 for(let i=1;i<timestamps.length;i++){
  const delta=timestamps[i]-timestamps[i-1],deviation=Math.abs(delta-interval);
  if(delta<=0||deviation>interval*.12)bad++;
  maxDeviation=Math.max(maxDeviation,deviation);
 }
 return {frames:timestamps.length,expected_frames:expected,irregular_intervals:bad,max_deviation_ms:Number((maxDeviation*1000).toFixed(3)),passed:bad===0&&Math.abs(timestamps.length-expected)<=2};
}
function exposure(frame){
 let sum=0,dark=0,bright=0;
 for(let i=0;i<PIXELS;i++){const v=frame[i];sum+=v;if(v<26)dark++;if(v>239)bright++;}
 const mean=sum/PIXELS;
 return {dark:mean<29&&dark/PIXELS>.88,bright:mean>232&&bright/PIXELS>.88};
}
// Conservative block matching on the central upper image, away from most captions.
// Only gross, repeated reversals are flagged. Scene cuts and ambiguous matches reset tracking.
function displacement(a,b){
 let texture=0,zero=0,count=0;
 for(let y=12;y<64;y+=4)for(let x=8;x<46;x+=3){
  const i=y*W+x;texture+=Math.abs(a[i]-a[i+1])+Math.abs(a[i]-a[i+W]);
  zero+=Math.abs(a[i]-b[i]);count++;
 }
 if(texture/count<8||zero/count>48)return null;
 // Distinguish a short, reliably stationary hold from a cut or an uncertain match.
 if(zero/count<2.5)return {dx:0,dy:0,stationary:true};
 let best=null,runner=Infinity;
 for(let dy=-3;dy<=3;dy++)for(let dx=-3;dx<=3;dx++){
  let cost=0;
  for(let y=12;y<64;y+=4)for(let x=8;x<46;x+=3)cost+=Math.abs(a[y*W+x]-b[(y+dy)*W+x+dx]);
  if(!best||cost<best.cost){runner=best?.cost??Infinity;best={dx,dy,cost};}
  else runner=Math.min(runner,cost);
 }
 if(!best||best.cost/count>14||best.cost>zero*.72||runner-best.cost<count*.65||(!best.dx&&!best.dy))return null;
 return best;
}
export function inspectVisualSamples(raw,{fps}){
 if(!(raw instanceof Uint8Array)||raw.length%PIXELS||!raw.length||![24,30].includes(fps)||raw.length>PIXELS*(181*30+4))throw Error('Invalid visual sample buffer');
 const frames=raw.length/PIXELS;let dark=0,bright=0,darkRun=0,brightRun=0,maxDark=0,maxBright=0,reversals=0,run=0,maxRun=0,previous=null,tracked=0,stationaryGap=0,bridgedReversals=0;
 for(let i=0;i<frames;i++){
  const frame=raw.subarray(i*PIXELS,(i+1)*PIXELS),e=exposure(frame);
  darkRun=e.dark?darkRun+1:0;brightRun=e.bright?brightRun+1:0;
  dark+=Number(e.dark);bright+=Number(e.bright);
  maxDark=Math.max(maxDark,darkRun);maxBright=Math.max(maxBright,brightRun);
  if(i===0)continue;
  const vector=displacement(raw.subarray((i-1)*PIXELS,i*PIXELS),frame);
  // Quantized or stepwise camera movement can alternate a move with 1–2 held
  // frames. Bridge only reliably static pairs; never bridge an uncertain cut.
  if(vector?.stationary){
   stationaryGap++;
   if(stationaryGap>2){previous=null;run=0;}
   continue;
  }
  if(!vector){previous=null;stationaryGap=0;run=0;continue;}
  tracked++;
  const reverse=previous&&vector.dx*previous.dx+vector.dy*previous.dy<0;
  if(reverse){reversals++;run++;if(stationaryGap>0)bridgedReversals++;maxRun=Math.max(maxRun,run);}else run=0;
  previous=vector;stationaryGap=0;
 }
 // Non-overlapping four-frame windows expose slow movement below adjacent-frame
 // quantization. Keep this diagnostic separate from high-confidence jitter gates.
 const lag=4;let lagPairs=0,lagStationary=0,lagUnknown=0,lagReversals=0,lagPrevious=null;
 for(let i=lag;i<frames;i+=lag){
  const vector=displacement(raw.subarray((i-lag)*PIXELS,(i-lag+1)*PIXELS),raw.subarray(i*PIXELS,(i+1)*PIXELS));
  if(!vector){lagUnknown++;lagPrevious=null;continue;}
  if(vector.stationary){lagStationary++;lagPrevious=null;continue;}
  lagPairs++;
  if(lagPrevious&&vector.dx*lagPrevious.dx+vector.dy*lagPrevious.dy<0)lagReversals++;
  lagPrevious=vector;
 }
 const lagTotal=lagPairs+lagStationary+lagUnknown;
 const multiscale_motion={lag_frames:lag,windows:lagTotal,reliable_pairs:lagPairs,stationary_windows:lagStationary,unknown_windows:lagUnknown,reversals:lagReversals,coverage:lagTotal?Number((lagPairs/lagTotal).toFixed(4)):null};
 const ratio=n=>Number((n/frames).toFixed(4));
 const warnings=[];
 if(maxDark>=fps*2)warnings.push('SUSTAINED_LOW_EXPOSURE');
 if(maxBright>=fps*2)warnings.push('SUSTAINED_HIGH_EXPOSURE');
 if(maxRun>=4||reversals>=Math.max(8,Math.ceil(frames*.035)))warnings.push('POSSIBLE_CAMERA_JITTER');
 return {profile:VISUAL_QC_PROFILE,frames,analysis_resolution:[W,H],dark_ratio:ratio(dark),bright_ratio:ratio(bright),longest_dark_seconds:maxDark/fps,longest_bright_seconds:maxBright/fps,reliable_motion_pairs:tracked,motion_reversals:reversals,bridged_motion_reversals:bridgedReversals,longest_reversal_run:maxRun,multiscale_motion,warnings};
}
export function inspectVisualTemporal(path,{fps,duration}){
 const json=JSON.parse(execFileSync('ffprobe',['-v','error','-select_streams','v:0','-show_frames','-show_entries','frame=best_effort_timestamp_time','-of','json',path],{encoding:'utf8',timeout:60000,maxBuffer:4*1024*1024}));
 const timestamps=(json.frames||[]).map(f=>typeof f.best_effort_timestamp_time==='string'?Number(f.best_effort_timestamp_time):NaN);
 const cadence=inspectCadence(timestamps,fps,duration);
 const raw=execFileSync('ffmpeg',['-v','error','-nostdin','-xerror','-i',path,'-map','0:v:0','-an','-vf','scale=54:96:flags=area,format=gray','-filter_threads','1','-fps_mode','passthrough','-threads','1','-f','rawvideo','-pix_fmt','gray','pipe:1'],{timeout:120000,maxBuffer:32*1024*1024});
 const visual=inspectVisualSamples(raw,{fps});
 if(visual.frames!==cadence.frames)throw Error('Visual analysis frame count mismatch');
 return {cadence,visual};
}
