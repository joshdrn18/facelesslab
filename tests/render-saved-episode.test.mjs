import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm,readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderSavedEpisode } from '../scripts/render-saved-episode.mjs';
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
