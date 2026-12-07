import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { recoverKnownPublishStatuses,processPublishQueueMessage } from '../src/index.js';
function dbAdapter(db){
 return {prepare(sql){const stmt=db.prepare(sql);let args=[];const q={bind(...v){args=v;return q;},async run(){return {meta:{changes:Number(stmt.run(...args).changes)}};},async first(){return stmt.get(...args)||null;},async all(){return {results:stmt.all(...args)};}};return q;}};
}
test('status recovery checks only stale known provider IDs and never uploads',async()=>{
 const db=new DatabaseSync(':memory:');
 try{
 db.exec("CREATE TABLE publish_jobs(id TEXT PRIMARY KEY,platform TEXT,status TEXT,provider_post_id TEXT,updated_at INTEGER,error_message TEXT); INSERT INTO publish_jobs VALUES ('a','youtube','processing','provider-a',1,NULL),('b','tiktok','uploading','provider-b',1,NULL),('c','youtube','uploading',NULL,1,NULL),('d','youtube','queued',NULL,1,NULL),('e','youtube','processing','fresh',5000,NULL)");
 const messages=[],env={DB:dbAdapter(db),JOBS:{async send(m){messages.push(m);}}};
 assert.equal(await recoverKnownPublishStatuses(env,5000),2);
 assert.equal(await recoverKnownPublishStatuses(env,5000),0);
 assert.deepEqual(messages.map(m=>[m.type,m.job_id,m.attempt]),[['check_youtube_status','a',20],['check_tiktok_status','b',20]]);
 assert.equal(db.prepare("SELECT status FROM publish_jobs WHERE id='c'").get().status,'uploading');
 }finally{db.close();}
});
test('emergency pause holds queued job as draft without media or provider calls',async()=>{
 const db=new DatabaseSync(':memory:');
 try{
 db.exec("CREATE TABLE publish_jobs(id TEXT PRIMARY KEY,status TEXT,provider_post_id TEXT,scheduled_at INTEGER,updated_at INTEGER,error_message TEXT); INSERT INTO publish_jobs VALUES ('a','queued',NULL,123,1,NULL)");
 await processPublishQueueMessage({body:{job_id:'a'}},{PUBLISHING_PAUSED:'true',DB:dbAdapter(db),MEDIA:{async get(){throw Error('Must not read media');}}});
 const row=db.prepare("SELECT * FROM publish_jobs WHERE id='a'").get();
 assert.equal(row.status,'draft');assert.equal(row.scheduled_at,null);
 assert.match(row.error_message,/explicitly queue again/);
 }finally{db.close();}
});
test('future queued upload cannot claim before its scheduled timestamp',async()=>{
 const db=new DatabaseSync(':memory:');
 try{
 db.exec("CREATE TABLE publish_jobs(id TEXT PRIMARY KEY,status TEXT,provider_post_id TEXT,scheduled_at INTEGER,updated_at INTEGER,error_message TEXT); INSERT INTO publish_jobs VALUES ('a','queued',NULL,unixepoch()+3600,1,NULL)");
 await processPublishQueueMessage({body:{job_id:'a'}},{DB:dbAdapter(db),MEDIA:{async get(){throw Error('Must not read media');}}});
 assert.equal(db.prepare("SELECT status FROM publish_jobs WHERE id='a'").get().status,'queued');
 }finally{db.close();}
});
