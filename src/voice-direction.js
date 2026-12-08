// Deterministic narration direction. No extra inference, SSML or fabricated timing.
export const VOICE_DIRECTION_PROFILE="voice-direction-v2";
export const EMOTION_DIRECTION_PROFILE="emotion-direction-v1";
const DELIVERY=Object.freeze({
 neutral:{intensity:"moderate",rhythm:"balanced",instruction:"Clear, conversational delivery."},
 curiosity:{intensity:"moderate",rhythm:"measured",instruction:"Curious opening; emphasize the concrete question or discovery."},
 tension:{intensity:"moderate-high",rhythm:"tight",instruction:"Build tension with concise clauses, not shouting."},
 action:{intensity:"high",rhythm:"brisk",instruction:"Use direct verbs and short, readable action clauses."},
 grief:{intensity:"low",rhythm:"measured",instruction:"Use restrained, reflective phrasing without forced melodrama."},
 wonder:{intensity:"moderate",rhythm:"measured",instruction:"Use vivid details and a natural pause around the revelation."},
 relief:{intensity:"low-moderate",rhythm:"balanced",instruction:"Release tension with grounded, warmer phrasing."}
});
function inferEmotion(scene,index){
 const hint=typeof scene?.emotion==="string"?scene.emotion.trim().toLowerCase():"";
 if(Object.hasOwn(DELIVERY,hint))return {emotion:hint,source:"script"};
 const text=String(scene?.voiceover||"").toLowerCase();
 if(/\b(grief|mourned|heartbroken|wept|tears|loss|funeral)\b/.test(text))return {emotion:"grief",source:"heuristic"};
 if(/\b(relief|relieved|safe at last|finally safe|reunited)\b/.test(text))return {emotion:"relief",source:"heuristic"};
 if(/\b(charged|sprinted|dodged|clashed|struck|battle|raced)\b/.test(text))return {emotion:"action",source:"heuristic"};
 if(/\b(fear|terrified|danger|threat|trap|ominous|ambush|dread)\b/.test(text))return {emotion:"tension",source:"heuristic"};
 if(/\b(wonder|astonished|breathtaking|marveled|awe|miracle)\b/.test(text))return {emotion:"wonder",source:"heuristic"};
 if(index===0&&/\?|(?:\b(?:mystery|discover|secret|why|how)\b)/.test(text))return {emotion:"curiosity",source:"heuristic"};
 return {emotion:"neutral",source:"default"};
}
export function planEmotionDirection(scenes){
 const list=(Array.isArray(scenes)?scenes:[]).slice(0,20);
 const planned=list.map((scene,index)=>{
  const {emotion,source}=inferEmotion(scene,index);
  return {scene:Number(scene?.scene)||index+1,emotion,source,...DELIVERY[emotion]};
 });
 const warnings=[];
 if(planned.length>=4&&planned.filter(x=>x.intensity==="high"||x.intensity==="moderate-high").length/planned.length>.75)warnings.push("SUSTAINED_HIGH_INTENSITY_DIRECTION");
 return {profile:EMOTION_DIRECTION_PROFILE,scenes:planned,warnings,provider_prosody_control:false};
}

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
 return {...result,emotion_direction:planEmotionDirection(script?.scenes),source_characters:raw.length,model:"@cf/deepgram/aura-1",speaker:"luna",encoding:"mp3",delivery:"context-aware-text-only"};
}
