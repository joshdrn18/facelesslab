import { resolveRunnerAuthorization } from './production-coordinator.mjs';
import { readReleaseSnapshot } from '../public/release-readiness.js';
const base='https://facelesslab-api.joshdrn18.workers.dev';
let token;
const api=async(path,method='GET',body)=>{
 if(method!=='GET'&&!['/api/auth/login','/api/auth/logout'].includes(path))throw Error('Read-only audit rejects mutation');
 const response=await fetch(base+path,{method,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(30000)});
 if(!response.ok)throw Error('Audit request failed HTTP '+response.status);
 return response.json();
};
try{
 token=(await api('/api/auth/login','POST',{email:process.env.FACELESSLAB_EMAIL,password:process.env.FACELESSLAB_PASSWORD})).token;
 if(!token)throw Error('Login unavailable');
 const report=await readReleaseSnapshot(path=>api(path),{runnerEpisode:resolveRunnerAuthorization(process.env)});
 console.log('Autonomy readiness: '+JSON.stringify(report));
 if(!report.inventory_complete||report.episodes.some(e=>e.asset_status==='audit_unavailable'))throw Error('Production evidence incomplete; no publication authorized.');
}finally{if(token)await api('/api/auth/logout','POST',{}).catch(()=>{});}
