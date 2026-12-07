import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { selectSocialConnection } from '../src/index.js';
const A='00000000-0000-4000-8000-000000000001',B='00000000-0000-4000-8000-000000000002',C='00000000-0000-4000-8000-000000000003';
function env(){
 const db=new DatabaseSync(':memory:');
 db.exec('CREATE TABLE social_connections(id TEXT PRIMARY KEY,user_id TEXT,platform TEXT,status TEXT)');
 const insert=db.prepare('INSERT INTO social_connections VALUES(?,?,?,?)');
 insert.run(A,'owner','youtube','active');insert.run(B,'owner','youtube','active');insert.run(C,'other','youtube','active');
 return {db,DB:{prepare(sql){const q=db.prepare(sql);let args=[];const p={bind(...v){args=v;return p},async first(){return q.get(...args)||null},async all(){return {results:q.all(...args)}}};return p}}};
}
test('ambiguous active channels require explicit selection',async()=>{
 const e=env();try{const result=await selectSocialConnection(e,'owner','youtube');assert.equal(result.connection,null);assert.match(result.error,/explicit channel/);assert.equal((await selectSocialConnection(e,'owner','youtube',A)).connection.id,A);assert.equal((await selectSocialConnection(e,'owner','youtube',B)).connection.id,B);}finally{e.db.close()}
});
test('foreign, inactive, invalid and wrong-platform accounts are rejected',async()=>{
 const e=env();try{assert.equal((await selectSocialConnection(e,'owner','youtube',C)).connection,null);assert.equal((await selectSocialConnection(e,'owner','tiktok',A)).connection,null);assert.equal((await selectSocialConnection(e,'owner','youtube','bad')).connection,null);e.db.prepare("UPDATE social_connections SET status='revoked' WHERE id=?").run(B);assert.equal((await selectSocialConnection(e,'owner','youtube',B)).connection,null);assert.equal((await selectSocialConnection(e,'owner','youtube')).connection.id,A);}finally{e.db.close()}
});
