import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { topicKey,topicSimilarity,inspectTopic,draftHooks,editorialConcepts,calendarInput,titleAndSeriesPlan,previewEditorialCalendar,calendarReadiness } from '../src/index.js';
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

test('title review preserves supplied facts and episode number, flags duplicate or gap',()=>{
 const history=[{topic:'Awakening Part 20'},{topic:'Awakening Part 21'},{topic:'Unrelated Part 99'}];
 const x=titleAndSeriesPlan('Awakening Part 22',history);
 assert.equal(x.series.latest_observed_episode,21);
 assert.equal(x.series.status,'candidate_continuation');
 assert.equal(x.series.requires_approved_predecessor,true);
 assert.deepEqual(x.title.candidates,['Awakening Part 22']);
 assert.equal(titleAndSeriesPlan('Awakening Part 24',history).series.status,'gap_review');
 assert.equal(titleAndSeriesPlan('Awakening Part 21',history).series.status,'already_observed');
 assert.equal(titleAndSeriesPlan('Unknown Part 5',history).series.status,'unverified');
 assert.ok(titleAndSeriesPlan('Guaranteed viral story!!!',[]).title.warnings.includes('UNSUPPORTED_PROMISE_OR_GENERIC_CLICKBAIT'));
 assert.equal(titleAndSeriesPlan('x'.repeat(101),[]).title.candidates.length,0);
});
test('editorial calendar preserves occupied WIB slots and does not schedule unreviewed series',()=>{
 const now=new Date('2026-12-08T06:00:00Z');
 const rows=[{id:'p',topic:'Existing',status:'planned',planned_date:'2026-12-08',planned_slot:20},{id:'d',topic:'Ancient concrete',status:'draft',updated_at:1},{id:'s',topic:'Awakening Part 22',status:'draft',updated_at:0},{id:'dup',topic:'Ancient concrete!',status:'draft',updated_at:2}];
 const snapshot=JSON.stringify(rows);
 const x=previewEditorialCalendar(rows,now,3);
 assert.equal(x.review_only,true);
 assert.equal(x.slots.length,5);
 assert.equal(x.slots[0].status,'planned');
 assert.equal(x.slots[0].item.id,'p');
 assert.equal(x.slots[1].item.id,'d');
 assert.equal(x.slots.filter(s=>s.status==='proposed').length,1);
 assert.deepEqual(x.series_review_required,[{id:'s',topic:'Awakening Part 22'}]);
 assert.equal(JSON.stringify(rows),snapshot);
 assert.throws(()=>previewEditorialCalendar([],now,99));
});

test('calendar readiness reports remaining gaps and excludes planned topic duplicates',()=>{
 const rows=[{id:'p',topic:'Ancient concrete',status:'planned',planned_date:'2026-12-08',planned_slot:20},{id:'d',topic:'Ancient concrete!',status:'draft'},{id:'s',topic:'Awakening Part 22',status:'draft'}];
 const x=previewEditorialCalendar(rows,new Date('2026-12-08T06:00:00Z'),3);
 const r=calendarReadiness(x);
 assert.deepEqual([r.total_slots,r.planned,r.proposed,r.empty,r.series_review_required],[5,1,0,4,1]);
 assert.equal(r.review_only,true);
 assert.deepEqual(r.actions.map(a=>a.kind),['fill_editorial_gaps','review_series_lineage']);
});
