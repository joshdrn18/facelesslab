import {CONTINUITY_QC_PROFILE,sceneContinuityManifest,continuityFingerprint,resolveSceneCast} from "./continuity-qc.js";
import {normalizePronunciations,applyPronunciations,mergePronunciations,normalizeVoiceNarration,safeCaptionAliases,restoreCaptionText,restoreCaptionWords} from "./pronunciation.js";

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers }
  });

const encoder = new TextEncoder();
const SESSION_DAYS = 30;

function base64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_");
}

function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64url(bytes);
}

async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, "0")).join("");
}

async function hashPassword(password, saltHex) {
  const salt = saltHex
    ? Uint8Array.from(saltHex.match(/.{2}/g).map(x => parseInt(x, 16)))
    : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
    key,
    256
  );
  const hash = [...new Uint8Array(bits)].map(x => x.toString(16).padStart(2, "0")).join("");
  return { salt: [...salt].map(x => x.toString(16).padStart(2, "0")).join(""), hash };
}

async function getUser(request, env) {
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token) return null;
  const tokenHash = await sha256(token);
  const now = Math.floor(Date.now() / 1000);
  return env.DB.prepare(
    `SELECT u.id, u.email, u.display_name, u.role, u.status
     FROM user_sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ? AND u.status = 'active'`
  ).bind(tokenHash, now).first();
}


const DEFAULT_AI_DAILY_REQUEST_LIMIT = 40;
const FACELESSLAB_DAILY_AI_REQUEST_LIMIT = 80;
const FACELESSLAB_DAILY_TTS_CHARACTER_LIMIT = 10000;
const FACELESSLAB_ACCOUNT_NEURON_SOFT_STOP = 8000;
// Aura-1: 1,363.64 Neurons per 1,000 characters; round upward conservatively.
const FACELESSLAB_TTS_NEURONS_PER_CHARACTER = 1.364;
function isAIQuotaStop(error) {
  return ["AI_DAILY_LIMIT_REACHED","AI_DAILY_APP_LIMIT_REACHED","AI_DAILY_TTS_LIMIT_REACHED","AI_ACCOUNT_NEURON_SOFT_STOP","AI_ACCOUNT_USAGE_UNAVAILABLE","AI_ATOMIC_BUDGET_STOP"].includes(error?.code);
}
async function readAIUsageSettings(env) {
  await env.DB.prepare("INSERT OR IGNORE INTO ai_usage_settings (id,daily_request_limit,warning_percent) VALUES ('global',?,80)")
    .bind(DEFAULT_AI_DAILY_REQUEST_LIMIT).run();
  const row = await env.DB.prepare("SELECT daily_request_limit,warning_percent,updated_at FROM ai_usage_settings WHERE id='global'").first();
  return {
    daily_request_limit: Math.max(0, Number(row?.daily_request_limit ?? DEFAULT_AI_DAILY_REQUEST_LIMIT)),
    warning_percent: Math.min(95, Math.max(50, Number(row?.warning_percent ?? 80))),
    updated_at: Number(row?.updated_at || 0)
  };
}
function estimateAIOutputBytes(result) {
  if (result instanceof ArrayBuffer) return result.byteLength;
  if (ArrayBuffer.isView(result)) return result.byteLength;
  if (typeof result === "string") return Math.floor(result.length * 0.75);
  if (!result || typeof result !== "object") return 0;
  for (const value of [result.audio, result.image, result.data, result.response]) {
    if (value instanceof ArrayBuffer) return value.byteLength;
    if (ArrayBuffer.isView(value)) return value.byteLength;
    if (typeof value === "string") return Math.floor(value.length * 0.75);
  }
  return 0;
}
async function fetchCloudflareAiAnalytics(env, startDate, endDate) {
  if (!env.CF_API_TOKEN) return { success:false, error:"CF_API_TOKEN is not configured." };
  const query =
    "query { viewer { accounts(filter:{accountTag:\"7fba808c5a694f2755dc45ab94cee505\"}) { " +
    "aiInferenceAdaptiveGroups(limit:1000,filter:{date_geq:\"" + startDate + "\",date_leq:\"" + endDate + "\"},orderBy:[datetime_ASC]) { " +
    "count sum { totalNeurons totalAudioSeconds totalInferenceSteps totalInferenceTimeMs totalInputTokens totalOutputTokens totalProcessedPixels totalRequestBytesIn totalRequestBytesOut } " +
    "dimensions { date datetime modelId neurons requestSource requestBytesIn requestBytesOut inferenceTimeMs costMetricName1 costMetricValue1 costMetricName2 costMetricValue2 } " +
    "} } } }";
  try {
    const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method:"POST",
      headers:{authorization:"Bearer "+env.CF_API_TOKEN,"content-type":"application/json",accept:"application/json"},
      body:JSON.stringify({query}),
      signal:AbortSignal.timeout(12000)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || (payload.errors || []).length) {
      const detail=(payload.errors || []).map(item=>String(item.message||"GraphQL error")).join("; ");
      return {success:false,http_status:response.status,error:(detail||"Cloudflare Analytics GraphQL request failed").slice(0,260)};
    }
    const account=payload.data?.viewer?.accounts?.[0];
    if (!account) return {success:false,http_status:response.status,error:"Cloudflare Analytics returned no account. Check Account Analytics:Read permission."};
    const groups=account.aiInferenceAdaptiveGroups;
    if(!Array.isArray(groups)||groups.length>=1000||groups.some(g=>!g?.dimensions?.date||typeof g?.sum?.totalNeurons!=="number"||!Number.isFinite(g.sum.totalNeurons)||g.sum.totalNeurons<0||typeof g.count!=="number"||!Number.isFinite(g.count)||g.count<0)){
      return {success:false,http_status:response.status,error:"Cloudflare AI Analytics is incomplete, malformed or possibly truncated; quota guard requires verified totals."};
    }
    const byDay={},byModel={};
    let totalNeurons=0,totalRequests=0;
    for (const group of groups) {
      const d=group.dimensions||{},sum=group.sum||{};
      const date=String(d.date||"unknown"),model=String(d.modelId||"unknown");
      const requests=Math.max(0,Number(group.count)||0),neurons=Math.max(0,Number(sum.totalNeurons)||0);
      totalRequests+=requests;totalNeurons+=neurons;
      if(!byDay[date])byDay[date]={date,requests:0,neurons:0};
      byDay[date].requests+=requests;byDay[date].neurons+=neurons;
      if(!byModel[model])byModel[model]={model,requests:0,neurons:0,inference_ms:0,audio_seconds:0,input_tokens:0,output_tokens:0,processed_pixels:0,input_bytes:0,output_bytes:0};
      const item=byModel[model];
      item.requests+=requests;item.neurons+=neurons;
      item.inference_ms+=Number(sum.totalInferenceTimeMs)||0;
      item.audio_seconds+=Number(sum.totalAudioSeconds)||0;
      item.input_tokens+=Number(sum.totalInputTokens)||0;
      item.output_tokens+=Number(sum.totalOutputTokens)||0;
      item.processed_pixels+=Number(sum.totalProcessedPixels)||0;
      item.input_bytes+=Number(sum.totalRequestBytesIn)||0;
      item.output_bytes+=Number(sum.totalRequestBytesOut)||0;
    }
    const today=new Date().toISOString().slice(0,10),todayData=byDay[today]||{date:today,requests:0,neurons:0};
    const round=(value,digits=3)=>Number(Number(value||0).toFixed(digits));
    return {
      success:true,http_status:response.status,source:"cloudflare_graphql_ai_inference",
      checked_at:new Date().toISOString(),period_from:startDate,period_to:endDate,groups:groups.length,
      today:{...todayData,neurons:round(todayData.neurons),remaining_neurons:round(Math.max(0,10000-todayData.neurons)),allowance_neurons:10000,percent_used:round(todayData.neurons/100,2)},
      total:{requests:totalRequests,neurons:round(totalNeurons)},
      by_day:Object.values(byDay).sort((a,b)=>a.date.localeCompare(b.date)).map(x=>({...x,neurons:round(x.neurons)})),
      by_model:Object.values(byModel).sort((a,b)=>b.neurons-a.neurons).map(x=>({...x,neurons:round(x.neurons),avg_neurons_per_request:x.requests?round(x.neurons/x.requests,3):0}))
    };
  } catch(error) {
    return {success:false,http_status:0,error:String(error?.message||error).slice(0,260)};
  }
}

async function runTrackedAI(env, context, model, input) {
  const settings=await readAIUsageSettings(env);
  // Resolve the role from D1 on the server; never trust a client-supplied role.
  const account=await env.DB.prepare("SELECT role FROM users WHERE id=? AND status='active'").bind(context.user_id).first();
  const isAdmin=account?.role==="admin";
  const now=Math.floor(Date.now()/1000),utcDayStart=Math.floor(now/86400)*86400;
  const utcDate=new Date(now*1000).toISOString().slice(0,10);
  const eventId=crypto.randomUUID(),stage=String(context.stage||"unknown").slice(0,40);
  const declaredCharacters=Number(context.input_characters||0);
  const inputCharacters=Math.max(0,Number.isFinite(declaredCharacters)?Math.ceil(declaredCharacters):0,model==="@cf/deepgram/aura-1"?String(input?.text||"").length:0);
  const inputBytes=Math.max(0,Number(context.input_bytes||0));
  const analytics=await fetchCloudflareAiAnalytics(env,utcDate,utcDate);
  let baselineRequests=0,baselineNeurons=0;
  if(analytics.success){
    baselineRequests=Number(analytics.today.requests||0);
    baselineNeurons=Number(analytics.today.neurons||0);
  }else{
    const [tracked,legacy,storedUsage]=await Promise.all([
      env.DB.prepare("SELECT COUNT(*) AS count FROM ai_inference_events WHERE created_at>=?").bind(utcDayStart).first(),
      env.DB.prepare("SELECT COUNT(*) AS count FROM generations g WHERE g.created_at>=? AND g.stage IN ('voice','visuals','character_reference','subtitles') AND NOT EXISTS (SELECT 1 FROM ai_inference_events e WHERE e.generation_id=g.id)").bind(utcDayStart).first(),
      env.DB.prepare("SELECT analytics_neurons FROM ai_usage_daily_counters WHERE utc_date=?").bind(utcDate).first()
    ]);
    baselineRequests=Number(tracked?.count||0)+Number(legacy?.count||0);
    baselineNeurons=Number(storedUsage?.analytics_neurons||0);
  }
  // Native Workers AI models use the account-wide Neuron allowance.
  // Aura-1 costs 1,363.64 Neurons per 1,000 input characters; estimate the
  // request before inference so the 8,000-Neuron safety stop is respected.
  const usesWorkersAiNeurons=String(model||"").startsWith("@cf/");
  const estimatedTtsNeurons=model==="@cf/deepgram/aura-1" ? inputCharacters*FACELESSLAB_TTS_NEURONS_PER_CHARACTER : 0;
  const wouldCrossNeuronSafetyStop=baselineNeurons>=FACELESSLAB_ACCOUNT_NEURON_SOFT_STOP ||
    (model===PORTRAIT_TEXT_MODEL&&baselineNeurons+160>FACELESSLAB_ACCOUNT_NEURON_SOFT_STOP) ||
    (estimatedTtsNeurons>0 && baselineNeurons+estimatedTtsNeurons>FACELESSLAB_ACCOUNT_NEURON_SOFT_STOP);
  // Fail closed when account-wide usage cannot be verified. Local request counts
  // do not cover other Workers using the same account or delayed inference data.
  if (usesWorkersAiNeurons && (!analytics.success||!Number.isFinite(baselineNeurons)||baselineNeurons<0)) {
    const error = new Error("Workers AI paused: account Neuron usage could not be verified. Retry when Cloudflare Analytics is available.");
    error.code = "AI_ACCOUNT_USAGE_UNAVAILABLE";
    throw error;
  }
  if (usesWorkersAiNeurons && wouldCrossNeuronSafetyStop) {
    const error = new Error("FacelessLab paused this Workers AI request to protect the 8,000-Neuron daily safety budget. Current account usage: "+Math.round(baselineNeurons)+" Neurons; estimated Aura-1 request: "+Math.round(estimatedTtsNeurons)+" Neurons. Try again after the UTC reset.");
    error.code = "AI_ACCOUNT_NEURON_SOFT_STOP";
    throw error;
  }
  await env.DB.prepare("INSERT OR IGNORE INTO ai_usage_daily_counters (utc_date,analytics_requests,pending_requests,analytics_neurons) VALUES (?,?,0,?)")
    .bind(utcDate,baselineRequests,baselineNeurons).run();
  if(analytics.success){
    await env.DB.prepare(
      "UPDATE ai_usage_daily_counters SET analytics_requests=MAX(analytics_requests,?),analytics_neurons=MAX(analytics_neurons,?),updated_at=unixepoch() WHERE utc_date=?"
    ).bind(baselineRequests,baselineNeurons,utcDate).run();
  }
  // D1's single conditional UPDATE atomically reserves all counters; no
  // concurrent request can pass using the same stale TTS balance.
  const memberIncrement=isAdmin?0:1;
  const ttsIncrement=(stage==="voice"||model==="@cf/deepgram/aura-1")?inputCharacters:0;
  const reservation=await env.DB.prepare(
    "UPDATE ai_usage_daily_counters SET member_requests=member_requests+?,faceless_requests=faceless_requests+1,tts_characters=tts_characters+?,updated_at=unixepoch() "+
    "WHERE utc_date=? AND (?=0 OR ?=0 OR member_requests<?) AND faceless_requests<? AND tts_characters+?<=? "+
    "AND (?=0 OR (analytics_neurons+(tts_characters+?)*?+(faceless_requests+1)*160)<?)"
  ).bind(memberIncrement,ttsIncrement,utcDate,memberIncrement,settings.daily_request_limit,settings.daily_request_limit,
    FACELESSLAB_DAILY_AI_REQUEST_LIMIT,ttsIncrement,FACELESSLAB_DAILY_TTS_CHARACTER_LIMIT,
    usesWorkersAiNeurons?1:0,ttsIncrement,FACELESSLAB_TTS_NEURONS_PER_CHARACTER,FACELESSLAB_ACCOUNT_NEURON_SOFT_STOP).run();
  if(Number(reservation.meta?.changes||0)!==1){
    const error=new Error("FacelessLab quota reservation denied: daily request, TTS character, or conservative Neuron safety budget reached. Try after UTC reset.");
    error.code="AI_ATOMIC_BUDGET_STOP";throw error;
  }
  try{
    await env.DB.prepare("INSERT INTO ai_inference_events (id,user_id,project_id,generation_id,stage,model,status,input_characters,input_bytes) VALUES (?,?,?,?,?,?,'processing',?,?)")
      .bind(eventId,context.user_id,context.project_id||null,context.generation_id||null,stage,model,inputCharacters,inputBytes).run();
  }catch(insertError){
    // No provider inference was attempted. Release only this reservation.
    await env.DB.prepare("UPDATE ai_usage_daily_counters SET member_requests=MAX(0,member_requests-?),faceless_requests=MAX(0,faceless_requests-1),tts_characters=MAX(0,tts_characters-?),updated_at=unixepoch() WHERE utc_date=?")
      .bind(memberIncrement,ttsIncrement,utcDate).run().catch(()=>{});
    throw insertError;
  }
  const startedAt=Date.now();
  try{
    let result=await env.AI.run(model,input);
    const usage=result?.usage||result?.response?.usage||result?.usageMetadata||{};
    let outputBytes=estimateAIOutputBytes(result);
    // Aura TTS returns a ReadableStream. Tee it so usage accounting can measure
    // the audio bytes without consuming the stream returned to the caller.
    if(result&&typeof result.getReader==="function"&&typeof result.tee==="function"){
      const [callerStream,meterStream]=result.tee();
      result=callerStream;
      try{outputBytes=(await new Response(meterStream).arrayBuffer()).byteLength;}catch{}
    }
    const promptTokens=Number(usage.prompt_tokens??usage.input_tokens??usage.promptTokenCount),completionTokens=Number(usage.completion_tokens??usage.output_tokens??usage.candidatesTokenCount);
    const neuronsValue=Number(usage.neurons??result?.neurons??result?.response?.neurons);
    await env.DB.prepare("UPDATE ai_inference_events SET status='completed',duration_ms=?,output_bytes=?,prompt_tokens=?,completion_tokens=?,neurons=?,updated_at=unixepoch() WHERE id=?")
      .bind(Math.max(0,Date.now()-startedAt),outputBytes,
        Number.isFinite(promptTokens)?promptTokens:null,Number.isFinite(completionTokens)?completionTokens:null,
        Number.isFinite(neuronsValue)&&neuronsValue>0?neuronsValue:null,eventId).run();
    return result;
  }catch(error){
    await env.DB.prepare("UPDATE ai_inference_events SET status='failed',duration_ms=?,error_message=?,updated_at=unixepoch() WHERE id=?")
      .bind(Math.max(0,Date.now()-startedAt),String(error?.message||error).slice(0,300),eventId).run()
      .catch(trackError=>console.error(JSON.stringify({event:"ai_usage_tracking_update_failed",message:String(trackError?.message||trackError).slice(0,180)})));
    throw error;
  }
}
function publicUser(user) {
  return {
    id: user.id,
    email: user.email,
    display_name: user.display_name,
    role: user.role
  };
}


function extractJson(text) {
  const cleaned = String(text || "").trim().replace(/^\`\`\`(?:json)?\s*/i, "").replace(/\s*\`\`\`$/, "");
  try { return JSON.parse(cleaned); } catch {}
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
  throw new Error("AI returned an invalid script format.");
}

// Only explicitly configured endpoints are eligible for text generation.
// Adding a paid provider requires a separate owner-approved policy change.
const TEXT_PROVIDER_ALLOWED_ORIGIN = "https://api.groq.com";
const TEXT_DAILY_REQUEST_CAP=30;
const TEXT_DAILY_COMPLETION_CAP=90000;
const TEXT_SUPPORTED_MODELS=new Set(["openai/gpt-oss-20b"]);
async function reserveTextRequest(env,tokenLimit){
  if(!Number.isSafeInteger(tokenLimit)||tokenLimit<1||tokenLimit>6000)throw providerFailure("TEXT_PROVIDER_NOT_ELIGIBLE",0,"Invalid text token reservation.");
  const date=new Date().toISOString().slice(0,10);
  await env.DB.prepare("INSERT OR IGNORE INTO ai_text_daily_budget (utc_date) VALUES (?)").bind(date).run();
  const claim=await env.DB.prepare("UPDATE ai_text_daily_budget SET requests=requests+1,reserved_completion_tokens=reserved_completion_tokens+?,updated_at=unixepoch() WHERE utc_date=? AND requests<? AND reserved_completion_tokens+?<=?").bind(tokenLimit,date,TEXT_DAILY_REQUEST_CAP,tokenLimit,TEXT_DAILY_COMPLETION_CAP).run();
  if(Number(claim.meta?.changes||0)!==1)throw providerFailure("TEXT_DAILY_BUDGET_STOP",0,"External text daily request or completion-token reservation limit reached.");
}
async function textBudgetPreflight(env,tokenLimit=3500,now=new Date()){
 if(!Number.isSafeInteger(tokenLimit)||tokenLimit<1||tokenLimit>6000)throw providerFailure("TEXT_PROVIDER_NOT_ELIGIBLE",0,"Invalid text token reservation.");
 const date=now.toISOString().slice(0,10);
 const row=await env.DB.prepare("SELECT requests,reserved_completion_tokens FROM ai_text_daily_budget WHERE utc_date=?").bind(date).first();
 const requests=row===null?0:row.requests,tokens=row===null?0:row.reserved_completion_tokens;
 const valid=Number.isSafeInteger(requests)&&requests>=0&&Number.isSafeInteger(tokens)&&tokens>=0;
 return {allowed:valid&&requests<TEXT_DAILY_REQUEST_CAP&&tokens+tokenLimit<=TEXT_DAILY_COMPLETION_CAP,requested_tokens:tokenLimit,remaining_requests:valid?Math.max(0,TEXT_DAILY_REQUEST_CAP-requests):null,remaining_tokens:valid?Math.max(0,TEXT_DAILY_COMPLETION_CAP-tokens):null};
}

async function readProviderHealth(env,key){
  return env.DB.prepare("SELECT status,checked_at,cooldown_until,http_status FROM ai_text_provider_health WHERE provider_key=?").bind(key).first();
}
async function writeProviderHealth(env,key,status,checkedAt,until,httpStatus){
  // An overlapping success must not clear another request's active cooldown.
  await env.DB.prepare("INSERT INTO ai_text_provider_health (provider_key,status,checked_at,cooldown_until,http_status) VALUES (?,?,?,?,?) ON CONFLICT(provider_key) DO UPDATE SET status=excluded.status,checked_at=excluded.checked_at,cooldown_until=excluded.cooldown_until,http_status=excluded.http_status WHERE excluded.checked_at>=ai_text_provider_health.checked_at AND (ai_text_provider_health.cooldown_until<=excluded.checked_at OR excluded.cooldown_until>=ai_text_provider_health.cooldown_until)").bind(key,status,checkedAt,until,httpStatus).run();
}
function getTextProviderRegistry(env) {
  return [
    {name:"primary",apiKey:env.AI_API_KEY,baseUrl:env.AI_BASE_URL,model:env.AI_MODEL,enabled:true},
    {name:"fallback",apiKey:env.AI_FALLBACK_API_KEY,baseUrl:env.AI_FALLBACK_BASE_URL,model:env.AI_FALLBACK_MODEL,enabled:env.AI_FALLBACK_ENABLED==="true"}
  ].map(p=>{
    let endpointAllowed=false;
    try {
      const u=new URL(String(p.baseUrl||""));
      endpointAllowed=u.origin===TEXT_PROVIDER_ALLOWED_ORIGIN&&u.pathname.replace(/\/$/,"")==="/openai/v1"&&!u.username&&!u.password&&!u.search&&!u.hash;
    } catch {}
    const configured=Boolean(p.apiKey&&String(p.model||"").trim()&&p.baseUrl);
    const state=!p.enabled?"disabled":!configured?"not_configured":!endpointAllowed?"blocked_endpoint":!TEXT_SUPPORTED_MODELS.has(p.model)?"blocked_model":"eligible";
    return {...p,state,baseUrl:endpointAllowed?TEXT_PROVIDER_ALLOWED_ORIGIN+"/openai/v1":null};
  });
}
function providerHealthKey(p){return p.name+":"+p.model;}
async function providerSnapshot(env,now=Date.now()){
  return Promise.all(getTextProviderRegistry(env).map(async p=>{
    const h=p.state==="eligible"?await readProviderHealth(env,providerHealthKey(p)):null;
    return {name:p.name,model:p.model||null,configuration:p.state,
      capabilities:p.state==="eligible"?["script","storyboard","subtitle_translation"]:[],
      health:p.state!=="eligible"?"unavailable":h?.cooldown_until>now?"cooldown":h?.status||"unknown",
      cooldown_until:h?.cooldown_until>now?new Date(h.cooldown_until).toISOString():null,
      last_checked_at:h?.checked_at?new Date(h.checked_at).toISOString():null,
      last_http_status:h?.http_status||null};
  }));
}
function providerFailure(code,status,message){
  const e=new Error(message);e.code=code;if(status)e.status=status;return e;
}
async function runTextProvider(env,provider,prompt,systemPrompt=null,temperature=0.68){
  if(provider.state!=="eligible")throw providerFailure("TEXT_PROVIDER_NOT_ELIGIBLE",0,"Text provider is disabled, unconfigured or blocked by endpoint policy.");
  const key=providerHealthKey(provider),before=await readProviderHealth(env,key),now=Date.now();
  if(before?.cooldown_until>now)throw providerFailure("TEXT_PROVIDER_COOLDOWN",before.http_status,"Text provider temporarily paused after an earlier failure.");
  const budget=await textBudgetPreflight(env);
  if(!budget.allowed)throw providerFailure("TEXT_DAILY_BUDGET_STOP",0,"Insufficient verified text budget for the selected model request.");
  try{
    const result=await callAiProvider(env,provider,prompt,systemPrompt,temperature);
    await writeProviderHealth(env,key,"healthy",Date.now(),0,200).catch(()=>{});
    return result;
  }catch(error){
    if(error?.code==="TEXT_DAILY_BUDGET_STOP")throw error;
    const status=Number(error?.status)||0;
    const delay=status===401||status===403||status===402?30*60000:status===429?5*60000:status>=500||!status?60*1000:0;
    await writeProviderHealth(env,key,"degraded",Date.now(),Date.now()+delay,status).catch(()=>{});
    // Do not return provider response bodies, tokens or endpoint details to clients.
    throw providerFailure("TEXT_PROVIDER_FAILED",status,"Configured text provider failed"+(status?" (HTTP "+status+")":"")+".");
  }
}

async function callAiProvider(env, provider, prompt, systemPrompt = null, temperature = 0.68) {
  const baseUrl = String(provider.baseUrl || "").replace(/\/$/, "");
  if(baseUrl!==TEXT_PROVIDER_ALLOWED_ORIGIN+"/openai/v1"||!provider.model)throw providerFailure("TEXT_PROVIDER_NOT_ELIGIBLE",0,"Text endpoint or model is not explicitly allowed.");
  const endpoint = baseUrl + "/chat/completions";
  const headers = {
    "authorization": "Bearer " + provider.apiKey,
    "content-type": "application/json"
  };
  const model = provider.model;
  const defaultSystemPrompt = "You are an expert YouTube storyteller, documentary writer, voice-over script editor, and metadata strategist. Write vivid, natural English that sounds like a skilled human narrator speaking to one person, not an essay being read aloud. Prioritize clear breath groups, effortless pronunciation, varied cadence, and emotional authenticity. Avoid repetitive wording, generic AI phrases, filler, fake suspense, and unsupported claims. Silently revise awkward sentences before returning. Optimize for viewer satisfaction and honest discoverability. Return one valid JSON object only; no markdown fences or commentary.";
  const messages = [
    { role: "system", content: systemPrompt || defaultSystemPrompt },
    { role: "user", content: prompt }
  ];

  async function requestJson(useJsonMode, tokenLimit = 3500) {
    const body = {
      model,
      temperature: Math.max(0, Math.min(1, Number(temperature) || 0.68)),
      max_completion_tokens: tokenLimit,
      messages
    };
    // Groq GPT-OSS spends completion tokens on reasoning unless it is disabled.
    if (String(model).toLowerCase().includes("openai/gpt-oss")) {
      body.reasoning_effort = "low";
      body.include_reasoning = false;
    }
    if (useJsonMode) body.response_format = { type: "json_object" };
    await reserveTextRequest(env,tokenLimit);
    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(55000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = data.error?.message || data.message || ("AI provider returned HTTP " + response.status);
      const error = new Error(message);
      error.status = response.status;
      throw error;
    }
    const choice = data.choices?.[0];
    const content = choice?.message?.content;
    if (!content) {
      const reason = choice?.finish_reason || "unknown";
      throw new Error("AI provider returned no script content (finish reason: " + reason + ").");
    }
    return extractJson(content);
  }

  try {
    return await requestJson(true);
  } catch (firstError) {
    const message = String(firstError.message || firstError);
    const retryable = (!firstError.status||firstError.status===400)&&/failed_generation|json|invalid script format|no script content|response_format/i.test(message);
    if (!retryable) throw firstError;
    try {
      return await requestJson(false, 6000);
    } catch (retryError) {
      if(retryError?.code==="TEXT_DAILY_BUDGET_STOP")throw retryError;
      throw providerFailure("TEXT_PROVIDER_INVALID_RESPONSE",retryError.status||0,"AI could not produce valid JSON after one bounded retry.");
    }
  }
}

const SCRIPT_QUALITY_VERSION="script-qc-v2";
function normalizedWords(value){
  return String(value||"").normalize("NFKC").toLowerCase().replace(/[\u2018\u2019]/g,"'").match(/[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu)||[];
}
function inspectNarrationRhythm(narration,scenes){
 const warnings=[],text=String(narration||"");
 const sentences=text.split(/(?<=[.!?])\s+/).map(normalizedWords).filter(words=>words.length);
 const maxSentenceWords=Math.max(0,...sentences.map(words=>words.length));
 const longSentences=sentences.filter(words=>words.length>26).length;
 let repeatedOpeningRuns=0,run=1;
 for(let i=1;i<sentences.length;i++){
  const same=sentences[i][0]===sentences[i-1][0];
  run=same?run+1:1;
  if(run===3)repeatedOpeningRuns++;
 }
 if(maxSentenceWords>32||longSentences>=2)warnings.push("LONG_SPOKEN_SENTENCES");
 if(repeatedOpeningRuns)warnings.push("REPETITIVE_SENTENCE_OPENINGS");
 if(/(?:\[|\()\s*(?:sighs?|gasps?|whispers?|shouts?|pause|long pause|music|sound effect|dramatic pause|sfx)\s*(?:\]|\))/i.test(text))warnings.push("UNSPOKEN_STAGE_DIRECTION");
 const sceneRates=[];
 for(const scene of Array.isArray(scenes)?scenes:[]){
  const seconds=Number(scene?.duration_seconds),words=normalizedWords(scene?.voiceover).length;
  if(!Number.isFinite(seconds)||seconds<=0||!words)continue;
  const rate=words/seconds;
  sceneRates.push({scene:Number(scene.scene),words_per_second:Math.round(rate*100)/100});
  if(words>=8&&rate>3.25)warnings.push("SCENE_SPEECH_TOO_DENSE_"+Number(scene.scene));
 }
 return {warnings,metrics:{sentence_count:sentences.length,max_sentence_words:maxSentenceWords,long_sentences:longSentences,repeated_opening_runs:repeatedOpeningRuns,scene_speech_rates:sceneRates}};
}
function inspectScriptQuality(script,project={},continuation=null){
  const errors=[],warnings=[];
  const words=normalizedWords(script?.narration);
  const target=Number(project.duration_seconds)||45;
  const scenes=Array.isArray(script?.scenes)?script.scenes:[];
  if(!script||typeof script!=="object"||Array.isArray(script))errors.push("INVALID_SCRIPT");
  if(!String(script?.title||"").trim())errors.push("MISSING_TITLE");
  if(!words.length)errors.push("EMPTY_NARRATION");
  if(String(script?.narration||"").length>2000)errors.push("TTS_CHARACTER_LIMIT");
  if(scenes.length<3||scenes.length>20)errors.push("INVALID_SCENE_COUNT");
  else if(scenes.length<5||scenes.length>7)warnings.push("SCENE_COUNT_OUTSIDE_TARGET");
  let duration=0;
  const prompts=new Set();
  const spoken=[];
  for(let i=0;i<scenes.length;i++){
    const scene=scenes[i]||{},n=i+1;
    if(Number(scene.scene)!==n)errors.push("SCENE_ORDER_"+n);
    const seconds=Number(scene.duration_seconds);
    if(!Number.isFinite(seconds)||seconds<=0||seconds>60)errors.push("SCENE_DURATION_"+n);else duration+=seconds;
    const speech=normalizedWords(scene.voiceover);
    if(!speech.length)errors.push("MISSING_SCENE_VOICE_"+n);
    spoken.push(...speech);
    const visual=normalizedWords(scene.visual_prompt).join(" ");
    if(!visual)errors.push("MISSING_VISUAL_PROMPT_"+n);
    else if(prompts.has(visual))errors.push("DUPLICATE_VISUAL_PROMPT_"+n);
    prompts.add(visual);
    if(normalizedWords(scene.on_screen_text).length>8)warnings.push("LONG_SCREEN_TEXT_"+n);
  }
  if(words.join(" ")!==spoken.join(" "))errors.push("NARRATION_SCENE_MISMATCH");
  if(Math.abs(duration-target)>Math.max(5,target*.2))warnings.push("SCENE_TIMING_OUTSIDE_TARGET");
  const wps=words.length/target;
  if(wps<1.65||wps>2.85)warnings.push("NARRATION_PACING_OUTSIDE_TARGET");
  if(/\b(imagine this|in this video|let us dive in)\b/i.test(String(script?.narration||"")))warnings.push("GENERIC_OPENING_OR_FILLER");
  const rhythm=inspectNarrationRhythm(script?.narration,scenes);
  warnings.push(...rhythm.warnings);
  if(continuation){
    const episode=Number(project.episode_number||2);
    const titleEpisode=String(script?.title||"").match(/^Part\s+(\d+)\b/i);
    if(!titleEpisode||Number(titleEpisode[1])!==episode)errors.push("INCORRECT_EPISODE_NUMBER");
    if(!String(script?.ending_state||"").trim()||!String(script?.series_summary||"").trim())errors.push("MISSING_CONTINUITY_STATE");
    const previous=normalizedWords(continuation.previous_narration);
    const priorSet=new Set();
    for(let i=0;i+8<=previous.length;i++)priorSet.add(previous.slice(i,i+8).join(" "));
    let repeated=0,total=0;
    for(let i=0;i+8<=words.length;i++){total++;if(priorSet.has(words.slice(i,i+8).join(" ")))repeated++;}
    if(total>=10&&repeated/total>.65)errors.push("PREVIOUS_EPISODE_RECYCLED");
    const previousCast=Array.isArray(continuation.previous_characters)?continuation.previous_characters:[];
    const cast=Array.isArray(script?.characters)?script.characters:[];
    const ids=new Set(cast.map(c=>String(c?.id||"").trim().toLowerCase()).filter(Boolean));
    if(previousCast.some(c=>c?.id&&!ids.has(String(c.id).trim().toLowerCase())))warnings.push("ESTABLISHED_CAST_CHANGED");
  }
  return {version:SCRIPT_QUALITY_VERSION,passed:errors.length===0,errors,warnings,metrics:{word_count:words.length,scene_count:scenes.length,scene_seconds:Math.round(duration*100)/100,words_per_second:Math.round(wps*100)/100,narration_rhythm:rhythm.metrics}};
}

const CHARACTER_DNA_VERSION="character-dna-v1";
function normalizeCharacterDNA(c,i=0){
 const clean=(v,n)=>typeof v==="string"?v.replace(/\s+/g," ").trim().slice(0,n):"";
 const name=clean(c?.name,80),id=clean(c?.id||name,160).toLowerCase().replace(/[^a-z0-9-]+/g,"-").replace(/^-|-$/g,"").slice(0,80)||("character-"+(i+1));
 const next={id,name,role:clean(c?.role,180),visual_identity:clean(c?.visual_identity,600),signature_outfit:clean(c?.signature_outfit,350),distinctive_features:clean(c?.distinctive_features,350),signature_equipment:clean(c?.signature_equipment,350)};
 // Only trusted saved records may supply reference keys. New provider output cannot.
 return next;
}
function validCharacterReferenceKey(key,userId,characterId){
 if(typeof key!=="string"||typeof userId!=="string"||!userId||!/^[a-z0-9-]{1,80}$/.test(characterId||""))return false;
 const p=key.split("/");
 return p.length===6&&p[0]==="users"&&p[1]===userId&&p[2]==="projects"&&/^[a-f0-9-]{36}$/i.test(p[3])&&p[4]==="character-references"&&
 (p[5]===characterId+".png"||["png","jpg","webp"].some(ext=>p[5].startsWith(characterId+"--")&&p[5].endsWith("."+ext)&&/^[a-f0-9-]{36}$/i.test(p[5].slice(characterId.length+2,-ext.length-1))));
}
async function readCharacterReference(env,character,userId){
 const key=character?.character_reference_object_key;
 if(!validCharacterReferenceKey(key,userId,character?.id))return null;
 const object=await env.MEDIA.get(key);
 if(!object||Number(object.size)>5*1024*1024)return null;
 const bytes=new Uint8Array(await object.arrayBuffer());
 if(bytes.byteLength>5*1024*1024)return null;
 const mime=imageMime(bytes);
 if(!mime)return null;
 const hash=await imageFingerprint(bytes);
 if(character.character_reference_sha256&&character.character_reference_sha256!==hash)return null;
 return {bytes,mime,hash,key};
}

function characterContinuitySnapshot(c,i=0){
 const next=normalizeCharacterDNA(c,i);
 for(const k of ["character_reference_object_key","character_reference_generated_at","character_reference_sha256","character_reference_mime_type"])if(typeof c?.[k]==="string")next[k]=c[k].slice(0,1024);
 return next;
}
// Immutable identity stays separate from the evolving, episode-local wardrobe.
const EQUIPMENT_CONTINUITY_VERSION="equipment-continuity-v1";
function normalizeEquipmentState(value,character){
 const clean=(v,n)=>typeof v==="string"?v.replace(/\s+/g," ").trim().slice(0,n):"";
 const state=value&&typeof value==="object"&&!Array.isArray(value)?value:{};
 return {outfit:clean(state.outfit,180)||clean(character?.signature_outfit,180),equipment:clean(state.equipment,180)||clean(character?.signature_equipment,180),condition:clean(state.condition,90)||"normal"};
}
function planEquipmentContinuity(characters,scenes,continuation){
 const cast=new Map(characters.map(c=>[c.id,c]));
 const inherited=continuation?.equipment_state&&typeof continuation.equipment_state==="object"?continuation.equipment_state:{};
 const state=new Map(characters.map(c=>[c.id,normalizeEquipmentState(Object.hasOwn(inherited,c.id)?inherited[c.id]:null,c)]));
 const changes=[],warnings=[];
 const planned=(Array.isArray(scenes)?scenes:[]).map(scene=>{
  const visible=Array.isArray(scene.character_ids)?new Set(scene.character_ids):null;
  const narration=String(scene.voiceover||"").toLowerCase().replace(/\s+/g," ");
  const applied=[];
  for(const change of (Array.isArray(scene.equipment_changes)?scene.equipment_changes:[]).slice(0,8)){
   const id=change?.character_id,field=change?.field;
   const value=typeof change?.value==="string"?change.value.trim().replace(/\s+/g," ").slice(0,field==="condition"?90:180):"";
   const evidence=typeof change?.evidence==="string"?change.evidence.trim().replace(/\s+/g," "):"";
   const action=field==="outfit"?/\b(chang(?:e|es|ed|ing)|wear(?:s|ing)?|wore|donned|dons|dress(?:ed|es)?|remov(?:e|es|ed)|puts? on|takes? off|disguis(?:e|ed|es))\b/i:field==="equipment"?/\b(equip(?:s|ped)?|draw(?:s|n)?|drew|receiv(?:e|es|ed)|pick(?:s|ed)? up|drop(?:s|ped)?|los(?:e|es|t)|retriev(?:e|es|ed)|discard(?:s|ed)?|wield(?:s|ed)?|break(?:s|ing)?|broke|sheathe(?:s|d)?|hand(?:s|ed)?|grasp(?:s|ed)?|takes?|took|acquir(?:e|es|ed))\b/i:/\b(damag(?:e|ed|es)|torn|tear(?:s)?|bloodied|stained|burn(?:s|ed|t)|repair(?:s|ed)?|clean(?:s|ed)?|broken|crack(?:s|ed)?|shatter(?:s|ed)?|soaked|drenched)\b/i;
   if(!cast.has(id)||!["outfit","equipment","condition"].includes(field)||!value||!evidence||evidence.length<8||evidence.length>240||!narration.includes(evidence.toLowerCase())||!action.test(evidence)||(visible&&!visible.has(id))){
    warnings.push({code:"UNSUPPORTED_EQUIPMENT_CHANGE",scene:Number(scene.scene)||null,character_id:typeof id==="string"?id.slice(0,80):null});continue;
   }
   const previous=state.get(id);
   if(previous[field]===value)continue;
   const event={character_id:id,field,from:previous[field],to:value,scene:Number(scene.scene)||null,evidence};
   state.set(id,{...previous,[field]:value});changes.push(event);applied.push(event);
  }
  const {equipment_changes,character_equipment,...rest}=scene;
  return {...rest,equipment_changes:applied,character_equipment:Object.fromEntries([...state].filter(([id])=>!visible||visible.has(id)))};
 });
 return {scenes:planned,ending_state:Object.fromEntries(state),report:{version:EQUIPMENT_CONTINUITY_VERSION,changes,warnings}};
}

function lockCharacterDNA(script,continuation){
 const prior=(Array.isArray(continuation?.previous_characters)?continuation.previous_characters:[]).slice(0,8).map(characterContinuitySnapshot).filter(c=>c.name&&c.visual_identity);
 const locked=new Map(),names=new Set(),warnings=[];
 for(const c of prior){const name=c.name.toLowerCase();if(!locked.has(c.id)&&!names.has(name)){locked.set(c.id,c);names.add(name);}}
 const generated=(Array.isArray(script?.characters)?script.characters:[]).slice(0,8).map(normalizeCharacterDNA).filter(c=>c.name&&c.visual_identity);
 const seen=new Set(),aliases=new Map();
 for(const c of generated){
  const previous=locked.get(c.id)||[...locked.values()].find(p=>p.name.toLowerCase()===c.name.toLowerCase());
  if(previous){
   seen.add(previous.id);aliases.set(c.id,previous.id);
   if(["id","name","visual_identity","signature_outfit","distinctive_features","signature_equipment"].some(k=>c[k]!==previous[k]))warnings.push({code:"ESTABLISHED_DNA_RESTORED",id:previous.id});
   continue;
  }
  if(locked.size>=8){warnings.push({code:"CAST_CAP_REACHED",id:c.id});continue;}
  locked.set(c.id,c);names.add(c.name.toLowerCase());seen.add(c.id);aliases.set(c.id,c.id);
 }
 for(const c of prior)if(!seen.has(c.id))warnings.push({code:"ESTABLISHED_CAST_RETAINED",id:c.id});
 const scenes=(Array.isArray(script?.scenes)?script.scenes:[]).map(scene=>{
  if(!Array.isArray(scene?.character_ids))return scene;
  const ids=[...new Set(scene.character_ids.filter(v=>typeof v==='string').map(id=>aliases.get(id)||id).filter(id=>locked.has(id)))].slice(0,5);
  if(scene.character_ids.length&&!ids.length){warnings.push({code:'UNKNOWN_SCENE_CAST',scene:Number(scene.scene)||null});const {character_ids,...rest}=scene;return rest;}
  return {...scene,character_ids:ids,equipment_changes:Array.isArray(scene.equipment_changes)?scene.equipment_changes.map(c=>({...c,character_id:aliases.get(c?.character_id)||c?.character_id})):[]};
 });
 const equipment=planEquipmentContinuity([...locked.values()],scenes,continuation);
 return {characters:[...locked.values()],scenes:equipment.scenes,equipment,report:{version:CHARACTER_DNA_VERSION,locked_count:prior.length,cast_count:locked.size,warnings}};
}

// Match only saved scene assets with exactly the requested cast, never a single
// character portrait or inherited generic anchor for a multi-character shot.
function exactGroupReference(rows,characters,userId,projectIds,sceneNumber,currentProjectId){
 const target=[...new Set(characters.map(c=>c.id))].sort();
 if(target.length<2||target.length>5)return null;
 for(const row of rows||[]){
  if(!projectIds.includes(row.project_id))continue;
  let m;try{m=typeof row.output_json==="string"?JSON.parse(row.output_json):row.output_json;}catch{continue;}
  if(!m||!Array.isArray(m.character_ids))continue;
  if(row.project_id===currentProjectId&&Number(m.scene_number)===sceneNumber)continue;
  const ids=[...new Set(m.character_ids)].sort();
  if(ids.length!==target.length||ids.some((id,i)=>id!==target[i]))continue;
  const prefix="users/"+userId+"/projects/"+row.project_id+"/visuals/";
  if(typeof m.object_key!=="string"||!m.object_key.startsWith(prefix)||!/^[a-f0-9-]{36}\.(png|jpg|webp)$/i.test(m.object_key.slice(prefix.length)))continue;
  if(!/^[a-f0-9]{64}$/i.test(m.content_sha256||""))continue;
  return {key:m.object_key,sha256:m.content_sha256,character_ids:ids,project_id:row.project_id,scene_number:Number(m.scene_number)||null};
 }
 return null;
}
function balancedCastPrompt(characters,budget=720){
 if(!Array.isArray(characters)||!characters.length)return "";
 const clean=(v,n)=>String(v||"").replace(/\s+/g," ").trim().slice(0,n);
 const cast=characters.slice(0,5),per=Math.floor((Math.min(760,budget)-2*(cast.length-1))/cast.length);
 return cast.map(c=>{
  const label=clean(c.name,Math.min(40,Math.floor(per*.24)))+": ";
  const room=Math.max(0,per-label.length-22);
  const identity=clean(c.visual_identity,Math.floor(room*.50));
  const outfit=clean(c.signature_outfit,Math.floor(room*.30));
  const features=clean([c.signature_equipment,c.equipment_condition,c.distinctive_features].filter(Boolean).join(", "),Math.floor(room*.20));
  return label+identity+", outfit "+outfit+", features "+features;
 }).join("; ");
}

// Preserve stable location identity separately from changing weather or lighting.
const WORLD_CONTINUITY_VERSION="world-continuity-v1";
function normalizeLocationDNA(value){
 const clean=(v,n)=>typeof v==="string"?v.replace(/\s+/g," ").trim().slice(0,n):"";
 const name=clean(value?.name,80),id=clean(value?.id||name,100).toLowerCase().replace(/[^a-z0-9-]+/g,"-").replace(/^-|-$/g,"").slice(0,80);
 return {id,name,architecture:clean(value?.architecture,220),landmarks:clean(value?.landmarks,180),palette:clean(value?.palette,100),layout:clean(value?.layout,180)};
}
function planWorldContinuity(script,continuation){
 const locations=new Map(),aliases=new Map(),warnings=[];
 const prior=(Array.isArray(continuation?.world_locations)?continuation.world_locations:[]).slice(0,24).map(normalizeLocationDNA).filter(c=>c.id&&c.name);
 for(const l of prior)if(!locations.has(l.id)&&![...locations.values()].some(p=>p.name.toLowerCase()===l.name.toLowerCase()))locations.set(l.id,l);
 for(const l of (Array.isArray(script?.world_locations)?script.world_locations:[]).slice(0,24).map(normalizeLocationDNA).filter(c=>c.id&&c.name)){
  const established=locations.get(l.id)||[...locations.values()].find(p=>p.name.toLowerCase()===l.name.toLowerCase());
  if(established){aliases.set(l.id,established.id);if(["id","name","architecture","landmarks","palette","layout"].some(k=>l[k]!==established[k]))warnings.push({code:"LOCATION_DNA_RESTORED",id:established.id});continue;}
  if(locations.size>=24){warnings.push({code:"LOCATION_LIMIT_REACHED",id:l.id});continue;}
  locations.set(l.id,l);aliases.set(l.id,l.id);
 }
 const clean=(v,n)=>typeof v==="string"?v.replace(/\s+/g," ").trim().slice(0,n):"";
 const worldBible=clean(continuation?.world_bible,800)||clean(script?.world_bible,800);
 const scenes=(Array.isArray(script?.scenes)?script.scenes:[]).map(scene=>{
  const {location_id,location_dna,...rest}=scene;
  const id=aliases.get(location_id)||location_id;
  if(typeof id==="string"&&locations.has(id))return {...rest,location_id:id};
  if(location_id)warnings.push({code:"UNKNOWN_LOCATION",scene:Number(scene.scene)||null});
  return {...rest,location_id:null};
 });
 return {locations:[...locations.values()],worldBible,scenes,report:{version:WORLD_CONTINUITY_VERSION,locations:locations.size,warnings}};
}
function locationPrompt(script,scene){
 const l=(Array.isArray(script?.world_locations)?script.world_locations:[]).find(v=>v?.id===scene?.location_id);
 if(!l)return "";
 const d=normalizeLocationDNA(l);
 return [d.name,d.architecture&&"architecture "+d.architecture,d.landmarks&&"landmarks "+d.landmarks,d.palette&&"palette "+d.palette,d.layout&&"layout "+d.layout].filter(Boolean).join("; ");
}

const VISUAL_DIRECTION_VERSION="visual-director-v9";
function visualBrief({project,script,scene,sceneIndex,continuation,previousScene}){
 const clean=(v,n)=>String(v||"").replace(/\s+/g," ").trim().slice(0,n);
 const anime=String(project?.style||"").toLowerCase()==="anime";
 const sceneCharacters=resolveSceneCast(script,scene);
 const sceneCast=sceneCharacters.map(c=>{const state=normalizeEquipmentState(scene?.character_equipment?.[c.id],c);return {...c,signature_outfit:state.outfit,signature_equipment:state.equipment,equipment_condition:state.condition==="normal"?"":state.condition};});
 const visual=clean(scene?.visual_prompt,380),moment=clean(scene?.voiceover,180);
 const shotHint=/\b(wide shot|establishing shot|panorama|aerial)\b/i.test(visual)?"Wide establishing shot":/\b(close.up|macro)\b/i.test(visual)?"Intimate close-up":/\b(tracking|chase|running)\b/i.test(visual)?"Dynamic medium tracking shot": ["Wide establishing shot","Medium action shot","Close-up detail","Low-angle shot","Over-the-shoulder","Wide consequence shot","Emotional final shot"][Math.max(0,sceneIndex)%7];
 const style=anime?"Premium original 2D anime film still, expressive cel shading, painted environment, consistent linework and palette.":"Cinematic photorealistic film still, natural anatomy, motivated lighting, coherent lens and color grade.";
 const mandatory="Vertical 9:16. One location, one clear focal action, one instant. Preserve recurring faces and hair; follow the current cast lock for wardrobe and accessories. No extra characters, repeated composition, collage, panels, text, logos, watermarks or malformed anatomy.";
 const parts=[style,mandatory,"Narrated action: "+moment,"Visual brief: "+visual,"Camera: "+shotHint+". Layered depth and a readable silhouette; leave lower frame clear for captions."];
 let prompt=parts.join(" ");
 const append=(label,value,max)=>{
  const remaining=1700-prompt.length-label.length-2;
  if(remaining>0&&value)prompt+=" "+label+clean(value,Math.min(max,remaining))+".";
 };
 if(sceneCharacters.length>1)append("Group staging: ","Show each named person once. Separate silhouettes and clothing. Do not swap faces, outfits or accessories between subjects.",160);
 const location=locationPrompt(script,scene);
 // Reserve a bounded share for location identity without starving the cast.
 const locationReserve=location?Math.min(sceneCharacters.length?185:300,location.length+20):0;
 const castBudget=Math.min(760,1700-prompt.length-"Cast lock: ".length-2-locationReserve);
 if(castBudget>0)append("Cast lock: ",balancedCastPrompt(sceneCast,castBudget),castBudget);
 if(location)append("Location lock: ",location,sceneCharacters.length?165:280);
 append("World style: ",script?.world_bible||continuation?.world_bible,130);
 if(sceneIndex===0&&continuation)append("Previous ending: ",continuation.ending_state||continuation.previous_ending_visual_prompt,170);
 append("Character bible: ",script?.character_bible||continuation?.character_bible,200);
 append("Previous action (do not repeat): ",previousScene?.voiceover,100);
 const continuityPrompt=prompt+" Reference: retain character identity and art direction. Current cast lock overrides reference clothing, gear and condition. Change pose, framing and action; never copy the reference composition.";
 return {prompt,continuityPrompt,sceneCharacters,version:VISUAL_DIRECTION_VERSION,shotHint};
}
const PORTRAIT_IMAGE_PROFILE="portrait-9x16-v1";
const PORTRAIT_TEXT_MODEL="@cf/black-forest-labs/flux-2-klein-4b";
const PORTRAIT_WIDTH=576,PORTRAIT_HEIGHT=1024;
function portraitInput(prompt,references=[],referencePortrait=false){
 if(!Array.isArray(references)||references.length>4)throw Error("Invalid image reference count.");
 const form=new FormData();
 form.append("prompt",String(prompt).slice(0,2048));
 form.append("width",String(referencePortrait?448:PORTRAIT_WIDTH));
 form.append("height",String(referencePortrait?448:PORTRAIT_HEIGHT));
 for(const [i,bytes] of references.entries()){
  const d=imageDimensions(bytes),mime=imageMime(bytes);
  if(!d||!mime||d.width>512||d.height>512||d.width<1||d.height<1)throw Error("Reference dimensions exceed Klein input limit.");
  form.append("input_image_"+i,new Blob([bytes],{type:mime}),"reference-"+i+"."+ (mime==="image/png"?"png":mime==="image/jpeg"?"jpg":"webp"));
 }
 const response=new Response(form);
 return {multipart:{body:response.body,contentType:response.headers.get("content-type")}};
}
function imageDimensions(bytes){
 const mime=imageMime(bytes);
 if(!mime)return null;
 const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
 if(mime==="image/png")return {width:v.getUint32(16),height:v.getUint32(20)};
 if(mime==="image/jpeg"){
  let i=2;
  while(i+4<=bytes.length){
   if(bytes[i++]!==255)return null;
   while(i<bytes.length&&bytes[i]===255)i++;
   const m=bytes[i++];
   if(m===0xd9||m===0xda)return null;
   if(m===0x01||(m>=0xd0&&m<=0xd7))continue;
   if(i+2>bytes.length)return null;
   const len=v.getUint16(i);
   if(len<2||i+len>bytes.length)return null;
   if([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(m)&&len>=7)return {width:v.getUint16(i+5),height:v.getUint16(i+3)};
   i+=len;
  }
 }
 if(mime==="image/webp"){
  let i=12;
  while(i+8<=bytes.length){
   const tag=String.fromCharCode(...bytes.slice(i,i+4)),len=v.getUint32(i+4,true),p=i+8;
   if(p+len>bytes.length)return null;
   if(tag==="VP8X"&&len>=10)return {width:1+bytes[p+4]+bytes[p+5]*256+bytes[p+6]*65536,height:1+bytes[p+7]+bytes[p+8]*256+bytes[p+9]*65536};
   if(tag==="VP8 "&&len>=10&&bytes[p+3]===0x9d&&bytes[p+4]===1&&bytes[p+5]===0x2a)return {width:v.getUint16(p+6,true)&0x3fff,height:v.getUint16(p+8,true)&0x3fff};
   if(tag==="VP8L"&&len>=5&&bytes[p]===0x2f){const bits=v.getUint32(p+1,true);return {width:(bits&0x3fff)+1,height:((bits>>>14)&0x3fff)+1};}
   i=p+len+(len%2);
  }
 }
 return null;
}
function validatePortraitImage(bytes){
 const d=imageDimensions(bytes);
 if(!d||d.width<480||d.height<854||d.width>2048||d.height>2048||Math.abs(d.width/d.height-9/16)>.005)throw new Error("Image provider did not return a valid native 9:16 portrait. No square fallback saved.");
 return d;
}

function imageMime(bytes){
 if(!bytes||bytes.byteLength<32||bytes.byteLength>8*1024*1024)return null;
 if([137,80,78,71,13,10,26,10].every((v,i)=>bytes[i]===v)&&String.fromCharCode(...bytes.slice(12,16))==="IHDR"){
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if(view.getUint32(16)>0&&view.getUint32(20)>0&&view.getUint32(16)<=8192&&view.getUint32(20)<=8192)return "image/png";
 }
 if(bytes[0]===255&&bytes[1]===216&&bytes[2]===255&&bytes[bytes.length-2]===255&&bytes[bytes.length-1]===217)return "image/jpeg";
 if(String.fromCharCode(...bytes.slice(0,4))==="RIFF"&&String.fromCharCode(...bytes.slice(8,12))==="WEBP")return "image/webp";
 return null;
}
async function imageFingerprint(bytes){
 const digest=await crypto.subtle.digest("SHA-256",bytes);
 return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,"0")).join("");
}

const CONTENT_INTELLIGENCE_VERSION="channel-opportunity-v2";
function editorialStrategy(ideas,momentum,cohortSize){
 const actions=[];
 if(cohortSize<3||!ideas.length)actions.push({priority:"high",kind:"collect_evidence",reason:"Insufficient comparable videos.",action:"Collect more own-channel performance data before choosing a winning content direction."});
 else{
  const top=ideas[0];
  if(top.confidence==="moderate")actions.push({priority:"normal",kind:"controlled_experiment",source_video_id:top.source_video_id,reason:"Highest relative opportunity in the observed cohort with adequate engagement and retention evidence.",action:"Test a distinct original concept using the source as a topic signal; vary only one editorial element and compare matched-age outcomes."});
  else actions.push({priority:"high",kind:"improve_measurement",reason:"The top opportunity has limited evidence.",action:"Review engagement and retention metrics before increasing production of similar topics."});
 }
 if(momentum?.change_percent!==null&&Number.isFinite(momentum?.change_percent)&&momentum.change_percent<=-20)actions.push({priority:"high",kind:"diagnose_decline",reason:"Reported recent seven-day views decreased by at least 20% versus the preceding complete week.",action:"Check publishing consistency, reporting delays and retention before changing the editorial mix."});
 if(ideas.length>1)actions.push({priority:"normal",kind:"diversify",source_video_ids:ideas.slice(0,2).map(i=>i.source_video_id),reason:"Multiple observed content opportunities.",action:"Review distinct concepts and avoid repeating prior scripts; numbered series require approved continuity."});
 return {profile:"editorial-strategy-v1",review_only:true,actions,limitations:"Descriptive recommendations only. No automatic publishing, budget increase, causal attribution or predicted viral probability."};
}
function calendarReadiness(calendar){
 const slots=Array.isArray(calendar?.slots)?calendar.slots:[];
 const planned=slots.filter(s=>s.status==="planned").length,proposed=slots.filter(s=>s.status==="proposed").length,empty=slots.filter(s=>s.status==="empty").length;
 const seriesReview=Array.isArray(calendar?.series_review_required)?calendar.series_review_required.length:0;
 const actions=[];
 if(empty)actions.push({kind:"fill_editorial_gaps",count:empty,action:"Review original draft topics for remaining editorial slots."});
 if(seriesReview)actions.push({kind:"review_series_lineage",count:seriesReview,action:"Confirm approved predecessors before placing series episodes."});
 if(proposed)actions.push({kind:"review_proposed_slots",count:proposed,action:"Review proposed topics and hooks before reserving calendar slots."});
 return {profile:"editorial-readiness-v1",total_slots:slots.length,planned,proposed,empty,series_review_required:seriesReview,actions,review_only:true,note:"Editorial slot coverage is not media readiness or publishing capacity."};
}

function buildContentIntelligence(videos,daily,periodEnd){
 const metric=v=>typeof v==="number"&&Number.isFinite(v)&&v>=0?v:null;
 const unique=new Map();
 for(const v of Array.isArray(videos)?videos:[]){
  const id=String(v?.video_id||"").trim(),title=String(v?.title||"").trim().slice(0,160),views=metric(v?.views);
  if(!id||!title||/^(YouTube video|Untitled video)$/i.test(title)||views===null||views<1||unique.has(id))continue;
  const interactions=[v.likes,v.comments,v.shares].map(metric);
  const subs=metric(v.subscribers_gained);
  unique.set(id,{video_id:id,title,views,interactions:interactions.every(x=>x!==null)?interactions.reduce((a,b)=>a+b,0):null,subs,engaged:metric(v.engaged_views),retention:metric(v.average_view_percentage)});
 }
 const rows=[...unique.values()].sort((a,b)=>b.views-a.views).slice(0,10);
 const baseline=rows.length?rows.map(v=>v.views).sort((a,b)=>a-b)[Math.floor(rows.length/2)]:null;
 const sum=rows.reduce((a,v)=>a+v.views,0);
 const allEngagement=rows.length>0&&rows.every(v=>v.interactions!==null);
 const baselineRate=allEngagement&&sum?rows.reduce((a,v)=>a+v.interactions,0)/sum:null;
 const clamp=(x,a,b)=>Math.max(a,Math.min(b,x));
 const retentionCohort=rows.filter(v=>v.engaged!==null&&v.engaged>=100&&v.retention!==null&&v.retention>0);
 const median=values=>{const s=[...values].sort((a,b)=>a-b),i=Math.floor(s.length/2);return s.length%2?s[i]:(s[i-1]+s[i])/2;};
 const retentionBaseline=retentionCohort.length>=3?median(retentionCohort.map(v=>v.retention)):null;
 const ideas=rows.map(v=>{
  const viewsScore=clamp(50+25*Math.log2(v.views/baseline),0,100);
  const rate=v.interactions===null?null:v.interactions/v.views;
  // Prior shrinks small-sample interaction rates toward observed cohort mean.
  const adjusted=rate===null||baselineRate===null?null:(v.interactions+200*baselineRate)/(v.views+200);
  const engagementScore=adjusted===null||baselineRate<=0?null:clamp(50+25*Math.log2(Math.max(.01,adjusted/baselineRate)),0,100);
  const retentionScore=retentionBaseline!==null&&v.engaged!==null&&v.engaged>=100&&v.retention!==null&&v.retention>0?clamp(50+25*Math.log2(v.retention/retentionBaseline),0,100):null;
  const weights={views:.55,engagement:.20,retention:.25};
  const components=[["views",viewsScore],["engagement",engagementScore],["retention",retentionScore]].filter(([,value])=>value!==null);
  const score=Math.round(components.reduce((n,[key,value])=>n+weights[key]*value,0)/components.reduce((n,[key])=>n+weights[key],0));
  const confidence=rows.length>=5&&v.views>=500&&retentionScore!==null&&engagementScore!==null?"moderate":"limited";
  const evidence={views_score:Math.round(viewsScore),engagement_score:engagementScore===null?null:Math.round(engagementScore),retention_score:retentionScore===null?null:Math.round(retentionScore),average_view_percentage:v.retention,engaged_views:v.engaged,available_signals:components.map(([key])=>key)};
  const serial=/\b(?:part|episode|ep)\s*[-:#]?\s*\d+\b/i.test(v.title);
  const angle=serial?"Continue with a new consequential story beat":"Explore a distinct unanswered question";
  return {source_video_id:v.video_id,source_title:v.title,title:angle+": "+v.title,score,confidence,evidence,views:v.views,engagement_rate:rate===null?null:Number((rate*100).toFixed(2)),subscribers_gained:v.subs,
   brief:"Use the existing video '"+v.title+"' as a topic signal, not material to copy. "+(serial?"Continue only from the newest approved episode and preserve established characters. Develop a genuinely new conflict or consequence; do not repeat the source episode or invent an episode number.":"Choose a distinct related question and verify factual claims with reliable sources before scripting.")+" Start with a concrete hook, establish stakes, develop three new beats and provide a meaningful payoff. Use original narration and visual assets."};
 }).sort((a,b)=>b.score-a.score||b.views-a.views).slice(0,3);
 const byDate=new Map();
 for(const d of Array.isArray(daily)?daily:[]){
  if(/^\d{4}-\d{2}-\d{2}$/.test(String(d?.date||""))&&metric(d.views)!==null)byDate.set(d.date,d.views);
 }
 const end=Date.parse(String(periodEnd||"")+"T00:00:00Z");
 let momentum=null;
 if(Number.isFinite(end)){
  const dates=Array.from({length:14},(_,i)=>new Date(end-(13-i)*86400000).toISOString().slice(0,10));
  if(dates.every(d=>byDate.has(d))){
   const older=dates.slice(0,7).reduce((n,d)=>n+byDate.get(d),0),recent=dates.slice(7).reduce((n,d)=>n+byDate.get(d),0);
   momentum={previous_7d_views:older,recent_7d_views:recent,change_percent:older>0?Number(((recent-older)/older*100).toFixed(1)):null,period_end:periodEnd};
  }
 }
 return {version:CONTENT_INTELLIGENCE_VERSION,source:"own_channel_top_video_cohort",cohort_size:rows.length,median_views:baseline,retention_cohort_size:retentionCohort.length,median_average_view_percentage:retentionBaseline,momentum,ideas,strategy:editorialStrategy(ideas,momentum,rows.length),limitations:"Relative heuristic among returned top videos, not a viral probability or external trend. Available signals are reweighted, not imputed. Retention comparisons require three videos with at least 100 engaged views each; loops may exceed 100%. Reporting delays, video age and selection bias may affect ranking."};
}

const RESEARCH_DAILY_CAP=5;
function researchQuotaDate(now=new Date()){
 return new Intl.DateTimeFormat("en-CA",{timeZone:"America/Los_Angeles",year:"numeric",month:"2-digit",day:"2-digit"}).format(now);
}
function researchInput(body){
 const query=String(body?.query||"").replace(/\s+/g," ").trim();
 const days=Number(body?.days??14);
 if(query.length<3||query.length>120||![7,14,30].includes(days))return null;
 return {query,days};
}
function publicResearchRows(items,now=Date.now()){
 const seen=new Set(),rows=[];
 for(const v of Array.isArray(items)?items:[]){
  const id=String(v?.id||""),snippet=v?.snippet||{},stats=v?.statistics||{};
  if(!/^[A-Za-z0-9_-]{11}$/.test(id)||seen.has(id)||!snippet.title||!snippet.publishedAt)continue;
  const published=Date.parse(snippet.publishedAt);
  if(!Number.isFinite(published)||published>now)continue;
  const m=String(v?.contentDetails?.duration||"").match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  const duration=m?Number(m[1]||0)*3600+Number(m[2]||0)*60+Number(m[3]||0):null;
  if(!duration||duration>180)continue;
  const metric=x=>x!==null&&x!==undefined&&/^\d+$/.test(String(x))&&Number.isSafeInteger(Number(x))?Number(x):null;
  rows.push({video_id:id,url:"https://www.youtube.com/watch?v="+id,title:String(snippet.title).slice(0,160),channel_id:String(snippet.channelId||""),channel_title:String(snippet.channelTitle||"").slice(0,120),published_at:snippet.publishedAt,duration_seconds:duration,views:metric(stats.viewCount),likes:metric(stats.likeCount),comments:metric(stats.commentCount)});
  seen.add(id);
 }
 return rows.slice(0,15);
}
function summarizePublicResearch(videos,now=Date.now()){
 const unique=new Map();
 for(const v of Array.isArray(videos)?videos:[]){
  const published=Date.parse(v?.published_at),age=(now-published)/86400000;
  if(!v?.video_id||unique.has(v.video_id)||!Number.isFinite(age)||age<1||!Number.isFinite(v.views)||v.views<0)continue;
  unique.set(v.video_id,{...v,age_days:age,views_per_day:v.views/age});
 }
 const rows=[...unique.values()];
 const median=values=>{if(!values.length)return null;const s=[...values].sort((a,b)=>a-b),i=Math.floor(s.length/2);return s.length%2?s[i]:(s[i-1]+s[i])/2;};
 const round=n=>Number(n.toFixed(2));
 const baseline=median(rows.map(v=>v.views_per_day));
 const ranked=rows.map(v=>({video_id:v.video_id,title:v.title,channel_id:v.channel_id||null,age_days:round(v.age_days),views_per_day:round(v.views_per_day),relative_to_sample:rows.length>=3&&baseline>0?round(v.views_per_day/baseline):null})).sort((a,b)=>b.views_per_day-a.views_per_day||a.video_id.localeCompare(b.video_id));
 const channels=new Map(),topics=new Map();
 const stop=new Set(['the','and','with','from','this','that','shorts','short','video','part','episode','anime','story','official','viral','new','for','you','your','how','what','when','why','yang','dan','dari','untuk','ini','itu','dengan']);
 for(const v of rows){
  const id=String(v.channel_id||'').trim();
  if(!id)continue;
  if(!channels.has(id))channels.set(id,{channel_id:id,channel_title:v.channel_title||null,rows:[]});
  channels.get(id).rows.push(v);
  const words=new Set((String(v.title||'').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)||[]).filter(w=>w.length>=4&&!stop.has(w)&&!/^\d+$/.test(w)));
  for(const term of words){
   if(!topics.has(term))topics.set(term,{term,ids:new Set(),channels:new Set(),rates:[]});
   const t=topics.get(term);t.ids.add(v.video_id);t.channels.add(id);t.rates.push(v.views_per_day);
  }
 }
 const channelRows=[...channels.values()].map(ch=>({channel_id:ch.channel_id,channel_title:ch.channel_title,sample_videos:ch.rows.length,median_views_per_day:round(median(ch.rows.map(v=>v.views_per_day)))})).sort((a,b)=>b.sample_videos-a.sample_videos||b.median_views_per_day-a.median_views_per_day);
 const terms=[...topics.values()].filter(t=>t.channels.size>=2&&t.ids.size>=2).map(t=>({term:t.term,sample_videos:t.ids.size,distinct_channels:t.channels.size,median_views_per_day:round(median(t.rates))})).sort((a,b)=>b.distinct_channels-a.distinct_channels||b.sample_videos-a.sample_videos||b.median_views_per_day-a.median_views_per_day||a.term.localeCompare(b.term)).slice(0,10);
 return {profile:'public-research-signals-v2',eligible_videos:rows.length,excluded_videos:Math.max(0,(Array.isArray(videos)?videos.length:0)-rows.length),distinct_channels:channels.size,median_views_per_day:baseline===null?null:round(baseline),ranked_videos:ranked,channel_samples:channelRows,recurring_title_terms:terms,confidence:rows.length>=5&&channels.size>=3?'moderate':'limited',limitations:'Lifetime views divided by age is an average, not measured recent velocity or growth. This small view-sorted search sample cannot establish market saturation, channel-wide performance, or a trending topic. Recurring terms are lexical research leads only. Videos younger than 24 hours are excluded from rate comparisons.'};
}

async function reserveResearchRun(env,now=new Date()){
 const date=researchQuotaDate(now);
 await env.DB.prepare("INSERT OR IGNORE INTO youtube_research_budget (quota_date) VALUES (?)").bind(date).run();
 const claim=await env.DB.prepare("UPDATE youtube_research_budget SET research_runs=research_runs+1,updated_at=unixepoch() WHERE quota_date=? AND research_runs<?").bind(date,RESEARCH_DAILY_CAP).run();
 if(Number(claim.meta?.changes||0)!==1){const e=new Error("Daily research limit reached.");e.code="RESEARCH_BUDGET_STOP";throw e;}
 return date;
}
async function runPublicResearch(env,input,fetcher=fetch,now=new Date()){
 // Explicit opt-in and dedicated read-only API key; never reuse upload credentials.
 if(env.YOUTUBE_RESEARCH_ENABLED!=="true"||!env.YOUTUBE_RESEARCH_API_KEY){const e=new Error("Public research is disabled or not configured.");e.code="RESEARCH_DISABLED";throw e;}
 const query=researchInput(input);
 if(!query)throw new Error("Invalid research query.");
 const quotaDate=await reserveResearchRun(env,now);
 const request=async(method,params)=>{
  const url=new URL("https://www.googleapis.com/youtube/v3/"+method);
  for(const [k,v] of Object.entries(params))url.searchParams.set(k,v);
  url.searchParams.set("key",env.YOUTUBE_RESEARCH_API_KEY);
  // Never expose upstream URL, response bodies or credential details in errors.
  let response;
  try{response=await fetcher(url,{method:"GET",redirect:"error",signal:AbortSignal.timeout(15000)});}catch{throw new Error("YouTube public research request failed.");}
  if(!response.ok)throw new Error("YouTube public research unavailable (HTTP "+response.status+").");
  const data=await response.json();
  if(!Array.isArray(data.items))throw new Error("Invalid YouTube public research response.");
  return data.items;
 };
 const since=new Date(now.getTime()-query.days*86400000).toISOString();
 const search=await request("search",{part:"snippet",type:"video",q:query.query,publishedAfter:since,order:"viewCount",videoDuration:"short",maxResults:"15",safeSearch:"moderate"});
 const ids=[...new Set(search.map(v=>String(v?.id?.videoId||"")).filter(id=>/^[A-Za-z0-9_-]{11}$/.test(id)))].slice(0,15);
 const details=ids.length?await request("videos",{part:"snippet,statistics,contentDetails",id:ids.join(",")}):[];
 const videos=publicResearchRows(details.filter(v=>ids.includes(v.id)),now.getTime()).filter(v=>Date.parse(v.published_at)>=Date.parse(since));
 return {source:"youtube_data_api_public_search",query:query.query,days:query.days,checked_at:now.toISOString(),quota_date:quotaDate,daily_research_cap:RESEARCH_DAILY_CAP,videos,signals:summarizePublicResearch(videos,now.getTime()),limitations:"Search sample ordered by YouTube viewCount, not a comprehensive trend ranking. Duration <=180 seconds does not establish Shorts classification. Public lifetime counts do not reveal private retention, watch time or actual virality."};
}

function topicKey(value){
 return String(value||"").normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(" ")||"";
}
function topicSimilarity(a,b){
 const tokens=v=>new Set(topicKey(v).split(" ").filter(w=>w.length>2&&!["the","and","with","from","this","that","part","episode"].includes(w)&&!/^\d+$/.test(w)));
 const x=tokens(a),y=tokens(b);
 const union=new Set([...x,...y]);
 return union.size?[...x].filter(w=>y.has(w)).length/union.size:0;
}
function inspectTopic(topic,existing){
 const key=topicKey(topic),matches=[];
 for(const row of existing||[]){
  const prior=String(row.topic||row.title||"");
  const exact=key===topicKey(prior);
  const similarity=topicSimilarity(topic,prior);
  if(exact||similarity>=.65)matches.push({topic:prior,exact,similarity:Number(similarity.toFixed(2))});
 }
 return {exact_duplicate:matches.some(m=>m.exact),related_topics:matches.sort((a,b)=>Number(b.exact)-Number(a.exact)||b.similarity-a.similarity).slice(0,5),note:"Lexical overlap only; not a copyright or factual originality determination."};
}
function draftHooks(topic,style){
 const subject=String(topic||"").trim().slice(0,160);
 return style==="anime"?[
 "Open on a consequential decision in this story: "+subject+". Show the immediate stakes before explaining the background.",
 "Begin with a visible reversal in "+subject+". Reveal its cause through the next three story beats.",
 "Start at the newest approved cliffhanger for "+subject+". Advance the conflict rather than recapping."
 ]:[
 "Open with a verified surprising detail about "+subject+". Explain why it matters before the background.",
 "Ask a specific unanswered question about "+subject+". Answer it with three sourced facts.",
 "Contrast two documented outcomes related to "+subject+". Reveal the reason through evidence."
 ];
}
// Editorial suggestions are reviewable heuristics, not estimated audience performance.
function editorialConcepts(topic,style,existing){
 const subject=String(topic||"").trim().slice(0,160);
 const serial=subject.match(/\b(?:part|episode|ep)\s*[-:#]?\s*(\d+)\b/i);
 const base=topicKey(subject.replace(/\b(?:part|episode|ep)\s*[-:#]?\s*\d+\b/gi,""));
 const history=new Map();
 for(const row of (Array.isArray(existing)?existing:[]).slice(0,200)){
  const prior=String(row?.topic||row?.title||"").trim().slice(0,200),key=topicKey(prior);
  if(key&&!history.has(key))history.set(key,prior);
 }
 let exact=0,related=0,continuations=0,max=0;
 for(const [key,prior] of history){
  if(key===topicKey(subject)){exact++;continue;}
  const episode=prior.match(/\b(?:part|episode|ep)\s*[-:#]?\s*(\d+)\b/i);
  if(serial&&episode&&base&&base===topicKey(prior.replace(/\b(?:part|episode|ep)\s*[-:#]?\s*\d+\b/gi,""))&&Number(serial[1])!==Number(episode[1])){continuations++;continue;}
  const overlap=topicSimilarity(subject,prior);max=Math.max(max,overlap);if(overlap>=.65)related++;
 }
 const novelty=exact?0:Math.max(0,Math.round(100-max*50-Math.min(30,related*8)));
 const hooks=draftHooks(subject,style);
 const choices=style==="anime"?[
  {kind:"decision",hook:hooks[0],structure:"Show a costly choice, its consequence, and an earned payoff.",fit:serial?75:90},
  {kind:"reversal",hook:hooks[1],structure:"Show a reversal, reveal its cause, and establish a new consequence.",fit:serial?85:85},
  {kind:"continuation",hook:hooks[2],structure:"Continue only an approved cliffhanger; introduce a new consequence without repeating the last episode.",fit:serial?95:50}
 ]:[
  {kind:"verified-detail",hook:hooks[0],structure:"Verify the surprising detail, explain the context, then show why it matters.",fit:90},
  {kind:"question",hook:hooks[1],structure:"Ask a clear question, provide sourced evidence, and answer it.",fit:85},
  {kind:"contrast",hook:hooks[2],structure:"Compare documented outcomes with equivalent context and explain the difference.",fit:80}
 ];
 const concepts=choices.map(v=>({kind:v.kind,hook:v.hook,structure:v.structure,editorial_fit:v.fit,novelty_score:novelty,score:Math.round(v.fit*.6+novelty*.4),requires:style==="anime"?(v.kind==="continuation"?"approved previous episode and continuity review":"original script and character continuity"):"verified factual sources"})).sort((a,b)=>b.score-a.score);
 return {profile:"editorial-concepts-v2",saturation:{source:"recent_own_backlog_and_projects",unique_topics:history.size,exact_duplicates:exact,related_topics:related,distinct_serial_episodes:continuations,level:exact?"duplicate":related>=3?"high_overlap":related?"some_overlap":"low_observed_overlap",novelty_score:novelty},concepts,recommended_hook:concepts[0].hook,note:"Lexical overlap in up to 200 recent own records, not market saturation. Ranking is editorial fit and observed overlap, not predicted virality. Series continuation requires approved story context. Factual claims require verification."};
}

function calendarInput(body,now=new Date()){
 const date=String(body?.date||""),slot=Number(body?.slot);
 if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||![12,20].includes(slot))return null;
 const stamp=Date.parse(date+"T"+String(slot).padStart(2,"0")+":00:00+07:00");
 if(!Number.isFinite(stamp)||new Date(stamp+7*3600000).toISOString().slice(0,10)!==date||stamp<=now.getTime()||stamp>now.getTime()+90*86400000)return null;
 return {date,slot,timezone:"Asia/Jakarta"};
}

function titleAndSeriesPlan(topic,history){
 const subject=String(topic||"").replace(/\s+/g," ").trim().slice(0,200);
 const parse=value=>{
  const match=String(value||"").match(/\b(?:part|episode|ep)\s*[-:#]?\s*(\d{1,6})\b/i);
  if(!match)return null;
  const base=topicKey(String(value).replace(match[0],""));
  return base?{base,number:Number(match[1])}:null;
 };
 const serial=parse(subject);
 const episodes=new Set();
 for(const row of (Array.isArray(history)?history:[]).slice(0,200)){
  const prior=parse(row?.topic||row?.title);
  if(serial&&prior?.base===serial.base)episodes.add(prior.number);
 }
 const sorted=[...episodes].sort((a,b)=>a-b),latest=sorted.at(-1)??null;
 const warnings=[];
 if(subject.length>100)warnings.push("TITLE_EXCEEDS_100_CHARACTERS");
 if(/!{2,}|\?{2,}/.test(subject))warnings.push("EXCESSIVE_PUNCTUATION");
 if(/\b(?:guaranteed viral|100% guaranteed|must watch|you won't believe)\b/i.test(subject))warnings.push("UNSUPPORTED_PROMISE_OR_GENERIC_CLICKBAIT");
 if(serial&&latest!==null&&serial.number>latest+1)warnings.push("SERIES_NUMBER_GAP");
 if(serial&&episodes.has(serial.number))warnings.push("EPISODE_NUMBER_ALREADY_OBSERVED");
 const clean=subject.replace(/[!?]{2,}/g,m=>m[0]);
 const candidates=[...new Set([subject,clean])].filter(t=>t.length>0&&t.length<=100);
 return {profile:"editorial-title-series-v1",title:{original:subject,candidates,warnings,needs_revision:subject.length>100||warnings.includes("UNSUPPORTED_PROMISE_OR_GENERIC_CLICKBAIT"),brief:"Use a specific story event or verified fact, place the main subject early, preserve the supplied episode number, and avoid unsupported promises. Do not invent plot events."},series:serial?{requested_episode:serial.number,observed_episodes:sorted,latest_observed_episode:latest,predecessor_observed:episodes.has(serial.number-1),status:episodes.has(serial.number)?"already_observed":latest===null?"unverified":serial.number===latest+1?"candidate_continuation":serial.number>latest+1?"gap_review":"out_of_order_review",requires_approved_predecessor:true}:null,note:"Observed topic numbers do not prove publication, story lineage or approval. Title suggestions are formatting checks, not predicted click-through rates."};
}
function previewEditorialCalendar(items,now=new Date(),days=7){
 if(!Number.isFinite(now.getTime())||![3,7,14].includes(days))throw Error("Invalid editorial calendar window");
 const rows=(Array.isArray(items)?items:[]).slice(0,100),taken=new Map();
 for(const row of rows){
  if(row?.status!=="planned")continue;
  const slot=calendarInput({date:row.planned_date,slot:row.planned_slot},now);
  if(slot)taken.set(slot.date+":"+slot.slot,row);
 }
 const today=new Date(now.getTime()+7*3600000).toISOString().slice(0,10);
 const slots=[];
 for(let d=0;d<days;d++){
  const date=new Date(Date.parse(today+"T00:00:00Z")+d*86400000).toISOString().slice(0,10);
  for(const hour of [12,20]){
   const slot=calendarInput({date,slot:hour},now);
   if(slot)slots.push({...slot,existing:taken.get(date+":"+hour)||null});
  }
 }
 const drafts=rows.filter(r=>r?.status==="draft"&&r.id&&r.topic).sort((a,b)=>Number(a.updated_at||0)-Number(b.updated_at||0)||String(a.id).localeCompare(String(b.id)));
 const seen=new Set(rows.filter(r=>r?.status==="planned").map(r=>topicKey(r.topic)).filter(Boolean)),eligible=[];
 for(const draft of drafts){
  const key=topicKey(draft.topic);if(!key||seen.has(key))continue;seen.add(key);
  // Series episodes need lineage review before assigning a slot.
  if(/\b(?:part|episode|ep)\s*[-:#]?\s*\d+\b/i.test(draft.topic))continue;
  eligible.push(draft);
 }
 let index=0;
 const proposals=slots.map(slot=>{
  const row=slot.existing||eligible[index++];
  return {date:slot.date,slot:slot.slot,status:slot.existing?"planned":row?"proposed":"empty",item:row?{id:row.id,topic:row.topic,style:row.style}:null};
 });
 return {profile:"editorial-calendar-preview-v1",timezone:"Asia/Jakarta",days,slots:proposals,series_review_required:drafts.filter(r=>/\b(?:part|episode|ep)\s*[-:#]?\s*\d+\b/i.test(r.topic)).map(r=>({id:r.id,topic:r.topic})),review_only:true,note:"Proposals use unoccupied editorial slots only. They do not reserve publishing jobs, generate content or modify existing schedules."};
}

async function dailyProductionReport(env,now=Date.now()){
 const date=new Date(now+7*3600000).toISOString().slice(0,10);
 const start=Math.floor(Date.parse(date+"T00:00:00+07:00")/1000),end=start+86400;
 const query=async(sql)=>(await env.DB.prepare(sql).bind(start,end).all()).results||[];
 const [stages,jobs]=await Promise.all([
  query("SELECT stage,status,COUNT(*) AS count FROM generations WHERE created_at>=? AND created_at<? GROUP BY stage,status"),
  query("SELECT platform,privacy,status,COUNT(*) AS count FROM publish_jobs WHERE COALESCE(scheduled_at,created_at)>=? AND COALESCE(scheduled_at,created_at)<? GROUP BY platform,privacy,status")
 ]);
 const target=2;
 const publicConfirmed=jobs.filter(j=>j.platform==="youtube"&&j.privacy==="public"&&j.status==="published").reduce((n,j)=>n+Number(j.count),0);
 return {profile:"daily-production-report-v1",date,timezone:"Asia/Jakarta",target_public_youtube:target,confirmed_public_jobs_for_day:publicConfirmed,remaining_target:Math.max(0,target-publicConfirmed),stages,jobs,source:"D1 current status of generations created and jobs scheduled (or created if unscheduled) during the WIB day",note:"Not a live YouTube check, historical event ledger, or proof of actual upload timestamp. No new provider requests."};
}

async function commandCenterSnapshot(env,now=Date.now()){
 const date=new Date(now).toISOString().slice(0,10),seconds=Math.floor(now/1000);
 const section=async fn=>{try{return {available:true,...await fn()};}catch{return {available:false};}};
 const all=async(sql,...args)=>(await env.DB.prepare(sql).bind(...args).all()).results||[];
 const first=async(sql,...args)=>await env.DB.prepare(sql).bind(...args).first();
 const [production,publishing,providers,budget,editorial,daily_report]=await Promise.all([
  section(async()=>({stages:await all("SELECT stage,status,COUNT(*) AS count FROM generations WHERE created_at>=? GROUP BY stage,status",seconds-86400),schedules:await all("SELECT status,COUNT(*) AS count FROM production_schedules GROUP BY status"),recent_failures:await all("SELECT stage,COUNT(*) AS count FROM generations WHERE status='failed' AND updated_at>=? GROUP BY stage",seconds-86400)})),
  section(async()=>({statuses:await all("SELECT status,COUNT(*) AS count FROM publish_jobs GROUP BY status"),uncertain:Number((await first("SELECT COUNT(*) AS count FROM publish_jobs WHERE status='uploading' AND (provider_post_id IS NULL OR provider_post_id='')"))?.count||0),stalled:Number((await first("SELECT COUNT(*) AS count FROM publish_jobs WHERE status='queued' AND updated_at<=? AND (scheduled_at IS NULL OR scheduled_at<=?)",seconds-1800,seconds))?.count||0),next_scheduled_at:(await first("SELECT MIN(scheduled_at) AS next_at FROM publish_jobs WHERE status='queued' AND scheduled_at>?",seconds))?.next_at??null})),
  section(async()=>({items:await providerSnapshot(env,now)})),
  section(async()=>{
   const [ai,text]=await Promise.all([first("SELECT analytics_neurons,faceless_requests,tts_characters,updated_at FROM ai_usage_daily_counters WHERE utc_date=?",date),first("SELECT requests,reserved_completion_tokens,updated_at FROM ai_text_daily_budget WHERE utc_date=?",date)]);
   return {utc_date:date,workers_ai:ai?{requests:Number(ai.faceless_requests),request_cap:FACELESSLAB_DAILY_AI_REQUEST_LIMIT,tts_characters:Number(ai.tts_characters),tts_cap:FACELESSLAB_DAILY_TTS_CHARACTER_LIMIT,guard_neurons:Math.ceil(Number(ai.analytics_neurons)+Number(ai.tts_characters)*FACELESSLAB_TTS_NEURONS_PER_CHARACTER),neuron_cap:FACELESSLAB_ACCOUNT_NEURON_SOFT_STOP,recorded_at:ai.updated_at}:null,text_ai:text?{requests:Number(text.requests),request_cap:TEXT_DAILY_REQUEST_CAP,completion_tokens:Number(text.reserved_completion_tokens),token_cap:TEXT_DAILY_COMPLETION_CAP,recorded_at:text.updated_at}:null};
  }),
  section(async()=>({statuses:await all("SELECT status,COUNT(*) AS count FROM content_backlog WHERE status<>'archived' GROUP BY status")})),
  section(async()=>dailyProductionReport(env,now))
 ]);
 return {checked_at:new Date(now).toISOString(),source:"D1 operational records; no live inference or billing probe",controls:{publishing_paused:env.PUBLISHING_PAUSED==="true",status_recovery_enabled:env.PUBLISH_STATUS_RECOVERY_ENABLED==="true",public_research_configured:env.YOUTUBE_RESEARCH_ENABLED==="true"&&Boolean(env.YOUTUBE_RESEARCH_API_KEY)},production,publishing,providers,budget,editorial,daily_report};
}

// Only actual provider contentDetails duration is accepted; never derive duration from retention.
function youtubeDurationSeconds(value){
 if(typeof value!=="string")return null;
 const m=value.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/);
 if(!m||!m.slice(1).some(Boolean))return null;
 const n=Number(m[1]||0)*3600+Number(m[2]||0)*60+Number(m[3]||0);
 return Number.isFinite(n)&&n>0&&n<=86400?n:null;
}
function durationLearning(videos){
 const bins=[{label:"15–29s",min:15,max:30},{label:"30–44s",min:30,max:45},{label:"45–60s",min:45,max:60.001}];
 const counts=new Map();
 for(const v of Array.isArray(videos)?videos:[]){const id=String(v?.video_id||"").trim();if(id)counts.set(id,(counts.get(id)||0)+1);}
 const eligible=(Array.isArray(videos)?videos:[]).filter(v=>counts.get(String(v?.video_id||"").trim())===1&&typeof v.duration_seconds==="number"&&Number.isFinite(v.duration_seconds)&&v.duration_seconds>=15&&v.duration_seconds<=60&&typeof v.engaged_views==="number"&&Number.isFinite(v.engaged_views)&&v.engaged_views>=100&&typeof v.average_view_percentage==="number"&&Number.isFinite(v.average_view_percentage)&&v.average_view_percentage>=0&&typeof v.average_view_duration==="number"&&Number.isFinite(v.average_view_duration)&&v.average_view_duration>0);
 const median=values=>{const a=[...values].sort((x,y)=>x-y),i=Math.floor(a.length/2);return a.length%2?a[i]:(a[i-1]+a[i])/2;};
 const groups=bins.map(b=>{
  const rows=eligible.filter(v=>v.duration_seconds>=b.min&&v.duration_seconds<b.max);
  return {label:b.label,video_count:rows.length,engaged_views:rows.reduce((n,v)=>n+v.engaged_views,0),median_view_percentage:rows.length>=3?Number(median(rows.map(v=>v.average_view_percentage)).toFixed(2)):null,median_watch_seconds:rows.length>=3?Number(median(rows.map(v=>v.average_view_duration)).toFixed(2)):null};
 });
 const comparable=groups.filter(g=>g.video_count>=3);
 // Compare both metrics, with a practical review band rather than a claimed
 // statistically significant winner. Each distinct video has equal weight.
 const comparison=[];
 for(let i=0;i<comparable.length;i++)for(let j=i+1;j<comparable.length;j++){
  const a=comparable[i],b=comparable[j];
  const pp=Number((b.median_view_percentage-a.median_view_percentage).toFixed(2));
  const watch=Number((b.median_watch_seconds-a.median_watch_seconds).toFixed(2));
  const sign=(v,threshold)=>v>=threshold?1:v<=-threshold?-1:0;
  const p=sign(pp,5),w=sign(watch,2);
  const pattern=p*w<0?"tradeoff":p===0&&w===0?"within_review_band":p===w?"same_direction":"one_metric_outside_band";
  comparison.push({shorter_band:a.label,longer_band:b.label,longer_minus_shorter_retention_pp:pp,longer_minus_shorter_watch_seconds:watch,pattern});
 }
 const variability=bins.map((b,i)=>{
  const rows=eligible.filter(v=>v.duration_seconds>=b.min&&v.duration_seconds<b.max);
  const g=groups[i];
  const mad=(key,center)=>rows.length>=3?Number(median(rows.map(v=>Math.abs(v[key]-center))).toFixed(2)):null;
  return {label:b.label,video_count:rows.length,retention_mad_pp:mad("average_view_percentage",g.median_view_percentage),watch_mad_seconds:mad("average_view_duration",g.median_watch_seconds)};
 });
 const duration_intelligence={profile:"duration-tradeoff-v3",available:comparable.length>=2,comparisons:comparison,variability,review_thresholds:{retention_pp:5,watch_seconds:2},review_only:true,automatic_winner:false,limitations:"Equal-video medians and median absolute deviations describe the reported cohort, not statistical significance. Thresholds are editorial heuristics. No causal duration effect or automatic duration setting."};
 return {profile:"duration-learning-v2",duration_intelligence,available:comparable.length>=2,eligible_videos:eligible.length,groups,review_only:true,proposal:comparable.length>=2?{hypothesis:"Test two duration bands on original episodes while keeping hook format, topic and slot comparable.",minimum_videos_per_variant:3,minimum_engaged_views_per_video:100,primary_metric:"average_view_percentage",guardrail_metric:"average_view_duration",decision:"Manual review; do not select a winner from these observational groups."}:null,limitations:"Actual YouTube duration only; 15–60 second video cohort is not verified Shorts-only. Retention and watch seconds have different interpretations. Topic, format, audience mix, age and top-video selection may confound comparisons."};
}

// Analyze aggregate curve changes, not viewer exits or individual watch paths.
// Use exact observed samples rather than interpolating timestamps.
function retentionBeatIntelligence(curve,duration){
 const point=seconds=>curve[Math.max(0,Math.min(99,Math.ceil(seconds/duration*100-1e-9)-1))];
 const anchor=curve[0];
 const milestone=(label,row)=>({label,elapsed_seconds:row.elapsed_seconds,watch_ratio:row.watch_ratio,change_from_first_pp:Number(((row.watch_ratio-anchor.watch_ratio)*100).toFixed(2))});
 const milestones=[milestone("opening_3s",point(3)),milestone("opening_10s",point(10)),milestone("quarter",curve[24]),milestone("midpoint",curve[49]),milestone("three_quarters",curve[74]),milestone("last_reported",curve[99])];
 // Find sustained declines over three consecutive five-percent steps.
 // A single spike or immediate recovery is not counted as a sustained decline.
 const candidates=[];
 for(let i=4;i+15<100;i+=5){
  const p=[curve[i],curve[i+5],curve[i+10],curve[i+15]];
  const changes=p.slice(1).map((v,j)=>(v.watch_ratio-p[j].watch_ratio)*100);
  const total=changes.reduce((a,b)=>a+b,0);
  if(changes.every(v=>v<=-2+1e-8)&&total<=-15+1e-8)candidates.push({from_index:i,to_index:i+15,from_seconds:p[0].elapsed_seconds,to_seconds:p[3].elapsed_seconds,watch_ratio_change_pp:Number(total.toFixed(2))});
 }
 candidates.sort((a,b)=>a.watch_ratio_change_pp-b.watch_ratio_change_pp||a.from_index-b.from_index);
 const selected=[];
 for(const c of candidates){
  if(selected.some(v=>c.from_index<v.to_index&&c.to_index>v.from_index))continue;
  selected.push(c);
  if(selected.length===3)break;
 }
 const opening=milestones[0].change_from_first_pp;
 return {profile:"retention-beat-intelligence-v3",milestones,sustained_decreases:selected.map(({from_index,to_index,...v})=>v),review_focus:opening<=-10?"opening":selected.length?"sustained_decline":"no_threshold_crossed",review_only:true,automatic_changes:false,limitations:"Observed aggregate watch ratios only. Milestones use the first reported segment at or after the target time; thresholds are editorial review heuristics, not validated causal effects or individual exits."};
}

// Opening diagnostics use the same complete provider curve. Do not infer hook
// style from titles, confuse aggregate ratios with swipes, or select a winner.
function inspectHookPerformance(curve,duration){
 const index=seconds=>Math.max(0,Math.min(99,Math.ceil(seconds/duration*100-1e-9)-1));
 const first=curve[0],three=curve[index(3)],ten=curve[index(10)];
 const pp=(a,b)=>Number(((b.watch_ratio-a.watch_ratio)*100).toFixed(2));
 const early=pp(first,three),continuation=pp(three,ten);
 const openingReview=early<=-10,continuationReview=continuation<=-10;
 const focus=openingReview&&continuationReview?"opening_and_followthrough":openingReview?"opening":continuationReview?"followthrough":"no_threshold_crossed";
 const prompts={opening:"Review whether the first visible action and spoken line establish stakes clearly.",followthrough:"Review whether the opening promise is followed by a concrete payoff or progression.",opening_and_followthrough:"Review both the initial stakes and the transition into the next story beat.",no_threshold_crossed:"No opening threshold crossed; do not infer that this hook is optimal."};
 return {profile:"hook-performance-v3",review_only:true,automatic_winner:false,hook_style_verified:false,opening_change_pp:early,followthrough_change_pp:continuation,first_reported_seconds:first.elapsed_seconds,opening_sample_seconds:three.elapsed_seconds,followthrough_sample_seconds:ten.elapsed_seconds,review_focus:focus,review_prompt:prompts[focus],recovery_after_opening:openingReview&&continuation>=5,experiment_preview:focus==="no_threshold_crossed"?null:previewControlledExperiment("hook"),limitations:"Aggregate reported watch ratios, not swipe-away rate, individual exits or causal hook effects. Samples are at or after target times, not exact timestamps. No hook style attribution or automatic winner."};
}

// YouTube reports 100 normalized time segments. Never interpolate missing evidence.
function inspectAudienceRetention(rows,video){
 const blocked=reason=>({profile:"audience-retention-v2",available:false,reason,review_only:true});
 const duration=video?.duration_seconds;
 if(typeof duration!=="number"||!Number.isFinite(duration)||duration<15||duration>60||typeof video.engaged_views!=="number"||!Number.isFinite(video.engaged_views)||video.engaged_views<100)return blocked("Need actual duration of 15–60 seconds and at least 100 reported engaged views.");
 if(!Array.isArray(rows)||rows.length!==100)return blocked("Complete 100-segment retention report unavailable.");
 const points=new Map();
 for(const r of rows){
  const x=r?.elapsedVideoTimeRatio,y=r?.audienceWatchRatio;
  const segment=Math.round(x*100);
  if(typeof x!=="number"||!Number.isFinite(x)||segment<1||segment>100||Math.abs(x-segment/100)>0.00001||points.has(segment)||typeof y!=="number"||!Number.isFinite(y)||y<0)return blocked("Invalid or duplicate retention segments.");
  points.set(segment,y);
 }
 const curve=Array.from({length:100},(_,i)=>({elapsed_ratio:(i+1)/100,elapsed_seconds:Number(((i+1)*duration/100).toFixed(3)),watch_ratio:points.get(i+1)}));
 const hookIndex=Math.ceil(3/duration*100)-1;
 const first=curve[0],hook=curve[hookIndex];
 const drops=[];
 // Non-overlapping five-percent intervals: decreases in aggregate watch ratio, not individual exits.
 for(let i=4;i<99;i+=5){
  const a=curve[i],b=curve[i+5],delta=Number(((b.watch_ratio-a.watch_ratio)*100).toFixed(2));
  if(delta<=-10)drops.push({from_seconds:a.elapsed_seconds,to_seconds:b.elapsed_seconds,watch_ratio_change_pp:delta});
 }
 drops.sort((a,b)=>a.watch_ratio_change_pp-b.watch_ratio_change_pp);
 return {profile:"audience-retention-v2",available:true,video_id:video.video_id,duration_seconds:duration,engaged_views:video.engaged_views,review_only:true,curve,opening:{first_reported_seconds:first.elapsed_seconds,first_watch_ratio:first.watch_ratio,near_three_seconds:hook.elapsed_seconds,watch_ratio:hook.watch_ratio,change_pp:Number(((hook.watch_ratio-first.watch_ratio)*100).toFixed(2)),hypothesis:"Review the opening for clarity and pacing; no automatic hook winner."},largest_decreases:drops.slice(0,5),beat_intelligence:retentionBeatIntelligence(curve,duration),hook_performance:inspectHookPerformance(curve,duration),limitations:"Audience watch ratio may exceed 1 due to repeat plays. Decreases are aggregate segment differences, not individual viewer exits or swipe-away rates. The first reported segment is not time zero; the nearest segment at or after three seconds is not an exact three-second retention measure. Engaged views are a screening criterion, not the retention ratio denominator."};
}

// Compare observed provider publication times, not planned job times.
function publishingTimeLearning(videos,startDate,endDate){
 const blocked=reason=>({profile:"publishing-time-learning-v2",available:false,reason,review_only:true});
 const parseDate=d=>{const t=Date.parse(String(d)+"T00:00:00Z");return Number.isFinite(t)&&new Date(t).toISOString().slice(0,10)===d?t:NaN;};
 const start=parseDate(startDate),end=parseDate(endDate);
 if(!Number.isFinite(start)||end-start!==27*86400000)return blocked("A complete 28-day reporting window is required.");
 const count=new Map();
 for(const v of Array.isArray(videos)?videos:[]){const id=typeof v?.video_id==="string"?v.video_id.trim():"";if(id)count.set(id,(count.get(id)||0)+1);}
 const candidates=[];
 for(const v of Array.isArray(videos)?videos:[]){
  const id=typeof v?.video_id==="string"?v.video_id.trim():"",at=typeof v?.published_at==="string"&&/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(v.published_at)?Date.parse(v.published_at):NaN;
  if(count.get(id)!==1||!Number.isFinite(at)||at>=start||!Number.isFinite(v.duration_seconds)||v.duration_seconds<15||v.duration_seconds>60||!Number.isFinite(v.engaged_views)||v.engaged_views<100||!Number.isFinite(v.average_view_percentage)||v.average_view_percentage<0||!Number.isFinite(v.average_view_duration)||v.average_view_duration<=0)continue;
  const local=new Date(at+7*3600000),minutes=local.getUTCHours()*60+local.getUTCMinutes();
  const slot=Math.abs(minutes-720)<=30?"12":Math.abs(minutes-1200)<=30?"20":null;
  if(slot)candidates.push({id,slot,at,duration:v.duration_seconds,percentage:v.average_view_percentage,watch:v.average_view_duration});
 }
 const noon=candidates.filter(v=>v.slot==="12"),evening=candidates.filter(v=>v.slot==="20");
 const possible=[];
 for(const a of noon)for(const b of evening){const age=Math.abs(a.at-b.at)/86400000,duration=Math.abs(a.duration-b.duration);if(age<=7&&duration<=5)possible.push({a,b,age,duration});}
 possible.sort((x,y)=>x.age-y.age||x.duration-y.duration||x.a.id.localeCompare(y.a.id)||x.b.id.localeCompare(y.b.id));
 // Seed with nearest eligible pairs, then use augmenting paths to recover
 // feasible pairs stranded by the greedy seed. This maximizes pair count,
 // not globally minimizes total matching distance.
 const byNoon=new Map(),byEvening=new Map(),edges=new Map();
 for(const p of possible){
  if(!edges.has(p.a.id))edges.set(p.a.id,[]);
  edges.get(p.a.id).push(p);
  if(!byNoon.has(p.a.id)&&!byEvening.has(p.b.id)){byNoon.set(p.a.id,p);byEvening.set(p.b.id,p);}
 }
 function augment(id,visited){
  for(const p of edges.get(id)||[]){
   if(visited.has(p.b.id))continue;
   visited.add(p.b.id);
   const owner=byEvening.get(p.b.id);
   if(!owner||augment(owner.a.id,visited)){
    byNoon.set(id,p);byEvening.set(p.b.id,p);return true;
   }
  }
  return false;
 }
 for(const a of [...noon].sort((a,b)=>a.id.localeCompare(b.id)))if(!byNoon.has(a.id))augment(a.id,new Set());
 const pairs=[...byNoon.values()].sort((x,y)=>x.age-y.age||x.duration-y.duration||x.a.id.localeCompare(y.a.id)||x.b.id.localeCompare(y.b.id)).map(p=>({noon_video_id:p.a.id,evening_video_id:p.b.id,publication_age_gap_days:Number(p.age.toFixed(2)),duration_gap_seconds:Number(p.duration.toFixed(2)),evening_minus_noon_retention_pp:Number((p.b.percentage-p.a.percentage).toFixed(2)),evening_minus_noon_watch_seconds:Number((p.b.watch-p.a.watch).toFixed(2))}));
 const median=values=>{const a=[...values].sort((x,y)=>x-y),i=Math.floor(a.length/2);return a.length%2?a[i]:(a[i-1]+a[i])/2;};
 const distribution=(key,threshold)=>pairs.length<3?null:{evening_higher:pairs.filter(p=>p[key]>=threshold).length,noon_higher:pairs.filter(p=>p[key]<=-threshold).length,within_review_band:pairs.filter(p=>Math.abs(p[key])<threshold).length};
 const slot_intelligence={profile:"slot-matching-v3",available:pairs.length>=3,matching:"maximum-cardinality-nearest-seeded",eligible_pair_edges:possible.length,unmatched_noon:noon.length-pairs.length,unmatched_evening:evening.length-pairs.length,retention_distribution:distribution("evening_minus_noon_retention_pp",5),watch_distribution:distribution("evening_minus_noon_watch_seconds",2),review_thresholds:{retention_pp:5,watch_seconds:2},review_only:true,automatic_schedule_change:false,limitations:"Pair counts and practical review bands are descriptive, not statistical significance; maximum pair count does not guarantee minimum total matching distance."};
 return {profile:"publishing-time-learning-v2",slot_intelligence,available:pairs.length>=3,review_only:true,window:{start_date:startDate,end_date:endDate},slot_tolerance_minutes:30,noon_candidates:noon.length,evening_candidates:evening.length,matched_pairs:pairs.length,pairs,median_evening_minus_noon_retention_pp:pairs.length>=3?Number(median(pairs.map(p=>p.evening_minus_noon_retention_pp)).toFixed(2)):null,median_evening_minus_noon_watch_seconds:pairs.length>=3?Number(median(pairs.map(p=>p.evening_minus_noon_watch_seconds)).toFixed(2)):null,limitations:"Observed top-video cohort, not a randomized timing experiment. Both videos must predate the reporting window; maximum-cardinality matching limits publication age and duration differences but not topic, audience or distribution. Provider publishedAt may differ from original upload time. No schedule change or best-time claim."};
}
// Review-only counterbalanced test design; relative days, no slot reservation or publication.
function previewControlledExperiment(factor){
 const variants={hook:{A:"Direct stakes opening",B:"Question-led opening",hold:["duration band","series format","publishing slot balance"]},duration:{A:"30–39 seconds",B:"45–54 seconds",hold:["opening style","series format","publishing slot balance"]},slot:{A:"12:00 WIB",B:"20:00 WIB",hold:["opening style","duration band","series format"]}};
 if(!Object.hasOwn(variants,factor))return null;
 const spec=variants[factor],assignments=[];
 for(let day=1;day<=6;day++){
  if(factor==="slot"){const v=day%2?"A":"B";assignments.push({day,slot:v==="A"?"12":"20",variant:v});}
  else{assignments.push({day,slot:"12",variant:day%2?"A":"B"},{day,slot:"20",variant:day%2?"B":"A"});}
 }
 return {profile:"controlled-experiment-preview-v2",factor,variants:{A:spec.A,B:spec.B},hold_constant:spec.hold,assignments,minimum_videos_per_variant:3,minimum_engaged_views_per_video:100,measurement:"Compare predeclared equal first seven complete reporting days after each publication.",primary_metric:"average_view_percentage",guardrail_metric:"average_view_duration",review_only:true,randomized:false,reserved:false,automatic_winner:false,limitations:"Counterbalanced draft, not randomized or executed. Use distinct original episodes; no duplicate uploads. Match topic and age where possible. Reporting delays and small samples limit inference; no automatic publication or strategy change."};
}

// Evaluate a complete counterbalanced draft from explicitly supplied observations.
// This endpoint does not fetch, authenticate or persist the supplied metrics.
function evaluateControlledExperiment({factor,anchor_date,observations}={},now=Date.now()){
 const plan=previewControlledExperiment(factor);
 const blocked=reason=>({profile:"controlled-experiment-evaluation-v3",available:false,reason,source:"manual_observations_unverified",review_only:true,automatic_winner:false,automatic_changes:false});
 const dayMs=86400000;
 const date=v=>{if(typeof v!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(v))return NaN;const t=Date.parse(v+"T00:00:00Z");return Number.isFinite(t)&&new Date(t).toISOString().slice(0,10)===v?t:NaN;};
 const anchor=date(anchor_date);
 if(!plan||!Number.isFinite(anchor)||!Number.isFinite(now)||anchor>now)return blocked("Invalid factor or WIB anchor date.");
 if(!Array.isArray(observations)||observations.length!==plan.assignments.length)return blocked("Supply one distinct observation for every planned assignment.");
 const assignments=new Map(plan.assignments.map(a=>[a.day+":"+a.slot,a]));
 const seen=new Set(),videos=new Set(),groups={A:[],B:[]};
 for(const row of observations){
  const key=row?.day+":"+row?.slot,a=assignments.get(key);
  if(!a||seen.has(key)||row.variant!==a.variant)return blocked("Missing, duplicate or mismatched assignment.");
  const id=row.video_id;
  if(typeof id!=="string"||!/^[A-Za-z0-9_-]{11}$/.test(id)||videos.has(id))return blocked("Use unique valid video IDs.");
  const published=typeof row.published_at==="string"&&/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(row.published_at)?Date.parse(row.published_at):NaN;
  if(!Number.isFinite(published)||published>now)return blocked("Invalid publication timestamp.");
  const local=new Date(published+7*3600000),localDate=date(local.toISOString().slice(0,10)),minutes=local.getUTCHours()*60+local.getUTCMinutes();
  if(localDate!==anchor+(a.day-1)*dayMs||Math.abs(minutes-Number(a.slot)*60)>30)return blocked("Publication does not match the planned WIB day and slot.");
  const reportDay=date(row.publication_reporting_date),start=date(row.start_date),end=date(row.end_date);
  if(!Number.isFinite(reportDay)||Math.abs(reportDay-localDate)>dayMs||start!==reportDay+dayMs||end!==reportDay+7*dayMs||now<end+2*dayMs)return blocked("Use seven complete reporting days after publication, with a conservative reporting-delay buffer.");
  if(!Number.isSafeInteger(row.engaged_views)||row.engaged_views<100||typeof row.average_view_percentage!=="number"||!Number.isFinite(row.average_view_percentage)||row.average_view_percentage<0||typeof row.average_view_duration!=="number"||!Number.isFinite(row.average_view_duration)||row.average_view_duration<=0)return blocked("Every observation needs at least 100 engaged views and valid watch metrics.");
  seen.add(key);videos.add(id);groups[a.variant].push(row);
 }
 const median=values=>{const x=[...values].sort((a,b)=>a-b),i=Math.floor(x.length/2);return x.length%2?x[i]:(x[i-1]+x[i])/2;};
 const round=n=>Number(n.toFixed(2));
 const summary=Object.fromEntries(Object.entries(groups).map(([k,rows])=>[k,{videos:rows.length,median_view_percentage:round(median(rows.map(r=>r.average_view_percentage))),median_watch_seconds:round(median(rows.map(r=>r.average_view_duration)))}]));
 const pp=round(summary.B.median_view_percentage-summary.A.median_view_percentage),watch=round(summary.B.median_watch_seconds-summary.A.median_watch_seconds);
 const sign=(v,t)=>v>=t?1:v<=-t?-1:0,p=sign(pp,5),w=sign(watch,2);
 return {profile:"controlled-experiment-evaluation-v3",available:true,source:"manual_observations_unverified",factor,anchor_date,groups:summary,b_minus_a_retention_pp:pp,b_minus_a_watch_seconds:watch,pattern:p*w<0?"tradeoff":p===0&&w===0?"within_review_band":p===w?"same_direction":"one_metric_outside_band",review_only:true,automatic_winner:false,automatic_changes:false,limitations:"Manual observations are not provider-verified. Counterbalanced draft, not randomized; reporting dates, variant adherence, topic comparability and complete provider metrics need independent confirmation. Review bands are heuristics, not statistical significance."};
}

function performanceFeedback(videos){
 const observed=n=>typeof n==="number"&&Number.isFinite(n)&&n>=0?n:null;
 const counts=new Map();
 for(const v of Array.isArray(videos)?videos:[]){const id=typeof v?.video_id==="string"?v.video_id.trim():"";if(id)counts.set(id,(counts.get(id)||0)+1);}
 const cohort=(Array.isArray(videos)?videos:[]).filter(v=>typeof v?.video_id==="string"&&counts.get(v.video_id.trim())===1&&observed(v.engaged_views)!==null&&v.engaged_views>=100&&observed(v.average_view_percentage)!==null&&observed(v.average_view_duration)!==null&&v.average_view_duration>0);
 if(cohort.length<3)return {available:false,eligible_videos:cohort.length,reason:"Need at least three reported videos with 100 engaged views and watch metrics each.",experiments:[]};
 const median=values=>{const a=[...values].sort((x,y)=>x-y),i=Math.floor(a.length/2);return a.length%2?a[i]:(a[i-1]+a[i])/2;};
 const baseline=median(cohort.map(v=>v.average_view_percentage));
 const entries=cohort.map(v=>({video_id:v.video_id,title:v.title,engaged_views:v.engaged_views,average_view_percentage:v.average_view_percentage,average_view_duration:v.average_view_duration,duration_seconds:observed(v.duration_seconds),published_at:typeof v.published_at==='string'?v.published_at:null,watch_minutes:observed(v.watch_minutes),delta_percentage_points:Number((v.average_view_percentage-baseline).toFixed(1))})).sort((a,b)=>b.average_view_percentage-a.average_view_percentage);
 const strongest=entries[0],weakest=entries.at(-1);
 const experiments=[];
 if(strongest.average_view_percentage-weakest.average_view_percentage>=10){
  experiments.push({name:"Opening and pacing",hypothesis:"A more direct opening and fewer redundant beats may improve average percentage viewed.",reference_video_id:strongest.video_id,comparison_video_id:weakest.video_id,change:"Test one opening style on a new original episode; hold duration range, format and publishing slot as consistent as possible.",metric:"average_view_percentage",minimum_engaged_views:100,minimum_videos_per_variant:3,decision:"Review matched-age observations manually. No automatic winner or publishing change."});
 }
 return {available:true,eligible_videos:entries.length,median_average_view_percentage:Number(baseline.toFixed(2)),videos:entries,duration_learning:durationLearning(cohort),experiments,limitations:"Descriptive comparison of reported top videos, not causal attribution. Average view percentage is not first-seconds retention or swipe rate; loops can exceed 100%. No automatic model training or strategy mutation."};
}

// A weekly review of saved 28-day evidence, never a fabricated seven-day KPI.
function weeklyGrowthIntelligence(row,report,rows,now){
 const blocked=reason=>({profile:"weekly-growth-intelligence-v3",available:false,reason,review_only:true,automatic_changes:false});
 const date=value=>{if(typeof value!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(value))return NaN;const t=Date.parse(value+"T00:00:00Z");return Number.isFinite(t)&&new Date(t).toISOString().slice(0,10)===value?t:NaN;};
 const start=date(row.start_date),end=date(row.end_date),observed=Number(row.observed_at)*1000;
 if(!Number.isFinite(start)||end-start!==27*86400000||!Number.isFinite(observed)||observed<end+86400000||observed>now||now-observed>7*86400000)return blocked("A fresh complete 28-day observation is required.");
 if(!Array.isArray(report.videos))return blocked("Legacy summary has no video-level evidence.");
 const feedback=performanceFeedback(report.videos);
 if(!feedback.available)return blocked(feedback.reason);
 const median=values=>{const a=[...values].sort((x,y)=>x-y),i=Math.floor(a.length/2);return a.length%2?a[i]:(a[i-1]+a[i])/2;};
 const history=learningHistoryComparison(rows,now);
 const aligned=history.available&&history.latest.start_date===row.start_date&&history.latest.end_date===row.end_date&&history.latest.observed_at===Number(row.observed_at);
 const trend=aligned?{available:true,shared_videos:history.shared_videos,median_retention_change_pp:history.median_paired_delta_percentage_points,retention_direction:history.direction,watch_guardrail:history.watch_guardrail,earlier:history.earlier,latest:history.latest}: {available:false,reason:history.available?"Historical evidence does not align with this reviewed observation.":history.reason};
 const focus=[];
 if(trend.available&&trend.retention_direction==="lower")focus.push("review_opening_and_pacing");
 if(trend.available&&trend.watch_guardrail?.available&&trend.watch_guardrail.direction==="lower")focus.push("review_watch_time");
 if(feedback.duration_learning.available)focus.push("review_duration_tradeoffs");
 if(!trend.available)focus.push("collect_comparable_history");
 return {profile:"weekly-growth-intelligence-v3",available:true,review_only:true,automatic_changes:false,review_window_days:28,collection_age_hours:Number(((now-observed)/3600000).toFixed(2)),eligible_videos:feedback.eligible_videos,median_view_percentage:feedback.median_average_view_percentage,median_watch_seconds:Number(median(feedback.videos.map(v=>v.average_view_duration)).toFixed(2)),trend,review_focus:focus.length?focus:["maintain_and_collect"],limitations:"Weekly review cadence, not seven-day channel growth. Uses equal-video medians from saved top-video cohorts, not total channel views or causal estimates. No automatic changes."};
}

function learningWeeklyReport(rows,now=Date.now()){
 const cutoff=Math.floor(now/1000)-7*86400;
 const eligible=(Array.isArray(rows)?rows:[]).filter(r=>Number(r.observed_at)>=cutoff&&Number(r.observed_at)<=Math.floor(now/1000)&&Number(r.range_days)===28);
 const sorted=eligible.sort((a,b)=>Number(b.observed_at)-Number(a.observed_at));
 const first=sorted[0];let report=null;
 try{report=first?JSON.parse(first.report_json):null;}catch{}
 if(!first||report?.available!==true)return {available:false,reason:"No eligible saved 28-day watch report collected during the last seven days."};
 return {available:true,observed_at:Number(first.observed_at),start_date:first.start_date,end_date:first.end_date,eligible_videos:report.eligible_videos,median_average_view_percentage:report.median_average_view_percentage,experiments:report.experiments||[],growth_intelligence:weeklyGrowthIntelligence(first,report,rows,now),note:"Latest saved 28-day report collected this week; not a seven-day performance measurement or a causal comparison."};
}
// Compare only non-overlapping equal-length reporting periods with shared videos.
// This is descriptive evidence, not an A/B experiment or a causal effect estimate.
function learningHistoryComparison(rows,now=Date.now()){
 const unavailable=reason=>({profile:"learning-history-v2",available:false,reason,review_only:true});
 const date=value=>{
  if(typeof value!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(value))return NaN;
  const t=Date.parse(value+"T00:00:00Z");
  return Number.isFinite(t)&&new Date(t).toISOString().slice(0,10)===value?t:NaN;
 };
 const valid=[];
 for(const row of Array.isArray(rows)?rows:[]){
  const start=date(row?.start_date),end=date(row?.end_date),observed=Number(row?.observed_at)*1000;
  if(Number(row?.range_days)!==28||!Number.isFinite(start)||!Number.isFinite(end)||end-start!==27*86400000||!Number.isFinite(observed)||observed<=end||observed>now)continue;
  let report;try{report=JSON.parse(row.report_json);}catch{continue;}
  if(report?.available!==true||!Array.isArray(report.videos))continue;
  const ids=new Map(),duplicates=new Set();
  for(const v of report.videos){
   const id=typeof v?.video_id==="string"?v.video_id.trim():"";
   if(!id)continue;
   if(ids.has(id))duplicates.add(id);
   ids.set(id,v);
  }
  for(const id of duplicates)ids.delete(id);
  for(const [id,v] of ids)if(typeof v.engaged_views!=="number"||!Number.isFinite(v.engaged_views)||v.engaged_views<100||typeof v.average_view_percentage!=="number"||!Number.isFinite(v.average_view_percentage)||v.average_view_percentage<0)ids.delete(id);
  if(ids.size>=3)valid.push({start,end,observed,ids,start_date:row.start_date,end_date:row.end_date});
 }
 valid.sort((a,b)=>b.end-a.end||b.observed-a.observed);
 const latest=valid[0];
 if(!latest)return unavailable("No eligible saved 28-day report with three unique videos.");
 if(now-latest.observed>7*86400000)return unavailable("Latest eligible observation is older than seven days.");
 const earlier=valid.find(v=>v.end<latest.start);
 if(!earlier)return unavailable("Need a non-overlapping earlier 28-day report.");
 const shared=[...latest.ids.keys()].filter(id=>earlier.ids.has(id));
 if(shared.length<3)return unavailable("Need at least three shared videos with 100 engaged views in both reporting windows.");
 const median=values=>{const x=[...values].sort((a,b)=>a-b),i=Math.floor(x.length/2);return x.length%2?x[i]:(x[i-1]+x[i])/2;};
 const videos=shared.map(id=>({video_id:id,earlier_average_view_percentage:earlier.ids.get(id).average_view_percentage,latest_average_view_percentage:latest.ids.get(id).average_view_percentage,delta_percentage_points:Number((latest.ids.get(id).average_view_percentage-earlier.ids.get(id).average_view_percentage).toFixed(2))}));
 const delta=Number(median(videos.map(v=>v.delta_percentage_points)).toFixed(2));
 const watchRows=shared.map(id=>[earlier.ids.get(id).average_view_duration,latest.ids.get(id).average_view_duration]).filter(pair=>pair.every(v=>typeof v==="number"&&Number.isFinite(v)&&v>0));
 const watchDelta=watchRows.length===shared.length?Number(median(watchRows.map(([a,b])=>b-a)).toFixed(2)):null;
 const watch_guardrail={available:watchDelta!==null,matched_videos:watchRows.length,required_videos:shared.length,median_paired_watch_seconds:watchDelta,direction:watchDelta===null?null:watchDelta>=2?"higher":watchDelta<=-2?"lower":"within_review_band"};
 return {profile:"learning-history-v2",available:true,review_only:true,watch_guardrail,earlier:{start_date:earlier.start_date,end_date:earlier.end_date,observed_at:earlier.observed/1000},latest:{start_date:latest.start_date,end_date:latest.end_date,observed_at:latest.observed/1000},shared_videos:videos.length,median_paired_delta_percentage_points:delta,direction:delta>=5?"higher":delta<=-5?"lower":"within_review_band",videos,limitations:"Descriptive comparison of shared videos over non-overlapping 28-day windows. Audience mix, video age, reporting delay and top-video selection may differ. Not a causal experiment, first-seconds retention measure, or automatic strategy change."};
}

// A deterministic strategy recommendation from persisted, fresh channel evidence.
// No external calls, AI inference, automatic experiment assignment, or strategy mutation.
function adaptiveLearningStrategy(rows,experiments=[],now=Date.now()){
 const result={profile:"adaptive-learning-strategy-v2",review_only:true,automatic_changes:false,available:false,recommendations:[],next_action:"collect_evidence"};
 if(!Array.isArray(rows)||!Number.isFinite(now))return {...result,reason:"Invalid learning input."};
 const validDate=d=>{const t=Date.parse(String(d)+"T00:00:00Z");return Number.isFinite(t)&&new Date(t).toISOString().slice(0,10)===d?t:NaN;};
 const latest=rows.filter(r=>Number(r.range_days)===28&&Number.isFinite(Number(r.observed_at))&&Number(r.observed_at)*1000<=now&&Number(r.observed_at)*1000>=now-7*86400000&&Number.isFinite(validDate(r.start_date))&&validDate(r.end_date)-validDate(r.start_date)===27*86400000&&Number(r.observed_at)*1000>=validDate(r.end_date)+86400000).sort((a,b)=>Number(b.observed_at)-Number(a.observed_at))[0];
 if(!latest)return {...result,reason:"No fresh complete-window snapshot."};
 let report;try{report=JSON.parse(latest.report_json);}catch{return {...result,reason:"Saved report unavailable or invalid."};}
 if(report?.available!==true||!Array.isArray(report.videos))return {...result,reason:"Saved report lacks eligible video evidence."};
 // Recompute eligibility instead of trusting summary fields or duplicated counts.
 const feedback=performanceFeedback(report.videos);
 if(!feedback.available)return {...result,reason:feedback.reason};
 const rawHistory=learningHistoryComparison(rows,now),duration=durationLearning(report.videos),slot=publishingTimeLearning(report.videos,latest.start_date,latest.end_date);
 const history=rawHistory.available&&rawHistory.latest.start_date===latest.start_date&&rawHistory.latest.end_date===latest.end_date&&rawHistory.latest.observed_at===Number(latest.observed_at)?rawHistory:{available:false,reason:rawHistory.available?"Historical comparison does not align with selected snapshot.":rawHistory.reason};
 const pending=(Array.isArray(experiments)?experiments:[]).filter(e=>e?.status==="planned");
 const recommendations=[];
 if(history.available&&(history.direction==="lower"||history.watch_guardrail?.direction==="lower"))recommendations.push({factor:"hook",priority:"review",reason:"Matched historical retention or watch time declined; inspect openings and pacing before proposing a change.",evidence:{shared_videos:history.shared_videos,median_paired_delta_pp:history.median_paired_delta_percentage_points,watch_guardrail:history.watch_guardrail},plan:previewControlledExperiment("hook")});
 if(duration.available)recommendations.push({factor:"duration",priority:"experiment",reason:"Multiple duration groups meet minimum evidence requirements; test a duration hypothesis, not an observational winner.",evidence:{eligible_videos:duration.eligible_videos,groups:duration.groups,tradeoffs:duration.duration_intelligence?.comparisons||[]},plan:previewControlledExperiment("duration")});
 if(slot.available)recommendations.push({factor:"slot",priority:"experiment",reason:"Matched publication-slot observations support a controlled timing test, not a schedule change.",evidence:{matched_pairs:slot.matched_pairs,median_delta_pp:slot.median_evening_minus_noon_retention_pp,median_watch_delta_seconds:slot.median_evening_minus_noon_watch_seconds,distribution:slot.slot_intelligence},plan:previewControlledExperiment("slot")});
 if(!recommendations.some(r=>r.factor==="hook")&&feedback.experiments.length)recommendations.push({factor:"hook",priority:"experiment",reason:"Observed retention spread supports reviewing one opening-style hypothesis.",evidence:{eligible_videos:feedback.eligible_videos,median_view_percentage:feedback.median_average_view_percentage},plan:previewControlledExperiment("hook")});
 // Rank only the next REVIEW, not a predicted winner or a publishing action.
 const rank=r=>r.priority==="review"?0:r.factor==="hook"?1:r.factor==="duration"?2:3;
 const ordered=[...recommendations].sort((a,b)=>rank(a)-rank(b));
 const evidence_status={history:history.available?"aligned":"unavailable",duration:duration.available?"eligible":"insufficient",slot:slot.available?"eligible":"insufficient",hook_curve:"not_in_saved_snapshot"};
 const strategy_v3={profile:"adaptive-review-priority-v3",evidence_status,history_reason:history.available?null:history.reason,primary_review:pending.length?null:ordered[0]||null,deferred_factors:pending.length?[]:ordered.slice(1).map(r=>r.factor),one_experiment_at_a_time:true,review_only:true,automatic_changes:false,limitations:"Review priority is a deterministic workflow heuristic, not a ranking of predicted growth. Saved aggregate watch metrics do not establish hook-specific retention; individual curves are not stored here."};
 return {...result,available:true,strategy_v3,snapshot_id:latest.id??null,observed_at:Number(latest.observed_at),window:{start_date:latest.start_date,end_date:latest.end_date},pending_experiments:pending.length,recommendations:pending.length?[]:ordered,next_action:pending.length?"review_existing_experiments":ordered.length?"review_proposed_experiment":"maintain_current_strategy",limitations:"Recommendations are deterministic hypotheses from observational data, not validated causal effects. No script settings, production schedules or uploads are changed. Existing planned experiments take priority."};
}
// Weekly due status only: no automatic provider polling unless separately enabled.
function learningCycleStatus(rows,now=Date.now()){
 const latest=(Array.isArray(rows)?rows:[]).filter(r=>Number(r.range_days)===28&&Number.isFinite(Number(r.observed_at))&&Number(r.observed_at)>0&&Number(r.observed_at)*1000<=now).sort((a,b)=>Number(b.observed_at)-Number(a.observed_at))[0];
 const next=latest?Number(latest.observed_at)*1000+7*86400000:null;
 return {profile:"learning-cycle-v2",collection_mode:"manual",automatic_collection_enabled:false,due:next===null||now>=next,last_observed_at:latest?Number(latest.observed_at):null,next_review_at:next===null?null:new Date(next).toISOString(),interval_days:7,review_only:true};
}

async function saveLearningSnapshot(env,{userId,connectionId,days,startDate,endDate,report,now=Date.now()}){
 if(report?.available!==true)return null;
 const id=crypto.randomUUID(),observedAt=Math.floor(now/1000);
 // Save once per channel and reporting window; preserve the first observation.
 // Bounded history; manual collection only and no provider calls here.
 const claim=await env.DB.prepare("INSERT INTO learning_snapshots(id,user_id,connection_id,range_days,start_date,end_date,report_json,observed_at) SELECT ?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM learning_snapshots WHERE user_id=?)<400 ON CONFLICT DO NOTHING").bind(id,userId,connectionId,days,startDate,endDate,JSON.stringify(report),observedAt,userId).run();
 const saved=await env.DB.prepare("SELECT id,observed_at FROM learning_snapshots WHERE user_id=? AND connection_id=? AND range_days=? AND end_date=?").bind(userId,connectionId,days,endDate).first();
 return saved?{id:saved.id,observed_at:saved.observed_at,created:Number(claim.meta?.changes||0)===1}:null;
}

async function selectSocialConnection(env,userId,platform,requestedId){
 if(!["youtube","tiktok"].includes(platform))return {connection:null,error:"Unsupported platform."};
 const id=String(requestedId||"").trim();
 if(id){
  if(!/^[a-f0-9-]{36}$/i.test(id))return {connection:null,error:"Invalid connection ID."};
  const connection=await env.DB.prepare("SELECT * FROM social_connections WHERE id=? AND user_id=? AND platform=? AND status='active'").bind(id,userId,platform).first();
  return connection?{connection}:{connection:null,error:"Selected channel unavailable or not owned by this account."};
 }
 const rows=await env.DB.prepare("SELECT * FROM social_connections WHERE user_id=? AND platform=? AND status='active' ORDER BY id LIMIT 2").bind(userId,platform).all();
 const choices=rows.results||[];
 return choices.length===1?{connection:choices[0]}:{connection:null,error:choices.length?"Select an explicit channel before continuing.":"Connect an active channel first."};
}

// Fail closed for unknown outcomes, quota, auth and quality failures.
function textFailureDisposition(error){
 const status=Number(error?.status)||0;
 const code=String(error?.code||"");
 if(["TEXT_DAILY_BUDGET_STOP","SCRIPT_QUALITY_REJECTED","TEXT_PROVIDER_NOT_ELIGIBLE"].includes(code)||[401,402,403,429].includes(status))return "stop";
 if([500,502,503,504].includes(status)&&["TEXT_PROVIDER_FAILED","TEXT_PROVIDER_COOLDOWN"].includes(code))return "transient";
 return "review";
}
async function claimScriptGeneration(env,generationId,userId){
 const result=await env.DB.prepare("UPDATE generations SET status='processing',updated_at=unixepoch() WHERE id=? AND user_id=? AND stage='script' AND status='queued'").bind(generationId,userId).run();
 return Number(result.meta?.changes||0)===1;
}

async function generateScriptWithProviders(env, project, continuation = null) {
  const targetSeconds = Number(project.duration_seconds) || 45;
  const targetWords = Math.round(targetSeconds * 2.25);
  const minWords = Math.round(targetWords * 0.92);
  const maxWords = Math.round(targetWords * 1.08);
  const prompt = [
    project.style === "anime"
      ? "You are a Japanese anime short-film director and storyboard artist. Create a coherent anime episode, not a slideshow. Design recurring characters and preserve their exact appearance across every scene."
      : "You are a professional short-form documentary director and storyboard artist. Create a coherent visual story, not a random image slideshow.",
    `Return exactly one valid JSON object with this schema: {"title":"string","hook":"string","narration":"string","scenes":[{"scene":"number","duration_seconds":"number","voiceover":"string","visual_prompt":"string","on_screen_text":"string","transition":"string","character_ids":["stable-slug"],"location_id":"stable-location-slug","equipment_changes":[{"character_id":"stable-slug","field":"outfit|equipment|condition","value":"string","evidence":"exact narration quote"}]}],"closing":"string","cta":"string","estimated_duration_seconds":"number","series_summary":"string","character_bible":"string","world_bible":"string","world_locations":[{"id":"stable-location-slug","name":"string","architecture":"string","landmarks":"string","palette":"string","layout":"string"}],"characters":[{"id":"stable-slug","name":"string","role":"string","visual_identity":"string","signature_outfit":"string","signature_equipment":"string","distinctive_features":"string"}],"ending_state":"string","pronunciation_dictionary":[{"term":"canonical proper name or coined term","spoken":"plain English phonetic spelling"}],"youtube_title_options":["string","string","string"],"youtube_description":"string","youtube_tags":["string"],"hashtags":["string"],"thumbnail_text":"string","pinned_comment":"string"}.`,
    "Narration must contain " + minWords + " to " + maxWords + " spoken words (aim for " + targetWords + "). Keep it natural and avoid padding.",
    "VOCABULARY: Use broad, precise, varied vocabulary suited to the topic. Mix short punchy lines with longer flowing sentences. Prefer concrete verbs, specific nouns, sensory detail, fresh comparisons and conversational phrasing. Vary sentence openings, transitions and sentence rhythm. Avoid thesaurus stuffing, cliches, filler, repeated adjectives, repeated rhetorical questions and robotic phrases such as Imagine this, In this video, Let us dive in. Every sentence must add a fact, image, emotion or forward movement.",
    "VOICE-OVER PERFORMANCE: Write for the ear, not the page. Use clear spoken English and natural contractions when they fit. Most sentences should be easy to say in one breath; favor roughly 8–18 words, while deliberately varying length for impact. Break up overloaded sentences instead of chaining several clauses. Use commas and periods for natural pauses; do not rely on repeated ellipses, exclamation marks, or rhetorical questions. Avoid starting consecutive sentences with the same word and do not overuse transitions such as But, And, Now, or Then. Avoid fragments that sound accidental, tongue-twisters, dense lists of names, and formal essay phrases. Read every line mentally as narration and rewrite anything stiff, vague, repetitive, or difficult to pronounce.",
    project.style === "anime" ? "ANIME NARRATION TONE: Make the English narration cinematic and emotionally grounded, with vivid but concise imagery, character motivation, tension, and meaningful emotional turns. Do not make every line melodramatic or shouty. Let quiet moments breathe and make dialogue-like narration feel believable." : "DOCUMENTARY NARRATION TONE: Sound curious, confident, conversational, and precise. Explain complex ideas in plain language without talking down to viewers. Let surprising facts create the drama; do not manufacture emotion or use sensational wording.",
    "EMOTIONAL BEATS: For fiction, reveal emotion through concrete choices, consequences and reactions instead of repeatedly naming feelings. Build a contrast between quieter sentences and high-stakes moments; avoid breathless escalation throughout. Keep the opening concrete, the middle causal, and the ending earned. For nonfiction use only evidence-supported emotional context. Never insert performance directions into the words that will be synthesized.",
    "SCENE SPEECH PACING: Allocate scene seconds in proportion to spoken words and dramatic breathing room. Most scenes should be around 1.8–2.7 words per second. Do not pack a long sentence into a short scene. A quiet moment can be slower, but do not pad it with repetitive narration.",
    "SILENT SCRIPT EDIT: Before returning JSON, check the narration for repeated sentence patterns, duplicated ideas, abrupt logic jumps, unnatural TTS phrasing, and sentences that are too long to speak comfortably. Improve them without changing facts, story events, target word count, or the required narration-to-scene order.",
    "RETENTION: Open with a concrete curiosity gap or striking detail in the first sentence. Establish why viewers should care immediately. Build a clear progression with escalating discoveries, meaningful stakes, pattern interrupts and satisfying payoffs. Do not reveal the full payoff in the opening. Avoid fake cliffhangers, empty hype and repetitive summaries. End with a memorable takeaway and a brief natural CTA.",
    "FACTUAL INTEGRITY: Never invent statistics, quotations, studies, dates, named sources or historical details. Phrase uncertainty cautiously. Do not present speculation as fact. Titles must be compelling but truthful, not deceptive clickbait.",
    "YOUTUBE PUBLISHING PACK: Provide 3 distinct concise title options. Write a useful description with a strong first 2 lines, concise summary, relevant context and natural CTA; no keyword stuffing. Provide 8–15 relevant search tags as plain phrases without #, 3–5 relevant hashtags with #, thumbnail_text of 2–5 punchy mobile-readable words that does not simply repeat the title, and a pinned_comment that invites a genuine response.",
    "Create 5 to 7 scenes covering the full target duration. Scene voiceovers must divide the narration in order, preserve its exact sequence, and collectively cover the whole narration.",
    "WORLD CONTINUITY: Define reusable location IDs and short immutable architecture, landmark, palette and layout descriptions. Reuse the same ID when revisiting a location. Use null for unknown locations. Keep location identity fixed; weather, time, camera angle and action belong in visual_prompt. Keep the world_bible concise and preserve prior established locations. ",
    "STORYBOARD RULES: Every scene must depict the exact event, person, place, object, or action being described by that scene's voiceover. Build a logical beginning-middle-ending sequence. Each scene must be a new visual moment and materially different from the previous scene; never reuse the same image idea, pose, camera angle, or setting just to fill time.",
    "CHARACTER CAST: Return 1–5 recurring character profiles with stable id, name, role, visual_identity, signature_outfit and distinctive_features. Keep each design distinct and consistent. Record signature_equipment for each recurring character. Only include equipment_changes when the narration explicitly describes a new outfit, equipment acquisition/loss or visible damage; quote the exact scene narration as evidence. Otherwise use []. For each scene return character_ids containing exactly the stable IDs visibly present, or [] when none. Mention named characters in scene visual prompts where natural. Return an empty characters array if none. "+
    "VISUAL PROMPT RULES: Write each visual_prompt as a concrete image-generation instruction describing one specific photographic/cinematic moment, including subject, action, setting, and shot framing. Make prompts specific and distinct, not vague mood words. Keep recurring people recognizably consistent across scenes by repeating concise identity, age range, hairstyle, clothing, and other non-sensitive visual details when relevant. Keep the overall art direction, color palette, lighting, and realism consistent across the whole story.",
    "Never request collages, grids, split screens, contact sheets, storyboards, comic panels, screenshots, posters, infographics, UI, multiple frames, or images containing text. Each visual must be one clean full-frame scene. No text, captions, logos, borders, or watermarks in the image.",
    "Keep each on_screen_text under 8 words and each transition to a few words. Scene voiceovers must preserve the narration sequence exactly, covering every sentence once without omissions or duplication. Keep narration smooth for TTS: clean punctuation, pronounceable names, no stage directions, emoji, markdown or bracketed sound effects. Start with a strong 2-second hook and finish with a natural CTA. Return JSON only; no markdown or commentary.",
    "Topic: " + project.topic,
    "PRONUNCIATION DICTIONARY: Include optional plain English phonetic spellings only for unusual fictional names or coined terms that genuinely need them. Use an empty array when none are needed. Never use phonetic spellings in narration, captions, or visual prompts; preserve the canonical name there. Avoid ordinary words, markup, and invented real-world name pronunciations.",
    "LANGUAGE REQUIREMENT: Write every audience-facing element in fluent natural English only: title, hook, narration, scene voiceovers, on-screen text, closing and CTA. Do not use Indonesian, Japanese, or mixed-language text. Anime mode changes the visual art direction only; the story and narration must remain in English.",
    "Language: English",
    "Target duration: " + targetSeconds + " seconds",
    "Visual style / art direction: " + project.style,
    ...(continuation ? [
      "SERIES CONTINUATION — EPISODE " + Number(project.episode_number || 2) + ". This is NOT a reboot, recap, alternate take, or unrelated new story. Continue the exact same story immediately after the previous episode ends. Start the title with Part " + Number(project.episode_number || 2) + ".",
      "PREVIOUS EPISODE TITLE: " + String(continuation.previous_title || "").slice(0,160),
      "SERIES STORY SO FAR: " + String(continuation.series_summary || continuation.previous_narration || "").slice(-2200),
      "CHARACTER BIBLE — preserve names, faces, hairstyles, clothing, personalities and relationships exactly: " + String(continuation.character_bible || "Preserve the same established characters and designs.").slice(0,1200),
      "EXACT ENDING STATE OF LAST EPISODE: " + String(continuation.ending_state || continuation.previous_ending_voiceover || "").slice(0,900),
      "ESTABLISHED CHARACTER CAST (preserve stable IDs and visual identities): " + JSON.stringify(Array.isArray(continuation.previous_characters)?continuation.previous_characters:[]).slice(0,2400),
      "ESTABLISHED WORLD STYLE: "+String(continuation.world_bible||"").slice(0,800),
      "ESTABLISHED LOCATIONS: "+JSON.stringify((Array.isArray(continuation.world_locations)?continuation.world_locations:[]).slice(0,12).map(normalizeLocationDNA)).slice(0,2200),
      "CURRENT COSTUME AND EQUIPMENT STATE: " + JSON.stringify(continuation.equipment_state||{}).slice(0,1600),
      "ESTABLISHED PRONUNCIATIONS — retain these exact term/spoken pairs when applicable: " + JSON.stringify(normalizePronunciations(continuation.pronunciation_dictionary)),
      "LAST SHOT VISUAL DESCRIPTION: " + String(continuation.previous_ending_visual_prompt || "").slice(0,800),
      "CONTINUITY RULES: Open on the same moment, place and action where the previous episode ended. Carry forward unresolved actions and emotional stakes. Do not repeat the opening, summarize the previous episode, change character identities, outfits or visual world without story reason, or resolve the cliffhanger immediately. Advance the plot naturally. Make the final scene lead clearly into a possible next episode. Return updated series_summary, character_bible and ending_state for the next continuation."
    ] : [])
  ].join("\n");
  const providers=getTextProviderRegistry(env).filter(p=>p.state==="eligible");
  if(!providers.length)throw providerFailure("TEXT_PROVIDER_NOT_ELIGIBLE",0,"No eligible text provider is configured.");
  let lastError;
  for(const provider of providers){
    try{
      const script=await runTextProvider(env,provider,prompt);
      const quality=inspectScriptQuality(script,project,continuation);
      if(!quality.passed)throw providerFailure("SCRIPT_QUALITY_REJECTED",0,"Script quality gate rejected: "+quality.errors.join(", "));
      script.pronunciation_dictionary=mergePronunciations(continuation?.pronunciation_dictionary,script.pronunciation_dictionary);
      return {script,quality,provider:provider.name,model:provider.model};
    }
    catch(error){
      lastError=error;
      // Do not use fallback to circumvent billing, authentication or rate limits.
      if(textFailureDisposition(error)!=="transient")throw error;
    }
  }
  throw lastError||providerFailure("TEXT_PROVIDER_FAILED",0,"Text providers unavailable.");
}

async function translateSubtitleCues(env, cues) {
  if (!Array.isArray(cues) || !cues.length) return { cues: [], provider: "none", model: null };
  const providers = getTextProviderRegistry(env).filter(provider => provider.state === "eligible");
  if (!providers.length) {
    throw new Error("Bahasa Indonesia subtitle translation is unavailable. Configure AI_API_KEY and AI_MODEL on the FacelessLab Worker.");
  }

  const systemPrompt = "You are a professional English-to-Indonesian subtitle localizer. Translate for natural spoken Bahasa Indonesia, not literal written prose. Preserve every fact, name, number, tone and intent. Keep each subtitle concise enough to read on a phone. Never merge, split, omit, reorder or add subtitle cues. Return exactly one valid JSON object with a translations array. Each item must contain the original numeric index and a translated text string. Do not include English source text, explanations, markdown or extra keys.";
  const translatedByIndex = new Map();
  let usedProvider = null;
  const chunkSize = 30;

  for (let offset = 0; offset < cues.length; offset += chunkSize) {
    const chunk = cues.slice(offset, offset + chunkSize);
    const input = chunk.map((cue, index) => ({
      index: offset + index + 1,
      text: String(cue.text || "").replace(/\s+/g, " ").trim()
    }));
    const prompt = [
      "Translate the following English video subtitle cues into Bahasa Indonesia.",
      "Keep the same order and one Indonesian translation for every index.",
      "Use natural, concise, conversational Indonesian suitable for an Indonesian audience. Preserve technical terms or proper names when translating them would be confusing.",
      "SOURCE CUES:",
      JSON.stringify(input),
      'REQUIRED JSON SHAPE: {"translations":[{"index":1,"text":"Terjemahan Bahasa Indonesia"}]}'
    ].join("\n");

    let result = null;
    let lastError = null;
    for (const provider of providers) {
      try {
        result = await runTextProvider(env, provider, prompt, systemPrompt, 0.18);
        usedProvider = provider;
        break;
      } catch (error) {
        lastError = error;
        if(textFailureDisposition(error)!=="transient")throw error;
      }
    }
    if (!result) {
      throw new Error("English-to-Indonesian subtitle translation failed. " + String(lastError?.message || lastError || "Text AI provider unavailable").slice(0, 300));
    }

    const rows = Array.isArray(result.translations) ? result.translations : [];
    for (const row of rows) {
      const index = Number(row?.index);
      const text = String(row?.text || "").replace(/\s+/g, " ").trim().slice(0, 180);
      if (Number.isInteger(index) && index >= offset + 1 && index <= offset + chunk.length && text) {
        translatedByIndex.set(index, text);
      }
    }
    for (let index = offset + 1; index <= offset + chunk.length; index += 1) {
      if (!translatedByIndex.has(index)) {
        throw new Error("Indonesian subtitle translation was incomplete at caption " + index + ". Retry translation.");
      }
    }
  }

  return {
    cues: cues.map((cue, index) => ({ ...cue, text_id: translatedByIndex.get(index + 1) })),
    provider: usedProvider?.name || "configured",
    model: usedProvider?.model || "configured text model"
  };
}

async function processScriptQueueMessage(message, env) {
 const job=message.body||{}, generationId=String(job.generation_id||""), projectId=String(job.project_id||""), userId=String(job.user_id||"");
 if(job.type!=="generate_script"||!generationId||!projectId||!userId){message.ack();return;}
 const row=await env.DB.prepare("SELECT g.id,g.status,p.id AS project_id,p.title,p.topic,p.language,p.duration_seconds,p.style,p.parent_project_id,p.episode_number,p.continuity_json FROM generations g JOIN projects p ON p.id=g.project_id WHERE g.id=? AND g.project_id=? AND g.user_id=? AND p.user_id=? AND g.stage='script'").bind(generationId,projectId,userId,userId).first();
 if(!row||["completed","failed"].includes(row.status)){message.ack();return;}
 if(!await claimScriptGeneration(env,generationId,userId)){message.ack();return;}
 try{
  await env.DB.prepare("UPDATE projects SET status='processing',updated_at=unixepoch() WHERE id=? AND user_id=?").bind(projectId,userId).run();
  const project={...row,user_id:userId};
  const continuation=project.parent_project_id&&project.continuity_json?JSON.parse(project.continuity_json):null;
  const result=await generateScriptWithProviders(env,project,continuation),script=result.script;
  const dna=lockCharacterDNA(script,continuation);
  script.characters=dna.characters;
  if(Array.isArray(script.scenes))script.scenes=dna.scenes;
  script._character_dna=dna.report;
  script._equipment_continuity=dna.equipment.report;
  script.equipment_state=dna.equipment.ending_state;
  const world=planWorldContinuity(script,continuation);
  script.world_locations=world.locations;
  script.world_bible=world.worldBible;
  script.scenes=world.scenes;
  script._world_continuity=world.report;
  if(!script||typeof script!=="object"||!Array.isArray(script.scenes)||!script.narration)throw new Error("AI response is missing required script fields.");
  await env.DB.prepare("UPDATE generations SET status='completed',output_json=?,error_message=NULL,updated_at=unixepoch() WHERE id=? AND user_id=?").bind(JSON.stringify({...script,_quality:result.quality,_provider:result.provider,_provider_type:"external-api",_model:result.model}),generationId,userId).run();
  await env.DB.prepare("UPDATE projects SET status='completed',updated_at=unixepoch() WHERE id=? AND user_id=?").bind(projectId,userId).run();
  console.log(JSON.stringify({event:"background_script_completed",generation_id:generationId,project_id:projectId}));
  message.ack();
 }catch(error){
  const detail=String(error?.message||error).slice(0,500),attempts=Number(message.attempts||1);
  console.error(JSON.stringify({event:"background_script_attempt_failed",generation_id:generationId,attempts,error:detail}));
  if(attempts>=3||error?.code==="TEXT_PROVIDER_COOLDOWN"||textFailureDisposition(error)!=="transient"){
   await env.DB.prepare("UPDATE generations SET status='failed',error_message=?,updated_at=unixepoch() WHERE id=? AND user_id=?").bind(detail,generationId,userId).run();
   await env.DB.prepare("UPDATE projects SET status='failed',updated_at=unixepoch() WHERE id=? AND user_id=?").bind(projectId,userId).run();
   message.ack();
  }else{
   const released=await env.DB.prepare("UPDATE generations SET status='queued',updated_at=unixepoch() WHERE id=? AND user_id=? AND stage='script' AND status='processing'").bind(generationId,userId).run();
   if(Number(released.meta?.changes||0)===1)message.retry({delaySeconds:Math.min(60,attempts*15)});else message.ack();
  }
 }
}

async function processVoiceQueueMessage(message, env) {
 const job=message.body||{},generationId=String(job.generation_id||""),projectId=String(job.project_id||""),userId=String(job.user_id||"");
 if(job.type!=="generate_voice"||!generationId||!projectId||!userId){message.ack();return;}
 const row=await env.DB.prepare("SELECT g.id,g.status,g.input_json FROM generations g JOIN projects p ON p.id=g.project_id WHERE g.id=? AND g.project_id=? AND g.user_id=? AND p.user_id=? AND g.stage='voice'").bind(generationId,projectId,userId,userId).first();
 if(!row||["completed","failed"].includes(row.status)){message.ack();return;}
 try{
  const input=JSON.parse(row.input_json||"{}"),scriptRow=await env.DB.prepare("SELECT output_json FROM generations WHERE id=? AND project_id=? AND user_id=? AND stage='script' AND status='completed'").bind(input.script_generation_id,projectId,userId).first();
  if(!scriptRow)throw new Error("The source script is no longer available.");
  const script=JSON.parse(scriptRow.output_json);
  // Normalize narration for Aura-1 while preserving its wording and sentence order.
  const rawNarration=String(script.narration||(script.scenes||[]).map(s=>s.voiceover||"").join(" "));
  const normalizedNarration=normalizeVoiceNarration(rawNarration);
  const pronunciation=applyPronunciations(normalizedNarration,input.pronunciation_dictionary);
  const narration=pronunciation.text;
  if(!narration||narration.length>2000)throw new Error("Narration is empty or exceeds the 2,000 character per request limit after pronunciation processing.");
  const model="@cf/deepgram/aura-1";
  const provider="cloudflare-workers-ai";
  const voice="luna";
  const mimeType="audio/mpeg";
  const objectKey="users/"+userId+"/projects/"+projectId+"/voice/"+generationId+".mp3";
  const outputFor=bytes=>({object_key:objectKey,mime_type:mimeType,bytes,provider,model,language:"en",voice,characters:narration.length,source_characters:rawNarration.length,preprocessing:"punctuation-whitespace-and-pronunciation-v1",pronunciation_replacements:pronunciation.replacements,pronunciation_dictionary:normalizePronunciations(input.pronunciation_dictionary)});
  // R2 is the durable checkpoint. If a prior attempt stored audio but crashed
  // before updating D1, recover that exact generation without new AI usage.
  const checkpoint=await env.MEDIA.head(objectKey);
  if(checkpoint){
    const meta=checkpoint.customMetadata||{};
    if(meta.userId!==userId||meta.projectId!==projectId||meta.generationId!==generationId||checkpoint.httpMetadata?.contentType!==mimeType||!Number.isFinite(checkpoint.size)||checkpoint.size<=0){
      const error=new Error("Existing audio checkpoint metadata is invalid; refusing automatic regeneration.");
      error.code="INVALID_VOICE_CHECKPOINT";throw error;
    }
    await env.DB.prepare("UPDATE generations SET status='completed',output_json=?,error_message=NULL,updated_at=unixepoch() WHERE id=? AND user_id=?").bind(JSON.stringify(outputFor(checkpoint.size)),generationId,userId).run();
    console.log(JSON.stringify({event:"background_voice_checkpoint_recovered",generation_id:generationId,project_id:projectId,bytes:checkpoint.size}));
    message.ack();return;
  }
  // Only a queued generation may start new inference. Processing redeliveries
  // can recover an existing object above, but never repeat an uncertain call.
  if(row.status!=="queued"){message.ack();return;}
  const claim=await env.DB.prepare("UPDATE generations SET status='processing',updated_at=unixepoch() WHERE id=? AND user_id=? AND stage='voice' AND status='queued'").bind(generationId,userId).run();
  if(Number(claim.meta?.changes||0)!==1){message.ack();return;}
  const result=await runTrackedAI(env,{user_id:userId,project_id:projectId,generation_id:generationId,stage:"voice",input_characters:narration.length},model,{text:narration,speaker:voice,encoding:"mp3"});
  const audioValue=result&&typeof result.getReader==="function"?result:(typeof result==="string"?result:result?.audio);
  let audio;
  if(result instanceof Response){
    audio=new Uint8Array(await result.arrayBuffer());
  }else if(audioValue&&typeof audioValue.getReader==="function"){
    audio=new Uint8Array(await new Response(audioValue).arrayBuffer());
  }else if(audioValue instanceof ArrayBuffer){
    audio=new Uint8Array(audioValue);
  }else if(ArrayBuffer.isView(audioValue)){
    audio=new Uint8Array(audioValue.buffer,audioValue.byteOffset,audioValue.byteLength);
  }else if(typeof audioValue==="string"){
    const value=audioValue.trim();
    if(value.startsWith("https://")||value.startsWith("http://")){
      const response=await fetch(value);
      if(!response.ok)throw new Error("Could not retrieve the generated MP3 audio file.");
      audio=new Uint8Array(await response.arrayBuffer());
    }else{
      const base64=value.startsWith("data:")?value.slice(value.indexOf("base64,")+7):value;
      const normalized=base64.replace(/-/g,"+").replace(/_/g,"/"),padded=normalized+"=".repeat((4-normalized.length%4)%4);
      const binary=atob(padded);
      audio=new Uint8Array(binary.length);
      for(let i=0;i<binary.length;i++)audio[i]=binary.charCodeAt(i);
    }
  }else{
    throw new Error("Aura-1 returned an unsupported audio response.");
  }
  if(!audio||!audio.byteLength)throw new Error("Aura-1 returned an empty audio file.");
  await env.MEDIA.put(objectKey,audio,{httpMetadata:{contentType:mimeType,cacheControl:"private, max-age=3600"},customMetadata:{userId,projectId,generationId}});
  const output=outputFor(audio.byteLength);
  await env.DB.prepare("UPDATE generations SET status='completed',output_json=?,error_message=NULL,updated_at=unixepoch() WHERE id=? AND user_id=?").bind(JSON.stringify(output),generationId,userId).run();
  console.log(JSON.stringify({event:"background_voice_completed",generation_id:generationId,project_id:projectId}));message.ack();
 }catch(error){
  const detail=String(error?.message||error).slice(0,500),attempts=Number(message.attempts||1);
  console.error(JSON.stringify({event:"background_voice_attempt_failed",generation_id:generationId,attempts,error:detail}));
  if(isAIQuotaStop(error)||error?.code==="INVALID_VOICE_CHECKPOINT"||attempts>=3){await env.DB.prepare("UPDATE generations SET status='failed',error_message=?,updated_at=unixepoch() WHERE id=? AND user_id=?").bind(detail,generationId,userId).run();message.ack();}
  else message.retry({delaySeconds:Math.min(60,attempts*15)});
 }
}

function decodeBase64(value) {
  const normalized=String(value||"").replace(/-/g,"+").replace(/_/g,"/");
  const padded=normalized+"=".repeat((4-normalized.length%4)%4);
  return Uint8Array.from(atob(padded),ch=>ch.charCodeAt(0));
}
async function tokenCryptoKey(env) {
  const raw=decodeBase64(env.PUBLISH_TOKEN_ENCRYPTION_KEY||"");
  if(raw.length!==32)throw new Error("PUBLISH_TOKEN_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
  return crypto.subtle.importKey("raw",raw,{name:"AES-GCM"},false,["encrypt","decrypt"]);
}
async function encryptSocialToken(env,value) {
  const iv=crypto.getRandomValues(new Uint8Array(12)),key=await tokenCryptoKey(env);
  const encrypted=await crypto.subtle.encrypt({name:"AES-GCM",iv},key,encoder.encode(String(value||"")));
  const combined=new Uint8Array(iv.length+encrypted.byteLength);combined.set(iv);combined.set(new Uint8Array(encrypted),iv.length);
  return base64url(combined);
}
async function socialOAuthCallback(request,env,platform) {
  const url=new URL(request.url),state=url.searchParams.get("state")||"",code=url.searchParams.get("code")||"";
  const fail=(message)=>Response.redirect((env.APP_ORIGIN||"https://facelesslab.pages.dev")+"/?oauth_error="+encodeURIComponent(message)+"#publishing",302);
  if(url.searchParams.get("error"))return fail("Authorization was cancelled.");
  if(!state||!code)return fail("The authorization response is missing its state or code.");
  const stateRow=await env.DB.prepare("SELECT user_id,platform,expires_at FROM oauth_states WHERE state=?").bind(state).first();
  await env.DB.prepare("DELETE FROM oauth_states WHERE state=?").bind(state).run();
  if(!stateRow||stateRow.platform!==platform||Number(stateRow.expires_at)<Math.floor(Date.now()/1000))return fail("Authorization expired. Please connect again.");
  const redirectUri=new URL(request.url).origin+"/api/publishing/oauth/"+platform+"/callback";
  let tokenData={},profile={},scopes="";
  if(platform==="youtube"){
    if(!env.YOUTUBE_CLIENT_ID||!env.YOUTUBE_CLIENT_SECRET)return fail("YouTube OAuth credentials are not configured yet.");
    const body=new URLSearchParams({code,client_id:env.YOUTUBE_CLIENT_ID,client_secret:env.YOUTUBE_CLIENT_SECRET,redirect_uri:redirectUri,grant_type:"authorization_code"});
    const response=await fetch("https://oauth2.googleapis.com/token",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body});
    tokenData=await response.json().catch(()=>({}));
    if(!response.ok||!tokenData.access_token)return fail(tokenData.error_description||tokenData.error||"YouTube token exchange failed.");
    const p=await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true",{headers:{authorization:"Bearer "+tokenData.access_token}});
    const pd=await p.json().catch(()=>({}));
    if(!p.ok||!pd.items?.[0])return fail("Could not read the authorized YouTube channel.");
    profile={id:pd.items[0].id,name:pd.items[0].snippet?.title||"YouTube channel"};
    scopes=tokenData.scope||"https://www.googleapis.com/auth/youtube.upload";
  }else{
    if(!env.TIKTOK_CLIENT_KEY||!env.TIKTOK_CLIENT_SECRET)return fail("TikTok OAuth credentials are not configured yet.");
    const body=new URLSearchParams({client_key:env.TIKTOK_CLIENT_KEY,client_secret:env.TIKTOK_CLIENT_SECRET,code,grant_type:"authorization_code",redirect_uri:redirectUri});
    const response=await fetch("https://open.tiktokapis.com/v2/oauth/token/",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body});
    tokenData=await response.json().catch(()=>({}));
    if(!response.ok||!tokenData.access_token)return fail(tokenData.error_description||tokenData.error||"TikTok token exchange failed.");
    const p=await fetch("https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url",{headers:{authorization:"Bearer "+tokenData.access_token}});
    const pd=await p.json().catch(()=>({}));
    if(!p.ok||!pd.data?.user?.open_id)return fail("Could not read the authorized TikTok profile.");
    profile={id:pd.data.user.open_id,name:pd.data.user.display_name||"TikTok creator"};
    scopes=tokenData.scope||"";
  }
  try{
    const accessEnc=await encryptSocialToken(env,tokenData.access_token);
    const refreshEnc=tokenData.refresh_token?await encryptSocialToken(env,tokenData.refresh_token):null;
    await env.DB.prepare("INSERT INTO social_connections (id,user_id,platform,platform_user_id,display_name,access_token_enc,refresh_token_enc,access_token_expires_at,refresh_token_expires_at,scopes,status) VALUES (?,?,?,?,?,?,?,?,?,?, 'active') ON CONFLICT(user_id,platform,platform_user_id) DO UPDATE SET display_name=excluded.display_name,access_token_enc=excluded.access_token_enc,refresh_token_enc=COALESCE(excluded.refresh_token_enc,social_connections.refresh_token_enc),access_token_expires_at=excluded.access_token_expires_at,refresh_token_expires_at=excluded.refresh_token_expires_at,scopes=excluded.scopes,status='active',updated_at=unixepoch()")
      .bind(crypto.randomUUID(),stateRow.user_id,platform,profile.id,profile.name,accessEnc,refreshEnc,Math.floor(Date.now()/1000)+Number(tokenData.expires_in||3600),tokenData.refresh_expires_in?Math.floor(Date.now()/1000)+Number(tokenData.refresh_expires_in):null,scopes).run();
  }catch(error){console.error("social_token_store_failed",platform,String(error));return fail("Could not securely save the account. Check the publishing encryption key.");}
  return Response.redirect((env.APP_ORIGIN||"https://facelesslab.pages.dev")+"/?connected="+platform+"#publishing",302);
}

async function decryptSocialToken(env,value) {
  const bytes=decodeBase64(value),key=await tokenCryptoKey(env);
  const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:bytes.slice(0,12)},key,bytes.slice(12));
  return new TextDecoder().decode(plain);
}
async function getFreshSocialAccessToken(env,connection) {
  const now=Math.floor(Date.now()/1000);
  if(Number(connection.access_token_expires_at||0)>now+300)return decryptSocialToken(env,connection.access_token_enc);
  if(!connection.refresh_token_enc)throw new Error("Reconnect this social account to restore upload access.");
  const refresh=await decryptSocialToken(env,connection.refresh_token_enc);
  const youtube=connection.platform==="youtube";
  const body=youtube?{client_id:env.YOUTUBE_CLIENT_ID,client_secret:env.YOUTUBE_CLIENT_SECRET,refresh_token:refresh,grant_type:"refresh_token"}:{client_key:env.TIKTOK_CLIENT_KEY,client_secret:env.TIKTOK_CLIENT_SECRET,refresh_token:refresh,grant_type:"refresh_token"};
  const response=await fetch(youtube?"https://oauth2.googleapis.com/token":"https://open.tiktokapis.com/v2/oauth/token/",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body:new URLSearchParams(body)});
  const data=await response.json().catch(()=>({}));
  if(!response.ok||!data.access_token)throw new Error(data.error_description||data.error||"Social account token refresh failed.");
  await env.DB.prepare("UPDATE social_connections SET access_token_enc=?,refresh_token_enc=?,access_token_expires_at=?,refresh_token_expires_at=?,status='active',updated_at=unixepoch() WHERE id=?")
   .bind(await encryptSocialToken(env,data.access_token),data.refresh_token?await encryptSocialToken(env,data.refresh_token):connection.refresh_token_enc,now+Number(data.expires_in||3600),data.refresh_expires_in?now+Number(data.refresh_expires_in):connection.refresh_token_expires_at,connection.id).run();
  return data.access_token;
}
async function updateProductionScheduleForPublishJob(env,jobId,status,errorMessage=null){
  try{
    await env.DB.prepare("UPDATE production_schedules SET status=?,error_message=?,updated_at=unixepoch() WHERE publish_job_id=?")
      .bind(status,errorMessage?String(errorMessage).slice(0,500):null,jobId).run();
  }catch(error){
    console.error(JSON.stringify({event:"production_schedule_status_sync_failed",job_id:jobId,error:String(error?.message||error).slice(0,240)}));
  }
}

function validatePilotPublish(body,user,scheduledAt,now,authorizedEpisode=21){
 if(body?.production_key===undefined&&body?.publish_deadline_at===undefined)return null;
 const deadline=Math.floor(Date.parse(String(body?.publish_deadline_at||""))/1000);
 const slot=new Date(scheduledAt*1000);
 if(!Number.isSafeInteger(authorizedEpisode)||authorizedEpisode<21||authorizedEpisode>9999||user?.role!=="admin"||body.production_key!=="facelesslab:kenji:part:"+authorizedEpisode||body.platform!=="youtube"||body.privacy!=="public"||Number(String(body.title||"").match(/^Part\s+(\d+)\s*:/i)?.[1])!==authorizedEpisode||!Number.isInteger(scheduledAt)||scheduledAt<=now||scheduledAt-now>5400||![5,13].includes(slot.getUTCHours())||slot.getUTCMinutes()!==0||slot.getUTCSeconds()!==0||deadline!==scheduledAt+300)return false;
 return {key:body.production_key,deadline};
}
// Continuation is disabled by default and permits one explicitly selected episode.
function authorizedSeriesEpisode(env){
 const raw=String(env.FACELESSLAB_AUTHORIZED_EPISODE||"");
 if(env.FACELESSLAB_CONTINUATION_ENABLED!=="true"||!/^\d{2,4}$/.test(raw))return 21;
 const episode=Number(raw);
 return Number.isSafeInteger(episode)&&episode>=23&&episode<=9999?episode:21;
}
async function verifySeriesContinuation(env,userId,connectionId,episode,projectId,object){
 if(episode===21)return true;
 if(!/^[a-f0-9-]{36}$/i.test(String(projectId||"")))return false;
 const title=String(object?.customMetadata?.title||"");
 if(!/^FL-CP-native-cinematic-v[0-9]+-[a-f0-9-]{36}-[a-f0-9]{64}$/i.test(title)||!title.includes("-"+projectId+"-")||object.customMetadata.ownerId!==userId||Number(object.customMetadata.quality)!==720)return false;
 const project=await env.DB.prepare("SELECT id,parent_project_id,episode_number FROM projects WHERE id=? AND user_id=? AND episode_number=?").bind(projectId,userId,episode).first();
 if(!project?.parent_project_id)return false;
 // Trace the actual parent chain to the known Part 21 anchor; reject gaps.
 let parentId=project.parent_project_id;
 for(let n=episode-1;n>=21;n--){
  if(episode-21>100)return false;
  const p=await env.DB.prepare("SELECT id,parent_project_id FROM projects WHERE id=? AND user_id=? AND episode_number=?").bind(parentId,userId,n).first();
  if(!p)return false;
  if(n===21&&p.id!=="f0e787d4-8084-44f5-9f45-3888c2e7b256")return false;
  parentId=p.parent_project_id;
 }
 const predecessors=(await env.DB.prepare("SELECT title,status,privacy,provider_post_id FROM publish_jobs WHERE user_id=? AND connection_id=? AND platform='youtube' AND title LIKE ? LIMIT 10").bind(userId,connectionId,"Part "+(episode-1)+":%").all()).results||[];
 return predecessors.length===1&&predecessors[0].status==="published"&&predecessors[0].privacy==="public"&&Boolean(predecessors[0].provider_post_id);
}

function pilotDeadlineExpired(job,now=Math.floor(Date.now()/1000)){
 const value=job?.publish_deadline_at;
 if(value==null)return Boolean(job?.production_key);
 return !Number.isSafeInteger(Number(value))||Number(value)<=0||now>=Number(value);
}
async function processPublishQueueMessage(message,env) {
 const id=message.body?.job_id;if(!id)return;
 const job=await env.DB.prepare("SELECT * FROM publish_jobs WHERE id=? AND status='queued'").bind(id).first();if(!job)return;
 // Queue delivery is at-least-once. Only the worker that atomically claims
 // a queued job may make a provider upload request.
 if(job.production_key&&pilotDeadlineExpired(job)){
  await env.DB.prepare("UPDATE publish_jobs SET status='cancelled',error_message='Authorized publishing window expired; no provider upload started.',updated_at=unixepoch() WHERE id=? AND status='queued' AND provider_post_id IS NULL").bind(id).run();
  return;
 }
 if(env.PUBLISHING_PAUSED==="true"){
  await env.DB.prepare("UPDATE publish_jobs SET status='draft',scheduled_at=NULL,error_message='Publishing paused before submission. Review and explicitly queue again.',updated_at=unixepoch() WHERE id=? AND status='queued' AND provider_post_id IS NULL").bind(id).run();
  return;
 }
 const claim=await env.DB.prepare("UPDATE publish_jobs SET status='uploading',error_message=NULL,updated_at=unixepoch() WHERE id=? AND status='queued' AND provider_post_id IS NULL AND (scheduled_at IS NULL OR scheduled_at<=unixepoch())").bind(id).run();
 if(Number(claim.meta?.changes||0)!==1)return;
 let providerSubmissionStarted=false,confirmedProviderId=null;
 try{
  const connection=await env.DB.prepare("SELECT * FROM social_connections WHERE id=? AND user_id=? AND status='active'").bind(job.connection_id,job.user_id).first();
  if(!connection)throw new Error("Connected social account not found.");
  const object=await env.MEDIA.get("users/"+job.user_id+"/rendered-backups/"+job.backup_id+".mp4");if(!object)throw new Error("Cloud backup not found.");
  const access=await getFreshSocialAccessToken(env,connection),size=Number(object.size||0);if(!size)throw new Error("MP4 file is empty.");
  if(job.production_key&&pilotDeadlineExpired(job)){
   await env.DB.prepare("UPDATE publish_jobs SET status='cancelled',error_message='Authorized publishing window expired during preflight; no provider upload started.',updated_at=unixepoch() WHERE id=? AND status='uploading' AND provider_post_id IS NULL").bind(id).run();
   return;
  }
  if(job.platform==="youtube"){
   if(typeof FixedLengthStream!=="function")throw new Error("Cloudflare fixed-length upload streaming is unavailable in this Worker runtime.");
   if(!object.body)throw new Error("Cloud backup has no readable MP4 stream.");
   let tagCandidates=[];
   try{const savedTags=JSON.parse(String(job.tags_json||"[]"));if(Array.isArray(savedTags))tagCandidates=savedTags;}catch{}
   if(!tagCandidates.length)tagCandidates=[...new Set((String(job.hashtags||"").match(/#[\p{L}\p{N}_]+/gu)||[]).map(x=>x.slice(1)))];
   const tags=[],seenTags=new Set();let tagBytes=0;
   for(const value of tagCandidates){
    const tag=String(value||"").trim().replace(/^#+/,"").replace(/\s+/g," ");
    if(!tag)continue;
    const key=tag.toLocaleLowerCase();if(seenTags.has(key))continue;
    const cost=encoder.encode(tag).byteLength+(tags.length?1:0);
    if(tags.length>=30||tagBytes+cost>500)break;
    seenTags.add(key);tags.push(tag);tagBytes+=cost;
   }
   let description=String(job.description||"")+(job.hashtags?"\n\n"+String(job.hashtags):"");
   if(encoder.encode(description).byteLength>5000){
    let clipped="",used=0;
    for(const character of description){const size=encoder.encode(character).byteLength;if(used+size>5000)break;clipped+=character;used+=size;}
    description=clipped;
   }
   const snippet={title:String(job.title||"FacelessLab video").slice(0,100),description,categoryId:"24"};
   // Automated English Kenji anime episodes use Film & Animation; retain the existing default for other uploads.
   if(/^Part\s+\d+\s*:/i.test(snippet.title)&&/\b(Kenji|Neo[- ]Tokyo)\b/i.test(description)){
    snippet.categoryId="1";snippet.defaultLanguage="en";snippet.defaultAudioLanguage="en";
   }
   if(tags.length)snippet.tags=tags;
   const metadata={snippet,status:{privacyStatus:["public","unlisted","private"].includes(job.privacy)?job.privacy:"private"}};
   if(job.production_key&&pilotDeadlineExpired(job)){
    await env.DB.prepare("UPDATE publish_jobs SET status='cancelled',error_message='Authorized publishing window expired before submission.',updated_at=unixepoch() WHERE id=? AND status='uploading' AND provider_post_id IS NULL").bind(id).run();
    return;
   }
   providerSubmissionStarted=true;
   const init=await fetch("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",{method:"POST",headers:{authorization:"Bearer "+access,"content-type":"application/json; charset=UTF-8","x-upload-content-type":"video/mp4","x-upload-content-length":String(size)},body:JSON.stringify(metadata)});
   if(!init.ok)throw new Error("YouTube upload setup failed: "+(await init.text()).slice(0,500));
   const location=init.headers.get("location");if(!location)throw new Error("YouTube did not return an upload URL.");
   const fixedBody=new FixedLengthStream(size),abort=new AbortController();
   const timeout=setTimeout(()=>abort.abort(),180000);
   const streamPump=object.body.pipeTo(fixedBody.writable,{signal:abort.signal});
   let uploaded;
   try{
    [uploaded]=await Promise.all([fetch(location,{method:"PUT",headers:{"content-type":"video/mp4"},body:fixedBody.readable,signal:abort.signal}),streamPump]);
   }catch(uploadError){
    abort.abort();
    // Do not await a potentially blocked stream after a failed fetch.
    throw uploadError;
   }finally{clearTimeout(timeout);}
   const result=await uploaded.json().catch(()=>({}));
   if(!uploaded.ok||!result.id)throw new Error("YouTube upload failed (HTTP "+uploaded.status+"): "+JSON.stringify(result.error||result).slice(0,500));
   confirmedProviderId=String(result.id);
   const videoUrl="https://www.youtube.com/shorts/"+result.id;
   await env.DB.prepare("UPDATE publish_jobs SET status='processing',provider_post_id=?,provider_url=?,error_message=NULL,updated_at=unixepoch() WHERE id=?").bind(result.id,videoUrl,id).run();
   // The provider already accepted the video. A failed status-check enqueue
   // must not mark it as a failed upload or invite a duplicate submission.
   try{await env.JOBS.send({type:"check_youtube_status",job_id:id,attempt:1},{delaySeconds:30});}
   catch(error){console.error(JSON.stringify({event:"youtube_status_enqueue_failed",job_id:id,message:String(error?.message||error).slice(0,200)}));}
  }else{
   if(size<5*1024*1024)throw new Error("TikTok direct upload requires an MP4 of at least 5 MB.");
   const info=await fetch("https://open.tiktokapis.com/v2/post/publish/creator_info/query/",{method:"POST",headers:{authorization:"Bearer "+access,"content-type":"application/json"},body:"{}"});
   const creator=await info.json().catch(()=>({})),privacy=job.privacy==="public"?"PUBLIC_TO_EVERYONE":"SELF_ONLY";
   if(!info.ok||creator.error?.code!=="ok"||!(creator.data?.privacy_level_options||[]).includes(privacy))throw new Error("TikTok does not allow the selected privacy setting.");
   const chunkSize=Math.min(64*1024*1024,Math.max(5*1024*1024,size)),chunks=Math.ceil(size/chunkSize);
   providerSubmissionStarted=true;
   const init=await fetch("https://open.tiktokapis.com/v2/post/publish/video/init/",{method:"POST",headers:{authorization:"Bearer "+access,"content-type":"application/json"},body:JSON.stringify({post_info:{title:(job.title+" "+(job.hashtags||"")).slice(0,2200),privacy_level:privacy,is_aigc:true},source_info:{source:"FILE_UPLOAD",video_size:size,chunk_size:chunkSize,total_chunk_count:chunks}})});
   const started=await init.json().catch(()=>({}));if(!init.ok||started.error?.code!=="ok"||!started.data?.upload_url)throw new Error("TikTok upload setup failed: "+(started.error?.message||"unknown error"));
   confirmedProviderId=String(started.data.publish_id||'')||null;
   if(!confirmedProviderId)throw new Error('TikTok returned no publish ID at initialization.');
   await env.DB.prepare("UPDATE publish_jobs SET provider_post_id=?,updated_at=unixepoch() WHERE id=? AND status='uploading'").bind(confirmedProviderId,id).run();
   const bytes=await object.arrayBuffer();
   for(let i=0;i<chunks;i++){const start=i*chunkSize,end=Math.min(size,start+chunkSize),part=bytes.slice(start,end);const sent=await fetch(started.data.upload_url,{method:"PUT",headers:{"content-type":"video/mp4","content-length":String(part.byteLength),"content-range":"bytes "+start+"-"+(end-1)+"/"+size},body:part});if(!sent.ok)throw new Error("TikTok upload failed on chunk "+(i+1)+".");}
   await env.DB.prepare("UPDATE publish_jobs SET status='processing',provider_post_id=?,updated_at=unixepoch() WHERE id=?").bind(confirmedProviderId,id).run();
   const check=await fetch("https://open.tiktokapis.com/v2/post/publish/status/fetch/",{method:"POST",headers:{authorization:"Bearer "+access,"content-type":"application/json"},body:JSON.stringify({publish_id:started.data.publish_id})});
   const status=await check.json().catch(()=>({}));if(status.data?.status==="PUBLISH_COMPLETE"){await env.DB.prepare("UPDATE publish_jobs SET status='published',provider_url=?,updated_at=unixepoch() WHERE id=?").bind(status.data?.share_url||null,id).run();await updateProductionScheduleForPublishJob(env,id,"published");}else if(status.data?.status==="FAILED")throw new Error(status.data.fail_reason||"TikTok rejected the video.");else await env.JOBS.send({type:"check_tiktok_status",job_id:id,attempt:1},{delaySeconds:30});
  }
 }catch(error){
  if(providerSubmissionStarted){
   // The provider may have accepted bytes even if the response or D1 update
   // was lost. Never retry the upload automatically after this boundary.
   const detail=confirmedProviderId
    ?"Upload accepted; status reconciliation required. Do not upload again."
    :"Upload outcome uncertain. Check the connected platform before retrying; automatic resubmission is blocked.";
   if(confirmedProviderId){
    const url=job.platform==="youtube"?"https://www.youtube.com/shorts/"+confirmedProviderId:null;
    await env.DB.prepare("UPDATE publish_jobs SET status='processing',provider_post_id=?,provider_url=COALESCE(provider_url,?),error_message=?,updated_at=unixepoch() WHERE id=? AND status IN ('uploading','processing')").bind(confirmedProviderId,url,detail,id).run();
    try{await env.JOBS.send({type:job.platform==="youtube"?"check_youtube_status":"check_tiktok_status",job_id:id,attempt:1},{delaySeconds:60});}
    catch{console.error(JSON.stringify({event:"publish_reconciliation_enqueue_failed",job_id:id}));}
   }else{
    await env.DB.prepare("UPDATE publish_jobs SET error_message=?,updated_at=unixepoch() WHERE id=? AND status='uploading'").bind(detail,id).run();
   }
   console.error(JSON.stringify({event:"publish_reconciliation_required",job_id:id,platform:job.platform,provider_id_known:Boolean(confirmedProviderId)}));
   return;
  }
  const detail=String(error?.message||error).slice(0,700);
  await env.DB.prepare("UPDATE publish_jobs SET status='failed',error_message=?,updated_at=unixepoch() WHERE id=? AND status='uploading'").bind(detail,id).run();
  await updateProductionScheduleForPublishJob(env,id,"failed",detail);
  throw error;
 }
}


async function processYouTubeStatusMessage(message,env) {
 const id=message.body?.job_id,attempt=Math.max(1,Number(message.body?.attempt||1));
 if(!id)return;
 const job=await env.DB.prepare("SELECT * FROM publish_jobs WHERE id=? AND platform='youtube' AND status='processing'").bind(id).first();
 if(!job||!job.provider_post_id)return;
 const connection=await env.DB.prepare("SELECT * FROM social_connections WHERE id=? AND user_id=? AND status='active'").bind(job.connection_id,job.user_id).first();
 if(!connection){
  await env.DB.prepare("UPDATE publish_jobs SET error_message='Reconnect the YouTube channel, then refresh this upload status.',updated_at=unixepoch() WHERE id=?").bind(id).run();
  return;
 }
 let response,data;
 try{
  const access=await getFreshSocialAccessToken(env,connection);
  const endpoint="https://www.googleapis.com/youtube/v3/videos?part=status,processingDetails,snippet&id="+encodeURIComponent(job.provider_post_id);
  response=await fetch(endpoint,{headers:{authorization:"Bearer "+access},signal:AbortSignal.timeout(15000)});
  data=await response.json().catch(()=>({}));
 }catch(error){
  if(attempt<20){await env.JOBS.send({type:"check_youtube_status",job_id:id,attempt:attempt+1},{delaySeconds:Math.min(120,attempt*15)});return;}
  await env.DB.prepare("UPDATE publish_jobs SET error_message=?,updated_at=unixepoch() WHERE id=?")
   .bind("YouTube processing status could not be confirmed: "+String(error?.message||error).slice(0,400),id).run();
  return;
 }
 if(!response.ok){
  const detail=String(data.error?.message||"YouTube status request failed").slice(0,400);
  if((response.status===429||response.status>=500)&&attempt<20){
   await env.JOBS.send({type:"check_youtube_status",job_id:id,attempt:attempt+1},{delaySeconds:Math.min(120,attempt*15)});return;
  }
  await env.DB.prepare("UPDATE publish_jobs SET error_message=?,updated_at=unixepoch() WHERE id=?")
   .bind("YouTube status check (HTTP "+response.status+"): "+detail,id).run();
  return;
 }
 const video=data.items?.find(v=>String(v.id||'')===String(job.provider_post_id));
 if(!video){
  if(attempt<20){await env.JOBS.send({type:"check_youtube_status",job_id:id,attempt:attempt+1},{delaySeconds:30});return;}
  await env.DB.prepare("UPDATE publish_jobs SET error_message='Upload received by YouTube, but its processing record is not available yet. Open the video in YouTube Studio and refresh this status later.',updated_at=unixepoch() WHERE id=?").bind(id).run();
  return;
 }
 const uploadStatus=String(video.status?.uploadStatus||"").toLowerCase();
 const processingStatus=String(video.processingDetails?.processingStatus||"").toLowerCase();
 if(uploadStatus==="processed"||processingStatus==="succeeded"){
  if(!connection.platform_user_id||video.snippet?.channelId!==connection.platform_user_id){
   await env.DB.prepare("UPDATE publish_jobs SET error_message='YouTube channel identity could not be verified. Review the existing upload; do not re-upload.',updated_at=unixepoch() WHERE id=? AND status='processing' AND provider_post_id=?").bind(id,job.provider_post_id).run();
   return;
  }
  const expectedPrivacy=["public","unlisted","private"].includes(job.privacy)?job.privacy:"private";
  if(video.status?.privacyStatus!==expectedPrivacy){
   await env.DB.prepare("UPDATE publish_jobs SET error_message='YouTube processed the video but privacy does not match the requested setting. Review in YouTube Studio; do not re-upload.',updated_at=unixepoch() WHERE id=? AND status='processing'").bind(id).run();
   return;
  }
  const confirmed=await env.DB.prepare("UPDATE publish_jobs SET status='published',error_message=NULL,updated_at=unixepoch() WHERE id=? AND status='processing' AND provider_post_id=?").bind(id,job.provider_post_id).run();
  if(Number(confirmed.meta?.changes||0)===1)await updateProductionScheduleForPublishJob(env,id,"published");
  return;
 }
 if(["failed","rejected","deleted"].includes(uploadStatus)||processingStatus==="failed"||processingStatus==="rejected"){
  const reason=video.status?.rejectionReason||video.status?.failureReason||video.processingDetails?.processingFailureReason||uploadStatus||processingStatus||"unknown";
  await env.DB.prepare("UPDATE publish_jobs SET status='failed',error_message=?,updated_at=unixepoch() WHERE id=?")
   .bind("YouTube could not process this upload: "+String(reason).slice(0,400),id).run();
  await updateProductionScheduleForPublishJob(env,id,"failed","YouTube could not process this upload: "+String(reason).slice(0,400));
  return;
 }
 if(attempt<20){
  await env.JOBS.send({type:"check_youtube_status",job_id:id,attempt:attempt+1},{delaySeconds:30});
 }else{
  await env.DB.prepare("UPDATE publish_jobs SET error_message='YouTube is still processing this video. The upload was received; open the video in YouTube Studio and use Refresh status here later. Do not upload it again unless YouTube confirms the upload failed.',updated_at=unixepoch() WHERE id=?").bind(id).run();
 }
}

async function processTikTokStatusMessage(message,env) {
 const id=message.body?.job_id,attempt=Number(message.body?.attempt||1);
 const job=await env.DB.prepare("SELECT * FROM publish_jobs WHERE id=? AND platform='tiktok' AND status='processing'").bind(id).first();if(!job)return;
 const connection=await env.DB.prepare("SELECT * FROM social_connections WHERE id=? AND user_id=? AND status='active'").bind(job.connection_id,job.user_id).first();if(!connection)throw new Error("TikTok connection is no longer available.");
 const access=await getFreshSocialAccessToken(env,connection);
 const response=await fetch("https://open.tiktokapis.com/v2/post/publish/status/fetch/",{method:"POST",headers:{authorization:"Bearer "+access,"content-type":"application/json"},body:JSON.stringify({publish_id:job.provider_post_id})});
 const data=await response.json().catch(()=>({}));if(!response.ok||data.error?.code!=="ok")throw new Error(data.error?.message||"TikTok status check failed.");
 const state=data.data?.status||"";
 if(state==="PUBLISH_COMPLETE"){
  await env.DB.prepare("UPDATE publish_jobs SET status='published',provider_url=?,updated_at=unixepoch() WHERE id=?").bind(data.data?.share_url||null,id).run();
  await updateProductionScheduleForPublishJob(env,id,"published");
 }else if(state==="FAILED"){
  await env.DB.prepare("UPDATE publish_jobs SET status='failed',error_message=?,updated_at=unixepoch() WHERE id=?").bind(String(data.data?.fail_reason||"TikTok could not publish this video.").slice(0,700),id).run();
  await updateProductionScheduleForPublishJob(env,id,"failed",String(data.data?.fail_reason||"TikTok could not publish this video.").slice(0,700));
 }else if(attempt<20){
  await env.JOBS.send({type:"check_tiktok_status",job_id:id,attempt:attempt+1},{delaySeconds:30});
 }else{
  await env.DB.prepare("UPDATE publish_jobs SET error_message='TikTok is still processing. Refresh status or check the TikTok account.',updated_at=unixepoch() WHERE id=?").bind(id).run();
 }
}

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (method === "OPTIONS") return new Response(null, { status: 204 });

  if (path === "/health" && method === "GET") {
    let database = false;
    let storage = false;
    const queue = Boolean(env.JOBS && typeof env.JOBS.send === "function");
    try {
      await env.DB.prepare("SELECT 1 AS ok").first();
      database = true;
    } catch {}
    try {
      await env.MEDIA.list({ limit: 1 });
      storage = true;
    } catch {}
    const ok = database && storage && queue;
    return json({
      ok,
      service: "FacelessLab API",
      version: "0.9.0",
      checks: { database, storage, queue },
      timestamp: new Date().toISOString()
    }, ok ? 200 : 503);
  }

  if (path === "/" && method === "GET") {
    return json({
      name: env.APP_NAME || "FacelessLab",
      version: "0.8.0",
      endpoints: ["/health", "/api/auth/register", "/api/auth/login", "/api/auth/logout", "/api/me", "/api/projects", "/api/projects/:id/generate-script", "/api/projects/:id/script", "/api/projects/:id/generate-voice", "/api/projects/:id/voice", "/api/projects/:id/voice/audio", "/api/projects/:id/visuals", "/api/projects/:id/visuals/:generation_id/image", "/api/projects/:id/continue", "/api/projects/:id/subtitles"]
    });
  }

  if (path === "/api/auth/register" && method === "POST") {
    const body = await request.json().catch(() => null);
    const email = String(body?.email || "").trim().toLowerCase();
    const password = String(body?.password || "");
    const displayName = String(body?.display_name || "").trim().slice(0, 80);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ ok: false, error: "Enter a valid email address." }, 400);
    if (password.length < 8 || password.length > 128) return json({ ok: false, error: "Password must be 8–128 characters." }, 400);

    const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
    if (existing) return json({ ok: false, error: "An account with this email already exists." }, 409);

    const id = crypto.randomUUID();
    const { salt, hash } = await hashPassword(password);
    const passwordHash = `pbkdf2-sha256:100000:${salt}:${hash}`;
    const now = Math.floor(Date.now() / 1000);
    const token = randomToken();
    const tokenHash = await sha256(token);
    const expires = now + SESSION_DAYS * 86400;

    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id, email, password_hash, display_name) VALUES (?, ?, ?, ?)").bind(id, email, passwordHash, displayName || email.split("@")[0]),
      env.DB.prepare("INSERT INTO wallets (user_id, balance) VALUES (?, 0)").bind(id),
      env.DB.prepare("INSERT INTO user_sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)").bind(crypto.randomUUID(), id, tokenHash, expires)
    ]);
    const user = await env.DB.prepare("SELECT id, email, display_name, role FROM users WHERE id = ?").bind(id).first();
    return json({ ok: true, token, user: publicUser(user), expires_at: expires }, 201);
  }

  if (path === "/api/auth/login" && method === "POST") {
    const body = await request.json().catch(() => null);
    const email = String(body?.email || "").trim().toLowerCase();
    const password = String(body?.password || "");
    const user = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
    if (!user || user.status !== "active" || !user.password_hash) return json({ ok: false, error: "Invalid email or password." }, 401);

    const parts = user.password_hash.split(":");
    if (parts.length !== 4 || parts[0] !== "pbkdf2-sha256") return json({ ok: false, error: "Account password format is unsupported." }, 500);
    const derived = await hashPassword(password, parts[2]);
    if (derived.hash !== parts[3]) return json({ ok: false, error: "Invalid email or password." }, 401);

    const token = randomToken();
    const tokenHash = await sha256(token);
    const now = Math.floor(Date.now() / 1000);
    const expires = now + SESSION_DAYS * 86400;
    await env.DB.prepare("INSERT INTO user_sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)")
      .bind(crypto.randomUUID(), user.id, tokenHash, expires).run();
    return json({ ok: true, token, user: publicUser(user), expires_at: expires });
  }

  if (path === "/api/auth/logout" && method === "POST") {
    const auth = request.headers.get("authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (token) await env.DB.prepare("DELETE FROM user_sessions WHERE token_hash = ?").bind(await sha256(token)).run();
    return json({ ok: true });
  }

  const socialCallback=path.match(new RegExp("^/api/publishing/oauth/(youtube|tiktok)/callback$"));
  if(socialCallback&&method==="GET")return socialOAuthCallback(request,env,socialCallback[1]);

  if (path.startsWith("/api/")) {
    const user = await getUser(request, env);
    if (!user) return json({ ok: false, error: "Authentication required." }, 401);

    if (path.startsWith("/api/admin/")) {
      if (user.role !== "admin") return json({ ok: false, error: "Administrator access required." }, 403);

      // Account-wide read-only usage metrics. Keep each query independent so a missing
      // dataset or permission is reported as unavailable rather than counted as zero.
      if (path === "/api/admin/production-resource-audit" && method === "GET") {
        if (!env.CF_API_TOKEN) return json({ok:false,error:"Cloudflare audit token not configured."},503);
        const accountId="7fba808c5a694f2755dc45ab94cee505";
        const now=new Date(), end=now.toISOString(), day=end.slice(0,10), month=day.slice(0,7)+"-01";
        const headers={authorization:"Bearer "+env.CF_API_TOKEN,accept:"application/json"};
        async function readMetric(dataset,filter,selection){
          try {
            const query="query { viewer { accounts(filter:{accountTag:"+JSON.stringify(accountId)+"}) { "+dataset+"(limit:100,filter:"+filter+") { "+selection+" } } } }";
            const r=await fetch("https://api.cloudflare.com/client/v4/graphql",{method:"POST",headers:{...headers,"content-type":"application/json"},body:JSON.stringify({query}),signal:AbortSignal.timeout(12000)});
            const p=await r.json();
            const rows=p.data?.viewer?.accounts?.[0]?.[dataset];
            if(!r.ok||p.errors?.length||!Array.isArray(rows)||rows.length>=100)return {success:false,http_status:r.status,error:String(p.errors?.[0]?.message||"Metric unavailable or incomplete").slice(0,200)};
            return {success:true,rows};
          } catch(e){return {success:false,error:String(e?.message||e).slice(0,200)};}
        }
        async function readRest(endpoint){
          try {
            // Only the exact account-level R2 metrics endpoint may use the dedicated read-only credential.
            const restHeaders=endpoint==="/r2/metrics"&&env.CF_R2_METRICS_TOKEN?{authorization:"Bearer "+env.CF_R2_METRICS_TOKEN,accept:"application/json"}:headers;
            const r=await fetch("https://api.cloudflare.com/client/v4/accounts/"+accountId+endpoint,{headers:restHeaders,signal:AbortSignal.timeout(12000)});
            const p=await r.json();
            return r.ok&&p.success===true?{success:true,result:p.result}:{success:false,http_status:r.status,error:String(p.errors?.[0]?.message||"Unavailable").slice(0,200)};
          }catch(e){return {success:false,error:String(e?.message||e).slice(0,200)};}
        }
        const range=(date)=>"{datetime_geq:"+JSON.stringify(date+"T00:00:00Z")+",datetime_leq:"+JSON.stringify(end)+"}";
        const [r2,workers,d1,queues,storage]=await Promise.all([
          readMetric("r2OperationsAdaptiveGroups",range(month),"sum { requests }"),
          readMetric("workersInvocationsAdaptive",range(day),"sum { requests }"),
          readMetric("d1AnalyticsAdaptiveGroups","{date_geq:"+JSON.stringify(day)+",date_leq:"+JSON.stringify(day)+"}","sum { rowsRead rowsWritten }"),
          readMetric("queueMessageOperationsAdaptiveGroups",range(day),"sum { billableOperations }"),
          readRest("/r2/metrics")
        ]);
        // The separately authenticated account connector can supply a short-lived
        // read-only R2 metrics snapshot in the existing audit log. Never use an
        // old snapshot or infer missing storage classes as zero.
        let storageMetric=storage;
        if(storage.success!==true){
          const snapshot=await env.DB.prepare("SELECT details_json,created_at FROM admin_audit_logs WHERE action='facelesslab_r2_account_metrics_snapshot' AND created_at>=unixepoch()-4500 AND created_at<=unixepoch() ORDER BY created_at DESC LIMIT 1").first();
          if(snapshot){
            try{
              const data=JSON.parse(snapshot.details_json||"{}");
              if(data.source==="cloudflare_account_connector"&&data.account_id===accountId&&data.metrics&&data.checked_at&&Math.abs(Date.parse(data.checked_at)/1000-Number(snapshot.created_at))<=60){
                storageMetric={success:true,result:data.metrics,source:data.source,checked_at:data.checked_at};
              }
            }catch{}
          }
        }
        // An empty current-day result is not a verified zero. A nonempty
        // wider account-level observation can screen against the SAME daily
        // threshold conservatively, without inventing a daily count.
        let queueLookback=null;
        if(queues.success===true&&Array.isArray(queues.rows)&&queues.rows.length===0){
          const from=new Date(Date.parse(day+"T00:00:00Z")-6*86400000).toISOString();
          const metric=await readMetric("queueMessageOperationsAdaptiveGroups",range(from.slice(0,10)),"sum { billableOperations }");
          queueLookback={...metric,profile:"queue-reported-seven-day-v4",period_from:from,period_to:end,scope:"account",includes_current_utc_day:true};
        }
        return json({ok:true,checked_at:end,r2_month_operations:r2,workers_daily:workers,d1_daily:d1,queues_daily:queues,queues_lookback:queueLookback,r2_storage:storageMetric});
      }

      if (path === "/api/admin/cloudflare-billing" && method === "GET") {
        if (!env.CF_API_TOKEN) return json({ ok: false, error: "Cloudflare billing token is not configured." }, 503);
        const accountId = "7fba808c5a694f2755dc45ab94cee505";
        const headers = { authorization: "Bearer " + env.CF_API_TOKEN, accept: "application/json" };
        const requestBilling = async (endpoint) => {
          try {
            const response = await fetch("https://api.cloudflare.com/client/v4" + endpoint, {
              headers, signal: AbortSignal.timeout(12000)
            });
            const payload = await response.json().catch(() => ({}));
            return { http_status: response.status, success: response.ok && payload.success === true, result: payload.result ?? null,
              errors: (payload.errors || []).map(item => ({ code: item.code, message: String(item.message || "").slice(0, 180) })) };
          } catch (error) {
            return { http_status: 0, success: false, result: null, errors: [{ message: String(error.message || error).slice(0, 180) }] };
          }
        };
        const analyticsTodayUtc = new Date().toISOString().slice(0,10);
        const analyticsSevenDaysAgoUtc = new Date(Date.now()-6*86400000).toISOString().slice(0,10);
        const [credits, billable, aiAnalytics, subscriptions] = await Promise.all([
          requestBilling("/accounts/" + accountId + "/billing/credits"),
          requestBilling("/accounts/" + accountId + "/billable-usage"),
          fetchCloudflareAiAnalytics(env,analyticsSevenDaysAgoUtc,analyticsTodayUtc),
          requestBilling("/accounts/" + accountId + "/subscriptions")
        ]);
        const rows = Array.isArray(billable.result) ? billable.result : [];
        const services = {};
        let totalCost = 0;
        const records = rows.map((row, index) => {
          const serviceName = String(row.ServiceName || row.ServiceFamilyName || "Other").slice(0, 100);
          const family = String(row.ServiceFamilyName || serviceName).slice(0, 80);
          const rawCost = Number(row.BilledCost ?? row.EffectiveCost ?? row.ContractedCost ?? 0);
          const cost = Number.isFinite(rawCost) ? rawCost : 0;
          totalCost += cost;
          if (!services[family]) services[family] = { cost: 0, records: 0, services: {} };
          services[family].cost += cost;
          services[family].records += 1;
          if (!services[family].services[serviceName]) services[family].services[serviceName] = { cost: 0, records: 0 };
          services[family].services[serviceName].cost += cost;
          services[family].services[serviceName].records += 1;
          return {
            id: index + 1, service: serviceName, family,
            description: String(row.ChargeDescription || "").slice(0, 180),
            quantity: Number.isFinite(Number(row.ConsumedQuantity)) ? Number(row.ConsumedQuantity) : null,
            unit: String(row.ConsumedUnit || row.PricingUnit || "").slice(0, 40),
            pricing_quantity: Number.isFinite(Number(row.PricingQuantity)) ? Number(row.PricingQuantity) : null,
            pricing_unit: String(row.PricingUnit || "").slice(0, 40),
            metric_id: String(row.x_BillableMetricId || row.BillableMetricId || "").slice(0, 120),
            metric_name: String(row.x_BillableMetricName || row.BillableMetricName || "").slice(0, 140),
            cumulative_quantity: Number.isFinite(Number(row.CumulatedPricingQuantity)) ? Number(row.CumulatedPricingQuantity) : null,
            cumulative_cost: Number.isFinite(Number(row.CumulatedContractedCost)) ? Number(row.CumulatedContractedCost) : null,
            cost: Number(cost.toFixed(6)),
            currency: String(row.BillingCurrency || "USD").slice(0, 8),
            charge_start: row.ChargePeriodStart || null,
            charge_end: row.ChargePeriodEnd || null,
            billing_period: row.BillingPeriodStart || null
          };
        }).sort((a, b) => String(b.charge_start || "").localeCompare(String(a.charge_start || "")));
        const periods = records.map(row => row.charge_start).filter(Boolean).sort();
        const todayUtc = new Date().toISOString().slice(0, 10);
        const workersAiRecords = records.filter(row => (row.family + " " + row.service).toLowerCase().includes("workers ai"));
        const neuronRecords = records.filter(row => /neuron/i.test(row.unit + " " + row.metric_name + " " + row.description));
        const neuronTotal = neuronRecords.reduce((sum, row) => sum + Number(row.quantity || 0), 0);
        const neuronToday = neuronRecords.filter(row => String(row.charge_start || "").slice(0, 10) === todayUtc)
          .reduce((sum, row) => sum + Number(row.quantity || 0), 0);
        const dailyUsage = {};
        for (const row of records) {
          const day = String(row.charge_start || "").slice(0, 10);
          if (!day) continue;
          if (!dailyUsage[day]) dailyUsage[day] = { date: day, records: 0, cost: 0, quantity_by_unit: {} };
          dailyUsage[day].records++;
          dailyUsage[day].cost += Number(row.cost || 0);
          const unit = row.unit || "count";
          dailyUsage[day].quantity_by_unit[unit] = (dailyUsage[day].quantity_by_unit[unit] || 0) + Number(row.quantity || 0);
        }
        const credit = credits.result && typeof credits.result === "object" ? credits.result : null;
        const creditSummary = credit ? {
          eligible: credit.eligible === true,
          has_record: credit.has_record === true,
          confirmed_balance: Number.isFinite(Number(credit.confirmed_balance_cents)) ? Number(credit.confirmed_balance_cents) / 100 : null,
          original_amount: Number.isFinite(Number(credit.original_amount_cents)) ? Number(credit.original_amount_cents) / 100 : null,
          days_remaining: Number.isFinite(Number(credit.days_remaining)) ? Number(credit.days_remaining) : null,
          percent_consumed: Number.isFinite(Number(credit.percent_consumed)) ? Number(credit.percent_consumed) : null
        } : null;
        return json({
          ok: credits.success || billable.success,
          checked_at: new Date().toISOString(),
          credits: { success: credits.success, http_status: credits.http_status, result: credits.result, summary: creditSummary, errors: credits.errors },
          ai_analytics: aiAnalytics,
          subscriptions: { success: subscriptions.success, http_status: subscriptions.http_status, plans: Array.isArray(subscriptions.result) ? subscriptions.result.map(p => ({ name: String(p.rate_plan?.public_name || p.rate_plan?.id || "").slice(0,120), state: String(p.state || "").slice(0,40), price: typeof p.price === "number" ? p.price : null, currency: String(p.currency || "").slice(0,8) })) : [], errors: subscriptions.errors },
          billable_usage: {
            success: billable.success, http_status: billable.http_status,
            billing_period: rows[0]?.BillingPeriodStart || null,
            period_from: periods[0] || null, period_to: periods[periods.length - 1] || null,
            currency: rows[0]?.BillingCurrency || "USD",
            total_billed_cost: Number(totalCost.toFixed(6)), record_count: rows.length,
            cost_evidence: inspectBilledCostEvidence(billable.result),
            workers_ai_record_count: workersAiRecords.length,
            neuron_usage: {
              available: neuronRecords.length > 0,
              reported_total: neuronRecords.length ? Number(neuronTotal.toFixed(4)) : null,
              reported_today: neuronRecords.length ? Number(neuronToday.toFixed(4)) : null,
              unit: neuronRecords[0]?.unit || null,
              records: neuronRecords.length,
              freshness_note: "Cloudflare billable usage data is updated daily and is not a live Neurons meter."
            },
            daily_usage: Object.values(dailyUsage).sort((a,b) => a.date.localeCompare(b.date)).map(day => ({
              ...day, cost: Number(day.cost.toFixed(6))
            })),
            workers_ai_records: workersAiRecords,
            services: Object.entries(services).map(([name, value]) => ({
              name, cost: Number(value.cost.toFixed(6)), records: value.records,
              products: Object.entries(value.services).map(([product, item]) => ({ name: product, cost: Number(item.cost.toFixed(6)), records: item.records }))
            })).sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name)),
            records, errors: billable.errors
          }
        });
      }

      if(path==="/api/admin/command-center"&&method==="GET"){
        return json({ok:true,...await commandCenterSnapshot(env)});
      }
      if(path==="/api/admin/publishing/recovery-preview"&&method==="GET"){
        const now=Math.floor(Date.now()/1000);
        const result=await env.DB.prepare("SELECT id,platform,status,title,updated_at,CASE WHEN provider_post_id IS NOT NULL AND provider_post_id<>'' THEN 1 ELSE 0 END AS provider_known FROM publish_jobs WHERE status IN ('uploading','processing') AND updated_at<=? ORDER BY updated_at ASC LIMIT 51").bind(now-1800).all();
        if(!Array.isArray(result.results))return json({ok:false,error:"Recovery records unavailable."},503);
        const items=result.results.slice(0,50).map(r=>({...r,action:r.provider_known===1&&["youtube","tiktok"].includes(r.platform)?"status_check_only":"manual_provider_review"}));
        return json({ok:true,profile:"recovery-preview-v2",items,truncated:result.results.length>50,max_dispatch:5,checked_at:new Date(now*1000).toISOString(),note:"Read-only snapshot of stale upload and processing records. Known provider IDs can receive status-only checks; unknown outcomes must not be resubmitted. No upload or inference."});
      }
      if(path==="/api/admin/publishing/recover-status"&&method==="POST"){
        const queued=await recoverKnownPublishStatuses(env,Math.floor(Date.now()/1000));
        return json({ok:true,queued,status_only:true});
      }
      if(path==="/api/admin/publishing/health"&&method==="GET"){
        const rows=await env.DB.prepare("SELECT status,COUNT(*) AS count FROM publish_jobs GROUP BY status").all();
        const uncertain=await env.DB.prepare("SELECT COUNT(*) AS count FROM publish_jobs WHERE status='uploading' AND (provider_post_id IS NULL OR provider_post_id='')").first();
        const stalled=await env.DB.prepare("SELECT COUNT(*) AS count FROM publish_jobs WHERE status='queued' AND scheduled_at IS NULL AND updated_at<=unixepoch()-1800").first();
        return json({ok:true,pilot_deadline_protection:true,authorized_episode:authorizedSeriesEpisode(env),paused:env.PUBLISHING_PAUSED==="true",automatic_status_recovery:env.PUBLISH_STATUS_RECOVERY_ENABLED==="true",statuses:rows.results||[],unknown_uploads:Number(uncertain?.count||0),stalled_queue:Number(stalled?.count||0)});
      }
      if(path==="/api/admin/content-research"&&method==="POST"){
        const input=researchInput(await request.json().catch(()=>null));
        if(!input)return json({ok:false,error:"Use a 3–120 character query and a 7, 14 or 30 day window."},400);
        try{return json({ok:true,...await runPublicResearch(env,input)});}
        catch(error){return json({ok:false,error:String(error?.message||"Research failed.").slice(0,180)},error?.code==="RESEARCH_DISABLED"?503:error?.code==="RESEARCH_BUDGET_STOP"?429:502);}
      }

      if (path === "/api/admin/ai-providers" && method === "GET") {
        const date=new Date().toISOString().slice(0,10);
        const usage=await env.DB.prepare("SELECT requests,reserved_completion_tokens FROM ai_text_daily_budget WHERE utc_date=?").bind(date).first();
        return json({ok:true,providers:await providerSnapshot(env),policy:"explicit-groq-endpoint and verified configuration model allowlist; fallback disabled unless enabled",health_scope:"D1-persistent observed requests; no live inference probe",budget:{utc_date:date,requests:usage?.requests||0,request_cap:TEXT_DAILY_REQUEST_CAP,reserved_completion_tokens:usage?.reserved_completion_tokens||0,completion_token_cap:TEXT_DAILY_COMPLETION_CAP},billing_note:"Local request and completion-token reservations are not a provider billing guarantee. Verify account plan and input-token usage separately."});
      }

      if (path === "/api/admin/ai-usage-settings" && method === "POST") {
        const body = await request.json().catch(() => null);
        const limit = Number(body?.daily_request_limit);
        if (!Number.isSafeInteger(limit) || (limit !== 0 && (limit < 5 || limit > 500))) {
          return json({ok:false,error:"Daily non-admin member Workers AI request cap must be 0 (disabled) or a whole number from 5 to 500."},400);
        }
        await env.DB.prepare("INSERT INTO ai_usage_settings (id,daily_request_limit,warning_percent,updated_at) VALUES ('global',?,?,unixepoch()) ON CONFLICT(id) DO UPDATE SET daily_request_limit=excluded.daily_request_limit,warning_percent=excluded.warning_percent,updated_at=unixepoch()")
          .bind(limit,80).run();
        await env.DB.prepare("INSERT INTO admin_audit_logs (id,actor_id,action,details_json) VALUES (?,?,?,?)")
          .bind(crypto.randomUUID(),user.id,"ai_usage_safety_cap",JSON.stringify({daily_request_limit:limit,warning_percent:80})).run();
        return json({ok:true,settings:await readAIUsageSettings(env)});
      }

      if (path === "/api/admin/ai-usage" && method === "GET") {
        const period = String(url.searchParams.get("period") || "30d");
        const periodSeconds = period === "7d" ? 7 * 86400 : period === "90d" ? 90 * 86400 : period === "all" ? 0 : 30 * 86400;
        const since = periodSeconds ? Math.floor(Date.now() / 1000) - periodSeconds : 0;
        const q = String(url.searchParams.get("q") || "").trim().slice(0, 100).toLowerCase();
        const [totals, members, models, recent] = await Promise.all([
          env.DB.prepare(`
            SELECT COUNT(*) AS total_jobs,
              SUM(CASE WHEN stage IN ('voice','visuals','character_reference','subtitles') THEN 1 ELSE 0 END) AS cloudflare_ai_jobs,
              SUM(CASE WHEN stage='script' THEN 1 ELSE 0 END) AS external_script_jobs,
              SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed_jobs,
              SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed_jobs,
              SUM(CASE WHEN status IN ('queued','processing') THEN 1 ELSE 0 END) AS pending_jobs,
              SUM(CASE WHEN stage='voice' THEN COALESCE(CAST(json_extract(input_json,'$.characters') AS INTEGER),CAST(json_extract(output_json,'$.source_characters') AS INTEGER),0) ELSE 0 END) AS tts_characters,
              SUM(CASE WHEN stage='visuals' THEN 1 ELSE 0 END) AS scene_image_jobs,
              SUM(CASE WHEN stage='character_reference' THEN 1 ELSE 0 END) AS character_image_jobs,
              SUM(CASE WHEN stage='subtitles' THEN COALESCE(CAST(json_extract(input_json,'$.audio_bytes') AS INTEGER),0) ELSE 0 END) AS subtitle_audio_bytes,
              COUNT(DISTINCT user_id) AS active_users
            FROM generations WHERE created_at >= ?
          `).bind(since).first(),
          env.DB.prepare(`
            SELECT u.id,u.email,u.display_name,u.role,u.status,u.created_at,
              COUNT(g.id) AS total_jobs,
              SUM(CASE WHEN g.stage='script' THEN 1 ELSE 0 END) AS script_jobs,
              SUM(CASE WHEN g.stage='voice' THEN 1 ELSE 0 END) AS voice_jobs,
              SUM(CASE WHEN g.stage='visuals' THEN 1 ELSE 0 END) AS scene_image_jobs,
              SUM(CASE WHEN g.stage='character_reference' THEN 1 ELSE 0 END) AS character_image_jobs,
              SUM(CASE WHEN g.stage='subtitles' THEN 1 ELSE 0 END) AS subtitle_jobs,
              SUM(CASE WHEN g.stage IN ('voice','visuals','character_reference','subtitles') THEN 1 ELSE 0 END) AS cloudflare_ai_jobs,
              SUM(CASE WHEN g.status='failed' THEN 1 ELSE 0 END) AS failed_jobs,
              SUM(CASE WHEN g.stage='voice' THEN COALESCE(CAST(json_extract(g.input_json,'$.characters') AS INTEGER),CAST(json_extract(g.output_json,'$.source_characters') AS INTEGER),0) ELSE 0 END) AS tts_characters,
              SUM(CASE WHEN g.stage='subtitles' THEN COALESCE(CAST(json_extract(g.input_json,'$.audio_bytes') AS INTEGER),0) ELSE 0 END) AS subtitle_audio_bytes,
              MAX(g.created_at) AS last_activity
            FROM users u JOIN generations g ON g.user_id=u.id
            WHERE g.created_at >= ? AND (?='' OR lower(u.email) LIKE '%'||?||'%' OR lower(COALESCE(u.display_name,'')) LIKE '%'||?||'%')
            GROUP BY u.id
            ORDER BY total_jobs DESC, last_activity DESC LIMIT 100
          `).bind(since,q,q,q).all(),
          env.DB.prepare(`
            SELECT stage,
              CASE WHEN stage='script' THEN COALESCE(json_extract(output_json,'$._model'),'External API model not recorded')
                   ELSE COALESCE(json_extract(output_json,'$.model'),json_extract(input_json,'$.model'),'Model not recorded') END AS model,
              COUNT(*) AS jobs,
              SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed,
              SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed
            FROM generations WHERE created_at >= ?
            GROUP BY stage,model ORDER BY jobs DESC,stage,model LIMIT 30
          `).bind(since).all(),
          env.DB.prepare(`
            SELECT g.id,g.stage,g.status,g.created_at,p.title AS project_title,
              u.email,u.display_name,u.role,
              CASE WHEN g.stage='script' THEN COALESCE(json_extract(g.output_json,'$._model'),'External API model not recorded')
                   ELSE COALESCE(json_extract(g.output_json,'$.model'),json_extract(g.input_json,'$.model'),'Model not recorded') END AS model
            FROM generations g
            JOIN users u ON u.id=g.user_id
            LEFT JOIN projects p ON p.id=g.project_id
            WHERE g.created_at >= ?
            ORDER BY g.created_at DESC LIMIT 15
          `).bind(since).all()
        ]);

        const usageSettings = await readAIUsageSettings(env);
        const nowUtc = Math.floor(Date.now() / 1000);
        const utcDayStart = Math.floor(nowUtc / 86400) * 86400;
        const [todayTotals, todayStages, dailyHistory, recentInferences, dailyCounter] = await Promise.all([
          env.DB.prepare(
            "SELECT COUNT(*) AS requests," +
            "SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed," +
            "SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed," +
            "SUM(CASE WHEN status='processing' THEN 1 ELSE 0 END) AS processing," +
            "SUM(COALESCE(neurons,0)) AS reported_neurons," +
            "SUM(CASE WHEN neurons IS NOT NULL THEN 1 ELSE 0 END) AS neuron_records," +
            "SUM(COALESCE(prompt_tokens,0)) AS prompt_tokens," +
            "SUM(COALESCE(completion_tokens,0)) AS completion_tokens," +
            "SUM(COALESCE(input_characters,0)) AS input_characters," +
            "SUM(COALESCE(input_bytes,0)) AS input_bytes," +
            "SUM(COALESCE(output_bytes,0)) AS output_bytes FROM (" +
            "SELECT status,neurons,prompt_tokens,completion_tokens,input_characters,input_bytes,output_bytes " +
            "FROM ai_inference_events WHERE created_at>=? " +
            "UNION ALL SELECT status,NULL,NULL,NULL," +
            "COALESCE(CAST(json_extract(input_json,'$.characters') AS INTEGER),0)," +
            "COALESCE(CAST(json_extract(input_json,'$.audio_bytes') AS INTEGER),0)," +
            "COALESCE(CAST(json_extract(output_json,'$.bytes') AS INTEGER),0) " +
            "FROM generations g WHERE g.created_at>=? " +
            "AND g.stage IN ('voice','visuals','character_reference','subtitles') " +
            "AND NOT EXISTS (SELECT 1 FROM ai_inference_events e WHERE e.generation_id=g.id))"
          ).bind(utcDayStart,utcDayStart).first(),
          env.DB.prepare(
            "SELECT stage,model,COUNT(*) AS requests," +
            "SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed," +
            "SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed," +
            "SUM(COALESCE(prompt_tokens,0)) AS prompt_tokens," +
            "SUM(COALESCE(completion_tokens,0)) AS completion_tokens," +
            "SUM(COALESCE(input_characters,0)) AS input_characters," +
            "SUM(COALESCE(input_bytes,0)) AS input_bytes," +
            "SUM(COALESCE(output_bytes,0)) AS output_bytes," +
            "SUM(COALESCE(neurons,0)) AS reported_neurons,AVG(duration_ms) AS avg_duration_ms FROM (" +
            "SELECT stage,model,status,prompt_tokens,completion_tokens,input_characters,input_bytes,output_bytes,neurons,duration_ms " +
            "FROM ai_inference_events WHERE created_at>=? " +
            "UNION ALL SELECT g.stage," +
            "COALESCE(json_extract(g.output_json,'$.model'),json_extract(g.input_json,'$.model'),'Model not recorded')," +
            "g.status,NULL,NULL," +
            "COALESCE(CAST(json_extract(g.input_json,'$.characters') AS INTEGER),0)," +
            "COALESCE(CAST(json_extract(g.input_json,'$.audio_bytes') AS INTEGER),0)," +
            "COALESCE(CAST(json_extract(g.output_json,'$.bytes') AS INTEGER),0),NULL,NULL " +
            "FROM generations g WHERE g.created_at>=? " +
            "AND g.stage IN ('voice','visuals','character_reference','subtitles') " +
            "AND NOT EXISTS (SELECT 1 FROM ai_inference_events e WHERE e.generation_id=g.id)) " +
            "GROUP BY stage,model ORDER BY requests DESC,stage,model"
          ).bind(utcDayStart,utcDayStart).all(),
          env.DB.prepare(
            "SELECT date(created_at,'unixepoch') AS day,stage,COUNT(*) AS requests FROM (" +
            "SELECT created_at,stage FROM ai_inference_events WHERE created_at>=? " +
            "UNION ALL SELECT g.created_at,g.stage FROM generations g WHERE g.created_at>=? " +
            "AND g.stage IN ('voice','visuals','character_reference','subtitles') " +
            "AND NOT EXISTS (SELECT 1 FROM ai_inference_events e WHERE e.generation_id=g.id)) " +
            "GROUP BY day,stage ORDER BY day,stage"
          ).bind(nowUtc-7*86400,nowUtc-7*86400).all(),
          env.DB.prepare(
            "SELECT e.id,e.stage,e.model,e.status,e.created_at,e.duration_ms,e.input_characters,e.input_bytes," +
            "e.output_bytes,e.prompt_tokens,e.completion_tokens,e.neurons,u.email,u.display_name,p.title AS project_title " +
            "FROM ai_inference_events e JOIN users u ON u.id=e.user_id " +
            "LEFT JOIN projects p ON p.id=e.project_id WHERE e.created_at>=? " +
            "ORDER BY e.created_at DESC LIMIT 25"
          ).bind(utcDayStart).all(),
          env.DB.prepare("SELECT analytics_requests,pending_requests,analytics_neurons,member_requests,faceless_requests,tts_characters FROM ai_usage_daily_counters WHERE utc_date=?")
            .bind(new Date().toISOString().slice(0,10)).first()
        ]);
        const n = value => Number(value || 0);
        return json({
          ok: true, period, since,
          totals: {
            total_jobs:n(totals?.total_jobs),cloudflare_ai_jobs:n(totals?.cloudflare_ai_jobs),
            external_script_jobs:n(totals?.external_script_jobs),failed_jobs:n(totals?.failed_jobs),
            completed_jobs:n(totals?.completed_jobs),pending_jobs:n(totals?.pending_jobs),
            tts_characters:n(totals?.tts_characters),scene_image_jobs:n(totals?.scene_image_jobs),
            character_image_jobs:n(totals?.character_image_jobs),subtitle_audio_bytes:n(totals?.subtitle_audio_bytes),
            active_users:n(totals?.active_users)
          },
          members: members.results || [],
          models: models.results || [],
          recent: recent.results || [],
          settings: usageSettings,
          today: {
            utc_day_start: utcDayStart,
            requests: n(todayTotals?.requests),
            guard_requests: n(dailyCounter?.member_requests),
            guard_neurons: n(dailyCounter?.analytics_neurons),
            conservative_tts_reserved_neurons: Math.ceil(n(dailyCounter?.tts_characters)*FACELESSLAB_TTS_NEURONS_PER_CHARACTER),
            conservative_guard_neurons: Math.ceil(n(dailyCounter?.analytics_neurons)+n(dailyCounter?.tts_characters)*FACELESSLAB_TTS_NEURONS_PER_CHARACTER),
            faceless_requests: n(dailyCounter?.faceless_requests),
            faceless_request_cap: FACELESSLAB_DAILY_AI_REQUEST_LIMIT,
            tts_characters: n(dailyCounter?.tts_characters),
            tts_character_cap: FACELESSLAB_DAILY_TTS_CHARACTER_LIMIT,
            neuron_soft_stop: FACELESSLAB_ACCOUNT_NEURON_SOFT_STOP,
            completed: n(todayTotals?.completed),
            failed: n(todayTotals?.failed),
            processing: n(todayTotals?.processing),
            reported_neurons: n(todayTotals?.neuron_records) ? n(todayTotals?.reported_neurons) : null,
            neuron_records: n(todayTotals?.neuron_records),
            prompt_tokens: n(todayTotals?.prompt_tokens),
            completion_tokens: n(todayTotals?.completion_tokens),
            input_characters: n(todayTotals?.input_characters),
            input_bytes: n(todayTotals?.input_bytes),
            output_bytes: n(todayTotals?.output_bytes),
            cap: usageSettings.daily_request_limit,
            warning_at: usageSettings.daily_request_limit ? Math.ceil(usageSettings.daily_request_limit * usageSettings.warning_percent / 100) : null
          },
          today_by_model: todayStages.results || [],
          last_7_days: dailyHistory.results || [],
          recent_inferences: recentInferences.results || [],
          accounting_note: "FacelessLab atomically reserves daily model calls and TTS characters. The 8,000-Neuron guard conservatively adds all local TTS reservations to account Analytics (possible double counting). Non-TTS inference costs and other projects may not yet appear in Analytics. Exact USD charges remain account-level billing data."
        });
      }

      if (path === "/api/admin/overview" && method === "GET") {
        const [members, activeMembers, suspendedMembers, projects, generations, publishJobs, points] = await Promise.all([
          env.DB.prepare("SELECT COUNT(*) AS count FROM users").first(),
          env.DB.prepare("SELECT COUNT(*) AS count FROM users WHERE status='active'").first(),
          env.DB.prepare("SELECT COUNT(*) AS count FROM users WHERE status='suspended'").first(),
          env.DB.prepare("SELECT COUNT(*) AS count FROM projects").first(),
          env.DB.prepare("SELECT COUNT(*) AS count FROM generations").first(),
          env.DB.prepare("SELECT COUNT(*) AS count FROM publish_jobs").first(),
          env.DB.prepare("SELECT COALESCE(SUM(balance),0) AS total FROM wallets").first()
        ]);
        const audit = await env.DB.prepare(
          "SELECT a.id,a.action,a.details_json,a.created_at,u.email AS target_email,actor.email AS actor_email FROM admin_audit_logs a LEFT JOIN users u ON u.id=a.target_user_id LEFT JOIN users actor ON actor.id=a.actor_id ORDER BY a.created_at DESC LIMIT 8"
        ).all();
        return json({ ok: true, stats: {
          members: Number(members?.count || 0), active_members: Number(activeMembers?.count || 0),
          suspended_members: Number(suspendedMembers?.count || 0), projects: Number(projects?.count || 0),
          generations: Number(generations?.count || 0), publish_jobs: Number(publishJobs?.count || 0),
          points_in_circulation: Number(points?.total || 0)
        }, audit: audit.results || [] });
      }

      if (path === "/api/admin/users" && method === "GET") {
        const q = String(url.searchParams.get("q") || "").trim().slice(0, 100);
        const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") || 25)));
        const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));
        const result = await env.DB.prepare(
          "SELECT u.id,u.email,u.display_name,u.role,u.status,u.created_at,COALESCE(w.balance,0) AS points,(SELECT COUNT(*) FROM projects p WHERE p.user_id=u.id) AS project_count,(SELECT COUNT(*) FROM generations g WHERE g.user_id=u.id) AS generation_count,(SELECT COUNT(*) FROM publish_jobs j WHERE j.user_id=u.id) AS publish_count FROM users u LEFT JOIN wallets w ON w.user_id=u.id WHERE (?='' OR lower(u.email) LIKE '%'||lower(?)||'%' OR lower(COALESCE(u.display_name,'')) LIKE '%'||lower(?)||'%') ORDER BY u.created_at DESC LIMIT ? OFFSET ?"
        ).bind(q, q, q, limit, offset).all();
        const count = await env.DB.prepare(
          "SELECT COUNT(*) AS count FROM users WHERE (?='' OR lower(email) LIKE '%'||lower(?)||'%' OR lower(COALESCE(display_name,'')) LIKE '%'||lower(?)||'%')"
        ).bind(q, q, q).first();
        return json({ ok: true, users: result.results || [], total: Number(count?.count || 0), limit, offset });
      }

      const statusMatch = path.match(/^\/api\/admin\/users\/([a-f0-9-]+)\/status$/i);
      if (statusMatch && method === "POST") {
        const targetId = statusMatch[1];
        const body = await request.json().catch(() => null);
        const status = String(body?.status || "");
        if (!["active", "suspended"].includes(status)) return json({ ok: false, error: "Choose active or suspended status." }, 400);
        if (targetId === user.id && status === "suspended") return json({ ok: false, error: "You cannot suspend your own administrator account." }, 400);
        const target = await env.DB.prepare("SELECT id,email,role,status FROM users WHERE id=?").bind(targetId).first();
        if (!target) return json({ ok: false, error: "Member not found." }, 404);
        if (target.role === "admin" && target.status === "active" && status === "suspended") {
          const admins = await env.DB.prepare("SELECT COUNT(*) AS count FROM users WHERE role='admin' AND status='active'").first();
          if (Number(admins?.count || 0) <= 1) return json({ ok: false, error: "The last active administrator cannot be suspended." }, 409);
        }
        await env.DB.prepare("UPDATE users SET status=?,updated_at=unixepoch() WHERE id=?").bind(status,targetId).run();
        await env.DB.prepare("INSERT INTO admin_audit_logs (id,actor_id,target_user_id,action,details_json) VALUES (?,?,?,?,?)")
          .bind(crypto.randomUUID(),user.id,targetId,"member_status",JSON.stringify({status,previous_status:target.status})).run();
        return json({ok:true,message:status==="active"?"Member account activated.":"Member account suspended.",status});
      }

      const pointsMatch = path.match(/^\/api\/admin\/users\/([a-f0-9-]+)\/points$/i);
      if (pointsMatch && method === "POST") {
        const targetId = pointsMatch[1];
        const body = await request.json().catch(() => null);
        const delta = Number(body?.delta);
        const description = String(body?.description || "Manual admin adjustment").trim().slice(0,160);
        if (!Number.isSafeInteger(delta) || delta === 0 || Math.abs(delta) > 100000) return json({ok:false,error:"Points adjustment must be a non-zero whole number between -100,000 and 100,000."},400);
        const target = await env.DB.prepare("SELECT id,email FROM users WHERE id=?").bind(targetId).first();
        if (!target) return json({ok:false,error:"Member not found."},404);
        await env.DB.prepare("INSERT OR IGNORE INTO wallets (user_id,balance) VALUES (?,0)").bind(targetId).run();
        const update = await env.DB.prepare("UPDATE wallets SET balance=balance+?,updated_at=unixepoch() WHERE user_id=? AND balance+?>=0")
          .bind(delta,targetId,delta).run();
        if (Number(update.meta?.changes || 0) !== 1) return json({ok:false,error:"Adjustment would make the member's points balance negative."},409);
        const transactionId=crypto.randomUUID();
        const auditDescription=description+" (by "+user.email+")";
        await env.DB.prepare("INSERT INTO point_transactions (id,user_id,amount,type,description,reference_id) VALUES (?,?,?,'adjustment',?,?)")
          .bind(transactionId,targetId,delta,auditDescription,"admin:"+user.id).run();
        await env.DB.prepare("INSERT INTO admin_audit_logs (id,actor_id,target_user_id,action,details_json) VALUES (?,?,?,?,?)")
          .bind(crypto.randomUUID(),user.id,targetId,"points_adjustment",JSON.stringify({delta,description})).run();
        const wallet=await env.DB.prepare("SELECT balance FROM wallets WHERE user_id=?").bind(targetId).first();
        return json({ok:true,message:"Member points updated.",balance:Number(wallet?.balance||0),delta});
      }
      return json({ok:false,error:"Admin endpoint not found."},404);
    }
    if (path === "/api/profile/avatar" && method === "POST") {
      if (!env.MEDIA) return json({ ok: false, error: "Profile image storage is not configured." }, 503);
      const contentType = (request.headers.get("content-type") || "").split(";")[0].toLowerCase();
      const allowedTypes = ["image/jpeg", "image/png", "image/webp"];
      if (!allowedTypes.includes(contentType)) return json({ ok: false, error: "Choose a JPG, PNG, or WebP image." }, 415);
      const bytes = await request.arrayBuffer();
      if (!bytes.byteLength || bytes.byteLength > 2 * 1024 * 1024) return json({ ok: false, error: "Profile images must be smaller than 2 MB." }, 413);
      const signature = new Uint8Array(bytes.slice(0, 12));
      const valid = contentType === "image/jpeg"
        ? signature[0] === 0xff && signature[1] === 0xd8 && signature[2] === 0xff
        : contentType === "image/png"
          ? signature[0] === 0x89 && signature[1] === 0x50 && signature[2] === 0x4e && signature[3] === 0x47
          : signature[0] === 0x52 && signature[1] === 0x49 && signature[2] === 0x46 && signature[3] === 0x46 && signature[8] === 0x57 && signature[9] === 0x45 && signature[10] === 0x42 && signature[11] === 0x50;
      if (!valid) return json({ ok: false, error: "The selected file is not a valid image of that type." }, 415);
      await env.MEDIA.put("avatars/" + user.id + "/profile", bytes, { httpMetadata: { contentType, cacheControl: "private, max-age=3600" } });
      return json({ ok: true, message: "Profile photo updated." });
    }
    if (path === "/api/profile/avatar" && method === "GET") {
      if (!env.MEDIA) return json({ ok: false, error: "Profile image storage is not configured." }, 503);
      const object = await env.MEDIA.get("avatars/" + user.id + "/profile");
      if (!object) return json({ ok: false, error: "No profile photo uploaded." }, 404);
      const headers = new Headers();
      object.writeHttpMetadata(headers);
      headers.set("cache-control", "private, no-store");
      headers.set("x-content-type-options", "nosniff");
      return new Response(object.body, { headers });
    }
    if (path === "/api/profile/avatar" && method === "DELETE") {
      if (!env.MEDIA) return json({ ok: false, error: "Profile image storage is not configured." }, 503);
      await env.MEDIA.delete("avatars/" + user.id + "/profile");
      return json({ ok: true, message: "Profile photo removed." });
    }

    if (path === "/api/profile/password" && method === "POST") {
      const body = await request.json().catch(() => null);
      const currentPassword = String(body?.current_password || "");
      const newPassword = String(body?.new_password || "");
      if (!currentPassword || newPassword.length < 8 || newPassword.length > 128) {
        return json({ ok: false, error: "Enter your current password and a new password of 8–128 characters." }, 400);
      }
      const account = await env.DB.prepare("SELECT password_hash FROM users WHERE id = ?").bind(user.id).first();
      if (!account?.password_hash) return json({ ok: false, error: "Password credentials are unavailable for this account." }, 400);
      const parts = account.password_hash.split(":");
      if (parts.length !== 4 || parts[0] !== "pbkdf2-sha256") return json({ ok: false, error: "Account password format is unsupported." }, 500);
      const verified = await hashPassword(currentPassword, parts[2]);
      if (verified.hash !== parts[3]) return json({ ok: false, error: "Current password is incorrect." }, 401);
      const next = await hashPassword(newPassword);
      const passwordHash = `pbkdf2-sha256:100000:${next.salt}:${next.hash}`;
      await env.DB.prepare("UPDATE users SET password_hash = ?, updated_at = unixepoch() WHERE id = ?").bind(passwordHash, user.id).run();
      const auth = request.headers.get("authorization") || "";
      const currentToken = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      const currentTokenHash = currentToken ? await sha256(currentToken) : "";
      await env.DB.prepare("DELETE FROM user_sessions WHERE user_id = ? AND token_hash != ?").bind(user.id, currentTokenHash).run();
      return json({ ok: true, message: "Password changed. Other sessions have been signed out." });
    }

    if (path === "/api/profile" && method === "POST") {
      const body = await request.json().catch(() => null);
      const displayName = String(body?.display_name || "").trim();
      if (!displayName) return json({ ok: false, error: "Display name cannot be empty." }, 400);
      if (displayName.length > 80) return json({ ok: false, error: "Display name must be 80 characters or fewer." }, 400);
      await env.DB.prepare("UPDATE users SET display_name = ? WHERE id = ?").bind(displayName, user.id).run();
      const updated = await env.DB.prepare("SELECT id, email, display_name, role FROM users WHERE id = ?").bind(user.id).first();
      return json({ ok: true, user: publicUser(updated) });
    }

    if(path==="/api/publishing/connections"&&method==="GET"){
      const rows=await env.DB.prepare("SELECT id,platform,platform_user_id,display_name,status,scopes,access_token_expires_at,created_at FROM social_connections WHERE user_id=? ORDER BY platform").bind(user.id).all();
      return json({ok:true,connections:rows.results||[],configured:{youtube:Boolean(env.YOUTUBE_CLIENT_ID&&env.YOUTUBE_CLIENT_SECRET),tiktok:Boolean(env.TIKTOK_CLIENT_KEY&&env.TIKTOK_CLIENT_SECRET),encryption:Boolean(env.PUBLISH_TOKEN_ENCRYPTION_KEY)}});
    }
    if(path==="/api/publishing/channel-summary"&&method==="GET"){
      const connections=await env.DB.prepare("SELECT id,platform,display_name,platform_user_id,status FROM social_connections WHERE user_id=? ORDER BY platform,display_name").bind(user.id).all();
      const jobs=await env.DB.prepare("SELECT connection_id,status,COUNT(*) AS count FROM publish_jobs WHERE user_id=? GROUP BY connection_id,status").bind(user.id).all();
      const schedules=await env.DB.prepare("SELECT connection_id,status,COUNT(*) AS count FROM production_schedules WHERE user_id=? GROUP BY connection_id,status").bind(user.id).all();
      const summaries=(connections.results||[]).map(c=>({...c,jobs:(jobs.results||[]).filter(j=>j.connection_id===c.id),schedules:(schedules.results||[]).filter(j=>j.connection_id===c.id)}));
      if(!Array.isArray(connections.results)||!Array.isArray(jobs.results)||!Array.isArray(schedules.results))return json({ok:false,error:"Channel records unavailable."},503);
      const ids=new Set(summaries.map(c=>c.id));
      const unassigned=rows=>rows.filter(r=>!r.connection_id||!ids.has(r.connection_id)).map(r=>({status:r.status,count:r.count}));
      return json({ok:true,profile:"channel-summary-v2",channels:summaries,unassigned_jobs:unassigned(jobs.results),unassigned_schedules:unassigned(schedules.results),budget_scope:"shared account-level guards; no additional channel allowance",checked_at:new Date().toISOString()});
    }
    if(path==="/api/production/schedules"&&method==="GET"){
      const rows=await env.DB.prepare(
        "SELECT s.id,s.connection_id,s.topic,s.style,s.duration_seconds,s.platform,s.privacy,s.production_at,s.publish_at,s.review_required,s.status,s.project_id,s.publish_job_id,s.backup_id,s.error_message,s.created_at,s.updated_at,p.title AS project_title,j.status AS publish_status,j.provider_url FROM production_schedules s LEFT JOIN projects p ON p.id=s.project_id LEFT JOIN publish_jobs j ON j.id=s.publish_job_id WHERE s.user_id=? ORDER BY s.production_at DESC LIMIT 60"
      ).bind(user.id).all();
      return json({ok:true,schedules:rows.results||[]});
    }
    if(path==="/api/production/schedules"&&method==="POST"){
      const body=await request.json().catch(()=>null);
      const topic=String(body?.topic||"").trim();
      const style=String(body?.style||"storytelling");
      const duration=Number(body?.duration_seconds||45);
      const platform=String(body?.platform||"youtube");
      const privacy=String(body?.privacy||"private");
      const productionAt=Math.floor(Date.parse(String(body?.production_at||""))/1000);
      const publishAt=Math.floor(Date.parse(String(body?.publish_at||""))/1000);
      const now=Math.floor(Date.now()/1000);
      const styles=["storytelling","anime","educational","toplist","motivation","news"];
      if(topic.length<5||topic.length>2000)return json({ok:false,error:"Topic must be between 5 and 2,000 characters."},400);
      if(!styles.includes(style)||![30,45,60].includes(duration))return json({ok:false,error:"Choose a supported video style and duration."},400);
      if(!["youtube","tiktok"].includes(platform)||!["private","unlisted","public"].includes(privacy))return json({ok:false,error:"Unsupported publishing platform or visibility."},400);
      if(!Number.isFinite(productionAt)||productionAt<=now)return json({ok:false,error:"Choose a future production start time."},400);
      if(!Number.isFinite(publishAt)||publishAt<productionAt)return json({ok:false,error:"The upload time must be the same as or later than production start."},400);
      const selected=await selectSocialConnection(env,user.id,platform,body?.connection_id);
      const connection=selected.connection;
      if(!connection)return json({ok:false,error:selected.error},409);
      if(!connection)return json({ok:false,error:"Connect your "+platform+" account before scheduling production."},409);
      const id=crypto.randomUUID(),reviewRequired=body?.review_required===false?0:1;
      await env.DB.prepare("INSERT INTO production_schedules (id,user_id,connection_id,topic,style,duration_seconds,platform,privacy,production_at,publish_at,review_required,status) VALUES (?,?,?,?,?,?,?,?,?,?,?,'scheduled')")
        .bind(id,user.id,connection.id,topic,style,duration,platform,privacy,productionAt,publishAt,reviewRequired).run();
      try{
        await env.JOBS.send({type:"scheduled_dispatch",kind:"production",schedule_id:id,due_at:productionAt},{delaySeconds:Math.min(72000,Math.max(1,productionAt-now))});
      }catch(error){
        const detail=String(error?.message||error).slice(0,350);
        await env.DB.prepare("UPDATE production_schedules SET status='failed',error_message=?,updated_at=unixepoch() WHERE id=?").bind(detail,id).run();
        return json({ok:false,error:"The schedule was saved but could not be added to the background queue: "+detail},503);
      }
      return json({ok:true,schedule:{id,topic,style,duration_seconds:duration,platform,privacy,production_at:productionAt,publish_at:publishAt,review_required:reviewRequired,status:"scheduled"}},201);
    }
    const productionScheduleMatch=path.match(/^\/api\/production\/schedules\/([a-f0-9-]+)(?:\/(progress|rendered|approve))?$/i);
    if(productionScheduleMatch){
      const id=productionScheduleMatch[1],action=productionScheduleMatch[2]||"";
      if(method==="DELETE"&&!action){
        await env.DB.prepare("UPDATE production_schedules SET status='cancelled',updated_at=unixepoch() WHERE id=? AND user_id=? AND status='scheduled'").bind(id,user.id).run();
        return json({ok:true});
      }
      if(method!=="POST")return json({ok:false,error:"Method not allowed."},405);
      const schedule=await env.DB.prepare("SELECT * FROM production_schedules WHERE id=? AND user_id=?").bind(id,user.id).first();
      if(!schedule)return json({ok:false,error:"Production schedule not found."},404);
      if(action==="progress"){
        const body=await request.json().catch(()=>({})),next=String(body?.status||"");
        if(!["producing","rendering","failed"].includes(next))return json({ok:false,error:"Unsupported production status."},400);
        const detail=String(body?.error||"").slice(0,500)||null;
        const update=await env.DB.prepare("UPDATE production_schedules SET status=?,error_message=?,updated_at=unixepoch() WHERE id=? AND user_id=? AND status IN ('script_queued','producing','rendering')")
          .bind(next,detail,id,user.id).run();
        if(Number(update.meta?.changes||0)!==1)return json({ok:false,error:"This schedule is no longer in an active production state."},409);
        if(schedule.project_id)await env.DB.prepare("UPDATE projects SET status=?,updated_at=unixepoch() WHERE id=? AND user_id=?").bind(next==="failed"?"failed":"processing",schedule.project_id,user.id).run();
        return json({ok:true,status:next});
      }
      if(action==="rendered"){
        if(!["script_queued","producing","rendering"].includes(schedule.status))return json({ok:false,error:"This production is not ready to accept a rendered video."},409);
        const body=await request.json().catch(()=>({})),backupId=String(body?.backup_id||"");
        if(!/^[a-f0-9-]{36}$/i.test(backupId))return json({ok:false,error:"A valid cloud backup ID is required."},400);
        const object=await env.MEDIA.head("users/"+user.id+"/rendered-backups/"+backupId+".mp4");
        if(!object)return json({ok:false,error:"The rendered video is not present in Cloudflare R2."},404);
        const connection=await env.DB.prepare("SELECT id FROM social_connections WHERE id=? AND user_id=? AND status='active'").bind(schedule.connection_id,user.id).first();
        if(!connection)return json({ok:false,error:"The connected publishing account is unavailable. Reconnect it and try again."},409);
        const scriptRow=await env.DB.prepare("SELECT output_json FROM generations WHERE project_id=? AND user_id=? AND stage='script' AND status='completed' ORDER BY created_at DESC LIMIT 1").bind(schedule.project_id,user.id).first();
        if(!scriptRow)return json({ok:false,error:"The completed script could not be found for this production."},409);
        const script=JSON.parse(scriptRow.output_json||"{}");
        const title=String((Array.isArray(script.youtube_title_options)&&script.youtube_title_options[0])||script.title||schedule.topic).trim().slice(0,100);
        const description=String(script.youtube_description||"").trim().slice(0,5000);
        const hashtags=(Array.isArray(script.hashtags)?script.hashtags:[]).map(v=>String(v||"").trim()).filter(Boolean).join(" ").slice(0,1000);
        const tags=(Array.isArray(script.youtube_tags)?script.youtube_tags:[]).map(v=>String(v||"").trim().replace(/^#+/,"")).filter(Boolean).slice(0,30);
        const autoPublish=!Number(schedule.review_required),jobStatus=autoPublish?"queued":"draft";
        const scheduledAt=autoPublish?Number(schedule.publish_at):null,jobId=crypto.randomUUID();
        await env.DB.prepare("INSERT INTO publish_jobs (id,user_id,backup_id,platform,connection_id,title,description,hashtags,tags_json,privacy,scheduled_at,status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
          .bind(jobId,user.id,backupId,schedule.platform,connection.id,title,description,hashtags,JSON.stringify(tags),schedule.privacy,scheduledAt,jobStatus).run();
        const nextStatus=autoPublish?"publish_queued":"awaiting_review";
        await env.DB.prepare("UPDATE production_schedules SET backup_id=?,publish_job_id=?,status=?,error_message=NULL,updated_at=unixepoch() WHERE id=? AND user_id=?")
          .bind(backupId,jobId,nextStatus,id,user.id).run();
        await env.DB.prepare("UPDATE projects SET status='completed',updated_at=unixepoch() WHERE id=? AND user_id=?").bind(schedule.project_id,user.id).run();
        if(autoPublish){
          try{await env.JOBS.send({type:"scheduled_dispatch",kind:"publish_job",job_id:jobId,due_at:Number(schedule.publish_at)},{delaySeconds:Math.min(72000,Math.max(1,Number(schedule.publish_at)-Math.floor(Date.now()/1000))) });}
          catch(error){
            const detail=String(error?.message||error).slice(0,350);
            await env.DB.prepare("UPDATE publish_jobs SET status='failed',error_message=?,updated_at=unixepoch() WHERE id=?").bind(detail,jobId).run();
            await env.DB.prepare("UPDATE production_schedules SET status='failed',error_message=?,updated_at=unixepoch() WHERE id=?").bind(detail,id).run();
            return json({ok:false,error:"The video was rendered, but its publishing timer could not be queued: "+detail},503);
          }
        }
        return json({ok:true,status:nextStatus,publish_job_id:jobId,review_required:!autoPublish},201);
      }
      if(action==="approve"){
        if(schedule.status!=="awaiting_review"||!schedule.publish_job_id)return json({ok:false,error:"This production is not waiting for approval."},409);
        await env.DB.prepare("UPDATE publish_jobs SET status='queued',scheduled_at=?,error_message=NULL,updated_at=unixepoch() WHERE id=? AND user_id=? AND status='draft'")
          .bind(schedule.publish_at,schedule.publish_job_id,user.id).run();
        await env.DB.prepare("UPDATE production_schedules SET status='publish_queued',updated_at=unixepoch() WHERE id=? AND user_id=? AND status='awaiting_review'").bind(id,user.id).run();
        try{await env.JOBS.send({type:"scheduled_dispatch",kind:"publish_job",job_id:schedule.publish_job_id,due_at:Number(schedule.publish_at)},{delaySeconds:Math.min(72000,Math.max(1,Number(schedule.publish_at)-Math.floor(Date.now()/1000)))});}
        catch(error){
          const detail=String(error?.message||error).slice(0,350);
          await env.DB.prepare("UPDATE publish_jobs SET status='draft',scheduled_at=NULL,error_message=?,updated_at=unixepoch() WHERE id=?").bind(detail,schedule.publish_job_id).run();
          await env.DB.prepare("UPDATE production_schedules SET status='awaiting_review',error_message=?,updated_at=unixepoch() WHERE id=?").bind(detail,id).run();
          return json({ok:false,error:"Approval was not queued: "+detail},503);
        }
        return json({ok:true,status:"publish_queued",scheduled_at:schedule.publish_at});
      }
      return json({ok:false,error:"Unknown production schedule action."},404);
    }

    // Editorial planning only: no project creation, AI inference, queue or publish side effects.
    if(path==="/api/content/backlog"&&method==="GET"){
      const rows=await env.DB.prepare("SELECT id,topic,hook,style,status,planned_date,planned_slot,updated_at FROM content_backlog WHERE user_id=? AND status<>'archived' ORDER BY CASE WHEN status='planned' THEN 0 ELSE 1 END,planned_date,planned_slot,updated_at DESC LIMIT 100").bind(user.id).all();
      const calendar=previewEditorialCalendar(rows.results||[]);
      return json({ok:true,timezone:"Asia/Jakarta",items:rows.results||[],calendar_preview:calendar,readiness:calendarReadiness(calendar)});
    }
    if(path==="/api/content/backlog"&&method==="POST"){
      const body=await request.json().catch(()=>null),topic=String(body?.topic||"").replace(/\s+/g," ").trim(),style=String(body?.style||"anime");
      const key=topicKey(topic);
      if(topic.length<5||topic.length>200||!key||!["anime","storytelling"].includes(style))return json({ok:false,error:"Provide a 5–200 character topic and valid style."},400);
      const existing=await env.DB.prepare("SELECT topic FROM content_backlog WHERE user_id=? ORDER BY updated_at DESC LIMIT 100").bind(user.id).all();
      const history=await env.DB.prepare("SELECT topic FROM projects WHERE user_id=? ORDER BY created_at DESC LIMIT 100").bind(user.id).all();
      const originality=inspectTopic(topic,[...(existing.results||[]),...(history.results||[])]);
      const hooks=draftHooks(topic,style);
      const editorial=editorialConcepts(topic,style,[...(existing.results||[]),...(history.results||[])]);
      const title_series=titleAndSeriesPlan(topic,[...(existing.results||[]),...(history.results||[])]);
      if(body?.preview===true)return json({ok:true,originality,hooks,editorial,title_series});
      if(originality.exact_duplicate&&body?.acknowledge_duplicate!==true)return json({ok:false,error:"Topic already exists in recent history. Review before adding.",originality},409);
      const hook=String(body?.hook||hooks[0]).trim();
      if(!hook||hook.length>500)return json({ok:false,error:"Invalid hook brief."},400);
      const claim=await env.DB.prepare("INSERT INTO content_backlog(id,user_id,topic,topic_key,hook,style) SELECT ?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM content_backlog WHERE user_id=? AND status<>'archived')<100 ON CONFLICT(user_id,topic_key) DO NOTHING").bind(crypto.randomUUID(),user.id,topic,key,hook,style,user.id).run();
      if(Number(claim.meta?.changes||0)!==1)return json({ok:false,error:"Duplicate backlog topic or active backlog limit reached."},409);
      return json({ok:true,originality,hooks,editorial,title_series},201);
    }
    const editorialMatch=path.match(/^\/api\/content\/backlog\/([a-f0-9-]{36})$/);
    if(editorialMatch&&method==="PATCH"){
      const body=await request.json().catch(()=>null),id=editorialMatch[1],action=body?.action;
      let claim;
      if(action==="archive"||action==="unplan"){
        claim=await env.DB.prepare("UPDATE content_backlog SET status=?,planned_date=NULL,planned_slot=NULL,updated_at=unixepoch() WHERE id=? AND user_id=? AND status<>'archived'").bind(action==="archive"?"archived":"draft",id,user.id).run();
      }else if(action==="plan"){
        const input=calendarInput(body);
        if(!input)return json({ok:false,error:"Choose a future 12:00 or 20:00 WIB slot within 90 days."},400);
        claim=await env.DB.prepare("UPDATE OR IGNORE content_backlog SET status='planned',planned_date=?,planned_slot=?,updated_at=unixepoch() WHERE id=? AND user_id=? AND status<>'archived'").bind(input.date,input.slot,id,user.id).run();
      }else return json({ok:false,error:"Invalid editorial action."},400);
      if(Number(claim.meta?.changes||0)!==1)return json({ok:false,error:"Item unavailable or editorial slot already occupied."},409);
      return json({ok:true,editorial_only:true});
    }

    if(path==="/api/content/learning"&&method==="GET"){
      const selected=await selectSocialConnection(env,user.id,"youtube",url.searchParams.get("connection_id"));
      const connection=selected.connection;
      if(!connection)return json({ok:false,error:selected.error},409);
      if(!connection)return json({ok:false,error:"Connect YouTube before reviewing learning history."},409);
      const rows=await env.DB.prepare("SELECT id,range_days,start_date,end_date,report_json,observed_at FROM learning_snapshots WHERE user_id=? AND connection_id=? ORDER BY observed_at DESC LIMIT 60").bind(user.id,connection.id).all();
      const snapshots=(rows.results||[]).map(r=>({id:r.id,range_days:r.range_days,start_date:r.start_date,end_date:r.end_date,observed_at:r.observed_at,report:JSON.parse(r.report_json)}));
      const experiments=await env.DB.prepare("SELECT e.id,e.snapshot_id,e.proposal_index,e.proposal_json,e.status,e.review_note,e.updated_at FROM learning_experiments e JOIN learning_snapshots s ON s.id=e.snapshot_id WHERE e.user_id=? AND s.user_id=? AND s.connection_id=? AND e.status<>'archived' ORDER BY e.updated_at DESC LIMIT 100").bind(user.id,user.id,connection.id).all();
      return json({ok:true,snapshots,weekly:learningWeeklyReport(rows.results||[]),history_comparison:learningHistoryComparison(rows.results||[]),adaptive_strategy:adaptiveLearningStrategy(rows.results||[],experiments.results||[]),learning_cycle:learningCycleStatus(rows.results||[]),experiments:(experiments.results||[]).map(e=>({id:e.id,snapshot_id:e.snapshot_id,proposal_index:e.proposal_index,proposal:JSON.parse(e.proposal_json),status:e.status,review_note:e.review_note,updated_at:e.updated_at}))});
    }
    if(path==="/api/content/learning/experiment-preview"&&method==="GET"){
      const selected=await selectSocialConnection(env,user.id,"youtube",url.searchParams.get("connection_id"));
      if(!selected.connection)return json({ok:false,error:selected.error},409);
      const plan=previewControlledExperiment(url.searchParams.get("factor"));
      if(!plan)return json({ok:false,error:"Choose hook, duration, or slot."},400);
      return json({ok:true,plan});
    }
    if(path==="/api/content/learning/experiment-evaluate"&&method==="POST"){
      const selected=await selectSocialConnection(env,user.id,"youtube",url.searchParams.get("connection_id"));
      if(!selected.connection)return json({ok:false,error:selected.error},409);
      const body=await request.json().catch(()=>null);
      if(!body||typeof body!=="object"||Array.isArray(body))return json({ok:false,error:"Invalid evaluation input."},400);
      const evaluation=evaluateControlledExperiment(body);
      return json({ok:true,evaluation});
    }
    if(path==="/api/content/learning/experiments"&&method==="POST"){
      const body=await request.json().catch(()=>null),snapshotId=String(body?.snapshot_id||""),index=Number(body?.proposal_index);
      if(!/^[a-f0-9-]{36}$/i.test(snapshotId)||!Number.isInteger(index)||index<0||index>10)return json({ok:false,error:"Invalid experiment proposal."},400);
      const snapshot=await env.DB.prepare("SELECT report_json FROM learning_snapshots WHERE id=? AND user_id=?").bind(snapshotId,user.id).first();
      if(!snapshot)return json({ok:false,error:"Snapshot not found."},404);
      const proposal=JSON.parse(snapshot.report_json).experiments?.[index];
      if(!proposal)return json({ok:false,error:"Proposal not found."},404);
      const claim=await env.DB.prepare("INSERT INTO learning_experiments(id,user_id,snapshot_id,proposal_index,proposal_json) SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM learning_experiments WHERE user_id=?)<200 ON CONFLICT DO NOTHING").bind(crypto.randomUUID(),user.id,snapshotId,index,JSON.stringify(proposal),user.id).run();
      if(Number(claim.meta?.changes||0)!==1)return json({ok:false,error:"Experiment already saved or history limit reached."},409);
      return json({ok:true,review_only:true},201);
    }
    const experimentMatch=path.match(/^\/api\/content\/learning\/experiments\/([a-f0-9-]{36})$/i);
    if(experimentMatch&&method==="PATCH"){
      const body=await request.json().catch(()=>null),action=body?.action,note=String(body?.note||"").trim();
      if(!["review","archive"].includes(action)||note.length>1000||(action==="review"&&note.length<5))return json({ok:false,error:"Provide a review note or archive the experiment."},400);
      const claim=await env.DB.prepare("UPDATE learning_experiments SET status=?,review_note=CASE WHEN ?='review' THEN ? ELSE review_note END,updated_at=unixepoch() WHERE id=? AND user_id=? AND status<>'archived'").bind(action==="review"?"reviewed":"archived",action,note,experimentMatch[1],user.id).run();
      if(Number(claim.meta?.changes||0)!==1)return json({ok:false,error:"Experiment unavailable."},409);
      return json({ok:true,review_only:true});
    }
    if((path==="/api/publishing/youtube/analytics"&&method==="GET")||(path==="/api/publishing/youtube/learning-snapshot"&&method==="POST")){
      const saveSnapshot=method==="POST";
      const retentionVideo=url.searchParams.get("retention_video");
      if(retentionVideo!==null&&(!/^[A-Za-z0-9_-]{11}$/.test(retentionVideo)||saveSnapshot))return json({ok:false,error:"Retention preview requires one valid video ID on a read-only analytics request."},400);
      const selected=await selectSocialConnection(env,user.id,"youtube",url.searchParams.get("connection_id"));
      const connection=selected.connection;
      if(!connection)return json({ok:false,error:selected.error},409);
      if(!connection)return json({ok:false,error:"Connect your YouTube channel first."},409);
      const granted=String(connection.scopes||"").split(/\s+/);
      if(!granted.includes("https://www.googleapis.com/auth/yt-analytics.readonly"))return json({ok:false,needs_reconnect:true,error:"Reconnect YouTube to grant read-only YouTube Analytics access."},409);
      const range=String(url.searchParams.get("range")||"28d"),days=({"7d":7,"28d":28,"90d":90,"365d":365})[range]||28;
      const end=new Date(Date.now()-86400000),start=new Date(end.getTime()-(days-1)*86400000),iso=d=>d.toISOString().slice(0,10),startDate=iso(start),endDate=iso(end);
      try{
        const access=await getFreshSocialAccessToken(env,connection);
        const queryReport=async(params)=>{
          const q=new URLSearchParams({ids:"channel==MINE",startDate,endDate,...params});
          const response=await fetch("https://youtubeanalytics.googleapis.com/v2/reports?"+q.toString(),{headers:{authorization:"Bearer "+access},signal:AbortSignal.timeout(18000)});
          const data=await response.json().catch(()=>({}));
          if(!response.ok)throw new Error(data.error?.message||"YouTube Analytics returned HTTP "+response.status);
          const headers=(data.columnHeaders||[]).map(h=>h.name);
          return (data.rows||[]).map(row=>Object.fromEntries(headers.map((name,index)=>[name,row[index]])));
        };
        const metrics="views,likes,comments,shares,subscribersGained";
        const [totals,daily,top]=await Promise.all([queryReport({metrics}),queryReport({metrics,dimensions:"day",sort:"day"}),queryReport({metrics,dimensions:"video",sort:"-views",maxResults:"10"})]);
        const topIds=top.map(v=>String(v.video||"")).filter(Boolean);let titles={},durations={},publicationDates={};
        if(topIds.length){
          const videoUrl=new URL("https://www.googleapis.com/youtube/v3/videos");videoUrl.searchParams.set("part","snippet,contentDetails");videoUrl.searchParams.set("id",topIds.join(","));
          const videoResponse=await fetch(videoUrl,{headers:{authorization:"Bearer "+access},signal:AbortSignal.timeout(12000)}),videoData=await videoResponse.json().catch(()=>({}));
          if(videoResponse.ok)for(const item of videoData.items||[]){titles[item.id]=item.snippet?.title||"Untitled video";durations[item.id]=youtubeDurationSeconds(item.contentDetails?.duration);publicationDates[item.id]=typeof item.snippet?.publishedAt==='string'?item.snippet.publishedAt:null;}
        }
        const sum=totals[0]||{},n=k=>Math.max(0,Number(sum[k]||0)),views=n("views"),likes=n("likes"),comments=n("comments"),shares=n("shares");
        const observed=value=>value!==null&&value!==undefined&&value!==""&&Number.isFinite(Number(value))&&Number(value)>=0?Number(value):null;
        const dailyRows=daily.map(d=>({date:String(d.day||""),views:observed(d.views),likes:observed(d.likes),comments:observed(d.comments),subscribers_gained:observed(d.subscribersGained)}));
        const topVideos=top.map(v=>({video_id:String(v.video||""),title:titles[String(v.video||"")]||"YouTube video",duration_seconds:durations[String(v.video||"")]??null,published_at:publicationDates[String(v.video||"")]??null,views:observed(v.views),likes:observed(v.likes),comments:observed(v.comments),shares:observed(v.shares),subscribers_gained:observed(v.subscribersGained)}));
        // Optional watch-metric report. Failure must not hide existing analytics.
        let watchMetricsAvailable=false;
        if((saveSnapshot||retentionVideo!==null||url.searchParams.get("learning")==="true")&&topIds.length){
          try{
            const eligibleIds=topIds.filter(id=>/^[A-Za-z0-9_-]{11}$/.test(id)).slice(0,10);
            if(eligibleIds.length){
              const rows=await queryReport({metrics:"engagedViews,estimatedMinutesWatched,averageViewDuration,averageViewPercentage",dimensions:"video",filters:"video=="+eligibleIds.join(","),sort:"-engagedViews",maxResults:"10"});
              const watch=new Map(rows.map(v=>[String(v.video),v]));
              for(const v of topVideos){
                const w=watch.get(v.video_id);
                v.engaged_views=observed(w?.engagedViews);
                v.watch_minutes=observed(w?.estimatedMinutesWatched);
                v.average_view_duration=observed(w?.averageViewDuration);
                v.average_view_percentage=observed(w?.averageViewPercentage);
              }
              watchMetricsAvailable=true;
            }
          }catch{/* unavailable, never substitute estimated watch data */}
        }

        const learning=watchMetricsAvailable?performanceFeedback(topVideos):{available:false,reason:"Watch metrics not requested or unavailable.",experiments:[]};
        if(watchMetricsAvailable)learning.publishing_time_learning=publishingTimeLearning(topVideos,startDate,endDate);
        let retention=null;
        if(retentionVideo!==null){
          const matches=topVideos.filter(v=>v.video_id===retentionVideo);
          if(matches.length!==1||!watchMetricsAvailable||!Number.isFinite(matches[0].duration_seconds)||matches[0].duration_seconds<15||matches[0].duration_seconds>60||!Number.isFinite(matches[0].engaged_views)||matches[0].engaged_views<100)retention={profile:"audience-retention-v2",available:false,reason:"Selected video is not an eligible, unique member of the channel report.",review_only:true};
          else try{const rows=await queryReport({metrics:"audienceWatchRatio",dimensions:"elapsedVideoTimeRatio",filters:"video=="+retentionVideo,sort:"elapsedVideoTimeRatio",maxResults:"100"});retention=inspectAudienceRetention(rows,matches[0]);}catch{retention={profile:"audience-retention-v2",available:false,reason:"Provider retention report unavailable.",review_only:true};}
        }
        const snapshot=saveSnapshot?await saveLearningSnapshot(env,{userId:user.id,connectionId:connection.id,days,startDate,endDate,report:learning}):null;
        return json({ok:true,source:"youtube_analytics_api",range,start_date:startDate,end_date:endDate,totals:{views,likes,comments,shares,subscribers_gained:n("subscribersGained"),engagement_rate:views?Number(((likes+comments+shares)/views*100).toFixed(2)):0},daily:dailyRows,top_videos:topVideos,content_intelligence:buildContentIntelligence(topVideos,dailyRows,endDate),performance_learning:learning,audience_retention:retention,learning_snapshot:snapshot,checked_at:new Date().toISOString()});
      }catch(error){return json({ok:false,error:String(error?.message||error).slice(0,500),range,start_date:startDate,end_date:endDate},502);}
    }
    const connectMatch=path.match(new RegExp("^/api/publishing/connect/(youtube|tiktok)$"));
    if(connectMatch&&method==="POST"){
      const platform=connectMatch[1],now=Math.floor(Date.now()/1000);
      if(platform==="youtube"&&(!env.YOUTUBE_CLIENT_ID||!env.YOUTUBE_CLIENT_SECRET))return json({ok:false,error:"YouTube OAuth credentials are not configured."},503);
      if(platform==="tiktok"&&(!env.TIKTOK_CLIENT_KEY||!env.TIKTOK_CLIENT_SECRET))return json({ok:false,error:"TikTok OAuth credentials are not configured."},503);
      if(!env.PUBLISH_TOKEN_ENCRYPTION_KEY)return json({ok:false,error:"Secure token encryption is not configured."},503);
      const state=randomToken(),redirectUri=new URL(request.url).origin+"/api/publishing/oauth/"+platform+"/callback";
      await env.DB.prepare("DELETE FROM oauth_states WHERE expires_at<?").bind(now).run();
      await env.DB.prepare("INSERT INTO oauth_states (state,user_id,platform,expires_at) VALUES (?,?,?,?)").bind(state,user.id,platform,now+600).run();
      let target;
      if(platform==="youtube"){
        const u=new URL("https://accounts.google.com/o/oauth2/v2/auth");
        u.searchParams.set("client_id",env.YOUTUBE_CLIENT_ID);u.searchParams.set("redirect_uri",redirectUri);u.searchParams.set("response_type","code");u.searchParams.set("scope","https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/yt-analytics.readonly");u.searchParams.set("access_type","offline");u.searchParams.set("prompt","consent");u.searchParams.set("state",state);target=u.toString();
      }else{
        const u=new URL("https://www.tiktok.com/v2/auth/authorize/");
        u.searchParams.set("client_key",env.TIKTOK_CLIENT_KEY);u.searchParams.set("redirect_uri",redirectUri);u.searchParams.set("response_type","code");u.searchParams.set("scope","user.info.basic,video.publish,video.upload");u.searchParams.set("state",state);target=u.toString();
      }
      return json({ok:true,authorization_url:target});
    }
    if(path==="/api/publishing/connections"&&method==="DELETE"){
      const body=await request.json().catch(()=>({})),id=String(body?.id||"");
      if(!id)return json({ok:false,error:"Connection ID is required."},400);
      await env.DB.prepare("DELETE FROM social_connections WHERE id=? AND user_id=?").bind(id,user.id).run();
      return json({ok:true});
    }
    if(path==="/api/publishing/jobs"&&method==="GET"){
      const rows=await env.DB.prepare("SELECT j.id,j.connection_id,j.backup_id,j.platform,j.title,j.description,j.hashtags,j.tags_json,j.privacy,j.scheduled_at,j.status,j.provider_post_id,j.provider_url,j.error_message,j.created_at,c.display_name AS account_name FROM publish_jobs j LEFT JOIN social_connections c ON c.id=j.connection_id WHERE j.user_id=? ORDER BY j.created_at DESC LIMIT 100").bind(user.id).all();
      return json({ok:true,jobs:rows.results||[]});
    }
    if(path==="/api/publishing/jobs"&&method==="POST"){
      const body=await request.json().catch(()=>null),backupId=String(body?.backup_id||""),platform=String(body?.platform||"");
      const title=String(body?.title||"").trim().slice(0,100),description=String(body?.description||"").trim().slice(0,5000),hashtags=String(body?.hashtags||"").trim().slice(0,1000);
      const rawTags=platform==="youtube"?(Array.isArray(body?.tags)?body.tags:(typeof body?.tags==="string"?body.tags.split(/[,;\n]+/):[])):[];
      const tags=[],seenTags=new Set();let tagBytes=0;
      for(const value of rawTags){
        if(typeof value!=="string")return json({ok:false,error:"Each YouTube tag must be text."},400);
        const tag=value.trim().replace(/^#+/,"").replace(/\s+/g," ");
        if(!tag)continue;
        const key=tag.toLocaleLowerCase();if(seenTags.has(key))continue;
        const cost=encoder.encode(tag).byteLength+(tags.length?1:0);
        if(tags.length>=30)return json({ok:false,error:"YouTube allows up to 30 tags per video."},400);
        if(tagBytes+cost>500)return json({ok:false,error:"Combined YouTube tags must be 500 characters or fewer."},400);
        seenTags.add(key);tags.push(tag);tagBytes+=cost;
      }
      if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(backupId)||!["youtube","tiktok"].includes(platform)||!title)return json({ok:false,error:"Choose a cloud video, platform, and title."},400);
      if(body?.privacy!==undefined&&!["public","unlisted","private"].includes(body.privacy))return json({ok:false,error:"Invalid video privacy setting."},400);
      const selected=await selectSocialConnection(env,user.id,platform,body?.connection_id);
      const connection=selected.connection;
      if(!connection)return json({ok:false,error:selected.error},409);
      if(!connection)return json({ok:false,error:"Connect your "+platform+" account before preparing a post."},409);
      const key="users/"+user.id+"/rendered-backups/"+backupId+".mp4",object=await env.MEDIA.head(key);
      if(!object||(object.customMetadata?.ownerId&&object.customMetadata.ownerId!==user.id))return json({ok:false,error:"Cloud video not found. Upload or render a video backup first."},404);
      const id=crypto.randomUUID();
      const scheduledAtRaw=body?.scheduled_at;
      const scheduledAt=scheduledAtRaw?Math.floor(new Date(scheduledAtRaw).getTime()/1000):null;
      if(scheduledAtRaw&&(!Number.isFinite(scheduledAt)||scheduledAt<=Math.floor(Date.now()/1000)))return json({ok:false,error:"Choose a future date and time for scheduled publishing."},400);
      const authorizedEpisode=authorizedSeriesEpisode(env);
      const pilot=validatePilotPublish(body,user,scheduledAt,Math.floor(Date.now()/1000),authorizedEpisode);
      if(pilot===false)return json({ok:false,error:"Invalid authorized pilot key or publishing deadline."},400);
      if(pilot){
        const active=await env.DB.prepare("SELECT COUNT(*) AS count FROM social_connections WHERE user_id=? AND platform='youtube' AND status='active'").bind(user.id).first();
        if(Number(active?.count)!==1)return json({ok:false,error:"Automated pilot requires exactly one active YouTube channel. Review channel configuration first."},409);
        if(!await verifySeriesContinuation(env,user.id,connection.id,authorizedEpisode,body?.project_id,object))return json({ok:false,error:"Continuation lineage, predecessor publication or saved checkpoint could not be verified."},409);
      }
      const initialStatus=scheduledAt?"queued":"draft";
      if(pilot){
        const dayStart=Math.floor((scheduledAt+25200)/86400)*86400-25200;
        const claim=await env.DB.prepare("INSERT INTO publish_jobs (id,user_id,backup_id,platform,connection_id,title,description,hashtags,tags_json,privacy,scheduled_at,status,production_key,publish_deadline_at) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM publish_jobs WHERE user_id=? AND platform='youtube' AND (title LIKE ? OR scheduled_at=?)) AND (SELECT COUNT(*) FROM publish_jobs WHERE user_id=? AND platform='youtube' AND privacy='public' AND COALESCE(scheduled_at,created_at)>=? AND COALESCE(scheduled_at,created_at)<?)<2 ON CONFLICT DO NOTHING").bind(id,user.id,backupId,platform,connection.id,title,description,hashtags,JSON.stringify(tags),String(body?.privacy||"private"),scheduledAt,initialStatus,pilot.key,pilot.deadline,user.id,"Part "+authorizedEpisode+":%",scheduledAt,user.id,dayStart,dayStart+86400).run();
        if(Number(claim.meta?.changes||0)!==1)return json({ok:false,error:"Pilot publishing record already exists; inspect it before retrying."},409);
      }else await env.DB.prepare("INSERT INTO publish_jobs (id,user_id,backup_id,platform,connection_id,title,description,hashtags,tags_json,privacy,scheduled_at,status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)").bind(id,user.id,backupId,platform,connection.id,title,description,hashtags,JSON.stringify(tags),String(body?.privacy||"private"),scheduledAt,initialStatus).run();
      if(scheduledAt){
        try{await env.JOBS.send({type:"scheduled_dispatch",kind:"publish_job",job_id:id,due_at:scheduledAt},{delaySeconds:Math.min(72000,Math.max(1,scheduledAt-Math.floor(Date.now()/1000)))});}
        catch(error){
          const detail=String(error?.message||error).slice(0,350);
          await env.DB.prepare("UPDATE publish_jobs SET status='failed',scheduled_at=NULL,error_message=?,updated_at=unixepoch() WHERE id=?").bind(detail,id).run();
          return json({ok:false,error:"The post was saved but its upload timer could not be queued: "+detail},503);
        }
        return json({ok:true,job:{id,backup_id:backupId,platform,title,status:initialStatus,scheduled_at:scheduledAt}},201);
      }
      return json({ok:true,job:{id,backup_id:backupId,platform,title,status:initialStatus}},201);
    }
    const youtubeStatusMatch=path.match(new RegExp("^/api/publishing/jobs/([a-f0-9-]+)/refresh-status$","i"));
    if(youtubeStatusMatch&&method==="POST"){
      const id=youtubeStatusMatch[1],job=await env.DB.prepare("SELECT id,status,platform,provider_post_id FROM publish_jobs WHERE id=? AND user_id=?").bind(id,user.id).first();
      if(!job)return json({ok:false,error:"Publishing job not found."},404);
      if(job.platform!=="youtube"||job.status!=="processing"||!job.provider_post_id)return json({ok:false,error:"Only an uploaded YouTube video can be checked again."},409);
      if(!env.JOBS||typeof env.JOBS.send!=="function")return json({ok:false,error:"Publishing queue is unavailable."},503);
      await env.JOBS.send({type:"check_youtube_status",job_id:id,attempt:1});
      await env.DB.prepare("UPDATE publish_jobs SET error_message=NULL,updated_at=unixepoch() WHERE id=?").bind(id).run();
      return json({ok:true,status:"processing",message:"YouTube processing status check queued."},202);
    }
    const publishNowMatch=path.match(new RegExp("^/api/publishing/jobs/([a-f0-9-]+)/publish$","i"));
    if(publishNowMatch&&method==="POST"){
      const id=publishNowMatch[1],job=await env.DB.prepare("SELECT id,status,provider_post_id,production_key FROM publish_jobs WHERE id=? AND user_id=?").bind(id,user.id).first();
      if(!job)return json({ok:false,error:"Publishing draft not found."},404);
      if(job.production_key)return json({ok:false,error:"Protected pilot record cannot be manually requeued. Inspect the authorized production run."},409);
      if(job.provider_post_id)return json({ok:false,error:"This post already has a provider ID. Inspect its status before creating any new upload."},409);
      if(!["draft","failed"].includes(job.status))return json({ok:false,error:"This post is already in the publishing workflow."},409);
      if(!env.JOBS||typeof env.JOBS.send!=="function")return json({ok:false,error:"Publishing queue is unavailable."},503);
      const claim=await env.DB.prepare("UPDATE publish_jobs SET status='queued',error_message=NULL,updated_at=unixepoch() WHERE id=? AND user_id=? AND status IN ('draft','failed') AND provider_post_id IS NULL").bind(id,user.id).run();
      if(Number(claim.meta?.changes||0)!==1)return json({ok:false,error:"Post status changed; refresh before retrying."},409);
      try{await env.JOBS.send({type:"publish_video",job_id:id});}catch(error){await env.DB.prepare("UPDATE publish_jobs SET status='failed',error_message=?,updated_at=unixepoch() WHERE id=? AND status='queued' AND provider_post_id IS NULL").bind(String(error?.message||error).slice(0,500),id).run();throw error;}
      return json({ok:true,status:"queued"},202);
    }
    const publishJobMatch=path.match(new RegExp("^/api/publishing/jobs/([a-f0-9-]+)$","i"));
    if(publishJobMatch&&method==="DELETE"){
      await env.DB.prepare("DELETE FROM publish_jobs WHERE id=? AND user_id=? AND status IN ('draft','failed','cancelled') AND production_key IS NULL AND provider_post_id IS NULL").bind(publishJobMatch[1],user.id).run();
      return json({ok:true});
    }
    const backupCollection = "/api/video-backups";
    if (path === backupCollection && method === "GET") {
      const prefix = "users/" + user.id + "/rendered-backups/";
      const listed = await env.MEDIA.list({ prefix, limit: 1000, include: ["customMetadata"] });
      const backups = (listed.objects || []).map(object => ({ id: object.key.slice(prefix.length).replace(/\.mp4$/i, ""), title: object.customMetadata?.title || "FacelessLab video", size: object.size, created_at: object.uploaded ? new Date(object.uploaded).toISOString() : null, duration: Number(object.customMetadata?.duration || 0), quality: Number(object.customMetadata?.quality || 0) })).sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
      const listed_bytes = backups.reduce((total, backup) => total + Number(backup.size || 0), 0);
      return json({ ok: true, backups, count: backups.length, listed_bytes, truncated: Boolean(listed.truncated) });
    }
    if (path === backupCollection && method === "POST") {
      const contentLength = Number(request.headers.get("content-length") || 0);
      const maxBytes = 90 * 1024 * 1024;
      if (!request.body) return json({ ok: false, error: "MP4 file body is missing." }, 400);
      if (contentLength > maxBytes) return json({ ok: false, error: "Cloud backup supports MP4 files up to 90 MB per file." }, 413);
      const id = crypto.randomUUID();
      const prefix = "users/" + user.id + "/rendered-backups/";
      const encodedTitle = String(request.headers.get("x-video-title") || "FacelessLab video");
      let title = encodedTitle;
      try { title = decodeURIComponent(encodedTitle); } catch {}
      title = title.slice(0, 160);
      const duration = Math.max(0, Number(request.headers.get("x-video-duration") || 0));
      const quality = Math.max(0, Number(request.headers.get("x-video-quality") || 0));
      let object;
      try {
        // Pass the original request stream directly to R2. Wrapping it in a
        // TransformStream can hide its known length and cause R2 to reject the upload.
        object = await env.MEDIA.put(prefix + id + ".mp4", request.body, {
          httpMetadata: { contentType: "video/mp4", cacheControl: "private, no-store" },
          customMetadata: { title, duration: String(duration), quality: String(quality), ownerId: user.id }
        });
      } catch (error) {
        console.error(JSON.stringify({ event: "cloud_backup_upload_failed", user_id: user.id, size: contentLength || null, error: String(error?.message || error).slice(0, 400) }));
        return json({ ok: false, error: "Cloud storage rejected the upload. Please retry once; your local video is unchanged." }, 502);
      }
      return json({ ok: true, backup: { id, title, size: object.size, duration, quality } }, 201);
    }
    const backupMatch = path.match(/^\/api\/video-backups\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i);
    if (backupMatch && method === "GET") {
      const key = "users/" + user.id + "/rendered-backups/" + backupMatch[1] + ".mp4";
      const object = await env.MEDIA.get(key);
      if (!object||(object.customMetadata?.ownerId&&object.customMetadata.ownerId!==user.id)) return json({ ok: false, error: "Cloud backup not found." }, 404);
      return new Response(object.body, { headers: { "content-type": "video/mp4", "content-length": String(object.size), "content-disposition": "attachment; filename=facelesslab-video.mp4", "cache-control": "private, no-store", "x-video-title": encodeURIComponent(object.customMetadata?.title || "FacelessLab video"), "x-video-duration": String(object.customMetadata?.duration || 0), "x-video-quality": String(object.customMetadata?.quality || 0), "access-control-expose-headers": "x-video-title, x-video-duration, x-video-quality" } });
    }
    if (backupMatch && method === "DELETE") {
      const backupId=backupMatch[1],key = "users/" + user.id + "/rendered-backups/" + backupId + ".mp4";
      // Preserve any media still referenced by a draft, queued submission,
      // unresolved provider outcome, or retryable failed job. Published and
      // cancelled records alone do not require retaining the original file.
      const reference=await env.DB.prepare("SELECT id FROM publish_jobs WHERE user_id=? AND backup_id=? AND status IN ('draft','queued','uploading','processing','failed') LIMIT 1").bind(user.id,backupId).first();
      if(reference)return json({ok:false,error:"Cloud backup is still referenced by an unfinished publishing job. Review the job before deleting its media."},409);
      const object=await env.MEDIA.head(key);
      if(!object||(object.customMetadata?.ownerId&&object.customMetadata.ownerId!==user.id))return json({ok:false,error:"Cloud backup not found."},404);
      await env.MEDIA.delete(key);
      return json({ ok: true });
    }
    if (path === "/api/me" && method === "GET") {
      const wallet = await env.DB.prepare("SELECT balance FROM wallets WHERE user_id = ?").bind(user.id).first();
      return json({ ok: true, user: publicUser(user), points: user.role === "admin" ? null : (wallet?.balance ?? 0), unlimited_points: user.role === "admin" });
    }


    const voiceMatch = path.match(/^\/api\/projects\/([a-f0-9-]+)\/generate-voice$/i);
    if(voiceMatch&&method==="POST"){
      const projectId=voiceMatch[1],project=await env.DB.prepare("SELECT id,language,style FROM projects WHERE id=? AND user_id=?").bind(projectId,user.id).first();
      if(!project)return json({ok:false,error:"Project not found."},404);
      if(!env.JOBS||typeof env.JOBS.send!=="function")return json({ok:false,error:"Background job queue is not configured yet."},503);
      if(!env.AI||typeof env.AI.run!=="function")return json({ok:false,error:"Cloudflare Workers AI binding is unavailable."},503);
      const scriptRow=await env.DB.prepare("SELECT id,output_json FROM generations WHERE project_id=? AND user_id=? AND stage='script' AND status='completed' ORDER BY created_at DESC LIMIT 1").bind(projectId,user.id).first();
      if(!scriptRow)return json({ok:false,error:"Generate a script before creating the voice-over."},409);
      const script=JSON.parse(scriptRow.output_json),narration=String(script.narration||(script.scenes||[]).map(s=>s.voiceover||"").join(" ")).trim();
      if(!narration)return json({ok:false,error:"The saved script has no narration text."},422);
      const pronunciationDictionary=normalizePronunciations(script.pronunciation_dictionary);
      const spokenNarration=applyPronunciations(normalizeVoiceNarration(narration),pronunciationDictionary).text;
      if(narration.length>2000||spokenNarration.length>2000)return json({ok:false,error:"Narration is too long for one voice request (maximum 2,000 characters after pronunciation processing). Shorten the script and try again."},413);
      const pending=await env.DB.prepare("SELECT id,status FROM generations WHERE project_id=? AND user_id=? AND stage='voice' AND json_extract(input_json,'$.script_generation_id')=? AND status IN ('queued','processing') ORDER BY created_at DESC LIMIT 1").bind(projectId,user.id,scriptRow.id).first();
      if(pending)return json({ok:true,queued:true,generation_id:pending.id,status:pending.status},202);
      const generationId=crypto.randomUUID(),model="@cf/deepgram/aura-1",provider="cloudflare-workers-ai";
      const input={provider,model,language:"en",script_generation_id:scriptRow.id,characters:spokenNarration.length,pronunciation_dictionary:pronunciationDictionary,voice:"luna",billing_note:"Cloudflare Workers AI Aura-1: 1,363.64 Neurons per 1,000 input characters; included Workers AI daily free allocation applies."};
      await env.DB.prepare("INSERT INTO generations (id,project_id,user_id,stage,status,input_json) VALUES (?,?,?,'voice','queued',?)").bind(generationId,projectId,user.id,JSON.stringify(input)).run();
      try{await env.JOBS.send({type:"generate_voice",generation_id:generationId,project_id:projectId,user_id:user.id});}
      catch(error){await env.DB.prepare("UPDATE generations SET status='failed',error_message=?,updated_at=unixepoch() WHERE id=? AND user_id=?").bind(String(error.message||error).slice(0,500),generationId,user.id).run();throw error;}
      return json({ok:true,queued:true,generation_id:generationId,status:"queued"},202);
    }

    const voiceInfoMatch = path.match(/^\/api\/projects\/([a-f0-9-]+)\/voice$/i);
    if(voiceInfoMatch&&method==="GET"){
      const projectId=voiceInfoMatch[1],project=await env.DB.prepare("SELECT id FROM projects WHERE id=? AND user_id=?").bind(projectId,user.id).first();
      if(!project)return json({ok:false,error:"Project not found."},404);
      const script=await env.DB.prepare("SELECT id FROM generations WHERE project_id=? AND user_id=? AND stage='script' AND status='completed' ORDER BY created_at DESC LIMIT 1").bind(projectId,user.id).first();
      if(!script)return json({ok:true,voice:null,status:"empty"});
      const row=await env.DB.prepare("SELECT id,status,output_json,error_message,created_at FROM generations WHERE project_id=? AND user_id=? AND stage='voice' AND json_extract(input_json,'$.script_generation_id')=? ORDER BY created_at DESC LIMIT 1").bind(projectId,user.id,script.id).first();
      return json({ok:true,voice:row?.status==="completed"&&row.output_json?{generation_id:row.id,...JSON.parse(row.output_json),created_at:row.created_at}:null,generation_id:row?.id||null,status:row?.status||"empty",error:row?.error_message||null});
    }

    const voiceAudioMatch = path.match(/^\/api\/projects\/([a-f0-9-]+)\/voice\/audio$/i);
    if (voiceAudioMatch && method === "GET") {
      const projectId=voiceAudioMatch[1];
      const project=await env.DB.prepare("SELECT id FROM projects WHERE id=? AND user_id=?").bind(projectId,user.id).first();
      if(!project) return json({ok:false,error:"Project not found."},404);
      const voice=await env.DB.prepare("SELECT output_json FROM generations WHERE project_id=? AND user_id=? AND stage='voice' AND status='completed' AND json_extract(input_json, '$.script_generation_id') = (SELECT id FROM generations WHERE project_id=? AND user_id=? AND stage='script' AND status='completed' ORDER BY created_at DESC LIMIT 1) ORDER BY created_at DESC LIMIT 1").bind(projectId,user.id,projectId,user.id).first();
      if(!voice) return json({ok:false,error:"No voice-over has been generated yet."},404);
      const meta=JSON.parse(voice.output_json);
      const object=await env.MEDIA.get(meta.object_key);
      if(!object) return json({ok:false,error:"Audio file is missing from storage."},404);
      const mimeType = ["audio/wav","audio/mpeg"].includes(meta.mime_type) ? meta.mime_type : "audio/mpeg";
      const extension = mimeType === "audio/wav" ? "wav" : "mp3";
      return new Response(object.body,{headers:{"content-type":mimeType,"content-length":String(meta.bytes),"content-disposition":'inline; filename="facelesslab-voice.'+extension+'"',"cache-control":"private, no-store"}});
    }

    const scriptMatch = path.match(/^\/api\/projects\/([a-f0-9-]+)\/generate-script$/i);
    if (scriptMatch && method === "POST") {
      const projectId=scriptMatch[1];
      const project=await env.DB.prepare("SELECT id,user_id,title,topic,language,duration_seconds,style,parent_project_id,episode_number,continuity_json FROM projects WHERE id=? AND user_id=?").bind(projectId,user.id).first();
      if(!project)return json({ok:false,error:"Project not found."},404);
      if(!env.JOBS||typeof env.JOBS.send!=="function")return json({ok:false,error:"Background queue unavailable."},503);
      if(project.language!=="en"){await env.DB.prepare("UPDATE projects SET language='en',updated_at=unixepoch() WHERE id=? AND user_id=?").bind(projectId,user.id).run();project.language="en";}
      const latest=await env.DB.prepare("SELECT id,status,output_json,input_json,error_message FROM generations WHERE project_id=? AND user_id=? AND stage='script' ORDER BY created_at DESC LIMIT 1").bind(projectId,user.id).first();
      if(latest?.status==="completed"&&latest.output_json){
        const cachedScript=JSON.parse(latest.output_json),cachedInput=JSON.parse(latest.input_json||"{}");
        const cachedWords=String(cachedScript.narration||"").trim().split(/\s+/).filter(Boolean).length;
        const expectedWords=Math.round((Number(project.duration_seconds)||45)*2.25);
        if(cachedInput.language==="en"&&cachedWords>=Math.round(expectedWords*.92))return json({ok:true,cached:true,generation_id:latest.id,script:cachedScript,status:"completed"});
      }
      if(latest&&["queued","processing"].includes(latest.status))return json({ok:true,queued:true,generation_id:latest.id,status:latest.status},202);
      const generationId=crypto.randomUUID();
      const input={topic:project.topic,language:project.language,duration_seconds:project.duration_seconds,style:project.style,queued_at:new Date().toISOString()};
      await env.DB.prepare("INSERT INTO generations (id,project_id,user_id,stage,status,input_json) VALUES (?,?,?,'script','queued',?)").bind(generationId,projectId,user.id,JSON.stringify(input)).run();
      await env.DB.prepare("UPDATE projects SET status='queued',updated_at=unixepoch() WHERE id=? AND user_id=?").bind(projectId,user.id).run();
      try{await env.JOBS.send({type:"generate_script",generation_id:generationId,project_id:projectId,user_id:user.id});}
      catch(error){
        await env.DB.prepare("UPDATE generations SET status='failed',error_message=?,updated_at=unixepoch() WHERE id=? AND user_id=?").bind(String(error.message||error).slice(0,500),generationId,user.id).run();
        await env.DB.prepare("UPDATE projects SET status='failed',updated_at=unixepoch() WHERE id=? AND user_id=?").bind(projectId,user.id).run();
        throw error;
      }
      return json({ok:true,queued:true,generation_id:generationId,status:"queued"},202);
    }
    const characterReferenceImageMatch=path.match(/^\/api\/projects\/([a-f0-9-]+)\/characters\/([a-z0-9-]+)\/reference\/image$/i);
    if(characterReferenceImageMatch&&method==="GET"){
      const projectId=characterReferenceImageMatch[1],characterId=characterReferenceImageMatch[2];
      const project=await env.DB.prepare("SELECT id FROM projects WHERE id=? AND user_id=?").bind(projectId,user.id).first();
      if(!project)return json({ok:false,error:"Project not found."},404);
      const row=await env.DB.prepare("SELECT output_json FROM generations WHERE project_id=? AND user_id=? AND stage='script' AND status='completed' ORDER BY created_at DESC LIMIT 1").bind(projectId,user.id).first();
      if(!row)return json({ok:false,error:"Script not found."},404);
      const character=(JSON.parse(row.output_json||"{}").characters||[]).find(c=>c.id===characterId);
      if(!character?.character_reference_object_key)return json({ok:false,error:"This character has no reference image yet."},404);
      const reference=await readCharacterReference(env,character,user.id);
      if(!reference)return json({ok:false,error:"Character reference is missing, invalid or not owned by this account."},404);
      return new Response(reference.bytes,{headers:{"content-type":reference.mime,"cache-control":"private, no-store"}});
    }
    const characterReferenceMatch=path.match(/^\/api\/projects\/([a-f0-9-]+)\/characters\/([a-z0-9-]+)\/reference$/i);
    if(characterReferenceMatch&&method==="POST"){
      const projectId=characterReferenceMatch[1],characterId=characterReferenceMatch[2];
      const project=await env.DB.prepare("SELECT id,style FROM projects WHERE id=? AND user_id=?").bind(projectId,user.id).first();
      if(!project)return json({ok:false,error:"Project not found."},404);
      if(!env.AI||typeof env.AI.run!=="function"||!env.MEDIA)return json({ok:false,error:"Workers AI or R2 storage is unavailable."},503);
      const row=await env.DB.prepare("SELECT id,output_json FROM generations WHERE project_id=? AND user_id=? AND stage='script' AND status='completed' ORDER BY created_at DESC LIMIT 1").bind(projectId,user.id).first();
      if(!row)return json({ok:false,error:"Generate a script before creating character references."},409);
      const script=JSON.parse(row.output_json||"{}"),character=(script.characters||[]).find(c=>c.id===characterId);
      if(!character)return json({ok:false,error:"Character profile not found."},404);
      const requestBody=await request.json().catch(()=>({}));
      if(character.character_reference_object_key&&requestBody?.replace!==true){
        const existing=await readCharacterReference(env,character,user.id);
        if(!existing)return json({ok:false,error:"Saved reference is unavailable. Explicitly replace the reference to repair it."},409);
        return json({ok:true,reused:true,character:{...character,reference_url:"/api/projects/"+projectId+"/characters/"+characterId+"/reference/image"}},200);
      }
      const generationId=crypto.randomUUID();
      const anime=String(project.style||"").toLowerCase()==="anime";
      const prompt=[
        anime?"Premium Japanese 2D anime character design reference, hand-drawn clean linework, cinematic cel shading, polished professional animation model sheet.":"Professional cinematic character design reference, realistic anatomy, natural materials and detailed production design.",
        "Create ONE individual character only. Full body, standing neutral relaxed three-quarter view, entire head and feet visible, centered, clear silhouette, simple uncluttered neutral studio background, soft even lighting, highly readable face and clothing.",
        "CHARACTER NAME: "+String(character.name||"").slice(0,80)+". ROLE: "+String(character.role||"").slice(0,140)+".",
        "LOCKED VISUAL IDENTITY: "+String(character.visual_identity||"").slice(0,600)+".",
        "SIGNATURE OUTFIT: "+String(character.signature_outfit||"").slice(0,350)+".",
        "DISTINCTIVE FEATURES: "+String(character.distinctive_features||"").slice(0,350)+".",
        "This is a reusable identity reference, not a story scene. Preserve exact face, hairstyle, eye design, age appearance, body proportions, outfit colors and signature accessories. No other people, no multiple views, no turnaround grid, no text, labels, logos, watermark, props obscuring the body."
      ].join(" ").slice(0,1900);
      const claimed=await env.DB.prepare("INSERT INTO generations (id,project_id,user_id,stage,status,input_json) SELECT ?,?,?,'character_reference','processing',? WHERE NOT EXISTS (SELECT 1 FROM generations WHERE project_id=? AND user_id=? AND stage='character_reference' AND status='processing' AND json_extract(input_json,'$.character_id')=? AND updated_at>unixepoch()-900)").bind(generationId,projectId,user.id,JSON.stringify({character_id:characterId,character_name:character.name,model:PORTRAIT_TEXT_MODEL}),projectId,user.id,characterId).run();
      if(Number(claimed.meta?.changes||0)!==1)return json({ok:false,error:"Reference generation already in progress."},409);
      try{
        const result=await runTrackedAI(env,{user_id:user.id,project_id:projectId,generation_id:generationId,stage:"character_reference",input_characters:prompt.length},PORTRAIT_TEXT_MODEL,portraitInput(prompt,[],true));
        const value=typeof result==="string"?result:result?.image;
        let bytes;
        if(typeof value==="string"){const binary=atob(value),out=new Uint8Array(binary.length);for(let i=0;i<binary.length;i++)out[i]=binary.charCodeAt(i);bytes=out;}
        else if(value instanceof Uint8Array)bytes=value;
        else if(value instanceof ArrayBuffer)bytes=new Uint8Array(value);
        else if(ArrayBuffer.isView(value))bytes=new Uint8Array(value.buffer,value.byteOffset,value.byteLength);
        else throw new Error("Image model returned an unsupported character reference.");
        const mime=imageMime(bytes);
        const d=imageDimensions(bytes);
        if(!mime||!d||d.width<256||d.height<256||d.width>512||d.height>512||bytes.byteLength>5*1024*1024)throw new Error("Malformed or oversized character reference.");
        const hash=await imageFingerprint(bytes),extension=mime==="image/png"?"png":mime==="image/jpeg"?"jpg":"webp";
        const objectKey="users/"+user.id+"/projects/"+projectId+"/character-references/"+characterId+"--"+generationId+"."+extension;
        await env.MEDIA.put(objectKey,bytes,{httpMetadata:{contentType:mime,cacheControl:"private, max-age=3600"},customMetadata:{userId:user.id,projectId,characterId,generationId,contentHash:hash}});
        character.character_reference_object_key=objectKey;
        character.character_reference_generated_at=new Date().toISOString();
        character.character_reference_sha256=hash;
        character.character_reference_mime_type=mime;
        const attached=await env.DB.prepare("UPDATE generations SET output_json=?,updated_at=unixepoch() WHERE id=? AND user_id=? AND output_json=?").bind(JSON.stringify(script),row.id,user.id,row.output_json).run();
        if(Number(attached.meta?.changes||0)!==1){await env.MEDIA.delete(objectKey).catch(()=>{});throw new Error("Character profile changed while generating reference. No reference attached.");}
        const output={character_id:characterId,character_name:character.name,object_key:objectKey,mime_type:mime,content_sha256:hash,bytes:bytes.byteLength,model:PORTRAIT_TEXT_MODEL};
        await env.DB.prepare("UPDATE generations SET status='completed',output_json=?,updated_at=unixepoch() WHERE id=? AND user_id=?").bind(JSON.stringify(output),generationId,user.id).run();
        return json({ok:true,character:{...character,reference_url:"/api/projects/"+projectId+"/characters/"+characterId+"/reference/image"}},201);
      }catch(error){
        await env.DB.prepare("UPDATE generations SET status='failed',error_message=?,updated_at=unixepoch() WHERE id=? AND user_id=?").bind(String(error.message||error).slice(0,500),generationId,user.id).run();
        const message=String(error.message||"Character reference generation failed.");
        return json({ok:false,error:message},isAIQuotaStop(error)||/limit|quota|billing|exceeded/i.test(message)?429:502);
      }
    }
    const charactersMatch=path.match(/^\/api\/projects\/([a-f0-9-]+)\/characters$/i);
    if(charactersMatch&&method==="POST"){
      const projectId=charactersMatch[1];
      try{
        const project=await env.DB.prepare("SELECT id FROM projects WHERE id=? AND user_id=?").bind(projectId,user.id).first();
        if(!project)return json({ok:false,error:"Project not found."},404);
        const body=await request.json().catch(()=>null);
        if(!body||!Array.isArray(body.characters))return json({ok:false,error:"Character profile data is missing or invalid. Please reload and try again."},400);
        const characters=body.characters.filter(c=>c&&typeof c==="object"&&!Array.isArray(c));
        if(characters.length>8)return json({ok:false,error:"A project can have up to 8 character profiles."},400);
        if(!characters.length)return json({ok:false,error:"No character profiles were provided. Nothing was changed."},400);
        const row=await env.DB.prepare("SELECT id,output_json FROM generations WHERE project_id=? AND user_id=? AND stage='script' AND status='completed' ORDER BY created_at DESC LIMIT 1").bind(projectId,user.id).first();
        if(!row)return json({ok:false,error:"Generate a script before editing character profiles."},409);
        let script;
        try{script=JSON.parse(row.output_json||"{}");}catch{throw new Error("The saved script data is damaged. Your character edits were not saved.");}
        if(!script||typeof script!=="object"||Array.isArray(script))throw new Error("The saved script data is invalid. Your character edits were not saved.");
        const previousCharacters=new Map((Array.isArray(script.characters)?script.characters:[]).filter(c=>c&&typeof c==="object").map(c=>[String(c.id||""),c]));
        const normalized=characters.map((c,i)=>{
          const id=String(c.id||("character-"+(i+1))).toLowerCase().replace(/[^a-z0-9-]+/g,"-").replace(/^-|-$/g,"").slice(0,80)||("character-"+(i+1));
          const previous=previousCharacters.get(id)||{};
          const next={...previous,id,name:String(c.name||"").trim().slice(0,80),role:String(c.role||"").trim().slice(0,180),visual_identity:String(c.visual_identity||"").trim().slice(0,600),signature_outfit:String(c.signature_outfit||"").trim().slice(0,350),distinctive_features:String(c.distinctive_features||"").trim().slice(0,350)};
          if(next.visual_identity!==String(previous.visual_identity||"")||next.signature_outfit!==String(previous.signature_outfit||"")||next.distinctive_features!==String(previous.distinctive_features||"")){delete next.character_reference_object_key;delete next.character_reference_generated_at;delete next.character_reference_sha256;delete next.character_reference_mime_type;}
          return next;
        }).filter(c=>c.name&&c.visual_identity);
        if(!normalized.length)return json({ok:false,error:"Each character needs both a name and a visual identity."},400);
        script.characters=normalized;
        const saved=await env.DB.prepare("UPDATE generations SET output_json=?,updated_at=unixepoch() WHERE id=? AND project_id=? AND user_id=? AND stage='script'").bind(JSON.stringify(script),row.id,projectId,user.id).run();
        if(Number(saved.meta?.changes||0)<1)return json({ok:false,error:"The character profiles could not be written. Please reload the project and try again."},409);
        return json({ok:true,characters:script.characters});
      }catch(error){
        console.error(JSON.stringify({event:"save_character_profiles_failed",project_id:projectId,error:String(error?.message||error).slice(0,500)}));
        return json({ok:false,error:"Could not save character profiles: "+String(error?.message||"database error").slice(0,240)},500);
      }
    }

    const visualImageMatch = path.match(/^\/api\/projects\/([a-f0-9-]+)\/visuals\/([a-f0-9-]+)\/image$/i);
    if (visualImageMatch && method === "GET") {
      const projectId=visualImageMatch[1], generationId=visualImageMatch[2];
      const project=await env.DB.prepare("SELECT id FROM projects WHERE id=? AND user_id=?").bind(projectId,user.id).first();
      if(!project)return json({ok:false,error:"Project not found."},404);
      const row=await env.DB.prepare("SELECT output_json FROM generations WHERE id=? AND project_id=? AND user_id=? AND stage='visuals' AND status='completed'").bind(generationId,projectId,user.id).first();
      if(!row)return json({ok:false,error:"Visual not found."},404);
      const meta=JSON.parse(row.output_json), object=await env.MEDIA.get(meta.object_key);
      if(!object)return json({ok:false,error:"Image file is missing from storage."},404);
      return new Response(object.body,{headers:{"content-type":meta.mime_type||"image/jpeg","content-length":String(meta.bytes),"cache-control":"private, no-store"}});
    }

    const visualsMatch = path.match(/^\/api\/projects\/([a-f0-9-]+)\/visuals$/i);
    if (visualsMatch && (method === "GET" || method === "POST")) {
      const projectId=visualsMatch[1];
      const project=await env.DB.prepare("SELECT * FROM projects WHERE id=? AND user_id=?").bind(projectId,user.id).first();
      if(!project)return json({ok:false,error:"Project not found."},404);
      if(method==="GET"){
        const rows=await env.DB.prepare("SELECT id,output_json,created_at FROM generations WHERE project_id=? AND user_id=? AND stage='visuals' AND status='completed' ORDER BY created_at DESC").bind(projectId,user.id).all();
        const latest=new Map();
        for(const row of (rows.results||[])){const meta=JSON.parse(row.output_json);if(!latest.has(meta.scene_number))latest.set(meta.scene_number,{generation_id:row.id,...meta,created_at:row.created_at});}
        return json({ok:true,visuals:[...latest.values()]});
      }
      if(!env.AI||typeof env.AI.run!=="function")return json({ok:false,error:"Cloudflare Workers AI binding AI is missing."},503);
      const body=await request.json().catch(()=>null);
      const sceneNumber=Number(body?.scene_number);
      if(!Number.isInteger(sceneNumber)||sceneNumber<1||sceneNumber>20)return json({ok:false,error:"Invalid scene number."},400);
      const scriptRow=await env.DB.prepare("SELECT output_json FROM generations WHERE project_id=? AND user_id=? AND stage='script' AND status='completed' ORDER BY created_at DESC LIMIT 1").bind(projectId,user.id).first();
      if(!scriptRow)return json({ok:false,error:"Generate a script before creating visuals."},409);
      const script=JSON.parse(scriptRow.output_json), scene=(script.scenes||[]).find(item=>Number(item.scene)===sceneNumber);
      if(!scene)return json({ok:false,error:"Scene not found in the saved script."},404);
      const scenes=script.scenes||[];
      const sceneIndex=scenes.findIndex(item=>Number(item.scene)===sceneNumber);
      const previousScene=sceneIndex>0?scenes[sceneIndex-1]:null;
      const nextScene=sceneIndex<scenes.length-1?scenes[sceneIndex+1]:null;
      const visualPrompt=String(scene.visual_prompt||"").trim();
      if(!visualPrompt)return json({ok:false,error:"This scene has no visual prompt."},422);
      const continuation=project.continuity_json?JSON.parse(project.continuity_json):null;
      const {prompt,continuityPrompt,sceneCharacters,version:visualDirectionVersion,shotHint}=visualBrief({project,script,scene,sceneIndex,continuation,previousScene});
      const continuityManifest=sceneContinuityManifest(script,scene,sceneCharacters);
      const continuityHash=await continuityFingerprint(continuityManifest);
      let referenceObjectKey=null,referenceSource=null,groupReference=null;
      // Prefer one stable series character-reference frame across all scenes and episodes.
      if(continuation?.character_reference_object_key||continuation?.reference_image_object_key){
        referenceObjectKey=continuation.character_reference_object_key||continuation.reference_image_object_key;
        referenceSource=continuation.character_reference_object_key?"series_character_reference":"previous_episode_ending";
      }
      if(!referenceObjectKey){
        const anchorRow=await env.DB.prepare("SELECT output_json FROM generations WHERE project_id=? AND user_id=? AND stage='visuals' AND status='completed' AND json_extract(output_json,'$.scene_number')=1 ORDER BY created_at DESC LIMIT 1").bind(projectId,user.id).first();
        if(anchorRow){try{const anchorMeta=JSON.parse(anchorRow.output_json||"{}");referenceObjectKey=anchorMeta.character_reference_object_key||anchorMeta.object_key||null;if(referenceObjectKey)referenceSource="project_character_reference";}catch{}}
      }
      // Older projects may not have a scene-one anchor yet; use the nearest earlier scene.
      if(!referenceObjectKey&&sceneIndex>0){
        for(let index=sceneIndex-1;index>=0;index--){
          const priorSceneNumber=Number(scenes[index].scene);
          const priorRow=await env.DB.prepare("SELECT output_json FROM generations WHERE project_id=? AND user_id=? AND stage='visuals' AND status='completed' AND json_extract(output_json,'$.scene_number')=? ORDER BY created_at DESC LIMIT 1").bind(projectId,user.id,priorSceneNumber).first();
          if(priorRow){try{const priorMeta=JSON.parse(priorRow.output_json||"{}");if(priorMeta.object_key){referenceObjectKey=priorMeta.object_key;referenceSource="previous_scene_"+priorSceneNumber;break;}}catch{}}
        }
      }
      // For a scene focused on one named character, prefer that character's own R2 reference portrait.
      let selectedCharacterReferenceId=null;
      if(sceneCharacters.length===1&&sceneCharacters[0].character_reference_object_key){
        if(!validCharacterReferenceKey(sceneCharacters[0].character_reference_object_key,user.id,sceneCharacters[0].id))return json({ok:false,error:"Invalid individual reference ownership."},403);
        referenceObjectKey=sceneCharacters[0].character_reference_object_key;
        referenceSource="individual_character_reference";
        selectedCharacterReferenceId=sceneCharacters[0].id;
      }
      if(sceneCharacters.length>1){
        const projectIds=[projectId];
        if(project.parent_project_id&&project.parent_project_id!==projectId)projectIds.push(project.parent_project_id);
        const candidates=await env.DB.prepare("SELECT project_id,output_json FROM generations WHERE user_id=? AND project_id IN (?,?) AND stage='visuals' AND status='completed' ORDER BY created_at DESC LIMIT 60").bind(user.id,projectId,projectIds[1]||projectId).all();
        groupReference=exactGroupReference(candidates.results,sceneCharacters,user.id,projectIds,sceneNumber,projectId);
        referenceObjectKey=groupReference?.key||null;referenceSource=groupReference?"matched_group_scene":null;selectedCharacterReferenceId=null;
      }
      if(Array.isArray(scene.character_ids)&&scene.character_ids.length===0){referenceObjectKey=null;referenceSource=null;selectedCharacterReferenceId=null;}
      if(referenceObjectKey&&!String(referenceObjectKey).startsWith("users/"+user.id+"/projects/"))return json({ok:false,error:"Invalid visual reference ownership."},403);
      const generationId=crypto.randomUUID();
      const preferredModel=PORTRAIT_TEXT_MODEL;
      await env.DB.prepare("INSERT INTO generations (id,project_id,user_id,stage,status,input_json) VALUES (?,?,?,'visuals','processing',?)").bind(generationId,projectId,user.id,JSON.stringify({model:preferredModel,scene_number:sceneNumber,prompt,reference_object_key:referenceObjectKey,reference_source:referenceSource})).run();
      try{
        let bytes=null,actualModel=preferredModel,continuityMode=referenceObjectKey?"image-to-image":"text-to-image",continuityFallback=null,referenceStrength=null;
        const decodeBase64=value=>{const binary=atob(value),output=new Uint8Array(binary.length);for(let index=0;index<binary.length;index++)output[index]=binary.charCodeAt(index);return output;};
        const readImageResult=async result=>{
          if(typeof result==="string")return decodeBase64(result);
          if(result?.image&&typeof result.image==="string")return decodeBase64(result.image);
          if(result?.image instanceof Uint8Array)return result.image;
          if(result instanceof ArrayBuffer)return new Uint8Array(result);
          if(ArrayBuffer.isView(result))return new Uint8Array(result.buffer,result.byteOffset,result.byteLength);
          if(typeof ReadableStream!=="undefined"&&result instanceof ReadableStream)return new Uint8Array(await new Response(result).arrayBuffer());
          throw new Error("Image model returned an unsupported image response.");
        };
        const inputs=[],labels=[],referenceIds=[];
        // Prefer verified individual references. Existing large portraits remain reusable
        // as stored assets but cannot be sent directly to Klein's 512px input limit.
        for(const c of sceneCharacters.slice(0,4)){
          if(!c.character_reference_object_key)continue;
          const verified=await readCharacterReference(env,c,user.id);
          const d=verified&&imageDimensions(verified.bytes);
          if(verified&&d&&d.width<=512&&d.height<=512){inputs.push(verified.bytes);labels.push(c.name);referenceIds.push(c.id);}
        }
        if(!inputs.length&&referenceObjectKey&&!selectedCharacterReferenceId){
          const object=await env.MEDIA.get(referenceObjectKey);
          if(object&&Number(object.size)<=5*1024*1024){
            const candidate=new Uint8Array(await object.arrayBuffer()),d=imageDimensions(candidate);
            if(d&&d.width<=512&&d.height<=512&&(!groupReference||await imageFingerprint(candidate)===groupReference.sha256)){
              inputs.push(candidate);labels.push("previous scene");
            }
          }
        }
        const instruction=inputs.length?continuityPrompt+" Reference order: "+labels.map((name,i)=>"image "+i+" = "+name).join("; ")+".":prompt;
        continuityMode=inputs.length?"image-to-image":referenceObjectKey?"text-fallback":"text-to-image";
        if(referenceObjectKey&&!inputs.length)continuityFallback="Reference unavailable or exceeds 512px model limit; text-only conditioning.";
        if(referenceIds.length){referenceSource=referenceIds.length>1?"multi_individual_reference":"individual_character_reference";referenceObjectKey=sceneCharacters.find(c=>c.id===referenceIds[0])?.character_reference_object_key||null;selectedCharacterReferenceId=referenceIds.length===1?referenceIds[0]:null;}
        if(!inputs.length){referenceObjectKey=null;referenceSource=null;selectedCharacterReferenceId=null;}
        const result=await runTrackedAI(env,{user_id:user.id,project_id:projectId,generation_id:generationId,stage:"visuals",input_characters:instruction.length,input_bytes:inputs.reduce((sum,b)=>sum+b.byteLength,0)},PORTRAIT_TEXT_MODEL,portraitInput(instruction,inputs));
        bytes=await readImageResult(result);
        const mimeType=imageMime(bytes);
        if(!mimeType)throw new Error("Image model returned an unsupported, malformed or oversized image.");
        const dimensions=validatePortraitImage(bytes);
        const contentHash=await imageFingerprint(bytes);
        const duplicate=await env.DB.prepare("SELECT id FROM generations WHERE project_id=? AND user_id=? AND stage='visuals' AND status='completed' AND json_extract(output_json,'$.scene_number')<>? AND json_extract(output_json,'$.content_sha256')=? LIMIT 1").bind(projectId,user.id,sceneNumber,contentHash).first();
        if(duplicate)throw new Error("Generated image duplicates another scene; no duplicate asset saved.");
        const extension=mimeType==="image/png"?"png":mimeType==="image/jpeg"?"jpg":"webp";
        const objectKey="users/"+user.id+"/projects/"+projectId+"/visuals/"+generationId+"."+extension;
        await env.MEDIA.put(objectKey,bytes,{httpMetadata:{contentType:mimeType,cacheControl:"private, max-age=3600"},customMetadata:{userId:user.id,projectId,generationId,sceneNumber:String(sceneNumber),continuityMode,contentHash}});
        // Scene one becomes the persistent character-reference frame. Reuse it instead of
        // generating an extra portrait, keeping image-generation cost and storage low.
        const characterReferenceObjectKey=referenceObjectKey||objectKey;
        const output={object_key:objectKey,mime_type:mimeType,bytes:bytes.byteLength,content_sha256:contentHash,visual_direction_version:visualDirectionVersion,continuity_qc_profile:CONTINUITY_QC_PROFILE,continuity_fingerprint:continuityHash,image_profile:PORTRAIT_IMAGE_PROFILE,width:dimensions.width,height:dimensions.height,camera_hint:shotHint,character_ids:sceneCharacters.map(c=>c.id).filter(Boolean),character_dna_version:CHARACTER_DNA_VERSION,equipment_continuity_version:EQUIPMENT_CONTINUITY_VERSION,world_continuity_version:WORLD_CONTINUITY_VERSION,location_id:scene.location_id||null,character_equipment:Object.fromEntries(sceneCharacters.map(c=>[c.id,normalizeEquipmentState(scene?.character_equipment?.[c.id],c)])),cast_conditioning:sceneCharacters.length>1?(inputs.length>1?"multi_individual_reference":groupReference&&labels[0]==="previous scene"?"matched_group_reference":"balanced_text_cast"):sceneCharacters.length===1?(referenceIds.length===1?"individual_reference":"single_cast_prompt"):"no_named_cast",group_reference_verified:Boolean(groupReference&&inputs.length===1&&labels[0]==="previous scene"&&continuityMode==="image-to-image"),individual_reference_count:referenceIds.length,individual_reference_ids:referenceIds,provider:"cloudflare-workers-ai",model:actualModel,scene_number:sceneNumber,prompt,continuity_mode:continuityMode,reference_source:referenceSource,reference_object_key:referenceObjectKey,reference_strength:referenceStrength,character_reference_object_key:characterReferenceObjectKey,character_reference_source:referenceSource==="individual_character_reference"?"individual_character_reference":referenceObjectKey?"reused_existing_anchor":"scene_1_anchor",character_reference_id:selectedCharacterReferenceId,continuity_fallback_error:continuityFallback};
        await env.DB.prepare("UPDATE generations SET status='completed',output_json=?,updated_at=unixepoch() WHERE id=? AND user_id=?").bind(JSON.stringify(output),generationId,user.id).run();
        return json({ok:true,generation_id:generationId,visual:{generation_id:generationId,...output}},201);      }catch(error){
        await env.DB.prepare("UPDATE generations SET status='failed',error_message=?,updated_at=unixepoch() WHERE id=? AND user_id=?").bind(String(error.message||error).slice(0,500),generationId,user.id).run();
        const message=String(error.message||"Visual generation failed.");
        return json({ok:false,error:message},isAIQuotaStop(error)||/limit|quota|billing|exceeded/i.test(message)?429:502);
      }
    }

    const subtitlesMatch = path.match(/^\/api\/projects\/([a-f0-9-]+)\/subtitles$/i);
    if (subtitlesMatch && (method === "GET" || method === "POST" || method === "PUT")) {
      const projectId = subtitlesMatch[1];
      const project = await env.DB.prepare("SELECT id, duration_seconds FROM projects WHERE id = ? AND user_id = ?").bind(projectId, user.id).first();
      if (!project) return json({ ok: false, error: "Project not found." }, 404);
      if (method === "PUT") {
        const saved = await env.DB.prepare("SELECT id, output_json FROM generations WHERE project_id = ? AND user_id = ? AND stage = 'subtitles' AND status = 'completed' AND json_array_length(json_extract(output_json, '$.cues')) > 0 ORDER BY created_at DESC LIMIT 1").bind(projectId, user.id).first();
        if (!saved) return json({ ok: false, error: "Generate subtitles before editing caption text or timing." }, 409);
        let subtitleData;
        try { subtitleData = JSON.parse(saved.output_json || "{}"); } catch { subtitleData = {}; }
        const body = await request.json().catch(() => null);
        if (!Array.isArray(body?.cues) || body.cues.length < 1 || body.cues.length > 500) {
          return json({ ok: false, error: "Submit between 1 and 500 caption lines." }, 400);
        }
        const duration = Number(subtitleData.duration_seconds) || Math.max(...(subtitleData.cues || []).map(cue => Number(cue.end) || 0));
        if (!Number.isFinite(duration) || duration <= 0) return json({ ok: false, error: "The saved subtitle duration is invalid. Regenerate subtitles." }, 409);
        const existingCues = Array.isArray(subtitleData.cues) ? subtitleData.cues : [];
        let cues = [];
        let previousStart = -1;
        for (let index = 0; index < body.cues.length; index++) {
          const item = body.cues[index] || {};
          if (item.start === null || item.end === null || item.start === "" || item.end === "") {
            return json({ ok: false, error: "Caption " + (index + 1) + " needs both start and end times." }, 400);
          }
          const start = Number(item.start), end = Number(item.end);
          const text = String(item.text || "").replace(/\s+/g, " ").trim();
          if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end - start < 0.08 || end > duration + 0.25) {
            return json({ ok: false, error: "Caption " + (index + 1) + " has invalid timing. Keep it within the " + duration.toFixed(2) + " second audio duration." }, 400);
          }
          if (start < previousStart) return json({ ok: false, error: "Caption start times must stay in chronological order." }, 400);
          if (!text || text.length > 180) return json({ ok: false, error: "Caption " + (index + 1) + " must contain 1–180 characters." }, 400);
          previousStart = start;
          const previousCue = existingCues[index] || {};
          const textId = String(item.text_id ?? previousCue.text_id ?? "").replace(/\s+/g, " ").trim().slice(0, 180);
          cues.push({
            index: index + 1,
            start: Number(start.toFixed(3)),
            end: Number(end.toFixed(3)),
            text,
            ...(textId ? { text_id: textId } : {}),
            ...(text===String(previousCue.text||"").trim()&&Math.abs(start-Number(previousCue.start))<.001&&Math.abs(end-Number(previousCue.end))<.001&&Array.isArray(previousCue.words)?{words:previousCue.words}:{})
          });
        }
        subtitleData.cues = cues;
        subtitleData.languages = cues.some(cue => cue.text_id) ? ["en", "id"] : ["en"];
        subtitleData.edited_at = new Date().toISOString();
        subtitleData.edit_source = "user";
        await env.DB.prepare("UPDATE generations SET output_json = ?, updated_at = unixepoch() WHERE id = ? AND project_id = ? AND user_id = ? AND stage = 'subtitles' AND status = 'completed'")
          .bind(JSON.stringify(subtitleData), saved.id, projectId, user.id).run();
        return json({ ok: true, subtitles: subtitleData, generation_id: saved.id });
      }
      if (method === "GET") {
        const saved = await env.DB.prepare("SELECT id, output_json, created_at FROM generations WHERE project_id = ? AND user_id = ? AND stage = 'subtitles' AND status = 'completed' AND json_array_length(json_extract(output_json, '$.cues')) > 0 ORDER BY created_at DESC LIMIT 1").bind(projectId, user.id).first();
        return json({ ok: true, subtitles: saved ? JSON.parse(saved.output_json) : null, generation_id: saved?.id || null });
      }
      if (method === "POST") {
        const body = await request.json().catch(() => null);
        if (body?.action === "translate") {
          const saved = await env.DB.prepare("SELECT id, output_json FROM generations WHERE project_id = ? AND user_id = ? AND stage = 'subtitles' AND status = 'completed' AND json_array_length(json_extract(output_json, '$.cues')) > 0 ORDER BY created_at DESC LIMIT 1").bind(projectId, user.id).first();
          if (!saved) return json({ ok: false, error: "Generate English subtitles before translating them." }, 409);
          let subtitleData = {};
          try { subtitleData = JSON.parse(saved.output_json || "{}"); } catch {}
          if (!Array.isArray(subtitleData.cues) || !subtitleData.cues.length) return json({ ok: false, error: "No English subtitle cues are available to translate." }, 409);
          try {
            const translated = await translateSubtitleCues(env, subtitleData.cues);
            subtitleData.cues = translated.cues;
            subtitleData.languages = ["en", "id"];
            subtitleData.translation = {
              status: "complete",
              language: "id",
              language_name: "Bahasa Indonesia",
              provider: translated.provider,
              model: translated.model,
              updated_at: new Date().toISOString()
            };
            subtitleData.edited_at = new Date().toISOString();
            await env.DB.prepare("UPDATE generations SET output_json = ?, updated_at = unixepoch() WHERE id = ? AND project_id = ? AND user_id = ? AND stage = 'subtitles' AND status = 'completed'")
              .bind(JSON.stringify(subtitleData), saved.id, projectId, user.id).run();
            return json({ ok: true, subtitles: subtitleData, generation_id: saved.id });
          } catch (error) {
            return json({ ok: false, error: String(error?.message || error).slice(0, 420) }, 502);
          }
        }
      }
      if (!env.AI || typeof env.AI.run !== "function") return json({ ok: false, error: "Speech recognition is unavailable. Check the Workers AI binding." }, 503);
      const scriptRow = await env.DB.prepare("SELECT id, output_json FROM generations WHERE project_id = ? AND user_id = ? AND stage = 'script' AND status = 'completed' ORDER BY created_at DESC LIMIT 1").bind(projectId, user.id).first();
      if (!scriptRow) return json({ ok: false, error: "Generate a script before creating subtitles." }, 409);
      let sourceScript = {};
      try { sourceScript = JSON.parse(scriptRow.output_json || "{}"); } catch { sourceScript = {}; }
      const sourceNarration = String(sourceScript.narration || (sourceScript.scenes || []).map(scene => scene.voiceover || "").join(" ")).trim();
      const voiceRow = await env.DB.prepare("SELECT output_json FROM generations WHERE project_id = ? AND user_id = ? AND stage = 'voice' AND status = 'completed' AND json_extract(input_json, '$.script_generation_id') = ? ORDER BY created_at DESC LIMIT 1").bind(projectId, user.id, scriptRow.id).first();
      if (!voiceRow) return json({ ok: false, error: "Generate the voice-over first. Subtitles are now synchronized from the actual audio." }, 409);
      let voiceMeta;
      try { voiceMeta = JSON.parse(voiceRow.output_json || "{}"); } catch { voiceMeta = {}; }
      if (!voiceMeta.object_key) return json({ ok: false, error: "The saved voice-over file could not be located. Regenerate the voice-over and try again." }, 404);
      const audioObject = await env.MEDIA.get(voiceMeta.object_key);
      if (!audioObject) return json({ ok: false, error: "The voice-over audio is missing from storage. Regenerate it and try again." }, 404);
      const audioBytes = new Uint8Array(await audioObject.arrayBuffer());
      if (!audioBytes.byteLength) return json({ ok: false, error: "The voice-over audio is empty. Regenerate it and try again." }, 422);
      if (audioBytes.byteLength > 5 * 1024 * 1024) return json({ ok: false, error: "This voice-over is larger than the current 5 MB transcription limit." }, 413);
      const generationId = crypto.randomUUID();
      await env.DB.prepare("INSERT INTO generations (id, project_id, user_id, stage, status, input_json) VALUES (?, ?, ?, 'subtitles', 'processing', ?)").bind(generationId, projectId, user.id, JSON.stringify({ source: "saved voice-over audio", timing: "audio-aligned", model: "@cf/openai/whisper" })).run();
      try {
        const rawResult = await runTrackedAI(env,{user_id:user.id,project_id:projectId,generation_id:generationId,stage:"subtitles",input_bytes:audioBytes.byteLength},"@cf/openai/whisper",{ audio: Array.from(audioBytes) });
        const transcription = rawResult?.response || rawResult || {};
        const rawWords = Array.isArray(transcription.words) ? transcription.words : (Array.isArray(transcription.segments) ? transcription.segments.flatMap(segment => Array.isArray(segment.words) ? segment.words : []) : []);
        const captionAliases=safeCaptionAliases(sourceNarration,voiceMeta.pronunciation_dictionary);
        const recognizedWords = rawWords.map(item => ({ word: String(item.word || "").trim(), start: Number(item.start), end: Number(item.end) }))
          .filter(item => item.word && Number.isFinite(item.start) && Number.isFinite(item.end) && item.end > item.start && item.start >= 0);
        const words=restoreCaptionWords(recognizedWords,captionAliases);
        let cues = [];
        if (words.length) {
          // Build compact, phrase-level captions from Whisper word timestamps.
          // Keep real word timing; never estimate per-word timing from a sentence.
          let group = [];
          const flush = () => {
            if (!group.length) return;
            const start = Math.max(0, group[0].start - 0.04);
            const end = Math.max(start + 0.2, group[group.length - 1].end + 0.07);
            const text = group.map(item => item.word).join(" ")
              .replace(/\\s+([,.;!?])/g, "$1")
              .replace(/\\s+([’'])/g, "$1")
              .replace(/\\s+(:)/g, "$1")
              .trim();
            cues.push({ index: cues.length + 1, start: Number(start.toFixed(3)), end: Number(end.toFixed(3)), text, words:group.map(w=>({word:w.word,start:Number(w.start.toFixed(3)),end:Number(w.end.toFixed(3))})) });
            group = [];
          };
          for (const item of words) {
            const candidate = group.concat(item);
            const candidateText = candidate.map(word => word.word).join(" ").replace(/\s+([,.;!?])/g, "$1");
            const gap = group.length ? Math.max(0, item.start - group[group.length - 1].end) : 0;
            const phraseEnds = /[.!?]["')\]]?$/.test(item.word);
            // Compact phrase cards are easier to read on a phone than long transcript strips.
            // Preserve Whisper's real word timestamps instead of estimating cue timing.
            const tooLong = candidate.length > 4 || candidateText.length > 30;
            const tooSlow = group.length && item.end - group[0].start > 1.9;
            if (group.length && (tooLong || tooSlow || gap > 0.32 || (phraseEnds && candidate.length >= 2))) flush();
            group.push(item);
            if (phraseEnds && group.length >= 2) flush();
          }
          flush();
        } else if (typeof transcription.vtt === "string") {
          const parseVttTime = value => {
            const match = value.trim().match(/(?:(\d{2}):)?(\d{2}):(\d{2})[.,](\d{3})/);
            return match ? (Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / 1000) : NaN;
          };
          const lines = transcription.vtt.replace(/^WEBVTT[^\n]*\n/i, "").split(/\n\s*\n/);
          for (const block of lines) {
            const rows = block.split(/\n/).map(line => line.trim()).filter(Boolean);
            const timingIndex = rows.findIndex(line => line.includes("-->"));
            if (timingIndex < 0) continue;
            const times = rows[timingIndex].split("-->");
            const cueStart = parseVttTime(times[0]), cueEnd = parseVttTime(times[1] || "");
            const caption = restoreCaptionText(rows.slice(timingIndex + 1).join(" ").trim(),captionAliases);
            if (caption && Number.isFinite(cueStart) && Number.isFinite(cueEnd) && cueEnd > cueStart) cues.push({ index: cues.length + 1, start: Number(cueStart.toFixed(3)), end: Number(cueEnd.toFixed(3)), text: caption });
          }
        }
        if (!cues.length) throw new Error("Speech recognition returned no usable timestamps. Please regenerate the voice-over and retry subtitles.");
        const rawWhisperTranscript = String(transcription.text || cues.map(cue => cue.text).join(" ")).trim();
        const whisperTranscript = restoreCaptionText(rawWhisperTranscript,captionAliases);
        const normalizeForMatch = value => String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(token => token.length > 1);
        const expectedTokens = normalizeForMatch(sourceNarration);
        const heardTokens = normalizeForMatch(whisperTranscript);
        const heardSet = new Set(heardTokens);
        const matchedTokens = expectedTokens.filter(token => heardSet.has(token)).length;
        const matchScore = expectedTokens.length ? matchedTokens / expectedTokens.length : 1;
        const whisperDuration = Number(Math.max(...cues.map(cue => cue.end)).toFixed(3));
        let subtitleSource = "whisper-audio";
        let timingMode = words.length?"word-timestamps":"audio-aligned";
        // Bad ASR can produce plausible timestamps but completely wrong words.
        // Prefer the approved script over visibly corrupted captions.
        if (sourceNarration && matchScore < 0.72) {
          const sentences = sourceNarration.match(/[^.!?]+[.!?]+|[^.!?]+$/g)?.map(value => value.trim()).filter(Boolean) || [sourceNarration];
          // Keep fallback captions compact and phone-readable instead of showing a whole
          // narration sentence at once. Preserve punctuation on the final phrase.
          const phrases = [];
          for (const sentence of sentences) {
            const tokens = sentence.trim().split(/\s+/).filter(Boolean);
            let group = [];
            for (const token of tokens) {
              const candidate = group.concat(token);
              const candidateText = candidate.join(" ");
              if (group.length && (candidate.length > 4 || candidateText.length > 30)) {
                phrases.push(group.join(" "));
                group = [token];
              } else {
                group = candidate;
              }
            }
            if (group.length) phrases.push(group.join(" "));
          }
          const totalWords = phrases.reduce((sum, phrase) => sum + normalizeForMatch(phrase).length, 0) || 1;
          let elapsed = 0;
          cues = phrases.map((phrase, index) => {
            const wordsInPhrase = normalizeForMatch(phrase).length;
            const start = elapsed;
            elapsed += whisperDuration * wordsInPhrase / totalWords;
            return { index: index + 1, start: Number(start.toFixed(3)), end: Number(elapsed.toFixed(3)), text: phrase };
          }).filter(cue => cue.end > cue.start);
          if (cues.length) cues[cues.length - 1].end = whisperDuration;
          subtitleSource = "script-fallback-low-whisper-confidence";
          timingMode = "estimated-from-script-and-audio-duration";
        }
        if (!cues.length) throw new Error("Whisper returned a transcript, but no usable subtitle phrases could be built from the saved script. Check the project narration and regenerate the script if it is empty.");
        let subtitleTranslation = { cues, provider: null, model: null, error: null };
        try {
          subtitleTranslation = await translateSubtitleCues(env, cues);
          cues = subtitleTranslation.cues;
        } catch (translationError) {
          subtitleTranslation.error = String(translationError?.message || translationError).slice(0, 360);
          console.warn(JSON.stringify({
            event: "subtitle_translation_pending",
            project_id: projectId,
            generation_id: generationId,
            error: subtitleTranslation.error
          }));
        }
        const duration = Number(Math.max(...cues.map(cue => cue.end)).toFixed(3));
        if (!Number.isFinite(duration) || duration <= 0) throw new Error("Subtitle timing is invalid. Regenerate the voice-over and try again.");
        const bilingualReady = cues.length > 0 && cues.every(cue => String(cue.text_id || "").trim());
        const subtitleData = { format: "webvtt", timing: timingMode, source: subtitleSource, model: "@cf/openai/whisper", languages: bilingualReady ? ["en", "id"] : ["en"], translation: { status: bilingualReady ? "complete" : "pending", language: "id", language_name: "Bahasa Indonesia", provider: subtitleTranslation.provider, model: subtitleTranslation.model, error: subtitleTranslation.error || null }, duration_seconds: duration, word_count: recognizedWords.length || Number(transcription.word_count) || 0, transcript: whisperTranscript.slice(0, 12000), raw_transcript: rawWhisperTranscript.slice(0,12000), pronunciation_aliases:captionAliases.length, script_match_score: Number(matchScore.toFixed(3)), quality_check: matchScore < 0.72 ? "low-whisper-match-script-fallback-used" : "whisper-transcript-accepted", cues };
        await env.DB.prepare("UPDATE generations SET status='completed', input_json=?, output_json=?, updated_at=unixepoch() WHERE id=? AND user_id=?").bind(JSON.stringify({ source: "saved voice-over audio", timing: timingMode, model: "@cf/openai/whisper", audio_bytes: audioBytes.byteLength, script_match_score: Number(matchScore.toFixed(3)), subtitle_source: subtitleSource, translation_provider: subtitleTranslation.provider, translation_model: subtitleTranslation.model, translation_status: bilingualReady ? "complete" : "pending", languages: bilingualReady ? ["en", "id"] : ["en"] }), JSON.stringify(subtitleData), generationId, user.id).run();
        return json({ ok: true, subtitles: subtitleData, generation_id: generationId }, 201);
      } catch (error) {
        await env.DB.prepare("UPDATE generations SET status='failed', error_message=?, updated_at=unixepoch() WHERE id=? AND user_id=?").bind(String(error.message || error).slice(0, 500), generationId, user.id).run();
        const message = String(error.message || "Speech recognition failed.");
        return json({ ok: false, error: message }, isAIQuotaStop(error)||/limit|quota|billing|credit|exceeded/i.test(message) ? 429 : 502);
      }
    }

    const existingScriptMatch = path.match(/^\/api\/projects\/([a-f0-9-]+)\/script$/i);
    if(existingScriptMatch&&method==="GET"){
      const projectId=existingScriptMatch[1];
      const project=await env.DB.prepare("SELECT id FROM projects WHERE id=? AND user_id=?").bind(projectId,user.id).first();
      if(!project)return json({ok:false,error:"Project not found."},404);
      const result=await env.DB.prepare("SELECT id,status,output_json,error_message,created_at FROM generations WHERE project_id=? AND user_id=? AND stage='script' ORDER BY created_at DESC LIMIT 1").bind(projectId,user.id).first();
      return json({ok:true,script:result?.status==="completed"&&result.output_json?JSON.parse(result.output_json):null,generation_id:result?.id||null,status:result?.status||"empty",error:result?.error_message||null,created_at:result?.created_at||null});
    }

    const continueMatch = path.match(/^\/api\/projects\/([a-f0-9-]+)\/continue$/i);
    if (continueMatch && method === "POST") {
      const parentId = continueMatch[1];
      const parent = await env.DB.prepare("SELECT * FROM projects WHERE id=? AND user_id=?").bind(parentId,user.id).first();
      if (!parent) return json({ok:false,error:"Source project not found."},404);
      const scriptRow = await env.DB.prepare("SELECT id,output_json FROM generations WHERE project_id=? AND user_id=? AND stage='script' AND status='completed' ORDER BY created_at DESC LIMIT 1").bind(parentId,user.id).first();
      if (!scriptRow) return json({ok:false,error:"Generate the source episode script before continuing it."},409);
      const previousScript = JSON.parse(scriptRow.output_json);
      const previousScenes = Array.isArray(previousScript.scenes)?previousScript.scenes:[];
      const lastScene = previousScenes[previousScenes.length-1] || {};
      const visualRows = await env.DB.prepare("SELECT output_json FROM generations WHERE project_id=? AND user_id=? AND stage='visuals' AND status='completed' ORDER BY created_at DESC LIMIT 30").bind(parentId,user.id).all();
      let endingVisual = null, endingVisualSceneNumber = null, characterReferenceObjectKey = null;
      let exactEndingFound=false;
      for (const row of (visualRows.results||[])) {
        try {
          const meta=JSON.parse(row.output_json||"{}");
          if(!characterReferenceObjectKey&&meta.character_reference_object_key)characterReferenceObjectKey=meta.character_reference_object_key;
          if(!characterReferenceObjectKey&&Number(meta.scene_number)===1&&meta.object_key)characterReferenceObjectKey=meta.object_key;
          if(!endingVisual&&meta.object_key){endingVisual=meta;endingVisualSceneNumber=Number(meta.scene_number)||null;}
          if(!exactEndingFound&&Number(meta.scene_number)===Number(lastScene.scene)&&meta.object_key){endingVisual=meta;endingVisualSceneNumber=Number(meta.scene_number)||null;exactEndingFound=true;}
        } catch {}
      }
      const episodeNumber = Math.max(1,Number(parent.episode_number)||1)+1;
      let priorContinuity={};
      try{priorContinuity=JSON.parse(parent.continuity_json||"{}")||{};}catch{}
      const rootProjectId = priorContinuity.root_project_id || parent.parent_project_id || parent.id;
      const rootTitle = String(parent.title||"Untitled series").replace(/\s+—\s+Part\s+\d+$/i,"");
      const continuity = {
        root_project_id:rootProjectId, episode_number:episodeNumber, previous_project_id:parentId,
        previous_title:previousScript.title||parent.title,
        previous_characters:(Array.isArray(previousScript.characters)?previousScript.characters:[]).slice(0,8).map(characterContinuitySnapshot).filter(c=>c.id&&c.name&&c.visual_identity),
        equipment_state:previousScript.equipment_state||{},
        pronunciation_dictionary:mergePronunciations(priorContinuity.pronunciation_dictionary,previousScript.pronunciation_dictionary),
        world_bible:String(previousScript.world_bible||priorContinuity.world_bible||"").slice(0,800),
        world_locations:(Array.isArray(previousScript.world_locations)?previousScript.world_locations:Array.isArray(priorContinuity.world_locations)?priorContinuity.world_locations:[]).slice(0,24).map(normalizeLocationDNA).filter(l=>l.id&&l.name),
        previous_narration:String(previousScript.narration||"").slice(-2600),
        previous_ending_voiceover:String(lastScene.voiceover||"").slice(0,900),
        previous_ending_visual_prompt:String(lastScene.visual_prompt||endingVisual?.prompt||"").slice(0,1000),
        series_summary:String(previousScript.series_summary||previousScript.narration||"").slice(-2600),
        character_bible:String(previousScript.character_bible||previousScenes.map(scene=>String(scene.visual_prompt||"")).join(" | ")).slice(0,1400),
        ending_state:String(previousScript.ending_state||lastScene.voiceover||"").slice(0,1000),
        reference_image_object_key:endingVisual?.object_key||null,
        character_reference_object_key:characterReferenceObjectKey||endingVisual?.object_key||null,
        reference_scene_number:endingVisualSceneNumber,
        visual_reference_available:Boolean(characterReferenceObjectKey||endingVisual?.object_key),
        character_reference_available:Boolean(characterReferenceObjectKey||endingVisual?.object_key), style:parent.style, language:"en"
      };
      const id=crypto.randomUUID();
      const title=rootTitle+" — Part "+episodeNumber;
      await env.DB.prepare("INSERT INTO projects (id,user_id,title,topic,status,aspect_ratio,language,duration_seconds,style,parent_project_id,episode_number,continuity_json) VALUES (?,?,?,?,'draft','9:16','en',?,?,?,?,?)")
        .bind(id,user.id,title,parent.topic||rootTitle,parent.duration_seconds||45,parent.style||"storytelling",parentId,episodeNumber,JSON.stringify(continuity)).run();
      return json({ok:true,project:{id,title,topic:parent.topic,status:"draft",aspect_ratio:"9:16",language:"en",duration_seconds:parent.duration_seconds||45,style:parent.style,parent_project_id:parentId,episode_number:episodeNumber},continuation:{episode_number:episodeNumber,visual_reference_available:Boolean(endingVisual?.object_key),reference_scene_number:endingVisualSceneNumber}},201);
    }
    const pipelineMatch=path.match(/^\/api\/projects\/([a-f0-9-]{36})\/pipeline$/i);
    if(pipelineMatch&&method==="GET"){
      const project=await env.DB.prepare("SELECT id,title,status,updated_at FROM projects WHERE id=? AND user_id=?").bind(pipelineMatch[1],user.id).first();
      if(!project)return json({ok:false,error:"Project not found."},404);
      const result=await env.DB.prepare("SELECT stage,status,COUNT(*) AS count,MAX(updated_at) AS updated_at FROM generations WHERE project_id=? AND user_id=? AND stage IN ('script','voice','visuals','subtitles') GROUP BY stage,status").bind(project.id,user.id).all();
      if(!Array.isArray(result.results))return json({ok:false,error:"Pipeline records unavailable."},503);
      return json({ok:true,profile:"project-pipeline-v2",project,records:result.results,checked_at:new Date().toISOString(),note:"Stored generation attempts; completed counts may include earlier versions. Not current asset readiness, render progress or publication confirmation."});
    }
    if (path === "/api/projects" && method === "GET") {
      const result = await env.DB.prepare(
        "SELECT id, title, topic, status, aspect_ratio, language, duration_seconds, style, parent_project_id, episode_number, created_at, updated_at FROM projects WHERE user_id = ? ORDER BY created_at DESC LIMIT 100"
      ).bind(user.id).all();
      return json({ ok: true, projects: result.results || [] });
    }
    if (path === "/api/projects" && method === "POST") {
      const body = await request.json().catch(() => null);
      const topic = String(body?.topic || "").trim();
      if (topic.length < 5 || topic.length > 5000) return json({ ok: false, error: "Topic must be between 5 and 5000 characters." }, 400);
      const language = "en";
      const duration = [30, 45, 60].includes(Number(body?.duration)) ? Number(body.duration) : 45;
      const styles = ["storytelling", "anime", "educational", "toplist", "motivation", "news"];
      const style = styles.includes(body?.style) ? body.style : "storytelling";
      const id = crypto.randomUUID();
      const title = topic.length > 72 ? topic.slice(0, 69) + "..." : topic;
      await env.DB.prepare(
        "INSERT INTO projects (id, user_id, title, topic, status, aspect_ratio, language, duration_seconds, style) VALUES (?, ?, ?, ?, 'draft', '9:16', ?, ?, ?)"
      ).bind(id, user.id, title, topic, language, duration, style).run();
      return json({ ok: true, project: { id, title, topic, status: "draft", aspect_ratio: "9:16", language, duration, style } }, 201);
    }
    return json({ ok: false, error: "Not found" }, 404);
  }

  return json({ ok: false, error: "Not found" }, 404);
}

async function createProductionProjectForSchedule(env,schedule){
  const now=Math.floor(Date.now()/1000),projectId=crypto.randomUUID(),generationId=crypto.randomUUID();
  try{
    const title=String(schedule.topic||"Untitled video").slice(0,72);
    await env.DB.prepare("INSERT INTO projects (id,user_id,title,topic,status,aspect_ratio,language,duration_seconds,style) VALUES (?,?,?,?,'queued','9:16','en',?,?)")
      .bind(projectId,schedule.user_id,title,schedule.topic,schedule.duration_seconds,schedule.style).run();
    const input={topic:schedule.topic,language:"en",duration_seconds:schedule.duration_seconds,style:schedule.style,scheduled_production_id:schedule.id,queued_at:new Date().toISOString()};
    await env.DB.prepare("INSERT INTO generations (id,project_id,user_id,stage,status,input_json) VALUES (?,?,?,'script','queued',?)")
      .bind(generationId,projectId,schedule.user_id,JSON.stringify(input)).run();
    await env.DB.prepare("UPDATE production_schedules SET project_id=?,status='script_queued',error_message=NULL,updated_at=? WHERE id=? AND status='starting'")
      .bind(projectId,now,schedule.id).run();
    await env.JOBS.send({type:"generate_script",generation_id:generationId,project_id:projectId,user_id:schedule.user_id});
    return {ok:true,project_id:projectId,generation_id:generationId};
  }catch(error){
    const detail=String(error?.message||error).slice(0,500);
    await env.DB.prepare("UPDATE production_schedules SET status='failed',error_message=?,updated_at=? WHERE id=? AND status IN ('starting','script_queued')").bind(detail,now,schedule.id).run();
    await env.DB.prepare("UPDATE projects SET status='failed',updated_at=? WHERE id=?").bind(now,projectId).run().catch(()=>{});
    await env.DB.prepare("UPDATE generations SET status='failed',error_message=?,updated_at=? WHERE id=?").bind(detail,now,generationId).run().catch(()=>{});
    throw error;
  }
}

async function processScheduledDispatchMessage(message,env){
  const body=message.body||{},dueAt=Math.floor(Number(body.due_at)||0),now=Math.floor(Date.now()/1000);
  if(!["production","publish_job"].includes(body.kind)||!dueAt){message.ack();return;}
  if(dueAt>now){
    try{
      await env.JOBS.send(body,{delaySeconds:Math.min(72000,Math.max(1,dueAt-now))});
      message.ack();
    }catch(error){
      console.error(JSON.stringify({event:"scheduled_dispatch_reschedule_failed",kind:body.kind,error:String(error?.message||error).slice(0,240)}));
      message.retry({delaySeconds:30});
    }
    return;
  }
  if(body.kind==="production"){
    const schedule=await env.DB.prepare("SELECT * FROM production_schedules WHERE id=? AND status='scheduled'").bind(String(body.schedule_id||"")).first();
    if(!schedule){message.ack();return;}
    const claim=await env.DB.prepare("UPDATE production_schedules SET status='starting',updated_at=? WHERE id=? AND status='scheduled' AND production_at<=?")
      .bind(now,schedule.id,now).run();
    if(Number(claim.meta?.changes||0)!==1){message.ack();return;}
    try{await createProductionProjectForSchedule(env,schedule);message.ack();}
    catch(error){
      console.error(JSON.stringify({event:"scheduled_production_start_failed",schedule_id:schedule.id,error:String(error?.message||error).slice(0,400)}));
      message.ack();
    }
    return;
  }
  const jobId=String(body.job_id||"");
  const job=await env.DB.prepare("SELECT id,status,scheduled_at FROM publish_jobs WHERE id=?").bind(jobId).first();
  if(!job||job.status!=="queued"||!job.scheduled_at){message.ack();return;}
  const claim=await env.DB.prepare("UPDATE publish_jobs SET updated_at=? WHERE id=? AND status='queued' AND scheduled_at<=?")
    .bind(now,jobId,now).run();
  if(Number(claim.meta?.changes||0)!==1){message.ack();return;}
  try{
    await env.JOBS.send({type:"publish_video",job_id:jobId});
    message.ack();
  }catch(error){
    await env.DB.prepare("UPDATE publish_jobs SET scheduled_at=?,error_message=?,updated_at=? WHERE id=? AND status='queued'")
      .bind(job.scheduled_at,String(error?.message||error).slice(0,350),now,jobId).run();
    message.retry({delaySeconds:30});
  }
}

async function recoverKnownPublishStatuses(env,now){
 // Status-only reconciliation. Never enqueue an upload or retry unknown provider submissions.
 const rows=await env.DB.prepare("SELECT id,platform FROM publish_jobs WHERE status IN ('processing','uploading') AND provider_post_id IS NOT NULL AND provider_post_id<>'' AND updated_at<=? ORDER BY updated_at ASC LIMIT 5").bind(now-30*60).all();
 let queued=0;
 for(const row of rows.results||[]){
  if(!["youtube","tiktok"].includes(row.platform))continue;
  const claim=await env.DB.prepare("UPDATE publish_jobs SET status='processing',updated_at=? WHERE id=? AND status IN ('processing','uploading') AND provider_post_id IS NOT NULL AND provider_post_id<>'' AND updated_at<=?").bind(now,row.id,now-30*60).run();
  if(Number(claim.meta?.changes||0)!==1)continue;
  try{
   await env.JOBS.send({type:row.platform==="youtube"?"check_youtube_status":"check_tiktok_status",job_id:row.id,attempt:20});
   queued++;
  }catch{
   await env.DB.prepare("UPDATE publish_jobs SET error_message='Status recovery dispatch failed; provider ID retained. Do not re-upload.',updated_at=? WHERE id=? AND status='processing'").bind(now,row.id).run();
  }
 }
 return queued;
}

async function expireProtectedQueuedJobs(env,now=Math.floor(Date.now()/1000)){
 // Cancel expired protected jobs before dispatch. Never touch an uncertain upload.
 const result=await env.DB.prepare("UPDATE publish_jobs SET status='cancelled',error_message='Authorized publishing window expired before dispatch; no provider upload started.',updated_at=? WHERE status='queued' AND production_key IS NOT NULL AND provider_post_id IS NULL AND (publish_deadline_at IS NULL OR typeof(publish_deadline_at)<>'integer' OR publish_deadline_at<=?)").bind(now,now).run();
 return Number(result.meta?.changes||0);
}

async function runScheduledMaintenance(env, scheduledTime) {
  const now = Math.floor(Date.now() / 1000);
  const staleBefore = now - 30 * 60;

  // Recover jobs abandoned by an isolate termination or provider timeout.
  // They become visibly failed so the user can safely retry them.
  const staleJobs = await env.DB.prepare(
    "UPDATE generations SET status='failed', error_message=COALESCE(error_message, 'Job timed out before completion. Please retry this step.'), updated_at=? WHERE status='processing' AND updated_at < ?"
  ).bind(now, staleBefore).run();

  // Surface abandoned upload claims, but never make an unverified provider
  // submission eligible for re-upload. No provider API calls are needed here.
  const uncertainUploads=await env.DB.prepare(
    "UPDATE publish_jobs SET error_message='Upload status uncertain after worker timeout. Verify on the connected platform; do not resubmit.', updated_at=? WHERE status='uploading' AND provider_post_id IS NULL AND updated_at<? AND error_message IS NULL"
  ).bind(now,staleBefore).run();

  const expiredProtectedJobs=await expireProtectedQueuedJobs(env,now);
  // Dispatch scheduled publishing jobs once their timestamp is due.
  const dueJobs = await env.DB.prepare(
    "SELECT id,scheduled_at FROM publish_jobs WHERE status='queued' AND scheduled_at IS NOT NULL AND scheduled_at<=? AND updated_at<=? ORDER BY scheduled_at ASC LIMIT 10"
  ).bind(now,now-60).all();
  let dispatchedSchedules=0;
  for(const job of dueJobs.results||[]){
    const claim=await env.DB.prepare(
      "UPDATE publish_jobs SET updated_at=? WHERE id=? AND status='queued' AND scheduled_at IS NOT NULL AND scheduled_at<=? AND updated_at<=?"
    ).bind(now,job.id,now,now-60).run();
    if(Number(claim.meta?.changes||0)!==1)continue;
    try{
      await env.JOBS.send({type:"publish_video",job_id:job.id});
      dispatchedSchedules++;
    }catch(error){
      await env.DB.prepare("UPDATE publish_jobs SET scheduled_at=?,error_message=?,updated_at=? WHERE id=? AND status='queued'")
        .bind(job.scheduled_at,String(error?.message||error).slice(0,400),now,job.id).run();
    }
  }

  const statusRecoveryQueued=env.PUBLISH_STATUS_RECOVERY_ENABLED==="true"?await recoverKnownPublishStatuses(env,now):0;

  // Remove expired session hashes; active sessions are unaffected.
  const expiredSessions = await env.DB.prepare(
    "DELETE FROM user_sessions WHERE expires_at <= ?"
  ).bind(now).run();

  console.log(JSON.stringify({
    event: "scheduled_maintenance_completed",
    scheduled_at: new Date(scheduledTime || now * 1000).toISOString(),
    stale_jobs_recovered: Number(staleJobs.meta?.changes || 0),
    uncertain_uploads_flagged: Number(uncertainUploads.meta?.changes || 0),
    expired_sessions_removed: Number(expiredSessions.meta?.changes || 0),
    scheduled_publish_jobs_dispatched: dispatchedSchedules,
    protected_jobs_expired_before_dispatch: expiredProtectedJobs,
    status_recovery_queued: statusRecoveryQueued,
  }));
}

// Explicit billed-cost evidence: fallback estimates and rounded net totals
// cannot establish that all observed charges are zero.
function inspectBilledCostEvidence(rows){
 const valid=v=>(typeof v==="number"||typeof v==="string"&&v.trim()!==""&&/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(v.trim()))&&Number.isFinite(Number(v));
 const list=Array.isArray(rows)?rows:[];
 const invalid=list.filter(r=>!valid(r?.BilledCost)||r?.BillingCurrency!=="USD").length;
 const nonzero=list.filter(r=>valid(r?.BilledCost)&&Number(r.BilledCost)!==0).length;
 return {profile:"explicit-billed-cost-v3",complete:list.length>0&&invalid===0,record_count:list.length,invalid_records:invalid,nonzero_records:nonzero,all_zero:list.length>0&&invalid===0&&nonzero===0};
}

// Named exports for isolated regression tests; the Worker entry point is unchanged.
export { inspectBilledCostEvidence, runTrackedAI, processPublishQueueMessage, processVoiceQueueMessage, getTextProviderRegistry, providerSnapshot, runTextProvider, textBudgetPreflight, textFailureDisposition, claimScriptGeneration, inspectScriptQuality, visualBrief, normalizeCharacterDNA, characterContinuitySnapshot, lockCharacterDNA, validCharacterReferenceKey, readCharacterReference, exactGroupReference, balancedCastPrompt, normalizeEquipmentState, planEquipmentContinuity, normalizeLocationDNA, planWorldContinuity, locationPrompt, portraitInput, imageDimensions, validatePortraitImage, imageMime, imageFingerprint, buildContentIntelligence, researchInput, publicResearchRows, summarizePublicResearch, reserveResearchRun, runPublicResearch, researchQuotaDate, topicKey, topicSimilarity, inspectTopic, draftHooks, editorialConcepts, calendarInput, titleAndSeriesPlan, previewEditorialCalendar, editorialStrategy, calendarReadiness, recoverKnownPublishStatuses, processYouTubeStatusMessage, validatePilotPublish, authorizedSeriesEpisode, verifySeriesContinuation, pilotDeadlineExpired, expireProtectedQueuedJobs, dailyProductionReport, commandCenterSnapshot, performanceFeedback, youtubeDurationSeconds, durationLearning, inspectAudienceRetention, publishingTimeLearning, previewControlledExperiment, evaluateControlledExperiment, learningWeeklyReport, learningHistoryComparison, adaptiveLearningStrategy, learningCycleStatus, saveLearningSnapshot, selectSocialConnection };

export default {
  async queue(batch, env) {
    for (const message of batch.messages) { if(message.body?.type==="scheduled_dispatch") await processScheduledDispatchMessage(message,env); else if (message.body?.type === "generate_voice") await processVoiceQueueMessage(message, env); else if(message.body?.type === "publish_video") await processPublishQueueMessage(message,env); else if(message.body?.type === "check_tiktok_status") await processTikTokStatusMessage(message,env); else if(message.body?.type === "check_youtube_status") await processYouTubeStatusMessage(message,env); else await processScriptQueueMessage(message, env); }
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runScheduledMaintenance(env, controller.scheduledTime).catch(error => {
      console.error(JSON.stringify({
        event: "scheduled_maintenance_failed",
        error: String(error?.message || error).slice(0, 500)
      }));
    }));
  },
  async fetch(request, env) {
    const origin = request.headers.get("origin");
    const appOrigin = env.APP_ORIGIN || "https://facelesslab.pages.dev";
    const previewOriginAllowed = /^https:\/\/[a-z0-9-]+\.facelesslab\.pages\.dev$/i.test(origin || "");
    const originAllowed = !origin || origin === appOrigin || previewOriginAllowed;
    const headers = {
      ...(origin && originAllowed ? { "access-control-allow-origin": origin } : {}),
      "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "access-control-allow-headers": "content-type, authorization, x-video-title, x-video-duration, x-video-quality",
      "access-control-max-age": "86400",
      "vary": "Origin",
      "x-content-type-options": "nosniff"
    };
    try {
      const response = await handle(request, env);
      const finalHeaders = new Headers(response.headers);
      for (const [key, value] of Object.entries(headers)) finalHeaders.set(key, value);
      return new Response(response.body, { status: response.status, headers: finalHeaders });
    } catch (error) {
      console.error(JSON.stringify({
        event: "request_failed",
        path: new URL(request.url).pathname,
        method: request.method,
        error: String(error?.message || error).slice(0, 500)
      }));
      return json({ ok: false, error: "Internal server error", detail: env.APP_ENV === "development" ? String(error?.stack || error) : undefined }, 500, headers);
    }
  }
};
