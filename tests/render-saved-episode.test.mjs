import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm,readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sceneContinuityManifest, continuityFingerprint, inspectSceneContinuity, resolveSceneCast, inspectCharacterEvidence, summarizeCharacterEvidence } from '../src/continuity-qc.js';
import { renderSavedEpisode,renderWithCorrection } from '../scripts/render-saved-episode.mjs';
const projectId='12345678-1234-1234-1234-123456789abc';
const g1='12345678-1234-1234-1234-123456789ab1',g2='12345678-1234-1234-1234-123456789ab2';
function fixture(){return {projectId,scriptState:{script:{scenes:[{scene:2,voiceover:'three words here'},{scene:1,voiceover:'one word'}]}},voice:{voice:{generation_id:'voice'}},visuals:{visuals:[{scene_number:2,generation_id:g2},{scene_number:1,generation_id:g1}]},subtitles:{subtitles:{cues:[{start:0,end:1,text:'English',text_id:'Indonesian'}]}}};}
test('saved episode downloads only expected read-only assets in order',async()=>{
 const workdir=await mkdtemp(join(tmpdir(),'fl-adapter-'));
 const paths=[];
 try{
  const result=await renderSavedEpisode({...fixture(),workdir,outputPath:join(workdir,'output.mp4'),
   download:async(path,max)=>{paths.push([path,max]);return Buffer.from(path);},
   render:async(opts)=>{
    assert.deepEqual(opts.scenes.map(s=>s.weight),[2,3]);
    assert.deepEqual(opts.cues,[{start:0,end:1,text:'English'}]);
    assert.equal(opts.quality,720);
    assert.equal(opts.fps,30);
    assert.equal((await readFile(opts.scenes[0].imagePath,'utf8')).endsWith(g1+'/image'),true);
    return {profile:'test'};
   }});
  assert.equal(result.profile,'test');
  assert.deepEqual(paths.map(p=>p[0]),['/api/projects/'+projectId+'/voice/audio','/api/projects/'+projectId+'/visuals/'+g1+'/image','/api/projects/'+projectId+'/visuals/'+g2+'/image']);
 }finally{await rm(workdir,{recursive:true,force:true});}
});
test('missing or ambiguous visual blocks before downloads',async()=>{
 const f=fixture();f.visuals.visuals.push(f.visuals.visuals[0]);
 await assert.rejects(renderSavedEpisode({...f,download:async()=>{throw Error('Unexpected download');}}),/Missing or ambiguous scene visual/);
});
test('missing captions blocks before downloads',async()=>{
 const f=fixture();f.subtitles.subtitles.cues=[];
 await assert.rejects(renderSavedEpisode({...f,download:async()=>{throw Error('Unexpected download');}}),/Saved audio or captions missing/);
});

test('duplicate downloaded visual bytes block native rendering',async()=>{
 const workdir=await mkdtemp(join(tmpdir(),'fl-duplicate-'));
 try{
  await assert.rejects(renderSavedEpisode({...fixture(),workdir,outputPath:join(workdir,'out.mp4'),download:async()=>Buffer.from('identical bytes'),render:async()=>{throw Error('Unexpected render');}}),/Duplicate scene image bytes/);
 }finally{await rm(workdir,{recursive:true,force:true});}
});
test('stored visual hash mismatch blocks native rendering',async()=>{
 const workdir=await mkdtemp(join(tmpdir(),'fl-hash-'));
 try{
  const f=fixture();f.visuals.visuals.find(v=>v.scene_number===1).content_sha256='0'.repeat(64);
  await assert.rejects(renderSavedEpisode({...f,workdir,outputPath:join(workdir,'out.mp4'),download:async path=>Buffer.from(path),render:async()=>{throw Error('Unexpected render');}}),/Saved scene image integrity mismatch/);
 }finally{await rm(workdir,{recursive:true,force:true});}
});

test('strict continuity metadata binds the asset to the precise current cast, equipment and location',async()=>{
 const script={_world_continuity:{version:'world-continuity-v1'},_equipment_continuity:{version:'equipment-continuity-v1'},characters:[{id:'hero',name:'Hero',visual_identity:'black hair',signature_outfit:'blue coat'}],world_locations:[{id:'tower',name:'Tower',architecture:'stone'}]};
 const scene={scene:1,character_ids:['hero'],location_id:'tower',visual_prompt:'Hero enters the tower',character_equipment:{hero:{outfit:'red armor',equipment:'silver sword',condition:'normal'}}};
 const fingerprint=await continuityFingerprint(sceneContinuityManifest(script,scene,resolveSceneCast(script,scene)));
 const meta={continuity_qc_profile:'continuity-metadata-v1',continuity_fingerprint:fingerprint,character_ids:['hero'],location_id:'tower',image_profile:'portrait-9x16-v1',width:576,height:1024,content_sha256:'a'.repeat(64)};
 const ok=await inspectSceneContinuity(script,scene,meta);
 assert.equal(ok.passed,true);assert.equal(ok.visual_identity_verified,false);
 const changed={...scene,character_equipment:{hero:{outfit:'green coat'}}};
 assert.ok((await inspectSceneContinuity(script,changed,meta)).errors.includes('STALE_CHARACTER_OR_WORLD_STATE'));
 assert.ok((await inspectSceneContinuity(script,scene,{...meta,character_ids:[]})).errors.includes('CAST_METADATA_MISMATCH'));
 assert.ok((await inspectSceneContinuity(script,scene,{...meta,width:1024})).errors.includes('INVALID_PORTRAIT_METADATA'));
 assert.equal((await inspectSceneContinuity(script,scene,{})).passed,false);
 assert.equal((await inspectSceneContinuity({},scene,{})).passed,true);
});
test('strict continuity gate rejects missing snapshot before any download',async()=>{
 const f=fixture();f.scriptState.script._world_continuity={version:'world-continuity-v1'};f.scriptState.script._equipment_continuity={version:'equipment-continuity-v1'};
 await assert.rejects(renderSavedEpisode({...f,download:async()=>{throw Error('Unexpected download');}}),/CONTINUITY_METADATA_MISSING/);
});

