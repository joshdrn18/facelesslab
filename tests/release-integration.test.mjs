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
function environment(){
 const db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON');apply(db,files);
 const insert=db.prepare('INSERT INTO users(id,email,role) VALUES (?,?,?)');
 insert.run('u1','admin@example.test','admin');insert.run('u2','member@example.test','user');
 const token=db.prepare('INSERT INTO user_sessions(id,user_id,token_hash,expires_at) VALUES (?,?,?,unixepoch()+3600)');
 for(const id of ['u1','u2'])token.run(id,id,createHash('sha256').update(id).digest('hex'));
 const DB={prepare(sql){const stmt=db.prepare(sql);let args=[];const q={bind(...v){args=v;return q;},async first(){return stmt.get(...args)||null;},async all(){return {results:stmt.all(...args)};},async run(){return {meta:{changes:Number(stmt.run(...args).changes)}};}};return q;}};
 const forbidden=()=>{throw Error('Unexpected paid or external side effect');};
 const env={DB,MEDIA:{get:forbidden,put:forbidden},AI:{run:forbidden},JOBS:{send:forbidden}};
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
