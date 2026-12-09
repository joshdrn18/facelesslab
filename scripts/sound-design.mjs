// Original, deterministic non-musical Foley; no external media or AI inference.
import {validatedCueWords} from './speech-timeline.mjs';

// Missing or malformed speech evidence never grants permission to boost an effect.
export function speechIntervals(cues,duration){
 if(!Array.isArray(cues)||!cues.length)return null;
 const intervals=[];
 for(const cue of cues){
  const a=Number(cue?.start),b=Number(cue?.end);
  if(!Number.isFinite(a)||!Number.isFinite(b)||a<0||b<=a||b>duration+.05)return null;
  const words=validatedCueWords(cue,duration);
  for(const word of words||[{start:a,end:Math.min(b,duration)}])intervals.push([Math.max(0,word.start-.08),Math.min(duration,word.end+.12)]);
 }
 return intervals.sort((a,b)=>a[0]-b[0]);
}
export function planSoundDesign(scenes,frames,fps,cues=null){
 if(!Array.isArray(scenes)||!Array.isArray(frames)||scenes.length!==frames.length||scenes.length>20||![24,30].includes(fps)||frames.some(n=>!Number.isSafeInteger(n)||n<1)||frames.reduce((a,b)=>a+b,0)>181*fps)throw Error("Invalid sound timeline");
 const total=frames.reduce((a,b)=>a+b,0)/fps;
 const speech=speechIntervals(cues,total);
 const events=[];let cursor=0;
 for(let i=0;i<scenes.length;i++){
  const text=String(scenes[i]?.visual_prompt||"").toLowerCase().slice(0,2500),seconds=frames[i]/fps;
  const type=/\b(explosion|impact|collision|crash|thunderclap)\b/.test(text)?"impact":/\b(magical particles|magic aura|energy burst|glowing portal)\b/.test(text)?"shimmer":/\b(wind gust|howling wind|blizzard|sandstorm)\b/.test(text)?"wind":null;
  if(type&&seconds>=1.4&&events.length<8){
   const duration=Math.min(seconds-.35,type==="wind"?2.2:type==="impact"?.65:1.15);
   const start=cursor+.15;
   // Impact onset is tied to the scene, not moved into a different narrative beat.
   // Attenuate effects when speech overlaps or its timing cannot be verified.
   const overlap=speech===null?null:speech.some(([a,b])=>a<start+duration&&b>start);
   const gain=overlap===false?1:overlap===true?.55:.65;
   events.push({scene:i+1,type,start,duration,gain,speech_overlap:overlap});
  }
  cursor+=seconds;
 }
 return {profile:"procedural-sfx-v3",duration:cursor,events,speech_timing:speech===null?"unavailable":"caption-supported"};
}

export function synthesizeSoundWav(plan){
 const rate=48000;
 if(!plan||!Number.isFinite(plan.duration)||plan.duration<=0||plan.duration>181||!Array.isArray(plan.events)||plan.events.length>8)throw Error("Invalid sound design");
 const samples=Math.ceil(rate*plan.duration),out=new Uint8Array(44+samples*2),v=new DataView(out.buffer);
 const ascii=(offset,s)=>{for(let i=0;i<s.length;i++)out[offset+i]=s.charCodeAt(i);};
 ascii(0,"RIFF");v.setUint32(4,out.length-8,true);ascii(8,"WAVE");ascii(12,"fmt ");v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,rate,true);v.setUint32(28,rate*2,true);v.setUint16(32,2,true);v.setUint16(34,16,true);ascii(36,"data");v.setUint32(40,samples*2,true);
 for(const e of plan.events){
  if(!["wind","impact","shimmer"].includes(e.type)||!Number.isFinite(e.start)||!Number.isFinite(e.duration)||e.start<0||e.duration<=0||e.duration>2.2||e.start+e.duration>plan.duration+.00001)throw Error("Invalid sound event");
  const gain=e.gain===undefined?.65:e.gain;
  if(!Number.isFinite(gain)||gain<0||gain>1)throw Error('Invalid sound event gain');
  const begin=Math.round(e.start*rate),count=Math.min(samples-begin,Math.round(e.duration*rate));let seed=(Math.imul(begin+1,2654435761)>>>0)||1,slow=0,fast=0;
  for(let i=0;i<count;i++){
   seed=(Math.imul(seed,1664525)+1013904223)>>>0;
   const white=seed/2147483648-1;
   slow+=.015*(white-slow);fast+=.11*(white-fast);
   const t=i/rate,p=i/Math.max(1,count-1);
   const envelope=Math.min(1,p/.09,(1-p)/.18);
   const signal=e.type==="wind"?slow*2.2:e.type==="impact"?(slow*2.3+fast*.35)*Math.exp(-4*p): (fast-slow)*(.65+.35*Math.sin(2*Math.PI*12*t));
   const offset=44+2*(begin+i),existing=v.getInt16(offset,true)/32768;
   const mixed=Math.max(-.08,Math.min(.08,existing+signal*envelope*.075*gain));
   v.setInt16(offset,Math.round(mixed*32767),true);
  }
 }
 return out;
}
