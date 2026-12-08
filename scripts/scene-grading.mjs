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
