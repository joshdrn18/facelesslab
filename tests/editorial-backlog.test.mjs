import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { topicKey,topicSimilarity,inspectTopic,draftHooks,editorialConcepts,calendarInput } from '../src/index.js';
test('normalizes punctuation and detects recent exact duplicates',()=>{
 assert.equal(topicKey('  Awakening: Part 21! '),'awakening part 21');
 assert.equal(inspectTopic('Awakening: Part 21!', [{topic:'awakening part 21'}]).exact_duplicate,true);
 assert.equal(inspectTopic('Awakening Part 22', [{topic:'Awakening Part 21'}]).exact_duplicate,false);
 assert.equal(topicSimilarity('Awakening Part 22','Awakening Part 21'),1);
 assert.equal(topicSimilarity('volcanic ash','underwater cities'),0);
});
test('hook ideas do not assert unsupported facts',()=>{
 assert.equal(draftHooks('Kenji enters the station','anime').length,3);
 assert.match(draftHooks('Ancient concrete','storytelling')[0],/verified surprising detail/);
});
test('calendar accepts future WIB slots only and rejects invalid calendar dates',()=>{
 const now=new Date('2026-12-08T06:00:00Z');
 assert.equal(calendarInput({date:'2026-12-08',slot:12},now),null);
 assert.deepEqual(calendarInput({date:'2026-12-08',slot:20},now),{date:'2026-12-08',slot:20,timezone:'Asia/Jakarta'});
 assert.equal(calendarInput({date:'2026-12-09',slot:16},now),null);
 assert.equal(calendarInput({date:'2027-02-30',slot:20},now),null);
 assert.equal(calendarInput({date:'2027-12-09',slot:20},now),null);
});
test('SQLite enforces duplicate topic and planned slot isolation per owner',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  db.exec('CREATE TABLE users(id TEXT PRIMARY KEY); INSERT INTO users VALUES (\'a\'),(\'b\');');
  db.exec(readFileSync(new URL('../migrations/0012_content_backlog.sql',import.meta.url),'utf8'));
  const insert=db.prepare("INSERT INTO content_backlog(id,user_id,topic,topic_key,hook,style) VALUES (?,?,?,?,?,'anime')");
  insert.run('1','a','First','first','Hook');
  insert.run('2','a','Second','second','Hook');
  insert.run('3','b','First','first','Hook');
  assert.throws(()=>insert.run('4','a','First','first','Hook'));
  const plan=db.prepare("UPDATE OR IGNORE content_backlog SET status='planned',planned_date='2026-12-09',planned_slot=12 WHERE id=? AND user_id=?");
  assert.equal(Number(plan.run('1','a').changes),1);
  assert.equal(Number(plan.run('2','a').changes),0);
  assert.equal(Number(plan.run('3','b').changes),1);
  assert.equal(Number(plan.run('1','b').changes),0);
 }finally{db.close();}
});

test('editorial concepts distinguish distinct series episodes from exact duplicates',()=>{
 const history=[{topic:'Awakening Part 21'},{topic:'Awakening Part 21'},{topic:'Awakening Part 20'}];
 const x=editorialConcepts('Awakening Part 22','anime',history);
 assert.equal(x.saturation.unique_topics,2);
 assert.equal(x.saturation.distinct_serial_episodes,2);
 assert.equal(x.saturation.exact_duplicates,0);
 assert.equal(x.saturation.novelty_score,100);
 assert.equal(x.concepts[0].kind,'continuation');
 assert.match(x.concepts[0].requires,/approved previous episode/);
 const duplicate=editorialConcepts('Awakening Part 21','anime',history);
 assert.equal(duplicate.saturation.level,'duplicate');
 assert.equal(duplicate.saturation.novelty_score,0);
});
test('editorial overlap is bounded and factual concept briefs require sources',()=>{
 const x=editorialConcepts('Ancient concrete technology','storytelling',[{topic:'Ancient concrete technology methods'},{topic:'Ancient concrete technology materials'},{topic:'Ancient concrete technology history'}]);
 assert.equal(x.saturation.level,'high_overlap');
 assert.ok(x.saturation.novelty_score<100);
 assert.ok(x.concepts.every(v=>v.requires==='verified factual sources'));
 assert.equal(x.recommended_hook,x.concepts[0].hook);
 assert.ok(x.concepts.every(v=>v.score>=0&&v.score<=100));
});
