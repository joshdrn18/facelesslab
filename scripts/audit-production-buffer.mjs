import { inspectSavedAssets, planProductionBuffer, inspectIntegratedReadiness } from './production-coordinator.mjs';
const base='https://facelesslab-api.joshdrn18.workers.dev';
const anchor='1e64e2f0-7d59-41b4-999b-1d992da26b0a';
let token;
async function api(path,method='GET',body){
 if(method!=='GET'&&!['/api/auth/login','/api/auth/logout'].includes(path))throw Error('Read-only buffer audit rejects mutation');
 const response=await fetch(base+path,{method,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(20000)});
 if(!response.ok)throw Error('Buffer audit request failed: HTTP '+response.status);
 return response.json();
}
try{
 token=(await api('/api/auth/login','POST',{email:process.env.FACELESSLAB_EMAIL,password:process.env.FACELESSLAB_PASSWORD})).token;
 if(!token)throw Error('Buffer audit login unavailable');
 const [projects,jobs,connections,health]=await Promise.all(['/api/projects','/api/publishing/jobs','/api/publishing/connections','/api/admin/publishing/health'].map(path=>api(path)));
 const plan=planProductionBuffer(projects.projects,jobs.jobs,connections.connections,anchor);
 const episodes=[];
 for(const candidate of plan.candidates){
  try{
   const states=await Promise.all(['script','voice','visuals','subtitles'].map(stage=>api('/api/projects/'+candidate.projectId+'/'+stage)));
   const result=inspectSavedAssets(...states);
   episodes.push({episode:candidate.episode,asset_status:result.ready?'saved_assets_ready':'blocked',departments:result.departments,missing_scenes:result.missingScenes,ambiguous_scenes:result.ambiguousScenes});
  }catch{episodes.push({episode:candidate.episode,asset_status:'audit_unavailable'});}
 }
 let contiguousReady=0;
 for(const e of episodes){if(e.asset_status!=='saved_assets_ready')break;contiguousReady++;}
 const report={profile:'production-buffer-v3',inventory_complete:plan.complete,stop_reason:plan.reason,last_confirmed:plan.lastConfirmed,episodes,contiguous_saved_assets_ready:contiguousReady,authorized_episode:Number.isInteger(health.authorized_episode)?health.authorized_episode:null,paused:health.paused!==false,render_verified:false,publication_authorized:false,noInference:true,noBackupWrite:true,noPublishing:true};
 console.log('Production buffer: '+JSON.stringify(report));
 const readiness=inspectIntegratedReadiness({plan,episodes,health,env:process.env});
 console.log('Integrated readiness: '+JSON.stringify(readiness));
 if(!plan.complete||episodes.some(e=>e.asset_status==='audit_unavailable'))throw Error('Production buffer evidence incomplete');
}finally{if(token)await api('/api/auth/logout','POST',{}).catch(()=>{});}
