// Conservative deterministic grading: no extra AI requests, LUT downloads or random flicker.
const profiles=Object.freeze({
 neutral:{contrast:1.015,saturation:1.015,brightness:0,gamma:1,warmth:0},
 daylight:{contrast:1.025,saturation:1.045,brightness:.004,gamma:1.015,warmth:.012},
 twilight:{contrast:1.045,saturation:.96,brightness:-.008,gamma:1.02,warmth:-.022},
 warm:{contrast:1.03,saturation:1.04,brightness:.003,gamma:1.01,warmth:.026},
 tension:{contrast:1.055,saturation:.94,brightness:-.01,gamma:1.025,warmth:-.014},
 wonder:{contrast:1.025,saturation:1.065,brightness:.008,gamma:1.025,warmth:.008}
});
export function gradeMood(scene){
 const hint=String(scene?.lighting_mood||'').toLowerCase().trim();
 if(Object.hasOwn(profiles,hint))return hint;
 const text=String(scene?.visual_prompt||'').toLowerCase().slice(0,2500);
 if(/\b(night|moonlit|twilight|midnight|dusk)\b/.test(text))return 'twilight';
 if(/\b(battle|danger|horror|ominous|storm|threat)\b/.test(text))return 'tension';
 if(/\b(sunset|golden hour|candlelight|firelight|sunrise)\b/.test(text))return 'warm';
 if(/\b(magic|magical|ethereal|glowing portal|celestial)\b/.test(text))return 'wonder';
 if(/\b(daylight|sunny|sunlit|bright morning)\b/.test(text))return 'daylight';
 return 'neutral';
}
function bounded(x,min,max){return Math.max(min,Math.min(max,x));}
export function planSceneGrades(scenes,style='anime'){
 if(!Array.isArray(scenes)||!scenes.length||scenes.length>20)throw Error('Invalid grading timeline');
 const base=style==='anime'?profiles.daylight:profiles.neutral;
 const moods=scenes.map(gradeMood);
 return moods.map((mood,i)=>{
  const p=profiles[mood],previous=profiles[moods[i-1]||mood],next=profiles[moods[i+1]||mood];
  const v={};
  for(const key of ['contrast','saturation','brightness','gamma','warmth']){
   // Keep the overall look consistent while retaining the current shot mood.
   v[key]=base[key]*.24+p[key]*.6+previous[key]*.08+next[key]*.08;
  }
  return {mood,contrast:bounded(v.contrast,1,1.06),saturation:bounded(v.saturation,.94,1.07),brightness:bounded(v.brightness,-.012,.012),gamma:bounded(v.gamma,1,1.035),warmth:bounded(v.warmth,-.03,.03)};
 });
}
export function gradingFilter(grade){
 const bounds={contrast:[1,1.06],saturation:[.94,1.07],brightness:[-.012,.012],gamma:[1,1.035],warmth:[-.03,.03]};
 for(const [k,[min,max]] of Object.entries(bounds))if(!Number.isFinite(grade?.[k])||grade[k]<min||grade[k]>max)throw Error('Invalid grade '+k);
 const n=x=>Number(x.toFixed(5));
 return 'eq=contrast='+n(grade.contrast)+':saturation='+n(grade.saturation)+':brightness='+n(grade.brightness)+':gamma='+n(grade.gamma)+
  ',colorbalance=rs='+n(grade.warmth*.28)+':bs='+n(-grade.warmth*.28)+':rm='+n(grade.warmth)+':bm='+n(-grade.warmth)+':rh='+n(grade.warmth*.45)+':bh='+n(-grade.warmth*.45)+':pl=1';
}

 // Analyze a tiny decoded source image, not the rendered video. Preserve deliberate
 // night scenes, saturated illustration and high-key scenes; do not invent detail.
export function measureSourceTone(raw){
 if(!(raw instanceof Uint8Array)||raw.length<64||raw.length>65536)throw Error('Invalid source tone sample');
 const hist=new Uint32Array(256);let sum=0;
 for(const value of raw){hist[value]++;sum+=value;}
 const percentile=p=>{let n=0;for(let i=0;i<256;i++){n+=hist[i];if(n>=Math.ceil(raw.length*p))return i;}return 255;};
 return {mean:sum/raw.length,p10:percentile(.10),p90:percentile(.90)};
}
export function refineSourceGrade(grade,tone){
 // Validate existing grade first, and refuse untrusted or unavailable statistics.
 gradingFilter(grade);
 if(!tone||![tone.mean,tone.p10,tone.p90].every(v=>Number.isFinite(v)&&v>=0&&v<=255)||tone.p10>tone.p90)return {grade:{...grade},adjustment:'unavailable'};
 const span=tone.p90-tone.p10;
 if(span<24)return {grade:{...grade},adjustment:'low-detail-preserved'};
 const darkMood=['twilight','tension'].includes(grade.mood);
 if(tone.mean<68&&tone.p90<145&&!darkMood)return {grade:{...grade,brightness:bounded(grade.brightness+.006,-.012,.012),gamma:bounded(grade.gamma+.01,1,1.035)},adjustment:'shadow-lift'};
 if(tone.mean>190&&tone.p10>100)return {grade:{...grade,brightness:bounded(grade.brightness-.006,-.012,.012),contrast:bounded(grade.contrast-.008,1,1.06)},adjustment:'highlight-restraint'};
 return {grade:{...grade},adjustment:'preserved'};
}

// Conservative clip-tail measurements; never reconstruct missing highlights or shadows.
export function measureSourceExposure(raw){
 const tone=measureSourceTone(raw);
 let low=0,high=0;
 for(const value of raw){if(value<=8)low++;if(value>=247)high++;}
 return {...tone,shadow_tail:low/raw.length,highlight_tail:high/raw.length};
}
export function protectSourceGrade(grade,tone){
 const refined=refineSourceGrade(grade,tone);
 if(!tone||refined.adjustment==='unavailable'||!Number.isFinite(tone.shadow_tail)||!Number.isFinite(tone.highlight_tail)||tone.shadow_tail<0||tone.highlight_tail<0||tone.shadow_tail+tone.highlight_tail>1)return {...refined,exposure_protection:'unavailable'};
 let next={...refined.grade},reasons=[];
 if(tone.highlight_tail>=.08){
  next.contrast=Math.min(next.contrast,1.015);
  next.brightness=Math.min(next.brightness,0);
  next.gamma=Math.min(next.gamma,1.01);
  reasons.push('highlight-tail');
 }
 if(tone.shadow_tail>=.12){
  next.contrast=Math.min(next.contrast,1.02);
  next.brightness=Math.max(next.brightness,-.004);
  reasons.push('shadow-tail');
 }
 gradingFilter(next);
 return {grade:next,adjustment:refined.adjustment,exposure_protection:reasons.join('+')||'not-needed'};
}
