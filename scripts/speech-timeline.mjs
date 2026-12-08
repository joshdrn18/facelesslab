// Timing data is accepted only when speech words and caption text agree.
const normalize=value=>String(value||'').normalize('NFKC').toLowerCase().replace(/[\u2018\u2019]/g,"'").match(/[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu)||[];
export function validatedCueWords(cue,duration){
 const words=cue?.words;
 if(!Array.isArray(words)||!words.length||words.length>40)return null;
 const start=Math.max(0,Number(cue.start)),end=Math.min(duration,Number(cue.end));
 if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start)return null;
 const out=[];let previous=start;
 for(const w of words){
  const a=Number(w?.start),b=Number(w?.end),text=String(w?.word||'').trim();
  if(!text||!Number.isFinite(a)||!Number.isFinite(b)||a<start-.001||a<previous-.001||b<=a||b>end+.001)return null;
  out.push({text,start:Math.max(start,a),end:Math.min(end,b)});
  previous=b;
 }
 if(normalize(cue.text).join(' ')!==normalize(out.map(w=>w.text).join(' ')).join(' '))return null;
 return out;
}
export function speechAlignedWeights(scenes,cues,duration){
 if(!Array.isArray(scenes)||!scenes.length||!Array.isArray(cues)||!cues.length||!Number.isFinite(duration)||duration<=0)return null;
 const all=[];
 for(const cue of cues){
  const words=validatedCueWords(cue,duration);
  if(!words)return null;
  for(const word of words){
   const tokens=normalize(word.text);
   if(!tokens.length||tokens.length>12)return null;
   if(all.length&&word.start<all.at(-1).end-.001)return null;
   all.push({...word,tokens});
  }
 }
 const expected=scenes.map(s=>normalize(s.voiceover));
 if(expected.some(s=>!s.length)||expected.flat().join(' ')!==all.flatMap(w=>w.tokens).join(' '))return null;
 let group=0,consumed=0,required=0,prev=0;
 const weights=[];
 for(let i=0;i<expected.length;i++){
  required+=expected[i].length;
  while(group<all.length&&consumed<required){consumed+=all[group].tokens.length;group++;}
  // A merged pronunciation group may not be split at an invented time.
  if(consumed!==required)return null;
  const end=i===expected.length-1?duration:(all[group-1].end+all[group].start)/2;
  if(end-prev<.12)return null;
  weights.push(end-prev);prev=end;
 }
 return weights;
}
