import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { validatePilotPublish,authorizedSeriesEpisode,verifySeriesContinuation,pilotDeadlineExpired,processPublishQueueMessage,expireProtectedQueuedJobs } from '../src/index.js';
const scheduled=Date.parse('2026-12-08T05:00:00Z')/1000,now=scheduled-600;
const admin={role:'admin'};
const body={production_key:'facelesslab:kenji:part:21',platform:'youtube',privacy:'public',title:'Part 21: Awakening',publish_deadline_at:new Date((scheduled+300)*1000).toISOString()};
test('pilot protection is limited to authorized episode, slot and deadline',()=>{
 assert.deepEqual(validatePilotPublish(body,admin,scheduled,now),{key:body.production_key,deadline:scheduled+300});
 assert.equal(validatePilotPublish({...body,title:'Part 22: Awakening'},admin,scheduled,now),false);
 assert.equal(validatePilotPublish(body,{role:'member'},scheduled,now),false);
 assert.equal(validatePilotPublish({...body,publish_deadline_at:new Date((scheduled+3600)*1000).toISOString()},admin,scheduled,now),false);
 assert.equal(validatePilotPublish(body,admin,scheduled,scheduled),false);
 assert.equal(validatePilotPublish({},admin,scheduled,now),null);
 assert.equal(pilotDeadlineExpired({publish_deadline_at:scheduled+300},scheduled+300),true);
});
test('SQLite blocks a second protected record even after cancellation',()=>{
 const db=new DatabaseSync(':memory:');
 try{
 db.exec('CREATE TABLE publish_jobs(id TEXT PRIMARY KEY,user_id TEXT,platform TEXT,status TEXT)');
 db.exec(readFileSync(new URL('../migrations/0013_publish_deadline.sql',import.meta.url),'utf8'));
 const insert=db.prepare("INSERT INTO publish_jobs(id,user_id,platform,status,production_key,publish_deadline_at) VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING");
 assert.equal(Number(insert.run('a','u','youtube','cancelled',body.production_key,scheduled+300).changes),1);
 assert.equal(Number(insert.run('b','u','youtube','queued',body.production_key,scheduled+300).changes),0);
 assert.equal(Number(insert.run('c','another','youtube','queued',body.production_key,scheduled+300).changes),1);
 }finally{db.close();}
});
test('expired pilot cancels before reading media or contacting provider',async()=>{
 const writes=[];
 const env={DB:{prepare(sql){const q={bind(){return q;},async first(){return {id:'a',status:'queued',production_key:body.production_key,publish_deadline_at:1};},async run(){writes.push(sql);return {meta:{changes:1}};}};return q;}},MEDIA:{async get(){throw Error('Unexpected media read');}}};
 await processPublishQueueMessage({body:{job_id:'a'}},env);
 assert.equal(writes.length,1);assert.match(writes[0],/status='cancelled'/);
});

test('protected jobs fail closed with missing or malformed deadlines',()=>{
 assert.equal(pilotDeadlineExpired({production_key:'pilot'},now),true);
 assert.equal(pilotDeadlineExpired({production_key:'pilot',publish_deadline_at:scheduled+.5},now),true);
 assert.equal(pilotDeadlineExpired({},now),false);
});
test('maintenance cancels only expired protected queued jobs before dispatch',async()=>{
 const db=new DatabaseSync(':memory:');
 try{
 db.exec("CREATE TABLE publish_jobs(id TEXT PRIMARY KEY,status TEXT,production_key TEXT,publish_deadline_at INTEGER,provider_post_id TEXT,error_message TEXT,updated_at INTEGER); INSERT INTO publish_jobs VALUES ('expired','queued','a',100,NULL,NULL,0),('missing','queued','b',NULL,NULL,NULL,0),('valid','queued','c',1000,NULL,NULL,0),('uncertain','uploading','d',100,NULL,NULL,0),('manual','queued',NULL,NULL,NULL,NULL,0),('known','queued','e',100,'provider',NULL,0)");
 const env={DB:{prepare(sql){const stmt=db.prepare(sql);return {bind(...args){return {async run(){return {meta:{changes:Number(stmt.run(...args).changes)}};}};}};}}};
 assert.equal(await expireProtectedQueuedJobs(env,500),2);
 assert.equal(await expireProtectedQueuedJobs(env,500),0);
 assert.deepEqual(db.prepare("SELECT id FROM publish_jobs WHERE status='cancelled' ORDER BY id").all().map(r=>r.id),['expired','missing']);
 }finally{db.close();}
});

