// Deterministic narration direction. No extra inference, SSML or fabricated timing.
export const VOICE_DIRECTION_PROFILE="voice-direction-v1";
export function prepareNarration(raw){
 if(typeof raw!=="string")throw Error("Narration must be text.");
 const text=raw.normalize("NFC").replace(/\r\n?/g,"\n")
  .replace(/[\u2018\u2019]/g,"'").replace(/[\u201c\u201d]/g,'"')
  .replace(/\s*[\u2013\u2014]\s*/g,", ")
  .replace(/\.{4,}/g,"...")
  .replace(/[ \t]+/g," ").replace(/ *\n+ */g,"\n")
  .replace(/[ \t]+([,;!?])/g,"$1")
  .replace(/([,;:])(?=[A-Za-z])/g,"$1 ")
  .trim();
 if(!text||text.length>2000)throw Error("Narration is empty or exceeds the 2,000 character voice limit.");
 // Sentence stats deliberately avoid treating decimal points and common
 // honorifics as sentence boundaries; punctuation remains in the spoken text.
 const analysis=text.replace(/\b(?:Mr|Mrs|Ms|Dr|St|Prof|Sr|Jr)\./gi,m=>m.slice(0,-1)+"·").replace(/(\d)\.(?=\d)/g,"$1·");
 const sentences=analysis.split(/(?:[.!?]+(?=\s|$)|\n+)/).map(x=>x.trim()).filter(Boolean);
 const counts=sentences.map(s=>(s.match(/[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu)||[]).length);
 const words=(text.match(/[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu)||[]).length;
 const warnings=[];
 if(counts.some(n=>n>28))warnings.push("LONG_BREATH_GROUP");
 if(counts.length>3&&counts.filter(n=>n<4).length>counts.length*.45)warnings.push("CHOPPY_SENTENCE_RHYTHM");
 if((text.match(/[!?]/g)||[]).length>Math.max(3,counts.length*.5))warnings.push("EXCESSIVE_EMPHASIS");
 if(/\[(?:pause|whisper|sigh|laugh|shout|music|sound|emotion)[^\]]*\]/i.test(text)||/<\/?(?:speak|break|prosody|emphasis)\b/i.test(text))warnings.push("UNSUPPORTED_STAGE_DIRECTION");
 return {text,profile:VOICE_DIRECTION_PROFILE,metrics:{word_count:words,sentence_count:counts.length,longest_breath_words:Math.max(0,...counts),mean_sentence_words:counts.length?Number((counts.reduce((a,b)=>a+b,0)/counts.length).toFixed(1)):0},warnings};
}
export function voiceDirectionPlan(script){
 const raw=String(script?.narration||(Array.isArray(script?.scenes)?script.scenes.map(s=>s.voiceover||"").join(" "):""));
 const result=prepareNarration(raw);
 return {...result,source_characters:raw.length,model:"@cf/deepgram/aura-1",speaker:"luna",encoding:"mp3",delivery:"context-aware-text-only"};
}
