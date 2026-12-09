import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { validatePilotPublish,pilotDeadlineExpired,processPublishQueueMessage,expireProtectedQueuedJobs } from '../src/index.js';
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
