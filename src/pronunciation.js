// Deterministic, TTS-only pronunciation overrides. Never rewrite canonical scripts.
export function normalizePronunciations(entries) {
  if (!Array.isArray(entries)) return [];
  const seen = new Set(), result = [];
  for (const entry of entries.slice(0, 64)) {
    if (!entry || typeof entry.term !== "string" || typeof entry.spoken !== "string") continue;
    const term = entry.term.trim(), spoken = entry.spoken.trim();
    if (term.length < 2 || term.length > 60 || spoken.length < 2 || spoken.length > 80) continue;
    if (!/^[\p{L}\p{N}][\p{L}\p{N} '’-]*$/u.test(term) || !/^[a-zA-Z][a-zA-Z '-]*$/.test(spoken)) continue;
    const key = term.toLowerCase();
    if (seen.has(key) || key === spoken.toLowerCase()) continue;
    seen.add(key); result.push({term,spoken});
    if (result.length === 24) break;
  }
  return result.sort((a,b)=>b.term.length-a.term.length);
}

export function applyPronunciations(text, entries) {
  const source = String(text ?? ""), dictionary = normalizePronunciations(entries);
  if (!dictionary.length) return {text:source,replacements:0};
  const lookup = new Map(dictionary.map(e=>[e.term.toLowerCase(), e.spoken]));
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
  const pattern = new RegExp("(?<![\\p{L}\\p{N}_])(?:"+dictionary.map(e=>escape(e.term)).join("|")+")(?![\\p{L}\\p{N}_])","giu");
  let replacements=0;
  const output=source.replace(pattern,match=>{const spoken=lookup.get(match.toLowerCase());if(!spoken)return match;replacements++;return spoken;});
  return {text:output,replacements};
}

export function mergePronunciations(previous, current) {
  const inherited=normalizePronunciations(previous), fresh=normalizePronunciations(current);
  return normalizePronunciations([...inherited,...fresh]);
}

export function normalizeVoiceNarration(value) {
  return String(value??"").replace(/\r\n?/g,"\n").replace(/[\u2018\u2019]/g,"'").replace(/[\u201C\u201D]/g,'"').replace(/[\u2013\u2014]/g,", ").replace(/\.{4,}/g,"...").replace(/[ \t]+/g," ").replace(/ *\n+ */g,"\n").replace(/\s+([,.;!?])/g,"$1").replace(/([,;:])(?=\S)/g,"$1 ").replace(/([.!?])(?=[A-Z])/g,"$1 ").trim();
}

export function safeCaptionAliases(source, entries) {
  const dictionary=normalizePronunciations(entries);
  const escape=value=>value.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
  const contains=(value, term)=>new RegExp("(?<![\\p{L}\\p{N}_])"+escape(term)+"(?![\\p{L}\\p{N}_])","iu").test(value);
  return dictionary.filter(e=>contains(source,e.term)&&!contains(source,e.spoken)&&dictionary.filter(d=>d.spoken.toLowerCase()===e.spoken.toLowerCase()).length===1).map(e=>({term:e.spoken,spoken:e.term}));
}

export function restoreCaptionText(value, aliases) {
  const source=String(value??"");
  if(!aliases.length)return source;
  const escape=v=>v.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
  const lookup=new Map(aliases.map(a=>[a.term.toLowerCase(),a.spoken]));
  const re=new RegExp("(?<![\\p{L}\\p{N}_])(?:"+[...aliases].sort((a,b)=>b.term.length-a.term.length).map(a=>escape(a.term)).join("|")+")(?![\\p{L}\\p{N}_])","giu");
  return source.replace(re,m=>lookup.get(m.toLowerCase())||m);
}

export function restoreCaptionWords(words, aliases) {
  if(!aliases.length)return words;
  const sorted=[...aliases].sort((a,b)=>b.term.length-a.term.length);
  const result=[];
  for(let i=0;i<words.length;){
    let matched=false;
    for(const alias of sorted){
      const count=alias.term.split(/\s+/).length, segment=words.slice(i,i+count);
      if(segment.length!==count||segment.some((w,j)=>j>0&&w.start-segment[j-1].end>0.35))continue;
      const original=segment.map(w=>w.word).join(" ");
      const core=original.match(/^([^\p{L}\p{N}]*)([\s\S]*?)([^\p{L}\p{N}]*)$/u);
      if(!core||core[2].toLowerCase()!==alias.term.toLowerCase())continue;
      result.push({...segment[0],word:core[1]+alias.spoken+core[3],end:segment[count-1].end});
      i+=count;matched=true;break;
    }
    if(!matched){result.push(words[i]);i++;}
  }
  return result;
}