test('continuation remains disabled by default and requires an exact episode key',()=>{
 assert.equal(authorizedSeriesEpisode({}),21);
 assert.equal(authorizedSeriesEpisode({FACELESSLAB_AUTHORIZED_EPISODE:'23'}),21);
 assert.equal(authorizedSeriesEpisode({FACELESSLAB_CONTINUATION_ENABLED:'true',FACELESSLAB_AUTHORIZED_EPISODE:'23'}),23);
 const next={...body,production_key:'facelesslab:kenji:part:23',title:'Part 23: Awakening'};
 assert.equal(validatePilotPublish(next,admin,scheduled,now),false);
 assert.deepEqual(validatePilotPublish(next,admin,scheduled,now,23),{key:next.production_key,deadline:scheduled+300});
 assert.equal(validatePilotPublish({...next,title:'Part 24: Awakening'},admin,scheduled,now,23),false);
});
test('continuation verifies owner, anchored lineage, predecessor public record and backup metadata',async()=>{
 const db=new DatabaseSync(':memory:');
 const anchor='f0e787d4-8084-44f5-9f45-3888c2e7b256',p22='00000000-0000-4000-8000-000000000022',p23='00000000-0000-4000-8000-000000000023';
 try{
 db.exec("CREATE TABLE projects(id TEXT PRIMARY KEY,user_id TEXT,parent_project_id TEXT,episode_number INTEGER); CREATE TABLE publish_jobs(user_id TEXT,connection_id TEXT,platform TEXT,title TEXT,status TEXT,privacy TEXT,provider_post_id TEXT)");
 const insert=db.prepare("INSERT INTO projects VALUES(?,?,?,?)");
 insert.run(anchor,'u',null,21);insert.run(p22,'u',anchor,22);insert.run(p23,'u',p22,23);
 db.exec("INSERT INTO publish_jobs VALUES('u','c','youtube','Part 22: Original','published','public','known-id')");
 const env={DB:{prepare(sql){const stmt=db.prepare(sql);return {bind(...args){return {async first(){return stmt.get(...args)||null;},async all(){return {results:stmt.all(...args)};}};}};}}};
 const object={customMetadata:{title:'FL-CP-native-cinematic-v20-'+p23+'-'+'a'.repeat(64),ownerId:'u',quality:'720'}};
 assert.equal(await verifySeriesContinuation(env,'u','c',23,p23,object),true);
 assert.equal(await verifySeriesContinuation(env,'wrong','c',23,p23,object),false);
 assert.equal(await verifySeriesContinuation(env,'u','other',23,p23,object),false);
 assert.equal(await verifySeriesContinuation(env,'u','c',23,p23,{customMetadata:{...object.customMetadata,quality:'480'}}),false);
 db.exec("UPDATE publish_jobs SET privacy='private'");
 assert.equal(await verifySeriesContinuation(env,'u','c',23,p23,object),false);
 db.exec("UPDATE publish_jobs SET privacy='public'");
 db.prepare("UPDATE projects SET parent_project_id=? WHERE id=?").run('wrong',p22);
 assert.equal(await verifySeriesContinuation(env,'u','c',23,p23,object),false);
 }finally{db.close();}
});
test('protected insert atomically blocks reused slots, episode titles and daily cap',()=>{
 const db=new DatabaseSync(':memory:');
 try{
 db.exec("CREATE TABLE publish_jobs(id TEXT PRIMARY KEY,user_id TEXT,backup_id TEXT,platform TEXT,connection_id TEXT,title TEXT,description TEXT,hashtags TEXT,tags_json TEXT,privacy TEXT,scheduled_at INTEGER,status TEXT,production_key TEXT,publish_deadline_at INTEGER,created_at INTEGER DEFAULT 0)");
 const source=readFileSync(new URL('../src/index.js',import.meta.url),'utf8');
 const sql=source.match(/"INSERT INTO publish_jobs \(id,user_id,backup_id,platform,connection_id,title,description,hashtags,tags_json,privacy,scheduled_at,status,production_key,publish_deadline_at\) SELECT [^"]+ON CONFLICT DO NOTHING"/)?.[0];
 assert.ok(sql);
 const stmt=db.prepare(JSON.parse(sql)),day=Math.floor((scheduled+25200)/86400)*86400-25200;
 const add=(id,ep,slot)=>Number(stmt.run(id,'u','b','youtube','c','Part '+ep+': Original','','','[]','public',slot,'queued','key'+ep,slot+300,'u','Part '+ep+':%',slot,'u',day,day+86400).changes);
 assert.equal(add('a',23,scheduled),1);
 assert.equal(add('b',24,scheduled),0);
 assert.equal(add('c',23,scheduled+28800),0);
 assert.equal(add('d',24,scheduled+28800),1);
 assert.equal(add('e',25,scheduled+3000),0);
 }finally{db.close();}
});
