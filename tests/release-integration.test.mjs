import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync,readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Script } from 'node:vm';
import worker from '../src/index.js';
const migrations=new URL('../migrations/',import.meta.url);
const files=readdirSync(migrations).filter(f=>f.endsWith('.sql')).sort();
function apply(db,files){for(const f of files){try{db.exec(readFileSync(new URL(f,migrations),'utf8'));}catch(e){throw Error('Migration '+f+': '+e.message);}}}
function environment(mediaOverrides={}){
 const db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON');apply(db,files);
 const insert=db.prepare('INSERT INTO users(id,email,role) VALUES (?,?,?)');
 insert.run('u1','admin@example.test','admin');insert.run('u2','member@example.test','user');
 const token=db.prepare('INSERT INTO user_sessions(id,user_id,token_hash,expires_at) VALUES (?,?,?,unixepoch()+3600)');
 for(const id of ['u1','u2'])token.run(id,id,createHash('sha256').update(id).digest('hex'));
 const DB={prepare(sql){const stmt=db.prepare(sql);let args=[];const q={bind(...v){args=v;return q;},async first(){return stmt.get(...args)||null;},async all(){return {results:stmt.all(...args)};},async run(){return {meta:{changes:Number(stmt.run(...args).changes)}};}};return q;}};
 const forbidden=()=>{throw Error('Unexpected paid or external side effect');};
 const env={DB,MEDIA:{get:forbidden,put:forbidden,head:forbidden,delete:forbidden,...mediaOverrides},AI:{run:forbidden},JOBS:{send:forbidden}};
 async function request(path,method='GET',body,token='u1'){
  const res=await worker.fetch(new Request('https://example.test'+path,{method,headers:{...(token?{authorization:'Bearer '+token}:{}),origin:'https://facelesslab.pages.dev','content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})}),env);
  return {status:res.status,data:await res.json().catch(()=>null),headers:res.headers};
 }
 return {db,request};
}
test('all migrations apply on a clean database with integrity checks',()=>{
 const db=new DatabaseSync(':memory:');try{
 apply(db,files);
 assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
 assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
 for(const table of ['ai_text_provider_health','ai_text_daily_budget','youtube_research_budget','content_backlog','learning_snapshots','learning_experiments']){
 assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table),table);
 }
 }finally{db.close();}
});
test('upgrade migrations preserve existing users, projects and publishing records',()=>{
 const db=new DatabaseSync(':memory:');try{
 apply(db,files.filter(f=>f<'0010'));
 db.exec("INSERT INTO users(id,email) VALUES('u','old@example.test'); INSERT INTO projects(id,user_id,title) VALUES('p','u','Existing'); INSERT INTO publish_jobs(id,user_id,backup_id,platform,title) VALUES('j','u','b','youtube','Existing upload');");
 apply(db,files.filter(f=>f>='0010'));
 assert.equal(db.prepare("SELECT title FROM projects WHERE id='p'").get().title,'Existing');
 assert.equal(db.prepare("SELECT title,production_key FROM publish_jobs WHERE id='j'").get().production_key,null);
 assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
 }finally{db.close();}
});
test('actual worker routes respect auth, admin permissions and editorial ownership',async()=>{
 const e=environment();try{
 assert.equal((await e.request('/api/admin/command-center','GET',undefined,'')).status,401);
 assert.equal((await e.request('/api/admin/command-center','GET',undefined,'u2')).status,403);
 const admin=await e.request('/api/admin/command-center');
 assert.equal(admin.status,200,JSON.stringify(admin.data));
 assert.equal(admin.data.production.available,true);
 assert.equal(admin.data.budget.available,true);
 const created=await e.request('/api/content/backlog','POST',{topic:'New original story',style:'anime'});
 assert.equal(created.status,201,JSON.stringify(created.data));
 const own=await e.request('/api/content/backlog'),other=await e.request('/api/content/backlog','GET',undefined,'u2');
 assert.equal(own.data.items.length,1);assert.equal(other.data.items.length,0);
 const id=own.data.items[0].id;
 assert.equal((await e.request('/api/content/backlog/'+id,'PATCH',{action:'archive'},'u2')).status,409);
 assert.equal((await e.request('/api/content/backlog/'+id,'PATCH',{action:'archive'})).status,200);
 const preflight=await e.request('/api/content/backlog/'+id,'OPTIONS');
 assert.match(preflight.headers.get('access-control-allow-methods'),/PATCH/);
 }finally{e.db.close();}
});
test('all inline browser scripts parse without executing external calls',()=>{
 const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
 const scripts=[...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter(m=>!/\bsrc\s*=|\btype\s*=\s*["'](?:module|application\/ld\+json)/i.test(m[1])&&m[2].trim());
 assert.ok(scripts.length);
 for(const [i,m] of scripts.entries())new Script(m[2],{filename:'inline-script-'+i+'.js'});
});

test('pipeline API is read only, authenticated, owner-scoped and aggregates generation attempts',async()=>{
 const e=environment();try{
 const p1='11111111-1111-4111-8111-111111111111',p2='22222222-2222-4222-8222-222222222222';
 const insert=e.db.prepare("INSERT INTO projects(id,user_id,title) VALUES (?,?,?)");
 insert.run(p1,'u1','Owned project');insert.run(p2,'u2','Other project');
 const generation=e.db.prepare("INSERT INTO generations(id,project_id,user_id,stage,status) VALUES (?,?,?,?,?)");
 generation.run('g1',p1,'u1','voice','completed');generation.run('g2',p1,'u1','voice','completed');generation.run('g3',p1,'u1','voice','failed');generation.run('g4',p2,'u2','voice','completed');generation.run('g5',p1,'u2','voice','completed');
 const path='/api/projects/'+p1+'/pipeline';
 assert.equal((await e.request(path,'GET',undefined,'')).status,401);
 assert.equal((await e.request(path,'GET',undefined,'u2')).status,404);
 const own=await e.request(path);assert.equal(own.status,200,JSON.stringify(own.data));
 assert.equal(own.data.profile,'project-pipeline-v2');assert.equal(own.data.project.id,p1);
 assert.equal(own.data.records.find(x=>x.stage==='voice'&&x.status==='completed').count,2);
 assert.equal(own.data.records.find(x=>x.stage==='voice'&&x.status==='failed').count,1);
 assert.match(own.data.note,/Not current asset readiness/);
 assert.equal((await e.request(path,'POST',{})).status,404);
 assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM generations').get().n,5);
 }finally{e.db.close();}
});

test('recovery preview requires administrator and performs no dispatch or upload',async()=>{
 const e=environment();try{
 const add=e.db.prepare("INSERT INTO publish_jobs(id,user_id,backup_id,platform,title,status,provider_post_id,updated_at) VALUES (?,?,?,?,?,?,?,?)");
 const now=Math.floor(Date.now()/1000);
 add.run('known','u1','b1','youtube','Known upload','processing','provider-id',now-1900);
 add.run('unknown','u2','b2','youtube','Unknown upload','uploading',null,now-2000);
 add.run('fresh','u1','b3','youtube','Fresh upload','processing','recent-provider',now-20);
 const path='/api/admin/publishing/recovery-preview';
 assert.equal((await e.request(path,'GET',undefined,'')).status,401);
 assert.equal((await e.request(path,'GET',undefined,'u2')).status,403);
 const d=await e.request(path);assert.equal(d.status,200,JSON.stringify(d.data));
 assert.equal(d.data.profile,'recovery-preview-v2');
 assert.equal(d.data.items.length,2);
 assert.equal(d.data.items.find(r=>r.id==='known').action,'status_check_only');
 assert.equal(d.data.items.find(r=>r.id==='unknown').action,'manual_provider_review');
 assert.ok(d.data.items.every(r=>!Object.hasOwn(r,'provider_post_id')));
 assert.equal(e.db.prepare("SELECT status FROM publish_jobs WHERE id='known'").get().status,'processing');
 }finally{e.db.close();}
});
test('channel summary identifies unassigned records without exposing other users',async()=>{
 const e=environment();try{
 e.db.exec("INSERT INTO publish_jobs(id,user_id,backup_id,platform,title) VALUES ('a','u1','b','youtube','Own draft'),('b','u2','b','youtube','Other draft')");
 const d=await e.request('/api/publishing/channel-summary');assert.equal(d.status,200,JSON.stringify(d.data));
 assert.equal(d.data.profile,'channel-summary-v2');assert.equal(d.data.channels.length,0);
 assert.equal(d.data.unassigned_jobs.length,1);assert.equal(d.data.unassigned_jobs[0].count,1);
 assert.deepEqual(d.data.unassigned_schedules,[]);
 }finally{e.db.close();}
});

test('growth engine uses actual authenticated routes and isolated saved channel evidence without production side effects',async()=>{
 const e=environment(),originalFetch=globalThis.fetch;
 let externalCalls=0;
 globalThis.fetch=async()=>{externalCalls++;throw Error('Unexpected provider request');};
 try{
  const A='00000000-0000-4000-8000-000000000001',B='00000000-0000-4000-8000-000000000002',C='00000000-0000-4000-8000-000000000003';
  const connection=e.db.prepare("INSERT INTO social_connections(id,user_id,platform,platform_user_id,access_token_enc) VALUES (?,?,'youtube',?,'not-a-real-token')");
  connection.run(A,'u1','channel-a');connection.run(B,'u1','channel-b');connection.run(C,'u2','channel-c');
  const now=Date.now(),day=86400000,today=Math.floor(now/day)*day,date=t=>new Date(t).toISOString().slice(0,10);
  const videos=Array.from({length:12},(_,i)=>({video_id:'video'+String(i).padStart(6,'0'),title:'Synthetic episode '+i,engaged_views:200,average_view_percentage:80+i,average_view_duration:28,duration_seconds:i<6?28:46,published_at:new Date(today-(75-Math.floor(i/2))*day+(i%2?13:5)*3600000).toISOString()}));
  const insert=e.db.prepare("INSERT INTO learning_snapshots(id,user_id,connection_id,range_days,start_date,end_date,report_json,observed_at) VALUES (?,?,?,28,?,?,?,?)");
  const latest='11111111-1111-4111-8111-111111111111',prior='22222222-2222-4222-8222-222222222222';
  const report=rows=>JSON.stringify({available:true,eligible_videos:rows.length,median_average_view_percentage:85.5,experiments:[],videos:rows});
  insert.run(latest,'u1',A,date(today-28*day),date(today-day),report(videos),Math.floor(now/1000));
  insert.run(prior,'u1',A,date(today-56*day),date(today-29*day),report(videos.map(v=>({...v,average_view_percentage:v.average_view_percentage+10,average_view_duration:32}))),Math.floor(now/1000)-28*86400);
  insert.run('foreign','u2',C,date(today-28*day),date(today-day),report(videos.map(v=>({...v,average_view_percentage:999}))),Math.floor(now/1000));
  const path='/api/content/learning',scoped=path+'?connection_id='+A;
  assert.equal((await e.request(path,'GET',undefined,'')).status,401);
  assert.equal((await e.request(path)).status,409,'two active channels require explicit selection');
  assert.equal((await e.request(scoped,'GET',undefined,'u2')).status,409);
  assert.equal((await e.request(path+'?connection_id='+C)).status,409);
  const res=await e.request(scoped);assert.equal(res.status,200,JSON.stringify(res.data));
  const d=res.data;assert.equal(d.snapshots.length,2);assert.ok(d.snapshots.every(s=>s.id===latest||s.id===prior));
  assert.equal(d.weekly.growth_intelligence.eligible_videos,12);
  assert.equal(d.weekly.growth_intelligence.trend.median_retention_change_pp,-10);
  assert.equal(d.history_comparison.watch_guardrail.median_paired_watch_seconds,-4);
  assert.equal(d.adaptive_strategy.strategy_v3.primary_review.factor,'hook');
  assert.equal(d.adaptive_strategy.strategy_v3.primary_review.priority,'review');
  assert.ok(d.adaptive_strategy.strategy_v3.deferred_factors.includes('duration'));
  assert.ok(d.adaptive_strategy.strategy_v3.deferred_factors.includes('slot'));
  assert.ok(d.adaptive_strategy.recommendations.every(r=>r.plan.review_only&&!r.plan.reserved&&!r.plan.automatic_winner));
  const empty=await e.request(path+'?connection_id='+B);
  assert.equal(empty.status,200);assert.equal(empty.data.snapshots.length,0);assert.equal(empty.data.adaptive_strategy.available,false);
  const pending='33333333-3333-4333-8333-333333333333';
  e.db.prepare("INSERT INTO learning_experiments(id,user_id,snapshot_id,proposal_index,proposal_json) VALUES (?,?,?,?,?)").run(pending,'u1',latest,0,'{}');
  const blocked=await e.request(scoped);assert.equal(blocked.data.adaptive_strategy.next_action,'review_existing_experiments');
  assert.deepEqual(blocked.data.adaptive_strategy.recommendations,[]);
  assert.equal(blocked.data.adaptive_strategy.strategy_v3.primary_review,null);
  const preview=await e.request(path+'/experiment-preview?factor=slot&connection_id='+A);
  assert.equal(preview.status,200);assert.equal(preview.data.plan.assignments.length,6);
  const anchor=today-70*day,observations=preview.data.plan.assignments.map((a,i)=>{
   const t=anchor+(a.day-1)*day;
   return {...a,video_id:'evalv'+String(i).padStart(6,'0'),published_at:new Date(t+(Number(a.slot)-7)*3600000).toISOString(),publication_reporting_date:date(t),start_date:date(t+day),end_date:date(t+7*day),engaged_views:150,average_view_percentage:a.variant==='A'?80:90,average_view_duration:a.variant==='A'?32:28};
  });
  const evaluate=path+'/experiment-evaluate?connection_id='+A,input={factor:'slot',anchor_date:date(anchor),observations};
  assert.equal((await e.request(evaluate,'POST',input,'')).status,401);
  assert.equal((await e.request(evaluate,'POST',input,'u2')).status,409);
  const evaluation=await e.request(evaluate,'POST',input);assert.equal(evaluation.status,200,JSON.stringify(evaluation.data));
  assert.equal(evaluation.data.evaluation.available,true);assert.equal(evaluation.data.evaluation.pattern,'tradeoff');
  assert.equal(evaluation.data.evaluation.source,'manual_observations_unverified');
  assert.equal(evaluation.data.evaluation.automatic_changes,false);
  assert.equal((await e.request(evaluate,'POST',{...input,observations:observations.slice(1)})).data.evaluation.available,false);
  assert.equal(externalCalls,0);
  for(const [table,count] of [['learning_snapshots',3],['learning_experiments',1],['publish_jobs',0],['projects',0],['generations',0]]){
   assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM '+table).get().n,count);
  }
 }finally{globalThis.fetch=originalFetch;e.db.close();}
});

test('backup deletion is owner-scoped and refuses unfinished publishing references',async()=>{
 const id='11111111-1111-4111-8111-111111111111',key='users/u1/rendered-backups/'+id+'.mp4',objects=new Map([[key,{customMetadata:{ownerId:'u1'}}]]),deleted=[];
 const e=environment({head:async k=>objects.get(k)||null,delete:async k=>{deleted.push(k);objects.delete(k);}});
 try{
  const path='/api/video-backups/'+id;
  assert.equal((await e.request(path,'DELETE',undefined,'')).status,401);
  assert.equal((await e.request(path,'DELETE',undefined,'u2')).status,404);
  assert.equal(deleted.length,0);
  const insert=e.db.prepare("INSERT INTO publish_jobs(id,user_id,backup_id,platform,title,status) VALUES (?,?,?,'youtube','Existing',?)");
  insert.run('job','u1',id,'draft');
  for(const status of ['draft','queued','uploading','processing','failed']){
   e.db.prepare("UPDATE publish_jobs SET status=? WHERE id='job'").run(status);
   assert.equal((await e.request(path,'DELETE')).status,409,status);
   assert.equal(deleted.length,0);
  }
  e.db.prepare("UPDATE publish_jobs SET status='published' WHERE id='job'").run();
  objects.set(key,{customMetadata:{ownerId:'u2'}});
  assert.equal((await e.request(path,'DELETE')).status,404);
  objects.set(key,{customMetadata:{ownerId:'u1'}});
  insert.run('foreign-job','u2',id,'queued');
  assert.equal((await e.request(path,'DELETE')).status,200);
  assert.deepEqual(deleted,[key]);
  assert.equal((await e.request(path,'DELETE')).status,404);
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM publish_jobs').get().n,2);
 }finally{e.db.close();}
});
test('publishing rejects malformed backup identifiers and unsupported privacy before any media or queue access',async()=>{
 const e=environment();try{
  const path='/api/publishing/jobs',body={backup_id:'11111111-1111-4111-8111-111111111111',platform:'youtube',title:'Draft'};
  for(const privacy of ['PUBLIC','unknown',null,{},false]){
   const r=await e.request(path,'POST',{...body,privacy});
   assert.equal(r.status,400,JSON.stringify(r.data));
  }
  assert.equal((await e.request(path,'POST',{...body,backup_id:'-'.repeat(36)})).status,400);
  assert.equal(e.db.prepare('SELECT COUNT(*) AS n FROM publish_jobs').get().n,0);
 }finally{e.db.close();}
});
