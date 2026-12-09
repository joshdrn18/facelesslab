// Deterministic, restrained atmospheric overlays. No external assets or inference.
const presets=Object.freeze({
 dust:{count:9,color:'0xE8D2A7',alpha:.11,rise:-.017,drift:.009,scale:.0024},
 embers:{count:12,color:'0xFFB66C',alpha:.17,rise:-.038,drift:.012,scale:.0028},
 snow:{count:14,color:'0xDDEBFF',alpha:.15,rise:.035,drift:.012,scale:.0031},
 magic:{count:10,color:'0xB2D6FF',alpha:.16,rise:-.023,drift:.013,scale:.0026},
 mist:{count:4,color:'0xCEDAE5',alpha:.065,rise:-.008,drift:.014,scale:.018}
});
export function atmosphereMood(scene){
 const hint=String(scene?.atmosphere||'').trim().toLowerCase();
 if(hint==='none'||Object.hasOwn(presets,hint))return hint;
 const text=String(scene?.visual_prompt||'').slice(0,2500).toLowerCase();
 if(/\b(snowfall|falling snow|snowing|blizzard)\b/.test(text))return 'snow';
 if(/\b(embers|sparks|firelight|burning ruins)\b/.test(text))return 'embers';
 if(/\b(magical particles|glowing particles|magic aura|celestial dust)\b/.test(text))return 'magic';
 if(/\b(fog|mist|misty|haze)\b/.test(text))return 'mist';
 if(/\b(dusty|floating dust|dust motes|sandstorm)\b/.test(text))return 'dust';
 return 'none';
}
function seedFor(value){
 let seed=2166136261;
 for(const ch of String(value))seed=Math.imul(seed^ch.charCodeAt(0),16777619)>>>0;
 return seed||1;
}
export function atmospherePlan({scene,index,width,height,fps,frames,enabled=true}){
 if(![480,720,1080].includes(width)||height!==({480:854,720:1280,1080:1920})[width]||![24,30].includes(fps)||!Number.isInteger(frames)||frames<1||frames>181*fps||!Number.isInteger(index)||index<0||index>19)throw Error('Invalid atmospheric geometry');
 const mood=enabled&&frames>=fps*2?atmosphereMood(scene):'none';
 const preset=presets[mood];
 if(!preset)return {mood:'none',particles:[],frames,fps,width,height};
 let state=seedFor(index+':'+mood);
 const random=()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state/4294967296;};
 const seconds=frames/fps;
 // Close and detail shots get fewer, fainter particles to protect facial detail.
 const close=['close','detail'].includes(String(scene?.shot_size||'').trim().toLowerCase())||/\b(extreme close.up|close.up|macro|headshot)\b/i.test(String(scene?.visual_prompt||''));
 const count=close?Math.ceil(preset.count*.5):preset.count;
 const particles=[];
 for(let i=0;i<count;i++){
  // Leave the central character area and lower subtitle zone unobstructed.
  const side=i%2===0?-1:1;
  const x=(side<0?.055:.79)+random()*.125;
  const y=.12+random()*.47;
  const size=Math.max(1,Math.round(width*preset.scale*(.65+random()*.65)));
  const vx=side*preset.drift*(.7+random()*.3);
  const vy=preset.rise*(.65+random()*.35);
  const glyph=size*3;
  const x1=Math.max(.025,Math.min(.975-glyph/width,x+vx*seconds));
  const y1=Math.max(.035,Math.min(.69-glyph/height,y+vy*seconds));
  particles.push({x0:x*width,x1:x1*width,y0:y*height,y1:y1*height,size,alpha:preset.alpha*(close?.65:1)*(.65+random()*.35),color:preset.color});
 }
 return {mood,particles,frames,fps,width,height,detail_protection:close};
}
export function atmosphereFilter(plan){
 if(!plan||!Array.isArray(plan.particles)||plan.particles.length>14)throw Error('Invalid atmosphere plan');
 if(!plan.particles.length)return '';
 const {width,height,frames,fps}=plan;
 if(![480,720,1080].includes(width)||height!==({480:854,720:1280,1080:1920})[width]||![24,30].includes(fps)||!Number.isInteger(frames)||frames<1)throw Error('Invalid atmosphere plan geometry');
 const n=x=>Number(x.toFixed(5));
 const duration=Math.max(1/fps,(frames-1)/fps);
 const p='min(1,max(0,t/'+n(duration)+'))';
 const fade=n(Math.min(.35,duration*.15));
 // drawbox evaluates coordinates once, so use one moving, alpha-preserving overlay
 // per particle via drawtext's time-dependent position. A tiny dot is the glyph.
 return plan.particles.map(q=>{
  if(![q.x0,q.x1,q.y0,q.y1,q.size,q.alpha].every(Number.isFinite)||q.size<1||q.size>32||q.alpha<0||q.alpha>.18||!/^0x[0-9A-F]{6}$/.test(q.color)||Math.min(q.x0,q.x1)<0||Math.max(q.x0,q.x1)+q.size*3>width||Math.min(q.y0,q.y1)<0||Math.max(q.y0,q.y1)+q.size*3>height*.72)throw Error('Unsafe atmospheric particle');
  const x=n(q.x0)+'+('+n(q.x1-q.x0)+')*'+p;
  const y=n(q.y0)+'+('+n(q.y1-q.y0)+')*'+p;
  const alpha=n(q.alpha)+'*min(1,max(0,min(t,'+n(duration)+'-t)/'+fade+'))';
  return "drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf:text='•':fontsize="+q.size*3+":fontcolor="+q.color+":alpha='"+alpha+"':x='"+x+"':y='"+y+"':shadowx=0:shadowy=0";
 }).join(',');
}