test('isolated jitter retries once with the same assets, audio and cues',async()=>{
 const options={scenes:[{imagePath:'a',weight:2,transition:'reveal'}],voicePath:'voice',cues:[{start:0,end:2,text:'Hello'}],quality:720,fps:30,outputPath:'out',motion:'cinematic',soundDesign:true};
 const calls=[];let scans=0;
 const result=await renderWithCorrection(options,{render:async opts=>{calls.push(opts);return {profile:'test'};},inspect:async()=>++scans===1?{passed:false,errors:['EXCESSIVE_MOTION_REVERSALS']}:{passed:true,errors:[]}});
 assert.equal(calls.length,2);assert.equal(scans,2);assert.equal(calls[1].motion,'off');assert.equal(calls[1].atmosphere,false);assert.equal(calls[1].scenes[0].transition,'cut');assert.equal(calls[1].scenes[0].imagePath,'a');assert.equal(calls[1].voicePath,options.voicePath);assert.equal(calls[1].cues,options.cues);assert.equal(calls[1].soundDesign,true);assert.equal(result.media_quality.passed,true);assert.equal(result.correction.attempted,true);
});
test('correction cannot bypass other errors, deadline or repeated failure',async()=>{
 const options={scenes:[{}],quality:720,fps:30,outputPath:'out'};
 for(const [errors,allow,expected] of [[['EXCESSIVE_AUDIO_SILENCE'],true,1],[['EXCESSIVE_MOTION_REVERSALS','EXCESSIVE_BLACK_FRAMES'],true,1],[['EXCESSIVE_MOTION_REVERSALS'],false,1],[['EXCESSIVE_MOTION_REVERSALS'],true,2]]){
  let renders=0;
  const result=await renderWithCorrection(options,{render:async()=>{renders++;return {};},inspect:async()=>({passed:false,errors}),canRetry:()=>allow});
  assert.equal(renders,expected);assert.equal(result.media_quality.passed,false);
 }
});

test('character evidence distinguishes equipment and reference metadata from visual proof',()=>{
 const script={characters:[{id:'hero',name:'Hero',signature_outfit:'blue coat',signature_equipment:'silver sword'},{id:'ally',name:'Ally'}]};
 const scene={scene:1,character_ids:['hero','ally'],character_equipment:{hero:{outfit:'red armor',equipment:'silver sword',condition:'damaged'}}};
 const metadata={character_equipment:{hero:{outfit:'red armor',equipment:'silver sword',condition:'damaged'},ally:{outfit:'',equipment:'',condition:'normal'}},individual_reference_ids:['hero'],individual_reference_count:1};
 const good=inspectCharacterEvidence(script,scene,metadata);
 assert.deepEqual(good.errors,[]);assert.equal(good.equipment_snapshot_verified,true);assert.equal(good.individual_reference_coverage,.5);assert.equal(good.visual_identity_verified,false);
 const wrong=inspectCharacterEvidence(script,scene,{...metadata,character_equipment:{...metadata.character_equipment,hero:{outfit:'blue coat',equipment:'silver sword',condition:'damaged'}}});
 assert.ok(wrong.errors.includes('EQUIPMENT_SNAPSHOT_MISMATCH'));
 assert.ok(inspectCharacterEvidence(script,scene,{...metadata,individual_reference_ids:['other']}).errors.includes('INDIVIDUAL_REFERENCE_METADATA_MISMATCH'));
 assert.ok(inspectCharacterEvidence(script,scene,{}).warnings.includes('EQUIPMENT_SNAPSHOT_UNAVAILABLE'));
 const summary=summarizeCharacterEvidence([{character_evidence:good,warnings:[]},{character_evidence:inspectCharacterEvidence(script,scene,{}),warnings:['missing']}]);
 assert.equal(summary.equipment_verified_scenes,1);assert.equal(summary.fully_individual_conditioned_scenes,0);assert.equal(summary.visual_identity_verified,false);
});
