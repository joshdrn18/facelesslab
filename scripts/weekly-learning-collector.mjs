// Bounded learning collector. No production, inference, upload or schedule endpoints.
import { pathToFileURL } from 'node:url';
export async function runLearningCollection(api,{enabled=false,dryRun=true,attempt=1}={}){
 const outcome=(status,extra={})=>({profile:'weekly-learning-collector-v2',status,noInference:true,noPublishing:true,...extra});
 if(attempt!==1)return outcome('retry_blocked');
 if(!dryRun&&!enabled)return outcome('disabled');
 const inventory=await api('/api/publishing/connections');
 if(!Array.isArray(inventory.connections)||inventory.connections.length>=100)throw Error('Channel inventory unavailable or incomplete');
 const channels=inventory.connections.filter(c=>c.platform==='youtube'&&c.status==='active');
 if(channels.length!==1)return outcome('requires_one_active_channel',{active_channels:channels.length});
 const channel=channels[0];
 if(!/^[a-f0-9-]{36}$/i.test(channel.id||''))throw Error('Invalid channel identity');
 if(!String(channel.scopes||'').split(/\s+/).includes('https://www.googleapis.com/auth/yt-analytics.readonly'))return outcome('analytics_permission_missing');
 const query='?connection_id='+encodeURIComponent(channel.id);
 const before=await api('/api/content/learning'+query);
 if(before.learning_cycle?.profile!=='learning-cycle-v2'||typeof before.learning_cycle.due!=='boolean'||!Array.isArray(before.snapshots))throw Error('Learning cycle unavailable');
 if(!before.learning_cycle.due)return outcome('not_due',{next_review_at:before.learning_cycle.next_review_at});
 if(dryRun)return outcome('ready_for_collection',{dryRun:true,saved_snapshots:before.snapshots.length});
 // Exactly one collection attempt. A lost response is not retried.
 const response=await api('/api/publishing/youtube/learning-snapshot'+query+'&range=28d','POST',{});
 if(response.performance_learning?.available!==true)return outcome('insufficient_evidence');
 const saved=response.learning_snapshot;
 if(!saved?.id||!Number.isFinite(Number(saved.observed_at)))throw Error('Snapshot persistence not confirmed; do not retry automatically');
 const after=await api('/api/content/learning'+query);
 if(!Array.isArray(after.snapshots)||!after.snapshots.some(s=>s.id===saved.id&&Number(s.range_days)===28))throw Error('Saved snapshot readback not confirmed; do not retry automatically');
 return outcome(saved.created===true?'collected':'existing_snapshot',{eligible_videos:response.performance_learning.eligible_videos,next_review_at:after.learning_cycle?.next_review_at,adaptive_strategy_available:after.adaptive_strategy?.available===true});
}
async function main(){
 const dryRun=process.env.FACELESSLAB_LEARNING_MODE!=='collect',enabled=process.env.FACELESSLAB_AUTO_LEARNING==='true',attempt=Number(process.env.GITHUB_RUN_ATTEMPT||'1');
 if(attempt!==1||(!dryRun&&!enabled)){console.log(JSON.stringify({status:attempt!==1?'retry_blocked':'disabled'}));return;}
 const base='https://facelesslab-api.joshdrn18.workers.dev';
 const email=process.env.FACELESSLAB_EMAIL,password=process.env.FACELESSLAB_PASSWORD;
 if(!email||!password)throw Error('Missing FacelessLab credentials');
 let token;
 const api=async(path,method='GET',body)=>{
  const allowed=method==='GET'&&(/^\/api\/content\/learning\?connection_id=[a-f0-9-]{36}$/i.test(path)||path==='/api/publishing/connections')||method==='POST'&&(path==='/api/auth/login'||path==='/api/auth/logout'||(!dryRun&&enabled&&/^\/api\/publishing\/youtube\/learning-snapshot\?connection_id=[a-f0-9-]{36}&range=28d$/i.test(path)));
  if(!allowed)throw Error('Unexpected learning request blocked');
  const r=await fetch(base+path,{method,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(90000)});
  if(!r.ok)throw Error('Learning request failed HTTP '+r.status);
  const result=await r.json();if(result.ok!==true)throw Error('Learning API returned an unsuccessful result');return result;
 };
 try{token=(await api('/api/auth/login','POST',{email,password})).token;if(!token)throw Error('Login failed');console.log('Learning collection: '+JSON.stringify(await runLearningCollection(api,{enabled,dryRun,attempt})));}
 finally{if(token)await api('/api/auth/logout','POST',{}).catch(()=>{});}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();
