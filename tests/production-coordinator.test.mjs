import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectSavedAssets,validateProductionQuality} from '../scripts/production-coordinator.mjs';
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
function fixture(){
 return [{status:'completed',generation_id:id(1),script:{scenes:[{scene:2},{scene:1}]}},{status:'completed',generation_id:id(2),voice:{generation_id:id(2),bytes:1024}},{visuals:[{scene_number:1,generation_id:id(3),bytes:2048},{scene_number:2,generation_id:id(4),bytes:2048}]},{generation_id:id(5),subtitles:{cues:[{start:0,end:2,text:'Original caption'}]}}];
}
test('saved assets coordinator verifies all departments without mutating input',()=>{
 const args=fixture(),before=JSON.stringify(args),r=inspectSavedAssets(...args);
 assert.equal(r.ready,true);assert.equal(r.inference_allowed,false);
 assert.equal(r.next_action,'validate_and_render');
 assert.deepEqual(r.departments,{script:'ready',voice:'ready',visuals:'ready',subtitles:'ready'});
 assert.deepEqual(r.blockers,[]);assert.equal(JSON.stringify(args),before);
});
test('missing and in-flight departments never authorize a regeneration',()=>{
 const args=fixture();args[1]={status:'processing'};args[2].visuals.pop();args[3]={};
 const r=inspectSavedAssets(...args);
 assert.equal(r.ready,false);assert.equal(r.inference_allowed,false);
 assert.equal(r.departments.voice,'in_progress');
 assert.deepEqual(r.missingScenes,[2]);assert.equal(r.departments.subtitles,'missing');
 assert.equal(r.next_action,'inspect_existing_assets');
});
test('rejects ambiguous visual scenes, repeated generation IDs and invalid script ordering',()=>{
 const args=fixture();args[2].visuals.push({...args[2].visuals[0]});
 assert.deepEqual(inspectSavedAssets(...args).ambiguousScenes,[1]);
 const second=fixture();second[2].visuals[1].generation_id=second[2].visuals[0].generation_id;
 assert.deepEqual(inspectSavedAssets(...second).ambiguousScenes,[2]);
 const third=fixture();third[0].script.scenes[0].scene=3;
 assert.equal(inspectSavedAssets(...third).scriptReady,false);
});
test('rejects stale voice identifiers, invalid asset byte counts and invalid subtitle timing',()=>{
 const args=fixture();args[1].voice.generation_id=id(9);args[2].visuals[0].bytes=0;args[3].subtitles.cues[0].end=0;
 const r=inspectSavedAssets(...args);
 assert.equal(r.ready,false);assert.equal(r.voiceReady,false);assert.equal(r.subtitleReady,false);assert.deepEqual(r.missingScenes,[1]);
});

test('production quality gate requires complete technical evidence before backup or upload',()=>{
 const good={passed:true,errors:[],quality_score:{complete:true,gate_passed:true},metrics:{temporal:{scan_passes:1}}};
 assert.equal(validateProductionQuality(good).accepted,true);
 for(const report of [null,{passed:true}, {...good,errors:['EXCESSIVE_MOTION_REVERSALS']},{...good,quality_score:{complete:false,gate_passed:true}},{...good,metrics:{temporal:{scan_passes:0}}}]){
  const r=validateProductionQuality(report);
  assert.equal(r.accepted,false);assert.equal(r.next_action,'reject_before_backup_or_upload');
 }
});
