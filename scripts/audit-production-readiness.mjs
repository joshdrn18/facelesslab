import { inspectSavedAssets } from './production-coordinator.mjs';
const base='https://facelesslab-api.joshdrn18.workers.dev';
const parentId='f0e787d4-8084-44f5-9f45-3888c2e7b256';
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
 const [health,projectData,jobData,connections,center]=await Promise.all([
  api('/api/admin/publishing/health'),api('/api/projects'),api('/api/publishing/jobs'),api('/api/publishing/connections'),api('/api/admin/command-center')
 ]);
 const projects=projectData.projects,jobs=jobData.jobs;
 if(!Array.isArray(projects)||!Array.isArray(jobs)||!Array.isArray(connections.connections))throw Error('Incomplete production inventory');
 const parent=projects.find(p=>p.id===parentId&&Number(p.episode_number)===21);
 const candidates=projects.filter(p=>Number(p.episode_number)===22&&p.parent_project_id===parentId);
 const conflicting=projects.filter(p=>Number(p.episode_number)===22&&p.parent_project_id!==parentId).length;
 const audit=async project=>{
  const root='/api/projects/'+project.id;
  const [script,voice,visuals,subtitles]=await Promise.all(['script','voice','visuals','subtitles'].map(stage=>api(root+'/'+stage)));
  const x=inspectSavedAssets(script,voice,visuals,subtitles);
  return {ready:x.ready,departments:x.departments,missingScenes:x.missingScenes,ambiguousScenes:x.ambiguousScenes,sceneCount:x.sceneCount};
 };
 const part21=parent?await audit(parent):null;
 const part22=candidates.length===1?await audit(candidates[0]):null;
 const all23=projects.filter(p=>Number(p.episode_number)===23);
 const next23=candidates.length===1?all23.filter(p=>p.parent_project_id===candidates[0].id):[];
 const part23=next23.length===1&&all23.length===1?await audit(next23[0]):null;
 const episodeJobs=n=>jobs.filter(j=>j.platform==='youtube'&&Number(String(j.title||'').match(/^Part\s+(\d+)\b/i)?.[1])===n).map(j=>({status:j.status,privacy:j.privacy,hasProviderId:Boolean(j.provider_post_id)}));
 const active=connections.connections.filter(c=>c.platform==='youtube'&&c.status==='active');
 const blockers=[];
 if(Number(health.authorized_episode??21)!==23)blockers.push('part23_automatic_publication_not_authorized');
 if(projects.length>=100||jobs.length>=100)blockers.push('inventory_may_be_truncated');
 if(all23.length!==1||next23.length!==1)blockers.push('part23_lineage_missing_or_ambiguous');
 if(!part23?.ready)blockers.push('part23_saved_assets_not_ready');
 const predecessor=episodeJobs(22);
 if(predecessor.length!==1||predecessor[0].status!=='published'||predecessor[0].privacy!=='public'||!predecessor[0].hasProviderId)blockers.push('part22_publication_record_unverified');
 if(episodeJobs(23).length)blockers.push('part23_existing_job_review_required');
 if(!parent)blockers.push('part21_lineage_missing');
 if(candidates.length!==1||conflicting)blockers.push('part22_lineage_unverified');
 if(!part22?.ready)blockers.push('part22_saved_assets_not_ready');
 if(active.length!==1)blockers.push('youtube_connection_ambiguous');
 if(health.paused!==false||health.pilot_deadline_protection!==true)blockers.push('publishing_controls_unavailable_or_paused');
 if(health.unknown_uploads!==0)blockers.push('uncertain_uploads_or_missing_status');
 const report={profile:'autonomy-readiness-v2',part21,part22,part23,part23_candidates:next23.length,part23_total:all23.length,part23_jobs:episodeJobs(23),part22_candidates:candidates.length,conflicting_part22:conflicting,part21_jobs:episodeJobs(21),part22_jobs:episodeJobs(22),active_youtube_connections:active.length,publishing:{authorized_episode:health.authorized_episode??21,paused:health.paused,pilot_deadline_protection:health.pilot_deadline_protection,unknown_uploads:health.unknown_uploads},daily_report_available:center.daily_report?.available===true,provider_configuration:(center.providers?.items||[]).map(p=>({name:p.name,configuration:p.configuration,health:p.health})),blockers,automatic_production_verified:false,noInference:true,noBackupWrite:true,noPublishing:true};
 console.log('Autonomy readiness: '+JSON.stringify(report));
}finally{if(token)await api('/api/auth/logout','POST',{}).catch(()=>{});}
